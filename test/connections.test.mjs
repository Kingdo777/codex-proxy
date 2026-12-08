import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { CodexConnections } from '../src/connections.mjs';
import { validateSshTarget } from '../src/ssh.mjs';
import { Store } from '../src/store.mjs';
import { createLocalCodexClient } from '../src/windows-codex.mjs';

test('local clients retry initialization on stdio if a detected shared service stops before the handshake', async t => {
  const calls = [];
  const client = createLocalCodexClient({
    executable:'codex-fixture', endpoint:null, tokenFile:null,
    runCommand: async (_exe,args) => {
      calls.push(args);
      return {stdout:'{"status":"running"}'};
    },
    spawnProcess: (_exe,args) => {
      calls.push(args);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.kill = () => child.stdout.end();
      if (args.includes('proxy')) {
        child.stdin = new PassThrough();
        queueMicrotask(() => child.emit('close',1));
      } else {
        child.stdin = new Writable({ write(chunk,_encoding,done) {
          const msg = JSON.parse(chunk.toString());
          if (msg.method === 'initialize') child.stdout.write(JSON.stringify({id:msg.id,result:{}})+'\n');
          done();
        } });
      }
      return child;
    },
  });
  t.after(() => client.close());
  await Promise.all([client.connect(),client.connect()]);
  assert.deepEqual(calls,[['app-server','daemon','version'],['app-server','proxy'],['app-server']]);
  assert.equal(client.endpoint,null);
  await client.connect();
  assert.equal(calls.length,3);
});

