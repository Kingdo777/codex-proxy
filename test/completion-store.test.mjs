import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { accountKey, SIMULATOR_ACCOUNT, Store } from '../src/store.mjs';

const config = { url: 'https://office.invalid', appId: 'robot', token: 'token' };
const account = accountKey(config);
const event = (turnId, completedAt = 110, threadId = 'chat', connectionId = 'local') =>
  ({ connectionId, threadId, turnId, completedAt });

function database(t, seed) {
  const directory = mkdtempSync(join(tmpdir(), 'completion-store-'));
  let store;
  t.after(() => {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  if (seed) {
    const old = new DatabaseSync(join(directory, 'proxy.sqlite'));
    try { seed(old); } finally { old.close(); }
  }
  store = new Store(directory);
  return {
    get store() { return store; },
    reopen() {
      store.close();
      store = new Store(directory);
      return store;
    },
  };
}

function subscribe(store, sessionId = 'room', recipient = account, now = 100) {
  assert.equal(store.setCompletionEnabled(recipient, sessionId, true, now), true);
  return store.completionTargets().find(target => target.account === recipient && target.sessionId === sessionId);
}

function queued(store, recipient = account) {
  return store.db.prepare('SELECT text FROM outbox WHERE account=? ORDER BY id').all(recipient).map(row => row.text);
}

test('only the first real office conversation is bound once; explicit opt-out and simulator isolation survive restart', t => {
  const db = database(t);
  const store = db.store;
  store.saveSettings(config);
  store.enqueue(SIMULATOR_ACCOUNT, 'first', 'hello');
  assert.deepEqual(store.completionTargets(), []);
  const before = Date.now();
  store.enqueue(account, 'first', 'menu');
  const [initial] = store.completionTargets();
  assert.equal(initial.account, account);
  assert.equal(initial.sessionId, 'first');
  assert.ok(initial.enabledAt >= before && initial.enabledAt <= Date.now());
  store.enqueue(account, 'second', 'menu');
  assert.deepEqual(store.completionTargets(), [initial]);
  assert.equal(store.completionEnabled(SIMULATOR_ACCOUNT, 'first'), false);
  store.setCompletionEnabled(account, 'first', false);
  db.reopen().enqueue(account, 'first', 'menu again');
  assert.deepEqual(db.store.completionTargets(), []);
});

function upgrade(t, roomIds, splitQueue) {
  return database(t, old => {
    old.exec(`CREATE TABLE settings(id INTEGER PRIMARY KEY,url TEXT,appId TEXT,token TEXT,secret TEXT);
      CREATE TABLE sessions(account TEXT,sessionId TEXT,state TEXT,PRIMARY KEY(account,sessionId));
      CREATE TABLE outbox(id INTEGER PRIMARY KEY,account TEXT,sessionId TEXT,text TEXT,
        attempts INTEGER DEFAULT 0,nextTry INTEGER DEFAULT 0${splitQueue ? ",remainder TEXT DEFAULT '[]'" : ''});
      CREATE INDEX outbox_session ON outbox(account,sessionId,id)`);
    old.prepare("INSERT INTO settings VALUES(1,?,?,?,'original-secret')").run(config.url, config.appId, config.token);
    for (const id of roomIds) old.prepare("INSERT INTO sessions VALUES(?,?,'{}')").run(account, id);
    old.prepare('INSERT INTO outbox(id,account,sessionId,text,attempts,nextTry) VALUES(7,?,?,?,2,0)')
      .run(account, roomIds[0], 'original reply');
    if (splitQueue) old.exec(`UPDATE outbox SET remainder='["tail"]' WHERE id=7`);
  });
}

for (const roomIds of [['one'], ['one', 'two']]) {
  test('upgrade preserves ordinary pending deliveries and decides once across ' + roomIds.length + ' existing office sessions', t => {
    const split = roomIds.length === 1;
    const db = upgrade(t, roomIds, split);
    const targets = db.store.completionTargets();
    assert.deepEqual(targets.map(row => row.sessionId), split ? ['one'] : []);
    assert.deepEqual(db.reopen().completionTargets(), targets);
    const [pending] = db.store.dueReplies(account, 1);
    assert.deepEqual([pending.id, pending.attempts, pending.completionId, JSON.parse(pending.remainder)],
      [7, 2, null, split ? ['tail'] : []]);
    db.store.delivered(pending);
    assert.deepEqual(queued(db.store), split ? ['tail'] : []);
    db.store.enqueue(account, 'another', 'hello');
    assert.deepEqual(db.store.completionTargets(), targets);
  });
}

test('one outbox message covers a batch; exact reads cancel only fully read deliveries and identities stay distinct', t => {
  const {store} = database(t);
  store.saveSettings(config);
  const a = subscribe(store);
  const b = subscribe(store, 'other');
  const sim = subscribe(store, 'room', SIMULATOR_ACCOUNT);
  assert.equal(store.enqueueCompletion(a, [], 'empty'), false);
  assert.equal(store.enqueueCompletion(a, [event('same'), event('other', 110, 'second')], 'mixed'), false);
  assert.equal(store.enqueueCompletion(a, [event('same'), event('other', 110, 'chat', 'wsl')], 'mixed'), false);
  assert.equal(store.enqueueCompletion(a, [{...event('same'), completedAt:undefined}], 'no time'), false);
  assert.equal(store.enqueueCompletion(a, event('old', 99), 'before enable'), false);
  const one = event('one', 100);
  const two = event('two');
  const three = event('three');
  assert.equal(store.markCompletionSeen(account, 'room', {connectionId:'local',threadId:'chat',turnId:'one'}), true);
  assert.equal(store.enqueueCompletion(a, [one, two, two, three], 'batch'), true);
  assert.equal(store.enqueueCompletion(a, [one, two, three], 'duplicate'), false);
  assert.deepEqual(queued(store), ['batch']);
  store.markCompletionSeen(account, 'room', two);
  assert.deepEqual(queued(store), ['batch']);
  store.markCompletionSeen(account, 'room', three);
  assert.deepEqual(queued(store), []);
  assert.equal(store.enqueueCompletion(b, one, 'second recipient'), true);
  assert.equal(store.enqueueCompletion(a, event('one', 100, 'chat', 'wsl'), 'another host'), true);
  assert.equal(store.enqueueCompletion(a, event('one', 100, 'another'), 'another chat'), true);
  assert.equal(store.enqueueCompletion(sim, one, 'simulated', 'mobile'), true);
  assert.deepEqual(queued(store), ['second recipient', 'another host', 'another chat']);
  assert.deepEqual(store.simulatorMessages('room').messages.map(({text, scene}) => [text, scene]), [['simulated', 'mobile']]);
});

test('a latest-turn read position may acquire its time at the next scan; equal-second records are disambiguated by ID', t => {
  const db = database(t);
  const sim = subscribe(db.store, 'room', SIMULATOR_ACCOUNT);
  const latest = event('latest', 300);
  db.store.markCompletionSeen(SIMULATOR_ACCOUNT, 'room', {connectionId:'local',threadId:'chat',turnId:latest.turnId,readThrough:true});
  const store = db.reopen();
  assert.equal(store.enqueueCompletion(sim, [event('earlier', 200), latest], 'already read'), false);
  assert.equal(store.enqueueCompletion(sim, event('still earlier', 100), 'older'), false);
  assert.equal(store.enqueueCompletion(sim, event('same second', 300), 'another at the same time'), true);
  assert.equal(store.enqueueCompletion(sim, event('later', 301), 'new reply'), true);
  assert.deepEqual(store.simulatorMessages('room').messages.map(row => row.text), ['another at the same time','new reply']);
});

test('reading a turn before the scan covers its native same-second predecessors, including after a restart and rescan', t => {
  const db = database(t);
  const sim = subscribe(db.store, 'room', SIMULATOR_ACCOUNT);
  const earlier = {...event('A', 300), orderAtTime:0};
  const displayed = {...event('B', 300), orderAtTime:1};
  const later = {...event('C', 300), orderAtTime:2};
  db.store.markCompletionSeen(SIMULATOR_ACCOUNT, 'room', {connectionId:'local',threadId:'chat',turnId:'B',readThrough:true});
  const store = db.reopen();
  assert.equal(store.enqueueCompletion(sim, [displayed, earlier], 'already read'), false);
  assert.equal(store.enqueueCompletion(sim, event('A', 300), 'known ID without order'), false);
  assert.equal(store.enqueueCompletion(sim, [later, displayed, earlier], 'new same-second result'), true);
  assert.equal(store.enqueueCompletion(sim, later, 'duplicate'), false);
  assert.deepEqual(store.simulatorMessages('room').messages.map(row => row.text), ['new same-second result']);
});

test('reading the latest turn retracts queued same-second predecessors but retains genuinely later turns', t => {
  const db = database(t);
  db.store.saveSettings(config);
  const target = subscribe(db.store);
  const earlier = {...event('A', 300), orderAtTime:0};
  const displayed = {...event('B', 300), orderAtTime:1};
  const later = {...event('C', 300), orderAtTime:2};
  db.store.enqueueCompletion(target, [displayed, earlier], 'earlier batch');
  db.store.enqueueCompletion(target, later, 'later result');
  const store = db.reopen();
  store.markCompletionSeen(account, 'room', {...event('B', 300), readThrough:true});
  assert.deepEqual(queued(store), ['later result']);
  assert.equal(store.enqueueCompletion(target, [later, displayed, earlier], 'overlap'), false);
  store.markCompletionSeen(account, 'room', {...event('C', 300), readThrough:true});
  assert.deepEqual(queued(store), []);
});

test('sending the ordinary final answer leaves its turn unread until an explicit detail read cancels older queued notices', t => {
  const {store} = database(t);
  store.saveSettings(config);
  const target = subscribe(store);
  store.enqueue(account, 'room', 'task');
  const [job] = store.pending(account, 1);
  store.finishJob(job, undefined, ['ordinary result']);
  assert.equal(store.enqueueCompletion(target, event('first', 150), 'first notice'), true);
  assert.equal(store.enqueueCompletion(target, [event('second', 170), event('third', 200)], 'next notice'), true);
  assert.equal(store.enqueueCompletion(target, event('fourth', 250), 'later notice'), true);
  store.markCompletionSeen(account, 'room', { ...event('third', 200), readThrough:true });
  assert.deepEqual(queued(store), ['ordinary result', 'later notice']);
});

test('credential changes cancel only old-account reminders and stale delivery workers cannot mutate a new row', t => {
  const db = database(t);
  let store = db.store;
  store.saveSettings(config);
  const a = subscribe(store), sim = subscribe(store, 'room', SIMULATOR_ACCOUNT);
  assert.deepEqual(subscribe(store, 'room', account, 900), a);
  store.enqueueCompletion(a, event('old'), 'withdrawn');
  const [inFlight] = store.dueReplies(account, 1);
  store.saveSettings({ ...config, token:'rotated' });
  assert.deepEqual(store.completionTargets(), [a, sim]);
  assert.deepEqual(queued(store), ['withdrawn']);
  store.setCompletionEnabled(account, 'room', false);
  const next = subscribe(store);
  assert.equal(next.enabledAt, a.enabledAt);
  assert.notEqual(next.subscriptionId, a.subscriptionId);
  assert.equal(store.enqueueCompletion(a, event('changed'), 'stale'), false);
  store.addReply(a, 'ordinary reply');
  store.retry(inFlight);
  store.delivered(inFlight);
  store.replaceParts(inFlight.id, ['stale chunk']);
  const [ordinary] = store.dueReplies(account, 1);
  assert.ok(ordinary.id > inFlight.id);
  assert.deepEqual([ordinary.attempts, ordinary.text], [0, 'ordinary reply']);
  store.enqueueCompletion(next, event('new'), 'new reminder');
  const otherConfig = { ...config, appId:'another' };
  const otherAccount = accountKey(otherConfig);
  store.saveSettings(otherConfig);
  assert.deepEqual(queued(store), ['ordinary reply']);
  assert.deepEqual(store.completionTargets(), [sim]);
  assert.equal(store.enqueueCompletion(next, event('late'), 'old robot'), false);
  store.enqueue(otherAccount, 'other', 'hello');
  assert.equal(store.completionEnabled(otherAccount, 'other'), true);
  store = db.reopen();
  store.saveSettings(config);
  assert.deepEqual(store.completionTargets(), [sim]);
  assert.deepEqual(queued(store), ['ordinary reply']);
});

test('office reads survive restart and cancel queued notices only after all requested content is delivered', t => {
  const db = database(t);
  let store = db.store;
  store.saveSettings(config);
  const a = subscribe(store);
  const read = event('opened'), fresh = event('fresh');
  store.db.exec(`CREATE TRIGGER reject_fixture BEFORE INSERT ON outbox WHEN NEW.text='reject'
    BEGIN SELECT RAISE(ABORT,'fixture abort'); END`);
  assert.throws(() => store.enqueueCompletion(a, [read, fresh], 'reject'), /fixture abort/);
  assert.equal(store.enqueueCompletion(a, read, 'notice'), true);
  store.enqueue(account, 'room', 'read the result');
  const [job] = store.pending(account, 1);
  assert.throws(() => store.finishJob(job, {screen:'detail'}, [{text:'reject',readTurn:read}]), /fixture abort/);
  assert.equal(store.session(account, 'room'), null);
  assert.deepEqual(queued(store), ['notice']);
  assert.equal(store.pending(account, 1)[0].id, job.id);
  store.finishJob(job, {screen:'detail'}, [{text:'requested detail',readTurn:fresh}]);
  assert.equal(store.enqueueCompletion(a, fresh, 'second notice'), true);
  assert.deepEqual(queued(store), ['notice','requested detail','second notice']);
  assert.deepEqual(store.pending(account, 1), []);
  assert.equal(store.completionScanTime('local'), null);
  store.saveCompletionScanTime('local', 250);
  store.saveCompletionScanTime('local', 240);
  store.saveCompletionScanTime('wsl', 100);
  store = db.reopen();
  assert.deepEqual(store.session(account,'room'), {screen:'detail'});
  assert.deepEqual([store.completionScanTime('local'), store.completionScanTime('wsl')], [250, 100]);
  const next = () => store.dueReplies(account, 1)[0];
  store.delivered(next());
  store.replaceParts(next().id,['detail part 1','detail part 2']);
  store.delivered(next());
  assert.deepEqual(queued(store), ['detail part 2','second notice']);
  store.delivered(next());
  assert.deepEqual(queued(store), []);
  assert.equal(store.enqueueCompletion(a, [read, fresh], 'old notice'), false);
});

test('simulator polling leaves results unread until an acknowledgement of that session and message', t => {
  const db = database(t);
  const a = subscribe(db.store,'a',SIMULATOR_ACCOUNT);
  const b = subscribe(db.store,'b',SIMULATOR_ACCOUNT);
  db.store.enqueue(SIMULATOR_ACCOUNT,'a','查看');
  const [job] = db.store.pending(SIMULATOR_ACCOUNT,1);
  db.store.finishJob(job,undefined,[{text:'A 的结果',readTurn:event('turn')}]);
  const store = db.reopen();
  const message = store.simulatorMessages('a').messages.at(-1);
  assert.equal(message.canAcknowledge,true);
  assert.equal(message.readTurn,undefined);
  store.acknowledgeSimulatorReads('b',[message.id]);
  assert.equal(store.simulatorMessages('a').messages.at(-1).canAcknowledge,true);
  store.acknowledgeSimulatorReads('a',[message.id,message.id]);
  assert.equal(store.simulatorMessages('a').messages.at(-1).canAcknowledge,undefined);
  assert.equal(store.enqueueCompletion(a,event('turn'),'已看过的轮次'),false);
  assert.equal(store.enqueueCompletion(a,event('next',150),'新结果'),true);
  assert.equal(store.enqueueCompletion(b,event('turn'),'其他会话'),true);
});

test('a visible desktop result clears its pending personal office reminder without marking other office recipients read', t => {
  const db=database(t);
  const store=db.store;
  store.saveSettings(config);
  const owner=subscribe(store,'owner');
  const job={account:SIMULATOR_ACCOUNT,sessionId:'desktop'};
  const view=turn=>store.addReply(job,'displayed result','pc',null,turn);
  const latest=()=>store.simulatorMessages('desktop').messages.at(-1).id;
  view(event('first'));
  assert.equal(store.enqueueCompletion(owner,event('first'),'queued'),true);
  store.acknowledgeSimulatorReads('desktop',[latest()]);
  assert.deepEqual(queued(store),[]);
  assert.equal(db.reopen().enqueueCompletion(owner,event('first'),'overlap'),false);
  const other=subscribe(db.store,'other');
  db.store.addReply(job,'second result','pc',null,event('second',120));
  db.store.acknowledgeSimulatorReads('desktop',[db.store.simulatorMessages('desktop').messages.at(-1).id]);
  assert.equal(db.store.enqueueCompletion(owner,event('second',120),'owner notice'),true);
  assert.equal(db.store.enqueueCompletion(other,event('second',120),'other notice'),true);
});
