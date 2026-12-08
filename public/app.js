'use strict';

const main = document.getElementById('main');
const byId = id => document.getElementById(id);
const settingsPage = /^\/settings(?:\/|$)/.test(location.pathname);
const updatesPage = /^\/settings\/updates\/?$/.test(location.pathname);
const connectionsPage = /^\/settings\/connections\/?$/.test(location.pathname);
const chatPage = /^\/chat\/?$/.test(location.pathname);
const iconPaths = {
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  sliders: 'M3 6h4m5 0h9 M3 12h10m5 0h3 M3 18h2m5 0h11 M7 4h4v4H7z M13 10h4v4h-4z M5 16h4v4H5z',
  panel: 'M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1z M9 4v16',
  monitor: 'M4 4h16q1 0 1 1v11q0 1-1 1H4q-1 0-1-1V5q0-1 1-1z M12 17v3m-4 0h8',
  refresh: 'M4 10a8 8 0 0 1 13-5l3 3 M20 3v5h-5 M20 14a8 8 0 0 1-13 5l-3-3 M4 21v-5h5',
  folder: 'M3 6q0-1 1-1h6l2 3h8q1 0 1 1v9q0 1-1 1H4q-1 0-1-1z',
  chat: 'M5 4h14q2 0 2 2v10q0 2-2 2h-8l-6 4v-4q-2 0-2-2V6q0-2 2-2z M7 9h10m-10 4h7',
  pulse: 'M2 12h5l3-7 4 14 3-7h5',
  search: 'M17 17l5 5 M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0z',
  chevron: 'M5 9l7 7 7-7',
  arrow: 'M4 12h15m-6-6 6 6-6 6',
  key: 'M15 3a6 6 0 1 1-4 10l-6 6H2v-3l7-7a6 6 0 0 1 6-6z M16 7h.1',
  eye: 'M2 12q4-7 10-7t10 7q-4 7-10 7T2 12z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  eyeOff: 'M3 3l18 18 M8 6q7-4 14 6l-3 4 M5 8l-3 4q7 10 15 6',
  link: 'M10 14l4-4 M8 11l-3 3a4 4 0 0 0 6 6l3-3 M16 13l3-3a4 4 0 0 0-6-6l-3 3',
  copy: 'M8 8h12v13H8z M5 17H3V3h12v2',
  check: 'M4 12l5 5L21 5',
  save: 'M4 3h13l4 4v14H3V3z M7 3v6h10V3 M7 21v-7h10v7'
};

function paintIcons(scope = document) {
  for (const el of scope.querySelectorAll('[data-icon]')) {
    const path = iconPaths[el.dataset.icon];
    if (!path) continue;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 48;
    el.setAttribute('aria-hidden', 'true');
    el.replaceChildren(canvas);
    const c = canvas.getContext('2d');
    if (!c) continue;
    c.scale(2, 2);
    c.lineJoin = c.lineCap = 'round';
    c.strokeStyle = getComputedStyle(el).color;
    c.lineWidth = 1.65;
    c.stroke(new Path2D(path));
  }
}

function make(tag, className, value) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (value !== undefined) el.textContent = value;
  return el;
}

async function api(url, options = {}) {
  const response = await fetch(url, {cache: 'no-store', ...options});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(typeof data.error === 'string' ? data.error : '请求失败（HTTP ' + response.status + '）');
    error.status = response.status;
    throw error;
  }
  return data;
}

