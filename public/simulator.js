'use strict';

function mobileMenuExpanded(messages, previouslyExpanded) {
  const divider='\n\n---\n\n';
  for (let i=messages.length-1; i>=0; i--) {
    const message=messages[i];
    if (message.role!=='assistant') continue;
    const start=message.text.lastIndexOf(divider);
    if (start<0) continue;
    const footer=message.text.slice(start+divider.length);
    if (/^\*\*(?:可输入|快捷指令) · 完成提醒 · /.test(footer)) continue;
    if (footer.startsWith('**快捷指令 · ')) return message.scene==='mobile';
    if (footer==='`?` 查看快捷指令' || footer.startsWith('**可输入 · ')) return false;
  }
  return previouslyExpanded;
}

function simulatorResultBlocks(bubble, text) {
  const blocks=[...bubble.children], divider='\n\n---\n\n', at=text.lastIndexOf(divider);
  const footer=at<0 ? '' : text.slice(at+divider.length);
  const hasMenu=/^(?:\*\*(?:可输入|快捷指令) · |`\?` 查看快捷指令)/.test(footer);
  const end=hasMenu ? blocks.findLastIndex(el=>el.tagName==='HR') : blocks.length;
  // Final replies start with one generated heading. A history/detail reply may
  // also have a scene-change prefix before its heading and first divider.
  const headingEnd=text.startsWith('**Codex 回复 · ') ? 0 : blocks.findIndex(el=>el.tagName==='HR');
  if (headingEnd<0) return [];
  return blocks.slice(headingEnd+1,end).filter(el=>el.tagName!=='HR' && el.textContent.trim());
}

function completionShortcuts(action) {
  const items=action.items?.length ? action.items : [{}];
  const labels=items.map(item=>[item.title || '未命名对话',item.projectName].filter(Boolean).join(' · '));
  const seen=new Set(), repeated=new Set();
  for (const label of labels) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  const choices=items.map((item,i)=>{
    const host=item.host || item.connectionId;
    const detail=[host,labels[i]].filter(Boolean).join(' · ');
    const label=items.length===1 ? '查看进展' : repeated.has(labels[i]) ? detail : labels[i];
    return {input:String(i+1), label, description:'查看进展 · '+detail};
  });
  choices.push({input:String(items.length+1), label:'忽略并继续'});
  return choices;
}

