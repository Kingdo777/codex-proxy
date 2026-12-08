import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { adminServer, callbackServer } from '../src/http.mjs';
import { OfficeWorker } from '../src/office.mjs';
import { SIMULATOR_ACCOUNT, Store } from '../src/store.mjs';

async function listen(server) {
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

function close(server) {
  return new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
}

async function waitFor(check) {
  const deadline=Date.now()+5000;
  while (Date.now()<deadline) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for the local worker');
}

function request(url,method,body) {
  return fetch(url,{method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
}

test('scene settings work before robot configuration, keep callback credentials intact, and preserve the outbound message contract', async t => {
  const dir=await mkdtemp(join(tmpdir(),'scene-settings-'));
  const store=new Store(dir), worker=new OfficeWorker(store,{});
  const calls=[];
  const receiver=createServer(async(req,res)=>{
    const chunks=[]; for await (const chunk of req) chunks.push(chunk);
    calls.push({path:req.url,headers:req.headers,body:JSON.parse(Buffer.concat(chunks))});
    res.writeHead(204).end();
  });
  const url=await listen(receiver);
  const callback=callbackServer({store,worker});
  const callbackOrigin=await listen(callback);
  const admin=adminServer({store,worker,codex:{},callbackOrigin});
  const origin=await listen(admin), api=origin+'/api/settings/scene';
  worker.start();
  t.after(async()=>{await worker.stop();await Promise.all([close(receiver),close(callback),close(admin)]);store.close();await rm(dir,{recursive:true,force:true});});
  const original=store.settings();
  const current=async id=>(await(await fetch(origin+'/api/simulator/messages?includeScene=1&sessionId='+id)).json()).scene;
  assert.equal(await current('empty'),'pc');
  assert.deepEqual(await (await fetch(api)).json(),{scene:'pc'});
  assert.deepEqual(await (await request(api,'PUT',{scene:'mobile'})).json(),{scene:'mobile'});
  assert.equal(await current('empty'),'mobile');
  const firstPage = await (await fetch(origin+'/api/simulator/messages?includeScene=1&sessionId=empty')).json();
  assert.equal(firstPage.menu.collapsed,false);
  assert.deepEqual(firstPage.menu.actions.map(a=>[a.input,a.label]),[['1','最近对话'],['2','选择对话'],['3','新对话'],['4','显示场景']]);
  store.enqueue(SIMULATOR_ACCOUNT,'navigating','1');
  const [navigation] = store.pending(SIMULATOR_ACCOUNT,1);
  store.startJob(navigation.id);
  const queuePage = async () => (await fetch(origin+'/api/simulator/messages?includeScene=1&sessionId=navigating')).json();
  assert.equal((await queuePage()).menuPending,true);
  store.awaitTurn(navigation,{scene:'mobile'});
  const background = await queuePage();
  assert.equal(background.pending,true);
  assert.equal(background.menuPending,false);
  store.finishJob(navigation,undefined,[]);
  store.recordSimulatorMessage('empty','assistant','先前的 PC 回复','pc');
  assert.equal(await current('empty'),'mobile');
  store.saveSession({account:SIMULATOR_ACCOUNT,sessionId:'pc-override'},{scene:'pc'});
  assert.equal(await current('pc-override'),'pc');
  for (const scene of [undefined,'PC','other',null,1]) assert.equal((await request(api,'PUT',{scene})).status,400);
  assert.equal((await request(api,'POST',{scene:'pc'})).status,405);
  assert.equal((await fetch(api,{method:'PUT',body:'pc'})).status,415);
  assert.equal((await fetch(api,{method:'PUT',headers:{origin:'https://other.example','content-type':'application/json'},
    body:JSON.stringify({scene:'pc'})})).status,403);
  assert.deepEqual(store.settings(),original);
  assert.equal((await fetch(origin+'/settings/scene/')).status,200);
  const configured=await (await request(origin+'/api/settings','PUT',{url,appId:'fixture-app',token:'fixture-token'})).json();
  assert.equal(store.defaultScene(),'mobile');
  assert.equal(store.settings().secret,original.secret);
  const answer=await request(configured.callbackUrl,'POST',{sessionId:'office-1',text:'00'});
  assert.equal(answer.status,202);
  await waitFor(()=>calls.length===1);
  const [sent]=calls;
  assert.deepEqual(Object.keys(sent.body).sort(),['format','sessionId','text']);
  assert.equal(sent.body.sessionId,'office-1');
  assert.equal(sent.body.format,'markdown');
  assert.ok(!sent.body.text.includes('| 输入 | 操作 |'));
  assert.doesNotMatch(sent.body.text,/`\?` 查看快捷指令/);
  assert.match(sent.body.text,/`1` 最近对话/);
  assert.match(sent.body.text,/`4` 显示场景/);
  await request(configured.callbackUrl,'POST',{sessionId:'office-1',text:'？'});
  await waitFor(()=>calls.length===2);
  assert.match(calls[1].body.text,/`1` 最近对话/);
  assert.equal(sent.path,'/v1/messages');
  assert.equal(sent.headers['x-app-id'],'fixture-app');
  assert.equal(sent.headers['x-app-token'],'fixture-token');
});

test('pre-scene simulator databases migrate once and each rendered reply retains its own scene through restart', async t => {
  const dir=await mkdtemp(join(tmpdir(),'scene-upgrade-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const old=new DatabaseSync(join(dir,'proxy.sqlite'));
  old.exec("CREATE TABLE simulator_messages(id INTEGER PRIMARY KEY,sessionId TEXT NOT NULL,role TEXT NOT NULL,text TEXT NOT NULL,createdAt INTEGER NOT NULL); INSERT INTO simulator_messages VALUES(1,'s','assistant','legacy',1)");
  old.close();
  let store=new Store(dir);
  try {
    store.saveDefaultScene('mobile');
    store.enqueue(SIMULATOR_ACCOUNT,'s','test');
    const [job]=store.pending(SIMULATOR_ACCOUNT,1);
    store.startJob(job.id);
    store.addReply(job,'immediate','pc');
    store.finishJob(job,undefined,[{text:'final',scene:'mobile'}]);
    store.close();
    store=new Store(dir);
    assert.equal(store.defaultScene(),'mobile');
    const page=store.simulatorMessages('s');
    assert.deepEqual(page.messages.filter(m=>m.role==='assistant').map(m=>[m.text,m.scene]),[
      ['legacy','pc'],['immediate','pc'],['final','mobile'],
    ]);
    assert.equal(page.messages.find(m=>m.role==='user').scene,undefined);
    assert.equal(page.pending,false);
  } finally {store.close();}
});

test('restart and unhandled errors render and record the session override or the current default', async t => {
  const dir=await mkdtemp(join(tmpdir(),'scene-recovery-')), store=new Store(dir);
  store.saveDefaultScene('mobile');
  for (const [id, state] of [['override',{scene:'pc'}],['inherits',{}]]) {
    store.enqueue(SIMULATOR_ACCOUNT,id,'生成');
    const job=store.pending(SIMULATOR_ACCOUNT,4).find(row=>row.sessionId===id);
    store.startJob(job.id);
    store.awaitTurn(job,state);
  }
  const unavailable={listConnections(){throw new Error('unavailable');}};
  const worker=new OfficeWorker(store,unavailable);
  worker.start();
  t.after(async()=>{await worker.stop();store.close();await rm(dir,{force:true,recursive:true});});
  for (const [id,scene] of [['override','pc'],['inherits','mobile']]) {
    const recovered=store.simulatorMessages(id).messages.at(-1);
    assert.equal(recovered.scene,scene);
    assert.match(recovered.text,/代理已重启/);
    assert.equal(recovered.text.includes('| 输入 | 操作 |'),scene==='pc');
    if (scene==='mobile') assert.match(recovered.text,/`4` 显示场景/);
    store.enqueue(SIMULATOR_ACCOUNT,id,'00');
    worker.schedule();
    await waitFor(()=>!store.simulatorMessages(id).pending);
    const error=store.simulatorMessages(id).messages.at(-1);
    assert.match(error.text,/处理消息时遇到错误/);
    assert.equal(error.scene,scene);
    assert.equal(error.text.includes('| 输入 | 操作 |'),scene==='pc');
    if (scene==='mobile') assert.match(error.text,/`4` 显示场景/);
  }
});

test('background simulator replies capture the effective scene at delivery, including after a global change', async t => {
  const dir=await mkdtemp(join(tmpdir(),'scene-turn-')), store=new Store(dir);
  const thread={id:'t',title:'Task',projectId:'p',cwd:'/work',status:'idle',updatedAt:1};
  const turn=Promise.withResolvers();
  const codex={
    listProjects:async()=>[{id:'p',name:'Work',roots:['/work']}],listThreads:async()=>[thread],
    getThread:async()=>({...thread,turns:[]}),sendTurn:async()=>turn.promise,
  };
  const worker=new OfficeWorker(store,codex,()=>assert.fail('simulator output must stay local'));
  worker.start();
  t.after(async()=>{turn.resolve('Done');await worker.stop();store.close();await rm(dir,{force:true,recursive:true});});
  const send=text=>{store.enqueue(SIMULATOR_ACCOUNT,'chat',text);worker.schedule();};
  const page=()=>store.simulatorMessages('chat');
  for (const input of ['2','1','1','3','continue']) send(input);
  await waitFor(()=>page().messages.some(m=>m.role==='assistant'&&m.text.includes('已开始处理')));
  const progress=page().messages.at(-1);
  assert.equal(progress.scene,'pc');
  assert.equal(page().pending,true);
  store.saveDefaultScene('mobile');
  turn.resolve('Done');
  await waitFor(()=>!page().pending);
  const final=page().messages.at(-1);
  assert.equal(final.scene,'mobile');
  assert.match(final.text,/Done/);
  assert.ok(!final.text.includes('| 输入 | 操作 |'));
  assert.match(final.text,/`\?` 查看快捷指令$/);
  assert.doesNotMatch(final.text,/阅读对话记录/);
  assert.equal(page().messages.find(m=>m.id===progress.id).scene,'pc');
});
