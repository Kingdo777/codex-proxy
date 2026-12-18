import assert from 'node:assert/strict';
import test from 'node:test';
import { createTransportBackend, createTransportPeer } from '../src/workbench/transport.mjs';
import { simulatorCommandPrefix as prefix, workbenchOperations } from '../src/workbench/contract.mjs';

const root={connectionId:'remote',projectId:'project'}, thread={...root,threadId:'chat'};
const prompt={...thread,text:'第一行\n第二行 "✔"',requestId:'durable-id'};
const samples={projects:{},recent:{refresh:true},threads:root,content:thread,send:prompt,
  interrupt:{...thread,expectedTurnId:'in-progress',requestId:'stop-turn'},read:{...thread,turnId:'t'},
  forkThread:{...thread,requestId:'fork-thread'},
  createThread:{...root,requestId:'new-thread'},createProject:{connectionId:'remote',name:'项目',path:'/work/app',requestId:'project'},
  addConnection:{name:'连接',target:'work',requestId:'new-connection'},models:thread,setModel:{...thread,model:'x',requestId:'model'},
  context:thread,compact:{...thread,requestId:'compact'},renameThread:{...thread,name:'标题',requestId:'title'},skills:thread};
const body=message=>JSON.parse(message.text.slice(message.text.indexOf('\n')+1));
const envelope=(sessionId,op,data)=>({sessionId,text:prefix+op+'\n'+JSON.stringify(data)});
const reply=(message,value)=>envelope(message.sessionId,'reply',{id:body(message).id,...value});

test('all operations round trip as opaque text and sessionId; the transport ID is independent of the durable requestId',async()=>{
  const messages=[],calls=[];
  const peer=createTransportPeer(async (command,args)=>{ calls.push([command,args]);return {answer:args}; });
  const backend=await createTransportBackend(async context=>{
    assert.deepEqual(Object.keys(context),['onMessage']);
    return {sessionId:'existing office room',async send(message) {
      assert.deepEqual(Object.keys(message).sort(),['sessionId','text']);
      assert.equal(message.sessionId,'existing office room');
      messages.push(message);
      context.onMessage(await peer(message));
    }};
  },{sessionId:'default-overridden'});
  try {
    for (const op of workbenchOperations) assert.deepEqual(await backend[op](samples[op]),{answer:samples[op]});
    assert.deepEqual(calls,workbenchOperations.map(op=>[prefix+op,samples[op]]));
    const sent=messages.find(message=>message.text.startsWith(prefix+'send\n'));
    assert.equal(body(sent).args.requestId,prompt.requestId);
    assert.notEqual(body(sent).id,prompt.requestId);
    assert.equal(new Set(messages.map(m=>body(m).id)).size,workbenchOperations.length);
  } finally {await backend.dispose();}
});

test('concurrent requests match actual replies across reordering, duplicate callbacks, session mixups and late delivery acknowledgements',async()=>{
  const wire=[],acknowledged=Promise.withResolvers();let receive;
  const backend=await createTransportBackend(({onMessage})=>{receive=onMessage;return {send(m){wire.push(m);return acknowledged.promise;}};},{sessionId:'requested'});
  const first=backend.projects(), second=backend.content(thread);
  assert.equal(wire[0].sessionId,'requested');
  receive({...reply(wire[0],{result:'wrong session'}),sessionId:'elsewhere'});
  receive(envelope('requested','reply',{id:'unrelated',result:'wrong id'}));
  receive(envelope('requested','projects',{id:body(wire[0]).id,result:'wrong operation'}));
  receive({sessionId:'requested',text:'an office conversation'});
  receive({sessionId:'requested',text:prefix+'reply\n{'});
  receive(await createTransportPeer(()=>({second:true}))(wire[1]));
  assert.deepEqual(await second,{second:true});
  receive(reply(wire[1],{result:{second:'duplicate'}}));
  receive(await createTransportPeer(()=>({first:true}))(wire[0]));
  assert.deepEqual(await first,{first:true});
  acknowledged.reject(Error('late delivery ACK failure'));
  await backend.dispose();
  const sessions=[];
  for (let i=0;i<2;i++) {
    const other=await createTransportBackend(({onMessage})=>({async send(message){
      sessions.push(message.sessionId);onMessage(await createTransportPeer(()=>({}))(message));throw Error('late sync failure');
    }}));
    assert.deepEqual(await other.projects(),{});await other.dispose();
  }
  assert.notEqual(...sessions);
});

