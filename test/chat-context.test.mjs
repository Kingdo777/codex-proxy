import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatHandler } from '../src/chat.mjs';

const usageLine = '上下文用量：149K / 160K tokens（93%）';
const threadId = 'same-id-on-both-hosts';

function host(title, updatedAt, contextUsage) {
  const thread = { id: threadId, title, status: 'idle', model: 'gpt-current', updatedAt, contextUsage, turns: [
    { status: 'completed', userText: '早先的任务', assistantText: '早先的回复' },
    { status: 'completed', userText: '最新任务', assistantText: '最新回复' },
  ] };
  const fixture = { thread, visible: true, calls: [], compactResult: { status: 'started' }, models:[{ id:'m', name:'Model' }] };
  const client = {
    listRecentThreads: async () => ({ threads: fixture.visible ? [thread] : [], nextCursor: null }),
    isVisibleThread: async id => fixture.visible && id === threadId,
    getThread: async (id, { limit }) => {
      assert.equal(id, threadId);
      if (fixture.readFailure) throw fixture.readFailure;
      return { ...thread, turns: thread.turns.slice(-limit), hasMoreTurns: limit < thread.turns.length };
    },
    async compactThread(id) {
      fixture.calls.push(['compact', id]);
      if (fixture.compactResult instanceof Error) throw fixture.compactResult;
      fixture.onCompact?.();
      thread.compactionStatus = fixture.compactResult.status;
      return fixture.compactResult;
    },
    listModels: async () => {
      if (fixture.catalogueFailure) throw fixture.catalogueFailure;
      fixture.afterCatalogueRead?.();
      return fixture.models;
    },
    async sendTurn(id, text) {
      fixture.calls.push(['prompt', id, text]);
      return '~~~js\nconst answer = 42;';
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

test('opening or refreshing context only reads the selected host, and the separate compress action refreshes its report', async () => {
  const { send, local, remote } = setup();
  const detail = await send('1', '1');
  assert.ok(detail.includes('| `5` | 查看上下文 |'));
  assert.match(detail, /^\| `6` \| 查看\/切换模型 \|$/m);
  assert.doesNotMatch(detail.split('**可输入')[0], /上下文|模型|对话状态|进展/);
  const context = await send('5');
  assert.ok(context.includes(usageLine));
  assert.match(context, /^\| `1` \| 压缩上下文 \|$/m);
  assert.deepEqual(local.calls, []);
  const submitted = await send('1');
  assert.match(submitted, /已提交上下文压缩/);
  assert.doesNotMatch(submitted, /已完成/);
  for (const [status, label] of [
    ['started', '已提交'], ['inProgress', '压缩中'], ['unknown', '等待 Codex 确认结果'],
    ['failed', '失败'], ['interrupted', '已中断'], ['completed', '已完成'],
  ]) {
    local.thread.compactionStatus = status;
    assert.ok((await send('查看上下文')).includes('压缩状态：' + label));
  }
  assert.deepEqual(local.calls, [['compact', threadId]]);

  const talk = await send('00', '1', '2', '3');
  assert.ok(talk.includes('| `5` | 查看上下文 |'));
  assert.match(talk, /^\| `3` \| 查看\/切换模型 \|$/m);
  assert.match(await send('/compact'), /上下文用量：1K \/ 4K tokens（25%）/);
  assert.deepEqual(remote.calls, []);
  remote.compactResult = new Error('当前对话正在执行任务');
  assert.match(await send('/compact'), /操作未完成[\s\S]*当前对话正在执行任务/);
  remote.compactResult = { status: 'completed' };
  remote.onCompact = () => { remote.thread.contextUsage = {used:200,limit:4000}; };
  assert.match(await send('1'), /上下文压缩已完成[\s\S]*200 \/ 4K tokens（5%）[\s\S]*压缩状态：已完成/);
  assert.deepEqual(remote.calls, [['compact', threadId], ['compact', threadId]]);
  assert.deepEqual(local.calls, [['compact', threadId]]);
});

test('stale selections cannot compact an archived chat or another host with the same ID', async () => {
  const { send, local, remote, sessions } = setup();
  await send('1', '2');
  const detail = structuredClone(sessions.get('office'));
  await send('3');
  const talk = structuredClone(sessions.get('office'));
  await send('/compact');
  const context = structuredClone(sessions.get('office'));
  remote.visible = false;
  for (const [state, input] of [[detail, '/compact'], [talk, '5'], [context, '1']]) {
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
  assert.match(talk, /^\| `3` \| 查看\/切换模型 \|$/m);
  const options = screen => sessions.get('office').stack.find(frame => frame.screen === screen).options.map(o => o.action);
  assert.deepEqual(options('talk'), ['status', 'history', 'models', 'rename', 'context']);
  assert.deepEqual(options('detail'), ['status', 'history', 'continue', 'rename', 'context', 'models']);
  assert.match(await send('3'), /当前模型：gpt-current[\s\S]*下轮模型：previous-model[\s\S]*若要切换，选择下列模型。/);
  assert.match(await send('0', '0', '4'), /\*\*重命名对话\*\*/);
  assert.deepEqual(local.calls, []);
});

test('history and final replies keep Markdown intact, and the context screen reads the latest usage on the same host', async () => {
  const { send, local, remote } = setup();
  const latest = await send('1', '1', '2');
  assert.match(latest, /最近一轮（已完成）/);
  assert.doesNotMatch(latest, /149K|上下文/);
  assert.equal(await send('/compact'), latest);
  const previous = await send('1');
  assert.match(previous, /早先的回复/);
  assert.doesNotMatch(previous, /上下文：|149K/);
  const unavailable = await send('00', '1', '2', '3', '请继续');
  assert.match(unavailable, /^\| `5` \| 查看上下文 \|$/m);
  remote.thread.contextUsage = { used: 149000, limit: 160000 };
  const answer = await send('继续下一项');
  assert.ok(answer.includes('开发机 / 远程任务'));
  assert.ok(answer.includes('~~~js\nconst answer = 42;\n~~~\n\n---\n\n**可输入'));
  assert.doesNotMatch(answer, /149K|上下文用量/);
  assert.ok((await send('5')).includes(usageLine));
  assert.deepEqual(remote.calls, [['prompt', threadId, '请继续'], ['prompt', threadId, '继续下一项']]);
  assert.deepEqual(local.calls, []);
});

test('mobile shortcuts refresh details without advancing a form or sending a prompt', async () => {
  const { send, local, remote, sessions } = setup();
  await send('/scene', '2', '1', '1');
  local.thread.contextUsage = {used:2000, limit:4000};
  const expanded = await send('？');
  assert.match(expanded, /`5` 查看上下文/);
  assert.match(expanded, /`6` 查看\/切换模型/);
  const context = await send('5');
  assert.match(context, /上下文用量：2K \/ 4K tokens（50%）[\s\S]*`1` 压缩上下文/);
  assert.doesNotMatch(context, /`\?` 查看快捷指令/);
  assert.match(await send('?'), /上下文用量：2K \/ 4K tokens（50%）/);
  await send('0', '6');
  assert.match(await send('?'), /当前模型：gpt-current[\s\S]*若要切换，选择下列模型。/);
  await send('1');
  assert.match(await send('6'), /当前模型：gpt-current[\s\S]*下轮模型：m/);
  await send('0','4');
  assert.match(await send('/shortcuts'), /新名称 重命名当前对话/);
  assert.equal(sessions.get('office').stack.at(-1).screen, 'rename');
  assert.match(await send('0', '3', '查看快捷指令'), /文字 继续对话/);
  assert.deepEqual(local.calls, []);
  assert.match(await send('/say ?'), /`\?` 查看快捷指令$/);
  assert.deepEqual(local.calls, [['prompt', threadId, '?']]);
  assert.deepEqual(remote.calls, []);
});

test('an old open model menu preserves its numbered selections, rejects a removed model and keeps each host’s override separate', async () => {
  const { send, local, remote, sessions } = setup();
  local.models.push({id:'another',name:'Another'});
  await send('1','1','6');
  const saved = sessions.get('office');
  const frame = saved.stack.at(-1);
  frame.body = '**对话模型**\n\n选中的模型将在下一轮对话生效。';
  delete frame.contentLayout;
  local.models.reverse();
  await send('1');
  assert.equal(sessions.get('office').models.local[threadId], 'm');
  sessions.set('office', structuredClone(saved));
  assert.match(await send('无效输入'), /当前模型：gpt-current[\s\S]*若要切换，选择下列模型。/);
  sessions.set('office', structuredClone(saved));
  local.models = [{id:'another',name:'Another'}];
  assert.match(await send('1'), /此模型已不在可选列表中[\s\S]*Another/);
  assert.equal(sessions.get('office').models.local?.[threadId],undefined);
  await send('1');
  remote.thread.model = 'remote-model';
  assert.match(await send('00','1','2','3','3'), /当前模型：remote-model/);
  assert.doesNotMatch(await send('?'), /下轮模型：another/);
  assert.deepEqual([local.calls, remote.calls],[[],[]]);
});

test('a compact accepted before a refresh error is acknowledged once and a subsequent read recovers its usage', async () => {
  const { send, local } = setup();
  await send('1','1','压缩');
  assert.deepEqual(local.calls, []);
  local.onCompact = () => { local.readFailure = new Error('用量读取超时'); };
  assert.match(await send('1'), /已提交上下文压缩[\s\S]*压缩状态：已提交[\s\S]*用量读取超时/);
  delete local.readFailure;
  local.thread.compactionStatus = 'completed';
  local.thread.contextUsage = {used:500,limit:1000};
  assert.match(await send('查看上下文'), /500 \/ 1K tokens（50%）[\s\S]*压缩状态：已完成/);
  assert.deepEqual(local.calls, [['compact',threadId]]);
});

test('a remote catalogue failure preserves its thread model; a failed thread read or lost visibility cannot select a model', async () => {
  const { send, remote, sessions } = setup();
  await send('1','2');
  remote.thread.model = 'remote-actual';
  remote.catalogueFailure = new Error('远程目录超时');
  const partial = await send('6');
  assert.match(partial, /当前模型：remote-actual[\s\S]*无法读取可选模型：远程目录超时/);
  assert.doesNotMatch(partial, /若要切换|\| `1`/);
  remote.readFailure = new Error('对话读取失败');
  const offline = await send('查看模型');
  assert.match(offline, /当前模型：暂时无法读取[\s\S]*对话读取失败[\s\S]*远程目录超时/);
  delete remote.catalogueFailure;
  const hidden = await send('查看模型');
  assert.doesNotMatch(hidden, /remote-actual|若要切换|\| `1`/);
  delete remote.readFailure;
  assert.match(await send('查看模型'), /\| `1` \| Model/);
  remote.afterCatalogueRead = () => { remote.visible = false; };
  assert.match(await send('1'), /已归档或不可用/);
  assert.equal(sessions.get('office').models.remote?.[threadId], undefined);
});
