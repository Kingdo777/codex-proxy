import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callbackServer } from '../src/http.mjs';
import { OfficeWorker } from '../src/office.mjs';
import { Store } from '../src/store.mjs';
import { createSimulatorAgent } from '../src/simulator-agent.mjs';
import { createTransportBackend, decodeTransportMessage } from '../src/workbench/transport.mjs';

const room='ordinary office session', prefix='/agent-dummy-UI/';
const configuration={url:'http://localhost:1',appId:'synthetic-bot',token:'fixture-only'};
const frame=(id,operation,args)=>({sessionId:room,text:prefix+operation+'\n'+JSON.stringify({id,args})});
const pause=()=>new Promise(resolve=>setImmediate(resolve));
const temporary=[];
after(()=>Promise.all(temporary.map(path=>rm(path,{recursive:true,force:true,maxRetries:3,retryDelay:100}))));
async function directory() {
  const path=await mkdtemp(join(tmpdir(),'office-machine-'));
  temporary.push(path);
  return path;
}
async function listen(t,server){
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  return 'http://127.0.0.1:'+server.address().port;
}
const post=(url,message)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(message)});
async function tick(worker,store) {
  worker.transport.tick(store.settings());
  await Promise.all([...worker.transport.jobs.values(),...worker.transport.deliveries.values()]);
}

test('office callback acknowledges first, posts a verbatim correlated reply to the actual office HTTP API, and ignores webhook echoes and repeats',async t=>{
  const store=new Store(await directory(t)), worker=new OfficeWorker(store,{});
  const started=Promise.withResolvers(), proceed=Promise.withResolvers(), accepted=Promise.withResolvers(), echo=Promise.withResolvers();
  let receive,callback,request;const calls=[],deliveries=[];
  const office=await listen(t,createServer(async(req,res)=>{
    const chunks=[];for await(const data of req)chunks.push(data);
    const message=JSON.parse(Buffer.concat(chunks));
    deliveries.push({message,path:req.url,headers:req.headers});
    receive({sessionId:message.sessionId,text:message.text});
    const replay=await post(callback,{sessionId:message.sessionId,text:message.text});
    echo.resolve(replay.status);
    res.writeHead(204).end();
  }));
  store.saveSettings({...configuration,url:office});
  const result={accepted:true,mode:'start',turnId:'control\n换行 "quote" 👋'};
  worker.enableTransport(async(cmd,args)=>{calls.push([cmd,args]);started.resolve();await proceed.promise;return result;});
  const origin=await listen(t,callbackServer({store,worker}));callback=origin+'/callbacks/office/'+store.settings().secret;
  const bridge=await createTransportBackend(({onMessage})=>{receive=onMessage;return {sessionId:room,async send(m){
    request=m;accepted.resolve((await post(callback,m)).status);
  }};});
  t.after(async()=>{proceed.resolve();await bridge.dispose();await worker.stop();store.close();});
  const args={connectionId:'local',projectId:'p',threadId:'t',text:'原样转发\n**粗体**\\n🙂',requestId:'durable-write'};
  const outcome=bridge.send(args);
  assert.equal(await accepted.promise,202);
  await started.promise;
  assert.equal((await post(callback,request)).status,202);
  const sameId=decodeTransportMessage(request).data.id;
  assert.equal((await post(callback,frame(sameId,'projects',{}))).status,409);
  assert.equal(deliveries.length,0);
  proceed.resolve();
  assert.deepEqual(await outcome,result); assert.equal(await echo.promise,202);
  assert.equal((await post(callback,request)).status,202);
  await Promise.allSettled([...worker.transport.deliveries.values()]);await pause();
  assert.deepEqual(calls,[[prefix+'send',args]]);
  assert.equal(deliveries.length,1);
  const [d]=deliveries;
  assert.equal(d.path,'/v1/messages');
  assert.equal(d.headers['x-app-id'],configuration.appId);assert.equal(d.headers['x-app-token'],configuration.token);
  assert.deepEqual(d.message,{sessionId:room,text:prefix+'reply\n'+JSON.stringify({id:sameId,result}),format:'markdown'});
  for(const table of ['sessions','inbox','simulator_messages','outbox']) assert.equal(store.db.prepare('SELECT count(*) AS n FROM '+table).get().n,0,table);
  const receipt=store.db.prepare('SELECT text,finishedAt FROM office_transport_requests').get();
  assert.equal(receipt.text,null);assert.ok(receipt.finishedAt);
});

