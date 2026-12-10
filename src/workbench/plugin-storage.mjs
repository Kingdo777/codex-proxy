import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { backendError, parseManifest, validBackendId, validPluginPath } from './plugin-package.mjs';
import { historicalFormat } from './npm-package.mjs';

// Managed paths are created beneath the configured data directory. Never
// traverse a substituted junction or a link when reading or writing a plugin.
async function directory(path, create = false) {
  if (create) {
    try { await mkdir(path,{mode:0o700}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  try {
    if (!(await lstat(path)).isDirectory()) throw backendError(503,'插件存储目录无效。');
    return true;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function readRecord(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 4096) throw backendError(503,'插件存储记录无效。');
  return JSON.parse(await readFile(path,'utf8'));
}

function storageError(error) {
  if (error.status) return error;
  return backendError(503,'无法读写工作台插件数据，请检查数据目录及其权限。');
}

export function pluginStorage(dataDir) {
  const root = dataDir && resolve(dataDir,'workbench');
  const plugins = root && join(root,'npm-plugins');
  const previous = root && join(root,'plugins');
  const inspected = new Map();
  async function ready(write) {
    if (!root && write) throw backendError(503,'此服务未配置工作台插件数据目录。');
    if (!root) return false;
    if (write) await mkdir(dirname(root),{recursive:true,mode:0o700});
    return await directory(root,write);
  }
  async function recordAt(base,id) {
    if (!validBackendId(id) || !await ready(false) || !await directory(base) || !await directory(join(base,id))) return null;
    const saved = await readRecord(join(base,id,'manifest.json'));
    const manifest = parseManifest(saved);
    if (manifest.id !== id || typeof saved.digest !== 'string' || !/^[0-9a-f]{64}$/.test(saved.digest)) {
      throw backendError(503,'插件安装记录无效。');
    }
    const files = join(base,id,'files');
    return {manifest,saved,files};
  }
  function formatOf({manifest,saved,files}) {
    const key=JSON.stringify([manifest,saved.digest,saved.entry]);
    if (!inspected.has(key)) {
      const result=(async()=>{
        if (!await directory(files)) throw backendError(503,'已安装插件的文件目录不可用。');
        return historicalFormat(files,saved,manifest);
      })().catch(error=>{inspected.delete(key);throw error;});
      inspected.set(key,result);
    }
    return inspected.get(key);
  }
  async function handle({manifest,saved,files}) {
    const {id}=manifest, {entry}=saved;
    if (!validPluginPath(entry) || !await directory(files)) throw backendError(503,'已安装插件的入口不可用。');
    let folder = files;
    for (const part of entry.split('/').slice(0,-1)) {
      folder = join(folder,part);
      if (!await directory(folder)) throw backendError(503,'已安装插件的入口目录不可用。');
    }
    const entryPath = join(files,entry);
    if (!(await lstat(entryPath)).isFile()) throw backendError(503,'已安装插件的入口不可用。');
    return {id,label:manifest.name,version:manifest.version,source:'installed',entry:entryPath,digest:saved.digest,
      ...(saved.distinctIdentity===true && {identity:id+'@'+saved.digest})};
  }
  async function installed(id) {
    const current = await recordAt(plugins,id);
    if (current) {
      if (current.saved.format!=='npm') throw backendError(503,'插件安装格式无效。');
      return handle(current);
    }
    const old = await recordAt(previous,id);
    if (old && await formatOf(old)==='npm') return handle(old);
    return null;
  }
  const operations = {
    async list() {
      if (!await ready(false)) return [];
      const ids=new Set(), result=[];
      for (const base of [plugins,previous]) {
        if (!await directory(base)) continue;
        for (const dir of await readdir(base,{withFileTypes:true})) {
          if (dir.isDirectory() && validBackendId(dir.name)) ids.add(dir.name);
        }
      }
      // Check one old package at a time to bound the migration's peak memory.
      for (const id of ids) {
        try { const item=await installed(id); if (item) result.push(item); }
        catch { /* One damaged installation must not hide working backends. */ }
      }
      return result;
    },
    installed,
    async install({format,manifest,files,digest,entry,directories=[],executables=new Set()}) {
      if (format!=='npm' || !validPluginPath(entry) || !validBackendId(manifest?.id) || typeof digest!=='string' || !/^[0-9a-f]{64}$/.test(digest)) {
        throw backendError(400,'插件安装标识或校验信息无效。');
      }
      await ready(true);
      await directory(plugins,true);
      const {id} = manifest;
      const sameVersion = async () => {
        const current = await recordAt(plugins,id);
        if (!current) return false;
        if (current.saved.format!=='npm' || current.saved.digest!==digest) throw backendError(409,'该插件 ID 已安装了不同内容，请使用其他 ID。');
        await handle(current);
        return true;
      };
      if (await sameVersion()) return;
      const old=await recordAt(previous,id);
      const distinctIdentity=Boolean(old && old.saved.digest!==digest);
      if (distinctIdentity && await formatOf(old)!=='retired') {
        throw backendError(409,'该 ID 已有其他或无法验证的安装，请上传原始 npm 包或使用其他 ID。');
      }
      const stage = await mkdtemp(join(plugins,'.install-'));
      try {
        const fileRoot = join(stage,'files');
        for (const dir of directories) {
          if (!validPluginPath(dir)) throw backendError(400,'插件目录无效。');
          await mkdir(join(fileRoot,dir),{recursive:true,mode:0o700});
        }
        for (const [name,body] of files) {
          if (!validPluginPath(name)) throw backendError(400,'插件文件路径无效。');
          const target = join(fileRoot,name);
          await mkdir(dirname(target),{recursive:true,mode:0o700});
          await writeFile(target,body,{flag:'wx',mode:executables.has(name) ? 0o700 : 0o600});
        }
        if (!validPluginPath(entry) || !(await lstat(join(fileRoot,entry))).isFile()) throw backendError(400,'插件入口不存在。');
        await writeFile(join(stage,'manifest.json'),JSON.stringify({...manifest,format,digest,entry,distinctIdentity}),{flag:'wx',mode:0o600});
        try { await rename(stage,join(plugins,id)); }
        catch (error) {
          // Another instance may have finished installing the identical package.
          if (!['EEXIST','ENOTEMPTY','EPERM','EACCES'].includes(error.code) || !await sameVersion()) throw error;
        }
      } finally { await rm(stage,{recursive:true,force:true}); }
    },
    async selection() {
      if (!await ready(false)) return null;
      let selected;
      try { selected = await readRecord(join(root,'selection.json')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      if (!validBackendId(selected?.id) || !['builtin','configured','installed'].includes(selected.source)) {
        throw backendError(503,'已保存的工作台后端选择无效，请重新选择。');
      }
      if (selected.source!=='installed') return selected;
      if (selected.format==='npm') {
        const active=await installed(selected.id);
        if (active && active.digest===selected.digest) return selected;
      } else if (selected.format===undefined) {
        const old=await recordAt(previous,selected.id);
        if (old) {
          // A re-uploaded original archive proves provenance even when Windows
          // did not retain all POSIX execute bits and explicit tar directories.
          const current=await recordAt(plugins,selected.id);
          if (current?.saved.format==='npm' && current.saved.digest===old.saved.digest) return selected;
          const type=await formatOf(old);
          if (type==='retired') return {id:'simulator',source:'builtin'};
          if (type==='npm' && !current) return selected;
        }
      }
      throw backendError(503,'无法验证原先选择的插件，请重新选择后端或上传原始 npm 包。');
    },
    async select({id,source,digest}) {
      await ready(true);
      const stage = join(root,'.selection-'+randomUUID());
      try {
        const selection=source==='installed'?{id,source,format:'npm',digest}:{id,source};
        await writeFile(stage,JSON.stringify(selection)+'\n',{flag:'wx',mode:0o600,flush:true});
        await rename(stage,join(root,'selection.json'));
      } finally { await rm(stage,{force:true}); }
    },
  };
  return Object.fromEntries(Object.entries(operations).map(([name,fn])=>[name,async (...args)=>{
    try { return await fn(...args); } catch (error) { throw storageError(error); }
  }]));
}
