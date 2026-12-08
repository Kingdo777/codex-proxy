import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import app from '../package.json' with { type: 'json' };

// Desktop lists interactive threads from the current account's state index.
// Its ordinary sidebar excludes ephemeral work and background suggestions.
const threadList = { limit: 100, modelProviders: [], sourceKinds: [], currentAccountOnly: true, useStateDbOnly: true };
const turnStates = new Set(['completed', 'failed', 'interrupted', 'inProgress']);
const statusBudgetMs = 1500;
const maxStatusRequests = 4;

function lastTurnFields(turn, empty = false) {
  return {
    lastTurnStatus: turnStates.has(turn?.status) ? turn.status : empty ? 'empty' : null,
    lastTurnCompletedAt: Number.isFinite(turn?.completedAt) ? turn.completedAt : null,
  };
}

function visibleThread(thread) {
  return Boolean(thread?.id) && !thread.archived && !thread.archivedAt && !thread.ephemeral &&
    !thread.parentThreadId && !thread.attachedToThreadId && !thread.source?.subAgent &&
    thread.source !== 'exec' && thread.threadSource !== 'ambient_suggestions' &&
    !/(?:^|[\\/])archived_sessions[\\/](?:\d{4}[\\/]\d{2}[\\/]\d{2}[\\/])?rollout-[^\\/]+\.jsonl$/i.test(thread.path || '');
}

function projectMetadata(project) {
  return { id: project.id, name: project.name, roots: project.roots.map(root => root.path) };
}

function textInput(text) {
  return [{ type: 'text', text, text_elements: [] }];
}

function visibleDraft(turn, stream) {
  // History already contains completed messages, including ones emitted before
  // this client attached. Overlay the live copy by item ID to preserve order.
  const items = new Map();
  for (const item of turn.items || []) {
    if (item.type === 'agentMessage' && item.text) {
      items.set(item.id ?? Symbol(), { text: item.text, partial: false });
    }
  }
  if (stream?.turnId === turn.id) {
    for (const [id, fragment] of stream.items) {
      const saved = items.get(id);
      // All pre-subscription items stay first. Items we observed keep their
      // start order even when several of them are already present in history.
      items.delete(id);
      if (fragment.text && (!saved || fragment.completed ||
          (!fragment.partial && fragment.text.length >= saved.text.length))) {
        items.set(id, fragment);
      } else if (saved) {
        items.set(id, saved);
      }
    }
  }
  const messages = [...items.values()];
  return messages.length ? {
    liveText: messages.map(item => item.text).join('\n\n'),
    liveTextPartial: messages.some(item => item.partial),
  } : {};
}