test('office content polls transfer only changes, deduplicate webhook retries, and cannot reuse another bot’s history',async t=>{
  const store=new Store(await directory()), worker=new OfficeWorker(store,{});
  const requests=[], deliveries=[], calls=[];
  const args={connectionId:'ssh:development-server',projectId:'project:513217ad-96ad-485b-aff1-337855db5965',
    threadId:'3fa38a81-715d-4dda-8d2f-f48927ce268d'};
  const history={
    thread:{id:args.threadId,title:'远程检查',status:'active'},hasMore:false,
    turns:Array.from({length:18},(_,i)=>({
      id:'turn-'+i,status:i===17 ? 'inProgress' : 'completed',userText:'核对第 '+i+' 组结果。',
      assistantText:'## 结果 '+i+'\n\n'+Array.from({length:100},(_,n)=>
        '- '+createHash('sha256').update(i+'-'+n).digest('base64')).join('\n'),
    })),
  };
  let receive,origin;
  const callback=()=>origin+'/callbacks/office/'+store.settings().secret;
  const office=await listen(t,createServer(async(req,res)=>{
    const chunks=[];for await (const chunk of req) chunks.push(chunk);
    const bytes=Buffer.concat(chunks), message=JSON.parse(bytes);
    const reply={sessionId:message.sessionId,text:message.text};
    const echo=await post(callback(),reply);
    deliveries.push({bytes:bytes.length,reply,echo:echo.status});
    res.writeHead(204).end();
    receive(reply);
  }));
  store.saveSettings({...configuration,url:office});
  worker.enableTransport(async(command,params)=>{
    calls.push({command,params});
    return structuredClone(history);
  });
  origin=await listen(t,callbackServer({store,worker}));
  const bridge=await createTransportBackend(({onMessage})=>{
    receive=onMessage;
    return {sessionId:room,async send(message) {
      requests.push(message);
      const response=await post(callback(),message);
      if (response.status!==202) throw Error('callback returned '+response.status);
    }};
  });
  t.after(async()=>{await bridge.dispose();await worker.stop();store.close();});
  async function poll() {
    const firstRequest=requests.length, firstReply=deliveries.length;
    assert.deepEqual(await bridge.content(args),history);
    return {up:requests.slice(firstRequest).reduce((sum,m)=>sum+Buffer.byteLength(JSON.stringify(m)),0),
      down:deliveries.slice(firstReply).reduce((sum,m)=>sum+m.bytes,0)};
  }

  const first=await poll();
  assert.ok(first.down>32*1024,'fixture includes substantial, varied content');
  const repeat=await poll();
  assert.ok(repeat.up<first.up,'a repeated poll can omit the full project and thread identifiers');
  assert.ok(repeat.down<first.down/20,'unchanged history should have a short reply');
  const repeatedFrame=requests.at(-1);
  const initialCallback=callback();
  assert.equal((await post(initialCallback,repeatedFrame)).status,202);
  await tick(worker,store);
  assert.equal(calls.length,2,'redelivery of the same poll cannot run it twice');
  assert.equal(deliveries.length,2);

  history.turns.at(-1).assistantText+='\n\n新结果：**通过**，路径 `A|B`。🙂';
  const delta=await poll();
  assert.ok(delta.down<first.down/20,'one appended line should not retransmit the history');
  const stable=await poll();
  assert.ok(stable.down<first.down/20);
  for (const entry of calls) assert.deepEqual(entry,{command:prefix+'content',params:args});
  t.diagnostic('办公 HTTP JSON 字节（请求/回复）：首次 '+first.up+'/'+first.down+'，未变 '+repeat.up+'/'+repeat.down+
    '，追加一行 '+delta.up+'/'+delta.down);

  // Reuse the actual compact request after replacing the bot. No client is
  // waiting for this frame, so the replacement cannot ask it to supply args.
  const compactRequest=requests.at(-1);
  await worker.transport.stop();
  store.saveSettings({...configuration,url:office,appId:'replacement'});
  assert.equal((await post(initialCallback,compactRequest)).status,404);
  worker.schedule=()=>{};
  assert.equal((await post(callback(),compactRequest)).status,202);
  await tick(worker,store);await tick(worker,store);
  assert.equal(calls.length,4,'a replacement bot must not resolve a reference from the previous bot');
  assert.equal(deliveries.length,5);
  assert.ok(deliveries.at(-1).bytes<first.down/20);
  assert.ok(deliveries.every(d=>d.echo===202));
  for (const table of ['sessions','inbox','simulator_messages','outbox']) {
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM '+table).get().n,0,table);
  }
});

