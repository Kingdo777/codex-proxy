import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const edge = join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe');
const assets = new Set(['index.html','styles.css','app.js','simulator.css','simulator.js','workbench.js','workbench-tools.js','workbench-render.js','workbench-backends.js','workbench.css']);
function snapshotReply(req,res,call,backend,action,status,data) {
  const headers={'Content-Type':'application/json','X-Workbench-Backend':backend};
  const body=JSON.stringify(data);
  if (status===200 && ['projects','recent','threads','content'].includes(action)) {
    const revision=createHash('sha256').update(body).digest('base64url').slice(0,16);
    headers['X-Workbench-Revision']=revision;
    call.revision=req.headers['x-workbench-revision'];
    if (call.revision===revision) status=204;
  }
  call.responseStatus=status;
  res.writeHead(status,headers).end(status===204?undefined:body);
}
async function until(fn, message) {
  const stop = Date.now()+10000;
  let last;
  do {
    try { if ((last = await fn())) return last; } catch (error) { last = error.message; }
    await delay(60);
  } while (Date.now()<stop);
  throw new Error(message+' ('+String(last)+')');
}

async function captureRequestBudgets(command) {
  await command('Page.addScriptToEvaluateOnNewDocument',{source:`
    const timeoutSignal=AbortSignal.timeout, originalFetch=window.fetch;
    let latestBudget;window.workbenchBudgets={};
    AbortSignal.timeout=function(ms) {latestBudget=ms;return timeoutSignal.call(this,ms);};
    window.fetch=function(url,options) {
      if (typeof url==='string' && url.startsWith('/api/workbench/')) window.workbenchBudgets[url.split('/').at(-1)]=latestBudget;
      return originalFetch.call(this,url,options);
    };`});
}

