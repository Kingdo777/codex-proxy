import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Store, accountKey } from '../src/store.mjs';
import { OfficeWorker } from '../src/office.mjs';
import { createChatHandler, withMenu } from '../src/chat.mjs';
import { callbackServer, adminServer } from '../src/http.mjs';

async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

function close(server) {
  return new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

function request(url, method, body) {
  return fetch(url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function waitFor(read) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail('timed out waiting for office delivery');
}

test('HTTP callback accepts durably, posts markdown with original session ID, and routes progress during an active turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'office-proxy-'));
  const store = new Store(dir);
  const received = [];
  let attempts = 0;
  const office = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    attempts++;
    if (attempts === 1) { res.writeHead(503).end(); return; }
    received.push({ path: req.url, method: req.method, headers: req.headers, ...JSON.parse(Buffer.concat(chunks)) });
    res.writeHead(204).end();
  });
  const officeUrl = await listen(office);
  const thread = { id: 'thread1', title: '项目对话', projectId: 'p', cwd: '/work', status: 'idle', updatedAt: 1 };
  const { promise: turn, resolve: finish } = Promise.withResolvers();
  let turnStarted = false;
  const steers = [];
  const codex = {
    listProjects: async () => [{ id: 'p', name: '项目 A', roots: ['/work'] }],
    listThreads: async () => [thread],
    getThread: async () => ({
      ...thread, status: turnStarted ? 'active' : 'idle',
      turns: [{ id: 't1', status: turnStarted ? 'inProgress' : 'completed', userText: '上一条', liveText: turnStarted ? '已生成第一段' : '' }]
    }),
    hasActiveTurn: () => turnStarted,
    steerTurn: async (id, text) => { steers.push([id, text]); return { turnId: 't1' }; },
    sendTurn: async (threadId, text) => {
      assert.deepEqual([threadId, text], ['thread1', '继续写代码']);
      turnStarted = true;
      return turn;
    }
  };
  const worker = new OfficeWorker(store, codex);
  const callback = callbackServer({ store, worker });
  const callbackOrigin = await listen(callback);
  const admin = adminServer({ store, codex, worker, callbackOrigin });
  const ui = await listen(admin);
  worker.start();
  t.after(async () => {
    finish('已完成');
    await worker.stop();
    await Promise.all([close(admin), close(callback), close(office)]);
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const api = ui + '/api/settings';
  const initial = await (await fetch(api)).json();
  const address = initial.callbackUrl;
  const sessionId = ' 群组-A/01 ';
  assert.equal((await request(address, 'POST', { sessionId, text: '帮助' })).status, 503);
  assert.equal((await fetch(callbackOrigin + '/api/settings')).status, 404);
  assert.equal((await fetch(api, { headers: { origin: 'https://unrelated.invalid' } })).status, 403);
  const config = { url: officeUrl + '/robot/', appId: 'test-app', token: 'test-secret' };
  const saved = await (await request(api, 'PUT', config)).json();
  assert.deepEqual(saved, { url: officeUrl + '/robot', appId: 'test-app', hasToken: true, callbackUrl: address });
  assert.equal((await request(api, 'PUT', { url: config.url, appId: config.appId })).status, 200);
  assert.equal((await request(api, 'PUT', { url: config.url, appId: 'changed' })).status, 400);
  assert.equal((await request(address, 'POST', { text: '帮助' })).status, 400);
  const send = async text => {
    const reply = await request(address, 'POST', { sessionId, text });
    assert.equal(reply.status, 202);
    assert.deepEqual(await reply.json(), { accepted: true });
  };
  for (const command of ['2', '1', '1', '3', '继续写代码']) await send(command);
  await waitFor(() => turnStarted);
  await send('1');
  await waitFor(() => received.some(reply => reply.text.includes('已生成第一段')));
  await send('先完成注释');
  await waitFor(() => steers.length === 1);
  assert.deepEqual(steers, [['thread1', '先完成注释']]);
  await send('00');
  await waitFor(() => received.at(-1)?.text.includes('最近对话') && received.at(-1)?.text.includes('选择对话'));
  finish('**代码已更新**');
  await waitFor(() => received.at(-1)?.text.includes('**代码已更新**'));
  assert.match(received.at(-1).text.split('\n---\n').at(-1), /新对话/);
  assert.ok(received.every(r => r.text.includes('\n---\n')));
  assert.ok(received.every(r => r.path === '/robot/v1/messages' && r.method === 'POST' &&
    r.headers['x-app-id'] === 'test-app' && r.headers['x-app-token'] === 'test-secret' &&
    r.format === 'markdown' && r.sessionId === sessionId));
  assert.equal(attempts, received.length + 1);
  const changed = await (await request(api, 'PUT', { ...config, appId: 'changed' })).json();
  assert.notEqual(changed.callbackUrl, address);
  assert.equal((await request(address, 'POST', { sessionId, text: '帮助' })).status, 404);
  assert.equal((await fetch(ui + '/settings/robot')).status, 200);
  assert.equal((await (await fetch(ui + '/api/overview')).json()).projects[0].threads[0].id, 'thread1');
});

test('restart retains configuration, session bindings and unsent replies, without replaying a possibly accepted turn', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'office-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let store = new Store(dir);
  assert.throws(() => new Store(dir), error => error.errcode === 5);
  const settings = { url: 'http://localhost', appId: 'demo', token: 'x' };
  const account = accountKey(settings);
  store.saveSettings(settings);
  const secret = store.settings().secret;
  store.enqueue(account, 'same-id', '选择对话 1');
  const [selection] = store.pending(account, 1);
  store.finishJob(selection, { threadId: 'selected' }, ['已打开对话']);
  store.enqueue(account, 'same-id', 'continue');
  const [started] = store.pending(account, 1);
  store.startJob(started.id);
  store.awaitTurn(started, { threadId: 'selected' });
  store.enqueue(account, 'same-id', '帮助');
  store.close();
  store = new Store(dir);
  try {
    store.recover();
    assert.deepEqual(store.session(account, 'same-id'), { threadId: 'selected' });
    assert.equal(store.session('other-robot', 'same-id'), null);
    assert.equal(store.settings().secret, secret);
    assert.deepEqual(store.pending(account, 5).map(r => r.text), ['帮助']);
    let [reply] = store.dueReplies(account, 10);
    assert.equal(reply.text, '已打开对话');
    store.delivered(reply);
    [reply] = store.dueReplies(account, 10);
    assert.match(reply.text, /重启/);
  } finally { store.close(); }
});

