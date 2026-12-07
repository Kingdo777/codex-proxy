import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatHandler, isChatPrompt, isProgressQuery, withMenu } from '../src/chat.mjs';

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
  const codex = {
    listConnections: () => [{ id: 'local', name: '本机' }, { id: 'remote', name: '开发机' }],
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
  return { local, remote, send, sequence, sessions, notices };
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
  assert.match(summary, /本地任务\*\* · 历史记录未确认本轮结束/);
  assert.match(summary, /第二个任务\*\* · 已中断/);
  const detail = await f.send('1');
  assert.match(detail, /历史记录未确认本轮结束/);
  assert.match(detail, /只读对话/);
  assert.equal(await f.send('修改源代码'), detail);
  assert.equal(menu(await f.send('/model 1')), menu(detail));
  assert.match(await f.send('2'), /第二问/);
  assert.match(await f.send('1'), /第一轮答复/);
  assert.match(await f.send('记录2'), /第一轮答复/);
  assert.equal(menu(await f.send('0')), menu(detail));
  assert.equal(menu(await f.send('0')), menu(chats));
  assert.equal(menu(await f.send('0')), menu(projects));
  assert.equal(menu(await f.send('00')), menu(main));
  assert.deepEqual(f.local.writes, []);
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
  await f.sequence(['00', '2', '4', '1', '1', '1', '1', '//format']);
  assert.deepEqual(f.remote.writes, [{ id: 't', text: '/format', model: undefined }]);
  await f.sequence(['/projects', '选择项目 1', '选择对话 1', '普通文字']);
  assert.equal(isChatPrompt('继续', f.sessions.get('test')), false);
  assert.equal(f.remote.writes.length, 1);
  assert.match(await f.send('/status'), /远程任务/);
  await f.sequence(['00', '1', '2', '1', '1', '1']);
  assert.match(await f.send('/status'), /远程任务/);
  assert.match(await f.send('继续', 'second-office-session'), /Codex 主菜单/);
});

test('project creation validates the path and uses the selected remote, while direct chats omit project context', async () => {
  const f = fixture();
  const enterPath = await f.sequence(['2', '4', '1', '3']);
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
  assert.deepEqual(f.local.writes, [{ thread: {} }, { id: 'new-2', text: '无项目消息', model: undefined }]);
  await f.sequence(['00', '2', '3', '1', 'C:\\work\\demo', '自选名称']);
  assert.deepEqual(f.local.writes.at(-1), { create: { name: '自选名称', path: 'C:\\work\\demo' } });
  await f.sequence(['00', '2', '3', '2', '1', '/srv/remotenew', '1']);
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
  const registered = await f.sequence(['2', '3', '1', '/work/new', '1']);
  assert.match(registered, /旧目录中的对话/);
  await f.send('2');
  const previous = await f.send('0');
  assert.match(previous, /新对话/);
  assert.match(previous, /旧目录中的对话/);
  assert.equal(f.local.writes.filter(w => w.thread).length, 1);
  // A temporary read failure after a successful creation still leaves an actionable menu.
  await f.sequence(['00', '2', '3', '1', '/work/another']);
  const list = f.local.api.listProjects;
  f.local.api.listProjects = async () => { throw new Error('网络故障'); };
  const fallback = await f.send('1');
  assert.match(fallback, /项目已创建/);
  assert.match(fallback, /刷新对话列表/);
  f.local.api.listProjects = list;
  await f.send('3');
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
