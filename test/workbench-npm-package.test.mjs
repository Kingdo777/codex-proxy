import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { tarEntry, tgz } from '../test-support/workbench-tar.mjs';
import { MAX_NPM_PACKAGE_BYTES, parseNpmPackage } from '../src/workbench/npm-package.mjs';
import { createWorkbench } from '../src/workbench/index.mjs';
import { pluginStorage } from '../src/workbench/plugin-storage.mjs';

const manifest={apiVersion:1,id:'npm-demo',name:'测试插件'};
const pkg={name:'@sample/plugin',version:'1.2.3',main:'./dist/main.cjs',codexProxy:manifest,
  dependencies:{'my-client':'1'},bundleDependencies:['my-client']};
const entry="exports.createBackend=()=>require('my-client')";
const files={
  'package.json':JSON.stringify(pkg),'dist/main.cjs':entry,
  'node_modules/my-client/package.json':JSON.stringify({name:'my-client',version:'1.0.0',dependencies:{'@team/core':'2'},
    peerDependencies:{'test-peer':'1'},optionalDependencies:{optional:'1'},devDependencies:{dev:'1'}}),
  'node_modules/my-client/index.js':"module.exports=require('@team/core')",
  'node_modules/my-client/node_modules/@team/core/package.json':'{"name":"@team/core","version":"2.0.0"}',
  'node_modules/my-client/node_modules/@team/core/index.js':"module.exports='loaded nested dependency'",
  'node_modules/test-peer/package.json':'{"name":"test-peer","version":"1.0.0"}',
  'fixtures/binary.dat':Buffer.from([255,0,1,254]),
};

const entries=(contents=files)=>Object.entries(contents).map(([path,data])=>tarEntry('package/'+path,data));
function pax(name,value) {
  const text=' '+name+'='+value+'\n';let len=Buffer.byteLength(text)+1;
  while (len!==Buffer.byteLength(String(len)+text)) len=Buffer.byteLength(String(len)+text);
  return String(len)+text;
}
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'workbench-npm-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:100}));
  return {root,store:pluginStorage(root)};
}

test('standard npm tarballs install CJS, binary files and bundled dependencies together; their saved entry survives restart',async t=>{
  const {root,store}=await fixture(t);
  const bundle=await parseNpmPackage(tgz(entries()));
  assert.deepEqual(bundle.manifest,{...manifest,version:'1.2.3'});
  assert.equal(bundle.entry,'dist/main.cjs');
  await store.install(bundle);
  await store.install(await parseNpmPackage(tgz(entries().reverse())));
  const loaded=await pluginStorage(root).installed(manifest.id);
  assert.equal((await import(pathToFileURL(loaded.entry))).createBackend(),'loaded nested dependency');
  assert.deepEqual(await readFile(join(root,'workbench','npm-plugins',manifest.id,'files','fixtures','binary.dat')),files['fixtures/binary.dat']);
  await assert.rejects(store.install({...bundle,format:'json'}),{status:400});
  assert.equal((await store.installed(manifest.id)).digest,bundle.digest);
});

test('npm PAX, USTAR prefix, UTF-8 and GNU long names preserve bytes and ordinary directories',async t=>{
  const {root,store}=await fixture(t);
  const long='package/目录/'+'many-paths-'.repeat(15)+'utf8.js';
  const gnu='package/bin/'+'long-'.repeat(28)+'helper';
  const bundle=await parseNpmPackage(tgz([...entries(),tarEntry('extended',pax('path',long),'x'),
    tarEntry('placeholder','source'),tarEntry('placeholder',gnu+'\0','L'),tarEntry('short',Buffer.from([1,2]),'0',{executable:true}),
    tarEntry('notes.txt','ok','0',{prefix:'package/notes'}),tarEntry('package/empty/','','5'),
    tarEntry('global',pax('mtime','10'),'g')]));
  const parsed=new Map(bundle.files);
  assert.equal(parsed.get(long.slice(8)).toString(),'source');
  assert.ok(bundle.executables.has(gnu.slice(8)));
  assert.ok(parsed.has('notes/notes.txt'));
  await store.install(bundle);
  assert.deepEqual(await readdir(join(root,'workbench','npm-plugins',manifest.id,'files','empty')),[]);
});

