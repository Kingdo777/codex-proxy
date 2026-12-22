import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatHandler, isChatPrompt, isProgressQuery, withMenu } from '../src/chat.mjs';
import { contextDetails, readHistory, statusOf, threadHeading, threadStatus } from '../src/chat-data.mjs';
import { formatCompletionDigest } from '../src/completion-menu.mjs';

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
  const histories = new Map();
  const api = {
    listProjects: async () => projects,
    listThreads: async ({includedThreadIds} = {}) => includedThreadIds ? threads.filter(t => includedThreadIds.includes(t.id)) : threads,
    async listRecentThreads({limit, cursor}) {
      const rows = threads.filter(t => !histories.has(t.id) || histories.get(t.id).length)
        .sort((a,b) => (b.recencyAt ?? b.updatedAt ?? 0) - (a.recencyAt ?? a.updatedAt ?? 0));
      const start = Number(cursor || 0);
      return {threads:rows.slice(start,start+limit),nextCursor:start+limit<rows.length ? String(start+limit) : null};
    },
    isVisibleThread: async id => threads.some(t => t.id === id),
    async getThread(id, { limit = 10 } = {}) {
      const thread = threads.find(t => t.id === id);
      if (!thread) throw new Error('对话已移除');
      const history = histories.get(id) || turns;
      return { ...thread, turns: history.slice(-limit), hasMoreTurns: history.length > limit };
    },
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
      histories.set(thread.id, []);
      return thread;
    },
    async sendTurn(id, text, { model }) {
      writes.push({ id, text, model });
      histories.get(id)?.push({id:'first',status:'completed',userText:text,assistantText:'已经完成。'});
      return '已经完成。';
    },
    async steerTurn(id, text, expected) {
      writes.push({ steer: id, text, expected });
    },
    async renameThread(id, title) {
      const thread = threads.find(t => t.id === id);
      if (!thread) throw new Error('对话已移除');
      writes.push({rename:id,title});
      thread.title = title;
      return {id,title};
    },
  };
  return { api, projects, threads, turns, writes };
}

function fixture(getDefaultScene = () => 'pc', callbacks = {}) {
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
    codex, getDefaultScene,
    getSession: id => sessions.get(id),
    saveSession: (id, value) => sessions.set(id, structuredClone(value)),
    send: (id, text, scene, deliveredTurn) => messages.push({ id, text, scene, deliveredTurn }),
    sendProgress: (id, text, scene, deliveredTurn) => notices.push({ id, text, scene, deliveredTurn }),
    runPrompt: operation => operation(),
    ...callbacks,
  });
  async function send(text, sessionId = 'test', completionAction) {
    await handler({ text, sessionId, completionAction });
    const result = messages.at(-1);
    assert.equal(result.id, sessionId);
    if (completionAction && result.text.startsWith('**当前未读对话**')) {
      if(result.scene==='pc') assert.match(menu(result.text),/\| 输入 \| 对话 \| 项目 \| 所在主机 \|/);
      else assert.doesNotMatch(menu(result.text),/\| 输入 \|/);
      return result.text;
    }
    if (result.scene === 'mobile') assert.doesNotMatch(menu(result.text), /\| 输入 \| 操作 \|/);
    else assert.match(result.text, /\n\n---\n\n\*\*可输入 · [^\r\n]+\*\*\n\n\| 输入 \| 操作 \|\n\| --- \| --- \|\n/);
    return result.text;
  }
  async function sequence(inputs) {
    let last;
    for (const input of inputs) last = await send(input);
    return last;
  }
  return { local, remote, send, sequence, sessions, messages, notices, connections };
}

const menu = text => text.slice(text.lastIndexOf('\n\n---\n\n'));

function reminder(scene = 'pc', changes = {}) {
  const items = [{connectionId:'remote', threadId:'t', projectKey:'project:p', projectName:'远程项目', title:'远程任务', ...changes}];
  return {id:42, items, text:formatCompletionDigest(items, scene), scene};
}

test('numbered digests use the posted order across hosts; out-of-range numbers replay it and ignoring marks nothing read', async () => {
  const receipts = [], decisions = [];
  const f = fixture(() => 'pc', { onTurnRead:(_s, turn) => receipts.push(turn),
    onCompletionActionHandled:(_s, action, result) => decisions.push([action.id, result]) });
  await f.send('3'); // In the underlying menu selecting a project would create a chat.
  const origin = structuredClone(f.sessions.get('test'));
  const title = '同名任务';
  f.local.threads[0].title = f.remote.threads[0].title = title;
  Object.assign(f.local.turns.at(-1), {id:'same-turn',status:'completed',assistantText:'本地答复'});
  Object.assign(f.remote.turns.at(-1), {id:'same-turn',status:'completed',assistantText:'远程答复'});
  const items = ['remote','local'].map(connectionId => ({connectionId, threadId:'t', title,
    host:connectionId === 'remote' ? '开发机' : '本地', projectKey:'project:p', projectName:'同名项目'}));
  const action = {id:52, items, scene:'mobile', text:formatCompletionDigest(items,'mobile')};
  for (const text of ['?', '4', '03', '999999999999999999999']) {
    const reply=await f.send(text,'test',action);
    assert.match(reply,/^\*\*当前未读对话\*\*/);
    assert.doesNotMatch(reply,/有新对话已完成/);
    assert.equal(menu(reply),menu(action.text));
    assert.equal(f.messages.at(-1).scene, 'mobile');
  }
  assert.equal(menu(await f.send('4','test',{...action,text:undefined})),menu(action.text));
  assert.deepEqual(f.sessions.get('test'), origin);
  assert.deepEqual(decisions, []);
  assert.match(await f.send('2', 'test', action), /本地答复/);
  assert.deepEqual(receipts.map(read => read.connectionId), ['local']);
  assert.equal(f.sessions.get('test').stack.at(-1).screen, 'detail');
  assert.match(await f.send('0'), /可输入 · 新对话/);
  assert.match(await f.send('1', 'test', {...action,id:53}), /远程答复/);
  assert.deepEqual(receipts.map(read => read.connectionId), ['local','remote']);
  assert.match(await f.send('0'), /可输入 · 新对话/);
  assert.match(await f.send('3', 'test', {...action,id:54}), /已忽略本次提醒清单/);
  assert.deepEqual(receipts.map(read => read.connectionId), ['local','remote']);
  assert.deepEqual(f.sessions.get('test'), origin);
  assert.deepEqual(decisions, [[52,'opened'],[53,'opened'],[54,'ignored']]);
  assert.deepEqual([...f.local.writes,...f.remote.writes], []);
});

test('a single target from a pre-digest delivery still uses its original two choices', async () => {
  const f = fixture();
  const {items, ...snapshot} = reminder();
  const legacy = {...snapshot, ...items[0], text:'旧版提醒\n\n1 查看具体进展\n2 忽略'};
  assert.match(await f.send('?', 'test', legacy),/^\*\*当前未读对话\*\*[\s\S]*远程任务[\s\S]*忽略并继续/);
  assert.match(await f.send('1', 'test', legacy), /远程任务/);
  await f.send('0');
  assert.match(await f.send('2', 'test', legacy), /已忽略本次提醒清单/);
  assert.equal(f.sessions.get('test').stack.at(-1).screen, 'home');
});

