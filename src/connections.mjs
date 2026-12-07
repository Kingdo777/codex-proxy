import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { CodexClient } from './codex.mjs';

const wslPrefix = 'remote-wsl:';
const desktopProjectPrefix = 'desktop-wsl-root:';

function wslRoot(value) {
  const match = typeof value === 'string' && value.replaceAll('\\', '/')
    .match(/^\/\/(?:\?\/UNC\/)?(?:wsl\$|wsl\.localhost)\/([^/]+)(\/.*)?$/i);
  return match ? { distro: match[1], path: posix.normalize(match[2] || '/') } : null;
}

function parseConnections(file) {
  if (!file) return [];
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('无法读取 CODEX_PROXY_CONNECTIONS_FILE，请检查文件路径和 JSON 格式。'); }
  if (!Array.isArray(data?.connections)) throw new Error('远程连接文件需要 connections 数组。');
  const ids = new Set(['local']);
  return data.connections.map((row, index) => {
    const fail = message => { throw new Error('远程连接第 ' + (index+1) + ' 项：' + message); };
    if (typeof row?.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(row.id) || ids.has(row.id)) {
      fail('id 必须唯一，使用字母、数字、点、短横线或下划线；local 已保留。');
    }
    ids.add(row.id);
    if (typeof row.name !== 'string' || !row.name.trim() || /[\r\n]/.test(row.name)) fail('请提供单行连接名称。');
    let url;
    try { url = new URL(row.url); } catch { fail('请提供有效的 WebSocket URL。'); }
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) {
      fail('URL 需要使用 ws:// 或 wss://，凭据请通过 tokenFile 提供。');
    }
    if (row.tokenFile != null && (typeof row.tokenFile !== 'string' || !row.tokenFile.trim())) fail('tokenFile 需要文件路径。');
    return { id: row.id, name: row.name.trim(), endpoint: url.href, tokenFile: row.tokenFile ? resolve(dirname(file), row.tokenFile) : null };
  });
}

class WslClient extends CodexClient {
  constructor(distro, spawnProcess) {
    const run = args => spawnProcess('wsl.exe', ['--distribution',distro,'--cd','~','--exec',...args], {
      windowsHide:true, stdio:['pipe','pipe','ignore'],
    });
    super({
      endpoint: null,
      tokenFile: null,
      executable: 'codex',
      spawnProcess: () => run(['codex','app-server']),
    });
    this.distro = distro;
    this.run = run;
  }

  async prepareTransport() {
    // The official "proxy" copies raw WebSocket bytes to a Unix socket. The
    // direct Linux app-server instead speaks newline-delimited JSON over stdio.
    const probe=this.run(['sh','-c','test -S "${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"']);
    const shared=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{probe.kill();reject(new Error('WSL 启动超时。'));},10_000);
      probe.once('error',e=>{clearTimeout(timer);reject(e);});
      probe.once('close',code=>{clearTimeout(timer);resolve(code===0);});
    });
    if (this.closed) throw new Error('Codex 代理已关闭。');
    if (!shared) return;
    const route='/'+randomUUID();
    const bridge=createServer((_req,res)=>{res.writeHead(404);res.end();});
    bridge.on('upgrade',(request,socket,head)=>{
      if (request.url!==route) return socket.destroy();
      const tunnel=this.run(['codex','app-server','proxy']);
      const close=()=>{socket.destroy();tunnel.kill();};
      socket.once('close',()=>tunnel.kill());
      socket.once('error',close);
      tunnel.once('error',close);
      tunnel.once('close',()=>socket.destroy());
      tunnel.stdin.on('error',close);
      const headers=request.rawHeaders;
      let handshake='GET / HTTP/1.1\r\n';
      for (let i=0;i<headers.length;i+=2) handshake+=headers[i]+': '+headers[i+1]+'\r\n';
      tunnel.stdin.write(handshake+'\r\n');
      if (head.length) tunnel.stdin.write(head);
      socket.pipe(tunnel.stdin);
      tunnel.stdout.pipe(socket);
    });
    await new Promise((resolve,reject)=>{
      bridge.once('error',reject);
      bridge.listen(0,'127.0.0.1',resolve);
    });
    if (this.closed) { bridge.close(); throw new Error('Codex 代理已关闭。'); }
    this.bridge=bridge;
    this.endpoint='ws://127.0.0.1:'+bridge.address().port+route;
  }

  async connect() {
    try {
      if (!this.ready) this.preparing ??= this.prepareTransport();
      await this.preparing;
      await super.connect();
    }
    catch (cause) { throw new Error('无法连接 WSL ' + this.distro + ' 的 Codex。请确认发行版可用、其中已安装 Codex CLI 且已登录。', { cause }); }
    finally { this.preparing=null; }
  }

  disconnect(transport,error) {
    if (transport===this.transport) {
      this.bridge?.close();
      this.bridge=null;
      this.endpoint=null;
    }
    super.disconnect(transport,error);
  }

  close() {
    this.closed=true;
    this.bridge?.close();
    super.close();
  }
}

