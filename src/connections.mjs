import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CodexClient } from './codex.mjs';
import { socketProbe, sshRunner, validateSshTarget } from './ssh.mjs';
export { validateSshTarget } from './ssh.mjs';

const wslPrefix = 'remote-wsl:';
const desktopProjectPrefix = 'desktop-wsl-root:';
const remoteProjectPrefix = 'desktop-remote-root:';

function wslRoot(value) {
  const match = typeof value === 'string' && value.replaceAll('\\', '/')
    .match(/^\/\/(?:\?\/UNC\/)?(?:wsl\$|wsl\.localhost)\/([^/]+)(\/.*)?$/i);
  return match ? { distro: match[1], path: posix.normalize(match[2] || '/') } : null;
}

function desktopSettings(file, sqlite) {
  if (sqlite) {
    const db = new DatabaseSync(sqlite, { readOnly: true });
    try {
      const rows = db.prepare("SELECT key,value FROM settings WHERE scope='global' AND key IN (?,?,?)")
        .all('remote-projects', 'remote-connection-analytics-id-by-host-id', 'codex-managed-remote-connections');
      return Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)]));
    } finally { db.close(); }
  }
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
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

class LinuxClient extends CodexClient {
  constructor(run, prefix, desktopProjects, errorMessage) {
    super({
      endpoint: null,
      tokenFile: null,
      executable: 'codex',
      spawnProcess: () => run('stdio'),
    });
    this.run = run;
    this.prefix = prefix;
    this.errorMessage = errorMessage;
    this.desktopProjects = desktopProjects;
  }

  async projectForThread(projectId) {
    if (!projectId.startsWith(this.prefix)) return super.projectForThread(projectId);
    const project = this.desktopProjects().find(p => p.id === projectId);
    if (!project) throw new Error('所选远程项目已从 Codex 桌面移除，请重新选择项目。');
    // Desktop-only registrations live on the connecting computer. Linux accepts their
    // working directory, while native project IDs belong to its own registry.
    return { roots: project.roots, nativeId: null };
  }