test('reminder choices open the exact remote progress and keep the original interactive chat available on return', async () => {
  const handled = [], reads = [];
  const f = fixture(() => 'mobile', {
    onCompletionActionHandled:(session, action, disposition) => handled.push([session,action.id,disposition]),
    onTurnRead:(_session, turn) => reads.push(turn),
  });
  const action = reminder('mobile');
  await f.sequence(['2','1','1','3']);
  const original = structuredClone(f.sessions.get('test'));
  assert.equal(menu(await f.send('?', 'test', action)),menu(action.text));
  assert.deepEqual(handled, []);
  Object.assign(f.remote.turns.at(-1), {id:'remote-finished',status:'completed',assistantText:'远程运行成功'});
  const progress = await f.send('1', 'test', action);
  assert.match(progress, /远程任务[\s\S]*\*\*任务\*\*[\s\S]*\*\*已生成的内容\*\*[\s\S]*远程运行成功/);
  assert.deepEqual(handled, [['test',42,'opened']]);
  assert.deepEqual(reads, [{connectionId:'remote',threadId:'t',turnId:'remote-finished',readThrough:true}]);
  assert.equal(f.sessions.get('test').stack.at(-1).screen, 'detail');
  await f.send('3');
  await f.send('只接续远程任务');
  assert.equal(f.remote.writes.at(-1).text, '只接续远程任务');
  assert.deepEqual(f.local.writes, []);
  await f.sequence(['0','0']);
  assert.deepEqual(f.sessions.get('test'), original);
  await f.send('继续原任务');
  assert.equal(f.local.writes.at(-1).text, '继续原任务');
});

test('ignore works offline and other input consumes only the reminder binding before continuing the original command or prompt', async () => {
  const log = [];
  const f = fixture(() => 'pc', {
    onCompletionActionHandled:(_s,_a,why) => log.push(why),
    runPrompt:op => {log.push('start'); return op();},
  });
  await f.sequence(['2','1','1','3']);
  const original = structuredClone(f.sessions.get('test'));
  const list = f.local.api.listThreads;
  f.local.api.listThreads = f.remote.api.listThreads = () => assert.fail('offline');
  const action = reminder();
  assert.match(await f.send('2', 'test', action), /已忽略[\s\S]*本地任务[\s\S]*可输入 · 对话交互/);
  assert.deepEqual(f.sessions.get('test'), original);
  assert.deepEqual(log, ['ignored']);
  f.local.api.listThreads = list;
  await f.send('/say 2', 'test', action);
  assert.deepEqual(log, ['ignored','superseded','start']);
  assert.equal(f.local.writes.at(-1).text, '2');
  assert.match(await f.send('0', 'test', action), /可输入 · 只读对话/);
  assert.match(await f.send('00', 'test', action), /可输入 · Codex 主菜单/);
  assert.deepEqual(log.slice(-2), ['superseded','superseded']);
});

test('opening a reminder while the original turn runs keeps the turn, its reply destination and the new navigation independent', async () => {
  const f = fixture();
  await f.sequence(['2','1','1','3']);
  const started = Promise.withResolvers(), finished = Promise.withResolvers();
  const running = [];
  f.local.api.sendTurn = async (id, text) => {
    running.push([id,text]);
    started.resolve();
    return finished.promise;
  };
  const background = f.send('原对话的任务');
  await started.promise;
  try {
    const progress = await f.send('1', 'test', reminder());
    assert.match(progress, /远程任务/);
    assert.equal(f.sessions.get('test').stack.at(-1).connectionId, 'remote');
  } finally { finished.resolve('后台原任务已完成。'); }
  assert.match(await background, /Codex 回复 · 本机 \/ 本地项目 \/ 本地任务[\s\S]*后台原任务已完成/);
  assert.equal(f.sessions.get('test').stack.at(-1).connectionId, 'remote');
  assert.deepEqual(running, [['t','原对话的任务']]);
  assert.deepEqual(f.remote.writes, []);
  await f.send('0');
  assert.equal(f.sessions.get('test').stack.at(-1).screen, 'talk');
});

test('an archived or moved reminder target, a replaced host in flight and a removed open project all return to the original menu', async () => {
  const reads = [], results = [];
  const f = fixture(() => 'pc', {onTurnRead:(_s,turn)=>reads.push(turn),
    onCompletionActionHandled:(_s,_a,why)=>results.push(why)});
  await f.sequence(['2','1','1','3']);
  const original = structuredClone(f.sessions.get('test'));
  const action = reminder();
  assert.match(await f.send('1', 'test', reminder('pc', {projectKey:'project:former'})), /已移除、归档或不可用[\s\S]*对话交互/);
  assert.match(await f.send('1', 'test', reminder('pc', {threadId:'archived'})), /已移除、归档或不可用/);
  assert.match(await f.send('1', 'test', reminder('pc', {connectionId:'gone'})), /已移除、归档或不可用/);
  const read = f.remote.api.getThread;
  f.remote.api.getThread = async (...args) => {
    f.connections[1].revision = 'replaced';
    return read(...args);
  };
  Object.assign(f.remote.turns.at(-1), {status:'completed',assistantText:'私有远端内容'});
  assert.doesNotMatch(await f.send('1', 'test', action), /私有远端内容/);
  assert.deepEqual(f.sessions.get('test'), original);
  assert.deepEqual(reads, []);
  assert.deepEqual(results, Array(4).fill('unavailable'));
  f.remote.api.getThread = read;
  await f.send('1', 'test', action);
  await f.send('3');
  f.remote.projects.length = 0;
  assert.match(await f.send('不要写到已删除的项目'), /提醒中的连接、项目或对话已不可用[\s\S]*本地任务/);
  assert.deepEqual(f.sessions.get('test'), original);
  assert.deepEqual(f.remote.writes, []);
});

