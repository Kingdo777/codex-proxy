const threadStates = { active: '进行中', idle: '空闲', notLoaded: '实时状态未知', systemError: '系统错误' };
const turnStates = { inProgress: '进行中', completed: '已完成', interrupted: '已中断', failed: '失败' };

function oneLine(value, limit = 100) {
  const line = String(value ?? '').replace(/\s+/g, ' ').trim();
  return line.length > limit ? line.slice(0, limit - 1) + '…' : line;
}

export function markdownLabel(value, limit) {
  return oneLine(value, limit).replace(/[\\`*_{}\[\]()<>#!|~]/g, '\\$&');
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

export async function loadWorkspace(codex) {
  const [catalog, threads] = await Promise.all([readCatalog(codex), codex.listThreads()]);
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
  return threadStates[thread.status] ?? '状态未知';
}

function latestTurnStatus(thread, turn) {
  // A separate Codex instance can project a still-running external turn as interrupted.
  if (thread.status === 'notLoaded' && turn?.status === 'interrupted') {
    return '历史记录未确认本轮结束，实时状态未知';
  }
  return turnStates[turn?.status];
}

export function statusOf(thread, model) {
  const turn = thread.turns?.at(-1);
  const threadState = threadStatus(thread);
  const turnState = latestTurnStatus(thread, turn);
  const lines = ['**' + titleOf(thread) + '**', '对话状态：' + threadState];
  if (turnState) lines.push('最近一轮：' + turnState);
  if (thread.model) lines.push('对话模型：' + markdownLabel(thread.model));
  if (model && model !== thread.model) lines.push('下次续聊模型：' + markdownLabel(model));
  if (turn?.userText) lines.push('**任务**\n' + markdownLabel(turn.userText, 450));
  if (turn?.progress) lines.push('**进展**\n' + markdownLabel(turn.progress, 650));
  const generated = turn?.liveText || turn?.assistantText;
  if (generated) lines.push((turn.liveTextPartial ? '**接入后生成的片段**' : '**已生成的内容**') + '\n\n' + generated);
  if (!turn) lines.push('这条对话暂时没有可读取的消息。');
  return lines.join('\n\n');
}

export async function readHistory(codex, id, arg) {
  const page = arg ? Number(arg) : 1;
  if ((arg && !/^[1-9]\d*$/.test(arg)) || !Number.isSafeInteger(page + 1)) {
    throw new Error('发送 **记录** 阅读最近一轮，或 **记录 2** 阅读上一轮。');
  }
  const thread = await codex.getThread(id, { limit: page + 1 });
  const turns = thread.turns ?? [];
  if (!turns.length) return { body: '**' + titleOf(thread) + '**\n\n暂无对话记录。', older: false, newer: false };
  if (page > turns.length) throw new Error('这条对话只有 ' + turns.length + ' 轮记录。');
  const turn = turns[turns.length - page];
  const lines = ['**' + titleOf(thread) + ' · ' + (page === 1 ? '最近一轮' : '倒数第 ' + page + ' 轮') + '**'];
  if (turn.userText) lines.push('**你**\n\n' + turn.userText);
  if (turn.liveText || turn.assistantText) lines.push((turn.liveTextPartial ? '**Codex · 接入后生成的片段**' : '**Codex**') + '\n\n' + (turn.liveText || turn.assistantText));
  if (!turn.assistantText && turn.progress) lines.push('**进展**\n\n' + turn.progress);
  const status = page === 1 ? latestTurnStatus(thread, turn) : turnStates[turn.status];
  if (status) lines.push('本轮状态：' + status);
  return { body: lines.join('\n\n'), older: page < turns.length || thread.hasMoreTurns, newer: page > 1 };
}

export async function projectStatus(codex, project) {
  const active = project.threads.filter(thread => thread.status === 'active');
  const rest = project.threads.filter(thread => thread.status !== 'active');
  const shown = [...active, ...rest].slice(0, 5);
  const details = await Promise.allSettled(shown.map(thread => codex.getThread(thread.id, { limit: 1 })));
  const summary = '**' + markdownLabel(project.name) + ' · 项目进展**\n\n共 ' + project.threads.length + ' 条对话。';
  const rows = shown.map((thread, index) => {
    const snapshot = details[index].value || thread;
    const turn = snapshot.turns?.at(-1);
    const status = snapshot.status === 'active' ? threadStatus(snapshot) : latestTurnStatus(snapshot, turn) || threadStatus(snapshot);
    const detail = turn?.progress || turn?.assistantText || turn?.userText;
    return '- **' + titleOf(thread) + '** · ' + status + (detail ? '\n  ' + markdownLabel(detail, 180) : '');
  });
  return [summary, rows.join('\n')].filter(Boolean).join('\n\n');
}
