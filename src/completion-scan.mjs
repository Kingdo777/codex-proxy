// App-server timestamps are Unix seconds. Notification windows use milliseconds.
export function appServerMilliseconds(value) {
  return Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * 1000) ? value * 1000 : null;
}

async function* pages(request, method, params, signal) {
  const cursors = new Set();
  let cursor = null;
  do {
    signal?.throwIfAborted();
    const page = await request(method, { ...params, cursor });
    signal?.throwIfAborted();
    if (!Array.isArray(page?.data)) throw new Error('Codex 返回了无效的轮次扫描结果。');
    yield page;
    cursor = page.nextCursor ?? null;
    if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor))) {
      throw new Error('Codex 返回了无效或重复的分页位置。');
    }
    cursors.add(cursor);
  } while (cursor);
}

async function completedOnThread(request, thread, receipt, window) {
  const { until, signal, inventorySince } = window;
  const first = receipt?.firstUnread;
  // The list receipt already covers every turn, even on an unloaded remote chat.
  if (first == null && typeof receipt?.revision === 'string' && receipt.revision.trim()) return [];
  const boundary = first?.type === 'turn' && first.turnId;
  const knownUnread = first?.type === 'threadStart' ? true : null;
  // Older hosts have no native read cursor. Limit their fallback inventory to
  // the interval during which this proxy could actually observe work.
  const since = inventorySince !== undefined && !boundary && !knownUnread ? inventorySince : window.since;
  let foundBoundary = false;
  let boundarySecond;
  const events = [];
  const seen = new Set();
  for await (const page of pages(request, 'thread/turns/list', {
    threadId: thread.id, limit: 100, sortDirection: 'desc', itemsView: 'notLoaded',
  }, signal)) {
    if (!seen.size && page.data.length) {
      // This reminder describes the conversation's current result. An older
      // success cannot represent a newer failed, interrupted or unfinished turn.
      const latest = page.data[0];
      const finished = appServerMilliseconds(latest?.completedAt);
      if (!latest?.id || latest.status !== 'completed' || finished === null || finished < since || finished > until) return [];
    }
    let pastWindow = false;
    for (const turn of page.data) {
      if (!turn.id || seen.has(turn.id)) continue;
      seen.add(turn.id);
      // A read receipt identifies a transcript position. Its boundary turn and
      // all later turns are unread, even when they share a completion timestamp.
      const nativeUnread = boundary ? !foundBoundary : knownUnread;
      if (turn.id === boundary) {
        foundBoundary = true;
        boundarySecond = turn.completedAt ?? turn.startedAt;
      }
      const completedAt = appServerMilliseconds(turn.completedAt);
      if (completedAt === null) continue;
      if (completedAt < since) pastWindow = true;
      if (turn.status !== 'completed' || completedAt < since || completedAt > until) continue;
      events.push({ threadId: thread.id, turnId: turn.id, title: thread.title, cwd: thread.cwd,
        projectId: thread.projectId, standalone: Boolean(thread.standalone), completedAt, nativeUnread });
    }
    // Keep any same-second predecessors to preserve orderAtTime at the cursor.
    const lastSecond = page.data.at(-1)?.completedAt;
    if (inventorySince !== undefined && Number.isSafeInteger(boundarySecond) &&
        Number.isSafeInteger(lastSecond) && lastSecond < boundarySecond) break;
    if (pastWindow && (!boundary || foundBoundary || !events.length)) break;
  }
  // Native timestamps have one-second precision. Count from the oldest
  // completed turn so a new turn in the same second cannot shift earlier ones.
  const counts = new Map();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    event.orderAtTime = counts.get(event.completedAt) ?? 0;
    counts.set(event.completedAt, event.orderAtTime + 1);
    // A stale receipt can refer to a missing turn; its position is unknown.
    if (boundary && !foundBoundary) event.nativeUnread = null;
  }
  return events;
}

export async function scanCompletions(request, listParams, selectThread, window = {}) {
  const { since, until, signal } = window;
  if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(until) || until < since) {
    throw new Error('完成提醒的扫描时间范围无效。');
  }
  signal?.throwIfAborted();
  async function scan() {
    const events = [];
    const seen = new Set();
    for await (const page of pages(request, 'thread/list', {
      ...listParams, archived: false, sortKey: 'updated_at', sortDirection: 'desc',
    }, signal)) {
      const rows = [];
      let pastWindow = false;
      for (const raw of page.data) {
        const updated = appServerMilliseconds(raw.updatedAt);
        if (updated !== null && updated < Math.floor(since / 1000) * 1000) {
          pastWindow = true;
          continue;
        }
        if (seen.has(raw.id)) continue;
        const first = page.readStates?.[raw.id]?.firstUnread;
        if (window.inventorySince !== undefined && updated !== null && updated < Math.floor(window.inventorySince / 1000) * 1000 &&
            first?.type !== 'turn' && first?.type !== 'threadStart') continue;
        const thread = selectThread(raw);
        if (!thread || thread.status === 'active' || thread.status === 'systemError') continue;
        seen.add(thread.id);
        rows.push(thread);
      }
      for (let i = 0; i < rows.length; i += 4) {
        const batch = await Promise.all(rows.slice(i, i + 4).map(thread =>
          completedOnThread(request, thread, page.readStates?.[thread.id], window)));
        for (const results of batch) events.push(...results);
      }
      if (pastWindow) break;
    }
    return events.sort((a, b) => a.completedAt - b.completedAt);
  }
  if (!signal) return scan();
  const aborted = Promise.withResolvers();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try { return await Promise.race([scan(), aborted.promise]); }
  finally { signal.removeEventListener('abort', cancel); }
}
