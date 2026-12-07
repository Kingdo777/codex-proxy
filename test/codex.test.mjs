import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { CodexClient } from '../src/codex.mjs';

// Stdio fixture sends real newline-delimited protocol frames, including frames
// arriving before the turn/start response and notifications for unrelated turns.
function fixture(handle, serverInfo = {}) {
  const requests = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.kill = () => child.stdout.end();
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  child.stdin = new Writable({
    write(chunk, encoding, done) {
      const message = JSON.parse(chunk.toString());
      requests.push(message);
      queueMicrotask(() => {
        if (message.method === 'initialize' || message.method === 'thread/unsubscribe') {
          send({ id: message.id, result: message.method === 'initialize' ? serverInfo : {} });
        } else if (message.method !== 'initialized') {
          handle(message, send);
        }
      });
      done();
    },
  });
  return { client: new CodexClient({ endpoint: null, spawnProcess: () => child }), child, requests };
}

test('turn continuation isolates results, forwards progress, declines approvals, and releases the thread', async () => {
  const progress = [];
  const { client, requests } = fixture((message, send) => {
    if (message.method === 'thread/resume') {
      send({ id: message.id, result: { thread: { status: { type: 'idle' } } } });
    }
    if (message.method === 'turn/start') {
      const emitItem = (threadId, turnId, text, phase) => send({ method: 'item/completed', params: {
        threadId, turnId, item: { type: 'agentMessage', text, phase },
      } });
      emitItem('selected', 'earlier', 'unrelated', 'final_answer');
      emitItem('elsewhere', 'new', 'wrong thread', 'final_answer');
      emitItem('selected', 'new', 'an update', 'commentary');
      send({ id: 500, method: 'item/commandExecution/requestApproval', params: { threadId: 'selected', turnId: 'new' } });
      send({ id: 501, method: 'item/commandExecution/requestApproval', params: { threadId: 'selected', turnId: 'earlier' } });
      send({ id: 502, method: 'item/commandExecution/requestApproval', params: { threadId: 'elsewhere', turnId: 'new' } });
      emitItem('selected', 'new', 'the answer', 'final_answer');
      send({ method: 'turn/completed', params: { threadId: 'selected', turn: { id: 'new', status: 'completed' } } });
      send({ id: message.id, result: { turn: { id: 'new', status: 'inProgress' } } });
    }
  });
  try {
    const answer = client.sendTurn('selected', 'continue', { model: 'selected-model', onProgress: item => progress.push(item) });
    await assert.rejects(client.sendTurn('selected', 'overlap'), /上一条消息/);
    assert.equal(await answer, 'the answer');
    assert.deepEqual(progress, ['an update']);
    assert.deepEqual(requests.find(x => x.method === 'turn/start').params, {
      threadId: 'selected', input: [{ type: 'text', text: 'continue', text_elements: [] }], model: 'selected-model',
    });
    assert.deepEqual(requests.find(x => x.id === 500).result, { decision: 'decline' });
    assert.equal(requests.some(x => x.id === 501 || x.id === 502), false);
    assert.equal(requests.at(-1).method, 'thread/unsubscribe');
  } finally {
    client.close();
  }
});

test('a busy thread is released without sending a turn, and failed turns surface the Codex error', async () => {
  let active = true;
  const { client, requests } = fixture((message, send) => {
    if (message.method === 'thread/resume') {
      send({ id: message.id, result: { thread: { status: { type: active ? 'active' : 'idle' } } } });
    }
    if (message.method === 'turn/start') {
      send({ id: message.id, result: { turn: { id: 'failed', status: 'inProgress' } } });
      send({ method: 'turn/completed', params: {
        threadId: 'existing', turn: { id: 'failed', status: 'failed', error: { message: 'model unavailable' } },
      } });
    }
  });
  try {
    await assert.rejects(client.sendTurn('existing', 'continue'), /正在运行/);
    assert.equal(requests.filter(x => x.method === 'turn/start').length, 0);
    active = false;
    await assert.rejects(client.sendTurn('existing', 'again'), /model unavailable/);
  } finally {
    client.close();
  }
});