test('a chat can query, enable and disable its own completion reminders without changing its selected menu or sending a prompt', async () => {
  const subscriptions = new Map();
  const f = fixture(()=>'mobile', { completionNotifications(sessionId, enabled) {
    if (enabled !== undefined) subscriptions.set(sessionId, enabled);
    return subscriptions.get(sessionId) ?? false;
  } });
  assert.match(await f.send('查看提醒'), /本会话的完成提醒已关闭/);
  await f.sequence(['2', '1', '1', '3']);
  const selected = structuredClone(f.sessions.get('test'));
  const list = f.local.api.listThreads;
  f.local.api.listThreads = () => { throw new Error('主机离线'); };
  assert.match(await f.send('开启提醒'), /本会话的完成提醒已开启。每 5 分钟检查一次，只有出现未读且尚未报告的新完成答复时才发送清单/);
  assert.match(await f.send('/notify status'), /已开启/);
  assert.match(await f.send('/notify', 'other'), /已关闭/);
  assert.match(await f.send('/notify off'), /已关闭/);
  assert.match(await f.send('/notify on', 'other'), /已开启/);
  assert.match(await f.send('关闭提醒', 'other'), /已关闭/);
  assert.match(await f.send('/notify unknown'), /发送「开启提醒」/);
  assert.deepEqual(f.sessions.get('test'), selected);
  assert.deepEqual(f.local.writes, []);
  assert.equal(isChatPrompt('开启提醒', selected), false);
  assert.equal(isChatPrompt('/notify on', selected), false);
  assert.equal(isChatPrompt('/say 开启提醒', selected), true);
  f.local.api.listThreads = list;
  await f.send('4');
  assert.match(await f.send('/notify'), /本会话的完成提醒已关闭/);
  assert.equal(f.sessions.get('test').stack.at(-1).screen, 'rename');
  assert.deepEqual(f.local.writes, []);
});

test('viewing a completed turn acknowledges its own connection and identity; only the latest view advances read-through', async () => {
  const receipts = [];
  const f = fixture(()=>'mobile', { onTurnRead:(sessionId, turn) => receipts.push({sessionId, ...turn}) });
  f.local.turns.at(-1).status = 'completed';
  Object.assign(f.remote.turns.at(-1), {status:'completed', id:'remote-latest', completedAt:1_780_000_001, assistantText:'远程最新答复'});
  await f.sequence(['2','1','3']); // The project progress lists summaries of several completed turns.
  await f.send('/recent');
  assert.deepEqual(receipts, []);
  const choice = f.sessions.get('test').stack.at(-1).options.findIndex(c=>c.value?.connectionId==='remote' && c.value?.id==='t') + 1;
  assert.match(await f.send(String(choice)), /远程最新答复/);
  const remote = {sessionId:'test', connectionId:'remote', threadId:'t', turnId:'remote-latest', readThrough:true, completedAt:1_780_000_001_000};
  assert.deepEqual(receipts.splice(0), [remote]);
  assert.doesNotMatch(await f.send('?'), /远程最新答复/);
  await f.send('/models');
  assert.match(await f.send('/history 2'), /第一轮答复/);
  assert.deepEqual(receipts.splice(0), [{sessionId:'test',connectionId:'remote',threadId:'t',turnId:'old',readThrough:false}]);
  assert.match(await f.send('/history'), /远程最新答复/);
  assert.match(await f.send('/status'), /远程最新答复/);
  assert.deepEqual(receipts.splice(0), [remote, remote]);
  f.remote.turns.at(-1).status = 'inProgress';
  await f.send('/status');
  assert.deepEqual(receipts, []);
  f.remote.turns.push({id:'without-text', status:'completed'});
  assert.match(await f.send('/status'), /已完成）\*\*\n\n---\n\n本轮暂无消息内容/);
  assert.match(await f.send('/history'), /最近一轮（已完成）/);
  const empty = {sessionId:'test', connectionId:'remote', threadId:'t', turnId:'without-text', readThrough:true};
  assert.deepEqual(receipts.splice(0), [empty, empty]);
  f.remote.threads[0].status = 'active';
  assert.match(await f.send('/status'), /进行中）\*\*\n\n---\n\n本轮暂无消息内容/);
  assert.deepEqual(receipts, []);
});

test('saved and prefixed full replies acknowledge exactly the turn shown; shortcut headings and cached notices do not', async () => {
  const reads = [];
  const f = fixture(() => 'pc', {onTurnRead:(_sessionId, turn) => reads.push(turn.turnId)});
  const finish = id => f.local.turns.push({id,status:'completed',assistantText:'result-' + id});
  finish('A');
  await f.sequence(['2','1','1']);
  assert.deepEqual(reads.splice(0), ['A']);
  finish('B');
  assert.doesNotMatch(await f.send('?'), /result-B/);
  finish('C');
  assert.match(await f.send('99'), /result-B/);
  assert.deepEqual(reads.splice(0), ['B']);
  assert.match(await f.sequence(['/scene','2']), /当前显示场景：手机[\s\S]*result-C/);
  assert.match(await f.sequence(['/scene','2']), /当前显示场景：手机[\s\S]*result-C/);
  assert.deepEqual(reads.splice(0), ['C','C']);
  await f.send('/models');
  finish('D');
  assert.match(await f.send('0'), /result-D/);
  assert.deepEqual(reads.splice(0), ['D']);
  await f.send('/rename renamed');
  assert.match(await f.send('99'), /对话名称已更新/);
  assert.deepEqual(reads, []);

  // v4 once stored the rendered text without its source turn.
  delete f.sessions.get('test').stack.at(-1).bodyRead;
  finish('E');
  assert.match(await f.send('99'), /result-E/);
  assert.deepEqual(reads.splice(0), ['E']);
  f.sessions.get('test').menuVersion = 3;
  finish('F');
  assert.match(await f.send('4'), /菜单已更新[\s\S]*result-F/);
  assert.deepEqual(reads, ['F']);
});

test('the automatic final answer carries its own confirmed turn without marking it read; progress, failures and empty replies carry no position', async () => {
  const receipts = [];
  const f = fixture(()=>'pc', {
    onTurnRead:(sessionId, turn)=>receipts.push({sessionId,...turn}),
  });
  await f.sequence(['2','1','1','3']);
  f.local.api.sendTurn = async (threadId, text, {onCompleted}) => {
    if (text === '失败') throw new Error('终端失败');
    if (text === '空结果') {
      onCompleted({id:'empty', status:'completed', hasAssistantText:false});
      return '本轮已完成，Codex 没有返回文字回复。';
    }
    onCompleted({id:'exact-turn', status:'completed', completedAt:100});
    // Another client can finish another turn before the reply is handed off.
    f.local.turns.push({id:'different-turn', status:'completed', assistantText:'其他结果'});
    return '本轮结果';
  };
  assert.match(await f.send('执行'), /本轮结果/);
  assert.deepEqual(f.messages.at(-1).deliveredTurn, {connectionId:'local',threadId:'t',turnId:'exact-turn',completedAt:100000,readThrough:false});
  assert.ok(f.notices.every(message => !message.deliveredTurn));
  assert.deepEqual(receipts, []);
  assert.match(await f.send('失败'), /终端失败/);
  assert.equal(f.messages.at(-1).deliveredTurn, undefined);
  await f.send('空结果');
  assert.equal(f.messages.at(-1).deliveredTurn, undefined);
  assert.deepEqual(receipts, []);

  const handler = createChatHandler({ codex:f.local.api, getSession:()=>f.sessions.get('test'), saveSession:()=>{},
    send:async()=>{ throw new Error('回复未投递'); }, onTurnRead:(_id,turn)=>receipts.push(turn) });
  await assert.rejects(handler({sessionId:'test',text:'/status'}), /回复未投递/);
  assert.deepEqual(receipts, []);
});

