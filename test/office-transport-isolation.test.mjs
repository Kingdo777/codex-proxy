import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OfficeWorker } from '../src/office.mjs';
import { SIMULATOR_ACCOUNT, Store } from '../src/store.mjs';

const machineRoom = 'previously-human';
const humanRoom = 'office-chat';
const settings = {url:'https://example.invalid',appId:'test',token:'fixture'};

test('binding a former human room pauses its queues and reminders while human and simulator sessions keep working', async t => {
  const dir = await mkdtemp(join(tmpdir(),'machine-room-isolation-'));
  let store = new Store(dir), worker;
  t.after(async () => { await worker?.stop(); store.close(); await rm(dir,{recursive:true,force:true}); });
  store.saveSettings(settings);
  const account = store.activeOfficeAccount();
  store.enqueue(account,machineRoom,'旧的人工输入');
  const [oldTarget] = store.completionTargets();
  store.addReply({account,sessionId:machineRoom},'旧的人工回复');
  store.enqueue(account,humanRoom,'00');
  store.addReply({account,sessionId:humanRoom},'正常回复');
  store.setCompletionEnabled(account,humanRoom,true);
  store.setCompletionEnabled(SIMULATOR_ACCOUNT,machineRoom,true);
  store.enqueue(SIMULATOR_ACCOUNT,machineRoom,'00');
  const sent = [], completedAt = Date.now()+1000;
  const event = {connectionId:'local',threadId:'thread',turnId:'turn',title:'未读测试对话',
    completedAt,projectId:'p',cwd:'/test',nativeUnread:true};
  const codex = {
    scanCompletedTurns:async () => [event],
    projectCatalog:async () => ({authoritative:true,projects:[{id:'p',name:'Test',roots:['/test']}]}),
  };
  worker = new OfficeWorker(store,codex,async (_settings,sessionId,text) => { sent.push({sessionId,text}); });
  worker.schedule = () => {};
  worker.enableTransport(machineRoom,async () => ({}));
  // Filtering after LIMIT would leave the next eligible room blocked behind an old row.
  assert.deepEqual(store.pending(account,1).map(row=>row.sessionId),[humanRoom]);
  assert.deepEqual(store.dueReplies(account,1).map(row=>row.sessionId),[humanRoom]);
  assert.deepEqual({...store.singleOfficeRecipient()},{account,sessionId:humanRoom});
  assert.equal(store.currentCompletionTarget(oldTarget),null);
  assert.equal(store.enqueueCompletion(oldTarget,event,'过期扫描结果'),false);
  await worker.scanCompletions(completedAt);
  for (let step=0;step<4;step++) {
    worker.tick();
    await Promise.all([...worker.jobs,...worker.simulatorJobs,...worker.deliveries.values()]);
  }
  assert.ok(sent.some(row=>row.text==='正常回复'));
  assert.ok(sent.some(row=>row.text.includes(event.title)));
  assert.ok(sent.every(row=>row.sessionId===humanRoom));
  const simulator = store.simulatorMessages(machineRoom);
  assert.equal(simulator.pending,false);
  assert.ok(simulator.messages.some(row=>row.role==='assistant' && row.text.includes(event.title)));
  await worker.stop();
  store.close();
  store = new Store(dir);
  assert.deepEqual(store.pending(account,1).map(row=>row.text),['旧的人工输入']);
  assert.deepEqual(store.dueReplies(account,1).map(row=>row.text),['旧的人工回复']);
  assert.ok(store.completionEnabled(account,machineRoom));
});

test('startup binding and crash recovery skip the reserved human room until it is released', async t => {
  const dir = await mkdtemp(join(tmpdir(),'machine-room-recovery-'));
  let store = new Store(dir);
  t.after(async () => { store.close(); await rm(dir,{recursive:true,force:true}); });
  store.saveSettings(settings);
  const account = store.activeOfficeAccount();
  // A pre-binding database already held two human sessions, one with an interrupted job.
  const pending = store.db.prepare('INSERT INTO inbox(account,sessionId,text,running) VALUES(?,?,?,?)');
  pending.run(account,machineRoom,'上次未确认',1);
  pending.run(account,humanRoom,'人工输入',0);
  store.close();
  store = new Store(dir,{officeTransportSessionId:machineRoom});
  assert.deepEqual(store.completionTargets().map(row=>row.sessionId),[humanRoom]);
  store.recover();
  assert.equal(store.db.prepare('SELECT running FROM inbox WHERE sessionId=?').get(machineRoom).running,1);
  assert.deepEqual(store.dueReplies(account,1),[]);
  store.close();
  store = new Store(dir);
  store.recover();
  assert.match(store.dueReplies(account,1)[0].text,/处理结果待确认/);
  assert.deepEqual(store.pending(account,1).map(row=>row.sessionId),[humanRoom]);
});
