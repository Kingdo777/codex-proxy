import assert from 'node:assert/strict';
import test from 'node:test';
import { hasListError, listError, loadRecentChats, projectStatus, readHistory, statusOf, threadStatus, titleOf } from '../src/chat-data.mjs';
import { withMenu } from '../src/chat.mjs';

function host(id, rows, pageLimit = 100) {
  const calls = [];
  return {
    id, name: 'Host ' + id, calls,
    async listRecentThreads({ limit, cursor }) {
      calls.push({ limit, cursor });
      const offset = cursor ? Number(cursor.slice(1)) : 0;
      const threads = rows.slice(offset, offset + Math.min(limit, pageLimit));
      const end = offset + threads.length;
      return { threads, nextCursor: end < rows.length ? 'p' + end : null };
    },
  };
}

function registry(...hosts) {
  return {
    listConnections: () => hosts.map(({id, name, kind, unavailableReason}) => ({id, name, kind, unavailableReason})),
    forConnection: id => hosts.find(h => h.id === id),
  };
}

test('recent chats merge by Codex recency and retain each selection’s host without reading project catalogues', async () => {
  const local = host('local', [{id:'same',recencyAt:95,updatedAt:1},{id:'not-in-a-project',updatedAt:70}]);
  const remote = host('ssh', [{id:'same',updatedAt:101},{id:'old',recencyAt:50,updatedAt:999}]);
  const unavailable = {id:'offline', name:'Offline', unavailableReason:'offline'};
  const failed = {id:'failed', name:'Disconnected', listRecentThreads:async () => { throw new Error('unavailable'); }};
  const all = registry(local, remote, unavailable, failed);
  const seen = [];
  const route = all.forConnection;
  all.forConnection = id => { seen.push(id); return route(id); };

  const first = await loadRecentChats(all, 1, 2);
  assert.deepEqual(first.chats.map(t => [t.connectionId,t.host,t.id]), [
    ['ssh','Host ssh','same'], ['local','Host local','same'],
  ]);
  assert.equal(first.hasMore,true);
  assert.deepEqual(first.unavailableHosts,[{id:'offline',name:'Offline'},{id:'failed',name:'Disconnected'}]);
  assert.ok(!seen.includes('offline'));
  const next = await loadRecentChats(all, 2, 2);
  assert.deepEqual(next.chats.map(t => t.id),['not-in-a-project','old']);
  assert.equal(next.hasMore,false);
});

test('a host can supply an entire deep page, and a first page reads only its rows plus one', async () => {
  const rows = Array.from({length:120}, (_, i) => ({id:String(i), recencyAt:200 - i}));
  const source = host('remote', rows);
  const all = registry(source);
  const first = await loadRecentChats(all);
  assert.deepEqual(first.chats.map(t => t.id),rows.slice(0,8).map(t => t.id));
  assert.equal(first.hasMore,true);
  assert.deepEqual(source.calls,[{limit:9,cursor:null}]);
  source.calls.length = 0;
  const last = await loadRecentChats(all, 15);
  assert.deepEqual(last.chats.map(t => t.id),rows.slice(112).map(t => t.id));
  assert.equal(last.hasMore,false);
  assert.deepEqual(source.calls,[{limit:100,cursor:null},{limit:21,cursor:'p100'}]);
  assert.deepEqual((await loadRecentChats(all, 16)).chats,[]);
});

test('sparse host pages and duplicate IDs do not create false empty pages or reorder timestamp ties', async () => {
  const a = host('a',[{id:'z',updatedAt:20},{id:'z',updatedAt:20},{id:'a',updatedAt:20}],1);
  const b = host('b',[{id:'b',updatedAt:20}],1);
  const pages = a.listRecentThreads;
  a.listRecentThreads = options => options.cursor == null ? {threads:[],nextCursor:'p0'} : pages(options);
  const all = registry(b,a);
  const combined = [];
  for (let page = 1; page <= 3; page++) {
    const result = await loadRecentChats(all,page,1);
    assert.deepEqual(result.unavailableHosts,[]);
    assert.equal(result.hasMore,page < 3);
    combined.push(result.chats[0].id);
  }
  assert.deepEqual(combined,['z','a','b']);
});