test('closing while local control discovery is pending does not start a new Codex process', async () => {
  const probe = Promise.withResolvers();
  const client = createLocalCodexClient({
    executable:'codex-fixture', endpoint:null, runCommand:() => probe.promise,
    spawnProcess:() => assert.fail('Closed client started a process'),
  });
  const connecting = client.connect();
  client.close();
  probe.resolve({stdout:'{"status":"running"}'});
  await assert.rejects(connecting,/关闭/);
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-connections-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const write = (name,value) => {
    const path=join(dir,name);
    writeFileSync(path,JSON.stringify(value));
    return path;
  };
  return {dir,write};
}

function stub(label) {
  const calls=[];
  return {
    calls, projects:[], threads:[], archived:new Set(),
    async listProjects() { return this.projects; },
    async listThreads() { return [...this.threads]; },
    async archivedThreadIds(ids) { return new Set(ids.filter(id => this.archived.has(id))); },
    async getThread(id) { return {id,cwd:this.threads.find(t=>t.id===id)?.cwd || '/tmp'}; },
    async listModels() { return [{ id:label }]; },
    async createProject(params) {
      calls.push(['project',params]);
      const project={id:'p',name:params.name,roots:[params.path]};
      this.projects.push(project);
      return project;
    },
    async createThread(params) { calls.push(['thread',params]); return {id:'overlapping-id',...params,title:'New'}; },
    async sendTurn(...params) { calls.push(['send',...params]); return label; },
    async steerTurn(...params) { calls.push(['steer',...params]); return label; },
    close() { calls.push(['close']); },
  };
}

test('retired proxy records and files cannot add a host or route its old chats to the primary client', async t => {
  const files=fixture(t), local=stub('local');
  const file=files.write('retired.json',{connections:[{id:'legacy',name:'Old host',url:'wss://old.invalid'}]});
  const old=process.env.CODEX_PROXY_CONNECTIONS_FILE;
  process.env.CODEX_PROXY_CONNECTIONS_FILE=file;
  t.after(()=>{if (old===undefined) delete process.env.CODEX_PROXY_CONNECTIONS_FILE; else process.env.CODEX_PROXY_CONNECTIONS_FILE=old;});
  const router=new CodexConnections({localClient:local,desktopStateFile:files.write('desktop.json',{}),
    store:{listSshConnections:()=>assert.fail('Legacy proxy settings were read')}});
  try {
    assert.deepEqual(router.listConnections(),[{id:'local',name:'本机 Codex',locationName:'本地',kind:'local'}]);
    for (const id of ['legacy','ssh:old-id']) {
      assert.throws(()=>router.forConnection(id),/找不到/);
      assert.deepEqual(router.registeredProjects(id),[]);
    }
    assert.deepEqual(local.calls,[]);
  } finally {await router.close();}
});

test('empty chat caches remain isolated by host when local records are recovered or archived', async t=>{
  const files=fixture(t), local=stub('local'), store=new Store(files.dir);
  const options={localClient:local,desktopStateFile:null,store};
  const router=new CodexConnections(options), reopened=new CodexConnections(options);
  try {
    const p=await router.forConnection().createProject({name:'Project',path:'/opt/local'});
    const thread=await router.forConnection().createThread({projectId:p.id});
    store.rememberCreatedThread('remote-ssh-discovered:lab',{...thread,cwd:'/remote'});
    assert.deepEqual(await reopened.forConnection().listThreads(),[thread]);
    local.archived.add(thread.id);
    assert.deepEqual(await reopened.forConnection().listThreads(),[]);
    assert.deepEqual(store.listCreatedThreads('local'),[]);
    assert.equal(store.listCreatedThreads('remote-ssh-discovered:lab')[0].cwd,'/remote');
  } finally {await reopened.close();await router.close();store.close();}
});

test('default endpoints show the destination hostname or loopback label without their private URL components', async () => {
  for (const [endpoint, name, locationName] of [
    ['wss://user:password@devbox.example:8000/private?key=secret#fragment','远程 · devbox.example','devbox.example'],
    ['wss://127.example.test','远程 · 127.example.test','127.example.test'],
    ['ws://localhost.:1234/path','本机 · Codex 服务','本地'],
    ['ws://127.0.0.23:1234','本机 · Codex 服务','本地'],
    ['ws://[::1]:1234','本机 · Codex 服务','本地'],
    ['ws://[::ffff:127.0.0.5]:1234','本机 · Codex 服务','本地'],
    ['invalid private value','默认 Codex 服务','默认 Codex 服务'],
  ]) {
    const client = Object.assign(stub('primary'),{endpoint});
    const router = new CodexConnections({localClient:client,desktopStateFile:null});
    try { assert.deepEqual(router.listConnections(),[{id:'local',name,locationName,kind:'endpoint'}]); }
    finally { await router.close(); }
  }
});

test('recent and rename stay on the selected host and allow a detached chat or a verified empty chat', async t => {
  const files = fixture(t), local = stub('local'), store = new Store(files.dir);
  const router = new CodexConnections({localClient:local,desktopStateFile:null,platform:'win32',store});
  const recent = {id:'detached',title:'First',cwd:'C:/former',projectId:'removed'};
  const unc = {id:'unc',cwd:'//wsl$/Ubuntu/home/dev'};
  const empty = {id:'empty',title:'New',cwd:'C:/work'};
  local.threads = [unc,recent];
  local.listRecentThreads = async (options,accept) => {
    assert.equal(options.limit,1);
    return {threads:local.threads.filter(accept).slice(0,options.limit),nextCursor:'next'};
  };
  local.listProjects = () => assert.fail('project membership must not gate a recent chat');
  local.visibleCreatedThreads = async values => values.filter(t => t.id === empty.id && !local.archived.has(t.id));
  const renamed = [];
  local.renameThread = async (id,title) => {
    if (title==='fail') throw new Error('server denied');
    renamed.push(id);
    return {id,title};
  };
  try {
    store.rememberCreatedThread('local',empty);
    store.rememberCreatedThread('other-host',empty);
    const view = router.forConnection();
    assert.deepEqual(await view.listRecentThreads({limit:1}),{threads:[recent],nextCursor:'next'});
    assert.equal(await view.isVisibleThread(recent.id),true);
    assert.equal(await view.isVisibleThread(unc.id),false);
    assert.equal(await view.isVisibleThread('absent'),false);
    await assert.rejects(view.renameThread(unc.id,'Wrong host'),/不可用/);
    assert.deepEqual(await view.renameThread(recent.id,'Again'),{id:recent.id,title:'Again'});
    assert.equal(await view.isVisibleThread(empty.id),true);
    await assert.rejects(view.renameThread(empty.id,'fail'),/server denied/);
    assert.equal(store.listCreatedThreads('local')[0].title,'New');
    assert.deepEqual(await view.renameThread(empty.id,'Renamed'),{id:empty.id,title:'Renamed'});
    assert.equal(store.listCreatedThreads('local')[0].title,'Renamed');
    assert.equal(store.listCreatedThreads('other-host')[0].title,'New');
    local.archived.add(empty.id);
    await assert.rejects(view.renameThread(empty.id,'Too late'),/归档/);
    assert.deepEqual(renamed,[recent.id,empty.id]);
    assert.deepEqual(store.listCreatedThreads('local'),[]);
  } finally {await router.close();store.close();}
});

test('steer waits for the original turn when a restored Windows conversation needs a first path check', async t=>{
  const files=fixture(t), local=stub('local');
  let inspected, finish;
  local.getThread=()=>new Promise(resolve=>{inspected=()=>resolve({id:'t',cwd:'C:/work'});});
  local.hasActiveTurn=()=>Boolean(finish);
  local.sendTurn=()=>new Promise(resolve=>{finish=resolve;local.calls.push('started');});
  local.steerTurn=async()=>{assert.ok(finish);local.calls.push('steered');};
  const router=new CodexConnections({localClient:local,platform:'win32',desktopStateFile:files.write('desktop.json',{})});
  try {
    const client=router.forConnection();
    const turn=client.sendTurn('t','start');
    assert.equal(client.hasActiveTurn('t'),true);
    const steering=client.steerTurn('t','continue');
    inspected();
    await steering;
    assert.deepEqual(local.calls,['started','steered']);
    finish('complete');
    assert.equal(await turn,'complete');
  } finally {await router.close();}
});

// Stub only the Linux process. This covers wsl.exe's arguments, protocol
// initialization, and the actual list/create RPCs without requiring Windows.
function linuxProcess(requests, nativeProjects = [], respond = () => undefined) {
  return (exe,args)=>{
    assert.equal(exe,'wsl.exe');
    assert.deepEqual(args.slice(0,4),['--distribution','Ubuntu','--cd','~']);
    const child=new EventEmitter();
    child.stdout=new PassThrough(); child.kill=()=>child.stdout.end();
    if (args.includes('sh')) { queueMicrotask(()=>child.emit('close',1)); return child; }
    child.stdin=new Writable({write(chunk,_encoding,done) {
      const req=JSON.parse(chunk.toString());
      if (req.id!=null) {
        requests.push(req);
        let result={};
        if (req.method==='project/list') result={data:nativeProjects,nextCursor:null};
        if (req.method==='project/read') result={project:nativeProjects.find(p=>p.id===req.params.projectId)};
        if (req.method==='thread/list') result={data:[],nextCursor:null};
        if (req.method==='permissionProfile/list') result={data:[{id:':danger-full-access',allowed:true}]};
        if (req.method==='thread/start') result={sandbox:{type:'dangerFullAccess'},approvalPolicy:'never',
          thread:{id:'remote-thread',cwd:req.params.cwd,status:{type:'idle'},updatedAt:1}};
        result = respond(req) ?? result;
        queueMicrotask(()=>child.stdout.write(JSON.stringify({id:req.id,result})+'\n'));
      }
      done();
    }});
    return child;
  };
}

test('an explicit placeholder name survives a cold start while other native names still take precedence', async t => {
  const files = fixture(t);
  const hostId = 'remote-wsl:Ubuntu';
  const desktopStateFile = files.write('desktop.json',{'remote-connection-auto-connect-by-host-id':{[hostId]:true}});
  const native = {id:'old-proxy-chat',name:'新对话',preview:'原始首条消息',cwd:'/project',
    threadSource:'codex-proxy',historyMode:'paginated',updatedAt:1};
  const other = {...native,id:'untouched'};
  const transport = linuxProcess([],[],req => {
    if (req.method === 'thread/list') return {data:[native,other],nextCursor:null};
    if (req.method === 'thread/name/set') {native.name = req.params.name; return {};}
    if (req.method === 'thread/read') return {thread:native};
    if (req.method === 'thread/turns/list') return {data:[],nextCursor:null};
  });
  let store, router;
  const open = () => {
    store = new Store(files.dir);
    router = new CodexConnections({localClient:stub('local'),desktopStateFile,store,platform:'win32',spawnProcess:transport});
    return router.forConnection(hostId);
  };
  let view = open();
  const recentNames = async () => (await view.listRecentThreads()).threads.map(t=>t.title);
  try {
    assert.deepEqual(await recentNames(),[native.preview,other.preview]);
    await view.renameThread(native.id,'新对话');
    await router.close();
    store.close();
    view = open();
    assert.deepEqual(await recentNames(),['新对话',other.preview]);
    assert.equal((await view.getThread(native.id,{observe:false})).title,'新对话');
    assert.deepEqual(store.explicitDefaultTitleIds('local'),[]);
    native.name = '桌面端的新名字';
    assert.equal((await view.listThreads({includeTurnStatus:false}))[0].title,native.name);
    native.name = null;
    assert.deepEqual(await recentNames(),[native.preview,other.preview]);
    await view.renameThread(native.id,'其他名称');
    assert.deepEqual(store.explicitDefaultTitleIds(hostId),[]);
  } finally {await router.close();store.close();}
});

test('legacy Desktop registrations enter WSL and stale Windows UNC registrations are never promoted', async t=>{
  const files=fixture(t), local=stub('windows'), requests=[];
  const path=String.raw`\\wsl.localhost\ubuntu\home\dev\work`;
  local.projects=[{id:'only-windows',name:'Imported',roots:[path]},{id:'mixed',name:'Mixed',roots:['C:/local',String.raw`\\wsl$\Ubuntu\work`]}];
  local.threads=[{id:'old-win',cwd:path}];
  const desktopStateFile=files.write('desktop.json',{'remote-projects':[{hostId:'remote-wsl:Ubuntu',remotePath:'/home/dev/registered',label:'Registered'}]});
  const router=new CodexConnections({localClient:local,desktopStateFile,platform:'win32',spawnProcess:linuxProcess(requests)});
  try {
    assert.equal(router.listConnections().length,2);
    const primary=router.forConnection();
    assert.deepEqual(await primary.listProjects(),[{id:'mixed',name:'Mixed',roots:['C:/local']}]);
    assert.deepEqual(await primary.listThreads(),[]);
    assert.throws(()=>primary.createProject({name:'bad',path}),/切换/);
    await assert.rejects(primary.createThread({cwd:path}),/切换/);
    await assert.rejects(primary.createThread({projectId:'only-windows'}),/选择连接/);
    await assert.rejects(primary.sendTurn('old-win','text'),/切换/);
    const wsl=router.forConnection('remote-wsl:Ubuntu');
    const projects=await wsl.listProjects();
    assert.deepEqual(projects.map(p=>p.roots[0]),['/home/dev/registered']);
    const alias=projects[0];
    const thread=await wsl.createThread({projectId:alias.id,cwd:alias.roots[0]});
    assert.equal(thread.id,'remote-thread');
    const started=requests.find(r=>r.method==='thread/start');
    assert.equal(started.params.cwd,'/home/dev/registered');
    assert.equal(started.params.permissions,':danger-full-access');
    assert.ok(!started.params.projectId);
    assert.equal(thread.projectId,alias.id);
    assert.equal(local.calls.length,0);
  } finally { await router.close(); }
});

test('SSH targets accept OpenSSH aliases and user@host without accepting shell code or SSH options', () => {
  for (const target of ['lab','user@lab.example','user_name@192.0.2.4','dev@[2001:db8::1]','::1']) {
    assert.equal(validateSshTarget(' ' + target + ' '),target);
  }
  for (const target of ['-oProxyCommand=bad','user@-G','localhost\ncommand','name;echo','user@host:2222','ssh://server','bad@a@b','user@']) {
    assert.throws(()=>validateSshTarget(target), /SSH/);
  }
});

test('matching chat IDs on Windows and SSH have separate usage, rollout reads and compaction requests', async t => {
  const files=fixture(t), local=stub('local'), requests=[];
  const host='remote-ssh-discovered:lab', id='00000000-0000-4000-a000-000000000013';
  const path='/home/test/.codex/sessions/2026/12/01/rollout-date-'+id+'.jsonl';
  const data=JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{total_tokens:33},model_context_window:300}}});
  const thread={id,path,cwd:'/home/test',historyMode:'paginated',status:{type:'idle'}};
  let archived=false;
  local.peekContextUsage=()=>({used:9,limit:30});
  local.compactThread=()=>assert.fail('local compaction was called');
  const linux=linuxProcess(requests,[],req=>{
    if (req.method==='thread/list') return {data:archived ? [] : [thread]};
    if (req.method==='thread/read') return {thread};
    if (req.method==='thread/turns/list') return {data:[]};
    if (req.method==='thread/resume') return {thread,initialTurnsPage:{data:[]}};
    if (req.method==='fs/getMetadata') return {isFile:true,sizeBytes:data.length};
    if (req.method==='fs/readFile') { assert.deepEqual(req.params,{path}); return {dataBase64:Buffer.from(data).toString('base64')}; }
  });
  const desktopStateFile=files.write('desktop.json',{'remote-connection-auto-connect-by-host-id':{[host]:true}});
  const router=new CodexConnections({platform:'win32',localClient:local,desktopStateFile,spawnProcess:(exe,args)=>{
    assert.equal(exe,'ssh.exe');
    assert.equal(args[args.indexOf('--')+1],'lab');
    return linux('wsl.exe',['--distribution','Ubuntu','--cd','~','--exec',args.at(-1).includes('test -S')?'sh':'codex']);
  }});
  try {
    const remote=router.forConnection(host);
    assert.equal(remote.peekContextUsage(id),null);
    assert.deepEqual((await remote.getThread(id)).contextUsage,{used:33,limit:300});
    assert.deepEqual(remote.peekContextUsage(id),{used:33,limit:300});
    assert.deepEqual(router.forConnection().peekContextUsage(id),{used:9,limit:30});
    archived=true;
    await assert.rejects(remote.compactThread(id),/归档/);
    assert.ok(!requests.some(req=>req.method==='thread/compact/start'));
    archived=false;
    assert.deepEqual(await remote.compactThread(id),{status:'started'});
    assert.equal(requests.filter(req=>req.method==='thread/compact/start').length,1);
  } finally {await router.close();}
});

