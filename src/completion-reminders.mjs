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

async function withoutSilentTurns(store, targets, source, events, onlyNew, signal) {
  if (!source.client.confirmCompletionOutput || !events.length) return events;
  const candidates = new Map();
  for (const target of targets) {
    for (const event of store.completionCandidates(target,events,onlyNew)) candidates.set(completionEventKey(event),event);
  }
  if (!candidates.size) return events;
  const answers = await source.client.confirmCompletionOutput([...candidates.values()],{signal});
  for (const event of answers) candidates.delete(completionEventKey(event));
  // Keep already-read cursors: Store can still learn their native same-second
  // order and apply it before atomically formatting the recipient's digest.
  return events.filter(event=>!candidates.has(completionEventKey(event)));
}

function inheritAliasReceipts(store, targets, sources, current, inventory = false) {
  for (const source of sources) {
    if (!source.aliases.length || !current.some(h=>h.id===source.host.id && h.revision===source.host.revision && !h.unavailableReason)) continue;
    const ids = source.aliases.filter(alias => current.some(h => h.id===alias.id && h.revision===alias.revision &&
      h.canonicalId===source.host.id && !h.unavailableReason)).map(alias=>alias.id);
    if (!ids.length) continue;
    const events = inventory ? source.items.flatMap(item=>item.events) : source.fresh;
    for (const target of targets) store.inheritCompletionReceipts(target,source.host.id,ids,events);
  }
}

// Idle sweeps only read recent changes. Once there is a new unread result, all
// recipients share one fresh inventory, including older, natively unread chats.
export async function scanUnreadCompletions(store, codex, until, signal) {
  const targets = store.completionTargets();
  if (!targets.length || signal.aborted) return;
  const earliest = Math.min(...targets.map(t => t.enabledAt));
  if (earliest > until) return;
  const listHosts = () => codex.listConnections?.({includeAliases:true}) ?? [{id:'local', name:'本机'}];
  const hosts = await listHosts();
  let sources = await availableResults(hosts.filter(h => !h.canonicalId && !h.unavailableReason), async host => {
    const client = codex.forConnection ? codex.forConnection(host.id) : codex;
    if (!client.scanCompletedTurns) return;
    const source = {host, client, aliases:hosts.filter(h=>h.canonicalId===host.id && !h.unavailableReason)};
    const since = Math.max(earliest, (store.completionScanTime(host.id) ?? earliest) - completionInterval);
    source.fresh = await readEvents(source, since, until, signal);
    return source;
  }, signal);
  if (signal.aborted) return;
  if (sources.some(source => source.aliases.length && source.fresh.length)) {
    const current = await listHosts();
    if (signal.aborted) return;
    inheritAliasReceipts(store,targets,sources,current);
  }
  sources = await availableResults(sources,async source=>({...source,
    fresh:await withoutSilentTurns(store,targets,source,source.fresh,true,signal)}),signal);
  if (signal.aborted) return;
  const fresh = sources.flatMap(source => source.fresh);
  const recipients = targets.filter(target => store.hasFreshCompletion(target, fresh));
  if (recipients.length) {
    sources = await availableResults(sources, source => unreadProjects(source, until, signal, earliest), signal);
  }
  if (signal.aborted) return;
  let current = await listHosts();
  if (signal.aborted) return;
  sources = sources.filter(({host}) => current.some(h => h.id === host.id && h.revision === host.revision && !h.canonicalId && !h.unavailableReason));
  if (recipients.length) {
    inheritAliasReceipts(store,recipients,sources,current,true);
    sources = await availableResults(sources,async source=>{
      const available = await withoutSilentTurns(store,recipients,source,source.items.flatMap(item=>item.events),false,signal);
      const visible = new Set(available.map(completionEventKey));
      const items = source.items.flatMap(item=>{
        const events = item.events.filter(event=>visible.has(completionEventKey(event)));
        return events.length ? [{...item,events,lastCompleted:events.reduce((max,e)=>Math.max(max,e.completedAt),0)}] : [];
      });
      return {...source,items};
    },signal);
    if (signal.aborted) return;
    current = await listHosts();
    if (signal.aborted) return;
    sources = sources.filter(({host}) => current.some(h => h.id === host.id && h.revision === host.revision && !h.canonicalId && !h.unavailableReason));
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