test('the peer validates the envelope, command and arguments before dispatch, and sends correlated public errors',async()=>{
  let calls=0;
  const peer=createTransportPeer(async(command)=>{
    calls++;
    if (command===prefix+'recent') throw Object.assign(Error('服务不支持最近聊天。'),{status:501,secret:'not public'});
    if (command===prefix+'send') throw Object.assign(Error('请核对接收结果。'),{status:409,code:'outcome_unknown'});
    throw Error('secret connection string');
  });
  for(const invalid of [null,{sessionId:' ',text:'test'},{sessionId:'s',text:'ordinary chat'},envelope('s','projects',{args:{}}),
    envelope('s','projects',{id:{},args:{}}),envelope('s','reply',{id:'i',result:{}})]) {
    await assert.rejects(peer(invalid),{status:400});
  }
  for(const [op,args,status] of [['invalid',{},404],['projects',{other:true},400],['send',{...prompt,model:'m',expectedTurnId:'t'},400]]) {
    const response=await peer(envelope('room',op,{id:'manual-1',args}));
    assert.equal(response.sessionId,'room');assert.equal(body(response).id,'manual-1');assert.equal(body(response).error.status,status);
  }
  assert.equal(calls,0);
  const backend=await createTransportBackend(({onMessage})=>({async send(m){onMessage(await peer(m));}}));
  try {
    await assert.rejects(backend.recent(),e=>e.status===501 && e.message==='服务不支持最近聊天。' && !('secret' in e));
    await assert.rejects(backend.send(prompt),{status:409,code:'outcome_unknown'});
    await assert.rejects(backend.projects(),e=>e.status===500 && !e.message.includes('secret'));
    await assert.rejects(backend.send({text:'missing ids'}),{status:400});
    assert.equal(calls,3);
  } finally { await backend.dispose(); }
});

test('unconfirmed writes have a distinct outcome on timeout, send failure or a malformed answer; reads report the transport error',async()=>{
  for (const [mode,readStatus] of [['timeout',504],['sync',503],['async',503],['invalid',502]]) {
    const wire=[];
    const backend=await createTransportBackend(({onMessage})=>({send(m) {
      wire.push(m);
      if (mode==='sync') throw Error('secret credentials');
      if (mode==='async') return Promise.reject(Error('secret credentials'));
      if (mode==='invalid') onMessage(reply(m,{result:'conflict',error:{message:'bad response'}}));
    }}),{timeoutMs:20});
    try {
      const [reading,writing]=await Promise.allSettled([backend.threads(root),backend.send(prompt)]);
      assert.equal(reading.reason.status,readStatus,mode);assert.doesNotMatch(reading.reason.message,/secret/);
      assert.equal(reading.reason.code,'transport_unavailable');
      assert.equal(writing.reason.status,409,mode);assert.equal(writing.reason.code,'outcome_unknown',mode);
      assert.equal(wire.length,2,'lost writes must not be retried automatically');
    } finally {await backend.dispose();}
  }
});

test('disposing rejects in-flight calls, ignores late replies and releases the channel once; invalid and legacy factories cannot become transports',async()=>{
  let count=0,receive;const wire=[];
  const backend=await createTransportBackend(({onMessage})=>{receive=onMessage;return {
    send(m){wire.push(m);return new Promise(()=>{});},async dispose(){count++;}
  };});
  const pending=Promise.allSettled([backend.projects(),backend.send(prompt)]);
  await Promise.all([backend.dispose(),backend.dispose()]);
  const [read,write]=await pending;
  assert.equal(read.reason.status,503); assert.equal(write.reason.code,'outcome_unknown');
  for(const m of wire) receive(reply(m,{result:'late'}));
  await assert.rejects(backend.send(prompt),{status:503});
  assert.equal(count,1);assert.equal(wire.length,2);
  const legacy={projects(){},threads(){},content(){},send(){},read(){},dispose(){count++;}};
  for(const factory of [null,()=>({}),()=>({send(){},sessionId:''}),()=>({send(){},dispose:true})]) {
    await assert.rejects(createTransportBackend(factory),{code:'invalid_transport',status:503});
  }
  await assert.rejects(createTransportBackend(()=>legacy,{unversionedDirectory:true}),{code:'invalid_transport',status:503});
  assert.equal(count,2);
});
