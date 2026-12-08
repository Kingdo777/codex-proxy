import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SharedControlClient } from './shared-codex.mjs';
import { createLocalCodexClient } from './windows-codex.mjs';
import { socketProbe, sshRunner, validateSshTarget } from './ssh.mjs';

const wslPrefix = 'remote-wsl:';
const discoveredSshPrefix = 'remote-ssh-discovered:';
const desktopProjectPrefix = 'desktop-wsl-root:';
const remoteProjectPrefix = 'desktop-remote-root:';

function primaryNames(endpoint) {
  if (!endpoint) return { name:'本机 Codex', locationName:'本地' };
  try {
    const url = new URL(endpoint);
    if (['ws:', 'wss:'].includes(url.protocol) && url.hostname) {
      const host = url.hostname.replace(/\.$/, '');
      const loopback = host === 'localhost' || host.endsWith('.localhost') || /^127(?:\.\d+){3}$/.test(host) ||
        host === '[::1]' || /^\[::ffff:7f[\da-f]{2}:[\da-f]{1,4}\]$/.test(host);
      return loopback ? { name:'本机 · Codex 服务', locationName:'本地' } : { name:'远程 · ' + host, locationName:host };
    }
  } catch { /* The transport reports invalid configuration when the user opens it. */ }
  return { name:'默认 Codex 服务', locationName:'默认 Codex 服务' };
}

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
        .all('remote-projects', 'codex-managed-remote-connections', 'remote-connection-auto-connect-by-host-id');
      return Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)]));
    } finally { db.close(); }
  }
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

class LinuxClient extends SharedControlClient {
  constructor(run, prefix, desktopProjects, errorMessage) {
    super({
      executable: 'codex',
      spawnProcess: () => run('stdio'),
      startProxy: () => run('proxy'),
      errorMessage,
      hasControl: () => new Promise((resolve,reject)=>{
        const probe = run('probe');
        const timer = setTimeout(()=>{probe.kill();reject(new Error(errorMessage));},10_000);
        probe.once('error',e=>{clearTimeout(timer);reject(e);});
        probe.once('close',code=>{
          clearTimeout(timer);
          if (code === 0 || code === 1) resolve(code === 0);
          else reject(new Error(errorMessage));
        });
      }),
    });
    this.prefix = prefix;
    this.desktopProjects = desktopProjects;
  }

  async connect() {
    if (this.retired) throw new Error('此远程连接已从 Codex 移除，请重新选择。');
    await super.connect();
  }

  async projectForThread(projectId) {
    if (!projectId.startsWith(this.prefix)) return super.projectForThread(projectId);
    const project = this.desktopProjects().find(p => p.id === projectId);
    if (!project) throw new Error('所选远程项目已从 Codex 桌面移除，请重新选择项目。');
    // Desktop-only registrations live on the connecting computer. Linux accepts their
    // working directory, while native project IDs belong to its own registry.
    return { roots: project.roots, nativeId: null };
  }

}

export class CodexConnections {
  constructor({
    localClient = createLocalCodexClient(),
    desktopStateFile = join(process.env.CODEX_HOME || join(homedir(), '.codex'), '.codex-global-state.json'),
    platform = process.platform,
    spawnProcess = spawn,
    store,
  } = {}) {
    this.store = store;
    this.entries = new Map();
    this.views = new Map();
    this.desktopStateFile = desktopStateFile;
    this.desktopSqlite = desktopStateFile && desktopStateFile.replace(/\.json$/i, '') + '.sqlite';
    this.desktopProjects = new Map();
    this.draining = new Set();
    this.nextRevision = 0;
    this.platform = platform;
    this.spawnProcess = spawnProcess;
    // An explicitly configured shared primary server can be on another machine.
    // A UNC path from that server must never be remapped to this PC's distro.
    this.primaryWindows = platform === 'win32' && !localClient.endpoint;
    // Only the ordinary local app-server shares this process's filesystem.
    localClient.localRollouts = !localClient.endpoint;
    this.entries.set('local', { id:'local', ...primaryNames(localClient.endpoint),
      kind:localClient.endpoint ? 'endpoint' : 'local', client:localClient });
    this.refresh();
  }

  removeHost(host) {
    if (host.client?.turns?.size || host.client?.compactions?.size) {
      // Already-started remote turns keep their transport until the reply is saved.
      host.client.retired = true;
      this.draining.add(host.client);
    } else host.client?.close();
    this.views.delete(host.id);
    this.entries.delete(host.id);
  }

  ssh(id, name, locationName, config) {
    const previous = this.entries.get(id);
    const signature = JSON.stringify(config);
    if (previous?.signature === signature) {
      previous.name = name;
      previous.locationName = locationName;
      return previous;
    }
    if (previous) this.removeHost(previous);
    const unavailableReason = '此电脑没有该桌面主机的 SSH 连接信息。请在本机 Codex 中检查该连接。';
    let client;
    if (config) {
      const run = sshRunner(this.spawnProcess, config, this.platform);
      client = new LinuxClient(run, remoteProjectPrefix, () => this.registeredProjects(id),
        '无法通过 SSH 连接远程 Codex。请确认该主机在线、此电脑已信任主机密钥并可免交互登录，且远程 SSH 环境中可以运行 codex。');
    }
    const host = {id, name, locationName, signature, revision:++this.nextRevision, client, kind:config ? 'ssh' : 'remote',
      ...(!client && {unavailableReason})};
    this.entries.set(id,host);
    return host;
  }

