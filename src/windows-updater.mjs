import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const helper = fileURLToPath(new URL('windows-update.ps1', import.meta.url));
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const assetName = 'CodexProxy-app-update.zip';
const maxAssetSize = 64 * 1024 * 1024;
const required = [
  'CodexProxy.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll', 'package.json', 'server.mjs', 'src/http.mjs', 'src/windows-updater.mjs',
  'src/windows-update.ps1', 'public/index.html',
];

class UpdateError extends Error {}

// Only codes emitted by our helper may enter the UI. PowerShell's exception
// text can include authenticated proxy addresses and signed redirect URLs.
const networkAdvice = {
  RATE_LIMIT: 'GitHub 请求次数已达上限，请稍后重试。',
  AUTH: 'GitHub 拒绝访问，请确认能访问该仓库。如已设置更新令牌，请检查其有效性。',
  NOT_FOUND: '未在 GitHub 找到正式版或所需的发布文件，请查看仓库的 Releases 页面。',
  PROXY: '无法使用代理，请检查 HTTPS_PROXY、HTTP_PROXY、ALL_PROXY 或 Windows 代理设置。',
  DNS: '域名解析失败，请检查 DNS 和代理设置。',
  NETWORK: '网络连接失败，请检查网络和代理设置。',
  TLS: 'HTTPS 证书或 TLS 验证失败，请检查系统时间、受信任的证书和 HTTPS 代理。',
  TIMEOUT: '网络请求超时，请检查网络连接或稍后重试。',
  HTTP: 'GitHub 未能处理请求，请稍后重试。',
  SIZE: '响应大小与发布记录不符或超出限制，请重新下载。',
  REDIRECT: 'GitHub 返回了无法验证的下载地址，请检查网络代理或稍后重试。',
  FILE: '无法读写更新文件，请检查安装目录权限和磁盘空间。',
};

class TransferError extends UpdateError {
  constructor(action, code, status, source) {
    const reason = code === 'AUTH' && status === 401 ? 'GitHub 未接受更新令牌，请检查 CODEX_PROXY_UPDATE_TOKEN。' :
      code === 'PROXY' && status === 407 ? '代理要求身份验证，请检查当前用户的代理凭据。' : networkAdvice[code];
    const route = {
      HTTPS_PROXY: '本次使用 HTTPS_PROXY 代理设置。',
      HTTP_PROXY: '本次使用 HTTP_PROXY 代理设置。',
      ALL_PROXY: '本次使用 ALL_PROXY 代理设置。',
      WINDOWS: '本次采用 Windows 系统代理设置。',
      NO_PROXY: '本次连接按 NO_PROXY 直连。',
    }[source] || '';
    super(action + '失败' + (status ? '（HTTP ' + status + '）' : '') + '。' + reason + route);
    this.code = code;
    this.status = status;
  }
  get canUsePublicRelease() {
    return ['RATE_LIMIT', 'DNS', 'NETWORK', 'TIMEOUT'].includes(this.code) ||
      this.code === 'AUTH' && this.status === 403 || this.code === 'HTTP' && this.status >= 500;
  }
}

function helperError(error, action) {
  const line = String(error?.stderr || '').trim();
  const match = /^CODEX_UPDATE_ERROR ([A-Z_]+)(?: ([1-5]\d\d))?(?: (HTTPS_PROXY|HTTP_PROXY|ALL_PROXY|NO_PROXY|WINDOWS))?$/.exec(line);
  if (match && Object.hasOwn(networkAdvice, match[1])) {
    return new TransferError(action, match[1], Number(match[2]) || null, match[3]);
  }
  if (error?.killed || error?.code === 'ETIMEDOUT') return new TransferError(action, 'TIMEOUT');
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new TransferError(action, 'SIZE');
  if (error?.code === 'ENOENT') return new UpdateError('无法启动 Windows PowerShell，请检查系统组件。');
  return new UpdateError(action + '失败，Windows 更新助手未返回可识别的结果。');
}

function version(value) {
  if (typeof value !== 'string' || !versionPattern.test(value)) throw new UpdateError('版本编号无效。');
  return value;
}

function newer(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  const i = left.findIndex((n, index) => n !== right[index]);
  return i >= 0 && left[i] > right[i];
}

async function packageVersion(directory) {
  const json = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  if (json.name !== 'codex-proxy') throw new UpdateError('目录中没有可识别的 Codex Proxy 程序。');
  return version(json.version);
}

