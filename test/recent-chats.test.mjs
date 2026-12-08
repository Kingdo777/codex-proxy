import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecentChats, projectStatus, threadStatus, titleOf } from '../src/chat-data.mjs';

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