test('platform limits split a reply in order and a content rejection does not block later messages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'office-delivery-'));
  const store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const account = 'demo';
  const job = { account, sessionId: 'example' };
  const delivered = [];
  const worker = new OfficeWorker(store, {}, async (_settings, _sessionId, text) => {
    if (text.startsWith('!')) throw Object.assign(new Error(), { status: 422 });
    if (Array.from(text).length > 2) throw Object.assign(new Error(), { status: 413 });
    delivered.push(text);
  });
  store.addReply(job, '甲🐈乙丙丁');
  store.addReply(job, '!rejected');
  store.addReply(job, '完成');
  for (let count = 0; count < 20; count++) {
    const [reply] = store.dueReplies(account, 10);
    if (!reply) break;
    await worker.sendReply({}, reply);
  }
  assert.deepEqual(delivered, ['甲🐈', '乙', '丙丁', '完成']);
  assert.equal(store.dueReplies(account, 10).length, 0);
});

test('413 keeps an office menu together or resends complete rows with their original headings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'office-table-'));
  const store = new Store(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const divider = '\n\n---\n\n';
  const body = '**本轮进展**' + divider + '已完成核对。';
  const header = '| 输入 | 操作 |\n| --- | --- |';
  const heading = '**可输入 · 选择对话**';
  const options = [['1', '周报 🐈'], ['2', '里程碑 \\| 验收'], ['3', '预算'], ['4', '人手'],
    ['5', '进度'], ['6', '范围'], ['0', '返回上一级'], ['00', '主菜单']];
  const rows = options.map(([input, label]) => '| `' + input + '` | ' + label + ' |');
  const menu = heading + '\n\n' + header + '\n' + rows.join('\n');
  const home = withMenu(body);
  const homeMenu = home.slice(home.lastIndexOf(divider) + divider.length);
  const longLabel = '项目🐈'.repeat(90);
  const longMenu = heading + '\n\n' + header + '\n| `1` | ' + longLabel + ' |\n| `2` | 继续 |';
  async function deliver(text, limit) {
    const account = 'office', job = { account, sessionId: 'team' };
    const received = [];
    const worker = new OfficeWorker(store, {}, async (_settings, _sessionId, part) => {
      if (Buffer.byteLength(part) > limit) throw Object.assign(new Error(), { status: 413 });
      received.push(part);
    });
    store.addReply(job, text);
    store.addReply(job, '下一条');
    for (let i = 0; i < 200; i++) {
      const [reply] = store.dueReplies(account, 1);
      if (!reply) break;
      await worker.sendReply({}, reply);
    }
    assert.deepEqual(store.dueReplies(account, 1), []);
    assert.equal(received.pop(), '下一条');
    return received;
  }

  assert.deepEqual(await deliver(home, Buffer.byteLength(homeMenu)), [body, homeMenu]);

  const [first, ...tables] = await deliver(body + divider + menu, Buffer.byteLength(heading + '\n\n' + header + '\n' + rows.slice(0, 2).join('\n')));
  assert.equal(first, body);
  assert.ok(tables.length > 1);
  assert.deepEqual(tables.flatMap((part, i) => {
    const prefix = (i === 0 ? heading + '\n\n' : '') + header + '\n';
    assert.ok(part.startsWith(prefix));
    return part.slice(prefix.length).split('\n');
  }), rows);

  const [intro, menuTitle, ...rest] = await deliver(body + divider + longMenu, 90);
  assert.equal(intro, body);
  assert.equal(menuTitle, heading);
  assert.equal(rest.pop(), header + '\n| `2` | 继续 |');
  assert.ok(rest.length > 1);
  assert.equal(rest.join(''), '`1`　' + longLabel);

  const dataHeader = '| 编号 | 标题 | 所在主机 | 状态 |\n| --- | --- | --- | --- |';
  const chats = Array.from({length:8}, (_,i) => '| `' + (i+1) + '` | 设计评审 | SSH · 开发机 | 空闲 |');
  const data = dataHeader + '\n' + chats.join('\n');
  const parts = await deliver('**最近对话**\n\n' + data + divider + homeMenu,
    Buffer.byteLength(dataHeader + '\n' + chats.slice(0, 2).join('\n')));
  assert.equal(parts.shift(), '**最近对话**');
  assert.equal(parts.pop(), homeMenu);
  assert.deepEqual(parts.flatMap(part => {
    assert.ok(part.startsWith(dataHeader + '\n'));
    return part.slice(dataHeader.length + 1).split('\n');
  }), chats);
});

