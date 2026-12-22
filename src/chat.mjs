import { closeCodeFence, completedReadPosition, contextDetails, loadRecentChats, loadWorkspace, markdownLabel, projectStatus, readHistory, recentChatLimit, statusOf, threadHeading, threadStatus, titleOf } from './chat-data.mjs';
import { formatCurrentCompletions } from './completion-menu.mjs';
export { loadWorkspace } from './chat-data.mjs';

const PAGE_SIZE = 8;
const MENU_VERSION = 4;
const option = (action, label, value, cells) => ({ action, label, value, ...(cells && { cells }) });
const sceneOption = () => option('scene', '显示场景');
const sceneNames = { pc:'PC', mobile:'手机' };
export function effectiveScene(state, defaultScene = 'pc') {
  if (state?.scene === 'pc' || state?.scene === 'mobile') return state.scene;
  return defaultScene === 'mobile' ? 'mobile' : 'pc';
}
const home = (host = '本机') => ({
  screen: 'home', mode: 'view', connectionId: 'local', host, heading: 'Codex 主菜单',
  body: '**Codex 主菜单**',
  options: [option('recent', '最近对话'), option('view', '选择对话'), option('new', '新对话'), sceneOption()],
});

function restore(stored) {
  if (stored?.menuVersion === MENU_VERSION && stored.stack?.length) {
    const state = structuredClone(stored);
    state.models ??= {};
    for (const frame of state.stack) {
      if (frame.screen === 'home' && !frame.options.some(choice => choice.action === 'scene')) frame.options.push(sceneOption());
      if (isConversation(frame)) setConversationOptions(frame);
    }
    return state;
  }
  // Rebuild numbered menus after an upgrade. Old selections can refer to a
  // removed action or archived project; preferences are independent of those menus.
  const models = [2, 3].includes(stored?.menuVersion) ? stored.models || {} : { local: stored?.models || {} };
  return { menuVersion: MENU_VERSION, stack: [home()], models };
}

const aliases = new Map(Object.entries({
  主菜单: 'home', 菜单: 'home', 帮助: 'home', help: 'home', 返回: 'back', 上一级: 'back', 场景: 'scene', 显示场景: 'scene',
  最近对话: 'recent', 新对话: 'new', 重命名: 'rename', 查看上下文: 'context', 上下文: 'context', 压缩: 'compact', 压缩上下文: 'compact',
  '?': 'shortcuts', '？': 'shortcuts', 查看快捷指令: 'shortcuts', 快捷指令: 'shortcuts',
  查看: 'view', 交互: 'interact', 项目: 'projects', 选择项目: 'project', 对话: 'chats',
  选择对话: 'chat', 状态: 'status', 进展: 'status', 记录: 'history', 模型: 'models', 查看模型: 'models', 切换模型: 'models', '查看/切换模型': 'models', 选择模型: 'model',
}));
const notificationCommands = new Map([['开启提醒','on'], ['关闭提醒','off'], ['查看提醒',''], ['提醒状态','']]);

export function isCompletionNumber(text) {
  const input = text.trim();
  return /^\d+$/.test(input) && input !== '0' && input !== '00';
}

export function parseMessage(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('//')) return { prompt: trimmed.slice(1) };
  if (notificationCommands.has(trimmed)) return { command:'notify', arg:notificationCommands.get(trimmed) };
  if (trimmed === '00') return { command: 'home', arg: '' };
  if (trimmed === '0') return { command: 'back', arg: '' };
  if (/^\d+$/.test(trimmed)) return { command: 'number', arg: trimmed };
  const compact = /^记录\s*(\d+)$/.exec(trimmed);
  if (compact) return { command: 'history', arg: compact[1] };
  const [, word = '', rest = ''] = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed) || [];
  const arg = rest.trim();
  if (word === '/say' && arg) return { prompt: arg };
  if (word.startsWith('/')) {
    const command = word.slice(1).toLowerCase();
    return { command: aliases.get(command) || command, arg };
  }
  if (aliases.has(word) && (!arg || word.startsWith('选择') || /^\d+$/.test(arg))) {
    return { command: aliases.get(word), arg };
  }
  return { prompt: text };
}

const top = state => state.stack.at(-1);
export function isChatPrompt(text, state) {
  return state?.menuVersion === MENU_VERSION && top(state)?.screen === 'talk' && 'prompt' in parseMessage(text);
}
export function isProgressQuery(text, state) {
  const parsed = parseMessage(text);
  if (parsed.command === 'status' && !parsed.arg) return true;
  return parsed.command === 'number' && state?.menuVersion === MENU_VERSION &&
    top(state).options[Number(parsed.arg) - 1]?.action === 'status';
}

function menuCell(label) {
  // Dynamic option labels already contain Markdown escapes. Escape only pipes
  // with an even number of preceding backslashes, including in saved menus.
  return label.replace(/[\r\n]+/g, ' ').replace(/(\\*)\|/g, (pipe, slashes) =>
    slashes.length % 2 ? pipe : slashes + '\\|');
}

const listTables = {
  recent: ['recentThread', '编号', '标题', '所在主机', '状态'],
  threads: ['thread', '编号', '标题', '所在主机', '状态'],
  projectStatus: ['thread', '编号', '标题', '所在主机', '状态', '最近进展'],
  projects: ['project', '编号', '项目', '所在主机', '对话数'],
  remote: ['connect', '编号', '主机', '接入方式'],
  models: ['model', '编号', '模型', '模型 ID', '默认'],
};

function hostLabel(connectionId, name, kind) {
  const host = String(name || connectionId || '').trim();
  if (kind === 'wsl' || (!kind && (connectionId?.startsWith('remote-wsl:') || /^WSL\s*·/i.test(host)))) {
    return markdownLabel('WSL · ' + host.replace(/^(?:WSL\s*·\s*)+/i, ''));
  }
  if (kind === 'local' || (connectionId === 'local' && !kind && ['local', '本机', '本机 Codex', '本机 Codex（本地）'].includes(host))) {
    return '本机 Codex（本地）';
  }
  if (kind === 'endpoint' || (!kind && connectionId === 'local')) return markdownLabel(host);
  return markdownLabel('远程 · ' + host.replace(/^(?:(?:SSH|远程)\s*·\s*)+/i, ''));
}

// Old menu snapshots keep the selection identity but may lack display metadata.
function savedCells(frame, choice) {
  const value = choice.value;
  switch (choice.action) {
    case 'recentThread':
    case 'thread':
      return [titleOf(value), hostLabel(value.connectionId || frame.connectionId, value.host || frame.host), '待刷新'];
    case 'project': return [markdownLabel(value.name), hostLabel(frame.connectionId, frame.host), '—'];
    case 'connect': return [markdownLabel(value.name), value.id.startsWith('remote-wsl:') ? 'WSL' : '远程连接'];
    case 'model': return [markdownLabel(value.name), markdownLabel(value.id), '—'];
  }
}

const menuFrame = state => state?.menuVersion === MENU_VERSION && state.stack?.length ? top(state) : home();

