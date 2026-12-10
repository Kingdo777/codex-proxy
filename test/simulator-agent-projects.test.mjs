import test from 'node:test';
import assert from 'node:assert/strict';
import { createSimulatorProjectReader } from '../src/simulator-agent-projects.mjs';

const local = {id:'local', name:'本机', kind:'local'};
const remote = {id:'ssh:dev', name:'开发机', kind:'ssh', revision:1};
const row = name => ({id:name, name, roots:['/'+name]});
function client(listProjects) {
  return { listProjects, async listThreads() { return []; }, createThread() {} };
}

test('slow SSH catalog does not block local projects, concurrent polls share its read, and removals become visible', async () => {
  const finished = Promise.withResolvers();
  let count = 0, localCount = 0, current = [row('current')], advertised = [row('registered')];
  const views = {local:client(async () => { localCount++; return current; }), [remote.id]:client(() => { count++; return finished.promise; })};
  const reader = createSimulatorProjectReader({ hosts:async () => [local,remote], clientOf:id => views[id], waitMs:10,
    codex:{registeredProjects:id => id === remote.id ? advertised : []} });
  const [first, second] = await Promise.all([reader(),reader()]);
  assert.deepEqual(first,second);
  assert.equal(first.hosts[0].projects[0].name,'current');
  assert.equal(first.hosts[1].pending,true);
  assert.deepEqual(first.hosts[1].projects,[{id:'project:registered',name:'registered',path:'/registered',canCreateThread:false}]);
  assert.equal(count,1);
  current = []; advertised = [];
  const automatic = await reader();
  assert.equal(automatic.hosts[0].projects[0].name,'current');
  assert.equal(localCount,1);
  const partial = await reader({refresh:true});
  assert.equal(localCount,2);
  assert.deepEqual(partial.hosts.map(h=>h.projects),[[],[]]);
  assert.equal(partial.hosts[1].pending,true);
  finished.resolve([row('fresh')]);
  const ready = await reader();
  assert.equal(count,1);
  assert.equal(ready.hosts[1].pending,undefined);
  assert.equal(ready.hosts[1].projects[0].name,'fresh');
  assert.equal(ready.hosts[1].projects[0].canCreateThread,true);
  reader.dispose();
});

test('same-revision slow refresh keeps only the last confirmed catalog until the replacement or error is known', async () => {
  let read = async () => [row('previous')];
  const reader = createSimulatorProjectReader({hosts:async () => [local], clientOf:() => client(read), waitMs:10,
    codex:{registeredProjects:() => []}});
  const first = await reader();
  const next = Promise.withResolvers();
  read = () => next.promise;
  const pending = await reader({refresh:true});
  assert.deepEqual(pending.hosts[0].projects,first.hosts[0].projects);
  assert.equal(pending.hosts[0].pending,true);
  next.resolve([]);
  assert.deepEqual((await reader()).hosts[0].projects,[]);
  read = async () => [row('previous')];
  assert.equal((await reader({refresh:true})).hosts[0].projects.length,1);
  read = async () => {throw new Error('offline');};
  const failed = await reader({refresh:true});
  assert.ok(failed.hosts[0].error);
  assert.deepEqual(failed.hosts[0].projects,[]);
  reader.dispose();
});

test('results from replaced or removed hosts cannot republish projects, including during the first read', async () => {
  const old = Promise.withResolvers(), ready = Promise.withResolvers();
  let registered = [remote];
  const reader = createSimulatorProjectReader({hosts:async () => registered, codex:{}, clientOf:() =>
    registered[0].revision === 1 ? client(() => { ready.resolve(); return old.promise; }) : client(async () => [row('new')]),
    waitMs:25 });
  const request = reader();
  await ready.promise;
  registered = [{...remote,revision:2}];
  old.resolve([row('retired')]);
  assert.deepEqual((await request).hosts[0].projects,[]);
  assert.deepEqual((await reader()).hosts[0].projects.map(p=>p.name),['new']);
  registered = [];
  assert.deepEqual(await reader(),{hosts:[]});
  reader.dispose();
});

test('known offline hosts are retried at the ordinary interval; one broken fallback cannot hide a working local host', async () => {
  let time = 100, attempts = 0;
  const views = {local:client(async () => [row('ok')]),[remote.id]:client(async () => {
    if (++attempts === 1) throw new Error('disconnected');
    return [row('back')];
  })};
  const reader = createSimulatorProjectReader({hosts:async () => [local,remote], codex:{registeredProjects() {throw new Error();}},
    clientOf:id => views[id], waitMs:10, now:() => time});
  const first = await reader();
  assert.ok(first.hosts[1].error);
  assert.equal(first.hosts[1].pending,undefined);
  assert.equal(first.hosts[0].projects[0].name,'ok');
  time += 2000;
  assert.ok((await reader()).hosts[1].error);
  assert.equal(attempts,1);
  time += 30000;
  assert.equal((await reader()).hosts[1].projects[0].name,'back');
  assert.equal(attempts,2);
  reader.dispose();
});

test('closing pending reads wakes the HTTP request and avoids accessing local storage after shutdown', async () => {
  const started = Promise.withResolvers(), response = Promise.withResolvers();
  let reads = 0;
  const reader = createSimulatorProjectReader({hosts:async () => [remote],
    codex:{registeredProjects() { reads++; return []; }}, waitMs:30000,
    clientOf:() => client(() => { started.resolve(); return response.promise; }) });
  const request = reader();
  await started.promise;
  reader.dispose();
  assert.deepEqual(await request,{hosts:[]});
  response.reject(new Error('transport closed'));
  assert.deepEqual(await reader(),{hosts:[]});
  assert.equal(reads,0);
});
