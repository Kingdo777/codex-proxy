import { validateHeaderValue } from 'node:http';
import { accountKey, SIMULATOR_ACCOUNT } from './store.mjs';
import { createChatHandler, effectiveScene, isCompletionNumber, parseMessage, withMenu } from './chat.mjs';
import { completionInterval, scanUnreadCompletions } from './completion-reminders.mjs';
import { withCompletionChoices } from './completion-menu.mjs';
import { OfficeTransport } from './office-transport.mjs';

function menuReply(body, state, defaultScene) {
  return {text:withMenu(body, state, defaultScene), scene:effectiveScene(state, defaultScene)};
}

function confirmedReport(codex, origin, turn) {
  if (!turn || origin?.connectionId !== turn.connectionId) return turn;
  const selected = origin.routes.find(h=>h.id===turn.connectionId);
  const primaryId = selected?.canonicalId ?? turn.connectionId;
  const group = origin.routes.filter(h=>(h.id===primaryId || h.canonicalId===primaryId) &&
    Number.isSafeInteger(h.revision) && !h.unavailableReason);
  if (group.length < 2) return turn;
  try {
    // Only copy a receipt to paths confirmed equivalent both before and after
    // this turn. A retired client can finish after its SSH entry was replaced.
    const current = codex.listConnections({includeAliases:true});
    if (codex.forConnection(turn.connectionId) !== origin.client) return turn;
    const stable = group.filter(h=>current.some(c=>c.id===h.id && c.revision===h.revision &&
      c.canonicalId===h.canonicalId && !c.unavailableReason));
    if (!stable.some(h=>h.id===primaryId && !h.canonicalId) || !stable.some(h=>h.id===turn.connectionId)) return turn;
    const equivalentConnectionIds = stable.filter(h=>h.id!==turn.connectionId).map(h=>h.id);
    return equivalentConnectionIds.length ? {...turn,equivalentConnectionIds} : turn;
  } catch { return turn; }
}

export function parseSettings(body, previous) {
  if (typeof body.url !== 'string' || typeof body.appId !== 'string') throw new Error('请填写机器人 URL 和 APP ID。');
  let url;
  try { url = new URL(body.url.trim()); } catch { throw new Error('请输入完整的 HTTP 或 HTTPS 地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('机器人 URL 仅支持 HTTP 或 HTTPS 服务地址，请移除凭据、查询参数和片段。');
  }
  const base = url.href.replace(/\/+$/, '');
  const appId = body.appId.trim();
  const token = body.token === undefined ? previous.token : body.token;
  if (typeof token !== 'string' || !token.trim() || !appId) throw new Error('请填写 APP ID 和 Token。');
  try {
    validateHeaderValue('x-app-id', appId);
    validateHeaderValue('x-app-token', token.trim());
  } catch { throw new Error('APP ID 或 Token 包含不支持的请求头字符。'); }
  // Credentials must never silently move to a different endpoint.
  if (previous.url && (base !== previous.url || appId !== previous.appId) && body.token === undefined) {
    throw new Error('更改机器人 URL 或 APP ID 时，请重新输入对应的 Token。');
  }
  return { url: base, appId, token: token.trim() };
}

export async function postOfficeMessage(settings, sessionId, text, signal) {
  const response = await fetch(settings.url + '/v1/messages', {
    method: 'POST',
    redirect: 'manual',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-app-id': settings.appId,
      'x-app-token': settings.token
    },
    body: JSON.stringify({ sessionId, text, format: 'markdown' })
  });
  // The endpoint acknowledges the POST with its status; closing an unused
  // response body after the headers cannot undo a received acknowledgment.
  await response.body?.cancel().catch(() => {});
  if (!response.ok) throw Object.assign(new Error('HTTP ' + response.status), { status: response.status });
}

const CONCURRENCY = 6;

const beforeHttp = new Set(['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT','ERR_TLS_CERT_ALTNAME_INVALID','UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','CERT_HAS_EXPIRED']);

function retryableNotice(error) {
  // Authentication, anti-replay and rate limits reject the attempted POST.
  // A 408/409 or gateway error can also follow an accepted submission.
  if (Number.isInteger(error.status)) return [401,403,407,425,429].includes(error.status);
  const cause = error.cause || error;
  return beforeHttp.has(cause.code) || (Array.isArray(cause.errors) && cause.errors.length > 0 &&
    cause.errors.every(e => beforeHttp.has(e.code)));
}

