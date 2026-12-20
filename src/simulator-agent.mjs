import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { compareRecentChats, completedReadPosition, hasListError, listError, loadWorkspace, projectsForThreads,
  recentActivity, recentChatLimit, recentChatsOnHost } from './chat-data.mjs';
import { codexErrorText } from './codex-error.mjs';
import { simulatorCommandPrefix, validateWorkbenchArgs, workbenchOperations } from './workbench/contract.mjs';
import { createHostListReader, createSimulatorProjectReader } from './simulator-agent-projects.mjs';

const pageSize = 20;
// Keep the first transfer over an external message channel small. History
// remains available on demand through the same beforeTurnId pagination.
const pluginPageSize = 3;
function fail(status, message) { return Object.assign(new Error(message), {status}); }

function statusOf(thread) {
  const live = thread.status?.type ?? thread.status;
  if (live === 'active') return 'active';
  const latest = thread.turns?.at(-1)?.status ?? thread.lastTurnStatus;
  if (hasListError(thread)) {
    if (latest === 'interrupted' && live !== 'systemError' && !listError(thread)) return 'interrupted';
    return 'error';
  }
  if (live === 'idle') return 'idle';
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
    ...(turn.layout && {layout:turn.layout}), ...(turn.liveTextPartial && {liveTextPartial:true}), ...(turn.progress && {progress:turn.progress}),
    ...(error && {error}), ...(Number.isFinite(turn.completedAt) && {completedAt:turn.completedAt})};
}

const offline = () => fail(503, '暂时无法访问此 Codex 连接。');
const missingThread = () => fail(404, '所选对话已归档、已移除或不属于该项目。');
const closedError = () => fail(503, '工作台正在关闭。若已发送任务，请重新打开对话确认结果。');
function unknownOutcome(command) {
  const location = {addConnection:'连接列表',createProject:'项目列表',createThread:'项目中的对话列表',forkThread:'项目中的对话列表',
    renameThread:'对话标题',setModel:'当前模型',compact:'上下文状态',interrupt:'对话进展'}[command] || '对话记录';
  return Object.assign(fail(409,'操作的受理结果待确认，请查看'+location+'。'), {code:'outcome_unknown'});
}

function requireMethod(client, method) {
  if (typeof client[method] !== 'function') throw fail(501, '此 Codex 连接不支持该操作。');
}

// These methods validate native state immediately before writing. An explicit
// 503 means that validation failed before they issued a native mutation.
async function checkedNativeWrite(issuing, write) {
  try { return await write(); }
  catch (error) {
    if (error.status !== 503) issuing();
    throw error;
  }
}

async function availableSkills(client, cwd, options) {
  requireMethod(client,'listSkills');
  if (!cwd) throw fail(409,'暂时无法核实此对话的工作目录。');
  const skills = await client.listSkills(cwd,options);
  return skills.filter(s => s.enabled !== false && typeof s.name === 'string' && s.name && typeof s.path === 'string' && s.path)
    .map(({name,path,description}) => ({name,path,description:typeof description === 'string' ? description : ''}));
}

function sameDirectory(first, second) {
  if (!first || !second) return false;
  if (first === second) return true;
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i;
  if (windows.test(first) !== windows.test(second)) return false;
  const paths = windows.test(first) ? win32 : posix;
  return paths.isAbsolute(first) && paths.isAbsolute(second) && paths.relative(first,second) === '';
}

async function checkModel(client, model) {
  requireMethod(client,'listModels');
  if (!(await client.listModels()).some(m => m.id === model)) throw fail(409, '所选模型已不可用，请刷新模型列表。');
}

