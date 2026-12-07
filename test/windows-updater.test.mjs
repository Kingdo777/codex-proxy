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
    'WebView2Loader.dll', 'src/http.mjs', 'src/windows-updater.mjs', 'src/windows-update.ps1', 'desktop/host.mjs',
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