  async prepareTransport() {
    // The official "proxy" copies raw WebSocket bytes to a Unix socket. The
    // direct Linux app-server instead speaks newline-delimited JSON over stdio.
    const probe=this.run('probe');
    const shared=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{probe.kill();reject(new Error(this.errorMessage));},10_000);
      probe.once('error',e=>{clearTimeout(timer);reject(e);});
      probe.once('close',code=>{
        clearTimeout(timer);
        if (code === 0 || code === 1) resolve(code === 0);
        else reject(new Error(this.errorMessage));
      });
    });
    if (this.closed) throw new Error('Codex 代理已关闭。');
    if (!shared) return;
    const route='/'+randomUUID();
    const bridge=createServer((_req,res)=>{res.writeHead(404);res.end();});
    bridge.on('upgrade',(request,socket,head)=>{
      if (request.url!==route) return socket.destroy();
      const tunnel=this.run('proxy');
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
      if (this.closed) throw new Error('该连接已关闭。');
      if (!this.ready) this.preparing ??= this.prepareTransport();
      await this.preparing;
      await super.connect();
    }
    catch (cause) { throw new Error(this.errorMessage, { cause }); }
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
    this.desktopStateFile = desktopStateFile;
    this.desktopSqlite = desktopStateFile && desktopStateFile.replace(/\.json$/i, '') + '.sqlite';
    this.desktopProjects = new Map();
    this.desktopHostAliases = new Map();
    this.local = localClient;
    this.platform = platform;
    this.spawnProcess = spawnProcess;
    // An explicitly configured shared primary server can be on another machine.
    // A UNC path from that server must never be remapped to this PC's distro.
    this.discoverWsl = platform === 'win32' && !localClient.endpoint;
    this.entries.set('local', { id:'local', name:localClient.endpoint ? '默认 Codex 服务' : '本机 Codex', client:localClient });
    for (const {id,name,endpoint,tokenFile} of parseConnections(configFile)) {
      this.entries.set(id,{id,name,client:createClient({endpoint,tokenFile})});
    }
    this.refresh();
  }

  refresh() {
    const saved = this.store?.listSshConnections?.() || [];
    const ids = new Set(saved.map(row => row.id));
    for (const host of this.entries.values()) {
      if (host.origin === 'saved' && !ids.has(host.id)) this.removeHost(host);
    }
    for (const {id,name,target,port} of saved) this.ssh(id, name, { target, ...(port != null && {port}) }, 'saved');
    if (this.desktopStateFile) this.refreshDesktop();
  }

  removeHost(host) {
    host.client?.close();
    this.views.delete(host.id);
    this.entries.delete(host.id);
  }

  ssh(id, name, config, origin) {
    const previous = this.entries.get(id);
    if (previous && previous.origin !== origin) return null;
    const signature = JSON.stringify(config);
    if (previous?.signature === signature) {
      previous.name = name;
      return previous;
    }
    if (previous) this.removeHost(previous);
    const unavailableReason = '此电脑没有该桌面主机的 SSH 连接信息。请在设置中添加可用的 SSH 主机。';
    let client;
    if (config) {
      const run = sshRunner(this.spawnProcess, config, this.platform);
      client = new LinuxClient(run, remoteProjectPrefix, () => this.registeredProjects(id),
        '无法通过 SSH 连接远程 Codex。请确认该主机在线、此电脑已信任主机密钥并可免交互登录，且远程 SSH 环境中可以运行 codex。');
    }
    const host = {id, name, origin, signature, client, ssh: Boolean(config),
      ...(!client && {unavailableReason})};
    this.entries.set(id,host);
    return host;
  }

  refreshDesktop() {
    let data;
    try {
      this.usingDesktopSqlite ||= existsSync(this.desktopSqlite);
      data = desktopSettings(this.desktopStateFile, this.usingDesktopSqlite && this.desktopSqlite);
    }
    catch {
      // Desktop can be absent, upgrading, or temporarily locked. Discard old
      // registrations until we can verify them again. Native projects still work.
      this.desktopProjects.clear();
      this.desktopHostAliases.clear();
      this.hasDesktopRegistry = false;
      return;
    }
    const projects = new Map();
    const desktopIds = new Set();
    const aliases = new Map();
    const hostById = new Map();
    for (const row of Array.isArray(data?.['codex-managed-remote-connections']) ? data['codex-managed-remote-connections'] : []) {
      if (typeof row?.hostId === 'string') hostById.set(row.hostId, row);
    }
    const desktopHost = id => {
      if (typeof id !== 'string' || !id.trim() || /[\x00-\x1f]/.test(id) || id === 'local' || id.startsWith('ssh:')) return null;
      if (id.startsWith(wslPrefix)) return this.discoverWsl ? this.wsl(id.slice(wslPrefix.length)) : null;
      const row = hostById.get(id);
      let config, target;
      try {
        // These are the current and legacy fields persisted by Codex Desktop.
        // A cloud/device ID is opaque; it is never used as an SSH address.
        let alias = row?.alias || row?.sshAlias;
        if (!alias && id.startsWith('remote-ssh-discovered:')) alias = decodeURIComponent(id.slice('remote-ssh-discovered:'.length));
        const candidate = alias || row?.hostname || row?.sshHost;
        if (candidate) {
          target = validateSshTarget(candidate);
          config = { target, ...(!alias && row?.sshPort != null && {port:Number(row.sshPort)}),
            ...(!alias && row?.identity && {identity:row.identity}) };
        }
        const same = config && !config.port && !config.identity && [...this.entries.values()]
          .find(e => e.origin === 'saved' && e.signature === JSON.stringify({target}));
        if (same && !this.connectionBusy(id)) {
          aliases.set(id, same.id);
          return same;
        }
        const host = this.ssh(id, row?.displayName || (target ? 'SSH · ' + target : 'Codex 桌面远程主机'), config || null, 'desktop');
        if (host) desktopIds.add(host.id);
        return host;
      } catch {
        const host = this.ssh(id, row?.displayName || 'Codex 桌面远程主机', null, 'desktop');
        if (host) desktopIds.add(host.id);
        return host;
      }
    };
    for (const id of hostById.keys()) desktopHost(id);
    for (const row of Array.isArray(data?.['remote-projects']) ? data['remote-projects'] : []) {
      const host = desktopHost(row?.hostId);
      if (host && typeof row.remotePath === 'string' && posix.isAbsolute(row.remotePath)) {
        const path = posix.normalize(row.remotePath);
        if (!projects.has(host.id)) projects.set(host.id, new Map());
        projects.get(host.id).set(path, {
          id: (host.distro ? desktopProjectPrefix : remoteProjectPrefix) + path,
          name: row.label || posix.basename(path) || path, roots: [path],
        });
      }
    }
    for (const id of Object.keys(data?.['remote-connection-analytics-id-by-host-id'] || {})) {
      if (this.discoverWsl && id.startsWith(wslPrefix)) this.wsl(id.slice(wslPrefix.length));
    }
    for (const host of this.entries.values()) {
      if (host.origin === 'desktop' && !desktopIds.has(host.id) && !this.connectionBusy(host.id)) this.removeHost(host);
    }
    this.desktopProjects = projects;
    this.desktopHostAliases = aliases;
    this.hasDesktopRegistry = Array.isArray(data?.['remote-projects']);
  }

  wsl(distro) {
    if (!distro || /[\\/\x00-\x1f]/.test(distro) || distro.startsWith('-')) return null;
    const id = wslPrefix + distro;
    // Windows resolves distribution names without regard to case.
    const existing = [...this.entries.values()].find(e=>e.id.toLowerCase()===id.toLowerCase());
    if (existing) return existing;
    const args = {probe:['sh','-c',socketProbe], stdio:['codex','app-server'], proxy:['codex','app-server','proxy']};
    const run = op => this.spawnProcess('wsl.exe', ['--distribution',distro,'--cd','~','--exec',...args[op]], {
      windowsHide:true, stdio:['pipe','pipe','ignore'],
    });
    const client = new LinuxClient(run, desktopProjectPrefix, () => this.registeredProjects(id),
      '无法连接 WSL ' + distro + ' 的 Codex。请确认发行版可用、其中已安装 Codex CLI 且已登录。');
    const host = {id, name:'WSL · '+distro, distro, client};
    this.entries.set(id,host);
    return host;
  }

  listConnections() {
    this.refresh();
    return [...this.entries.values()].map(({id,name,unavailableReason})=>({id,name,...(unavailableReason && {unavailableReason})}));
  }

  registeredProjects(id) {
    this.refresh();
    return [...(this.desktopProjects.get(this.desktopHostAliases.get(id) || id)?.values() || [])];
  }

  connectionBusy(id) {
    return Boolean(this.entries.get(id)?.client?.turns?.size);
  }

  async projectCatalog(host) {
    const catalog = host.client.projectCatalog ? await host.client.projectCatalog()
      : { projects: await host.client.listProjects(), authoritative: true };
    if (host.id === 'local' && this.discoverWsl) {
      // A Windows UNC project is not a registration on the Linux host. Removed
      // Desktop projects can still have old Windows project and thread records.
      const projects = catalog.projects.flatMap(project => {
        const roots = project.roots.filter(path => {
          const remote = wslRoot(path);
          if (!remote) return true;
          this.wsl(remote.distro);
          return false;
        });
        return !project.roots.length || roots.length ? [{ ...project, roots }] : [];
      });
      return { ...catalog, projects };
    }
    if (!host.distro && !host.ssh) return catalog;
    const registered = this.registeredProjects(host.id);
    const nativeRoots = new Set(catalog.projects.flatMap(p => p.roots.map(path => posix.normalize(path))));
    const aliases = registered.filter(p => !nativeRoots.has(p.roots[0]));
    return { projects: catalog.projects.concat(aliases), authoritative: catalog.authoritative || Boolean(aliases.length) ||
      (host.distro ? this.hasDesktopRegistry : false) };
  }

  forConnection(id = 'local') {
    this.refresh();
    id = this.desktopHostAliases.get(id) || id;
    const host = this.entries.get(id);
    if (!host) throw new Error('找不到所选 Codex 连接，请重新选择连接。');
    if (!host.client) throw new Error(host.unavailableReason);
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
      projectCatalog: () => this.projectCatalog(host),
      listProjects: async () => (await this.projectCatalog(host)).projects,
      listThreads: async () => {
        const threads = [...await client.listThreads()];
        const native = new Set(threads.map(t=>t.id));
        const cached = this.store?.listCreatedThreads(id) || [];
        const missing = cached.filter(t => !native.has(t.id));
        let visible = missing;
        if (missing.length && client.visibleCreatedThreads) {
          visible = await client.visibleCreatedThreads(missing);
        } else if (missing.length) {
          const archived = await client.archivedThreadIds(missing.map(t => t.id));
          visible = missing.filter(t => !archived.has(t.id));
        }
        const visibleIds = new Set(visible.map(t => t.id));
        for (const thread of cached) {
          if (!visibleIds.has(thread.id)) this.store.forgetCreatedThread(id,thread.id);
        }
        threads.push(...visible);
        if (!primaryWindows) return threads;
        threads.forEach(track);
        return threads.filter(t=>!wslRoot(t.cwd));
      },
      createProject: options => { guard(options.path); return client.createProject(options); },
      registerExistingProject: async ({path,name} = {}) => {
        if (!host.ssh) throw new Error('请先选择 SSH 主机。');
        if (typeof path !== 'string' || !posix.isAbsolute(path) || /[\0\r\n]/.test(path)) {
          throw new Error('请输入所选 Linux 主机上已有项目的绝对目录路径。');
        }
        const root = posix.normalize(path).replace(/\/$/,'') || '/';
        await client.connect();
        let directory;
        try { directory = await client.request('fs/getMetadata', {path:root}); }
        catch { throw new Error('无法读取所选 Linux 主机上的目录，请核对路径和访问权限。'); }
        if (!directory.isDirectory) throw new Error('所选 Linux 路径不是目录。');
        let catalog;
        try { catalog = await this.projectCatalog(host); }
        catch { throw new Error('无法读取所选 Linux 主机的项目列表，请检查远程 Codex 连接。'); }
        const existing = catalog.projects.find(p => p.roots.some(r => (posix.normalize(r).replace(/\/$/,'') || '/') === root));
        if (existing) return existing;
        try {
          // Register only. Never create a misspelled or concurrently removed directory.
          const idempotencyKey = createHash('sha256').update('codex-proxy-register\0' + root).digest('hex');
          const {project} = await client.request('project/create', {
            name:name?.trim() || posix.basename(root) || root, roots:[{path:root}], idempotencyKey,
          });
          return {id:project.id, name:project.name, roots:project.roots.map(r=>r.path)};
        } catch { throw new Error('无法在所选 Linux 主机登记项目，请确认远程 Codex 支持项目登记。'); }
      },
      createThread: async options => {
        const params = {...options};
        guard(params.cwd);
        if (!params.projectId) throw new Error('请先创建或选择项目，再在项目中新建对话。');
        const { projects } = await this.projectCatalog(host);
        const selected = projects.find(p => p.id === params.projectId);
        if (!selected?.roots.length) throw new Error('所选项目已不可用，请重新选择连接和项目。');
        if (params.cwd != null && !selected.roots.includes(params.cwd)) throw new Error('工作目录不属于所选项目。');
        params.cwd ??= selected.roots[0];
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
    await Promise.all([...this.entries.values()].map(host=>host.client?.close()));
  }
}
