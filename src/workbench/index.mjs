import { readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workbenchOperations } from './contract.mjs';
import { createTransportBackend, createTransportPeer } from './transport.mjs';
import { backendError, validBackendId } from './plugin-package.mjs';
import { parseNpmPackage } from './npm-package.mjs';
import { declaredSlowQuery, pluginStorage } from './plugin-storage.mjs';
import { QueryScheduler } from './query-scheduler.mjs';

const defaultConfig = fileURLToPath(new URL('./config.json', import.meta.url));
const builtInBackends = join(dirname(defaultConfig), 'backends');

class BackendConfigurationError extends Error {}

function isInside(parent, child) {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

async function findEntry(directory, id) {
  let root, backend;
  try {
    root = await realpath(directory);
    backend = await realpath(join(root, id));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!isInside(root, backend)) throw new BackendConfigurationError('工作台后端目录超出允许范围。');
  let entry;
  try { entry = await realpath(join(backend, 'index.mjs')); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new BackendConfigurationError('所选工作台后端缺少 index.mjs 入口文件。');
    throw error;
  }
  if (!isInside(backend, entry)) throw new BackendConfigurationError('工作台后端入口超出允许范围。');
  return entry;
}

async function configuredId(configPath) {
  let config;
  try { config = JSON.parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { throw new BackendConfigurationError('无法读取工作台配置，请确认配置文件存在且为有效的 UTF-8 JSON。'); }
  const id = config?.backend;
  if (!validBackendId(id)) {
    throw new BackendConfigurationError('工作台 backend 标识需要以小写字母开头，仅含小写字母、数字或短横线，最长 63 个字符。');
  }
  return id;
}

async function disposeBackend(backend) {
  try { await backend?.dispose?.(); }
  catch { console.error('工作台插件释放资源时遇到错误。'); }
}

async function instantiate(candidate, simulatorPeer) {
  const module = await import(pathToFileURL(candidate.entry).href);
  const factory = module.createBackend ?? module.default?.createBackend;
  if (typeof factory !== 'function') throw new BackendConfigurationError('工作台入口需要导出 createBackend 函数。');
  // Only the embedded simulator has an in-process peer. External transports
  // receive the same message callback regardless of how they deliver text.
  const builtInSimulator = candidate.source === 'builtin' && candidate.id === 'simulator';
  const backend = await createTransportBackend(builtInSimulator ? context => factory(context, simulatorPeer) : factory,
    {unversionedDirectory:candidate.source === 'configured'});
  return {...candidate,backend};
}

function loadError(error) {
  return backendError(503,error instanceof BackendConfigurationError || error?.code === 'invalid_transport'
    ? error.message : '所选工作台后端无法加载，请检查入口代码和文件权限。');
}

export function createWorkbench({ sendSimulatorCommand, dataDir, configPath = process.env.CODEX_PROXY_WORKBENCH_CONFIG || defaultConfig }) {
  const config = resolve(configPath);
  const external = join(dirname(config),'backends');
  const directories = external === builtInBackends ? [['builtin',builtInBackends]] :
    [['configured',external],['builtin',builtInBackends]];
  const storage = pluginStorage(dataDir);
  const simulatorPeer = createTransportPeer(sendSimulatorCommand ?? (() => { throw backendError(503,'模拟器服务暂不可用。'); }),{local:true});
  let current, activeBackend, closed = false, mutations = Promise.resolve();
  const retiring = new Map();
  const schedulers = new Map();

  function scheduler(candidate) {
    const key = candidate.source+'/'+candidate.id;
    if (!schedulers.has(key)) {
      const ready = (async()=>{
        const slow = candidate.source!=='builtin' && (await storage.queryMode(candidate) ?? candidate.slowQuery === true);
        return new QueryScheduler(slow);
      })().catch(error=>{schedulers.delete(key);throw error;});
      schedulers.set(key,ready);
    }
    return schedulers.get(key);
  }

  function instanceOf(ready) {
    return {ready,calls:new Set(),lifetime:new AbortController()};
  }

  // Swapping the current instance stops new calls immediately. Existing
  // calls keep their original connections until the last response settles.
  function retire(instance) {
    if (!instance) return;
    instance.lifetime.abort(backendError(412,'工作台后端已切换，请刷新后重试。'));
    const dispose = () => instance.disposal ??= (instance.loaded ?? instance.ready).then(handle=>disposeBackend(handle.backend),()=>{});
    const cleanup = Promise.allSettled([...instance.calls]).then(dispose);
    retiring.set(instance,{cleanup,dispose});
    cleanup.finally(()=>retiring.delete(instance));
  }

  async function locate(id, source) {
    if (source !== 'installed') {
      for (const [kind,path] of directories) {
        if (source && kind !== source) continue;
        const entry = await findEntry(path,id);
        if (entry) return {id,source:kind,entry,slowQuery:kind==='configured' && await declaredSlowQuery(join(path,id))};
      }
    }
    if (source === 'installed') {
      const plugin = await storage.installed(id);
      if (plugin) return plugin;
    }
    throw new BackendConfigurationError('找不到所选工作台后端，请检查 backends 下的目录名与配置中的 backend 是否一致。');
  }

  async function initial() {
    const saved = await storage.selection();
    return locate(saved?.id ?? await configuredId(config),saved?.source);
  }

  async function listBackends(onIdentity) {
    const entries = new Map();
    // An administrator can repair a bad selection in this view, even if
    // loading it would fail. Prefer the backend actually serving requests.
    const saved = activeBackend ?? await storage.selection().catch(()=>({id:null}));
    const configured = !saved && await configuredId(config).catch(()=>null);
    for (const [source,path] of directories) {
      let dirs;
      try { dirs = await readdir(path,{withFileTypes:true}); }
      catch (error) { if (error.code === 'ENOENT') continue; throw backendError(503,'无法读取工作台后端目录。'); }
      for (const dir of dirs) {
        const id = dir.name;
        const selected = saved?.id === id && saved.source === source;
        if (!validBackendId(id) || (entries.has(id) && !selected) || (!dir.isDirectory() && !dir.isSymbolicLink())) continue;
        // A broken deployment directory does not prevent choosing a working one.
        try { if (!await findEntry(path,id)) continue; } catch { continue; }
        entries.set(id,{id,label:source==='builtin' && id==='simulator' ? '聊天模拟器' : id,source,
          slowQuery:source==='configured' && await declaredSlowQuery(join(path,id))});
      }
    }
    for (const {id,label,version,source,slowQuery} of await storage.list()) {
      if (!entries.has(id) || (saved?.id === id && saved.source === source)) entries.set(id,{id,label,version,source,slowQuery});
    }
    // Listing and installing never import provider code.
    const selected = entries.get(saved ? saved.id : configured);
    const usable = selected && (saved ? saved.source === selected.source : selected.source !== 'installed');
    const active = activeBackend?.id ?? (usable ? selected.id : null);
    // Pin the full identity before the first business request, including a
    // previously selected npm package that hasn't been imported yet.
    const identity=activeBackend?.identity ?? (active && saved?.source==='installed' ? active+'@'+saved.digest : active);
    const backends = await Promise.all([...entries.values()].map(async item=>{
      const gate = await scheduler(item);
      if (gate.slow) item.slowQuery=true;
      else delete item.slowQuery;
      return item;
    }));
    if (identity) onIdentity?.(identity);
    return {active,backends:backends.sort((a,b)=>a.id.localeCompare(b.id))};
  }

  // Browser requests can overlap. Management changes are serialized; ordinary
  // operations keep their original backend while another one is initializing.
  function change(operation) {
    if (closed) return Promise.reject(backendError(503,'工作台正在关闭。'));
    const result = mutations.then(operation);
    mutations = result.catch(()=>{});
    return result;
  }

  async function invoke(instance, operation, args, expectedBackend, onBackend, options) {
    let handle;
    try { handle = await instance.ready; }
    catch (error) { if (current === instance) current = undefined; throw loadError(error); }
    const identity = handle.identity ?? handle.id;
    onBackend?.(identity);
    if (expectedBackend !== undefined && expectedBackend !== identity) {
      throw Object.assign(new Error('工作台后端已切换，请重新打开对话。'), {status:412});
    }
    const signal = options.signal ? AbortSignal.any([instance.lifetime.signal,options.signal]) : instance.lifetime.signal;
    const gate = await scheduler(handle);
    const checkMode = () => {
      if (options.slowQuery !== undefined && options.slowQuery !== gate.slow) {
        throw backendError(412,'工作台查询模式已更改，请刷新后重试。');
      }
    };
    checkMode();
    signal.throwIfAborted();
    try {
      instance.loaded ??= handle.backend ? Promise.resolve(handle) : instantiate(handle,simulatorPeer);
      handle = await instance.loaded;
    } catch (error) { if (current === instance) current=undefined; throw loadError(error); }
    if (instance === current) { activeBackend = handle; dispatch.backendId = identity; }
    return gate.run(slow=>{
      checkMode();
      return handle.backend[operation](args,slow,options.onRevision);
    },Object.hasOwn(args ?? {},'requestId'),signal);
  }
  async function dispatch(operation, args, expectedBackend, onBackend, options = {}) {
    if (closed) throw backendError(503,'工作台正在关闭。');
    if (!workbenchOperations.includes(operation)) throw backendError(404,'工作台操作不存在。');
    const instance = current ??= instanceOf(initial());
    const call = invoke(instance,operation,args,expectedBackend,onBackend,options);
    instance.calls.add(call);
    try { return await call; } finally { instance.calls.delete(call); }
  }
  dispatch.listBackends = listBackends;
  dispatch.setQueryMode = (id,slowQuery,expectedBackend) => change(async()=>{
    if (!validBackendId(id) || typeof slowQuery !== 'boolean') throw backendError(400,'插件 ID 或查询模式无效。');
    const list = await listBackends();
    if (expectedBackend !== undefined && expectedBackend !== list.active) throw backendError(412,'工作台后端已切换，请刷新后重试。');
    const item = list.backends.find(entry=>entry.id===id);
    if (!item) throw backendError(404,'找不到可配置的工作台插件。');
    if (item.source==='builtin') throw backendError(400,'内置模拟器使用普通查询模式。');
    const gate = await scheduler(item);
    await storage.saveQueryMode(item,slowQuery);
    gate.setMode(slowQuery);
    if (slowQuery) item.slowQuery=true;
    else delete item.slowQuery;
    return list;
  });
  dispatch.installBackend = bytes => change(async()=>{
    const bundle = await parseNpmPackage(bytes);
    const id = bundle.manifest.id;
    for (const [,path] of directories) {
      // Also reserve broken deployments, whose owner may be repairing them.
      if (await findEntry(path,id).catch(()=>true)) throw backendError(409,'插件 ID 与已有内置或配置后端冲突。');
    }
    await storage.install(bundle);
    return {...await listBackends(),installed:id};
  });
  dispatch.selectBackend = (id,expectedBackend) => change(async()=>{
    if (!validBackendId(id)) throw backendError(400,'工作台后端 ID 无效。');
    const list = await listBackends();
    if (expectedBackend !== undefined && expectedBackend !== list.active) {
      throw backendError(412,'工作台后端已切换，请刷新后端列表后重试。');
    }
    const source = list.backends.find(item=>item.id===id)?.source;
    if (!source) throw backendError(404,'找不到可选择的工作台后端。');
    let selected;
    try {
      const candidate = await locate(id,source);
      selected = activeBackend?.entry === candidate.entry ? activeBackend : await instantiate(candidate,simulatorPeer);
    } catch (error) { throw loadError(error); }
    try { await storage.select(selected); }
    catch (error) {
      if (selected !== activeBackend) await disposeBackend(selected.backend);
      throw error;
    }
    if (selected !== activeBackend) {
      const previous = current;
      current = instanceOf(Promise.resolve(selected));
      retire(previous);
    }
    activeBackend = selected;
    dispatch.backendId = selected.identity ?? selected.id;
    return {...list,active:id};
  });
  dispatch.close = async () => {
    closed = true;
    await mutations;
    retire(current);
    current = activeBackend = undefined;
    // On shutdown there is no next caller to consume late transport replies.
    // Dispose now to release pending sends on both active and retiring relays.
    await Promise.all([...retiring.values()].map(async ({dispose,cleanup}) => { await dispose(); await cleanup; }));
  };
  return dispatch;
}