test('machines share an authenticated room with ordinary chat, ordinary text keeps the 256 KiB limit, and pending work is bounded',async t=>{
  const store=new Store(await directory(t)), worker=new OfficeWorker(store,{});
  worker.schedule=()=>{};
  worker.enableTransport(async()=>assert.fail('queued but not scheduled'));
  t.after(async()=>{await worker.stop();store.close();});
  const origin=await listen(t,callbackServer({store,worker})), callback=origin+'/callbacks/office/'+store.settings().secret;
  const request=frame('one','projects',{});
  assert.equal((await post(origin+'/callbacks/office/wrong',request)).status,404);
  assert.equal((await post(callback,request)).status,503);
  store.saveSettings(configuration);
  assert.equal((await post(callback,request)).status,202);
  assert.equal((await post(callback,{sessionId:room,text:'ordinary chat'})).status,202);
  assert.equal((await post(callback,{sessionId:room,text:prefix+'projects\n{"args":{}}'})).status,400);
  assert.equal((await post(callback,{sessionId:'human room',text:'你好'})).status,202);
  const padded='x'.repeat(270*1024);
  assert.equal((await post(callback,{sessionId:'human room',text:padded})).status,413);
  const sizeable=frame('large','send',{connectionId:'c',projectId:'p',threadId:'t',requestId:'business',text:padded});
  assert.equal((await post(callback,sizeable)).status,202);
  assert.equal((await post(callback,{...sizeable,text:sizeable.text+' '.repeat(1024*1024)})).status,413);
  for(let n=0;n<30;n++)worker.transport.enqueue(store.settings(),frame('queued-'+n,'projects',{}));
  assert.equal((await post(callback,frame('last','projects',{}))).status,429);
  assert.equal((await post(callback,sizeable)).status,202,'webhook retries still get acknowledged when full');
  assert.deepEqual(store.db.prepare('SELECT text FROM inbox').all().map(r=>r.text),['ordinary chat','你好']);
  store.saveSettings({...configuration,url:'http://localhost:2'});
  assert.equal((await post(callback,request)).status,404,'replaced bot secret is invalid');
  await tick(worker,store);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM office_transport_requests').get().n,0);
});