export class CodexConnections {
  constructor({
    localClient = new CodexClient(),
    configFile = process.env.CODEX_PROXY_CONNECTIONS_FILE,
    desktopStateFile = join(process.env.CODEX_HOME || join(homedir(), '.codex'), '.codex-global-state.json'),
    platform = process.platform,
    createClient = options => new CodexClient(options),
    spawnProcess = spawn,
    store,
  } = {}) {
    this.store = store;
    this.entries = new Map();
    this.views = new Map();
    this.desktopRoots = new Map();
    this.uncRoots = new Map();
    this.local = localClient;
    this.spawnProcess = spawnProcess;
    // An explicitly configured shared primary server can be on another machine.
    // A UNC path from that server must never be remapped to this PC's distro.
    this.discoverWsl = platform === 'win32' && !localClient.endpoint;
    this.entries.set('local', { id:'local', name:localClient.endpoint ? '默认 Codex 服务' : '本机 Codex', client:localClient });
    for (const {id,name,endpoint,tokenFile} of parseConnections(configFile)) {
      this.entries.set(id,{id,name,client:createClient({endpoint,tokenFile})});
    }
    if (this.discoverWsl) this.readDesktopHosts(desktopStateFile);
  }

  readDesktopHosts(file) {
    let data;
    try { data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
    catch { return; } // Desktop is optional and its file can be absent during installation.
    for (const row of Array.isArray(data?.['remote-projects']) ? data['remote-projects'] : []) {
      if (typeof row?.hostId !== 'string' || !row.hostId.startsWith(wslPrefix)) continue;
      const host = this.wsl(row.hostId.slice(wslPrefix.length));
      if (host && typeof row.remotePath === 'string' && posix.isAbsolute(row.remotePath)) {
        this.desktopRoots.get(host.id).set(posix.normalize(row.remotePath),row.label || posix.basename(row.remotePath));
      }
    }
    for (const id of Object.keys(data?.['remote-connection-analytics-id-by-host-id'] || {})) {
      if (id.startsWith(wslPrefix)) this.wsl(id.slice(wslPrefix.length));
    }
  }

  wsl(distro) {
    if (!distro || /[\\/\x00-\x1f]/.test(distro) || distro.startsWith('-')) return null;
    const id = wslPrefix + distro;
    // Windows resolves distribution names without regard to case.
    const existing = [...this.entries.values()].find(e=>e.id.toLowerCase()===id.toLowerCase());
    if (existing) return existing;
    const host = {id, name:'WSL · '+distro, distro, client:new WslClient(distro,this.spawnProcess)};
    this.entries.set(id,host);
    this.desktopRoots.set(id,new Map());
    return host;
  }

  listConnections() { return [...this.entries.values()].map(({id,name})=>({id,name})); }

  // Desktop can register a Linux project with a Windows UNC spelling. Retain its
  // name under the distro; use only home-native roots for the primary host.
  async localProjects() {
    const native = await this.local.listProjects();
    const byHost = new Map();
    const projects = native.flatMap(project=>{
      const roots = (project.roots || []).filter(path=>{
        const remote = wslRoot(path);
        if (!remote) return true;
        const host = this.wsl(remote.distro);
        if (host) {
          if (!byHost.has(host.id)) byHost.set(host.id,new Map());
          byHost.get(host.id).set(remote.path,project.name);
        }
        return false;
      });
      return !project.roots?.length || roots.length ? [{...project,roots}] : [];
    });
    this.uncRoots = byHost;
    return projects;
  }

  async projects(host) {
    if (host.id==='local' && this.discoverWsl) return this.localProjects();
    const native = await host.client.listProjects();
    if (!host.distro) return native;
    // Desktop metadata augments the live WSL listing. A host remains usable when
    // the Windows Codex process is temporarily unavailable.
    await this.localProjects().catch(()=>{});
    const existing = new Set(native.flatMap(p=>p.roots.map(path=>posix.normalize(path))));
    const aliases = [];
    const roots = new Map([...this.desktopRoots.get(host.id), ...(this.uncRoots.get(host.id) || [])]);
    for (const [path,name] of roots) {
      if (!existing.has(path)) aliases.push({id:desktopProjectPrefix+path,name,roots:[path]});
    }
    return native.concat(aliases);
  }

  forConnection(id = 'local') {
    const host = this.entries.get(id);
    if (!host) throw new Error('找不到所选 Codex 连接，请重新选择连接。');
    if (this.views.has(id)) return this.views.get(id);
    const client = host.client;
    const primaryWindows = id==='local' && this.discoverWsl;
    const cwdByThread = new Map();
    const starting = new Map();
    const track = thread => {
      if (primaryWindows) cwdByThread.set(thread.id,thread.cwd);
      return thread;
    };
    const guard = path => {
      const remote = primaryWindows && wslRoot(path);
      if (remote) throw new Error('此工作目录属于 WSL · '+remote.distro+'，请切换到对应连接后操作。');
    };
    const view = {
      listProjects: () => this.projects(host),
      listThreads: async () => {
        const threads = [...await client.listThreads()];
        const native = new Set(threads.map(t=>t.id));
        for (const thread of this.store?.listCreatedThreads(id) || []) {
          if (native.has(thread.id)) this.store.forgetCreatedThread(id,thread.id);
          else threads.push(thread);
        }
        if (!primaryWindows) return threads;
        threads.forEach(track);
        return threads.filter(t=>!wslRoot(t.cwd));
      },
      createProject: options => { guard(options.path); return client.createProject(options); },
      createThread: async options => {
        const params = {...options};
        guard(params.cwd);
        if (primaryWindows && params.projectId && !params.cwd) {
          const project = (await this.localProjects()).find(p=>p.id===params.projectId);
          if (!project?.roots[0]) throw new Error('项目不在本机的工作目录中。请重新选择连接和项目。');
          params.cwd = project.roots[0];
        }
        if (host.distro && params.projectId?.startsWith(desktopProjectPrefix)) {
          // This alias belongs to Desktop's catalogue, not the Linux project DB.
          const path = params.projectId.slice(desktopProjectPrefix.length);
          if (!posix.isAbsolute(path)) throw new Error('WSL 项目路径无效。');
          delete params.projectId;
          params.cwd = path;
        }
        const thread = track(await client.createThread(params));
        this.store?.rememberCreatedThread(id,thread);
        return thread;
      },
      listModels: (...args) => client.listModels(...args),
      getThread: async (...args) => { const thread=track(await client.getThread(...args)); guard(thread.cwd); return thread; },
      hasActiveTurn: threadId => starting.has(threadId) || Boolean(client.hasActiveTurn?.(threadId)),
      sendTurn: async (threadId,...args) => {
        if (primaryWindows && !cwdByThread.has(threadId)) {
          if (starting.has(threadId)) throw new Error('这个对话正在开始上一轮请求。');
          const checking=client.getThread(threadId,{limit:1}).then(thread=>{track(thread);guard(thread.cwd);});
          starting.set(threadId,checking);
          try { await checking; } finally { starting.delete(threadId); }
        }
        guard(cwdByThread.get(threadId));
        return client.sendTurn(threadId,...args);
      },
      steerTurn: async (threadId,...args) => {
        if (starting.has(threadId)) await starting.get(threadId);
        if (primaryWindows && !cwdByThread.has(threadId)) track(await client.getThread(threadId,{limit:1}));
        guard(cwdByThread.get(threadId));
        return client.steerTurn(threadId,...args);
      },
    };
    this.views.set(id,view);
    return view;
  }

  async close() {
    await Promise.all([...this.entries.values()].map(host=>host.client.close()));
  }
}
