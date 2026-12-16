import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OfficeWorker } from '../src/office.mjs';
import { SIMULATOR_ACCOUNT, Store } from '../src/store.mjs';
import { decodeTransportMessage } from '../src/workbench/transport.mjs';

const settings={url:'https://office.invalid',appId:'fixture',token:'fixture'};
const frame=(sessionId,id,refresh=false)=>({sessionId,text:'/agent-dummy-UI/projects\n'+JSON.stringify({id,args:{refresh}})});
const hash=text=>createHash('sha256').update(text).digest('hex');
const oldScope=(bot,room)=>'office-machine:'+hash(JSON.stringify([bot.url,bot.appId,bot.secret,room]));

async function fixture(t,deliver) {
  const dir=await mkdtemp(join(tmpdir(),'office-multiroom-'));
  let store,worker;
  const stop=async()=>{await worker?.stop();store?.close();worker=store=null;};
  t.after(async()=>{await stop();await rm(dir,{recursive:true,force:true});});
  return async(send)=>{
    await stop();
    store=new Store(dir);worker=new OfficeWorker(store,{},deliver);
    worker.schedule=()=>{};
    if (send) worker.enableTransport(send);
    return {store,worker};
  };
}

async function machineTick(worker,store) {
  worker.transport.tick(store.settings());
  await worker.transport.stop();
}

test('the same office room keeps its human queue, menus and reminders alongside correlated machine calls in multiple rooms',async t=>{
  const sent=[], executed=[];
  const open=await fixture(t,async(_bot,sessionId,text)=>sent.push({sessionId,text}));
  const {store,worker}=await open(async(_cmd,args)=>{executed.push(args.refresh);return {refresh:args.refresh};});
  store.saveSettings(settings);
  const account=store.activeOfficeAccount(), room='existing office room', other='another room';
  store.enqueue(account,room,'00'); store.addReply({account,sessionId:room},'人工答复');
  store.setCompletionEnabled(account,room,true);
  store.enqueue(SIMULATOR_ACCOUNT,room,'00');
  for (const [sessionId,refresh] of [[room,false],[other,true]]) {
    const m=frame(sessionId,'same-id',refresh);
    worker.transport.enqueue(store.settings(),m);worker.transport.enqueue(store.settings(),m);
  }
  await machineTick(worker,store);await machineTick(worker,store);
  assert.deepEqual(executed,[false,true]);
  assert.deepEqual(sent.map(m=>[m.sessionId,decodeTransportMessage(m).data]),[
    [room,{id:'same-id',result:{refresh:false}}],[other,{id:'same-id',result:{refresh:true}}],
  ]);
  assert.deepEqual(store.pending(account,5).map(job=>job.text),['00']);
  assert.deepEqual(store.dueReplies(account,5).map(reply=>reply.text),['人工答复']);
  assert.deepEqual(store.pending(SIMULATOR_ACCOUNT,5).map(job=>job.text),['00']);
  const [target]=store.completionTargets();
  assert.equal(target.sessionId,room);
  assert.ok(store.currentCompletionTarget(target));
  worker.transport.enqueue(store.settings(),frame(room,'same-id'));
  assert.throws(()=>worker.transport.enqueue(store.settings(),frame(room,'same-id',true)),{status:409});
  await machineTick(worker,store);assert.deepEqual(executed,[false,true]);
});

