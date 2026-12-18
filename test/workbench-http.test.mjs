import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { adminServer, callbackServer } from '../src/http.mjs';
import { createWorkbench } from '../src/workbench/index.mjs';
import { workbenchOperations } from '../src/workbench/contract.mjs';

const thread = { connectionId:'remote-wsl:Ubuntu', projectId:'project:work', threadId:'thread' };
const requests = {
  projects: {},
  recent: {refresh:true},
  threads: { connectionId:thread.connectionId, projectId:thread.projectId },
  content: { ...thread, beforeTurnId:'earlier' },
  send: { ...thread, requestId:'submission', expectedTurnId:'running', text:'继续',skills:[{name:'docs',path:'/work/.agents/skills/docs/SKILL.md'}] },
  interrupt: { ...thread, expectedTurnId:'running', requestId:'stop-turn' },
  read: { ...thread, turnId:'seen' },
  createThread: { connectionId:thread.connectionId, projectId:thread.projectId, requestId:'new-thread' },
  forkThread: { ...thread, requestId:'fork-thread' },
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

test('plugin management accepts packages only from the local interface and rejects the retired format', async t => {
  const {dir} = await configuration(t);
  const workbench = createWorkbench({dataDir:dir});
  const origin = await listen(t, adminServer({workbench}));
  const callback = await listen(t, callbackServer({store:{settings:()=>({secret:'test'})}}));
  const management = '/api/workbench/backends';
  const list = () => fetch(origin + management, {headers:{origin}});
  const install = (bytes, headers={}) => fetch(origin + management + '/install', {
    method:'POST', headers:{origin,'content-type':'application/octet-stream',...headers},body:bytes,
  });
  assert.equal((await fetch(callback + management)).status,404);
  assert.equal((await fetch(origin + management)).status,403);
  assert.equal((await fetch(origin + management, {headers:{origin,'sec-fetch-site':'cross-site'}})).status,403);
  const initial = await (await list()).json();
  assert.equal(initial.active,'simulator');
  assert.equal((await fetch(origin + '/workbench/plugins/example.codex-backend.json')).status,404);
  const guide = await fetch(origin + '/workbench/plugins/guide.md');
  assert.equal(guide.status,200);
  assert.match(await guide.text(), /onMessage/);
  const legacy = JSON.stringify({manifest:{apiVersion:1,id:'old',name:'旧后端',version:'1.0.0'},
    files:{'index.mjs':'export function createBackend() {}'}});
  assert.equal((await install(legacy, {origin:'https://other.invalid'})).status,403);
  assert.equal((await install(legacy, {'content-type':'application/json'})).status,415);
  const rejected = await install(legacy);
  assert.equal(rejected.status,400);
  assert.match((await rejected.json()).error,/npm pack|\.tgz/);
  assert.deepEqual(await (await list()).json(),initial);
  assert.equal((await post(origin,management+'/select',{id:'old'})).status,404);
  assert.equal((await post(origin,management+'/select',{id:'simulator',entry:'index.mjs'})).status,400);
});

test('conditional workbench POST returns 204 only for a verified snapshot of the same resource and backend', async t => {
  let answer='第一段',calls=0;
  const workbench=createWorkbench({sendSimulatorCommand:async ()=>{
    calls++;
    return {turns:[{id:'a',assistantText:answer}]};
  }});
  t.after(()=>workbench.close());
  const origin=await listen(t,adminServer({workbench}));
  const url='/api/workbench/content';
  const first=await post(origin,url,thread);
  const hash=first.headers.get('x-workbench-revision');
  assert.match(hash,/^[\w-]{16}$/);
  assert.equal((await first.json()).turns[0].assistantText,answer);
  const headers={'X-Workbench-Revision':hash};
  const same=await post(origin,url,thread,headers);
  assert.equal(same.status,204);
  assert.equal(same.headers.get('x-workbench-revision'),hash);
  assert.equal(same.headers.get('x-workbench-backend'),'simulator');
  assert.equal(await same.text(),'');
  for (const args of [{...thread,beforeTurnId:'earlier'},{...thread,connectionId:'local'}]) {
    const other=await post(origin,url,args,headers);
    assert.equal(other.status,200);
    assert.notEqual(other.headers.get('x-workbench-revision'),hash);
  }
  assert.equal((await post(origin,url,thread,{...headers,'X-Workbench-Backend':'wrong'})).status,412);
  assert.equal((await post(origin,url,thread)).status,200,'a new tab needs the locally reconstructed body');
  answer+='和追加内容';
  const updated=await post(origin,url,thread,headers);
  assert.equal(updated.status,200);
  assert.notEqual(updated.headers.get('x-workbench-revision'),hash);
  assert.equal((await updated.json()).turns[0].assistantText,answer);
  assert.equal(calls,6);
});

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

async function configureRelayPeer(t, handler) {
  const peer = await listen(t, adminServer({sendSimulatorCommand:handler}));
  const previous = process.env.CODEX_PROXY_PEER_URL;
  process.env.CODEX_PROXY_PEER_URL = peer+'/api/simulator/transport';
  t.after(()=>{
    if (previous === undefined) delete process.env.CODEX_PROXY_PEER_URL;
    else process.env.CODEX_PROXY_PEER_URL = previous;
  });
}

test('the downloaded relay delegates every workbench operation to the peer, including after restart', async t => {
  const {dir} = await configuration(t);
  assert.deepEqual(Object.keys(requests).sort(), [...workbenchOperations].sort());
  const localCalls = [];
  const sendSimulatorCommand = command => {
    localCalls.push(command);
    throw new Error('A plugin request reached the local simulator');
  };
  const calls = [];
  await configureRelayPeer(t, (command,args) => {
    calls.push({command,args});
    return {reply:args};
  });
  const serve = () => {
    const workbench = createWorkbench({dataDir:dir,sendSimulatorCommand});
    t.after(()=>workbench.close());
    return listen(t, adminServer({workbench,sendSimulatorCommand}));
  };
  const origin = await serve();
  const release = await fetch(origin+'/workbench/plugins/example-backend.tgz');
  assert.equal(release.status,200);
  assert.equal(release.headers.get('content-type'),'application/gzip');
  const types = await fetch(origin+'/workbench/plugins/backend.d.ts');
  assert.equal(types.status,200);
  assert.match(await types.text(),/CreateBackend/);
  const management = '/api/workbench/backends';
  const installed = await fetch(origin+management+'/install',{method:'POST',
    headers:{origin,'content-type':'application/octet-stream'},body:await release.arrayBuffer()});
  assert.equal(installed.status,200);
  const added = await installed.json();
  assert.equal(added.installed,'example-npm');
  assert.equal(added.active,'simulator');
  assert.deepEqual(added.backends.find(b=>b.id===added.installed),
    {id:'example-npm',label:'示例 · HTTP 中继',version:'2.0.0',source:'installed'});
  assert.equal((await post(origin,management+'/select',{id:'example-npm'})).status,200);
  const restarted = await serve();
  const meta=await fetch(restarted+management,{headers:{origin:restarted}});
  const identity=meta.headers.get('x-workbench-backend');
  assert.match(identity,/^example-npm@[a-f0-9]{64}$/);
  assert.equal((await meta.json()).active,'example-npm');
  for (const [operation,args] of Object.entries(requests)) {
    const headers={'x-workbench-backend':identity};
    const res=await post(restarted,'/api/workbench/'+operation,args,headers);
    assert.equal(res.status,200,operation);
    assert.deepEqual(await res.json(),{reply:args});
    assert.equal(res.headers.get('x-workbench-backend'),identity);
    assert.deepEqual(calls.splice(0),[{command:'/agent-dummy-UI/'+operation,args}]);
  }
  // Escaping an already serialized command can double its HTTP envelope size.
  const quoted = {...requests.send,requestId:'next-turn',text:'"'.repeat(100_000)};
  delete quoted.expectedTurnId;
  const large = await post(restarted,'/api/workbench/send',quoted,{'x-workbench-backend':identity});
  assert.equal(large.status,200);
  assert.deepEqual((await large.json()).reply,quoted);
  assert.deepEqual(calls.splice(0),[{command:'/agent-dummy-UI/send',args:quoted}]);
  assert.equal((await post(restarted,management+'/select',{id:'simulator'},{'x-workbench-backend':'simulator'})).status,412);
  assert.equal((await post(restarted,management+'/select',{id:'simulator'})).status,200);
  for (const operation of ['send','interrupt','forkThread']) {
    const res=await post(restarted,'/api/workbench/'+operation,requests[operation],{'x-workbench-backend':identity});
    assert.equal(res.status,412);
  }
  assert.deepEqual(calls,[]);
  assert.deepEqual(localCalls,[]);
});

test('a retired plugin selection requires an explicit backend and a stale tab cannot send to a same-ID replacement', async t => {
  const {dir} = await configuration(t);
  await configureRelayPeer(t, command=>command==='/agent-dummy-UI/recent' ? {threads:[{connectionId:'local',projectId:'p',id:'t'}]} : {accepted:true});
  const id = 'example-npm';
  const oldRoot = join(dir,'workbench','plugins',id);
  const manifest = {apiVersion:1,id,name:'旧包',version:'1.0.0'};
  const marker = join(dir,'old-entry-loaded');
  const source = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'executed');`;
  const digest = createHash('sha256').update(JSON.stringify([manifest,[['index.mjs',source]]])).digest('hex');
  await mkdir(join(oldRoot,'files'),{recursive:true});
  await writeFile(join(oldRoot,'files','index.mjs'),source);
  await writeFile(join(oldRoot,'manifest.json'),JSON.stringify({...manifest,entry:'index.mjs',digest}));
  await writeFile(join(dir,'workbench','selection.json'),JSON.stringify({id,source:'installed'}));
  const local=[];
  const serve = () => listen(t,adminServer({workbench:createWorkbench({dataDir:dir,sendSimulatorCommand:command=>local.push(command)})}));
  const origin = await serve();
  const management = '/api/workbench/backends';
  const status = await (await fetch(origin+management,{headers:{origin}})).json();
  assert.equal(status.active,null);
  assert.ok(!status.backends.some(backend=>backend.id===id));
  for (const operation of ['projects','send','interrupt','forkThread']) {
    assert.equal((await post(origin,'/api/workbench/'+operation,requests[operation])).status,503);
  }
  assert.deepEqual(local,[]);
  assert.equal((await post(origin,management+'/select',{id})).status,404);

  const pkg = await fetch(origin+'/workbench/plugins/example-backend.tgz');
  const installed = await fetch(origin+management+'/install',{method:'POST',headers:{origin,'content-type':'application/octet-stream'},
    body:await pkg.arrayBuffer()});
  assert.equal(installed.status,200);
  assert.equal((await installed.json()).active,null);
  assert.equal((await post(origin,management+'/select',{id})).status,200);
  const afterRestart = await serve();
  const oldTab = {'x-workbench-backend':id};
  assert.equal((await post(afterRestart,'/api/workbench/send',requests.send,oldTab)).status,412);
  const recent = await post(afterRestart,'/api/workbench/recent',{});
  assert.equal(recent.status,200);
  const refreshedTab = {'x-workbench-backend':recent.headers.get('x-workbench-backend')};
  const {threads:[row]} = await recent.json();
  const message = {connectionId:row.connectionId,projectId:row.projectId,threadId:row.id,text:'新会话',requestId:'after-upgrade'};
  assert.equal((await post(afterRestart,'/api/workbench/send',message,refreshedTab)).status,200);
  await assert.rejects(readFile(marker),{code:'ENOENT'});
  assert.equal(await readFile(join(oldRoot,'files','index.mjs'),'utf8'),source);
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
  const peer=await listen(t, adminServer({sendSimulatorCommand:(command,args)=>{
    if (command==='/agent-dummy-UI/projects') return {hosts:[{id:'custom',name:'备用主机',projects:[]}]};
    return {echo:args};
  }}));
  await writeFile(join(backendDir, 'index.mjs'), `
    export function createBackend({onMessage}) {
      return {async send(message) {
        const res=await fetch(${JSON.stringify(peer+'/api/simulator/transport')},{method:'POST',
          headers:{origin:${JSON.stringify(peer)},'content-type':'application/json'},body:JSON.stringify(message)});
        onMessage(await res.json());
      }};
    }
  `);
  const response = await post(origin, '/api/workbench/projects', {});
  assert.equal(response.headers.get('x-workbench-backend'), 'second');
  assert.deepEqual(await response.json(), {hosts:[{ id:'custom', name:'备用主机', projects:[] }]});
  assert.equal((await post(origin, '/api/workbench/send', requests.send, {'x-workbench-backend':'simulator'})).status, 412);
  assert.equal((await post(origin, '/api/workbench/send', requests.send, {'x-workbench-backend':'second'})).status, 200);
  for (const [key,args] of Object.entries(requests)) {
    if (key==='projects') continue;
    const result=await post(origin, '/api/workbench/'+key,args);
    assert.equal(result.status,200,key);
    assert.deepEqual(await result.json(),{echo:args});
  }
  assert.equal(machineCalls, 0);
});

test('configured backend identifiers cannot escape the backend directory, follow a junction outside it, or omit message delivery', async t => {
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
  for (const [path,args] of [[machine,body],[send,requests.send],['/api/simulator/transport',{sessionId:'s',text:command}]]) {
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
