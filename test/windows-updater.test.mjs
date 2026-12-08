import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { WindowsUpdater } from '../src/windows-updater.mjs';

const run = promisify(execFile);
const bytes = Buffer.from('release payload');
const checksum = file => 'sha256:' + createHash('sha256').update(file).digest('hex');

async function bundle(directory, version) {
  const files = ['CodexProxy.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll',
    'WebView2Loader.dll', 'src/http.mjs', 'src/windows-updater.mjs', 'src/windows-update.ps1', 'src/windows-update-network.ps1', 'desktop/host.mjs',
    'package.json', 'server.mjs', 'public/index.html'];
  for (const file of files) {
    await mkdir(dirname(join(directory, file)), { recursive: true });
    const data = file === 'package.json' ? JSON.stringify({ name: 'codex-proxy', version }) : 'test file ' + file;
    await writeFile(join(directory, file), data);
  }
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'proxy-update-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const installRoot = join(directory, 'install');
  await bundle(installRoot, '0.1.9');
  const release = { tag_name: 'v0.1.10', draft: false, prerelease: false, assets: [
    { name: 'CodexProxy-app-update.zip', size: bytes.length, digest: checksum(bytes), id: 123, state: 'uploaded' },
  ] };
  const transport = {
    release: async url => { assert.equal(url, 'https://api.github.com/repos/Kingdo777/codex-proxy/releases/latest'); return release; },
    download: async (url, target) => {
      assert.equal(url, 'https://api.github.com/repos/Kingdo777/codex-proxy/releases/assets/123');
      await writeFile(target, bytes);
    },
    expand: async (_archive, files) => bundle(files, '0.1.10'),
  };
  const updater = overrides => new WindowsUpdater({ platform: 'win32', installRoot, appRoot: installRoot, transport, ...overrides });
  return { directory, installRoot, release, transport, updater };
}

const publicReleases = 'https://github.com/Kingdo777/codex-proxy/releases';
const appZip = 'CodexProxy-app-update.zip';
const sums = checksum(bytes).slice(7) + '  ' + appZip + '\r\n';
const helperFailure = marker => Object.assign(new Error('unsafe helper exception'), { stderr: marker + '\r\n' });

test('rate-limited clients pin the public checksum and download to the same release, and verify SHA-256 before activation', async t => {
  const f = await fixture(t);
  const operations = [];
  let payload = Buffer.from('corrupt download');
  const runHelper = async (operation, source, dest, max) => {
    operations.push(operation);
    if (operation === 'metadata') throw helperFailure('CODEX_UPDATE_ERROR RATE_LIMIT 403');
    if (operation === 'checksums') {
      assert.equal(source, publicReleases + '/latest/download/SHA256SUMS.txt');
      assert.equal(max, 16 * 1024);
      return JSON.stringify({ tag: 'v0.1.10', checksums: sums });
    }
    assert.equal(operation, 'downloadBounded');
    assert.equal(source, publicReleases + '/download/v0.1.10/' + appZip);
    assert.equal(max, 64 * 1024 * 1024);
    await writeFile(dest, payload);
  };
  const updater = f.updater({ runHelper, transport: { expand: f.transport.expand } });
  assert.equal((await updater.check()).status, 'available');
  assert.deepEqual(operations, ['metadata', 'checksums']);
  assert.match((await updater.install()).message, /SHA-256/);
  await assert.rejects(access(join(f.installRoot, '.codex-proxy-updates', 'current')), { code: 'ENOENT' });
  payload = bytes;
  assert.equal((await updater.install()).status, 'ready');
  assert.deepEqual(operations, ['metadata', 'checksums', 'downloadBounded', 'downloadBounded']);
});

