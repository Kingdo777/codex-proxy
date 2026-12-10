import { loadWorkspace } from './chat-data.mjs';
import { codexErrorText } from './codex-error.mjs';

// Only the projects pane uses these snapshots. Opening a project or sending a
// message still verifies its current registration on the selected connection.
export function createSimulatorProjectReader({ codex, hosts, clientOf, waitMs = 650, now = Date.now }) {
  const entries = new Map(), waiters = new Set();
  let closed = false;

  function prune(hosts) {
    const current = new Map(hosts.map(host => [host.id, host]));
    for (const [id, entry] of entries) {
      const host = current.get(id);
      if (!host || host.unavailableReason || entry.revision !== host.revision) entries.delete(id);
    }
  }

  function registered(id) {
    try {
      return (codex.registeredProjects?.(id) ?? []).map(p => ({
        id:'project:' + p.id, name:p.name, path:p.roots?.[0], canCreateThread:false,
      }));
    } catch { return []; }
  }

  function start(host, previous) {
    const entry = {revision:host.revision, result:null, delivered:false, checkedAt:0,
      previousProjects:previous?.result?.projects};
    entries.set(host.id, entry);
    entry.pending = (async () => {
      try {
        const client = clientOf(host.id);
        const rows = await loadWorkspace(client, {includeTurnStatus:false});
        entry.result = {projects:rows.map(p => ({
          id:p.key, name:p.name, path:p.roots[0], threadCount:p.threads.length,
          canCreateThread:Boolean(p.canCreateThread && p.roots.some(Boolean) && client.createThread),
        }))};
      } catch {
        entry.result = {error:'暂时无法访问此 Codex 连接。'};
      } finally {
        entry.previousProjects = undefined;
        entry.checkedAt = now();
      }
    })();
    return entry;
  }

  async function waitForReads(jobs) {
    if (!jobs.length) return;
    let timer, wake;
    try {
      const deadline = new Promise(resolve => {
        wake = resolve;
        waiters.add(wake);
        timer = setTimeout(wake, waitMs);
      });
      await Promise.race([Promise.all(jobs), deadline]);
    } finally {
      clearTimeout(timer);
      waiters.delete(wake);
    }
  }

  async function projects({refresh = false} = {}) {
    if (closed) return {hosts:[]};
    const initial = await hosts();
    if (closed) return {hosts:[]};
    prune(initial);
    const catchingUp = [...entries.values()].some(entry => !entry.delivered);
    const jobs = [];
    for (const host of initial) {
      if (host.unavailableReason) continue;
      let entry = entries.get(host.id);
      // A follow-up poll for a slow host should not re-read every fast host.
      // An explicit refresh bypasses that cache but still shares in-flight reads.
      if (!entry || (entry.delivered && (refresh || now() - entry.checkedAt >= 30_000 ||
          (!catchingUp && !entry.result.error)))) entry = start(host, entry);
      if (!entry.result) jobs.push(entry.pending);
    }
    await waitForReads(jobs);
    if (closed) return {hosts:[]};
    const current = await hosts();
    if (closed) return {hosts:[]};
    prune(current);
    return {hosts:current.map(host => {
      const info = {id:host.id, name:host.name, ...(host.kind && {kind:host.kind})};
      if (host.unavailableReason) {
        return {...info, error:codexErrorText(host.unavailableReason), projects:registered(host.id)};
      }
      const entry = entries.get(host.id) ?? start(host);
      if (!entry.result) return {...info, pending:true, projects:entry.previousProjects ?? registered(host.id)};
      entry.delivered = true;
      if (entry.result.error) return {...info, ...entry.result, projects:registered(host.id)};
      return {...info, ...entry.result};
    })};
  }
  projects.dispose = () => {
    closed = true;
    entries.clear();
    for (const wake of waiters) wake();
  };
  return projects;
}
