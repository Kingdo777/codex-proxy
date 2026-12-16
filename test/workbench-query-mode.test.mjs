import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adminServer } from '../src/http.mjs';
import { createWorkbench } from '../src/workbench/index.mjs';
import { QueryScheduler } from '../src/workbench/query-scheduler.mjs';
import { createTransportBackend, decodeTransportMessage } from '../src/workbench/transport.mjs';
import { tarEntry,tgz } from '../test-support/workbench-tar.mjs';

const source = `globalThis.slowFixture.imports++;
export function createBackend({onMessage}) {
  return {send(message){ globalThis.slowFixture.send(message,onMessage); }};
}`;
const declared = {apiVersion:2,id:'deployed',name:'慢插件',slowQuery:true};
const turn = {connectionId:'host',projectId:'project',threadId:'thread',requestId:'write',text:'hello'};
const nextTick = () => new Promise(resolve=>setImmediate(resolve));

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(),'workbench-query-mode-'));
  const configPath=join(dir,'config.json'), folder=join(dir,'backends','deployed');
  await mkdir(folder,{recursive:true});
  await writeFile(configPath,JSON.stringify({backend:'deployed'}));
  await writeFile(join(folder,'package.json'),JSON.stringify({codexProxy:declared}));
  await writeFile(join(folder,'index.mjs'),source);
  const options={configPath,dataDir:join(dir,'data')};
  const manager=createWorkbench(options);
  const sent=[];
  globalThis.slowFixture={imports:0,send(message,onMessage){
    const {operation,data:{id}}=decodeTransportMessage(message);
    sent.push({operation,reply:result=>onMessage({sessionId:message.sessionId,text:'/agent-dummy-UI/reply\n'+JSON.stringify({id,result})})});
  }};
  t.after(async()=>{await manager.close();delete globalThis.slowFixture;await rm(dir,{recursive:true,force:true});});
  return {manager,options,sent};
}

test('management preflights mode before importing a plugin and persists overrides for each source across restarts and switches',async t=>{
  const {manager,options}=await setup(t);
  const server=adminServer({workbench:manager});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(operation,body,headers={})=>fetch(origin+'/api/workbench/'+operation,{method:'POST',
    headers:{origin,'content-type':'application/json',...headers},body:JSON.stringify(body)});
  const changes=(body,expected='deployed')=>post('backends/query-mode',body,{'x-workbench-backend':expected});
  const mode=(list,id)=>list.backends.find(item=>item.id===id).slowQuery;
  for (const settings of [{id:'deployed',slowQuery:'false'},{id:'deployed',slowQuery:false,extra:1},{id:'deployed'}]) {
    assert.equal((await changes(settings)).status,400);
  }
  assert.equal((await changes({id:'simulator',slowQuery:true})).status,400);
  assert.equal((await changes({id:'deployed',slowQuery:false},'stale')).status,412);
  assert.equal((await changes({id:'missing',slowQuery:true})).status,404);
  const list=await (await fetch(origin+'/api/workbench/backends',{headers:{origin}})).json();
  assert.equal(mode(list,'deployed'),true);
  assert.equal((await post('projects',{}, {'x-workbench-slow-query':'0'})).status,412);
  assert.equal((await post('projects',{}, {'x-workbench-slow-query':'yes'})).status,400);
  const pack=slowQuery=>tgz([
    tarEntry('package/package.json',JSON.stringify({name:'published',main:'index.mjs',version:'1.0.0',
      codexProxy:{...declared,id:'published',slowQuery}})),
    tarEntry('package/index.mjs',source)]);
  await assert.rejects(manager.installBackend(pack('yes')),{status:400});
  assert.equal(mode(await manager.installBackend(pack(true)),'published'),true);
  assert.equal(mode(await (await changes({id:'published',slowQuery:false})).json(),'published'),undefined);
  assert.equal(globalThis.slowFixture.imports,0);
  const fresh=createWorkbench(options);
  t.after(()=>fresh.close());
  const restored=await fresh.listBackends();
  assert.equal(mode(restored,'published'),undefined);
  assert.equal(mode(restored,'deployed'),true);
  await fresh.selectBackend('published');await fresh.selectBackend('deployed');
  assert.equal(mode(await fresh.listBackends(),'published'),undefined);
});

