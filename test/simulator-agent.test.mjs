import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexClient } from '../src/codex.mjs';
import { createSimulatorAgent } from '../src/simulator-agent.mjs';
import { createTransportBackend,createTransportPeer,decodeTransportMessage } from '../src/workbench/transport.mjs';
import { Store, SIMULATOR_ACCOUNT } from '../src/store.mjs';

const prefix = '/agent-dummy-UI/';
const target = {connectionId:'remote',projectId:'project:p',threadId:'shared'};
function turn(n) {
  return {id:'turn-'+n,status:'completed',completedAt:1700000000+n,items:[
    {type:'userMessage',content:[{type:'text',text:'repeat'}]},
    {type:'agentMessage',phase:'final_answer',text:'**result**\n\n```sh\necho ' + n + '\n```'},
  ]};
}

function host(name) {
  const api = new CodexClient();
  const thread = {id:'shared',title:name,cwd:'/work',projectId:'p',status:'idle',updatedAt:1720000000};
  const turns = Array.from({length:145}, (_,i)=>turn(i));
  const requests = [];
  const catalog = [{id:'p',name:name+' project',roots:['/work']},{id:'empty',name:'Empty',roots:['/empty']}];
  api.listProjects = async () => catalog;
  api.projectCatalog = async () => ({projects:catalog,authoritative:true});
  api.listThreads = async () => thread.archived ? [] : [thread];
  api.observe = async () => {};
  api.request = async (method,args) => {
    requests.push({method,args});
    if (method === 'thread/read') return {thread:{
      ...thread, name:thread.title, status:{type:thread.status}, historyMode:thread.legacy ? 'full' : 'paginated',
      ...(args.includeTurns && {turns}),
    }};
    assert.equal(method,'thread/turns/list');
    const desc = turns.toReversed();
    const cursor = args.cursor ? desc.findIndex(t=>t.id===args.cursor) + 1 : 0;
    const data = desc.slice(cursor,cursor+args.limit);
    return {data,nextCursor:cursor+data.length < desc.length ? data.at(-1).id : null};
  };
  api.createThread = async ({projectId}) => ({id:'new',title:name+' new',projectId,status:'idle'});
  return {api,thread,turns,catalog,requests};
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'sim-agent-'));
  const local = host('Local'), remote = host('SSH'), wsl = host('WSL');
  const hosts = [{id:'local',name:'Local',kind:'local'}, {id:'remote',name:'SSH',kind:'ssh'},
    {id:'linux',name:'Ubuntu',kind:'wsl'},{id:'offline',name:'Offline',unavailableReason:'offline'}];
  const codex = {listConnections:()=>hosts, forConnection:id=>({local,remote,linux:wsl})[id].api};
  let store, agent;
  const open = () => { store = new Store(dir); agent = createSimulatorAgent({codex,store}); };
  open();
  t.after(()=>{agent.dispose();store.close();rmSync(dir,{recursive:true,force:true});});
  return {local,remote,wsl,hosts,codex,get store(){return store;},get agent(){return agent;},
    run:(name,args)=>agent(prefix+name,args),reopen(){agent.dispose();store.close();open();}};
}

test('strict commands enumerate healthy hosts and visible projects independently, including empty projects', async t => {
  const f = fixture(t);
  const {hosts} = await f.run('projects',{});
  assert.deepEqual(hosts.map(h=>[h.id,h.projects.length]), [['local',2],['remote',2],['linux',2],['offline',0]]);
  assert.equal(hosts[1].projects.find(p=>p.id==='project:empty').canCreateThread,true);
  assert.equal(hosts[3].error,'offline');
  const {threadId,...project} = target;
  assert.deepEqual((await f.run('threads',project)).threads.map(t=>[t.id,t.title,t.status]), [['shared','SSH','idle']]);
  await assert.rejects(f.agent(' /agent-dummy-UI/projects',{}),{status:400});
  await assert.rejects(f.run('projects',{extra:'value'}),{status:400});
  await assert.rejects(f.run('threads',{...project,connectionId:'offline'}),{status:503});
  await assert.rejects(f.run('content',{...target,projectId:'project:empty'}),{status:404});
  f.remote.thread.archived = true;
  await assert.rejects(f.run('content',target),{status:404});
  assert.equal(f.remote.requests.length,0);
  assert.equal((await f.run('content',{...target,connectionId:'linux'})).thread.title,'WSL');
});

test('the project tree lists a host once while a still-valid route alias can read its own thread',async t => {
  const f=fixture(t);
  let registered=true;
  f.codex.listConnections = options => f.hosts.filter(h=>h.id !== 'remote' || (options?.includeAliases && registered));
  assert.ok(!(await f.run('projects',{})).hosts.some(h=>h.id === 'remote'));
  assert.equal((await f.run('content',target)).thread.title,'SSH');
  const read=f.remote.api.getThread.bind(f.remote.api);
  f.remote.api.getThread=async (...args) => {const value=await read(...args);registered=false;return value;};
  await assert.rejects(f.run('content',target),{status:409});
  await assert.rejects(f.run('content',target),{status:404});
});

