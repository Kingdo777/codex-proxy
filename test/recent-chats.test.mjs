import assert from 'node:assert/strict';
import test from 'node:test';
import { loadRecentChats } from '../src/chat-data.mjs';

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
    listConnections: () => hosts.map(({id, name, unavailableReason}) => ({id, name, unavailableReason})),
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
