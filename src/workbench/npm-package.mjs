import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { backendError, parseManifest, validPluginPath } from './plugin-package.mjs';

export const MAX_NPM_PACKAGE_BYTES = 32 * 1024 * 1024;
const maxTarBytes = 128 * 1024 * 1024, maxEntries = 8192, maxMetadata = 1024 * 1024;
const unzip = promisify(gunzip);
const invalid = message => backendError(400,message || 'npm 插件的 tar 结构无效。');
const tooLarge = () => backendError(413,'npm 插件超过大小或条目数限制。');
const zeroBlock = Buffer.alloc(512);
const decoder = new TextDecoder('utf-8',{fatal:true});

function utf8(bytes) {
  try { return decoder.decode(bytes); } catch { throw invalid('npm 插件包含无效的 UTF-8 名称或元数据。'); }
}

function field(bytes) {
  const end = bytes.indexOf(0);
  return utf8(end<0 ? bytes : bytes.subarray(0,end));
}

function octal(bytes) {
  const value = bytes.toString('latin1').replace(/^[ \0]+|[ \0]+$/g,'');
  if (!/^[0-7]+$/.test(value)) throw invalid();
  return parseInt(value,8);
}

// Standard PAX records count bytes including the length, space, and newline.
function attributes(data) {
  const result = new Map();
  for (let i=0; i<data.length;) {
    const space = data.indexOf(32,i);
    if (space<0 || space-i>8) throw invalid();
    const digits = data.toString('latin1',i,space);
    if (!/^[1-9]\d*$/.test(digits)) throw invalid();
    const end = i + Number(digits), equals = data.indexOf(61,space+1);
    if (end>data.length || equals<=space+1 || equals>=end-1 || data[end-1]!==10) throw invalid();
    const name = utf8(data.subarray(space+1,equals));
    if (name==='linkpath' || name.startsWith('GNU.sparse') || name==='SCHILY.filetype' || name==='SCHILY.realsize') {
      throw invalid('npm 插件不支持链接或稀疏文件。');
    }
    if (name==='path' || name==='size') {
      if (result.has(name)) throw invalid();
      result.set(name,utf8(data.subarray(equals+1,end-1)));
    }
    i=end;
  }
  return result;
}

function archiveFiles(tar) {
  const paths = new Map(), files = new Map(), directories = new Set(), executables = new Set();
  let pendingPath, pendingSize, pending = false, entries = 0;
  for (let cursor=0; cursor+512<=tar.length;) {
    const head=tar.subarray(cursor,cursor+512);
    cursor+=512;
    if (head.equals(zeroBlock)) {
      if (pending || cursor+512>tar.length || tar.length%512 || tar.subarray(cursor).some(byte=>byte!==0)) throw invalid();
      return {files,directories,executables};
    }
    if (++entries>maxEntries) throw tooLarge();
    let sum=0;
    for(let i=0;i<512;i++) sum+=i>=148 && i<156 ? 32 : head[i];
    if (octal(head.subarray(148,156))!==sum) throw invalid('npm 插件 tar 头校验失败。');
    const type=String.fromCharCode(head[156]), extension=type==='x' || type==='g' || type==='L';
    if (!extension && !['0','\0','5'].includes(type)) throw invalid('npm 插件仅允许普通文件和目录，不支持链接或特殊文件。');
    const size=(!extension && pendingSize!==undefined) ? pendingSize : octal(head.subarray(124,136));
    if (size>maxTarBytes || (extension && size>maxMetadata)) throw tooLarge();
    const end=cursor+size;
    if (end>tar.length) throw invalid();
    const body=tar.subarray(cursor,end);
    cursor+=Math.ceil(size/512)*512;
    if (extension) {
      if (type==='L') {
        pendingPath=field(body); pending=true; continue;
      }
      const attrs=attributes(body);
      if (type==='g') { if (attrs.size) throw invalid(); continue; }
      pending=true;
      if (attrs.has('path')) pendingPath=attrs.get('path');
      if (attrs.has('size')) {
        const value=attrs.get('size');
        if (!/^\d{1,12}$/.test(value)) throw invalid();
        pendingSize=Number(value);
      }
      continue;
    }
    if (head[157]!==0) throw invalid('npm 插件不接受链接目标。');
    let name=pendingPath;
    if (name===undefined) {
      const prefix=head.toString('latin1',257,263)==='ustar\0' ? field(head.subarray(345,500)) : '';
      name=(prefix?prefix+'/':'')+field(head.subarray(0,100));
    }
    pendingPath=undefined; pendingSize=undefined; pending=false;
    const directory=type==='5';
    if (directory && size!==0) throw invalid();
    if (directory && name.endsWith('/')) name=name.slice(0,-1);
    if (directory && name==='package') continue;
    if (!name.startsWith('package/') || !validPluginPath(name.slice(8))) throw invalid('npm 插件文件须位于 package/ 下，并使用安全的相对路径。');
    const relative=name.slice(8), parts=relative.split('/');
    let full='';
    for (const [i,part] of parts.entries()) {
      full+=(i?'/':'')+part;
      const folder=directory || i<parts.length-1, key=full.normalize('NFC').toUpperCase(), previous=paths.get(key);
      if (previous && (!folder || !previous.folder || previous.name!==full)) throw invalid('npm 插件的文件或目录名称冲突。');
      if (!previous) paths.set(key,{name:full,folder});
    }
    if (paths.size>maxEntries) throw tooLarge();
    if (directory) directories.add(relative);
    else {
      if (octal(head.subarray(100,108)) & 0o111) executables.add(relative);
      files.set(relative,body);
    }
  }
  throw invalid();
}

