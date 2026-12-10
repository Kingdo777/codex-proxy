import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adminServer, callbackServer } from '../src/http.mjs';
import { createWorkbench } from '../src/workbench/index.mjs';

const thread = { connectionId:'remote-wsl:Ubuntu', projectId:'project:work', threadId:'thread' };
const requests = {
  projects: {},
  threads: { connectionId:thread.connectionId, projectId:thread.projectId },
  content: { ...thread, beforeTurnId:'earlier' },
  send: { ...thread, requestId:'submission', expectedTurnId:'running', text:'继续',skills:[{name:'docs',path:'/work/.agents/skills/docs/SKILL.md'}] },
  read: { ...thread, turnId:'seen' },
  createThread: { connectionId:thread.connectionId, projectId:thread.projectId, requestId:'new-thread' },
  createProject: {connectionId:thread.connectionId,name:'编译器',path:'/work/compiler',requestId:'new-project'},
  addConnection: {name:'实验室',target:'user@lab',port:2222,requestId:'new-connection'},
  models: thread,
  setModel: {...thread,model:'model-a',requestId:'set-model'},
  context: thread,
  compact: {...thread,requestId:'compact'},
  renameThread: {...thread,name:'编译',requestId:'rename'},
  skills: thread,
};

async function listen(t, server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return 'http://127.0.0.1:' + server.address().port;
}

function post(origin, path, args, headers = {}) {
  return fetch(origin + path, { method:'POST', headers:{ 'content-type':'application/json', origin, ...headers },
    body:JSON.stringify(args) });
}

async function configuration(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-backend-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const configPath = join(dir, 'config.json');
  return { dir, configPath, select:id => writeFile(configPath, JSON.stringify({ backend:id })) };
}

test('default workbench and direct simulator machine entry delegate identical structured commands', async t => {
  const calls = [];
  const sendSimulatorCommand = async (command, args) => {
    calls.push([command, args]);
    return { echo:args };
  };
  const workbench = createWorkbench({ sendSimulatorCommand });
  const origin = await listen(t, adminServer({ workbench, sendSimulatorCommand }));
  for (const [operation, args] of Object.entries(requests)) {
    const command = '/agent-dummy-UI/' + operation;
    for (const [path, body] of [['/api/workbench/' + operation, args],
      ['/api/simulator/commands', {text:command, args}]]) {
      const response = await post(origin, path, body);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {echo:args});
    }
    assert.deepEqual(calls.splice(0), [[command,args],[command,args]]);
  }
});

test('a second backend needs only a directory and deployment config; a bad config can be repaired without stopping other pages', async t => {
  const {dir, configPath} = await configuration(t);
  let machineCalls = 0;
  const workbench = createWorkbench({ configPath, sendSimulatorCommand:() => { machineCalls++; } });
  const origin = await listen(t, adminServer({ workbench }));
  await writeFile(configPath, '\uFEFF'+JSON.stringify({backend:'second'}));
  const missing = await post(origin, '/api/workbench/projects', {});
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error, /目录名/);
  assert.equal((await fetch(origin + '/settings/robot')).status, 200);
  const backendDir = join(dir, 'backends', 'second');
  await mkdir(backendDir, {recursive:true});
  const empty = await post(origin, '/api/workbench/projects', {});
  assert.equal(empty.status, 503);
  assert.match((await empty.json()).error, /index\.mjs/);
  await writeFile(join(backendDir, 'index.mjs'), `
    export function createBackend() {
      return {
        projects() { return { hosts:[{ id:'custom', name:'备用主机', projects:[] }] }; },
        threads() { return { threads:[] }; }, content() { return { turns:[], hasMore:false }; },
        send() { return { accepted:true, mode:'start' }; }, read() { return { acknowledged:true }; },
      };
    }
  `);
  const response = await post(origin, '/api/workbench/projects', {});
  assert.equal(response.headers.get('x-workbench-backend'), 'second');
  assert.deepEqual(await response.json(), {hosts:[{ id:'custom', name:'备用主机', projects:[] }]});
  assert.equal((await post(origin, '/api/workbench/send', requests.send, {'x-workbench-backend':'simulator'})).status, 412);
  assert.equal((await post(origin, '/api/workbench/send', requests.send, {'x-workbench-backend':'second'})).status, 200);
  for (const [key,args] of Object.entries(requests)) {
    if (!['projects','threads','content','send','read'].includes(key)) {
      assert.equal((await post(origin, '/api/workbench/'+key,args)).status,501,key);
    }
  }
  assert.equal(machineCalls, 0);
});

