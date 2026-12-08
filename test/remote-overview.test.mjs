import assert from 'node:assert/strict';
import test from 'node:test';
import { adminServer } from '../src/http.mjs';

async function start(t, codex, store) {
  const server = adminServer({codex, store});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  return (path, options) => fetch(url + path, options);
}

const local = {id:'local', name:'本机'};
const remote = {id:'remote-ssh:dev', name:'开发机'};
const offline = {id:'offline', name:'离线主机', unavailableReason:'当前无法连接'};

test('connection discovery is read-only and old settings links return to the workspace', async t => {
  const discovered = [local, remote];
  const store = {listSshConnections: () => [{id:remote.id, name:'旧名称', target:'old-server'}, {id:'saved-only'}]};
  const request = await start(t, {listConnections: () => discovered}, store);
  assert.deepEqual(await (await request('/api/connections')).json(), {connections:[local, remote]});
  for (const method of ['POST', 'DELETE']) {
    const response = await request('/api/connections', {method, headers:{'Content-Type':'application/json'},
      body:JSON.stringify({id:remote.id, target:'other-server'})});
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET');
  }
  assert.equal((await request('/api/connections/project', {method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({id:remote.id, path:'/work/demo'})})).status, 404);
  discovered.pop();
  assert.deepEqual(await (await request('/api/connections')).json(), {connections:[local]});
  for (const path of ['/settings/connections', '/settings/connections/']) {
    const response = await request(path, {redirect:'manual'});
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/');
  }
  const workspace = await request('/');
  assert.equal(workspace.status, 200);
  assert.match(workspace.headers.get('content-type'), /text\/html/);
});

test('the workspace reads discovered hosts independently and reports their visible projects and turns', async t => {
  let lastQuery;
  const accessed = [];
  const codex = {
    listConnections: () => [local, remote, offline],
    registeredProjects: id => id === offline.id ? [{id:'known', name:'已登记', roots:['/old']}] : [],
    forConnection(id) {
      accessed.push(id);
      return {
        listProjects: async () => [{id:'same', name:'repo', roots:['/repo']}],
        listThreads: async options => {
          lastQuery = {id, options};
          return [{id:'same-thread', projectId:'same', title:id, status:'notLoaded',
            lastTurnStatus:'completed', lastTurnCompletedAt:1001}];
        },
      };
    },
  };
  const request = await start(t, codex);
  const statuses = (connectionId, threadIds) => request('/api/thread-statuses', {method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify({connectionId, threadIds})});

  const selected = await (await request('/api/overview?connection=' + encodeURIComponent(remote.id))).json();
  assert.equal(selected.projectCount, 1);
  const thread = selected.projects[0].threads[0];
  assert.deepEqual(accessed, [remote.id]);
  assert.equal(thread.title, remote.id);
  assert.equal(thread.status, 'notLoaded');
  assert.equal(thread.lastTurnStatus, 'completed');
  assert.equal(thread.lastTurnCompletedAt, 1001);
  assert.match(thread.statusLabel, /最近一轮.*完成/);
  assert.deepEqual((await (await statuses(remote.id, ['same-thread', 'hidden'])).json()).threads, [thread]);
  assert.deepEqual(lastQuery, {id:remote.id, options:{includeTurnStatus:false, includedThreadIds:['same-thread', 'hidden']}});
  assert.equal((await statuses('removed', ['same-thread'])).status, 404);
  assert.equal((await statuses(remote.id, Array(33).fill('one'))).status, 400);

  const all = await (await request('/api/overview')).json();
  assert.equal(all.projectCount, 3);
  assert.deepEqual(all.projects.map(p => [p.connectionId, p.id]), [
    [local.id,'project:same'], [remote.id,'project:same'], [offline.id,'project:known'],
  ]);
  assert.equal(all.projects[2].threadsKnown, false);
  assert.equal(all.connections[2].connected, false);
  assert.ok(!accessed.includes(offline.id));
  assert.equal((await request('/api/overview?connection=removed')).status, 404);
});
