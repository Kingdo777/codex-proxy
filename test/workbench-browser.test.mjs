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
const assets = new Set(['index.html','styles.css','app.js','simulator.css','simulator.js','workbench.js','workbench-render.js','workbench.css']);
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
  let created=false, running=false, observed=true, prior=true, turnText='清单的结论';
  const slow = Promise.withResolvers(), requests=[];
  const project={id:'shared', name:'演示项目',path:'/demo/project',canCreateThread:true};
  const hosts=()=>[{id:'local',name:'本机',projects:[{...project,canCreateThread:false}]},
    {id:'ubuntu',name:'Ubuntu',...(pendingHost&&{pending:true}),projects:pendingHost?[]:[project]}];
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
      if (action==='threads') {reply(200,{threads:list()});return;}
      if (action==='createThread') {
        uncertainCreateId??=args.requestId;
        if (args.requestId===uncertainCreateId) {
          reply(409,{error:'创建结果待确认',code:'outcome_unknown'});return;
        }
        created=true;reply(200,{thread:newThread});return;
      }
      if (action==='read') {reply(200,{acknowledged:true});return;}
      if (action==='send') {
        if (failSend) { failSend=false;reply(503,{error:'临时不可用'});return; }
        running=true;reply(200,{accepted:true,mode:args.expectedTurnId?'steer':'start',turnId:'live'});return;
      }
      if (action==='content') {
        if (args.threadId==='slow' && holdSlow) await slow.promise;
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
        reply(200,{thread:{...thread,status:running&&isStable?(observed?'active':'unknown'):'idle'},turns,hasMore:Boolean(isStable && !args.beforeTurnId && prior)});return;
      }
      reply(400,{error:'unknown action'});
    } catch (error) { res.writeHead(500);res.end(String(error)); }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{holdSlow=false;slow.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const {command,evalJs,resize,tabId}=await openBrowser(t);
  const inPage=(expression)=>until(()=>evalJs(expression),expression);
  const click=selector=>evalJs('document.querySelector('+JSON.stringify(selector)+').click()');
  const type=value=>evalJs('(()=>{const input=document.getElementById("wb-input");input.value='+JSON.stringify(value)+';input.dispatchEvent(new Event("input",{bubbles:true}));})()');
  const records=action=>requests.filter(call=>call.action===action);
  const base='http://127.0.0.1:'+server.address().port;
  await resize(1440,900); await command('Page.navigate',{url:base+'/workbench'}); await command('Page.bringToFront');
  await inPage('document.querySelectorAll("[data-wb-project]").length===2');
  assert.equal(records('read').length,0);
  assert.equal(records('threads').length,0);
  await click('[data-connection-id="local"]');
  await inPage('document.querySelector("[data-wb-thread]") && document.querySelector("#wb-create").hidden');
  await click('[data-connection-id="ubuntu"]');
  await inPage('document.querySelector("[data-wb-thread]") && !document.querySelector("#wb-create").hidden');
  await click('[data-wb-thread="slow"]');
  await until(()=>records('content').some(x=>x.args.threadId==='slow'),'slow request started');
  await click('[data-wb-thread="stable"]');
  await inPage('document.querySelector("#wb-transcript strong")?.textContent==="已核验"');
  holdSlow=false;slow.resolve();await delay(100);
  assert.equal(await evalJs('document.querySelector("#wb-transcript").textContent.includes("另一对话的回复")'),false);
  assert.equal(await evalJs('document.querySelector("#wb-transcript img")'),null);
  assert.equal(await evalJs('document.querySelector(".wb-projects").offsetWidth>0 && document.querySelector(".wb-threads").offsetWidth>0'),true);
  await until(()=>records('read').some(x=>x.args.turnId==='latest'),'visible latest receipt');
  assert.ok(!records('read').some(x=>x.args.turnId==='first'));
  assert.ok(records('read').every(x=>x.args.connectionId==='ubuntu' && x.args.threadId==='stable'));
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
  await click('#wb-create');await inPage('document.querySelector("#wb-create-note").textContent==="创建结果待确认"');
  await click('#wb-create');await inPage('document.querySelector("#wb-create-note").textContent==="创建结果待确认" && !document.querySelector("#wb-resolve-create").hidden');
  assert.equal(records('createThread')[0].args.requestId,records('createThread')[1].args.requestId);
  await click('#wb-resolve-create');assert.equal(records('createThread').length,2);
  assert.equal(await evalJs('document.querySelector("#wb-create-note").textContent'),'');
  await click('#wb-create');await inPage('document.activeElement.id==="wb-input" && document.querySelector("#wb-chat-title").textContent==="新对话"');
  assert.notEqual(records('createThread')[2].args.requestId,uncertainCreateId);
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'');
  await click('[data-wb-thread="stable"]');
  await inPage('document.querySelector("#wb-input").value==="保留现有项目草稿" && document.querySelector("#wb-transcript [data-round]")');
  for (const [width,height] of [[390,820],[320,568]]) {
    await resize(width,height);
    assert.deepEqual(await evalJs('[document.documentElement.scrollWidth,document.documentElement.scrollHeight,document.querySelector(".wb-threads").offsetWidth,document.querySelector(".wb-projects").offsetWidth]'),[width,height,0,0]);
    assert.ok(await evalJs('document.querySelector("#wb-transcript").clientHeight>60 && document.querySelector("#wb-send").getBoundingClientRect().bottom<=innerHeight'));
  }
  await click('#wb-back-threads');await inPage('document.querySelector(".wb-threads").offsetWidth>0');
  await click('#wb-back-projects');await inPage('document.querySelector(".wb-projects").offsetWidth>0');
  await click('[data-connection-id="ubuntu"]');await inPage('document.querySelector("[data-wb-thread=stable]")');
  await click('[data-wb-thread="stable"]');await inPage('document.querySelector("#wb-input").value==="保留现有项目草稿"');
  pendingHost=true;await click('#wb-refresh');await inPage('document.querySelector(".wb-project-list").textContent.includes("正在连接")');
  assert.equal(await evalJs('document.querySelector(".wb-layout").dataset.step'),'content');
  pendingHost=false;await inPage('document.querySelector("[data-connection-id=ubuntu]")');
  archived=true;await click('#wb-refresh');await inPage('document.querySelector(".wb-layout").dataset.step==="threads"');
  assert.equal(await evalJs('document.querySelector(".wb-chat").offsetWidth'),0);
  await click('[data-wb-thread="slow"]');await inPage('document.querySelector("#wb-transcript").textContent.includes("另一对话的回复")');
  await type('仅属旧后端');backend='fixture-b';await click('#wb-refresh');
  await inPage('document.querySelector(".wb-layout")?.dataset.step==="projects" && document.querySelector("[data-connection-id=ubuntu]")');
  await click('[data-connection-id="ubuntu"]');await inPage('document.querySelector("[data-wb-thread=slow]")');
  await click('[data-wb-thread="slow"]');await inPage('document.querySelector("#wb-transcript").textContent.includes("另一对话的回复")');
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'');
});