test('a conversation scene keeps the selected thread and can follow the desktop default again', async () => {
  let defaultScene = 'pc';
  const f = fixture(() => defaultScene);
  await f.sequence(['2','1','1']);
  const mobile = await f.sequence(['/scene','2']);
  assert.match(mobile, /当前显示场景：手机/);
  assert.doesNotMatch(mobile, /对话状态：|所在主机|本机 Codex/);
  assert.equal(f.sessions.get('test').stack.at(-1).thread.id, 't');
  assert.match(await f.send('00', 'second'), /\| 输入 \| 操作 \|/);
  defaultScene = 'mobile';
  assert.match(await f.sequence(['/scene','3']), /手机（跟随默认设置）/);
  defaultScene = 'pc';
  assert.match(await f.send('1'), /^\*\*本地任务（记录未确认结束）\*\*/);
  assert.deepEqual(f.local.writes, []);
});

test('a single GFM menu table preserves numeric choices, free-text actions and separate return rows', async () => {
  const f = fixture();
  const main = await f.send('00');
  const tableLines = text => menu(text).split('\n\n').at(-1).split('\n');
  const headings = ['| 输入 | 操作 |', '| --- | --- |'];
  const navigation = ['| `0` | 返回上一级 |', '| `00` | 主菜单 |'];
  assert.deepEqual(tableLines(main), [...headings, '| `1` | 最近对话 |', '| `2` | 选择对话 |', '| `3` | 新对话 |', '| `4` | 显示场景 |']);
  const state = f.sessions.get('test');
  for (const [screen, freeInput] of [
    ['talk', '| 文字 | 继续对话，生成中可追加提示 |'],
    ['path', '| 绝对路径 | 指定此主机上的项目目录 |'],
    ['name', '| 项目名称 | 使用自定义名称创建项目 |'],
    ['rename', '| 新名称 | 重命名当前对话 |'],
  ]) {
    const frame = { ...state.stack.at(-1), screen, options: [{ label: '测试操作' }] };
    const result = withMenu('~~~js\nconst n = 1;', { ...state, stack: [frame] });
    assert.match(result, /~~~js\nconst n = 1;\n~~~\n\n---\n\n\*\*可输入/);
    assert.deepEqual(tableLines(result), [...headings, '| `1` | 测试操作 |', freeInput, ...navigation]);
  }
});

test('pipes, backslashes and Markdown in project labels stay inside the original option cell', async () => {
  const f = fixture();
  f.local.projects[0].name = 'A | B \\| C *D*\nE';
  const text = await f.send('2');
  assert.ok(text.split('\n').includes('| `1` | A \\| B ' + '\\'.repeat(3) + '| C \\*D\\* E | 本机 Codex（本地） | 2 |'));
  const state = f.sessions.get('test');
  const frame = state.stack.at(-1);
  frame.options[0].cells[0] = '旧菜单|多列\r\n另起一行';
  assert.ok(withMenu('正文', state).split('\n').includes('| `1` | 旧菜单\\|多列 另起一行 | 本机 Codex（本地） | 2 |'));
});

test('read-only numeric navigation, history, precise external status, back, and stable list indexes', async () => {
  const f = fixture();
  f.sessions.set('test', { threadId: 't', models: { t: 'previous' } });
  const main = await f.send('旧会话继续修改');
  assert.match(main, /`1` \| 最近对话[\s\S]*`2` \| 选择对话[\s\S]*`3` \| 新对话/);
  assert.equal(menu(await f.send('003')), menu(main));
  const projects = await f.send('2');
  assert.match(projects, /本地项目 \| 本机 Codex（本地） \| 2 \|/);
  const chats = await f.send('1');
  assert.match(chats, /`1` \| 本地任务/);
  f.local.threads[1].updatedAt = 30;
  const summary = await f.send('3');
  assert.match(summary, /^\| 编号 \| 标题 \| 所在主机 \| 状态 \| 最近进展 \|$/m);
  assert.match(summary, /^\| `2` \| 本地任务 \| 本机 Codex（本地） \| 记录未确认结束 \| 运行验证 \|$/m);
  assert.match(summary, /^\| `1` \| 本地第二个任务 \| 本机 Codex（本地） \| 空闲 \| 运行验证 \|$/m);
  assert.doesNotMatch(summary, /^\| 编号 \| 标题 \| 所在主机 \| 状态 \|$/m);
  assert.match(await f.send('1'), /^\*\*本地第二个任务（已中断）\*\*/);
  assert.equal(await f.send('0'), summary);
  assert.equal(await f.send('0'), chats);
  const detail = await f.send('1');
  assert.match(detail, /^\*\*本地任务（记录未确认结束）\*\*\n\n---\n\n\*\*你\*\*\n\n第二问/);
  assert.doesNotMatch(detail, /对话状态：|对话模型：|\*\*进展\*\*|运行验证/);
  assert.match(menu(detail), /`3` \| 继续对话[\s\S]*`4` \| 重命名对话/);
  assert.equal(await f.send('修改源代码'), detail);
  assert.equal(menu(await f.send('/model 1')), menu(detail));
  const latest = await f.send('2');
  assert.match(latest, /^\*\*本地任务 · 最近一轮（记录未确认结束）\*\*\n\n---\n\n\*\*你\*\*\n\n第二问/);
  assert.doesNotMatch(latest, /本轮状态：|\*\*进展\*\*|上下文：/);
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
    ['active','failed',null,'进行中','进行中'], ['idle','completed',null,'空闲','已完成'], ['idle',null,null,'空闲','空闲'],
    ['systemError','completed',null,'系统错误','系统错误'], ['notLoaded','completed',null,'最近一轮已完成','已完成'],
    ['notLoaded','failed',null,'最近一轮失败','失败'], ['notLoaded','interrupted',123,'最近一轮已中断','已中断'],
    ['notLoaded','interrupted',null,'记录未确认结束','记录未确认结束'], ['notLoaded','inProgress',null,'记录未确认结束','记录未确认结束'],
    ['notLoaded','empty',null,'暂无对话记录','暂无记录'], ['notLoaded',null,null,'未加载','状态未知'], [null,null,null,'未接入','状态未知'],
  ];
  for (const [status,lastTurnStatus,lastTurnCompletedAt,label,suffix] of rows) {
    const thread = {status:{type:status},lastTurnStatus,lastTurnCompletedAt,title:'测试'};
    assert.equal(threadStatus(thread),label);
    assert.equal(threadHeading(thread), '测试（' + suffix + '）');
    assert.ok(statusOf(thread).startsWith('**' + threadHeading(thread) + '**\n\n---\n\n'));
  }
  const thread = {status:'notLoaded',title:'外部记录',turns:[{status:'interrupted',completedAt:null}]};
  const api = { getThread:async()=>thread };
  assert.match((await readHistory(api,'id')).body,/最近一轮（记录未确认结束）/);
  thread.turns[0].completedAt=123;
  assert.match((await readHistory(api,'id')).body,/最近一轮（已中断）/);
});