test('HTTP 413 keeps mobile home, collapsed, expanded and already-queued shortcut footers intact', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'office-mobile-limit-'));
  const store = new Store(directory), received = [], rejected = [];
  const limits = new Map();
  const platform = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { sessionId, text, format } = JSON.parse(Buffer.concat(chunks));
    if (Buffer.byteLength(text) > limits.get(sessionId)) {
      rejected.push(sessionId);
      res.writeHead(413).end();
      return;
    }
    received.push({ sessionId, text, format });
    res.writeHead(204).end();
  });
  const url = await listen(platform);
  t.after(async () => { await close(platform); store.close(); await rm(directory, {recursive:true,force:true}); });
  const settings = {url, appId:'demo', token:'test'}, account = accountKey(settings);
  const worker = new OfficeWorker(store, {});
  const body = '**构建检查**\n\n---\n\n' + '检查项目与文档🐈。'.repeat(55);
  let state;
  const selectScene = createChatHandler({codex:{},getSession:()=>null,getDefaultScene:()=>'mobile',
    saveSession:(_id,value)=>{state=value;},send:()=>{}});
  await selectScene({sessionId:'fixture',text:'/scene'});
  const divider = '\n\n---\n\n', hint = '`?` 查看快捷指令';
  const home = withMenu(body, undefined, 'mobile');
  const collapsed = withMenu(body, state, 'mobile');
  const expanded = withMenu(body, state, 'mobile', {showShortcuts:true});
  const footerOf = text => text.slice(text.lastIndexOf(divider) + divider.length);
  assert.match(footerOf(home), /^\*\*快捷指令 · Codex 主菜单\*\*[\s\S]+`4` 显示场景$/);
  assert.equal(footerOf(collapsed), hint);
  assert.match(footerOf(expanded), /^\*\*快捷指令 · 显示场景\*\*[\s\S]+`3` 跟随默认设置/);
  for (const [sessionId, message] of [
    ['home', home], ['collapsed', collapsed], ['expanded', expanded],
    // Outbox entries written before the home menu started showing its actions.
    ['previous-home', body + divider + hint],
  ]) {
    const footer = footerOf(message);
    const limit = footer === hint ? 240 : Buffer.byteLength(footer);
    limits.set(sessionId, limit);
    store.addReply({account,sessionId}, message);
    for (let i=0; i<100; i++) {
      const [reply] = store.dueReplies(account,1);
      if (!reply) break;
      await worker.sendReply(settings,reply);
    }
    assert.equal(store.dueReplies(account,1).length,0);
    assert.ok(rejected.includes(sessionId));
    const parts = received.filter(r => r.sessionId===sessionId);
    assert.ok(parts.length>2 && parts.every(r => r.format==='markdown'));
    assert.ok(parts.every(r => Buffer.byteLength(r.text) <= limit));
    assert.equal(parts.pop().text,footer);
    assert.equal(parts.map(part => part.text).join(''),body);
  }
});
