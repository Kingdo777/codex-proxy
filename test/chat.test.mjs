import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatHandler, isChatPrompt, isProgressQuery, withMenu } from '../src/chat.mjs';
import { readHistory, statusOf, threadStatus } from '../src/chat-data.mjs';

function host(name) {
  const projects = [{ id: 'p', name: name + '项目', roots: ['/projects/sample'] }];
  const threads = [
    { id: 't', title: name + '任务', cwd: '/projects/sample/src', updatedAt: 22, status: 'notLoaded' },
    { id: 'u', title: name + '第二个任务', cwd: '/projects/sample', updatedAt: 15, status: 'idle' },
  ];
  const turns = [
    { id: 'old', status: 'completed', userText: '第一问', assistantText: '第一轮答复' },
    { id: 'latest', status: 'interrupted', userText: '第二问', progress: '运行验证' },
  ];
  const writes = [];
  const api = {
    listProjects: async () => projects,
    listThreads: async () => threads,
    getThread: async (id, { limit = 10 } = {}) => ({
      ...threads.find(t => t.id === id), turns: turns.slice(-limit), hasMoreTurns: turns.length > limit,
    }),
    listModels: async () => [{ id: 'alpha', name: 'Alpha', isDefault: true }],
    async createProject(input) {
      writes.push({ create: input });
      const project = { id: 'p' + projects.length, name: input.name, roots: [input.path] };
      projects.push(project);
      return project;
    },
    async createThread(input) {
      writes.push({ thread: input });
      const thread = { id: 'new-' + threads.length, title: '新对话', status: 'idle', ...input };
      threads.push(thread);
      return thread;
    },
    async sendTurn(id, text, { model }) {
      writes.push({ id, text, model });
      return '已经完成。';
    },
    async steerTurn(id, text, expected) {
      writes.push({ steer: id, text, expected });
    },
  };
  return { api, projects, threads, turns, writes };
}

function fixture() {
  const local = host('本地'), remote = host('远程');
  const sessions = new Map();
  const messages = [];
  const notices = [];
  const connections = [{ id: 'local', name: '本机' }, { id: 'remote', name: '开发机' }];
  const codex = {
    listConnections: () => connections,
    forConnection: id => ({ local, remote }[id].api),
  };
  const handler = createChatHandler({
    codex,
    getSession: id => sessions.get(id),
    saveSession: (id, value) => sessions.set(id, structuredClone(value)),
    send: (id, text) => messages.push({ id, text }),
    sendProgress: (id, text) => notices.push({ id, text }),
    runPrompt: operation => operation(),
  });
  async function send(text, sessionId = 'test') {
    await handler({ text, sessionId });
    const result = messages.at(-1);
    assert.equal(result.id, sessionId);
    assert.match(result.text, /\n\n---\n\n\*\*可输入/);
    return result.text;
  }
  async function sequence(inputs) {
    let last;
    for (const input of inputs) last = await send(input);
    return last;
  }
  return { local, remote, send, sequence, sessions, notices, connections };
}

const menu = text => text.slice(text.lastIndexOf('\n\n---\n\n'));

test('read-only numeric navigation, history, precise external status, back, and stable list indexes', async () => {
  const f = fixture();
  f.sessions.set('test', { threadId: 't', models: { t: 'previous' } });
  const main = await f.send('旧会话继续修改');
  assert.match(main, /`1` 查看/);
  assert.match(main, /`2` 交互/);
  assert.equal(menu(await f.send('003')), menu(main));
  const projects = await f.send('1');
  assert.match(projects, /本地项目 · 2 条对话/);
  const chats = await f.send('1');
  assert.match(chats, /`1` 本地任务/);
  f.local.threads[1].updatedAt = 30;
  const summary = await f.send('3');
  assert.match(summary, /本地任务\*\* · 记录未确认结束/);
  assert.match(summary, /第二个任务\*\* · 空闲/);
  const detail = await f.send('1');
  assert.match(detail, /^\*\*本地任务\*\*\n\n---\n\n对话状态：/);
  assert.match(detail, /记录未确认结束/);
  assert.match(detail, /只读对话/);
  assert.equal(await f.send('修改源代码'), detail);
  assert.equal(menu(await f.send('/model 1')), menu(detail));
  const latest = await f.send('2');
  assert.match(latest, /^\*\*本地任务 · 最近一轮\*\*\n\n---\n\n\*\*你\*\*\n\n第二问/);
  assert.match(latest, /运行验证\n\n---\n\n本轮状态：记录未确认结束\n\n---\n\n\*\*可输入/);
  const older = await f.send('1');
  assert.match(older, /^\*\*本地任务 · 倒数第 2 轮\*\*\n\n---\n\n\*\*你\*\*\n\n第一问/);
  assert.match(older, /第一轮答复\n\n---\n\n\*\*可输入/);
  assert.doesNotMatch(older, /本轮状态/);
  assert.equal(await f.send('1'), latest);
  assert.equal(await f.send('记录2'), older);
  assert.equal(menu(await f.send('0')), menu(detail));
  assert.equal(menu(await f.send('0')), menu(chats));
  assert.equal(menu(await f.send('0')), menu(projects));
  assert.equal(menu(await f.send('00')), menu(main));
  assert.deepEqual(f.local.writes, []);
});

