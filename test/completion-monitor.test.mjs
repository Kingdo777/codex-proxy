import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OfficeWorker } from '../src/office.mjs';
import { CodexClient } from '../src/codex.mjs';
import { Store, SIMULATOR_ACCOUNT } from '../src/store.mjs';

const start = 1_800_000_000_000;
const minute = 60_000;
const officeSettings = {url:'https://office.invalid',appId:'test-app',token:'fixture'};

function event(threadId, turnId, minutes, fields = {}) {
  return {threadId,turnId,completedAt:start + minutes * minute,title:threadId,
    projectId:'p',cwd:'/work',standalone:false,nativeUnread:true,...fields};
}

function host(id, projectName, events = []) {
  return {
    id, name:id, events, windows:[],
    async scanCompletedTurns({since,until,signal}) {
      signal.throwIfAborted();
      this.windows.push([since,until]);
      if (this.offline) throw new Error('offline');
      return this.events.filter(e=>e.completedAt>=since && e.completedAt<=until);
    },
    async projectCatalog() {
      return {authoritative:true,projects:[{id:'p',name:projectName,roots:['/work']}]};
    },
  };
}

async function setup(t, hosts) {
  const directory = await mkdtemp(join(tmpdir(),'completion-monitor-'));
  const store = new Store(directory);
  const connections = {
    listConnections:()=>hosts.map(h=>({id:h.id,name:h.name})),
    forConnection:id=>hosts.find(h=>h.id===id),
  };
  const delivered = [];
  const worker = new OfficeWorker(store, connections, async (_settings,sessionId,text) => {
    delivered.push({sessionId,text});
  });
  t.after(async()=>{await worker.stop();store.close();await rm(directory,{recursive:true,force:true});});
  const enable = (account,sessionId,when = start) => store.setCompletionEnabled(account,sessionId,true,when);
  const inbox = id=>store.simulatorMessages(id).messages.filter(m=>m.role==='assistant');
  return {store,worker,delivered,enable,inbox};
}

