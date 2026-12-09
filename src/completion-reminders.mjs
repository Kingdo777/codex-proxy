import { projectsForThreads } from './chat-data.mjs';
import { effectiveScene } from './chat.mjs';
import { formatCompletionDigest } from './completion-menu.mjs';
import { completionEventKey } from './store.mjs';

export const completionInterval = 5 * 60 * 1000;

async function availableResults(sources, read, signal) {
  const results = await Promise.allSettled(sources.map(read));
  if (signal.aborted) return [];
  if (results.some(r => r.status === 'rejected')) console.warn('有 Codex 连接暂时无法检查完成提醒，将在下次扫描时重试。');
  return results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
}

async function readEvents(source, since, until, signal, inventorySince) {
  const rows = await source.client.scanCompletedTurns({since, until, signal, inventorySince});
  return rows.filter(e => e.nativeUnread !== false && e.threadId && e.turnId &&
    Number.isSafeInteger(e.completedAt) && e.completedAt >= since && e.completedAt <= until)
    .map(e => ({...e, connectionId:source.host.id}));
}

async function unreadProjects(source, until, signal, earliest) {
  const events = await readEvents(source, 0, until, signal, earliest);
  const groups = Map.groupBy(events, event => event.threadId);
  const threads = Array.from(groups.values(), ([event]) => ({...event, id:event.threadId}));
  const projects = threads.length ? await projectsForThreads(source.client, threads) : [];
  const items = projects.flatMap(project => project.threads.map(thread => {
    const turns = groups.get(thread.id);
    return { connectionId:source.host.id, host:source.host.name, projectKey:project.key, projectName:project.name,
      threadId:thread.id, title:thread.title || '未命名对话', events:turns,
      lastCompleted:turns.reduce((last, turn) => Math.max(last, turn.completedAt), 0) };
  }));
  return {...source, items};
}

// Idle sweeps only read recent changes. Once there is a new unread result, all
// recipients share one fresh inventory, including older, natively unread chats.
export async function scanUnreadCompletions(store, codex, until, signal) {
  const targets = store.completionTargets();
  if (!targets.length || signal.aborted) return;
  const earliest = Math.min(...targets.map(t => t.enabledAt));
  if (earliest > until) return;
  const listHosts = () => codex.listConnections?.() ?? [{id:'local', name:'本机'}];
  const hosts = await listHosts();
  let sources = await availableResults(hosts.filter(h => !h.unavailableReason), async host => {
    const client = codex.forConnection ? codex.forConnection(host.id) : codex;
    if (!client.scanCompletedTurns) return;
    const source = {host, client};
    const since = Math.max(earliest, (store.completionScanTime(host.id) ?? earliest) - completionInterval);
    source.fresh = await readEvents(source, since, until, signal);
    return source;
  }, signal);
  if (signal.aborted) return;
  const fresh = sources.flatMap(source => source.fresh);
  const recipients = targets.filter(target => store.hasFreshCompletion(target, fresh));
  if (recipients.length) {
    sources = await availableResults(sources, source => unreadProjects(source, until, signal, earliest), signal);
  }
  if (signal.aborted) return;
  const current = await listHosts();
  if (signal.aborted) return;
  sources = sources.filter(({host}) => current.some(h => h.id === host.id && h.revision === host.revision && !h.unavailableReason));
  if (recipients.length) {
    const items = sources.flatMap(source => source.items).sort((a,b) => b.lastCompleted-a.lastCompleted ||
      a.connectionId.localeCompare(b.connectionId) || a.threadId.localeCompare(b.threadId));
    const freshKeys = new Set(sources.flatMap(source => source.fresh.map(completionEventKey)));
    for (const target of recipients) {
      const state = store.session(target.account, target.sessionId);
      store.enqueueCompletionDigest(target, items, freshKeys, formatCompletionDigest, effectiveScene(state, store.defaultScene()));
    }
  }
  for (const {host} of sources) store.saveCompletionScanTime(host.id, until);
}
