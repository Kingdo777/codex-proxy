import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { codexErrorText, turnNotSent } from './codex-error.mjs';
import { workbenchTurnText } from './workbench/turn-text.mjs';
import { scanCompletions } from './completion-scan.mjs';
import { CompletionContent } from './completion-content.mjs';
import { contextUsage, readRolloutContext, rolloutPath } from './rollout-context.mjs';
import app from '../package.json' with { type: 'json' };

// Desktop lists interactive threads from the current account's state index.
// Its ordinary sidebar excludes ephemeral work and background suggestions.
const threadList = { limit: 100, modelProviders: [], sourceKinds: [], currentAccountOnly: true, useStateDbOnly: true };
const turnStates = new Set(['completed', 'failed', 'interrupted', 'inProgress']);
const statusBudgetMs = 1500;
const maxStatusRequests = 4;

function turnErrorMessage(turn, observedError) {
  if (turn?.status !== 'failed' && turn?.status !== 'interrupted') return null;
  const detail = codexErrorText(turn.error) || codexErrorText(turn.errorMessage);
  if (!detail || observedError?.startsWith(detail + '\n')) return observedError || null;
  return detail;
}

function lastTurnFields(turn, empty = false, observedError = '') {
  return {
    lastTurnId: turn?.id ?? null,
    lastTurnStatus: turnStates.has(turn?.status) ? turn.status : empty ? 'empty' : null,
    lastTurnCompletedAt: Number.isFinite(turn?.completedAt) ? turn.completedAt : null,
    lastTurnError: turnErrorMessage(turn, observedError),
  };
}

function visibleThread(thread) {
  return Boolean(thread?.id) && !thread.archived && !thread.archivedAt && !thread.ephemeral &&
    !thread.parentThreadId && !thread.attachedToThreadId && !thread.source?.subAgent &&
    thread.source !== 'exec' && thread.threadSource !== 'ambient_suggestions' &&
    !/(?:^|[\\/])archived_sessions[\\/](?:\d{4}[\\/]\d{2}[\\/]\d{2}[\\/])?rollout-[^\\/]+\.jsonl(?:\.zst)?$/i.test(thread.path || '');
}

function projectMetadata(project) {
  return { id: project.id, name: project.name, roots: project.roots.map(root => root.path) };
}

