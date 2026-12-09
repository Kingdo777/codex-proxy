import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { withMenu } from '../src/chat.mjs';
import { adminServer, callbackServer } from '../src/http.mjs';
import { OfficeWorker } from '../src/office.mjs';
import { SIMULATOR_ACCOUNT, Store } from '../src/store.mjs';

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
      origin, callbackOrigin, api: origin + '/api/simulator/messages', store,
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

test('mobile shortcut expansion follows the last menu across reminder messages and polling pages', async () => {
  const script = await readFile(new URL('../public/simulator.js', import.meta.url), 'utf8');
  const expanded = runInNewContext(script + '\nmobileMenuExpanded');
  const detail = {menuVersion:4, stack:[{screen:'detail', heading:'只读对话', options:[
    {action:'status', label:'查看进展'}, {action:'history', label:'阅读记录'},
  ]}]};
  const menu = (scene, showShortcuts) => ({role:'assistant', scene, text:withMenu('详情', detail, scene, {showShortcuts})});
  const reminder = {role:'assistant', scene:'mobile', text:'**对话已完成**\n\n---\n\n测试项目'};
  const user = {role:'user', text:menu('mobile', false).text};
  assert.equal(expanded([reminder], true), true);
  assert.equal(expanded([reminder], false), false);
  assert.equal(expanded([menu('mobile', true), reminder, user], false), true);
  assert.equal(expanded([menu('mobile', true), reminder, menu('mobile', false), reminder], true), false);
  assert.equal(expanded([menu('mobile', true), menu('pc', false), reminder], true), false);
});

test('reading targets exclude a scene prefix, the conversation heading and menu even when those are the only visible blocks', async () => {
  const script=await readFile(new URL('../public/simulator.js', import.meta.url),'utf8');
  const targets=runInNewContext(script+'\nsimulatorResultBlocks');
  const el=(tagName,textContent='')=>({tagName,textContent});
  const prefix=el('P','当前显示场景：手机'), heading=el('P','最近一轮（已完成）'), divider=el('HR');
  const user=el('P','你'), question=el('P','用户也可以输入 Codex'), answer=el('P','实际结果');
  const navigation=el('P','? 查看快捷指令'), footer='\n\n---\n\n`?` 查看快捷指令';
  const history=[prefix,heading,divider,user,question,answer,divider,navigation];
  assert.deepEqual([...targets({children:history},'当前显示场景：手机\n\n**最近一轮（已完成）**\n\n---\n\n正文'+footer)],[user,question,answer]);
  const final=[heading,answer,divider,navigation];
  assert.deepEqual([...targets({children:final},'**Codex 回复 · 测试（已完成）**\n\n实际结果'+footer)],[answer]);
  assert.deepEqual([...targets({children:[heading,divider,navigation]},'仅标题'+footer)],[]);
});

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

