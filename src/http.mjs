import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { accountKey, SIMULATOR_ACCOUNT } from './store.mjs';
import { parseSettings } from './office.mjs';
import { effectiveScene, mobileMenuActions } from './chat.mjs';
import { loadWorkspace, threadStatus } from './chat-data.mjs';
import { simulatorCommandPrefix, validateWorkbenchArgs, workbenchOperations } from './workbench/contract.mjs';
import { MAX_NPM_PACKAGE_BYTES } from './workbench/npm-package.mjs';
import { createTransportPeer, decodeTransportMessage, publicTransportCode } from './workbench/transport.mjs';

const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/chat', ['index.html', 'text/html']],
  ['/chat/', ['index.html', 'text/html']],
  ['/workbench', ['index.html', 'text/html']],
  ['/workbench/', ['index.html', 'text/html']],
  ['/settings/robot', ['index.html', 'text/html']],
  ['/settings/robot/', ['index.html', 'text/html']],
  ['/settings/scene', ['index.html', 'text/html']],
  ['/settings/scene/', ['index.html', 'text/html']],
  ['/settings/updates', ['index.html', 'text/html']],
  ['/settings/updates/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/simulator.js', ['simulator.js', 'text/javascript']],
  ['/simulator.css', ['simulator.css', 'text/css']],
  ['/workbench.js', ['workbench.js', 'text/javascript']],
  ['/workbench-render.js', ['workbench-render.js', 'text/javascript']],
  ['/workbench-tools.js', ['workbench-tools.js', 'text/javascript']],
  ['/workbench-backends.js', ['workbench-backends.js', 'text/javascript']],
  ['/workbench/plugins/guide.md', ['workbench-plugins/guide.md', 'text/markdown']],
  ['/workbench/plugins/backend.d.ts', ['workbench-plugins/backend.d.ts', 'text/plain']],
  ['/workbench/plugins/example-backend.tgz', ['workbench-plugins/example-backend.tgz', 'application/gzip']],
  ['/workbench.css', ['workbench.css', 'text/css']],
  ['/styles.css', ['styles.css', 'text/css']]
]);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function readBytes(request, type, limit, tooLarge) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type) {
    throw new HttpError(415, '请使用 ' + type + '。');
  }
  if (Number(request.headers['content-length']) > limit) throw new HttpError(413, tooLarge);
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, tooLarge);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readBody(request, maxKiB = 256, onSize) {
  const bytes = await readBytes(request, 'application/json', maxKiB * 1024, '消息超过 ' + maxKiB + ' KiB。');
  onSize?.(bytes.length);
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { throw new HttpError(400, 'JSON 格式错误。'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, '请求体必须是 JSON 对象。');
  return data;
}

function only(request, response, ...methods) {
  if (!methods.includes(request.method)) {
    response.setHeader('allow', methods.join(', '));
    throw new HttpError(405, '请求方法不支持。');
  }
}

function requireWorkbenchOrigin(request, host) {
  const site = request.headers['sec-fetch-site'];
  const origin = 'http://' + host;
  if (site && site !== 'same-origin') throw new HttpError(403, '工作台仅接受本机同源请求。');
  if (site === 'same-origin' || request.headers.origin === origin) return;
  if (request.headers.referer) {
    try { if (new URL(request.headers.referer).origin === origin) return; } catch { /* Invalid referrer. */ }
  }
  throw new HttpError(403, '工作台仅接受本机同源请求。');
}

function listener(handler) {
  return createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    handler(req, res).catch(error => {
      if (!error.status) console.error('处理 HTTP 请求时遇到内部错误。');
      if (!res.headersSent) json(res, error.status || 500, {
        error: error.status ? error.message : '服务暂时无法完成请求。',
        code: publicTransportCode(error),
      });
      else res.end();
    });
  });
}

function visibleSettings(settings, callbackOrigin) {
  return {
    url: settings.url, appId: settings.appId, hasToken: Boolean(settings.token),
    callbackUrl: callbackOrigin.replace(/\/+$/, '') + '/callbacks/office/' + settings.secret
  };
}

function requireSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 1024) {
    throw new HttpError(400, 'sessionId 必须是 1 到 1024 个字符的非空字符串。');
  }
  return sessionId;
}

async function readMessage(request, simulator = false) {
  let size;
  const { sessionId, text, expectedCompletionId } = await readBody(request,simulator ? 256 : 1024,n=>{ size=n; });
  requireSessionId(sessionId);
  if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'text 必须是非空字符串。');
  if (text.trimStart().startsWith(simulatorCommandPrefix)) {
    if (simulator) throw new HttpError(400, '请通过本机模拟器的专用命令入口提交工作台请求。');
    const frame = decodeTransportMessage({sessionId,text});
    if (!frame) throw new HttpError(400, '工作台消息格式不完整，请检查插件是否原样转发了文本和换行。');
    return {sessionId,text,frame};
  }
  if (size > 256 * 1024) throw new HttpError(413,'消息超过 256 KiB。');
  if (simulator && expectedCompletionId !== undefined) {
    if (!Number.isSafeInteger(expectedCompletionId) || expectedCompletionId <= 0 ||
        !/^[1-9]\d*$/.test(text.trim()) || !Number.isSafeInteger(Number(text.trim()))) {
      throw new HttpError(400, '完成提醒操作需提供有效的提醒编号和正整数选项。');
    }
    return { sessionId, text, expectedCompletionId };
  }
  return { sessionId, text };
}

function acceptMessage(store, worker, response, account, { sessionId, text, expectedCompletionId }) {
  if (store.enqueue(account, sessionId, text, expectedCompletionId) === false) {
    throw new HttpError(409, '这条提醒已处理或已更新，请使用当前显示的操作。');
  }
  json(response, 202, { accepted: true });
  worker.schedule();
}

export function callbackServer({ store, worker }) {
  return listener(async (req, res) => {
    const path = '/callbacks/office/' + store.settings().secret;
    if (req.url !== path) throw new HttpError(404, '回调地址不存在。');
    only(req, res, 'POST');
    const message = await readMessage(req);
    const settings = store.settings();
    if (req.url !== '/callbacks/office/' + settings.secret) throw new HttpError(404, '回调地址已变更。');
    if (!settings.token) throw new HttpError(503, '请先在设置页配置机器人。');
    if (message.frame) {
      // A platform can echo the bot's own reply into this callback.
      if (message.frame.operation !== 'reply') {
        if (!worker.transport) throw new HttpError(503, '办公工作台服务暂不可用。');
        worker.transport.enqueue(settings,message);
      }
      return json(res,202,{accepted:true});
    }
    acceptMessage(store, worker, res, accountKey(settings), message);
  });
}

function threadSummary(thread) {
  return { id: thread.id, title: thread.title, status: thread.status, updatedAt: thread.updatedAt,
    lastTurnStatus: thread.lastTurnStatus ?? null, lastTurnCompletedAt: thread.lastTurnCompletedAt ?? null,
    statusLabel: threadStatus(thread) };
}

export async function overview(codex) {
  const projects = (await loadWorkspace(codex)).map(({ key, name, roots, threads }) => ({
    id: key, name, path: roots.find(Boolean) || '',
    threads: threads.map(threadSummary)
  }));
  const projectCount = projects.filter(project => project.id.startsWith('project:')).length;
  return { connected: true, projects, projectCount, ...(codex.isShared && { sharedRuntime: codex.isShared() }) };
}

function hosts(codex,options) {
  return codex.listConnections?.(options) ?? [{ id: 'local', name: '本机 Codex' }];
}

