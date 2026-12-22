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
import { createSimulatorAgent } from '../src/simulator-agent.mjs';
import { createTransportBackend, createTransportPeer } from '../src/workbench/transport.mjs';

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

test('named SSH connections persist by opaque ID, use the saved OpenSSH config and never reactivate retired rows', async t => {
  const files=fixture(t), calls=[], rpc=[], nativeProjects=[], local=stub('local');
  const automatic='remote-ssh-discovered:other';
  const desktopStateFile=files.write('desktop.json',{'remote-connection-auto-connect-by-host-id':{[automatic]:true}});
  const linux=linuxProcess(rpc,nativeProjects,req=>{
    if (req.method==='project/create') {
      const project={id:'remote-native',name:req.params.name,roots:req.params.roots}; nativeProjects.push(project);
      return {project};
    }
  });
  const spawnProcess=(exe,args)=>{
    calls.push({exe,args});
    return linux('wsl.exe',['--distribution','Ubuntu','--cd','~',args.at(-1).includes('test -S')?'sh':'codex']);
  };
  let store=new Store(files.dir);
  store.db.exec(`CREATE TABLE ssh_connections(id TEXT,name TEXT,target TEXT,port INTEGER);
    INSERT INTO ssh_connections VALUES('ssh:retired','旧配置','old-alias',22)`);
  const open=()=>new CodexConnections({store,localClient:local,desktopStateFile,spawnProcess,platform:'win32'});
  let router=open();
  try {
    const host=router.addConnection({name:' 计算主机 ',target:'builder@LAB',port:2345});
    assert.match(host.id,/^workbench-ssh:[\da-f-]{36}$/);
    assert.deepEqual(host,{id:host.id,name:'计算主机',locationName:'计算主机',kind:'ssh',revision:host.revision});
    assert.deepEqual(router.addConnection({name:'计算主机',target:'builder@lab',port:2345}),host);
    assert.throws(()=>router.addConnection({name:'别的名字',target:'builder@lab',port:2345}),{status:409});
    assert.throws(()=>router.addConnection({name:'计算主机',target:'other-alias'}),{status:409});
    assert.throws(()=>router.addConnection({name:'重复桌面连接',target:'other'}),{status:409});
    assert.throws(()=>router.forConnection('ssh:retired'),/找不到/);
    assert.deepEqual(calls,[]);
    await router.close(); store.close(); store=new Store(files.dir); router=open();
    assert.deepEqual(new Set(router.listConnections().map(h=>h.id)), new Set(['local',automatic,host.id]));
    assert.equal(router.listConnections().find(h=>h.id===host.id).name,host.name);
    const remote=router.forConnection(host.id);
    const project=await remote.createProject({name:'远程项目',path:'/srv/shared/work area'});
    assert.equal((await remote.listProjects())[0].id,project.id);
    await remote.createThread({projectId:project.id});
    assert.ok(calls.every(({exe,args})=>exe==='ssh.exe' && args.includes('BatchMode=yes') && args.includes('StrictHostKeyChecking=yes') &&
      args[args.indexOf('-p')+1]==='2345' && args[args.indexOf('--')+1]==='builder@LAB'));
    assert.deepEqual(rpc.find(r=>r.method==='fs/createDirectory').params,{path:'/srv/shared/work area',recursive:true});
    assert.equal(rpc.find(r=>r.method==='thread/start').params.projectId,project.id);
    assert.deepEqual(local.calls.filter(([operation])=>operation!=='close'),[]);
  } finally {await router.close();store.close();}
});