test('the public fallback rejects duplicate or invalid hashes and nonrelease tags; invalid API records do not trigger it', async t => {
  const f = await fixture(t);
  let primary = null, fallback, tries = 0;
  const runHelper = async operation => {
    if (operation === 'metadata') {
      if (primary) return primary;
      throw helperFailure('CODEX_UPDATE_ERROR RATE_LIMIT 429');
    }
    assert.equal(operation, 'checksums');
    tries++;
    return JSON.stringify(fallback);
  };
  const updater = f.updater({ runHelper, transport: {} });
  for (const manifest of [
    { tag: 'v0.1.10-rc.2', checksums: sums },
    { tag: 'v0.1.10', checksums: sums + sums },
    { tag: 'v0.1.10', checksums: 'invalid  ' + appZip },
  ]) {
    fallback = manifest;
    const state = await updater.check();
    assert.equal(state.status, 'error');
    assert.match(state.message, /HTTP 429/);
    assert.match(state.message, /编号无效|SHA-256/);
  }
  fallback = { tag: 'v0.1.8', checksums: sums };
  assert.equal((await updater.check()).status, 'current');
  primary = JSON.stringify({ ...f.release, assets: [] });
  assert.match((await updater.check()).message, /缺少可用的 Windows 应用更新包/);
  primary = '<html>gateway</html>';
  assert.match((await updater.check()).message, /发布信息格式无效/);
  assert.equal(tries, 4);
});

test('asset API failures reuse the API digest and exact size on the pinned public URL after a partial download', async t => {
  const f = await fixture(t);
  let body = Buffer.from('short');
  const updater = f.updater({ transport: { release: f.transport.release, expand: f.transport.expand },
    runHelper: async (operation, url, target, max) => {
      assert.equal(max, bytes.length);
      if (operation === 'download') {
        await writeFile(target, 'partial');
        throw helperFailure('CODEX_UPDATE_ERROR NETWORK');
      }
      assert.equal(operation, 'downloadBounded');
      assert.equal(url, publicReleases + '/download/v0.1.10/' + appZip);
      await writeFile(target, body, { flag: 'wx' });
    } });
  assert.match((await updater.install()).message, /大小不匹配/);
  body = bytes;
  assert.equal((await updater.install()).status, 'ready');
});

test('diagnostics distinguish proxy authentication, TLS, credentials, absent releases and blocked API without leaking helper text', async t => {
  const f = await fixture(t);
  let code, fallbackCount = 0;
  const updater = f.updater({ transport: {}, runHelper: async operation => {
    if (operation === 'checksums') {
      fallbackCount++;
      throw helperFailure('CODEX_UPDATE_ERROR DNS');
    }
    throw helperFailure(code);
  } });
  for (const [marker, expected] of [
    ['PROXY 407', /HTTP 407.*代理要求身份验证/],
    ['PROXY 407 HTTPS_PROXY', /HTTP 407.*本次使用 HTTPS_PROXY/],
    ['PROXY HTTP_PROXY', /本次使用 HTTP_PROXY/],
    ['PROXY ALL_PROXY', /本次使用 ALL_PROXY/],
    ['TLS WINDOWS', /TLS 验证失败.*Windows 系统代理设置/],
    ['TLS NO_PROXY', /本次连接按 NO_PROXY 直连/],
    ['PROXY', /HTTPS_PROXY.*Windows 代理设置/],
    ['TLS', /TLS 验证失败/],
    ['NOT_FOUND 404', /HTTP 404.*未在 GitHub 找到/],
    ['AUTH 401', /HTTP 401.*令牌/],
    ['REDIRECT', /无法验证的下载地址/],
    ['SIZE', /大小/],
  ]) {
    code = 'CODEX_UPDATE_ERROR ' + marker;
    assert.match((await updater.check()).message, expected);
  }
  for (const unsafe of ['bad credentials at https://username:private@proxy.local/path?token=secret',
    'CODEX_UPDATE_ERROR PROXY 407 secret', 'CODEX_UPDATE_ERROR TLS WINDOWS\nsecret']) {
    code = unsafe;
    const unknown = await updater.check();
    assert.match(unknown.message, /未返回可识别的结果/);
    assert.doesNotMatch(unknown.message, /private|secret|username|unsafe helper exception/);
  }
  assert.equal(fallbackCount, 0);
  code = 'CODEX_UPDATE_ERROR AUTH 403';
  const denied = await updater.check();
  assert.match(denied.message, /HTTP 403.*拒绝访问/);
  assert.match(denied.message, /域名解析失败/);
  assert.equal(fallbackCount, 1);
});