test('recent returns the global fifteen openable chats by native activity and reads only paged recent metadata',async t => {
  const f=fixture(t);
  const local=[
    {...f.local.thread,id:'removed',projectId:'deleted',recencyAt:1004},
    {...f.local.thread,id:'archive',archived:true,recencyAt:1003},
    {...f.local.thread,projectId:null,cwd:'/work/nested/src',recencyAt:1001,updatedAt:1},
    {...f.local.thread,id:'shared',recencyAt:1000},
    {...f.local.thread,id:'stand',projectId:null,cwd:'/no-project',standalone:true,recencyAt:999},
    ...Array.from({length:35},(_,i)=>({...f.local.thread,id:'visible-'+i,recencyAt:900-i})),
  ];
  f.local.catalog.push({id:'nested',name:'Nested',roots:['/work/nested']});
  const reads=[];
  for (const [host,rows] of [[f.local,local],[f.remote,[{...f.remote.thread,recencyAt:1002}]],
    [f.wsl,[{...f.wsl.thread,id:'legacy',projectId:null,updatedAt:998}]]]) {
    const catalog=host.api.projectCatalog;
    host.api.projectCatalog=async () => {
      reads.push(host);
      return host===f.wsl ? {projects:[],authoritative:false} : catalog();
    };
    host.api.listThreads=async () => assert.fail('recent must not list all chats');
    host.api.getThread=async () => assert.fail('recent must not read chat bodies');
    host.api.listRecentThreads=async ({limit,cursor})=>{
      assert.ok(limit>0 && limit<=15);
      const offset=Number(cursor || 0);
      const threads=rows.slice(offset,offset+Math.min(5,limit));
      return {threads,nextCursor:offset+threads.length<rows.length ? String(offset+threads.length) : null};
    };
  }
  const result=await f.run('recent',{});
  assert.equal(result.pending,false);
  assert.deepEqual(result.unavailableHosts,[{id:'offline',name:'Offline'}]);
  assert.equal(result.threads.length,15);
  assert.equal(new Set(reads).size,3);
  assert.equal(reads.length,3);
  assert.deepEqual(result.threads.slice(0,4).map(r=>[r.connectionId,r.id,r.projectId,r.projectName,r.recencyAt]),[
    ['remote','shared','project:p','SSH project',1002],['local','shared','project:nested','Nested',1001],
    ['local','stand','standalone','无项目对话',999],['linux','legacy','history','历史对话',998],
  ]);
  assert.deepEqual(result.threads.slice(4).map(r=>r.id),Array.from({length:11},(_,i)=>'visible-'+i));
  await assert.rejects(f.run('recent',{limit:16}),{status:400});
  for (const [index,host,row] of [[0,f.remote,f.remote.thread],[1,f.local,local[2]],[2,f.local,local[4]],[3,f.wsl,
    {...f.wsl.thread,id:'legacy',projectId:null}]]) {
    host.api.listThreads=async ({includedThreadIds})=>includedThreadIds.includes(row.id)?[row]:[];
    host.api.getThread=async id=>{assert.equal(id,row.id);return {...row,turns:[]};};
    const {id,connectionId,projectId,connectionName}=result.threads[index];
    assert.ok(connectionName);
    assert.equal((await f.run('content',{connectionId,projectId,threadId:id})).thread.title,row.title);
  }
});

test('a slow host does not block recent chats from other hosts and its delayed result is merged once', {timeout:6000},async t => {
  const f=fixture(t), gate=Promise.withResolvers();
  let reads=0;
  f.local.api.listRecentThreads=async()=>({threads:[f.local.thread],nextCursor:null});
  f.wsl.api.listRecentThreads=async()=>({threads:[],nextCursor:null});
  f.remote.api.listRecentThreads=async()=>{reads++;return gate.promise;};
  const partial=await f.run('recent',{});
  assert.equal(partial.pending,true);
  assert.deepEqual(partial.threads.map(t=>t.connectionId),['local']);
  gate.resolve({threads:[{...f.remote.thread,recencyAt:f.local.thread.updatedAt+1}],nextCursor:null});
  const ready=await f.run('recent',{});
  assert.deepEqual(ready.threads.map(t=>t.connectionId),['remote','local']);
  assert.equal(ready.pending,false);
  assert.equal(reads,1);
});

for (const legacy of [false,true]) {
  test('full Markdown history survives repeated text, paging and a concurrent appended turn on '+(legacy?'legacy':'paged')+' servers', async t => {
    const f = fixture(t);
    f.remote.thread.legacy = legacy;
    const pages = [];
    let args = target;
    for (;;) {
      const page = await f.run('content',args);
      pages.unshift(page.turns);
      assert.equal(page.thread.title,'SSH');
      assert.ok(page.turns.length > 0 && page.turns.length <= 20);
      if (!page.hasMore) break;
      if (pages.length === 1) f.remote.turns.push(turn(145));
      args = {...target,beforeTurnId:page.turns[0].id};
    }
    const history = pages.flat();
    assert.deepEqual(history.map(t=>t.id), Array.from({length:145},(_,i)=>'turn-'+i));
    assert.ok(history.every(t=>t.userText==='repeat'));
    assert.equal(history[100].assistantText,'**result**\n\n```sh\necho 100\n```');
    if (!legacy) assert.equal(f.remote.requests.filter(r=>r.method==='thread/turns/list').length,pages.length);
    await assert.rejects(f.run('content',{...target,beforeTurnId:'missing'}),{status:409});
  });
}

