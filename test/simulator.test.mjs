import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { adminServer, callbackServer } from '../src/http.mjs';
import { OfficeWorker } from '../src/office.mjs';
import { Store } from '../src/store.mjs';

async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

function closeServer(server) {
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

async function fixture(t, { codex = {}, deliver, release } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-simulator-test-'));
  async function open() {
    const store = new Store(directory);
    const worker = new OfficeWorker(store, codex, deliver);
    const callback = callbackServer({ store, worker });
    const callbackOrigin = await listen(callback);
    const admin = adminServer({ store, worker, codex, callbackOrigin });
    const origin = await listen(admin);
    worker.start();
    return {
      origin, callbackOrigin, api: origin + '/api/simulator/messages',
      async close() {
        await worker.stop();
        await Promise.all([closeServer(admin), closeServer(callback)]);
        store.close();
      },
    };
  }
  let app = await open();
  t.after(async () => {
    release?.();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    get app() { return app; },
    async restart() { await app.close(); app = await open(); },
  };
}

function request(url, method, body) {
  return fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('desktop updates accept only the local admin JSON actions', async t => {
  const calls = [];
  const updater = Object.fromEntries(['status', 'check', 'install'].map(name => [name, async () => {
    calls.push(name);
    return { currentVersion: '0.1.0', enabled: true, status: 'current' };
  }]));
  const admin = adminServer({ updater });
  const url = await listen(admin);
  t.after(() => closeServer(admin));
  assert.equal((await fetch(url + '/settings/updates')).status, 200);
  const api = url + '/api/updates';
  assert.equal((await (await fetch(api)).json()).currentVersion, '0.1.0');
  for (const action of ['check', 'install']) assert.equal((await request(api, 'POST', { action })).status, 200);
  assert.equal((await request(api, 'POST', { action: 'unexpected' })).status, 400);
  assert.equal((await fetch(api, { method: 'POST', body: 'install' })).status, 415);
  assert.equal((await fetch(api, { method: 'POST', headers: {origin:'https://example.org', 'content-type':'application/json'},
    body: JSON.stringify({action:'install'}) })).status, 403);
  assert.deepEqual(calls, ['status', 'check', 'install']);
});

async function send(url, sessionId, text) {
  const response = await request(url, 'POST', { sessionId, text });
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true });
}

async function history(app, sessionId, after = 0) {
  const response = await fetch(app.api + '?' + new URLSearchParams({ sessionId, after }));
  assert.equal(response.status, 200);
  return response.json();
}

async function waitFor(read, description) {
  const deadline = Date.now() + 8_000;
  do {
    const result = await read();
    if (result) return result;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

function optionNumber(reply, label) {
  const footer = reply.slice(reply.lastIndexOf('\n\n---\n\n'));
  assert.match(footer,/^\| 输入 \| 操作 \|$/m);
  const tables = reply.split('\n\n').filter(block => /^\| (?:编号|输入) \| /.test(block));
  const lines = tables.flatMap(table => table.split('\n').slice(2));
  const option = lines.map(line => /^\|\s*`(\d+)`\s*\|\s*((?:\\.|[^\\|])*)\|/.exec(line))
    .find(match => match && match[2].includes(label));
  assert.ok(option, 'Missing menu option: ' + label);
  return option[1];
}

async function enterExistingChat(replyTo, title) {
  let reply = await replyTo('2');
  for (const label of ['工作项目', title, '继续对话']) {
    reply = await replyTo(optionNumber(reply, label));
  }
}

test('simulated edits and progress use Codex without office credentials and stay isolated from same-named callbacks', async t => {
  const id = ' 群组 & 频道/01 ';
  const threads = ['sim-thread', 'office-thread'].map((name, index) => ({
    id: name, title: name, cwd: '/workspace', projectId: 'p', status: 'idle', updatedAt: 10 - index,
  }));
  const edits = [];
  const deliveries = [];
  const gate = Promise.withResolvers();
  let generating = false;
  const codex = {
    async listProjects() { return [{ id: 'p', name: '工作项目', roots: ['/workspace'] }]; },
    async listThreads() { return threads; },
    async getThread(threadId) {
      const active = threadId === 'sim-thread' && generating;
      return { ...threads.find(thread => thread.id === threadId), status: active ? 'active' : 'idle',
        turns: [{ id: 'turn1', status: active ? 'inProgress' : 'completed', progress: active ? '正在编辑文档' : '' }] };
    },
    async sendTurn(threadId, text) {
      edits.push([threadId, text]);
      if (threadId === 'sim-thread') { generating = true; await gate.promise; generating = false; }
      return '**已完成** ' + text;
    },
  };
  const { app } = await fixture(t, {
    codex, release: gate.resolve,
    deliver: async (_settings, sessionId, text) => { deliveries.push({ sessionId, text }); },
  });
  assert.deepEqual(await history(app, id), { messages: [], pending: false, hasMore: false });
  const inputs = [];
  let cursor = 0;
  async function simulatorReply(text) {
    inputs.push(text);
    await send(app.api, id, text);
    const row = await waitFor(async () => {
      const page = await history(app, id, cursor);
      return page.messages.find(m => m.role === 'assistant');
    }, 'simulator menu reply');
    cursor = row.id;
    return row.text;
  }
  const main = await simulatorReply('00');
  assert.deepEqual(['最近对话','选择对话','新对话'].map(label => optionNumber(main,label)), ['1','2','3']);
  await enterExistingChat(simulatorReply, 'sim-thread');
  assert.deepEqual(edits, []);
  inputs.push('模拟修改');
  await send(app.api, id, '模拟修改');
  await waitFor(() => edits.length === 1, 'simulated edit to start');
  const active = await history(app, id);
  assert.equal(active.pending, true);
  assert.deepEqual(active.messages.filter(m => m.role === 'user').map(m => m.text), inputs);
  const lastSeen = active.messages.at(-1).id;
  await send(app.api, id, '进展');
  await waitFor(async () => {
    const page = await history(app, id, lastSeen);
    return page.pending && page.messages.some(m => m.role === 'assistant' && m.text.includes('正在编辑文档'));
  }, 'simulator progress before turn completion');
  gate.resolve();
  const completed = await waitFor(async () => {
    const page = await history(app, id);
    return !page.pending && page.messages.at(-1)?.text.includes('**已完成** 模拟修改') && page;
  }, 'simulated turn completion');
  assert.deepEqual(deliveries, []);
  assert.deepEqual((await history(app, 'another')).messages, []);
  const settings = await request(app.origin + '/api/settings', 'PUT', { url: 'http://127.0.0.1', appId: 'test', token: 'secret' });
  assert.equal(settings.status, 200);
  const { callbackUrl } = await settings.json();
  await send(callbackUrl, id, '检查办公会话是否已选择对话');
  await waitFor(() => deliveries.length === 1, 'office reply');
  assert.equal(optionNumber(deliveries[0].text, '最近对话'), '1');
  await enterExistingChat(async text => {
    const before = deliveries.length;
    await send(callbackUrl, id, text);
    return waitFor(() => deliveries[before]?.text, 'office menu reply');
  }, 'office-thread');
  await send(callbackUrl, id, '办公修改');
  await waitFor(() => deliveries.at(-1)?.text.includes('**已完成** 办公修改'), 'office edit to finish');
  assert.deepEqual(await history(app, id), completed);
  // Keep exercising the simulator after a real destination has been configured.
  await send(app.api, id, '再次模拟修改');
  const officeReplyCount = deliveries.length;
  await waitFor(async () => (await history(app, id)).messages.at(-1)?.text.includes('**已完成** 再次模拟修改'), 'second simulated edit');
  assert.deepEqual(edits, [['sim-thread', '模拟修改'], ['office-thread', '办公修改'], ['sim-thread', '再次模拟修改']]);
  assert.equal(deliveries.length, officeReplyCount);
  assert.ok(deliveries.every(m => m.sessionId === id && !m.text.includes('模拟修改')));
});

test('simulator validates inputs and preserves ordered, cursor-paginated history across a restart', async t => {
  const env = await fixture(t);
  const sessionId = 'cursor-check';
  const api = env.app.api;
  for (const body of [{ text: '帮助' }, { sessionId, text: ' ' }, { sessionId: 22, text: '帮助' }]) {
    assert.equal((await request(api, 'POST', body)).status, 400);
  }
  for (const query of ['', '?sessionId=cursor-check&after=-1', '?sessionId=cursor-check&after=abc']) {
    assert.equal((await fetch(api + query)).status, 400);
  }
  assert.equal((await fetch(env.app.callbackOrigin + '/api/simulator/messages?sessionId=cursor-check')).status, 404);
  const texts = Array.from({ length: 51 }, (_, i) => '/unknown ' + i);
  const startedAt = Date.now();
  for (const text of texts) await send(api, sessionId, text);
  const first = await waitFor(async () => {
    const page = await history(env.app, sessionId);
    return !page.pending && page;
  }, 'all simulated replies');
  assert.equal(first.messages.length, 100);
  assert.equal(first.hasMore, true);
  await env.restart();
  assert.deepEqual(await history(env.app, sessionId), first);
  const last = await history(env.app, sessionId, first.messages.at(-1).id);
  assert.equal(last.messages.length, 2);
  assert.equal(last.hasMore, false);
  assert.equal(last.pending, false);
  const rows = [...first.messages, ...last.messages];
  assert.deepEqual(rows.filter(m => m.role === 'user').map(m => m.text), texts);
  assert.equal(rows.filter(m => m.role === 'assistant').length, 51);
  for (const [i, row] of rows.entries()) {
    assert.ok(Number.isSafeInteger(row.id) && row.id > (rows[i - 1]?.id ?? 0));
    assert.ok(Number.isSafeInteger(row.createdAt) && row.createdAt >= startedAt && row.createdAt <= Date.now());
  }
  assert.deepEqual(await history(env.app, sessionId, rows.at(-1).id), { messages: [], pending: false, hasMore: false });
});