test('replacing bot credentials cannot transfer a pending machine reply or a running result, and the new bot may reuse a frame ID',async t=>{
  const started=Promise.withResolvers(), finish=Promise.withResolvers(), delivered=[];
  const open=await fixture(t,async(config,sessionId,text)=>delivered.push([config.appId,sessionId,decodeTransportMessage({sessionId,text}).data]));
  const {store,worker}=await open(async(_cmd,args)=>{
    if (!args.refresh) {started.resolve();await finish.promise;}
    return {refresh:args.refresh};
  });
  store.saveSettings(settings);
  const original=store.settings(), room='room';
  worker.transport.enqueue(original,frame(room,'same-id'));worker.transport.tick(original);
  await started.promise;
  worker.transport.enqueue(original,frame('old-second-room','queued'));
  store.addReply({account:oldScope(original,room),sessionId:room},'old payload');
  store.saveSettings({...settings,appId:'replacement'});
  const next=store.settings();worker.transport.enqueue(next,frame(room,'same-id',true));
  assert.throws(()=>worker.transport.enqueue(original,frame(room,'retired')),{status:403});
  finish.resolve();await worker.transport.stop();
  await machineTick(worker,store);await machineTick(worker,store);
  assert.deepEqual(delivered,[['replacement',room,{id:'same-id',result:{refresh:true}}]]);
});

test('0.1.22 migration restores only proven (bot, room) hashes and recovers unidentified pending work on exact webhook redelivery',async t=>{
  const sent=[], calls=[];
  const open=await fixture(t,async(_bot,sessionId,text)=>sent.push({sessionId,text}));
  let {store}=await open();
  store.saveSettings(settings);
  const bot=store.settings(), account=store.activeOfficeAccount();
  const m1=frame('known human room','known'), m2=frame('unknown room','unknown'), m3=frame('old environment room','env');
  store.enqueue(account,m1.sessionId,'00');
  store.db.exec(`DROP TABLE office_transport_requests;
    CREATE TABLE office_transport_requests(id INTEGER PRIMARY KEY AUTOINCREMENT,scope TEXT NOT NULL,
      frameId TEXT NOT NULL,fingerprint TEXT NOT NULL,text TEXT,writing INTEGER NOT NULL,finishedAt INTEGER,UNIQUE(scope,frameId));`);
  const insert=store.db.prepare('INSERT INTO office_transport_requests(scope,frameId,fingerprint,text,writing) VALUES(?,?,?,?,0)');
  for(const m of [m1,m2,m3]) insert.run(oldScope(bot,m.sessionId),decodeTransportMessage(m).data.id,hash(m.text),m.text);
  const stale=frame(m1.sessionId,'previous-bot');
  insert.run(oldScope({...bot,secret:'retired-secret'},stale.sessionId),'previous-bot',hash(stale.text),stale.text);
  store.addReply({account:oldScope(bot,'outgoing room'),sessionId:'outgoing room'},'pending reply');
  store.addReply({account:oldScope({...bot,secret:'other'},'outgoing room'),sessionId:'outgoing room'},'wrong owner');
  const previous=process.env.CODEX_PROXY_OFFICE_TRANSPORT_SESSION_ID;
  process.env.CODEX_PROXY_OFFICE_TRANSPORT_SESSION_ID=m3.sessionId;
  let worker;
  try { ({store,worker}=await open(async cmd=>{calls.push(cmd);return {};})); }
  finally {
    if (previous===undefined) delete process.env.CODEX_PROXY_OFFICE_TRANSPORT_SESSION_ID;
    else process.env.CODEX_PROXY_OFFICE_TRANSPORT_SESSION_ID=previous;
  }
  await machineTick(worker,store);await machineTick(worker,store);
  assert.equal(calls.length,2);
  assert.deepEqual(sent.map(m=>m.sessionId),['outgoing room',m1.sessionId,m3.sessionId]);
  assert.equal(sent[0].text,'pending reply');
  assert.deepEqual(store.db.prepare('SELECT frameId FROM office_transport_requests WHERE text IS NOT NULL ORDER BY id').all().map(r=>r.frameId),['unknown','previous-bot']);
  worker.transport.enqueue(bot,m2);worker.transport.enqueue(bot,m2);
  await machineTick(worker,store);await machineTick(worker,store);
  assert.equal(calls.length,3);
  assert.equal(sent.at(-1).sessionId,m2.sessionId);
  assert.deepEqual(decodeTransportMessage(sent.at(-1)).data,{id:'unknown',result:{}});
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM office_transport_requests WHERE text IS NOT NULL').get().n,1);
});
