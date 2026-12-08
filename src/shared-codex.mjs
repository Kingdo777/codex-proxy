import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { CodexClient } from './codex.mjs';

// The official CLI proxy copies raw WebSocket bytes to the user's control
// socket. Keep credentials and socket permissions inside that CLI process.
function bridgeToControlSocket(startProxy) {
  const route = '/' + randomUUID();
  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  let closeTunnel;
  const close = () => {
    server.close();
    closeTunnel?.();
  };
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== route) return socket.destroy();
    server.close(); // Only our one transport may use this ephemeral listener.
    let proxy;
    try { proxy = startProxy(); } catch { socket.destroy(); return; }
    closeTunnel = () => {
      socket.destroy();
      if (!proxy.killed && proxy.exitCode == null) proxy.kill();
    };
    socket.once('close', closeTunnel);
    socket.once('error', closeTunnel);
    proxy.once('error', closeTunnel);
    proxy.once('close', () => socket.destroy());
    proxy.stdin.on('error', closeTunnel);
    let handshake = 'GET / HTTP/1.1\r\n';
    const headers = request.rawHeaders;
    for (let i = 0; i < headers.length; i += 2) handshake += headers[i] + ': ' + headers[i + 1] + '\r\n';
    proxy.stdin.write(handshake + '\r\n');
    if (head.length) proxy.stdin.write(head);
    socket.pipe(proxy.stdin);
    proxy.stdout.pipe(socket);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({close, endpoint:'ws://127.0.0.1:' + server.address().port + route}));
  });
}

export class SharedControlClient extends CodexClient {
  constructor({ hasControl, startProxy, errorMessage, ...options }) {
    super({ ...options, endpoint:null, tokenFile:null });
    this.hasControl = hasControl;
    this.startProxy = startProxy;
    this.errorMessage = errorMessage;
  }

  async connect() {
    if (this.closed) throw new Error('该连接已关闭。');
    if (!this.connecting) this.connecting = this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async open() {
    try {
      if (this.ready) return await this.ready;
      if (await this.hasControl()) {
        if (this.closed) throw new Error('该连接已关闭。');
        const bridge = await bridgeToControlSocket(this.startProxy);
        if (this.closed) { bridge.close(); throw new Error('该连接已关闭。'); }
        this.bridge = bridge;
        this.endpoint = bridge.endpoint;
        try { return await super.connect(); }
        catch {
          // The daemon may have stopped after the probe. Only initialization
          // has been attempted, so switching here cannot repeat a user request.
          this.releaseBridge();
        }
      }
      if (this.closed) throw new Error('该连接已关闭。');
      return await super.connect();
    } catch (cause) {
      if (this.errorMessage && !this.closed) throw new Error(this.errorMessage, { cause });
      throw cause;
    }
  }

  releaseBridge() {
    this.bridge?.close();
    this.bridge = null;
    this.endpoint = null;
  }

  disconnect(transport, error) {
    if (transport === this.transport) this.releaseBridge();
    super.disconnect(transport, error);
  }

  close() {
    this.closed = true;
    this.releaseBridge();
    super.close();
  }
}