// Projected circuit traces and three connected devices, drawn in one coordinate system.
function drawChannel(canvas) {
  const bounds = canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(bounds.width * ratio);
  canvas.height = Math.round(bounds.height * ratio);
  const c = canvas.getContext('2d');
  if (!c) return;
  const scale = Math.min(bounds.width / 415, bounds.height / 161);
  c.scale(ratio, ratio);
  c.translate((bounds.width - 415 * scale) / 2, (bounds.height - 161 * scale) / 2);
  c.scale(scale, scale);
  c.lineCap = c.lineJoin = 'round';
  const poly = (points, fill, stroke, width = 1) => {
    c.beginPath();
    points.forEach(([x,y], i) => i ? c.lineTo(x,y) : c.moveTo(x,y));
    if (fill) { c.closePath(); c.fillStyle = fill; c.fill(); }
    if (stroke) { c.lineWidth = width; c.strokeStyle = stroke; c.stroke(); }
  };
  const circle = (x,y,r,color) => {
    c.beginPath(); c.arc(x,y,r,0,Math.PI*2); c.fillStyle=color; c.fill();
  };
  const tile = (x,y,w,h,depth,colors) => {
    const [top,right,bottom,left] = [[x,y-h],[x+w,y],[x,y+h],[x-w,y]];
    poly([left,bottom,[x,y+h+depth],[x-w,y+depth]],colors[1],colors[3]);
    poly([bottom,right,[x+w,y+depth],[x,y+h+depth]],colors[2],colors[3]);
    poly([top,right,bottom,left],colors[0],colors[3]);
  };
  for (let i = -7; i <= 10; i++) {
    const x = i*34;
    poly([[x,-12],[x+350,164]],null,'#86b49a13');
    poly([[x+320,-12],[x-30,164]],null,'#86b49a13');
  }
  const wire = [[48,98],[102,125],[140,106],[157,115],[203,92],[242,112],[263,101],[289,114],[359,79]];
  for (const dy of [-5,0,5]) {
    poly(wire.map(([x,y])=>[x,y+dy]),null,dy===0?'#b0d7a0':'#81a98a',1.1);
  }
  [[90,124],[106,119],[160,108],[262,106],[290,109],[321,103]].forEach(([x,y])=>circle(x,y,2,'#afd6a6'));
  const base = ['#345944','#274634','#203e30','#83a287'];
  const device = ['#a9d5a8','#679d79','#508266','#c1dfbb'];
  const server = ['#d0eac3','#78af87','#548569','#c4e1ba'];
  tile(71,89,39,19,7,base);
  tile(71,79,33,16,10,device);
  tile(204,89,60,29,7,base);
  for (const y of [74,64,54]) {
    tile(204,y,48,23,8,server);
    for (let j=0;j<3;j++) circle(169+j*4,y+11+j*1.8,1,'#d9efc9');
  }
  tile(344,76,43,21,7,base);
  tile(344,66,36,18,9,device);
  function glyph(x,y,render) {
    c.save(); c.transform(1,.48,-1,.48,x,y); render(); c.restore();
  }
  glyph(71,79,()=> {
    poly([[-10,-8],[10,-8],[10,6],[0,6],[-6,11],[-6,6],[-10,6]],'#315c42');
    poly([[-6,-3],[6,-3]],null,'#d1eaca',1.3); poly([[-6,1],[2,1]],null,'#d1eaca',1.3);
  });
  glyph(204,54,()=> {
    poly([[-17,-7],[-1,-7],[-1,2],[-17,2]],null,'#305c40',3);
    poly([[0,-1],[16,-1],[16,8],[0,8]],null,'#305c40',3);
  });
  glyph(344,66,()=> {
    poly([[-11,-7],[11,-7],[11,8],[-11,8]],'#315c42');
    poly([[-7,-3],[-3,0],[-7,3]],null,'#d1eaca',1.6); poly([[0,4],[6,4]],null,'#d1eaca',1.6);
  });
  c.font = '11px "Segoe UI", "Microsoft YaHei UI", sans-serif';
  c.textAlign = 'center'; c.fillStyle = '#c0d6bc';
  for (const [label,x,y] of [['办公软件',71,141],['Codex Proxy',204,143],['Codex',344,126]]) c.fillText(label,x,y);
}

function initPaint() {
  paintIcons();
  const canvas = document.querySelector('.art');
  if (canvas) {
    drawChannel(canvas);
    new ResizeObserver(() => drawChannel(canvas)).observe(canvas);
  }
}

function renderGuide() {
  return '<section class="card command-guide"><h2>在办公软件中使用</h2><dl class="command-list"><div><dt>00</dt><dd>主菜单</dd></div><div><dt>1</dt><dd>从主菜单进入查看模式</dd></div><div><dt>2</dt><dd>从主菜单进入交互模式</dd></div><div><dt>0</dt><dd>上一级</dd></div></dl></section>';
}