test('read history supports native paginated threads and legacy threads', async () => {
  const history = Array.from({ length: 3 }, (_, i) => ({ id: String(i), status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: 'prompt-' + i }] },
    { type: 'agentMessage', phase: 'commentary', text: 'checkpoint' },
    { type: 'agentMessage', phase: 'final_answer', text: 'answer-' + i },
  ] }));
  const { client } = fixture((msg, send) => {
    if (msg.method === 'thread/read') {
      send({ id: msg.id, result: { thread: {
        id: msg.params.threadId, historyMode: msg.params.threadId, turns: msg.params.includeTurns ? history : [],
        model: 'm', name: 'test', status: { type: 'notLoaded' },
      } } });
    }
    if (msg.method === 'thread/turns/list') {
      const offset = Number(msg.params.cursor || 0);
      send({ id: msg.id, result: { data: [history[2 - offset]], nextCursor: offset < 2 ? String(offset + 1) : null } });
    }
  });
  try {
    for (const mode of ['paginated', 'legacy']) {
      const thread = await client.getThread(mode, { limit: 2 });
      assert.equal(thread.status, 'notLoaded');
      assert.equal(thread.model, 'm');
      assert.equal(thread.hasMoreTurns, true);
      assert.deepEqual(thread.turns.map(t => t.id), ['1', '2']);
      assert.deepEqual(thread.turns[1], {
        id: '2', status: 'completed', userText: 'prompt-2', assistantText: 'answer-2', progress: 'checkpoint',
      });
    }
  } finally {
    client.close();
  }
});

test('steering during startup targets the accepted turn, and the live draft is scoped to that turn', async () => {
  const staged = Promise.withResolvers();
  let respondStart, complete;
  const { client, requests } = fixture((msg, send) => {
    const threadId = 'selected';
    const turnId = 'accepted-turn';
    if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { status: { type: 'idle' } } } });
    if (msg.method === 'turn/start') {
      respondStart = () => {
        send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
        send({ method: 'item/completed', params: { threadId, turnId, item: {
          id: 'checkpoint', type: 'agentMessage', phase: 'commentary', text: 'visible checkpoint',
        } } });
        send({ method: 'item/started', params: { threadId, turnId, item: { type: 'agentMessage', id: 'answer', text: '' } } });
        for (const delta of ['first', ' second']) {
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'answer', delta } });
        }
        send({ method: 'item/started', params: { threadId, turnId, item: { type: 'agentMessage', id: 'next', text: '' } } });
        send({ method: 'item/reasoning/textDelta', params: { threadId, turnId, itemId: 'private', delta: 'reasoning' } });
      };
      complete = () => send({ method: 'turn/completed', params: { threadId, turn: {
        id: turnId, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'done' }],
      } } });
      staged.resolve();
    }
    if (msg.method === 'thread/read') send({ id: msg.id, result: { thread: {
      id: threadId, status: { type: 'active' }, historyMode: 'paginated',
    } } });
    if (msg.method === 'thread/turns/list') send({ id: msg.id, result: {
      data: [{ id: turnId, status: 'inProgress', items: [
        { id: 'earlier', type: 'agentMessage', phase: 'commentary', text: 'earlier note' },
        { id: 'checkpoint', type: 'agentMessage', phase: 'commentary', text: 'visible checkpoint' },
        { id: 'tool', type: 'commandExecution', aggregatedOutput: 'tool output' },
      ] }], nextCursor: null,
    } });
    if (msg.method === 'turn/steer') send({ id: msg.id, result: { turnId } });
  });
  try {
    const result = client.sendTurn('selected', 'first prompt');
    assert.equal(client.hasActiveTurn('selected'), true);
    const steer = client.steerTurn('selected', 'more information');
    await staged.promise;
    assert.equal(requests.some(r => r.method === 'turn/steer'), false);
    respondStart();
    assert.deepEqual(await steer, { turnId: 'accepted-turn' });
    assert.deepEqual(requests.find(r => r.method === 'turn/steer').params, {
      threadId: 'selected', expectedTurnId: 'accepted-turn', input: [{ type: 'text', text: 'more information', text_elements: [] }],
    });
    await assert.rejects(client.steerTurn('selected', 'stale', 'old-turn'), /原来的轮次/);
    const [turn] = (await client.getThread('selected')).turns;
    assert.equal(turn.liveText, 'earlier note\n\nvisible checkpoint\n\nfirst second');
    assert.equal(turn.liveTextPartial, false);
    complete();
    assert.equal(await result, 'done');
    assert.equal(client.hasActiveTurn('selected'), false);
    assert.equal(requests.filter(r => r.method === 'turn/start').length, 1);
  } finally {
    client.close();
  }
});

