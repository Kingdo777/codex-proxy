import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkbench } from '../src/workbench/index.mjs';
import { createTransportPeer } from '../src/workbench/transport.mjs';
import { tgz, tarEntry } from '../test-support/workbench-tar.mjs';

const manifest = {apiVersion:2,id:'example',name:'测试后端',version:'1.2.3-beta.1+build'};
const moduleSource = `import {getPeer} from './lib/value.mjs';
export function createBackend({onMessage}) {
  const peer = getPeer();
  return {async send(message) { onMessage(await peer(message)); }};
}`;
const files = {'index.mjs':moduleSource,'lib/value.mjs':'export const getPeer = () => globalThis.transportTest.peer;'};
const configuredRelay = `export function createBackend({onMessage}) {
  return {async send(message) { onMessage(await globalThis.transportTest.configuredPeer(message)); }};
}`;
function bytes({version,...codexProxy} = manifest, contents = files) {
  const pkg = {name:'test-backend', version, main:'index.mjs', codexProxy};
  return tgz(Object.entries({'package.json':JSON.stringify(pkg), ...contents})
    .map(([path, source]) => tarEntry('package/' + path, source)));
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'workbench-plugins-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:50}));
  const dataDir = join(dir,'user-data'), configPath = join(dir,'deployment','config.json');
  await mkdir(join(dir,'deployment'),{recursive:true});
  await writeFile(configPath,JSON.stringify({backend:'simulator'}));
  globalThis.transportTest={peer:createTransportPeer(async()=>'installed backend')};
  t.after(()=>{delete globalThis.transportTest;});
  const options = {dataDir,configPath,sendSimulatorCommand:async()=>'simulator'};
  return {dir,dataDir,configPath,options,manager:createWorkbench(options)};
}

test('the plugin manager requires a valid npm manifest and never installs the retired text package format',async t=>{
  const {manager} = await fixture(t);
  for (const invalid of [{id:'con'}, {id:'a/b'}, {id:'A'}, {apiVersion:1}, {apiVersion:3}, {name:'x\ny'}, {version:'latest'}]) {
    await assert.rejects(manager.installBackend(bytes({...manifest,...invalid})),{status:400});
  }
  await assert.rejects(manager.installBackend(Buffer.from(JSON.stringify({manifest,files}))),{status:400});
  assert.deepEqual((await manager.listBackends()).backends.map(b=>b.id),['simulator']);
});

test('install is inert, idempotent and persistent outside the app; selected versions survive a new runtime',async t=>{
  const {dir,manager,options,dataDir}=await fixture(t);
  const marker=join(dir,'loaded.txt');
  const withMarker={...files,'index.mjs':"import {writeFileSync} from 'node:fs';\nwriteFileSync("+JSON.stringify(marker)+",'loaded');\n"+moduleSource};
  const ordinary = {id:'simulator',label:'聊天模拟器',source:'builtin'};
  assert.deepEqual(await manager.listBackends(),{active:'simulator',backends:[ordinary]});
  const result = await manager.installBackend(bytes(manifest,withMarker));
  assert.deepEqual(result,{active:'simulator',backends:[{id:manifest.id,label:manifest.name,version:manifest.version,source:'installed'},ordinary],installed:'example'});
  assert.deepEqual(await manager.installBackend(bytes(manifest,withMarker)),result);
  await assert.rejects(readFile(marker),{code:'ENOENT'});
  assert.equal(await manager('projects',{}),'simulator');
  await assert.rejects(manager.installBackend(bytes({...manifest,version:'2.0.0'},withMarker)),{status:409});
  await assert.rejects(manager.installBackend(bytes({...manifest,id:'simulator'})),{status:409});
  const selecting=await manager.selectBackend('example');
  assert.equal(selecting.active,'example');
  assert.equal(await readFile(marker,'utf8'),'loaded');
  assert.equal(await manager('projects',{},manager.backendId),'installed backend');
  await assert.rejects(manager('send',{},'simulator'),{status:412});
  assert.equal(await manager('skills',{connectionId:'local',projectId:'p',threadId:'t'},manager.backendId),'installed backend');
  const otherConfig=join(dir,'updated-app','config.json');
  await mkdir(join(dir,'updated-app'));await writeFile(otherConfig,'{"backend":"simulator"}');
  const restarted=createWorkbench({...options,configPath:otherConfig});
  assert.equal(await restarted('projects',{},manager.backendId),'installed backend');
  assert.equal((await restarted.selectBackend('simulator')).active,'simulator');
  assert.equal(await restarted('projects',{}),'simulator');
  assert.deepEqual(JSON.parse(await readFile(join(dataDir,'workbench','selection.json'),'utf8')),{id:'simulator',source:'builtin'});
  assert.deepEqual(await readdir(join(dataDir,'workbench','transport-plugins')),['example']);
});