// Only the commands below the divider count toward folding. Data rows keep
// their original numbers whether the footer is open or closed.
export function mobileMenuActions(state) {
  const frame = menuFrame(state);
  const rowAction = listTables[frame.screen]?.[0];
  const actions = [];
  for (const [index, choice] of frame.options.entries()) {
    if (!rowAction || rowAction !== choice.action) actions.push({input:String(index + 1), label:choice.label});
  }
  const freeInput = {
    talk: ['文字', '继续对话，生成中可追加提示'],
    path: ['绝对路径', '指定此主机上的项目目录'],
    name: ['项目名称', '使用自定义名称创建项目'],
    rename: ['新名称', '重命名当前对话'],
  }[frame.screen];
  if (freeInput) actions.push({input:freeInput[0], label:freeInput[1]});
  if (frame.screen !== 'home') actions.push({input:'0', label:'返回上一级'}, {input:'00', label:'主菜单'});
  return { collapsed:frame.screen !== 'home' && actions.length > 3, actions };
}

export function withMenu(body, state, defaultScene = 'pc', { showShortcuts = false } = {}) {
  const frame = menuFrame(state);
  const mobile = effectiveScene(state, defaultScene) === 'mobile';
  const [rowAction, ...headers] = listTables[frame.screen] || [];
  const dataRows = [];
  for (const [index, choice] of frame.options.entries()) {
    if (!rowAction || rowAction !== choice.action) continue;
    const number = '`' + (index + 1) + '`';
    let cells = choice.cells || savedCells(frame, choice);
    // Older menu snapshots could copy an error reply into the progress column.
    if (frame.screen === 'projectStatus' && choice.errorSummary) cells = [...cells.slice(0, 3), '—'];
    if (mobile) {
      dataRows.push(number + ' ' + (choice.mobileName || cells[0]));
      if (frame.screen === 'projectStatus' && cells[3] && cells[3] !== '—') dataRows.push('进展：' + cells[3]);
    } else dataRows.push('| ' + [number, ...cells.map(menuCell)].join(' | ') + ' |');
  }
  let content = closeCodeFence(String(body).trimEnd());
  if (mobile && dataRows.length) content += '\n\n' + dataRows.join('  \n');
  else if (dataRows.length) {
    const table = ['| ' + headers.join(' | ') + ' |', '| ' + headers.map(() => '---').join(' | ') + ' |', ...dataRows];
    content += '\n\n' + table.join('\n');
  }
  const { collapsed, actions } = mobileMenuActions(state);
  if (mobile && collapsed && !showShortcuts) return content + '\n\n---\n\n`?` 查看快捷指令';
  const rows = actions.map(({input, label}) => {
    const key = /^\d+$/.test(input) ? '`' + input + '`' : input;
    return mobile ? key + ' ' + label : '| ' + key + ' | ' + menuCell(label) + ' |';
  });
  if (!mobile) rows.unshift('| 输入 | 操作 |', '| --- | --- |');
  return content + '\n\n---\n\n**' + (mobile ? '快捷指令' : '可输入') + ' · ' + frame.heading + '**\n\n' + rows.join(mobile ? '  \n' : '\n');
}

// A menu and its selected action must use the same catalogue snapshot. Writes
// invalidate it; a subsequent incoming message starts with a fresh catalogue.
function menuRequest(connections, state, defaultScene) {
  const catalogs = new Map();
  const routes = connections.listConnections?.({includeAliases:true}) || [{ id: 'local', name: '本机' }];
  const hosts = routes.filter(host=>!host.canonicalId);
  const forConnection = id => connections.forConnection ? connections.forConnection(id) : connections;
  return {
    defaultScene,
    get scene() { return effectiveScene(state, defaultScene); },
    forConnection,
    listConnections: options => options?.includeAliases ? routes : hosts,
    workspace(frame, refresh = false) {
      const id = frame.connectionId;
      if (refresh || !catalogs.has(id)) catalogs.set(id, loadWorkspace(forConnection(id)));
      return catalogs.get(id);
    },
  };
}
const getClient = (codex, frame) => codex.forConnection(frame.connectionId);
async function visibleThread(client, id) {
  if (client.isVisibleThread) return client.isVisibleThread(id);
  const threads = await client.listThreads({ includedThreadIds:[id], includeTurnStatus:false });
  return threads.some(thread => thread.id === id);
}
const selectedModel = (state, frame) => state.models[frame.connectionId]?.[frame.thread?.id];
const isConversation = frame => ['detail', 'talk'].includes(frame.screen);

function setConversationOptions(frame) {
  const models = option('models', '查看/切换模型');
  frame.options = [option('status', '查看进展与已生成内容'), option('history', '阅读对话记录'),
    frame.screen === 'talk' ? models : option('continue', '继续对话'), option('rename', '重命名对话'), option('context', '查看上下文')];
  if (frame.screen === 'detail') frame.options.push(models);
}

function updateConversationInfo(state, source, info) {
  for (const frame of state.stack) {
    if (isConversation(frame) && frame.connectionId === source.connectionId && frame.thread?.id === source.thread?.id) {
      frame.info = { ...frame.info, ...info };
    }
  }
}

// Carry the position with the displayed text, even across scene changes or a
// replay of a saved menu. A heading or a different reply has no read position.
function renderedTurn(frame, position, text) {
  return position ? {text, read:{connectionId:frame.connectionId, threadId:frame.thread.id, ...position}} : text;
}

function rememberBody(frame, reply) {
  frame.body = reply?.text ?? reply;
  frame.bodyRead = reply?.read ?? null;
  return reply;
}

function savedBody(frame) {
  return frame.bodyRead ? {text:frame.body, read:frame.bodyRead} : frame.body;
}

function prefixBody(prefix, reply) {
  const text = prefix + '\n\n' + (reply?.text ?? reply);
  return reply?.read ? {text, read:reply.read} : text;
}

async function describeConversation(codex, state, frame, showProgress = false) {
  const thread = await getClient(codex, frame).getThread(frame.thread.id, { limit: 1, includeContextUsage:false });
  if (frame.completionDetail && thread.id !== frame.thread.id) throw new Error('提醒中的对话身份已变更。');
  if (frame.completionDetail && thread.title) frame.thread = {...frame.thread, title:thread.title};
  const latest = thread.turns?.at(-1);
  frame.info = { model:thread.model, status:thread.status?.type ?? thread.status,
    lastTurnStatus:latest?.status ?? thread.lastTurnStatus,
    lastTurnCompletedAt:latest?.completedAt ?? thread.lastTurnCompletedAt };
  updateConversationInfo(state, frame, frame.info);
  if (isConversation(frame)) setConversationOptions(frame);
  const showsResult = !['active', 'systemError'].includes(frame.info.status)
    || latest?.assistantText || (showProgress && (latest?.liveText || latest?.progress));
  return renderedTurn(frame, showsResult && completedReadPosition(latest), statusOf(thread, { showProgress }));
}

function contextBody(frame, usage, status) {
  return '**对话上下文 · ' + titleOf(frame.thread) + '**\n\n' + contextDetails(usage, status);
}

