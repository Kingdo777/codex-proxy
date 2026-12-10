import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const edge = join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe');
const assets = new Set(['index.html','styles.css','app.js','simulator.css','simulator.js','workbench.js','workbench-tools.js','workbench-render.js','workbench.css']);
async function until(fn, message) {
  const stop = Date.now()+10000;
  let last;
  do {
    try { if ((last = await fn())) return last; } catch (error) { last = error.message; }
    await delay(60);
  } while (Date.now()<stop);
  throw new Error(message+' ('+String(last)+')');
}

async function openBrowser(t) {
  const profile = await mkdtemp(join(tmpdir(),'workbench-edge-'));
  const browser = spawn(edge,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run',
    '--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore',windowsHide:true});
  let socket;
  t.after(async () => {
    socket?.close();
    if (browser.exitCode===null) browser.kill();
    await rm(profile,{recursive:true,force:true,maxRetries:5,retryDelay:250}).catch(()=>{});
  });
  const port = await until(async () => Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]),'Edge debug port');
  const target = await until(async () => (await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page'),'Edge tab');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  let counter=0;
  const pending=new Map();
  socket.onmessage = ({data}) => {
    const result=JSON.parse(data), wait=pending.get(result.id);
    if (wait) {
      pending.delete(result.id);
      if (result.error) wait.reject(Error(result.error.message)); else wait.resolve(result.result);
    }
  };
  const command = (method,params={}) => {
    const id=++counter, wait=Promise.withResolvers();
    pending.set(id,wait); socket.send(JSON.stringify({id,method,params})); return wait.promise;
  };
  const evalJs = async expression => {
    const result=await command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  await command('Page.enable');
  return {command,evalJs,tabId:target.id,resize:(width,height)=>command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false})};
}