function requestFingerprint(command, args) {
  // Keep existing send/createThread receipts usable across an application update.
  const parts = [command,args.connectionId,args.projectId,args.threadId,args.text,args.expectedTurnId];
  const fields = {};
  for (const key of ['model','name','path','target','port']) if (Object.hasOwn(args,key)) fields[key] = args[key];
  if (args.skills?.length) fields.skills = args.skills.map(({name,path}) => [name,path]);
  if (Object.keys(fields).length) parts.push(fields);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function createSimulatorAgent({codex, store}) {
  const requests = new Map(), running = new Set(), cancelRequests = new Set();
  let closed = false;
  const checkOpen = () => { if (closed) throw closedError(); };
  const hosts = async options => await codex.listConnections?.(options) ?? [{id:'local', name:'本机', kind:'local'}];
  const clientOf = id => codex.forConnection ? codex.forConnection(id) : codex;

  const projects = createSimulatorProjectReader({codex,hosts,clientOf});
  const recentHosts = createHostListReader({hosts,fallback:()=>({threads:[]}),async read(host) {
    const {chats,unavailable} = await recentChatsOnHost(codex,host,recentChatLimit,true);
    return {threads:chats.map(t=>({...summary(t),recencyAt:recentActivity(t),
      connectionId:t.connectionId,connectionName:host.name,projectId:t.projectId,projectName:t.projectName})),
      ...(unavailable && {error:'暂时无法读取此主机的全部最近对话。'})};
  }});

  async function selected(args, command) {
    const host = (await hosts({includeAliases:true})).find(h => h.id === args.connectionId);
    if (!host) throw fail(404,'所选 Codex 连接已移除。');
    if (host.unavailableReason) throw offline();
    const revision = host.revision, client = clientOf(host.id);
    async function current() {
      if (!(await hosts({includeAliases:true})).some(h => h.id === host.id && h.revision === revision && !h.unavailableReason)) {
        throw fail(409, 'Codex 连接已变更，请刷新工作台。');
      }
      checkOpen();
    }
    if (command === 'createProject') { await current(); return {client,current}; }
    const catalog = command === 'createThread' ? await projectsForThreads(client,[]) : await loadWorkspace(client,
      args.threadId ? {includedThreadIds:[args.threadId],includeTurnStatus:false} : {includeTurnStatus:true});
    const project = catalog.find(p => p.key === args.projectId);
    if (!project) throw fail(404, '所选项目已移除或不可见。');
    const thread = args.threadId && project.threads.find(t => t.id === args.threadId);
    if (args.threadId && !thread) throw missingThread();
    await current();
    return {client, project, thread, current};
  }

  async function operate(command, args, issuing, compactHistory) {
    if (command === 'projects') return projects(args);
    if (command === 'recent') {
      const {hosts} = await recentHosts(args);
      return {threads:hosts.flatMap(h=>h.threads).sort(compareRecentChats).slice(0,recentChatLimit),
        unavailableHosts:hosts.filter(h=>h.error).map(({id,name})=>({id,name})),pending:hosts.some(h=>h.pending)};
    }
    if (command === 'addConnection') {
      requireMethod(codex,'addConnection');
      issuing();
      const {id,name,kind} = await codex.addConnection({name:args.name,target:args.target,...(args.port && {port:args.port})});
      return {host:{id,name,kind}};
    }
    const {client, project, thread, current} = await selected(args, command);
    checkOpen();
    if (command === 'createProject') {
      requireMethod(client,'createProject');
      issuing();
      const created = await client.createProject({name:args.name,path:args.path});
      const path = created.roots?.find(Boolean);
      return {project:{id:'project:'+created.id,name:created.name,path,canCreateThread:Boolean(path && client.createThread)}};
    }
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
    if (command === 'forkThread') {
      if (!project.canCreateThread || !project.key.startsWith('project:') || !project.roots.some(Boolean) || !thread.cwd) {
        throw fail(409,'只能在当前连接已登记的项目内分叉对话。');
      }
      requireMethod(client,'forkThread');
      if (client.hasActiveTurn?.(thread.id) || (thread.status?.type ?? thread.status) === 'active') {
        throw fail(409,'原对话正在运行，请等本轮结束后再分叉。');
      }
      const child = await checkedNativeWrite(issuing, () => client.forkThread(thread.id,{
        projectId:project.key.slice('project:'.length),cwd:thread.cwd,
      }));
      if (!child?.id || child.id === thread.id) throw unknownOutcome(command);
      return {thread:summary(child)};
    }
    if (command === 'read') {
      if (!store.acknowledgeAgentTurn(args.connectionId, args.projectId, args.threadId, args.turnId)) {
        throw fail(409, '此完成轮次的正文尚未由工作台返回。');
      }
      return {acknowledged:true};
    }
    if (command === 'renameThread') {
      requireMethod(client,'renameThread');
      issuing();
      const renamed = await client.renameThread(thread.id,args.name);
      return {thread:summary({...thread,title:renamed.title})};
    }
    if (command === 'compact') {
      requireMethod(client,'compactThread');
      issuing();
      return client.compactThread(thread.id);
    }
    if (command === 'interrupt') {
      requireMethod(client,'interruptTurn');
      // The native client checks the exact turn, including starts not yet in history.
      await checkedNativeWrite(issuing, () => client.interruptTurn(thread.id,args.expectedTurnId));
      return {accepted:true,turnId:args.expectedTurnId};
    }
    const limit=command==='content' ? (compactHistory ? pluginPageSize : pageSize) : 1;
    const snapshot = await client.getThread(thread.id, {limit,
      ...(command==='content' && {workbench:true}),
      ...(args.beforeTurnId && {beforeTurnId:args.beforeTurnId}), observe:command === 'content' && !args.beforeTurnId,
      includeContextUsage:command === 'context' || command === 'models'});
    if (snapshot.id !== thread.id) throw missingThread();
    await current();
    const model = typeof snapshot.model === 'string' && snapshot.model.trim();
    const usage = Number.isSafeInteger(snapshot.contextUsage?.used) && snapshot.contextUsage.used >= 0 ? snapshot.contextUsage : null;
    if (command === 'content') {
      const turns = snapshot.turns ?? [];
      const sources = turns.filter(turn => turn.status === 'completed' && turn.assistantText?.trim()).map(turn => completedReadPosition(turn,false));
      store.exposeAgentTurns(args.connectionId,args.projectId,thread.id,sources.filter(Boolean));
      // An older page's last turn describes that page, not the current conversation.
      const latest = args.beforeTurnId ? {...thread,status:snapshot.status} : snapshot;
      const error = listError(latest);
      return {thread:{...summary(latest),...(error && {error}),...(!args.beforeTurnId && model && {model}),
        ...(!args.beforeTurnId && usage && {contextUsage:usage})},turns:turns.map(publicTurn),hasMore:Boolean(snapshot.hasMoreTurns)};
    }
    if (command === 'context') return {usage,compactionStatus:snapshot.compactionStatus ?? null,...(model && {model})};
    const cwd = snapshot.cwd || thread.cwd;
    if (command === 'models') {
      requireMethod(client,'listModels');
      const models = await client.listModels();
      await current();
      return {models:models.map(({id,name,isDefault}) => ({id,name:name || id,...(isDefault && {isDefault:true})})),
        currentModel:model || null};
    }
    if (command === 'skills') {
      const skills = await availableSkills(client,cwd);
      await current();
      return {skills};
    }
    if (args.model) await checkModel(client,args.model);
    let skills;
    if (args.skills?.length) {
      const allowed = new Set((await availableSkills(client,cwd,{forceReload:true})).map(s => JSON.stringify([s.name,s.path])));
      skills = args.skills.map(({name,path}) => {
        if (!allowed.delete(JSON.stringify([name,path]))) throw fail(409,'所选技能已移除、重复或不属于此工作目录，请刷新技能列表。');
        return {name,path};
      });
    }
    // Catalogues and native history may take several round trips. Check scope
    // again before writes, including the directory used to authorize skill paths.
    const visible = await loadWorkspace(client,{includedThreadIds:[thread.id],includeTurnStatus:false});
    const latest = visible.find(p => p.key === project.key)?.threads.find(t => t.id === thread.id);
    if (!latest) throw missingThread();
    if (skills && !sameDirectory(latest.cwd,cwd)) throw fail(409,'对话工作目录已更改，请刷新技能列表。');
    await current();
    if (command === 'setModel') {
      requireMethod(client,'setModel');
      issuing();
      await client.setModel(thread.id,args.model);
      return {currentModel:args.model};
    }
    const tracked = client.hasActiveTurn?.(thread.id);
    const active = (snapshot.status?.type ?? snapshot.status) === 'active';
    if (args.expectedTurnId) {
      if (!tracked && (!active || snapshot.turns?.at(-1)?.id !== args.expectedTurnId)) throw fail(409,'原轮次已结束或无法在此连接追加。');
      issuing();
      await client.steerTurn(thread.id,args.text,args.expectedTurnId,{skills});
      return {accepted:true,mode:'steer',turnId:args.expectedTurnId};
    }
    if (active || tracked) throw fail(409,'对话正在运行。追加消息需指定当前轮次。');
    const started = Promise.withResolvers();
    // sendTurn finishes at the end of generation. HTTP only waits for the
    // native turn/start acknowledgement; the detached task remains observable.
    issuing();
    const task = client.sendTurn(thread.id,args.text,{
      ...(args.model && {model:args.model}), ...(skills && {skills}),
      onStarted(turn) { started.resolve({accepted:true,mode:'start',turnId:turn.id}); },
    });
    running.add(task);
    Promise.resolve(task).then(() => started.resolve({accepted:true,mode:'start'}), started.reject)
      .finally(() => running.delete(task));
    return started.promise;
  }

  async function handle(text, args = {}, {compactHistory=false}={}) {
    checkOpen();
    const command = typeof text === 'string' && text.startsWith(simulatorCommandPrefix) ? text.slice(simulatorCommandPrefix.length) : '';
    if (!workbenchOperations.includes(command)) throw fail(400,'未知的模拟器机器命令。');
    validateWorkbenchArgs(command,args);
    let issued = false;
    const execute = async () => {
      const stopped = Promise.withResolvers();
      cancelRequests.add(stopped.reject);
      try { return await Promise.race([operate(command,args, () => {issued = true;},compactHistory), stopped.promise]); }
      catch (error) {
        // A native send may still be connecting, resuming or verifying an
        // active turn. Only an explicit negative acknowledgement permits
        // retry. A timeout after turn/start or turn/steer remains uncertain.
        if (command==='send' && (error.turnNotSent || error.writerConflict)) {
          issued=false;
          const detail=codexErrorText(error.publicMessage || error.message) || '无法恢复所选 Codex 对话。';
          const status=[400,404,409,501].includes(error.status) ? error.status :
            error.code===-32601 ? 501 : error.code===-32602 ? 400 : error.code===-32600 ? 409 : 503;
          throw fail(status,'消息未发送。'+detail);
        }
        if ([400,404,409,501,503].includes(error.status)) throw error;
        if (error.code === -32601 || (error.code === -32600 && /^Invalid request: unknown variant/.test(error.message))) {
          throw fail(501, '此 Codex 服务不支持该操作。');
        }
        if (error.code === -32602) throw fail(400,codexErrorText(error.message) || 'Codex 操作参数无效。');
        const message = codexErrorText(error.publicMessage || error.message);
        throw fail(/正在运行|已经结束|正在处理|已归档|不存在|不可用，请重新选择/.test(message) ? 409 : 503, message || offline().message);
      } finally { cancelRequests.delete(stopped.reject); }
    };
    if (!Object.hasOwn(args,'requestId')) return execute();
    const fingerprint = requestFingerprint(command,args);
    const id = args.requestId, existing = store.claimAgentRequest(id, fingerprint);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw fail(409,'同一个 requestId 已用于不同的操作。');
      if (requests.has(id)) return requests.get(id);
      if (existing.status === null) throw unknownOutcome(command);
      const result = JSON.parse(existing.result);
      if (result.code === 'outcome_unknown') throw unknownOutcome(command);
      if (existing.status !== 200) throw fail(existing.status,result.message);
      return result;
    }
    const pending = execute().then(result => {
      checkOpen();
      store.finishAgentRequest(id,200,result);
      return result;
    }, error => {
      if (issued && error.status === 503 && !closed) {
        error = unknownOutcome(command);
      }
      if (!closed) store.finishAgentRequest(id,error.status || 503,{message:error.message,
        ...(error.code === 'outcome_unknown' && {code:error.code}), retryable:!issued && error.status === 503});
      throw error;
    }).finally(() => requests.delete(id));
    requests.set(id,pending);
    return pending;
  }
  handle.busy = () => Boolean(requests.size || running.size);
  handle.dispose = () => { closed = true; projects.dispose(); recentHosts.dispose(); for (const cancel of cancelRequests) cancel(closedError()); };
  return handle;
}