test('projects and both kinds of new conversation use the selected server filesystem and native identities', async () => {
  const { client, requests } = fixture((msg, send) => {
    const finish = result => send({ id: msg.id, result });
    if (msg.method === 'fs/createDirectory' || msg.method === 'thread/name/set') finish({});
    if (msg.method === 'project/create') finish({ project: { id: 'p', name: msg.params.name, roots: msg.params.roots } });
    if (msg.method === 'project/read') finish({ project: { id: 'p', roots: [{ path: '/remote/work/app' }] } });
    if (msg.method === 'thread/start') finish({ thread: {
      id: msg.params.projectId ? 'normal' : 'direct', ...msg.params, status: { type: 'idle' }, updatedAt: 1,
    } });
  }, { codexHome: '/remote/codex', platformFamily: 'unix' });
  try {
    assert.deepEqual(await client.createProject({ name: 'App', path: '/remote/work/app' }), {
      id: 'p', name: 'App', roots: ['/remote/work/app'],
    });
    await client.createProject({ name: 'App', path: '/remote/work/app' });
    const projectCalls = requests.filter(r => r.method === 'project/create');
    assert.equal(projectCalls[0].params.idempotencyKey, projectCalls[1].params.idempotencyKey);
    const native = await client.createThread({ projectId: 'p' });
    assert.equal(native.projectId, 'p');
    assert.equal(native.cwd, '/remote/work/app');
    const direct = await client.createThread();
    assert.equal(direct.projectId, null);
    assert.equal(direct.standalone, true);
    assert.match(direct.cwd, /^\/remote\/codex\/codex-proxy-chats\/[0-9a-f-]{36}$/);
    assert.ok(requests.some(r => r.method === 'fs/createDirectory' && r.params.path === direct.cwd));
    assert.ok(requests.some(r => r.method === 'thread/name/set' && r.params.threadId === 'direct'));
    assert.equal(requests.some(r => r.method === 'turn/start'), false);
    await assert.rejects(client.createProject({ name: 'App', path: 'relative' }), /绝对/);
  } finally {
    client.close();
  }
});

test('shared observation reports late fragments, ignores another client’s approval, and falls back to history', async () => {
  const { client, child, requests } = fixture((msg, send) => {
    const { threadId } = msg.params ?? {};
    if (msg.method === 'thread/read') send({ id: msg.id, result: { thread: {
      id: threadId, historyMode: 'paginated', status: { type: 'active' },
    } } });
    if (msg.method === 'thread/resume') {
      if (threadId === 'locked') send({ id: msg.id, error: { code: -32000, message: 'already has an active writer' } });
      else {
        send({ id: msg.id, result: { thread: { status: { type: 'active' } } } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'running', itemId: 'a', delta: 'suffix' } });
        send({ method: 'item/fileChange/requestApproval', id: 7001, params: { threadId, turnId: 'running' } });
      }
    }
    if (msg.method === 'thread/turns/list') send({ id: msg.id, result: { data: [
      { id: 'running', status: 'inProgress', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'task' }] }] },
    ], nextCursor: null } });
  });
  try {
    await client.connect();
    // The fixture carries the same RPC frames as the real shared WebSocket.
    client.endpoint = 'ws://fixture';
    child.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: {
      threadId: 'unseen', status: { type: 'active' },
    } }) + '\n');
    const turn = (await client.getThread('viewed')).turns[0];
    assert.equal(turn.liveText, 'suffix');
    assert.equal(turn.liveTextPartial, true);
    assert.equal(requests.some(message => message.id === 7001), false);
    assert.equal(requests.some(message => message.method === 'thread/resume' && message.params.threadId === 'unseen'), false);
    assert.equal((await client.getThread('locked')).turns[0].userText, 'task');
  } finally {
    client.close();
  }
});
