import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexClient } from '../src/codex.mjs';
import { CodexConnections } from '../src/connections.mjs';

const window = {since:10_000, until:20_000};
const thread = (id, fields) => ({id, name:id, cwd:'/work', updatedAt:25, ...fields});
const turn = (id, completedAt, status = 'completed') => ({id, status, completedAt});
const page = (data, nextCursor = null, fields) => ({data, nextCursor, ...fields});

function wire(client, respond) {
  client.connect = async () => {};
  client.rpc = async (method, params) => {
    if (method === 'thread/list') {
      assert.equal(params.archived,false);
      assert.equal(params.currentAccountOnly,true);
      assert.equal(params.sortKey,'updated_at');
    } else {
      assert.equal(method,'thread/turns/list','a scan only needs thread and turn headers');
      assert.equal(params.itemsView,'notLoaded');
    }
    assert.equal(params.sortDirection,'desc');
    return respond(method, params);
  };
  return client;
}

test('scans fresh native receipts by transcript position over paged threads and turns, in milliseconds', async () => {
  let markedRead = false;
  const calls = [];
  const client = wire(new CodexClient(), (method, {threadId,cursor}) => {
    calls.push([method,threadId,cursor]);
    if (method === 'thread/list' && !cursor) return page([
      thread('main',{projectId:'p'}), thread('archived',{archived:true}), thread('child',{parentThreadId:'main'}),
      thread('internal',{threadSource:'ambient_suggestions'}), thread('zst',{path:'/archived_sessions/rollout-old.jsonl.zst'}),
    ], 'more', {readStates:{main:{revision:'r',firstUnread:markedRead ? null : {type:'turn',turnId:'boundary'}}}});
    if (method === 'thread/list') {
      assert.equal(cursor,'more');
      return page([thread('main'),thread('other',{threadSource:'codex-proxy-standalone'}),thread('old',{updatedAt:1})], 'unused',
        {readStates:{other:{revision:'s',firstUnread:{type:'threadStart'}}}});
    }
    if (threadId === 'main' && !cursor) return page([
      turn('later',20),turn('failed',19,'failed'),turn('cut',19,'interrupted'),
    ], 'more-turns');
    if (threadId === 'main') {
      assert.equal(cursor,'more-turns');
      return page([turn('later',20),turn('boundary',13),turn('older-same-second',13),turn('no-date',null),
        turn('earliest',10),turn('old',9)], 'unused');
    }
    assert.equal(threadId,'other');
    return page([turn('detached',19)]);
  });
  const scan = () => client.scanCompletedTurns(window);
  const events = await scan();
  assert.deepEqual(events.map(e=>[e.turnId,e.completedAt,e.nativeUnread]), [
    ['earliest',10000,false], ['boundary',13000,true], ['older-same-second',13000,false],
    ['detached',19000,true], ['later',20000,true],
  ]);
  assert.deepEqual(events.find(e=>e.turnId==='boundary'), {
    threadId:'main',turnId:'boundary',title:'main',cwd:'/work',projectId:'p',standalone:false,
    completedAt:13000,orderAtTime:1,nativeUnread:true,
  });
  assert.equal(events.find(e=>e.turnId==='detached').standalone,true);
  assert.equal(calls.length,5);
  markedRead = true;
  calls.length = 0;
  assert.deepEqual((await scan()).map(e=>e.threadId),['other']);
  assert.deepEqual(calls.filter(([method])=>method==='thread/turns/list').map(([,id])=>id),['other']);
});

test('the full inventory includes old native unread positions and skips legacy history from before enablement', async () => {
  const client = wire(new CodexClient(), (method, {threadId,cursor}) => {
    if (method === 'thread/list') return page([thread('legacyNew'),thread('nativeOld',{updatedAt:7}),
      thread('legacyOld',{updatedAt:5}),thread('nativeRead',{updatedAt:4})],null,
      {readStates:{nativeOld:{revision:'1',firstUnread:{type:'turn',turnId:'boundary'}},nativeRead:{revision:'2'}}});
    assert.equal(cursor,null,'older pages cannot add unread positions');
    if (threadId === 'nativeOld') return page([turn('recent',7),turn('boundary',6),turn('seen',5)],'past-boundary');
    assert.equal(threadId,'legacyNew');
    return page([turn('new',12),turn('before-enabled',4)]);
  });
  const events=await client.scanCompletedTurns({since:0,until:20_000,inventorySince:10_000});
  assert.deepEqual(events.filter(e=>e.nativeUnread!==false).map(e=>[e.turnId,e.nativeUnread]),
    [['boundary',true],['recent',true],['new',null]]);
});

test('same-second ordinals follow transcript order across pages and stay stable when another turn completes', async () => {
  let appended = false;
  const client = wire(new CodexClient(), (method,{cursor}) => {
    if (method==='thread/list') return page([thread('t')],null,{readStates:{
      t:{revision:'r',firstUnread:{type:'turn',turnId:'b'}},
    }});
    if (!cursor) return page([...(appended ? [turn('a',20)] : []),turn('b',20),turn('failed',20,'failed')],'older');
    return page([turn('b',20),turn('z',20),turn('older-second',19)]);
  });
  const positions = async options => Object.fromEntries((await client.scanCompletedTurns(options))
    .map(e=>[e.turnId,[e.orderAtTime,e.nativeUnread]]));
  assert.deepEqual(await positions(window),{
    z:[0,false], b:[1,true], 'older-second':[0,false],
  });
  appended = true;
  assert.deepEqual(await positions({since:20_000,until:20_000}),{
    z:[0,false], b:[1,true], a:[2,true],
  });
});

