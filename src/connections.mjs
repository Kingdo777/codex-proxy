import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SharedControlClient } from './shared-codex.mjs';
import { turnNotSent } from './codex-error.mjs';
import { createLocalCodexClient } from './windows-codex.mjs';
import { socketProbe, sshDestination, sshRunner, validateNamedSshConnection, validateSshTarget } from './ssh.mjs';

const wslPrefix = 'remote-wsl:';
const discoveredSshPrefix = 'remote-ssh-discovered:';
const desktopProjectPrefix = 'desktop-wsl-root:';
const remoteProjectPrefix = 'desktop-remote-root:';
const namedSshPrefix = 'workbench-ssh:';
const managedConnections = 'codex-managed-remote-connections';
const projectBackfill = 'remote-project-connection-backfill-completed';
const accountBackfill = 'electron-account-remote-preference:' + projectBackfill + ':';

// Compare only the OpenSSH options that we actually pass to the child.
// Different aliases can resolve through different Match/ProxyJump/IdentityFile rules.
function sshRoute(config) {
  return JSON.stringify([config.target,config.port ?? null,config.identity ?? null]);
}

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

function cwdKey(cwd) {
  if (!cwd) return '';
  if (/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(cwd)) {
    return win32.normalize(cwd).replace(/\\+$/, '').toLowerCase();
  }
  return posix.normalize(cwd).replace(/\/+$/, '') || '/';
}

function desktopSettings(file, sqlite) {
  if (sqlite) {
    const db = new DatabaseSync(sqlite, { readOnly: true });
    try {
      const rows = db.prepare("SELECT key,value FROM settings WHERE scope='global' AND (key IN (?,?,?,?) OR key GLOB ?)")
        .all('remote-projects', managedConnections, 'remote-connection-auto-connect-by-host-id', projectBackfill, accountBackfill+'*');
      return Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)]));
    } finally { db.close(); }
  }
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

