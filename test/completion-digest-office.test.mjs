import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { callbackServer } from '../src/http.mjs';
import { OfficeWorker } from '../src/office.mjs';
import { Store } from '../src/store.mjs';

async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

function host(projectName) {
  const threads = new Map(), events = [], prompts = [];
  const client = {
    listProjects:async () => [{id:'project', name:projectName, roots:['/work']}],
    listThreads:async ({includedThreadIds} = {}) => [...threads.values()].filter(t => !includedThreadIds || includedThreadIds.includes(t.id)),
    getThread:async id => threads.get(id),
    scanCompletedTurns:async ({since, until}) => events.filter(e => e.completedAt >= since && e.completedAt <= until),
    async sendTurn(id, text) {
      prompts.push([id, text]);
      return '原会话已收到后续任务。';
    },
  };
  function add(id, title, answer, at, {unread = true} = {}) {
    const turnId = id + '-turn';
    const turn = {id:turnId, status:'completed', userText:'处理' + title, assistantText:answer, completedAt:at / 1000};
    threads.set(id, {id, title, cwd:'/work', projectId:'project', status:'idle', updatedAt:at / 1000, turns:[turn]});
    if (unread) events.push({threadId:id, turnId, title, cwd:'/work', projectId:'project', nativeUnread:true, completedAt:at});
  }
  return {client, add, prompts};
}

function numberedRows(text) {
  return [...text.matchAll(/^\| `(\d+)` \| ([^|]+?) \|/gm)].map(match => [Number(match[1]), match[2]]);
}

test('office callbacks open a numbered remote result, return to the current chat, and ignore a digest until something new completes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-digest-office-'));
  const store = new Store(directory);
  const sessionId = 'office-room/17', received = [];
  const office = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({method:request.method, path:request.url, headers:request.headers,
      body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});
    response.writeHead(204).end();
  });
  const local = host('本地项目'), remote = host('远程项目');
  const worker = new OfficeWorker(store, {
    listConnections:() => [{id:'local',name:'本机'}, {id:'ssh:example',name:'开发机'}],
    forConnection(id) {
      assert.ok(['local','ssh:example'].includes(id));
      return id === 'local' ? local.client : remote.client;
    },
  });
  const callback = callbackServer({store, worker});
  t.after(async () => {
    await worker.stop();
    await Promise.all([close(callback),close(office)]);
    store.close();
    await rm(directory, {recursive:true,force:true});
  });
  store.saveSettings({url:await listen(office), appId:'test-app', token:'test-token'});
  const url = await listen(callback) + '/callbacks/office/' + store.settings().secret;
  const account = store.activeOfficeAccount();
  const start = Math.ceil(Date.now() / 1000) * 1000 + 10_000;
  // Deliberately reuse this native chat and turn ID on the second host.
  local.add('shared','原会话','当前讨论仍在原会话。',start - 20_000,{unread:false});
  worker.start();

  async function settle() {
    const deadline = Date.now() + 7_000;
    // The next callback must follow the HTTP 204 and the associated outbox commit.
    while (worker.jobs.size || worker.deliveries.size || store.pending(account,1).length || store.dueReplies(account,1).length) {
      assert.ok(Date.now() < deadline, 'office callback and outgoing delivery did not finish');
      await delay(5);
    }
  }
  async function send(text) {
    const offset = received.length;
    const response = await fetch(url, {method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({sessionId,text})});
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), {accepted:true});
    await settle();
    assert.ok(received.length > offset, 'office received no reply for ' + text);
    return received.at(-1).body.text;
  }
  async function scan(seconds) {
    const offset = received.length;
    await worker.scanCompletions(start + seconds * 1000);
    await settle();
    return received.slice(offset).map(row => row.body.text);
  }

  for (const choice of ['2','1','1']) await send(choice);
  assert.match(await send('3'), /可输入 · 对话交互/);
  local.add('review','本地审阅','本地审阅结果。',start + 2000);
  remote.add('shared','远程编译','远程编译产物已验证。',start + 1000);
  const first = await scan(3);
  assert.equal(first.length, 1);
  assert.deepEqual(numberedRows(first[0]), [[1,'本地审阅'],[2,'远程编译'],[3,'忽略并继续当前流程']]);
  assert.match(first[0], /远程项目 \| 开发机/);
  assert.match(await send('2'), /远程编译[\s\S]*已生成的内容[\s\S]*远程编译产物已验证。/);
  assert.match(await send('0'), /原会话[\s\S]*当前讨论仍在原会话。[\s\S]*可输入 · 对话交互/);
  assert.deepEqual(await scan(4), []);

  remote.add('report','测试报告','报告已完成。',start + 5000);
  local.add('docs','文档校对','文档已校对。',start + 6000);
  const second = await scan(7);
  assert.equal(second.length, 1);
  assert.deepEqual(numberedRows(second[0]), [[1,'文档校对'],[2,'测试报告'],[3,'本地审阅'],[4,'忽略并继续当前流程']]);
  assert.match(await send('4'), /已忽略[\s\S]*原会话[\s\S]*可输入 · 对话交互/);
  assert.match(await send('继续上次讨论'), /原会话已收到后续任务/);
  assert.deepEqual(local.prompts, [['shared','继续上次讨论']]);
  assert.deepEqual(remote.prompts, []);
  assert.deepEqual(await scan(8), []);

  remote.add('batch','新批次','新批次已完成。',start + 9000);
  const third = await scan(10);
  assert.equal(third.length, 1);
  assert.deepEqual(numberedRows(third[0]).map(([,title]) => title), ['新批次','文档校对','测试报告','本地审阅','忽略并继续当前流程']);
  assert.deepEqual(await scan(11), []);
  for (const {method, path, headers, body} of received) {
    assert.deepEqual([method,path,headers['x-app-id'],headers['x-app-token']], ['POST','/v1/messages','test-app','test-token']);
    assert.equal(body.sessionId, sessionId);
    assert.equal(body.format, 'markdown');
  }
});