test('external workbench only fetches three native turns at a time and reuses history across a shifted cursor', async t=>{
  const f=fixture(t), peer=createTransportPeer(f.agent), replies=[];
  const client=await createTransportBackend(({onMessage})=>({async send(request){
    const reply=await peer(request);
    replies.push(decodeTransportMessage(reply).data);
    onMessage(reply);
  }}));
  t.after(()=>client.dispose());
  const read=beforeTurnId=>client.content({...target,...(beforeTurnId && {beforeTurnId})});
  const ids=page=>page.turns.map(t=>t.id);
  const first=await read();
  assert.deepEqual(ids(first),['turn-142','turn-143','turn-144']);
  assert.equal(first.hasMore,true);
  assert.equal(f.remote.requests.find(r=>r.method==='thread/turns/list').args.limit,3);
  const older=await read('turn-142');
  assert.deepEqual(ids(older),['turn-139','turn-140','turn-141']);
  assert.deepEqual(ids(await read('turn-139')),['turn-136','turn-137','turn-138']);
  f.remote.turns.push(turn(145));
  const next=await read();
  assert.deepEqual(ids(next),['turn-143','turn-144','turn-145']);
  const shifted=await read('turn-143');
  assert.deepEqual(ids(shifted),['turn-140','turn-141','turn-142']);
  assert.deepEqual(replies.at(-1).k.turns,[0,1,2],'no repeated body on a shifted page');
  assert.deepEqual(await read('turn-143'),shifted);
  assert.deepEqual(Object.keys(replies.at(-1)).sort(),['h','id']);
  assert.deepEqual(ids(await read('turn-140')),['turn-137','turn-138','turn-139']);
  assert.deepEqual(replies.at(-1).k.turns,[0,1,2],'reuse continues on the next shifted page');
  assert.equal((await f.run('content',target)).turns.length,20,'local history keeps its original pagination');
});

test('a local Desktop turn keeps interleaved questions, user replies and answers across the plugin and incremental refresh',async t=>{
  const f=fixture(t), {turns,api}=f.local, replies=[];
  const scope={...target,connectionId:'local'};
  const peer=createTransportPeer(f.agent);
  const client=await createTransportBackend(({onMessage})=>({async send(request){
    const reply=await peer(request);
    replies.push(decodeTransportMessage(reply).data);
    onMessage(reply);
  }}));
  t.after(()=>client.dispose());
  const user=text=>({type:'userMessage',content:[{type:'text',text}]});
  const reply=answers=>user('<send_user_message_question_reply>\n'+JSON.stringify(answers.map(answer=>({
    questionItemId:'private-question-id',question:'do not repeat the question',answer,
  })))+'\n</send_user_message_question_reply>');
  const agent=(id,text,other={})=>({type:'agentMessage',phase:'final_answer',id,text,...other});
  const turn=turns.at(-1);
  turn.status='inProgress';
  delete turn.completedAt;
  const prompt='choose 🙂',long='distinct saved reply '+('a'.repeat(1300));
  turn.items=[user(prompt),agent('p','检查',{phase:'commentary'}),agent('first','第一问？',{delivery:'async'}),
    reply(['继续']),agent('msg',long),agent('second','还有两问',{delivery:'async'}),reply(['甲','乙']),
    {type:'commandExecution',aggregatedOutput:'private-tool-output'},{type:'reasoning',content:['private-reasoning']}];
  api.liveOutput.set('shared',{turnId:turn.id,items:new Map([
    ['first',{text:'第一问？',completed:true}],['more',{text:'stream',partial:true}],
  ])});
  const first=(await client.content(scope)).turns.at(-1);
  assert.equal(first.userText,prompt+'\n\n继续\n\n1. 甲\n2. 乙');
  assert.equal(first.progress,'检查\n\n第一问？\n\n还有两问');
  assert.equal(first.assistantText,long+'\n\nstream');
  assert.equal(first.liveTextPartial,true);
  assert.deepEqual(first.layout,[['u',prompt.length],['p',2],['q',4],['u',2],['a',long.length],['q',4],['u',9],['a',6]]);
  assert.doesNotMatch(JSON.stringify(first),/private-|do not repeat/);
  assert.equal(JSON.stringify(first).split(long).length,2,'each body appears only once');
  turn.items.push(agent('more','stream finished'));
  turn.status='completed';turn.completedAt=1760000010;
  const last=(await client.content(scope)).turns.at(-1);
  assert.deepEqual(last.layout,[...first.layout.slice(0,-1),['a',15]]);
  assert.equal(last.assistantText,long+'\n\nstream finished');
  assert.ok(!JSON.stringify(replies.at(-1)).includes(long));
  assert.equal(last.liveTextPartial,undefined);
  assert.deepEqual(await client.read({...scope,turnId:turn.id}),{acknowledged:true});
  assert.equal((await api.getThread('shared',{limit:1,observe:false})).turns[0].assistantText,'stream finished');
  assert.equal((await client.content(scope)).turns.at(-1).id,turn.id);
  assert.deepEqual(Object.keys(replies.at(-1)).sort(),['h','id']);
});

test('a legacy local question alone is not a final answer or a readable receipt and literal text stays intact',async t=>{
  const f=fixture(t), scope={...target,connectionId:'local'};
  f.local.thread.legacy=true;
  const turn=f.local.turns.at(-1);
  const literal='<send_user_message_question_reply>not json</send_user_message_question_reply>';
  turn.items=[{type:'userMessage',content:[{type:'text',text:literal}]},
    {type:'agentMessage',delivery:'async',phase:'final_answer',text:'confirm?'}];
  const latest=(await f.run('content',scope)).turns.at(-1);
  assert.equal(latest.assistantText,'');
  assert.equal(latest.userText,literal);
  assert.deepEqual(latest.layout,[['u',literal.length],['q',8]]);
  await assert.rejects(f.run('read',{...scope,turnId:turn.id}),{status:409});
});

