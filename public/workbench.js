import { element, markdown } from './workbench-render.js';
import { selectedSkills, updateMentions, skillPicker, workbenchActions } from './workbench-tools.js';
import { backendManager } from './workbench-backends.js';

const states = {
  active:'进行中', idle:'空闲', error:'出错', unknown:'状态未确认',
  inProgress:'进行中', completed:'已完成', failed:'失败', interrupted:'已中断',
};
const refreshMs = {projects:30000, recent:15000, connecting:2000, threads:12000, content:6000, generating:1400};
const snapshotQueries=new Set(['projects','recent','threads','content','context','models','skills']);
const slowListInterval=5*60*1000, slowRequestGap=1500;
const newThreadSyncMs=10000;
const keyOf = scope => JSON.stringify([scope.connectionId,scope.projectId,scope.threadId]);
const recentKey = row => keyOf({...row,threadId:row.id});
function getSaved(key) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
}
function save(key,value) {
  try { if (value) sessionStorage.setItem(key,JSON.stringify(value)); else sessionStorage.removeItem(key); } catch { /* Private browsing still works in memory. */ }
}
function statusNode(status) {
  const tag = element('span','wb-status',states[status] || states.unknown);
  tag.dataset.status = status || 'unknown';
  return tag;
}
function displayTime(value) {
  if (!value) return '';
  const date = new Date(typeof value === 'number' && value < 1e12 ? value*1000 : value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(date);
}
function setText(el,text) { if (el.textContent!==text) el.textContent=text; }
function setProperty(el,key,value) { if (el[key]!==value) el[key]=value; }
function messageOf(error) {
  return error.name==='TimeoutError' ? '请求超时，请稍后重试。' : error.message || '请求失败，请重试。';
}
function definitivelyRejected(error) {
  return error.status>=400 && error.status<500 && ![408,429].includes(error.status) && error.code!=='outcome_unknown';
}

// Layout indexes the existing fields in UTF-16 units, avoiding a second copy
// of each message on the wire. Use the original fields if any span is invalid.
function orderedMessages(turn) {
  if (!Array.isArray(turn.layout) || !turn.layout.length) return;
  const fields={u:turn.userText ?? '',p:turn.progress ?? '',a:turn.assistantText ?? ''};
  const offsets={u:0,p:0,a:0}, messages=[];
  for (const span of turn.layout) {
    if (!Array.isArray(span) || span.length!==2) return;
    const [kind,length]=span;
    const field=kind==='q'?'p':kind; // Async Codex messages share the progress field.
    if (typeof field!=='string' || !Object.hasOwn(fields,field) || !Number.isSafeInteger(length) || length<1) return;
    const text=fields[field];
    let start=offsets[field];
    if (typeof text!=='string' || (start && !text.startsWith('\n\n',start))) return;
    if (start) start+=2;
    if (length>text.length-start) return;
    offsets[field]=start+length;
    messages.push([kind,text.slice(start,offsets[field])]);
  }
  if (Object.keys(fields).every(kind=>offsets[kind]===fields[kind].length)) return messages;
}

export function mountWorkbench(root) {
  const life = new AbortController();
  let disposed = false, savedRoute = null, backend = null, reloading = false, hasTreeState=false;
  let transportFault=null, readLifetime=new AbortController();
  let modeReady=false, slowQuery=false, nextListAt=0, slowListTask=null, branchTimer, openingBranch;
  let slowTail=Promise.resolve(), nextRequestAt=0;
  const snapshots=new Map();
  const directoryCache={projects:{},recent:{}};
  const storageKey = name => 'codex-proxy.workbench.v2/'+encodeURIComponent(backend)+'/'+name;
  const draftKey = selected => storageKey('draft/'+keyOf(selected));
  function reloadBackend() {
    if (disposed || reloading) return;
    reloading=true; root.inert=true; window.location.reload();
  }
  function pauseTransport(error) {
    transportFault=error;
    const message='后端插件未收到有效回复，自动刷新已暂停。请确认接收端版本支持工作台消息，并检查机器人回调是否正常转发，然后点击「'+(slowQuery?'刷新列表':'刷新')+'」。';
    note('transport',message,true);
    if (!projectsVersion) note('tree','');
    if (recentPending) note('recent','');
    if (current && !current.loaded) note('content','');
    stopAll();
    readLifetime.abort();
    readLifetime=new AbortController();
    if (current) clearTimeout(current.readTimer);
    updateThreadButton();
  }
  function post(action,payload,signal,{reconnect=false,cache}={}) {
    if (!modeReady) return Promise.reject(new Error('请先读取后端设置。'));
    if (!slowQuery) return request(action,payload,signal,reconnect,cache);
    // Don't build up HTTP requests (or start their timeout) behind a slow
    // plugin. A change of selection cancels a queued read before it is sent.
    const task=slowTail.then(async()=>{
      signal.throwIfAborted();
      const wait=nextRequestAt-Date.now();
      if (wait>0) await new Promise(resolve=>setTimeout(resolve,wait));
      signal.throwIfAborted();
      life.signal.throwIfAborted();
      nextRequestAt=Date.now()+slowRequestGap;
      // A queued receipt can still be cancelled on navigation. Once sent,
      // keep its reply so revisiting the cached turn won't send it again.
      return request(action,payload,action==='read'?life.signal:signal,reconnect,cache);
    });
    slowTail=task.catch(()=>{});
    return task;
  }
  async function request(action,payload,signal,reconnect,cache) {
    const reading=!Object.hasOwn(payload,'requestId');
    if (reading && transportFault && !reconnect) throw transportFault;
    const lifetime=readLifetime;
    // Snapshot negotiation can retry once with a fresh baseline at the peer.
    const timeout=snapshotQueries.has(action)?(slowQuery?185000:55000):(slowQuery?100000:30000);
    const requestSignal=AbortSignal.any([signal,AbortSignal.timeout(timeout),...(reading?[lifetime.signal]:[])]);
    const headers={'Content-Type':'application/json','X-Workbench-Slow-Query':slowQuery?'1':'0'};
    if (backend) headers['X-Workbench-Backend']=backend;
    const previous=cache?.snapshot;
    if (previous?.revision) headers['X-Workbench-Revision']=previous.revision;
    const response=await fetch('/api/workbench/'+action,{method:'POST',cache:'no-store',headers,
      body:JSON.stringify(payload),signal:requestSignal});
    if (response.status===412 && !requestSignal.aborted) reloadBackend();
    let data=response.status===204 ? null : await response.json().catch(()=>null);
    if (disposed || reloading || requestSignal.aborted) throw new DOMException('页面已更新','AbortError');
    const responseBackend=response.headers.get('X-Workbench-Backend');
    if (backend && responseBackend && backend!==responseBackend) {
      reloadBackend(); throw new DOMException('工作台后端已切换','AbortError');
    }
    const header=response.headers.get('X-Workbench-Revision');
    const revision=/^[A-Za-z0-9_-]{16}$/.test(header || '')?header:null;
    if (response.status===204) {
      if (previous?.revision && previous.revision===revision) return previous.data;
      if (cache) delete cache.snapshot;
      throw new Error('工作台版本标识不一致，请刷新以重新读取数据。');
    }
    if (!response.ok || !data) {
      const error=new Error(typeof data?.error==='string'?data.error:'无法读取服务响应（HTTP '+response.status+'）');
      error.status=response.status; error.code=data?.code;
      if (lifetime===readLifetime && error.code==='transport_unavailable') pauseTransport(error);
      throw error;
    }
    if (cache) {
      // Older servers send a full JSON body each time. Keep stable object
      // identity so both versions can share the same rendering path.
      if (previous && (revision ? previous.revision===revision : action==='content' && JSON.stringify(previous.data)===JSON.stringify(data))) data=previous.data;
      cache.snapshot={revision,data};
    }
    return data;
  }
  let hosts=[], appliedHosts, catalogHostIds, current=null, projectsVersion='', catalogError=false, manual=false, intent=0;
  let recentRows=[], recentPending=false, recentUnsupported=false, recentSettled=false;
  const unavailableRecent=new Map();
  const hostOpen=new Map(), projectOpen=new Set(), branches=new Map();
  const labels=new Map();
  const filteredHosts=new Map(), filteredProjects=new Map();
  const requests=new Map(), timers=new Map(), drafts=new Map(), creations=new Map();
  root.classList.add('wb-root');
  document.body.classList.add('wb-page');
  root.innerHTML='<header class="wb-head"><div class="wb-identity"><h1>对话工作台</h1><span class="wb-backend-label" id="wb-backend-label" hidden></span></div><div class="wb-head-tools"><button type="button" class="button" id="wb-backends" aria-haspopup="dialog">管理后端</button><button type="button" class="button wb-refresh" id="wb-refresh"><span aria-hidden="true">↻</span>刷新</button></div></header>'+
    '<div class="wb-note" id="wb-transport-note" role="status"></div>'+
    '<div class="wb-layout" data-step="tree"><nav class="wb-pane wb-tree" aria-label="对话导航"><div class="wb-pane-head"><h2 id="wb-tree-heading">主机与项目</h2></div>'+
    '<div class="wb-tree-tools"><button type="button" id="wb-new-project">创建项目</button><button type="button" id="wb-add-connection">添加远程连接</button></div><input class="wb-search" id="wb-tree-filter" type="search" aria-label="搜索主机、项目或已加载的对话" placeholder="搜索主机、项目或对话"><div class="wb-note" id="wb-tree-note" role="status"></div>'+
    '<div class="wb-list" id="wb-tree-list"><details id="wb-recent" class="wb-host" open><summary class="wb-host-row"><span class="wb-chevron" aria-hidden="true"></span><strong class="wb-host-name">最近对话</strong></summary><div class="wb-host-children"><div id="wb-recent-list" aria-label="跨主机最近对话"></div><p class="wb-note" id="wb-recent-note" role="status"></p></div></details></div></nav>'+
    '<section class="wb-pane wb-chat" aria-label="对话正文"><p id="wb-chat-empty" class="wb-chat-empty">选择一条对话，查看进展与聊天记录。</p><div class="wb-chat-head" hidden><button type="button" class="wb-back" id="wb-back-tree">‹ 主机与项目</button><div class="wb-chat-subject"><h2 id="wb-chat-title">对话</h2><span id="wb-chat-status"></span></div><p id="wb-chat-location" class="wb-location"></p><div class="wb-chat-tools"><button id="wb-update-thread" type="button" hidden>更新对话</button><button id="wb-rename" type="button">重命名</button><button id="wb-fork" type="button" aria-haspopup="dialog" title="分叉对话">分叉</button><button id="wb-model" type="button">切换模型</button><button id="wb-context" type="button">上下文</button><span id="wb-updated-at" class="wb-location"></span></div></div>'+
    '<div class="wb-note" id="wb-content-note" role="status"></div><div class="wb-transcript" id="wb-transcript" role="region" aria-label="聊天记录" tabindex="0" hidden></div>'+
    '<form class="wb-compose" id="wb-compose" hidden><div class="wb-send-note" role="status" id="wb-send-note"></div><button class="wb-resolve" id="wb-resolve-send" type="button" hidden>已核对，结束本次请求</button><label class="wb-label" for="wb-input">消息</label><div class="wb-input-wrap"><textarea id="wb-input" rows="2" placeholder="继续这条对话…" aria-label="消息" aria-autocomplete="list" aria-controls="wb-skills" aria-expanded="false"></textarea><div class="wb-skills" id="wb-skills" role="listbox" aria-label="可用技能" hidden></div></div>'+
    '<div class="wb-compose-actions"><small>输入 $ 选技能 · Enter 发送</small><button class="button wb-stop" type="button" id="wb-stop" hidden>停止生成</button><button class="button primary" type="submit" id="wb-send">发送</button></div></form></section></div>';
  const find=selector=>root.querySelector(selector);
  const layout=find('.wb-layout'), tree=find('.wb-tree'), list=find('#wb-tree-list'), filter=find('#wb-tree-filter');
  const recentPanel=find('#wb-recent'), recentList=find('#wb-recent-list');
  const log=find('#wb-transcript'), input=find('#wb-input'), sendButton=find('#wb-send'), refreshButton=find('#wb-refresh');
  const updateButton=find('#wb-update-thread'), updatedAt=find('#wb-updated-at');
  const stopButton=find('#wb-stop'), forkButton=find('#wb-fork');
  const picker=skillPicker({input,popup:find('#wb-skills'),current:()=>current,post,signal:life.signal,commit:acceptInput});
  const actions=workbenchActions({root,post,signal:life.signal,manualQueries:()=>slowQuery,current:()=>current,hosts:()=>hosts,hostLabel,storageKey,getSaved,save,
    onProject(id,item){
      if (!item?.id || !hosts.some(host=>host.id===id)) return;
      hostOpen.set(id,true); projectOpen.add(keyFor(id,item.id)); saveTree();filter.value='';filteredHosts.clear();filteredProjects.clear();
      updateHosts({hosts:hosts.map(h=>h.id!==id?h:{...h,projects:[item,...(h.projects || []).filter(p=>p.id!==item.id)]})});
      forceCatalog();
    },
    onHost(host){
      if (!host?.id) return;
      catalogHostIds?.add(host.id);
      hostOpen.set(host.id,true);saveTree();filter.value='';filteredHosts.clear();filteredProjects.clear();
      updateHosts({hosts:[...hosts.filter(h=>h.id!==host.id),{...host,projects:hosts.find(h=>h.id===host.id)?.projects || [],pending:true}]});
      forceCatalog();
    },
    onFork(source,thread,open){
      const branch=branchFor(source.scope);
      if (!branch || disposed) return;
      const row={...thread,...branch.scope,connectionName:branch.host.name,projectName:branch.item.name};
      recentRows=[row,...recentRows.filter(item=>recentKey(item)!==recentKey(row))].slice(0,15);
      drawRecent();
      registerThread(branch,thread,open && current===source,true);
    },
    onRename(v,thread){
      if(thread?.id!==v.id) return;
      if (slowQuery) {
        const cached=snapshots.get(keyOf(v.scope));
        if (cached) cached.data={...cached.data,thread:{...cached.data.thread,title:thread.title}};
        const key=keyOf(v.scope);
        if (recentRows.some(row=>recentKey(row)===key)) {
          recentRows=recentRows.map(row=>recentKey(row)===key?{...row,title:thread.title}:row);
          drawRecent();
        }
      }
      const branch=branchFor(v.scope);
      if (branch) {
        branch.threads=branch.threads.map(t=>t.id===v.id?{...t,...thread}:t);branch.version='';
        const recent=branch.recent.get(v.id);if(recent) recent.thread={...recent.thread,...thread};
      }
      if (current && keyOf(current.scope)===keyOf(v.scope)) {
        current.summary={...current.summary,...thread};setText(find('#wb-chat-title'),thread.title);
        if (!slowQuery) { stopLayer('content');refresh('content'); }
      }
      displayTree();
      forceRecent();
    }
  });
  backendManager({root,button:find('#wb-backends'),signal:life.signal,reload:reloadBackend});
  function forceCatalog() {if (!slowQuery) {stopLayer('projects');refresh('projects',null,{forceCatalog:true});}}
  function forceRecent() {if (!slowQuery) {stopLayer('recent');refresh('recent',null,{forceCatalog:true});}}

  function note(id,text,bad=false) {
    const target=find('#wb-'+id+'-note');
    setText(target,text); target.classList.toggle('wb-error',bad);
  }
  function isLocal(host) {
    if (host.kind==='endpoint') return host.locationName==='本地' || /^本机(?:\s|·|$)/.test(host.name || '');
    return host.kind==='local' || (!host.kind && host.id==='local');
  }
  function baseLabel(host) {
    if (isLocal(host)) return '本地';
    const name=String(host.locationName || host.name || host.id).replace(/^(?:(?:远程|WSL|SSH)\s*[·・]\s*)+/i,'');
    return '远程 · '+name;
  }
  function hostLabel(host) { return labels.get(host.id) || baseLabel(host); }
  function labelHosts(hosts) {
    labels.clear();
    const groups=Map.groupBy(hosts,baseLabel);
    for (const [name,group] of groups) {
      if (group.length<2 || name==='本地') continue;
      const parallels=Map.groupBy(group,host=>({wsl:'WSL',ssh:'SSH',endpoint:'服务端'}[host.kind] || '连接'));
      for (const [kind,items] of parallels) {
        items.sort((a,b)=>a.id.localeCompare(b.id)).forEach((host,i)=>{
          labels.set(host.id,name+'（'+kind+(items.length>1?' '+(i+1):'')+'）');
        });
      }
    }
  }
  function isHostOpen(host) { return hostOpen.get(host.id) ?? isLocal(host); }
  function saveTree() { hasTreeState=true; save(storageKey('tree'),{hosts:[...hostOpen],projects:[...projectOpen]}); }
  function saveSelection() {
    save(storageKey('selection'),current && {...current.scope,pane:layout.dataset.step,
      ...(slowQuery && {title:current.summary.title}),
      ...(current.syncUntil>Date.now() && {syncUntil:current.syncUntil,title:current.summary.title})});
  }
  function showPane(step) {
    layout.dataset.step=step;
    find('#wb-chat-empty').hidden=Boolean(current);
    for (const target of [find('.wb-chat-head'),log,find('#wb-compose')]) target.hidden=!current;
    saveSelection();
  }
  function keyFor(hostId,projectId) { return keyOf({connectionId:hostId,projectId}); }
  function branchFor(scope) { return branches.get(keyFor(scope.connectionId,scope.projectId)); }
  function branchKey(button,id) { return branches.get(keyFor(button.dataset.connectionId,id)); }
  function currentBranch(branch) {
    return current?.scope.connectionId===branch.scope.connectionId && current.scope.projectId===branch.scope.projectId;
  }
  function matchingRecent(query) {
    if (!query) return recentRows;
    return recentRows.filter(row=>{
      const host=hosts.find(h=>h.id===row.connectionId);
      return [row.title || '未命名对话',host && hostLabel(host),row.connectionName,row.projectName].join(' ').toLowerCase().includes(query);
    });
  }
  function drawRecent() {
    const fragment=document.createDocumentFragment(), query=filter.value.trim().toLowerCase(), rows=matchingRecent(query);
    recentPanel.hidden=Boolean(query && !rows.length);
    const focused=recentList.contains(document.activeElement) ? document.activeElement.dataset.wbRecent : null;
    for (const row of rows) {
      const branch=branchFor(row), host=hosts.find(h=>h.id===row.connectionId);
      const button=element('button','wb-recent-row');
      button.type='button';button.dataset.wbRecent=recentKey(row);
      if(current && keyOf(current.scope)===button.dataset.wbRecent) button.setAttribute('aria-current','page');
      button.append(element('strong','',row.title || '未命名对话'),
        element('small','',[(host?hostLabel(host):row.connectionName || row.connectionId),branch?.item.name || row.projectName || row.projectId].join(' / ')));
      fragment.append(button);
    }
    recentList.replaceChildren(fragment);
    if(focused) [...recentList.children].find(b=>b.dataset.wbRecent===focused)?.focus({preventScroll:true});
  }
  function recentBranch(row) {
    let branch=branchFor(row);
    if(!branch) {
      const key=keyFor(row.connectionId,row.projectId);
      const host=hosts.find(h=>h.id===row.connectionId) || {id:row.connectionId,name:row.connectionName};
      branch={key,scope:{connectionId:row.connectionId,projectId:row.projectId},host,item:{id:row.projectId,name:row.projectName},
        recentOnly:true,threads:[],recent:new Map()};
      branches.set(key,branch);
    }
    return branch;
  }
  function bind(button,field,id,branch) {
    button.type='button'; button.dataset[field]=id;
    if (branch) {button.dataset.connectionId=branch.scope.connectionId; button.dataset.projectId=branch.scope.projectId;}
    return button;
  }
  function chevron() { const icon=element('span','wb-chevron'); icon.setAttribute('aria-hidden','true'); return icon; }
  function creationFor(branch) {
    if (!creations.has(branch.key)) {
      const saved=getSaved(storageKey('create/'+branch.key));
      if (saved?.id || typeof saved==='string') creations.set(branch.key,typeof saved==='string'?{id:saved}:saved);
    }
    return creations.get(branch.key);
  }
  function threadRow(branch,thread) {
    const b=bind(element('button','wb-thread-row'),'wbThread',thread.id,branch);
    if (currentBranch(branch) && current.id===thread.id) b.setAttribute('aria-current','page');
    b.append(element('strong','',thread.title || '未命名对话'));
    const meta=element('span','wb-thread-meta'); meta.append(statusNode(thread.status));
    if (thread.updatedAt) meta.append(element('time','',displayTime(thread.updatedAt)));
    b.append(meta); return b;
  }
  function projectRow(branch,rows,open) {
    const {item}=branch, name=item.name || item.id;
    const group=element('div','wb-project'), line=element('div','wb-project-line');
    const b=bind(element('button','wb-project-row'),'wbProject',item.id,branch);
    b.setAttribute('aria-expanded',String(open));
    if (item.path) b.title=item.path;
    b.append(chevron(),element('strong','wb-item-text',name));
    if (Number.isSafeInteger(item.threadCount)) b.append(element('span','wb-count',String(item.threadCount)));
    line.append(b); group.append(line);
    if (!open) return group;
    const creation=creationFor(branch);
    if (item.canCreateThread) {
      const add=bind(element('button','wb-new',creation?.pending?'创建中…':'新对话'),'wbCreate',item.id,branch);
      add.disabled=Boolean(creation?.pending || branch.host.pending || branch.host.error);
      add.setAttribute('aria-label','在'+name+'中新建对话'); line.append(add);
    }
    const children=element('div','wb-project-children');
    if (slowQuery) {
      const update=bind(element('button','wb-update-list'),'wbUpdateList',item.id,branch);
      branch.updateButton=update;
      updateBranchButton(branch);
      update.setAttribute('aria-label','更新'+name+'的对话列表');
      children.append(update);
    }
    if (creation?.error) children.append(element('p','wb-create-note wb-note wb-error',creation.error));
    if (creation?.unknown && !creation.pending) children.append(bind(element('button','wb-resolve','已核对，结束本次请求'),'wbResolveCreate',item.id,branch));
    if (branch.error) children.append(element('p','wb-note wb-error',branch.error));
    for (const thread of rows) children.append(threadRow(branch,thread));
    if (!rows.length && !branch.error && (branch.loaded || !slowQuery)) children.append(element('p','wb-hint',branch.loaded?'暂无对话。':transportFault?'尚未读取对话。':'正在读取对话…'));
    branch.rendered=true;
    group.append(children); return group;
  }
  function displayTree() {
    const query=filter.value.trim().toLowerCase(), fragment=document.createDocumentFragment();
    for (const branch of branches.values()) {branch.rendered=false;branch.updateButton=null;}
    for (const host of hosts) {
      const title=hostLabel(host), matches=[title,host.name].join(' ').toLowerCase().includes(query);
      const rows=[];
      for (const item of host.projects || []) {
        const branch=branches.get(keyFor(host.id,item.id));
        const matchProject=matches || [item.name,item.path].join(' ').toLowerCase().includes(query);
        const matchedThreads=query ? branch.threads.filter(t=>(t.title || '未命名对话').toLowerCase().includes(query)) : [];
        if (!matchProject && !matchedThreads.length) continue;
        const open=filteredProjects.get(branch.key) ?? (projectOpen.has(branch.key) || matchedThreads.length>0);
        rows.push({branch,threads:matchProject?branch.threads:matchedThreads,open});
      }
      if (!matches && !rows.length) continue;
      const open=filteredHosts.get(host.id) ?? (isHostOpen(host) || (!matches && rows.length>0));
      const section=element('div','wb-host');
      const b=bind(element('button','wb-host-row'),'wbHost',host.id);
      b.setAttribute('aria-expanded',String(open)); b.append(chevron(),element('strong','wb-host-name',title));
      section.append(b);
      if (open) {
        const children=element('div','wb-host-children');
        if (host.error || host.pending) children.append(element('p','wb-host-note',host.error || (slowQuery?'正在连接，稍后可刷新列表。':'正在连接…')));
        if (!rows.length && !host.error && !host.pending) children.append(element('p','wb-hint','暂无项目。'));
        for (const row of rows) children.append(projectRow(row.branch,row.threads,row.open));
        section.append(children);
      }
      fragment.append(section);
    }
    if (!fragment.childNodes.length && (!query || !matchingRecent(query).length)) fragment.append(element('p','wb-hint',query?'没有匹配的主机、项目或已加载的对话。':'暂无可用主机。'));
    const focus=list.contains(document.activeElement) && !recentPanel.contains(document.activeElement)?JSON.stringify(document.activeElement.dataset):null, top=list.scrollTop;
    while (recentPanel.nextSibling) recentPanel.nextSibling.remove();
    list.append(fragment); list.scrollTop=top;
    if (focus) [...list.querySelectorAll('button')].find(b=>JSON.stringify(b.dataset)===focus)?.focus({preventScroll:true});
    syncLists();
  }
  function syncLists() {
    const visible=!document.hidden && !disposed && tree.getClientRects().length>0;
    for (const branch of branches.values()) {
      if (!visible || !branch.rendered || branch.host.error || branch.host.pending) stopLayer(branch.key);
      else if (!slowQuery && !requests.has(branch.key) && !timers.has(branch.key)) refresh('threads',branch);
    }
  }
  function updateComposer(v) {
    if (v!==current) return;
    const draft=v.draft;
    // A send acknowledgement can be the only live evidence until the next
    // manual update. Never infer a turn identity from a list's status alone.
    v.steerId=draft.startedId || v.activeTurnId;
    const running=v.status==='active' || Boolean(v.steerId);
    const status=find('#wb-chat-status'), state=running?'active':v.status;
    if (status.firstElementChild?.dataset.status!==state) status.replaceChildren(statusNode(state));
    const stop=draft.interrupt?.turnId===v.steerId ? draft.interrupt : null;
    const stopping=Boolean(stop?.pending || stop?.accepted);
    const pending=Boolean(draft.sending);
    const retry=matchesRetry(draft);
    const unassigned=['standalone','history'].includes(v.scope.projectId);
    setProperty(forkButton,'disabled',running || pending || unassigned);
    setProperty(forkButton,'title',unassigned?'只能分叉项目中的对话':running || pending?'等本轮结束后再分叉':'分叉对话');
    setProperty(stopButton,'hidden',!v.steerId);
    setProperty(stopButton,'disabled',pending || stopping || !v.steerId);
    setText(stopButton,stop?.pending?'停止中…':stop?.accepted?'等待确认':'停止生成');
    const uncertain=draft.unknown && retry;
    setProperty(sendButton,'disabled',!v.loaded || !input.value.trim() || pending || stopping || uncertain || (running && !v.steerId && !retry));
    setText(sendButton,pending?'发送中…':uncertain?'待核对':retry?'重试发送':running?'追加提示':'发送');
    setProperty(input,'placeholder',running?'向正在进行的这一轮追加提示…':'继续这条对话…');
    const stopNote=stop?.pending?'正在提交停止请求…':stop?.accepted?
      (slowQuery?'已提交停止请求，点「更新对话」确认结果。':'已提交停止请求，等待 Codex 确认。'):stop?.error;
    const uncertainNote=uncertain && ('未收到发送确认。请先'+(slowQuery?'点「更新对话」':'刷新对话')+'核对消息，避免重复发送。核对后可结束本次请求，草稿会保留。');
    note('send',stopNote || uncertainNote || draft.error || (running && !v.steerId && !slowQuery?'正在读取当前轮次…':draft.notice) || '',Boolean(stop?.error || (!stopNote && (uncertain || draft.error))));
    setProperty(find('#wb-resolve-send'),'hidden',!draft.unknown || !draft.retry || pending);
  }
  function stopLayer(layer) {
    clearTimeout(timers.get(layer)); timers.delete(layer);
    const running=requests.get(layer);
    requests.delete(layer); running?.controller.abort();
    if (layer==='content') updateThreadButton();
    if (running && slowQuery) updateBranchButton(branches.get(layer));
  }
  function updateBranchButton(branch) {
    const button=branch?.updateButton;
    if (!button) return;
    const busy=requests.has(branch.key);
    setProperty(button,'disabled',Boolean(busy || branch.host.pending || branch.host.error || transportFault));
    setText(button,busy?'读取中…':'更新列表');
  }
  function updateThreadButton() {
    if (!slowQuery) return;
    const busy=requests.has('content');
    setProperty(updateButton,'disabled',Boolean(busy || transportFault || current?.olderController || current?.draft.sending || current?.draft.interrupt?.pending));
    setText(updateButton,busy?'更新中…':'更新对话');
    setText(updatedAt,current?.fetchedAt?'上次更新 '+displayTime(current.fetchedAt):'');
  }
  function closeThread() {
    picker.clear();actions.threadChanged();
    stopLayer('content');
    current?.olderController?.abort();
    if (current) { current.observer.disconnect(); clearTimeout(current.readTimer); current.readsController.abort(); }
    current=null; log.replaceChildren(); input.value=''; note('content',''); note('send','');updateThreadButton();
    for (const b of recentList.querySelectorAll('[aria-current]')) b.removeAttribute('aria-current');
  }
  function removedThread(message) {
    closeThread(); showPane('tree'); displayTree(); note('tree',message,true);
    setText(find('#wb-chat-title'),'');setText(find('#wb-chat-location'),'');
    filter.focus({preventScroll:true});
  }
  function chooseThread(branch,thread,step='content',syncUntil=0) {
    const selected={...branch.scope,threadId:thread.id}, key=keyOf(selected);
    syncUntil=Math.max(syncUntil,branch.recent.get(thread.id)?.until || 0);
    if (syncUntil>Date.now()) branch.recent.set(thread.id,{thread,until:syncUntil});
    savedRoute=null; intent++;
    if (current && keyOf(current.scope)===key) {
      showPane(step); updateVisibility(); return;
    }
    closeThread();
    if (!drafts.has(key)) {
      const saved=getSaved(draftKey(selected));
      drafts.set(key,{text:typeof saved?.text==='string'?saved.text:'', mentions:Array.isArray(saved?.mentions)?saved.mentions:[], retry:saved?.retry || null,
        unknown:Boolean(saved?.unknown),error:saved?.unknown?'上次发送结果待确认，请先核对对话。':''});
    }
    const cached=snapshots.get(key);
    current={id:thread.id,scope:selected,summary:thread,syncUntil,draft:drafts.get(key),status:thread.status,loaded:false,
      order:[],rounds:new Map(),nodes:new Map(),gaps:new Set(),visible:new Set(),acknowledged:cached?.acknowledged ?? new Set(),
      responseCache:cached?.cache ?? {},readsController:new AbortController()};
    observeResults(current); showPane(step); displayTree();drawRecent();
    setText(find('#wb-chat-title'),thread.title || '未命名对话');
    setText(find('#wb-chat-location'),hostLabel(branch.host)+' / '+(branch.item.name || branch.item.id));
    input.value=current.draft.text;
    if (slowQuery) {
      if (cached) {
        current.fetchedAt=cached.at;
        applyContent(current,cached.data,true);
      } else if (current.draft.createdHere) {
        current.loaded=true;
        note('content',current.draft.forked?'已分叉，可直接续聊。点「更新对话」查看历史。':'新对话可直接发送，点「更新对话」查看回复。');
      } else note('content','点「更新对话」读取正文，切换对话不会自动查询。');
      updateComposer(current);updateThreadButton();
    } else {
      updateComposer(current);note('content',transportFault?'':'正在读取对话正文…');refresh('content');
    }
  }

  function observeResults(v) {
    v.observer=new IntersectionObserver(entries=>{
      if (v!==current) return;
      for (const {target,isIntersecting} of entries) {
        if (isIntersecting && target.isConnected) v.visible.add(target); else v.visible.delete(target);
      }
      queueRead(v);
    },{root:log});
  }
  function readable(v) { return !disposed && !transportFault && !v.showingSnapshot && v===current && !document.hidden && document.hasFocus(); }
  function queueRead(v,delay=400) {
    clearTimeout(v.readTimer);
    if (!readable(v) || v.reading || !v.visible.size) return;
    // Give the visible newest reply priority. A screen full of short older
    // answers must not produce a burst of receipts on a rate-limited relay.
    if (slowQuery) delay=Math.max(delay,1500,(v.nextReceiptAt || 0)-Date.now());
    v.readTimer=setTimeout(()=>acknowledge(v),delay);
  }
  async function acknowledge(v) {
    if (!readable(v) || v.reading) return;
    const area=log.getBoundingClientRect();
    const visible=[...v.visible];
    if (slowQuery) visible.sort((a,b)=>v.order.indexOf(b.dataset.turnId)-v.order.indexOf(a.dataset.turnId));
    const target=visible.find(el=>{
      if (!el.isConnected || v.acknowledged.has(el.dataset.turnId)) return false;
      const box=el.getBoundingClientRect();
      return box.height>0 && Math.min(area.bottom,box.bottom,innerHeight)-Math.max(area.top,box.top,0)>=Math.min(12,box.height)
        && Math.min(area.right,box.right,innerWidth)>Math.max(area.left,box.left,0);
    });
    if (!target) return;
    const id=target.dataset.turnId;
    v.reading=true; let delay=400;
    try {
      await post('read',{...v.scope,turnId:id},v.readsController.signal);
      v.acknowledged.add(id); v.visible.delete(target); v.observer.unobserve(target);
    } catch { delay=slowQuery?slowListInterval:4000; }
    finally {
      if (slowQuery) v.nextReceiptAt=Date.now()+Math.max(15000,delay);
      v.reading=false; queueRead(v,delay);
    }
  }
  function roundNode(v,turn) {
    const node=element('article','wb-turn'); node.dataset.round=turn.id;
    const messages=orderedMessages(turn) || [
      ['u',turn.userText],['p',turn.progress!==turn.assistantText && turn.progress],['a',turn.assistantText],
    ];
    let assistant,byline,lastAnswer;
    function beginReply() {
      if (assistant) return;
      assistant=element('section','wb-answer');
      byline=element('div','wb-byline');
      byline.append(element('h3','wb-author','Codex'));
      assistant.append(byline);node.append(assistant);
    }
    for (const [kind,text] of messages) {
      if (!text) continue;
      if (kind==='u') {
        const user=element('section','wb-user');
        user.append(element('h3','wb-author','你'),element('div','wb-user-text',text)); node.append(user);
        assistant=null;lastAnswer=null;
      } else {
        beginReply();
        if (kind==='p') {
          const progress=element('div','wb-progress');
          progress.append(element('span','','进展'),element('div','',text)); assistant.append(progress);
        } else {
          const body=markdown(text);assistant.append(body);
          if (kind==='a' && text.trim()) lastAnswer=body;
        }
      }
    }
    // A trailing steer may not have any output yet. Show the native turn's
    // state once at the end, never implying an earlier reply answered it.
    const waiting=!assistant;
    beginReply();
    const status=statusNode(turn.status);
    if (turn.status==='inProgress' && v.status!=='active') {
      status.dataset.status='unknown'; status.textContent='记录未确认结束';
    }
    byline.append(status);
    if (turn.completedAt) byline.append(element('time','wb-time',displayTime(turn.completedAt)));
    if (turn.liveTextPartial && turn.status==='inProgress' && v.status==='active') byline.after(element('p','wb-hint','仅显示接入后收到的实时内容。'));
    if (turn.status==='completed' && lastAnswer && !v.acknowledged.has(turn.id)) {
      lastAnswer.dataset.turnId=turn.id; v.observer.observe(lastAnswer);
    }
    if (waiting && !turn.error) {
      assistant.append(element('p','wb-hint',turn.status==='inProgress' && v.status==='active'?'正在等待 Codex 输出…':'本轮暂无文字回复。'));
    }
    if (turn.error) assistant.append(element('div','wb-turn-error',typeof turn.error==='string'?turn.error:turn.error.message));
    return node;
  }
  function renderRounds(v,fresh,hasMore,before) {
    const split=before?v.order.indexOf(before):v.order.length;
    const preceding=v.order.slice(0,split), newer=v.order.slice(split);
    // An older page owns only the range before its cursor. A concurrent
    // latest-page refresh may have moved one of these turns past the cursor.
    const newerIds=new Set(newer);
    const page=before?fresh.filter(turn=>!newerIds.has(turn.id)):fresh;
    const ids=page.map(turn=>turn.id), pageIds=new Set(ids);
    const overlap=preceding.findIndex(id=>pageIds.has(id));
    // hasMore=false makes this range authoritative back to the first turn.
    // For a partial page keep known older turns. A disjoint page leaves a
    // loadable gap; a page sharing IDs replaces the overlap in server order.
    const prefix=hasMore ? preceding.slice(0,overlap<0?preceding.length:overlap) : [];
    const gaps=new Set([...prefix,...newer].filter(id=>id!==before && v.gaps.has(id)));
    if (hasMore && ids.length && (overlap<=0 || v.gaps.has(preceding[overlap]))) gaps.add(ids[0]);
    v.gaps=gaps;
    v.order=[...prefix,...ids,...newer];
    const retained=new Set(v.order);
    const signatureOf = turn => JSON.stringify(turn)+(turn.status==='inProgress'?v.status:'');
    const top=log.getBoundingClientRect().top;
    const anchor=[...log.querySelectorAll('[data-round]')].find(node=>retained.has(node.dataset.round) && node.getBoundingClientRect().bottom>top);
    const anchorPos=anchor?.getBoundingClientRect().top;
    const follow=!before && (!v.loaded || log.scrollHeight-log.scrollTop-log.clientHeight<48);
    function unobserve(entry) {
      const body=entry.node.querySelector('[data-turn-id]');
      if (body) {v.observer.unobserve(body);v.visible.delete(body);}
    }
    for (const [id,entry] of v.nodes) {
      if (!retained.has(id)) {unobserve(entry);v.nodes.delete(id);v.rounds.delete(id);}
    }
    for (const turn of page) {
      const old=v.nodes.get(turn.id), signature=signatureOf(turn);
      if (old?.signature===signature) continue;
      if (old) unobserve(old);
      v.rounds.set(turn.id,turn);
      const node=roundNode(v,turn);
      if (old) old.node.replaceWith(node);
      v.nodes.set(turn.id,{node,signature});
    }
    const nodes=[], gapNodes=new Map([...log.querySelectorAll('[data-before]')].map(el=>[el.dataset.before,el]));
    for (const id of v.order) {
      if (v.gaps.has(id)) {
        const btn=gapNodes.get(id) || element('button','wb-older','加载更早的记录');
        btn.type='button'; btn.dataset.before=id; btn.disabled=Boolean(v.olderController); nodes.push(btn);
      }
      nodes.push(v.nodes.get(id).node);
    }
    let cursor=log.firstChild;
    for (const node of nodes) {
      if (cursor!==node) log.insertBefore(node,cursor); else cursor=cursor.nextSibling;
    }
    while (cursor) { const next=cursor.nextSibling; cursor.remove(); cursor=next; }
    if (!nodes.length) log.append(element('p','wb-empty','暂无对话记录。发送一条消息开始。'));
    if (follow) log.scrollTop=log.scrollHeight;
    else if (anchorPos!==undefined) {
      const replacement=anchor.dataset.round?v.nodes.get(anchor.dataset.round)?.node:anchor;
      if (replacement?.isConnected) log.scrollTop+=replacement.getBoundingClientRect().top-anchorPos;
    }
  }
  async function older(v,id) {
    if (v!==current || v.olderController || !v.gaps.has(id) || document.hidden || (slowQuery && requests.has('content'))) return;
    const controller=new AbortController(); v.olderController=controller;
    updateThreadButton();
    for (const b of log.querySelectorAll('[data-before]')) b.disabled=true;
    try {
      const data=await post('content',{...v.scope,beforeTurnId:id},controller.signal);
      if (v!==current || controller.signal.aborted || !v.gaps.has(id)) return;
      const newer=new Set(v.order.slice(v.order.indexOf(id)));
      if ((data.hasMore || data.turns.length) && data.turns.every(turn=>newer.has(turn.id))) {
        note('content','未读到更早的记录，请重试或刷新对话。',true);
        return;
      }
      v.showingSnapshot=false;
      renderRounds(v,data.turns,data.hasMore,id); note('content',''); queueRead(v);
    } catch (e) { if (v===current && !controller.signal.aborted) note('content',messageOf(e),true); }
    finally {
      if (v.olderController===controller) v.olderController=null;
      updateThreadButton();
      if (v===current) for (const b of log.querySelectorAll('[data-before]')) b.disabled=false;
    }
  }
  function reconcileHostIds(rows) {
    // A first, slow catalogue may have started before the recent list found
    // a new connection. Confirm those recent-only IDs on the next catalogue,
    // even if the server returns 204. Pending/offline hosts still have an ID.
    const next=new Set(rows.map(host=>host.id));
    if (!catalogHostIds) for (const row of recentRows) next.add(row.connectionId);
    const removed=new Set();
    for (const id of catalogHostIds || hostOpen.keys()) if (!next.has(id)) removed.add(id);
    catalogHostIds=next;
    if (!removed.size) return;
    recentRows=recentRows.filter(row=>!removed.has(row.connectionId));
    delete directoryCache.recent.snapshot;
    note('recent','');
    for (const id of removed) {hostOpen.delete(id);filteredHosts.delete(id);}
    for (const key of projectOpen) {
      try {if (removed.has(JSON.parse(key)[0])) projectOpen.delete(key);}
      catch {projectOpen.delete(key);} // Ignore invalid entries restored from session storage.
    }
    for (const cache of [snapshots,unavailableRecent]) {
      for (const key of cache.keys()) if (removed.has(JSON.parse(key)[0])) cache.delete(key);
    }
    // Preserve unsent text and unresolved request IDs. A returning connection
    // must obtain a fresh transcript before any previous live state can apply.
    for (const [key,draft] of drafts) if (removed.has(JSON.parse(key)[0])) {
      if (!draft.sending && !draft.text && !draft.retry) drafts.delete(key);
      else {draft.createdHere=false;draft.startedId=null;draft.interrupt=null;draft.notice='';}
    }
    if (savedRoute && removed.has(savedRoute.connectionId)) {savedRoute=null;saveSelection();}
    return removed;
  }
  function updateHosts(data,fromCatalog=false) {
    const removed=fromCatalog && reconcileHostIds(data.hosts);
    if (!removed && appliedHosts===data.hosts) return;
    const version=JSON.stringify(data.hosts);
    appliedHosts=data.hosts;
    if (!removed && projectsVersion===version) return;
    projectsVersion=version;
    labelHosts(data.hosts);
    hosts=[...data.hosts].sort((a,b)=>Number(isLocal(b))-Number(isLocal(a)) || hostLabel(a).localeCompare(hostLabel(b),'zh-CN'));
    const found=new Set();
    for (const host of hosts) {
      for (const item of host.projects || []) {
        const key=keyFor(host.id,item.id);
        const branch=branches.get(key) || {key,scope:{connectionId:host.id,projectId:item.id},threads:[],recent:new Map()};
        Object.assign(branch,{host,item,recentOnly:false}); branches.set(key,branch); found.add(key);
      }
    }
    for (const [key,branch] of branches) {
      if (found.has(key)) continue;
      const host=hosts.find(h=>h.id===branch.scope.connectionId);
      stopLayer(key);
      if (host?.error || host?.pending) {branch.host=host; continue;}
      const disappeared=removed && removed.has(branch.scope.connectionId);
      if (!disappeared && branch.recentOnly && currentBranch(branch)) {
        if (host) branch.host=host;
        refresh('content',null,{verifyMissing:true});
        continue;
      }
      branches.delete(key); projectOpen.delete(key); filteredProjects.delete(key);
      if (currentBranch(branch)) removedThread(disappeared?'原连接已移除，请重新选择。':'原项目已移除，请重新选择。');
    }
    if (removed) saveTree();
    if (current) {
      const branch=branchFor(current.scope);
      if (branch) setText(find('#wb-chat-location'),hostLabel(branch.host)+' / '+(branch.item.name || branch.item.id));
    }
    restoreSelection();
    displayTree();drawRecent();
  }
  function restoreSelection() {
    if (!savedRoute) return;
    const route=savedRoute, row=recentRows.find(r=>recentKey(r)===keyOf(route));
    const branch=branchFor(route) || (row && recentBranch(row));
    if (branch) {
      if (!hasTreeState || !route.threadId) {hostOpen.set(route.connectionId,true); projectOpen.add(branch.key); saveTree();}
      if (route.threadId) chooseThread(branch,row || {id:route.threadId,title:route.title},route.pane==='tree'?'tree':'content',
        Math.min(Number(route.syncUntil) || 0,Date.now()+newThreadSyncMs));
      else savedRoute=null;
    } else {
      const host=hosts.find(h=>h.id===route.connectionId);
      if (projectsVersion && recentSettled && !host?.pending && !host?.error) {savedRoute=null;saveSelection();}
    }
  }
  function contentVisible() { return Boolean(current && log.getClientRects().length); }
  function recentVisible() { return recentPanel.open && tree.getClientRects().length>0; }
  function applyContent(v,data,cached=false) {
    v.summary={...v.summary,...data.thread};
    if (!contentVisible() && !cached) return;
    const changed=!v.loaded || v.displayedContent!==data;
    const wasSnapshot=v.showingSnapshot;
    v.showingSnapshot=cached;
    if (!cached) {
      const key=keyOf(v.scope);
      v.fetchedAt=Date.now();
      snapshots.delete(key);
      snapshots.set(key,{data,cache:v.responseCache,at:v.fetchedAt,acknowledged:v.acknowledged});
      if (snapshots.size>12) snapshots.delete(snapshots.keys().next().value);
    }
    v.status=data.thread.status;
    const newest=data.turns.at(-1);
    v.activeTurnId=v.status==='active' && newest?.status==='inProgress' ? newest.id : null;
    if (!cached) {
      // Automatic reads can briefly return the previous turn after turn/start.
      const draft=v.draft;
      if (slowQuery || newest?.id===draft.startedId || v.activeTurnId || Date.now()>=draft.followUntil) draft.startedId=null;
      if (draft.interrupt?.turnId!==(draft.startedId || v.activeTurnId)) draft.interrupt=null;
    }
    setText(find('#wb-chat-title'),data.thread.title || '未命名对话');
    if (changed) renderRounds(v,data.turns,data.hasMore);
    v.loaded=true; v.displayedContent=data;
    const latest=v.rounds.get(v.order.at(-1));
    if (changed || v.toolsNeedRefresh) {v.toolsNeedRefresh=false;actions.content(v,data.thread,latest);}
    if (!cached && (latest && (latest.id===v.draft.acceptedTurnId || latest.userText===v.draft.lastSent) || Date.now()>=v.draft.followUntil)) v.draft.notice='';
    note('content',data.thread.error || '',Boolean(data.thread.error)); updateComposer(v);
    if (slowQuery && !cached && (changed || wasSnapshot)) queueRead(v);
  }
  async function refresh(layer,branch=null,{verifyMissing,forceCatalog,reconnect,explicit}={}) {
    if (!modeReady || (slowQuery && layer==='content' && !explicit)) return;
    if ((transportFault && !reconnect) || document.hidden || disposed || (layer==='content' && !(contentVisible() || (verifyMissing && current))) ||
        (layer==='recent' && (!recentVisible() || (recentUnsupported && !manual && !forceCatalog))) ||
        (branch && (branches.get(branch.key)!==branch || !branch.rendered || !tree.getClientRects().length || branch.host.error || branch.host.pending))) return;
    const key=branch?.key || layer;
    if (requests.has(key)) return requests.get(key).promise;
    clearTimeout(timers.get(key)); timers.delete(key);
    const controller=new AbortController(), v=current;
    const token={controller}; requests.set(key,token);
    if (slowQuery && layer==='content') {
      updateThreadButton();note('content',v.loaded?'':'正在读取对话正文…');
    }
    if (slowQuery && branch) updateBranchButton(branch);
    let waitingForNewThread=false;
    const payload=['projects','recent'].includes(layer)?(manual || forceCatalog?{refresh:true}:{}):branch?branch.scope:v.scope;
    token.promise=(async()=>{
      try {
        const owner=branch || v;
        const cache=directoryCache[layer] || (owner.responseCache ??= {});
        const data=await post(layer,payload,controller.signal,{reconnect,cache});
        // A newly added connection may be present in recent before its
        // concurrent catalogue reply. Only wait when its ID is unfamiliar.
        if (layer==='recent' && catalogHostIds && data.threads.some(row=>!catalogHostIds.has(row.connectionId))) {
          await requests.get('projects')?.promise;
        }
        if (controller.signal.aborted || disposed || document.hidden) return;
        if (reconnect) {
          transportFault=null; note('transport','');
          if (current) {current.toolStamp=null;current.checkedModel=false;current.toolsNeedRefresh=true;}
          updateThreadButton();
          if (slowQuery) displayTree();
        }
        if (layer==='projects') {
          if (!find('#wb-tree-note').classList.contains('wb-error') || catalogError) note('tree','');
          catalogError=false; updateHosts(data,true);
          if(!slowQuery && !requests.has('recent') && !timers.has('recent')) refresh('recent');
        } else if (layer==='recent') {
          recentUnsupported=false; recentPending=Boolean(data.pending);
          // This response may predate the catalogue that removed a connection.
          const available=id=>!catalogHostIds || catalogHostIds.has(id);
          const unavailable=(data.unavailableHosts || []).filter(h=>available(h.id)).map(h=>h.name || h.id);
          if (data.threads.some(row=>!available(row.connectionId)) || unavailable.length<(data.unavailableHosts?.length || 0)) delete cache.snapshot;
          recentSettled=!recentPending && !unavailable.length;
          for (const [key,expires] of unavailableRecent) {
            if (Date.now()>=expires || !data.threads.some(row=>recentKey(row)===key)) unavailableRecent.delete(key);
          }
          const rows=data.threads.filter(row=>available(row.connectionId) && !unavailableRecent.has(recentKey(row))).slice(0,15);
          if(JSON.stringify(rows)!==JSON.stringify(recentRows)) {recentRows=rows;drawRecent();}
          restoreSelection();
          note('recent',[recentPending?(slowQuery?'部分主机正在连接，稍后可刷新列表。':'正在读取其他主机…'):!rows.length?'暂无最近对话。':'',unavailable.length?'暂时无法连接：'+unavailable.join('、'):''].filter(Boolean).join(' '),Boolean(unavailable.length));
        } else if (layer==='threads') {
          const selected=currentBranch(branch)?current:null;
          const unlisted=selected && !data.threads.some(t=>t.id===selected.id);
          // A list snapshot can predate creation or the first turn. Verify this exact
          // conversation through content before removing its leaf or its composer.
          const missing=new Map();
          for (const [id,recent] of branch.recent) {
            if (recent.until<=Date.now()) { branch.recent.delete(id);continue; }
            if (!data.threads.some(t=>t.id===id)) missing.set(id,recent.thread);
          }
          if (unlisted) missing.set(selected.id,selected.summary);
          // Optimistic new leaves and the current selection can outlive a
          // server list snapshot. Reconcile those even on a matching revision.
          if (data!==branch.displayedList || !branch.version || branch.error || branch.hasExtraRows || missing.size) {
            const rows=[...missing.values(),...data.threads];
            const version=JSON.stringify(rows);
            const changed=version!==branch.version || branch.error;
            Object.assign(branch,{threads:rows,version,loaded:true,error:'',displayedList:data,hasExtraRows:missing.size>0});
            if (changed) displayTree();
          }
          if (unlisted) refresh('content',null,{verifyMissing:true});
        } else if (v===current) {
          applyContent(v,data);
        }
      } catch (e) {
        if (!controller.signal.aborted && !disposed) {
          if (layer==='content' && e.status===404 && v===current) {
            if (v.syncUntil>Date.now() || (v.syncUntil && v.draft.sending)) {
              waitingForNewThread=true; v.loaded=false; updateComposer(v);
              note('content',slowQuery?'新对话仍在同步，请稍后点「更新对话」。':'正在同步新对话，可先输入消息。');
            } else {
              const owner=branchFor(v.scope);
              if (owner) {stopLayer(owner.key);owner.recent.delete(v.id);owner.threads=owner.threads.filter(t=>t.id!==v.id);owner.version='';}
              const key=keyOf(v.scope), index=recentRows.findIndex(row=>recentKey(row)===key);
              snapshots.delete(key);
              if(index>=0) {unavailableRecent.set(key,Date.now()+60000);recentRows.splice(index,1);drawRecent();}
              removedThread('这条对话已移除或无法访问，请重新选择。');
              if(index>=0) (recentList.children[index] || recentList.lastElementChild || recentPanel.querySelector('summary')).focus({preventScroll:true});
            }
          } else if (layer==='recent') {
            recentPending=false;recentUnsupported=e.status===501 || e.status===404;
            if (recentUnsupported) {recentSettled=true;if (recentRows.length) {recentRows=[];drawRecent();}restoreSelection();}
            note('recent',recentUnsupported?'当前后端未提供最近对话，可从项目树打开。':messageOf(e),!recentUnsupported);
          } else if (branch) {
            const message=messageOf(e);
            if (branch.error!==message) {branch.error=message;displayTree();}
          } else {
            if (layer==='projects') catalogError=true;
            note(layer==='projects'?'tree':'content',messageOf(e),true);
          }
        }
      } finally {
        if (requests.get(key)===token) {
          requests.delete(key);
          if (slowQuery && layer==='content') updateThreadButton();
          if (slowQuery && branch) updateBranchButton(branch);
          const active=v?.status==='active' || ((v?.draft.startedId || v?.draft.notice) && Date.now()<v.draft.followUntil);
          const interval=(layer==='projects' && hosts.some(h=>h.pending)) || (layer==='recent' && recentPending)?refreshMs.connecting:
            layer==='content' && (active || waitingForNewThread)?refreshMs.generating:refreshMs[layer];
          if (!slowQuery && !transportFault && !document.hidden && !disposed && (layer!=='content' || contentVisible()) &&
            (layer!=='recent' || (recentVisible() && !recentUnsupported))) timers.set(key,setTimeout(()=>refresh(layer,branch),interval));
        }
      }
    })();
    return token.promise;
  }
  function persistDraft(v) {
    const {text,retry,unknown,mentions}=v.draft;
    save(draftKey(v.scope),(text || retry)?{text,retry,unknown,mentions}:null);
  }
  function matchesRetry(draft) {return draft.retry?.text===draft.text && JSON.stringify(draft.retry.skills || [])===JSON.stringify(selectedSkills(draft));}
  async function interrupt() {
    const v=current;
    if (!v?.steerId || stopButton.disabled) return;
    const draft=v.draft, turnId=v.steerId;
    const attempt={turnId,pending:true};
    draft.interrupt=attempt;
    draft.notice='';
    updateComposer(v);updateThreadButton();
    try {
      const response=await post('interrupt',{...v.scope,expectedTurnId:turnId,requestId:crypto.randomUUID()},life.signal);
      if (response.accepted!==true || response.turnId!==turnId) throw new Error('停止结果待确认，请查看最新对话。');
      attempt.accepted=true;
    } catch (error) {
      attempt.error=error.status===404 && error.message==='工作台操作不存在。'
        ? '接收端暂不支持停止生成，请升级接收端 Codex Proxy。' : messageOf(error);
    } finally {
      attempt.pending=false;
      // A late acknowledgement cannot change the composer for another turn.
      if (!disposed && current?.draft===draft && draft.interrupt===attempt) {
        updateComposer(current);updateThreadButton();
        if (!slowQuery) {stopLayer('content');refresh('content');}
      }
    }
  }
  async function send() {
    const v=current;
    if (!v || sendButton.disabled) return;
    const draft=v.draft, text=input.value, skills=selectedSkills(draft), same=matchesRetry(draft);
    const operation=same?draft.retry:{requestId:crypto.randomUUID(),text,...(skills.length && {skills}),...(v.steerId && {expectedTurnId:v.steerId})};
    draft.retry=operation; draft.sending=true; draft.error=''; draft.notice=''; persistDraft(v); updateComposer(v);updateThreadButton();
    try {
      const response=await post('send',{...v.scope,...operation},life.signal);
      if (response.accepted!==true) throw new Error('服务尚未确认发送，请重试。');
      draft.retry=null; draft.unknown=false; draft.lastSent=text; draft.acceptedTurnId=response.turnId; draft.followUntil=Date.now()+10000;
      if (response.mode==='start' && response.turnId) draft.startedId=response.turnId;
      draft.interrupt=null;
      draft.notice=slowQuery?'已发送。点「更新对话」查看进展。':response.mode==='steer'?'提示已追加到当前轮。':'已发送，正在等待回复。';
      if (draft.text===text && JSON.stringify(selectedSkills(draft))===JSON.stringify(skills)) {draft.text='';draft.mentions=[];}
      if (current===v) picker.hide();
      if (current===v && input.value!==draft.text) input.value=draft.text;
      forceRecent();
    } catch (e) {
      if (definitivelyRejected(e)) { draft.retry=null; draft.unknown=false; }
      if (e.code==='outcome_unknown') draft.unknown=true;
      draft.error=e.status===404 && v.syncUntil>Date.now()?'新对话仍在同步，消息尚未发送。请稍后重试。':messageOf(e);
    } finally {
      draft.sending=false; persistDraft(v);
      if (current?.draft===draft && !disposed) {
        if (input.value!==draft.text) input.value=draft.text;
        updateComposer(current);updateThreadButton();
        if (!slowQuery) {stopLayer('content'); refresh('content');}
        const branch=branchFor(v.scope); if (!slowQuery && branch) refresh('threads',branch);
      }
    }
  }
  function registerThread(branch,thread,open,forked=false) {
    stopLayer(branch.key);
    if (!branch.threads.some(t=>t.id===thread.id)) branch.threads.unshift(thread);
    branch.recent.set(thread.id,{thread,until:Date.now()+newThreadSyncMs});
    const key=keyOf({...branch.scope,threadId:thread.id});
    if (slowQuery && !drafts.has(key)) drafts.set(key,{text:'',mentions:[],createdHere:true,forked});
    branch.version='';
    if (open) {chooseThread(branch,thread);input.focus({preventScroll:true});}
    displayTree();forceRecent();
  }
  async function createChat(branch) {
    if (!branch.rendered || branch.item.canCreateThread!==true || branch.host.error || branch.host.pending) return;
    const key=branch.key, navigation=++intent;
    let attempt=creationFor(branch);
    const savedKey=storageKey('create/'+key);
    if (!attempt) { attempt={id:crypto.randomUUID()}; creations.set(key,attempt); }
    if (attempt.pending) return;
    attempt.pending=true; attempt.error=''; save(savedKey,{id:attempt.id,unknown:attempt.unknown}); displayTree();
    try {
      const data=await post('createThread',{...branch.scope,requestId:attempt.id},life.signal);
      if (!data.thread?.id) throw new Error('服务尚未确认新对话，请重试。');
      creations.delete(key); save(savedKey,null);
      if (disposed || branches.get(key)!==branch) return;
      registerThread(branch,data.thread,navigation===intent && branch.rendered);
    } catch (e) {
      attempt.error=messageOf(e);
      if (definitivelyRejected(e)) {
        attempt.unknown=false; attempt.id=crypto.randomUUID(); save(savedKey,null);
      } else if (e.code==='outcome_unknown') {
        attempt.unknown=true; save(savedKey,{id:attempt.id,unknown:true,error:attempt.error});
      }
    } finally { attempt.pending=false; if (!disposed) displayTree(); }
  }
  function stopAll() {
    clearTimeout(branchTimer);
    for (const key of new Set([...timers.keys(),...requests.keys()])) stopLayer(key);
  }
  function scheduleDirectory() {
    clearTimeout(timers.get('directory'));
    if (transportFault || document.hidden || disposed) return;
    timers.set('directory',setTimeout(()=>refreshDirectory(),Math.max(0,nextListAt-Date.now())));
  }
  function refreshDirectory() {
    if (slowListTask || document.hidden || disposed || (transportFault && !manual)) return slowListTask;
    clearTimeout(timers.get('directory'));
    refreshButton.disabled=true;
    slowListTask=(async()=>{
      await refresh('projects',null,{reconnect:Boolean(transportFault),forceCatalog:manual});
      if (!disposed && !transportFault && !document.hidden) await refresh('recent');
    })().finally(()=>{
      slowListTask=null;
      refreshButton.disabled=false;
      nextListAt=document.hidden && !projectsVersion ? 0 : Date.now()+slowListInterval;
      scheduleDirectory();
    });
    return slowListTask;
  }
  function pollAll() {
    if (!modeReady) return;
    if (slowQuery) {
      if (Date.now()>=nextListAt) return refreshDirectory();
      scheduleDirectory();
      return;
    }
    const jobs=[refresh('projects'),refresh('recent'),refresh('content')];
    for (const branch of branches.values()) if (branch.rendered) jobs.push(refresh('threads',branch));
    return Promise.all(jobs);
  }
  async function manualRefresh() {
    if (manual) return;
    if (!modeReady) return startWorkbench();
    manual=true; refreshButton.disabled=true;
    try {
      if (slowQuery) return await refreshDirectory();
      stopAll();
      if (!transportFault) {await pollAll();return;}
      // Probe once before restarting any dependent requests or read receipts.
      await refresh('projects',null,{forceCatalog:true,reconnect:true});
      if (!transportFault) {
        syncLists();
        await refresh('content');
        if (current) queueRead(current);
      }
    } finally { manual=false; refreshButton.disabled=false; }
  }
  function updateVisibility() {
    if (disposed || !modeReady) return;
    syncLists();
    if (slowQuery) {
      if (current && contentVisible()) queueRead(current);
      else if (current) {stopLayer('content');current.olderController?.abort();clearTimeout(current.readTimer);}
      return;
    }
    if (document.hidden || !recentVisible()) stopLayer('recent');
    else if (!requests.has('recent') && !timers.has('recent')) refresh('recent');
    if (document.hidden || !contentVisible()) {
      stopLayer('content'); current?.olderController?.abort(); if (current) clearTimeout(current.readTimer);
    } else if (!requests.has('content') && !timers.has('content')) {
      refresh('content'); queueRead(current);
    }
  }
  const opts={signal:life.signal};
  recentPanel.addEventListener('toggle',updateVisibility,opts);
  recentList.addEventListener('click',e=>{
    const key=e.target.closest('[data-wb-recent]')?.dataset.wbRecent;
    const row=recentRows.find(r=>recentKey(r)===key);
    if(row) {note('tree','');chooseThread(recentBranch(row),row);}
  },opts);
  list.addEventListener('click',e=>{
    const b=e.target.closest('button'); if (!b || b.disabled) return;
    if (b.dataset.wbHost) {
      const host=hosts.find(h=>h.id===b.dataset.wbHost);
      if (!host) return;
      const open=b.getAttribute('aria-expanded')!=='true';
      if (filter.value.trim()) filteredHosts.set(host.id,open); else {hostOpen.set(host.id,open); saveTree();}
      displayTree();
    } else if (b.dataset.wbUpdateList) {
      clearTimeout(branchTimer);
      const branch=branchKey(b,b.dataset.wbUpdateList);
      if (branch) refresh('threads',branch);
    } else if (b.dataset.wbProject) {
      const branch=branchKey(b,b.dataset.wbProject);
      if (!branch) return;
      const open=b.getAttribute('aria-expanded')!=='true';
      if (filter.value.trim()) filteredProjects.set(branch.key,open);
      else {if (open) projectOpen.add(branch.key); else projectOpen.delete(branch.key); saveTree();}
      displayTree();
      if (slowQuery) {
        clearTimeout(branchTimer);
        if (open && !branch.loaded) {
          if (openingBranch && openingBranch!==branch && requests.has(openingBranch.key)) {
            stopLayer(openingBranch.key);
            displayTree();
          }
          branchTimer=setTimeout(async()=>{
            if (requests.has(branch.key)) return;
            openingBranch=branch;
            try {await refresh('threads',branch);}
            finally {if (openingBranch===branch) openingBranch=null;}
          },300);
        }
      }
    } else if (b.dataset.wbThread) {
      const branch=branchKey(b,b.dataset.projectId), thread=branch?.threads.find(t=>t.id===b.dataset.wbThread);
      if (thread) {note('tree',''); chooseThread(branch,thread);}
    } else if (b.dataset.wbCreate) {
      const branch=branchKey(b,b.dataset.wbCreate); if (branch) createChat(branch);
    } else if (b.dataset.wbResolveCreate) {
      const branch=branchKey(b,b.dataset.wbResolveCreate), attempt=branch && creationFor(branch);
      if (attempt?.unknown && !attempt.pending) {
        creations.delete(branch.key); save(storageKey('create/'+branch.key),null); displayTree();
      }
    }
  },opts);
  filter.addEventListener('input',()=>{filteredHosts.clear();filteredProjects.clear();drawRecent();displayTree();},opts);
  find('#wb-back-tree').addEventListener('click',()=>{
    intent++; showPane('tree'); updateVisibility();
    (list.querySelector('[aria-current="page"]') || filter).focus({preventScroll:true});
  },opts);
  refreshButton.addEventListener('click',manualRefresh,opts);
  updateButton.addEventListener('click',()=>refresh('content',null,{explicit:true}),opts);
  stopButton.addEventListener('click',interrupt,opts);
  find('#wb-resolve-send').addEventListener('click',()=>{
    if (!current?.draft.unknown || current.draft.sending) return;
    current.draft.retry=null; current.draft.unknown=false; current.draft.error='';
    persistDraft(current); updateComposer(current); input.focus();
  },opts);
  log.addEventListener('click',e=>{const b=e.target.closest('[data-before]'); if (b && current) older(current,b.dataset.before);},opts);
  log.addEventListener('scroll',()=>{if (current) queueRead(current);},{...opts,passive:true});
  function acceptInput(v) {
    v.draft.text=input.value; v.draft.error='';
    if (!v.draft.sending && !matchesRetry(v.draft)) {
      v.draft.retry=null; v.draft.unknown=false;
    }
    persistDraft(v);updateComposer(v);
  }
  input.addEventListener('input',()=>{
    if (!current) return;
    updateMentions(current.draft,input.value);acceptInput(current);
    if (!composing) picker.input();
  },opts);
  let composing=false;
  input.addEventListener('compositionstart',()=>{composing=true;},opts);
  input.addEventListener('compositionend',()=>{composing=false;picker.input();},opts);
  input.addEventListener('keydown',event=>{
    if (!composing && picker.keydown(event)) return;
    if (event.key==='Enter' && !event.shiftKey && !event.isComposing && !composing && event.keyCode!==229) {
      event.preventDefault(); if (!event.repeat) send();
    }
  },opts);
  find('#wb-compose').addEventListener('submit',event=>{event.preventDefault();send();},opts);
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) {
      if (slowQuery && current && requests.has('content') && !current.loaded) note('content','点「更新对话」读取正文。');
      stopAll();
      current?.olderController?.abort();
      if (current) clearTimeout(current.readTimer);
    } else { pollAll(); if (current) queueRead(current); }
  },opts);
  window.addEventListener('focus',()=>{if (current) queueRead(current);},opts);
  window.addEventListener('blur',()=>{if (current) clearTimeout(current.readTimer);},opts);
  window.addEventListener('resize',updateVisibility,opts);
  async function startWorkbench() {
    refreshButton.disabled=true;
    note('tree','正在读取后端设置…');
    try {
      // Read local metadata before the first business request. In particular,
      // no parallel discovery calls should reach a rate-limited provider.
      const res=await fetch('/api/workbench/backends',{cache:'no-store',signal:AbortSignal.any([life.signal,AbortSignal.timeout(10000)])});
      const info=await res.json();
      if (disposed) return;
      if (!res.ok || !Array.isArray(info?.backends)) throw new Error(info?.error || '无法读取后端设置。');
      const selected=info.backends.find(b=>b.id===info.active);
      if (!selected) throw new Error('未找到可用的已选后端，请在「管理后端」中重新选择。');
      // Bind even the first catalogue request and early user actions to the
      // selected plugin. A switch in another tab must not change their target.
      backend=res.headers.get('X-Workbench-Backend') || selected.id;
      savedRoute=getSaved(storageKey('selection'));
      const treeState=getSaved(storageKey('tree'));
      hasTreeState=Boolean(treeState);
      for (const [id,open] of treeState?.hosts || []) hostOpen.set(id,open);
      for (const key of treeState?.projects || []) projectOpen.add(key);
      const label=find('#wb-backend-label');
      label.textContent='后端 · '+(selected.label || selected.id);
      label.title=label.textContent;
      label.hidden=false;
      slowQuery=selected.slowQuery===true;
      modeReady=true;
      if (slowQuery) {
        updateButton.hidden=false;
        root.classList.add('wb-slow');
        const badge=element('span','wb-mode-badge','慢查询');
        badge.title='主机与最近对话每 5 分钟刷新一次，对话正文手动更新。';
        find('.wb-head h1').append(badge);
        refreshButton.textContent='刷新列表';
        refreshButton.title='刷新主机、项目和最近对话';
        setText(find('#wb-chat-empty'),'选中对话后，点「更新对话」查看正文。');
      }
      note('tree','正在读取主机与项目…');
    } catch (error) {
      if (!disposed) note('tree',messageOf(error)+' 请点击「刷新」重试。',true);
      return;
    } finally {refreshButton.disabled=false;}
    pollAll();
  }
  startWorkbench();
  return ()=>{
    disposed=true; stopAll();
    closeThread(); life.abort(); root.replaceChildren(); root.classList.remove('wb-root','wb-slow'); document.body.classList.remove('wb-page');
  };
}
