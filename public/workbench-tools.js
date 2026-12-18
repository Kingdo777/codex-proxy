import { element } from './workbench-render.js';

const tokenAt = input => {
  const end=input.selectionStart;
  if (end!==input.selectionEnd) return null;
  const matched=/\$([^\s$]*)$/u.exec(input.value.slice(0,end));
  if (!matched) return null;
  return {start:matched.index,end:end+input.value.slice(end).match(/^[^\s$]*/u)[0].length,query:matched[1].toLowerCase()};
};

export function selectedSkills(draft) {
  const unique=new Map();
  for (const {name,path,start} of draft.mentions || []) {
    if (draft.text.slice(start,start+name.length+1)==='$'+name) unique.set(JSON.stringify([name,path]),{name,path});
  }
  return [...unique.values()];
}

// Keep references anchored to the exact token the user selected, including when
// two installed skills have the same display name. Replacing a token unbinds it.
export function updateMentions(draft,next) {
  if (!draft.mentions?.length) return;
  const old=draft.text;
  let start=0,oldEnd=old.length,newEnd=next.length;
  while (start<oldEnd && start<newEnd && old[start]===next[start]) start++;
  while (oldEnd>start && newEnd>start && old[oldEnd-1]===next[newEnd-1]) {oldEnd--;newEnd--;}
  draft.mentions=draft.mentions.flatMap(ref=>{
    const end=ref.start+ref.name.length+1;
    const pos=end<=start?ref.start:ref.start>=oldEnd?ref.start+newEnd-oldEnd:-1;
    if (pos<0 || next.slice(pos,pos+ref.name.length+1)!=='$'+ref.name ||
        /[\p{L}\p{N}_-]/u.test(next[pos+ref.name.length+1] || '')) return [];
    return [{...ref,start:pos}];
  });
}

