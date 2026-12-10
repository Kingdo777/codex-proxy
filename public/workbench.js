import { element, markdown } from './workbench-render.js';

const states = {
  active:'进行中', idle:'空闲', error:'出错', unknown:'状态未确认',
  inProgress:'进行中', completed:'已完成', failed:'失败', interrupted:'已中断',
};
const refreshMs = {projects:30000, connecting:2000, threads:12000, content:6000, generating:1400};
const keyOf = scope => JSON.stringify([scope.connectionId,scope.projectId,scope.threadId]);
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
function messageOf(error) {
  return error.name==='TimeoutError' ? '请求超时，请稍后重试。' : error.message || '请求失败，请重试。';
}
function definitivelyRejected(error) {
  return error.status>=400 && error.status<500 && ![408,429].includes(error.status) && error.code!=='outcome_unknown';
}

export function mountWorkbench(root) {
  const life = new AbortController();
  let disposed = false, savedRoute = null, backend = null, reloading = false;
  const storageKey = name => 'codex-proxy.workbench.v2/'+encodeURIComponent(backend)+'/'+name;
  const draftKey = selected => storageKey('draft/'+keyOf(selected));
  async function post(action,payload,signal) {
    const headers={'Content-Type':'application/json'};
    if (backend) headers['X-Workbench-Backend']=backend;
    const response=await fetch('/api/workbench/'+action,{method:'POST',cache:'no-store',headers,
      body:JSON.stringify(payload),signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
    if (response.status===412 && !signal.aborted && !disposed && !reloading) {
      reloading=true; window.location.reload();
    }
    const data=await response.json().catch(()=>null);
    if (!response.ok || !data) {
      const error=new Error(typeof data?.error==='string'?data.error:'无法读取服务响应（HTTP '+response.status+'）');
      error.status=response.status; error.code=data?.code; throw error;
    }
    if (!backend && action==='projects' && !signal.aborted && !disposed) {
      backend=response.headers.get('X-Workbench-Backend') || 'simulator';
      savedRoute=getSaved(storageKey('selection'));
    }
    return data;
  }
  let hosts = [], threads = [], project = null, current = null;
  let projectsVersion = '', threadsVersion = '', manual = false;
  const requests = new Map(), timers = new Map(), drafts = new Map(), creations = new Map();
  root.classList.add('wb-root');
  document.body.classList.add('wb-page');
  root.innerHTML = '<header class="wb-head"><h1>对话工作台</h1><button type="button" class="button wb-refresh" id="wb-refresh"><span aria-hidden="true">↻</span>刷新</button></header>'+
    '<div class="wb-layout" data-step="projects">'+
    '<section class="wb-pane wb-projects" aria-labelledby="wb-project-heading"><div class="wb-pane-head"><h2 id="wb-project-heading">项目</h2><span class="wb-count" id="wb-project-count"></span></div>'+
    '<input class="wb-search" id="wb-project-filter" type="search" aria-label="搜索项目或主机" placeholder="搜索项目或主机"><div class="wb-note" id="wb-project-note" role="status"></div><div class="wb-list wb-project-list" id="wb-project-list"></div></section>'+
    '<section class="wb-pane wb-threads" aria-labelledby="wb-thread-heading"><div class="wb-back-row"><button type="button" class="wb-back" id="wb-back-projects">‹ 返回项目</button></div><div class="wb-pane-head"><h2 id="wb-thread-heading">项目对话</h2><button id="wb-create" class="wb-new" type="button" hidden>新对话</button></div><p id="wb-thread-location" class="wb-location"></p>'+
    '<input class="wb-search" id="wb-thread-filter" type="search" aria-label="搜索对话" placeholder="搜索对话"><div class="wb-note" id="wb-threads-note" role="status"></div><div class="wb-note" id="wb-create-note" role="status"></div><button class="wb-resolve" id="wb-resolve-create" type="button" hidden>已核对，结束本次请求</button><div class="wb-list" id="wb-thread-list"></div></section>'+
    '<section class="wb-pane wb-chat" aria-labelledby="wb-chat-title"><div class="wb-chat-head"><button type="button" class="wb-back" id="wb-back-threads">‹ 返回对话列表</button><div class="wb-chat-subject"><h2 id="wb-chat-title">对话</h2><span id="wb-chat-status"></span></div><p id="wb-chat-location" class="wb-location"></p></div>'+
    '<div class="wb-note" id="wb-content-note" role="status"></div><div class="wb-transcript" id="wb-transcript" role="region" aria-label="对话正文" tabindex="0"></div>'+
    '<form class="wb-compose" id="wb-compose"><div class="wb-send-note" role="status" id="wb-send-note"></div><button class="wb-resolve" id="wb-resolve-send" type="button" hidden>已核对，结束本次请求</button><label class="wb-label" for="wb-input">消息</label><textarea id="wb-input" rows="2" placeholder="继续这条对话…" aria-label="消息"></textarea><div class="wb-compose-actions"><small>Enter 发送 · Shift + Enter 换行</small><button class="button primary" type="submit" id="wb-send">发送</button></div></form></section></div>';
  const find = selector => root.querySelector(selector);
  const layout=find('.wb-layout'), pList=find('#wb-project-list'), tList=find('#wb-thread-list'), log=find('#wb-transcript');
  const input=find('#wb-input'), sendButton=find('#wb-send'), createButton=find('#wb-create'), refreshButton=find('#wb-refresh');
  const pFilter=find('#wb-project-filter'), tFilter=find('#wb-thread-filter');

  function note(id,text,bad=false) {
    const target=find('#wb-'+id+'-note');
    setText(target,text); target.classList.toggle('wb-error',bad);
  }
  function updateRoute() {
    save(storageKey('selection'),project && {connectionId:project.host.id,projectId:project.item.id,threadId:current?.id});
    layout.dataset.step=current?'content':project?'threads':'projects';
  }
  function scope() { return {connectionId:project.host.id,projectId:project.item.id}; }
  function chosenProject() {
    return project && hosts.find(h=>h.id===project.host.id)?.projects?.find(p=>p.id===project.item.id);
  }
  function displayProjects() {
    const filter=pFilter.value.trim().toLocaleLowerCase(), fragment=document.createDocumentFragment();
    let count=0;
    for (const host of hosts) {
      const match=String(host.name||host.id).toLocaleLowerCase().includes(filter);
      const rows=(host.projects || []).filter(p=>match || [p.name,p.path].join(' ').toLocaleLowerCase().includes(filter));
      if (!rows.length && filter && !match) continue;
      const group=element('section','wb-host'), heading=element('h3','wb-host-name');
      const mark=element('span','wb-host-mark'); mark.setAttribute('aria-hidden','true');
      if (host.error) mark.classList.add('wb-bad');
      heading.append(mark,document.createTextNode(host.name || host.id)); group.append(heading);
      if (host.error) group.append(element('p','wb-host-note',host.error));
      if (host.pending) group.append(element('p','wb-hint','正在连接…'));
      else if (!rows.length && !host.error) group.append(element('p','wb-hint','暂无项目。'));
      for (const p of rows) {
        count++;
        const button=element('button','wb-project-row'); button.type='button';
        button.dataset.wbProject=p.id; button.dataset.connectionId=host.id;
        button.setAttribute('aria-pressed',String(project?.host.id===host.id && project.item.id===p.id));
        const info=element('span','wb-item-text');
        info.append(element('strong','',p.name || p.id));
        if (p.path) { info.append(element('small','wb-path',p.path)); button.title=p.path; }
        const folder=element('span','wb-folder'); folder.setAttribute('aria-hidden','true');
        button.append(folder,info);
        if (Number.isSafeInteger(p.threadCount)) button.append(element('span','wb-count',String(p.threadCount)));
        group.append(button);
      }
      fragment.append(group);
    }
    if (!fragment.childNodes.length) fragment.append(element('p','wb-hint',filter?'没有匹配的项目或主机。':'暂无可用项目。'));
    const focus=document.activeElement?.closest('[data-wb-project]');
    const top=pList.scrollTop;
    pList.replaceChildren(fragment); pList.scrollTop=top;
    if (focus) [...pList.querySelectorAll('[data-wb-project]')].find(b=>b.dataset.wbProject===focus.dataset.wbProject&&b.dataset.connectionId===focus.dataset.connectionId)?.focus({preventScroll:true});
    setText(find('#wb-project-count'),String(count));
  }
  function displayThreads() {
    const fragment=document.createDocumentFragment(), filter=tFilter.value.trim().toLocaleLowerCase();
    for (const t of threads) {
      const title=t.title || '未命名对话';
      if (filter && !title.toLocaleLowerCase().includes(filter)) continue;
      const button=element('button','wb-thread-row'); button.type='button'; button.dataset.wbThread=t.id;
      button.setAttribute('aria-pressed',String(t.id===current?.id));
      button.append(element('strong','',title));
      const meta=element('span','wb-thread-meta');
      meta.append(statusNode(t.status));
      if (t.updatedAt) meta.append(element('time','',displayTime(t.updatedAt)));
      button.append(meta); fragment.append(button);
    }
    if (!fragment.childNodes.length) fragment.append(element('p','wb-hint',filter?'没有匹配的对话。':'这个项目暂无对话。'));
    const focused=document.activeElement?.dataset.wbThread, top=tList.scrollTop;
    tList.replaceChildren(fragment); tList.scrollTop=top;
    if (focused) [...tList.querySelectorAll('[data-wb-thread]')].find(b=>b.dataset.wbThread===focused)?.focus({preventScroll:true});
  }
  function displayProjectHead() {
    if (!project) return;
    setText(find('#wb-thread-heading'),project.item.name || '项目对话');
    setText(find('#wb-thread-location'),project.host.name || project.host.id);
    const key=keyOf(scope());
    if (!creations.has(key)) {
      const saved=getSaved(storageKey('create/'+key));
      if (saved?.id || typeof saved==='string') creations.set(key,typeof saved==='string'?{id:saved}:saved);
    }
    const creation=creations.get(key);
    createButton.hidden=project.item.canCreateThread!==true;
    createButton.disabled=Boolean(creation?.pending || project.host.error || project.host.pending);
    setText(createButton,creation?.pending?'创建中…':'新对话');
    note('create',creation?.error || '',true);
    find('#wb-resolve-create').hidden=!creation?.unknown || creation.pending;
    if (current) setText(find('#wb-chat-location'),[project.host.name || project.host.id,project.item.name].filter(Boolean).join(' / '));
  }
  function updateComposer(v) {
    if (v!==current) return;
    const draft=v.draft, last=v.order.at(-1), turn=v.rounds.get(last);
    const running = v.status==='active';
    v.steerId=running && turn?.status==='inProgress' ? turn.id : null;
    const pending=Boolean(draft.sending);
    const retry=draft.retry?.text===input.value;
    sendButton.disabled = !v.loaded || !input.value.trim() || pending || (running && !v.steerId && !retry);
    setText(sendButton,pending?'发送中…':retry?'重试发送':running?'追加提示':'发送');
    input.placeholder=running?'向正在进行的这一轮追加提示…':'继续这条对话…';
    note('send',draft.error || (running && !v.steerId?'正在读取当前轮次…':draft.notice) || '',Boolean(draft.error));
    find('#wb-resolve-send').hidden=!draft.unknown || !draft.retry || pending;
  }
  function stopLayer(layer) {
    clearTimeout(timers.get(layer)); timers.delete(layer);
    const running=requests.get(layer);
    requests.delete(layer); running?.controller.abort();
  }
  function closeThread() {
    stopLayer('content');
    current?.olderController?.abort();
    if (current) { current.observer.disconnect(); clearTimeout(current.readTimer); current.readsController.abort(); }
    current=null; log.replaceChildren(); input.value=''; note('content',''); note('send','');
  }
  function chooseProject(host,item,restoreThread) {
    savedRoute=null; stopLayer('threads'); closeThread(); note('threads','正在读取对话…');
    project={host,item,restoreThread}; threads=[]; threadsVersion=''; tList.replaceChildren(); tFilter.value='';
    updateRoute(); displayProjects(); displayProjectHead(); refresh('threads');
  }
  function toProjects() {
    stopLayer('threads'); closeThread(); project=null; threads=[]; threadsVersion='';
    updateRoute(); displayProjects(); pFilter.focus({preventScroll:true});
  }
  function toThreads() {
    closeThread(); updateRoute(); displayThreads(); refresh('threads'); tFilter.focus({preventScroll:true});
  }
  function removedThread(message) {
    closeThread(); updateRoute(); displayThreads(); note('threads',message,true);
    tFilter.focus({preventScroll:true});
  }
  function chooseThread(thread) {
    if (current?.id===thread.id) return;
    closeThread();
    const selected={...scope(),threadId:thread.id}, key=keyOf(selected);
    if (!drafts.has(key)) {
      const saved=getSaved(draftKey(selected));
      drafts.set(key,{text:typeof saved?.text==='string'?saved.text:'', retry:saved?.retry || null,
        unknown:Boolean(saved?.unknown),error:saved?.unknown?'上次发送结果待确认，请先核对对话。':''});
    }
    current={id:thread.id,scope:selected,draft:drafts.get(key),status:thread.status,loaded:false,
      order:[],rounds:new Map(),nodes:new Map(),gaps:new Set(),visible:new Set(),acknowledged:new Set(),readsController:new AbortController()};
    observeResults(current);
    updateRoute(); displayThreads(); displayProjectHead();
    setText(find('#wb-chat-title'),thread.title || '未命名对话');
    find('#wb-chat-status').replaceChildren(statusNode(thread.status));
    input.value=current.draft.text; updateComposer(current); note('content','正在读取对话正文…'); refresh('content');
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
  function readable(v) { return !disposed && v===current && !document.hidden && document.hasFocus(); }
  function queueRead(v,delay=400) {
    clearTimeout(v.readTimer);
    if (readable(v) && !v.reading && v.visible.size) v.readTimer=setTimeout(()=>acknowledge(v),delay);
  }
  async function acknowledge(v) {
    if (!readable(v) || v.reading) return;
    const area=log.getBoundingClientRect();
    const target=[...v.visible].find(el=>{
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
    } catch { delay=4000; }
    finally { v.reading=false; queueRead(v,delay); }
  }
  function roundNode(v,turn) {
    const node=element('article','wb-turn'); node.dataset.round=turn.id;
    if (turn.userText) {
      const user=element('section','wb-user');
      user.append(element('h3','wb-author','你'),element('div','wb-user-text',turn.userText)); node.append(user);
    }
    const assistant=element('section','wb-answer');
    const byline=element('div','wb-byline');
    const status=statusNode(turn.status);
    if (turn.status==='inProgress' && v.status!=='active') {
      status.dataset.status='unknown'; status.textContent='记录未确认结束';
    }
    byline.append(element('h3','wb-author','Codex'),status);
    if (turn.completedAt) byline.append(element('time','wb-time',displayTime(turn.completedAt)));
    assistant.append(byline);
    if (turn.liveTextPartial && turn.status==='inProgress' && v.status==='active') assistant.append(element('p','wb-hint','仅显示接入后收到的实时内容。'));
    if (turn.progress && turn.progress!==turn.assistantText) {
      const progress=element('div','wb-progress');
      progress.append(element('span','','进展'),element('div','',turn.progress)); assistant.append(progress);
    }
    if (turn.assistantText) {
      const body=markdown(turn.assistantText); assistant.append(body);
      if (turn.status==='completed' && turn.assistantText.trim() && !v.acknowledged.has(turn.id)) {
        body.dataset.turnId=turn.id; v.observer.observe(body);
      }
    } else if (!turn.progress && !turn.error) {
      assistant.append(element('p','wb-hint',turn.status==='inProgress' && v.status==='active'?'正在等待 Codex 输出…':'本轮暂无文字回复。'));
    }
    if (turn.error) assistant.append(element('div','wb-turn-error',typeof turn.error==='string'?turn.error:turn.error.message));
    node.append(assistant);
    return node;
  }
  function renderRounds(v,fresh,hasMore,before) {
    const signatureOf = turn => JSON.stringify(turn)+(turn.status==='inProgress'?v.status:'');
    if (!before && v.loaded && fresh.every(t=>v.nodes.get(t.id)?.signature===signatureOf(t))) return;
    const oldOrder=v.order, top=log.getBoundingClientRect().top;
    const anchor=[...log.querySelectorAll('[data-round]')].find(node=>node.getBoundingClientRect().bottom>top);
    const anchorPos=anchor?.getBoundingClientRect().top;
    const follow=!before && (!v.loaded || log.scrollHeight-log.scrollTop-log.clientHeight<48);
    const overlap=fresh.some(t=>v.rounds.has(t.id));
    const added=fresh.filter(t=>!v.rounds.has(t.id)).map(t=>t.id);
    const insert=before ? oldOrder.indexOf(before) : oldOrder.length;
    oldOrder.splice(insert<0?0:insert,0,...added);
    if (before) v.gaps.delete(before);
    if (hasMore && fresh.length && !overlap) v.gaps.add(fresh[0].id);
    for (const turn of fresh) {
      const old=v.nodes.get(turn.id), signature=signatureOf(turn);
      if (old?.signature===signature) continue;
      if (old) {
        const body=old.node.querySelector('[data-turn-id]');
        if (body) { v.observer.unobserve(body); v.visible.delete(body); }
      }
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
    if (v!==current || v.olderController || !v.gaps.has(id) || document.hidden) return;
    const controller=new AbortController(); v.olderController=controller;
    for (const b of log.querySelectorAll('[data-before]')) b.disabled=true;
    try {
      const data=await post('content',{...v.scope,beforeTurnId:id},controller.signal);
      if (v!==current || controller.signal.aborted) return;
      renderRounds(v,data.turns,data.hasMore,id); note('content','');
    } catch (e) { if (v===current && !controller.signal.aborted) note('content',messageOf(e),true); }
    finally {
      if (v.olderController===controller) v.olderController=null;
      if (v===current) for (const b of log.querySelectorAll('[data-before]')) b.disabled=false;
    }
  }
  async function refresh(layer) {
    if (document.hidden || disposed || (layer==='threads' && !project) || (layer==='content' && !current)) return;
    if (requests.has(layer)) return requests.get(layer).promise;
    clearTimeout(timers.get(layer));
    const controller=new AbortController(), p=project, v=current;
    const token={controller}; requests.set(layer,token);
    const payload=layer==='projects'?(manual?{refresh:true}:{}):layer==='threads'?scope():v.scope;
    token.promise=(async()=>{
      try {
        const data=await post(layer,payload,controller.signal);
        if (controller.signal.aborted || disposed || document.hidden) return;
        if (layer==='projects') {
          const version=JSON.stringify(data.hosts);
          if (version===projectsVersion) { note('project',''); return; }
          projectsVersion=version; hosts=data.hosts;
          if (project) {
            const host=hosts.find(h=>h.id===project.host.id), item=chosenProject();
            if (!host || (!host.pending && !host.error && !item)) { toProjects(); note('project','原项目已移除，请重新选择。'); return; }
            project.host=host; if (item) project.item=item;
            displayProjectHead();
          }
          displayProjects(); note('project','');
          if (savedRoute) {
            const host=hosts.find(h=>h.id===savedRoute.connectionId), item=host?.projects?.find(x=>x.id===savedRoute.projectId);
            if (item) chooseProject(host,item,savedRoute.threadId);
          }
        } else if (layer==='threads' && p===project) {
          threads=data.threads;
          const version=JSON.stringify(threads);
          if (version!==threadsVersion) { threadsVersion=version; displayThreads(); }
          note('threads','');
          if (current && !threads.some(t=>t.id===current.id)) {
            removedThread('这条对话已从项目列表移除，请选择其他对话。'); return;
          }
          if (p.restoreThread) {
            const restored=threads.find(t=>t.id===p.restoreThread); delete p.restoreThread;
            if (restored) chooseThread(restored);
          }
        } else if (layer==='content' && v===current) {
          v.status=data.thread.status;
          setText(find('#wb-chat-title'),data.thread.title || '未命名对话');
          const status=find('#wb-chat-status');
          if (status.firstElementChild?.dataset.status!==v.status) status.replaceChildren(statusNode(v.status));
          renderRounds(v,data.turns,data.hasMore);
          v.loaded=true;
          const latest=v.rounds.get(v.order.at(-1));
          if (latest && (latest.id===v.draft.acceptedTurnId || latest.userText===v.draft.lastSent) || Date.now()>=v.draft.followUntil) v.draft.notice='';
          note('content',data.thread.error || '',Boolean(data.thread.error)); updateComposer(v);
        }
      } catch (e) {
        if (!controller.signal.aborted && !disposed) {
          if (layer==='content' && e.status===404 && v===current) {
            threads=threads.filter(t=>t.id!==v.id); threadsVersion='';
            removedThread('这条对话已移除或无法访问，请重新选择。');
          } else note(layer==='projects'?'project':layer,messageOf(e),true);
        }
      } finally {
        if (requests.get(layer)===token) {
          requests.delete(layer);
          const active = v?.status==='active' || (v?.draft.notice && Date.now()<v.draft.followUntil);
          const interval=layer==='projects' && hosts.some(h=>h.pending)?refreshMs.connecting:
            layer==='content' && active?refreshMs.generating:refreshMs[layer];
          if (!document.hidden && !disposed) timers.set(layer,setTimeout(()=>refresh(layer),interval));
        }
      }
    })();
    return token.promise;
  }
  function persistDraft(v) {
    const {text,retry,unknown}=v.draft;
    save(draftKey(v.scope),(text || retry)?{text,retry,unknown}:null);
  }
  async function send() {
    const v=current;
    if (!v || sendButton.disabled) return;
    const draft=v.draft, text=input.value, same=draft.retry?.text===text;
    const operation=same?draft.retry:{requestId:crypto.randomUUID(),text,...(v.steerId && {expectedTurnId:v.steerId})};
    draft.retry=operation; draft.sending=true; draft.error=''; draft.notice=''; persistDraft(v); updateComposer(v);
    try {
      const response=await post('send',{...v.scope,...operation},life.signal);
      if (response.accepted!==true) throw new Error('服务尚未确认发送，请重试。');
      draft.retry=null; draft.unknown=false; draft.lastSent=text; draft.acceptedTurnId=response.turnId; draft.followUntil=Date.now()+10000;
      draft.notice=response.mode==='steer'?'提示已追加到当前轮。':'已发送，正在等待回复。';
      if (draft.text===text) draft.text='';
      if (current===v && input.value!==draft.text) input.value=draft.text;
    } catch (e) {
      if (definitivelyRejected(e)) draft.retry=null;
      if (e.code==='outcome_unknown') draft.unknown=true;
      draft.error=messageOf(e);
    } finally {
      draft.sending=false; persistDraft(v);
      if (current?.draft===draft && !disposed) {
        if (input.value!==draft.text) input.value=draft.text;
        updateComposer(current); stopLayer('content'); refresh('content'); refresh('threads');
      }
    }
  }
  async function createChat() {
    if (!project || createButton.disabled || createButton.hidden) return;
    const p=project, initialThread=current, selected=scope(), key=keyOf(selected);
    let attempt=creations.get(key);
    const savedKey=storageKey('create/'+key);
    if (!attempt) { attempt={id:crypto.randomUUID()}; creations.set(key,attempt); }
    if (attempt.pending) return;
    attempt.pending=true; attempt.error=''; save(savedKey,{id:attempt.id,unknown:attempt.unknown}); displayProjectHead();
    try {
      const data=await post('createThread',{...selected,requestId:attempt.id},life.signal);
      if (!data.thread?.id) throw new Error('服务尚未确认新对话，请重试。');
      creations.delete(key); save(savedKey,null);
      if (p!==project || disposed) return;
      stopLayer('threads');
      if (!threads.some(t=>t.id===data.thread.id)) threads.unshift(data.thread);
      threadsVersion='';
      if (current===initialThread) { chooseThread(data.thread); input.focus({preventScroll:true}); }
      displayThreads(); refresh('threads');
    } catch (e) {
      attempt.error=messageOf(e);
      if (definitivelyRejected(e)) {
        attempt.unknown=false; attempt.id=crypto.randomUUID(); save(savedKey,null);
      } else if (e.code==='outcome_unknown') {
        attempt.unknown=true; save(savedKey,{id:attempt.id,unknown:true,error:attempt.error});
      }
    } finally { attempt.pending=false; if (p===project && !disposed) displayProjectHead(); }
  }
  function pollAll() { return Promise.all(['projects','threads','content'].map(refresh)); }
  async function manualRefresh() {
    if (manual) return;
    manual=true; refreshButton.disabled=true;
    for (const layer of ['projects','threads','content']) stopLayer(layer);
    try { await pollAll(); } finally { manual=false; refreshButton.disabled=false; }
  }
  const opts={signal:life.signal};
  pList.addEventListener('click',e=>{
    const button=e.target.closest('[data-wb-project]'), host=hosts.find(h=>h.id===button?.dataset.connectionId);
    const item=host?.projects?.find(p=>p.id===button.dataset.wbProject);
    if (item) chooseProject(host,item);
  },opts);
  tList.addEventListener('click',e=>{
    const button=e.target.closest('[data-wb-thread]'), thread=threads.find(t=>t.id===button?.dataset.wbThread);
    if (thread) chooseThread(thread);
  },opts);
  pFilter.addEventListener('input',displayProjects,opts); tFilter.addEventListener('input',displayThreads,opts);
  find('#wb-back-projects').addEventListener('click',toProjects,opts);
  find('#wb-back-threads').addEventListener('click',toThreads,opts);
  refreshButton.addEventListener('click',manualRefresh,opts); createButton.addEventListener('click',createChat,opts);
  find('#wb-resolve-create').addEventListener('click',()=>{
    if (!project) return;
    const key=keyOf(scope()), attempt=creations.get(key);
    if (!attempt?.unknown || attempt.pending) return;
    creations.delete(key); save(storageKey('create/'+key),null); displayProjectHead();
  },opts);
  find('#wb-resolve-send').addEventListener('click',()=>{
    if (!current?.draft.unknown || current.draft.sending) return;
    current.draft.retry=null; current.draft.unknown=false; current.draft.error='';
    persistDraft(current); updateComposer(current); input.focus();
  },opts);
  log.addEventListener('click',e=>{const b=e.target.closest('[data-before]'); if (b && current) older(current,b.dataset.before);},opts);
  log.addEventListener('scroll',()=>{if (current) queueRead(current);},{...opts,passive:true});
  input.addEventListener('input',()=>{
    if (!current) return;
    current.draft.text=input.value; current.draft.error='';
    if (!current.draft.sending && current.draft.retry?.text!==input.value) {
      current.draft.retry=null; current.draft.unknown=false;
    }
    persistDraft(current); updateComposer(current);
  },opts);
  let composing=false;
  input.addEventListener('compositionstart',()=>{composing=true;},opts);
  input.addEventListener('compositionend',()=>{composing=false;},opts);
  input.addEventListener('keydown',event=>{
    if (event.key==='Enter' && !event.shiftKey && !event.isComposing && !composing && event.keyCode!==229) {
      event.preventDefault(); if (!event.repeat) send();
    }
  },opts);
  find('#wb-compose').addEventListener('submit',event=>{event.preventDefault();send();},opts);
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden) {
      for (const layer of ['projects','threads','content']) stopLayer(layer);
      current?.olderController?.abort();
      if (current) clearTimeout(current.readTimer);
    } else { pollAll(); if (current) queueRead(current); }
  },opts);
  window.addEventListener('focus',()=>{if (current) queueRead(current);},opts);
  window.addEventListener('blur',()=>{if (current) clearTimeout(current.readTimer);},opts);
  note('project','正在读取项目…'); refresh('projects');
  return ()=>{
    disposed=true;
    for (const layer of ['projects','threads','content']) stopLayer(layer);
    closeThread(); life.abort(); root.replaceChildren(); root.classList.remove('wb-root'); document.body.classList.remove('wb-page');
  };
}
