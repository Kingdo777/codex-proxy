import { element } from './workbench-render.js';

export function backendManager({root,button,signal,reload}) {
  const dialog=element('dialog','wb-dialog wb-backend-dialog');
  dialog.setAttribute('aria-labelledby','wb-backends-title');
  dialog.innerHTML='<div class="wb-dialog-form"><header><h2 id="wb-backends-title">工作台后端</h2><button class="wb-close" type="button" aria-label="关闭">×</button></header>'+
    '<div id="wb-backends-list" aria-label="可用后端"></div><button type="button" id="wb-backends-retry" class="wb-resolve" hidden>重新读取</button>'+
    '<section class="wb-plugin-upload"><h3>安装后端插件</h3><p>一次上传一个 npm .tgz 整包，可包含多个模块和运行依赖，最大 32 MiB。</p><p>插件在本机以当前用户权限运行，请选择可信来源的文件。</p>'+
    '<label class="wb-dialog-field"><span>插件文件</span><input id="wb-plugin-file" type="file" accept=".tgz"></label>'+
    '<button type="button" class="button" id="wb-plugin-install" disabled>安装插件</button>'+
    '<div class="wb-plugin-links"><a href="/workbench/plugins/guide.md" download="工作台后端接口.md">接口文档</a><a href="/workbench/plugins/backend.d.ts" download="backend.d.ts">类型定义</a><a href="/workbench/plugins/example-backend.tgz" download="example-backend.tgz">下载示例插件</a></div></section>'+
    '<p class="wb-dialog-note" role="status"></p></div>';
  root.append(dialog);
  const get=s=>dialog.querySelector(s), list=get('#wb-backends-list'), file=get('#wb-plugin-file');
  const install=get('#wb-plugin-install'), retry=get('#wb-backends-retry'), close=get('.wb-close'), note=get('[role=status]');
  const opts={signal}, sources={builtin:'内置',configured:'配置文件',installed:'已安装'};
  let active=null, pending=false;
  function result(text,error=false) {
    note.textContent=text; note.classList.toggle('wb-error',error);
  }
  function fileError(f) {
    if (!f) return '请选择插件文件。';
    if (!f.name.toLowerCase().endsWith('.tgz')) return '请选择 npm .tgz 插件包。';
    if (f.size>32*1024*1024) return '插件文件超过 32 MiB，请选择较小的文件。';
    if (!f.size) return '所选插件文件为空。';
    return '';
  }
  function controls() {
    file.disabled=pending; install.disabled=pending || Boolean(fileError(file.files[0]));
    close.disabled=pending; retry.disabled=pending;
    for (const b of list.querySelectorAll('button')) b.disabled=pending;
  }
  function render(data) {
    active=data.active;
    const fragment=document.createDocumentFragment();
    for (const item of data.backends) {
      const row=element('div','wb-backend-row'), description=element('div');
      description.append(element('strong','',item.label || item.id),
        element('small','',[item.id,item.version,sources[item.source]].filter(Boolean).join(' · ')));
      row.append(description);
      if (item.id===active) row.append(element('span','wb-backend-active','使用中'));
      else {
        const select=element('button','button','启用');select.type='button'; select.dataset.wbBackend=item.id;
        select.setAttribute('aria-label','启用'+(item.label || item.id));row.append(select);
      }
      fragment.append(row);
    }
    list.replaceChildren(fragment);
    retry.hidden=true;
  }
  async function request(path,method='GET',body,contentType) {
    const headers={};
    if (contentType) headers['Content-Type']=contentType;
    if (method==='POST' && active) headers['X-Workbench-Backend']=active;
    const res=await fetch('/api/workbench/backends'+path,{method,body,headers,cache:'no-store',
      signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])});
    const data=await res.json().catch(()=>null);
    if (res.status===412) reload();
    if (!res.ok || !data || (data.active!==null && typeof data.active!=='string') || !Array.isArray(data.backends)) {
      throw new Error(data?.error || '无法读取后端列表（HTTP '+res.status+'）。');
    }
    return data;
  }
  async function run(action) {
    if (pending) return;
    pending=true; controls();
    try { await action(); }
    catch(error) {
      if (!signal.aborted) {result(error.name==='TimeoutError'?'请求超时，请重新读取后端列表以核对结果。':error.message,true);retry.hidden=false;}
    } finally {pending=false;if(!signal.aborted)controls();}
  }
  function load() {
    return run(async()=>{
      result('正在读取可用后端…'); const data=await request('');
      render(data);result('');
    });
  }
  button.addEventListener('click',()=>{
    file.value='';list.replaceChildren();retry.hidden=true;dialog.showModal();load();
  },opts);
  close.addEventListener('click',()=>dialog.close(),opts);
  dialog.addEventListener('cancel',event=>{if(pending) event.preventDefault();},opts);
  retry.addEventListener('click',load,opts);
  file.addEventListener('change',()=>{const error=fileError(file.files[0]);result(error,Boolean(error));controls();},opts);
  install.addEventListener('click',()=>run(async()=>{
    const f=file.files[0], error=fileError(f);if(error)throw new Error(error);
    result('正在安装插件…');
    const data=await request('/install','POST',f,'application/octet-stream');
    render(data); file.value=''; result('已安装 '+(data.backends.find(b=>b.id===data.installed)?.label || data.installed)+'。点击“启用”即可切换。');
  }),opts);
  list.addEventListener('click',event=>{
    const id=event.target.closest('[data-wb-backend]')?.dataset.wbBackend;
    if (!id || id===active) return;
    run(async()=>{
      result('正在启用后端…');
      const data=await request('/select','POST',JSON.stringify({id}),'application/json');
      if(data.active!==id) throw new Error('服务尚未确认切换，请重新读取后端列表。');
      reload();
    });
  },opts);
}