test('live Desktop SQLite updates add, retarget and remove SSH hosts without exposing connection details', async t => {
  const files=fixture(t), id='remote-ssh-discovered:lab', local=stub('local'), attempts=[];
  const desktopStateFile=files.write('desktop.json',{'remote-projects':[{hostId:'remote-ssh-discovered:stale',label:'Stale',remotePath:'/stale'}]});
  const db=new DatabaseSync(join(files.dir,'desktop.sqlite'));
  db.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))');
  const write=rows=>db.prepare("INSERT OR REPLACE INTO settings VALUES('global','codex-managed-remote-connections',?)").run(JSON.stringify(rows));
  const registered=[], requests=[];
  const linux=linuxProcess(requests,registered,req=>{
    if (req.method==='project/create') {
      const project={id:'real-remote',name:req.params.name,roots:req.params.roots};
      registered.push(project);
      return {project};
    }
  });
  const router=new CodexConnections({platform:'win32',desktopStateFile,localClient:local,spawnProcess:(exe,args,options)=>{
    assert.equal(exe,'ssh.exe');
    assert.ok(args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=yes') && options.windowsHide);
    attempts.push(args);
    return linux('wsl.exe',['--distribution','Ubuntu','--cd','~','--exec',args.at(-1).includes('test -S')?'sh':'codex']);
  }});
  try {
    assert.equal(router.listConnections().length,1);
    const row={hostId:'managed-id',source:'codex-managed',displayName:'Linux Lab',alias:null,hostname:'dev@lab',sshPort:2222,identity:'/private/keys/demo'};
    write([row]);
    let host=router.listConnections().find(h=>h.id===row.hostId);
    assert.deepEqual(Object.keys(host).sort(),['id','kind','locationName','name','revision']);
    assert.equal(host.kind,'ssh');
    assert.equal(host.name,'Linux Lab');
    assert.equal(typeof host.revision,'number');
    assert.equal(router.listConnections()[1].revision,host.revision);
    assert.equal(attempts.length,0);
    const remote=router.forConnection(row.hostId);
    const p=await remote.createProject({name:'Project',path:"/work/a project's folder"});
    assert.deepEqual(await remote.listProjects(),[p]);
    assert.deepEqual(await router.forConnection().listProjects(),[]);
    assert.ok(attempts.every(a=>a[a.indexOf('-p')+1]==='2222' && a[a.indexOf('-i')+1]===row.identity && a[a.indexOf('--')+1]===row.hostname));
    write([{...row,displayName:'Renamed'}]);
    assert.equal(router.listConnections()[1].revision,host.revision);
    assert.equal(router.forConnection(row.hostId),remote);
    for (const change of [{sshPort:2202},{hostname:'dev@new-lab'},{identity:'/private/keys/updated'}]) {
      Object.assign(row,change);
      write([row]);
      const updated=router.listConnections()[1];
      assert.notEqual(updated.revision,host.revision);
      host=updated;
    }
    await assert.rejects(remote.listProjects(),/移除或改变/);
    write([]);
    assert.deepEqual(router.listConnections(),[{id:'local',name:'本机 Codex',locationName:'本地',kind:'local'}]);
    assert.throws(()=>router.forConnection(row.hostId),/找不到/);
    assert.throws(()=>router.forConnection(id),/找不到/);
    assert.equal(local.calls.length,0);
  } finally {await router.close();db.close();}
});