test('only an explicit local acknowledgment consumes an eligible simulator result from its own session', async t => {
  const {app} = await fixture(t);
  const path=app.origin+'/api/simulator/read', room='reader';
  const turn={connectionId:'local', threadId:'t', turnId:'done', readThrough:true};
  const sendResult=id=>app.store.addReply({account:SIMULATOR_ACCOUNT,sessionId:id},'**Codex**\n\n测试结果','pc',null,turn);
  sendResult(room); sendResult('other');
  app.store.addReply({account:SIMULATOR_ACCOUNT,sessionId:room},'完成提醒','pc');
  const before=(await history(app,room)).messages, other=(await history(app,'other')).messages;
  assert.equal(before[0].canAcknowledge,true);
  assert.equal(before[1].canAcknowledge,undefined);
  assert.equal(before[0].turnId,undefined);
  assert.deepEqual((await history(app,room)).messages,before);
  assert.equal((await fetch(path)).status,405);
  for (const ids of [undefined,[],[0],[-1],[1.5],['1'],[Number.MAX_SAFE_INTEGER+1],Array(101).fill(1)]) {
    assert.equal((await request(path,'POST',{sessionId:room,messageIds:ids})).status,400);
  }
  assert.equal((await request(path,'POST',{sessionId:'  ',messageIds:[1]})).status,400);
  assert.equal((await request(app.callbackOrigin+'/api/simulator/read','POST',{sessionId:room,messageIds:[1]})).status,404);
  const payload={sessionId:room,messageIds:[other[0].id,before[0].id,before[0].id,before[1].id]};
  assert.deepEqual(await (await request(path,'POST',payload)).json(),{acknowledged:true});
  assert.equal((await request(path,'POST',payload)).status,200);
  assert.equal((await history(app,room)).messages[0].canAcknowledge,undefined);
  assert.equal((await history(app,'other')).messages[0].canAcknowledge,true);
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

test('office and simulator switch from PC tables to mobile numbered choices and expose the selected failure', async t => {
  const reason = '模型不可用。' + '测试连接未启用请求的模型，模型服务未返回生成结果。'.repeat(8) + '请重新选择启用的模型。';
  const hosts = [
    { id:'local', kind:'local', name:'本机 Codex' },
    { id:'remote-wsl:ubuntu', kind:'wsl', name:'WSL · Ubuntu' },
    { id:'remote-ssh-discovered:build', kind:'ssh', name:'SSH · 构建机' },
  ];
  const rows = [
    { id:'work', title:'核对进度', status:'active' },
    { id:'done', title:'更新文档', status:'notLoaded', lastTurnStatus:'completed' },
    { id:'fail', title:'运行检查', status:'notLoaded' },
  ];
  const clients = new Map(hosts.map((host, i) => {
    const thread = { ...rows[i], projectId:'p', cwd:'/example', recencyAt:3-i };
    return [host.id, {
      listProjects: async () => [{id:'p', name:'协作项目', roots:['/example']}],
      listThreads: async () => [thread],
      listRecentThreads: async () => ({threads:[thread], nextCursor:null}),
      lastTurnStatuses: async entries => entries.map(entry => entry.id === 'fail'
        ? {...entry, lastTurnStatus:'failed', lastTurnError:reason} : entry),
      getThread: async id => {
        if (id === 'done') {
          assert.equal(host.kind, 'wsl');
          return {...thread, turns:[{ id:'result', status:'completed', assistantText:'| 项目 | 结果 |\n| --- | --- |\n| 文档 | 完成 |' }]};
        }
        assert.equal(id, 'fail');
        assert.equal(host.kind, 'ssh');
        return { ...thread, turns:[{id:'last', status:'failed', errorMessage:reason}] };
      },
    }];
  }));
  const { app } = await fixture(t, { codex:{listConnections:() => hosts, forConnection:id => clients.get(id)} });
  const delivered = [];
  const platform = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    delivered.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(204).end();
  });
  const url = await listen(platform);
  t.after(() => closeServer(platform));
  const configured = await request(app.origin + '/api/settings', 'PUT', { url, appId:'office-test', token:'test' });
  assert.equal(configured.status, 200);
  const { callbackUrl } = await configured.json();
  const office = async text => {
    const before = delivered.length;
    await send(callbackUrl, 'office-list', text);
    const reply = await waitFor(() => delivered[before], 'outgoing office Markdown');
    assert.equal(reply.sessionId, 'office-list');
    assert.equal(reply.format, 'markdown');
    return reply.text;
  };
  let cursor = 0;
  const simulator = async text => {
    await send(app.api, 'sim-list', text);
    const row = await waitFor(async () => (await history(app, 'sim-list', cursor)).messages.find(m => m.role === 'assistant'), 'simulated Markdown');
    cursor = row.id;
    return row.text;
  };
  for (const replyTo of [office, simulator]) {
    const desktop = await replyTo('1');
    assert.match(desktop, /^\| 编号 \| 标题 \| 所在主机 \| 状态 \|$/m);
    assert.match(desktop, /^\| `1` \| 核对进度 \| 本机 Codex（本地） \| 进行中 \|$/m);
    assert.match(desktop, /^\| `2` \| 更新文档 \| WSL · Ubuntu \| 最近一轮已完成 \|$/m);
    const scenes = await replyTo('/scene');
    assert.equal(optionNumber(scenes, '手机'), '2');
    await replyTo('2');
    const home = await replyTo('00');
    assert.match(home, /`4` 显示场景/);
    assert.doesNotMatch(home, /`\?` 查看快捷指令/);
    const recent = await replyTo('1');
    for (const [i,row] of rows.entries()) assert.ok(recent.includes('`' + (i+1) + '` ' + row.title));
    assert.doesNotMatch(recent, /\||本机|Ubuntu|构建机|进行中|最近一轮已完成|⏳|✅|❌/);
    assert.doesNotMatch(recent, /错误：|错误信息|模型不可用/);
    assert.match(recent, /`0` 返回上一级/);
    assert.match(recent, /`00` 主菜单/);
    assert.doesNotMatch(recent, /`\?` 查看快捷指令/);
    const recentCommands = await replyTo('查看快捷指令');
    assert.match(recentCommands, /`0` 返回上一级/);
    assert.doesNotMatch(recentCommands, /重命名对话/);
    const detail = await replyTo('3');
    assert.doesNotMatch(detail, /阅读对话记录|返回上一级/);
    assert.match(detail, /`\?` 查看快捷指令$/);
    const commands = await replyTo('?');
    assert.match(commands, /`1` 查看进展/);
    assert.match(commands, /`2` 阅读对话记录/);
    const status = await replyTo('1');
    assert.ok(status.includes(reason), 'opening the failed row should preserve its complete error');
    assert.doesNotMatch(status, /阅读对话记录/);
    await replyTo('00');
    await replyTo('1');
    const document = await replyTo('2');
    assert.match(document, /\| 项目 \| 结果 \|\n\| --- \| --- \|\n\| 文档 \| 完成 \|/);
    assert.doesNotMatch(document.slice(document.lastIndexOf('\n\n---\n\n')), /\|/);
    await replyTo('00');
    const projects = await replyTo('2');
    assert.match(projects, /`1` 协作项目/);
    assert.match(projects, /`2` 选择远程项目/);
    assert.match(projects, /`0` 返回上一级/);
    assert.match(projects, /`00` 主菜单/);
    assert.doesNotMatch(projects, /`\?` 查看快捷指令/);
    assert.doesNotMatch(projects, /^\|/m);
    const remotes = await replyTo('2');
    const remoteRow = /^`(\d+)` [^\n]*构建机/m.exec(remotes);
    assert.ok(remoteRow);
    await replyTo(remoteRow[1]);
    const projectChats = await replyTo('1');
    assert.match(projectChats, /`1` 运行检查/);
    assert.doesNotMatch(projectChats, /错误：|错误信息|模型不可用/);
    assert.ok((await replyTo('1')).includes(reason));
    const rename = await replyTo('4');
    assert.match(rename, /新名称 重命名当前对话/);
    assert.match(rename, /`0` 返回上一级/);
    assert.match(rename, /`00` 主菜单/);
    assert.doesNotMatch(rename, /`\?` 查看快捷指令/);
  }
  const messages = (await history(app,'sim-list')).messages.filter(row => row.role === 'assistant');
  assert.equal(messages[0].scene, 'pc');
  assert.equal(messages.at(-1).scene, 'mobile');
});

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