async function readContext(client, frame, acceptedStatus) {
  const thread = await client.getThread(frame.thread.id, { limit:1, observe:false });
  return contextBody(frame, thread.contextUsage, thread.compactionStatus || acceptedStatus);
}
const location = frame => markdownLabel(frame.host);
const labelFor = (frame, scene) => [scene !== 'mobile' && location(frame), frame.project && markdownLabel(frame.project.name),
  markdownLabel(frame.thread?.title || '新对话')].filter(Boolean).join(' / ');
const invalid = '请使用当前菜单中显示的编号。';
const projectLabel = p => markdownLabel(p.name) + ' · ' + p.threads.length + ' 条对话';
function projectChoice(project, frame, kind) {
  const value = { key:project.key, name:project.name, cwd:project.roots.find(Boolean) || '' };
  return option('project', projectLabel(project), value, [
    markdownLabel(project.name), hostLabel(frame.connectionId, frame.host, kind), String(project.threads.length),
  ]);
}

function connectionMethod(conn) {
  if (conn.kind === 'wsl' || conn.id.startsWith('remote-wsl:')) return 'WSL';
  if (conn.kind === 'ssh' || (!conn.kind && conn.id.startsWith('remote-ssh-discovered:'))) return 'SSH';
  return 'Codex 远程连接';
}
function threadChoice(action, thread, connectionId, host, kind, status = threadStatus(thread)) {
  const value = { id:thread.id, title:thread.title, ...(action === 'recentThread' && { connectionId, host }) };
  const title = titleOf(thread);
  return option(action, title, value, [title, hostLabel(connectionId, host, kind), status]);
}

function frameFor(screen, previous, changes) {
  return {
    screen, mode: previous.mode, connectionId: previous.connectionId, host: previous.host,
    project: previous.project, thread: previous.thread, page: 1, options: [], ...changes,
  };
}

function paginate(frame, items) {
  const count = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  if (!Number.isSafeInteger(frame.page) || frame.page < 1 || frame.page > count) throw new Error('页码应在 1 至 ' + count + ' 之间。');
  const start = (frame.page - 1) * PAGE_SIZE;
  frame.options.push(...items.slice(start, start + PAGE_SIZE));
  if (frame.page < count) frame.options.push(option('page', '下一页', frame.page + 1));
  if (frame.page > 1) frame.options.push(option('page', '上一页', frame.page - 1));
  return count > 1 ? ' · 第 ' + frame.page + '/' + count + ' 页' : '';
}

async function describe(codex, state, f) {
  const client = () => getClient(codex, f);
  f.renderedScene = codex.scene;
  const mobile = codex.scene === 'mobile';
  switch (f.screen) {
    case 'scene': {
      f.heading = '显示场景';
      f.options.push(option('setScene', 'PC · 表格', 'pc'), option('setScene', '手机 · 数字列表', 'mobile'),
        option('setScene', '跟随默认设置', 'default'));
      return '**显示场景**\n\n当前：' + sceneNames[codex.scene] + (state.scene ? '' : '（跟随默认设置）');
    }
    case 'recent': {
      f.heading = '最近对话';
      f.page = Math.min(f.page,Math.ceil(recentChatLimit/PAGE_SIZE));
      const { chats, hasMore, unavailableHosts } = await loadRecentChats(codex, f.page, PAGE_SIZE, codex.scene,recentChatLimit);
      for (const chat of chats) f.options.push(threadChoice('recentThread', chat, chat.connectionId, chat.host, chat.connectionKind));
      if (hasMore) f.options.push(option('page', '下一页', f.page + 1));
      if (f.page > 1) f.options.push(option('page', '上一页', f.page - 1));
      if (!chats.length || unavailableHosts.length) f.options.push(option('page', '刷新列表', f.page));
      const notes = [];
      if (!chats.length && !unavailableHosts.length) notes.push('本页暂无对话。');
      if (unavailableHosts.length) notes.push('暂时无法读取：' + unavailableHosts.map(h => markdownLabel(h.name)).join('、') + '。');
      return ['**最近对话' + (f.page > 1 ? ' · 第 ' + f.page + ' 页' : '') + '**', ...notes].join('\n\n');
    }
    case 'remote': {
      f.heading = '远程连接';
      const remotes = (await codex.listConnections?.() || []).filter(conn => conn.id !== 'local');
      const pages = paginate(f, remotes.map(conn => ({
        ...option('connect', markdownLabel(conn.name), { id:conn.id, name:conn.name }, [markdownLabel(conn.name), connectionMethod(conn)]),
        mobileName:markdownLabel(conn.locationName || conn.name),
      })));
      return '**远程连接' + pages + '**\n\n' + (remotes.length ? '选择本次操作使用的连接。' : '尚未发现远程连接。在本机 Codex 桌面添加连接后，再查看此菜单。');
    }
    case 'projects': {
      const creating = f.mode === 'create';
      f.heading = creating ? '新对话' : '选择项目';
      let projects;
      try { projects = await codex.workspace(f); }
      catch (error) {
        f.catalogUnavailable = true;
        f.options.push(option('page', '刷新项目列表', 1));
        if (f.connectionId === 'local') f.options.push(option('remote', '选择远程项目'));
        return '**' + (mobile ? '' : location(f) + ' · ') + '无法读取项目**\n\n' + markdownLabel(error.message);
      }
      if (creating) projects = projects.filter(p => p.canCreateThread && p.roots.some(Boolean));
      const hostKind = codex.listConnections({includeAliases:true}).find(host => host.id === f.connectionId)?.kind;
      const pages = paginate(f, projects.map(project => projectChoice(project, f, hostKind)));
      if (creating) f.options.push(option('path', '创建项目'));
      if (f.connectionId === 'local') f.options.push(option('remote', '选择远程项目'));
      return '**' + (creating ? '新对话' : '选择对话') + (mobile ? '' : ' · ' + location(f)) + pages + '**\n\n' +
        (creating ? '选择项目即可在其中新建对话。' : projects.length ? '请选择项目。' : '此连接下暂无项目。');
    }
    case 'threads': {
      f.heading = '项目对话';
      const project = (await codex.workspace(f)).find(p => p.key === f.project.key);
      if (!project) throw new Error('这个项目已移除，请返回项目列表。');
      const hostKind = codex.listConnections({includeAliases:true}).find(host => host.id === f.connectionId)?.kind;
      const pages = paginate(f, project.threads.map(t => threadChoice('thread', t, f.connectionId, f.host, hostKind)));
      const choices = f.options.filter(o => o.action === 'thread');
      const start = (f.page - 1) * PAGE_SIZE;
      const visible = project.threads.slice(start,start + choices.length);
      const unread = visible.filter(t =>
        (t.status?.type ?? t.status) === 'notLoaded' && !t.lastTurnStatus);
      if (!mobile && unread.length && client().lastTurnStatuses) {
        try {
          const updates = new Map((await client().lastTurnStatuses(unread)).map(t => [t.id,t]));
          for (const choice of choices) {
            const update = updates.get(choice.value.id);
            if (update) choice.cells[2] = threadStatus(update);
          }
        } catch { /* The known project and numbered choices remain available during a host read failure. */ }
      }
      f.options.push(option('projectStatus', '查看项目进展'));
      return '**' + markdownLabel(project.name) + ' · 对话' + pages + '**\n\n' + (project.threads.length ? '请选择对话。' : '项目里还没有对话。');
    }
    case 'projectStatus': {
      f.heading = '项目进展';
      const project = (await codex.workspace(f)).find(p => p.key === f.project.key);
      if (!project) throw new Error('这个项目已移除，请返回项目列表。');
      const { body, entries } = await projectStatus(client(), project);
      const kind = codex.listConnections({includeAliases:true}).find(host => host.id === f.connectionId)?.kind;
      for (const {thread, status, progress} of entries) {
        const choice = threadChoice('thread', thread, f.connectionId, f.host, kind, status);
        choice.cells.push(progress);
        f.options.push(choice);
      }
      return body;
    }
    case 'detail':
    case 'talk': {
      f.heading = f.screen === 'talk' ? '对话交互' : '只读对话';
      f.contentLayout = 1;
      if (f.fresh) {
        setConversationOptions(f);
        return '**' + threadHeading({ ...f.thread, lastTurnStatus:'empty' }) + '**\n\n---\n\n发送第一条消息开始对话。';
      }
      return describeConversation(codex, state, f, f.completionDetail === true);
    }
    case 'rename':
      f.heading = '重命名对话';
      return '**重命名对话**\n\n当前名称：' + titleOf(f.thread);
    case 'history': {
      f.heading = '对话记录';
      f.contentLayout = 1;
      const entry = await readHistory(client(), f.thread.id, String(f.page));
      if (entry.older) f.options.push(option('page', '上一轮 · 更早', f.page + 1));
      if (entry.newer) f.options.push(option('page', '下一轮 · 更新', f.page - 1));
      return renderedTurn(f, entry.readPosition, entry.body);
    }
    case 'models': {
      f.heading = '查看/切换模型';
      f.contentLayout = 1;
      const [threadRead, catalogue] = await Promise.allSettled([
        client().getThread(f.thread.id, { limit:1, observe:false }), client().listModels(),
      ]);
      const thread = threadRead.value;
      const models = thread && catalogue.status === 'fulfilled' ? catalogue.value : [];
      const pages = paginate(f, models.map(m => option('model', markdownLabel(m.name || m.id),
        { id:m.id, name:m.name || m.id }, [markdownLabel(m.name || m.id), markdownLabel(m.id), m.isDefault ? '是' : '否'])));
      const createdModel = f.fresh && f.info?.model;
      const current = thread?.model || (thread && !thread.turns?.length && createdModel);
      const next = selectedModel(state, f);
      const sections = ['**对话模型 · ' + titleOf(f.thread) + pages + '**',
        '当前模型：' + (current ? markdownLabel(current) : thread ? '尚未记录' : '暂时无法读取')];
      if (!thread && createdModel) sections.push('创建时模型：' + markdownLabel(createdModel));
      if (next) sections.push('下轮模型：' + markdownLabel(next));
      if (threadRead.status === 'rejected') sections.push('无法读取对话：' + markdownLabel(threadRead.reason?.message || '请稍后重试。'));
      if (catalogue.status === 'rejected') sections.push('无法读取可选模型：' + markdownLabel(catalogue.reason?.message || '请稍后重试。'));
      if (thread && catalogue.status === 'fulfilled') sections.push(models.length ? '若要切换，选择下列模型。' : '当前没有可选模型。');
      return sections.join('\n\n');
    }
    case 'context': {
      f.heading = '查看上下文';
      f.options.push(option('compact', '压缩上下文'));
      return readContext(client(), f);
    }
    case 'path':
      f.heading = '项目位置';
      return '**创建项目' + (mobile ? '' : ' · ' + location(f)) + '**\n\n发送此连接上项目目录的绝对路径。';
    case 'name':
      f.heading = '创建项目';
      f.options.push(option('create', '使用目录名「' + markdownLabel(f.defaultName) + '」创建'));
      return '**创建项目' + (mobile ? '' : ' · ' + location(f)) + '**\n\n目录：' + markdownLabel(f.path, 300) + '\n\n请确定项目名称。';
    default: throw new Error('菜单已失效，请返回主菜单。');
  }
}