test('invalid named connection input cannot start SSH, write a row or override a desktop-managed destination', async t => {
  const files=fixture(t), store=new Store(files.dir);
  const router=new CodexConnections({store,localClient:stub('local'),desktopStateFile:null,
    spawnProcess:()=>assert.fail('admission must not start SSH')});
  try {
    const base={name:'Lab',target:'lab'};
    for (const bad of [null,{}, {...base,name:' '},{...base,name:'a'.repeat(81)},{...base,name:'换\n行'},
      {...base,target:'-ProxyCommand=bad'},{...base,target:'lab;echo'},{...base,target:'me@host:22'},{...base,target:'lab\n'},
      {...base,port:0},{...base,port:65536},{...base,port:2.5},{...base,port:'22'}]) {
      assert.throws(()=>router.addConnection(bad),{status:400});
    }
    assert.deepEqual(store.workbenchSshConnections(),[]);
    const first=router.addConnection(base);
    const second=router.addConnection({name:'指定端口',target:'lab',port:2222});
    assert.notEqual(first.id,second.id);
    assert.equal(store.workbenchSshConnections()[0].port,null);
    assert.equal(router.listConnections().length,3);
  } finally {await router.close();store.close();}
});

test('later Desktop registration shares one enumerated SSH host, while old routes, project scopes and subscriptions stay valid', async t => {
  const files=fixture(t), store=new Store(files.dir), rpc=[], calls=[];
  const desktopStateFile=files.write('desktop.json',{}), auto='remote-control:auto', separate='remote-control:identity';
  const projects=[{id:'native',name:'手工主机原项目',roots:[{path:'/work/native'}]}];
  const linux=linuxProcess(rpc,projects);
  const router=new CodexConnections({store,desktopStateFile,platform:'win32',localClient:stub('local'),
    spawnProcess:(exe,args)=>{
      assert.equal(exe,'ssh.exe'); calls.push(args);
      return linux('wsl.exe',['--distribution','Ubuntu','--cd','~',args.at(-1).includes('test -S')?'sh':'codex']);
    }});
  try {
    const manual=router.addConnection({name:'我的 SSH',target:'engineer@lab',port:2222});
    const original=router.forConnection(manual.id);
    const defs=[{hostId:auto,hostname:'engineer@lab',sshPort:2222,displayName:'桌面别名'},
      {hostId:separate,hostname:'engineer@lab',sshPort:2222,identity:'/separate/key',displayName:'另一账户'}];
    const desktopProjects=[{hostId:auto,remotePath:'/work/desktop',label:'桌面项目'},
      {hostId:separate,remotePath:'/work/private',label:'独立身份项目'}];
    const write=()=>files.write('desktop.json',{'codex-managed-remote-connections':defs,'remote-projects':desktopProjects});
    write();
    const publicHosts=router.listConnections();
    assert.deepEqual(new Set(publicHosts.map(h=>h.id)),new Set(['local',manual.id,separate]));
    assert.equal(publicHosts.find(h=>h.id===manual.id).revision,manual.revision);
    assert.equal(router.listConnections({includeAliases:true}).find(h=>h.id===auto).canonicalId,manual.id);
    assert.equal(router.forConnection(manual.id),original);
    assert.deepEqual(router.registeredProjects(manual.id).map(p=>p.name),['桌面项目']);
    assert.deepEqual(router.registeredProjects(auto),router.registeredProjects(manual.id));
    assert.deepEqual(calls,[]);
    for (const route of [manual.id,auto]) {
      const view=router.forConnection(route);
      const catalog=await view.listProjects();
      assert.deepEqual(catalog.map(p=>p.name),['手工主机原项目','桌面项目']);
      await view.createThread({projectId:catalog[1].id});
      assert.equal(rpc.findLast(r=>r.method==='thread/start').params.cwd,'/work/desktop');
    }
    assert.ok(calls.every(args=>args[args.indexOf('-p')+1]==='2222' && !args.includes('-i')));
    assert.deepEqual(store.workbenchSshConnections().map(h=>h.id),[manual.id]);
    defs[0].sshPort=2223; write();
    assert.equal(router.listConnections().length,4);
    assert.deepEqual(router.registeredProjects(manual.id),[]);
    assert.deepEqual(router.registeredProjects(auto).map(p=>p.name),['桌面项目']);
    files.write('desktop.json',{});
    assert.deepEqual(router.listConnections().map(h=>h.id),['local',manual.id]);
    assert.deepEqual((await original.listProjects()).map(p=>p.name),['手工主机原项目']);
    assert.throws(()=>router.forConnection(auto),/找不到/);
  } finally {await router.close();store.close();}
});