test('missing direct, hoisted peer and transitive runtime dependencies have actionable errors, while absent optional/dev ones are allowed',async()=>{
  for (const name of ['node_modules/my-client/package.json','node_modules/test-peer/package.json','node_modules/my-client/node_modules/@team/core/package.json']) {
    const contents={...files};delete contents[name];
    await assert.rejects(parseNpmPackage(tgz(entries(contents))),e=>e.status===400 && e.message.includes('bundleDependencies'));
  }
  const meta={...pkg};delete meta.main;
  meta.dependencies={optional:'1'};meta.optionalDependencies={optional:'1'};
  meta.peerDependencies={peer:'2'};meta.peerDependenciesMeta={peer:{optional:true}};meta.devDependencies={dev:'latest'};
  const b=await parseNpmPackage(tgz(entries({'package.json':JSON.stringify(meta),'index.js':'export const createBackend=()=>({});'})));
  assert.equal(b.entry,'index.js');
  for(const main of ['../escape.js','./dist/missing.js','fixtures/binary.dat','C:\\script.js']) {
    await assert.rejects(parseNpmPackage(tgz(entries({...files,'package.json':JSON.stringify({...pkg,main})}))),{status:400});
  }
});

test('untrusted archives reject unsafe paths, links, conflicting entries, malformed hashes and oversized structures',async()=>{
  for (const path of ['../escape','package/../outside','package/dir\\file','package/C:x','package/file:stream','package/AUX.txt','package/COM¹',
    'package/move.','/abs','package/x//y','package/dir/../../outside']) {
    await assert.rejects(parseNpmPackage(tgz([...entries(),tarEntry(path,'x')])),{status:400},path);
  }
  for (const extra of [
    [tarEntry('package/ref','','2',{link:'../../data'})],[tarEntry('package/ref','','1',{link:'package/dist/main.cjs'})],
    [tarEntry('package/fifo','','6')],[tarEntry('package/ref','x','0',{link:'untrusted'})],
    [tarEntry('package.json','x','0',{prefix:'other'})],[tarEntry('package/DIST/new.js','x')],
    [tarEntry('package/taken','x'),tarEntry('package/taken/child','y')],
    [tarEntry('pax',pax('path','../outside'),'x'),tarEntry('package/safe','x')],
    [tarEntry('pax',pax('GNU.sparse.map','0,128'),'x'),tarEntry('package/safe','x')],
    [tarEntry('pax','100 path=package/test\n','x')],[tarEntry('pax',pax('path','package/safe'),'x')],
    [tarEntry('gnu','../../bad\0','L'),tarEntry('package/safe','x')],
  ]) await assert.rejects(parseNpmPackage(tgz([...entries(),...extra])),{status:400});
  const bad=tarEntry('package/other','contents');
  bad[0]^=1;
  await assert.rejects(parseNpmPackage(tgz([bad])),{status:400});
  await assert.rejects(parseNpmPackage(tgz([tarEntry('package/huge','','0',{size:128*1024*1024+1})])),{status:413});
  await assert.rejects(parseNpmPackage(tgz(Array(8193).fill(tarEntry('package/','','5')))),{status:413});
  const huge=Buffer.alloc(MAX_NPM_PACKAGE_BYTES+1);huge[0]=31;huge[1]=139;
  await assert.rejects(parseNpmPackage(huge),{status:413});
  await assert.rejects(parseNpmPackage(Buffer.from([31,139,0,0])),{status:400});
});

test('a modified persistent entry cannot resolve outside the package or through a junction',async t=>{
  const {root,store}=await fixture(t);
  await store.install(await parseNpmPackage(tgz(entries())));
  const dir=join(root,'workbench','npm-plugins',manifest.id), record=join(dir,'manifest.json');
  const meta=JSON.parse(await readFile(record));
  const outside=join(root,'outside');await mkdir(outside);await writeFile(join(outside,'external.cjs'),'');
  await symlink(outside,join(dir,'files','jump'),process.platform==='win32'?'junction':'dir');
  for(const entry of ['jump/external.cjs','../outside.cjs','D:/outside.js']) {
    await writeFile(record,JSON.stringify({...meta,entry}));await assert.rejects(store.installed(manifest.id),{status:503});
  }
});

async function previousInstallation(dataDir,manifest,files,record){
  const dir=join(dataDir,'workbench','plugins',manifest.id);
  for (const [name,body] of files){
    const target=join(dir,'files',name);
    await mkdir(dirname(target),{recursive:true});
    await writeFile(target,body);
  }
  await writeFile(join(dir,'manifest.json'),JSON.stringify({...manifest,...record}));
  await writeFile(join(dataDir,'workbench','selection.json'),JSON.stringify({id:manifest.id,source:'installed'}));
  return dir;
}