async function open(codex, state, screen, changes = {}, replace = false) {
  const f = frameFor(screen, top(state), changes);
  const body = await describe(codex, state, f);
  rememberBody(f, body);
  if (replace) state.stack.pop();
  state.stack.push(f);
  return body;
}

function originalMenuNotice(state, message) {
  const frame = top(state);
  const name = frame.thread?.title ? '「' + titleOf(frame.thread) + '」的' : '';
  return message + '已返回' + name + '「' + markdownLabel(frame.heading) + '」。';
}

async function openCompletion(connections, state, action, defaultScene) {
  const codex = menuRequest(connections, state, defaultScene);
  const host = codex.listConnections({includeAliases:true}).find(h => h.id === action.connectionId);
  if (!host || host.unavailableReason || !action.threadId) return null;
  const revision = host.revision;
  const client = codex.forConnection(host.id);
  let project = null;
  if (action.projectKey) {
    const projects = await loadWorkspace(client, {includedThreadIds:[action.threadId], includeTurnStatus:false});
    const match = projects.find(p => p.key === action.projectKey && p.threads.some(t => t.id === action.threadId));
    if (!match) return null;
    project = {key:match.key, name:match.name};
  } else if (!await visibleThread(client, action.threadId)) return null;
  // Keep the same client for membership validation and the detail read if the
  // connection registry is refreshed between the two asynchronous operations.
  const reply = await open({...codex, forConnection:() => client}, state, 'detail', {completionDetail:true, mode:'view', connectionId:host.id,
    host:host.name, project, thread:{id:action.threadId, title:action.title}});
  // Revisions identify a live connection only for this process and lookup.
  const hosts = await (connections.listConnections?.({includeAliases:true}) ?? codex.listConnections({includeAliases:true}));
  if (!hosts.some(h => h.id === action.connectionId && h.revision === revision && !h.unavailableReason)) return null;
  return reply;
}

async function refreshAfterCreate(codex, state, frame, createdThread) {
  const fresh = { ...frame, page: 1, heading: '项目对话', options: [] };
  try {
    await codex.workspace(fresh, true);
    fresh.body = await describe(codex, state, fresh);
  } catch {
    // The write succeeded. A failed catalogue read can only retry the read.
    fresh.options = [option('refresh', '刷新对话列表')];
    fresh.body = '**' + markdownLabel(frame.project.name) + ' · 对话**\n\n暂时无法刷新列表，可以再次刷新。';
  }
  if (createdThread && !fresh.options.some(o => o.action === 'thread' && o.value.id === createdThread.id)) {
    const hostKind = codex.listConnections({includeAliases:true}).find(host => host.id === fresh.connectionId)?.kind;
    fresh.options.unshift(threadChoice('thread', createdThread, fresh.connectionId, fresh.host, hostKind));
    fresh.body = '**' + markdownLabel(frame.project.name) + ' · 对话**\n\n请选择对话。';
  }
  return fresh;
}