test('status names distinguish live observation, confirmed last turns, projected interruption and unread history', async () => {
  const rows = [
    ['active','failed',null,'进行中'], ['idle','completed',null,'空闲'], ['systemError','completed',null,'系统错误'],
    ['notLoaded','completed',null,'最近一轮已完成'], ['notLoaded','failed',null,'最近一轮失败'],
    ['notLoaded','interrupted',123,'最近一轮已中断'], ['notLoaded','interrupted',null,'记录未确认结束'],
    ['notLoaded','inProgress',null,'记录未确认结束'], ['notLoaded','empty',null,'暂无对话记录'],
    ['notLoaded',null,null,'未加载'], [null,null,null,'未接入'],
  ];
  for (const [status,lastTurnStatus,lastTurnCompletedAt,label] of rows) {
    const thread = {status:{type:status},lastTurnStatus,lastTurnCompletedAt,title:'测试'};
    assert.equal(threadStatus(thread),label);
    assert.match(statusOf(thread),new RegExp('对话状态：'+label));
  }
  const thread = {status:'notLoaded',title:'外部记录',turns:[{status:'interrupted',completedAt:null}]};
  const api = { getThread:async()=>thread };
  assert.match((await readHistory(api,'id')).body,/本轮状态：记录未确认结束/);
  thread.turns[0].completedAt=123;
  assert.match((await readHistory(api,'id')).body,/本轮状态：已中断/);
});

test('history keeps a streaming code block separate from the turn status and handles empty records', async () => {
  const thread = { title: '测试', status: 'active', turns: [] };
  const api = { getThread: async () => thread };
  const read = async page => (await readHistory(api, 'id', page)).body;
  assert.equal(await read(), '**测试**\n\n---\n\n暂无对话记录。');
  thread.turns.push({ status: 'completed' }, { status: 'inProgress', liveText: '~~~js\nconst n = 1;' });
  assert.match(await read(), /~~~js\nconst n = 1;\n~~~\n\n---\n\n本轮状态：进行中$/);
  assert.equal(await read('2'), '**测试 · 倒数第 2 轮**\n\n---\n\n本轮暂无消息内容。');
  thread.turns.at(-1).liveText = '';
  assert.equal(await read(), '**测试 · 最近一轮**\n\n---\n\n本轮状态：进行中');
});

test('an office project fetches last turns for unread entries on the selected page only', async () => {
  const f = fixture();
  for (let i=0; i<12; i++) f.local.threads.push({id:'more'+i,cwd:'/projects/sample',status:'notLoaded'});
  const queries = [];
  f.local.api.lastTurnStatuses = async threads => {
    queries.push(threads.map(t=>t.id));
    return threads.map(t=>({...t,lastTurnStatus:'completed'}));
  };
  const first = await f.sequence(['1','1']);
  assert.match(first,/本地任务 · 最近一轮已完成/);
  assert.equal(queries[0].length,7);
  const second = await f.send('9');
  assert.match(second,/最近一轮已完成/);
  assert.equal(queries[1].length,6);
  assert.equal(new Set(queries.flat()).size,13);
});