function splitRejectedReply(text) {
  const divider = '\n\n---\n\n';
  const boundary = Math.max(...['**可输入 · ', '**快捷指令 · ', '`?` 查看快捷指令'].map(label => text.lastIndexOf(divider + label)));
  if (boundary > 0) return [text.slice(0, boundary), text.slice(boundary + divider.length)];
  const start = text.lastIndexOf('\n\n');
  const prefix = start < 0 ? '' : text.slice(0, start);
  const table = start < 0 ? text : text.slice(start + 2);
  const [columns, separator, ...rows] = table.split('\n');
  if (/^\| .+ \|$/.test(columns) && /^\|(?: --- \|){2,}$/.test(separator) &&
      rows.length && rows.every(row => /^\| .+? \| .* \|$/.test(row))) {
    if (prefix && !/^\*\*可输入 · [^\n]+\*\*$/.test(prefix)) return [prefix, table];
    const header = columns + '\n' + separator;
    if (rows.length > 1) {
      const middle = Math.ceil(rows.length / 2);
      const first = (prefix ? prefix + '\n\n' : '') + header;
      return [first + '\n' + rows.slice(0, middle).join('\n'), header + '\n' + rows.slice(middle).join('\n')];
    }
    if (prefix) return [prefix, table];
    // A single row may already exceed the limit even without its header.
    return [rows[0].slice(2, -2).replaceAll(' | ', '　')];
  }
  const chars = Array.from(text);
  if (chars.length < 2) return [];
  const middle = Math.ceil(chars.length / 2);
  return [chars.slice(0, middle).join(''), chars.slice(middle).join('')];
}

export class OfficeWorker {
  constructor(store, codex, deliver = postOfficeMessage) {
    this.store = store;
    this.codex = codex;
    this.deliver = deliver;
    this.jobs = new Set();
    this.simulatorJobs = new Set();
    this.waitingTurns = new Set();
    this.waitingSimulatorTurns = new Set();
    this.deliveries = new Map();
    this.stopSignal = new AbortController();
  }

  start() {
    this.store.recover(menuReply);
    this.nextCompletionScan = Date.now();
    this.timer = setInterval(() => this.tick(), 1000);
    this.tick();
  }

  enableTransport(sessionId,sendSimulatorCommand) {
    this.transport=new OfficeTransport({store:this.store,sessionId,sendSimulatorCommand,deliver:this.deliver,
      signal:this.stopSignal.signal,schedule:()=>this.schedule()});
    this.store.officeTransportSessionId = this.transport.sessionId;
  }

  tick() {
    if (this.stopSignal.signal.aborted) return;
    const now = Date.now();
    if (now >= this.nextCompletionScan) {
      this.nextCompletionScan = now + completionInterval;
      void this.scanCompletions(now).catch(() => console.error('暂时无法检查 Codex 完成提醒，将在下次扫描时重试。'));
    }
    const settings = this.store.settings();
    this.transport?.tick(settings);
    const account = settings.token ? accountKey(settings) : null;
    // A long-running turn in every slot of one channel must still leave the
    // other channel able to process new incoming messages.
    if (account) this.startPending(account, this.jobs, this.waitingTurns);
    this.startPending(SIMULATOR_ACCOUNT, this.simulatorJobs, this.waitingSimulatorTurns);
    if (!account) return;
    for (const reply of this.store.dueReplies(account, CONCURRENCY)) {
      if (this.deliveries.has(reply.id) || this.deliveries.size >= CONCURRENCY) continue;
      const task = this.sendReply(settings, reply).finally(() => { this.deliveries.delete(reply.id); this.schedule(); });
      this.deliveries.set(reply.id, task);
    }
  }

  scanCompletions(until = Date.now()) {
    const signal = this.stopSignal.signal;
    if (!this.completionScan) {
      this.completionScan = scanUnreadCompletions(this.store, this.codex, until, signal).finally(() => {
        this.completionScan = null;
        if (this.timer && !signal.aborted) this.schedule();
      });
    }
    return this.completionScan;
  }

  startPending(account, pool, waiting) {
    const available = CONCURRENCY - (pool.size - waiting.size);
    if (available > 0) {
      for (const job of this.store.pending(account, available)) this.startJob(job, pool, waiting);
    }
  }

  startJob(job, pool, waiting) {
    this.store.startJob(job.id);
    const task = this.runJob(job, waiting).catch(() => {
      console.error('无法保存回调处理结果，请检查本地数据库。');
    }).finally(() => {
      pool.delete(task);
      waiting.delete(job.id);
      this.schedule();
    });
    pool.add(task);
  }

  schedule() {
    if (this.scheduled || this.stopSignal.signal.aborted) return;
    this.scheduled = true;
    setImmediate(() => { this.scheduled = false; this.tick(); });
  }