test('one robot routes workspace polls and ordinary messages by content across multiple office sessions',async t=>{
  const store=new Store(await directory());
  store.saveSettings(configuration);
  const replies=[];
  const worker=new OfficeWorker(store,{},async (_settings,sessionId,text)=>replies.push({sessionId,text}));
  worker.schedule=()=>{};
  worker.enableTransport(async(command,args)=>({command,projectId:args.projectId}));
  t.after(async()=>{await worker.stop();store.close();});
  const origin=await listen(t,callbackServer({store,worker}));
  const callback=origin+'/callbacks/office/'+store.settings().secret;
  for(const id of ['room-a','room-b']) {
    const request=frame('same-request-id','threads',{connectionId:'local',projectId:'project-'+id});
    const message={sessionId:id,text:request.text.replace('\n','\r\n')};
    assert.equal((await post(callback,message)).status,202);
    assert.equal((await post(callback,message)).status,202);
  }
  assert.deepEqual(store.completionTargets(),[]);
  assert.equal((await post(callback,{sessionId:'room-a',text:'1'})).status,202);
  await tick(worker,store);
  await tick(worker,store);
  assert.equal(replies.length,2);
  for (const id of ['room-a','room-b']) {
    const response=replies.find(r=>r.sessionId===id);
    assert.deepEqual(decodeTransportMessage(response).data,{id:'same-request-id',result:{command:prefix+'threads',projectId:'project-'+id}});
    assert.equal((await post(callback,response)).status,202);
  }
  assert.deepEqual(store.pending(store.activeOfficeAccount(),5).map(row=>[row.sessionId,row.text]),[['room-a','1']]);
  await tick(worker,store);
  assert.equal(replies.length,2);
});

test('recovery reuses the native write receipt across a crash; delivery retries never execute the command twice',async t=>{
  const path=await directory(t), calls=[], out=[];
  let store=new Store(path);store.saveSettings(configuration);
  const codex={addConnection(input){calls.push(input);return {id:'fixture',name:input.name,kind:'ssh'};}};
  const args={name:'假连接',target:'unused',requestId:'durable-operation'};
  let agent=createSimulatorAgent({store,codex}),worker=new OfficeWorker(store,codex);
  const make=(deliver)=>{worker=new OfficeWorker(store,codex,deliver);worker.schedule=()=>{};worker.enableTransport(agent);};
  make(async()=>assert.fail('no dispatch before simulated crash'));
  worker.transport.enqueue(store.settings(),frame('initial','addConnection',args));
  const genuine=await agent(prefix+'addConnection',args);
  assert.equal(calls.length,1);
  agent.dispose();await worker.stop();store.close();
  store=new Store(path);agent=createSimulatorAgent({store,codex});
  let rejected=true;
  make(async(_settings,id,text)=>{out.push({sessionId:id,text});if(rejected){rejected=false;throw Error('network failure');}});
  t.after(async()=>{agent.dispose();await worker.stop();store.close();});
  await tick(worker,store);await tick(worker,store);
  assert.equal(calls.length,1);assert.equal(out.length,1);
  assert.deepEqual(decodeTransportMessage(out[0]).data,{id:'initial',result:genuine});
  assert.equal(store.db.prepare('SELECT attempts FROM outbox').get().attempts,1);
  store.db.prepare('UPDATE outbox SET nextTry=0').run();
  await tick(worker,store);
  assert.deepEqual(out,[out[0],out[0]]);
  assert.equal(calls.length,1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM outbox').get().n,0);
});

test('413 sends a single correlated error instead of markdown fragments, with unknown outcome for a completed write',async t=>{
  const store=new Store(await directory(t)),sent=[];
  const worker=new OfficeWorker(store,{},async(_settings,sessionId,text)=>{
    sent.push({sessionId,text});
    if(text.length>1000)throw Object.assign(Error('HTTP 413'),{status:413});
  });
  store.saveSettings(configuration);worker.schedule=()=>{};
  worker.enableTransport(async()=>({full:'z'.repeat(1100*1024)}));
  t.after(async()=>{await worker.stop();store.close();});
  worker.transport.enqueue(store.settings(),frame('read','projects',{}));
  worker.transport.enqueue(store.settings(),frame('write','createThread',{connectionId:'local',projectId:'p',requestId:'write'}));
  await tick(worker,store);await tick(worker,store);await tick(worker,store);
  assert.equal(sent.length,4);
  const data=sent.map(m=>decodeTransportMessage(m).data);
  assert.ok(data.filter(d=>d.result?.full.length===1100*1024).length===2,'try the entire reply, even above 1 MiB');
  assert.equal(data.find(d=>d.id==='read' && d.error).error.status,413);
  assert.equal(data.find(d=>d.id==='write' && d.error).error.code,'outcome_unknown');
});