test('interact resumes a selected conversation, scopes the model and prompt to its host, and never routes from read shortcuts', async () => {
  const f = fixture();
  await f.sequence(['2', '1', '1', '1', '3', '1']);
  assert.match(await f.send('继续执行'), /已经完成/);
  assert.deepEqual(f.local.writes, [{ id: 't', text: '继续执行', model: 'alpha' }]);
  assert.match(f.notices[0].text, /已开始处理[\s\S]*\n\n---\n\n/);
  assert.equal(isChatPrompt('继续', f.sessions.get('test')), true);
  assert.equal(isChatPrompt('1', f.sessions.get('test')), false);
  assert.equal(isProgressQuery('1', f.sessions.get('test')), true);
  await f.sequence(['00', '2', '3', '1', '1', '1', '1', '//format']);
  assert.deepEqual(f.remote.writes, [{ id: 't', text: '/format', model: undefined }]);
  await f.sequence(['/projects', '选择项目 1', '选择对话 1', '普通文字']);
  assert.equal(isChatPrompt('继续', f.sessions.get('test')), false);
  assert.equal(f.remote.writes.length, 1);
  assert.match(await f.send('/status'), /远程任务/);
  await f.sequence(['00', '1', '2', '1', '1', '1']);
  assert.match(await f.send('/status'), /远程任务/);
  assert.match(await f.send('继续', 'second-office-session'), /Codex 主菜单/);
});

test('remote menus discover new hosts and never send old selections or prompts to a replacement host', async () => {
  const f = fixture();
  const remote = f.connections.pop();
  assert.match(await f.sequence(['2', '3']), /尚未发现远程连接/);
  f.connections.push(remote);
  const changed = await f.send('1');
  assert.match(changed, /远程连接列表已更新/);
  assert.match(menu(changed), /`1` 开发机/);
  await f.sequence(['1', '1', '1', '1']);
  f.connections.splice(1, 1, { id:'other', name:'另一台主机' });
  const removed = await f.send('继续修改');
  assert.match(removed, /原连接已不在 Codex/);
  assert.match(menu(removed), /`1` 另一台主机/);
  assert.doesNotMatch(menu(removed), /开发机|直接发文字/);
  assert.deepEqual(f.local.writes, []);
  assert.deepEqual(f.remote.writes, []);
});

test('a new chat requires a project, and project creation validates the directory on the selected host', async () => {
  const f = fixture();
  const target = await f.send('2');
  assert.doesNotMatch(target, /直接与 Codex 对话/);
  assert.match(target, /`2` 创建项目/);
  const enterPath = await f.sequence(['3', '1', '2']);
  assert.equal(menu(await f.send('relative/project')), menu(enterPath));
  assert.equal(f.remote.writes.length, 0);
  assert.match(await f.send('/srv/dev/reports'), /使用目录名「reports」创建/);
  assert.match(await f.send('1'), /项目已创建/);
  await f.send('1');
  await f.send('开始项目任务');
  assert.deepEqual(f.remote.writes, [
    { create: { name: 'reports', path: '/srv/dev/reports' } },
    { thread: { projectId: 'p1', cwd: '/srv/dev/reports' } },
    { id: 'new-2', text: '开始项目任务', model: undefined },
  ]);
  await f.sequence(['00', '2', '2', '无项目消息']);
  assert.deepEqual(f.local.writes, []);
  await f.sequence(['00', '2', '2', '1', 'C:\\work\\demo', '自选名称']);
  assert.deepEqual(f.local.writes.at(-1), { create: { name: '自选名称', path: 'C:\\work\\demo' } });
  await f.sequence(['00', '2', '2', '2', '1', '/srv/remotenew', '1']);
  assert.deepEqual(f.remote.writes.at(-1), { create: { name: 'remotenew', path: '/srv/remotenew' } });
});