test('staged releases through 0.1.3 remain readable and newer releases require the separate network helper', async t => {
  const f = await fixture(t);
  await bundle(f.installRoot, '0.1.2');
  const updates = join(f.installRoot, '.codex-proxy-updates');
  for (const tag of ['0.1.3', '0.1.4']) {
    const stage = join(updates, 'versions', tag);
    await bundle(stage, tag);
    await writeFile(join(updates, 'current'), tag);
    await rm(join(stage, 'src', 'windows-update-network.ps1'));
    const state = await f.updater().status();
    if (tag === '0.1.3') assert.equal(state.status, 'ready');
    else {
      assert.equal(state.status, 'error');
      assert.match(state.message, /更新包中的程序文件不完整/);
    }
  }
});

test('desktop checks release tags numerically and installs only after an explicit request; the next launch uses the new version', async t => {
  const f = await fixture(t);
  const updater = f.updater();
  assert.equal((await updater.status()).status, 'idle');
  const check = await updater.check();
  assert.equal(check.currentVersion, '0.1.9');
  assert.equal(check.latestVersion, '0.1.10');
  assert.equal(check.status, 'available');
  const updates = join(f.installRoot, '.codex-proxy-updates');
  await assert.rejects(access(updates), { code: 'ENOENT' });
  const [a, b] = await Promise.all([updater.install(), updater.install()]);
  assert.equal(a.status, 'ready');
  assert.deepEqual(a, b);
  assert.equal((await readFile(join(updates, 'current'), 'utf8')).trim(), '0.1.10');
  assert.equal((await f.updater().status()).status, 'ready');
  const restarted = f.updater({ appRoot: join(updates, 'versions', '0.1.10') });
  assert.equal((await restarted.check()).status, 'current');
  f.release.tag_name = 'v0.1.8';
  assert.equal((await restarted.install()).status, 'current');
  const source = f.updater({ installRoot: '' });
  assert.equal((await source.install()).status, 'disabled');
});

test('corrupt downloads, incorrect internal versions, and incomplete release metadata leave the activation pointer unchanged', async t => {
  const f = await fixture(t);
  const pointer = join(f.installRoot, '.codex-proxy-updates', 'current');
  const updater = f.updater();
  f.release.assets[0].digest = 'sha256:' + '0'.repeat(64);
  assert.equal((await updater.check()).status, 'available');
  assert.match((await updater.install()).message, /SHA-256/);
  await assert.rejects(access(pointer), { code: 'ENOENT' });
  f.release.assets[0].digest = checksum(bytes);
  const wrong = f.updater({ transport: { ...f.transport, expand: (_archive, dir) => bundle(dir, '0.1.11') } });
  assert.match((await wrong.install()).message, /版本与发布标签不匹配/);
  await assert.rejects(access(pointer), { code: 'ENOENT' });
  const digest = f.release.assets[0].digest;
  delete f.release.assets[0].digest;
  assert.equal((await updater.check()).status, 'error');
  f.release.assets[0].digest = digest;
  assert.equal((await updater.install()).status, 'ready');
});

test('the Windows archive helper expands the shipped layout and refuses to replace the shared Node runtime', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const input = join(f.directory, 'payload');
  const zip = join(f.directory, 'application.zip');
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await bundle(input, '0.1.10');
  const makeZip = async () => {
    await rm(zip, { force: true });
    await run(shell, ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:TEST_BUNDLE_ROOT,$env:TEST_BUNDLE_ZIP)'],
    { windowsHide: true, env: { ...process.env, TEST_BUNDLE_ROOT: input, TEST_BUNDLE_ZIP: zip } });
    const file = await readFile(zip);
    f.release.assets[0].size = file.length;
    f.release.assets[0].digest = checksum(file);
  };
  const transport = { release: f.transport.release, download: (_url, target) => cp(zip, target) };
  await mkdir(join(input, 'runtime'));
  await writeFile(join(input, 'runtime', 'node.exe'), 'excluded from application updates');
  await makeZip();
  assert.match((await f.updater({ transport }).install()).message, /解压失败/);
  await rm(join(input, 'runtime'), { recursive: true });
  await makeZip();
  assert.equal((await f.updater({ transport }).install()).status, 'ready');
});