async function startProjectChat(codex, state, project) {
  const parent = top(state);
  const retry = frameFor('createThread', parent, { mode:'create', project, thread:null });
  retry.heading = '新对话';
  retry.options.push(option('retryCreate', '在此项目中新建对话'));
  retry.body = '**' + markdownLabel(project.name) + ' · 新对话**';
  if (parent.screen === 'createThread') state.stack.pop();
  state.stack.push(retry);
  let created;
  try {
    created = await getClient(codex, retry).createThread({ projectId:project.key.slice('project:'.length), cwd:project.cwd });
  } catch (error) {
    retry.body += '\n\n未能在此项目中新建对话：' + markdownLabel(error.message, 500);
    return retry.body;
  }
  const threads = frameFor('threads', retry, { mode:'view' });
  state.stack[state.stack.length - 1] = await refreshAfterCreate(codex, state, threads, created);
  return open(codex, state, 'talk', { mode:'interact', thread:{ id:created.id, title:created.title || '新对话' }, info:{ model:created.model }, fresh:true });
}

async function renameSelected(codex, state, name) {
  const f = top(state);
  name = name.trim();
  if (!name || /[\x00-\x1f\x7f]/.test(name)) return '请输入单行对话名称。';
  const renamed = await getClient(codex, f).renameThread(f.thread.id, name);
  const title = renamed.title;
  state.stack.pop();
  for (const frame of state.stack) {
    if (frame.connectionId === f.connectionId && frame.thread?.id === f.thread.id) {
      frame.thread = { ...frame.thread, title };
      rememberBody(frame, '**' + threadHeading({ ...frame.info, ...frame.thread }) + '**\n\n---\n\n对话名称已更新。');
    }
    for (const choice of frame.options) {
      const row = choice.value;
      if ((choice.action !== 'thread' && choice.action !== 'recentThread') ||
          row.id !== f.thread.id || (row.connectionId || frame.connectionId) !== f.connectionId) continue;
      row.title = title;
      choice.label = titleOf(row);
      if (choice.cells) choice.cells[0] = choice.label;
    }
  }
  return top(state).body;
}

function back(state) {
  if (state.stack.length > 1) state.stack.pop();
  const f = top(state);
  return savedBody(f) || '**' + f.heading + '**';
}

async function refreshScene(codex, state) {
  const f = top(state);
  const oldLayout = (isConversation(f) || ['history','models'].includes(f.screen)) && !f.contentLayout;
  const missingPosition = (isConversation(f) || f.screen === 'history') && !Object.hasOwn(f, 'bodyRead');
  if (['home', 'createThread'].includes(f.screen) || ((f.renderedScene || 'pc') === codex.scene && !oldLayout && !missingPosition)) return;
  const next = { ...f, options:[] };
  const reply = rememberBody(next, await describe(codex, state, next));
  state.stack[state.stack.length - 1] = next;
  return reply;
}

async function reconcileMenu(codex, state) {
  const f = top(state);
  if (f.screen === 'scene') return;
  if (f.screen === 'recent') {
    const lastPage = Math.ceil(recentChatLimit/PAGE_SIZE);
    const remaining = recentChatLimit - (f.page-1)*PAGE_SIZE;
    if (f.page > lastPage || f.options.filter(o=>o.action==='recentThread').length > remaining ||
        f.options.some(o=>o.action==='page' && o.value > lastPage)) {
      return '最近对话列表已更新，请使用下面的编号。\n\n' + await open(codex,state,'recent',{page:lastPage},true);
    }
  }
  const completionRoot = f.thread ? state.stack.findLastIndex(frame => frame.completionDetail &&
    frame.connectionId === f.connectionId && frame.thread?.id === f.thread.id) : -1;
  const restoreCompletionOrigin = () => {
    state.stack.splice(completionRoot);
    codex.restoredCompletionOrigin = true;
    return originalMenuNotice(state, '提醒中的连接、项目或对话已不可用。');
  };
  const hosts = codex.listConnections({includeAliases:true});
  if (f.screen==='recent' && f.options.some(choice=>choice.action==='recentThread' &&
      !hosts.some(host=>host.id===choice.value.connectionId))) {
    // Refresh before interpreting the old number. Otherwise a deleted host
    // can remain in a saved menu, or its number could select a different chat.
    return '远程连接已移除，最近对话列表已更新，请使用下面的编号。\n\n' +
      await open(codex,state,'recent',{page:1},true);
  }
  if (f.connectionId !== 'local' && !hosts.some(host => host.id === f.connectionId)) {
    if (completionRoot > 0) return restoreCompletionOrigin();
    while (state.stack.length > 1 && top(state).connectionId !== 'local') state.stack.pop();
    const parent = top(state);
    if (parent.screen === 'recent') return '原连接已移除。\n\n' + await open(codex, state, 'recent', { page:parent.page }, true);
    const body = await open(codex, state, 'remote', {
      connectionId: 'local', host: state.stack[0].host, mode: parent.mode, project: null, thread: null,
    }, parent.screen === 'remote');
    return '原连接已不在 Codex 的远程连接列表中，请重新选择。\n\n' + body;
  }
  if (f.screen === 'remote') {
    const count = codex.listConnections().filter(host => host.id !== 'local').length;
    const page = Math.min(f.page, Math.max(1, Math.ceil(count / PAGE_SIZE)));
    const next = { ...f, page, options: [] };
    next.body = await describe(codex, state, next);
    const changed = next.options.length !== f.options.length || next.options.some((choice, i) =>
      choice.action !== f.options[i].action || JSON.stringify(choice.value) !== JSON.stringify(f.options[i].value));
    if (page !== f.page || changed) {
      state.stack[state.stack.length - 1] = next;
      return '远程连接列表已更新，请使用下面的编号。\n\n' + next.body;
    }
    f.options = next.options;
    return;
  }
  if (f.screen === 'recent' && f.options.some(o => o.action === 'recentThread' && !o.cells)) {
    const { chats } = await loadRecentChats(codex, f.page, PAGE_SIZE, codex.scene,recentChatLimit);
    for (const choice of f.options.filter(o => o.action === 'recentThread' && !o.cells)) {
      const row = choice.value;
      const chat = chats.find(t => t.id === row.id && t.connectionId === row.connectionId);
      if (chat) Object.assign(choice, threadChoice('recentThread', chat, chat.connectionId, chat.host, chat.connectionKind));
      else choice.cells = savedCells(f, choice);
    }
  }
  if (f.thread && !f.project && !await visibleThread(getClient(codex, f), f.thread.id)) {
    if (completionRoot > 0) return restoreCompletionOrigin();
    while (state.stack.length > 1 && top(state).screen !== 'recent') state.stack.pop();
    return '这条对话已不在可见列表中。\n\n' + await open(codex, state, 'recent', {
      mode:'view', page:top(state).page || 1, project:null, thread:null,
    }, top(state).screen === 'recent');
  }
  if (f.catalogUnavailable || (f.screen !== 'projects' && !f.project)) return;
  const projects = await codex.workspace(f);
  const byKey = new Map(projects.map(p => [p.key, p]));
  const project = f.project && byKey.get(f.project.key);
  const missingOption = f.screen === 'projects' && f.options.some(o =>
    o.action === 'project' && !byKey.has(o.value.key));
  if ((f.project && !project) || missingOption) {
    if (completionRoot > 0) return restoreCompletionOrigin();
    while (state.stack.length > 1 && top(state).project) state.stack.pop();
    const scope = { project: null, thread: null, mode: top(state).mode === 'create' ? 'create' : 'view', connectionId: f.connectionId, host: f.host };
    const body = await open(codex, state, 'projects', scope, top(state).screen === 'projects');
    return '项目列表已有变动，请从当前列表重新选择。\n\n' + body;
  }
  if (f.screen === 'projects') {
    // Keep the numbers the user already saw; update their names and counts
    // when returning to a saved page or repeating an invalid selection.
    for (const choice of f.options.filter(o => o.action === 'project')) {
      const latest = byKey.get(choice.value.key);
      Object.assign(choice, projectChoice(latest, f, hosts.find(host => host.id === f.connectionId)?.kind));
    }
  }
  if (!project) return;
  const threadIds = new Set(project.threads.map(thread => thread.id));
  const missingThread = f.thread && !threadIds.has(f.thread.id);
  const changedChoices = ['threads','projectStatus'].includes(f.screen) && f.options.some(o =>
    (o.action === 'thread' && !threadIds.has(o.value.id)) || o.action === 'newThread');
  if (missingThread || changedChoices) {
    if (completionRoot > 0) return restoreCompletionOrigin();
    while (state.stack.length > 1 && top(state).thread) state.stack.pop();
    const screen = top(state).screen === 'projectStatus' ? 'projectStatus' : 'threads';
    const body = await open(codex, state, screen, { project: f.project, thread: null }, top(state).screen === screen);
    return '对话列表已有变动，请从当前列表重新选择。\n\n' + body;
  }
  if (f.screen === 'threads') {
    const kind = hosts.find(host => host.id === f.connectionId)?.kind;
    for (const choice of f.options.filter(o => o.action === 'thread' && !o.cells)) {
      const thread = project.threads.find(t => t.id === choice.value.id);
      Object.assign(choice, threadChoice('thread', thread, f.connectionId, f.host, kind));
    }
  }
}

