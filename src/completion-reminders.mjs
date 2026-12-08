import { markdownLabel, projectsForThreads } from './chat-data.mjs';
import { effectiveScene } from './chat.mjs';

export const completionInterval = 5 * 60 * 1000;

function notice(project, thread, host) {
  const title = markdownLabel(thread.title || '未命名对话');
  const location = host.id !== 'local' ? '（' + markdownLabel(host.locationName || host.name) + '）' : '';
  const scope = project.key.startsWith('project:') ? '项目「' + markdownLabel(project.name) + '」下的' : '';
  return scope + '对话「' + title + '」' + location + '已完成，请及时查看。';
}

// All recipients share one read of each host. Only a successful scan advances
// that host's checkpoint, so an unavailable SSH connection can catch up later.
export async function scanHostCompletions({ store, client, host, targets, until, signal, isCurrent }) {
  const earliest = Math.min(...targets.map(target => target.enabledAt));
  const previous = store.completionScanTime(host.id);
  // A turn can finish while thread/list is being paged. Overlap one scan and
  // let the durable per-recipient turn IDs handle duplicates.
  const since = Math.max(earliest, (previous ?? earliest) - completionInterval);
  if (since > until) return;
  const events = await client.scanCompletedTurns({ since, until, signal });
  if (signal.aborted) return;
  const groups = new Map();
  for (const event of events) {
    if (event.nativeUnread === false || !event.threadId || !event.turnId ||
        !Number.isSafeInteger(event.completedAt) || event.completedAt < since || event.completedAt > until) continue;
    if (!groups.has(event.threadId)) groups.set(event.threadId, []);
    groups.get(event.threadId).push({ ...event, connectionId:host.id });
  }
  const threads = Array.from(groups.values(), ([event]) => ({ ...event, id:event.threadId }));
  const projects = threads.length ? await projectsForThreads(client, threads) : [];
  if (signal.aborted || !await isCurrent() || signal.aborted) return;
  for (const project of projects) {
    for (const thread of project.threads) {
      const text = notice(project, thread, host);
      for (const target of targets) {
        const state = store.session(target.account, target.sessionId);
        store.enqueueCompletion(target, groups.get(thread.id), text, effectiveScene(state, store.defaultScene()));
      }
    }
  }
  store.saveCompletionScanTime(host.id, until);
}