test('history puts the latest turn status in the heading, preserves streaming Markdown and handles empty records', async () => {
  const thread = { title: '测试', status: 'active', turns: [] };
  const api = { getThread: async () => thread };
  const read = async page => (await readHistory(api, 'id', page)).body;
  assert.equal(await read(), '**测试（进行中）**\n\n---\n\n暂无对话记录。');
  assert.equal(await read('2'), '**测试**\n\n---\n\n暂无对话记录。');
  thread.turns.push({ status: 'completed' }, { status: 'inProgress', liveText: '~~~js\nconst n = 1;' });
  assert.equal(await read(), '**测试 · 最近一轮（进行中）**\n\n---\n\n**Codex**\n\n~~~js\nconst n = 1;\n~~~');
  assert.equal(await read('2'), '**测试 · 倒数第 2 轮**\n\n---\n\n本轮暂无消息内容。');
  thread.turns.at(-1).liveText = '';
  assert.equal(await read(), '**测试 · 最近一轮（进行中）**\n\n---\n\n本轮暂无消息内容。');
  delete thread.turns.at(-1).status;
  assert.match(await read(), /^\*\*测试 · 最近一轮（状态未知）\*\*/);
});

test('opening a chat shows the actual messages, explicit progress adds the draft, and context details distinguish missing limits', () => {
  const thread = {title:'A | B',status:'active',model:'current',contextUsage:{used:149000,limit:160000},
    turns:[{status:'inProgress',userText:'**请求**',assistantText:'上条可读消息',progress:'运行验证',liveText:'~~~js\ndraft',liveTextPartial:true}]};
  assert.equal(statusOf(thread), '**A \\| B（进行中）**\n\n---\n\n**你**\n\n**请求**\n\n**Codex**\n\n上条可读消息');
  const progress = statusOf(thread,{showProgress:true});
  assert.match(progress, /\*\*任务\*\*[\s\S]*\*\*进展\*\*\n\n运行验证[\s\S]*接入后生成的片段\*\*\n\n~~~js\ndraft\n~~~$/);
  assert.doesNotMatch(progress, /对话模型：|对话状态：|上下文：|149K/);
  assert.equal(contextDetails(null), '上下文用量：暂无记录\n\n压缩状态：暂无记录');
  assert.equal(contextDetails({used:0,limit:null}), '上下文用量：0 tokens（上限未知）\n\n压缩状态：暂无记录');
  assert.equal(contextDetails(thread.contextUsage,'inProgress'), '上下文用量：149K / 160K tokens（93%）\n\n压缩状态：压缩中');
});

test('an office project fetches last turns for unread entries on the selected page only', async () => {
  const f = fixture();
  for (let i=0; i<12; i++) f.local.threads.push({id:'more'+i,cwd:'/projects/sample',status:'notLoaded'});
  const queries = [];
  f.local.api.lastTurnStatuses = async threads => {
    queries.push(threads.map(t=>t.id));
    return threads.map(t=>({...t,lastTurnStatus:'completed'}));
  };
  const first = await f.sequence(['2','1']);
  assert.match(first,/本地任务 \| 本机 Codex（本地） \| 最近一轮已完成/);
  assert.match(menu(first), /^\| `9` \| 下一页 \|$/m);
  assert.doesNotMatch(menu(first), /本地任务|最近一轮已完成/);
  assert.equal(queries[0].length,7);
  const second = await f.send('9');
  assert.match(second,/最近一轮已完成/);
  assert.match(menu(second), /^\| `7` \| 上一页 \|$/m);
  assert.equal(queries[1].length,6);
  assert.equal(new Set(queries.flat()).size,13);
});

test('interact resumes a selected conversation, scopes the model and prompt to its host, and never routes from read shortcuts', async () => {
  const f = fixture();
  await f.sequence(['2', '1', '1', '3', '3', '1']);
  assert.match(await f.send('继续执行'), /已经完成/);
  assert.deepEqual(f.local.writes, [{ id: 't', text: '继续执行', model: 'alpha' }]);
  assert.match(f.notices[0].text, /已开始处理[\s\S]*\n\n---\n\n/);
  assert.equal(isChatPrompt('继续', f.sessions.get('test')), true);
  assert.equal(isChatPrompt('1', f.sessions.get('test')), false);
  assert.equal(isProgressQuery('1', f.sessions.get('test')), true);
  await f.sequence(['00', '2', '2', '1', '1', '1', '3', '//format']);
  assert.deepEqual(f.remote.writes, [{ id: 't', text: '/format', model: undefined }]);
  assert.match(menu(await f.send('0')), /`3` \| 继续对话/);
  assert.equal(isChatPrompt('普通文字', f.sessions.get('test')), false);
  await f.sequence(['/projects', '选择项目 1', '选择对话 1', '普通文字']);
  assert.equal(isChatPrompt('继续', f.sessions.get('test')), false);
  assert.equal(f.remote.writes.length, 1);
  assert.match(await f.send('/status'), /远程任务/);
  await f.sequence(['00', '2', '2', '1', '1', '1']);
  assert.match(await f.send('/status'), /远程任务/);
  assert.match(await f.send('继续', 'second-office-session'), /Codex 主菜单/);
});

test('remote menus discover new hosts and never send old selections or prompts to a replacement host', async () => {
  const f = fixture();
  const remote = f.connections.pop();
  assert.match(await f.sequence(['2', '2']), /尚未发现远程连接/);
  f.connections.push(remote);
  const changed = await f.send('1');
  assert.match(changed, /远程连接列表已更新/);
  assert.match(changed, /`1` \| 开发机 \| Codex 远程连接/);
  await f.sequence(['1', '1', '1', '3']);
  f.connections.splice(1, 1, { id:'other', name:'另一台主机' });
  const removed = await f.send('继续修改');
  assert.match(removed, /原连接已不在 Codex/);
  assert.match(removed, /`1` \| 另一台主机 \| Codex 远程连接/);
  assert.doesNotMatch(removed, /开发机|\| 文字 \|/);
  assert.deepEqual(f.local.writes, []);
  assert.deepEqual(f.remote.writes, []);
});

test('a saved recent menu drops a deleted host before reusing its number',async ()=>{
  const f=fixture();
  f.remote.threads[0].updatedAt=24;
  assert.match(await f.send('1'), /`1` \| 远程任务/);
  f.connections.splice(1);
  const updated=await f.send('1');
  assert.match(updated,/远程连接已移除.*最近对话列表已更新/);
  assert.match(updated,/`1` \| 本地任务/);
  assert.doesNotMatch(updated,/开发机|远程任务/);
  assert.equal(f.sessions.get('test').stack.at(-1).screen,'recent');
  assert.deepEqual(f.local.writes,[]);
  assert.deepEqual(f.remote.writes,[]);
});