function textInput(text, skills = []) {
  return [
    { type: 'text', text, text_elements: [] },
    ...skills.map(({ name, path }) => ({ type: 'skill', name, path })),
  ];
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

function summarizeTurn(turn, observedError = '') {
  const items = turn.items || [];
  const agentItems = items.filter(item => item.type === 'agentMessage' && item.text);
  const answer = agentItems.findLast(item => item.phase === 'final_answer')
    || agentItems.findLast(item => item.phase !== 'commentary');
  const progress = items.findLast(item =>
    (item.type === 'agentMessage' && item.phase === 'commentary') || item.type === 'plan');
  const activities = {
    commandExecution: '执行命令', fileChange: '修改文件', mcpToolCall: '调用工具',
    webSearch: '搜索网页', contextCompaction: '压缩上下文',
  };
  const lastTool = items.findLast(item => Object.hasOwn(activities, item.type));
  const errorMessage = turnErrorMessage(turn, observedError);
  return {
    id: turn.id,
    status: turn.status,
    ...(Number.isFinite(turn.completedAt) ? { completedAt: turn.completedAt } : {}),
    ...(errorMessage && { errorMessage }),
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
      this.errorMessage = codexErrorText(params.error?.message) || this.errorMessage;
      this.publicError = codexErrorText(params.error) || this.publicError;
    } else if (method === 'turn/completed') {
      const turn = params.turn;
      if (turn?.id !== this.turnId) return;
      this.finished = true;
      if (turn.status === 'completed') {
        const answer = summarizeTurn(turn).assistantText || this.answer;
        const completed = {id:turn.id,status:turn.status,hasAssistantText:Boolean(answer.trim())};
        if (Number.isSafeInteger(turn.completedAt) && turn.completedAt >= 0) completed.completedAt = turn.completedAt;
        this.resolve({ answer, completed });
      } else {
        const error = new Error(codexErrorText(turn.error?.message) || this.errorMessage ||
          (turn.status === 'interrupted' ? '本轮对话已中断。' : 'Codex 未能完成本轮对话。'));
        error.publicMessage = turnErrorMessage(turn, this.publicError) || error.message;
        this.reject(error);
      }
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
    this.completionContent = new CompletionContent();
    this.historyCursors = new Map();
    this.statusRequests = new Map();
    this.turnErrors = new Map();
    this.systemErrors = new Map();
    this.explicitDefaultNames = new Set();
    this.usage = new Map();
    this.usageReads = new Map();
    this.modelChanges = new Map();
    this.compactions = new Map();
    this.compactionHistory = new Map();
  }

  metadata(thread) {
    const preview = thread.preview?.trim().split('\n')[0].slice(0, 100);
    const name = thread.name?.trim();
    const explicit = thread.name === '新对话' && this.explicitDefaultNames.has(thread.id);
    const placeholder = name === '新对话' && thread.threadSource?.startsWith('codex-proxy') && !explicit;
    const status = thread.status?.type || (typeof thread.status === 'string' ? thread.status : 'notLoaded');
    if (status === 'active' || status === 'idle') this.systemErrors.delete(thread.id);
    return {
      id: thread.id,
      title: (placeholder && preview) || name || preview || '未命名对话',
      cwd: thread.cwd || '',
      projectId: thread.projectId || null,
      ...(!thread.projectId && thread.threadSource === 'codex-proxy-standalone' ? { standalone: true } : {}),
      model: thread.model || null,
      status,
      updatedAt: thread.updatedAt,
      // thread/list omits history and returns turns:[] even for existing work.
      ...lastTurnFields(thread.turns?.at(-1), false, this.observedError(thread.id, thread.turns?.at(-1)?.id)),
      ...(status === 'systemError' && { systemErrorMessage:codexErrorText(thread.status?.error || thread.error ||
        (typeof thread.status === 'object' ? thread.status : null)) ||
        this.systemErrors.get(thread.id) || null }),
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
    const interruptedCompactions = [...this.compactions];
    this.compactions.clear();
    for (const [id, work] of interruptedCompactions) {
      clearTimeout(work.timer);
      if (work.requested) this.recordCompaction(id, work.turnId, 'unknown', work.beforeTurn);
      work.onReleased?.();
    }
    this.usage.clear();
    this.usageReads.clear();
    this.observers.clear();
    this.liveOutput.clear();
    this.systemErrors.clear();
    for (const pending of this.statusRequests.values()) pending.outdated = true;
    this.recentTurns.clear();
    this.completionContent = new CompletionContent();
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
      this.trackContext(message.method, message.params || {});
      this.trackStream(message.method, message.params || {});
      this.turns.get(message.params?.threadId)?.notify(message.method, message.params);
    } else {
      const request = this.requests.get(message.id);
      if (!request) return;
      this.requests.delete(message.id);
      clearTimeout(request.timeout);
      if (message.error) {
        const occupied=/already has an active writer/i.test(message.error.message);
        if (occupied) this.onWriterConflict?.();
        const detail = occupied
          ? '另一个 Codex 客户端仍占用这条对话。请在那台电脑上关闭该对话，稍等后重试。'
          : message.error.message;
        request.reject(Object.assign(new Error(detail), {code:message.error.code,...(occupied && {status:409,writerConflict:true})}));
      } else {
        request.resolve(message.result);
      }
    }
  }

  peekContextUsage(threadId) {
    return this.usage.get(threadId)?.value ?? null;
  }

  observedError(threadId, turnId) {
    return turnId ? this.turnErrors.get(JSON.stringify([threadId, turnId])) : '';
  }

  rememberUsage(threadId, value, turnId, updatedAt, model) {
    const previous = this.usage.get(threadId);
    const observedModel = model ?? (previous?.turnId === turnId ? previous?.model : null);
    this.usage.delete(threadId);
    this.usage.set(threadId, {value, model:observedModel, turnId, updatedAt, at:Date.now()});
    if (this.usage.size > 512) this.usage.delete(this.usage.keys().next().value);
    return value;
  }

  contextForThread(thread, turn) {
    const cached = this.usage.get(thread.id);
    const active = turn?.status === 'inProgress' || thread.status?.type === 'active';
    const sameTurn = turn?.id && cached?.turnId === turn.id;
    const freshLive = cached?.value && sameTurn && cached.updatedAt == null && (!active || Date.now() - cached.at < 1500);
    if (cached && (freshLive || ((cached.updatedAt === thread.updatedAt || sameTurn) &&
        Date.now() - cached.at < (active ? 1500 : 15000))) && (thread.model || cached.model || cached.updatedAt != null)) return cached.value;
    const path = rolloutPath(thread);
    if (!path) return turn?.id && turn.id === cached?.turnId ? cached.value : null;
    if (this.usageReads.has(thread.id)) return this.usageReads.get(thread.id);
    const transport = this.transport;
    const reading = readRolloutContext(this, path, !thread.model).catch(() => ({})).then(snapshot => {
      if (this.transport !== transport) return this.peekContextUsage(thread.id);
      const current = this.usage.get(thread.id);
      if (current !== cached) {
        if (snapshot.model && current && current.turnId === turn?.id && !current.model) current.model = snapshot.model;
        return current?.value ?? null;
      }
      return this.rememberUsage(thread.id, freshLive ? cached.value : snapshot.usage ?? null, turn?.id, thread.updatedAt, snapshot.model);
    }).finally(() => {
      if (this.usageReads.get(thread.id) === reading) this.usageReads.delete(thread.id);
    });
    this.usageReads.set(thread.id, reading);
    return reading;
  }

  recordCompaction(threadId, turnId, status, beforeTurn = this.compactions.get(threadId)?.beforeTurn) {
    const previous = this.compactionHistory.get(threadId);
    if (beforeTurn === undefined && previous?.turnId === turnId) beforeTurn = previous?.beforeTurn;
    this.compactionHistory.delete(threadId);
    this.compactionHistory.set(threadId, { turnId, status, beforeTurn });
    if (this.compactionHistory.size > 512) this.compactionHistory.delete(this.compactionHistory.keys().next().value);
  }

  trackContext(method, params) {
    const {threadId, turnId, item, turn, tokenUsage} = params;
    if (!threadId) return;
    if (method === 'thread/tokenUsage/updated' && tokenUsage) {
      this.rememberUsage(threadId, contextUsage(tokenUsage.last?.totalTokens,tokenUsage.modelContextWindow), turnId);
      return;
    }
    const work = this.compactions.get(threadId);
    const compactItem = (method === 'item/started' || method === 'item/completed') && item?.type === 'contextCompaction';
    if (turnId && (compactItem || method === 'thread/compacted')) {
      const previous = this.compactionHistory.get(threadId);
      if (previous?.turnId === turnId && ['failed','interrupted','completed'].includes(previous.status)) return;
      if (work?.requested && !work.turnId) work.turnId = turnId;
      this.recordCompaction(threadId, turnId, 'inProgress');
    } else if (method === 'turn/completed' && turn?.id && (this.compactionHistory.get(threadId)?.turnId === turn.id ||
        turn?.items?.some(i => i.type === 'contextCompaction'))) {
      const status = turnStates.has(turn.status) ? turn.status : 'unknown';
      this.recordCompaction(threadId, turn.id, status);
      if (work?.requested && (!work.turnId || work.turnId === turn.id)) {
        work.turnId = turn.id;
        work.result = status;
        if (work.accepted) this.releaseCompaction(threadId, work);
      }
    }
  }

  trackStream(method, params) {
    const { threadId, turnId, item, itemId, delta } = params;
    if (!threadId) return;
    if (method === 'error' || method === 'turn/completed') {
      const id = turnId || params.turn?.id;
      if (id) {
        const key = JSON.stringify([threadId, id]);
        if (method === 'turn/completed' && params.turn.status === 'completed') this.turnErrors.delete(key);
        else if (!params.willRetry) {
          const message = codexErrorText(method === 'error' ? params.error : params.turn.error);
          if (message && !this.turnErrors.get(key)?.startsWith(message + '\n')) {
            this.turnErrors.set(key, message);
            if (this.turnErrors.size > 512) this.turnErrors.delete(this.turnErrors.keys().next().value);
            this.recentTurns.delete(threadId);
          }
        }
      }
    }
    if (method === 'turn/started') this.systemErrors.delete(threadId);
    if (method === 'turn/started' || method === 'turn/completed' || method === 'thread/status/changed') {
      this.recentTurns.delete(threadId);
      const pending = this.statusRequests.get(threadId);
      if (pending) pending.outdated = true;
    }
    if (method === 'thread/status/changed') {
      if (params.status.type === 'systemError') {
        const message = codexErrorText(params.status.error || params.status);
        if (message) {
          this.systemErrors.set(threadId, message);
          if (this.systemErrors.size > 512) this.systemErrors.delete(this.systemErrors.keys().next().value);
        }
      } else this.systemErrors.delete(threadId);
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
      stream.items.set(id, { text: item.text || previous?.text || '', partial: false, completed: method === 'item/completed',
        ...(item.phase && {phase:item.phase}), ...(item.delivery && {delivery:item.delivery}) });
    } else if (!previous) {
      stream.items.set(id, { text: delta, partial: true, completed: false });
    } else if (!previous.completed) {
      previous.text += delta;
    }
  }

  // Joining a thread is only necessary on a shared server: history RPCs omit
  // unfinished message items, while a subscribed client receives their deltas.
  observe(threadId) {
    if (!this.endpoint || this.turns.has(threadId) || this.compactions.has(threadId)) return;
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
    if (!this.turns.has(threadId) && !this.compactions.has(threadId) && this.transport === watcher.transport) {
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
        const snapshot = await this.getThread(thread.id, {limit:1, observe:false, includeContextUsage:false});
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

  async forkThread(threadId, {projectId,cwd} = {}) {
    if (![threadId,projectId].every(id=>typeof id==='string' && id.trim())) {
      throw Object.assign(new Error('请先在项目中选择要分叉的对话。'),{status:400});
    }
    const unavailable=()=>Object.assign(new Error('原对话已移除、归档或更换项目，请重新选择。'),{status:409});
    const uncertain=()=>Object.assign(new Error('分叉结果待确认，请先刷新项目的对话列表。'),{status:409,code:'outcome_unknown'});
    let source,transport;
    try {
      await this.connect();
      transport=this.transport;
      ({thread:source}=await this.rpc('thread/read',{threadId}));
      if (!visibleThread(source) || source.id!==threadId || !source.cwd || (cwd && source.cwd!==cwd) ||
          source.canAcceptDirectInput===false || (source.projectId && source.projectId!==projectId)) throw unavailable();
      // A desktop-only Linux registration may have no native project ID.
      // Verify the directory on this connection, including nested workdirs.
      if (!source.projectId) {
        const {roots}=await this.projectForThread(projectId);
        const paths=this.serverInfo.platformFamily==='windows' ? win32 : posix;
        if (source.threadSource==='codex-proxy-standalone' || !roots.some(root=>{
          const rel=paths.relative(root,source.cwd);
          return rel!=='..' && !rel.startsWith('..'+paths.sep) && !paths.isAbsolute(rel);
        })) throw unavailable();
      }
      if (this.turns.has(threadId) || this.compactions.has(threadId) || (source.status?.type ?? source.status)==='active') {
        throw Object.assign(new Error('原对话正在运行，请等本轮结束后再分叉。'),{status:409});
      }
      if (!transport || this.transport!==transport) throw unavailable();
    } catch (error) {
      if (error.status===409) throw error;
      if (error.code===-32600 && /thread not (found|loaded)|no rollout found|project not found/i.test(error.message)) throw unavailable();
      throw Object.assign(new Error('无法核实原对话和项目，请刷新后重试。'),{status:503});
    }

    // Leave permission policy inheritance to Codex. A fork otherwise defaults
    // to the server's model, which can differ from the source conversation.
    let child;
    try {
      ({thread:child}=await this.rpc('thread/fork',{
        threadId,threadSource:'codex-proxy',excludeTurns:true,deferGoalContinuation:true,
        ...(source.model && {model:source.model}), ...(source.modelProvider && {modelProvider:source.modelProvider}),
      }));
    } catch (error) {
      if (methodUnavailable(error,'thread/fork')) throw Object.assign(new Error('此 Codex 服务不支持分叉对话。'),{status:501});
      if (error.code===-32602) throw Object.assign(new Error('此 Codex 服务不接受分叉参数，请升级该连接上的 Codex。'),{status:400});
      if (error.code===-32600) throw unavailable();
      throw uncertain();
    }
    // This operation is not idempotent. Never repeat it or mutate an
    // unverified target, even if an acknowledgement was incomplete.
    if (!visibleThread(child) || typeof child.id!=='string' || !child.id.trim() || child.id===threadId ||
        (child.forkedFromId && child.forkedFromId!==threadId) ||
        child.cwd!==source.cwd || (child.projectId && child.projectId!==projectId)) throw uncertain();
    const item=this.metadata({...child,projectId,turns:[]});
    if (this.transport===transport) {
      const name='分叉 · '+this.metadata(source).title;
      // Naming and releasing the new subscription are best-effort. The
      // native fork has already succeeded even if the connection goes away.
      try { await this.rpc('thread/name/set',{threadId:child.id,name},5000); item.title=name; } catch {}
      if (this.transport===transport) await this.rpc('thread/unsubscribe',{threadId:child.id},5000).catch(()=>{});
    }
    return item;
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
      const turn = page.data?.[0];
      this.rememberLastTurn(thread, lastTurnFields(turn, empty, this.observedError(thread.id, turn?.id)));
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

  scanCompletedTurns(window, accept = () => true) {
    const request = async (method, params) => {
      await this.connect();
      window.signal?.throwIfAborted();
      return this.rpc(method, params, 30_000);
    };
    return scanCompletions(request, threadList, raw =>
      visibleThread(raw) && accept(raw) ? this.metadata(raw) : null, window);
  }

  confirmCompletionOutput(events,{signal} = {}) {
    const read = async (method,params) => {
      await this.connect();
      signal?.throwIfAborted();
      return this.rpc(method,params,30_000);
    };
    return this.completionContent.confirm(events,read,signal,methodUnavailable);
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

  async visibleCreatedThreads(candidates, {includeTurnStatus = true} = {}) {
    if (!candidates.length) return [];
    const archived = await this.archivedThreadIds(candidates.map(t => t.id));
    const visible = [];
    for (const cached of candidates) {
      if (archived.has(cached.id)) continue;
      let thread;
      try {
        ({thread} = await this.request('thread/read', {threadId: cached.id}));
      } catch (error) {
        if (error.code !== -32600 || !/^(?:thread not (?:loaded|found)|no rollout found for thread)\b/i.test(error.message)) throw error;
        continue;
      }
      if (!visibleThread(thread) || thread.id !== cached.id ||
          !['codex-proxy', 'codex-proxy-standalone'].includes(thread.threadSource)) continue;

      // The state index can still omit the thread after turn/start accepts its
      // first message. Its own verified metadata establishes that it is visible.
      visible.push(this.metadata(thread));
    }
    if (includeTurnStatus) await this.lastTurnStatuses(visible.slice(0, 12));
    return visible.map(item => ({...item, ...this.cachedLastTurn(item)}));
  }

  async listModels() {
    const models = await this.pages('model/list', { limit: 100 });
    return models.map(m => ({ id: m.model || m.id, name: m.displayName || m.id, isDefault: m.isDefault }));
  }

  async setModel(threadId, model) {
    if (typeof model !== 'string' || !model.trim()) throw new Error('请选择模型。');
    if (this.modelChanges.has(threadId)) throw Object.assign(new Error('正在保存此对话的模型。'), {status:409});
    const saving = this.saveThreadModel(threadId, model);
    this.modelChanges.set(threadId, saving);
    try {
      await saving;
    } catch (error) {
      if (methodUnavailable(error, 'thread/settings/update')) {
        throw Object.assign(new Error('此连接的 Codex 版本不支持保存对话模型。'), {status:501});
      }
      throw error;
    } finally {
      this.modelChanges.delete(threadId);
    }
    return { currentModel: model };
  }

  async saveThreadModel(threadId, model) {
    await this.connect();
    const transport = this.transport;
    const settings = { threadId, model };
    try {
      await this.rpc('thread/settings/update', settings);
      return;
    } catch (error) {
      // Dormant threads remain readable, but this settings RPC needs a loaded thread.
      if (error.code !== -32600 || !/^thread not (?:loaded|found)\b/i.test(error.message)) throw error;
    }
    const { thread } = await this.rpc('thread/resume', { threadId, excludeTurns: true });
    try {
      if (thread.id !== threadId || !visibleThread(thread)) throw Object.assign(new Error('对话已归档或不可用。'), {status:409});
      await this.rpc('thread/settings/update', settings);
    } finally {
      if (transport === this.transport && !this.turns.has(threadId) && !this.compactions.has(threadId) && !this.observers.has(threadId)) {
        await this.rpc('thread/unsubscribe', { threadId }, 5000).catch(() => {});
      }
    }
  }

  async listSkills(cwd, {forceReload = false} = {}) {
    if (typeof cwd !== 'string' || !cwd) throw new Error('无法确定此对话的工作目录。');
    const { data } = await this.request('skills/list', { cwds: [cwd], ...(forceReload && {forceReload:true}) });
    const windowsPath = this.serverInfo?.platformFamily === 'windows' || /^[a-z]:[\\/]/i.test(cwd);
    const directory = value => windowsPath ? win32.toNamespacedPath(win32.normalize(value)).toLowerCase() : posix.normalize(value);
    const entry = data.find(row => typeof row.cwd === 'string' && directory(row.cwd) === directory(cwd));
    if (!entry) throw new Error('Codex 未返回当前工作目录的技能列表。');
    return entry.skills.filter(skill => skill.enabled && skill.name && skill.path).map(skill => ({
      name: skill.name,
      path: skill.path,
      description: skill.interface?.shortDescription || skill.shortDescription || skill.description || '',
    }));
  }

  async pagedHistory(threadId, limit, beforeTurnId) {
    const key = id => JSON.stringify([threadId, id]);
    const saved = beforeTurnId && this.historyCursors.get(key(beforeTurnId));
    let cursor = saved?.cursor;
    let anchor = saved ? saved.anchor : beforeTurnId;
    const turns = [], seen = new Set(!anchor && beforeTurnId ? [beforeTurnId] : []), cursors = new Set();
    while (!saved?.end) {
      if (cursors.has(cursor)) throw new Error('Codex 返回了重复的分页位置。');
      cursors.add(cursor);
      let page;
      try {
        page = await this.request('thread/turns/list', {
          threadId, cursor, limit:anchor ? 100 : Math.min(100, limit - turns.length), sortDirection:'desc', itemsView:'full',
        });
      } catch (error) {
        if (!saved || !/cursor/i.test(error.message) || !/invalid|expired|not found/i.test(error.message)) throw error;
        this.historyCursors.delete(key(beforeTurnId));
        return this.pagedHistory(threadId, limit, beforeTurnId);
      }
      if (page.nextCursor && cursors.has(page.nextCursor)) throw new Error('Codex 返回了重复的分页位置。');
      for (const [index, turn] of page.data.entries()) {
        if (seen.has(turn.id)) continue;
        seen.add(turn.id);
        if (anchor) {
          if (turn.id === anchor) anchor = null;
          continue;
        }
        turns.push(turn);
        if (turns.length === limit) {
          const withinPage = index + 1 < page.data.length;
          const next = withinPage ? {cursor, anchor:turn.id} : {cursor:page.nextCursor, end:!page.nextCursor};
          this.historyCursors.delete(key(turn.id));
          this.historyCursors.set(key(turn.id), next);
          if (this.historyCursors.size > 1024) this.historyCursors.delete(this.historyCursors.keys().next().value);
          return {turns:turns.reverse(), hasMoreTurns:!next.end};
        }
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    if (anchor && saved) {
      this.historyCursors.delete(key(beforeTurnId));
      return this.pagedHistory(threadId, limit, beforeTurnId);
    }
    if (anchor) throw Object.assign(new Error('历史分页位置已失效，请重新载入。'), {status:409});
    return {turns:turns.reverse(), hasMoreTurns:false};
  }

  async getThread(threadId, { limit = 10, beforeTurnId, observe = true, includeContextUsage = true, workbench = false } = {}) {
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
      ({turns, hasMoreTurns} = await this.pagedHistory(threadId, limit, beforeTurnId));
    } else {
      const read = await this.request('thread/read', { threadId, includeTurns: true });
      const all = read.thread.turns;
      const end = beforeTurnId ? all.findIndex(turn => turn.id === beforeTurnId) : all.length;
      if (end < 0) throw Object.assign(new Error('历史分页位置已失效，请重新载入。'), {status:409});
      hasMoreTurns = end > limit;
      turns = all.slice(Math.max(0, end - limit), end);
    }
    const summaries = turns.map(turn => {
      const summary=summarizeTurn(turn,this.observedError(threadId,turn.id));
      if (workbench) Object.assign(summary,workbenchTurnText(turn,this.liveOutput.get(threadId),summary.progress));
      return summary;
    });
    if (beforeTurnId) return {...this.metadata(thread), turns:summaries, hasMoreTurns};
    const last = summaries.at(-1);
    if (!workbench && last?.status === 'inProgress') Object.assign(last, visibleDraft(turns.at(-1), this.liveOutput.get(threadId)));
    const item = this.metadata(thread);
    const pending = this.statusRequests.get(threadId);
    if (pending) pending.outdated = true;
    const fields = lastTurnFields(last, !turns.length && !hasMoreTurns && limit > 0);
    const compressed = turns.findLast(t => t.items?.some(i => i.type === 'contextCompaction'));
    const work = this.compactions.get(threadId);
    if (compressed && work?.accepted && !work.turnId && work.beforeTurn !== undefined &&
        compressed === turns.at(-1) && compressed.id !== work.beforeTurn) work.turnId = compressed.id;
    if (compressed && (!work || work.turnId === compressed.id)) {
      const status = turnStates.has(compressed.status) ? compressed.status : 'unknown';
      const previous = this.compactionHistory.get(threadId);
      // Older pages must not override a newer live observation.
      if (previous?.beforeTurn !== compressed.id &&
          (!previous || previous.turnId === compressed.id || turns.at(-1)?.id === compressed.id)) {
        this.recordCompaction(threadId, compressed.id, status);
      }
      if (work?.accepted && work.turnId === compressed.id && status !== 'inProgress') {
        work.result = status;
        this.releaseCompaction(threadId, work);
      }
    }
    const usage = includeContextUsage ? await this.contextForThread(thread, last) : this.peekContextUsage(threadId);
    const sample = this.usage.get(threadId);
    const recordedModel = sample && (sample.updatedAt === thread.updatedAt || sample.turnId === last?.id) ? sample.model : null;
    return { ...item, model:item.model || recordedModel || null, ...this.rememberLastTurn(item, fields), turns: summaries, hasMoreTurns,
      contextUsage:usage,
      compactionStatus:this.compactionHistory.get(threadId)?.status ?? null };
  }

  async releaseCompaction(threadId, work) {
    if (work.releasing || this.compactions.get(threadId) !== work) return;
    work.releasing = true;
    clearTimeout(work.timer);
    try {
      if (work.subscribed && !this.observers.has(threadId) && this.transport === work.transport) {
        await this.rpc('thread/unsubscribe', {threadId}, 5000).catch(() => {});
      }
    } finally {
      if (this.compactions.get(threadId) === work) this.compactions.delete(threadId);
      work.onReleased?.();
    }
  }

  checkCompactionLater(threadId, work) {
    // An older server may accept the command and omit item notifications.
    // Check for an idle writer before releasing it; inactivity alone is not completion.
    work.timer = setTimeout(async () => {
      if (this.compactions.get(threadId) !== work || work.releasing) return;
      try {
        const snapshot = await this.getThread(threadId, {limit:1, observe:false, includeContextUsage:false});
        if (this.compactions.get(threadId) !== work || work.releasing) return;
        if (snapshot.status === 'active') {
          work.failedChecks = 0;
          return this.checkCompactionLater(threadId,work);
        }
      } catch {
        if (this.compactions.get(threadId) !== work || work.releasing) return;
        if (++work.failedChecks < 3) return this.checkCompactionLater(threadId,work);
      }
      this.recordCompaction(threadId,work.turnId,'unknown');
      await this.releaseCompaction(threadId,work);
    }, 30_000);
    work.timer.unref();
  }

  async compactThread(threadId, onReleased) {
    if (this.modelChanges.has(threadId)) await this.modelChanges.get(threadId);
    if (this.compactions.has(threadId)) throw new Error('这条对话正在压缩上下文。');
    if (this.turns.has(threadId)) throw new Error('这条对话正在运行，请等本轮结束后再压缩。');
    const work = {onReleased, failedChecks:0};
    this.compactions.set(threadId, work);
    try {
      await this.connect();
      work.transport = this.transport;
      const page = {limit:1, sortDirection:'desc', itemsView:'notLoaded'};
      const {thread, initialTurnsPage} = await this.rpc('thread/resume', {threadId, excludeTurns:true, initialTurnsPage:page});
      work.subscribed = true;
      if (thread.id !== threadId || !visibleThread(thread)) throw new Error('这条对话已归档或不可用。');
      if (thread.status?.type === 'active') throw new Error('这条对话正在运行，请等本轮结束后再压缩。');
      if (initialTurnsPage) work.beforeTurn = initialTurnsPage.data[0]?.id ?? null;
      else if (thread.historyMode === 'paginated') {
        const before = await this.rpc('thread/turns/list', {threadId,...page});
        work.beforeTurn = before.data[0]?.id ?? null;
      } else {
        const before = await this.rpc('thread/read', {threadId,includeTurns:true});
        work.beforeTurn = before.thread.turns.at(-1)?.id ?? null;
      }
      work.requested = true;
      this.recordCompaction(threadId, null, 'started');
      await this.rpc('thread/compact/start', {threadId});
      work.accepted = true;
      if (work.result) {
        await this.releaseCompaction(threadId, work);
        if (work.result !== 'completed') throw new Error(work.result === 'interrupted' ? '上下文压缩已中断。' : '上下文压缩未完成。');
        return {status:'completed'};
      }
      this.checkCompactionLater(threadId, work);
      return {status:'started'};
    } catch (error) {
      if (work.requested && !work.accepted) this.recordCompaction(threadId,work.turnId, error.code != null ? 'failed' : 'unknown');
      await this.releaseCompaction(threadId, work);
      if (methodUnavailable(error, 'thread/compact/start')) throw new Error('此 Codex 版本不支持手动压缩上下文。');
      throw error;
    }
  }

  hasActiveTurn(threadId) {
    return this.turns.has(threadId);
  }

  async interruptTurn(threadId, expectedTurnId) {
    if (![threadId,expectedTurnId].every(id => typeof id === 'string' && id.length && id === id.trim())) {
      throw Object.assign(new Error('停止生成需要明确的对话 ID 和轮次 ID。'),{status:400});
    }
    const stale = () => Object.assign(new Error('原来的轮次已经结束或不在此连接上运行，请刷新对话。'),{status:409});
    const tracker = this.turns.get(threadId);
    let transport;
    try {
      await this.connect();
      transport = this.transport;
      if (tracker) {
        const startedId = await tracker.identity.promise;
        if (startedId !== expectedTurnId || tracker.finished || this.turns.get(threadId) !== tracker) throw stale();
        if (tracker.transport !== transport) throw new Error('Codex 连接已变更。');
      } else {
        // Shared servers can expose another client's turn. Read its current
        // head without resuming the thread or acquiring a writer.
        const {thread} = await this.rpc('thread/read',{threadId});
        if (thread.id !== threadId || !visibleThread(thread) || thread.status?.type !== 'active') throw stale();
        const latest = thread.historyMode === 'paginated'
          ? (await this.rpc('thread/turns/list',{threadId,sortDirection:'desc',limit:1,itemsView:'notLoaded'})).data[0]
          : (await this.rpc('thread/read',{threadId,includeTurns:true})).thread.turns.at(-1);
        if (latest?.status !== 'inProgress' || latest.id !== expectedTurnId) throw stale();
      }
      if (!transport || transport !== this.transport) throw new Error('Codex 连接已变更。');
    } catch (error) {
      if (error.status === 409) throw error;
      if (/thread (?:not loaded|not found)/i.test(error.message)) throw stale();
      throw Object.assign(new Error('暂时无法确认当前运行的轮次，请刷新后重试。'),{status:503});
    }
    try {
      // The server compares turnId with the active turn atomically. Never
      // reconnect, retry or substitute a later turn after this point.
      await this.rpc('turn/interrupt',{threadId,turnId:expectedTurnId});
      return {turnId:expectedTurnId};
    } catch (error) {
      if (methodUnavailable(error,'turn/interrupt')) throw Object.assign(new Error('此 Codex 服务不支持停止生成。'),{status:501});
      if (error.code === -32600 && /no active turn|expected active turn id|thread (?:not found|not loaded)/i.test(error.message)) throw stale();
      if (error.code === -32602) throw Object.assign(new Error('Codex 服务拒绝了停止生成的轮次参数。'),{status:400});
      throw Object.assign(new Error('停止请求的受理结果待确认，请刷新对话。'),{status:409,code:'outcome_unknown'});
    }
  }

  async steerTurn(threadId, text, expectedTurnId, { skills } = {}) {
    let args;
    try {
      if (this.compactions.has(threadId)) throw Object.assign(new Error('这条对话正在压缩上下文，请稍后继续。'),{status:409});
      const tracker = this.turns.get(threadId);
      let currentId;
      if (tracker) {
        currentId = await tracker.identity.promise;
      } else {
        const thread = await this.getThread(threadId, {limit:1, includeContextUsage:false});
        const latest = thread.turns.at(-1);
        if (thread.status === 'active' && latest?.status === 'inProgress') currentId = latest.id;
      }
      if (!currentId) throw Object.assign(new Error('这个连接上没有可追加消息的运行中轮次。'),{status:409});
      if (expectedTurnId && expectedTurnId !== currentId) throw Object.assign(new Error('原来的轮次已经结束，请刷新进展。'),{status:409});
      args={threadId, expectedTurnId:currentId, input:textInput(text,skills)};
      await this.connect();
    } catch (error) { throw turnNotSent(error); }
    return this.rpc('turn/steer',args);
  }

  async sendTurn(threadId, text, { model, skills, onProgress, onStarted, onCompleted } = {}) {
    try {
      if (this.modelChanges.has(threadId)) await this.modelChanges.get(threadId);
      if (this.compactions.has(threadId)) throw Object.assign(new Error('这条对话正在压缩上下文，请稍后继续。'),{status:409});
      if (this.turns.has(threadId)) throw Object.assign(new Error('这个对话正在处理上一条消息。'),{status:409});
    } catch (error) {
      throw turnNotSent(error);
    }
    const tracker = new TurnTracker(onProgress);
    this.turns.set(threadId, tracker);
    let subscribed = false;
    let transport;
    try {
      await this.connect();
      transport = this.transport;
      tracker.transport = transport;
      const resumed = await this.rpc('thread/resume', { threadId, excludeTurns: true });
      subscribed = true;
      if (resumed.thread.id && resumed.thread.id!==threadId) throw Object.assign(new Error('恢复的对话与所选对话不一致，请刷新后重试。'),{status:409});
      if ((resumed.thread.status?.type ?? resumed.thread.status) === 'active') throw Object.assign(new Error('这个对话正在运行，请在本轮结束后继续。'),{status:409});
      if (transport!==this.transport) throw new Error('恢复对话时 Codex 连接已变更，请刷新后重试。');
      const args={threadId,input:textInput(text,skills),...(model && {model})};
      tracker.startRequested = true;
      const result = await this.rpc('turn/start', args);
      tracker.started(result.turn);
      if (onStarted) {
        try { onStarted({id:result.turn.id}); } catch { /* The native turn is already accepted. */ }
      }
      const { answer, completed } = await tracker.done;
      if (onCompleted) {
        // A display callback cannot change the outcome of a completed Codex turn.
        try { await onCompleted(completed); } catch {}
      }
      return answer || '本轮已完成，Codex 没有返回文字回复。';
    } catch (error) {
      tracker.identity.reject(error);
      throw tracker.startRequested ? error : turnNotSent(error);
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