test('Desktop SSH registrations and opaque disconnected device projects keep their host identity', async t => {
  const files=fixture(t), calls=[], native=[], local=stub('Windows');
  const sshId='remote-control:has-ssh', deviceId='remote-control:opaque';
  const desktopStateFile=files.write('desktop.json',{
    'codex-managed-remote-connections':[{hostId:sshId,displayName:'SSH Lab',sshAlias:'lab'}],
    'remote-projects':[
      {hostId:sshId,remotePath:'/work/project',label:'SSH project'},
      {hostId:deviceId,remotePath:'/work/project',label:'Device project'},
    ],
  });
  const linux=linuxProcess(calls,native);
  const router=new CodexConnections({platform:'linux',localClient:local,desktopStateFile,spawnProcess:(exe,args)=>{
    assert.equal(exe,'ssh');
    assert.equal(args.at(-2),'lab');
    return linux('wsl.exe',['--distribution','Ubuntu','--cd','~','--exec',args.at(-1).includes('test -S')?'sh':'codex']);
  }});
  try {
    const hosts=router.listConnections();
    assert.ok(hosts.find(h=>h.id===deviceId).unavailableReason);
    assert.equal(hosts.find(h=>h.id===deviceId).kind,'remote');
    assert.equal(hosts.find(h=>h.id===sshId).kind,'ssh');
    assert.equal(router.registeredProjects(deviceId)[0].name,'Device project');
    assert.throws(()=>router.forConnection(deviceId), /没有.*SSH/);
    assert.equal(calls.length,0);
    const ssh=router.forConnection(sshId);
    const [project]=await ssh.listProjects();
    assert.equal(project.name,'SSH project');
    await ssh.createThread({projectId:project.id});
    assert.equal(calls.find(x=>x.method==='thread/start').params.cwd,'/work/project');
    assert.deepEqual(await router.forConnection('local').listProjects(),[]);
    files.write('desktop.json',{'remote-projects':[]});
    assert.deepEqual(router.registeredProjects(deviceId),[]);
    assert.throws(()=>router.forConnection(sshId),/找不到/);
  } finally { await router.close(); }
});

