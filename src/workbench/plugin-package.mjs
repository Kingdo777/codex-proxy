export const BACKEND_API_VERSION = 2;
const devices = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const versionNumber = '(?:0|[1-9][0-9]*)';
const version = new RegExp('^' + [versionNumber,versionNumber,versionNumber].join('\\.') +
  '(?:-(?:[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*))?(?:\\+[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)*)?$');

export function backendError(status, message) {
  return Object.assign(new Error(message), {status});
}

export function validBackendId(id) {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(id) && !devices.test(id);
}

// Installed entry records are read again after restarts and may have been
// edited locally. Use the same portable relative paths as the archive reader.
export function validPluginPath(name) {
  if (typeof name !== 'string' || !name || !name.isWellFormed() || Buffer.byteLength(name) > 1024) return false;
  const parts = name.split('/');
  return parts.length <= 64 && parts.every(part=>part && part !== '.' && part !== '..' &&
    Buffer.byteLength(part) <= 255 && !/[<>:"\\|?*\x00-\x1f\x7f]/.test(part) && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?: *\.|$)/i.test(part));
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseManifest(value) {
  if (!record(value) || value.apiVersion !== BACKEND_API_VERSION) {
    throw backendError(400,'请上传使用消息收发接口的 v2 插件，在 package.json 的 codexProxy 中声明 apiVersion 为 2。');
  }
  const {apiVersion,id,name,version:release} = value;
  if (!validBackendId(id)) throw backendError(400,'插件 ID 需要以小写字母开头，仅含小写字母、数字或短横线，并可用作 Windows 目录名。');
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || !name.isWellFormed() || /[\x00-\x1f\x7f]/.test(name)) {
    throw backendError(400,'插件名称应为 1 至 80 个字符的单行文本。');
  }
  if (typeof release !== 'string' || release.length > 80 || !version.test(release)) {
    throw backendError(400,'插件版本应使用三段式版本号，例如 1.2.0。');
  }
  if (Object.hasOwn(value,'slowQuery') && typeof value.slowQuery !== 'boolean') {
    throw backendError(400,'插件的 codexProxy.slowQuery 必须是布尔值。');
  }
  return {apiVersion,id,name:name.trim(),version:release,...(value.slowQuery && {slowQuery:true})};
}