test('a broken cursor or a later network failure preserves confirmed rows and marks only its host incomplete', async () => {
  const flaky = {id:'a',name:'Flaky',async listRecentThreads({cursor}) {
    if (cursor) throw new Error('disconnected');
    return {threads:[{id:'known',updatedAt:5}],nextCursor:'next'};
  }};
  const stalled = {id:'b',name:'Stalled',async listRecentThreads() { return {threads:[],nextCursor:'loop'}; }};
  const all = registry(flaky,stalled,host('c',[{id:'other',updatedAt:10}]));
  const result = await loadRecentChats(all);
  assert.deepEqual(result.chats.map(t => t.id),['other','known']);
  assert.deepEqual(result.unavailableHosts.map(h => h.id),['a','b']);
  assert.equal(result.hasMore,false);
  await assert.rejects(loadRecentChats(all,Number.MAX_SAFE_INTEGER),/页码/);
});

test('recent status reads target only unresolved chats on the visible page and preserve host ownership and order', async () => {
  const unloaded=(id,updatedAt,extra)=>({id,updatedAt,status:{type:'notLoaded'},...extra});
  const a=host('a',[...Array.from({length:5},(_,i)=>unloaded('earlier-'+i,100-i)),
    unloaded('same',58),unloaded('known',55,{lastTurnStatus:'empty'}),unloaded('next',50)]);
  const b=host('b',[unloaded('same',59),unloaded('live',57,{status:'active'})]);
  const c=host('c',[unloaded('flaky',56)]);
  const calls=[];
  a.kind='endpoint'; b.kind='wsl'; c.kind='ssh';
  for (const client of [a,b,c]) client.lastTurnStatuses = async rows => {
    calls.push([client.id,rows.map(t=>t.id)]);
    if (client===c) throw new Error('transient');
    return rows.map(t=>({id:t.id,connectionId:'wrong-host',title:'unrelated replacement',
      lastTurnStatus:client===a ? 'failed' : 'completed',lastTurnCompletedAt:56}));
  };
  const {chats,hasMore,unavailableHosts}=await loadRecentChats(registry(a,b,c),2,5);
  assert.deepEqual(calls.sort(),[['a',['same']],['b',['same']],['c',['flaky']]]);
  assert.deepEqual(chats.map(t=>[t.id,t.connectionId,t.connectionKind,threadStatus(t)]),[
    ['same','b','wsl','最近一轮已完成'],['same','a','endpoint','最近一轮失败'],
    ['live','b','wsl','进行中'],['flaky','c','ssh','未加载'],['known','a','endpoint','暂无对话记录'],
  ]);
  assert.ok(chats.every(t=>t.title===undefined));
  assert.equal(chats[0].lastTurnCompletedAt,56);
  assert.equal(hasMore,true);
  assert.deepEqual(unavailableHosts,[]);
});

test('recent status lookups limit concurrent hosts and respect the native batch size', async () => {
  let active=0, peak=0;
  const batchSizes=[];
  const hosts=Array.from({length:6},(_,i)=>{
    const client=host('host-'+i,Array.from({length:i===0?33:1},(_,n)=>({id:'t'+n,updatedAt:50-n,status:'notLoaded'})));
    client.lastTurnStatuses=async rows=>{
      batchSizes.push(rows.length);
      peak=Math.max(peak,++active);
      await new Promise(resolve=>setImmediate(resolve));
      active--;
      return rows.map(t=>({...t,lastTurnStatus:'completed'}));
    };
    return client;
  });
  const {chats}=await loadRecentChats(registry(...hosts),1,40);
  assert.equal(chats.length,38);
  assert.ok(chats.every(t=>t.lastTurnStatus==='completed'));
  assert.ok(peak>1 && peak<=4);
  assert.equal(Math.max(...batchSizes),32);
});

