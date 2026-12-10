import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexClient } from '../src/codex.mjs';
import { createSimulatorAgent } from '../src/simulator-agent.mjs';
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