function renderSettings() {
  main.innerHTML = `<div class="page-head"><div><h1>机器人接入</h1><p>连接办公软件，让 Codex 在同一个聊天会话中接收消息并回复。</p></div></div>
    <div class="settings-grid">
      <form class="card card-pad" id="bot-form" autocomplete="off">
        <div class="card-heading"><span class="card-icon"><i data-icon="sliders"></i></span><div><h2>机器人配置</h2><p class="card-sub">填写办公软件提供的服务地址与应用凭据。</p></div></div>
        <div class="form-fields">
          <div class="field"><label for="bot-url">服务 URL</label><input id="bot-url" name="url" type="url" placeholder="https://office.example.com" required spellcheck="false" autocapitalize="off" disabled><small>代理会向此地址下的 /v1/messages 发送回复。</small></div>
          <div class="field"><label for="bot-app">APP ID</label><input id="bot-app" name="appId" placeholder="输入应用 ID" required spellcheck="false" autocapitalize="off" disabled></div>
          <div class="field"><label for="bot-token">Token</label><div class="secret"><input id="bot-token" name="token" type="password" placeholder="输入应用 Token" autocomplete="new-password" spellcheck="false" autocapitalize="off" aria-describedby="token-hint" disabled><button type="button" id="show-token" class="eye" aria-label="显示输入的 Token" aria-pressed="false" disabled><i data-icon="eye"></i></button></div><small id="token-hint">Token 用于验证代理向办公软件发送的消息。</small></div>
        </div>
        <div class="card-footer"><span id="save-message" class="form-feedback" role="status">正在读取配置…</span><button class="button primary" type="submit" id="save-btn" disabled><i data-icon="save"></i>保存配置</button></div>
      </form>
      <aside class="setting-aside" aria-label="回调配置">
        <div class="hero hero-small"><h2>消息链路</h2><canvas class="art" role="img" aria-label="办公软件通过 Codex Proxy 与 Codex 双向通信"></canvas></div>
        <section class="card card-pad callback-card"><div class="card-heading"><i data-icon="link"></i><h2><label for="callback-url">回调 URL</label></h2></div><p class="hint">将完整地址填入办公软件的消息回调设置，请求方式选择 POST。</p><textarea id="callback-url" class="callback-value" readonly rows="3" spellcheck="false" placeholder="正在读取回调地址…"></textarea><div class="copy-row"><button class="button" id="copy-btn" type="button" disabled><i data-icon="copy"></i>复制地址</button><span class="form-feedback" id="copy-message" role="status"></span></div></section>
      </aside>
    </div>` + renderGuide();
  initPaint();
  const url = byId('bot-url'), appId = byId('bot-app'), token = byId('bot-token');
  const save = byId('save-btn'), show = byId('show-token'), message = byId('save-message');
  const fields = [url,appId,token,show,save];
  let current = null;
  function status(value, error = false) {
    message.classList.toggle('error', error);
    message.textContent = value;
  }
  function updateTokenHint() {
    const normalized = value => value.trim().replace(/\/+$/, '');
    const changed = current && (normalized(url.value) !== normalized(current.url || '') || appId.value.trim() !== (current.appId || ''));
    token.required = !current?.hasToken || changed;
    token.placeholder = current?.hasToken && !changed ? '已保存 · 留空保留当前 Token' : '输入应用 Token';
    byId('token-hint').textContent = changed && current.hasToken
      ? '更换服务 URL 或 APP ID 时，请重新填写 Token。'
      : 'Token 仅用于发送消息，已保存的值不会回显。';
  }
  function applySettings(settings) {
    current = settings;
    url.value = settings.url || '';
    appId.value = settings.appId || '';
    token.value = '';
    token.type = 'password';
    show.setAttribute('aria-pressed','false');
    show.setAttribute('aria-label','显示输入的 Token');
    show.firstElementChild.dataset.icon = 'eye';
    paintIcons(show);
    updateTokenHint();
    byId('callback-url').value = settings.callbackUrl || '';
    byId('copy-btn').disabled = !settings.callbackUrl;
  }
  async function loadSettings() {
    status('正在读取配置…');
    try {
      applySettings(await api('/api/settings'));
      fields.forEach(el => { el.disabled = false; });
      status('');
    } catch (e) {
      status('无法读取设置：' + e.message + ' ', true);
      const retry = make('button','text-button','重新读取');
      retry.type='button'; retry.onclick=loadSettings; message.append(retry);
      byId('callback-url').placeholder = '等待读取回调地址';
    }
  }
  for (const input of [url,appId,token]) input.addEventListener('input', () => {
    input.setCustomValidity('');
    status('');
    updateTokenHint();
  });
  show.onclick = () => {
    const visible = token.type === 'password';
    token.type = visible ? 'text' : 'password';
    show.setAttribute('aria-pressed',String(visible));
    show.setAttribute('aria-label',visible ? '隐藏输入的 Token' : '显示输入的 Token');
    show.firstElementChild.dataset.icon = visible ? 'eyeOff' : 'eye';
    paintIcons(show);
  };
  byId('bot-form').onsubmit = async event => {
    event.preventDefault();
    if (!/^https?:\/\//i.test(url.value.trim())) { url.setCustomValidity('服务 URL 需要以 http:// 或 https:// 开头。'); url.reportValidity(); return; }
    if (!appId.value.trim()) { appId.setCustomValidity('请输入 APP ID。'); appId.reportValidity(); return; }
    if (token.required && !token.value.trim()) { token.setCustomValidity('请输入 Token。'); token.reportValidity(); return; }
    const body = {url:url.value.trim(), appId:appId.value.trim()};
    if (token.value) body.token = token.value;
    fields.forEach(el => { el.disabled = true; });
    status('正在保存…');
    try {
      const saved = await api('/api/settings', {method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      const callbackChanged = saved.callbackUrl !== current.callbackUrl;
      applySettings(saved);
      byId('copy-message').textContent = '';
      status(callbackChanged ? '已更换机器人，请将新的回调地址复制到办公软件。' : '机器人配置已保存。');
    } catch (e) { status('保存失败：' + e.message, true); }
    finally { fields.forEach(el => { el.disabled = false; }); }
  };
  byId('copy-btn').onclick = async () => {
    const field = byId('callback-url');
    try {
      if (!navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(field.value);
      byId('copy-message').textContent = '已复制到剪贴板。';
    } catch {
      field.focus(); field.select();
      let copied = false;
      try { copied = document.execCommand('copy'); } catch { /* The selected address remains available. */ }
      byId('copy-message').textContent = copied ? '已复制到剪贴板。' : '已选中地址，请手动复制。';
    }
  };
  loadSettings();
}

function threadState(thread) {
  return thread.status?.type ?? thread.status;
}

function statusInfo(thread) {
  const live = threadState(thread);
  if (live === 'active') return [thread.statusLabel || '进行中','busy'];
  if (live === 'idle') return [thread.statusLabel || '空闲',''];
  if (live === 'systemError') return [thread.statusLabel || '系统错误','bad'];
  // Older local services return just the instance state, without turn metadata.
  const label = thread.statusLabel || (live === 'notLoaded' ? '未加载' : '未接入');
  const tone = thread.lastTurnStatus === 'completed' ? 'ok' : thread.lastTurnStatus === 'failed' ? 'bad' : '';
  return [label,tone];
}

function displayTime(value) {
  if (value == null) return '';
  const date = new Date(typeof value === 'number' && value < 1e12 ? value*1000 : value);
  if (!Number.isFinite(date.getTime())) return '';
  const today = new Date();
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString('zh-CN', {hour:'2-digit',minute:'2-digit'})
    : date.toLocaleDateString('zh-CN', {year:date.getFullYear()!==today.getFullYear()?'numeric':undefined,month:'short',day:'numeric'});
}

function paintThreadStatus(status,thread,host) {
  const [label,style] = statusInfo(thread);
  status.className = 'tag ' + style;
  let hint = '';
  if (threadState(thread) === 'notLoaded') {
    if (host.legacy) hint = '此后台只提供加载状态。升级并重启服务后可查看最近一轮结果。';
    else if (host.result?.sharedRuntime === false) hint = '代理使用独立的 Codex 实例。刷新可读取最近记录，实时进展可在运行此对话的 Codex 窗口查看。';
    else hint = '此对话尚未在已连接的 Codex 实例中加载。可刷新读取最近一轮记录。';
  }
  status.title = thread.readStatusError || hint;
  status.replaceChildren(make('span','dot'),document.createTextNode(label));
}

function threadRow(thread,host) {
  const row = make('li');
  const status = make('span');
  paintThreadStatus(status,thread,host);
  row.append(make('span','thread-title',thread.title || '未命名对话'),status,make('span','thread-date',displayTime(thread.updatedAt)));
  return row;
}

function projectBlock(host, project, threads, open, watchRows) {
  const details = make('details','project');
  details.open = open;
  const summary = make('summary');
  const icon = make('span','card-icon');
  icon.innerHTML = '<i data-icon="folder"></i>';
  const title = make('span','project-title');
  title.append(make('strong','',project.name || project.path || '未命名项目'),make('small','',project.path || ''));
  const chevron = make('i','chevron');
  chevron.dataset.icon = 'chevron';
  summary.append(icon,title,make('span','count',project.threadsKnown === false ? '对话数未知' : threads.length+' 个对话'),chevron);
  const list = make('ul','thread-list');
  let shown = 0;
  function addRows() {
    list.lastElementChild?.matches('.more') && list.lastElementChild.remove();
    const end = Math.min(shown + 8,threads.length);
    const page = threads.slice(shown,end).map(thread => {
      const row = threadRow(thread,host);
      list.append(row);
      return { row, thread };
    });
    shown = end;
    watchRows(host,page);
    if (shown < threads.length) {
      const row = make('li','more'), more = make('button','text-button','查看更多对话（剩余 '+(threads.length-shown)+'）');
      more.type='button';
      more.onclick=addRows;
      row.append(more); list.append(row);
    }
    if (!threads.length) list.append(make('li','hint', project.threadsKnown === false ? '主机连接恢复后可读取对话。' : '此项目暂无对话。'));
  }
  addRows();
  details.append(summary,list);
  return details;
}

function renderOverview() {
  main.innerHTML = `<div class="page-head"><div><h1>工作台概览</h1><p>查看本机和远程主机上的 Codex 项目、对话与任务进展。</p></div><button id="refresh" class="button" type="button"><i data-icon="refresh"></i>刷新</button></div>
    <section class="hero hero-wide"><div class="hero-content"><span id="robot-status" class="hero-status"><i class="dot"></i><span>正在读取配置</span></span><h2>办公聊天通道</h2><p>在办公软件里选择项目、切换模型，继续你的 Codex 对话。</p><a class="hero-link" href="/settings/robot">配置机器人<i data-icon="arrow"></i></a></div><canvas class="art" role="img" aria-label="办公软件与 Codex 通过本地代理双向通信"></canvas></section>
    <div class="metrics">
      <div class="metric"><span class="metric-label">项目总数</span><strong id="projects-count" class="metric-value">—</strong><span class="metric-icon"><i data-icon="folder"></i></span></div>
      <div class="metric"><span class="metric-label">未归档对话</span><strong id="chats-count" class="metric-value">—</strong><span class="metric-icon chat"><i data-icon="chat"></i></span></div>
      <div class="metric" title="仅统计当前代理所连接的 Codex 实例中正在运行的对话"><span class="metric-label">本实例进行中</span><strong id="active-count" class="metric-value">—</strong><span class="metric-icon pulse"><i data-icon="pulse"></i></span></div>
    </div>
    <section aria-labelledby="project-heading"><div class="section-head"><h2 id="project-heading">项目与对话</h2><label class="search"><i data-icon="search"></i><input type="search" id="project-filter" aria-label="搜索项目或对话" placeholder="搜索项目或对话"></label></div><div class="card project-card" id="projects"></div><div id="overview-status" class="sr-only" role="status"></div></section>`;
  initPaint();
  const projectsBox = byId('projects'), filter = byId('project-filter'), refresh = byId('refresh');
  let hosts = [], problem = '';
  const expanded = new Map();
  const pages = new WeakMap();
  const statusRequests = new WeakMap();
  const pageObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const row = entry.target;
      if (!entry.isIntersecting || !row.isConnected || !row.closest('details')?.open) continue;
      const view = pages.get(row);
      if (!view) continue;
      for (const item of view.page) {
        pageObserver.unobserve(item.row);
        pages.delete(item.row);
      }
      readPageStatuses(view.host,view.page);
    }
  });

  async function readPageStatuses(host,page) {
    const needed = page.map(item => item.thread).filter(t =>
      threadState(t) === 'notLoaded' && !t.lastTurnStatus && !statusRequests.has(t));
    if (needed.length) {
      const request = api('/api/thread-statuses', { method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ connectionId:host.id, threadIds:needed.map(t=>t.id) }) })
        .then(data => {
          const updates = new Map(data.threads.map(t=>[t.id,t]));
          for (const thread of needed) Object.assign(thread,updates.get(thread.id));
          if (hosts.includes(host)) updateCounts();
        }).catch(() => {
          for (const thread of needed) thread.readStatusError = '暂时无法读取最近一轮。点击刷新可重试。';
        });
      for (const thread of needed) statusRequests.set(thread,request);
    }
    await Promise.all(page.map(({thread})=>statusRequests.get(thread)));
    for (const {row,thread} of page) if (row.isConnected) paintThreadStatus(row.querySelector('.tag'),thread,host);
  }

  function watchRows(host,page) {
    if (host.legacy || !page.some(({thread:t})=>threadState(t)==='notLoaded' && !t.lastTurnStatus)) return;
    for (const {row} of page) {
      pages.set(row,{host,page});
      pageObserver.observe(row);
    }
  }
  function empty(heading, subtitle, icon) {
    const box=make('div','empty'), symbol=make('i');
    symbol.dataset.icon=icon;
    box.append(symbol,make('strong','',heading),make('small','',subtitle));
    projectsBox.append(box);
  }
  function renderProjects() {
    const q = filter.value.trim().toLocaleLowerCase();
    pageObserver.disconnect();
    projectsBox.replaceChildren();
    if (problem) {
      empty('无法读取 Codex 对话',problem,'monitor');
    } else if (!hosts.length) {
      empty('正在读取主机列表…','','folder');
    } else {
      const results = document.createDocumentFragment();
      let count = 0;
      for (const host of hosts) {
        const section = make('section','overview-host');
        section.append(make('h3','host-heading',host.name));
        const data = host.result;
        const hostMatches = host.name.toLocaleLowerCase().includes(q);
        if (!data || data.error || !data.projects.length) {
          const note = !data ? '正在连接…' : data.error || '此主机暂无项目。';
          section.append(make('p','host-note',note));
        }
        let visible = 0;
        for (const project of data?.projects || []) {
          const projectMatches = hostMatches || [project.name,project.path].some(s => s && s.toLocaleLowerCase().includes(q));
          const matches = projectMatches ? project.threads : project.threads.filter(t => t.title?.toLocaleLowerCase().includes(q));
          if (!projectMatches && !matches.length) continue;
          const key = JSON.stringify([host.id,project.id]);
          const block = projectBlock(host,project,matches,Boolean(q) || (expanded.get(key) ?? count === 0),watchRows);
          block.ontoggle = () => { if (!q && block.isConnected) expanded.set(key,block.open); };
          section.append(block);
          visible++; count++;
        }
        if (visible || !q || hostMatches) results.append(section);
      }
      if (results.childElementCount) projectsBox.append(results);
      else if (q) empty('没有匹配的项目或对话','尝试其他项目名称、路径或对话标题。','search');
      else empty('还没有项目对话','在本地 Codex 中开始对话后，刷新即可在这里查看。','folder');
    }
    paintIcons(projectsBox);
  }
  function updateCounts() {
    const known = hosts.flatMap(h=>h.result ? [h.result] : []);
    const total = known.reduce((sum,h)=>sum+(h.projectCount ?? h.projects.length),0);
    const threads = known.flatMap(h=>h.projects.flatMap(p=>p.threads));
    const hasLive = known.some(h=>h.connected);
    byId('projects-count').textContent=total || hasLive ? String(total) : '—';
    byId('chats-count').textContent=hasLive ? String(threads.length) : '—';
    byId('active-count').textContent=hasLive ? String(threads.filter(t=>threadState(t)==='active').length) : '—';
    byId('overview-status').textContent='已连接 '+known.filter(h=>h.connected).length+' / '+hosts.length+' 台主机，已读取 '+threads.length+' 个未归档对话。';
  }
  async function loadRobotStatus() {
    const badge=byId('robot-status');
    try {
      const settings = await api('/api/settings');
      const configured=Boolean(settings.url && settings.appId && settings.hasToken);
      badge.classList.toggle('ok',configured);
      badge.lastElementChild.textContent=configured?'机器人已配置':'机器人待配置';
    } catch {
      badge.classList.remove('ok');
      badge.lastElementChild.textContent='配置状态未知';
    }
  }
  async function reload() {
    refresh.disabled=true;
    byId('overview-status').textContent='正在刷新工作台';
    const robot = loadRobotStatus();
    try {
      try {
        hosts = (await api('/api/connections')).connections;
      } catch (error) {
        if (error.status !== 404) throw error;
        hosts = [{ id:'local', name:'本机 Codex（旧版服务）', legacy:true, result:await api('/api/overview') }];
      }
      problem='';
      updateCounts();
      renderProjects();
      await Promise.all(hosts.filter(host => !host.result).map(async host => {
        try { host.result = await api('/api/overview?connection='+encodeURIComponent(host.id)); }
        catch (e) { host.result={connected:false,projectCount:0,projects:[],error:e.message}; }
        updateCounts();
        renderProjects();
      }));
    } catch (e) {
      problem=e.message;
      for (const id of ['projects-count','chats-count','active-count']) byId(id).textContent='—';
      byId('overview-status').textContent='无法读取对话：'+problem;
    }
    renderProjects();
    await robot;
    refresh.disabled=false;
  }
  filter.addEventListener('input',renderProjects);
  refresh.addEventListener('click',reload);
  renderProjects();
  reload();
}