test('workbench in Edge keeps host, pagination, sends, visible read receipts and drafts scoped to the selection',
  {skip:!existsSync(edge),timeout:90000}, async t => {
  let backend='fixture-a', uncertainCreateId, failSend=true, holdSlow=true, pendingHost=false, archived=false;
  let created=false, running=false, observed=true, prior=true, hiddenArrival=false, turnText='清单的结论';
  let listIncludesCreated=false, createdContentMissing=true, firstText='', holdList;
  const firstSend=Promise.withResolvers(), slow=Promise.withResolvers(), requests=[];
  const project={id:'shared', name:'演示项目',path:'/demo/project',canCreateThread:true};
  const handoff={id:'handoff',name:'交付项目',path:'/demo/handoff',canCreateThread:false};
  const hosts=()=>[{id:'local',name:'本机',kind:'local',projects:[{...project,canCreateThread:false}]},
    {id:'ubuntu',name:'开发机',kind:'wsl',...(pendingHost&&{pending:true}),projects:pendingHost?[]:[project,handoff]},
    {id:'other',name:'开发机',kind:'ssh',projects:[{...project,canCreateThread:false}]}];
  const stable = {id:'stable',title:'发布清单',status:'idle'}, waitThread={id:'slow',title:'延迟响应',status:'idle'};
  const newThread = {id:'created',title:'新对话',status:'idle'};
  const list=()=>[...(!archived?[stable]:[]),waitThread,...(created?[newThread]:[])];
  const server = createServer(async (req,res) => {
    try {
      const path=new URL(req.url,'http://localhost').pathname;
      if (!path.startsWith('/api/workbench/')) {
        const name=path==='/workbench'?'index.html':path.slice(1);
        if (!assets.has(name)) {res.writeHead(404);res.end();return;}
        const data=await readFile(new URL('../public/'+name,import.meta.url));
        res.setHeader('Content-Type',name.endsWith('.js')?'text/javascript; charset=utf-8':name.endsWith('.css')?'text/css':'text/html; charset=utf-8');
        res.end(data); return;
      }
      const action=path.split('/').at(-1);
      let raw=''; for await(const chunk of req) raw+=chunk;
      const args=JSON.parse(raw), selected=req.headers['x-workbench-backend'];
      requests.push({action,args,selected});
      const reply=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','X-Workbench-Backend':backend});res.end(JSON.stringify(data));};
      if (selected && selected!==backend) {reply(412,{error:'已切换后端'});return;}
      if (action==='projects') {reply(200,{hosts:hosts()});return;}
      const mainProject = args.connectionId==='ubuntu' && args.projectId==='shared';
      if (!['local','ubuntu','other'].includes(args.connectionId) ||
          (args.projectId!=='shared' && !(args.projectId==='handoff' && args.connectionId==='ubuntu'))) {
        reply(404,{error:'主机或项目不匹配'});return;
      }
      if (action==='threads') {
        const threads=mainProject?list().filter(t=>t.id!=='created' || listIncludesCreated):[stable];
        if (mainProject && holdList) {
          const {started,release}=holdList;holdList=null;started.resolve();await release.promise;
        }
        reply(200,{threads});return;
      }
      if (action==='createThread') {
        uncertainCreateId??=args.requestId;
        if (args.requestId===uncertainCreateId) {
          reply(409,{error:'创建结果待确认',code:'outcome_unknown'});return;
        }
        created=true;reply(200,{thread:newThread});return;
      }
      if (action==='read') {reply(200,{acknowledged:true});return;}
      if (action==='send') {
        if (args.threadId==='created') {
          await firstSend.promise;
          firstText=args.text; reply(200,{accepted:true,mode:'start',turnId:'first-turn'});return;
        }
        if (failSend) { failSend=false;reply(503,{error:'临时不可用'});return; }
        running=true;reply(200,{accepted:true,mode:args.expectedTurnId?'steer':'start',turnId:'live'});return;
      }
      if (action==='content') {
        if (!mainProject) {
          reply(200,{thread:stable,turns:[{id:'latest',status:'completed',userText:'这台主机',assistantText:'当前回复来自 '+args.connectionId+'/'+args.projectId}],hasMore:false});return;
        }
        if (args.threadId==='slow' && holdSlow) await slow.promise;
        if (args.threadId==='created') {
          if (createdContentMissing) {reply(404,{error:'新会话未进入索引'});return;}
          reply(200,{thread:newThread,turns:firstText?[{id:'first-turn',status:'completed',userText:firstText,assistantText:'已收到第一条消息。'}]:[],hasMore:false});return;
        }
        if (args.threadId==='stable' && archived) {reply(404,{error:'已归档'});return;}
        const thread=list().find(x=>x.id===args.threadId), isStable=thread?.id==='stable';
        let turns=[];
        if (thread?.id==='slow') turns=[{id:'slow-reply',status:'completed',userText:'慢请求',assistantText:'另一对话的回复'}];
        if (isStable && args.beforeTurnId) {
          turns=[{id:'old',status:'completed',userText:'旧材料',assistantText:'位于上方的结论'}];
        } else if (isStable) {
          turns=[{id:'first',status:'completed',userText:'初版',assistantText:'靠近顶部的已完成回复'},
            {id:'long',status:'completed',userText:'请核验',assistantText:turnText+'\n\n'+'独立行\n'.repeat(55)+'<img src=x onerror=alert(1)>'},
            {id:'latest',status:'completed',userText:'还有什么？',assistantText:'**已核验**，可以发布。'}];
        }
        if (running && isStable && !args.beforeTurnId) turns.push({id:'live',status:'inProgress',userText:'进行中',assistantText:'分段响应',progress:'正在读取文件',liveTextPartial:true});
        if (hiddenArrival && isStable && !args.beforeTurnId) turns.push({id:'mobile-unseen',status:'completed',userText:'手机导航',assistantText:'仅在正文可见后确认'});
        reply(200,{thread:{...thread,status:running&&isStable?(observed?'active':'unknown'):'idle'},turns,hasMore:Boolean(isStable && !args.beforeTurnId && prior)});return;
      }
      reply(400,{error:'unknown action'});
    } catch (error) { res.writeHead(500);res.end(String(error)); }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{holdSlow=false;slow.resolve();firstSend.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const {command,evalJs,resize,tabId}=await openBrowser(t);
  const inPage=(expression)=>until(()=>evalJs(expression),expression);
  const click=selector=>evalJs('document.querySelector('+JSON.stringify(selector)+').click()');
  const element=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const hostRow=id=>'[data-wb-host="'+id+'"]';
  const projectRow=(connection,projectId='shared')=>'[data-wb-project="'+projectId+'"][data-connection-id="'+connection+'"]';
  const threadRow=(connection,id,projectId='shared')=>'[data-wb-thread="'+id+'"][data-project-id="'+projectId+'"][data-connection-id="'+connection+'"]';
  const createRow='[data-wb-create="shared"][data-connection-id="ubuntu"]';
  const projectChildren=element(projectRow('ubuntu'))+'.closest(".wb-project")';
  const createNote=projectChildren+'.querySelector(".wb-create-note")';
  const resolveCreate=projectChildren+'.querySelector("[data-wb-resolve-create]")';
  async function expand(selector) {
    await inPage(element(selector));
    if (await evalJs(element(selector)+'.getAttribute("aria-expanded")!=="true"')) await click(selector);
    await inPage(element(selector)+'?.getAttribute("aria-expanded")==="true"');
  }
  const type=value=>evalJs('(()=>{const input=document.getElementById("wb-input");input.value='+JSON.stringify(value)+';input.dispatchEvent(new Event("input",{bubbles:true}));})()');
  const records=action=>requests.filter(call=>call.action===action);
  const base='http://127.0.0.1:'+server.address().port;
  await resize(1440,900); await command('Page.navigate',{url:base+'/workbench'}); await command('Page.bringToFront');
  await inPage('document.querySelectorAll(".wb-tree [data-wb-host]").length===3');
  await inPage('document.querySelector("#wb-chat-empty").offsetWidth>0');
  assert.equal(records('read').length,0);
  assert.equal(records('threads').length,0);
  await expand(hostRow('local')); await expand(projectRow('local')); await inPage(element(threadRow('local','stable')));
  assert.equal(await evalJs('!!document.querySelector(\'[data-wb-create="shared"][data-connection-id="local"]:not([hidden])\')'),false);
  await click(threadRow('local','stable')); await inPage('document.querySelector("#wb-transcript").textContent.includes("当前回复来自 local")');
  await until(()=>records('read').some(x=>x.args.connectionId==='local' && x.args.turnId==='latest'),'local receipt');
  await type('本机未发送');
  await expand(hostRow('other')); await expand(projectRow('other'));
  await inPage(element(threadRow('other','stable')));
  assert.equal(await evalJs(element(threadRow('local','stable'))+'.getAttribute("aria-current")'),'page');
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'本机未发送');
  await click(threadRow('other','stable')); await inPage('document.querySelector("#wb-transcript").textContent.includes("当前回复来自 other")');
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'');
  await until(()=>records('read').some(x=>x.args.connectionId==='other' && x.args.turnId==='latest'),'other SSH receipt');
  await expand(hostRow('ubuntu')); await expand(projectRow('ubuntu'));
  await expand(projectRow('ubuntu','handoff'));
  for (const id of ['local','other','ubuntu']) assert.equal(await evalJs(element(projectRow(id))+'.getAttribute("aria-expanded")'),'true');
  assert.equal(await evalJs(element(threadRow('other','stable'))+'.getAttribute("aria-current")'),'page');
  await inPage(element(threadRow('ubuntu','stable','handoff'))); await click(threadRow('ubuntu','stable','handoff'));
  await inPage('document.querySelector("#wb-transcript").textContent.includes("ubuntu/handoff")');
  await until(()=>records('read').some(x=>x.args.connectionId==='ubuntu' && x.args.projectId==='handoff' && x.args.turnId==='latest'),'second project receipt');
  await type('仅属交付项目');
  await click(hostRow('local'));
  await inPage(element(hostRow('local'))+'.getAttribute("aria-expanded")==="false"');
  assert.equal(await evalJs('document.querySelector("#wb-transcript").textContent.includes("ubuntu/handoff")'),true);
  const searchTree = value => evalJs('(()=>{const input=document.querySelector("#wb-tree-filter");input.value='+JSON.stringify(value)+';input.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await searchTree('发布清单');
  await inPage(element(threadRow('local','stable')));
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'仅属交付项目');
  await searchTree('');
  await inPage(element(hostRow('local'))+'.getAttribute("aria-expanded")==="false" && !'+element(threadRow('local','stable')));
  await expand(hostRow('local')); await expand(projectRow('local'));
  await inPage(element(createRow)); await inPage(element(threadRow('ubuntu','slow')));
  await click(threadRow('ubuntu','slow'));
  await until(()=>records('content').some(x=>x.args.threadId==='slow'),'slow request started');
  await click(threadRow('ubuntu','stable'));
  await inPage('document.querySelector("#wb-transcript strong")?.textContent==="已核验"');
  holdSlow=false;slow.resolve();await delay(100);
  assert.equal(await evalJs('document.querySelector("#wb-transcript").textContent.includes("另一对话的回复")'),false);
  assert.equal(await evalJs('document.querySelector("#wb-transcript img")'),null);
  assert.equal(await evalJs('document.querySelector(".wb-tree").offsetWidth>0 && document.querySelector(".wb-chat").offsetWidth>0'),true);
  await until(()=>records('read').some(x=>x.args.connectionId==='ubuntu' && x.args.projectId==='shared' && x.args.turnId==='latest'),'visible latest receipt');
  assert.ok(!records('read').some(x=>x.args.turnId==='first'));
  assert.ok(records('read').every(x=>x.args.threadId==='stable'));
  assert.deepEqual([...new Set(records('read').map(x=>x.args.connectionId))].sort(),['local','other','ubuntu']);
  await type('发布草稿');
  await evalJs('document.querySelector("#wb-input").setSelectionRange(1,2)');
  await click('#wb-refresh'); await inPage('!document.querySelector("#wb-refresh").disabled');
  assert.equal(records('projects').at(-1).args.refresh,true);
  assert.deepEqual(await evalJs('[document.querySelector("#wb-input").value,document.querySelector("#wb-input").selectionStart,document.querySelector("#wb-input").selectionEnd]'),['发布草稿',1,2]);
  await evalJs('document.querySelector("#wb-transcript").scrollTop=0');
  await until(()=>records('read').some(x=>x.args.turnId==='first'),'offscreen result acknowledged only after scroll');
  await click('[data-before]'); prior=false;
  await inPage('document.querySelectorAll("[data-round]").length===4');
  assert.deepEqual(await evalJs('Array.from(document.querySelectorAll("[data-round]"),x=>x.dataset.round)'),['old','first','long','latest']);
  const beforeTop=await evalJs('document.querySelector("[data-round=long]").getBoundingClientRect().top');
  turnText='清单的后续结论';await click('#wb-refresh');await inPage('document.querySelector("#wb-transcript").textContent.includes("后续结论")');
  assert.ok(Math.abs((await evalJs('document.querySelector("[data-round=long]").getBoundingClientRect().top'))-beforeTop)<3);
  await click('#wb-send');await inPage('document.querySelector("#wb-send-note").textContent==="临时不可用"');
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'发布草稿');
  await click('#wb-send');await inPage('document.querySelector("#wb-transcript").textContent.includes("仅显示接入后")');
  assert.equal(records('send')[0].args.requestId,records('send')[1].args.requestId);
  assert.equal(records('send')[1].args.expectedTurnId,undefined);
  await type('追加摘要');await inPage('document.querySelector("#wb-send").textContent==="追加提示"');await click('#wb-send');
  await until(()=>records('send').length===3,'steer request');
  assert.equal(records('send').at(-1).args.expectedTurnId,'live');
  assert.ok(records('send').every(x=>x.args.connectionId==='ubuntu' && x.args.projectId==='shared' && x.args.threadId==='stable'));
  assert.ok(requests.filter(x=>x.action!=='projects').every(x=>x.selected==='fixture-a'));
  const other=await command('Target.createTarget',{url:'about:blank',background:false});
  await command('Target.activateTarget',{targetId:other.targetId});
  await inPage('document.hidden && !document.hasFocus()');
  const hiddenCount=records('content').length;
  await delay(1850);assert.equal(records('content').length,hiddenCount);
  await command('Target.activateTarget',{targetId:tabId});await command('Page.bringToFront');
  await command('Target.closeTarget',{targetId:other.targetId});
  await inPage('!document.hidden && document.hasFocus()');
  await until(()=>records('content').length>hiddenCount,'polling resumed on visibility change');
  observed=false; await click('#wb-refresh');
  await inPage('document.querySelector("#wb-transcript").textContent.includes("记录未确认结束") && document.querySelector("#wb-send").textContent==="发送"');
  await inPage('!document.querySelector("#wb-send").textContent.includes("中")');
  await type('保留现有项目草稿');
  await click(createRow);await inPage(createNote+'?.textContent==="创建结果待确认"');
  await click(createRow);await inPage(createNote+'?.textContent==="创建结果待确认" && '+resolveCreate+'?.offsetWidth>0');
  assert.equal(records('createThread')[0].args.requestId,records('createThread')[1].args.requestId);
  await evalJs(resolveCreate+'.click()');assert.equal(records('createThread').length,2);
  await inPage('!'+createNote+'?.textContent');
  const oldList={started:Promise.withResolvers(),release:Promise.withResolvers()};holdList=oldList;
  t.after(()=>oldList.release.resolve());
  await click('#wb-refresh');await oldList.started.promise;
  await click(createRow);await inPage('document.activeElement.id==="wb-input" && document.querySelector("#wb-chat-title").textContent==="新对话"');
  oldList.release.resolve();
  assert.notEqual(records('createThread')[2].args.requestId,uncertainCreateId);
  assert.ok(records('createThread').every(x=>x.args.connectionId==='ubuntu' && x.args.projectId==='shared'));
  await type('新会话的第一条');
  await inPage('document.querySelector("#wb-content-note").textContent.includes("同步")');
  assert.equal(await evalJs('document.querySelector(".wb-layout").dataset.step'),'content');
  createdContentMissing=false; await click('#wb-refresh');
  await inPage('!document.querySelector("#wb-send").disabled && !document.querySelector("#wb-refresh").disabled');
  await command('Page.reload');
  await inPage('document.querySelector("#wb-input")?.value==="新会话的第一条" && !document.querySelector("#wb-send").disabled');
  await click('#wb-send');
  await until(()=>records('send').some(x=>x.args.threadId==='created'),'first message sent to the new thread');
  await click('#wb-refresh'); await inPage('!document.querySelector("#wb-refresh").disabled');
  assert.equal(await evalJs(element(threadRow('ubuntu','created'))+'.getAttribute("aria-current")'),'page');
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'新会话的第一条');
  firstSend.resolve();
  await inPage('document.querySelector("#wb-transcript").textContent.includes("已收到第一条消息")');
  assert.deepEqual(records('send').filter(x=>x.args.threadId==='created').map(x=>[x.args.connectionId,x.args.projectId,x.args.text]),[['ubuntu','shared','新会话的第一条']]);
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'');
  listIncludesCreated=true;await click('#wb-refresh');await inPage('!document.querySelector("#wb-refresh").disabled');
  // Advance only the isolated browser's wall clock past the new-thread indexing window.
  // A persistent 404 must then remove even this recently-created conversation.
  await evalJs('window.fixtureNow=Date.now;Date.now=()=>window.fixtureNow()+60000;');
  createdContentMissing=true; listIncludesCreated=false;
  await click('#wb-refresh');
  await inPage('document.querySelector(".wb-layout").dataset.step==="tree" && !'+element(threadRow('ubuntu','created')));
  await evalJs('Date.now=window.fixtureNow;delete window.fixtureNow');
  await click(threadRow('ubuntu','stable'));
  await inPage('document.querySelector("#wb-input").value==="保留现有项目草稿" && document.querySelector("#wb-transcript [data-round]")');
  for (const [width,height] of [[390,820],[320,568]]) {
    await resize(width,height);
    assert.deepEqual(await evalJs('[document.documentElement.scrollWidth,document.documentElement.scrollHeight,document.querySelector(".wb-tree").offsetWidth]'),[width,height,0]);
    assert.ok(await evalJs('document.querySelector("#wb-transcript").clientHeight>60 && document.querySelector("#wb-send").getBoundingClientRect().bottom<=innerHeight'));
  }
  await click('#wb-back-tree');await inPage('document.querySelector(".wb-tree").offsetWidth>0 && document.querySelector(".wb-chat").offsetWidth===0');
  assert.equal(await evalJs('document.querySelector(".wb-layout").dataset.step'),'tree');
  for (const id of ['local','other','ubuntu']) assert.equal(await evalJs(element(projectRow(id))+'.getAttribute("aria-expanded")'),'true');
  assert.equal(await evalJs(element(projectRow('ubuntu','handoff'))+'.getAttribute("aria-expanded")'),'true');
  assert.equal(await evalJs(element(threadRow('ubuntu','stable'))+'.getAttribute("aria-current")'),'page');
  running=false;hiddenArrival=true;
  await click('#wb-refresh');await inPage('!document.querySelector("#wb-refresh").disabled');
  await delay(250);
  assert.equal(records('read').some(x=>x.args.turnId==='mobile-unseen'),false);
  await click(threadRow('local','stable')); await inPage('document.querySelector("#wb-input").value==="本机未发送"');
  await click('#wb-back-tree'); await click(threadRow('ubuntu','stable','handoff'));
  await inPage('document.querySelector("#wb-input").value==="仅属交付项目"');
  await click('#wb-back-tree'); await click(threadRow('ubuntu','stable'));
  await inPage('document.querySelector("#wb-input").value==="保留现有项目草稿"');
  await inPage('document.querySelector("[data-round=mobile-unseen]")');
  await evalJs('document.querySelector("#wb-transcript").scrollTop=document.querySelector("#wb-transcript").scrollHeight');
  await until(()=>records('read').some(x=>x.args.connectionId==='ubuntu' && x.args.turnId==='mobile-unseen'),'mobile content became visible');
  pendingHost=true;await click('#wb-refresh');await inPage('document.querySelector("#wb-tree-list").textContent.includes("正在连接")');
  assert.equal(await evalJs('document.querySelector(".wb-layout").dataset.step'),'content');
  pendingHost=false;await inPage(element(projectRow('ubuntu')));
  archived=true;await click('#wb-refresh');await inPage('document.querySelector(".wb-layout").dataset.step==="tree" && !'+element(threadRow('ubuntu','stable')));
  assert.equal(await evalJs('document.querySelector(".wb-chat").offsetWidth'),0);
  await click(threadRow('ubuntu','slow'));await inPage('document.querySelector("#wb-transcript").textContent.includes("另一对话的回复")');
  await type('仅属旧后端');backend='fixture-b';await click('#wb-refresh');
  await inPage('document.querySelector(".wb-layout")?.dataset.step==="tree" && '+element(hostRow('ubuntu')));
  await expand(hostRow('ubuntu'));await expand(projectRow('ubuntu'));await inPage(element(threadRow('ubuntu','slow')));
  await click(threadRow('ubuntu','slow'));await inPage('document.querySelector("#wb-transcript").textContent.includes("另一对话的回复")');
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'');
});
test('workbench actions and skill references follow the actual project and conversation in Edge',
  {skip:!existsSync(edge),timeout:60000},async t=>{
  const requests=[],late=Promise.withResolvers();
  let name='发布检查',model='codex-standard',usage={used:149000,limit:160000},compact=null,tryProject=true,live=false;
  const hosts=[{id:'local',name:'本机',kind:'local',projects:[{id:'alpha',name:'示例工作区',canCreateThread:true}]}];
  const available=[{name:'review',path:'/skills/a/review',description:'审查资料 A'},{name:'review',path:'/skills/b/review',description:'审查资料 B'}];
  const chat=id=>({id,title:id==='first'?name:'第二条对话',status:'idle'});
  const server=createServer(async(req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if(!path.startsWith('/api/workbench/')) {
      const asset=path==='/workbench'?'index.html':path.slice(1);
      if(!assets.has(asset)){res.writeHead(404);res.end();return;}
      res.setHeader('content-type',asset.endsWith('.js')?'text/javascript':asset.endsWith('.css')?'text/css':'text/html; charset=utf-8');
      res.end(await readFile(new URL('../public/'+asset,import.meta.url)));return;
    }
    let raw='';for await(const part of req)raw+=part;
    const action=path.split('/').at(-1), data=JSON.parse(raw); requests.push({action,data});
    function reply(result,status=200){res.writeHead(status,{'Content-Type':'application/json','X-Workbench-Backend':'action-fixture'});res.end(JSON.stringify(result));}
    if(action==='projects') reply({hosts});
    else if(action==='threads') reply({threads:data.projectId==='alpha'?['first','second'].map(chat):[]});
    else if(action==='content') {
      const active=live && data.threadId==='first';
      reply({thread:{...chat(data.threadId),status:active?'active':'idle',model,contextUsage:usage},
        turns:active?[{id:'native-id',status:'inProgress',userText:'已接收',assistantText:'正在处理'}]:[],hasMore:false});
    }
    else if(action==='models') reply({models:[{id:'codex-standard',name:'标准'},{id:'codex-fast',name:'快速'}],currentModel:model});
    else if(action==='context') reply({model,usage,compactionStatus:compact});
    else if(action==='setModel'){model=data.model;reply({currentModel:model});}
    else if(action==='renameThread'){name=data.name;reply({thread:chat(data.threadId)});}
    else if(action==='compact'){compact='completed';usage={used:12000,limit:160000};reply({status:'completed'});}
    else if(action==='skills'){
      if(data.threadId==='second') {await late.promise;reply({skills:[]});} else reply({skills:available});
    } else if(action==='createProject'){
      if(tryProject){tryProject=false;reply({error:'临时无法创建项目'},503);return;}
      const project={id:'new-project',name:data.name,path:data.path,canCreateThread:true};
      hosts[0].projects.push(project);reply({project});
    } else if(action==='addConnection'){
      const host={id:'new-ssh',name:data.name,kind:'ssh',projects:[]};hosts.push(host);reply({host});
    } else if(action==='send'){live=true;reply({accepted:true,mode:data.expectedTurnId?'steer':'start',turnId:'native-id'});}
    else reply({error:'未知操作'},400);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{late.resolve();server.closeAllConnections();await new Promise(r=>server.close(r));});
  const {command,evalJs,resize}=await openBrowser(t), $=s=>'document.querySelector('+JSON.stringify(s)+')';
  const wait=expr=>until(()=>evalJs(expr),expr), click=s=>evalJs($(s)+'.click()');
  const enter=(s,value)=>evalJs('(()=>{const e='+$(s)+';e.focus();e.value='+JSON.stringify(value)+';e.dispatchEvent(new Event("input",{bubbles:true}));})()');
  const key=key=>evalJs('(()=>{const e='+$('#wb-input')+';e.dispatchEvent(new KeyboardEvent("keydown",{key:'+JSON.stringify(key)+',bubbles:true,cancelable:true}));})()');
  const dialog='.wb-dialog', apply='.wb-dialog .wb-apply', close='.wb-dialog .wb-close';
  await resize(1280,850);await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/workbench'});await command('Page.bringToFront');
  await wait($('[data-wb-project=alpha]'));await click('[data-wb-project=alpha]');
  await wait($('[data-wb-thread=first]'));await click('[data-wb-thread=first]');
  await wait($('#wb-model')+'.textContent.includes("codex-standard") && '+$('#wb-context')+'.textContent.includes("149K / 160K")');
  assert.equal(requests.filter(x=>x.action==='models').length,0);
  await click('#wb-rename');await enter('input[name=name]','周报审核');await click(apply);
  await wait($('#wb-chat-title')+'.textContent==="周报审核" && !'+$(dialog)+'.open');
  await click('#wb-model');await wait($('select[name=model]')+'?.value==="codex-standard"');
  await enter('select[name=model]','codex-fast');await click(apply);await wait($('#wb-model')+'.textContent.includes("codex-fast") && !'+$(dialog)+'.open');
  await click('#wb-context');await wait($('.wb-context-stats')+'?.textContent.includes("149,000")');
  await click(apply);await wait($('.wb-context-stats')+'?.textContent.includes("12,000") && '+$('.wb-context-stats')+'.textContent.includes("已完成")');await click(close);
  await click('#wb-new-project');await enter('input[name=name]','文档示例');await enter('input[name=path]','C:/demo/doc');await click(apply);
  await wait($('.wb-dialog-note')+'.textContent.includes("临时无法")');await click(apply);
  await wait($('[data-wb-project=new-project]'));assert.equal(requests.filter(r=>r.action==='createProject')[0].data.requestId,requests.filter(r=>r.action==='createProject')[1].data.requestId);
  await click('#wb-add-connection');await enter('input[name=name]','测试 SSH');await enter('input[name=target]','demo@sample');await enter('input[name=port]','2200');await click(apply);
  await wait($('[data-wb-host=new-ssh]'));assert.equal(requests.find(r=>r.action==='addConnection').data.port,2200);
  assert.equal(await evalJs($('#wb-chat-title')+'.textContent'),'周报审核');
  await click('[data-wb-thread=second]');await enter('#wb-input','$rev');
  await wait($('.wb-skill-note')+'?.textContent.includes("正在读取")');
  await click('[data-wb-thread=first]');await enter('#wb-input','请用 $rev');
  await wait('document.querySelectorAll("#wb-skills [role=option]").length===2');
  late.resolve();await delay(60);
  assert.equal(await evalJs('document.querySelectorAll("#wb-skills [role=option]").length'),2);
  await key('ArrowDown');await key('Enter');
  assert.equal(await evalJs($('#wb-input')+'.value'),'请用 $review ');
  await enter('#wb-input','请用 $review 和 $/skills/a');
  await wait('document.querySelectorAll("#wb-skills [role=option]").length===1');
  const point=await evalJs('(()=>{const r='+$('[data-skill-index="0"]')+'.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  for(const type of ['mousePressed','mouseReleased']) await command('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
  await wait($('#wb-input')+'.value==="请用 $review 和 $review "');
  await command('Page.reload');await wait($('#wb-input')+'?.value==="请用 $review 和 $review " && !'+$('#wb-send')+'.disabled');
  await click('#wb-send');await until(()=>requests.some(r=>r.action==='send'),'skill send');
  const sent=requests.find(r=>r.action==='send').data;
  assert.equal(sent.text,'请用 $review 和 $review ');assert.equal(sent.threadId,'first');assert.equal(sent.projectId,'alpha');
  assert.deepEqual(sent.skills,[{name:'review',path:'/skills/b/review'},{name:'review',path:'/skills/a/review'}]);
  await wait($('#wb-send')+'.textContent==="追加提示"');
  await enter('#wb-input','追加 $review');await wait('document.querySelectorAll("#wb-skills [role=option]").length===2');
  await key('Tab');await click('#wb-send');await until(()=>requests.filter(r=>r.action==='send').length===2,'skill steering');
  const steer=requests.filter(r=>r.action==='send')[1].data;
  assert.equal(steer.expectedTurnId,'native-id');assert.deepEqual(steer.skills,[{name:'review',path:'/skills/a/review'}]);
  for(const width of [390,320]){
    await resize(width,640);assert.equal(await evalJs('document.documentElement.scrollWidth'),width);
    await click('#wb-model');await wait($('select[name=model]')+'?.value==="codex-fast"');
    assert.ok(await evalJs($(dialog)+'.getBoundingClientRect().width<=innerWidth'));await click(close);
  }
  await click('#wb-back-tree');await click('[data-wb-thread=second]');await enter('#wb-input','$');
  await wait($('.wb-skill-note')+'?.textContent.includes("没有可用技能")');
  await key('Escape');assert.equal(await evalJs($('#wb-skills')+'.hidden'),true);
  const writes=requests.filter(r=>['addConnection','createProject','renameThread','setModel','compact','send'].includes(r.action));
  for(const call of writes)assert.match(call.data.requestId,/^[a-f0-9-]{36}$/);
});