async function hostOverview(codex, host) {
  try {
    if (!host.unavailableReason) {
      const result = await overview(codex.forConnection ? codex.forConnection(host.id) : codex);
      return { ...result, id: host.id, name: host.name };
    }
  } catch { /* Show the other hosts even when this connection is unavailable. */ }
  const projects = (codex.registeredProjects?.(host.id) ?? []).map(p => ({
    id: 'project:' + p.id, name: p.name, path: p.roots?.[0] || '', threads: [], threadsKnown: false,
  }));
  const error = host.unavailableReason || (host.id.startsWith('ssh:') || host.id.startsWith('remote-ssh')
    ? '无法读取 SSH 主机。请在本机终端确认同一 SSH 目标可免交互登录，远程环境可以运行 codex，再点击刷新。'
    : host.id === 'local'
    ? '无法读取本机项目。请检查 Codex CLI 是否可用。'
    : '无法读取此主机的对话。请检查远程连接、Codex 服务和登录状态，再点击刷新。');
  return { id: host.id, name: host.name, connected: false, error, projects, projectCount: projects.length };
}

export function adminServer({ store, codex, callbackOrigin, worker, updater, workbench, sendSimulatorCommand }) {
  const transportPeer = sendSimulatorCommand && createTransportPeer(sendSimulatorCommand);
  return listener(async (req, res) => {
    const host = req.headers.host;
    const port = req.socket.localPort;
    const suffix = port === 80 ? '' : ':' + port;
    if (!['127.0.0.1' + suffix, 'localhost' + suffix].includes(host)) throw new HttpError(403, '管理页仅允许本机访问。');
    if (req.headers.origin && req.headers.origin !== 'http://' + host) throw new HttpError(403, '请求来源不匹配。');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const path = req.url.split('?')[0];
    if (['/api/workbench/backends', '/api/workbench/backends/install', '/api/workbench/backends/select', '/api/workbench/backends/query-mode'].includes(path)) {
      requireWorkbenchOrigin(req, host);
      if (path === '/api/workbench/backends') {
        only(req, res, 'GET');
        if (!workbench?.listBackends) throw new HttpError(503, '工作台后端管理暂不可用。');
        const list=await workbench.listBackends(id=>res.setHeader('x-workbench-backend',id));
        return json(res, 200, list);
      }
      only(req, res, 'POST');
      if (!workbench?.installBackend || !workbench?.selectBackend) throw new HttpError(503, '工作台后端管理暂不可用。');
      if (path === '/api/workbench/backends/install') {
        const bytes = await readBytes(req, 'application/octet-stream', MAX_NPM_PACKAGE_BYTES, '后端插件包超过 ' + MAX_NPM_PACKAGE_BYTES / (1024 * 1024) + ' MiB。');
        return json(res, 200, await workbench.installBackend(bytes));
      }
      const body = await readBody(req);
      if (path === '/api/workbench/backends/query-mode') {
        if (!workbench.setQueryMode) throw new HttpError(503,'工作台查询模式设置暂不可用。');
        if (typeof body.id !== 'string' || !body.id || typeof body.slowQuery !== 'boolean' || Object.keys(body).length !== 2) {
          throw new HttpError(400,'请提供插件 ID 和布尔值 slowQuery。');
        }
        return json(res,200,await workbench.setQueryMode(body.id,body.slowQuery,req.headers['x-workbench-backend']));
      }
      if (typeof body.id !== 'string' || !body.id || Object.keys(body).length !== 1) throw new HttpError(400, '请选择一个后端。');
      return json(res, 200, await workbench.selectBackend(body.id,req.headers['x-workbench-backend']));
    }
    if (path === '/api/simulator/transport') {
      only(req, res, 'POST');
      requireWorkbenchOrigin(req, host);
      if (!transportPeer) throw new HttpError(503, '模拟器消息服务暂不可用。');
      // The wire envelope escapes the serialized command inside a JSON string.
      return json(res, 200, await transportPeer(await readBody(req, 1024)));
    }
    if (path.startsWith('/api/workbench/') || path === '/api/simulator/commands') {
      only(req, res, 'POST');
      requireWorkbenchOrigin(req, host);
      const body = await readBody(req);
      const machine = path === '/api/simulator/commands';
      if (machine && (typeof body.text !== 'string' || !body.text.startsWith(simulatorCommandPrefix))) {
        throw new HttpError(400, '模拟器命令需以 ' + simulatorCommandPrefix + ' 开头。');
      }
      const operation = machine ? body.text.slice(simulatorCommandPrefix.length) : path.slice('/api/workbench/'.length);
      if (!workbenchOperations.includes(operation)) throw new HttpError(404, '工作台操作不存在。');
      const args = machine ? body.args : body;
      validateWorkbenchArgs(operation, args);
      const dispatch = machine ? sendSimulatorCommand : workbench;
      if (!dispatch) throw new HttpError(503, '工作台服务暂不可用。');
      if (machine) return json(res,200,await dispatch(body.text,args));
      const mode = req.headers['x-workbench-slow-query'];
      if (mode !== undefined && mode !== '0' && mode !== '1') throw new HttpError(400,'工作台查询模式请求头无效。');
      const lifetime = new AbortController();
      const cancel = () => lifetime.abort(new HttpError(499,'工作台请求已取消。'));
      res.once('close',cancel);
      if (res.destroyed) cancel();
      try {
        let unchanged=false;
        const onRevision=revision=>{
          if (res.destroyed) return true;
          res.setHeader('x-workbench-revision',revision);
          unchanged=req.headers['x-workbench-revision']===revision;
          return unchanged;
        };
        const result = await dispatch(operation,args,req.headers['x-workbench-backend'],
          id=>res.setHeader('x-workbench-backend',id),{signal:lifetime.signal,slowQuery:mode===undefined ? undefined : mode==='1',onRevision});
        if (!res.destroyed && unchanged) res.writeHead(204).end();
        else if (!res.destroyed) json(res,200,result);
      } finally { res.off('close',cancel); }
      return;
    }
    if (path === '/api/desktop/status') {
      only(req, res, 'GET');
      return json(res, 200, { product: 'codex-proxy', pid: process.pid,
        busy: Boolean(worker.jobs?.size || worker.simulatorJobs?.size || worker.transport?.jobs.size ||
          worker.transport?.deliveries.size || sendSimulatorCommand?.busy?.()) });
    }
    if (path === '/api/simulator/messages') {
      only(req, res, 'POST', 'GET');
      if (req.method === 'POST') {
        return acceptMessage(store, worker, res, SIMULATOR_ACCOUNT, await readMessage(req, true));
      }
      const query = new URL(req.url, 'http://localhost').searchParams;
      const sessionId = requireSessionId(query.get('sessionId'));
      const cursor = query.get('after') ?? '0';
      const after = Number(cursor);
      if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(after)) {
        throw new HttpError(400, 'after 必须是非负整数。');
      }
      const page = store.simulatorMessages(sessionId, after);
      if (query.get('includeScene') === '1') {
        const state = store.session(SIMULATOR_ACCOUNT, sessionId);
        page.scene = effectiveScene(state, store.defaultScene());
        const completion = store.activeCompletion(SIMULATOR_ACCOUNT, sessionId);
        if (completion) page.completionAction = {
          id:completion.id,
          items:(completion.items ?? [completion]).map(item=>({title:item.title || '未命名对话',
            projectName:item.projectName ?? '', host:item.host ?? '', connectionId:item.connectionId})),
        };
        if (page.scene === 'mobile') page.menu = mobileMenuActions(state);
        if (completion || page.scene === 'mobile') page.menuPending = page.pending && store.simulatorMenuPending(sessionId);
      }
      return json(res, 200, page);
    }
    if (path === '/api/simulator/read') {
      only(req, res, 'POST');
      const {sessionId, messageIds} = await readBody(req);
      requireSessionId(sessionId);
      if (!Array.isArray(messageIds) || messageIds.length < 1 || messageIds.length > 100 ||
          messageIds.some(id => !Number.isSafeInteger(id) || id < 1)) {
        throw new HttpError(400, 'messageIds 需要包含 1 到 100 个正整数消息编号。');
      }
      await store.acknowledgeSimulatorReads(sessionId, [...new Set(messageIds)]);
      return json(res, 200, {acknowledged:true});
    }
    if (path === '/api/settings/scene') {
      only(req, res, 'GET', 'PUT');
      if (req.method === 'PUT') {
        const { scene } = await readBody(req);
        if (scene !== 'pc' && scene !== 'mobile') throw new HttpError(400, '场景请选择 PC 或手机。');
        store.saveDefaultScene(scene);
      }
      return json(res, 200, { scene:store.defaultScene() });
    }
    if (path === '/api/settings') {
      only(req, res, 'GET', 'PUT');
      if (req.method === 'PUT') {
        const body = await readBody(req);
        let settings;
        try { settings = parseSettings(body, store.settings()); } catch (error) { throw new HttpError(400, error.message); }
        store.saveSettings(settings);
        worker.schedule();
      }
      return json(res, 200, visibleSettings(store.settings(), callbackOrigin));
    }
    if (path === '/api/updates') {
      only(req, res, 'GET', 'POST');
      if (req.method === 'GET') return json(res, 200, await updater.status());
      const { action } = await readBody(req);
      if (!['check', 'install'].includes(action)) throw new HttpError(400, '无法识别更新操作。');
      return json(res, 200, action === 'check' ? await updater.check() : await updater.install());
    }
    if (path === '/api/connections') {
      only(req, res, 'GET');
      return json(res, 200, { connections: hosts(codex) });
    }
    if (path === '/api/overview') {
      only(req, res, 'GET');
      const id = new URL(req.url, 'http://localhost').searchParams.get('connection');
      const connections = hosts(codex,{includeAliases:id !== null});
      if (id !== null) {
        const selected = connections.find(h => h.id === id);
        if (!selected) throw new HttpError(404, '连接已移除，请刷新主机列表。');
        return json(res, 200, await hostOverview(codex, selected));
      }
      const results = await Promise.all(connections.map(host => hostOverview(codex, host)));
      return json(res, 200, { connected: results.some(h => h.connected),
        projectCount: results.reduce((total, h) => total + h.projectCount, 0),
        projects: results.flatMap(h => h.projects.map(p => ({...p, connectionId:h.id, connectionName:h.name}))),
        connections: results.map(({projects, ...status}) => status) });
    }
    if (path === '/api/thread-statuses') {
      only(req, res, 'POST');
      const { connectionId, threadIds } = await readBody(req);
      if (!Array.isArray(threadIds) || !threadIds.length || threadIds.length > 32 ||
          threadIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 256)) {
        throw new HttpError(400, '请选择 1 至 32 条对话。');
      }
      const host = hosts(codex,{includeAliases:true}).find(h => h.id === connectionId);
      if (!host) throw new HttpError(404, '连接已移除，请刷新工作台。');
      if (host.unavailableReason) throw new HttpError(503, host.unavailableReason);
      const ids = new Set(threadIds);
      try {
        const view = codex.forConnection ? codex.forConnection(host.id) : codex;
        const workspace = await loadWorkspace(view, { includeTurnStatus:false, includedThreadIds:[...ids] });
        const visible = workspace.flatMap(p => p.threads).filter(t => ids.has(t.id));
        const threads = view.lastTurnStatuses ? await view.lastTurnStatuses(visible) : visible;
        return json(res, 200, { threads: threads.map(threadSummary) });
      } catch { throw new HttpError(503, '暂时无法从这台主机读取最近一轮记录。'); }
    }
    if (path === '/settings' || path === '/settings/') {
      only(req, res, 'GET', 'HEAD');
      res.writeHead(302, { location: '/settings/robot' });
      return res.end();
    }
    if (path === '/settings/connections' || path === '/settings/connections/') {
      only(req, res, 'GET', 'HEAD');
      res.writeHead(302, { location: '/' });
      return res.end();
    }
    const file = files.get(path);
    if (!file) throw new HttpError(404, '页面不存在。');
    only(req, res, 'GET', 'HEAD');
    if (path === '/workbench' || path === '/workbench/') res.setHeader('referrer-policy', 'same-origin');
    const buffer = await readFile(new URL('../public/' + file[0], import.meta.url));
    const binary = file[1] === 'application/gzip';
    if (binary) res.setHeader('content-disposition', 'attachment; filename="example-backend.tgz"');
    res.writeHead(200, { 'content-type': binary ? file[1] : file[1] + '; charset=utf-8' });
    res.end(req.method === 'HEAD' ? undefined : buffer);
  });
}