async function act(codex, state, choice) {
  const f = top(state);
  const value = choice.value;
  const client = () => getClient(codex, f);
  switch (choice.action) {
    case 'scene': return open(codex, state, 'scene', {}, f.screen === 'scene');
    case 'setScene': {
      if (value === 'default') delete state.scene;
      else state.scene = value;
      back(state);
      const body = await reconcileMenu(codex, state) || await refreshScene(codex, state) || savedBody(top(state));
      return prefixBody('当前显示场景：' + sceneNames[codex.scene] + (state.scene ? '。' : '（跟随默认设置）。'), body);
    }
    case 'recent': return open(codex, state, 'recent', { mode:'view', project:null, thread:null });
    case 'view':
    case 'new': return open(codex, state, 'projects', { mode:choice.action === 'new' ? 'create' : 'view', project:null, thread:null });
    case 'remote': return open(codex, state, 'remote');
    case 'connect': return open(codex, state, 'projects',
      { connectionId: value.id, host: value.name, project: null, thread: null });
    case 'projects': return open(codex, state, 'projects', { project: null, thread: null });
    case 'project': return f.mode === 'create' ? startProjectChat(codex, state, value) : open(codex, state, 'threads', { project:value, thread:null });
    case 'recentThread': {
      if (!codex.listConnections({includeAliases:true}).some(h => h.id === value.connectionId) ||
          !await visibleThread(codex.forConnection(value.connectionId), value.id)) {
        return '这条对话已不在可见列表中，请重新选择。\n\n' + await open(codex, state, 'recent', { page:f.page }, true);
      }
      return open(codex, state, 'detail', { connectionId:value.connectionId, host:value.host, project:null,
        mode:'view', thread:{ id:value.id, title:value.title } });
    }
    case 'thread': return open(codex, state, 'detail', { mode:'view', thread:value });
    case 'continue': return open(codex, state, 'talk', { mode:'interact', fresh:f.fresh });
    case 'rename': return open(codex, state, 'rename', { fresh:f.fresh });
    case 'context': return open(codex, state, 'context', {}, f.screen === 'context');
    case 'compact': {
      if (f.screen !== 'context') return invalid;
      const result = await client().compactThread(f.thread.id);
      const receipt = result.status === 'completed' ? '上下文压缩已完成。' : '已提交上下文压缩。';
      try {
        rememberBody(f, await readContext(client(), f, result.status));
      } catch (error) {
        rememberBody(f, contextBody(f, null, result.status) + '\n\n暂时无法刷新用量：' + markdownLabel(error.message));
      }
      return receipt + '\n\n' + f.body;
    }
    case 'page': return open(codex, state, f.screen, { page:value, ...(f.screen === 'models' && {fresh:f.fresh, info:f.info}) }, true);
    case 'refresh': return open(codex, state, 'threads', { page: 1 }, true);
    case 'projectStatus': return open(codex, state, 'projectStatus', {}, f.screen === 'projectStatus');
    case 'status': return describeConversation(codex, state, f, true);
    case 'history': return open(codex, state, 'history', { page: value || 1 }, f.screen === 'history');
    case 'models': return open(codex, state, 'models', {fresh:f.fresh, info:f.info}, f.screen === 'models');
    case 'model': {
      if (f.screen !== 'models') return invalid;
      const available = await client().listModels();
      if (!available.some(m => m.id === value.id)) {
        return '此模型已不在可选列表中，请重新选择。\n\n' + await open(codex, state, 'models', {fresh:f.fresh, info:f.info}, true);
      }
      if (!await visibleThread(client(), f.thread.id)) throw new Error('对话已归档或不可用，请重新选择。');
      const models = state.models[f.connectionId] || {};
      state.models[f.connectionId] = { ...models, [f.thread.id]: value.id };
      state.stack.pop();
      return '已为 **' + labelFor(f, codex.scene) + '** 选择 **' + markdownLabel(value.name) + '**，下次对话时生效。';
    }
    case 'path': return open(codex, state, 'path');
    case 'create': {
      const project = await client().createProject({ name: value || f.defaultName, path: f.path });
      while (['path','name'].includes(top(state).screen)) state.stack.pop();
      return '**项目已创建 · ' + markdownLabel(project.name) + '**\n\n' + await startProjectChat(codex, state, {
        key:'project:' + project.id, name:project.name, cwd:project.roots.find(Boolean) || f.path,
      });
    }
    case 'retryCreate': return f.screen === 'createThread' ? startProjectChat(codex, state, f.project) : invalid;
    default: return invalid;
  }
}

function itemNumber(f, arg, kind) {
  if (!/^[1-9]\d*$/.test(arg)) return;
  const selected = f.options[Number(arg) - 1];
  if (selected && (!kind || selected.action === kind)) return selected;
}