export function skillPicker({input,popup,current,post,signal,commit}) {
  let visible=[],active=-1,loadedFor=null,items=null,pending=null,error='',dismissed=null;
  const opts={signal};
  function hide() {
    popup.hidden=true;input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');
    visible=[];active=-1;
  }
  function clear() {
    pending?.abort();pending=null;loadedFor=null;items=null;error='';dismissed=null;hide();
  }
  signal.addEventListener('abort',clear,{once:true});
  function select(index) {
    const v=current(), match=tokenAt(input), item=visible[index];
    if (!v || v!==loadedFor || !match || !item) return;
    const suffix=input.value.slice(match.end);
    const replacement='$'+item.name+(suffix && /^\s/.test(suffix)?'':' ');
    const next=input.value.slice(0,match.start)+replacement+suffix;
    updateMentions(v.draft,next);
    v.draft.mentions=(v.draft.mentions || []).filter(ref=>ref.start!==match.start);
    v.draft.mentions.push({name:item.name,path:item.path,start:match.start});
    input.setRangeText(replacement,match.start,match.end,'end');
    hide(); commit(v); input.focus();
  }
  function highlight(index) {
    const options=popup.querySelectorAll('[role=option]');
    if (!options.length) return;
    active=(index+options.length)%options.length;
    options.forEach((option,i)=>option.setAttribute('aria-selected',String(i===active)));
    input.setAttribute('aria-activedescendant',options[active].id);
    const chosen=options[active], upper=chosen.offsetTop, lower=upper+chosen.offsetHeight;
    if (upper<popup.scrollTop) popup.scrollTop=upper;
    else if (lower>popup.scrollTop+popup.clientHeight) popup.scrollTop=lower-popup.clientHeight;
  }
  function draw(match) {
    const q=match.query, previous=visible[active];
    visible=(items || []).filter(item=>[item.name,item.description,item.path].some(s=>String(s || '').toLowerCase().includes(q)));
    popup.hidden=false; input.setAttribute('aria-expanded','true');popup.replaceChildren();
    if (!visible.length) {
      active=-1;input.removeAttribute('aria-activedescendant');
      popup.append(element('div','wb-skill-note',error || (!items?'正在读取技能…':items.length?'没有匹配的技能':'当前项目没有可用技能')));
      return;
    }
    visible.forEach((item,i)=>{
      const row=element('div','wb-skill-option');row.id='wb-skill-option-'+i;row.dataset.skillIndex=i;row.setAttribute('role','option');
      row.append(element('strong','','$'+item.name));
      if (item.description) row.append(element('span','',item.description));
      row.append(element('small','',item.path)); popup.append(row);
    });
    const old=visible.indexOf(previous);
    highlight(old>=0?old:0);
  }
  async function sync() {
    const v=current(), match=tokenAt(input);
    if (!v || document.activeElement!==input || !match || dismissed===input.value+'@'+input.selectionStart) {hide();return;}
    if (loadedFor!==v) {clear();loadedFor=v;}
    draw(match);
    if (items || pending || error) return;
    const controller=new AbortController();pending=controller;
    try {
      const data=await post('skills',v.scope,controller.signal);
      if (controller.signal.aborted || current()!==v) return;
      items=(data.skills || []).filter(item=>item?.name && item.path);
    } catch (e) {if (!controller.signal.aborted && current()===v) error=e.message;}
    finally {if (pending===controller) pending=null;}
    if (current()===v && !controller.signal.aborted) sync();
  }
  popup.addEventListener('mousedown',e=>e.preventDefault(),opts);
  popup.addEventListener('click',e=>{const row=e.target.closest('[data-skill-index]');if(row) select(Number(row.dataset.skillIndex));},opts);
  input.addEventListener('blur',hide,opts);
  input.addEventListener('click',()=>{dismissed=null;sync();},opts);
  input.addEventListener('keyup',e=>{if (['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) sync();},opts);
  return {clear,hide,input(){error='';dismissed=null;sync();},keydown(e){
    if (popup.hidden || e.isComposing || e.keyCode===229) return false;
    if (e.key==='Escape') {dismissed=input.value+'@'+input.selectionStart;hide();}
    else if (e.key==='ArrowDown' || e.key==='ArrowUp') highlight(active+(e.key==='ArrowDown'?1:-1));
    else if ((e.key==='Enter' || e.key==='Tab') && !e.shiftKey && active>=0) select(active);
    else if (!(e.key==='Enter' && pending && !e.shiftKey)) return false;
    e.preventDefault();return true;
  }};
}
const compactLabels={started:'已开始',inProgress:'正在压缩',completed:'已完成',failed:'失败',interrupted:'已中断',unknown:'状态未确认'};
export function workbenchActions({root,post,signal,manualQueries,current,hosts,hostLabel,storageKey,getSaved,save,onProject,onHost,onRename,onFork}) {
  const dialog=element('dialog','wb-dialog');
  dialog.setAttribute('aria-labelledby','wb-dialog-title');
  dialog.innerHTML='<form class="wb-dialog-form"><header><h2 id="wb-dialog-title"></h2><button type="button" class="wb-close" aria-label="关闭">×</button></header><div class="wb-dialog-body"></div><p class="wb-dialog-note" role="status"></p><footer><button type="button" class="wb-resolve" hidden>已核对，结束本次请求</button><button type="button" class="button wb-again" hidden>重新读取</button><button class="button primary wb-apply" type="submit"></button></footer></form>';
  root.append(dialog);
  const get=s=>dialog.querySelector(s), form=get('form'), body=get('.wb-dialog-body'), note=get('.wb-dialog-note');
  const apply=get('.wb-apply'), again=get('.wb-again'), resolveRequest=get('.wb-resolve');
  const modelButton=root.querySelector('#wb-model'), contextButton=root.querySelector('#wb-context');
  const opts={signal};
  let view=null, timer;
  const compactNumber=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1});
  function modelLabel(model) {
    modelButton.textContent='模型 · '+(model || '未提供');
    modelButton.title=model?'切换模型（当前 '+model+'）':'切换模型';
  }
  function usageLabel(usage) {
    const used=Number.isFinite(usage?.used), limit=Number.isFinite(usage?.limit);
    contextButton.textContent='上下文 · '+(used?compactNumber.format(usage.used)+(limit?' / '+compactNumber.format(usage.limit):' tokens'):'未提供');
    contextButton.title=used?'查看上下文与压缩（'+usage.used.toLocaleString()+(limit?' / '+usage.limit.toLocaleString():'')+' tokens）':'查看上下文与压缩';
  }
  function clearLabels() {
    modelButton.textContent='模型'; modelButton.title='切换模型';
    contextButton.textContent='上下文';contextButton.title='查看上下文与压缩';
  }
  function stopReading() {clearTimeout(timer);view?.reading?.abort();}
  function reset() {
    stopReading(); if(dialog.open) dialog.close();view=null;
    clearLabels();
  }
  dialog.addEventListener('close',()=>{if(!dialog.open) {stopReading();view=null;}},opts);
  signal.addEventListener('abort',reset,{once:true});
  get('.wb-close').addEventListener('click',()=>dialog.close(),opts);
  const titles={createProject:'创建项目',addConnection:'添加远程连接',renameThread:'重命名对话',forkThread:'分叉对话',setModel:'切换模型',compact:'上下文'};
  const verbs={createProject:'创建项目',addConnection:'添加连接',renameThread:'保存名称',forkThread:'创建分叉',setModel:'应用模型',compact:'压缩上下文'};
  function field(label,name,type='text',value='') {
    const wrapper=element('label','wb-dialog-field');
    wrapper.append(element('span','',label));
    const control=element(type==='select'?'select':'input');control.name=name;
    if (type!=='select') {control.type=type;control.value=value;}
    control.required=true;wrapper.append(control);body.append(wrapper);return control;
  }
  function option(select,value,label) {select.add(new Option(label,value));}
  function result(text,bad=false) {note.textContent=text;note.classList.toggle('wb-error',bad);}
  function selectedView(session) {
    return dialog.open && session===view && (!view.scoped || view.thread===current());
  }
  function showContext(data) {
    body.replaceChildren();
    const usage=data.usage, stats=element('dl','wb-context-stats');
    function stat(label,value) {stats.append(element('dt','',label),element('dd','',value));}
    const count=value=>Number.isFinite(value)?value.toLocaleString('zh-CN')+' tokens':'尚未提供';
    stat('已用上下文',count(usage?.used));stat('上下文上限',count(usage?.limit));
    if (data.compactionStatus) stat('压缩状态',compactLabels[data.compactionStatus] || data.compactionStatus);
    body.append(stats);
    if (Number.isFinite(usage?.used) && usage?.limit>0) {
      const meter=element('progress');meter.max=usage.limit;meter.value=usage.used;meter.setAttribute('aria-label','上下文用量');body.append(meter);
    }
    usageLabel(usage);if(data.model) modelLabel(data.model);
  }
  async function load(session) {
    if (!selectedView(session) || session.writing || document.hidden) return;
    stopReading();const controller=new AbortController();session.reading=controller;
    apply.disabled=true;again.disabled=true;result('正在读取…');
    try {
      const isModel=session.action==='setModel';
      const data=await post(isModel?'models':'context',session.thread.scope,controller.signal);
      if (!selectedView(session) || controller.signal.aborted) return;
      if (isModel) {
        body.replaceChildren();const select=field('对话模型','model','select');
        for (const model of data.models || []) option(select,model.id,model.name && model.name!==model.id?model.name+' · '+model.id:model.id);
        if (data.currentModel) {
          if (![...select.options].some(o=>o.value===data.currentModel)) option(select,data.currentModel,data.currentModel);
          select.value=data.currentModel;modelLabel(data.currentModel);
        } else if (data.models?.some(m=>m.isDefault)) select.value=data.models.find(m=>m.isDefault).id;
        apply.disabled=!data.models?.length;result(select.options.length?'':'当前连接没有可选模型。');
      } else {
        showContext(data);const working=['started','inProgress'].includes(data.compactionStatus);
        apply.disabled=working;result(working && manualQueries()?'压缩中，点「重新读取」查看进展。':'');
        if (working && !manualQueries()) timer=setTimeout(()=>load(session),2500);
      }
    } catch(e){ if(selectedView(session) && !controller.signal.aborted) result(e.message,true); }
    finally {if(selectedView(session) && session.reading===controller) {session.reading=null;again.disabled=false;}}
  }
  function open(action) {
    stopReading();
    const scoped=['renameThread','forkThread','setModel','compact'].includes(action), thread=current();
    if (scoped && !thread) return;
    const session={action,thread,scoped};view=session;
    form.reset();body.replaceChildren();result('');
    get('#wb-dialog-title').textContent=titles[action];apply.textContent=verbs[action];apply.disabled=false;
    again.hidden=!['compact','setModel'].includes(action);resolveRequest.hidden=true;
    if (action==='createProject') {
      const select=field('所在主机','connectionId','select');
      for (const host of hosts()) option(select,host.id,hostLabel(host));
      if(thread) select.value=thread.scope.connectionId;
      field('项目名称','name');field('项目绝对路径','path').placeholder='C:\\Projects\\demo 或 /home/me/demo';
      if (!select.options.length) {apply.disabled=true;result('请等主机列表载入后再创建。');}
    } else if (action==='addConnection') {
      field('连接名称','name').maxLength=80;
      field('SSH 目标','target').placeholder='user@host 或 SSH 配置别名';
      const port=field('端口（可选）','port','number');port.required=false;port.min='1';port.max='65535';
    } else if (action==='forkThread') {
      const title=root.querySelector('#wb-chat-title').textContent;
      const location=root.querySelector('#wb-chat-location').textContent;
      body.append(element('strong','wb-fork-title',title),element('span','wb-location',location),
        element('p','wb-fork-help','从这条对话的最新历史创建独立对话，原对话和草稿会保留。两条对话共用同一个工作目录。'));
    } else if (action==='renameThread') field('对话名称','name','text',root.querySelector('#wb-chat-title').textContent);
    if(!dialog.open) dialog.showModal();
    (body.querySelector('input:not([type=number])') || get('.wb-close')).focus();
    if (action==='renameThread') body.querySelector('input').select();
    if (action==='forkThread') apply.focus();
    if (!again.hidden) load(session);
  }
  function writePayload(session) {
    const fields=Object.fromEntries(new FormData(form));
    for (const key of Object.keys(fields)) fields[key]=fields[key].trim();
    if (fields.port) fields.port=Number(fields.port); else delete fields.port;
    return {...(session.scoped && session.thread.scope),...fields};
  }
  async function submit(e) {
    e.preventDefault();const session=view;
    if (!session || session.writing || apply.disabled || !form.reportValidity()) return;
    const args=writePayload(session);
    if (Object.values(args).some(v=>v==='')) {result('请填写完整后再提交。',true);return;}
    const action=session.action, key=storageKey('action/'+action+'/'+JSON.stringify(args));
    if (action==='forkThread' && root.querySelector('#wb-fork').disabled) {
      result('当前对话暂时无法分叉，请等本轮结束后重试。',true);
      return;
    }
    const requestId=getSaved(key) || crypto.randomUUID();save(key,requestId);
    session.writing=true; stopReading();apply.disabled=true;again.disabled=true;resolveRequest.hidden=true;
    for(const input of body.querySelectorAll('select,input')) input.disabled=true;
    result('正在提交…');
    try {
      const data=await post(action,{...args,requestId},signal);
      if (action==='forkThread' && (!data.thread?.id || data.thread.id===args.threadId)) {
        throw Object.assign(new Error('分叉结果待确认，请先刷新项目对话列表。'),{code:'outcome_unknown'});
      }
      save(key,null);
      if (signal.aborted) return;
      if(action==='createProject') onProject(args.connectionId,data.project);
      else if(action==='addConnection') onHost(data.host);
      else if(action==='renameThread') onRename(session.thread,data.thread);
      else if(action==='forkThread') onFork(session.thread,data.thread,selectedView(session));
      else if(action==='setModel' && current()===session.thread) {
        session.thread.modelVersion=(session.thread.modelVersion || 0)+1;
        modelLabel(data.currentModel || args.model);
      }
      if (selectedView(session)) {
        if(action==='compact') {
          const status=data.status;result('上下文压缩'+(compactLabels[status] || status || '已提交')+'。');
          apply.disabled=['started','inProgress'].includes(status);
          if (!manualQueries()) timer=setTimeout(()=>load(session),1200);
        } else dialog.close();
      }
    } catch(e) {
      if (e.status>=400 && e.status<500 && ![408,429].includes(e.status) && e.code!=='outcome_unknown') save(key,null);
      if (selectedView(session)) {
        session.uncertainKey=e.code==='outcome_unknown'?key:null;
        resolveRequest.hidden=!session.uncertainKey;apply.disabled=false;
        const unsupported=action==='forkThread' && e.status===404 && e.message==='工作台操作不存在。';
        result(unsupported?'接收端暂不支持分叉对话，请升级接收端 Codex Proxy。':e.message,true);
      }
    } finally {
      session.writing=false;
      if (selectedView(session)) {
        for(const input of body.querySelectorAll('select,input')) input.disabled=false;
        again.disabled=false;
      }
    }
  }
  form.addEventListener('submit',submit,opts);
  again.addEventListener('click',()=>{if(view)load(view);},opts);
  resolveRequest.addEventListener('click',()=>{
    if(view?.uncertainKey) {save(view.uncertainKey,null);view.uncertainKey=null;resolveRequest.hidden=true;result('已结束本次请求。');}
  },opts);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stopReading();else if(!manualQueries() && view && !again.hidden)load(view);},opts);
  for(const [id,action] of Object.entries({'wb-new-project':'createProject','wb-add-connection':'addConnection','wb-rename':'renameThread','wb-fork':'forkThread','wb-model':'setModel','wb-context':'compact'})) {
    root.querySelector('#'+id).addEventListener('click',()=>open(action),opts);
  }
  async function content(thread,summary,lastTurn) {
    const version=thread.modelVersion || 0, stamp=JSON.stringify([lastTurn?.id,lastTurn?.status]);
    if (summary.model) modelLabel(summary.model);
    if (summary.contextUsage) usageLabel(summary.contextUsage);
    if (manualQueries() || (summary.model && summary.contextUsage) || thread.toolStamp===stamp) return;
    thread.toolStamp=stamp;
    const abort=thread.readsController.signal;
    const stillCurrent=()=>current()===thread && thread.toolStamp===stamp && !abort.aborted;
    let model=summary.model;
    try {
      const data=await post('context',thread.scope,abort);
      if (!stillCurrent()) return;
      if (!thread.summary.contextUsage) usageLabel(data.usage);
      model=thread.summary.model || model || data.model;
      if (model && version===(thread.modelVersion || 0)) modelLabel(model);
    } catch {
      if (!stillCurrent()) return;
      if (!thread.summary.contextUsage) usageLabel(null);
    }
    if (!model && !thread.checkedModel && version===(thread.modelVersion || 0)) {
      thread.checkedModel=true;
      try {
        const data=await post('models',thread.scope,abort);
        if (current()===thread && !abort.aborted && version===(thread.modelVersion || 0)) modelLabel(thread.summary.model || data.currentModel);
      } catch {if(current()===thread && !abort.aborted && version===(thread.modelVersion || 0)) modelLabel(thread.summary.model);}
    }
  }
  return {content,threadChanged(){if(view?.scoped) reset();else clearLabels();}};
}