async function powershell(operation, source, destination, maximum, signal) {
  signal?.throwIfAborted();
  const binary = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, operation, source];
  if (destination) args.push('-Destination', destination);
  if (maximum) args.push('-Maximum', String(maximum));
  const metadata = operation === 'metadata' || operation === 'checksums';
  const output = await run(binary, args, { signal, windowsHide: true, timeout: metadata ? 45_000 : 240_000,
    maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' });
  return output.stdout;
}

function nativeTransport(runHelper) {
  async function transfer(action, ...args) {
    try { return await runHelper(...args); }
    catch (error) { throw helperError(error, action); }
  }
  async function metadata(action, ...args) {
    const data = await transfer(action, ...args);
    try { return JSON.parse(data); }
    catch { throw new UpdateError(action + '失败，返回的发布信息格式无效。'); }
  }
  return {
    release: url => metadata('读取 GitHub API 发布信息', 'metadata', url),
    checksums: url => metadata('读取 GitHub 发布校验清单', 'checksums', url, null, 16 * 1024),
    download: (url, target, size) => transfer('下载更新包', 'download', url, target, size),
    downloadBounded: (url, target, maximum) => transfer('从 GitHub 发布页下载更新包', 'downloadBounded', url, target, maximum),
    async expand(archive, target) {
      try { await runHelper('expand', archive, target); }
      catch { throw new UpdateError('更新包内容无效或解压失败。'); }
    },
  };
}

function releaseVersion(release) {
  if (release?.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string' || !release.tag_name.startsWith('v')) {
    throw new UpdateError('没有可识别的正式发布版。');
  }
  return version(release.tag_name.slice(1));
}

function updateAsset(assets) {
  const matches = Array.isArray(assets) ? assets.filter(item => item?.name === assetName) : [];
  if (matches.length !== 1) throw new UpdateError('此版本缺少可用的 Windows 应用更新包。');
  const asset = matches[0];
  if (asset.state !== 'uploaded' || !Number.isSafeInteger(asset.id) || asset.id < 1 ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maxAssetSize ||
      !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw new UpdateError('更新包缺少有效的发布校验信息。');
  return { id: asset.id, size: asset.size, digest: asset.digest.slice(7) };
}

function publicAsset(manifest) {
  if (typeof manifest?.tag !== 'string' || !manifest.tag.startsWith('v')) throw new UpdateError('GitHub 发布页的正式版标签无效。');
  const latest = version(manifest.tag.slice(1));
  // Accept the sha256sum format used in every published Windows release.
  const lines = typeof manifest.checksums === 'string' ? manifest.checksums.split(/\r?\n/) : [];
  const matches = lines.filter(line => line.endsWith(' ' + assetName) || line.endsWith('*' + assetName));
  const sum = matches.length === 1 && /^([a-f0-9]{64}) [ *]CodexProxy-app-update\.zip$/.exec(matches[0]);
  if (!sum) throw new UpdateError('正式版的 SHA256SUMS.txt 缺少唯一有效的更新包 SHA-256。');
  return { version: latest, digest: sum[1] };
}

async function withPublicFallback(primary, alternative) {
  try { return await primary(); }
  catch (apiError) {
    if (!(apiError instanceof TransferError) || !apiError.canUsePublicRelease) throw apiError;
    try { return await alternative(); }
    catch (publicError) {
      if (!(publicError instanceof UpdateError)) throw publicError;
      throw new UpdateError(apiError.message + ' 备用发布源也未成功。' + publicError.message);
    }
  }
}

async function verifyDownload(file, asset) {
  const size = (await stat(file)).size;
  if (!size || size > maxAssetSize || (asset.size !== undefined && size !== asset.size)) {
    throw new UpdateError('下载的更新包大小不匹配。');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== asset.digest) throw new UpdateError('更新包 SHA-256 校验失败，请重试。');
}

async function verifyBundle(directory, release) {
  // Versions published through 0.1.3 bundled networking in windows-update.ps1.
  const files = newer('0.1.4', release) ? required : [...required, 'src/windows-update-network.ps1'];
  try {
    if (await packageVersion(directory) !== release) throw new UpdateError('更新包内的版本与发布标签不匹配。');
    for (const file of files) {
      if (!(await stat(join(directory, file))).isFile()) throw new UpdateError('更新包中的程序文件不完整。');
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new UpdateError('更新包中的程序文件不完整。');
    if (error instanceof SyntaxError) throw new UpdateError('更新包的 package.json 格式无效。');
    throw error;
  }
}

async function readOptional(path) {
  try { return (await readFile(path, 'utf8')).trim(); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export class WindowsUpdater {
  constructor({ installRoot = process.env.CODEX_PROXY_INSTALL_ROOT,
    appRoot = fileURLToPath(new URL('../', import.meta.url)), repository = 'Kingdo777/codex-proxy',
    transport, runHelper, platform = process.platform } = {}) {
    if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(repository)) throw new Error('Invalid update repository');
    this.appRoot = resolve(appRoot);
    this.installRoot = installRoot && resolve(installRoot);
    this.enabled = Boolean(this.installRoot && platform === 'win32');
    this.directory = this.installRoot && join(this.installRoot, '.codex-proxy-updates');
    this.api = 'https://api.github.com/repos/' + repository;
    this.releases = 'https://github.com/' + repository + '/releases';
    this.shutdown = new AbortController();
    this.transport = { ...nativeTransport(runHelper || ((op, source, destination, maximum) =>
      powershell(op, source, destination, maximum, this.shutdown.signal))), ...transport };
    this.phase = 'idle';
    this.available = null;
  }

  stop() {
    this.shutdown.abort();
    return this.pending;
  }

  async status() {
    const state = { enabled: this.enabled, currentVersion: null, latestVersion: this.available?.version || null,
      status: this.enabled ? this.phase : 'disabled' };
    try {
      state.currentVersion = await packageVersion(this.appRoot);
      if (!this.enabled) return state;
      const expected = join(this.directory, 'versions', state.currentVersion);
      if (this.appRoot !== this.installRoot && this.appRoot !== expected) throw new UpdateError('无法识别当前程序的安装位置。');
      const pointer = await readOptional(join(this.directory, 'current'));
      if (pointer && newer(version(pointer), state.currentVersion)) {
        await verifyBundle(join(this.directory, 'versions', pointer), pointer);
        return { ...state, latestVersion: pointer, status: 'ready' };
      }
      if (this.message && state.status === 'error') state.message = this.message;
      return state;
    } catch (error) {
      return { ...state, enabled: false, status: 'error', message: error instanceof UpdateError ? error.message : '无法读取本机安装版本。' };
    }
  }

  check() { return this.perform('checking', current => this.findUpdate(current)); }
  install() {
    if (this.operation === 'checking') return this.pending.then(state => state.status === 'available' ? this.install() : state);
    return this.perform('installing', async current => {
      if (!this.available || !newer(this.available.version, current)) await this.findUpdate(current);
      if (this.available && newer(this.available.version, current)) await this.stage(this.available);
    });
  }

  perform(phase, operation) {
    if (this.pending) return this.pending;
    this.operation = phase;
    this.pending = (async () => {
      const state = await this.status();
      if (!state.enabled || state.status === 'ready' || !state.currentVersion) return state;
      this.phase = phase;
      this.message = '';
      try {
        await operation(state.currentVersion);
      } catch (error) {
        this.phase = 'error';
        this.message = error instanceof UpdateError ? error.message : '无法保存或验证更新，请检查安装目录与磁盘空间后重试。';
      }
      return this.status();
    })().finally(() => { this.pending = null; this.operation = null; });
    return this.pending;
  }

  async findUpdate(current) {
    this.available = null;
    const candidate = await withPublicFallback(async () => {
      const release = await this.transport.release(this.api + '/releases/latest');
      const latest = releaseVersion(release);
      return newer(latest, current) ? { version: latest, ...updateAsset(release.assets) } : { version: latest };
    }, async () => publicAsset(await this.transport.checksums(this.releases + '/latest/download/SHA256SUMS.txt')));
    if (newer(candidate.version, current)) this.available = candidate;
    this.phase = this.available ? 'available' : 'current';
  }

  async download(update, archive) {
    const url = this.releases + '/download/v' + update.version + '/' + assetName;
    const downloadPublic = () => this.transport.downloadBounded(url, archive, update.size ?? maxAssetSize);
    if (!update.id) return downloadPublic();
    await withPublicFallback(
      () => this.transport.download(this.api + '/releases/assets/' + update.id, archive, update.size),
      async () => {
        await rm(archive, { force: true });
        return downloadPublic();
      });
  }

  async stage(update) {
    this.phase = 'installing';
    const versions = join(this.directory, 'versions');
    await mkdir(versions, { recursive: true });
    // An OS-owned SQLite lock is released on process death, including during download.
    const lock = new DatabaseSync(join(this.directory, 'update-lock.sqlite'));
    try {
      try { lock.exec('BEGIN EXCLUSIVE'); }
      catch { throw new UpdateError('另一个窗口正在安装更新，请稍后重试。'); }
      const currentFile = join(this.directory, 'current');
      const current = await readOptional(currentFile);
      if (current && newer(version(current), update.version)) return;
      const destination = join(versions, update.version);
      const receipt = await readOptional(join(destination, '.archive-sha256'));
      if (receipt !== null) {
        if (receipt !== update.digest) throw new UpdateError('已有的更新目录与发布记录不一致。');
        await verifyBundle(destination, update.version);
      } else {
        const temp = await mkdtemp(join(this.directory, 'stage-'));
        try {
          const archive = join(temp, 'update.zip');
          await this.download(update, archive);
          await verifyDownload(archive, update);
          const files = join(temp, 'app');
          await mkdir(files);
          await this.transport.expand(archive, files);
          await verifyBundle(files, update.version);
          await writeFile(join(files, '.archive-sha256'), update.digest);
          await rename(files, destination);
        } finally { await rm(temp, { recursive: true, force: true }); }
      }
      const pointerTemp = join(dirname(currentFile), 'current-' + randomUUID());
      try {
        await writeFile(pointerTemp, update.version + '\n', { flag: 'wx', encoding: 'ascii' });
        await rename(pointerTemp, currentFile);
      } finally { await rm(pointerTemp, { force: true }); }
      this.phase = 'ready';
    } finally { lock.close(); }
  }
}