test('mobile recent lists need no extra reads for error details or hidden statuses', async () => {
  const first = host('a', [
    {id:'same',updatedAt:9,status:{type:'systemError'}},
    {id:'known',updatedAt:7,status:'notLoaded',lastTurnStatus:'failed',lastTurnError:'Known detail'},
    {id:'not-loaded',updatedAt:5,status:'notLoaded'},
    {id:'off-page',updatedAt:1,status:'systemError'},
  ]);
  first.locationName = 'Location A';
  const second = host('b', [
    {id:'same',updatedAt:8,status:'notLoaded',lastTurnStatus:'failed'},
    {id:'working',updatedAt:6,status:'active',lastTurnStatus:'failed',lastTurnError:'Earlier turn error'},
  ]);
  const calls = [];
  for (const client of [first,second]) client.lastTurnStatuses = async batch => {
    calls.push([client.id,...batch.map(row=>row.id)]);
    return batch.map(row=>({...row,lastTurnStatus:'failed',lastTurnError:'Failure on ' + client.id}));
  };
  const all = registry(first,second);
  all.listConnections = () => [first,second].map(({id,name,locationName})=>({id,name,locationName}));
  const { chats } = await loadRecentChats(all, 1, 5, 'mobile');
  assert.deepEqual(calls, []);
  assert.deepEqual(chats.map(row=>[hasListError(row),listError(row)]), [
    [true,''],[true,''],[true,'Known detail'],[false,''],[false,''],
  ]);
  assert.equal(chats[0].locationName, 'Location A');
  assert.equal(hasListError({status:'notLoaded',lastTurnStatus:'interrupted'}), false);
  assert.equal(hasListError({status:'notLoaded',lastTurnStatus:'interrupted',lastTurnCompletedAt:20}), true);
  for (const lastTurnStatus of ['inProgress','completed','empty',null]) {
    assert.equal(hasListError({status:'notLoaded',lastTurnStatus}), false);
  }
});

test('project progress and restored list menus keep error messages in the selected chat only', async () => {
  const reason = 'Connection rejected for private endpoint';
  const failed = {id:'a', title:'部署任务', status:'systemError', systemErrorMessage:reason,
    turns:[{status:'failed', error:reason, assistantText:reason}]};
  const project = {name:'项目', threads:[failed]};
  const { entries } = await projectStatus({getThread: async () => failed}, project);
  assert.equal(entries[0].progress, '—');
  assert.ok(statusOf(failed).includes(reason));
  for (const screen of ['recent', 'threads', 'projectStatus']) {
    const choice = {action:screen === 'recent' ? 'recentThread' : 'thread', label:'部署任务',
      value:{id:failed.id}, cells:['部署任务', '本机', '系统错误'], errorSummary:reason};
    if (screen === 'projectStatus') choice.cells.push(reason);
    for (const scene of ['pc', 'mobile']) {
      const list = withMenu('对话列表', {menuVersion:4, stack:[{heading:'项目', screen, options:[choice]}]}, scene);
      assert.ok(list.includes('部署任务'));
      assert.ok(!list.includes(reason));
    }
  }
});

