import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { CodexClient } from './codex.mjs';
import { SharedControlClient } from './shared-codex.mjs';

const run = promisify(execFile);

class LocalControlClient extends SharedControlClient {
  // Keep multi-step mutations on one server, including the gaps between RPCs.
  // sendTurn, compactThread and setModel have their own in-flight maps.
  writes = 0;

  async write(method,args) {
    this.writes++;
    try { return await method.apply(this,args); }
    finally { this.writes--; }
  }

  createProject(...args) { return this.write(super.createProject,args); }
  createThread(...args) { return this.write(super.createThread,args); }
  forkThread(...args) { return this.write(super.forkThread,args); }
  steerTurn(...args) { return this.write(super.steerTurn,args); }
  interruptTurn(...args) { return this.write(super.interruptTurn,args); }

  // A separately started Desktop can bring up its own shared service after
  // our initial daemon probe failed. Never replay the rejected submission.
  onWriterConflict() {
    const home = this.serverInfo?.codexHome;
    if (!this.endpoint && this.serverInfo?.platformFamily === 'windows' &&
        typeof home === 'string' && win32.isAbsolute(home)) {
      this.conflictTransport = this.transport;
    }
  }

  async open() {
    const source = this.conflictTransport;
    if (!source || source !== this.transport) {
      this.conflictTransport = null;
      return super.open();
    }
    const idle = () => !this.closed && source === this.transport && !this.endpoint && !this.writes &&
      ![this.requests,this.turns,this.compactions,this.modelChanges,this.observers,
        this.statusRequests,this.usageReads].some(map => map.size);
    if (idle()) {
      this.conflictTransport = null;
      const home = this.serverInfo.codexHome;
      try {
        if (await this.hasControl() && idle()) {
          await this.tryControlHandoff(info => idle() && info?.platformFamily === 'windows' &&
            info.codexHome === home);
        }
      } catch { /* A failed secondary probe leaves the original connection usable. */ }
      if (this.closed) throw new Error('该连接已关闭。');
      // A write or observation can begin while the control socket is opening.
      if (this.transport === source && !idle()) this.conflictTransport = source;
    }
    return super.open();
  }
}

export function createLocalCodexClient({
  executable = process.env.CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex',
  endpoint = process.env.CODEX_APP_SERVER_URL,
  tokenFile = process.env.CODEX_APP_SERVER_TOKEN_FILE,
  spawnProcess = spawn, runCommand = run,
} = {}) {
  if (endpoint) return new CodexClient({ executable, endpoint, tokenFile, spawnProcess });
  return new LocalControlClient({
    executable, spawnProcess,
    hasControl: async () => {
      try {
        // On Windows the default control socket is not an ordinary socket file
        // in Node. This command contacts it without starting or changing a daemon.
        const {stdout} = await runCommand(executable, ['app-server','daemon','version'], {
          windowsHide:true, timeout:3500, maxBuffer:32768, encoding:'utf8',
        });
        return JSON.parse(stdout).status === 'running';
      } catch { return false; }
    },
    startProxy: () => spawnProcess(executable, ['app-server','proxy'], { windowsHide:true, stdio:['pipe','pipe','ignore'] }),
  });
}

// Explorer launches the proxy without the environment supplied by Codex Desktop.
export async function localCodexExecutable() {
  const configured = process.env.CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH;
  if (configured || process.platform !== 'win32' || process.env.CODEX_APP_SERVER_URL) return configured || 'codex';
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const target = arch + '-pc-windows-msvc';
  for (const entry of (process.env.PATH || '').split(';').filter(Boolean)) {
    const dir = entry.replace(/^"|"$/g, '');
    const npmPackage = join(dir, 'node_modules', '@openai', 'codex');
    const native = join('vendor', target, 'codex', 'codex.exe');
    const candidates = [join(dir, 'codex.exe'), join(npmPackage, native),
      join(npmPackage, 'node_modules', '@openai', 'codex-win32-' + process.arch, native)];
    const found = candidates.find(existsSync);
    if (found) return found;
  }
  try {
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex).InstallLocation'],
    { windowsHide: true, timeout: 8000 });
    for (const path of stdout.trim().split(/\r?\n/).filter(Boolean)) {
      const binary = join(path, 'app', 'resources', 'codex.exe');
      if (existsSync(binary)) return binary;
    }
  } catch { /* The CLI can also be installed independently of the Store app. */ }
  return 'codex';
}