function summarizeTurn(turn) {
  const items = turn.items || [];
  const agentItems = items.filter(item => item.type === 'agentMessage' && item.text);
  const answer = agentItems.findLast(item => item.phase === 'final_answer')
    || agentItems.findLast(item => item.phase !== 'commentary');
  const progress = items.findLast(item =>
    (item.type === 'agentMessage' && item.phase === 'commentary') || item.type === 'plan');
  const lastTool = items.findLast(item =>
    ['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(item.type));
  const activities = { commandExecution: '执行命令', fileChange: '修改文件', mcpToolCall: '调用工具', webSearch: '搜索网页' };
  return {
    id: turn.id,
    status: turn.status,
    ...(Number.isFinite(turn.completedAt) ? { completedAt: turn.completedAt } : {}),
    userText: items.filter(item => item.type === 'userMessage').flatMap(item =>
      item.content.filter(part => part.type === 'text').map(part => part.text)).join('\n'),
    assistantText: answer?.text || '',
    progress: progress?.text || activities[lastTool?.type] || '',
  };
}

function methodUnavailable(error, method) {
  if (error.code === -32601) return true;
  // Some Codex versions reject unknown requests while decoding their method enum.
  return error.code === -32600 && error.message.startsWith('Invalid request: unknown variant `' + method + '`');
}

function serverRequestResponse(method) {
  switch (method) {
    case 'item/fileChange/requestApproval':
    case 'item/commandExecution/requestApproval':
      return { result: { decision: 'decline' } };
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { result: { decision: 'abort' } };
    case 'item/permissions/requestApproval':
      return { result: { permissions: {}, scope: 'turn' } };
    case 'mcpServer/elicitation/request':
      return { result: { action: 'decline', content: null, _meta: null } };
    default:
      return { error: { code: -32601, message: 'This chat client does not implement ' + method } };
  }
}

// Start collecting before turn/start resolves: stdout can deliver the result and
// several notifications in one read, before the promise continuation assigns an ID.
class TurnTracker {
  constructor(onProgress) {
    this.onProgress = onProgress;
    this.buffer = [];
    this.earlyRequests = [];
    this.identity = Promise.withResolvers();
    this.identity.promise.catch(() => {});
    this.answer = '';
    this.done = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // A transport error can arrive while sendTurn is still awaiting the start RPC.
    this.done.catch(() => {});
  }

  started(turn) {
    this.turnId = turn.id;
    this.identity.resolve(turn.id);
    for (const { turnId, respond } of this.earlyRequests) {
      if (turnId === this.turnId) respond();
    }
    this.earlyRequests = [];
    for (const event of this.buffer) this.notify(...event);
    this.buffer = [];
    if (turn.status !== 'inProgress') this.notify('turn/completed', { turn });
  }

  notify(method, params) {
    if (!['item/completed', 'turn/plan/updated', 'turn/completed', 'error'].includes(method)) return;
    if (method === 'item/completed' && params.item.type !== 'agentMessage') return;
    if (!this.turnId) {
      this.buffer.push([method, params]);
      return;
    }
    if ((params.turnId || params.turn?.id) !== this.turnId) return;
    if (method === 'item/completed') {
      if (params.item.phase === 'commentary') this.progress(params.item.text);
      else if (params.item.text) this.answer = params.item.text;
    } else if (method === 'turn/plan/updated') {
      this.progress(params.plan.find(step => step.status === 'inProgress')?.step || params.explanation);
    } else if (method === 'error' && !params.willRetry) {
      // Codex can report recoverable item failures. The terminal turn status
      // decides whether the overall request succeeded.
      this.errorMessage = params.error?.message;
    } else if (method === 'turn/completed') {
      const turn = params.turn;
      if (turn.status === 'completed') this.resolve(summarizeTurn(turn).assistantText || this.answer);
      else this.reject(new Error(turn.error?.message || this.errorMessage
        || (turn.status === 'interrupted' ? '本轮对话已中断。' : 'Codex 未能完成本轮对话。')));
    }
  }

  progress(text) {
    if (text && this.onProgress) Promise.resolve().then(() => this.onProgress(text)).catch(() => {});
  }

  serverRequest(turnId, respond) {
    if (this.turnId === turnId) respond();
    else if (!this.turnId && this.startRequested) this.earlyRequests.push({ turnId, respond });
  }
}

export class CodexClient {
  constructor({
    executable = process.env.CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex',
    endpoint = process.env.CODEX_APP_SERVER_URL,
    tokenFile = process.env.CODEX_APP_SERVER_TOKEN_FILE,
    spawnProcess = spawn,
  } = {}) {
    this.executable = executable;
    this.endpoint = endpoint;
    this.tokenFile = tokenFile;
    this.spawnProcess = spawnProcess;
    this.nextId = 0;
    this.requests = new Map();
    this.turns = new Map();
    this.viewed = new Set();
    this.observers = new Map();
    this.liveOutput = new Map();
    this.recentTurns = new Map();
    this.statusRequests = new Map();
    this.explicitDefaultNames = new Set();
  }

  metadata(thread) {
    const preview = thread.preview?.trim().split('\n')[0].slice(0, 100);
    const name = thread.name?.trim();
    const explicit = thread.name === '新对话' && this.explicitDefaultNames.has(thread.id);
    const placeholder = name === '新对话' && thread.threadSource?.startsWith('codex-proxy') && !explicit;
    return {
      id: thread.id,
      title: (placeholder && preview) || name || preview || '未命名对话',
      cwd: thread.cwd || '',
      projectId: thread.projectId || null,
      ...(!thread.projectId && thread.threadSource === 'codex-proxy-standalone' ? { standalone: true } : {}),
      model: thread.model || null,
      status: thread.status?.type || (typeof thread.status === 'string' ? thread.status : 'notLoaded'),
      updatedAt: thread.updatedAt,
      // thread/list omits history and returns turns:[] even for existing work.
      ...lastTurnFields(thread.turns?.at(-1)),
    };
  }

  stdioTransport() {
    const child = this.spawnProcess(this.executable, ['app-server'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const transport = {
      opened: Promise.resolve(),
      write: text => child.stdin.write(text + '\n'),
      close: () => child.kill(),
    };
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => this.frame(transport, line));
    child.once('error', error => this.disconnect(transport, new Error(error.code === 'ENOENT'
      ? '未找到 Codex CLI。请将 CODEX_BIN 设为 Codex 可执行文件的路径。'
      : '无法启动 Codex：' + error.message)));
    child.stdin.on('error', () => this.disconnect(transport, new Error('Codex 通信管道已断开。')));
    child.once('close', () => this.disconnect(transport, new Error('Codex 连接已关闭，请重新发送请求。')));
    return transport;
  }

  websocketTransport() {
    const url = new URL(this.endpoint);
    if (!['ws:', 'wss:'].includes(url.protocol)) throw new Error('CODEX_APP_SERVER_URL 需要 ws:// 或 wss:// 地址。');
    const headers = {};
    if (this.tokenFile) {
      const token = readFileSync(this.tokenFile, 'utf8').trim();
      if (!token || /[\r\n]/.test(token)) throw new Error('Codex 连接令牌文件内容无效。');
      headers.Authorization = 'Bearer ' + token;
    }
    const socket = new WebSocket(url, { headers });
    const transport = {
      write: text => socket.send(text),
      close: () => socket.close(),
    };
    transport.opened = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('连接共享 Codex 服务超时。')), 15_000);
      socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
      const ended = () => {
        clearTimeout(timeout);
        const error = new Error('共享 Codex 连接已断开，请检查服务地址和连接令牌。');
        reject(error);
        this.disconnect(transport, error);
      };
      socket.addEventListener('error', ended, { once: true });
      socket.addEventListener('close', ended, { once: true });
    });
    socket.addEventListener('message', event => this.frame(transport, event.data));
    return transport;
  }

  frame(transport, data) {
    if (transport !== this.transport) return;
    try {
      this.receive(JSON.parse(data));
    } catch {
      this.disconnect(transport, new Error('Codex 返回了无效的协议消息。'));
    }
  }

  async connect() {
    if (!this.ready) {
      const transport = this.endpoint ? this.websocketTransport() : this.stdioTransport();
      this.transport = transport;
      this.ready = transport.opened.then(() => this.rpc('initialize', {
        clientInfo: { name: app.name, title: 'Codex Proxy', version: app.version },
        capabilities: { experimentalApi: true },
      })).then(info => {
        this.serverInfo = info;
        transport.write('{"method":"initialized"}');
      }).catch(error => {
        this.disconnect(transport, error);
        throw error;
      });
    }
    await this.ready;
  }

  disconnect(transport, error) {
    if (transport !== this.transport) return;
    this.transport = null;
    this.ready = null;
    for (const request of this.requests.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    this.requests.clear();
    for (const turn of this.turns.values()) turn.reject(error);
    this.observers.clear();
    this.liveOutput.clear();
    for (const pending of this.statusRequests.values()) pending.outdated = true;
    this.recentTurns.clear();
    this.turnListUnavailable = false;
    transport.close();
  }

  close() {
    if (this.transport) this.disconnect(this.transport, new Error('Codex 代理已关闭。'));
  }

  receive(message) {
    if (message.method && message.id != null) {
      const respond = () => this.transport.write(JSON.stringify({ id: message.id, ...serverRequestResponse(message.method) }));
      const { threadId, turnId } = message.params ?? {};
      // Shared services can replay pending approvals while a client joins an
      // existing thread. Only answer for the turn this client actually started.
      if (threadId && turnId) this.turns.get(threadId)?.serverRequest(turnId, respond);
      else if (!this.endpoint || (!threadId && !/approval/i.test(message.method))) respond();
    } else if (message.method) {
      this.trackStream(message.method, message.params || {});
      this.turns.get(message.params?.threadId)?.notify(message.method, message.params);
    } else {
      const request = this.requests.get(message.id);
      if (!request) return;
      this.requests.delete(message.id);
      clearTimeout(request.timeout);
      if (message.error) {
        const detail = /already has an active writer/i.test(message.error.message)
          ? '另一个 Codex 客户端仍占用这个对话。请先在那里释放对话，再从这里续聊。'
          : message.error.message;
        request.reject(Object.assign(new Error(detail), { code: message.error.code }));
      } else {
        request.resolve(message.result);
      }
    }
  }

  trackStream(method, params) {
    const { threadId, turnId, item, itemId, delta } = params;
    if (!threadId) return;
    if (method === 'turn/started' || method === 'turn/completed' || method === 'thread/status/changed') {
      this.recentTurns.delete(threadId);
      const pending = this.statusRequests.get(threadId);
      if (pending) pending.outdated = true;
    }
    if (method === 'thread/status/changed') {
      if (params.status.type === 'active' && this.viewed.has(threadId)) this.observe(threadId);
      if (params.status.type !== 'active') this.endObservation(threadId);
      return;
    }
    if (!this.turns.has(threadId) && !this.observers.has(threadId)) return;
    const ownedId = this.turns.get(threadId)?.turnId;
    if (ownedId && turnId && ownedId !== turnId) return;
    let stream = this.liveOutput.get(threadId);
    if (method === 'turn/completed') {
      if (stream?.turnId === params.turn.id) this.liveOutput.delete(threadId);
      return;
    }
    const messageEvent = (method === 'item/started' || method === 'item/completed') && item?.type === 'agentMessage';
    const deltaEvent = method === 'item/agentMessage/delta' && typeof delta === 'string';
    if (!messageEvent && !deltaEvent) return;
    const id = messageEvent ? item.id : itemId;
    if (!turnId || !id) return;
    if (stream?.turnId !== turnId) {
      stream = { turnId, items: new Map() };
      this.liveOutput.set(threadId, stream);
    }
    const previous = stream.items.get(id);
    if (messageEvent) {
      stream.items.set(id, { text: item.text || previous?.text || '', partial: false, completed: method === 'item/completed' });
    } else if (!previous) {
      stream.items.set(id, { text: delta, partial: true, completed: false });
    } else if (!previous.completed) {
      previous.text += delta;
    }
  }

  // Joining a thread is only necessary on a shared server: history RPCs omit
  // unfinished message items, while a subscribed client receives their deltas.
  observe(threadId) {
    if (!this.endpoint || this.turns.has(threadId)) return;
    const existing = this.observers.get(threadId);
    if (existing) return existing.ready;
    const watcher = { transport: this.transport };
    this.observers.set(threadId, watcher);
    watcher.ready = this.rpc('thread/resume', { threadId, excludeTurns: true }).then(({ thread }) => {
      if (this.observers.get(threadId) !== watcher) return;
      watcher.attached = true;
      if (watcher.ended || thread.status?.type !== 'active') this.endObservation(threadId);
    }).catch(() => {
      if (this.observers.get(threadId) === watcher) this.observers.delete(threadId);
    });
    return watcher.ready;
  }

  endObservation(threadId) {
    const watcher = this.observers.get(threadId);
    if (!watcher) return;
    watcher.ended = true;
    if (!watcher.attached) return;
    this.observers.delete(threadId);
    this.liveOutput.delete(threadId);
    if (!this.turns.has(threadId) && this.transport === watcher.transport) {
      this.rpc('thread/unsubscribe', { threadId }).catch(() => {});
    }
  }

  rpc(method, params, timeoutMs = 90_000) {
    if (!this.transport) return Promise.reject(new Error('Codex 已断开连接。'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error('Codex 请求超时（' + method + '）。'));
      }, timeoutMs);
      this.requests.set(id, { resolve, reject, timeout });
      this.transport.write(JSON.stringify({ id, method, params }));
    });
  }

  async request(method, params, timeoutMs) {
    await this.connect();
    return this.rpc(method, params, timeoutMs);
  }

  async pages(method, params) {
    const data = [];
    const seen = new Set();
    let cursor;
    do {
      const page = await this.request(method, { ...params, cursor });
      data.push(...page.data);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Codex 返回了重复的分页位置。');
      seen.add(cursor);
    } while (cursor);
    return data;
  }

  async projectCatalog() {
    try {
      const projects = await this.pages('project/list', { limit: 100 });
      return { projects: projects.map(projectMetadata), authoritative: true };
    } catch (error) {
      if (methodUnavailable(error, 'project/list')) return { projects: [], authoritative: false };
      throw error;
    }
  }

  async listProjects() {
    return (await this.projectCatalog()).projects;
  }

  async projectForThread(projectId) {
    const { project } = await this.request('project/read', { projectId });
    if (project?.id !== projectId) throw new Error('所选项目已不可用，请重新选择项目。');
    return { roots: project.roots.map(root => root.path), nativeId: project.id };
  }

  async createProject({ name, path }) {
    await this.connect();
    const label = name?.trim();
    if (!label) throw new Error('请输入项目名称。');
    const paths = this.serverInfo.platformFamily === 'windows' ? win32 : posix;
    if (typeof path !== 'string' || !paths.isAbsolute(path) ||
        (paths === win32 && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path))) {
      throw new Error('请输入所选连接上的绝对目录路径。');
    }
    const normalized = paths.normalize(path);
    const root = normalized.endsWith(paths.sep) && normalized !== paths.parse(normalized).root
      ? normalized.slice(0, -1) : normalized;
    // mkdir with recursive=true accepts both an existing directory and a new
    // directory. Resolve and create it on the selected server, also for SSH hosts.
    await this.request('fs/createDirectory', { path: root, recursive: true });
    const canonical = paths === win32 ? root.toLowerCase() : root;
    const key = createHash('sha256').update(JSON.stringify([label, canonical])).digest('hex');
    const { project } = await this.request('project/create', {
      name: label, roots: [{ path: root }], idempotencyKey: key,
    });
    return projectMetadata(project);
  }

  async newThreadAccess(cwd) {
    let profiles;
    try {
      profiles = await this.pages('permissionProfile/list', { cwd });
    } catch (error) {
      if (!methodUnavailable(error, 'permissionProfile/list')) throw error;
      // Older servers use different sandbox fields when starting and saving a thread.
      return {
        start: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
        saved: { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } },
      };
    }
    const permissions = ':danger-full-access';
    if (!profiles.some(p => p.id === permissions && p.allowed === true)) {
      throw new Error('此 Codex 服务的策略不允许为该目录新建完全访问对话。');
    }
    const settings = { permissions, approvalPolicy: 'never' };
    return { start: settings, saved: settings };
  }

  async createThread({ projectId, cwd, model } = {}) {
    if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('请先创建或选择项目，再在项目中新建对话。');
    const { roots, nativeId } = await this.projectForThread(projectId);
    if (!roots.length) throw new Error('所选项目没有工作目录。');
    if (cwd != null && !roots.includes(cwd)) throw new Error('工作目录不属于所选项目，请重新选择项目。');
    cwd ??= roots[0];
    const access = await this.newThreadAccess(cwd);
    const started = await this.request('thread/start', {
      cwd, ...(nativeId ? { projectId: nativeId } : {}), ...(model ? { model } : {}),
      historyMode: 'paginated', threadSource: 'codex-proxy',
      ...access.start,
    });
    const { thread } = started;
    try {
      if (started.sandbox?.type !== 'dangerFullAccess' || started.approvalPolicy !== 'never') {
        throw new Error('Codex 服务未授予新对话所请求的完全访问设置。');
      }
      // The empty history must exist before saving settings. Start options alone
      // would revert to server defaults when the first turn resumes after a restart.
      await this.request('thread/name/set', { threadId: thread.id, name: '新对话' });
      await this.request('thread/settings/update', { threadId: thread.id, ...access.saved });
      const item = this.metadata({ ...thread, projectId, name: '新对话' });
      return { ...item, ...this.rememberLastTurn(item, lastTurnFields(null, true)) };
    } catch (error) {
      const reason = methodUnavailable(error, 'thread/settings/update') ? '此 Codex 服务不支持持久保存新对话的权限，请升级该连接上的 Codex。' : error.message;
      let archived = false;
      try {
        const snapshot = await this.getThread(thread.id, { limit: 1 });
        if (snapshot.status === 'idle' && snapshot.turns.length === 0) {
          await this.request('thread/archive', { threadId: thread.id });
          archived = true;
        }
      } catch { /* An inaccessible thread may now belong to another active writer. */ }
      throw new Error(archived ? reason : reason + ' 请检查本次创建的对话 ' + thread.id + '。', { cause: error });
    } finally {
      await this.rpc('thread/unsubscribe', { threadId: thread.id }).catch(() => {});
    }
  }

  cachedLastTurn(thread) {
    const entry = this.recentTurns.get(thread.id);
    if (entry?.updatedAt === thread.updatedAt && entry?.expiresAt > Date.now()) return entry.fields;
  }

  rememberLastTurn(thread, fields) {
    const checkedAt = Date.now();
    const terminal = fields.lastTurnStatus === 'completed' || fields.lastTurnStatus === 'failed' ||
      (fields.lastTurnStatus === 'interrupted' && fields.lastTurnCompletedAt != null);
    this.recentTurns.delete(thread.id);
    this.recentTurns.set(thread.id, { fields, updatedAt: thread.updatedAt, checkedAt, expiresAt: checkedAt + (terminal ? 30_000 : 5000) });
    if (this.recentTurns.size > 2048) this.recentTurns.delete(this.recentTurns.keys().next().value);
    return fields;
  }

  startStatusRead(thread) {
    const pending = { outdated: false };
    this.statusRequests.set(thread.id, pending);
    pending.done = this.request('thread/turns/list', {
      threadId: thread.id, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded',
    }, 5000).then(page => {
      if (pending.outdated) return;
      const empty = Array.isArray(page.data) && page.data.length === 0 && !page.nextCursor;
      this.rememberLastTurn(thread, lastTurnFields(page.data?.[0], empty));
    }).catch(error => {
      if (pending.outdated) return;
      if (methodUnavailable(error, 'thread/turns/list')) this.turnListUnavailable = true;
      this.rememberLastTurn(thread, lastTurnFields(null));
    }).finally(() => this.statusRequests.delete(thread.id));
  }

  async lastTurnStatuses(threads) {
    if (threads.length > 32) throw new Error('一次最多查询 32 条对话的轮次状态。');
    const waiting = new Set(threads.filter(t => !this.cachedLastTurn(t)));
    if (waiting.size && !this.turnListUnavailable) {
      // A slow SSH lookup can finish after the page returns and populate the
      // next read. All callers on a host share one concurrency limit.
      let timer;
      let expired = false;
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => { expired = true; resolve(); }, statusBudgetMs);
      });
      try {
        while (waiting.size && !expired && !this.turnListUnavailable) {
          for (const t of waiting) {
            if (this.cachedLastTurn(t)) waiting.delete(t);
            else if (!this.statusRequests.has(t.id) && this.statusRequests.size < maxStatusRequests) this.startStatusRead(t);
          }
          if (waiting.size) await Promise.race([deadline, ...Array.from(this.statusRequests.values(), p => p.done)]);
        }
      } finally { clearTimeout(timer); }
    }
    return threads.map(t => ({ ...t, ...(this.cachedLastTurn(t) || lastTurnFields(null)) }));
  }

  async listThreads({ includeTurnStatus = true, includedThreadIds } = {}) {
    if (includedThreadIds && !includedThreadIds.length) return [];
    const ids = includedThreadIds && new Set(includedThreadIds);
    const threads = await this.pages('thread/list', {
      ...threadList, sortKey: 'updated_at', archived: false, ...(ids && { includedThreadIds: [...ids] }),
    });
    const listed = threads.filter(t => visibleThread(t) && (!ids || ids.has(t.id))).map(t => this.metadata(t));
    if (includeTurnStatus && !this.turnListUnavailable) {
      const lastChecked = t => this.recentTurns.get(t.id)?.checkedAt || 0;
      const needed = listed.filter(t => t.status === 'notLoaded' && !t.lastTurnStatus && !this.cachedLastTurn(t));
      // Initially favor recent rows, then give older unqueried rows a turn.
      needed.sort((a, b) => lastChecked(a) - lastChecked(b));
      await this.lastTurnStatuses(needed.slice(0, 12));
    }
    return listed.map(t => ({ ...t, ...this.cachedLastTurn(t) }));
  }

  async listRecentThreads({ limit = 20, cursor = null } = {}, accept = () => true) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('每页可读取 1 至 100 条最近对话。');
    if (cursor !== null && (typeof cursor !== 'string' || !cursor)) throw new Error('最近对话的分页位置无效。');
    const threads = [];
    const ids = new Set();
    const seenCursors = new Set([cursor]);
    do {
      const params = { ...threadList, archived: false, limit: limit - threads.length, cursor,
        sortKey: this.recentSortKey || 'recency_at', sortDirection: 'desc' };
      let page;
      try {
        page = await this.request('thread/list', params);
      } catch (error) {
        // Older servers have no recency_at enum. Never retry account or network errors with a different ordering.
        if (params.sortKey !== 'recency_at' || ![-32600, -32602].includes(error.code) ||
            !/unknown variant [`"']recency_at[`"']/i.test(error.message)) throw error;
        this.recentSortKey = params.sortKey = 'updated_at';
        page = await this.request('thread/list', params);
      }
      if (page.data.length > params.limit) throw new Error('Codex 返回的对话数量超出了分页范围。');
      for (const raw of page.data) {
        if (!visibleThread(raw) || ids.has(raw.id)) continue;
        const thread = this.metadata(raw);
        if (!accept(thread)) continue;
        ids.add(thread.id);
        const recencyAt = params.sortKey === 'recency_at' ? raw.recencyAt ?? raw.updatedAt : raw.updatedAt;
        threads.push({ ...thread, ...this.cachedLastTurn(thread), recencyAt });
      }
      cursor = page.nextCursor || null;
      if (cursor && seenCursors.has(cursor)) throw new Error('Codex 返回了重复的分页位置。');
      seenCursors.add(cursor);
    } while (cursor && threads.length < limit);
    return { threads, nextCursor: cursor };
  }

  async renameThread(threadId, name) {
    const title = typeof name === 'string' && name.trim();
    if (!title) throw new Error('对话名称不能为空。');
    await this.request('thread/name/set', { threadId, name: title });
    if (title === '新对话') this.explicitDefaultNames.add(threadId);
    else this.explicitDefaultNames.delete(threadId);
    return { id: threadId, title };
  }

  async archivedThreadIds(ids) {
    const matches = new Set();
    for (let i = 0; i < ids.length; i += 100) {
      const batch = ids.slice(i, i + 100);
      const archived = await this.pages('thread/list', {
        ...threadList, archived: true, includedThreadIds: batch,
      });
      for (const thread of archived) if (batch.includes(thread.id)) matches.add(thread.id);
    }
    return matches;
  }

  async visibleCreatedThreads(candidates) {
    if (!candidates.length) return [];
    const archived = await this.archivedThreadIds(candidates.map(t => t.id));
    const visible = [];
    for (const cached of candidates) {
      if (archived.has(cached.id)) continue;
      try {
        // A named empty chat survives a restart but is absent from the active
        // list until its first turn. Only preserve a verifiable empty proxy chat.
        const { thread } = await this.request('thread/read', { threadId: cached.id });
        if (!visibleThread(thread) || thread.id !== cached.id ||
            !['codex-proxy', 'codex-proxy-standalone'].includes(thread.threadSource)) continue;
        const turns = thread.historyMode === 'paginated'
          ? (await this.request('thread/turns/list', { threadId: cached.id, limit: 1, itemsView: 'notLoaded' })).data
          : (await this.request('thread/read', { threadId: cached.id, includeTurns: true })).thread.turns;
        if (!turns.length) {
          const item = this.metadata(thread);
          visible.push({ ...item, ...this.rememberLastTurn(item, lastTurnFields(null, true)), projectId: item.projectId || cached.projectId || null });
        }
      } catch (error) {
        if (error.code !== -32600 || !/^(?:thread not (?:loaded|found)|no rollout found for thread)\b/i.test(error.message)) throw error;
      }
    }
    return visible;
  }

  async listModels() {
    const models = await this.pages('model/list', { limit: 100 });
    return models.map(m => ({ id: m.model || m.id, name: m.displayName || m.id, isDefault: m.isDefault }));
  }

  async getThread(threadId, { limit = 10, observe = true } = {}) {
    // Some hosts negotiate their shared transport on first connect.
    if (observe) {
      this.viewed.delete(threadId);
      this.viewed.add(threadId);
      if (this.viewed.size > 128) this.viewed.delete(this.viewed.values().next().value);
    }
    const { thread } = await this.request('thread/read', { threadId });
    if (observe && thread.status?.type === 'active') await this.observe(threadId);
    let turns;
    let hasMoreTurns;
    if (thread.historyMode === 'paginated') {
      turns = [];
      let cursor;
      do {
        const page = await this.request('thread/turns/list', {
          threadId, cursor, limit: Math.min(100, limit - turns.length), sortDirection: 'desc', itemsView: 'full',
        });
        turns.push(...page.data);
        if (cursor && cursor === page.nextCursor) throw new Error('Codex 返回了重复的分页位置。');
        cursor = page.nextCursor;
      } while (cursor && turns.length < limit);
      hasMoreTurns = Boolean(cursor);
      turns.reverse();
    } else {
      const read = await this.request('thread/read', { threadId, includeTurns: true });
      hasMoreTurns = read.thread.turns.length > limit;
      turns = read.thread.turns.slice(-limit);
    }
    const summaries = turns.map(summarizeTurn);
    const last = summaries.at(-1);
    if (last?.status === 'inProgress') Object.assign(last, visibleDraft(turns.at(-1), this.liveOutput.get(threadId)));
    const item = this.metadata(thread);
    const pending = this.statusRequests.get(threadId);
    if (pending) pending.outdated = true;
    const fields = lastTurnFields(last, !turns.length && !hasMoreTurns && limit > 0);
    return { ...item, ...this.rememberLastTurn(item, fields), turns: summaries, hasMoreTurns };
  }

  hasActiveTurn(threadId) {
    return this.turns.has(threadId);
  }

  async steerTurn(threadId, text, expectedTurnId) {
    const tracker = this.turns.get(threadId);
    let currentId;
    if (tracker) {
      currentId = await tracker.identity.promise;
    } else {
      const thread = await this.getThread(threadId, { limit: 1 });
      const latest = thread.turns.at(-1);
      if (thread.status === 'active' && latest?.status === 'inProgress') currentId = latest.id;
    }
    if (!currentId) throw new Error('这个连接上没有可追加消息的运行中轮次。');
    if (expectedTurnId && expectedTurnId !== currentId) throw new Error('原来的轮次已经结束，请刷新进展。');
    return this.request('turn/steer', { threadId, expectedTurnId: currentId, input: textInput(text) });
  }

  async sendTurn(threadId, text, { model, onProgress } = {}) {
    if (this.turns.has(threadId)) throw new Error('这个对话正在处理上一条消息。');
    const tracker = new TurnTracker(onProgress);
    this.turns.set(threadId, tracker);
    let subscribed = false;
    let transport;
    try {
      await this.connect();
      transport = this.transport;
      const resumed = await this.rpc('thread/resume', { threadId, excludeTurns: true });
      subscribed = true;
      if (resumed.thread.status?.type === 'active') throw new Error('这个对话正在运行，请在本轮结束后继续。');
      tracker.startRequested = true;
      const result = await this.rpc('turn/start', {
        threadId,
        input: textInput(text),
        ...(model ? { model } : {}),
      });
      tracker.started(result.turn);
      const answer = await tracker.done;
      return answer || '本轮已完成，Codex 没有返回文字回复。';
    } catch (error) {
      tracker.identity.reject(error);
      throw error;
    } finally {
      // Release the local writer so Desktop can resume this conversation again.
      if (subscribed && this.transport === transport) {
        await this.rpc('thread/unsubscribe', { threadId }).catch(() => {});
      }
      this.turns.delete(threadId);
      this.liveOutput.delete(threadId);
    }
  }
}