test('conversation details and history place status in the title and show the readable error for the corresponding turn', async () => {
  const lastSentence = 'Details end here.';
  const reason = 'Remote failure | detail\n' + 'a'.repeat(800) + lastSentence;
  const thread = {title:'Example',status:'systemError',systemErrorMessage:'Thread failed',turns:[
    {id:'one',status:'failed',errorMessage:'Earlier reason'},
    {id:'two',status:'failed',errorMessage:reason},
  ]};
  const api = {getThread:async()=>thread};
  assert.match(statusOf(thread), /^\*\*Example（系统错误）\*\*\n\n---\n\n\*\*错误信息\*\*\n\nThread failed$/);
  assert.doesNotMatch(statusOf(thread), /对话状态：|最近一轮：/);
  const latest = (await readHistory(api,'id',1)).body;
  assert.ok(latest.includes(lastSentence));
  assert.ok(latest.includes('Remote failure \\| detail'));
  assert.match(latest,/\*\*对话系统错误\*\*\n\nThread failed/);
  assert.doesNotMatch(latest, /本轮状态：|Earlier reason/);
  const older = (await readHistory(api,'id',2)).body;
  assert.match(older, /Earlier reason/);
  assert.doesNotMatch(older, /Remote failure|Thread failed/);
  assert.match((await readHistory(api,'id',2)).body, /错误信息[\s\S]*Earlier reason/);
  delete thread.systemErrorMessage;
  delete thread.turns[1].errorMessage;
  thread.lastTurnId = 'one';
  thread.lastTurnError = 'Earlier reason';
  assert.equal(listError(thread), '');
  assert.match((await readHistory(api,'id',1)).body, /未提供具体错误信息/);
  thread.turns = [];
  assert.match((await readHistory(api,'id',1)).body, /暂无对话记录[\s\S]*未提供具体错误信息/);
});

test('a later thread error or new activity does not relabel an already completed turn', async () => {
  const thread = {title:'Example', status:{type:'systemError',detail:'Connection closed'}, turns:[
    {id:'old',status:'completed',assistantText:'Previous reply'},
    {id:'last',status:'completed',assistantText:'Finished reply'},
  ]};
  const api = {getThread:async()=>thread};
  const read = async page => (await readHistory(api,'id',page)).body;
  assert.equal(await read(1), '**Example · 最近一轮（已完成）**\n\n---\n\n**Codex**\n\nFinished reply\n\n**对话系统错误**\n\nConnection closed');
  assert.doesNotMatch(await read(2), /Connection closed|系统错误|已完成/);
  thread.status = 'active';
  assert.match(statusOf(thread), /^\*\*Example（进行中）\*\*/);
  assert.equal(await read(1), '**Example · 最近一轮（已完成）**\n\n---\n\n**Codex**\n\nFinished reply');
});

test('project progress provides selectable chats, escaped one-line progress, and fallback statuses without emitting a second table', async () => {
  const project={name:'A | B',threads:[
    {id:'unavailable',title:'Other',status:'notLoaded',lastTurnStatus:'failed'},
    {id:'working',title:'Old title',status:'active'},
  ]};
  const calls=[];
  const {body,entries}=await projectStatus({getThread:async(id,options)=>{
    calls.push([id,options]);
    if(id==='unavailable') throw new Error('offline');
    return {id,title:'A | B\nC',status:'active',turns:[{status:'inProgress',progress:'Checking <x> | y\n**line**'}]};
  }},project);
  assert.deepEqual(calls.map(c=>c[0]),['working','unavailable']);
  assert.ok(calls.every(([,options])=>options.observe===false && options.includeContextUsage===false));
  assert.equal(body,'**A \\| B · 项目进展**\n\n共 2 条对话。');
  assert.deepEqual(entries.map(e=>[e.thread.id,titleOf(e.thread),e.status,e.progress]),[
    ['working','A \\| B C','进行中','Checking \\<x\\> \\| y \\*\\*line\\*\\*'],['unavailable','Other','最近一轮失败','—'],
  ]);
  assert.deepEqual((await projectStatus({}, {name:'Empty',threads:[]})).entries,[]);
  const capped=await projectStatus({getThread:async()=>({})},{name:'Many',threads:Array.from({length:6},(_,i)=>({id:'t'+i}))});
  assert.equal(capped.entries.length,5);
  assert.match(capped.body,/共 6 条对话。当前显示 5 条，发送 0 返回完整列表/);
});