// Desktop used to discover SSH aliases from project paths. After migration
// only saved SSH connections are current. Project and auto-connect rows can
// outlive deletion. An empty saved list is an explicit list, too.
function hasSshRegistry(data) {
  if (!data) return false;
  if (data[projectBackfill] === true ||
      Object.keys(data).some(key => key.startsWith(accountBackfill) && data[key] === true)) return true;
  const saved = data[managedConnections];
  if (saved === undefined) return false;
  // Pre-migration builds could keep manual hostname entries and discovered
  // aliases separately. Only those legacy entries lack both source and alias.
  return !Array.isArray(saved) || !saved.length || saved.some(row => row?.source || row?.alias ||
    row?.sshAlias || (typeof row?.hostId === 'string' && row.hostId.startsWith(discoveredSshPrefix)));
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
    this.managedDeviceIds = new Set();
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
    const host = {id, name, locationName, signature, route:config && sshRoute(config), destination:config && sshDestination(config),
      revision:++this.nextRevision, client, kind:config ? 'ssh' : 'remote',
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
    const liveIds = new Set();
    const hostById = new Map();
    this.usingSshRegistry ||= hasSshRegistry(data);
    const autoConnect = data?.['remote-connection-auto-connect-by-host-id'];
    const legacyAlias = id => !this.usingSshRegistry && id.startsWith(discoveredSshPrefix) &&
      (typeof autoConnect?.[id] === 'boolean' || (data?.[managedConnections] === undefined && autoConnect === undefined));
    for (const row of Array.isArray(data?.[managedConnections]) ? data[managedConnections] : []) {
      if (typeof row?.hostId !== 'string') continue;
      hostById.set(row.hostId, row);
      // Legacy SSH registrations could share the device ID namespace. Once
      // identified, never downgrade them to project-only device placeholders.
      if (row.hostId.startsWith('remote-control:')) this.managedDeviceIds.add(row.hostId);
    }
    const desktopHost = (id, autoOnly = false) => {
      if (typeof id !== 'string' || !id.trim() || /[\x00-\x1f]/.test(id) || id === 'local' || id.startsWith(namedSshPrefix)) return null;
      const row = hostById.get(id);
      const customName = typeof row?.displayName === 'string' && row.displayName.trim() ? row.displayName : null;
      if (id.startsWith(wslPrefix)) {
        const host = this.platform === 'win32' ? this.wsl(id, customName) : null;
        if (host) liveIds.add(host.id);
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
        if (host) liveIds.add(host.id);
        return host;
      } catch {
        if (autoOnly) return null;
        const host = this.ssh(id, customName || 'Codex 桌面远程主机', customName || '远程', null);
        if (host) liveIds.add(host.id);
        return host;
      }
    };
    for (const id of hostById.keys()) desktopHost(id);
    for (const [id, enabled] of Object.entries(autoConnect ?? {})) {
      if (enabled === true && (id.startsWith(wslPrefix) || legacyAlias(id))) desktopHost(id, true);
    }
    for (const row of Array.isArray(data?.['remote-projects']) ? data['remote-projects'] : []) {
      const id = row?.hostId;
      if (typeof id !== 'string' || typeof row.remotePath !== 'string' || !posix.isAbsolute(row.remotePath)) continue;
      // WSL and device registrations are separate from the SSH catalogue.
      // Never turn an orphaned SSH project into a new host or a placeholder.
      const device = id.startsWith('remote-control:') && !this.managedDeviceIds.has(id);
      if (!liveIds.has(id) && !id.startsWith(wslPrefix) && !device && !legacyAlias(id)) continue;
      const host = liveIds.has(id) ? this.entries.get(id) : desktopHost(id);
      if (host) {
        const path = posix.normalize(row.remotePath);
        if (!projects.has(host.id)) projects.set(host.id, new Map());
        projects.get(host.id).set(path, {
          id: (host.distro ? desktopProjectPrefix : remoteProjectPrefix) + path,
          name: row.label || posix.basename(path) || path, roots: [path],
        });
      }
    }
    // Only records explicitly created by this workbench can enter this namespace.
    // Retired manual-connection tables and environment files are not discovery sources.
    for (const row of this.store?.workbenchSshConnections?.() ?? []) {
      if (typeof row.id !== 'string' || !row.id.startsWith(namedSshPrefix)) continue;
      let connection;
      try { connection = validateNamedSshConnection(row); } catch { continue; }
      const {name,target,port} = connection;
      this.ssh(row.id,name,name,{target,...(port !== null && {port})});
      liveIds.add(row.id);
    }
    for (const host of this.entries.values()) {
      if (host.id !== 'local' && !liveIds.has(host.id)) this.removeHost(host);
    }
    // Keep an existing named route (and its sessions/cursors) stable when Desktop
    // later discovers exactly the same target. Older Desktop routes remain addressable.
    const namedByRoute = new Map([...this.entries.values()].filter(host => host.id.startsWith(namedSshPrefix))
      .map(host => [host.route,host.id]));
    this.sshAliases = new Map();
    for (const host of this.entries.values()) {
      const canonical = host.kind==='ssh' && namedByRoute.get(host.route);
      if (!canonical || canonical===host.id) continue;
      this.sshAliases.set(host.id,canonical);
      const combined = projects.get(canonical) ?? new Map();
      for (const [path,project] of projects.get(host.id) ?? []) {
        if (!combined.has(path)) combined.set(path,project);
      }
      projects.set(canonical,combined);
    }
    for (const [alias,canonical] of this.sshAliases) projects.set(alias,projects.get(canonical));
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

  listConnections({includeAliases = false} = {}) {
    this.refresh();
    return [...this.entries.values()].filter(host=>includeAliases || !this.sshAliases.has(host.id)).map(({id,name,locationName,kind,revision,unavailableReason})=>({
      id, name, locationName, kind, ...(revision && {revision}), ...(unavailableReason && {unavailableReason}),
      ...(this.sshAliases.has(id) && {canonicalId:this.sshAliases.get(id)}),
    }));
  }

  addConnection(input) {
    if (!this.store?.addWorkbenchSshConnection) throw Object.assign(new Error('当前服务无法保存工作台 SSH 连接。'), {status:503});
    let connection;
    try { connection = validateNamedSshConnection(input); }
    catch (error) { throw Object.assign(error,{status:400}); }
    const destination = sshDestination(connection);
    const hosts = this.listConnections();
    const route = sshRoute(connection);
    const sameName = host => host.name.normalize('NFC').toLowerCase() === connection.name.toLowerCase();
    const sameTarget = host => host.id.startsWith(namedSshPrefix)
      ? this.entries.get(host.id).destination === destination : this.entries.get(host.id).route === route;
    const existing = hosts.find(host => host.id.startsWith(namedSshPrefix) && sameTarget(host) && sameName(host));
    if (existing) return existing;
    if (hosts.some(host => sameTarget(host) || sameName(host))) {
      throw Object.assign(new Error('已有同名连接或相同 SSH 目标，请使用现有连接或修改配置。'), {status:409});
    }
    const id = this.store.addWorkbenchSshConnection(connection,destination);
    return this.listConnections().find(host => host.id === id);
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
    let readNumber = 0, activeReads = 0;
    const overlappingResults = new Map();
    const savedMemberships = threads => {
      if (!this.store || !threads.length) return threads;
      const saved = new Map(this.store.createdMemberships(id,threads.map(t=>t.id)).map(row => [row.id,row]));
      const moved = [];
      const restored = threads.map(t => {
        const previous = saved.get(t.id);
        if (!previous?.cwd || !t.cwd) return t;
        if (cwdKey(t.cwd) !== cwdKey(previous.cwd) || (t.projectId && t.projectId !== previous.projectId) ||
            (t.standalone && !previous.standalone)) {
          moved.push(t.id);
          return t;
        }
        if (t.projectId || t.standalone) return t;
        if (previous.projectId) return {...t,projectId:previous.projectId};
        return previous.standalone ? {...t,standalone:true} : t;
      });
      this.store.forgetIndexedMemberships(id,moved);
      return restored;
    };
    const track = thread => {
      if (primaryWindows) cwdByThread.set(thread.id,thread.cwd);
      return thread;
    };
    const guard = path => {
      const remote = primaryWindows && wslRoot(path);
      if (remote) throw Object.assign(new Error('此工作目录属于 WSL · '+remote.distro+'，请切换到对应连接后操作。'),{status:409});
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
      ...(client.confirmCompletionOutput && {confirmCompletionOutput:(events,options)=>client.confirmCompletionOutput(events,options)}),
      listRecentThreads: async options => {
        // Apply the connection boundary before the native cursor advances past a page.
        const sequence = ++readNumber;
        const page = await client.listRecentThreads(options, thread => !primaryWindows || !wslRoot(thread.cwd));
        if (this.store && page.threads.length) {
          const native = new Map(page.threads.map(thread => [thread.id,thread]));
          const pending = this.store.listCreatedThreads(id,[...native.keys()]);
          this.store.indexCreatedThreads(id,pending.map(t=>t.id));
          if (activeReads) for (const t of pending) {
            if ((overlappingResults.get(t.id)?.sequence ?? -1) < sequence) {
              overlappingResults.set(t.id,{sequence,thread:native.get(t.id)});
            }
          }
        }
        const threads = savedMemberships(page.threads);
        threads.forEach(track);
        return {...page, threads};
      },
      listThreads: async options => {
        const sequence = ++readNumber;
        activeReads++;
        try {
          const pending = () => this.store?.listCreatedThreads(id, options?.includedThreadIds) ?? [];
          const atStart = new Map(pending().map(t => [t.id,t]));
          const nativeRows = await client.listThreads(options);
          const rows = new Map(nativeRows.map(t => [t.id,t]));
          const missing = [...atStart.values()].filter(t => !rows.has(t.id));
          let verified = [];
          if (missing.length && client.visibleCreatedThreads) {
            verified = await client.visibleCreatedThreads(missing,{includeTurnStatus:options?.includeTurnStatus !== false});
          } else if (missing.length) {
            const archived = await client.archivedThreadIds(missing.map(t => t.id));
            verified = missing.filter(t => !archived.has(t.id));
          }
          const current = new Map(pending().map(t => [t.id,t]));
          const indexed = [...current.keys()].filter(key => rows.has(key));
          for (const t of verified) rows.set(t.id,t);
          // An older list snapshot cannot disprove a creation accepted afterwards.
          for (const [key,t] of current) if (!atStart.has(key) && !rows.has(key)) rows.set(key,t);
          this.store?.indexCreatedThreads(id,indexed);
          const scopes = options?.includedThreadIds && new Set(options.includedThreadIds);
          const tracked = new Set([...atStart.keys(), ...current.keys(), ...overlappingResults.keys()]);
          for (const key of tracked) {
            if (scopes && !scopes.has(key)) continue;
            const later = overlappingResults.get(key);
            if (later && later.sequence > sequence) {
              if (later.thread) rows.set(key,later.thread); else rows.delete(key);
              continue;
            }
            const thread = rows.get(key);
            if (!thread && current.has(key)) this.store.forgetCreatedThread(id,key);
            if (activeReads > 1) overlappingResults.set(key,{sequence,thread});
          }
          const threads = savedMemberships([...rows.values()]);
          if (!primaryWindows) return threads;
          threads.forEach(track);
          return threads.filter(t=>!wslRoot(t.cwd));
        } finally {
          if (--activeReads === 0) overlappingResults.clear();
        }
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
        const created = await client.createThread(params);
        const thread = track({...created,projectId:created.projectId || selected.id,cwd:created.cwd || params.cwd});
        this.store?.rememberCreatedThread(id,thread);
        return thread;
      },
      forkThread: async (threadId,{projectId,cwd}={}) => {
        if (!client.forkThread) throw Object.assign(new Error('此连接不支持分叉对话。'),{status:501});
        if (!projectId) throw Object.assign(new Error('请先在项目中选择要分叉的对话。'),{status:400});
        let source;
        try {
          guard(cwd);
          source=(await view.listThreads({includeTurnStatus:false,includedThreadIds:[threadId]}))
            .find(t=>t.id===threadId);
        } catch (error) {
          if (error.status===409) throw error;
          throw Object.assign(new Error('无法核实原对话和项目，请刷新后重试。'),{status:503});
        }
        if (!source?.cwd || source.standalone || (source.projectId && source.projectId!==projectId) ||
            (cwd && cwdKey(source.cwd)!==cwdKey(cwd))) {
          throw Object.assign(new Error('原对话已归档或不在所选项目中，请重新选择。'),{status:409});
        }
        if (view.hasActiveTurn(threadId) || (source.status?.type ?? source.status)==='active') {
          throw Object.assign(new Error('原对话正在运行，请等本轮结束后再分叉。'),{status:409});
        }
        const created=await client.forkThread(threadId,{projectId,cwd:source.cwd});
        const thread=track(created);
        this.store?.rememberCreatedThread(id,thread);
        return thread;
      },
      listModels: (...args) => client.listModels(...args),
      listSkills: (cwd,options) => { guard(cwd); return client.listSkills(cwd,options); },
      setModel: async (threadId,model) => {
        if (!await view.isVisibleThread(threadId)) throw new Error('这条对话已归档或不可用，请重新选择。');
        return client.setModel(threadId,model);
      },
      getThread: async (...args) => { const [thread]=savedMemberships([track(await client.getThread(...args))]); guard(thread.cwd); return thread; },
      hasActiveTurn: threadId => starting.has(threadId) || Boolean(client.hasActiveTurn?.(threadId)),
      sendTurn: async (threadId,...args) => {
        try {
          if (primaryWindows && !cwdByThread.has(threadId)) {
            if (starting.has(threadId)) throw Object.assign(new Error('这个对话正在开始上一轮请求。'),{status:409});
            const checking=client.getThread(threadId,{limit:1,includeContextUsage:false}).then(thread=>{track(thread);guard(thread.cwd);});
            starting.set(threadId,checking);
            try { await checking; } finally { starting.delete(threadId); }
          }
          guard(cwdByThread.get(threadId));
        } catch (error) { throw turnNotSent(error); }
        try { return await client.sendTurn(threadId,...args); }
        finally { releaseRetired(); }
      },
      steerTurn: async (threadId,...args) => {
        try {
          if (starting.has(threadId)) await starting.get(threadId);
          if (primaryWindows && !cwdByThread.has(threadId)) track(await client.getThread(threadId,{limit:1,includeContextUsage:false}));
          guard(cwdByThread.get(threadId));
        } catch (error) { throw turnNotSent(error); }
        return client.steerTurn(threadId,...args);
      },
      interruptTurn: async (threadId,expectedTurnId) => {
        if (!client.interruptTurn) throw Object.assign(new Error('此连接不支持停止生成。'),{status:501});
        if (primaryWindows) {
          try {
            if (starting.has(threadId)) await starting.get(threadId);
            if (!cwdByThread.has(threadId)) track(await client.getThread(threadId,{limit:1,observe:false,includeContextUsage:false}));
          } catch (error) {
            if (error.status === 409) throw error;
            throw Object.assign(new Error('暂时无法核实对话所在主机，请刷新后重试。'),{status:503});
          }
          const cwd = cwdByThread.get(threadId);
          if (!cwd) throw Object.assign(new Error('无法确认这条对话的工作目录，请重新选择对话。'),{status:409});
          guard(cwd);
        }
        return client.interruptTurn(threadId,expectedTurnId);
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