test('configured backend identifiers cannot escape the backend directory, follow a junction outside it, or omit required methods', async t => {
  const {dir, configPath, select} = await configuration(t);
  const execute = () => createWorkbench({configPath})('projects', {});
  for (const id of ['../elsewhere', 'x/y', 'file:bad', 'x%2Fy', '.', 'a\\other', '', null, {}, 'A', 'x'.repeat(64)]) {
    await select(id);
    await assert.rejects(execute, {status:503});
  }
  const outside = join(dir, 'outside');
  const root = join(dir, 'backends');
  await mkdir(outside);
  await mkdir(root);
  const exports = 'export const createBackend=()=>({projects(){},threads(){},content(){},send(){},read(){}});';
  await writeFile(join(outside, 'index.mjs'), exports);
  await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await select('escape');
  await assert.rejects(execute, {status:503});
  await mkdir(join(root, 'partial'));
  await writeFile(join(root, 'partial', 'index.mjs'), 'export const createBackend=()=>({projects(){}});');
  await select('partial');
  await assert.rejects(execute, {status:503});
  await select('simulator');
  assert.deepEqual(await createWorkbench({configPath,sendSimulatorCommand:async () => ({hosts:[]})})('projects', {}), {hosts:[]});
});

test('only same-origin admin JSON can reach machine operations and chosen backend; human messages stay on their own queue', async t => {
  let calls = 0;
  const jobs = [];
  const store = { settings:() => ({ secret:'fixture', token:'test', url:'http://office.invalid', appId:'test' }),
    enqueue:(account, sessionId, text) => jobs.push([sessionId,text]) };
  const worker = { schedule() {} };
  const command = '/agent-dummy-UI/send';
  const admin = await listen(t, adminServer({ store, worker, workbench:() => { calls++; },
    sendSimulatorCommand:() => { calls++; } }));
  const callback = await listen(t, callbackServer({store,worker}));
  const machine = '/api/simulator/commands', send = '/api/workbench/send';
  const body = {text:command, args:requests.send};
  for (const [path,args] of [[machine,body],[send,requests.send]]) {
    assert.equal((await post(callback, path, args)).status, 404);
    assert.equal((await fetch(admin + path)).status, 405);
    assert.equal((await post(admin, path, args, {'content-type':'text/plain'})).status, 415);
    assert.equal((await post(admin, path, args, {origin:'https://outside.invalid'})).status, 403);
    assert.equal((await post(admin, path, args, {'sec-fetch-site':'cross-site'})).status, 403);
    assert.equal((await fetch(admin + path, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(args)})).status, 403);
  }
  for (const invalid of ['constructor','toString','backend','agent-dummy-UI/send','send/../threads%2F']) {
    assert.equal((await post(admin, machine, {text:'/agent-dummy-UI/'+invalid, args:{}})).status, 404);
  }
  assert.equal((await post(admin, '/api/workbench/projects', {backend:'custom'})).status, 400);
  assert.equal((await post(admin, send, { ...requests.send, threadId:'' })).status, 400);
  assert.equal((await post(admin, send, { ...requests.send, skills:[{name:'docs',path:'/work',text:'injected'}] })).status, 400);
  assert.equal((await post(admin, send, { ...requests.send, model:'new-mid-turn' })).status, 400);
  for (const port of [0,65536,'22']) {
    assert.equal((await post(admin, '/api/workbench/addConnection', {...requests.addConnection,port})).status,400);
  }
  assert.equal((await post(admin, '/api/workbench/createProject', {...requests.createProject,path:'relative'})).status,400);
  assert.equal((await post(admin, machine, {text:command,args:[] })).status, 400);
  assert.equal((await post(admin, machine, {text:'hello',args:{}})).status, 400);
  for (const [origin,path] of [[admin,'/api/simulator/messages'],[callback,'/callbacks/office/fixture']]) {
    assert.equal((await post(origin,path,{sessionId:'ordinary',text:command})).status,400);
    assert.equal((await post(origin,path,{sessionId:'ordinary',text:'普通聊天'})).status,202);
  }
  assert.deepEqual(jobs, [['ordinary','普通聊天'],['ordinary','普通聊天']]);
  assert.equal(calls, 0);
  assert.equal((await fetch(admin + '/workbench/')).status,200);
  assert.equal((await fetch(callback + '/workbench/')).status,404);
});