test('slow queries keep one shared slot across tabs, prioritize a write and discard canceled queued requests',async t=>{
  const {manager,sent}=await setup(t);
  await manager.selectBackend('deployed');
  const first=manager('projects',{});
  const canceled=new AbortController();
  const noSend=assert.rejects(manager('recent',{},undefined,undefined,{signal:canceled.signal}),{name:'AbortError'});
  const read=manager('models',turnArgs());
  const write=manager('send',turn);
  await nextTick();
  assert.deepEqual(sent.map(m=>m.operation),['projects']);
  canceled.abort();await noSend;
  sent[0].reply('ok');assert.equal(await first,'ok');
  await nextTick();
  assert.deepEqual(sent.map(m=>m.operation),['projects','send']);
  const stale=assert.rejects(manager('projects',{},undefined,undefined,{slowQuery:true}),{status:412});
  await nextTick();
  await manager.setQueryMode('deployed',false);
  await stale;
  assert.deepEqual(sent.map(m=>m.operation),['projects','send','models']);
  sent[1].reply('accepted');sent[2].reply([]);
  assert.equal(await write,'accepted');assert.deepEqual(await read,[]);
  function turnArgs() {const {connectionId,projectId,threadId}=turn;return {connectionId,projectId,threadId};}
});

test('switching away cancels an unsent write; selecting the same slow plugin again waits for its prior in-flight reply',async t=>{
  const {manager,sent}=await setup(t);
  await manager.selectBackend('deployed');
  const inFlight=manager('recent',{});
  const unsent=assert.rejects(manager('send',turn),{status:412});
  await nextTick();
  assert.deepEqual(sent.map(m=>m.operation),['recent']);
  await manager.selectBackend('simulator');await unsent;
  await manager.selectBackend('deployed');
  const newCall=manager('projects',{});
  await nextTick();assert.equal(sent.length,1);
  sent[0].reply([]);await inFlight;
  await nextTick();assert.deepEqual(sent.map(m=>m.operation),['recent','projects']);
  sent[1].reply({hosts:[]});await newCall;
});

test('bounded slow queue reserves write capacity and releases disconnected HTTP reads before they reach the plugin',async t=>{
  const scheduler=new QueryScheduler(true), release=Promise.withResolvers();
  const live=new AbortController(), canceled=new AbortController();
  const busy=scheduler.run(()=>release.promise,false,live.signal);
  const backlog=Array.from({length:8},()=>assert.rejects(scheduler.run(()=>assert.fail('canceled read ran'),false,canceled.signal),{name:'AbortError'}));
  await assert.rejects(scheduler.run(()=>{},false,live.signal),{status:429});
  const queuedWrite=scheduler.run(()=>42,true,live.signal);
  canceled.abort();await Promise.all(backlog);
  const seen=Promise.withResolvers(), abandoned=Promise.withResolvers();
  const server=adminServer({workbench:async (_op,_args,_expected,_onId,{signal})=>{
    const pending=scheduler.run(()=>assert.fail('disconnected request ran'),false,signal);
    seen.resolve();
    return pending.catch(error=>{abandoned.resolve(error.status);throw error;});
  }});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  const origin='http://127.0.0.1:'+server.address().port, client=new AbortController();
  const failed=assert.rejects(fetch(origin+'/api/workbench/projects',{method:'POST',headers:{origin,'content-type':'application/json'},
    body:'{}',signal:client.signal}),{name:'AbortError'});
  await seen.promise;client.abort();await failed;
  assert.equal(await abandoned.promise,499);
  release.resolve();await busy;assert.equal(await queuedWrite,42);
});

test('reply deadlines start on dispatch; slow requests get 90s and writes that left the plugin boundary keep unknown outcome',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sent=[];
  const transport=await createTransportBackend(()=>({send:m=>sent.push(m)}));
  const gate=new QueryScheduler(true), live=new AbortController();
  const read=assert.rejects(gate.run(slow=>transport.projects({},slow),false,live.signal),{status:504});
  let writeSettled=false;
  const write=assert.rejects(gate.run(slow=>transport.send(turn,slow),true,live.signal),{status:409,code:'outcome_unknown'})
    .then(()=>{writeSettled=true;});
  assert.equal(sent.length,1);
  t.mock.timers.tick(89_999);await nextTick();assert.equal(sent.length,1);
  t.mock.timers.tick(1);await read;assert.equal(sent.length,2);
  t.mock.timers.tick(89_999);await nextTick();
  assert.equal(writeSettled,false);
  t.mock.timers.tick(1);await write;
  const normal=assert.rejects(transport.projects({}),{status:504});
  t.mock.timers.tick(25_000);await normal;
  await transport.dispose();
});
