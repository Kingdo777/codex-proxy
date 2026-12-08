import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { CodexConnections } from '../src/connections.mjs';
import { Store } from '../src/store.mjs';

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
    calls, projects:[], threads:[],
    async listProjects() { return this.projects; },
    async listThreads() { return [...this.threads]; },
    async getThread(id) { return {id,cwd:this.threads.find(t=>t.id===id)?.cwd || '/tmp'}; },
    async listModels() { return [{ id:label }]; },
    async createProject(params) { calls.push(['project',params]); return params; },
    async createThread(params) { calls.push(['thread',params]); return {id:'overlapping-id',...params,title:'New'}; },
    async sendTurn(...params) { calls.push(['send',...params]); return label; },
    async steerTurn(...params) { calls.push(['steer',...params]); return label; },
    close() { calls.push(['close']); },
  };
}

test('configured servers use isolated clients, tokens and persisted empty thread histories', async t=>{
  const files=fixture(t), local=stub('local'), dev=stub('remote');
  const configFile=files.write('hosts.json',{connections:[{id:'dev',name:'研发',url:'wss://host.invalid/rpc',tokenFile:'remote-token'}]});
  const store=new Store(files.dir);
  const options={localClient:local,platform:'linux',configFile,store,createClient:args=>{
    assert.deepEqual(args,{endpoint:'wss://host.invalid/rpc',tokenFile:join(files.dir,'remote-token')});
    return dev;
  }};
  const connections=new CodexConnections(options);
  try {
    assert.deepEqual(connections.listConnections(),[{id:'local',name:'本机 Codex'},{id:'dev',name:'研发'}]);
    assert.throws(()=>connections.forConnection('missing'),/找不到/);
    const client=connections.forConnection('dev');
    assert.equal(connections.forConnection('dev'),client);
    await client.createProject({name:'Project',path:'/opt/remote'});
    await client.createThread({cwd:'/opt/remote',projectId:'p'});
    await connections.forConnection().createThread({cwd:'/opt/local'});
    assert.deepEqual(await client.listModels(),[{id:'remote'}]);
    assert.equal(await client.sendTurn('overlapping-id','prompt'), 'remote');
    assert.equal(await client.steerTurn('overlapping-id','update'), 'remote');
    assert.deepEqual(dev.calls.map(call=>call[0]),['project','thread','send','steer']);
    assert.deepEqual(local.calls.map(call=>call[0]),['thread']);
    const reopened=new CodexConnections(options);
    assert.equal((await reopened.forConnection('dev').listThreads())[0].cwd,'/opt/remote');
    assert.equal((await reopened.forConnection('local').listThreads())[0].cwd,'/opt/local');
    dev.threads.push({id:'overlapping-id',title:'Native',cwd:'/opt/remote'});
    assert.deepEqual(await client.listThreads(),dev.threads);
    assert.equal(store.listCreatedThreads('dev').length,0);
    assert.equal(store.listCreatedThreads('local').length,1);
    await reopened.close();
  } finally { await connections.close(); store.close(); }
});

test('invalid endpoints and duplicate ids fail without reflecting URL credentials', t=>{
  const files=fixture(t), row={id:'demo',name:'Demo',url:'ws://127.0.0.1:4500'};
  for (const connections of [[{...row,id:'local'}],[row,row],[{...row,url:'file:///tmp/test'}],[{...row,url:'wss://user:must-stay-private@example.invalid'}]]) {
    const file=files.write('hosts.json',{connections});
    assert.throws(()=>new CodexConnections({platform:'linux',configFile:file}),e=>/远程连接/.test(e.message)&&!e.message.includes('must-stay-private'));
  }
  const options=[];
  const router=new CodexConnections({platform:'linux',configFile:files.write('hosts.json',{connections:[row]}),createClient:params=>{options.push(params);return stub('dev');}});
  assert.equal(options[0].tokenFile,null);
  return router.close();
});

test('steer waits for the original turn when a restored Windows conversation needs a first path check', async t=>{
  const files=fixture(t), local=stub('local');
  let inspected, finish;
  local.getThread=()=>new Promise(resolve=>{inspected=()=>resolve({id:'t',cwd:'C:/work'});});
  local.hasActiveTurn=()=>Boolean(finish);
  local.sendTurn=()=>new Promise(resolve=>{finish=resolve;local.calls.push('started');});
  local.steerTurn=async()=>{assert.ok(finish);local.calls.push('steered');};
  const router=new CodexConnections({localClient:local,platform:'win32',configFile:null,desktopStateFile:files.write('desktop.json',{})});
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
function linuxProcess(requests) {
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
        if (req.method==='project/list' || req.method==='thread/list') result={data:[],nextCursor:null};
        if (req.method==='permissionProfile/list') result={data:[{id:':danger-full-access',allowed:true}]};
        if (req.method==='thread/start') result={sandbox:{type:'dangerFullAccess'},approvalPolicy:'never',
          thread:{id:'remote-thread',cwd:req.params.cwd,status:{type:'idle'},updatedAt:1}};
        queueMicrotask(()=>child.stdout.write(JSON.stringify({id:req.id,result})+'\n'));
      }
      done();
    }});
    return child;
  };
}

test('Desktop WSL projects and UNC paths enter the distribution without passing Windows IDs or paths', async t=>{
  const files=fixture(t), local=stub('windows'), requests=[];
  const path=String.raw`\\wsl.localhost\ubuntu\home\dev\work`;
  local.projects=[{id:'only-windows',name:'Imported',roots:[path]},{id:'mixed',name:'Mixed',roots:['C:/local',String.raw`\\wsl$\Ubuntu\work`]}];
  local.threads=[{id:'old-win',cwd:path}];
  const desktopStateFile=files.write('desktop.json',{'remote-projects':[{hostId:'remote-wsl:Ubuntu',remotePath:'/home/dev/registered',label:'Registered'}]});
  const router=new CodexConnections({localClient:local,configFile:null,desktopStateFile,platform:'win32',spawnProcess:linuxProcess(requests)});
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
    assert.deepEqual(projects.map(p=>p.roots[0]).sort(),['/home/dev/registered','/home/dev/work','/work']);
    const alias=projects.find(p=>p.name==='Imported');
    const thread=await wsl.createThread({projectId:alias.id,cwd:alias.roots[0]});
    assert.equal(thread.id,'remote-thread');
    const started=requests.find(r=>r.method==='thread/start');
    assert.equal(started.params.cwd,'/home/dev/work');
    assert.equal(started.params.permissions,':danger-full-access');
    assert.ok(!started.params.projectId);
    assert.equal(local.calls.length,0);
  } finally { await router.close(); }
});