test('live reads preserve text and markdown, steering targets the active turn, and the finished reply uses the latest menu', async () => {
  const f = fixture();
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.local.api.sendTurn = async () => {
    f.local.threads[0].status = 'active';
    f.local.turns.at(-1).liveText = '部分答案\n\n```js\nconst number = 1;';
    started.resolve();
    await gate.promise;
    return '最终答复';
  };
  await f.sequence(['2', '1', '1', '1']);
  const pending = f.send('开始处理');
  await started.promise;
  const partial = await f.send('1');
  assert.match(partial, /部分答案\n\n```js\nconst number = 1;\n```\n\n---/);
  assert.match(await f.send('补充要求'), /已追加提示/);
  assert.deepEqual(f.local.writes, [{ steer: 't', text: '补充要求', expected: 'latest' }]);
  const main = await f.send('00');
  gate.resolve();
  const done = await pending;
  assert.match(done, /本机 \/ 本地项目 \/ 本地任务[\s\S]*最终答复/);
  assert.equal(menu(done), menu(main));
  assert.equal(isChatPrompt('继续', f.sessions.get('test')), false);
  assert.match(withMenu('~~~yaml\nx: true', undefined), /\n~~~\n\n---/);
});

test('registering an existing directory shows its threads and backing out of a new empty thread preserves it', async () => {
  const f = fixture();
  f.local.threads.push({ id: 'existing', title: '旧目录中的对话', cwd: '/work/new', updatedAt: 2, status: 'idle' });
  const registered = await f.sequence(['2', '2', '1', '/work/new', '1']);
  assert.match(registered, /旧目录中的对话/);
  await f.send('2');
  const previous = await f.send('0');
  assert.match(previous, /新对话/);
  assert.match(previous, /旧目录中的对话/);
  assert.equal(f.local.writes.filter(w => w.thread).length, 1);
  // A temporary read failure after a successful creation still leaves an actionable menu.
  await f.sequence(['00', '2', '2', '1', '/work/another']);
  const list = f.local.api.listProjects;
  f.local.api.listProjects = async () => { throw new Error('网络故障'); };
  const fallback = await f.send('1');
  assert.match(fallback, /项目已创建/);
  assert.match(fallback, /刷新对话列表/);
  f.local.api.listProjects = list;
  await f.send('1');
  assert.equal(f.local.writes.filter(w => w.create).length, 2);
});

test('pagination is navigable with numbers alone and errors preserve the displayed choices', async () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) f.local.projects.push({ id: 'p' + i, name: '分类' + i, roots: ['/other/' + i] });
  const first = await f.send('1');
  assert.match(first, /`9` 下一页/);
  const second = await f.send('9');
  assert.match(second, /第 2\/2 页/);
  assert.equal(menu(await f.send('100')), menu(second));
  await f.send('0');
  await f.sequence(['2', '1', '1', '1']);
  const before = await f.send('/status');
  f.local.api.sendTurn = async () => { throw new Error('无法连接运行实例'); };
  const failed = await f.send('请继续');
  assert.match(failed, /无法连接运行实例/);
  assert.equal(menu(failed), menu(before));
});

test('menus saved before the direct-chat removal never reinterpret old numbers; active selected conversations keep their model and context', async () => {
  const f = fixture();
  const oldTarget = { screen: 'target', connectionId: 'local', host: '本机', mode: 'interact',
    options: [{ action: 'projects' }, { action: 'newDirect', label: '直接与 Codex 对话' }] };
  const old = { menuVersion: 2, stack: [oldTarget], models: { local: { t: 'selected-model' } } };
  f.sessions.set('test', old);
  const migrated = await f.send('2');
  assert.match(migrated, /菜单已更新[\s\S]*主菜单/);
  assert.doesNotMatch(migrated, /直接与 Codex 对话/);
  assert.deepEqual(f.local.writes, []);
  assert.deepEqual(f.sessions.get('test').models, old.models);

  const task = { ...oldTarget, screen: 'talk', project: { key: 'project:p', name: '本地项目' }, thread: { id: 't' } };
  f.sessions.set('test', { ...old, stack: [oldTarget, task] });
  await f.send('继续我的项目任务');
  assert.deepEqual(f.local.writes.at(-1), { id: 't', text: '继续我的项目任务', model: 'selected-model' });
  assert.match(await f.send('0'), /项目对话/);

  f.local.projects.length = 0;
  f.sessions.set('test', { ...old, stack: [oldTarget, task] });
  assert.match(await f.send('这条不能发给归档项目'), /请重新选择项目和对话/);
  assert.equal(f.local.writes.length, 1);
});