test('invalid plugin initialization preserves the previous selection, deployment configuration and running calls',async t=>{
  const {dir,manager,options,dataDir,configPath}=await fixture(t);
  const deploy=join(dir,'deployment','backends','legacy');
  await mkdir(deploy,{recursive:true});
  await writeFile(join(deploy,'index.mjs'),configuredRelay);
  await writeFile(configPath,'{"backend":"legacy"}');
  assert.equal((await manager.listBackends()).active,'legacy');
  await assert.rejects(manager.installBackend(bytes({...manifest,id:'legacy'})),{status:409});
  assert.equal((await manager.selectBackend('legacy')).active,'legacy');
  await manager.installBackend(bytes({...manifest,id:'bad'},{'index.mjs':"throw Error('synthetic private error');"}));
  await assert.rejects(manager.selectBackend('bad'),e=>e.status===503 && !e.message.includes('synthetic'));
  assert.deepEqual(JSON.parse(await readFile(join(dataDir,'workbench','selection.json'),'utf8')),{id:'legacy',source:'configured'});
  await manager.installBackend(bytes({...manifest,id:'partial'},{'index.mjs':'export const createBackend=()=>({projects(){}});'}));
  await assert.rejects(manager.selectBackend('partial'),{status:503});
  await assert.rejects(manager.selectBackend('missing'),{status:404});
  const gate=Promise.withResolvers(), started=Promise.withResolvers(), callbacks=[];
  globalThis.transportTest.configuredPeer=createTransportPeer(()=>{started.resolve();return gate.promise;});
  const concurrent=createWorkbench(options);
  const pending=concurrent('projects',{},'legacy',id=>callbacks.push(id));
  await started.promise;
  await concurrent.installBackend(bytes());
  await concurrent.selectBackend('example');
  assert.equal(await concurrent('projects',{},concurrent.backendId,id=>callbacks.push(id)),'installed backend');
  gate.resolve('old response');
  assert.equal(await pending,'old response');
  assert.match(concurrent.backendId,/^example@[0-9a-f]{64}$/);
  assert.deepEqual(callbacks,['legacy',concurrent.backendId]);
});

test('concurrent installs and selections are atomic, and staged storage cannot be redirected through a junction',async t=>{
  const {manager,dir}=await fixture(t);
  const installs=await Promise.allSettled([manager.installBackend(bytes()),manager.installBackend(bytes({...manifest,version:'2.0.0'}))]);
  assert.equal(installs[0].status,'fulfilled');
  assert.equal(installs[1].reason.status,409);
  const selects=await Promise.all([manager.selectBackend('example'),manager.selectBackend('simulator')]);
  assert.deepEqual(selects.map(s=>s.active),['example','simulator']);
  assert.equal((await manager.listBackends()).active,'simulator');
  const secondData=join(dir,'isolated-data'),outside=join(dir,'outside');
  await mkdir(secondData);await mkdir(outside);
  await symlink(outside,join(secondData,'workbench'),process.platform==='win32'?'junction':'dir');
  const second=createWorkbench({dataDir:secondData});
  await assert.rejects(second.installBackend(bytes()),{status:503});
  assert.deepEqual(await readdir(outside),[]);
});

