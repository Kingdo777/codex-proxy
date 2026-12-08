const liveStates = new Map([['active', '进行中'], ['idle', '空闲'], ['systemError', '系统错误']]);
const turnStates = new Map([['completed', '已完成'], ['interrupted', '已中断'], ['failed', '失败']]);
const unconfirmed = '记录未确认结束';
const liveState = thread => thread.status?.type ?? thread.status;

function oneLine(value, limit = 100) {
  const line = String(value ?? '').replace(/\s+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line;
}

export function markdownLabel(value, limit) {
  return oneLine(value, limit).replace(/[\\`*_{}\[\]()<>#!|~]/g, '\\$&');
}

export function closeCodeFence(body) {
  let fence = '';
  for (const line of body.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    if (!fence && !(match[1][0] === '`' && match[2].includes('`'))) fence = match[1];
    else if (fence && match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim()) fence = '';
  }
  return fence ? body + '\n' + fence : body;
}

function pathKey(value) {
  const path = String(value ?? '').replace(/\\/g, '/');
  const normalized = path.replace(/\/+$/, '') || (path.startsWith('/') ? '/' : '');
  return /^(?:[a-z]:|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

async function readCatalog(codex) {
  if (codex.projectCatalog) return codex.projectCatalog();
  return { projects: await codex.listProjects(), authoritative: true };
}

async function recentOnHost(connections, host, needed) {
  const chats = [];
  try {
    if (host.unavailableReason) return { chats, unavailable: true };
    const client = connections.forConnection ? connections.forConnection(host.id) : connections;
    const threadIds = new Set();
    const cursors = new Set();
    let cursor = null;
    do {
      const limit = Math.min(100, needed - chats.length);
      const batch = await client.listRecentThreads({ limit, cursor });
      for (const thread of batch.threads) {
        if (threadIds.has(thread.id)) continue;
        threadIds.add(thread.id);
        chats.push({ ...thread, connectionId: host.id, connectionKind:host.kind, host: host.name });
        if (chats.length === needed) break;
      }
      cursor = batch.nextCursor;
      if (cursor && cursors.has(cursor)) return { chats, unavailable: true };
      cursors.add(cursor);
    } while (cursor && chats.length < needed);
    return { chats, unavailable: false, client };
  } catch {
    // Keep any pages already received if the connection drops on a later one.
    return { chats, unavailable: true };
  }
}

async function fillRecentStatuses(chats, clients) {
  const pending = chats.filter(chat => liveState(chat) === 'notLoaded' && !chat.lastTurnStatus &&
    !chat.turns?.at(-1)?.status && clients.get(chat.connectionId)?.lastTurnStatuses);
  const groups = [...Map.groupBy(pending, chat => chat.connectionId)];
  // Preserve the merged page order. A slow host cannot occupy every status-read slot.
  for (let start = 0; start < groups.length; start += 4) {
    await Promise.allSettled(groups.slice(start, start + 4).map(async ([id, rows]) => {
      const client = clients.get(id);
      for (let offset = 0; offset < rows.length; offset += 32) {
        const batch = rows.slice(offset, offset + 32);
        const byId = new Map((await client.lastTurnStatuses(batch)).map(row => [row.id, row]));
        for (const row of batch) {
          const update = byId.get(row.id);
          if (update?.lastTurnStatus) {
            row.lastTurnStatus = update.lastTurnStatus;
            row.lastTurnCompletedAt = update.lastTurnCompletedAt ?? null;
          }
        }
      }
    }));
  }
}

export async function loadRecentChats(connections, page = 1, pageSize = 8) {
  const end = page * pageSize;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 ||
      !Number.isSafeInteger(end + 1)) throw new Error('最近对话的页码或每页条数无效。');
  const hosts = connections.listConnections ? await connections.listConnections() : [{ id: 'local', name: '本机 Codex', kind: 'local' }];
  // The first end+1 visible rows per host suffice for a global page plus its
  // next-page indicator, regardless of how many results come from one host.
  const results = await Promise.all(hosts.map(host => recentOnHost(connections, host, end + 1)));
  const all = results.flatMap(result => result.chats);
  const recency = chat => chat.recencyAt ?? chat.updatedAt ?? 0;
  // Stable sort preserves Codex's native order within a host's equal timestamps.
  all.sort((a, b) => recency(b) - recency(a) ||
    (a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0));
  const chats = all.slice(end - pageSize, end);
  await fillRecentStatuses(chats, new Map(hosts.map((host, i) => [host.id, results[i].client])));
  return {
    chats,
    hasMore: all.length > end,
    unavailableHosts: hosts.filter((_, i) => results[i].unavailable).map(({ id, name }) => ({ id, name })),
  };
}

export async function loadWorkspace(codex, threadOptions) {
  const [catalog, threads] = await Promise.all([readCatalog(codex), codex.listThreads(threadOptions)]);
  const projects = new Map(catalog.projects.map(({ id, name, roots }) => [
    'project:' + id, { key: 'project:' + id, name, roots: roots ?? [], canCreateThread: true, threads: [] },
  ]));
  const roots = [...projects.values()].flatMap(project => project.roots.map(root => ({
    path: pathKey(root), project,
  }))).filter(entry => entry.path).sort((a, b) => b.path.length - a.path.length);
  const seen = new Set();
  for (const thread of threads) {
    // A live thread can move across a pagination cursor while a host is read.
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    const cwd = pathKey(thread.cwd);
    let project;
    if (thread.projectId) {
      // An explicit membership survives in old histories after the project is
      // removed. It takes precedence even when a new project reuses the path.
      project = projects.get('project:' + thread.projectId);
    } else if (!thread.standalone) {
      project = roots.find(root => cwd === root.path ||
        cwd.startsWith(root.path.endsWith('/') ? root.path : root.path + '/'))?.project;
    }
    if (!project) {
      const standalone = !thread.projectId && thread.standalone === true;
      if (catalog.authoritative && !standalone) continue;
      const key = standalone ? 'standalone' : 'history';
      if (!projects.has(key)) {
        const name = standalone ? '无项目对话' : '历史对话';
        projects.set(key, { key, name, roots: [], canCreateThread: false, threads: [] });
      }
      project = projects.get(key);
    }
    project.threads.push(thread);
  }
  for (const project of projects.values()) {
    project.threads.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id));
  }
  return [...projects.values()].sort((a, b) =>
    (b.threads[0]?.updatedAt || 0) - (a.threads[0]?.updatedAt || 0) ||
    String(a.name).localeCompare(String(b.name)));
}

export function titleOf(thread) {
  return markdownLabel(thread.title || '未命名对话', 96);
}

export function threadStatus(thread) {
  const live = liveStates.get(liveState(thread));
  if (live) return live;
  const last = turnStatus(thread, thread.turns?.at(-1));
  if (last === unconfirmed) return last;
  if (last) return '最近一轮' + last;
  if (thread.lastTurnStatus === 'empty') return '暂无对话记录';
  return liveState(thread) === 'notLoaded' ? '未加载' : '未接入';
}

function turnStatus(thread, turn) {
  const status = turn?.status ?? thread.lastTurnStatus;
  const live = liveState(thread);
  if (status === 'inProgress') return live === 'active' ? '进行中' : unconfirmed;
  // An unloaded thread can project the open turn of another instance as interrupted.
  const completedAt = turn?.completedAt ?? thread.lastTurnCompletedAt;
  if (status === 'interrupted' && !liveStates.has(live) && !Number.isFinite(completedAt)) return unconfirmed;
  return turnStates.get(status);
}

const tokenCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const compactionStates = new Map([
  ['started', '已提交'], ['inProgress', '进行中'], ['completed', '已完成'],
  ['failed', '失败'], ['interrupted', '已中断'], ['unknown', '等待 Codex 确认结果'],
]);

export function contextUsageLine(usage) {
  if (!Number.isSafeInteger(usage?.used) || usage.used < 0) return '上下文：Codex 尚未报告用量。';
  const used = tokenCount.format(usage.used);
  if (!Number.isSafeInteger(usage.limit) || usage.limit <= 0) return '上下文：' + used + ' tokens（上限未知）';
  const percent = Math.round(100 * usage.used / usage.limit);
  return '上下文：' + used + ' / ' + tokenCount.format(usage.limit) + ' tokens（' + percent + '%）';
}

export function statusOf(thread, model) {
  const turn = thread.turns?.at(-1);
  const threadState = threadStatus(thread);
  const turnState = turnStatus(thread, turn);
  const lines = ['**' + titleOf(thread) + '**', '---', '对话状态：' + threadState, contextUsageLine(thread.contextUsage)];
  const compaction = compactionStates.get(thread.compactionStatus);
  if (compaction) lines.push('上下文压缩：' + compaction);
  if (liveStates.has(liveState(thread)) && turnState && turnState !== threadState) lines.push('最近一轮：' + turnState);
  if (threadState === unconfirmed) lines.push('可在运行这条对话的 Codex 窗口查看进展，或稍后再次查看记录。');
  if (thread.model) lines.push('对话模型：' + markdownLabel(thread.model));
  if (model && model !== thread.model) lines.push('下次续聊模型：' + markdownLabel(model));
  if (turn?.userText) lines.push('**任务**\n' + markdownLabel(turn.userText, 450));
  if (turn?.progress) lines.push('**进展**\n' + markdownLabel(turn.progress, 650));
  const generated = turn?.liveText || turn?.assistantText;
  if (generated) lines.push((turn.liveTextPartial ? '**接入后生成的片段**' : '**已生成的内容**') + '\n\n' + generated);
  if (!turn && threadState !== '暂无对话记录') lines.push('这条对话暂时没有可读取的消息。');
  return lines.join('\n\n');
}

export async function readHistory(codex, id, arg) {
  const page = arg ? Number(arg) : 1;
  if ((arg && !/^[1-9]\d*$/.test(arg)) || !Number.isSafeInteger(page + 1)) {
    throw new Error('发送 **记录** 阅读最近一轮，或 **记录 2** 阅读上一轮。');
  }
  const thread = await codex.getThread(id, { limit: page + 1, includeContextUsage: page === 1 });
  const turns = thread.turns ?? [];
  if (!turns.length) return { body: '**' + titleOf(thread) + '**\n\n---\n\n暂无对话记录。', older: false, newer: false };
  if (page > turns.length) throw new Error('这条对话只有 ' + turns.length + ' 轮记录。');
  const turn = turns[turns.length - page];
  const sections = ['**' + titleOf(thread) + ' · ' + (page === 1 ? '最近一轮' : '倒数第 ' + page + ' 轮') + '**'];
  const content = [];
  if (turn.userText) content.push('**你**\n\n' + closeCodeFence(turn.userText));
  if (turn.liveText || turn.assistantText) content.push((turn.liveTextPartial ? '**Codex · 接入后生成的片段**' : '**Codex**') + '\n\n' + closeCodeFence(turn.liveText || turn.assistantText));
  if (!turn.assistantText && turn.progress) content.push('**进展**\n\n' + closeCodeFence(turn.progress));
  if (content.length) sections.push(content.join('\n\n'));
  const status = page === 1 && turnStatus(thread, turn);
  if (page === 1) {
    const latest = [];
    if (status) latest.push('本轮状态：' + status);
    if (thread.contextUsage) latest.push(contextUsageLine(thread.contextUsage));
    if (latest.length) sections.push(latest.join('\n\n'));
  }
  if (sections.length === 1) sections.push('本轮暂无消息内容。');
  return { body: sections.join('\n\n---\n\n'), older: page < turns.length || thread.hasMoreTurns, newer: page > 1 };
}

export async function projectStatus(codex, project) {
  const active = project.threads.filter(thread => liveState(thread) === 'active');
  const rest = project.threads.filter(thread => liveState(thread) !== 'active');
  const shown = [...active, ...rest].slice(0, 5);
  const details = await Promise.allSettled(shown.map(thread => codex.getThread(thread.id, {
    limit: 1, observe: false, includeContextUsage: false,
  })));
  let body = '**' + markdownLabel(project.name) + ' · 项目进展**\n\n共 ' + project.threads.length + ' 条对话。';
  if (shown.length < project.threads.length) body += '当前显示 ' + shown.length + ' 条，发送 0 返回完整列表。';
  const entries = shown.map((thread, index) => {
    const snapshot = { ...thread, ...details[index].value, id: thread.id };
    const turn = snapshot.turns?.at(-1);
    const status = threadStatus(snapshot);
    const detail = turn?.progress || turn?.liveText || turn?.assistantText || turn?.userText;
    return { thread:snapshot, status, progress:markdownLabel(detail, 180) || '—' };
  });
  return {body, entries};
}