test('archiving a project invalidates its displayed numbers, its open thread menu and a selected chat', async () => {
  const f = fixture();
  f.local.projects.push({ id: 'other', name: '保留的项目', roots: ['/other'] });
  await f.sequence(['2', '1']);
  const listState = structuredClone(f.sessions.get('test'));
  const threadMenu = await f.send('1');
  assert.match(threadMenu, /`3` 新建对话/);
  const threadsState = structuredClone(f.sessions.get('test'));
  await f.send('1');
  const talkState = structuredClone(f.sessions.get('test'));
  f.local.projects.shift();
  for (const [snapshot, text] of [[listState, '1'], [listState, '/home extra'], [threadsState, '3'], [talkState, '尝试继续'], [talkState, '0']]) {
    f.sessions.set('test', snapshot);
    const page = await f.send(text);
    assert.match(page, /保留的项目/);
    assert.doesNotMatch(page, /本地项目|本地任务|新建对话/);
    assert.equal(f.sessions.get('test').stack.at(-1).screen, 'projects');
    assert.deepEqual(f.local.writes, []);
  }
});

test('archived chats leave both the selectable menu and a saved project count without renumbering unaffected projects', async () => {
  const f = fixture();
  f.local.threads.push({id:'extra',title:'待归档',cwd:'/projects/sample',updatedAt:10});
  f.local.projects.push({id:'other',name:'另一个项目',roots:['/other']});
  const before = await f.sequence(['2','1']);
  assert.match(before, /`1` 本地项目 · 3 条对话/);
  const stored = structuredClone(f.sessions.get('test'));
  await f.sequence(['1','1']);
  f.local.threads.splice(0,1);
  f.local.threads.pop();
  // A second project's newer chat changes the catalogue sort order.
  f.local.threads.push({id:'other-chat',title:'另一项任务',cwd:'/other',updatedAt:100});
  assert.match(await f.send('继续归档的任务'), /对话列表已有变动/);
  assert.deepEqual(f.local.writes, []);
  const back = await f.send('0');
  assert.match(back, /`1` 本地项目 · 1 条对话/);
  assert.match(back, /`2` 另一个项目 · 1 条对话/);
  f.sessions.set('test',stored);
  assert.match(await f.send('重显之前的菜单'), /`1` 本地项目 · 1 条对话/);
  const list = await f.send('1');
  assert.match(list, /本地第二个任务/);
  assert.doesNotMatch(list, /待归档|本地任务/);
});

test('standalone chats and the combined legacy history allow continuation and never offer creation', async () => {
  const f = fixture();
  f.local.api.projectCatalog = async () => ({ authoritative: false, projects: [] });
  f.local.threads.splice(0, 2,
    { id: 's', title: '独立旧对话', standalone: true, cwd: '/legacy', updatedAt: 2, status: 'idle' },
    { id: 'l', title: '目录旧对话', cwd: '/anonymous', updatedAt: 1, status: 'idle' });
  const groups = await f.sequence(['2', '1']);
  assert.match(groups, /无项目对话/);
  assert.match(groups, /历史对话/);
  assert.doesNotMatch(groups, /anonymous/);
  for (const [number, id] of [['1', 's'], ['2', 'l']]) {
    const page = await f.sequence(['00', '2', '1', number]);
    assert.doesNotMatch(menu(page), /新建对话/);
    const frame = f.sessions.get('test').stack.at(-1);
    frame.options.push({ action: 'newThread', label: '旧菜单的创建操作' });
    const stale = await f.send(String(frame.options.length));
    assert.doesNotMatch(stale, /旧菜单的创建操作|新建对话/);
    await f.sequence(['1', '接着聊']);
    assert.deepEqual(f.local.writes.at(-1), { id, text: '接着聊', model: undefined });
  }
  assert.equal(f.local.writes.some(op => op.thread), false);

  const migrated = { screen: 'detail', mode: 'view', connectionId: 'local', host: '本机',
    project: { key: 'cwd:/anonymous', name: 'anonymous' }, thread: { id: 'l' } };
  f.sessions.set('test', { menuVersion: 2, stack: [migrated], models: {} });
  assert.match(await f.send('记录'), /目录旧对话/);
  const back = await f.sequence(['0', '0']);
  assert.match(back, /历史对话/);
  assert.doesNotMatch(back, /anonymous|新建对话/);
});