async function openBrowser(t) {
  const profile = await mkdtemp(join(tmpdir(),'workbench-edge-'));
  const browser = spawn(edge,['--headless=new','--disable-gpu','--disable-extensions','--no-first-run',
    '--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdio:'ignore',windowsHide:true});
  let socket;
  t.after(async () => {
    if (socket?.readyState===WebSocket.OPEN) {
      // Edge can start its actual browser in a different process from the launcher.
      const closed=new Promise(resolve=>socket.addEventListener('close',resolve,{once:true}));
      socket.send(JSON.stringify({id:0,method:'Browser.close'}));
      await Promise.race([closed,delay(1500)]);
    }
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

for (const slowQuery of [false,true]) test('Edge removes deleted hosts and cached conversations, retaining drafts (slowQuery='+slowQuery+')',
  {skip:!existsSync(edge),timeout:60000},async t=>{
  const late=Promise.withResolvers(),readded=Promise.withResolvers(),calls=[];
  let phase='online';
  const rows=['local','remote'].map(connectionId=>({id:'same',title:'同名对话',status:'idle',connectionId,
    projectId:'outside',projectName:'最近项目',connectionName:connectionId}));
  const server=createServer(async(req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if (!path.startsWith('/api/workbench/')) {
      const name=path==='/workbench'?'index.html':path.slice(1);
      if (!assets.has(name)) {res.writeHead(404).end();return;}
      const type=name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html';
      res.writeHead(200,{'Content-Type':type+'; charset=utf-8'}).end(await readFile(new URL('../public/'+name,import.meta.url)));
      return;
    }
    const op=path.split('/').at(-1),call={op,phase};calls.push(call);
    const reply=(data,status=200)=>snapshotReply(req,res,call,'fixture',op,status,data);
    if (op==='backends') reply({active:'fixture',backends:[{id:'fixture',source:'installed',slowQuery}]});
    else if (op==='projects') {
      if (!slowQuery && phase==='back') await readded.promise;
      const hosts=[{id:'local',kind:'local',name:'本机',projects:[]}];
      if (phase!=='removed') hosts.push({id:'remote',kind:'ssh',name:'构建机',projects:[{id:'p',name:'远程项目'}],
        pending:phase==='pending',error:phase==='offline'?'暂时不可达':null});
      reply({hosts});
    } else if (op==='recent') {
      // Simulate an old reply arriving after projects has already confirmed deletion.
      if (phase==='removed') await late.promise;
      reply({threads:rows,unavailableHosts:call.phase==='removed'?[{id:'remote',name:'已删主机'}]:[]});
      if (phase==='back') readded.resolve();
    } else if (op==='content') reply({thread:rows[1],hasMore:false,turns:[
      {id:'one',status:'interrupted',userText:'核实',assistantText:phase==='back'?'新正文':'旧正文'}]});
    else if (op==='read') reply({acknowledged:true});
    else reply({error:'未实现'},501);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{late.resolve();readded.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const {command,evalJs,resize}=await openBrowser(t);
  const $=s=>'document.querySelector('+JSON.stringify(s)+')';
  const wait=s=>until(()=>evalJs(s),s),click=s=>evalJs($(s)+'.click()');
  const refresh=async()=>{await click('#wb-refresh');await wait('!'+$('#wb-refresh')+'.disabled');};
  const remote='[data-wb-recent*=remote]',host='[data-wb-host=remote]';
  await resize(1280,820);await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/workbench'});
  await command('Page.bringToFront');
  await wait('!!'+$(remote)+' && !!'+$(host));
  await click(remote);
  if (slowQuery) await click('#wb-update-thread');
  await wait($('#wb-transcript')+'.textContent.includes("旧正文")');
  await evalJs('(()=>{const input='+$('#wb-input')+';input.value="未发草稿";input.dispatchEvent(new Event("input",{bubbles:true}));})()');
  for (phase of ['pending','offline']) {
    await refresh();
    assert.ok(await evalJs('!!'+$(remote)+' && !!'+$(host)));
    assert.equal(await evalJs($('#wb-input')+'.value'),'未发草稿');
  }
  if (slowQuery) await click('#wb-recent summary');
  phase='removed';await click('#wb-refresh');
  await wait('!'+$(host)+' && !'+$(remote)+' && '+$('.wb-layout')+'.dataset.step==="tree"');
  assert.equal(await evalJs($('#wb-transcript')+'.textContent'),'');
  assert.equal(await evalJs($('#wb-chat-location')+'.textContent'),'');
  late.resolve();await wait('!'+$('#wb-refresh')+'.disabled');
  if (slowQuery) await click('#wb-recent summary');
  assert.equal(calls.some(call=>call.phase==='removed' && call.op==='recent'),!slowQuery);
  assert.ok(await evalJs('!!'+$('[data-wb-recent*=local]')+' && !'+$(remote)));
  assert.doesNotMatch(await evalJs($('#wb-recent-note')+'.textContent'),/已删主机/);
  phase='back';await refresh();
  assert.equal(calls.find(call=>call.phase==='back' && call.op==='recent').revision,undefined);
  await click(remote);
  assert.equal(await evalJs($('#wb-input')+'.value'),'未发草稿');
  if (slowQuery) {
    assert.doesNotMatch(await evalJs($('#wb-transcript')+'.textContent'),/旧正文/);
    await click('#wb-update-thread');
  }
  await wait($('#wb-transcript')+'.textContent.includes("新正文")');
  assert.equal(calls.find(call=>call.phase==='back' && call.op==='content').revision,undefined);
});

test('a reported transport fault pauses background queries and read receipts until an explicit successful refresh in Edge',
  {skip:!existsSync(edge),timeout:60000},async t=>{
  const firstProject=Promise.withResolvers(), readGate=Promise.withResolvers(), calls=[];
  const thread={id:'thread',title:'恢复测试',status:'idle'};
  const hosts=[{id:'local',kind:'local',name:'本地',projects:[{id:'project',name:'示例项目'}]}];
  let phase='starting', recentAttempts=0;
  const server=createServer(async (req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if (!path.startsWith('/api/workbench/')) {
      const name=path==='/workbench'?'index.html':path.slice(1);
      if (!assets.has(name)) {res.writeHead(404).end();return;}
      const type=name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html';
      res.writeHead(200,{'Content-Type':type+'; charset=utf-8'}).end(await readFile(new URL('../public/'+name,import.meta.url)));
      return;
    }
    const op=path.split('/').at(-1); calls.push(op);
    const reply=(status,data)=>res.writeHead(status,{'Content-Type':'application/json','X-Workbench-Backend':'example'}).end(JSON.stringify(data));
    if (op==='backends') {reply(200,{active:'example',backends:[{id:'example',label:'测试插件',source:'installed',slowQuery:false}]});return;}
    if (phase==='starting') {
      if (op==='projects') {await firstProject.promise; reply(200,{hosts});}
      else reply(502,{code:'transport_unavailable',error:'无效的工作台答复'});
      return;
    }
    if (phase==='offline') {reply(504,{code:'transport_unavailable',error:'等待插件超时'});return;}
    if (op==='recent') {
      recentAttempts++;
      if (recentAttempts===1) {reply(400,{error:'业务参数不受支持'});return;}
      if (recentAttempts===2) {reply(403,{error:'无权访问最近对话'});return;}
    }
    if (op==='projects') reply(200,{hosts});
    else if (op==='recent') reply(200,{threads:[]});
    else if (op==='threads') reply(200,{threads:[thread]});
    else if (op==='send' && phase==='uncertain') reply(409,{error:'操作的受理结果待确认，请查看对话记录。',code:'outcome_unknown'});
    else if (op==='send' && phase==='occupied') reply(409,{error:'消息未发送。另一个客户端仍占用这条对话。'});
    else if (op==='content') reply(200,{thread:{...thread,model:'demo',contextUsage:{used:1,limit:100}},hasMore:false,
      turns:[{id:'done',status:'completed',userText:'示例问题',assistantText:'示例答复'}]});
    else if (op==='read' && phase==='read-offline') {
      await readGate.promise; reply(503,{error:'投递失败',code:'transport_unavailable'});
    } else if (op==='read') reply(200,{acknowledged:true});
    else reply(501,{error:'未实现'});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{firstProject.resolve();readGate.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const {command,evalJs,tabId}=await openBrowser(t);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:`
    const originalTimeout=window.setTimeout.bind(window);
    window.setTimeout=(fn,ms,...args)=>originalTimeout(fn,[30000,15000,12000,6000,4000].includes(ms)?90:ms,...args);
  `});
  const el=selector=>'document.querySelector('+JSON.stringify(selector)+')';
  const click=selector=>evalJs(el(selector)+'.click()');
  const wait=condition=>until(()=>evalJs(condition),condition);
  const banner=el('#wb-transport-note')+'.textContent';
  await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/workbench'});
  await command('Page.bringToFront');
  await wait(banner+'.includes("接收端版本") && '+banner+'.includes("机器人回调")');
  firstProject.resolve(); await delay(150);
  assert.deepEqual(calls.slice().sort(),['backends','projects','recent']);
  assert.equal(await evalJs('!!'+el('[data-wb-host]')),false,'late results from before the fault are discarded');
  await click('#wb-backends');await wait('!!'+el('.wb-backend-active'));await click('.wb-backend-dialog .wb-close');
  const other=await command('Target.createTarget',{url:'about:blank',background:false});
  await command('Target.activateTarget',{targetId:other.targetId});await wait('document.hidden');
  await command('Target.activateTarget',{targetId:tabId});await command('Page.bringToFront');await wait('!document.hidden');
  await command('Target.closeTarget',{targetId:other.targetId});
  await delay(225);assert.equal(calls.length,4,'management remains available and focus changes do not resume polling');
  phase='offline';await click('#wb-refresh');await wait('!'+el('#wb-refresh')+'.disabled');await delay(225);
  assert.deepEqual(calls.slice(4),['projects'],'one failed manual probe, no follow-up requests');
  phase='healthy';await click('#wb-refresh');await wait(banner+'==="" && !!'+el('[data-wb-project]'));
  await until(()=>recentAttempts>=3,'ordinary business 400 and 403 did not stop subsequent reads');
  await click('[data-wb-project]');await wait('!!'+el('[data-wb-thread]'));phase='read-offline';
  await click('[data-wb-thread]');await wait(el('#wb-transcript')+'.textContent.includes("示例答复")');
  await evalJs('const input='+el('#wb-input')+';input.value="保留草稿";input.dispatchEvent(new Event("input",{bubbles:true}))');
  await until(()=>calls.includes('read'),'visible read receipt');readGate.resolve();await wait(banner+'.includes("机器人回调")');
  const pausedCount=calls.length;await delay(450);
  assert.equal(calls.length,pausedCount,'dependent and read receipt timers stay paused');
  assert.equal(await evalJs(el('#wb-input')+'.value'),'保留草稿');
  phase='healthy';await click('#wb-refresh');
  await until(()=>calls.filter(op=>op==='read').length===2,'visible receipt resumes after manual recovery');
  assert.equal(await evalJs(banner),'');
  assert.ok(!calls.includes('send'));
  phase='uncertain';
  await click('#wb-send');
  await wait(el('#wb-send-note')+'.textContent.includes("避免重复发送")');
  assert.equal(await evalJs(el('#wb-send')+'.disabled'),true);
  await click('#wb-send');
  assert.equal(calls.filter(op=>op==='send').length,1);
  await click('#wb-resolve-send');
  assert.equal(await evalJs(el('#wb-input')+'.value'),'保留草稿');
  assert.equal(await evalJs(el('#wb-send')+'.disabled'),false);
  phase='occupied';
  await click('#wb-send');await wait(el('#wb-send-note')+'.textContent.includes("消息未发送")');
  assert.equal(await evalJs(el('#wb-resolve-send')+'.hidden'),true);
  assert.equal(await evalJs(el('#wb-send')+'.disabled'),false);
  assert.equal(await evalJs(el('#wb-input')+'.value'),'保留草稿');
  assert.equal(calls.filter(op=>op==='send').length,2);
});

test('workbench in Edge keeps host, pagination, sends, visible read receipts and drafts scoped to the selection',
  {skip:!existsSync(edge),timeout:90000}, async t => {
  let backend='fixture-a', uncertainCreateId, failSend=true, holdSlow=true, pendingHost=false, archived=false;
  let created=false, running=false, observed=true, hiddenArrival=false, turnText='清单的结论';
  let samplePage,olderSample;
  let listIncludesCreated=false, createdContentMissing=true, firstText='', holdList;
  const firstSend=Promise.withResolvers(), slow=Promise.withResolvers(), requests=[];
  const firstStop=Promise.withResolvers();
  let latestTurn='live', interrupted=false, rejectExternalStop=true;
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
      const args=raw ? JSON.parse(raw) : {}, selected=req.headers['x-workbench-backend'];
      const call={action,args,selected};
      requests.push(call);
      const reply=(status,data)=>snapshotReply(req,res,call,backend,action,status,data);
      if (action==='backends') {reply(200,{active:backend,backends:[{id:backend,source:'installed',slowQuery:false}]});return;}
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
      if (action==='interrupt') {
        if (args.expectedTurnId==='live') await firstStop.promise;
        if (args.expectedTurnId==='external-turn' && rejectExternalStop) {
          rejectExternalStop=false;reply(503,{error:'测试接收端暂时不可用'});return;
        }
        reply(200,{accepted:true,turnId:args.expectedTurnId});return;
      }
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
        if (isStable && samplePage) {
          let page=samplePage;
          if (args.beforeTurnId) {
            page=olderSample.page;
            olderSample.started.resolve();await olderSample.release.promise;
          }
          reply(200,{thread,...page});return;
        }
        let turns=[];
        if (thread?.id==='slow') turns=[{id:'slow-reply',status:'completed',userText:'慢请求',assistantText:'另一对话的回复'}];
        if (isStable && args.beforeTurnId) {
          turns=[{id:'old',status:'completed',userText:'旧材料',assistantText:'位于上方的结论'}];
        } else if (isStable) {
          turns=[{id:'first',status:'completed',userText:'初版',assistantText:'靠近顶部的已完成回复'},
            {id:'long',status:'completed',userText:'请核验',assistantText:turnText+'\n\n'+'独立行\n'.repeat(55)+'<img src=x onerror=alert(1)>'},
            {id:'latest',status:'completed',userText:'还有什么？',assistantText:'**已核验**，可以发布。'}];
        }
        if ((running || interrupted) && isStable && !args.beforeTurnId) turns.push({id:latestTurn,status:interrupted?'interrupted':'inProgress',userText:'进行中',assistantText:'分段响应',progress:'正在读取文件',liveTextPartial:true});
        if (hiddenArrival && isStable && !args.beforeTurnId) turns.push({id:'mobile-unseen',status:'completed',userText:'手机导航',assistantText:'仅在正文可见后确认'});
        reply(200,{thread:{...thread,status:running&&isStable?(observed?'active':'unknown'):'idle'},turns,hasMore:Boolean(isStable && !args.beforeTurnId)});return;
      }
      reply(400,{error:'unknown action'});
    } catch (error) { res.writeHead(500);res.end(String(error)); }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{holdSlow=false;slow.resolve();firstSend.resolve();firstStop.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const {command,evalJs,resize,tabId}=await openBrowser(t);
  await captureRequestBudgets(command);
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
  await evalJs(`const textarea=document.querySelector("#wb-input");textarea.focus();textarea.setSelectionRange(1,2);
    const transcript=document.querySelector("#wb-transcript"), originalRound=transcript.querySelector("[data-round]"), originalProject=document.querySelector("[data-wb-project]");
    let redraws=0;const observer=new MutationObserver(records=>redraws+=records.length);
    observer.observe(transcript,{childList:true,subtree:true,characterData:true});`);
  await click('#wb-refresh'); await inPage('!document.querySelector("#wb-refresh").disabled');
  assert.equal(records('projects').at(-1).args.refresh,true);
  for (const op of ['projects','threads','content']) assert.equal(records(op).at(-1).responseStatus,204,op+' reuses its own revision on ordinary manual refresh');
  assert.equal(records('content').find(c=>c.args.connectionId==='other').revision,undefined,'identical thread IDs on other hosts start with their own snapshot');
  assert.equal(await evalJs('redraws===0 && originalRound===transcript.querySelector("[data-round]") && originalProject===document.querySelector("[data-wb-project]") && document.activeElement===textarea'),true);
  await evalJs('observer.disconnect()');
  assert.deepEqual(await evalJs('[document.querySelector("#wb-input").value,document.querySelector("#wb-input").selectionStart,document.querySelector("#wb-input").selectionEnd]'),['发布草稿',1,2]);
  await evalJs('document.querySelector("#wb-transcript").scrollTop=0');
  await until(()=>records('read').some(x=>x.args.turnId==='first'),'offscreen result acknowledged only after scroll');
  await click('[data-before]');
  await inPage('document.querySelectorAll("[data-round]").length===4');
  assert.deepEqual(await evalJs('Array.from(document.querySelectorAll("[data-round]"),x=>x.dataset.round)'),['old','first','long','latest']);
  const beforeTop=await evalJs('document.querySelector("[data-round=long]").getBoundingClientRect().top');
  turnText='清单的后续结论';await click('#wb-refresh');await inPage('document.querySelector("#wb-transcript").textContent.includes("后续结论")');
  assert.ok(Math.abs((await evalJs('document.querySelector("[data-round=long]").getBoundingClientRect().top'))-beforeTop)<3);
  assert.equal(await evalJs('document.querySelector("[data-round=old]")?.dataset.round'),'old','a refreshed partial page retains the loaded history');
  const idsOnScreen='Array.from(document.querySelectorAll("[data-round]"),node=>node.dataset.round)';
  const pageOf=(ids,hasMore)=>({turns:ids.map(id=>({id,status:'completed',userText:id,assistantText:'示例 '+id})),hasMore});
  async function showPage(ids,hasMore,expected) {
    samplePage=pageOf(ids,hasMore);
    await click('#wb-refresh');await inPage('!document.querySelector("#wb-refresh").disabled');
    assert.deepEqual(await evalJs(idsOnScreen),expected);
  }
  await showPage(['first','inserted','latest'],true,['old','first','inserted','latest']);
  await showPage(['a','c'],false,['a','c']);
  await evalJs('const savedC=document.querySelector("[data-round=c]")');
  await showPage(['a','b','c'],false,['a','b','c']);
  await showPage(['c','a','b'],false,['c','a','b']);
  assert.equal(await evalJs('savedC===document.querySelector("[data-round=c]")'),true,'a reorder keeps the existing turn element');
  await showPage(['a','b'],false,['a','b']);
  await showPage(['a'],false,['a']);
  await showPage(['a'],true,['a']);
  // A stale older page may contain only turns already on or after its cursor.
  // Keep the gap so the user can retry even after concurrent head updates.
  olderSample={started:Promise.withResolvers(),release:Promise.withResolvers(),page:pageOf(['a'],true)};
  olderSample.release.resolve();
  await click('[data-before]');
  await inPage('document.querySelector("#wb-content-note").textContent.includes("未读到更早")');
  assert.equal(await evalJs('document.querySelector("[data-before=a]")?.disabled'),false);
  assert.deepEqual(await evalJs(idsOnScreen),['a']);
  olderSample={started:Promise.withResolvers(),release:Promise.withResolvers(),page:pageOf(['gone'],false)};
  t.after(()=>olderSample.release.resolve());
  await click('[data-before]');await olderSample.started.promise;
  await showPage([],false,[]);
  olderSample.release.resolve();
  await inPage('document.querySelector("#wb-transcript .wb-empty") && !document.querySelector("[data-before]")');
  await delay(100);
  assert.deepEqual(await evalJs(idsOnScreen),[],'an older reply cannot resurrect a gap removed by the authoritative empty page');

  // Multiple desktop prompts and replies within one native turn must remain
  // interleaved. Only the last completed answer can trigger a read receipt.
  const showTurn=async (turn,status='idle')=>{
    samplePage={thread:{...stable,status},turns:[turn],hasMore:false};
    await click('#wb-refresh');await inPage('!document.querySelector("#wb-refresh").disabled');
    assert.deepEqual(await evalJs(idsOnScreen),[turn.id]);
  };
  const spans=parts=>parts.map(([kind,text])=>[kind,text.length]);
  const transcriptParts='Array.from(transcript.querySelectorAll(".wb-user-text,.wb-progress > div,.wb-markdown"),node=>node.textContent)';
  const prompts=['检查版本 🔎','选稳定版','继续发布'];
  const progress=['正在检查','选择 **哪个版本**？','是否继续？'];
  const answers=['发现版本差异','**已发布**'];
  const live={id:'interleaved',status:'inProgress',userText:prompts.join('\n\n'),progress:progress.join('\n\n'),
    assistantText:'',layout:spans([['u',prompts[0]],['p',progress[0]],['q',progress[1]],['u',prompts[1]],['q',progress[2]],['u',prompts[2]]])};
  await showTurn(live,'active');
  assert.deepEqual(await evalJs(transcriptParts),[prompts[0],progress[0],'选择 哪个版本？',prompts[1],progress[2],prompts[2]]);
  assert.equal(await evalJs('transcript.querySelector(".wb-answer strong").textContent'),'哪个版本');
  assert.equal(await evalJs('transcript.querySelectorAll(".wb-status").length'),1);
  assert.equal(await evalJs('transcript.querySelector(".wb-answer:last-child .wb-hint").textContent'),'正在等待 Codex 输出…');
  assert.equal(await evalJs('transcript.querySelectorAll("[data-turn-id]").length'),0);
  await showTurn({...live,status:'completed',completedAt:1760000000,assistantText:answers.join('\n\n'),
    layout:[...live.layout,...spans([['a',answers[0]],['a',answers[1]]])]});
  assert.deepEqual(await evalJs(transcriptParts),[prompts[0],progress[0],'选择 哪个版本？',prompts[1],progress[2],prompts[2],answers[0],'已发布']);
  assert.deepEqual(await evalJs('[".wb-status","time","[data-turn-id]",".wb-answer"].map(s=>transcript.querySelectorAll(s).length)'),[1,1,1,3]);
  assert.equal(await evalJs('transcript.querySelector(".wb-answer:last-child [data-turn-id]").textContent'),'已发布');
  await evalJs('transcript.scrollTop=transcript.scrollHeight');
  await until(()=>records('read').some(x=>x.args.turnId==='interleaved'),'only the completed answer is observed');
  assert.equal(records('read').filter(x=>x.args.turnId==='interleaved').length,1);
  await showTurn({id:'question',status:'completed',userText:'检查',progress:'需要确认吗？',assistantText:'',layout:[['u',2],['q',6]]});
  assert.equal(await evalJs('transcript.querySelector(".wb-markdown").textContent'),'需要确认吗？');
  assert.equal(await evalJs('transcript.querySelectorAll("[data-turn-id]").length'),0,'async questions alone do not mark a turn read');
  await showTurn({id:'fallback',status:'completed',userText:'完整提问',assistantText:'完整答复',layout:[['u',2],['a',4]]});
  assert.deepEqual(await evalJs(transcriptParts),['完整提问','完整答复'],'invalid layout cannot truncate the original fields');
  samplePage=null;
  await click('#wb-refresh');await inPage('document.querySelector("#wb-transcript").textContent.includes("后续结论") && !document.querySelector("#wb-refresh").disabled');
  await click('#wb-send');await inPage('document.querySelector("#wb-send-note").textContent==="临时不可用"');
  assert.equal(await evalJs('document.querySelector("#wb-stop").offsetWidth'),0,'idle chat has no visible stop button');
  assert.equal(await evalJs('document.querySelector("#wb-input").value'),'发布草稿');
  await click('#wb-send');await inPage('document.querySelector("#wb-transcript").textContent.includes("仅显示接入后")');
  assert.equal(records('send')[0].args.requestId,records('send')[1].args.requestId);
  assert.equal(records('send')[1].args.expectedTurnId,undefined);
  await type('追加摘要');await inPage('document.querySelector("#wb-send").textContent==="追加提示"');await click('#wb-send');
  await until(()=>records('send').length===3,'steer request');
  assert.equal(records('send').at(-1).args.expectedTurnId,'live');
  assert.ok(records('send').every(x=>x.args.connectionId==='ubuntu' && x.args.projectId==='shared' && x.args.threadId==='stable'));
  assert.deepEqual(await evalJs('[workbenchBudgets.projects,workbenchBudgets.content,workbenchBudgets.send,workbenchBudgets.read]'),[55000,55000,30000,30000]);
  assert.ok(requests.every(x=>x.selected==='fixture-a' || (!x.selected && ['backends','projects','recent'].includes(x.action))));
  const other=await command('Target.createTarget',{url:'about:blank',background:false});
  await command('Target.activateTarget',{targetId:other.targetId});
  await inPage('document.hidden && !document.hasFocus()');
  const hiddenCount=records('content').length;
  await delay(1850);assert.equal(records('content').length,hiddenCount);
  await command('Target.activateTarget',{targetId:tabId});await command('Page.bringToFront');
  await command('Target.closeTarget',{targetId:other.targetId});
  await inPage('!document.hidden && document.hasFocus()');
  await until(()=>records('content').length>hiddenCount,'polling resumed on visibility change');
  const stop=element('#wb-stop');
  await inPage(stop+'.offsetWidth>0 && !'+stop+'.disabled');
  assert.equal(await evalJs(stop+'.type'),'button');
  await type('停下后继续整理的草稿');
  await evalJs(stop+'.click();'+stop+'.click()');
  await until(()=>records('interrupt').length>0,'interrupt submitted');
  assert.equal(await evalJs(stop+'.disabled'),true);
  const {requestId,...target}=records('interrupt')[0].args;
  assert.match(requestId,/^[a-f0-9-]{36}$/);
  assert.deepEqual(target,{connectionId:'ubuntu',projectId:'shared',threadId:'stable',expectedTurnId:'live'});
  // The same thread ID exists on both hosts. A late reply must stay on its original host.
  await click(threadRow('local','stable'));await inPage(element('#wb-transcript')+'.textContent.includes("当前回复来自 local")');
  assert.equal(records('content').filter(c=>c.args.connectionId==='local').at(-1).responseStatus,204,'reopening a chat paints its own cached snapshot after confirmation');
  firstStop.resolve();await delay(150);
  assert.equal(records('interrupt').length,1,'double clicking issues a single interrupt');
  assert.equal(records('send').length,3,'interrupt never submits the composer');
  assert.equal(await evalJs(element('#wb-input')+'.value'),'本机未发送');
  assert.equal(await evalJs(stop+'.offsetWidth'),0);
  assert.doesNotMatch(await evalJs(element('#wb-send-note')+'.textContent'),/中断|停止/);
  latestTurn='external-turn';
  await click(threadRow('ubuntu','stable'));await inPage('!!document.querySelector("[data-round=external-turn] [data-status=inProgress]")');
  assert.equal(await evalJs(element('#wb-input')+'.value'),'停下后继续整理的草稿');
  await inPage(stop+'.offsetWidth>0 && !'+stop+'.disabled');await click('#wb-stop');
  await until(()=>records('interrupt').length===2,'fresh active turn can be stopped');
  assert.equal(records('interrupt')[1].args.expectedTurnId,'external-turn');
  assert.notEqual(records('interrupt')[1].args.requestId,requestId);
  await inPage('!'+stop+'.disabled && '+element('#wb-send-note')+'.textContent.includes("测试接收端暂时不可用")');
  assert.equal(await evalJs(element('#wb-input')+'.value'),'停下后继续整理的草稿');
  await click('#wb-stop');await until(()=>records('interrupt').length===3,'failed request can be retried');
  assert.equal(records('interrupt')[2].args.expectedTurnId,'external-turn');
  await inPage(stop+'.disabled && '+element('#wb-send-note')+'.textContent.includes("已提交停止请求")');
  assert.equal(await evalJs('!!document.querySelector("[data-round=external-turn] [data-status=inProgress]")'),true,'acceptance is not a terminal state');
  interrupted=true;running=false;
  await inPage('!!document.querySelector("[data-round=external-turn] [data-status=interrupted]")');
  assert.equal(await evalJs(stop+'.offsetWidth'),0);
  assert.equal(records('send').length,3);
  interrupted=false;running=true;observed=false; await click('#wb-refresh');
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
test('recent chats open the correct host and installed backends keep drafts and writes isolated in Edge',
  {skip:!existsSync(edge),timeout:60000},async t=>{
  const archive=await readFile(new URL('../public/workbench-plugins/example-backend.tgz',import.meta.url));
  const requests=[],otherApis=[], backends=[{id:'base',label:'内置测试',source:'builtin'},{id:'broken',label:'无法启动的后端',source:'configured'}];
  const fork={id:'branch',title:'远程独立对话',status:'idle'};
  let forked=false, rejectFork=true;
  const firstCatalog=Promise.withResolvers(), delayedCatalog=Promise.withResolvers();
  let active='base', recentCalls=0, rejected=true, brokenProjects=false, listingFailure=false, firstProjects=true, obsoleteProjects=false, archived=false;
  const list=()=>({active,backends:backends.map(b=>({...b,slowQuery:false}))});
  const server=createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://localhost').pathname;
    if(pathname==='/workbench/plugins/example-backend.tgz'){res.writeHead(200,{'Content-Type':'application/gzip'}).end(archive);return;}
    if(!pathname.startsWith('/api/workbench/')) {
      if(pathname.startsWith('/api/')) otherApis.push(pathname);
      const asset=pathname==='/workbench'?'index.html':pathname.slice(1);
      if(!assets.has(asset)){res.writeHead(404).end();return;}
      res.setHeader('content-type',asset.endsWith('.js')?'text/javascript':asset.endsWith('.css')?'text/css':'text/html; charset=utf-8');
      res.end(await readFile(new URL('../public/'+asset,import.meta.url)));return;
    }
    const action=pathname.slice('/api/workbench/'.length);
    const chunks=[];for await(const part of req)chunks.push(part);
    const raw=Buffer.concat(chunks), type=req.headers['content-type'], args=type==='application/json'?JSON.parse(raw.toString('utf8')):null;
    requests.push({action,args,raw,type,selected:req.headers['x-workbench-backend'],site:req.headers['sec-fetch-site'],disposition:req.headers['content-disposition']});
    const reply=(data,code=200,identity=active)=>{res.writeHead(code,{'Content-Type':'application/json','X-Workbench-Backend':identity});res.end(JSON.stringify(data));};
    if(action==='backends') {
      if(listingFailure){listingFailure=false;reply({error:'暂时无法读取可用后端'},503);}else reply(list());
      return;
    }
    if(req.headers['x-workbench-backend'] && active!==req.headers['x-workbench-backend']){reply({error:'已切换'},412);return;}
    if(action==='backends/install'){
      if(!raw.equals(archive)){reply({error:'示例包的字节不一致'},400);return;}
      if(rejected) {rejected=false;reply({error:'插件内容校验失败'},400);return;}
      backends.push({id:'team',label:'测试团队',source:'installed',version:'1.0.0'});reply({...list(),installed:'team'});return;
    }
    if(action==='backends/select'){
      if(args.id==='broken') {reply({error:'插件初始化失败'},409);return;}
      active=args.id;reply(list());return;
    }
    const hosts=['local','remote'].map(id=>({id,name:id==='local'?'本机':'SSH · 构建机',kind:id==='local'?'local':'ssh',projects:[{id:'p',name:'演示项目'}]}));
    if(action==='projects'){
      if(firstProjects){firstProjects=false;await firstCatalog.promise;reply({hosts:hosts.slice(0,1)});return;}
      if(obsoleteProjects){
        obsoleteProjects=false;await delayedCatalog.promise;
        reply({hosts:[{id:'foreign',name:'其他后端的主机',projects:[]}]},200,'obsolete');return;
      }
      reply(brokenProjects?{error:'项目目录暂不可用'}:{hosts},brokenProjects?503:200);return;
    }
    if(action==='recent'){
      recentCalls++;
      const rows=Array.from({length:18},(_,i)=>({id:i<2?'same':'chat-'+i,title:i<2?'同名对话':'对话 '+i,status:'idle',
        connectionId:i===1?'remote':'local',connectionName:i===1?'构建机':'本机',projectId:'p',projectName:'演示项目',recencyAt:1900000000-i}));
      if (forked && active==='team') rows.unshift({...rows[1],...fork,recencyAt:1900000001});
      reply({threads:recentCalls===1?rows.slice(0,1):rows,pending:recentCalls===1,unavailableHosts:[]});return;
    }
    if(action==='threads'){reply({threads:[{id:'same',title:'同名对话',status:'idle'},...(forked && active==='team' && args.connectionId==='remote'?[fork]:[])]});return;}
    if(action==='forkThread'){
      if(active!=='team' || req.headers['x-workbench-backend']!=='team' || args.connectionId!=='remote' || args.projectId!=='p' || args.threadId!=='same'){
        reply({error:'错误的分叉来源'},400);return;
      }
      if(rejectFork){reply({error:'这个插件暂不支持分叉'},501);return;}
      forked=true;reply({thread:fork});return;
    }
    if(action==='content'){
      if(archived && args.connectionId==='remote' && args.threadId==='same'){reply({error:'对话已归档'},404);return;}
      const isFork=args.threadId===fork.id;
      if(isFork && !(forked && active==='team' && args.connectionId==='remote')){reply({error:'当前后端没有这个分叉'},404);return;}
      reply({thread:isFork?fork:{id:'same',title:'同名对话',status:'idle'},turns:[{id:'turn',status:'completed',
      userText:'测试',assistantText:active+' / '+args.connectionId}],hasMore:false});return;}
    if(action==='send'){reply({accepted:true,mode:'start'});return;}
    if(action==='read'){reply({acknowledged:true});return;}
    if(action==='context'){reply({usage:null,compactionStatus:null});return;}
    reply({error:'当前后端未实现'},501);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{firstCatalog.resolve();delayedCatalog.resolve();server.closeAllConnections();await new Promise(r=>server.close(r));});
  const {command,evalJs,resize}=await openBrowser(t);
  const $=s=>'document.querySelector('+JSON.stringify(s)+')';
  const wait=expr=>until(()=>evalJs(expr),expr),click=s=>evalJs($(s)+'.click()');
  const type=value=>evalJs('(()=>{const e='+$('#wb-input')+';e.value='+JSON.stringify(value)+';e.dispatchEvent(new Event("input",{bubbles:true}));})()');
  const upload=(name,contents)=> {
    const size=1024*1024;
    const parts=typeof contents==='number'
      ? 'Array('+Math.floor(contents/size)+').fill(new Blob([new Uint8Array('+size+')])).concat(new Uint8Array('+contents%size+'))'
      : JSON.stringify([contents]);
    return evalJs('(()=>{const transfer=new DataTransfer();transfer.items.add(new File('+parts+','+JSON.stringify(name)+'));const e='+$('#wb-plugin-file')+';e.files=transfer.files;e.dispatchEvent(new Event("change",{bubbles:true}));})()');
  };
  const recent='#wb-recent-list button', manager='.wb-backend-dialog', note=manager+' [role=status]';
  await resize(320,640);await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/workbench'});await command('Page.bringToFront');
  await wait($('#wb-recent-note')+'?.textContent.includes("正在读取其他主机")');
  await wait('document.querySelectorAll('+JSON.stringify(recent)+').length===15');
  assert.deepEqual(await evalJs('[...document.querySelectorAll("#wb-recent-list small")].slice(0,2).map(n=>n.textContent)'),['本机 / 演示项目','构建机 / 演示项目']);
  assert.equal(await evalJs('document.documentElement.scrollWidth'),320);
  await click(recent+':nth-child(2)');await wait($('#wb-transcript')+'.textContent.includes("base / remote")');
  assert.deepEqual(requests.find(r=>r.action==='content').args,{connectionId:'remote',projectId:'p',threadId:'same'});
  await type('仅保留在旧后端的草稿');firstCatalog.resolve();await wait($('[data-wb-host=local]'));
  assert.equal(await evalJs($('#wb-input')+'.value'),'仅保留在旧后端的草稿');
  await click('#wb-back-tree');await click('#wb-refresh');await until(()=>requests.some(r=>r.action==='recent' && r.args.refresh),'manual cross-host recent refresh');
  await wait('!'+$('#wb-refresh')+'.disabled && '+$('[data-wb-host=local]'));
  for (const [width,height] of [[1280,740],[320,640]]) {
    await resize(width,height);
    await click('#wb-recent summary');
    const layout=await evalJs(`(()=>{
      const get=s=>document.querySelector(s), tree=get('#wb-tree-list'), recent=get('#wb-recent'), summary=recent.querySelector('summary');
      const local=get('[data-wb-host=local]');tree.scrollTop=0;
      const rect=e=>e.getBoundingClientRect(), headerBottom=Math.max(...['#wb-tree-heading','.wb-tree-tools','#wb-tree-filter'].map(s=>rect(get(s)).bottom));
      return {siblings:recent.parentElement===tree && recent.nextElementSibling===local.parentElement,
        aligned:Math.abs(rect(summary.querySelector('strong')).x-rect(local.querySelector('strong')).x)<1 && Math.abs(rect(summary).height-rect(local).height)<1,
        gap:rect(local).top-rect(summary).bottom,toolsAbove:headerBottom<=rect(summary).top,
        collapsed:!recent.open && Math.abs(rect(recent).height-rect(summary).height)<1,
        noOverflow:document.documentElement.scrollWidth===innerWidth};
    })()`);
    assert.deepEqual([layout.siblings,layout.aligned,layout.toolsAbove,layout.collapsed,layout.noOverflow],[true,true,true,true,true],'tree header layout at '+width);
    assert.ok(layout.gap>=0 && layout.gap<=6,'recent is immediately above local at '+width);
    await click('#wb-recent summary');
    const scrolled=await evalJs(`(()=>{
      const get=s=>document.querySelector(s), tree=get('#wb-tree-list'), rows=get('#wb-recent-list');
      const rect=s=>get(s).getBoundingClientRect().top, summary=rect('#wb-recent summary'), local=rect('[data-wb-host=local]'), tools=rect('#wb-tree-filter');
      tree.scrollTop=64;const delta=tree.scrollTop;
      const shared=delta>0 && Math.abs(summary-rect('#wb-recent summary')-delta)<1 && Math.abs(local-rect('[data-wb-host=local]')-delta)<1;
      const result={shared,fixedTools:tools===rect('#wb-tree-filter'),full:rows.scrollHeight===rows.clientHeight && rows.children.length===15};
      tree.scrollTop=0;return result;
    })()`);
    assert.deepEqual(scrolled,{shared:true,fixedTools:true,full:true},'single navigation scroll area at '+width);
  }
  const searchRecent=value=>evalJs('(()=>{const e='+$('#wb-tree-filter')+';e.value='+JSON.stringify(value)+';e.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await searchRecent('对话 14');await wait('document.querySelectorAll('+JSON.stringify(recent)+').length===1 && '+$(recent)+'.textContent.includes("对话 14")');
  await searchRecent('');await wait('document.querySelectorAll('+JSON.stringify(recent)+').length===15');
  await click(recent+':nth-child(2)');listingFailure=true;await click('#wb-backends');
  await wait($(note)+'.textContent.includes("暂时无法读取")');await click('#wb-backends-retry');
  await wait($(manager+' [data-wb-backend=broken]'));
  assert.equal(await evalJs($(manager)+'.getBoundingClientRect().width<=innerWidth'),true);
  const sampleLink=manager+' a[download$=".tgz"]';
  assert.doesNotMatch(await evalJs($(manager)+'.innerText'),/安装后端插件|请选择 v2 消息传输插件|可信来源/);
  assert.equal(await evalJs($('#wb-plugin-file')+'.labels[0].innerText'),'插件文件');
  assert.equal(await evalJs($(sampleLink)+'.getAttribute("href")'),'/workbench/plugins/example-backend.tgz');
  assert.equal(await evalJs($('#wb-plugin-file')+'.accept'),'.tgz');
  assert.equal(await evalJs($(manager+' a[href$="guide.md"]')+'.textContent'),'接口文档');
  assert.equal(await evalJs($(manager+' a[download="backend.d.ts"]')+'.getAttribute("href")'),'/workbench/plugins/backend.d.ts');
  await click('[data-wb-backend=broken]');await wait($(note)+'.textContent.includes("初始化失败")');
  for(const [name,contents,error] of [['demo.json','{}','请选择 npm .tgz'],['legacy.codex-backend.json','{"manifest":{},"files":{}}','请选择 npm .tgz'],
    ['empty.tgz',0,'文件为空'],['team.tgz',128*1024*1024+1,'超过 128 MiB']]) {
    await upload(name,contents);assert.equal(await evalJs($('#wb-plugin-install')+'.disabled'),true);await click('#wb-plugin-install');
    assert.ok((await evalJs($(note)+'.textContent')).includes(error));
  }
  await upload('TEAM.TGZ',128*1024*1024);assert.equal(await evalJs($('#wb-plugin-install')+'.disabled'),false);
  assert.equal(requests.filter(r=>r.action==='backends/install').length,0);
  await evalJs(`(async()=>{
    const link=`+$(sampleLink)+`, bytes=await (await fetch(link.href)).arrayBuffer(), transfer=new DataTransfer();
    transfer.items.add(new File([bytes],link.download,{type:'application/gzip'}));
    const input=`+$('#wb-plugin-file')+`;input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await click('#wb-plugin-install');await wait($(note)+'.textContent.includes("插件内容校验失败")');
  await click('#wb-plugin-install');await wait($(note)+'.textContent.includes("已安装 测试团队")');
  assert.equal(active,'base');const sent=requests.filter(r=>r.action==='backends/install');
  assert.deepEqual(sent.map(r=>r.raw),[archive,archive]);
  for(const r of sent) assert.deepEqual([r.type,r.site,r.selected,r.disposition],['application/octet-stream','same-origin','base',undefined]);
  await click('[data-wb-backend=team]');await wait($('.wb-layout')+'?.dataset.step==="tree" && '+$(recent+':nth-child(2)'));
  await click(recent+':nth-child(2)');await wait($('#wb-transcript')+'.textContent.includes("team / remote")');
  assert.equal(await evalJs($('#wb-input')+'.value'),'');
  await type('发到新后端');await click('#wb-send');await until(()=>requests.some(r=>r.action==='send'),'new backend accepted send');
  assert.deepEqual(requests.filter(r=>r.action==='send').map(r=>[r.selected,r.args.text,r.args.connectionId]),[['team','发到新后端','remote']]);
  await wait($('#wb-input')+'.value===""');await type('仅保留在新后端的草稿');
  await wait($('#wb-backend-label')+'.textContent.includes("测试团队")');
  const forkButton='#wb-fork', dialog='.wb-dialog', apply=dialog+' .wb-apply';
  const attempts=()=>requests.filter(r=>r.action==='forkThread');
  const otherBefore=otherApis.length;
  await wait($(forkButton)+'.offsetWidth>0 && !'+$(forkButton)+'.disabled');
  await click(forkButton);await wait($(dialog)+'.open && !'+$(apply)+'.disabled');
  assert.ok(await evalJs('['+$(forkButton)+','+$(apply)+'].every(el=>{const box=el.getBoundingClientRect();return box.left>=0 && box.right<=innerWidth;})'),'fork and confirmation fit the 320px viewport');
  assert.equal(attempts().length,0,'opening the confirmation is read-only');
  await click(apply);await wait($('.wb-dialog-note')+'.textContent.includes("这个插件暂不支持分叉")');
  assert.equal(attempts().length,1);
  assert.deepEqual(await evalJs('['+$('#wb-chat-title')+'.textContent,'+$('#wb-input')+'.value]'),['同名对话','仅保留在新后端的草稿']);
  await click(dialog+' .wb-close');
  rejectFork=false;await click(forkButton);await wait($(dialog)+'.open && !'+$(apply)+'.disabled');await click(apply);
  await wait('!'+$(dialog)+'.open && '+$('#wb-chat-title')+'.textContent==="远程独立对话"');
  assert.equal(await evalJs($('#wb-input')+'.value'),'');
  await type('只发送到分叉');await wait('!'+$('#wb-send')+'.disabled');await click('#wb-send');await wait($('#wb-input')+'.value===""');
  assert.equal(attempts().length,2);
  for(const {selected,args:{requestId,...scope}} of attempts()) {
    assert.equal(selected,'team');assert.match(requestId,/^[\da-f-]{36}$/);
    assert.deepEqual(scope,{connectionId:'remote',projectId:'p',threadId:'same'});
  }
  assert.deepEqual(requests.filter(r=>r.action==='send').map(r=>[r.selected,r.args.connectionId,r.args.threadId,r.args.text]),
    [['team','remote','same','发到新后端'],['team','remote',fork.id,'只发送到分叉']]);
  assert.equal(requests.filter(r=>r.action==='createThread').length,0);
  assert.equal(otherApis.length,otherBefore,'plugin rejection does not fall back to a different local API');
  await click('#wb-back-tree');await click('[data-wb-recent*=remote][data-wb-recent*=same]');
  await wait($('#wb-chat-title')+'.textContent==="同名对话" && '+$('#wb-input')+'.value==="仅保留在新后端的草稿"');
  brokenProjects=true;await command('Page.reload');await wait($('#wb-tree-note')+'?.textContent.includes("目录暂不可用")');
  await wait($('#wb-transcript')+'.textContent.includes("team / remote") && '+$('#wb-input')+'.value==="仅保留在新后端的草稿"');
  const archivedRecent='#wb-recent-list button[data-wb-recent*=remote][data-wb-recent*=same]';
  archived=true;await click('#wb-refresh');await wait($('.wb-layout')+'.dataset.step==="tree" && !'+$(archivedRecent));
  assert.ok(await evalJs($('#wb-recent-list button[data-wb-recent*=local]')+'.textContent.includes("同名对话")'));
  await click('#wb-refresh');await wait('!'+$('#wb-refresh')+'.disabled');
  assert.equal(await evalJs('!!'+$(archivedRecent)),false);
  assert.ok(await evalJs('!!'+$('[data-wb-recent*=branch]')),'archiving the source leaves its fork available');
  archived=false;
  await click('#wb-backends');await wait($('[data-wb-backend=base]'));brokenProjects=false;await click('[data-wb-backend=base]');
  await wait($('#wb-transcript')+'?.textContent.includes("base / remote") && '+$('#wb-input')+'.value==="仅保留在旧后端的草稿"');
  obsoleteProjects=true;await command('Page.reload');
  await wait($('#wb-transcript')+'?.textContent.includes("base / remote") && !'+$('[data-wb-host=local]'));
  const before=requests.filter(r=>r.action==='projects').length;
  delayedCatalog.resolve();await until(()=>requests.filter(r=>r.action==='projects').length>before,'stale bootstrap identity forces a clean load');
  await wait($('[data-wb-host=local]')+' && '+$('#wb-input')+'.value==="仅保留在旧后端的草稿"');
  assert.equal(await evalJs('!!'+$('[data-wb-host=foreign]')),false);
  assert.equal(requests.filter(r=>r.action==='send').length,2);
});

test('slow-query plugins only fetch selected chat content on demand and serialize five-minute directory updates in Edge',
  {skip:!existsSync(edge),timeout:90000},async t=>{
  const calls=[], selection=Promise.withResolvers(), gates=[];
  let slow=true, inactiveSlow=false, failToggle=true, generated='', interrupted=false;
  function gate() {
    const wait=Promise.withResolvers();gates.push(wait);return wait;
  }
  let waitProjects=gate(), waitContent;
  const firstReceipt=gate();
  const backends=()=>({active:'bridge',backends:[
    {id:'bridge',label:'办公中继',source:'installed',slowQuery:slow},
    {id:'secondary',label:'备用插件',source:'installed',slowQuery:inactiveSlow},
    {id:'simulator',source:'builtin',slowQuery:false},
  ]});
  const hosts=['local','remote'].map(id=>({id,name:id,kind:id==='local'?'local':'ssh',projects:[{id:'p',name:'项目'}]}));
  const rows=hosts.map(({id})=>({connectionId:id,projectId:'p',projectName:'项目',connectionName:id,
    id:'same',title:'对话 '+id,status:'idle',recencyAt:100}));
  const server=createServer(async(req,res)=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if (!path.startsWith('/api/workbench/')) {
      const file=path==='/workbench'?'index.html':path.slice(1);
      if (!assets.has(file)) {res.writeHead(404).end();return;}
      const type=file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html';
      res.writeHead(200,{'Content-Type':type+'; charset=utf-8'}).end(await readFile(new URL('../public/'+file,import.meta.url)));return;
    }
    const op=path.slice('/api/workbench/'.length), raw=(await Array.fromAsync(req)).join('');
    const args=raw?JSON.parse(raw):{},selected=req.headers['x-workbench-backend'];
    const call={op,args,method:req.method,selected,slowHeader:req.headers['x-workbench-slow-query'],at:Date.now()};
    calls.push(call);
    const reply=(data,status=200)=>snapshotReply(req,res,call,'bridge',op,status,data);
    if (op==='backends') {await selection.promise;reply(backends());return;}
    if (op==='backends/query-mode') {
      if (args.id==='secondary') {
        if (failToggle) {failToggle=false;reply({error:'暂时无法保存测试配置'},503);return;}
        inactiveSlow=args.slowQuery;
      } else if (args.id==='bridge') slow=args.slowQuery;
      reply(backends());return;
    }
    if (op==='projects') {if (waitProjects) await waitProjects.promise;reply({hosts});return;}
    if (op==='recent') {reply({threads:rows});return;}
    if (op==='threads') {reply({threads:rows.filter(r=>r.connectionId===args.connectionId)});return;}
    if (op==='forkThread') {
      if (selected!=='bridge' || args.connectionId!=='local' || args.projectId!=='p' || args.threadId!=='same' || !interrupted) {
        reply({error:'分叉来源不正确或仍在生成'},409);return;
      }
      const thread={...rows[0],id:'slow-fork',title:'独立的慢查询分叉'};
      rows.push(thread);reply({thread});return;
    }
    if (op==='send') {
      if(args.threadId==='slow-fork'){reply({accepted:true,mode:'start',turnId:'fork-turn'});return;}
      generated='第一段生成内容';reply({accepted:true,mode:'start',turnId:'live'});return;
    }
    if (op==='interrupt') {reply({accepted:true,turnId:args.expectedTurnId});return;}
    if (op==='content') {
      if (waitContent) await waitContent.promise;
      const thread=rows.find(r=>r.id===args.threadId && r.connectionId===args.connectionId && r.projectId===args.projectId);
      if (!thread) {reply({error:'错误的会话范围'},404);return;}
      if (generated && args.connectionId==='local') {
        reply({thread:{...thread,status:interrupted?'idle':'active'},hasMore:false,turns:[
          {id:'live',status:interrupted?'interrupted':'inProgress',userText:'开始生成',assistantText:generated}]});return;
      }
      reply({thread,hasMore:false,turns:[{id:'done',status:'completed',userText:'核实',assistantText:'来自 '+thread.connectionId+' 的正文'}]});return;
    }
    if (op==='read') {await firstReceipt.promise;reply({acknowledged:true});return;}
    if (op==='context') {reply({usage:null,compactionStatus:null});return;}
    reply({error:'未提供此操作'},501);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{selection.resolve();for(const g of gates)g.resolve();server.closeAllConnections();await new Promise(r=>server.close(r));});
  const {command,evalJs,resize}=await openBrowser(t);
  // Advance list polls without a five-minute sleep. Short timers still run
  // normally so selection debounces and visible read receipts can fire.
  await captureRequestBudgets(command);
  await command('Page.addScriptToEvaluateOnNewDocument',{source:`
    const scheduled=new Map(), originalSet=setTimeout, originalClear=clearTimeout, realNow=Date.now;
    let offset=0;
    Date.now=()=>realNow()+offset;
    window.setTimeout=(fn,ms,...args)=>{
      const timer=originalSet(fn,ms,...args);
      if(ms>=2000) scheduled.set(timer,{due:offset+ms,run:()=>fn(...args)});
      return timer;
    };
    window.clearTimeout=id=>{scheduled.delete(id);originalClear(id);};
    window.directoryTimers=()=>[...scheduled.values()].filter(task=>task.due-offset>=295000 && task.due-offset<=300000).length;
    window.advancePolls=ms=>{
      offset+=ms;
      for(const [timer,task] of [...scheduled]) {
        if (task.due<=offset) {clearTimeout(timer);task.run();}
      }
    };
  `});
  const $=s=>'document.querySelector('+JSON.stringify(s)+')';
  const wait=s=>until(()=>evalJs(s),s),click=s=>evalJs($(s)+'.click()');
  const ops=()=>calls.map(c=>c.op);
  const count=op=>calls.filter(c=>c.op===op).length;
  const recent=host=>'[data-wb-recent*="'+host+'"]';
  const project='[data-wb-project="p"][data-connection-id="local"]';
  const localThread='[data-wb-thread=same][data-connection-id=local]';
  const pendingReply=async(op,total)=>until(()=>count(op)===total,op+' received '+total+' times');
  await resize(1280,820);await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/workbench'});
  await command('Page.bringToFront');
  await pendingReply('backends',1);await delay(150);
  assert.deepEqual(ops(),['backends'],'read the local mode before any plugin request');
  selection.resolve();await pendingReply('projects',1);await delay(150);
  assert.deepEqual(ops(),['backends','projects'],'initial recent waits for projects');
  waitProjects.resolve();waitProjects=null;await wait('!!'+$(recent('remote')));
  await wait('directoryTimers()===1');
  assert.deepEqual(ops(),['backends','projects','recent']);
  assert.ok(calls[2].at-calls[1].at>=1350,'the slow plugin is given a gap between requests');
  await evalJs('advancePolls(294000)');await delay(150);
  assert.deepEqual(ops(),['backends','projects','recent'],'ordinary short list polling is disabled');
  waitProjects=gate();
  await evalJs('advancePolls(6000)');await pendingReply('projects',2);await delay(150);
  assert.equal(count('recent'),1,'second catalogue cycle also waits for its first reply');
  waitProjects.resolve();waitProjects=null;await pendingReply('recent',2);
  await click(project);await wait('!!'+$(localThread));await click(project);await click(project);await wait('!!'+$(localThread));
  await click(localThread);await click(recent('remote'));await click(recent('local'));
  await wait($('#wb-chat-title')+'.textContent.includes("local")');
  await delay(1750);
  assert.deepEqual(ops(),['backends','projects','recent','projects','recent','threads'],'open and switch without reading hidden data');
  await click('[data-wb-update-list="p"][data-connection-id="local"]');
  await pendingReply('threads',2);
  await wait('!!'+$('#wb-update-thread')+' && !'+$('#wb-update-thread')+'.hidden');
  await click('#wb-update-thread');await wait($('#wb-transcript')+'.textContent.includes("来自 local 的正文")');
  await until(()=>calls.some(c=>c.op==='read' && c.args.connectionId==='local'),'explicitly shown local result acknowledged');
  assert.equal(count('context')+count('models'),0,'no implicit supplementary metadata reads');
  await click(recent('remote'));
  await wait('!'+$('#wb-transcript')+'.textContent.includes("来自 local 的正文")');
  // Change scope after the peer received the read but before the reply arrives.
  firstReceipt.resolve();
  waitContent=gate();
  await click('#wb-update-thread');await pendingReply('content',2);await click('#wb-update-thread');
  await click(recent('local'));await wait($('#wb-transcript')+'.textContent.includes("来自 local 的正文")');
  waitContent.resolve();waitContent=null;await delay(1750);
  assert.equal(await evalJs($('#wb-transcript')+'.textContent.includes("来自 remote 的正文")'),false,'late reply cannot replace selected scope');
  assert.deepEqual(calls.filter(c=>c.op==='content').map(c=>c.args),['local','remote'].map(connectionId=>({connectionId,projectId:'p',threadId:'same'})));
  assert.equal(count('read'),1,'returning to a cached chat does not send another receipt');
  await click('#wb-refresh');await pendingReply('recent',3);await wait('!'+$('#wb-refresh')+'.disabled');
  assert.equal(count('content'),2,'directory refresh never fetches chat content');
  assert.equal(count('context')+count('models'),0);
  for (const op of ['projects','recent','threads']) assert.equal(calls.filter(c=>c.op===op).at(-1).responseStatus,204);
  await evalJs('const previousTime='+$('#wb-updated-at')+'.textContent, cachedRound='+$('#wb-transcript')+'.querySelector("[data-round]");advancePolls(61000)');
  await click('#wb-update-thread');await wait('!'+$('#wb-update-thread')+'.disabled && '+$('#wb-updated-at')+'.textContent!==previousTime');
  assert.equal(calls.filter(c=>c.op==='content').at(-1).responseStatus,204,'restored snapshot validates against the same host and dialog');
  assert.equal(await evalJs('cachedRound==='+$('#wb-transcript')+'.querySelector("[data-round]")'),true);
  assert.equal(count('read'),1,'unchanged cached content does not repeat a known read receipt');
  const beforeSend=calls.length;
  await evalJs('(()=>{const input='+$('#wb-input')+';input.value="开始生成";input.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await click('#wb-send');await wait($('#wb-input')+'.value===""');
  await delay(1750);
  assert.deepEqual(ops().slice(beforeSend),['send'],'successful send adds no automatic follow-up commands');
  assert.deepEqual([calls[beforeSend].args.connectionId,calls[beforeSend].args.threadId,calls[beforeSend].args.text],['local','same','开始生成']);
  const stop=$('#wb-stop');
  await wait(stop+'.offsetWidth>0 && !'+stop+'.disabled');
  assert.equal(await evalJs($('#wb-chat-status')+'.textContent'),'进行中');
  assert.equal(await evalJs($('#wb-fork')+'.disabled'),true,'an accepted send with an active turn disables forking even before the next manual read');
  await click('#wb-fork');assert.equal(await evalJs($('.wb-dialog')+'.open'),false);
  assert.equal(count('forkThread'),0);
  await evalJs('(()=>{const input='+$('#wb-input')+';input.value="还没发送的文字";input.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await click('#wb-stop');await pendingReply('interrupt',1);
  const {requestId,...target}=calls.find(c=>c.op==='interrupt').args;
  assert.match(requestId,/^[a-f0-9-]{36}$/);
  assert.deepEqual(target,{connectionId:'local',projectId:'p',threadId:'same',expectedTurnId:'live'});
  await wait($('#wb-send-note')+'.textContent.includes("更新对话") && '+$('#wb-send-note')+'.textContent.includes("停止请求")');
  await evalJs('advancePolls(9000)');await delay(1750);
  assert.deepEqual(ops().slice(beforeSend),['send','interrupt'],'stopping from the send acknowledgement causes no background reads');
  assert.equal(await evalJs($('#wb-input')+'.value'),'还没发送的文字');
  assert.doesNotMatch(await evalJs($('#wb-transcript')+'.textContent'),/已中断/);
  await click('#wb-update-thread');await wait($('#wb-transcript')+'.textContent.includes("第一段生成内容")');
  generated='第二段生成内容';
  await delay(1750);
  assert.deepEqual(ops().slice(beforeSend),['send','interrupt','content'],'an accepted stop may still have an active turn without starting a poll');
  assert.equal(await evalJs($('#wb-transcript')+'.textContent.includes("第二段生成内容")'),false);
  interrupted=true;await click('#wb-update-thread');await wait('!!document.querySelector("[data-round=live] [data-status=interrupted]")');
  assert.ok(await evalJs($('#wb-transcript')+'.textContent.includes("第二段生成内容")'));
  assert.equal(await evalJs(stop+'.offsetWidth'),0);
  assert.deepEqual(ops().slice(beforeSend),['send','interrupt','content','content']);
  assert.ok(calls.filter(c=>c.op!=='backends').every(c=>c.slowHeader==='1'),'requests also select the slow peer timeout');
  assert.deepEqual(await evalJs('[workbenchBudgets.threads,workbenchBudgets.content,workbenchBudgets.interrupt,workbenchBudgets.send]'),[185000,185000,100000,100000]);
  await wait('!'+$('#wb-fork')+'.disabled && '+$('#wb-backend-label')+'.textContent.includes("办公中继")');
  const beforeFork=calls.length;
  await click('#wb-fork');await wait($('.wb-dialog')+'.open && !'+$('.wb-dialog .wb-apply')+'.disabled');await click('.wb-dialog .wb-apply');
  await wait($('#wb-chat-title')+'.textContent==="独立的慢查询分叉" && !'+$('.wb-dialog')+'.open');
  assert.deepEqual(ops().slice(beforeFork),['forkThread']);
  await evalJs('(()=>{const e='+$('#wb-input')+';e.value="在分叉继续";e.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await wait('!'+$('#wb-send')+'.disabled');await click('#wb-send');await wait($('#wb-input')+'.value===""');
  await delay(1750);
  assert.deepEqual(ops().slice(beforeFork),['forkThread','send'],'slow mode opens and sends directly to the fork without fetching its transcript');
  for (const call of calls.slice(beforeFork)) {
    assert.equal(call.method,'POST');assert.equal(call.selected,'bridge');assert.equal(call.slowHeader,'1');
    assert.equal(call.args.connectionId,'local');assert.equal(call.args.projectId,'p');assert.match(call.args.requestId,/^[\da-f-]{36}$/);
  }
  assert.equal(calls[beforeFork].args.threadId,'same');assert.equal(calls[beforeFork+1].args.threadId,'slow-fork');
  assert.equal(calls[beforeFork+1].args.text,'在分叉继续');assert.equal(calls[beforeFork+1].args.expectedTurnId,undefined);
  await click('[data-wb-recent*=local][data-wb-recent*=same]');
  await wait($('#wb-chat-title')+'.textContent==="对话 local" && '+$('#wb-input')+'.value==="还没发送的文字"');

  const checkbox=id=>'[data-wb-query-mode="'+id+'"]', dialog='.wb-backend-dialog';
  await click('#wb-backends');await wait('!!'+$(checkbox('bridge')));
  assert.equal(await evalJs($(checkbox('bridge'))+'.checked'),true);
  assert.equal(await evalJs('!!'+$(checkbox('simulator'))),false);
  await click(checkbox('secondary'));
  await wait($(dialog+' [role=status]')+'.textContent.includes("暂时无法保存")');
  assert.equal(await evalJs($(checkbox('secondary'))+'.checked'),false);
  await click(checkbox('secondary'));await until(()=>inactiveSlow,'inactive backend changed');
  await wait($(checkbox('secondary'))+'.checked && !'+$(checkbox('secondary'))+'.disabled');
  assert.equal(await evalJs($(dialog)+'.open'),true,'changing an inactive backend keeps the current screen');
  const beforeReload=count('backends');
  await click(checkbox('bridge'));await until(()=>slow===false,'current backend changed');
  await until(()=>count('backends')>beforeReload,'the new document reads the active mode');
  await wait('!'+$(dialog)+'?.open && !!'+$(recent('local')));
  await click(recent('remote'));
  await wait($('#wb-transcript')+'.textContent.includes("来自 remote 的正文")');
  assert.ok(count('content')>2,'switching the active plugin back restores automatic content loading');
  assert.deepEqual(calls.filter(c=>c.op==='backends/query-mode').map(({method,args,selected})=>({method,args,selected})),
    ['secondary','secondary','bridge'].map(id=>({method:'POST',args:{id,slowQuery:id==='secondary'},selected:'bridge'})));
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
    const action=path.split('/').at(-1), data=raw ? JSON.parse(raw) : {}; requests.push({action,data});
    function reply(result,status=200){res.writeHead(status,{'Content-Type':'application/json','X-Workbench-Backend':'action-fixture'});res.end(JSON.stringify(result));}
    if(action==='backends') reply({active:'action-fixture',backends:[{id:'action-fixture',source:'installed',slowQuery:false}]});
    else if(action==='projects') reply({hosts});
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