async function command(codex, state, { command, arg }) {
  const f = top(state);
  const localHost = state.stack[0].host;
  if (command === 'home' && !arg) { state.stack = [home(localHost)]; return back(state); }
  if (command === 'scene' && !arg) return act(codex, state, sceneOption());
  if (command === 'back' && !arg) {
    const body = back(state);
    const refreshed = await reconcileMenu(codex, state);
    if (refreshed) return refreshed;
    if (f.completionDetail) return body;
    const current = top(state);
    if (current.screen === 'recent') return open(codex, state, 'recent', { page:current.page }, true);
    if (isConversation(current)) return open(codex, state, current.screen, {
      fresh:current.fresh, info:current.info, completionDetail:current.completionDetail,
    }, true);
    return await refreshScene(codex, state) || body;
  }
  if (command === 'interact' && !arg && f.screen === 'detail') return act(codex, state, option('continue'));
  if (['context','compact'].includes(command) && !arg && f.thread && (isConversation(f) || f.screen === 'context')) {
    return act(codex, state, option(command === 'compact' && f.screen === 'context' ? 'compact' : 'context'));
  }
  if (command === 'rename' && f.thread && ['detail','talk'].includes(f.screen)) {
    const prompt = await act(codex, state, option('rename'));
    return arg ? renameSelected(codex, state, arg) : prompt;
  }
  if (['recent','new','view','interact','chat'].includes(command) && !arg) {
    state.stack = [home(localHost)];
    return act(codex, state, option(['interact','chat'].includes(command) ? 'view' : command));
  }
  if (['number', 'project', 'chat', 'model'].includes(command)) {
    const kind = { project:'project', chat:f.screen === 'recent' ? 'recentThread' : 'thread', model:'model' }[command];
    const choice = itemNumber(f, arg, kind);
    return choice ? act(codex, state, choice) : invalid;
  }
  if (command === 'projects') {
    const scope = { connectionId: f.connectionId, host: f.host, mode: 'view', project: null, thread: null, page: arg ? Number(arg) : 1 };
    const candidate = restore(state);
    candidate.stack = [home(localHost)];
    const body = await open(codex, candidate, 'projects', scope);
    state.stack = candidate.stack;
    return body;
  }
  if (command === 'chats' && f.project) return open(codex, state, 'threads', { thread: null, page: arg ? Number(arg) : 1 }, f.screen === 'threads');
  if (command === 'status' && !arg) {
    if (f.thread) return act(codex, state, option('status'));
    if (f.project) return act(codex, state, option('projectStatus'));
  }
  if (command === 'history' && f.thread && (!arg || /^[1-9]\d*$/.test(arg))) return act(codex, state, option('history', '', Number(arg) || 1));
  if (command === 'models' && (isConversation(f) || f.screen === 'models') && !arg) return act(codex, state, option('models'));
  return invalid;
}

function validPath(value) {
  return /^(?:\/(?!\/)|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value) && !/[\r\n\0]/.test(value);
}

async function restoreSelectedThread(codex, state, stored) {
  const old = [2, 3].includes(stored?.menuVersion) && stored.stack?.at(-1);
  if (!old?.thread?.id || !['talk', 'detail'].includes(old.screen)) return false;
  const mode = old.screen === 'talk' ? 'interact' : 'view';
  if (old.mode !== mode) return false;
  const oldKey = old.project?.key || 'standalone';
  const currentKey = oldKey.startsWith('cwd:') ? 'history' : oldKey;
  const project = (await codex.workspace(old)).find(p => p.key === currentKey);
  const thread = project?.threads.find(t => t.id === old.thread.id);
  if (!thread) return false;
  const scope = { mode:'view', connectionId: old.connectionId, host: old.host };
  const candidate = { ...state, stack: [...state.stack] };
  await open(codex, candidate, 'projects', scope);
  await open(codex, candidate, 'threads', { project: { key: project.key, name: project.name } });
  await open(codex, candidate, 'detail', { thread: { id: thread.id, title: thread.title }, fresh: old.fresh });
  if (mode === 'interact') await open(codex, candidate, 'talk', { mode, fresh: old.fresh });
  state.stack = candidate.stack;
  return true;
}

async function notificationReply(configure, sessionId, arg) {
  const mode = arg.toLowerCase();
  if (!['', 'status', 'on', 'off'].includes(mode)) return '发送「开启提醒」「关闭提醒」或「查看提醒」。';
  if (!configure) return '此服务尚未提供完成提醒。';
  const enabled = ['on', 'off'].includes(mode) ? await configure(sessionId, mode === 'on') : await configure(sessionId);
  return enabled ? '本会话的完成提醒已开启。每 5 分钟检查一次，只有出现未读且尚未报告的新完成答复时才发送清单。' : '本会话的完成提醒已关闭。';
}

