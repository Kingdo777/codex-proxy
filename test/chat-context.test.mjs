import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatHandler } from '../src/chat.mjs';

const usageAction = '压缩上下文 · 149K / 160K tokens（93%）';
const threadId = 'same-id-on-both-hosts';

function host(title, updatedAt, contextUsage) {
  const thread = { id: threadId, title, status: 'idle', model: 'gpt-current', updatedAt, contextUsage, turns: [
    { status: 'completed', userText: '早先的任务', assistantText: '早先的回复' },
    { status: 'completed', userText: '最新任务', assistantText: '最新回复' },
  ] };
  const fixture = { thread, visible: true, calls: [], compactResult: { status: 'started' }, replyUsage: null };
  const client = {
    listRecentThreads: async () => ({ threads: fixture.visible ? [thread] : [], nextCursor: null }),
    isVisibleThread: async id => fixture.visible && id === threadId,
    getThread: async (id, { limit }) => {
      assert.equal(id, threadId);
      return { ...thread, turns: thread.turns.slice(-limit), hasMoreTurns: limit < thread.turns.length };
    },
    async compactThread(id) {
      fixture.calls.push(['compact', id]);
      if (fixture.compactResult instanceof Error) throw fixture.compactResult;
      return fixture.compactResult;
    },
    listModels: async () => [{ id: 'm', name: 'Model' }],
    async sendTurn(id, text) {
      fixture.calls.push(['prompt', id, text]);
      return '~~~js\nconst answer = 42;';
    },
    peekContextUsage(id) {
      fixture.calls.push(['usage', id]);
      return fixture.replyUsage;
    },
  };
  return { fixture, client };
}

function setup() {
  const hosts = {
    local: host('本地任务', 20, { used: 149000, limit: 160000 }),
    remote: host('远程任务', 10, { used: 1000, limit: 4000 }),
  };
  const sessions = new Map();
  const replies = [];
  const handler = createChatHandler({
    codex: {
      listConnections: () => [{ id: 'local', name: '本机' }, { id: 'remote', name: '开发机' }],
      forConnection: id => hosts[id].client,
    },
    getSession: id => sessions.get(id),
    saveSession: (id, state) => sessions.set(id, structuredClone(state)),
    send: (id, text) => replies.push(text),
    runPrompt: operation => operation(),
  });
  async function send(...messages) {
    for (const text of messages) await handler({ sessionId: 'office', text });
    return replies.at(-1);
  }
  return { send, sessions, local: hosts.local.fixture, remote: hosts.remote.fixture };
}

test('numeric and slash compaction target the selected host in details and conversation mode', async () => {
  const { send, local, remote } = setup();
  const detail = await send('1', '1');
  assert.ok(detail.includes('| `5` | ' + usageAction + ' |'));
  assert.match(detail, /^\| `6` \| 切换模型 · gpt-current \|$/m);
  assert.doesNotMatch(detail.split('**可输入')[0], /上下文|模型|对话状态|进展/);
  const submitted = await send('5');
  assert.match(submitted, /已提交上下文压缩/);
  assert.doesNotMatch(submitted, /已完成/);
  for (const [status, label] of [
    ['started', '已提交'], ['inProgress', '压缩中'], ['unknown', '等待 Codex 确认结果'],
    ['failed', '失败'], ['interrupted', '已中断'], ['completed', '已完成'],
  ]) {
    local.thread.compactionStatus = status;
    assert.ok((await send('1')).includes(usageAction + ' · ' + label));
  }
  assert.deepEqual(local.calls, [['compact', threadId]]);

  const talk = await send('00', '1', '2', '3');
  assert.ok(talk.includes('| `5` | 压缩上下文 · 1K / 4K tokens（25%） |'));
  assert.match(talk, /^\| `3` \| 切换模型 · gpt-current \|$/m);
  remote.compactResult = new Error('当前对话正在执行任务');
  assert.match(await send('/compact'), /操作未完成[\s\S]*当前对话正在执行任务/);
  remote.compactResult = { status: 'completed' };
  assert.match(await send('5'), /上下文压缩已完成/);
  assert.deepEqual(remote.calls, [['compact', threadId], ['compact', threadId]]);
  assert.deepEqual(local.calls, [['compact', threadId]]);
});