test('recent chat menus stop at fifteen and obsolete saved numbers refresh without opening a different chat',async () => {
  const f=fixture();
  f.remote.threads.length=0;
  f.local.threads.splice(0,f.local.threads.length,...Array.from({length:24},(_,i)=>({
    id:'chat-'+i,title:'任务 '+i,updatedAt:100-i,status:'idle',cwd:'/projects/sample',
  })));
  await f.send('/recent');
  const current=()=>f.sessions.get('test').stack.at(-1);
  assert.equal(current().options.filter(o=>o.action==='recentThread').length,8);
  await f.send('9');
  assert.deepEqual(current().options.filter(o=>o.action==='recentThread').map(o=>o.value.id),
    Array.from({length:7},(_,i)=>'chat-'+(i+8)));
  assert.ok(!current().options.some(o=>o.action==='page' && o.value>2));
  for (const page of [2,3]) {
    const old=current();
    old.page=page;
    old.options.push({action:'page',label:'下一页',value:page+1});
    assert.match(await f.send('1'),/最近对话列表已更新/);
    assert.equal(current().screen,'recent');
    assert.equal(current().page,2);
  }
  assert.match(await f.send('7'),/任务 14/);
  assert.deepEqual(f.local.writes,[]);
});

test('recent selections, native renames, and explicit continuation stay bound to the same host across back navigation', async () => {
  const f = fixture();
  f.remote.threads[0].updatedAt=24;
  f.local.api.listProjects = f.remote.api.listProjects = async () => { throw new Error('最近对话不应读取项目'); };
  const list = await f.send('1');
  assert.match(list, /`1` \| 远程任务 \| 远程 · 开发机[\s\S]*`2` \| 本地任务 \| 本机 Codex（本地）/);
  const detail = await f.send('1');
  assert.match(detail, /远程任务/);
  assert.match(menu(detail), /`1` \| 查看进展[\s\S]*`2` \| 阅读对话记录[\s\S]*`3` \| 继续对话[\s\S]*`4` \| 重命名对话/);
  assert.equal(await f.send('不应发送给 Codex'),detail);
  assert.match(await f.send('4'),/\| 新名称 \| 重命名当前对话/);
  const rename = await f.send('远程周报');
  assert.match(rename,/远程周报/);
  assert.equal(f.remote.threads[0].title,'远程周报');
  assert.equal(f.local.threads[0].title,'本地任务');
  const back = await f.send('0');
  assert.match(back, /`1` \| 远程周报 \| 远程 · 开发机[\s\S]*`2` \| 本地任务 \| 本机 Codex（本地）/);
  assert.doesNotMatch(back,/远程任务/);
  const talk = await f.sequence(['1','3']);
  assert.match(menu(talk), /`3` \| 查看\/切换模型[\s\S]*`4` \| 重命名对话[\s\S]*\| 文字 \|/);
  await f.sequence(['4','最终周报']);
  assert.equal(isChatPrompt('写周报',f.sessions.get('test')),true);
  assert.match(await f.send('写周报'), /开发机 \/ 最终周报/);
  assert.match(menu(await f.send('0')), /`3` \| 继续对话/);
  assert.match(await f.send('0'), /`1` \| 最终周报 \| 远程 · 开发机/);
  assert.deepEqual(f.remote.writes,[{rename:'t',title:'远程周报'},{rename:'t',title:'最终周报'},{id:'t',text:'写周报',model:undefined}]);
  assert.deepEqual(f.local.writes,[]);
});

test('archiving a recent chat invalidates its displayed number, pending rename and open prompt without affecting another host', async () => {
  const f = fixture();
  const list = await f.send('1');
  assert.match(list, /`1` \| 本地任务 \| 本机 Codex（本地）/);
  const recent = structuredClone(f.sessions.get('test'));
  await f.sequence(['1','4']);
  const rename = structuredClone(f.sessions.get('test'));
  await f.sequence(['0','3']);
  const talk = structuredClone(f.sessions.get('test'));
  f.local.threads.shift();
  for (const [snapshot, text] of [[recent,'1'],[rename,'过期的改名'],[talk,'过期的续聊']]) {
    f.sessions.set('test', snapshot);
    const updated = await f.send(text);
    assert.match(updated,/已不在可见列表/);
    assert.match(updated, /远程任务 \| 远程 · 开发机/);
    assert.doesNotMatch(updated, /本地任务 \| 本机|\| 文字 \|/);
  }
  assert.deepEqual(f.remote.writes,[]);
  assert.deepEqual(f.local.writes,[]);
});

test('renaming a chat from its project supports numeric titles and updates the row only after Codex accepts the name', async () => {
  const f = fixture();
  await f.sequence(['2','1','1','4']);
  const rename = f.local.api.renameThread;
  f.local.api.renameThread = async () => { throw new Error('主机暂时不能改名'); };
  assert.match(await f.send('第一次改名'),/主机暂时不能改名/);
  assert.equal(f.local.threads[0].title,'本地任务');
  assert.equal(f.sessions.get('test').stack.at(-1).screen,'rename');
  f.local.api.renameThread = rename;
  const confirmed = await f.send('123');
  assert.match(confirmed,/^\*\*123（记录未确认结束）\*\*\n\n---\n\n对话名称已更新。/);
  const list = await f.send('0');
  assert.match(list,/`1` \| 123 \| 本机 Codex（本地）/);
  assert.doesNotMatch(list,/本地任务 \|/);
  assert.match(await f.send('1'),/^\*\*123（记录未确认结束）\*\*/);
  assert.deepEqual(f.local.writes,[{rename:'t',title:'123'}]);
});

test('catalogues render typed columns and keep selectable rows distinct from numbered navigation', async () => {
  const f = fixture();
  Object.assign(f.connections[0], {kind:'endpoint', name:'远程 · configured.example'});
  Object.assign(f.connections[1], {kind:'wsl', name:'WSL · Ubuntu'});
  Object.assign(f.local.threads[0], {title:'周报 · 计划 | 讨论', lastTurnStatus:'completed'});
  f.remote.threads[0].status = 'active';
  const recent = await f.send('1');
  assert.match(recent, /^\| 编号 \| 标题 \| 所在主机 \| 状态 \|$/m);
  assert.ok(recent.includes('| `1` | 周报 · 计划 \\| 讨论 | 远程 · configured.example | 最近一轮已完成 |'));
  assert.ok(recent.includes('| `2` | 远程任务 | WSL · Ubuntu | 进行中 |'));
  assert.doesNotMatch(menu(recent), /\| `[1-9]\d*`|周报|远程任务/);
  assert.doesNotMatch(recent, /本机 Codex|WSL · WSL|远程 · 远程/);

  const projects = await f.sequence(['00','2']);
  assert.match(projects, /^\| 编号 \| 项目 \| 所在主机 \| 对话数 \|$/m);
  assert.match(menu(projects), /^\| `2` \| 选择远程项目 \|$/m);
  const remote = await f.send('2');
  assert.match(remote, /^\| 编号 \| 主机 \| 接入方式 \|$/m);
  assert.match(remote, /^\| `1` \| WSL · Ubuntu \| WSL \|$/m);
  const threads = await f.sequence(['1','1']);
  assert.match(threads, /^\| `1` \| 远程任务 \| WSL · Ubuntu \| 进行中 \|$/m);
  assert.doesNotMatch(menu(threads), /远程任务|WSL/);
  assert.match(menu(threads), /^\| `3` \| 查看项目进展 \|$/m);
  const models = await f.sequence(['1','3','3']);
  assert.match(models, /^\| 编号 \| 模型 \| 模型 ID \| 默认 \|$/m);
  assert.match(models, /^\| `1` \| Alpha \| alpha \| 是 \|$/m);
  assert.doesNotMatch(menu(models), /Alpha/);
  await f.send('1');
  assert.equal(f.sessions.get('test').models.remote.t, 'alpha');
  Object.assign(f.connections[1], {kind:'ssh', name:'SSH · lab'});
  assert.match(await f.sequence(['00','1']), /^\| `2` \| 远程任务 \| 远程 · lab \| 进行中 \|$/m);
});