export function createChatHandler({ codex: connections, getSession, saveSession, send, sendProgress, runPrompt,
  getDefaultScene = () => 'pc', completionNotifications, onTurnRead, onCompletionActionHandled, completionAction:defaultAction }) {
  return async ({ sessionId, text, completionAction = defaultAction }) => {
    const stored = await getSession(sessionId);
    const state = restore(stored);
    const defaultScene = await getDefaultScene();
    let parsed = parseMessage(text);
    const deliver = async (sender, body, menu, fallback, options) => {
      const scene = effectiveScene(menu, fallback);
      const message = typeof body === 'function' ? body(scene) : body;
      const formatted = withMenu(message?.text ?? message, menu, fallback, options);
      if (message?.deliveredTurn) await sender(sessionId, formatted, scene, message.deliveredTurn);
      else await sender(sessionId, formatted, scene);
      if (message?.read) await onTurnRead?.(sessionId, message.read);
    };
    if (completionAction) {
      const handled = result => onCompletionActionHandled?.(sessionId, completionAction, result);
      // Preserve the posted order. A reminder saved by an older version has one item.
      const items = completionAction.items ?? [completionAction];
      const input = text.trim();
      const numbered = isCompletionNumber(input);
      const number = numbered && /^[1-9]\d*$/.test(input) ? Number(input) : 0;
      if ((parsed.command === 'shortcuts' && !parsed.arg) || (numbered && (number < 1 || number > items.length + 1))) {
        const scene = completionAction.scene ?? effectiveScene(state, defaultScene);
        await send(sessionId, formatCurrentCompletions(items, scene), scene);
        return;
      }
      if (number === items.length + 1) {
        await handled('ignored');
        await deliver(send, originalMenuNotice(state, '已忽略本次提醒清单。'), state, defaultScene, {showShortcuts:true});
        return;
      }
      if (number > 0) {
        const candidate = structuredClone(state);
        let reply, failure = '提醒中的连接、项目或对话已移除、归档或不可用。';
        try {
          if (stored && stored.menuVersion !== MENU_VERSION) {
            await restoreSelectedThread(menuRequest(connections, candidate, defaultScene), candidate, stored).catch(() => false);
          }
          reply = await openCompletion(connections, candidate, items[number - 1], defaultScene);
        } catch { failure = '暂时无法读取提醒中的连接或对话。'; }
        if (!reply) {
          await handled('unavailable');
          await deliver(send, originalMenuNotice(state, failure), state, defaultScene, {showShortcuts:true});
          return;
        }
        await saveSession(sessionId, candidate);
        await handled('opened');
        await deliver(send, reply, candidate, defaultScene);
        return;
      }
      // Release the old numbers before a normal prompt releases its session's input queue.
      await handled('superseded');
    }
    if (parsed.command === 'notify') {
      const reply = await notificationReply(completionNotifications, sessionId, parsed.arg);
      await deliver(send, reply, state, defaultScene);
      return;
    }
    const codex = menuRequest(connections, state, defaultScene);
    const primary = codex.listConnections?.().find(conn => conn.id === 'local');
    if (primary) state.stack[0].host = primary.name;
    if (stored && stored.menuVersion !== MENU_VERSION) {
      const restored = await restoreSelectedThread(codex, state, stored).catch(() => false);
      if (!restored || /^[1-9]\d*$/.test(text.trim())) {
        await saveSession(sessionId, state);
        const message = restored ? '菜单已更新，请使用下面的编号。' : '菜单已更新，请重新选择项目和对话。';
        await deliver(send, prefixBody(message, savedBody(top(state))), state, codex.defaultScene);
        return;
      }
    }
    const f = top(state);
    // POSIX project paths begin with the same slash used by command shortcuts.
    if (f.screen === 'path' && text.trim().startsWith('/') && !['back', 'home', 'scene', 'shortcuts'].includes(parsed.command)) {
      parsed = { prompt: text };
    }
    if (f.screen === 'rename' && !['back','home','shortcuts'].includes(parsed.command) && text.trim() !== '/scene') parsed = { prompt:text };
    const showShortcuts = parsed.command === 'shortcuts' && !parsed.arg;
    let reply;
    let turnStarted = false;
    const currentMenu = async () => runPrompt ? await getSession(sessionId) || state : state;
    try {
      const leaving = !parsed.arg && ['home', 'back', 'view', 'recent', 'new', 'projects', 'scene'].includes(parsed.command);
      const refreshed = !leaving && await reconcileMenu(codex, state);
      if (refreshed) reply = refreshed;
      else if (showShortcuts) {
        const updated = await refreshScene(codex, state);
        const current = top(state);
        if (!updated && isConversation(current) && !current.fresh) rememberBody(current, await describeConversation(codex, state, current));
        if (!updated && current.bodyRead && ['context','models'].includes(current.screen)) {
          await open(codex, state, current.screen, {page:current.page, info:current.info, fresh:current.fresh}, true);
        }
        const summary = ['context', 'models'].includes(current.screen) ? top(state).body : current.body?.split('\n', 1)[0];
        reply = summary || '**' + current.heading + '**';
      }
      else if (!leaving && parsed.command === 'number' && (f.renderedScene || 'pc') !== codex.scene &&
          !['home','createThread'].includes(f.screen)) {
        const oldChoice = itemNumber(f, parsed.arg);
        const body = await refreshScene(codex, state);
        const newChoice = itemNumber(top(state), parsed.arg);
        const identity = o => o && [o.action, o.value?.connectionId, o.value?.id ?? o.value?.key ?? o.value];
        reply = JSON.stringify(identity(oldChoice)) === JSON.stringify(identity(newChoice))
          ? await command(codex, state, parsed) : body;
      }
      else if ('command' in parsed) reply = await command(codex, state, parsed);
      else if (f.screen === 'rename') reply = await renameSelected(codex, state, parsed.prompt);
      else if (f.screen === 'path') {
        const path = parsed.prompt.trim();
        if (!validPath(path)) reply = '请输入当前连接上的绝对目录路径。';
        else {
          const defaultName = path.split(/[\\/]/).filter(Boolean).at(-1)?.replace(/:$/, '') || '项目';
          reply = await open(codex, state, 'name', { path, defaultName });
        }
      } else if (f.screen === 'name') {
        const name = parsed.prompt.trim();
        reply = name && !/[\r\n\0]/.test(name) ? await act(codex, state, option('create', '', name)) : '请输入单行项目名称。';
      } else if (f.screen === 'talk' && f.mode === 'interact') {
        const client = getClient(codex, f);
        const tracked = client.hasActiveTurn?.(f.thread.id);
        const thread = !tracked && !f.fresh ? await client.getThread(f.thread.id, { limit: 1, includeContextUsage: false }) : null;
        if (tracked || thread?.status === 'active') {
          await client.steerTurn(f.thread.id, parsed.prompt, thread?.turns?.at(-1)?.id);
          reply = '**已追加提示 · ' + labelFor(f, codex.scene) + '（进行中）**\n\nCodex 将在当前任务中处理这条补充。';
        } else {
          delete f.fresh;
          await saveSession(sessionId, state);
          turnStarted = true;
          const operation = async () => {
            let lastUpdate = Date.now();
            let pending = Promise.resolve();
            const progress = (body) => {
              if (sendProgress) pending = pending.then(async () => deliver(sendProgress, body, await currentMenu(), await getDefaultScene())).catch(() => {});
            };
            progress(scene => '**已开始处理 · ' + labelFor(f, scene) + '（进行中）**');
            try {
              let completed;
              const result = await client.sendTurn(f.thread.id, parsed.prompt, {
                model: selectedModel(state, f),
                onCompleted(turn) { completed = turn?.hasAssistantText !== false && completedReadPosition(turn, false); },
                onProgress(detail) {
                  if (!detail || Date.now() - lastUpdate < 45000) return;
                  lastUpdate = Date.now();
                  progress(scene => '**Codex 进展 · ' + labelFor(f, scene) + '（进行中）**\n\n' + detail);
                },
              });
              const deliveredTurn = completed && result?.trim() && { connectionId:f.connectionId, threadId:f.thread.id, ...completed };
              return scene => {
                const text = '**Codex 回复 · ' + labelFor(f, scene) + '（已完成）**\n\n' + closeCodeFence(result || '本轮已结束。');
                return deliveredTurn ? {text, deliveredTurn} : text;
              };
            } finally { await pending; }
          };
          reply = await (runPrompt ? runPrompt(operation, {connectionId:f.connectionId, client,
            routes:codex.listConnections({includeAliases:true})}) : operation());
        }
      } else reply = invalid;
    } catch (error) {
      const failure = scene => {
        const message = (scene === 'mobile' && error?.publicMessage) || error?.message || '请稍后重试。';
        return '**操作未完成' + (f.thread ? ' · ' + labelFor(f, scene) : '') + '**\n\n' +
          (scene === 'mobile' ? message.split('\n').map(line => markdownLabel(line, Infinity)).join('  \n') : markdownLabel(message, 500));
      };
      reply = turnStarted ? failure : failure(codex.scene);
    }
    if (!turnStarted) {
      if (reply === invalid) reply = await refreshScene(codex, state).catch(() => null) || savedBody(top(state)) || invalid;
      else if (!showShortcuts && !codex.restoredCompletionOrigin && top(state).mode === 'view' &&
          !(f.screen === 'scene' && f !== top(state))) rememberBody(top(state), reply);
      await saveSession(sessionId, state);
    }
    const menu = turnStarted ? restore(await currentMenu()) : state;
    await deliver(send, reply, menu, turnStarted ? await getDefaultScene() : codex.defaultScene, { showShortcuts });
  };
}