function renderSimulator() {
  document.body.classList.add('simulator-page');
  const legacyKey = 'codex-proxy.simulator.sessions.v1';
  const recordPrefix = 'codex-proxy.simulator.session.v2/';
  const selectedKey = 'codex-proxy.simulator.selected.v2';
  const drafts = new Map();
  const sending = new Set();
  const awaitingMenu = new Map();
  const sendErrors = new Map();
  const sessions = new Map();
  let active;

  main.innerHTML = `<section class="page-head"><div><h1>聊天模拟器</h1><p>和办公软件一样，发送消息或输入编号操作当前对话。</p></div></section>
    <section class="card sim-panel" aria-label="办公聊天模拟器">
      <header class="sim-header">
        <div class="sim-identity"><span class="logo" aria-hidden="true"><i></i><b></b></span><div><h2>Codex Proxy 助手</h2><span class="sim-state" id="sim-state" role="status"><i class="dot"></i><span></span></span></div></div>
        <div class="sim-actions"><select id="sim-session" aria-label="切换模拟会话"></select><button type="button" class="button" id="sim-new">新建会话</button></div>
      </header>
      <div class="sim-log" id="sim-log" role="log" aria-label="聊天消息" aria-live="polite" aria-relevant="additions" tabindex="0"></div>
      <div class="sim-notice" id="sim-notice" role="status" hidden></div>
      <form class="sim-compose" id="sim-form">
        <div class="sim-shortcuts" id="sim-shortcuts" role="group" aria-label="快捷指令"></div>
        <div class="sim-composer-box"><textarea id="sim-input" rows="2" aria-label="消息" placeholder="输入菜单编号，或在续聊时发送消息…"></textarea>
        <div class="sim-compose-foot"><small>Enter 发送 · Shift + Enter 换行</small><button class="button primary" id="sim-send" type="submit">发送<i data-icon="arrow"></i></button></div></div>
      </form>
    </section>`;
  paintIcons();
  const log = byId('sim-log'), input = byId('sim-input'), picker = byId('sim-session');
  const sendButton = byId('sim-send'), state = byId('sim-state'), notice = byId('sim-notice');
  const shortcuts = byId('sim-shortcuts');
  const pcShortcuts = [{input:'0',label:'上一级 · 0'},{input:'00',label:'主菜单 · 00'},{input:'/help',label:'使用帮助'}];

  function addSession(record) {
    sessions.set(record.id,record);
    try { localStorage.setItem(recordPrefix+record.id,JSON.stringify(record)); } catch { /* Keep the session in memory when storage is unavailable. */ }
  }
  function makeSession() {
    const session = {id:'sim-'+crypto.randomUUID(),createdAt:Date.now()};
    addSession(session);
    return session.id;
  }
  function rememberRecord(key,value) {
    try {
      const record=JSON.parse(value);
      if (record?.id===key.slice(recordPrefix.length) && Number.isFinite(record.createdAt)) sessions.set(record.id,record);
    } catch { /* Ignore a malformed entry without losing other sessions. */ }
  }
  function updatePicker(selected) {
    const ordered=Array.from(sessions.values()).sort((a,b)=>a.createdAt-b.createdAt || a.id.localeCompare(b.id));
    picker.replaceChildren(...ordered.map((s,i)=>new Option(s.name || '会话 '+(i+1),s.id,false,s.id===selected)));
  }
  function loadSaved() {
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(recordPrefix)) rememberRecord(key,localStorage.getItem(key));
      }
      let legacy;
      try { legacy=JSON.parse(localStorage.getItem(legacyKey)); } catch { /* Existing v2 sessions remain available. */ }
      if (Array.isArray(legacy?.sessions)) {
        legacy.sessions.forEach((s,i)=>{
          if (typeof s?.id==='string' && typeof s.name==='string' && !sessions.has(s.id)) addSession({id:s.id,name:s.name,createdAt:i});
        });
      }
      const selected=sessionStorage.getItem(selectedKey) || localStorage.getItem(selectedKey) || legacy?.selected;
      if (sessions.has(selected)) return selected;
    } catch { /* Browser storage may be unavailable. */ }
    return sessions.keys().next().value || makeSession();
  }
  function renderShortcuts(view) {
    const mobile = view.scene==='mobile', menu = view.menu, completionId = view.completionAction?.id;
    const compact = !completionId && mobile && menu?.collapsed && view.expanded;
    let actions = view.scene==='pc' ? pcShortcuts : [];
    if (completionId) actions = completionShortcuts(view.completionAction);
    else if (mobile) {
      if (!menu || (menu.collapsed && !view.expanded)) actions = [{ input:'?', label:'查看快捷指令' }];
      else actions = menu.actions.filter(action=>/^\d+$/.test(action.input));
    }
    const key = JSON.stringify([view.scene,compact,completionId,actions]);
    if (view.shortcutKey===key) return;
    view.shortcutKey=key;
    shortcuts.classList.toggle('sim-reminder-list',Boolean(completionId && actions.length>2));
    shortcuts.replaceChildren(...actions.map(({input:prompt,label,description})=>{
      const name = (mobile || completionId) && prompt!=='?' ? prompt+' '+label : label;
      const button=make('button','',compact ? prompt : name);
      button.type='button';
      button.dataset.prompt=prompt;
      if (completionId) button.dataset.completionId=completionId;
      if (compact) { button.title=name; button.setAttribute('aria-label',name); }
      if (description) { button.title=description; button.setAttribute('aria-label',prompt+' '+description); }
      return button;
    }));
  }
  function syncComposer() {
    const isSending = sending.has(active.id);
    const menuBusy = isSending || active.menuPending || awaitingMenu.has(active.id);
    for (const button of shortcuts.children) button.disabled = Boolean((active.scene==='mobile' || active.completionAction) && menuBusy);
    sendButton.disabled = isSending || !input.value.trim();
    sendButton.firstChild.textContent = isSending ? '发送中' : '发送';
    const badge = active.readError ? ['error','连接中断'] : isSending ? ['busy','正在发送'] : active.pending ? ['busy','正在处理消息'] : !active.loaded ? ['loading','正在读取会话'] : ['ready','本地会话'];
    state.dataset.state = badge[0];
    state.lastElementChild.textContent = badge[1];
    const feedback = [sendErrors.get(active.id),active.readError].filter(Boolean).join(' ');
    notice.textContent = feedback;
    notice.hidden = !feedback;
  }
  function showEmpty(loaded) {
    log.innerHTML = `<div class="sim-empty"><span class="sim-empty-symbol"><i data-icon="chat"></i></span><h3></h3><p></p></div>`;
    log.querySelector('h3').textContent = loaded ? '从主菜单开始' : '正在读取会话';
    log.querySelector('p').textContent = !loaded ? '正在加载此会话的消息记录。' : active.scene==='mobile'
      ? '点击下方的主菜单按钮开始，或直接发送编号。' : '点「使用帮助」或发送 00，查看主菜单。';
    paintIcons(log);
  }
  function openSession(id) {
    if (active) {
      drafts.set(active.id,input.value);
      clearTimeout(active.timer);
      clearTimeout(active.receiptTimer);
      active.receiptObserver.disconnect();
      active.controller.abort();
    }
    active = {id,after:0,loaded:false,pending:false,reading:false,readAgain:false,readError:'',controller:new AbortController(),timer:null};
    watchReadReceipts(active);
    updatePicker(id);
    input.value = drafts.get(id) || '';
    try {
      sessionStorage.setItem(selectedKey,id);
      localStorage.setItem(selectedKey,id);
    } catch { /* The tab retains its selection in memory. */ }
    showEmpty(false);
    renderShortcuts(active);
    syncComposer();
    readMessages(active);
  }

  function formattedText(container,text) {
    // Build text and a small set of Markdown elements directly in the DOM.
    // Assistant output can contain HTML examples; those remain ordinary text.
    function inline(parent,source) {
      const pattern = /(?<escape>\\[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])|`(?<code>[^`\n]+)`|\*\*(?<strong>(?:\\[^\n]|[^*\\\n]|\*(?!\*))+)\*\*|\[(?<label>(?:\\[^\n]|[^\]\\\n])+)\]\((?<url>https?:\/\/[^\s)]+)\)/g;
      let start = 0;
      for (const match of source.matchAll(pattern)) {
        parent.append(source.slice(start,match.index));
        const token = match[0];
        const {escape,code,strong,label,url:href}=match.groups;
        if (escape) parent.append(escape.slice(1));
        else if (code) parent.append(make('code','',code));
        else if (strong) {
          const element=make('strong');
          inline(element,strong);
          parent.append(element);
        }
        else {
          let url;
          try { url = new URL(href); } catch { /* Leave an invalid link as text. */ }
          if (url && ['https:','http:'].includes(url.protocol)) {
            const link = make('a');
            inline(link,label);
            link.href=url.href; link.target='_blank'; link.rel='noopener noreferrer';
            parent.append(link);
          } else parent.append(token);
        }
        start=match.index+token.length;
      }
      parent.append(source.slice(start));
    }
    function tableCells(line,requirePipe=false) {
      const value=line.trim(), cells=[];
      let cell='', lastPipe=-1;
      for (let i=0; i<value.length; i++) {
        const ch=value[i];
        if (ch==='\\' && i+1<value.length) {
          const next=value[++i];
          cell+=next==='|' ? next : ch+next;
        } else if (ch==='|') {
          if (i>0) cells.push(cell.trim());
          cell=''; lastPipe=i;
        } else cell+=ch;
      }
      if (requirePipe && lastPipe<0) return [];
      if (lastPipe!==value.length-1) cells.push(cell.trim());
      return cells;
    }
    function appendTableRow(section,cells,alignments,tag) {
      const row=make('tr');
      alignments.forEach((align,i)=>{
        const cell=make(tag);
        if (tag==='th') {
          cell.scope='col';
          cell.dataset.column=cells[i];
        }
        if (align) cell.dataset.align=align;
        inline(cell,cells[i] || '');
        row.append(cell);
      });
      section.append(row);
    }
    const lines=text.replace(/\r\n?/g,'\n').split('\n');
    const startsBlock=/^ {0,3}(?:`{3,}|~{3,}|>|#{1,6}(?:\s|$)|[-*+]\s|\d{1,9}[.)]\s|(?:-{3,}|\*{3,}|_{3,})\s*$)/;
    let list=null, code=null, fence='';
    for (let i=0; i<lines.length; i++) {
      const line=lines[i];
      const delimiter=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (code) {
        if (delimiter && delimiter[1][0]===fence[0] && delimiter[1].length>=fence.length && !delimiter[2].trim()) {
          code=null; fence='';
        } else code.append(line+'\n');
        continue;
      }
      if (delimiter && !(delimiter[1][0]==='`' && delimiter[2].includes('`'))) {
        list=null;
        fence=delimiter[1];
        const pre=make('pre'); code=make('code'); pre.append(code); container.append(pre); continue;
      }
      if (/^\s*-{3,}\s*$/.test(line)) {
        list=null;
        container.append(make('hr'));
        continue;
      }
      const separator=lines[i+1];
      if (!startsBlock.test(line) && line.trim() && separator?.includes('-') &&
          (line.includes('|') || separator.includes('|'))) {
        const header=tableCells(line,!separator.includes('|')), rules=tableCells(separator);
        if (rules.length && header.length===rules.length && rules.every(rule=>/^:?-+:?$/.test(rule))) {
          list=null;
          const alignments=rules.map(rule=>rule.startsWith(':') ? (rule.endsWith(':')?'center':'left') : rule.endsWith(':')?'right':'');
          const wrap=make('div','sim-table-wrap'), table=make('table','sim-table');
          if (header[0]==='编号' && header.length>=3) table.classList.add('sim-options-table');
          appendTableRow(table.createTHead(),header,alignments,'th');
          i++;
          while (lines[i+1]?.trim() && !startsBlock.test(lines[i+1])) {
            const body=table.tBodies[0] || table.createTBody();
            appendTableRow(body,tableCells(lines[++i]),alignments,'td');
          }
          wrap.append(table);
          container.append(wrap);
          continue;
        }
      }
      const item=line.match(/^\s*(?:([-*])|(\d+)[.)])\s+(.+)/);
      if (item) {
        const type=item[1]?'ul':'ol';
        if (!list || list.localName!==type) {
          list=make(type);
          if (type==='ol') list.start=Number(item[2]);
          container.append(list);
        }
        const li=make('li'); inline(li,item[3]); list.append(li); continue;
      }
      list=null;
      if (!line.trim()) continue;
      const heading=line.match(/^#{1,6}\s+(.+)/), quote=line.match(/^>\s?(.*)/);
      const el=make(heading?'h3':quote?'blockquote':'p');
      inline(el,heading?.[1] || quote?.[1] || line);
      container.append(el);
    }
  }
  function watchReadReceipts(view) {
    view.receiptTargets=new Map();
    view.visibleTargets=new Set();
    view.receiptObserver=new IntersectionObserver(entries=>{
      if (view!==active) return;
      for (const {target,isIntersecting} of entries) {
        if (isIntersecting && view.receiptTargets.has(Number(target.dataset.readMessage))) view.visibleTargets.add(target);
        else view.visibleTargets.delete(target);
      }
      scheduleReceipts(view);
    }, {root:log});
  }

  function canRead(view) {
    return view===active && view.historyLoaded && document.visibilityState==='visible' && document.hasFocus();
  }

  function scheduleReceipts(view, delay=300) {
    clearTimeout(view.receiptTimer);
    if (canRead(view) && !view.sendingReceipts && view.visibleTargets.size) {
      view.receiptTimer=setTimeout(()=>sendVisibleReceipts(view), delay);
    }
  }

  async function sendVisibleReceipts(view) {
    if (!canRead(view) || view.sendingReceipts) return;
    const area=log.getBoundingClientRect(), ids=new Set();
    for (const node of view.visibleTargets) {
      const rect=node.getBoundingClientRect();
      const height=Math.min(area.bottom,rect.bottom,innerHeight)-Math.max(area.top,rect.top,0);
      const width=Math.min(area.right,rect.right,innerWidth)-Math.max(area.left,rect.left,0);
      if (width>0 && rect.height>0 && height>=Math.min(rect.height,12)) ids.add(Number(node.dataset.readMessage));
      if (ids.size===100) break;
    }
    if (!ids.size) return;
    view.sendingReceipts=true;
    let nextDelay=300;
    try {
      await api('/api/simulator/read', {method:'POST', signal:view.controller.signal, headers:{'Content-Type':'application/json'},
        body:JSON.stringify({sessionId:view.id, messageIds:[...ids]})});
      for (const id of ids) {
        for (const node of view.receiptTargets.get(id)) {
          view.receiptObserver.unobserve(node);
          view.visibleTargets.delete(node);
        }
        view.receiptTargets.delete(id);
      }
    } catch { nextDelay=3000; }
    finally {
      view.sendingReceipts=false;
      scheduleReceipts(view,nextDelay);
    }
  }

  function renderMessage(message,view) {
    const mine=message.role==='user';
    const row=make('article','sim-message'+(mine?' mine':''));
    row.dataset.scene=message.scene==='mobile'?'mobile':'pc';
    const header=make('div','sim-byline'), timestamp=new Date(message.createdAt);
    const time=make('time');
    if (Number.isFinite(timestamp.getTime())) {
      time.dateTime=timestamp.toISOString();
      const options={hour:'2-digit',minute:'2-digit'};
      if (timestamp.toDateString()!==new Date().toDateString()) { options.month='numeric'; options.day='numeric'; }
      time.textContent=timestamp.toLocaleString('zh-CN',options);
    }
    header.append(make('strong','',mine?'我':'Codex Proxy'),time);
    const bubble=make('div','sim-bubble');
    if (mine) bubble.textContent=message.text; else formattedText(bubble,message.text);
    if (!mine && message.canAcknowledge===true) {
      const targets=simulatorResultBlocks(bubble,message.text);
      view.receiptTargets.set(message.id,targets);
      for (const node of targets) {
        node.dataset.readMessage=message.id;
        view.receiptObserver.observe(node);
      }
    }
    row.append(header,bubble);
    return row;
  }
  async function readMessages(view) {
    if (view!==active) return;
    clearTimeout(view.timer);
    if (view.reading) { view.readAgain=true; return; }
    view.reading=true;
    try {
      do {
        view.readAgain=false;
        const confirmation=awaitingMenu.get(view.id);
        const query=new URLSearchParams({sessionId:view.id,after:String(view.after),includeScene:'1'});
        const data=await api('/api/simulator/messages?'+query,{signal:view.controller.signal});
        if (view!==active) return;
        const atBottom=!view.loaded || log.scrollHeight-log.scrollTop-log.clientHeight<64;
        view.readError='';
        const messages=data.messages.filter(m=>m.id>view.after);
        const lastReply=messages.findLast(m=>m.role==='assistant');
        const scene=data.scene || lastReply?.scene || view.scene || 'pc';
        const sceneChanged=scene!==view.scene;
        view.scene=scene;
        view.menu=data.menu;
        view.completionAction=data.completionAction;
        // A GET issued before a POST was accepted cannot unlock that POST's old buttons.
        if (confirmation===awaitingMenu.get(view.id)) {
          view.menuPending=Boolean(data.menuPending || data.hasMore);
          if (!view.menuPending) awaitingMenu.delete(view.id);
        }
        view.expanded=scene==='mobile' && mobileMenuExpanded(messages, !sceneChanged && view.expanded);
        renderShortcuts(view);
        if (messages.length) {
          if (!view.after) log.replaceChildren();
          const fragment=document.createDocumentFragment();
          messages.forEach(m=>fragment.append(renderMessage(m,view)));
          log.append(fragment);
          view.after=messages[messages.length-1].id;
        } else if (!view.after && (!view.loaded || sceneChanged)) showEmpty(true);
        view.loaded=true;
        view.pending=data.pending;
        if (atBottom) log.scrollTop=log.scrollHeight;
        const historyLoaded=!data.hasMore;
        if (view.historyLoaded!==historyLoaded) {
          view.historyLoaded=historyLoaded;
          scheduleReceipts(view);
        }
        if (data.hasMore && messages.length) view.readAgain=true;
        syncComposer();
      } while (view.readAgain);
    } catch (e) {
      if (view!==active || view.controller.signal.aborted) return;
      view.readError='无法读取消息，正在自动重连。'+e.message;
      if (!view.loaded) {
        log.querySelector('.sim-empty h3').textContent='等待连接会话';
        log.querySelector('.sim-empty p').textContent='连接恢复后将自动加载消息记录。';
      }
      syncComposer();
    } finally {
      view.reading=false;
      if (view===active) {
        const delay=document.hidden?5000:view.readError?3000:view.pending?700:1800;
        view.timer=setTimeout(()=>readMessages(view),delay);
      }
    }
  }

  async function sendMessage(value,clearDraft,expectedCompletionId) {
    const view=active;
    if (!value.trim() || sending.has(view.id)) return;
    sending.add(view.id);
    sendErrors.delete(view.id);
    syncComposer();
    try {
      await api('/api/simulator/messages',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId:view.id,text:value,expectedCompletionId})});
      awaitingMenu.set(view.id,Symbol());
      if (clearDraft && active.id===view.id && input.value===value) { input.value=''; drafts.delete(view.id); }
      else if (clearDraft && active.id!==view.id && drafts.get(view.id)===value) drafts.delete(view.id);
      if (active.id===view.id) { active.pending=true; log.scrollTop=log.scrollHeight; }
    } catch (e) {
      if (expectedCompletionId && e.status===409) {
        awaitingMenu.set(view.id,Symbol());
        sendErrors.set(view.id,e.message);
      } else sendErrors.set(view.id,'发送未获确认：'+e.message+'。请核对消息记录后重试。');
    } finally {
      sending.delete(view.id);
      syncComposer();
      if (active.id===view.id) readMessages(active);
    }
  }
  input.addEventListener('input',()=>{
    drafts.set(active.id,input.value);
    syncComposer();
  });
  let composing=false;
  input.addEventListener('compositionstart',()=>{composing=true;});
  input.addEventListener('compositionend',()=>{composing=false;});
  input.addEventListener('keydown',event=>{
    if (event.key==='Enter' && !event.shiftKey && !event.isComposing && !composing && event.keyCode!==229) {
      event.preventDefault();
      if (!event.repeat && !sendButton.disabled) byId('sim-form').requestSubmit();
    }
  });
  byId('sim-form').addEventListener('submit',event=>{ event.preventDefault(); sendMessage(input.value,true); });
  byId('sim-new').onclick=()=>{openSession(makeSession()); input.focus();};
  picker.onchange=()=>openSession(picker.value);
  shortcuts.onclick=event=>{
    const button=event.target.closest('button[data-prompt]');
    if (!button || button.disabled) return;
    if (button.dataset.completionId) { sendMessage(button.dataset.prompt,false,Number(button.dataset.completionId)); return; }
    if (active.scene==='mobile') { sendMessage(button.dataset.prompt,false); return; }
    input.value = button.dataset.prompt;
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input'));
    input.focus();
  };
  document.addEventListener('visibilitychange',()=>{ scheduleReceipts(active); if (!document.hidden) readMessages(active); });
  window.addEventListener('focus',()=>scheduleReceipts(active));
  window.addEventListener('blur',()=>clearTimeout(active.receiptTimer));
  log.addEventListener('scroll',()=>scheduleReceipts(active),{passive:true});
  window.addEventListener('storage',event=>{
    if (event.key?.startsWith(recordPrefix) && event.newValue) {
      rememberRecord(event.key,event.newValue);
      updatePicker(active.id);
    }
  });
  openSession(loadSaved());
}