function renderConnections() {
  main.innerHTML = `<div class="page-head"><div><h1>远程连接</h1><p>从这台电脑通过 SSH 访问 Linux 服务器上的 Codex 项目和对话。</p></div></div>
    <div class="settings-grid"><form id="ssh-form" class="card card-pad">
      <div class="card-heading"><span class="card-icon"><i data-icon="link"></i></span><h2>连接 Linux 主机</h2></div>
      <div class="form-fields">
        <div class="field"><label for="ssh-target">SSH 目标</label><input id="ssh-target" required placeholder="devbox 或 user@server" spellcheck="false" autocapitalize="off">
          <small>使用另一台电脑连接服务器时的 Linux 用户。请先在这台电脑的终端确认 SSH 可以免交互登录，远端已安装 Codex。</small></div>
        <div class="field"><label for="ssh-port">SSH 端口（可选）</label><input id="ssh-port" type="number" min="1" max="65535" placeholder="使用 OpenSSH 配置，通常为 22"></div>
        <div class="field"><label for="ssh-name">连接名称（可选）</label><input id="ssh-name" maxlength="120" placeholder="例如：开发服务器"></div>
        <div class="field"><label for="ssh-path">已有项目目录（可选）</label><input id="ssh-path" placeholder="/home/user/project" spellcheck="false" autocapitalize="off">
          <small>如果项目目录只登记在另一台电脑的 Codex 里，填写它在 Linux 上的绝对路径。留空会读取服务器已登记的项目。</small></div>
      </div><div class="card-footer"><span id="ssh-status" role="status" class="form-feedback"></span><button type="submit" class="button primary">保存并连接</button></div></form>
      <section class="card card-pad"><div class="card-heading"><h2>已登记的主机</h2></div><div id="ssh-hosts"></div></section></div>`;
  initPaint();
  const form = byId('ssh-form'), list = byId('ssh-hosts'), status = byId('ssh-status');
  const target = byId('ssh-target'), port = byId('ssh-port'), name = byId('ssh-name'), path = byId('ssh-path');
  const send = (url, method, body) => api(url, {method, headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  function feedback(message, error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
  }
  async function refresh() {
    const data = await api('/api/connections');
    list.replaceChildren();
    for (const host of data.connections) {
      const row = make('div','host-row'), info = make('div','host-info');
      info.append(make('strong','',host.name));
      if (host.target) info.append(make('small','hint',host.target+(host.port?' · 端口 '+host.port:'')));
      row.append(info);
      if (host.target) {
        const edit = make('button','text-button','选用'), remove = make('button','text-button','移除');
        edit.type = remove.type = 'button';
        edit.onclick = () => { target.value=host.target; port.value=host.port ?? ''; name.value=host.name; path.value=''; path.focus(); };
        remove.onclick = async () => {
          remove.disabled=true;
          try {
            await send('/api/connections','DELETE',{id:host.id});
            await refresh(); feedback('已移除此 SSH 连接。');
          } catch (error) { remove.disabled=false; feedback(error.message,true); }
        };
        row.append(edit,remove);
      }
      list.append(row);
    }
  }
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    const root = path.value.trim();
    if (root && !root.startsWith('/')) { feedback('请输入以 / 开头的 Linux 绝对路径。',true); path.focus(); return; }
    submit.disabled=true;
    let saved=false;
    feedback('正在保存 SSH 连接…');
    try {
      const host = await send('/api/connections','POST',{target:target.value.trim(),name:name.value.trim(),port:port.value ? port.valueAsNumber : null});
      saved=true; await refresh();
      feedback('已保存，正在读取远程主机…');
      if (root) {
        const project = await send('/api/connections/project','POST',{id:host.id,path:root});
        feedback('已连接并登记项目「'+project.name+'」。可在工作台或聊天菜单查看。');
      } else {
        const result = await api('/api/overview?connection='+encodeURIComponent(host.id));
        if (!result.connected) throw new Error(result.error);
        feedback('已连接，读到 '+result.projectCount+' 个项目。'+(result.projectCount?'':'可填写已有项目目录后再次保存。'));
      }
    } catch (error) { feedback((saved?'连接设置已保存。':'')+error.message,true); }
    finally { submit.disabled=false; }
  };
  refresh().catch(error=>feedback(error.message,true));
}

function renderUpdates() {
  main.innerHTML = `<div class="page-head"><div><h1>应用更新</h1></div></div>
    <section class="card card-pad update-card"><div class="card-heading"><span class="card-icon"><i data-icon="monitor"></i></span>
      <div><h2>Codex Proxy</h2><p class="card-sub" id="app-version">正在读取版本…</p></div></div>
      <p class="hint" id="update-message" role="status"></p>
      <div class="copy-row"><button type="button" class="button primary" id="update-action" disabled>检查更新</button>
        <a class="button" href="https://github.com/Kingdo777/codex-proxy/releases" target="_blank" rel="noopener noreferrer">版本记录 ↗</a></div></section>`;
  initPaint();
  const action = byId('update-action'), message = byId('update-message');
  const bridge = window.chrome?.webview;
  let next = 'check';
  function show(state) {
    byId('app-version').textContent = '当前版本 ' + state.currentVersion;
    const text = {
      idle: '检查和下载更新时会自动读取代理环境变量或 Windows 系统代理。',
      current: '已是最新版本。',
      checking: '正在检查 GitHub 上的最新版本…',
      available: '发现新版本 ' + state.latestVersion + '，可以下载更新。',
      installing: '正在下载并校验更新…',
      ready: '更新已准备好。重新打开桌面应用后将使用新版本。',
      disabled: '当前使用源码服务。安装 Windows 桌面版即可在应用内更新。',
      error: '检查或下载失败，请重试。',
    };
    message.textContent = state.message || text[state.status];
    next = state.status === 'available' ? 'install' : state.status === 'ready' ? 'restart' : 'check';
    action.textContent = next === 'restart' ? '重启应用' : next === 'install' ? '下载更新' : '检查更新';
    action.hidden = !state.enabled || (next === 'restart' && !bridge);
    action.disabled = ['installing', 'checking'].includes(state.status);
  }
  async function refresh(requested) {
    action.disabled = true;
    if (requested) message.textContent = requested === 'install' ? '正在下载并校验更新…' : '正在检查 GitHub 上的最新版本…';
    try {
      const state = await api('/api/updates', requested ? {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:requested})} : {});
      show(state);
      if (['installing', 'checking'].includes(state.status)) setTimeout(() => refresh(), 1200);
    } catch (e) {
      message.textContent = e.message;
      action.disabled = false;
    }
  }
  action.onclick = () => {
    if (next !== 'restart') return refresh(next);
    bridge.postMessage('codex-proxy:restart');
    message.textContent = '正在等待代理空闲并重启…';
  };
  refresh();
}

const pageName = updatesPage ? '应用更新' : connectionsPage ? '远程连接' : settingsPage ? '机器人接入' : chatPage ? '聊天模拟器' : '工作台概览';
byId(updatesPage ? 'updates-link' : connectionsPage ? 'connections-link' : settingsPage ? 'settings-link' : chatPage ? 'chat-link' : 'overview-link').setAttribute('aria-current','page');
byId('crumb-group').textContent = settingsPage ? '设置' : '工作空间';
byId('crumb-page').textContent = pageName;
document.title = pageName + ' · Codex Proxy';
if (updatesPage) renderUpdates(); else if (connectionsPage) renderConnections(); else if (settingsPage) renderSettings(); else if (chatPage) renderSimulator(); else renderOverview();