const methods="export const createBackend=()=>({projects:()=>'npm',threads(){},content(){},send:()=>'sent',read(){}});";
const identity={...manifest,version:'1.0.0'};
const rootMetadata=JSON.stringify({name:'fixture',version:identity.version,codexProxy:manifest,main:'index.mjs'});

test('retired JSON selections fall back to the built-in simulator and same-ID npm installs require fresh selection and routing',async t=>{
  for (const entryRecord of [{},{entry:'index.mjs'}]){
    const {root}=await fixture(t);
    const snapshot=[['index.mjs',"throw new Error('obsolete module was loaded');"],['package.json',rootMetadata]];
    const digest=createHash('sha256').update(JSON.stringify([identity,snapshot])).digest('hex');
    const path=await previousInstallation(root,identity,snapshot,{...entryRecord,digest});
    const configPath=join(root,'config.json'), shadow=join(root,'backends','simulator');
    await mkdir(shadow,{recursive:true});await writeFile(join(shadow,'index.mjs'),"throw Error('shadow simulator must not load');");
    await writeFile(configPath,'{"backend":"simulator"}');
    const options={dataDir:root,configPath,sendSimulatorCommand:async()=>'builtin'};
    const manager=createWorkbench(options);
    const incoming=tgz(entries({'package.json':rootMetadata,'index.mjs':methods}));
    assert.deepEqual((await manager.listBackends()).backends.map(b=>[b.id,b.source]),[['simulator','builtin']]);
    assert.equal((await manager.listBackends()).active,'simulator');
    assert.equal(await manager('projects',{}),'builtin');
    await assert.rejects(manager('send',{},identity.id),{status:412});
    await assert.rejects(manager.installBackend(Buffer.from(JSON.stringify({manifest:identity,files:Object.fromEntries(snapshot)}))),{status:400});
    assert.equal((await manager.installBackend(incoming)).active,'simulator');
    const cold=createWorkbench(options);
    assert.equal((await cold.listBackends()).active,'simulator');
    assert.equal(await cold('projects',{}),'builtin');
    await cold.selectBackend(identity.id,'simulator');
    await assert.rejects(cold('send',{},identity.id),{status:412});
    let tag;assert.equal(await cold('projects',{},undefined,value=>{tag=value;}),'npm');
    assert.ok(tag.startsWith(identity.id+'@'));
    assert.equal(await cold('send',{},tag),'sent');
    const enabled=createWorkbench(options);
    assert.equal((await enabled.listBackends()).active,identity.id);
    assert.equal(await enabled('projects',{},tag),'npm');
    assert.equal(await readFile(join(path,'files','index.mjs'),'utf8'),snapshot[0][1],'the retired files must remain untouched');
  }
});

test('genuine unmarked npm selections keep working for index.mjs and other entry paths',async t=>{
  for (const name of ['index.mjs','deep/main.mjs']) {
    const {root}=await fixture(t);
    const pkg={name:'genuine',version:identity.version,main:'./'+name,codexProxy:manifest};
    const b=await parseNpmPackage(tgz(entries({'package.json':JSON.stringify(pkg),[name]:methods})));
    await previousInstallation(root,b.manifest,b.files,{entry:b.entry,digest:b.digest});
    const manager=createWorkbench({dataDir:root});
    assert.equal((await manager.listBackends()).active,identity.id);
    assert.equal(await manager('projects',{},identity.id),'npm');
    const alternate=await parseNpmPackage(tgz(entries({'package.json':JSON.stringify(pkg),[name]:methods+'\n'})));
    await assert.rejects(pluginStorage(root).install(alternate),{status:409});
  }
});

test('a lost tar mode field can be recovered by uploading the exact npm archive without trusting a mismatched digest',async t=>{
  const {root}=await fixture(t);
  const archive=tgz([...entries({'package.json':rootMetadata,'index.mjs':methods}),tarEntry('package/opaque.bin','data','0',{executable:true})]);
  const b=await parseNpmPackage(archive);
  await previousInstallation(root,b.manifest,b.files,{entry:b.entry,digest:b.digest});
  const manager=createWorkbench({dataDir:root});
  assert.equal((await manager.listBackends()).active,null);
  await assert.rejects(manager('projects',{}),{status:503});
  assert.equal((await manager.installBackend(archive)).active,identity.id);
  assert.equal(await createWorkbench({dataDir:root})('projects',{},identity.id),'npm');
});