  async runJob(job, waiting) {
    let state;
    let consumeId;
    let turnOrigin;
    let choosing = false;
    const replies = [];
    const getSession = () => this.store.session(job.account, job.sessionId);
    const getDefaultScene = () => this.store.defaultScene();
    const currentState = () => waiting.has(job.id) ? getSession() : state ?? getSession();
    const replyScene = scene => scene ?? effectiveScene(currentState(), getDefaultScene());
    let action = this.store.completionForJob(job);
    if (!action && job.completionActionId && this.store.unconfirmedCompletion(job.account,job.sessionId) === job.completionActionId) {
      if (isCompletionNumber(job.text)) {
        this.store.finishJob(job,undefined,[{text:'这条提醒的投递尚未确认。发送 `?` 查看未读对话和编号，或发送 `0` 返回原菜单。',
          scene:replyScene()}]);
        return;
      }
      const parsed = parseMessage(job.text);
      const show = parsed.command === 'shortcuts' && !parsed.arg;
      this.store.resolveUnconfirmedCompletion(job,show);
      if (job.text.trim() === '0') {
        this.store.finishJob(job,undefined,[menuReply('已返回原菜单。',getSession(),getDefaultScene())]);
        return;
      }
      if (show) action = this.store.completionForJob(job);
    }
    const expired = () => this.store.finishJob(job, undefined, [
      menuReply('这条提醒已处理或已失效。请按当前菜单继续。', getSession(), getDefaultScene()),
    ]);
    if (job.completionActionId && !action && isCompletionNumber(job.text)) {
      expired();
      return;
    }
    const handler = createChatHandler({
      codex: this.codex,
      getSession,
      getDefaultScene,
      completionNotifications: (_id, enabled) => enabled === undefined
        ? this.store.completionEnabled(job.account, job.sessionId)
        : this.store.setCompletionEnabled(job.account, job.sessionId, enabled),
      // Explicit views are reported after send() has attached the rendered body.
      onTurnRead: (_id, turn) => { replies.at(-1).readTurn = turn; },
      onCompletionActionHandled: (_id, handled, disposition) => {
        consumeId = handled.id;
        choosing = disposition !== 'superseded';
      },
      saveSession: (_id, updated) => { state = updated; },
      runPrompt: (operation, origin) => {
        if (waiting.size >= CONCURRENCY) throw new Error('同时生成的对话已满，请稍后再发送。');
        // A new notice can arrive during a host lookup. The user's ordinary
        // prompt still belongs to the selected chat, even if the old card moved.
        if (!this.store.awaitTurn(job, state, consumeId)) this.store.awaitTurn(job, state);
        consumeId = undefined;
        turnOrigin = origin;
        waiting.add(job.id);
        this.schedule();
        return operation();
      },
      sendProgress: (_id, text, scene) => { this.store.addReply(job, text, replyScene(scene)); this.schedule(); },
      send: (_id, text, scene, resultTurn) => {
        replies.push({text, scene:replyScene(scene), ...(job.account === SIMULATOR_ACCOUNT
          ? {readTurn:resultTurn} : {reportedTurn:confirmedReport(this.codex,turnOrigin,resultTurn)})});
      }
    });
    try {
      await handler({ sessionId:job.sessionId, text:job.text, completionAction:action });
    } catch {
      replies.push(menuReply('处理消息时遇到错误。', currentState(), getDefaultScene()));
    }
    const nextState = waiting.has(job.id) ? undefined : state;
    if (!this.store.finishJob(job, nextState, replies, consumeId)) {
      if (choosing) expired();
      else this.store.finishJob(job, nextState, replies);
    }
  }

  async sendReply(settings, reply) {
    const action = !reply.completionId && this.store.activeCompletion(reply.account, reply.sessionId);
    const scene = action && effectiveScene(this.store.session(reply.account,reply.sessionId), this.store.defaultScene());
    const text = action ? withCompletionChoices(reply.text, action, scene) : reply.text;
    if (this.stopSignal.signal.aborted || (reply.completionId && !this.store.beginNotice(reply))) return;
    try {
      const signal = AbortSignal.any([this.stopSignal.signal, AbortSignal.timeout(15_000)]);
      await this.deliver(settings, reply.sessionId, text, signal);
    } catch (error) {
      if (error.status === 413) {
        const parts = splitRejectedReply(text);
        if (parts.length) {
          this.store.replaceParts(reply.id, [...parts, ...JSON.parse(reply.remainder)]);
          return;
        }
      }
      if ([400,413,422].includes(error.status) || (reply.completionId &&
          [404,405,406,410,411,412,414,415,417,426,431,451].includes(error.status))) {
        this.store.rejectReply(reply);
        console.error('办公软件拒收了一条回复（HTTP ' + error.status + '），已保存在本地发件箱。');
        return;
      }
      if (reply.completionId && !retryableNotice(error)) {
        this.store.holdNotice(reply);
        if (!this.stopSignal.signal.aborted) console.error('办公软件完成提醒的投递结果待确认，已停止自动重发。');
        return;
      }
      this.store.retry(reply);
      if (!this.stopSignal.signal.aborted && [0, 4, 10].includes(reply.attempts)) {
        const reason = /^HTTP \d{3}$/.test(error.message) ? error.message : '网络错误';
        console.error('办公软件消息投递失败（' + reason + '），已加入重试队列。');
      }
      return;
    }
    this.store.delivered(reply);
  }

  async stop() {
    clearInterval(this.timer);
    this.stopSignal.abort();
    await Promise.allSettled([...this.jobs, ...this.simulatorJobs, ...this.deliveries.values(), this.completionScan, this.transport?.stop()]);
  }
}
