import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const windows = { skip: process.platform !== 'win32' };
const helper = fileURLToPath(new URL('../src/windows-update.ps1', import.meta.url));
const networkHelpers = fileURLToPath(new URL('../src/windows-update-network.ps1', import.meta.url));
const githubHosts = new Set(['api.github.com', 'github.com', 'release-assets.githubusercontent.com']);
const repo = '/fixture/repository/releases';
const api = 'https://api.github.com/repos' + repo;
const website = 'https://github.com' + repo;
const cdn = 'https://release-assets.githubusercontent.com';

async function powershell(source, variables = {}) {
  const binary = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = Buffer.from("$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n" + source, 'utf16le').toString('base64');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:https?_proxy|all_proxy|no_proxy|codex_proxy_update_token)$/i.test(name)));
  try {
    return await exec(binary, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
      { env: { ...env, ...variables }, windowsHide: true, timeout: 30_000 });
  } catch (error) {
    // EncodedCommand reports unhandled PowerShell errors as CLIXML. The helper's diagnostics are plain lines.
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return server.address().port;
}

// A short-lived certificate belongs exclusively to this test. Windows trust stores are never touched.
async function fixtureCertificate() {
  const { code, stdout, stderr } = await powershell(`
$rsa = [Security.Cryptography.RSA]::Create(2048)
$request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Codex Proxy test', $rsa,
  [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
$names = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
foreach ($name in @('api.github.com', 'github.com', 'release-assets.githubusercontent.com')) { $names.AddDnsName($name) }
$request.CertificateExtensions.Add($names.Build())
$cert = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-2), [DateTimeOffset]::UtcNow.AddMinutes(30))
@{pfx = [Convert]::ToBase64String($cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx, 'fixture'))
  der = [Convert]::ToBase64String($cert.RawData)} | ConvertTo-Json -Compress
$cert.Dispose()
$rsa.Dispose()`);
  assert.equal(code, undefined, stderr);
  return JSON.parse(stdout);
}

// Accept only the in-memory fixture certificate, with normal TLS hostname verification, in this child.
const pinFixture = `
Add-Type -TypeDefinition @'
using System;
using System.Net;
using System.Net.Security;
public static class UpdateTestPeer {
  public static void Pin(string der) {
    ServicePointManager.ServerCertificateValidationCallback = (sender, cert, chain, errors) =>
      cert != null && (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) == SslPolicyErrors.None &&
      Convert.ToBase64String(cert.GetRawCertData()) == der;
  }
}
'@
[UpdateTestPeer]::Pin($env:TEST_PEER_DER)
`;

