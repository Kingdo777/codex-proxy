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
const required = [
  'CodexProxy.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll', 'package.json', 'server.mjs', 'src/http.mjs', 'src/windows-updater.mjs',
  'src/windows-update.ps1', 'public/index.html',
];

class UpdateError extends Error {}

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

async function powershell(operation, source, destination, maximum) {
  const binary = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, operation, source];
  if (destination) args.push('-Destination', destination);
  if (maximum) args.push('-Maximum', String(maximum));
  const output = await run(binary, args, { windowsHide: true, timeout: operation === 'metadata' ? 45_000 : 240_000,
    maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' });
  return output.stdout;
}

const nativeTransport = {
  async release(url) {
    try { return JSON.parse(await powershell('metadata', url)); }
    catch { throw new UpdateError('无法获取 GitHub 正式版本，请检查网络、代理或 GitHub 访问权限后重试。'); }
  },
  async download(url, target, size) {
    try { await powershell('download', url, target, size); }
    catch { throw new UpdateError('更新包下载失败，请检查网络后重试。'); }
  },
  async expand(archive, target) {
    try { await powershell('expand', archive, target); }
    catch { throw new UpdateError('更新包内容无效或解压失败。'); }
  },
};

function releaseVersion(release) {
  if (release?.draft !== false || release.prerelease !== false || !release.tag_name?.startsWith('v')) {
    throw new UpdateError('没有可识别的正式发布版。');
  }
  return version(release.tag_name.slice(1));
}

function updateAsset(assets) {
  const matches = Array.isArray(assets) ? assets.filter(item => item?.name === assetName) : [];
  if (matches.length !== 1) throw new UpdateError('此版本缺少可用的 Windows 应用更新包。');
  const asset = matches[0];
  if (asset.state !== 'uploaded' || !Number.isSafeInteger(asset.id) || asset.id < 1 ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > 64 * 1024 * 1024 ||
      !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw new UpdateError('更新包缺少有效的发布校验信息。');
  return { id: asset.id, size: asset.size, digest: asset.digest.slice(7) };
}

async function verifyDownload(file, asset) {
  if ((await stat(file)).size !== asset.size) throw new UpdateError('下载的更新包大小不匹配。');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== asset.digest) throw new UpdateError('更新包 SHA-256 校验失败，请重试。');
}

async function verifyBundle(directory, release) {
  if (await packageVersion(directory) !== release) throw new UpdateError('更新包内的版本与发布标签不匹配。');
  for (const file of required) {
    if (!(await stat(join(directory, file))).isFile()) throw new UpdateError('更新包中的程序文件不完整。');
  }
}

async function readOptional(path) {
  try { return (await readFile(path, 'utf8')).trim(); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export class WindowsUpdater {
  constructor({ installRoot = process.env.CODEX_PROXY_INSTALL_ROOT,
    appRoot = fileURLToPath(new URL('../', import.meta.url)), repository = 'Kingdo777/codex-proxy',
    transport = nativeTransport, platform = process.platform } = {}) {
    if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(repository)) throw new Error('Invalid update repository');
    this.appRoot = resolve(appRoot);
    this.installRoot = installRoot && resolve(installRoot);
    this.enabled = Boolean(this.installRoot && platform === 'win32');
    this.directory = this.installRoot && join(this.installRoot, '.codex-proxy-updates');
    this.api = 'https://api.github.com/repos/' + repository;
    this.transport = { ...nativeTransport, ...transport };
    this.phase = 'idle';
    this.available = null;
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
    const release = await this.transport.release(this.api + '/releases/latest');
    const latest = releaseVersion(release);
    if (!newer(latest, current)) {
      this.phase = 'current';
      return;
    }
    this.available = { version: latest, ...updateAsset(release.assets) };
    this.phase = 'available';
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
          await this.transport.download(this.api + '/releases/assets/' + update.id, archive, update.size);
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