test('skills, persisted model selection, send and steer use the selected view and preserve structured skill inputs', async () => {
  const local=stub('local');
  local.threads=[{id:'t',cwd:'C:/repo'}];
  const skill={name:'build',path:'C:/repo/.agents/skills/build/SKILL.md'};
  local.listSkills=async (cwd,options)=>{local.calls.push(['skills',cwd,options]);return [skill];};
  local.setModel=async (id,model)=>{local.calls.push(['model',id,model]);return {currentModel:model};};
  const router=new CodexConnections({localClient:local,desktopStateFile:null,platform:'win32'});
  try {
    const view=router.forConnection();
    assert.deepEqual(await view.listSkills('C:/repo'),[skill]);
    assert.deepEqual(await view.listSkills('C:/repo',{forceReload:true}),[skill]);
    assert.deepEqual(await view.setModel('t','new-model'),{currentModel:'new-model'});
    const options={skills:[skill]};
    await view.sendTurn('t','start',options); await view.steerTurn('t','more','turn-1',options);
    assert.deepEqual(local.calls,[['skills','C:/repo',undefined],['skills','C:/repo',{forceReload:true}],
      ['model','t','new-model'],['send','t','start',options],['steer','t','more','turn-1',options]]);
    assert.throws(()=>view.listSkills('//wsl.localhost/Ubuntu/home/me/project'),/切换/);
    local.threads=[];
    await assert.rejects(view.setModel('t','other'),/归档/);
    assert.equal(local.calls.filter(([op])=>op==='model').length,1);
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

test('a listing begun before creation cannot verify the new chat against its stale snapshot or forget it', async t => {
  t.after(async()=>{await router.close();store.close();});
  const files=fixture(t), local=stub('local'), store=new Store(files.dir);
  const router=new CodexConnections({localClient:local,desktopStateFile:null,store});
  const view=router.forConnection(), project=await view.createProject({name:'Testing',path:'/fixture'});
  const listing=Promise.withResolvers();
  local.listThreads=()=>listing.promise;
  local.visibleCreatedThreads=async()=>assert.fail('An earlier listing verified a later creation');
  // Some hosts omit project metadata even from the successful creation response.
  local.createThread=async()=>({id:'new-id',title:'新对话'});
  const earlier=view.listThreads({includeTurnStatus:false});
  const thread=await view.createThread({projectId:project.id});
  listing.resolve([]);
  assert.deepEqual(await earlier,[{...thread,projectId:project.id,cwd:'/fixture'}]);
  assert.deepEqual(store.listCreatedThreads('local'),[thread]);
});

test('once indexed, proxy membership only annotates independently visible rows; overlapping older reads cannot erase it', async t => {
  t.after(async()=>{await router.close();store.close();});
  const files=fixture(t), local=stub('local'), store=new Store(files.dir);
  const config={localClient:local,desktopStateFile:null,store};
  const router=new CodexConnections(config);
  const view=router.forConnection(), project=await view.createProject({name:'Parent',path:'/root/project'});
  const created=await view.createThread({projectId:project.id});
  const raw={id:created.id,projectId:null,cwd:created.cwd,title:'原生标题',status:'active'};
  const stale=Promise.withResolvers(), verifying=Promise.withResolvers();
  let verified=0;
  local.visibleCreatedThreads=async (rows,options)=>{
    verified++;
    assert.deepEqual(rows,[created]);
    assert.equal(options.includeTurnStatus,false);
    verifying.resolve();
    return stale.promise;
  };
  const first=view.listThreads({includeTurnStatus:false});
  await verifying.promise;
  local.threads=[raw];
  assert.deepEqual(await view.listThreads({includedThreadIds:[raw.id]}),[{...raw,projectId:project.id}]);
  assert.deepEqual(store.listCreatedThreads('local'),[]);
  stale.resolve([]);
  assert.deepEqual(await first,[{...raw,projectId:project.id}]);
  const reopened=new CodexConnections(config);
  try {
    const cold=reopened.forConnection();
    local.threads=[];
    assert.deepEqual(await cold.listThreads(),[]);
    assert.equal(verified,1,'absent current-account/archived IDs must not use read-by-ID recovery after first indexing');
    local.threads=[raw];
    assert.deepEqual(await cold.listThreads(),[{...raw,projectId:project.id}]);
    // A deeper directory can belong to a different nested project; native visibility always wins.
    const moved={...raw,cwd:'/root/project/nested'};
    local.threads=[moved]; assert.deepEqual(await cold.listThreads(),[moved]);
    local.threads=[raw]; assert.deepEqual(await cold.listThreads(),[raw]);
  } finally { await reopened.close(); }
});

test('legacy pending rows migrate and preserve standalone or explicit project membership only on the same host and cwd', async t=>{
  const files=fixture(t), local=stub('local');
  const old=new DatabaseSync(join(files.dir,'proxy.sqlite'));
  old.exec('CREATE TABLE created_threads(connectionId TEXT,threadId TEXT,metadata TEXT NOT NULL,PRIMARY KEY(connectionId,threadId))');
  const seed=old.prepare('INSERT INTO created_threads VALUES(?,?,?)');
  const standalone={id:'solo',cwd:'/solo',standalone:true,title:'legacy'};
  seed.run('local','solo',JSON.stringify(standalone));
  seed.run('remote','solo',JSON.stringify({...standalone,projectId:'elsewhere'}));
  old.close();
  const store=new Store(files.dir), router=new CodexConnections({localClient:local,desktopStateFile:null,store});
  try {
    const view=router.forConnection(), raw={id:'solo',cwd:'/solo',projectId:null};
    local.threads=[raw]; local.getThread=async()=>({...raw,turns:[]});
    assert.deepEqual(await view.listThreads(),[{...raw,standalone:true}]);
    assert.deepEqual(await view.getThread('solo'),{...raw,turns:[],standalone:true});
    local.threads=[{...raw,projectId:'new-native-project'}];
    assert.deepEqual(await view.listThreads(),local.threads);
    local.threads=[raw]; assert.deepEqual(await view.listThreads(),[raw]);
    assert.equal(store.listCreatedThreads('remote')[0].projectId,'elsewhere');
  } finally {await router.close();store.close();}
});

test('recent accounts for the first native sighting even before the project list can index the chat', async t=>{
  const files=fixture(t), local=stub('local'), store=new Store(files.dir);
  const router=new CodexConnections({localClient:local,desktopStateFile:null,store});
  try {
    const view=router.forConnection(), project=await view.createProject({name:'P',path:'/p'});
    const created=await view.createThread({projectId:project.id});
    const raw={id:created.id,projectId:null,cwd:created.cwd};
    local.listRecentThreads=async()=>({threads:[raw],nextCursor:null});
    assert.equal((await view.listRecentThreads()).threads[0].projectId,project.id);
    local.visibleCreatedThreads=async()=>assert.fail('An indexed thread cannot bypass the native account list');
    assert.deepEqual(await view.listThreads({includedThreadIds:[created.id]}),[]);
  } finally {await router.close();store.close();}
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

test('interrupt stays on the selected WSL or SSH host with colliding IDs and rejects a Windows alias or an unreadable directory',async t=>{
  const files=fixture(t), local=stub('windows'), calls={wsl:[],ssh:[]};
  local.interruptTurn=async()=>assert.fail('routed an interrupt to Windows');
  local.getThread=async id=>{
    if (id==='unreadable') throw new Error('read failed');
    return {id,cwd:String.raw`\\wsl.localhost\Ubuntu\work`};
  };
  const wslId='remote-wsl:Ubuntu', sshId='remote-ssh-discovered:fixture';
  const desktopStateFile=files.write('desktop.json',{'remote-connection-auto-connect-by-host-id':{[wslId]:true,[sshId]:true}});
  const fake=host=>linuxProcess(calls[host],[],request=>{
    if(request.method==='thread/read') return {thread:{id:'shared-id',status:{type:'active'},historyMode:'paginated'}};
    if(request.method==='thread/turns/list') return {data:[{id:host+'-turn',status:'inProgress'}]};
  });
  const wsl=fake('wsl'), ssh=fake('ssh');
  const router=new CodexConnections({localClient:local,platform:'win32',desktopStateFile,spawnProcess:(exe,args)=>{
    if(exe==='wsl.exe')return wsl(exe,args);
    assert.equal(exe,'ssh.exe');
    return ssh('wsl.exe',['--distribution','Ubuntu','--cd','~',args.at(-1).includes('test -S')?'sh':'codex']);
  }});
  t.after(()=>router.close());
  await assert.rejects(router.forConnection().interruptTurn('shared-id','wsl-turn'),{status:409});
  await assert.rejects(router.forConnection().interruptTurn('unreadable','wsl-turn'),{status:503});
  assert.deepEqual(await router.forConnection(wslId).interruptTurn('shared-id','wsl-turn'),{turnId:'wsl-turn'});
  await assert.rejects(router.forConnection(sshId).interruptTurn('shared-id','wsl-turn'),{status:409});
  assert.deepEqual(await router.forConnection(sshId).interruptTurn('shared-id','ssh-turn'),{turnId:'ssh-turn'});
  for (const host of ['wsl','ssh']) assert.deepEqual(calls[host].filter(r=>r.method==='turn/interrupt').map(r=>r.params),
    [{threadId:'shared-id',turnId:host+'-turn'}]);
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

test('failed fork preflight reports offline or stale source before any mutation',async t=>{
  const files=fixture(t), local=stub('windows');
  const router=new CodexConnections({localClient:local,platform:'win32',desktopStateFile:files.write('desktop.json',{})});
  t.after(()=>router.close());
  local.forkThread=async()=>assert.fail('unexpected fork');
  const fork=cwd=>router.forConnection().forkThread('source',{projectId:'p',cwd});
  await assert.rejects(fork('C:\\work'),{status:409});
  local.threads.push({id:'source',projectId:'p',cwd:'C:\\work'});
  await assert.rejects(fork('C:\\other'),{status:409});
  local.listThreads=async()=>{throw new Error('private connection details');};
  await assert.rejects(fork('\\\\wsl.localhost\\Ubuntu\\work'),{status:409});
  await assert.rejects(fork('C:\\work'),e=>e.status===503 && !e.code && !e.message.includes('private'));
});

test('fork stays on the selected SSH or WSL connection and preserves desktop-only project membership before indexing',async t=>{
  t.after(async()=>{await router.close();store.close();});
  const files=fixture(t), local=stub('windows'), store=new Store(files.dir);
  local.forkThread=async()=>assert.fail('unexpected local fork');
  local.threads.push({id:'shared',cwd:String.raw`\\wsl.localhost\Ubuntu\work`});
  const wslId='remote-wsl:Ubuntu',sshId='remote-ssh-discovered:fork-host';
  const desktopStateFile=files.write('desktop.json',{'remote-projects':[wslId,sshId].map(hostId=>({
    hostId,remotePath:'/work',label:'A project',
  }))});
  const calls={wsl:[],ssh:[]};
  let moved=false;
  const processFor=host=>linuxProcess(calls[host],[],req=>{
    const source={id:'shared',name:'Original',cwd:moved ? '/work-other' : '/work/nested',status:{type:'idle'}};
    const copy={...source,id:'fork-'+host,forkedFromId:source.id,threadSource:'codex-proxy'};
    if(req.method==='thread/list') return {data:req.params.archived ? [] : [source]};
    if(req.method==='thread/read') return {thread:req.params.threadId===source.id ? source : copy};
    if(req.method==='thread/fork') return {thread:copy};
  });
  const ssh=processFor('ssh'),wsl=processFor('wsl');
  const router=new CodexConnections({localClient:local,platform:'win32',desktopStateFile,store,spawnProcess:(exe,args)=>{
    if(exe==='wsl.exe')return wsl(exe,args);
    assert.equal(exe,'ssh.exe');
    return ssh('wsl.exe',['--distribution','Ubuntu','--cd','~',args.at(-1).includes('test -S')?'sh':'codex']);
  }});
  await assert.rejects(router.forConnection().forkThread('shared',{projectId:'p'}),{status:409});
  for (const [host,id] of [['ssh',sshId],['wsl',wslId]]) {
    const view=router.forConnection(id);
    const [p]=await view.listProjects();
    const item=await view.forkThread('shared',{projectId:p.id,cwd:'/work/nested'});
    assert.equal(item.id,'fork-'+host);
    assert.equal(item.projectId,p.id);
    assert.equal(item.cwd,'/work/nested');
    const [pending]=store.listCreatedThreads(id);
    assert.equal(pending.id,item.id);
    const matches=await view.listThreads({includeTurnStatus:false,includedThreadIds:[item.id]});
    assert.equal(matches.find(t=>t.id===item.id).projectId,p.id);
    await assert.rejects(view.forkThread('shared',{projectId:p.id,cwd:'/stale'}),{status:409});
    moved=true;
    await assert.rejects(view.forkThread('shared',{projectId:p.id,cwd:'/work-other'}),{status:409});
    moved=false;
    assert.deepEqual(calls[host].filter(r=>r.method==='thread/fork').map(r=>r.params.threadId),['shared']);
  }
});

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
  const state={
    'codex-managed-remote-connections':[{hostId:sshId,displayName:'SSH Lab',sshAlias:'lab'}],
    'remote-projects':[
      {hostId:sshId,remotePath:'/work/project',label:'SSH project'},
      {hostId:deviceId,remotePath:'/work/project',label:'Device project'},
    ],
  };
  const desktopStateFile=files.write('desktop.json',state);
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
    state['codex-managed-remote-connections']=[];
    files.write('desktop.json',state);
    assert.deepEqual(router.listConnections().map(h=>h.id),['local',deviceId]);
    assert.deepEqual(router.registeredProjects(sshId),[]);
    assert.throws(()=>router.forConnection(sshId),/找不到/);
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

test('workbench transport refresh drops a deleted SSH host from both cached lists and refuses the old route',async t=>{
  const files=fixture(t), store=new Store(files.dir), local=stub('local');
  local.listRecentThreads=async()=>({threads:[],nextCursor:null});
  const connectionId='managed-id', key='codex-managed-remote-connections';
  const data={
    [key]:[{hostId:connectionId,source:'codex-managed',hostname:'dev@lab',displayName:'Lab'}],
    'remote-projects':[{hostId:connectionId,remotePath:'/work',label:'Work'}],
  };
  const codex=new CodexConnections({store,localClient:local,desktopStateFile:files.write('desktop.json',data),
    spawnProcess:()=>assert.fail('Unexpected SSH process')});
  const remote=codex.forConnection(connectionId);
  const thread={id:'thread',cwd:'/work',title:'Remote task',updatedAt:20};
  remote.projectCatalog=async()=>({projects:codex.registeredProjects(connectionId),authoritative:true});
  remote.listThreads=async()=>[thread];
  remote.listRecentThreads=async()=>({threads:[thread],nextCursor:null});
  const agent=createSimulatorAgent({codex,store}), peer=createTransportPeer(agent);
  const client=await createTransportBackend(({onMessage})=>({async send(request){onMessage(await peer(request));}}));
  try {
    const {hosts}=await client.projects();
    assert.deepEqual(hosts.map(h=>h.id),['local',connectionId]);
    const [recent]=(await client.recent()).threads;
    assert.equal(recent.connectionId,connectionId);
    const route={connectionId,projectId:hosts[1].projects[0].id,threadId:recent.id};
    assert.equal((await client.threads({connectionId,projectId:route.projectId})).threads[0].id,thread.id);
    data[key]=[];
    files.write('desktop.json',data);
    assert.deepEqual((await client.projects({refresh:true})).hosts.map(h=>h.id),['local']);
    assert.deepEqual(await client.recent({refresh:true}),{threads:[],pending:false,unavailableHosts:[]});
    await assert.rejects(client.content(route),{status:404});
    assert.deepEqual(local.calls,[]);
  } finally {await client.dispose();agent.dispose();await codex.close();store.close();}
});

for (const format of ['SQLite','JSON']) {
  function desktopFixture(files, data) {
    const desktopStateFile=files.write('desktop.json',{});
    const db=format==='SQLite'?new DatabaseSync(join(files.dir,'desktop.sqlite')):null;
    if (db) db.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))');
    const write=()=>{
      if (!db) return files.write('desktop.json',data);
      db.exec('DELETE FROM settings');
      const insert=db.prepare("INSERT INTO settings VALUES('global',?,?)");
      for (const [key,value] of Object.entries(data)) insert.run(key,JSON.stringify(value));
    };
    write();
    return {desktopStateFile,db,write};
  }

  test(format+' removes deleted Desktop SSH hosts despite old projects and auto-connect flags, including after restart', async t=>{
    const files=fixture(t), store=new Store(files.dir);
    const key='codex-managed-remote-connections', wsl='remote-wsl:Ubuntu';
    const manual={hostId:'managed-lab',source:'codex-managed',hostname:'dev@lab',sshPort:2222,displayName:'Lab'};
    const alias={hostId:'remote-ssh-discovered:build',source:'discovered',alias:'build'};
    const data={
      [key]:[manual,alias],
      'remote-projects':[manual.hostId,alias.hostId,wsl].map(hostId=>({hostId,remotePath:'/work',label:'Work'})),
      'remote-connection-auto-connect-by-host-id':{[manual.hostId]:true,[alias.hostId]:true},
    };
    const {desktopStateFile,db,write}=desktopFixture(files,data);
    const start=()=>new CodexConnections({store,desktopStateFile,platform:'win32',localClient:stub('local'),
      spawnProcess:()=>assert.fail('Listing registrations must not open a connection')});
    let router=start();
    try {
      const independent=router.addConnection({name:'独立主机',target:'independent'});
      const check=(...ids)=>assert.deepEqual(new Set(router.listConnections({includeAliases:true}).map(h=>h.id)),
        new Set(['local',wsl,independent.id,...ids]));
      check(manual.hostId,alias.hostId);
      const old=router.forConnection(manual.hostId);
      assert.equal(router.registeredProjects(manual.hostId)[0].name,'Work');
      data[key]=[alias]; write();
      check(alias.hostId);
      assert.deepEqual(router.registeredProjects(manual.hostId),[]);
      assert.throws(()=>router.forConnection(manual.hostId),/找不到/);
      await assert.rejects(old.listProjects(),/移除或改变/);

      data[key]=[]; write();
      check();
      await router.close(); router=start();
      check();
      delete data[key];
      data[db?'electron-account-remote-preference:remote-project-connection-backfill-completed:test':
        'remote-project-connection-backfill-completed']=true;
      write();
      await router.close(); router=start();
      check();
      assert.throws(()=>router.forConnection(alias.hostId),/找不到/);
      data[key]=[{...manual,displayName:'Restored'}]; write();
      check(manual.hostId);
      assert.equal(router.listConnections().find(h=>h.id===manual.hostId).name,'Restored');
      assert.equal(router.registeredProjects(manual.hostId)[0].name,'Work');
    } finally {await router.close();db?.close();store.close();}
  });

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
    const {desktopStateFile,db,write}=desktopFixture(files,data);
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
