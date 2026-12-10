import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { callbackServer } from '../src/http.mjs';
import { OfficeWorker } from '../src/office.mjs';
import { Store, completionEventKey } from '../src/store.mjs';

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
  function add(id, title, answer, at, {unread = true, turnId = id + '-turn'} = {}) {
    const turn = {id:turnId, status:'completed', userText:'处理' + title, assistantText:answer, completedAt:at / 1000};
    threads.set(id, {id, title, cwd:'/work', projectId:'project', status:'idle', updatedAt:at / 1000, turns:[turn]});
    if (unread) events.push({threadId:id, turnId, title, cwd:'/work', projectId:'project', nativeUnread:true, completedAt:at});
  }
  return {client, add, prompts};
}

function numberedRows(text) {
  return [...text.matchAll(/^\| `(\d+)` \| ([^|]+?) \|/gm)].map(match => [Number(match[1]), match[2]]);
}

test('a delivered native answer retracts queued notices only on SSH routes verified for that turn', async t => {
  for (const [sourceId, change] of [['legacy',null], ['primary',null], ['legacy','primary'], ['primary','legacy']]) {
    await t.test(sourceId + ' with ' + (change ? 'retargeted ' + change : 'stable routes'), async t => {
      const directory = await mkdtemp(join(tmpdir(),'office-alias-'));
      let store = new Store(directory);
      t.after(async () => { store.close(); await rm(directory,{recursive:true,force:true}); });
      store.saveSettings({url:'http://127.0.0.1',appId:'test',token:'test'});
      const account=store.activeOfficeAccount(), sessionId='room';
      const routes=[{id:'primary',name:'主连接',revision:11},{id:'legacy',name:'旧连接',revision:12,canonicalId:'primary'}];
      const at=1_770_000_000_000, peerId=routes.find(h=>h.id!==sourceId).id;
      const thread={id:'thread',title:'构建',status:'idle',turns:[]};
      const client={
        listThreads:async()=>[thread], getThread:async()=>thread,
        async sendTurn(id,text,{onCompleted}) {
          if (change) routes.find(h=>h.id===change).revision++;
          onCompleted({id:'turn',status:'completed',completedAt:at/1000,hasAssistantText:true});
          return '构建结果。';
        },
      };
      const worker=new OfficeWorker(store,{
        listConnections:()=>structuredClone(routes), forConnection:()=>client,
      });
      worker.schedule=()=>{};
      store.setCompletionEnabled(account,sessionId,true,1);
      const [target]=store.completionTargets();
      store.saveSession(target,{menuVersion:4,stack:[{screen:'talk',mode:'interact',connectionId:sourceId,host:'测试连接',
        thread:{id:thread.id,title:thread.title},heading:'对话交互',options:[]}],models:{}});
      store.enqueue(account,sessionId,'开始构建');
      const [job]=store.pending(account,1);
      store.startJob(job.id);
      await worker.runJob(job,new Set());
      const progress=store.dueReplies(account,1)[0];
      assert.match(progress.text,/已开始处理/);
      store.delivered(progress);
      const event={connectionId:peerId,threadId:thread.id,turnId:'turn',completedAt:at,nativeUnread:true};
      assert.ok(store.enqueueCompletionDigest(target,[{...event,title:'构建',events:[event]}],new Set([completionEventKey(event)]),()=>'未读清单','pc'));
      // Retry the last chunk of the final answer after a restart.
      const final=store.dueReplies(account,1)[0];
      assert.match(final.text,/构建结果。/);
      store.replaceParts(final.id,['开头','结尾']);
      store.delivered(store.dueReplies(account,1)[0]);
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM completion_receipts').get().n,1);
      store.close();
      store=new Store(directory);
      store.delivered(store.dueReplies(account,1)[0]);
      assert.deepEqual(store.dueReplies(account,1).map(r=>r.text),change ? ['未读清单'] : []);
      assert.equal([...store.completionCandidates(target,[event],false)].length,1,'reported answers remain unread');
      assert.equal([...store.completionCandidates(target,[{...event,connectionId:sourceId}],true)].length,0);
    });
  }
});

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
  // Another Codex turn can deliver progress and its final answer after the notice.
  const outstanding=store.activeCompletion(account,sessionId).id, offset=received.length;
  for (const body of ['正在校对原任务。','原任务校对完成。']) {
    store.addReply({account,sessionId},body+'\n\n---\n\n**可输入 · 对话交互**\n\n| 输入 | 操作 |','pc');
  }
  worker.schedule();
  await settle();
  assert.deepEqual(received.slice(offset).map(row=>row.body.text),['正在校对原任务。','原任务校对完成。']);
  assert.equal(store.activeCompletion(account,sessionId).id,outstanding);
  for (const text of ['?', '99']) {
    const replay=await send(text);
    assert.match(replay,/^\*\*当前未读对话\*\*/);
    assert.doesNotMatch(replay,/有新对话已完成/);
    assert.deepEqual(numberedRows(replay),numberedRows(first[0]));
  }
  assert.match(await send('2'), /远程编译[\s\S]*已生成的内容[\s\S]*远程编译产物已验证。/);
  assert.match(await send('0'), /原会话[\s\S]*当前讨论仍在原会话。[\s\S]*可输入 · 对话交互/);
  assert.deepEqual(await scan(4), []);

  remote.add('report','测试报告','报告已完成。',start + 5000);
  local.add('docs','文档校对','文档已校对。',start + 6000);
  const second = await scan(7);
  assert.equal(second.length, 1);
  assert.deepEqual(numberedRows(second[0]), [[1,'文档校对'],[2,'测试报告'],[3,'本地审阅'],[4,'忽略并继续当前流程']]);
  assert.match(await send('4'), /已忽略[\s\S]*原会话[\s\S]*可输入 · 对话交互/);
  local.client.sendTurn = async (id,text,{onCompleted}) => {
    local.prompts.push([id,text]);
    const completedAt = start + 8000, turnId = 'fresh-direct-answer', answer = '原会话已收到后续任务。';
    local.add(id,'原会话',answer,completedAt,{turnId});
    onCompleted({id:turnId,status:'completed',completedAt:completedAt/1000,hasAssistantText:true});
    return answer;
  };
  assert.match(await send('继续上次讨论'), /原会话已收到后续任务/);
  assert.deepEqual(local.prompts, [['shared','继续上次讨论']]);
  assert.deepEqual(remote.prompts, []);
  assert.deepEqual(await scan(8), []);

  remote.add('batch','新批次','新批次已完成。',start + 9000);
  const third = await scan(10);
  assert.equal(third.length, 1);
  assert.deepEqual(numberedRows(third[0]).map(([,title]) => title), ['新批次','原会话','文档校对','测试报告','本地审阅','忽略并继续当前流程']);
  assert.deepEqual(await scan(11), []);
  for (const {method, path, headers, body} of received) {
    assert.deepEqual([method,path,headers['x-app-id'],headers['x-app-token']], ['POST','/v1/messages','test-app','test-token']);
    assert.equal(body.sessionId, sessionId);
    assert.equal(body.format, 'markdown');
  }
});