  refresh() {
    let data;
    try {
      if (this.desktopStateFile) {
        this.usingDesktopSqlite ||= existsSync(this.desktopSqlite);
        data = desktopSettings(this.desktopStateFile, this.usingDesktopSqlite && this.desktopSqlite);
      }
    } catch {
      // A replaced or locked database cannot establish current registrations.
      // A later successful read recreates the verified hosts.
    }
    const projects = new Map();
    const desktopIds = new Set();
    const hostById = new Map();
    for (const row of Array.isArray(data?.['codex-managed-remote-connections']) ? data['codex-managed-remote-connections'] : []) {
      if (typeof row?.hostId === 'string') hostById.set(row.hostId, row);
    }
    const desktopHost = (id, autoOnly = false) => {
      if (typeof id !== 'string' || !id.trim() || /[\x00-\x1f]/.test(id) || id === 'local') return null;
      const row = hostById.get(id);
      const customName = typeof row?.displayName === 'string' && row.displayName.trim() ? row.displayName : null;
      if (id.startsWith(wslPrefix)) {
        const host = this.platform === 'win32' ? this.wsl(id, customName) : null;
        if (host) desktopIds.add(host.id);
        return host;
      }
      let config, target;
      try {
        // These are the current and legacy fields persisted by Codex Desktop.
        // A cloud/device ID is opaque; it is never used as an SSH address.
        let alias = row?.alias || row?.sshAlias;
        if (!alias && id.startsWith(discoveredSshPrefix)) alias = decodeURIComponent(id.slice(discoveredSshPrefix.length));
        const candidate = alias || row?.hostname || row?.sshHost;
        if (candidate) {
          target = validateSshTarget(candidate);
          config = { target, ...(!alias && row?.sshPort != null && {port:Number(row.sshPort)}),
            ...(!alias && row?.identity && {identity:row.identity}) };
        }
        if (!config && autoOnly) return null;
        const label = customName || (alias ? 'SSH · ' + alias : 'Codex 桌面远程主机');
        const locationName = customName || (alias ? target : target?.split('@').at(-1)) || '远程';
        const host = this.ssh(id, label, locationName, config || null);
        if (host) desktopIds.add(host.id);
        return host;
      } catch {
        if (autoOnly) return null;
        const host = this.ssh(id, customName || 'Codex 桌面远程主机', customName || '远程', null);
        if (host) desktopIds.add(host.id);
        return host;
      }
    };
    for (const id of hostById.keys()) desktopHost(id);
    for (const [id, enabled] of Object.entries(data?.['remote-connection-auto-connect-by-host-id'] || {})) {
      if (enabled === true && (id.startsWith(wslPrefix) || id.startsWith(discoveredSshPrefix))) desktopHost(id, true);
    }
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
    for (const host of this.entries.values()) {
      if (host.id !== 'local' && !desktopIds.has(host.id)) this.removeHost(host);
    }
    this.desktopProjects = projects;
    this.hasDesktopRegistry = Array.isArray(data?.['remote-projects']);
  }

  wsl(id, customName) {
    let distro;
    try { distro = decodeURIComponent(id.slice(wslPrefix.length)); } catch { return null; }
    if (!distro || /[\\/\x00-\x1f]/.test(distro) || distro.startsWith('-')) return null;
    const existing = this.entries.get(id);
    const locationName = customName || distro;
    if (existing) {
      existing.locationName = locationName;
      return existing;
    }
    const args = {probe:['sh','-c',socketProbe], stdio:['codex','app-server'], proxy:['codex','app-server','proxy']};
    const run = op => this.spawnProcess('wsl.exe', ['--distribution',distro,'--cd','~','--exec',...args[op]], {
      windowsHide:true, stdio:['pipe','pipe','ignore'],
    });
    const client = new LinuxClient(run, desktopProjectPrefix, () => this.registeredProjects(id),
      '无法连接 WSL ' + distro + ' 的 Codex。请确认发行版可用、其中已安装 Codex CLI 且已登录。');
    const host = {id, name:'WSL · '+distro, locationName, kind:'wsl', revision:++this.nextRevision, distro, client};
    this.entries.set(id,host);
    return host;
  }

  listConnections() {
    this.refresh();
    return [...this.entries.values()].map(({id,name,locationName,kind,revision,unavailableReason})=>({
      id, name, locationName, kind, ...(revision && {revision}), ...(unavailableReason && {unavailableReason}),
    }));
  }

  registeredProjects(id) {
    this.refresh();
    return [...(this.desktopProjects.get(id)?.values() || [])];
  }

