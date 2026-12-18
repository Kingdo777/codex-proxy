import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { tarEntry, tgz } from '../test-support/workbench-tar.mjs';
import { MAX_NPM_PACKAGE_BYTES, parseNpmPackage } from '../src/workbench/npm-package.mjs';
import { createWorkbench } from '../src/workbench/index.mjs';
import { pluginStorage } from '../src/workbench/plugin-storage.mjs';

const manifest={apiVersion:2,id:'npm-demo',name:'测试插件'};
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
  assert.deepEqual(await readFile(join(root,'workbench','transport-plugins',manifest.id,'files','fixtures','binary.dat')),files['fixtures/binary.dat']);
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
  assert.deepEqual(await readdir(join(root,'workbench','transport-plugins',manifest.id,'files','empty')),[]);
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
  await assert.rejects(parseNpmPackage(Buffer.from([31,139,0,0])),{status:400});
});

test('npm upload accepts exactly 128 MiB and rejects one extra byte',async()=>{
  const limit=128*1024*1024;
  assert.equal(MAX_NPM_PACKAGE_BYTES,limit);
  // Gzip permits trailing zero padding, so the same valid package tests both sizes.
  const archive=Buffer.alloc(limit+1);
  tgz(entries()).copy(archive);
  assert.equal((await parseNpmPackage(archive.subarray(0,limit))).manifest.id,manifest.id);
  await assert.rejects(parseNpmPackage(archive),{status:413});
});

test('a modified persistent entry cannot resolve outside the package or through a junction',async t=>{
  const {root,store}=await fixture(t);
  await store.install(await parseNpmPackage(tgz(entries())));
  const dir=join(root,'workbench','transport-plugins',manifest.id), record=join(dir,'manifest.json');
  const meta=JSON.parse(await readFile(record));
  const outside=join(root,'outside');await mkdir(outside);await writeFile(join(outside,'external.cjs'),'');
  await symlink(outside,join(dir,'files','jump'),process.platform==='win32'?'junction':'dir');
  for(const entry of ['jump/external.cjs','../outside.cjs','D:/outside.js']) {
    await writeFile(record,JSON.stringify({...meta,entry}));await assert.rejects(store.installed(manifest.id),{status:503});
  }
});

test('existing v1 installations are never imported and a v2 package can reuse their ID',async t=>{
  for (const base of ['plugins','npm-plugins']) {
    const {root,store}=await fixture(t);
    const id=manifest.id, old=join(root,'workbench',base,id), digest='a'.repeat(64);
    await mkdir(join(old,'files'),{recursive:true});
    const source="throw Error('old module loaded');";
    await writeFile(join(old,'files','index.mjs'),source);
    const saved={...manifest,apiVersion:1,version:'1.0.0',digest,entry:'index.mjs'};
    await writeFile(join(old,'manifest.json'),JSON.stringify(saved));
    const selection={id,source:'installed',...(base==='npm-plugins' && {format:'npm',digest})};
    await writeFile(join(root,'workbench','selection.json'),JSON.stringify(selection));
    const options={dataDir:root,sendSimulatorCommand:()=>'builtin'};
    const manager=createWorkbench(options);
    assert.equal((await manager.listBackends()).active,null);
    assert.deepEqual(await store.list(),[]);
    await assert.rejects(manager('projects',{}),{status:503});
    await manager.installBackend(tgz(entries()));
    assert.equal((await createWorkbench(options).listBackends()).active,null);
    assert.equal((await manager.selectBackend('simulator')).active,'simulator');
    assert.equal(await manager('projects',{}),'builtin');
    assert.match((await store.installed(id)).identity,new RegExp('^'+id+'@[a-f0-9]{64}$'));
    assert.equal(await readFile(join(old,'files','index.mjs'),'utf8'),source);
    const oldArchive=tgz(entries({...files,'package.json':JSON.stringify({...pkg,codexProxy:{...manifest,apiVersion:1}})}));
    await assert.rejects(manager.installBackend(oldArchive),e=>e.status===400 && /apiVersion.*2/.test(e.message));
  }
});
