import { homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createLocalCodexClient, localCodexExecutable } from './src/windows-codex.mjs';
import { WindowsUpdater } from './src/windows-updater.mjs';
import { CodexConnections } from './src/connections.mjs';
import { Store } from './src/store.mjs';
import { OfficeWorker } from './src/office.mjs';
import { adminServer, callbackServer } from './src/http.mjs';
import { createSimulatorAgent } from './src/simulator-agent.mjs';
import { createWorkbench } from './src/workbench/index.mjs';

function port(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('无效的端口设置 ' + name);
  return value;
}

function callbackBase(portNumber) {
  if (process.env.CODEX_PROXY_PUBLIC_URL) {
    const url = new URL(process.env.CODEX_PROXY_PUBLIC_URL);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('CODEX_PROXY_PUBLIC_URL 需要完整的 HTTP 或 HTTPS 对外地址。');
    }
    return url.href.replace(/\/+$/, '');
  }
  const addresses = Object.values(networkInterfaces()).flat().filter(item => item.family === 'IPv4' && !item.internal);
  const ip = addresses.find(item => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address)) ?? addresses[0];
  return 'http://' + (ip?.address || '127.0.0.1') + ':' + portNumber;
}

async function listen(server, portNumber, host) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(portNumber, host, () => { server.off('error', reject); resolve(); });
  });
}

function close(server) {
  return new Promise(resolve => {
    if (!server.listening) return resolve();
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function waitForShutdown(pending, milliseconds) {
  let timer;
  try {
    await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, milliseconds); })]);
  } finally { clearTimeout(timer); }
}

async function main() {
  const adminPort = port('CODEX_PROXY_PORT', 4317);
  const webhookPort = port('CODEX_PROXY_CALLBACK_PORT', 4318);
  const callbackOrigin = callbackBase(webhookPort);
  const dataDir = process.env.CODEX_PROXY_DATA_DIR || (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || homedir(), 'codex-proxy')
    : join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'codex-proxy'));
  const codex = createLocalCodexClient({ executable: await localCodexExecutable() });
  const updater = new WindowsUpdater();
  const transportSessionId = process.env.CODEX_PROXY_OFFICE_TRANSPORT_SESSION_ID;
  const store = new Store(dataDir, {officeTransportSessionId:transportSessionId});
  const connections = new CodexConnections({ localClient: codex, store });
  const worker = new OfficeWorker(store, connections);
  const sendSimulatorCommand = createSimulatorAgent({ codex: connections, store });
  if (transportSessionId) {
    worker.enableTransport(transportSessionId,sendSimulatorCommand);
  }
  const workbench = createWorkbench({ sendSimulatorCommand, dataDir });
  const admin = adminServer({ store, codex: connections, worker, callbackOrigin, updater, workbench, sendSimulatorCommand });
  const callback = callbackServer({ store, worker });
  try {
    await listen(admin, adminPort, '127.0.0.1');
    await listen(callback, webhookPort, '0.0.0.0');
    worker.start();
  } catch (error) {
    await Promise.all([close(admin), close(callback)]);
    sendSimulatorCommand.dispose();
    store.close();
    throw error;
  }
  console.log('Codex Proxy 设置页 http://127.0.0.1:' + adminPort + '/settings/robot');
  console.log('办公软件回调端口 ' + webhookPort + '，完整地址可在设置页复制。');
  let stopping = false;
  const desktopOwned = process.env.CODEX_PROXY_DESKTOP_HOST === '1';
  async function stop(drain = false) {
    if (stopping) return;
    stopping = true;
    sendSimulatorCommand.dispose();
    const stopped = worker.stop();
    const serversClosed = Promise.all([close(admin), close(callback)]);
    const updateStopped = updater.stop();
    try {
      // Give almost-finished jobs time to save replies. Unconfirmed jobs are
      // already durable and Store.recover() reconciles them without replay.
      if (drain) await waitForShutdown(stopped, 1500);
      const cleanup = Promise.all([serversClosed, connections.close(), stopped, updateStopped, workbench.close()]);
      if (desktopOwned) await waitForShutdown(cleanup, 2500);
      else await cleanup;
    } finally {
      store.close();
      // This is our dedicated desktop child. An unrelated HTTP request or OS
      // pipe must not hold the window open after the queues have been flushed.
      if (desktopOwned) process.exit(0);
    }
  }
  process.on('SIGINT', () => stop());
  process.on('SIGTERM', () => stop());
  if (desktopOwned) {
    const control = createInterface({ input: process.stdin, crlfDelay: Infinity });
    control.on('line', line => { if (line.trim() === 'shutdown') void stop(true); });
    control.once('close', () => stop(true));
    process.stdin.once('error', () => stop(true));
  }
}

main().catch(error => {
  let message = error.message;
  if (error.code === 'EADDRINUSE') message = '端口已被占用，请检查是否已有代理在运行或调整端口设置。';
  if (error.errcode === 5) message = '数据目录已被占用，请检查是否已有代理在运行。';
  console.error('Codex Proxy 启动失败。' + message);
  process.exitCode = 1;
});
