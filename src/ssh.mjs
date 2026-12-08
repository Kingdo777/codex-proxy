import { isIP } from 'node:net';

export function validateSshTarget(value) {
  const invalid = () => { throw new Error('请输入 SSH 配置中的 Host 别名、主机名或 user@host。自定义端口请单独填写。'); };
  if (typeof value !== 'string') invalid();
  const target = value.trim();
  const parts = target.split('@');
  if (parts.length > 2 || (parts.length === 2 && !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(parts[0]))) invalid();
  const host = parts.at(-1);
  if (host.length > 253 || !host.length) invalid();
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(host) &&
      !(isIP(host) === 6 || (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1,-1)) === 6))) invalid();
  return target;
}

export const socketProbe = 'test -S "${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"';

export function sshRunner(spawnProcess, { target, port, identity }, platform) {
  const options = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none'];
  if (port != null) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口无效。');
    options.push('-p', String(port));
  }
  if (identity != null) {
    if (typeof identity !== 'string' || /[\0\r\n]/.test(identity)) throw new Error('SSH 身份文件路径无效。');
    options.push('-i', identity);
  }
  options.push('--', validateSshTarget(target));
  // OpenSSH sends one command string to the remote shell. Every possible
  // command is fixed here; user names, paths and RPC data never enter it.
  const commands = { probe:socketProbe, stdio:'exec codex app-server', proxy:'exec codex app-server proxy' };
  return operation => spawnProcess(platform === 'win32' ? 'ssh.exe' : 'ssh', [...options, commands[operation]], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
}