test('a previous success cannot notify while the thread is active, in error, or its latest turn has no confirmed result in the window', async () => {
  const latest = new Map([
    ['generating',turn('new',null,'inProgress')], ['failed',turn('new',19,'failed')],
    ['interrupted',turn('new',19,'interrupted')], ['undated',turn('new',null)],
    ['after-scan',turn('new',21)], ['successful',turn('new',20)],
  ]);
  const requests = [];
  const client = wire(new CodexClient(), (method,{threadId,cursor}) => {
    if (method === 'thread/list') return page([
      thread('live',{status:{type:'active',activeFlags:['waitingOnApproval']}}),
      thread('broken',{status:{type:'systemError'}}),
      ...Array.from(latest.keys(), id=>thread(id,{status:{type:'notLoaded'}})),
    ]); // Older servers can return no readStates at all.
    requests.push(threadId);
    if (threadId === 'successful' && !cursor) return page([],'next');
    assert.ok(latest.has(threadId),'an active or errored thread needs no turn-header request');
    return page([latest.get(threadId),turn('older-success',15)]);
  });
  assert.deepEqual((await client.scanCompletedTurns(window)).map(e=>[e.threadId,e.turnId,e.nativeUnread]),[
    ['successful','older-success',null], ['successful','new',null],
  ]);
  assert.equal(requests.length,latest.size+1);
});

test('renaming a thread or refreshing its updatedAt never gives an old turn a new completion time', async () => {
  let updatedAt=11;
  const client=wire(new CodexClient(),method=>method==='thread/list'
    ? page([thread('t',{updatedAt,name:'renamed'})]) : page([turn('finished',10)]));
  assert.deepEqual((await client.scanCompletedTurns({since:9000,until:12000})).map(e=>[e.turnId,e.completedAt]),[['finished',10000]]);
  updatedAt=40;
  assert.deepEqual(await client.scanCompletedTurns({since:20000,until:40000}),[]);
});

test('fully read threads across pages need no turn requests, including receipts that omit the optional firstUnread', async () => {
  const requests = [];
  const client = wire(new CodexClient(), (method,{cursor}) => {
    requests.push(method);
    assert.equal(method,'thread/list');
    return cursor
      ? page([thread('b')],null,{readStates:{b:{revision:'r2'}}})
      : page([thread('a')],'next',{readStates:{a:{revision:'r1',firstUnread:null}}});
  });
  assert.deepEqual(await client.scanCompletedTurns(window),[]);
  assert.deepEqual(requests,['thread/list','thread/list']);
});

test('distinguishes missing native support, invalid receipts and missing receipt anchors', async () => {
  for (const [receipts, expected] of [
    [undefined,null], [null,null], [{},null], [{a:{revision:'',firstUnread:null}},null], [{a:{firstUnread:null}},null],
    [{a:{revision:'2',firstUnread:{type:'turn',turnId:'missing'}}},null],
    [{a:{revision:'3',firstUnread:{type:'turn',turnId:'old-anchor'}}},true],
  ]) {
    const client = wire(new CodexClient(), (method, {cursor}) => {
      if (method === 'thread/list') return page([thread('a')],null,{readStates:receipts});
      if (!cursor) return page([turn('new',20),turn('old',8)],'anchor-page');
      assert.ok(receipts.a.firstUnread.turnId);
      return page([turn('old-anchor',7)]);
    });
    const [event] = await client.scanCompletedTurns(window);
    assert.equal(event.nativeUnread,expected);
  }
});

test('turn-page failures and looping cursors fail the host scan; abort stops without another request', async () => {
  const client = wire(new CodexClient(), method =>
    method === 'thread/list' ? page([thread('a')]) : page([turn('a',19)],'loop'));
  await assert.rejects(client.scanCompletedTurns(window),/重复/);
  wire(client, method => {
    if (method === 'thread/list') return page([thread('a'),thread('b')]);
    throw new Error('host offline');
  });
  await assert.rejects(client.scanCompletedTurns(window),/host offline/);

  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  let calls = 0;
  wire(client, () => {calls++; started.resolve(); return reply.promise;});
  const controller = new AbortController();
  const scan = client.scanCompletedTurns({...window,signal:controller.signal});
  await started.promise;
  controller.abort();
  await assert.rejects(scan,{name:'AbortError'});
  reply.resolve(page([thread('a')],'another-page'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
});

test('Windows, WSL and SSH retain separate project IDs, directories, receipts and turn namespaces', async t => {
  const dir = await mkdtemp(join(tmpdir(),'completion-hosts-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const desktopStateFile = join(dir,'desktop.json');
  await writeFile(desktopStateFile,JSON.stringify({'remote-connection-auto-connect-by-host-id':{
    'remote-wsl:Ubuntu':true,'remote-ssh-discovered:lab':true,
  }}));
  const router = new CodexConnections({platform:'win32',desktopStateFile,localClient:new CodexClient({endpoint:null}),
    spawnProcess:()=>assert.fail('the test must not contact a real host')});
  t.after(()=>router.close());
  for (const host of router.listConnections()) {
    const client = router.entries.get(host.id).client;
    const cwd = host.kind === 'local' ? 'C:/work' : '/srv/' + host.kind;
    wire(client, (method, {threadId}) => {
      if (method === 'thread/list') return page([thread('same',{projectId:host.kind,cwd}),
        ...(host.kind==='local' ? [thread('old-wsl',{cwd:'//wsl.localhost/Ubuntu/work'})] : [])]);
      assert.equal(threadId,'same');
      return page([turn('same-turn',12)]);
    });
    const [event] = await router.forConnection(host.id).scanCompletedTurns(window);
    assert.deepEqual([event.cwd,event.projectId,event.nativeUnread],[cwd,host.kind,null]);
  }
  assert.equal(router.listConnections().length,3);
});