test('old chat choices gain structured cells without guessing titles from labels or reassigning a number', async () => {
  const f = fixture();
  const forgetCells = () => {
    for (const choice of f.sessions.get('test').stack.at(-1).options) {
      if (!choice.cells) continue;
      delete choice.cells;
      choice.label = '旧的展示字符串 · 切勿拆分 | 状态';
    }
  };
  await f.send('1');
  forgetCells();
  f.remote.threads[1].updatedAt = 60;
  f.local.threads[0].title = '真实 | 标题 · 空闲';
  const recent = await f.send('重显');
  assert.ok(recent.includes('| `1` | 真实 \\| 标题 · 空闲 | 本机 Codex（本地） | 未加载 |'));
  assert.doesNotMatch(recent, /旧的展示字符串/);
  assert.match(await f.send('1'), /^\*\*真实 \\\| 标题 · 空闲（记录未确认结束）\*\*/);
  await f.sequence(['00','2','1']);
  forgetCells();
  f.local.threads[1].updatedAt = 100;
  const project = await f.send('重显');
  assert.ok(project.includes('| `1` | 真实 \\| 标题 · 空闲 | 本机 Codex（本地） | 未加载 |'));
  assert.doesNotMatch(project, /旧的展示字符串/);
  assert.match(await f.send('2'), /^\*\*本地第二个任务（已中断）\*\*/);
  assert.deepEqual(f.remote.writes, []);
  assert.deepEqual(f.local.writes, []);
});

test('a new chat requires a project, and project creation validates the directory on the selected host', async () => {
  const f = fixture();
  const target = await f.send('3');
  assert.doesNotMatch(target, /直接与 Codex 对话/);
  assert.match(target, /`1` \| 本地项目[\s\S]*`2` \| 创建项目[\s\S]*`3` \| 选择远程项目/);
  const enterPath = await f.sequence(['3', '1', '2']);
  assert.equal(menu(await f.send('relative/project')), menu(enterPath));
  assert.equal(f.remote.writes.length, 0);
  assert.match(await f.send('/srv/dev/reports'), /使用目录名「reports」创建/);
  const created = await f.send('1');
  assert.match(created, /项目已创建/);
  assert.match(created, /\| 文字 \| 继续对话/);
  await f.send('开始项目任务');
  assert.deepEqual(f.remote.writes, [
    { create: { name: 'reports', path: '/srv/dev/reports' } },
    { thread: { projectId: 'p1', cwd: '/srv/dev/reports' } },
    { id: 'new-2', text: '开始项目任务', model: undefined },
  ]);
  await f.sequence(['00', '3', '无项目消息']);
  assert.deepEqual(f.local.writes, []);
  await f.sequence(['00', '3', '2', 'C:\\work\\demo', '自选名称']);
  assert.deepEqual(f.local.writes, [
    {create:{name:'自选名称',path:'C:\\work\\demo'}}, {thread:{projectId:'p1',cwd:'C:\\work\\demo'}},
  ]);
  await f.sequence(['00', '3', '1', '已有项目的任务']);
  assert.deepEqual(f.local.writes.slice(-2), [
    {thread:{projectId:'p',cwd:'/projects/sample'}}, {id:'new-3',text:'已有项目的任务',model:undefined},
  ]);
});

test('new empty project chats can inspect a model and context before their first turn', async () => {
  const f = fixture();
  await f.sequence(['3','1']);
  assert.match(await f.send('3'), /当前模型：尚未记录[\s\S]*若要切换，选择下列模型。/);
  await f.send('1');
  assert.match(await f.send('3'), /当前模型：尚未记录[\s\S]*下轮模型：alpha/);
  assert.match(await f.sequence(['0','5']), /上下文用量：暂无记录[\s\S]*压缩状态：暂无记录/);
  assert.deepEqual(f.local.writes,[{thread:{projectId:'p',cwd:'/projects/sample'}}]);
  await f.sequence(['0','开始任务']);
  assert.deepEqual(f.local.writes.at(-1),{id:'new-2',text:'开始任务',model:'alpha'});
});

test('the creation response identifies an empty chat model even while its model catalogue is down', async () => {
  const f = fixture();
  const create = f.local.api.createThread;
  f.local.api.createThread = async input => ({...await create(input),model:'creation-model'});
  f.local.api.listModels = async () => { throw new Error('模型目录超时'); };
  const models = await f.sequence(['3','1','3']);
  assert.match(models,/当前模型：creation-model[\s\S]*无法读取可选模型：模型目录超时/);
  assert.doesNotMatch(models, /若要切换|\| `1`/);
  assert.equal(f.local.writes.length,1);
});

test('retrying chat creation after the project was created writes only the missing chat', async () => {
  const f = fixture();
  const attempts=[];
  const create = f.local.api.createThread;
  f.local.api.createThread = async input => {
    attempts.push(input);
    if (attempts.length === 1) throw new Error('创建对话暂时失败');
    return create(input);
  };
  const failed = await f.sequence(['3','2','/work/retry','1']);
  assert.match(failed,/创建对话暂时失败/);
  assert.match(menu(failed),/`1` \| 在此项目中新建对话/);
  assert.equal(f.local.projects.length,2);
  assert.deepEqual(f.local.writes,[{create:{name:'retry',path:'/work/retry'}}]);
  await f.send('无效的重试方式');
  assert.equal(attempts.length,1);
  const opened = await f.send('1');
  assert.match(opened,/发送第一条消息开始对话/);
  assert.deepEqual(attempts,[{projectId:'p1',cwd:'/work/retry'},{projectId:'p1',cwd:'/work/retry'}]);
  assert.deepEqual(f.local.writes,[{create:{name:'retry',path:'/work/retry'}},{thread:{projectId:'p1',cwd:'/work/retry'}}]);
  assert.equal(f.local.projects.length,2);
  assert.equal(f.local.threads.filter(t=>t.projectId==='p1').length,1);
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
  await f.sequence(['2', '1', '1', '3']);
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
  const registered = await f.sequence(['3', '2', '/work/new', '1']);
  assert.match(registered, /项目已创建[\s\S]*发送第一条/);
  const previous = await f.send('0');
  assert.match(previous, /新对话/);
  assert.match(previous, /旧目录中的对话/);
  assert.equal(f.local.writes.filter(w => w.thread).length, 1);
  // A temporary read failure after a successful creation still leaves an actionable menu.
  await f.sequence(['00', '3', '3', '/work/another']);
  const list = f.local.api.listProjects;
  f.local.api.listProjects = async () => { throw new Error('网络故障'); };
  const fallback = await f.send('1');
  assert.match(fallback, /项目已创建/);
  assert.match(fallback, /发送第一条/);
  f.local.api.listProjects = list;
  const fallbackList = await f.send('0');
  assert.match(fallbackList, /^\| `1` \| 新对话 \| 本机 Codex（本地） \| 空闲 \|$/m);
  assert.match(menu(fallbackList), /`2` \| 刷新对话列表/);
  await f.send('2');
  assert.equal(f.local.writes.filter(w => w.create).length, 2);
  assert.equal(f.local.writes.filter(w => w.thread).length, 2);
});