  async projectCatalog(host) {
    if (host.id !== 'local') {
      this.refresh();
      if (this.entries.get(host.id) !== host) throw new Error('此远程连接已从 Codex 移除或改变，请重新选择连接。');
    }
    const catalog = host.client.projectCatalog ? await host.client.projectCatalog()
      : { projects: await host.client.listProjects(), authoritative: true };
    if (host.id === 'local' && this.primaryWindows) {
      // A Windows UNC project is not a registration on the Linux host. Removed
      // Desktop projects can still have old Windows project and thread records.
      const projects = catalog.projects.flatMap(project => {
        const roots = project.roots.filter(path => !wslRoot(path));
        return !project.roots.length || roots.length ? [{ ...project, roots }] : [];
      });
      return { ...catalog, projects };
    }
    if (!host.distro && host.kind !== 'ssh') return catalog;
    const registered = [...(this.desktopProjects.get(host.id)?.values() || [])];
    const nativeRoots = new Set(catalog.projects.flatMap(p => p.roots.map(path => posix.normalize(path))));
    const aliases = registered.filter(p => !nativeRoots.has(p.roots[0]));
    return { projects: catalog.projects.concat(aliases), authoritative: catalog.authoritative || Boolean(aliases.length) ||
      (host.distro ? this.hasDesktopRegistry : false) };
  }

  forConnection(id = 'local') {
    this.refresh();
    const host = this.entries.get(id);
    if (!host) throw new Error('找不到所选 Codex 连接，请重新选择连接。');
    if (!host.client) throw new Error(host.unavailableReason);
    if (this.views.has(id)) return this.views.get(id);
    const client = host.client;
    if (client.explicitDefaultNames && this.store) {
      client.explicitDefaultNames = new Set(this.store.explicitDefaultTitleIds(id));
    }
    const primaryWindows = id==='local' && this.primaryWindows;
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
    const releaseRetired = () => {
      if (!client.turns?.size && !client.compactions?.size && this.draining.delete(client)) client.close();
    };
    const view = {
      isShared: () => Boolean(client.endpoint && client.ready),
      projectCatalog: () => this.projectCatalog(host),
      listProjects: async () => (await this.projectCatalog(host)).projects,
      lastTurnStatuses: threads => client.lastTurnStatuses ? client.lastTurnStatuses(threads) : Promise.resolve(threads),
      scanCompletedTurns: window => client.scanCompletedTurns(window, thread => !primaryWindows || !wslRoot(thread.cwd)),
      listRecentThreads: async options => {
        // Apply the connection boundary before the native cursor advances past a page.
        const page = await client.listRecentThreads(options, thread => !primaryWindows || !wslRoot(thread.cwd));
        page.threads.forEach(track);
        return page;
      },
      listThreads: async options => {
        const threads = [...await client.listThreads(options)];
        const native = new Set(threads.map(t=>t.id));
        const wanted = options?.includedThreadIds && new Set(options.includedThreadIds);
        const cached = (this.store?.listCreatedThreads(id, options?.includedThreadIds) || []).filter(t=>!wanted || wanted.has(t.id));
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
      isVisibleThread: async threadId => {
        if (typeof threadId !== 'string' || !threadId) return false;
        const matches = await view.listThreads({ includeTurnStatus: false, includedThreadIds: [threadId] });
        return matches.some(thread => thread.id === threadId);
      },
      renameThread: async (threadId, name) => {
        if (!await view.isVisibleThread(threadId)) throw new Error('该对话已归档或不可用，请重新选择。');
        const result = await client.renameThread(threadId, name);
        this.store?.recordThreadName(id, threadId, result.title);
        return result;
      },
      peekContextUsage: threadId => client.peekContextUsage?.(threadId) ?? null,
      compactThread: async threadId => {
        if (starting.has(threadId)) throw new Error('这条对话正在运行，请等本轮结束后再压缩。');
        if (!await view.isVisibleThread(threadId)) throw new Error('该对话已归档或不可用，请重新选择。');
        return client.compactThread(threadId, releaseRetired);
      },
      createProject: options => { guard(options.path); return client.createProject(options); },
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
          const checking=client.getThread(threadId,{limit:1,includeContextUsage:false}).then(thread=>{track(thread);guard(thread.cwd);});
          starting.set(threadId,checking);
          try { await checking; } finally { starting.delete(threadId); }
        }
        guard(cwdByThread.get(threadId));
        try { return await client.sendTurn(threadId,...args); }
        finally { releaseRetired(); }
      },
      steerTurn: async (threadId,...args) => {
        if (starting.has(threadId)) await starting.get(threadId);
        if (primaryWindows && !cwdByThread.has(threadId)) track(await client.getThread(threadId,{limit:1,includeContextUsage:false}));
        guard(cwdByThread.get(threadId));
        return client.steerTurn(threadId,...args);
      },
    };
    this.views.set(id,view);
    return view;
  }

  async close() {
    const clients = [...this.entries.values()].flatMap(host=>host.client ? [host.client] : []);
    await Promise.all([...clients, ...this.draining].map(client=>client.close()));
    this.draining.clear();
  }
}
