import { createHash } from 'node:crypto';
import { completedReadPosition, hasListError, listError, loadWorkspace, projectsForThreads } from './chat-data.mjs';
import { codexErrorText } from './codex-error.mjs';
import { simulatorCommandPrefix, validateWorkbenchArgs, workbenchOperations } from './workbench/contract.mjs';
import { createSimulatorProjectReader } from './simulator-agent-projects.mjs';

const pageSize = 20;
function fail(status, message) { return Object.assign(new Error(message), {status}); }

function statusOf(thread) {
  const live = thread.status?.type ?? thread.status;
  if (live === 'active') return 'active';
  if (hasListError(thread)) return 'error';
  if (live === 'idle') return 'idle';
  const latest = thread.turns?.at(-1)?.status ?? thread.lastTurnStatus;
  return ['completed','empty'].includes(latest) ? 'idle' : 'unknown';
}

function summary(thread) {
  return {id:thread.id, title:thread.title || '未命名对话', status:statusOf(thread),
    ...(Number.isFinite(thread.updatedAt) && {updatedAt:thread.updatedAt})};
}

function publicTurn(turn) {
  const draft = turn.status === 'inProgress' ? turn.liveText : '';
  const error = codexErrorText(turn.errorMessage || turn.error);
  return {id:turn.id, status:turn.status, userText:turn.userText || '', assistantText:draft || turn.assistantText || '',
    ...(draft && turn.liveTextPartial && {liveTextPartial:true}), ...(turn.progress && {progress:turn.progress}),
    ...(error && {error}), ...(Number.isFinite(turn.completedAt) && {completedAt:turn.completedAt})};
}

const offline = () => fail(503, '暂时无法访问此 Codex 连接。');
const missingThread = () => fail(404, '所选对话已归档、已移除或不属于该项目。');
const closedError = () => fail(503, '工作台正在关闭。若已发送任务，请重新打开对话确认结果。');
const unknownOutcome = () => Object.assign(fail(409,'操作的受理结果待确认，请查看对话记录。'), {code:'outcome_unknown'});