test('WSL keeps the encoded Desktop host ID, decodes its CLI argument and drops removed registrations', async t=>{
  const files=fixture(t), local=stub('local'), calls=[];
  const id='remote-wsl:My%20Ubuntu', row={id:'r',hostId:id,remotePath:'/srv/project',label:'Project'};
  const audit={'remote-connection-analytics-id-by-host-id':{[id]:'old'}};
  const desktopStateFile=files.write('desktop.json',{...audit,'remote-projects':[row,{...row,hostId:'remote-wsl:Bad%5CPath'}]});
  const router=new CodexConnections({platform:'win32',localClient:local,desktopStateFile,spawnProcess:(exe,args)=>{
    assert.equal(exe,'wsl.exe');
    assert.equal(args[1],'My Ubuntu');
    const native=linuxProcess(calls);
    return native(exe,[args[0],'Ubuntu',...args.slice(2)]);
  }});
  try {
    assert.deepEqual(router.listConnections().map(c=>c.id),['local',id]);
    assert.equal(router.listConnections().find(c=>c.id===id).kind,'wsl');
    assert.equal(router.registeredProjects(id)[0].id,'desktop-wsl-root:/srv/project');
    assert.equal((await router.forConnection(id).listProjects())[0].name,'Project');
    assert.ok(calls.some(r=>r.method==='project/list'));
    files.write('desktop.json',{...audit,'remote-projects':[]});
    local.projects=[{id:'old-unc',name:'Old',roots:[String.raw`\\wsl$\My Ubuntu\srv\project`]}];
    await router.forConnection().listProjects();
    assert.deepEqual(router.listConnections().map(c=>c.id),['local']);
    assert.deepEqual(router.registeredProjects(id),[]);
    assert.throws(()=>router.forConnection(id),/找不到/);
  } finally { await router.close(); }
});