const packageName = name => typeof name==='string' && name.length<=214 &&
  /^(?:@[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(name);

function packageJson(files,path) {
  const body=files.get(path);
  if (!body || body.length>maxMetadata) throw invalid('npm 插件需要有效的 package.json（最多 1 MiB）。');
  try {
    const parsed=JSON.parse(utf8(body));
    if (parsed && typeof parsed==='object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  throw invalid('npm 插件的 package.json 格式无效。');
}

function dependencyNames(value) {
  if (value===undefined) return [];
  if (!value || typeof value!=='object' || Array.isArray(value)) throw invalid('npm 插件依赖声明无效。');
  const names=Object.keys(value);
  if (names.some(name=>!packageName(name))) throw invalid('npm 插件的依赖名称无效。');
  return names;
}

// Mirror Node's nested and hoisted node_modules lookup, bounded by this package.
function resolveDependency(files, owner, name) {
  for (let dir=owner;;dir=posix.dirname(dir)) {
    if (posix.basename(dir)!=='node_modules') {
      const dependency=posix.join(dir,'node_modules',name);
      if (files.has(dependency+'/package.json')) return dependency;
    }
    if (dir==='.') return null;
  }
}

function verifyDependencies(files,root) {
  const queue=[['.',root]], seen=new Set(['.']);
  for (let i=0; i<queue.length; i++) {
    const [owner,meta]=queue[i];
    const optional=new Set(dependencyNames(meta.optionalDependencies));
    const required=new Set(dependencyNames(meta.dependencies).filter(name=>!optional.has(name)));
    for (const peer of dependencyNames(meta.peerDependencies)) {
      if (meta.peerDependenciesMeta?.[peer]?.optional===true) optional.add(peer); else required.add(peer);
    }
    for (const name of new Set([...required,...optional])) {
      const dir=resolveDependency(files,owner,name);
      if (!dir && required.has(name)) throw invalid('npm 插件缺少运行依赖 '+name+'，请用 bundleDependencies 将它打进包内。');
      if (dir && !seen.has(dir)) { seen.add(dir); queue.push([dir,packageJson(files,dir+'/package.json')]); }
    }
  }
}

function describePackage(root) {
  if (!packageName(root.name)) throw invalid('npm 插件需要有效的 package.json name。');
  const manifest=parseManifest({...root.codexProxy,version:root.version});
  const main=root.main===undefined?'index.js':root.main;
  const entry=typeof main==='string' && main.replace(/^\.\//,'');
  if (!validPluginPath(entry) || !/\.(?:mjs|cjs|js)$/.test(entry)) {
    throw invalid('npm 插件的 main 需要指向包内存在的 .js、.mjs 或 .cjs 文件。');
  }
  return {manifest,entry};
}

function contentHash(sorted,executables) {
  const hash=createHash('sha256').update('npm-package-v1\0');
  for (const [name,body] of sorted) {
    hash.update(JSON.stringify([name,body.length,executables.has(name)])+'\n').update(body);
  }
  return hash;
}

const sortFiles = files=>[...files].sort(([a],[b])=>a<b?-1:a>b?1:0);

export async function parseNpmPackage(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes[0]!==31 || bytes[1]!==139) throw invalid('请上传 npm pack 生成的 gzip 压缩包。');
  if (bytes.byteLength>MAX_NPM_PACKAGE_BYTES) throw tooLarge();
  let tar;
  try { tar=await unzip(bytes,{maxOutputLength:maxTarBytes}); }
  catch (error) { if (error.code==='ERR_BUFFER_TOO_LARGE') throw tooLarge(); throw invalid('npm 插件 gzip 压缩包无效。'); }
  const {files,directories,executables}=archiveFiles(tar);
  const root=packageJson(files,'package.json'), {manifest,entry}=describePackage(root);
  if (!files.has(entry)) throw invalid('npm 插件 main 指向的文件不存在。');
  verifyDependencies(files,root);
  const sorted=sortFiles(files);
  const digest=contentHash(sorted,executables).update(JSON.stringify([...directories].sort())).digest('hex');
  return {format:'npm',manifest,files:sorted,directories:[...directories],executables,entry,digest};
}

// One preview used the same unmarked storage for two formats. Only npm could
// persist an entry other than index.mjs. For the ambiguous entry, verify the
// original, domain-separated content digest before allowing any import.
export async function historicalFormat(directory, saved, manifest) {
  if (!Object.hasOwn(saved,'entry')) return 'retired';
  if (!validPluginPath(saved.entry)) return 'unknown';
  if (saved.entry!=='index.mjs') {
    const path=join(directory,'package.json'), stat=await lstat(path);
    if (!stat.isFile() || stat.size>maxMetadata) return 'unknown';
    const npm=describePackage(packageJson(new Map([['package.json',await readFile(path)]]),'package.json'));
    return npm.entry===saved.entry && JSON.stringify(npm.manifest)===JSON.stringify(manifest) ? 'npm' : 'unknown';
  }
  const files=new Map(), dirs=[], empty=[], executable=new Set(), script=new Set(), bins=new Set();
  const stack=['']; let count=0, size=0;
  while (stack.length) {
    const parent=stack.pop(), children=await readdir(join(directory,parent),{withFileTypes:true});
    if (parent && !children.length) empty.push(parent);
    for (const child of children) {
      const name=parent ? parent+'/'+child.name : child.name;
      if (++count>maxEntries || !validPluginPath(name)) return 'unknown';
      if (child.isDirectory()) { dirs.push(name);stack.push(name);continue; }
      if (!child.isFile()) return 'unknown';
      const path=join(directory,name), info=await lstat(path);
      if (!info.isFile() || (size+=info.size)>maxTarBytes) return 'unknown';
      const body=await readFile(path);
      files.set(name,body);
      if (info.mode & 0o111) executable.add(name);
      if (body[0]===35 && body[1]===33) script.add(name);
      if (child.name==='package.json' && body.length<=maxMetadata) {
        try {
          const {bin}=JSON.parse(utf8(body));
          for (const p of typeof bin==='string' ? [bin] : Object.values(bin ?? {})) {
            if (typeof p==='string') bins.add(posix.join(parent,p));
          }
        } catch { /* Only the root package.json is required for identification. */ }
      }
    }
  }
  const sorted=sortFiles(files);
  // Old JSON had at most 64 text files and a 1 MiB upload. This is a
  // read-only provenance check, not an importer for the discontinued format.
  if (sorted.length<=64 && size<=1024*1024) {
    const textFiles=sorted.map(([name,bytes])=>[name,bytes.toString('utf8')]);
    if (createHash('sha256').update(JSON.stringify([manifest,textFiles])).digest('hex')===saved.digest) return 'retired';
  }
  let pkg;
  try { pkg=describePackage(packageJson(files,'package.json')); } catch { return 'unknown'; }
  if (pkg.entry!==saved.entry || JSON.stringify(pkg.manifest)!==JSON.stringify(manifest) || !files.has(pkg.entry)) return 'unknown';
  const directoryVariants=new Set([[],empty.sort(),dirs.sort()].map(d=>JSON.stringify(d)));
  const knownExecutableSets=new Set();
  for (const x of [executable,new Set(),bins,new Set([...script,...bins]),new Set(files.keys())]) {
    const flags=JSON.stringify([...x].sort());
    if (knownExecutableSets.has(flags)) continue;
    knownExecutableSets.add(flags);
    const hash=contentHash(sorted,x);
    for (const variant of directoryVariants) {
      if (hash.copy().update(variant).digest('hex')===saved.digest) return 'npm';
    }
  }
  return 'unknown';
}