export function createSimulatorAgent({codex, store}) {
  const requests = new Map(), running = new Set(), cancelRequests = new Set();
  let closed = false;
  const checkOpen = () => { if (closed) throw closedError(); };
  const hosts = async () => await codex.listConnections?.() ?? [{id:'local', name:'本机', kind:'local'}];
  const clientOf = id => codex.forConnection ? codex.forConnection(id) : codex;

  const projects = createSimulatorProjectReader({codex,hosts,clientOf});

  async function selected(args, command) {
    const host = (await hosts()).find(h => h.id === args.connectionId);
    if (!host) throw fail(404,'所选 Codex 连接已移除。');
    if (host.unavailableReason) throw offline();
    const revision = host.revision, client = clientOf(host.id);
    const catalog = command === 'createThread' ? await projectsForThreads(client,[]) : await loadWorkspace(client,
      args.threadId ? {includedThreadIds:[args.threadId],includeTurnStatus:false} : {includeTurnStatus:true});
    const project = catalog.find(p => p.key === args.projectId);
    if (!project) throw fail(404, '所选项目已移除或不可见。');
    const thread = args.threadId && project.threads.find(t => t.id === args.threadId);
    if (args.threadId && !thread) throw missingThread();
    async function current() {
      if (!(await hosts()).some(h => h.id === host.id && h.revision === revision && !h.unavailableReason)) {
        throw fail(409, 'Codex 连接已变更，请刷新工作台。');
      }
      checkOpen();
    }
    await current();
    return {client, project, thread, current};
  }

  async function operate(command, args, issuing) {
    if (command === 'projects') return projects(args);
    const {client, project, thread, current} = await selected(args, command);
    checkOpen();
    if (command === 'threads') return {threads:project.threads.map(summary)};
    if (command === 'createThread') {
      const cwd = project.roots.find(Boolean);
      if (!project.canCreateThread || !project.key.startsWith('project:') || !cwd || !client.createThread) {
        throw fail(409, '只能在当前连接已登记的项目内新建对话。');
      }
      issuing();
      const created = await client.createThread({projectId:project.key.slice('project:'.length),cwd});
      return {thread:summary(created)};
    }
    if (command === 'read') {
      if (!store.acknowledgeAgentTurn(args.connectionId, args.projectId, args.threadId, args.turnId)) {
        throw fail(409, '此完成轮次的正文尚未由工作台返回。');
      }
      return {acknowledged:true};
    }
    const snapshot = await client.getThread(thread.id, {limit:command === 'content' ? pageSize : 1,
      ...(args.beforeTurnId && {beforeTurnId:args.beforeTurnId}), observe:command === 'content' && !args.beforeTurnId, includeContextUsage:false});
    if (snapshot.id !== thread.id) throw missingThread();
    await current();
    if (command === 'content') {
      const turns = snapshot.turns ?? [];
      const sources = turns.filter(turn => turn.status === 'completed' && turn.assistantText?.trim()).map(turn => completedReadPosition(turn,false));
      store.exposeAgentTurns(args.connectionId,args.projectId,thread.id,sources.filter(Boolean));
      // An older page's last turn describes that page, not the current conversation.
      const latest = args.beforeTurnId ? {...thread,status:snapshot.status} : snapshot;
      const error = listError(latest);
      return {thread:{...summary(latest),...(error && {error})}, turns:turns.map(publicTurn), hasMore:Boolean(snapshot.hasMoreTurns)};
    }
    const tracked = client.hasActiveTurn?.(thread.id);
    const active = (snapshot.status?.type ?? snapshot.status) === 'active';
    // Looking up the live turn can take a remote round trip. Confirm that the
    // original project still owns this chat before starting or steering it.
    const visible = await loadWorkspace(client,{includedThreadIds:[thread.id],includeTurnStatus:false});
    if (!visible.some(p => p.key === project.key && p.threads.some(t => t.id === thread.id))) throw missingThread();
    await current();
    if (args.expectedTurnId) {
      if (!tracked && (!active || snapshot.turns?.at(-1)?.id !== args.expectedTurnId)) throw fail(409,'原轮次已结束或无法在此连接追加。');
      issuing();
      await client.steerTurn(thread.id,args.text,args.expectedTurnId);
      return {accepted:true,mode:'steer',turnId:args.expectedTurnId};
    }
    if (active || tracked) throw fail(409,'对话正在运行。追加消息需指定当前轮次。');
    const started = Promise.withResolvers();
    // sendTurn finishes at the end of generation. HTTP only waits for the
    // native turn/start acknowledgement; the detached task remains observable.
    issuing();
    const task = client.sendTurn(thread.id,args.text,{
      onStarted(turn) { started.resolve({accepted:true,mode:'start',turnId:turn.id}); },
    });
    running.add(task);
    Promise.resolve(task).then(() => started.resolve({accepted:true,mode:'start'}), started.reject)
      .finally(() => running.delete(task));
    return started.promise;
  }

  async function handle(text, args = {}) {
    checkOpen();
    const command = typeof text === 'string' && text.startsWith(simulatorCommandPrefix) ? text.slice(simulatorCommandPrefix.length) : '';
    if (!workbenchOperations.includes(command)) throw fail(400,'未知的模拟器机器命令。');
    validateWorkbenchArgs(command,args);
    let issued = false;
    const execute = async () => {
      const stopped = Promise.withResolvers();
      cancelRequests.add(stopped.reject);
      try { return await Promise.race([operate(command,args, () => {issued = true;}), stopped.promise]); }
      catch (error) {
        if ([400,404,409,503].includes(error.status)) throw error;
        const message = codexErrorText(error.publicMessage || error.message);
        throw fail(/正在运行|已经结束|正在处理|已归档|不存在|不可用，请重新选择/.test(message) ? 409 : 503, message || offline().message);
      } finally { cancelRequests.delete(stopped.reject); }
    };
    if (!['send','createThread'].includes(command)) return execute();
    const fingerprint = createHash('sha256').update(JSON.stringify([command,args.connectionId,args.projectId,args.threadId,
      args.text,args.expectedTurnId])).digest('hex');
    const id = args.requestId, existing = store.claimAgentRequest(id, fingerprint);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw fail(409,'同一个 requestId 已用于不同的操作。');
      if (requests.has(id)) return requests.get(id);
      if (existing.status === null) throw unknownOutcome();
      const result = JSON.parse(existing.result);
      if (result.code === 'outcome_unknown') throw unknownOutcome();
      if (existing.status !== 200) throw fail(existing.status,result.message);
      return result;
    }
    const pending = execute().then(result => {
      checkOpen();
      store.finishAgentRequest(id,200,result);
      return result;
    }, error => {
      if (issued && error.status === 503 && !closed) {
        error = unknownOutcome();
      }
      if (!closed) store.finishAgentRequest(id,error.status || 503,{message:error.message,
        ...(error.code === 'outcome_unknown' && {code:error.code}), retryable:!issued && error.status === 503});
      throw error;
    }).finally(() => requests.delete(id));
    requests.set(id,pending);
    return pending;
  }
  handle.busy = () => Boolean(requests.size || running.size);
  handle.dispose = () => { closed = true; projects.dispose(); for (const cancel of cancelRequests) cancel(closedError()); };
  return handle;
}