test('short host locations keep explicit Desktop names verbatim and otherwise use the distribution, alias, or hostname', async t => {
  const files=fixture(t);
  const wsl='remote-wsl:My%20Ubuntu', ssh='remote-ssh-discovered:lab', onlyHost='managed-host', opaque='remote-control:missing';
  const state={'codex-managed-remote-connections':[
    {hostId:wsl,displayName:'WSL · Ubuntu 研发'},
    {hostId:ssh,displayName:'SSH · 工作机',alias:'lab',hostname:'operator@private.example'},
    {hostId:onlyHost,hostname:'operator@build.example',identity:'/private/key',sshPort:2222},
    {hostId:opaque},
  ]};
  const file=files.write('desktop.json',state);
  const router=new CodexConnections({localClient:stub('local'),platform:'win32',desktopStateFile:file,
    spawnProcess:()=>assert.fail('listing locations must not connect to a host')});
  const byId=()=>new Map(router.listConnections().map(host=>[host.id,host]));
  try {
    const initial=byId();
    assert.equal(initial.get(wsl).name,'WSL · My Ubuntu');
    assert.equal(initial.get(wsl).locationName,'WSL · Ubuntu 研发');
    assert.equal(initial.get(ssh).locationName,'SSH · 工作机');
    assert.equal(initial.get(onlyHost).locationName,'build.example');
    assert.equal(initial.get(opaque).locationName,'远程');
    for (const record of state['codex-managed-remote-connections']) delete record.displayName;
    files.write('desktop.json',state);
    const fallback=byId();
    assert.equal(fallback.get(wsl).locationName,'My Ubuntu');
    assert.equal(fallback.get(ssh).name,'SSH · lab');
    assert.equal(fallback.get(ssh).locationName,'lab');
    assert.equal(fallback.get(wsl).revision,initial.get(wsl).revision);
    assert.equal(fallback.get(ssh).revision,initial.get(ssh).revision);
  } finally {await router.close();}
});