test('stale selections cannot compact an archived chat or another host with the same ID', async () => {
  const { send, local, remote, sessions } = setup();
  await send('1', '2');
  const detail = structuredClone(sessions.get('office'));
  await send('3');
  const talk = structuredClone(sessions.get('office'));
  remote.visible = false;
  for (const [state, input] of [[detail, '/compact'], [talk, '5']]) {
    sessions.set('office', state);
    const fallback = await send(input);
    assert.match(fallback, /已不在可见列表/);
    assert.match(fallback, /本地任务 \| 本机 Codex（本地） \| 空闲/);
    assert.doesNotMatch(fallback, /远程任务|压缩已完成|已提交上下文压缩/);
  }
  assert.deepEqual([local.calls, remote.calls], [[], []]);
});

test('restored menus append compaction without changing choices 1 through 4 or the selected model', async () => {
  const { send, sessions, local } = setup();
  await send('1', '1', '3');
  const saved = sessions.get('office');
  saved.menuVersion = 4;
  saved.models = { local: { [threadId]: 'previous-model' } };
  for (const frame of saved.stack.filter(({ screen }) => ['detail', 'talk'].includes(screen))) {
    frame.options = frame.options.slice(0, 4);
  }
  const talk = await send('1');
  assert.match(talk, /^\| `3` \| 切换模型 · gpt-current · 下轮：previous-model \|$/m);
  const options = screen => sessions.get('office').stack.find(frame => frame.screen === screen).options.map(o => o.action);
  assert.deepEqual(options('talk'), ['status', 'history', 'models', 'rename', 'compact']);
  assert.deepEqual(options('detail'), ['status', 'history', 'continue', 'rename', 'compact', 'models']);
  assert.match(await send('3'), /\*\*对话模型/);
  assert.match(await send('0', '0', '4'), /\*\*重命名对话\*\*/);
  assert.deepEqual(local.calls, []);
});

test('history contains only the turn content and replies attach final usage to their own host’s compact action', async () => {
  const { send, local, remote } = setup();
  const latest = await send('1', '1', '2');
  assert.match(latest, /最近一轮（已完成）/);
  assert.doesNotMatch(latest, /149K|上下文/);
  assert.equal(await send('/compact'), latest);
  const previous = await send('1');
  assert.match(previous, /早先的回复/);
  assert.doesNotMatch(previous, /上下文：|149K/);
  const unavailable = await send('00', '1', '2', '3', '请继续');
  assert.match(unavailable, /^\| `5` \| 压缩上下文 \|$/m);
  remote.replyUsage = { used: 149000, limit: 160000 };
  const answer = await send('继续下一项');
  assert.ok(answer.includes('开发机 / 远程任务'));
  assert.ok(answer.includes('~~~js\nconst answer = 42;\n~~~\n\n---\n\n**可输入'));
  assert.ok(answer.includes('| `5` | ' + usageAction + ' |'));
  assert.deepEqual(remote.calls, [
    ['prompt', threadId, '请继续'], ['usage', threadId], ['prompt', threadId, '继续下一项'], ['usage', threadId],
  ]);
  assert.deepEqual(local.calls, []);
});

test('mobile shortcuts refresh details without advancing a form or sending a prompt', async () => {
  const { send, local, remote, sessions } = setup();
  await send('/scene', '2', '1', '1');
  local.thread.contextUsage = {used:2000, limit:4000};
  const expanded = await send('？');
  assert.match(expanded, /`5` 压缩上下文 · 2K \/ 4K tokens（50%）/);
  assert.match(expanded, /`6` 切换模型 · gpt-current/);
  await send('6', '1');
  assert.match(await send('?'), /`6` 切换模型 · gpt-current · 下轮：m/);
  await send('4');
  assert.match(await send('/shortcuts'), /新名称 重命名当前对话/);
  assert.equal(sessions.get('office').stack.at(-1).screen, 'rename');
  assert.match(await send('0', '3', '查看快捷指令'), /文字 继续对话/);
  assert.deepEqual(local.calls, []);
  assert.match(await send('/say ?'), /`\?` 查看快捷指令$/);
  assert.deepEqual(local.calls, [['prompt', threadId, '?'], ['usage', threadId]]);
  assert.deepEqual(remote.calls, []);
});