test('expired native cursors recover using the last displayed turn ID', async t => {
  const f = fixture(t), client = f.remote.api;
  const first = await f.run('content',target);
  const native = client.request.bind(client);
  let expired = false;
  client.request = async (method, args) => {
    if (!expired && method === 'thread/turns/list' && args.cursor) {
      expired = true;
      throw Object.assign(new Error('invalid cursor'), {code:-32602});
    }
    return native(method,args);
  };
  f.remote.turns.push(turn(145));
  const older = await f.run('content',{...target,beforeTurnId:first.turns[0].id});
  assert.equal(expired,true);
  assert.deepEqual(older.turns.map(t=>t.id), Array.from({length:20},(_,i)=>'turn-'+(i+105)));
});

test('only an explicitly acknowledged completed body affects the single office recipient; polling, drafts and history stay separate', async t => {
  const f = fixture(t), store = f.store;
  store.saveSettings({url:'https://example.invalid',appId:'fixture',token:'test'});
  const account = store.activeOfficeAccount();
  store.setCompletionEnabled(account,'office',true,1);
  const event = {connectionId:'remote',threadId:'shared',turnId:'turn-144',completedAt:1700000144000};
  const [recipient] = store.completionTargets();
  assert.equal(store.enqueueCompletion(recipient,event,'unread'),true);
  const read = {...target,turnId:'turn-144'};
  await assert.rejects(f.run('read',read),{status:409});
  await f.run('content',target);
  assert.equal(store.dueReplies(account,10).length,1);
  await assert.rejects(f.run('read',{...read,connectionId:'linux'}),{status:409});
  assert.deepEqual(await f.run('read',read),{acknowledged:true});
  assert.deepEqual(store.dueReplies(account,10),[]);
  store.setCompletionEnabled(account,'second',true,1);
  const other = {...event,turnId:'turn-143',completedAt:event.completedAt-1000};
  for (const recipient of store.completionTargets()) store.enqueueCompletion(recipient,other,'keep');
  await f.run('read',{...target,turnId:'turn-143'});
  assert.equal(store.dueReplies(account,10).length,2);
  f.remote.thread.status='active';
  f.remote.turns.push({id:'draft',status:'inProgress',items:[{type:'plan',text:'working'}]});
  f.remote.api.liveOutput.set('shared',{turnId:'draft',items:new Map([['a',{text:'partial **Markdown',partial:true}]])});
  const snapshot = await f.run('content',target);
  assert.equal(snapshot.thread.status,'active');
  assert.deepEqual(snapshot.turns.at(-1),{id:'draft',status:'inProgress',userText:'',assistantText:'partial **Markdown',progress:'working',liveTextPartial:true});
  await assert.rejects(f.run('read',{...target,turnId:'draft'}),{status:409});
  assert.deepEqual(store.simulatorMessages('office').messages,[]);
  assert.equal(store.session(SIMULATOR_ACCOUNT,'office'),null);
});