test('a switched backend releases resources after its in-flight call, and the active instance closes once on shutdown',async t=>{
  const {options} = await fixture(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers(), disposed = Promise.withResolvers();
  let closed = 0;
  const manager = createWorkbench(options);
  globalThis.transportTest.peer=createTransportPeer(()=>{started.resolve();return finish.promise;});
  globalThis.transportTest.disposed=()=>{closed++;disposed.resolve();};
  const source = `export function createBackend({onMessage}) {
    return {async send(message) { onMessage(await globalThis.transportTest.peer(message)); },
      dispose:globalThis.transportTest.disposed};
  }`;
  await manager.installBackend(bytes({...manifest,id:'pooled'},{'index.mjs':source}));
  await manager.selectBackend('pooled');
  const previous = manager('projects',{},manager.backendId);
  await started.promise;
  await manager.selectBackend('simulator');
  assert.equal(closed,0);
  finish.resolve({hosts:[]});
  assert.deepEqual(await previous,{hosts:[]});
  await disposed.promise;
  assert.equal(closed,1);
  await manager.selectBackend('pooled');
  await manager.selectBackend('pooled');
  await Promise.all([manager.close(),manager.close()]);
  assert.equal(closed,2);
  await assert.rejects(manager('projects',{}),{status:503});
});

test('installing a package cannot activate it through an old config that refers to a missing deployment',async t=>{
  const {manager,configPath}=await fixture(t);
  await writeFile(configPath,'{"backend":"example"}');
  const result = await manager.installBackend(bytes());
  assert.equal(result.active,null);
  await assert.rejects(manager('projects',{}),{status:503});
  assert.equal((await manager.selectBackend('example',null)).active,'example');
  assert.equal(await manager('projects',{}),'installed backend');
});

test('shutdown releases pending requests on both the old and current relay', {timeout:3000}, async t=>{
  const {manager}=await fixture(t);
  const started=Promise.withResolvers(), otherStarted=Promise.withResolvers();
  for (const [id,signal] of [['first',started],['second',otherStarted]]) {
    globalThis.transportTest[id]=signal.resolve;
    const source=`export const createBackend=()=>({send(){globalThis.transportTest.${id}();}});`;
    await manager.installBackend(bytes({...manifest,id},{'index.mjs':source}));
  }
  await manager.selectBackend('first');
  const oldRead=assert.rejects(manager('projects',{}),{status:503});
  await started.promise;
  await manager.selectBackend('second');
  const write=assert.rejects(manager('send',{connectionId:'host',projectId:'p',threadId:'t',text:'继续',requestId:'r'}),
    {status:409,code:'outcome_unknown'});
  await otherStarted.promise;
  await Promise.all([manager.close(),oldRead,write]);
});

test('a tab switching with a stale selection cannot replace the winner of a concurrent switch',async t=>{
  const {options,dataDir}=await fixture(t);
  const starting=Promise.withResolvers(), finish=Promise.withResolvers();
  const manager=createWorkbench(options);
  globalThis.transportTest.start=()=>{starting.resolve();return finish.promise;};
  const initializing=moduleSource.replace('function createBackend({onMessage}) {',
    'async function createBackend({onMessage}) { await globalThis.transportTest.start();');
  await manager.installBackend(bytes(manifest,{...files,'index.mjs':initializing}));
  const {active}=await manager.listBackends();
  const first=manager.selectBackend('example',active);
  await starting.promise;
  const second=manager.selectBackend('simulator',active);
  finish.resolve();
  const [winner,stale]=await Promise.allSettled([first,second]);
  assert.equal(winner.value.active,'example');
  assert.equal(stale.reason.status,412);
  assert.equal((await manager.listBackends()).active,'example');
  assert.equal(JSON.parse(await readFile(join(dataDir,'workbench','selection.json'),'utf8')).id,'example');
  assert.equal((await manager.selectBackend('simulator','example')).active,'simulator');
});

test('a damaged installed entry or selection still lets the administrator recover to the simulator',async t=>{
  const {manager,options,dataDir,configPath}=await fixture(t);
  const path=join(dataDir,'workbench');
  await manager.installBackend(bytes());
  await manager.selectBackend('example');
  await rm(join(path,'transport-plugins','example','files','index.mjs'));
  assert.equal((await manager.listBackends()).active,'example','the existing in-memory backend still serves this process');
  assert.equal(await manager('projects',{}),'installed backend');
  const restarted=createWorkbench(options);
  assert.equal((await restarted.listBackends()).active,null);
  await assert.rejects(restarted('projects',{}),{status:503});
  await writeFile(join(path,'selection.json'),'{');
  assert.deepEqual(await restarted.listBackends(),{active:null,backends:[{id:'simulator',label:'聊天模拟器',source:'builtin'}]});
  await restarted.selectBackend('simulator');
  assert.equal(await restarted('projects',{}),'simulator');
  assert.deepEqual(JSON.parse(await readFile(join(path,'selection.json'),'utf8')),{id:'simulator',source:'builtin'});
  await writeFile(configPath,'{"backend":"elsewhere"}');
  assert.equal((await restarted.listBackends()).active,'simulator');
  const legacy=createWorkbench({...options,dataDir:join(dataDir,'elsewhere')});
  await writeFile(configPath,'{"backend":"simulator"}');
  assert.equal(await legacy('projects',{}),'simulator');
  await writeFile(configPath,'{"backend":"moved"}');
  assert.equal((await legacy.listBackends()).active,'simulator','the loaded backend is independent of configuration edits');
});

test('legacy deployments beside the selection file and installed packages keep separate directories',async t=>{
  const {dataDir,options}=await fixture(t);
  const configPath=join(dataDir,'workbench','config.json'), deploy=join(dataDir,'workbench','backends','legacy');
  await mkdir(deploy,{recursive:true});
  globalThis.transportTest.configuredPeer=createTransportPeer(()=>true);
  await writeFile(join(deploy,'index.mjs'),configuredRelay);
  await writeFile(configPath,'{"backend":"legacy"}');
  const manager=createWorkbench({...options,configPath});
  const result=await manager.installBackend(bytes());
  assert.equal(result.active,'legacy');
  assert.equal(await manager('projects',{}),true);
  assert.deepEqual(await manager.installBackend(bytes()),result);
  assert.deepEqual((await manager.selectBackend('example')).backends.map(b=>[b.id,b.source]),[
    ['example','installed'],['legacy','configured'],['simulator','builtin'],
  ]);
  assert.equal(await manager('projects',{}),'installed backend');
});
