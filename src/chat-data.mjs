import { codexErrorText } from './codex-error.mjs';
import { appServerMilliseconds } from './completion-scan.mjs';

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

export const recentChatLimit = 15;
export const recentActivity = thread => thread.recencyAt ?? thread.updatedAt ?? 0;
export function compareRecentChats(a,b) {
  return recentActivity(b) - recentActivity(a) ||
    (a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0);
}

export async function recentChatsOnHost(connections, host, needed, withProjects = false) {
  const chats = [];
  try {
    if (host.unavailableReason) return { chats, unavailable: true };
    const client = connections.forConnection ? connections.forConnection(host.id) : connections;
    const lookup = withProjects ? projectLookup(await readCatalog(client)) : null;
    const threadIds = new Set();
    const cursors = new Set();
    let cursor = null;
    do {
      const limit = Math.min(100, withProjects && cursor ? needed : needed - chats.length);
      const batch = await client.listRecentThreads({ limit, cursor });
      for (const thread of batch.threads) {
        if (!thread.id || thread.archived || thread.archivedAt || threadIds.has(thread.id)) continue;
        threadIds.add(thread.id);
        const project = lookup?.forThread(thread);
        if (lookup && !project) continue;
        chats.push({ ...thread, ...(project && {projectId:project.key,projectName:project.name}),
          connectionId:host.id, connectionKind:host.kind, locationName:host.locationName, host:host.name });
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

async function fillListStatuses(client, threads) {
  if (!client?.lastTurnStatuses) return;
  const pending = threads.filter(t => liveState(t) === 'notLoaded' && !t.lastTurnStatus && !t.turns?.at(-1)?.status);
  // The native read asks for one turn header, with no items.
  // It is cached and bounded at the connection; legacy hosts need no full-history fallback here.
  for (let offset = 0; offset < pending.length; offset += 32) {
    const batch = pending.slice(offset, offset + 32);
    let byId;
    try { byId = new Map((await client.lastTurnStatuses(batch)).map(t => [t.id, t])); }
    catch { continue; }
    for (const row of batch) {
      const update = byId.get(row.id);
      if (update?.lastTurnStatus) {
        row.lastTurnStatus = update.lastTurnStatus;
        row.lastTurnCompletedAt = update.lastTurnCompletedAt ?? null;
      }
    }
  }
}

async function fillRecentStatuses(chats, clients) {
  const groups = [...Map.groupBy(chats, chat => chat.connectionId)];
  // Preserve the merged page order. A slow host cannot occupy every status-read slot.
  for (let start = 0; start < groups.length; start += 4) {
    await Promise.allSettled(groups.slice(start, start + 4).map(([id, rows]) => fillListStatuses(clients.get(id), rows)));
  }
}

export async function loadRecentChats(connections, page = 1, pageSize = 8, scene = 'pc', maximum = Infinity) {
  const offset = (page - 1) * pageSize;
  const end = Math.min(page * pageSize,maximum);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 ||
      !Number.isSafeInteger(offset) || !Number.isSafeInteger(end + 1)) throw new Error('最近对话的页码或每页条数无效。');
  if (offset >= end) return {chats:[],hasMore:false,unavailableHosts:[]};
  const hosts = connections.listConnections ? await connections.listConnections() : [{ id: 'local', name: '本机 Codex', kind: 'local' }];
  // The first end+1 visible rows per host suffice for a global page plus its
  // next-page indicator, regardless of how many results come from one host.
  const results = await Promise.all(hosts.map(host => recentChatsOnHost(connections, host, Math.min(end + 1,maximum))));
  const all = results.flatMap(result => result.chats);
  // Stable sort preserves Codex's native order within a host's equal timestamps.
  all.sort(compareRecentChats);
  const chats = all.slice(offset, end);
  if (scene !== 'mobile') await fillRecentStatuses(chats, new Map(hosts.map((host, i) => [host.id, results[i].client])));
  return {
    chats,
    hasMore: end < maximum && all.length > end,
    unavailableHosts: hosts.filter((_, i) => results[i].unavailable).map(({ id, name }) => ({ id, name })),
  };
}

export function loadWorkspace(codex, threadOptions) {
  return projectsForThreads(codex, codex.listThreads(threadOptions));
}

function projectLookup(catalog) {
  const projects = new Map(catalog.projects.map(({ id, name, roots }) => [
    'project:' + id, { key: 'project:' + id, name, roots: roots ?? [], canCreateThread: true, threads: [] },
  ]));
  const roots = [...projects.values()].flatMap(project => project.roots.map(root => ({
    path: pathKey(root), project,
  }))).filter(entry => entry.path).sort((a, b) => b.path.length - a.path.length);
  function forThread(thread) {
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
      if (catalog.authoritative && !standalone) return;
      const key = standalone ? 'standalone' : 'history';
      if (!projects.has(key)) {
        const name = standalone ? '无项目对话' : '历史对话';
        projects.set(key, { key, name, roots: [], canCreateThread: false, threads: [] });
      }
      project = projects.get(key);
    }
    return project;
  }
  return {projects, forThread};
}

export async function projectsForThreads(codex, threadRows) {
  const [catalog, threads] = await Promise.all([readCatalog(codex), threadRows]);
  const {projects, forThread} = projectLookup(catalog);
  const seen = new Set();
  for (const thread of threads) {
    // A live thread can move across a pagination cursor while a host is read.
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    forThread(thread)?.threads.push(thread);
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

export function hasListError(thread) {
  const live = liveState(thread);
  if (live === 'active') return false;
  if (live === 'systemError') return true;
  const latest = thread.turns?.at(-1);
  const last = latest?.status ?? thread.lastTurnStatus;
  return last === 'failed' || (last === 'interrupted' && turnStatus(thread, latest) !== unconfirmed);
}

function turnError(turn) {
  return codexErrorText(turn?.errorMessage || turn?.error);
}

function latestError(thread, turn) {
  const saved = !turn || (turn.id && turn.id === thread.lastTurnId) ? codexErrorText(thread.lastTurnError) : '';
  return turnError(turn) || saved;
}

function systemErrorMessage(thread) {
  if (liveState(thread) !== 'systemError') return '';
  const status = typeof thread.status === 'object' ? thread.status : null;
  return codexErrorText(thread.systemErrorMessage || status?.error || thread.error || status);
}

export function listError(thread) {
  if (!hasListError(thread)) return '';
  const error = systemErrorMessage(thread);
  if (error) return error;
  const turn = thread.turns?.at(-1);
  const status = turn?.status ?? thread.lastTurnStatus;
  if (!['failed','interrupted'].includes(status)) return '';
  return latestError(thread, turn);
}

function errorSection(message, label = '错误信息') {
  const text = message ? message.split('\n').map(line => markdownLabel(line, Infinity)).join('  \n') : 'Codex 未提供具体错误信息。';
  return '**' + label + '**\n\n' + text;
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

function headingStatus(thread) {
  const live = liveState(thread);
  if (live === 'active' || live === 'systemError') return liveStates.get(live);
  const last = turnStatus(thread, thread.turns?.at(-1));
  if (last) return last;
  if (live === 'idle') return '空闲';
  return thread.lastTurnStatus === 'empty' ? '暂无记录' : '状态未知';
}

export function threadHeading(thread) {
  return titleOf(thread) + '（' + headingStatus(thread) + '）';
}

export function completedReadPosition(turn, readThrough = true) {
  if (turn?.status !== 'completed' || typeof turn.id !== 'string' || !turn.id) return;
  const completedAt = appServerMilliseconds(turn.completedAt);
  return { turnId:turn.id, readThrough, ...(completedAt !== null && { completedAt }) };
}

const tokenCount = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const compactionStates = new Map([
  ['started', '已提交'], ['inProgress', '压缩中'], ['completed', '已完成'],
  ['failed', '失败'], ['interrupted', '已中断'], ['unknown', '等待 Codex 确认结果'],
]);

function contextUsageText(usage) {
  if (!Number.isSafeInteger(usage?.used) || usage.used < 0) return '';
  const used = tokenCount.format(usage.used);
  if (!Number.isSafeInteger(usage.limit) || usage.limit <= 0) return used + ' tokens（上限未知）';
  const percent = Math.round(100 * usage.used / usage.limit);
  return used + ' / ' + tokenCount.format(usage.limit) + ' tokens（' + percent + '%）';
}

export function contextDetails(usage, compactionStatus) {
  return '上下文用量：' + (contextUsageText(usage) || '暂无记录') + '\n\n压缩状态：' +
    (compactionStates.get(compactionStatus) || '暂无记录');
}

function conversationBody(heading, sections, emptyText) {
  return '**' + heading + '**\n\n---\n\n' + (sections.length ? sections.join('\n\n') : emptyText);
}

export function statusOf(thread, { showProgress = false } = {}) {
  const turn = thread.turns?.at(-1);
  const sections = [];
  if (turn?.userText) sections.push((showProgress ? '**任务**' : '**你**') + '\n\n' + closeCodeFence(turn.userText));
  const response = (showProgress && turn?.liveText) || turn?.assistantText;
  if (showProgress && turn?.progress && !response?.split('\n\n').includes(turn.progress)) {
    sections.push('**进展**\n\n' + closeCodeFence(turn.progress));
  }
  if (response) {
    let label = '**Codex**';
    if (showProgress) label = turn.liveTextPartial ? '**接入后生成的片段**' : '**已生成的内容**';
    sections.push(label + '\n\n' + closeCodeFence(response));
  }
  if (hasListError(thread)) sections.push(errorSection(listError(thread)));
  return conversationBody(threadHeading(thread), sections, turn ? '本轮暂无消息内容。' : '暂无对话记录。');
}

export async function readHistory(codex, id, arg) {
  const page = arg ? Number(arg) : 1;
  if ((arg && !/^[1-9]\d*$/.test(arg)) || !Number.isSafeInteger(page + 1)) {
    throw new Error('发送 **记录** 阅读最近一轮，或 **记录 2** 阅读上一轮。');
  }
  const thread = await codex.getThread(id, { limit: page + 1, includeContextUsage: false });
  const turns = thread.turns ?? [];
  if (!turns.length) {
    const content = ['暂无对话记录。'];
    if (page === 1 && hasListError(thread)) content.push(errorSection(listError(thread)));
    return { body: conversationBody(page === 1 ? threadHeading(thread) : titleOf(thread), content), older: false, newer: false };
  }
  if (page > turns.length) throw new Error('这条对话只有 ' + turns.length + ' 轮记录。');
  const turn = turns[turns.length - page];
  const heading = titleOf(thread) + ' · ' + (page === 1
    ? '最近一轮（' + (turnStatus(thread, turn) || '状态未知') + '）' : '倒数第 ' + page + ' 轮');
  const content = [];
  if (turn.userText) content.push('**你**\n\n' + closeCodeFence(turn.userText));
  if (turn.liveText || turn.assistantText) content.push((turn.liveTextPartial ? '**Codex · 接入后生成的片段**' : '**Codex**') + '\n\n' + closeCodeFence(turn.liveText || turn.assistantText));
  const failure = turn.status === 'failed' || (turn.status === 'interrupted' &&
    (Number.isFinite(turn.completedAt) || turnError(turn) || (page === 1 && turnStatus(thread, turn) !== unconfirmed)));
  const systemFailure = page === 1 && liveState(thread) === 'systemError';
  const turnMessage = failure && (page === 1 ? latestError(thread, turn) : turnError(turn));
  if (failure && (turnMessage || !systemFailure)) content.push(errorSection(turnMessage));
  if (systemFailure) {
    const message = systemErrorMessage(thread);
    if (!turnMessage || (message && message !== turnMessage)) content.push(errorSection(message, '对话系统错误'));
  }
  return { body: conversationBody(heading, content, '本轮暂无消息内容。'), older: page < turns.length || thread.hasMoreTurns, newer: page > 1,
    readPosition:completedReadPosition(turn, page === 1) };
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
    const failed = liveState(snapshot) === 'systemError' || (turn?.status ?? snapshot.lastTurnStatus) === 'failed' || Boolean(listError(snapshot));
    const detail = failed ? '' : turn?.progress || turn?.liveText || turn?.assistantText || turn?.userText;
    return { thread:snapshot, status, progress:markdownLabel(detail, 180) || '—' };
  });
  return {body, entries};
}
