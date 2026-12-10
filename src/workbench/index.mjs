import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { requiredWorkbenchOperations, workbenchOperations } from './contract.mjs';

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

async function loadBackend(configPath, sendSimulatorCommand) {
  let config;
  try { config = JSON.parse((await readFile(configPath, 'utf8')).replace(/^\uFEFF/, '')); }
  catch { throw new BackendConfigurationError('无法读取工作台配置，请确认配置文件存在且为有效的 UTF-8 JSON。'); }
  const id = config?.backend;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(id)) {
    throw new BackendConfigurationError('工作台 backend 标识需要以小写字母开头，仅含小写字母、数字或短横线，最长 63 个字符。');
  }
  const directories = new Set([join(dirname(configPath), 'backends'), builtInBackends]);
  for (const directory of directories) {
    const entry = await findEntry(directory, id);
    if (!entry) continue;
    const module = await import(pathToFileURL(entry).href);
    if (typeof module.createBackend !== 'function') throw new BackendConfigurationError('工作台入口需要导出 createBackend 函数。');
    const backend = await module.createBackend(Object.freeze({ sendSimulatorCommand }));
    if (!requiredWorkbenchOperations.every(operation => typeof backend?.[operation] === 'function')) {
      throw new BackendConfigurationError('工作台后端需要提供 projects、threads、content、send 和 read 方法。');
    }
    return {id, backend};
  }
  throw new BackendConfigurationError('找不到所选工作台后端，请检查 backends 下的目录名与配置中的 backend 是否一致。');
}

// Backend modules are administrator-installed JavaScript. HTTP callers can choose an
// operation, but never a module, a configuration path or a transport command.
export function createWorkbench({ sendSimulatorCommand, configPath = process.env.CODEX_PROXY_WORKBENCH_CONFIG || defaultConfig }) {
  const config = resolve(configPath);
  let loading;
  async function dispatch(operation, args, expectedBackend) {
    if (!workbenchOperations.includes(operation)) {
      throw Object.assign(new Error('工作台操作不存在。'), { status: 404 });
    }
    loading ??= loadBackend(config, sendSimulatorCommand).catch(error => {
      loading = undefined;
      const message = error instanceof BackendConfigurationError ? error.message : '所选工作台后端无法加载，请检查入口代码和文件权限。';
      throw Object.assign(new Error(message), { status: 503 });
    });
    const {id, backend} = await loading;
    dispatch.backendId = id;
    if (expectedBackend !== undefined && expectedBackend !== id) {
      throw Object.assign(new Error('工作台后端已切换，请重新打开对话。'), {status:412});
    }
    if (typeof backend[operation] !== 'function') {
      throw Object.assign(new Error('所选工作台后端不支持此操作。'), { status: 501 });
    }
    return backend[operation](args);
  }
  return dispatch;
}