async function defaultProxySentinel(t) {
  const attempts = [];
  const server = http.createServer((_req, res) => res.writeHead(503).end());
  server.on('connect', (req, socket) => {
    attempts.push(req.url);
    socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const port = await listen(t, server);
  t.after(() => assert.deepEqual(attempts, [], 'the Windows default route must not receive an explicit-proxy request'));
  return port;
}

async function invoke(port, defaultPort, operation, source, { der, destination, limit } = {}) {
  const command = `
[Net.WebRequest]::DefaultWebProxy = New-Object Net.WebProxy($env:TEST_DEFAULT_PROXY)
${der ? pinFixture : ''}
$options = @{ Operation = $env:TEST_OP; Source = $env:TEST_SOURCE }
if ($env:TEST_FILE) { $options.Destination = $env:TEST_FILE }
if ($env:TEST_LIMIT) { $options.Maximum = [long]$env:TEST_LIMIT }
& $env:TEST_HELPER @options`;
  return powershell(command, {
    HTTPS_PROXY: `http://fixture-user:fixture-password@127.0.0.1:${port}`,
    NO_PROXY: 'bypass-fixture.invalid', CODEX_PROXY_UPDATE_TOKEN: 'fixture-token',
    TEST_DEFAULT_PROXY: `http://127.0.0.1:${defaultPort}`,
    TEST_HELPER: helper, TEST_OP: operation, TEST_SOURCE: source, TEST_PEER_DER: der ?? '',
    TEST_FILE: destination ?? '', TEST_LIMIT: String(limit ?? ''),
  });
}

test('Windows release metadata and both download routes traverse a loopback proxy on each redirect', windows, async t => {
  const cert = await fixtureCertificate();
  const bytes = Buffer.from([0x50, 0x4b, 0, 0xd2, 0xbf, 0xff]);
  const sums = 'a'.repeat(64) + '  CodexProxy-app-update.zip\n';
  const latest = { tag_name: 'v1.2.3', assets: [] };
  const requests = [];
  const origin = https.createServer({ pfx: Buffer.from(cert.pfx, 'base64'), passphrase: 'fixture' }, (req, res) => {
    requests.push({ host: req.headers.host, path: req.url, token: req.headers.authorization, accept: req.headers.accept });
    const redirect = location => { res.writeHead(302, { Location: location }); res.end(); };
    if (req.url === '/repos' + repo + '/latest') return res.end(JSON.stringify(latest));
    if (req.url === repo + '/latest/download/SHA256SUMS.txt') return redirect(website + '/download/v1.2.3/SHA256SUMS.txt');
    if (req.url === repo + '/download/v1.2.3/SHA256SUMS.txt') return redirect(cdn + '/sums');
    if (req.url === '/sums') return res.end(sums);
    if (req.url === '/repos' + repo + '/assets/1' || req.url === repo + '/download/v1.2.3/CodexProxy-app-update.zip') {
      return redirect(cdn + '/archive');
    }
    if (req.url === '/archive') return res.end(bytes);
    res.writeHead(404).end();
  });
  const originPort = await listen(t, origin);
  const connections = [];
  const proxy = http.createServer((_req, res) => res.writeHead(405).end());
  proxy.on('connect', (req, client, head) => {
    connections.push(req.url);
    if (![...githubHosts].some(host => host + ':443' === req.url)) return client.destroy();
    // Every accepted destination maps to the one local fixture, without DNS or external traffic.
    const upstream = net.connect(originPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.once('close', () => upstream.destroy());
  });
  const port = await listen(t, proxy);
  const defaultPort = await defaultProxySentinel(t);
  const dir = await mkdtemp(join(tmpdir(), 'update-loopback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = async (operation, url, extra) => {
    const result = await invoke(port, defaultPort, operation, url, { der: cert.der, ...extra });
    assert.equal(result.code, undefined, result.stderr);
    return result.stdout;
  };
  assert.deepEqual(JSON.parse(await run('metadata', api + '/latest')), latest);
  const checked = JSON.parse(await run('checksums', website + '/latest/download/SHA256SUMS.txt'));
  assert.deepEqual(checked, { tag: 'v1.2.3', checksums: sums });
  const first = join(dir, 'api.zip');
  const second = join(dir, 'website.zip');
  await run('download', api + '/assets/1', { destination: first, limit: bytes.length });
  await run('downloadBounded', website + '/download/v1.2.3/CodexProxy-app-update.zip',
    { destination: second, limit: bytes.length + 10 });
  assert.deepEqual(await readFile(first), bytes);
  assert.deepEqual(await readFile(second), bytes);
  assert.deepEqual(new Set(connections), new Set([...githubHosts].map(host => host + ':443')));
  assert.equal(requests.length, 8);
  for (const req of requests) {
    assert.equal(req.token, req.host === 'api.github.com' ? 'Bearer fixture-token' : undefined);
    assert.equal(req.accept, req.path.endsWith('/latest') ? 'application/vnd.github+json' : 'application/octet-stream');
  }
});

test('metadata and download report proxy authentication failures and their configuration source without credentials', windows, async t => {
  const connects = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    connects.push(req.url);
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  const port = await listen(t, proxy);
  const defaultPort = await defaultProxySentinel(t);
  const dir = await mkdtemp(join(tmpdir(), 'update-proxy-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const op of ['metadata', 'download']) {
    const url = api + (op === 'metadata' ? '/latest' : '/assets/1');
    const result = await invoke(port, defaultPort, op, url, { destination: join(dir, 'none.zip') });
    assert.notEqual(result.code, undefined);
    assert.match(result.stderr, /CODEX_UPDATE_ERROR PROXY 407 HTTPS_PROXY/);
    assert.doesNotMatch(result.stderr + result.stdout, /fixture-(?:user|password|token)|127\.0\.0\.1|api\.github\.com/);
  }
  assert.deepEqual(connects, ['api.github.com:443', 'api.github.com:443']);
});

test('Windows release proxy resolution honors process then user settings, NO_PROXY boundaries and system fallback', windows, async () => {
  const result = await powershell(`
. $env:TEST_NETWORK
$saved = @{}
function Get-UpdateEnvironment($Name, $Target) { return $saved["$Target/$Name"] }
function Get-UpdateSystemProxy { return New-Object Net.WebProxy('http://system.invalid:8000') }
$url = [Uri]'https://api.github.com/releases'
function Selected {
  $r = Resolve-UpdateProxy $url
  if ($r.Kind -eq 'proxy') { return $r.Uri.Host }
  if ($r.Kind -eq 'system') { return $r.Proxy.Address.Host }
  return $r.Kind
}
$cases = @()
$saved['User/HTTPS_PROXY'] = 'http://user.invalid'
$saved['Process/ALL_PROXY'] = 'socks5://all.invalid'
$cases += Selected
$saved['Process/HTTP_PROXY'] = 'http://http.invalid'
$cases += Selected
$saved['Process/HTTPS_PROXY'] = 'https://https.invalid'
$cases += Selected
$saved['Process/NO_PROXY'] = 'ithub.com,.github.com:80'
$cases += Selected
$saved['Process/NO_PROXY'] = '.github.com:443'
$cases += Selected
$saved.Remove('Process/NO_PROXY')
$saved['User/NO_PROXY'] = '*'
$cases += Selected
$saved.Clear()
$saved['User/HTTPS_PROXY'] = 'http://user.invalid'
$cases += Selected
$saved.Clear()
$cases += Selected
$cases | ConvertTo-Json -Compress`, { TEST_NETWORK: networkHelpers });
  assert.equal(result.code, undefined, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),
    ['all.invalid', 'http.invalid', 'https.invalid', 'https.invalid', 'direct', 'direct', 'user.invalid', 'system.invalid']);
});