for (const format of ['SQLite','JSON']) {
  test(format+' recognizes enabled Codex auto-connect hosts before their first project', async t=>{
    const files=fixture(t), hostKey='remote-connection-auto-connect-by-host-id';
    const ssh='remote-ssh-discovered:dev%40lab', wsl='remote-wsl:Dev%20Ubuntu';
    const saved='managed-id', project='remote-ssh-discovered:project';
    const data={
      'codex-managed-remote-connections':[{hostId:saved,displayName:'Registered',hostname:'lab'}],
      'remote-projects':[{hostId:project,remotePath:'/srv/one',label:'One'}],
      [hostKey]:{[ssh]:true,[wsl]:true,[saved]:false,[project]:false,
        'remote-control:opaque':true,'arbitrary-host':true,'remote-wsl:disabled':false,
        'remote-ssh-discovered:not-boolean':'true','remote-ssh-discovered:bad%2Fpath':true,
        'remote-ssh-discovered:%zz':true,'remote-wsl:bad%5Cpath':true},
      'remote-connection-analytics-id-by-host-id':{'remote-wsl:stale':'old'},
    };
    const desktopStateFile=files.write('desktop.json',format==='JSON'?data:{});
    const db=format==='SQLite'?new DatabaseSync(join(files.dir,'desktop.sqlite')):null;
    if (db) db.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))');
    const write=()=>{
      if (db) for (const [key,value] of Object.entries(data)) {
        db.prepare("INSERT OR REPLACE INTO settings VALUES('global',?,?)").run(key,JSON.stringify(value));
      } else files.write('desktop.json',data);
    };
    write();
    const router=new CodexConnections({desktopStateFile,platform:'win32',localClient:stub('local'),
      spawnProcess:()=>assert.fail('Listing registrations connected to an SSH or WSL host')});
    try {
      assert.deepEqual(new Set(router.listConnections().map(h=>h.id)),new Set(['local',ssh,wsl,saved,project]));
      const old=router.forConnection(ssh);
      assert.deepEqual(router.registeredProjects(ssh),[]);
      assert.equal(router.registeredProjects(project)[0].name,'One');
      data[hostKey][ssh]=false;
      delete data[hostKey][wsl];
      write();
      assert.deepEqual(new Set(router.listConnections().map(h=>h.id)),new Set(['local',saved,project]));
      assert.throws(()=>router.forConnection(wsl),/找不到/);
      await assert.rejects(old.listProjects(),/移除或改变/);
      data[hostKey][ssh]=true;
      write();
      assert.notEqual(router.forConnection(ssh),old);
    } finally {await router.close();db?.close();}
  });
}

