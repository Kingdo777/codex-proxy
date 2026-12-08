import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CodexClient } from './codex.mjs';
import { SharedControlClient } from './shared-codex.mjs';

const run = promisify(execFile);

export function createLocalCodexClient({
  executable = process.env.CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex',
  endpoint = process.env.CODEX_APP_SERVER_URL,
  tokenFile = process.env.CODEX_APP_SERVER_TOKEN_FILE,
  spawnProcess = spawn, runCommand = run,
} = {}) {
  if (endpoint) return new CodexClient({ executable, endpoint, tokenFile, spawnProcess });
  return new SharedControlClient({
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