test('native turn/start acknowledgement returns before completion; duplicate requests, restarts and explicit steering do not start another turn', async t => {
  const f = fixture(t), api = f.remote.api;
  const resume = Promise.withResolvers(), methods = [];
  api.connect = async () => {};
  api.rpc = async (method, args) => {
    methods.push([method,args]);
    if (method === 'thread/resume') return {thread:{status:{type:'idle'}}};
    if (method === 'turn/start') return resume.promise;
    return {};
  };
  const args = {...target,requestId:'id',text:'\nkeep Markdown **unchanged**\n'};
  const first = f.run('send',args), second = f.run('send',args);
  await assert.rejects(f.run('send',{...args,text:'changed'}),{status:409});
  resume.resolve({turn:{id:'mine',status:'inProgress'}});
  const accepted = {accepted:true,mode:'start',turnId:'mine'};
  assert.deepEqual(await first,accepted);
  assert.deepEqual(await second,accepted);
  assert.equal(f.agent.busy(),true);
  assert.equal(methods.filter(([m])=>m==='turn/start').length,1);
  assert.equal(methods.find(([m])=>m==='turn/start')[1].input[0].text,args.text);
  await assert.rejects(f.run('send',{...args,requestId:'overlap'}),{status:409});
  api.steerTurn = async (id,text,turnId) => {
    assert.deepEqual([id,text,turnId],['shared','append','mine']);
  };
  assert.deepEqual(await f.run('send',{...args,text:'append',requestId:'s',expectedTurnId:'mine'}),
    {accepted:true,mode:'steer',turnId:'mine'});
  api.turns.get('shared').notify('turn/completed',{turn:{id:'mine',status:'completed',items:[]}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.agent.busy(),false);
  f.reopen();
  assert.deepEqual(await f.run('send',args),accepted);
  assert.equal(methods.filter(([m])=>m==='turn/start').length,1);
  await assert.rejects(f.run('send',{...args,requestId:'stale',expectedTurnId:'mine'}),{status:409});
});

test('interrupt targets the acknowledged turn even before history catches up and replays its receipt across restarts', async t => {
  const f = fixture(t), api = f.remote.api, rpc = [];
  const stopped = Promise.withResolvers();
  api.transport = {};
  api.connect = async () => {};
  api.rpc = async (method,args) => {
    rpc.push([method,args]);
    if (method === 'thread/resume') return {thread:{status:{type:'idle'}}};
    if (method === 'turn/start') return {turn:{id:'fresh',status:'inProgress'}};
    if (method === 'turn/interrupt') return stopped.promise;
    return {};
  };
  const start = await f.run('send',{...target,text:'start',requestId:'start'});
  const args = {...target,expectedTurnId:start.turnId,requestId:'stop'};
  try {
    // History still shows the latest completed turn. It is not a valid target,
    // and it must not prevent interruption of the subsequent acknowledged turn.
    assert.equal(f.remote.thread.status,'idle');
    await assert.rejects(f.run('interrupt',{...args,expectedTurnId:'turn-144',requestId:'stale'}),{status:409});
    const both = Promise.all([f.run('interrupt',args),f.run('interrupt',args)]);
    stopped.resolve({});
    const result = {accepted:true,turnId:'fresh'};
    assert.deepEqual(await both,[result,result]);
    api.turns.get('shared').notify('turn/completed',{turn:{id:'fresh',status:'interrupted',items:[]}});
    await new Promise(resolve=>setImmediate(resolve));
    f.reopen();
    assert.deepEqual(await f.run('interrupt',args),result);
    await assert.rejects(f.run('interrupt',{...args,expectedTurnId:'different'}),{status:409});
    assert.deepEqual(rpc.filter(([method])=>method==='turn/interrupt'),[
      ['turn/interrupt',{threadId:'shared',turnId:'fresh'}],
    ]);
  } finally {
    stopped.resolve({});
    api.turns.get('shared')?.notify('turn/completed',{turn:{id:'fresh',status:'interrupted',items:[]}});
  }
});

test('a confirmed interruption is distinct from a system error in workbench content and lists', async t => {
  const f=fixture(t), last=f.remote.turns.at(-1);
  last.status='interrupted';
  Object.assign(f.remote.thread,{lastTurnStatus:last.status,lastTurnCompletedAt:last.completedAt});
  assert.equal((await f.run('content',target)).thread.status,'interrupted');
  const {threadId,...project}=target;
  assert.equal((await f.run('threads',project)).threads[0].status,'interrupted');
  last.error={message:'connection lost'};
  const {thread}=await f.run('content',target);
  assert.equal(thread.status,'error');
  assert.equal(thread.error,'connection lost');
  delete last.error;
  f.remote.thread.status='systemError';
  assert.equal((await f.run('content',target)).thread.status,'error');
});

test('interrupt rejects invalid scope and parameters before any native call and distinguishes failed preflight from an uncertain write', async t => {
  const f = fixture(t), args = {...target,expectedTurnId:'native-turn',requestId:'stop'};
  const calls = [];
  f.local.api.interruptTurn = () => assert.fail('wrong host received interrupt');
  f.remote.api.interruptTurn = async (...params) => {
    calls.push(params);
    if (calls.length === 1) throw Object.assign(new Error('无法核实当前轮次。'),{status:503});
    throw Object.assign(new Error('停止请求是否受理仍待确认。'),{status:409,code:'outcome_unknown'});
  };
  for (const key of Object.keys(args)) {
    const missing = {...args};
    delete missing[key];
    await assert.rejects(f.run('interrupt',missing),{status:400});
  }
  await assert.rejects(f.run('interrupt',{...args,projectId:'project:empty',requestId:'wrong-project'}),{status:404});
  f.remote.thread.archived = true;
  await assert.rejects(f.run('interrupt',{...args,requestId:'archived'}),{status:404});
  f.remote.thread.archived = false;
  assert.equal(calls.length,0);
  await assert.rejects(f.run('interrupt',args),{status:503});
  f.reopen();
  await assert.rejects(f.run('interrupt',args),{status:409,code:'outcome_unknown'});
  f.reopen();
  await assert.rejects(f.run('interrupt',args),{status:409,code:'outcome_unknown'});
  assert.deepEqual(calls,[['shared','native-turn'],['shared','native-turn']]);
  f.remote.api.interruptTurn = undefined;
  await assert.rejects(f.run('interrupt',{...args,requestId:'unsupported'}),{status:501});
});

test('fork keeps the source directory and history on the selected host and returns one durable child receipt', async t => {
  const f=fixture(t), args={...target,requestId:'fork'};
  const calls=[], started=Promise.withResolvers(), finish=Promise.withResolvers();
  f.remote.thread.cwd='/work/subdir';
  f.remote.api.getThread=()=>assert.fail('fork must not fetch or copy history through the workbench');
  f.local.api.forkThread=()=>assert.fail('workbench targeted the wrong host');
  f.remote.api.forkThread=async (id,options)=>{
    calls.push({id,options});
    started.resolve();
    await finish.promise;
    return {id:'child',title:'分叉 · SSH',updatedAt:1786200011,status:'idle',turns:[{id:'private-turn'}]};
  };
  const first=f.run('forkThread',args);
  await started.promise;
  const repeat=f.run('forkThread',args);
  finish.resolve();
  const receipt={thread:{id:'child',title:'分叉 · SSH',status:'idle',updatedAt:1786200011}};
  assert.deepEqual(await Promise.all([first,repeat]),[receipt,receipt]);
  f.reopen();
  assert.deepEqual(await f.run('forkThread',args),receipt);
  await assert.rejects(f.run('forkThread',{...args,connectionId:'local'}),{status:409});
  await assert.rejects(f.run('forkThread',{...args,threadId:'another'}),{status:409});
  assert.deepEqual(calls,[{id:'shared',options:{projectId:'p',cwd:'/work/subdir'}}]);
});

test('fork requires a visible source in a registered project and refuses active turns and unavailable hosts', async t => {
  const f=fixture(t), args={...target,requestId:'rejected'};
  let writes=0;
  f.remote.api.forkThread=async ()=>{writes++;return {id:'child',status:'idle'};};
  await assert.rejects(f.run('forkThread',{...args,history:['injected']}),{status:400});
  for (const key of Object.keys(args)) {
    const missing={...args};
    delete missing[key];
    await assert.rejects(f.run('forkThread',missing),{status:400});
  }
  await assert.rejects(f.run('forkThread',{...args,connectionId:'offline'}),{status:503});
  await assert.rejects(f.run('forkThread',{...args,requestId:'wrong-project',projectId:'project:empty'}),{status:404});
  f.remote.thread.archived=true;
  await assert.rejects(f.run('forkThread',{...args,requestId:'archived'}),{status:404});
  f.remote.thread.archived=false;
  f.remote.thread.status='active';
  await assert.rejects(f.run('forkThread',{...args,requestId:'active'}),{status:409,message:/正在运行/});
  f.remote.thread.status='idle';
  f.remote.api.hasActiveTurn=()=>true;
  await assert.rejects(f.run('forkThread',{...args,requestId:'just-started'}),{status:409,message:/正在运行/});
  f.remote.api.hasActiveTurn=()=>false;
  Object.assign(f.remote.thread,{projectId:null,standalone:true,cwd:'/unregistered'});
  await assert.rejects(f.run('forkThread',{...args,projectId:'standalone',requestId:'standalone'}),{status:409,message:/已登记/});
  f.remote.thread.standalone=false;
  f.remote.api.projectCatalog=async ()=>({authoritative:false,projects:[]});
  await assert.rejects(f.run('forkThread',{...args,projectId:'history',requestId:'history'}),{status:409,message:/已登记/});
  assert.equal(writes,0);
  f.wsl.api.forkThread=undefined;
  await assert.rejects(f.run('forkThread',{...args,connectionId:'linux',requestId:'unsupported'}),{status:501});
});

test('fork retries preflight outages but never repeats a native fork whose result could not be confirmed', async t => {
  const f=fixture(t), args={...target,requestId:'lost-ack'};
  let attempts=0;
  f.remote.api.forkThread=async ()=>{
    if (++attempts===1) throw Object.assign(new Error('无法核实原对话。'),{status:503});
    throw new Error('lost acknowledgement');
  };
  await assert.rejects(f.run('forkThread',args),{status:503});
  f.reopen();
  await assert.rejects(f.run('forkThread',args),{status:409,code:'outcome_unknown'});
  f.reopen();
  await assert.rejects(f.run('forkThread',args),{status:409,code:'outcome_unknown',message:/项目中的对话列表/});
  assert.equal(attempts,2);
});

test('project creation of a chat shares the send request namespace; abandoned requests remain uncertain after restart', async t => {
  const f = fixture(t);
  const args = {connectionId:'remote',projectId:'project:empty',requestId:'once'};
  let calls = 0;
  f.remote.api.createThread = async input => {
    assert.deepEqual(input,{projectId:'empty',cwd:'/empty'});
    calls++; return {id:'new',title:'New',status:'idle'};
  };
  const created = {thread:{id:'new',title:'New',status:'idle'}};
  assert.deepEqual(await f.run('createThread',args),created);
  f.reopen();
  assert.deepEqual(await f.run('createThread',args),created);
  await assert.rejects(f.run('send',{...target,text:'x',requestId:'once'}),{status:409});
  await assert.rejects(f.run('createThread',{...args,requestId:'orphan',projectId:'standalone'}),{status:404});
  assert.equal(calls,1);
  const wait = Promise.withResolvers(), entered = Promise.withResolvers();
  f.remote.api.createThread = () => {entered.resolve();return wait.promise;};
  const pending = f.run('createThread',{...args,requestId:'interrupted'});
  await entered.promise;
  f.agent.dispose();
  await assert.rejects(pending,{status:503});
  f.reopen();
  await assert.rejects(f.run('createThread',{...args,requestId:'interrupted'}),{status:409,code:'outcome_unknown'});
  wait.resolve({id:'late',title:'Late',status:'idle'});
});

test('native writer conflict, resume disconnection and compression all precede submission; lost start remains uncertain',async t=>{
  const f=fixture(t), {api}=f.local, calls=[];
  const args={...target,connectionId:'local',text:'continue',requestId:'locked'};
  const peer=createTransportPeer(f.agent);
  const client=await createTransportBackend(({onMessage})=>({async send(request){onMessage(await peer(request));}}));
  t.after(()=>client.dispose());
  api.connect=async()=>{};
  let mode='locked',conflicts=0;
  api.onWriterConflict=()=>conflicts++;
  api.transport={write(line){
    const {id,method}=JSON.parse(line);
    calls.push(method);
    if (method==='thread/resume' && mode==='locked') return api.receive({id,error:{code:-32600,message:'thread xyz already has an active writer'}});
    if (method==='thread/resume' && mode==='offline') return api.receive({id,error:{code:-32000,message:'offline token=secret'}});
    if (method==='turn/start' && mode==='lost') {
      api.disconnect(api.transport,new Error('lost start acknowledgement'));return;
    }
    const result=method==='turn/start'?{turn:{id:'accepted',status:'completed'}}:{thread:{id:'shared',status:{type:'idle'}}};
    api.receive({id,result});
  },close(){}};
  await assert.rejects(client.send(args),e=>e.status===409 && !e.code && /消息未发送.*占用/.test(e.message));
  assert.equal(conflicts,1);
  await assert.rejects(client.send(args),{message:/占用/});
  assert.equal(calls.length,1);
  api.compactions.set('shared',{});
  await assert.rejects(client.send({...args,requestId:'compacting'}),{status:409,message:/消息未发送.*压缩/});
  api.compactions.clear();
  mode='offline';
  const retry={...args,requestId:'retry'};
  await assert.rejects(client.send(retry),e=>e.status===503 && /消息未发送.*offline/.test(e.message) && !e.message.includes('secret'));
  assert.equal(calls.includes('turn/start'),false);
  mode='ready';
  assert.equal((await client.send(retry)).turnId,'accepted');
  await new Promise(resolve=>setImmediate(resolve));
  mode='lost';
  for (let i=0;i<2;i++) await assert.rejects(client.send({...args,requestId:'lost'}),{status:409,code:'outcome_unknown'});
  assert.equal(calls.filter(x=>x==='turn/start').length,2);
});

test('local steering distinguishes failure to inspect the current turn from loss after turn/steer',async t=>{
  const f=fixture(t), {thread,turns,api}=f.local;
  thread.status='active';
  const turn=turns.at(-1);
  turn.status='inProgress';
  const args={...target,connectionId:'local',text:'continue',expectedTurnId:turn.id,requestId:'steer-connection'};
  let writes=0;
  const lost=new Error('connection closed');
  api.connect=async()=>{throw lost;};
  api.rpc=async method=>{assert.equal(method,'turn/steer');writes++;throw lost;};
  await assert.rejects(f.run('send',args),{status:503,message:/消息未发送/});
  assert.equal(writes,0);
  assert.equal(lost.turnNotSent,undefined,'a common transport failure must not mark other submissions as safe');
  api.connect=async()=>{};
  for(let i=0;i<2;i++) await assert.rejects(f.run('send',args),{status:409,code:'outcome_unknown'});
  assert.equal(writes,1,'neither a lost response nor a repeated request may append a second time');
});

test('a send receipt recorded before skills and model arguments were introduced is replayed without a second write', async t => {
  const f=fixture(t), args={...target,text:'original',requestId:'pre-upgrade'};
  const fingerprint=createHash('sha256').update(JSON.stringify(['send',target.connectionId,target.projectId,
    target.threadId,'original',null])).digest('hex');
  const result={accepted:true,mode:'start',turnId:'previous'};
  f.store.claimAgentRequest(args.requestId,fingerprint);
  f.store.finishAgentRequest(args.requestId,200,result);
  f.reopen();
  f.remote.api.sendTurn=()=>assert.fail('replayed a previously accepted turn');
  assert.deepEqual(await f.run('send',{...args,skills:[]}),result);
  await assert.rejects(f.run('send',{...args,model:'different'}),{status:409});
  assert.deepEqual(f.remote.requests,[]);
});

test('a read-only preflight outage can retry with the same payload, while a lost native write response never causes replay', async t => {
  const f = fixture(t);
  const args = {...target,text:'run exactly once',requestId:'request-1'};
  const original = f.remote.api.listThreads;
  f.remote.api.listThreads = async () => {throw new Error('preflight offline');};
  await assert.rejects(f.run('send',args),{status:503});
  await assert.rejects(f.run('send',{...args,text:'different'}),{status:409});
  f.reopen();
  f.remote.api.listThreads = original;
  let writes = 0;
  f.remote.api.sendTurn = async () => {writes++; throw new Error('disconnected after submission');};
  await assert.rejects(f.run('send',args),{status:409,code:'outcome_unknown',message:/受理结果待确认/});
  f.reopen();
  await assert.rejects(f.run('send',args),{status:409,code:'outcome_unknown',message:/受理结果待确认/});
  assert.equal(writes,1);
});

test('removing a chat during the live status read prevents both a new turn and a steer', async t => {
  const f = fixture(t);
  const api = f.remote.api, get = api.getThread.bind(api);
  api.getThread = async (...args) => {const detail = await get(...args); f.remote.thread.archived = true; return detail;};
  api.sendTurn = api.steerTurn = () => assert.fail('archived thread received a write');
  for (const [i,mode] of [{},{expectedTurnId:'turn-144'}].entries()) {
    f.remote.thread.archived = false;
    await assert.rejects(f.run('send',{...target,...mode,text:'invisible',requestId:'archived-'+i}),{status:404});
  }
});

test('createProject and addConnection select the right host and replay the original receipt after restarting', async t => {
  const f = fixture(t), writes = [];
  f.wsl.api.createProject = async input => {
    writes.push(input);
    return {id:'created',name:input.name,roots:[input.path]};
  };
  f.wsl.api.listThreads = () => assert.fail('creating a project does not need to enumerate conversations');
  f.codex.addConnection = input => {
    writes.push(input);
    return {id:'ssh:added',kind:'ssh',name:input.name,internalField:'hidden'};
  };
  const project = {connectionId:'linux',name:'新项目',path:'/work/new',requestId:'project-1'};
  const ssh = {name:'编译主机',target:'build@lab.invalid',port:2202,requestId:'ssh-1'};
  const created = {project:{id:'project:created',name:'新项目',path:'/work/new',canCreateThread:true}};
  const connected = {host:{id:'ssh:added',name:'编译主机',kind:'ssh'}};
  assert.deepEqual(await f.run('createProject',project),created);
  assert.deepEqual(await f.run('addConnection',ssh),connected);
  f.reopen();
  assert.deepEqual(await f.run('createProject',project),created);
  assert.deepEqual(await f.run('addConnection',ssh),connected);
  await assert.rejects(f.run('addConnection',{...ssh,port:22}),{status:409});
  await assert.rejects(f.run('createProject',{...project,path:'/other'}),{status:409});
  assert.deepEqual(writes,[{name:'新项目',path:'/work/new'},{name:'编译主机',target:'build@lab.invalid',port:2202}]);
});

test('conversation tools take their model, usage and title from the selected host and recheck model availability before saving', async t => {
  const f = fixture(t), client = f.remote.api, writes = [];
  const choices = [{id:'b',name:'Model B',isDefault:true}];
  let model = 'a', compression = null;
  client.getThread = async (id,opts) => ({...f.remote.thread,model,
    ...(opts.includeContextUsage && {contextUsage:{used:900,limit:1200}}),compactionStatus:compression,turns:[]});
  client.listModels = async () => choices;
  client.setModel = async (id,value) => {writes.push(['model',id,value]);model=value;};
  client.renameThread = async (id,name) => {writes.push(['rename',id,name]);f.remote.thread.title=name;return {id,title:name};};
  client.compactThread = async id => {writes.push(['compact',id]);compression='started';return {status:compression};};
  assert.deepEqual(await f.run('models',target),{currentModel:'a',models:choices});
  assert.deepEqual(await f.run('context',target),{usage:{used:900,limit:1200},compactionStatus:null,model:'a'});
  assert.deepEqual(writes,[]);
  const change = {...target,model:'b',requestId:'model'};
  assert.deepEqual(await f.run('setModel',change),{currentModel:'b'});
  assert.equal((await f.run('models',target)).currentModel,'b');
  choices.length=0;
  assert.deepEqual(await f.run('setModel',change),{currentModel:'b'});
  await assert.rejects(f.run('setModel',{...change,requestId:'gone'}),{status:409});
  const compact = {...target,requestId:'compact'};
  assert.deepEqual(await f.run('compact',compact),{status:'started'});
  assert.equal((await f.run('context',target)).compactionStatus,'started');
  assert.deepEqual(await f.run('compact',compact),{status:'started'});
  assert.equal((await f.run('renameThread',{...target,name:'Revised',requestId:'rename'})).thread.title,'Revised');
  f.remote.thread.archived=true;
  for (const command of ['compact','renameThread','setModel']) {
    const extra = command === 'renameThread' ? {name:'wrong'} : command === 'setModel' ? {model:'b'} : {};
    await assert.rejects(f.run(command,{...target,...extra,requestId:command+'-archived'}),{status:404});
  }
  assert.equal(f.local.thread.title,'Local');
  assert.deepEqual(writes,[['model','shared','b'],['compact','shared'],['rename','shared','Revised']]);
});

test('content polling only exposes known thread settings on its latest page and never requests rollout context',async t => {
  const f=fixture(t), detail={...f.remote.thread,model:'native',contextUsage:{used:0,limit:null},turns:[]};
  f.remote.api.getThread=async (id,options) => {
    assert.equal(options.includeContextUsage,false);
    return detail;
  };
  const latest=(await f.run('content',target)).thread;
  assert.equal(latest.model,'native');
  assert.deepEqual(latest.contextUsage,{used:0,limit:null});
  const older=(await f.run('content',{...target,beforeTurnId:'anchor'})).thread;
  assert.equal(Object.hasOwn(older,'model'),false);
  assert.equal(Object.hasOwn(older,'contextUsage'),false);
  delete detail.model; detail.contextUsage={used:null,limit:2000};
  const unknown=(await f.run('content',target)).thread;
  assert.equal(Object.hasOwn(unknown,'model'),false);
  assert.equal(Object.hasOwn(unknown,'contextUsage'),false);
});

test('skill names and paths are matched together against the live working directory on every new turn or steer', async t => {
  const f = fixture(t), client = f.remote.api, calls=[];
  const one={name:'docs',path:'/work/.agents/skills/docs/SKILL.md'};
  const two={name:'docs',path:'/tools/docs/SKILL.md'};
  const disabled={name:'docs',path:'/disabled/docs/SKILL.md'};
  let skills=[{...one,description:'project'},{...two,description:'global'},{...disabled,enabled:false}];
  const lookups=[];
  client.listSkills = async (cwd,options) => {assert.equal(cwd,'/work');lookups.push(options);return skills;};
  client.listModels = async () => [{id:'b'}];
  client.sendTurn = async (id,text,{model,skills,onStarted}) => {calls.push(['start',id,text,model,skills]);onStarted({id:'native'});};
  client.steerTurn = async (id,text,turnId,{skills}) => {calls.push(['steer',id,text,turnId,skills]);};
  assert.deepEqual((await f.run('skills',target)).skills,[{...one,description:'project'},{...two,description:'global'}]);
  assert.deepEqual(lookups,[undefined]);
  const args={...target,text:'use docs',model:'b',skills:[two],requestId:'send'};
  assert.equal((await f.run('send',args)).turnId,'native');
  assert.equal((await f.run('send',{...args,skills:[{path:two.path,name:two.name}]})).turnId,'native');
  await assert.rejects(f.run('send',{...args,skills:[one]}),{status:409});
  await assert.rejects(f.run('send',{...args,model:'other'}),{status:409});
  for (const [i,picks] of [[disabled],[{...two,name:'other'}],[one,one],[{...one,path:'/other-host/SKILL.md'}]].entries()) {
    await assert.rejects(f.run('send',{...args,skills:picks,requestId:'invalid-'+i}),{status:409});
  }
  const steer={...target,text:'more',expectedTurnId:'native',skills:[one],requestId:'steer'};
  client.hasActiveTurn = () => true;
  assert.deepEqual(await f.run('send',steer),{accepted:true,mode:'steer',turnId:'native'});
  skills=[];
  await assert.rejects(f.run('send',{...steer,requestId:'removed'}),{status:409});
  assert.ok(lookups.slice(1).every(options => options?.forceReload === true));
  client.listSkills = async () => {f.remote.thread.cwd='/different';return [one];};
  await assert.rejects(f.run('send',{...steer,requestId:'moved'}),{status:409,message:/工作目录/});
  assert.deepEqual(calls,[['start','shared','use docs','b',[two]],['steer','shared','more','native',[one]]]);
});