test('WSL reads live SQLite registrations over stale JSON and verifies selections again before creating a thread', async t=>{
  const files=fixture(t), local=stub('local'), requests=[];
  const row=name=>({id:name,hostId:'remote-wsl:Ubuntu',remotePath:'/work/'+name,label:name});
  const desktopStateFile=files.write('desktop.json',{'remote-projects':[row('stale-json')]});
  const sqlite=join(files.dir,'desktop.sqlite');
  const db=new DatabaseSync(sqlite);
  db.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))');
  const write=rows=>db.prepare("INSERT OR REPLACE INTO settings VALUES('global','remote-projects',?)").run(JSON.stringify(rows));
  write([row('Journal'),row('AUI')]);
  db.prepare("INSERT INTO settings VALUES('global','codex-managed-remote-connections',?)").run(JSON.stringify([{hostId:'remote-wsl:Ubuntu'}]));
  db.prepare("INSERT INTO settings VALUES('other','remote-projects',?)").run(JSON.stringify([row('different-scope')]));
  const native=[{id:'linux-aui',name:'AUI',roots:[{path:'/work/AUI'}],recencyAt:null}];
  const router=new CodexConnections({localClient:local,platform:'win32',desktopStateFile,spawnProcess:linuxProcess(requests,native)});
  try {
    const wsl=router.forConnection('remote-wsl:Ubuntu');
    const active=await wsl.projectCatalog();
    assert.equal(active.authoritative,true);
    assert.deepEqual(active.projects.map(p=>p.name),['AUI','Journal']);
    const journal=active.projects[1];
    await assert.rejects(wsl.createThread({projectId:journal.id,cwd:'/work/unregistered'}),/工作目录不属于/);
    await assert.rejects(wsl.createThread({projectId:'desktop-wsl-root:/work/forged'}),/重新选择/);
    write([]);
    assert.deepEqual((await wsl.listProjects()).map(p=>p.name),['AUI']);
    await assert.rejects(wsl.createThread({projectId:journal.id,cwd:journal.roots[0]}),/重新选择/);
    assert.equal(requests.some(r=>r.method==='thread/start'),false);
    write([row('Journal')]);
    assert.equal((await wsl.createThread({projectId:journal.id})).projectId,journal.id);
    assert.equal((await wsl.createThread({projectId:'linux-aui'})).projectId,'linux-aui');
    const starts=requests.filter(r=>r.method==='thread/start');
    assert.deepEqual(starts.map(r=>r.params.projectId),[undefined,'linux-aui']);
    db.close();
    renameSync(sqlite,sqlite+'.held');
    try {
      assert.deepEqual(router.listConnections().map(c=>c.id),['local']);
      assert.throws(()=>router.forConnection('remote-wsl:Ubuntu'),/找不到/);
      await assert.rejects(wsl.createThread({projectId:journal.id}),/移除或改变/);
    } finally { renameSync(sqlite+'.held',sqlite); }
    assert.deepEqual((await router.forConnection('remote-wsl:Ubuntu').listProjects()).map(p=>p.name),['AUI','Journal']);
  } finally { if (db.isOpen) db.close(); await router.close(); }
});
