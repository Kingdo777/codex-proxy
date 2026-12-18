import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { BACKEND_API_VERSION, backendError, parseManifest, validBackendId, validPluginPath } from './plugin-package.mjs';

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

// Older installations only copied the core manifest fields into manifest.json.
// A deployment directory can also declare its default without loading code.
export async function declaredSlowQuery(folder) {
  try {
    const path = join(folder,'package.json');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 1024*1024) return false;
    const hint = JSON.parse((await readFile(path,'utf8')).replace(/^\uFEFF/,'')).codexProxy;
    return hint?.apiVersion === BACKEND_API_VERSION && hint.slowQuery === true;
  } catch { return false; }
}

async function writeRecord(folder, file, value) {
  const stage = join(folder,'.setting-'+randomUUID());
  try {
    await writeFile(stage,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600,flush:true});
    await rename(stage,join(folder,file));
  } finally { await rm(stage,{force:true}); }
}

export function pluginStorage(dataDir) {
  const root = dataDir && resolve(dataDir,'workbench');
  const plugins = root && join(root,'transport-plugins');
  async function ready(write) {
    if (!root && write) throw backendError(503,'此服务未配置工作台插件数据目录。');
    if (!root) return false;
    if (write) await mkdir(dirname(root),{recursive:true,mode:0o700});
    return await directory(root,write);
  }
  async function recordAt(id) {
    if (!validBackendId(id) || !await ready(false) || !await directory(plugins) || !await directory(join(plugins,id))) return null;
    const saved = await readRecord(join(plugins,id,'manifest.json'));
    const manifest = parseManifest(saved);
    if (manifest.id !== id || typeof saved.digest !== 'string' || !/^[0-9a-f]{64}$/.test(saved.digest)) {
      throw backendError(503,'插件安装记录无效。');
    }
    const files = join(plugins,id,'files');
    return {manifest,saved,files};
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
      slowQuery:manifest.slowQuery ?? await declaredSlowQuery(files),
      identity:id+'@'+saved.digest};
  }
  async function installed(id) {
    const current = await recordAt(id);
    if (!current) return null;
    if (current.saved.format!=='npm') throw backendError(503,'插件安装格式无效。');
    return handle(current);
  }
  const operations = {
    async queryMode({source,id}) {
      if (!await ready(false)) return;
      const folder = join(root,'query-modes');
      if (!await directory(folder)) return;
      let value;
      try { value = await readRecord(join(folder,source+'-'+id+'.json')); }
      catch (error) {
        // The management page can repair one damaged override by saving it again.
        if (error.code === 'ENOENT' || error instanceof SyntaxError || error.status) return;
        throw error;
      }
      return typeof value === 'boolean' ? value : undefined;
    },
    async saveQueryMode({source,id}, slow) {
      await ready(true);
      const folder = join(root,'query-modes');
      await directory(folder,true);
      await writeRecord(folder,source+'-'+id+'.json',slow);
    },
    async list() {
      if (!await ready(false) || !await directory(plugins)) return [];
      const result=[];
      for (const dir of await readdir(plugins,{withFileTypes:true})) {
        if (!dir.isDirectory() || !validBackendId(dir.name)) continue;
        try { const item=await installed(dir.name); if (item) result.push(item); }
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
        const current = await recordAt(id);
        if (!current) return false;
        if (current.saved.format!=='npm' || current.saved.digest!==digest) throw backendError(409,'该插件 ID 已安装了不同内容，请使用其他 ID。');
        await handle(current);
        return true;
      };
      if (await sameVersion()) return;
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
        await writeFile(join(stage,'manifest.json'),JSON.stringify({...manifest,format,digest,entry}),{flag:'wx',mode:0o600});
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
      // Older releases saved their selection without an API version. Keep
      // their files on disk and require a fresh selection for a v2 replacement.
      if (selected.apiVersion === undefined || selected.apiVersion === 1) {
        throw backendError(503,'原插件已不受支持，请在「管理后端」中重新选择后端。');
      }
      if (selected.apiVersion === BACKEND_API_VERSION && selected.format === 'npm') {
        const active = await installed(selected.id);
        if (active && active.digest === selected.digest) return selected;
      }
      throw backendError(503,'无法验证原先选择的插件，请重新选择后端或上传原始 npm 包。');
    },
    async select({id,source,digest}) {
      await ready(true);
      const selection=source==='installed'?{id,source,apiVersion:BACKEND_API_VERSION,format:'npm',digest}:{id,source};
      await writeRecord(root,'selection.json',selection);
    },
  };
  return Object.fromEntries(Object.entries(operations).map(([name,fn])=>[name,async (...args)=>{
    try { return await fn(...args); } catch (error) { throw storageError(error); }
  }]));
}
