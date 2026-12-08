import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adminServer } from '../src/http.mjs';
import { Store } from '../src/store.mjs';

test('SSH settings persist across restarts and the overview keeps identical project IDs on different hosts separate', async t => {
  const dir = await mkdtemp(join(tmpdir(),'codex-proxy-remote-test-'));
  let store = new Store(dir);
  let lastQuery;
  const codex = {
    listConnections() {
      return [{id:'local',name:'本机'}, ...store.listSshConnections().map(({id,name})=>({id,name})),
        {id:'offline',name:'离线主机',unavailableReason:'当前无法连接'}];
    },
    registeredProjects(id) { return id==='offline' ? [{id:'known',name:'已登记',roots:['/old']}] : []; },
    forConnection(id) {
      assert.notEqual(id,'offline');
      return {
        listProjects: async () => [{id:'same',name:'repo',roots:['/repo']}],
        listThreads: async options => {
          lastQuery = { id, options };
          return [{id:'same-thread',projectId:'same',title:id,status:'notLoaded',
            lastTurnStatus:'completed',lastTurnCompletedAt:1001}];
        },
        registerExistingProject: async ({path}) => ({id:'existing',name:'demo',roots:[path]}),
      };
    },
  };
  const admin = adminServer({store,codex});
  await new Promise(resolve=>admin.listen(0,'127.0.0.1',resolve));
  const url = 'http://127.0.0.1:'+admin.address().port;
  const send = (route, method, data) => fetch(url+route,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  t.after(async () => { await new Promise(r=>admin.close(r)); store.close(); await rm(dir,{recursive:true,force:true}); });

  assert.equal((await fetch(url+'/settings/connections')).status,200);
  assert.equal((await send('/api/connections','POST',{target:'-bad'})).status,400);
  assert.equal((await send('/api/connections','POST',{target:'dev',port:0})).status,400);
  const saved = await (await send('/api/connections','POST',{name:'Linux',target:'dev@build'})).json();
  assert.equal(typeof saved.id,'string');
  const renamed = await (await send('/api/connections','POST',{name:'Build',target:'dev@build'})).json();
  assert.equal(renamed.id,saved.id);
  const targets = await (await fetch(url+'/api/connections')).json();
  assert.equal(targets.connections.find(h=>h.id===saved.id).target,'dev@build');
  const root = {id:saved.id,path:'/work/demo'};
  assert.deepEqual((await (await send('/api/connections/project','POST',root)).json()).roots,[root.path]);
  assert.equal((await send('/api/connections/project','POST',{...root,path:'relative'})).status,400);

  const remote = await (await fetch(url+'/api/overview?connection='+encodeURIComponent(saved.id))).json();
  assert.equal(remote.projectCount,1);
  assert.equal(remote.projects[0].threads[0].title,saved.id);
  const thread = remote.projects[0].threads[0];
  assert.equal(thread.status,'notLoaded');
  assert.equal(thread.lastTurnStatus,'completed');
  assert.equal(thread.lastTurnCompletedAt,1001);
  assert.match(thread.statusLabel,/最近一轮.*完成/);
  const selected = await (await send('/api/thread-statuses','POST',{connectionId:saved.id,threadIds:['same-thread','hidden']})).json();
  assert.deepEqual(selected.threads,[thread]);
  assert.deepEqual(lastQuery,{id:saved.id,options:{includeTurnStatus:false,includedThreadIds:['same-thread','hidden']}});
  assert.equal((await send('/api/thread-statuses','POST',{connectionId:'removed',threadIds:['same-thread']})).status,404);
  assert.equal((await send('/api/thread-statuses','POST',{connectionId:saved.id,threadIds:Array(33).fill('one')})).status,400);
  const all = await (await fetch(url+'/api/overview')).json();
  assert.equal(all.projectCount,3);
  assert.deepEqual(all.projects.map(p=>p.connectionId),['local',saved.id,'offline']);
  assert.equal(all.projects[2].threadsKnown,false);
  assert.equal(all.connections[2].connected,false);
  assert.equal((await fetch(url+'/api/overview?connection=gone')).status,404);
  codex.connectionBusy = () => true;
  assert.equal((await send('/api/connections','DELETE',{id:saved.id})).status,409);
  codex.connectionBusy = () => false;
  assert.equal((await send('/api/connections','DELETE',{id:saved.id})).status,200);
  assert.equal((await fetch(url+'/api/overview?connection='+encodeURIComponent(saved.id))).status,404);
  assert.equal((await send('/api/connections','POST',{target:'dev@build',port:2222})).status,200);
  store.close();
  store=new Store(dir);
  assert.equal(store.listSshConnections()[0].target,'dev@build');
  assert.equal(store.listSshConnections()[0].port,2222);
});