test('pagination is navigable with numbers alone and errors preserve the displayed choices', async () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) f.local.projects.push({ id: 'p' + i, name: '分类' + i, roots: ['/other/' + i] });
  const first = await f.send('2');
  assert.match(first, /`9` \| 下一页/);
  const second = await f.send('9');
  assert.match(second, /第 2\/2 页/);
  assert.equal(menu(await f.send('100')), menu(second));
  await f.send('0');
  await f.sequence(['2', '1', '1', '3']);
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
  assert.match(menu(await f.send('0')), /`3` \| 继续对话/);
  assert.match(menu(await f.send('0')), /项目对话/);

  f.sessions.set('test', {...old,menuVersion:3,stack:[oldTarget]});
  const oldNumber = await f.send('3');
  assert.match(oldNumber,/菜单已更新[\s\S]*最近对话/);
  assert.deepEqual(f.sessions.get('test').models,old.models);
  assert.equal(f.local.writes.length,1);

  // The old fourth option is never replayed as the new rename action.
  f.sessions.set('test',{...old,menuVersion:3,stack:[oldTarget,task]});
  assert.match(await f.send('4'),/菜单已更新/);
  assert.equal(f.sessions.get('test').stack.at(-1).screen,'talk');
  await f.send('恢复旧模型');
  assert.deepEqual(f.local.writes.at(-1),{id:'t',text:'恢复旧模型',model:'selected-model'});
  assert.match(menu(await f.send('0')), /`3` \| 继续对话/);

  f.local.projects.length = 0;
  f.sessions.set('test', { ...old, stack: [oldTarget, task] });
  assert.match(await f.send('这条不能发给归档项目'), /请重新选择项目和对话/);
  assert.equal(f.local.writes.length, 2);
});

test('archiving a project invalidates its displayed numbers, its open thread menu and a selected chat', async () => {
  const f = fixture();
  f.local.projects.push({ id: 'other', name: '保留的项目', roots: ['/other'] });
  await f.send('2');
  const listState = structuredClone(f.sessions.get('test'));
  const threadMenu = await f.send('1');
  assert.match(threadMenu, /`3` \| 查看项目进展/);
  const threadsState = structuredClone(f.sessions.get('test'));
  await f.sequence(['1','3']);
  const talkState = structuredClone(f.sessions.get('test'));
  await f.sequence(['00','3']);
  const createState = structuredClone(f.sessions.get('test'));
  f.local.projects.shift();
  for (const [snapshot, text] of [[listState, '1'], [listState, '/home extra'], [threadsState, '3'], [talkState, '尝试继续'], [talkState, '0'], [createState,'1']]) {
    f.sessions.set('test', snapshot);
    const page = await f.send(text);
    assert.match(page, /保留的项目/);
    assert.doesNotMatch(page, /本地项目|本地任务/);
    assert.equal(f.sessions.get('test').stack.at(-1).screen, 'projects');
    assert.deepEqual(f.local.writes, []);
  }
});

test('archived chats leave both the selectable menu and a saved project count without renumbering unaffected projects', async () => {
  const f = fixture();
  f.local.threads.push({id:'extra',title:'待归档',cwd:'/projects/sample',updatedAt:10});
  f.local.projects.push({id:'other',name:'另一个项目',roots:['/other']});
  const before = await f.send('2');
  assert.match(before, /`1` \| 本地项目 \| 本机 Codex（本地） \| 3 \|/);
  const stored = structuredClone(f.sessions.get('test'));
  await f.sequence(['1','1','3']);
  f.local.threads.splice(0,1);
  f.local.threads.pop();
  // A second project's newer chat changes the catalogue sort order.
  f.local.threads.push({id:'other-chat',title:'另一项任务',cwd:'/other',updatedAt:100});
  assert.match(await f.send('继续归档的任务'), /对话列表已有变动/);
  assert.deepEqual(f.local.writes, []);
  const back = await f.send('0');
  assert.match(back, /`1` \| 本地项目 \| 本机 Codex（本地） \| 1 \|/);
  assert.match(back, /`2` \| 另一个项目 \| 本机 Codex（本地） \| 1 \|/);
  f.sessions.set('test',stored);
  assert.match(await f.send('重显之前的菜单'), /`1` \| 本地项目 \| 本机 Codex（本地） \| 1 \|/);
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
  const groups = await f.send('2');
  assert.match(groups, /无项目对话/);
  assert.match(groups, /历史对话/);
  assert.doesNotMatch(groups, /anonymous/);
  for (const [number, id] of [['1', 's'], ['2', 'l']]) {
    const page = await f.sequence(['00', '2', number]);
    assert.doesNotMatch(menu(page), /新建对话/);
    const frame = f.sessions.get('test').stack.at(-1);
    frame.options.push({ action: 'newThread', label: '旧菜单的创建操作' });
    const stale = await f.send(String(frame.options.length));
    assert.doesNotMatch(stale, /旧菜单的创建操作|新建对话/);
    await f.sequence(['1', '3', '接着聊']);
    assert.deepEqual(f.local.writes.at(-1), { id, text: '接着聊', model: undefined });
  }
  assert.equal(f.local.writes.some(op => op.thread), false);
  const available = await f.sequence(['00','3']);
  assert.doesNotMatch(menu(available), /历史对话|无项目对话/);
  assert.match(menu(available), /`1` \| 创建项目/);

  const migrated = { screen: 'detail', mode: 'view', connectionId: 'local', host: '本机',
    project: { key: 'cwd:/anonymous', name: 'anonymous' }, thread: { id: 'l' } };
  f.sessions.set('test', { menuVersion: 2, stack: [migrated], models: {} });
  assert.match(await f.send('记录'), /目录旧对话/);
  const back = await f.sequence(['0', '0']);
  assert.match(back, /历史对话/);
  assert.doesNotMatch(back, /anonymous|新建对话/);
});