test('the normal heartbeat polls each host once for all recipients every five minutes', async t => {
  const local = host('local','Team');
  const {worker,enable,inbox} = await setup(t,[local]);
  enable(SIMULATOR_ACCOUNT,'a');
  enable(SIMULATOR_ACCOUNT,'b');
  t.mock.timers.enable({apis:['Date','setInterval'],now:start});
  worker.start();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(local.windows.length,1);
  local.events.push(event('Latest result','r',4));
  t.mock.timers.tick(5*minute-1000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(local.windows.length,1);
  assert.deepEqual(inbox('a'),[]);
  t.mock.timers.tick(1000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(local.windows.slice(1),[[start,start+5*minute],[0,start+5*minute]]);
  assert.equal(inbox('a').length,1);
  assert.equal(inbox('b').length,1);
});

test('only fresh results trigger a digest, which includes older unread chats and groups each chat once', async t => {
  const local = host('local','Study',[
    event('Already old','past',-1), event('Legacy old','unknown',-1,{nativeUnread:null}),
    event('Viewed in Codex','read',3,{nativeUnread:false}),
    event('Report','one',2), event('Report','two',4,{nativeUnread:null}),
  ]);
  const {store,worker,enable,inbox} = await setup(t,[local]);
  enable(SIMULATOR_ACCOUNT,'chat');
  store.saveDefaultScene('mobile');
  await worker.scanCompletions(start+5*minute);
  const [message] = inbox('chat');
  assert.equal(inbox('chat').length,1);
  assert.match(message.text,/Study/);
  assert.match(message.text,/Report/);
  assert.match(message.text,/`1` Report/);
  assert.match(message.text,/`2` Already old/);
  assert.match(message.text,/`3` 忽略/);
  assert.doesNotMatch(message.text,/Legacy old|Viewed in Codex/);
  assert.equal(message.scene,'mobile');

  await worker.scanCompletions(start+6*minute);
  assert.equal(inbox('chat').length,1);
  assert.equal(local.windows.filter(([since]) => since === 0).length,1);
  local.events[0].nativeUnread=false;
  local.events.push(event('Report','three',7));
  await worker.scanCompletions(start+8*minute);
  assert.equal(inbox('chat').length,2);
  assert.doesNotMatch(inbox('chat')[1].text,/Already old/);
  await worker.scanCompletions(start+9*minute);
  assert.equal(inbox('chat').length,2);
});

function withNativeItems(view, read) {
  const client = new CodexClient();
  client.connect = async () => {};
  client.rpc = async (method, {turnId}) => {
    assert.equal(method, 'thread/items/list');
    return {data:(await read(turnId)).map(item=>({turnId,item})),nextCursor:null};
  };
  view.confirmCompletionOutput = (events, options)=>client.confirmCompletionOutput(events, options);
}

test('only a real new answer triggers an inventory, and old silent work is excluded from that digest',async t=>{
  const local = host('local','Work',[
    event('Maintenance','compact',3),event('Old tool only','tools',-1),
  ]);
  const {worker,store,enable,inbox} = await setup(t,[local]);
  enable(SIMULATOR_ACCOUNT,'a'); enable(SIMULATOR_ACCOUNT,'b');
  const calls=[];
  withNativeItems(local,id=>{
    calls.push(id);
    return [({compact:{type:'contextCompaction'},tools:{type:'commandExecution'},answer:{type:'agentMessage',text:'done'}})[id]];
  });
  await worker.scanCompletions(start+5*minute);
  await worker.scanCompletions(start+6*minute);
  assert.deepEqual(calls,['compact']);
  assert.equal(store.completionScanTime(local.id),start+6*minute);
  assert.equal(local.windows.some(([since])=>since===0),false);
  assert.deepEqual(inbox('a'),[]);
  local.events.push(event('Visible answer','answer',7));
  await worker.scanCompletions(start+8*minute);
  assert.deepEqual(calls,['compact','answer','tools']);
  for(const room of ['a','b']) {
    assert.equal(inbox(room).length,1);
    assert.match(inbox(room)[0].text,/Visible answer/);
    assert.doesNotMatch(inbox(room)[0].text,/Maintenance|Old tool only/);
  }
  // Replacing the native client clears its body-check cache, as after a restart.
  // The compact turn is checked again, while the reported answer needs no RPC.
  withNativeItems(local,id=>{calls.push(id);return [];});
  await worker.scanCompletions(start+9*minute);
  await worker.scanCompletions(start+10*minute);
  assert.deepEqual(calls,['compact','answer','tools','compact']);
  assert.equal(inbox('a').length,1);
  assert.equal(local.windows.filter(([since])=>since===0).length,1);
});

test('a failed body check retains the host checkpoint and a temporarily empty saved turn is rechecked on overlap',async t=>{
  const local=host('local','Work',[event('Recovered answer','t',3)]);
  const {worker,store,enable,inbox}=await setup(t,[local]);
  enable(SIMULATOR_ACCOUNT,'room');
  let reads=0;
  withNativeItems(local,()=>{
    reads++;
    if(reads===1) throw new Error('temporarily unavailable');
    if(reads===2) return [];
    return [{type:'agentMessage',text:'saved'}];
  });
  await worker.scanCompletions(start+5*minute);
  assert.equal(store.completionScanTime(local.id),null);
  await worker.scanCompletions(start+6*minute);
  assert.equal(store.completionScanTime(local.id),start+6*minute);
  assert.deepEqual(inbox('room'),[]);
  await worker.scanCompletions(start+7*minute);
  assert.equal(inbox('room').length,1);
  assert.match(inbox('room')[0].text,/Recovered answer/);
  assert.equal(reads,3);
});

test('a fallback read belongs to the viewing account and session; real office reminders use the existing outbox', async t => {
  const current = event('Review','same',4,{nativeUnread:null,projectId:null,cwd:'/work/part'});
  const local = host('local','Local project',[current]);
  const remote = host('ssh:sample','Remote project',[{...current,title:'Remote review'}]);
  const {store,worker,enable,inbox,delivered} = await setup(t,[local,remote]);
  store.saveSettings(officeSettings);
  const office = store.activeOfficeAccount();
  enable(office,'same-session');
  enable(SIMULATOR_ACCOUNT,'same-session');
  enable(SIMULATOR_ACCOUNT,'another-session');
  store.markCompletionSeen(SIMULATOR_ACCOUNT,'same-session',{...current,connectionId:'local'});
  await worker.scanCompletions(start+5*minute);
  assert.deepEqual([inbox('same-session').length,inbox('another-session').length],[1,1]);
  assert.match(inbox('same-session')[0].text,/Remote project/);
  assert.doesNotMatch(inbox('same-session')[0].text,/Local project/);
  assert.equal(local.windows.length,2);
  assert.equal(remote.windows.length,2);
  const [reply] = store.dueReplies(office,4);
  assert.equal(reply.sessionId,'same-session');
  await worker.sendReply(store.settings(),reply);
  assert.equal(delivered.length,1);
  assert.ok(delivered.some(m=>m.text.includes('Local project') && m.text.includes('Review')));
  assert.ok(delivered.some(m=>m.text.includes('Remote project') && m.text.includes('Remote review')));
  assert.deepEqual(store.dueReplies(office,4),[]);

  store.setCompletionEnabled(SIMULATOR_ACCOUNT,'same-session',false);
  store.saveSettings({...officeSettings,appId:'different-app'});
  local.events.push(event('New work','next',7));
  await worker.scanCompletions(start+8*minute);
  assert.equal(inbox('same-session').length,1);
  assert.equal(inbox('another-session').length,2);
  assert.deepEqual(store.dueReplies(office,4),[]);
  assert.deepEqual(store.dueReplies(store.activeOfficeAccount(),4),[]);
});

test('a disconnected host catches up from its own successful checkpoint while the healthy host continues', async t => {
  const local = host('local','Local'), remote = host('ssh:remote','Remote');
  const {enable,inbox,store,worker} = await setup(t,[local,remote]);
  enable(SIMULATOR_ACCOUNT,'chat');
  await worker.scanCompletions(start+5*minute);
  remote.offline = true;
  remote.events.push(event('Offline task finished','remote-turn',7));
  local.events.push(event('Local task finished','local-turn',8));
  await worker.scanCompletions(start+15*minute);
  await worker.scanCompletions(start+20*minute);
  assert.equal(store.completionScanTime('ssh:remote'),start+5*minute);
  assert.equal(store.completionScanTime('local'),start+20*minute);
  assert.equal(inbox('chat').length,1);
  assert.match(inbox('chat')[0].text,/Local task finished/);
  remote.offline = false;
  await worker.scanCompletions(start+25*minute);
  assert.equal(inbox('chat').length,2);
  assert.match(inbox('chat')[1].text,/Offline task finished/);
  assert.equal(store.completionScanTime('ssh:remote'),start+25*minute);
});

test('an explicitly equivalent SSH route reuses previously reported and viewed turns without hiding an independent host', async t => {
  const rows=[event('Report','shared',4,{nativeUnread:null})];
  const old=host('desktop-alias','Demo',rows), manual=host('named-ssh','Demo',rows);
  const separate=host('different-ssh','Independent',[]);
  const {worker,store,enable,inbox}=await setup(t,[old,manual,separate]);
  let stage=0;
  worker.codex.listConnections=({includeAliases=false}={})=>{
    const owners=stage===0 ? [old] : [manual,separate];
    const list=owners.map(h=>({id:h.id,name:h.name,revision:1}));
    if (stage===1 && includeAliases) list.push({id:old.id,name:old.name,canonicalId:manual.id,revision:1});
    return list;
  };
  enable(SIMULATOR_ACCOUNT,'room');
  await worker.scanCompletions(start+5*minute);
  assert.equal(inbox('room').length,1);
  enable(SIMULATOR_ACCOUNT,'other-room');
  stage=1;
  await worker.scanCompletions(start+6*minute);
  assert.equal(inbox('room').length,1,'changing only the enumerated route must not announce the same native turn twice');
  assert.equal(inbox('other-room').length,1,'a different recipient has its own report history');
  assert.equal(old.windows.length,2,'only the canonical host should be scanned after the alias is hidden');
  rows.push(event('Viewed via old route','viewed',6,{nativeUnread:null}));
  store.markCompletionSeen(SIMULATOR_ACCOUNT,'room',{connectionId:old.id,...rows[1]});
  separate.events.push({...rows[0],title:'Other host'});
  await worker.scanCompletions(start+7*minute);
  assert.equal(inbox('room').length,2);
  assert.match(inbox('room')[1].text,/Independent/);
  assert.match(inbox('room')[1].text,/Report/);
  assert.doesNotMatch(inbox('room')[1].text,/Viewed via old route/);
  stage=2;
  await worker.scanCompletions(start+8*minute);
  assert.equal(inbox('room').length,2,'removing a redundant route leaves confirmed canonical receipts intact');
});

test('an SSH alias that changes targets while a scan is running cannot contribute the previous host’s receipts', async t => {
  const item=event('Current result','t',4);
  const manual=host('manual','Current',[item]);
  const {worker,store,enable,inbox}=await setup(t,[manual]);
  enable(SIMULATOR_ACCOUNT,'room');
  store.markCompletionSeen(SIMULATOR_ACCOUNT,'room',{...item,connectionId:'old-route'});
  const started=Promise.withResolvers(), proceed=Promise.withResolvers();
  let changed=false;
  worker.codex.listConnections=()=>[{id:manual.id,name:'Current',revision:1},
    {id:'old-route',canonicalId:changed?'elsewhere':manual.id,revision:changed?2:1}];
  manual.scanCompletedTurns=async()=>{started.resolve(); await proceed.promise;return [item];};
  const scanning=worker.scanCompletions(start+5*minute);
  await started.promise; changed=true; proceed.resolve();await scanning;
  assert.equal(inbox('room').length,1);
});

test('disabling and re-enabling mid-scan cannot deliver results to the replacement subscription', async t => {
  const local = host('local','Local'), started = Promise.withResolvers(), reply = Promise.withResolvers();
  local.scanCompletedTurns = async () => {started.resolve();return reply.promise;};
  const {worker,store,enable,inbox} = await setup(t,[local]);
  enable(SIMULATOR_ACCOUNT,'chat');
  const scan = worker.scanCompletions(start+5*minute);
  await started.promise;
  store.setCompletionEnabled(SIMULATOR_ACCOUNT,'chat',false);
  enable(SIMULATOR_ACCOUNT,'chat',start+3*minute);
  reply.resolve([event('Already in flight','t',4)]);
  await scan;
  assert.deepEqual(inbox('chat'),[]);
});

test('stopping an in-flight scan cancels the shared host read without delivering or advancing its checkpoint', async t => {
  const local = host('local','Local'), started = Promise.withResolvers();
  let reads = 0;
  local.scanCompletedTurns = ({signal}) => new Promise(resolve=>{
    reads++;
    signal.addEventListener('abort',()=>resolve([event('Late response','late',5)]),{once:true});
    started.resolve();
  });
  const {worker,store,enable,inbox} = await setup(t,[local]);
  enable(SIMULATOR_ACCOUNT,'a');
  enable(SIMULATOR_ACCOUNT,'b');
  const first = worker.scanCompletions(start+5*minute);
  await started.promise;
  const overlapping = worker.scanCompletions(start+6*minute);
  await Promise.all([first,overlapping,worker.stop()]);
  assert.equal(reads,1);
  assert.equal(store.completionScanTime('local'),null);
  assert.deepEqual(inbox('a'),[]);
  assert.deepEqual(inbox('b'),[]);
});
