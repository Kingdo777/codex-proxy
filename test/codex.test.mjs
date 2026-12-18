import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import test from 'node:test';
import { CodexClient } from '../src/codex.mjs';

// Stdio fixture sends real newline-delimited protocol frames, including frames
// arriving before the turn/start response and notifications for unrelated turns.
function fixture(handle, serverInfo = {}) {
  const requests = [];
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.kill = () => child.stdout.end();
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  child.stdin = new Writable({
    write(chunk, encoding, done) {
      const message = JSON.parse(chunk.toString());
      requests.push(message);
      queueMicrotask(() => {
        if (message.method === 'initialize' || message.method === 'thread/unsubscribe') {
          send({ id: message.id, result: message.method === 'initialize' ? serverInfo : {} });
        } else if (message.method !== 'initialized') {
          handle(message, send);
        }
      });
      done();
    },
  });
  return { client: new CodexClient({ endpoint: null, spawnProcess: () => child }), child, requests };
}

test('native fork keeps the source model and inherited permissions, never loads history or writes to the original',async t=>{
  const source={id:'original',projectId:'p',cwd:'/work/sub',name:'原问题',model:'chosen',modelProvider:'private',
    status:{type:'notLoaded'},canAcceptDirectInput:true};
  const {client,requests}=fixture((msg,send)=>{
    const reply=result=>send({id:msg.id,result});
    if (msg.method==='thread/read') return reply({thread:source});
    if (msg.method==='thread/fork') return reply({thread:{...source,id:'child',forkedFromId:source.id,
      turns:[{id:'t',status:'failed',error:{message:'history must not leak'}}]}});
    if (msg.method==='thread/name/set') return reply({});
    assert.fail(msg.method);
  });
  t.after(()=>client.close());
  const child=await client.forkThread(source.id,{projectId:'p',cwd:source.cwd});
  assert.equal(child.id,'child');
  assert.equal(child.title,'分叉 · 原问题');
  assert.equal(child.model,'chosen');
  assert.equal(child.projectId,'p');
  assert.equal(child.cwd,source.cwd);
  assert.doesNotMatch(JSON.stringify(child),/history must not leak/);
  assert.deepEqual(requests.filter(m=>m.method.startsWith('thread/')).map(m=>[m.method,m.params]),[
    ['thread/read',{threadId:source.id}],
    ['thread/fork',{threadId:source.id,threadSource:'codex-proxy',excludeTurns:true,deferGoalContinuation:true,
      model:'chosen',modelProvider:'private'}],
    ['thread/name/set',{threadId:'child',name:'分叉 · 原问题'}],
    ['thread/unsubscribe',{threadId:'child'}],
  ]);
});

test('fork rejects a running or moved source and never retries or renames an ambiguous native result',async t=>{
  const src={id:'src',cwd:'/work',projectId:'p',name:'old',status:{type:'idle'}};
  let source=src, result, failure;
  const {client,requests}=fixture((msg,send)=>{
    if (msg.method==='thread/read') return send({id:msg.id,result:{thread:source}});
    if (msg.method==='thread/fork') return send({id:msg.id,...(failure ? {error:failure} : {result})});
    if (msg.method==='thread/name/set') return send({id:msg.id,error:{code:-32601,message:'not supported'}});
    assert.fail(msg.method);
  });
  t.after(()=>client.close());
  const fork=()=>client.forkThread(src.id,{projectId:'p',cwd:src.cwd});
  await assert.rejects(client.forkThread(src.id),{status:400});
  for(const change of [{archived:true},{ephemeral:true},{id:'other'},{projectId:'other'},{cwd:'/else'},
    {canAcceptDirectInput:false},{status:{type:'active'}},{attachedToThreadId:'parent'}]) {
    source={...src,...change};
    await assert.rejects(fork(),{status:409});
  }
  source=src;
  client.turns.set(src.id,{});
  await assert.rejects(fork(),{status:409});
  client.turns.delete(src.id);
  const count=()=>requests.filter(m=>m.method==='thread/fork').length;
  assert.equal(count(),0);
  failure={code:-32601,message:'method unavailable'};
  await assert.rejects(fork(),{status:501});
  failure={code:-32603,message:'sensitive transport failure'};
  await assert.rejects(fork(),e=>e.code==='outcome_unknown' && !e.message.includes('sensitive'));
  failure=null;
  for (const child of [src,undefined,{...src,id:42},{...src,id:'unexpected',forkedFromId:'other'}]) {
    result={thread:child};
    await assert.rejects(fork(),{status:409,code:'outcome_unknown'});
  }
  assert.equal(count(),6);
  assert.equal(requests.some(m=>['thread/name/set','thread/unsubscribe'].includes(m.method)),false);
  result={thread:{...src,id:'valid'}};
  assert.equal((await fork()).title,'old','failure to rename must not discard a successful fork');
  assert.equal(count(),7);
  assert.deepEqual(requests.filter(m=>m.method==='thread/unsubscribe').map(m=>m.params.threadId),['valid']);
});

test('model changes resume a dormant thread and release only the subscription used for the change', async t => {
  let loaded = false;
  const {client,requests} = fixture((msg,send) => {
    if (msg.method === 'thread/settings/update' && !loaded) {
      return send({id:msg.id,error:{code:-32600,message:'thread not found: chat'}});
    }
    if (msg.method === 'thread/resume') {
      loaded = true;
      return send({id:msg.id,result:{thread:{id:'chat',status:{type:'idle'}}}});
    }
    assert.equal(msg.method,'thread/settings/update');
    assert.deepEqual(msg.params,{threadId:'chat',model:'chosen'});
    send({id:msg.id,result:{}});
  });
  t.after(() => client.close());
  assert.deepEqual(await client.setModel('chat','chosen'),{currentModel:'chosen'});
  await client.setModel('chat','chosen');
  assert.deepEqual(requests.slice(2).map(r=>r.method),[
    'thread/settings/update','thread/resume','thread/settings/update','thread/unsubscribe','thread/settings/update',
  ]);
});

test('skills are discovered on the selected host for the conversation directory with exact native paths', async t => {
  const {client} = fixture((msg,send) => {
    assert.equal(msg.method,'skills/list');
    assert.deepEqual(msg.params,{cwds:['C:/project']});
    const skill = {enabled:true,name:'check',path:'local-one',description:'long',interface:{shortDescription:'short'}};
    send({id:msg.id,result:{data:[
      {cwd:'C:/other',skills:[{...skill,path:'foreign'}]},
      {cwd:'c:\\project',skills:[skill,{...skill,path:'disabled',enabled:false},{...skill,path:'local-two'}]},
    ]}});
  });
  t.after(() => client.close());
  assert.deepEqual(await client.listSkills('C:/project'),[
    {name:'check',path:'local-one',description:'short'}, {name:'check',path:'local-two',description:'short'},
  ]);
});

test('turn continuation isolates results, forwards progress, declines approvals, and releases the thread', async () => {
  const progress = [];
  const completions = [];
  const { client, requests } = fixture((message, send) => {
    if (message.method === 'thread/resume') {
      send({ id: message.id, result: { thread: { status: { type: 'idle' } } } });
    }
    if (message.method === 'turn/start') {
      const emitItem = (threadId, turnId, text, phase) => send({ method: 'item/completed', params: {
        threadId, turnId, item: { type: 'agentMessage', text, phase },
      } });
      emitItem('selected', 'earlier', 'unrelated', 'final_answer');
      emitItem('elsewhere', 'new', 'wrong thread', 'final_answer');
      emitItem('selected', 'new', 'an update', 'commentary');
      send({ id: 500, method: 'item/commandExecution/requestApproval', params: { threadId: 'selected', turnId: 'new' } });
      send({ id: 501, method: 'item/commandExecution/requestApproval', params: { threadId: 'selected', turnId: 'earlier' } });
      send({ id: 502, method: 'item/commandExecution/requestApproval', params: { threadId: 'elsewhere', turnId: 'new' } });
      emitItem('selected', 'new', 'the answer', 'final_answer');
      const completed = (threadId,id,completedAt) => send({method:'turn/completed',params:{
        threadId,turn:{id,status:'completed',completedAt,items:[]},
      }});
      completed('elsewhere','new',10);
      completed('selected','earlier',20);
      completed('selected','new',30);
      completed('selected','new',31);
      send({ id: message.id, result: { turn: { id: 'new', status: 'inProgress' } } });
    }
  });
  try {
    const answer = client.sendTurn('selected', 'continue', {
      model:'selected-model', onProgress:item=>progress.push(item), onCompleted:turn=>completions.push(turn),
    });
    await assert.rejects(client.sendTurn('selected', 'overlap'), /上一条消息/);
    assert.equal(await answer, 'the answer');
    assert.deepEqual(progress, ['an update']);
    assert.deepEqual(completions, [{id:'new',status:'completed',completedAt:30,hasAssistantText:true}]);
    assert.deepEqual(requests.find(x => x.method === 'thread/resume').params, { threadId: 'selected', excludeTurns: true });
    assert.equal(requests.some(x => x.method === 'thread/settings/update'), false);
    assert.deepEqual(requests.find(x => x.method === 'turn/start').params, {
      threadId: 'selected', input: [{ type: 'text', text: 'continue', text_elements: [] }], model: 'selected-model',
    });
    assert.deepEqual(requests.find(x => x.id === 500).result, { decision: 'decline' });
    assert.equal(requests.some(x => x.id === 501 || x.id === 502), false);
    assert.equal(requests.at(-1).method, 'thread/unsubscribe');
  } finally {
    client.close();
  }
});

test('an immediate successful turn reports only its identity, while failed and interrupted turns never report a completion', async () => {
  let terminal;
  const { client } = fixture((req, send) => {
    if (req.method==='thread/resume') return send({id:req.id,result:{thread:{status:{type:'idle'}}}});
    if (req.method==='turn/start') send({id:req.id,result:{turn:terminal}});
  });
  const received = [];
  const onCompleted = async turn=>{received.push(turn); throw new Error('display failed');};
  try {
    terminal = {id:'direct',status:'completed',items:[],completedAt:null};
    assert.equal(await client.sendTurn('t','prompt',{onCompleted}), '本轮已完成，Codex 没有返回文字回复。');
    for (const status of ['failed','interrupted']) {
      terminal = {id:status,status,completedAt:77,items:[]};
      await assert.rejects(client.sendTurn('t','prompt',{onCompleted}));
    }
    assert.deepEqual(received,[{id:'direct',status:'completed',hasAssistantText:false}]);
  } finally {client.close();}
});

test('stop during startup waits for the accepted ID and only its matching interrupted event finishes the turn',async t=>{
  const start=Promise.withResolvers(), requested=Promise.withResolvers(), notices=[];
  const {client,requests}=fixture((m,send)=>{
    if (m.method==='thread/resume') return send({id:m.id,result:{thread:{status:{type:'idle'}}}});
    if (m.method==='turn/start') return start.resolve(()=>send({id:m.id,result:{turn:{id:'target',status:'inProgress'}}}));
    if (m.method==='turn/interrupt') {
      send({id:m.id,result:{}});
      requested.resolve((threadId,id)=>send({method:'turn/completed',params:{threadId,turn:{id,status:'interrupted',items:[]}}}));
    }
  });
  t.after(()=>client.close());
  const answer=client.sendTurn('chat','hello',{onCompleted:turn=>notices.push(turn)});
  const stale=assert.rejects(client.interruptTurn('chat','previous'),{status:409});
  const stop=client.interruptTurn('chat','target');
  const accept=await start.promise;
  assert.equal(requests.some(r=>r.method==='turn/interrupt'),false);
  accept(); await stale;
  assert.deepEqual(await stop,{turnId:'target'});
  const complete=await requested.promise;
  complete('other-chat','target');complete('chat','previous');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(requests.some(r=>r.method==='thread/unsubscribe'),false);
  complete('chat','target');
  await assert.rejects(answer,/已中断/);
  assert.deepEqual(requests.filter(r=>r.method==='turn/interrupt').map(r=>r.params),[{threadId:'chat',turnId:'target'}]);
  assert.deepEqual(notices,[]);
});

test('stop on a shared connection reads the current head without resuming; stale, archived and finished turns remain untouched',async t=>{
  const thread={id:'chat',status:{type:'active'},historyMode:'paginated'};
  const turn={id:'target',status:'inProgress'}, params=[];
  const {client,requests}=fixture((m,send)=>{
    if (m.method==='thread/read') return send({id:m.id,result:{thread:{...thread,turns:[turn]}}});
    if (m.method==='thread/turns/list') {
      assert.deepEqual(m.params,{threadId:'chat',sortDirection:'desc',limit:1,itemsView:'notLoaded'});
      return send({id:m.id,result:{data:[turn]}});
    }
    assert.equal(m.method,'turn/interrupt');params.push(m.params);
    send({id:m.id,result:{}});
  });
  t.after(()=>client.close());
  for (const id of [null,undefined,'','   ',' target']) await assert.rejects(client.interruptTurn('chat',id),{status:400});
  assert.equal(requests.length,0);
  assert.deepEqual(await client.interruptTurn('chat','target'),{turnId:'target'});
  await assert.rejects(client.interruptTurn('chat','previous'),{status:409});
  thread.historyMode='full'; turn.status='completed';
  await assert.rejects(client.interruptTurn('chat','target'),{status:409});
  turn.status='inProgress';
  await client.interruptTurn('chat','target');
  thread.archived=true; await assert.rejects(client.interruptTurn('chat','target'),{status:409});
  delete thread.archived;thread.status.type='notLoaded';
  await assert.rejects(client.interruptTurn('chat','target'),{status:409});
  assert.deepEqual(params,[{threadId:'chat',turnId:'target'},{threadId:'chat',turnId:'target'}]);
  assert.ok(!requests.some(r=>['thread/resume','thread/start','turn/start','thread/unsubscribe'].includes(r.method)));
});

test('stop distinguishes preflight failure, a native stale-ID race, missing support, and an unacknowledged interrupt',async t=>{
  let mode='offline';const sent=[];
  const {client,child}=fixture((m,reply)=>{
    if(m.method==='thread/read') {
      if(mode==='offline') return reply({id:m.id,error:{code:-32000,message:'read failed'}});
      return reply({id:m.id,result:{thread:{id:'chat',status:{type:'active'},historyMode:'paginated'}}});
    }
    if(m.method==='thread/turns/list')return reply({id:m.id,result:{data:[{id:'first',status:'inProgress'}]}});
    assert.equal(m.method,'turn/interrupt');
    sent.push(m.params);
    if(mode==='unsupported') return reply({id:m.id,error:{code:-32601,message:'method unavailable'}});
    if(mode==='stale') return reply({id:m.id,error:{code:-32600,message:'expected active turn id first but found next'}});
    child.emit('close');
  });
  t.after(()=>client.close());
  await assert.rejects(client.interruptTurn('chat','first'),{status:503});
  assert.deepEqual(sent,[]);
  mode='stale';await assert.rejects(client.interruptTurn('chat','first'),{status:409,message:/已经结束/});
  mode='unsupported';await assert.rejects(client.interruptTurn('chat','first'),{status:501});
  mode='lost';await assert.rejects(client.interruptTurn('chat','first'),{status:409,code:'outcome_unknown'});
  assert.deepEqual(sent,Array(3).fill({threadId:'chat',turnId:'first'}));
});

test('a busy thread is released without sending a turn, and failed turns surface the Codex error', async () => {
  let active = true;
  const { client, requests } = fixture((message, send) => {
    if (message.method === 'thread/resume') {
      send({ id: message.id, result: { thread: { status: { type: active ? 'active' : 'idle' } } } });
    }
    if (message.method === 'turn/start') {
      send({ id: message.id, result: { turn: { id: 'failed', status: 'inProgress' } } });
      send({ method: 'turn/completed', params: {
        threadId: 'existing', turn: { id: 'failed', status: 'failed', error: {
          message: 'model unavailable', additionalDetails:'Select another model',
        } },
      } });
    }
  });
  try {
    await assert.rejects(client.sendTurn('existing', 'continue'), /正在运行/);
    assert.equal(requests.filter(x => x.method === 'turn/start').length, 0);
    active = false;
    await assert.rejects(client.sendTurn('existing', 'again'), {
      message:'model unavailable', publicMessage:'model unavailable\nSelect another model',
    });
  } finally {
    client.close();
  }
});

test('read history supports native paginated threads and legacy threads', async () => {
  const history = Array.from({ length: 3 }, (_, i) => ({ id: String(i), status: 'completed', items: [
    { type: 'userMessage', content: [{ type: 'text', text: 'prompt-' + i }] },
    { type: 'agentMessage', phase: 'commentary', text: 'checkpoint' },
    { type: 'agentMessage', phase: 'final_answer', text: 'answer-' + i },
  ] }));
  const { client } = fixture((msg, send) => {
    if (msg.method === 'thread/read') {
      send({ id: msg.id, result: { thread: {
        id: msg.params.threadId, historyMode: msg.params.threadId, turns: msg.params.includeTurns ? history : [],
        model: 'm', name: 'test', status: { type: 'notLoaded' },
      } } });
    }
    if (msg.method === 'thread/turns/list') {
      const offset = Number(msg.params.cursor || 0);
      send({ id: msg.id, result: { data: [history[2 - offset]], nextCursor: offset < 2 ? String(offset + 1) : null } });
    }
  });
  try {
    for (const mode of ['paginated', 'legacy']) {
      const thread = await client.getThread(mode, { limit: 2 });
      assert.equal(thread.status, 'notLoaded');
      assert.equal(thread.model, 'm');
      assert.equal(thread.hasMoreTurns, true);
      assert.equal(thread.lastTurnStatus, 'completed');
      assert.deepEqual(thread.turns.map(t => t.id), ['1', '2']);
      assert.deepEqual(thread.turns[1], {
        id: '2', status: 'completed', userText: 'prompt-2', assistantText: 'answer-2', progress: 'checkpoint',
      });
    }
  } finally {
    client.close();
  }
});

test('paginated and legacy failures preserve public details without forwarding diagnostic fields or credentials', async () => {
  const turn = {id:'failed',status:'failed',items:[],error:{message:'Service unavailable',additionalDetails:
    'Try again with the correct model. Authorization: Bearer abcdef\nStack trace:\nprivate internal paths',
    stack:'private stack',codexErrorInfo:{detail:'private diagnostics'}}};
  const {client,requests} = fixture((msg,send)=>{
    let result;
    if (msg.method === 'thread/read') result = {thread:{id:msg.params.threadId,historyMode:msg.params.threadId,
      status:{type:'systemError'},turns:msg.params.includeTurns ? [turn] : []}};
    else if (msg.method === 'thread/turns/list') result = {data:[turn]};
    else assert.fail('unexpected method: ' + msg.method);
    send({id:msg.id,result});
  });
  try {
    const expected = 'Service unavailable\nTry again with the correct model. Authorization: Bearer [redacted]';
    const [header] = await client.lastTurnStatuses([{id:'paginated',status:'systemError'}]);
    assert.equal(header.lastTurnError, expected);
    assert.equal(header.lastTurnId,'failed');
    assert.equal(requests.find(r=>r.method==='thread/turns/list').params.itemsView,'notLoaded');
    for (const id of ['paginated','legacy']) {
      const detail = await client.getThread(id,{observe:false,includeContextUsage:false});
      assert.equal(detail.turns[0].errorMessage, expected);
      assert.equal(detail.lastTurnError, expected);
      assert.doesNotMatch(JSON.stringify(detail), /abcdef|private/);
    }
    assert.equal(requests.some(r=>r.method==='thread/resume'),false);
  } finally { client.close(); }
});

test('error notifications stay tied to their thread and turn and unscoped errors expire on disconnect', async () => {
  let turns = [{id:'first',status:'failed',items:[]},{id:'second',status:'failed',items:[]}];
  let status = {type:'systemError'};
  const {client} = fixture((msg,send)=>{
    assert.ok(['thread/read','thread/turns/list'].includes(msg.method));
    const result = msg.method === 'thread/read' ? {thread:{id:msg.params.threadId,historyMode:'paginated',status}} :
      {data:[...turns].reverse()};
    send({id:msg.id,result});
  });
  const notify = (threadId,turnId,message,willRetry=false) => client.receive({
    method:'error',params:{threadId,turnId,willRetry,error:{message,additionalDetails:'Explanation'}},
  });
  try {
    notify('a','first','First failure');
    notify('b','second','Another host thread');
    notify('a','second','Temporary retry',true);
    notify('a','second','Final failure');
    client.receive({method:'turn/completed',params:{threadId:'a',turn:{...turns[1],error:{message:'Final failure'}}}});
    assert.deepEqual((await client.getThread('a')).turns.map(t=>t.errorMessage),[
      'First failure\nExplanation','Final failure\nExplanation',
    ]);
    const other = await client.getThread('b');
    assert.equal(other.turns[0].errorMessage,undefined);
    assert.equal(other.lastTurnError,'Another host thread\nExplanation');
    client.receive({method:'thread/status/changed',params:{threadId:'a',status:{type:'systemError',detail:'Transport reported a reason'}}});
    assert.equal((await client.getThread('a')).systemErrorMessage,'Transport reported a reason');
    client.close();
    // view-independent persisted-turn identity can still recover a notification;
    // a thread-level status without a turn ID cannot span a disconnected session.
    const disconnected = client.metadata({id:'a',status,turns:[turns[0]]});
    assert.equal(disconnected.lastTurnError,'First failure\nExplanation');
    assert.equal(disconnected.systemErrorMessage,null);
    turns = [{id:'new',status:'completed',items:[]}];
    status = {type:'idle'};
    const item = client.metadata({id:'a',status,turns});
    assert.equal(item.lastTurnError,null);
    assert.equal(item.systemErrorMessage,undefined);
  } finally { client.close(); }
});

test('unloaded rows use bounded history-only probes; older rows and a selected page get their turn', async () => {
  const rows = Array.from({length:40}, (_, i) => ({
    id:'t' + i, historyMode:'paginated', status:{type:'notLoaded'}, turns:[], updatedAt:1,
  }));
  const seen = new Set();
  let inFlight = 0, peak = 0, probes = 0;
  const {client,requests} = fixture((msg, send) => {
    const reply = result => send({id:msg.id,result});
    if (msg.method === 'thread/list') return reply({data:rows});
    assert.equal(msg.method, 'thread/turns/list');
    assert.deepEqual({limit:msg.params.limit,sort:msg.params.sortDirection,items:msg.params.itemsView},
      {limit:1,sort:'desc',items:'notLoaded'});
    const {threadId} = msg.params;
    probes++;
    seen.add(threadId);
    peak = Math.max(peak, ++inFlight);
    setTimeout(() => {
      inFlight--;
      if (threadId === 't4') return send({id:msg.id,error:{code:-32000,message:'temporarily unavailable'}});
      const turns = {t0:[], t1:[{status:'interrupted',completedAt:null}], t2:[{status:'failed',completedAt:55}], t3:[{status:'inProgress'}]};
      reply({data:turns[threadId] ?? [{status:'completed',completedAt:60}]});
    }, 3);
  });
  try {
    const initial = await client.listThreads();
    assert.equal(probes,12);
    assert.equal(peak,4);
    assert.deepEqual(initial.slice(0,6).map(t=>[t.status,t.lastTurnStatus,t.lastTurnCompletedAt]),[
      ['notLoaded','empty',null],['notLoaded','interrupted',null],['notLoaded','failed',55],
      ['notLoaded','inProgress',null],['notLoaded',null,null],['notLoaded','completed',60]]);
    assert.equal(initial[39].lastTurnStatus,null);
    const subset = await client.listThreads({includeTurnStatus:false,includedThreadIds:['t0','t39']});
    assert.deepEqual(subset.map(t=>t.id),['t0','t39']);
    assert.equal(probes,12);
    const [left,right] = await Promise.all([client.lastTurnStatuses(subset), client.lastTurnStatuses(subset)]);
    assert.equal(probes,13);
    assert.deepEqual(left,right);
    assert.equal(left[1].lastTurnStatus,'completed');
    await client.listThreads();
    assert.equal(seen.size,25);
    rows[39].updatedAt++;
    await client.lastTurnStatuses(await client.listThreads({includeTurnStatus:false,includedThreadIds:['t39']}));
    assert.equal(probes,26);
    assert.ok(!requests.some(m=>m.method==='thread/resume'||m.method==='thread/read'));
    assert.deepEqual(requests.find(m=>m.method==='thread/list'&&m.params.includedThreadIds).params.includedThreadIds,['t0','t39']);
  } finally { client.close(); }
});

test('read-only details never subscribe, report the supplied completion timestamp and feed later list reads', async () => {
  const {client,requests} = fixture((msg,send) => {
    const thread = {id:'external',historyMode:'paginated',updatedAt:50,status:{type:'active'},turns:[]};
    if (msg.method === 'thread/read') return send({id:msg.id,result:{thread}});
    if (msg.method === 'thread/turns/list') return send({id:msg.id,result:{data:[{id:'turn',status:'interrupted',completedAt:45,items:[]}]}});
    if (msg.method === 'thread/list') return send({id:msg.id,result:{data:[{...thread,status:{type:'notLoaded'}}]}});
    assert.fail('unexpected RPC: ' + msg.method);
  });
  try {
    await client.connect();
    client.endpoint = 'shared';
    const detail = await client.getThread('external',{limit:1,observe:false});
    assert.deepEqual([detail.lastTurnStatus,detail.turns[0].completedAt],['interrupted',45]);
    assert.equal(client.viewed.has('external'),false);
    const [list] = await client.listThreads();
    assert.deepEqual([list.status,list.lastTurnStatus,list.lastTurnCompletedAt],['notLoaded','interrupted',45]);
    assert.equal(requests.filter(r=>r.method==='thread/turns/list').length,1);
    assert.ok(!requests.some(r=>r.method==='thread/resume'));
  } finally { client.close(); }
});

test('steering during startup targets the accepted turn, and the live draft is scoped to that turn', async () => {
  const staged = Promise.withResolvers();
  let respondStart, complete;
  const { client, requests } = fixture((msg, send) => {
    const threadId = 'selected';
    const turnId = 'accepted-turn';
    if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { status: { type: 'idle' } } } });
    if (msg.method === 'turn/start') {
      respondStart = () => {
        send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } });
        send({ method: 'item/completed', params: { threadId, turnId, item: {
          id: 'checkpoint', type: 'agentMessage', phase: 'commentary', text: 'visible checkpoint',
        } } });
        send({ method: 'item/started', params: { threadId, turnId, item: { type: 'agentMessage', id: 'answer', text: '' } } });
        for (const delta of ['first', ' second']) {
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'answer', delta } });
        }
        send({ method: 'item/started', params: { threadId, turnId, item: { type: 'agentMessage', id: 'next', text: '' } } });
        send({ method: 'item/reasoning/textDelta', params: { threadId, turnId, itemId: 'private', delta: 'reasoning' } });
      };
      complete = () => send({ method: 'turn/completed', params: { threadId, turn: {
        id: turnId, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'done' }],
      } } });
      staged.resolve();
    }
    if (msg.method === 'thread/read') send({ id: msg.id, result: { thread: {
      id: threadId, status: { type: 'active' }, historyMode: 'paginated',
    } } });
    if (msg.method === 'thread/turns/list') send({ id: msg.id, result: {
      data: [{ id: turnId, status: 'inProgress', items: [
        { id: 'earlier', type: 'agentMessage', phase: 'commentary', text: 'earlier note' },
        { id: 'checkpoint', type: 'agentMessage', phase: 'commentary', text: 'visible checkpoint' },
        { id: 'tool', type: 'commandExecution', aggregatedOutput: 'tool output' },
      ] }], nextCursor: null,
    } });
    if (msg.method === 'turn/steer') send({ id: msg.id, result: { turnId } });
  });
  try {
    const skills = [{name:'review',path:'/project/.agents/skills/review/SKILL.md'}];
    const result = client.sendTurn('selected', 'first prompt', {skills});
    assert.equal(client.hasActiveTurn('selected'), true);
    const steer = client.steerTurn('selected', 'more information', undefined, {skills});
    await staged.promise;
    assert.deepEqual(requests.find(r => r.method === 'turn/start').params.input, [
      {type:'text',text:'first prompt',text_elements:[]}, {type:'skill',...skills[0]},
    ]);
    assert.equal(requests.some(r => r.method === 'turn/steer'), false);
    respondStart();
    assert.deepEqual(await steer, { turnId: 'accepted-turn' });
    assert.deepEqual(requests.find(r => r.method === 'turn/steer').params, {
      threadId: 'selected', expectedTurnId: 'accepted-turn', input: [
        { type: 'text', text: 'more information', text_elements: [] }, {type:'skill',...skills[0]},
      ],
    });
    await assert.rejects(client.steerTurn('selected', 'stale', 'old-turn'), /原来的轮次/);
    const [turn] = (await client.getThread('selected')).turns;
    assert.equal(turn.liveText, 'earlier note\n\nvisible checkpoint\n\nfirst second');
    assert.equal(turn.liveTextPartial, false);
    complete();
    assert.equal(await result, 'done');
    assert.equal(client.hasActiveTurn('selected'), false);
    assert.equal(requests.filter(r => r.method === 'turn/start').length, 1);
  } finally {
    client.close();
  }
});

test('new conversations require a live native project and one of its registered roots', async () => {
  const { client, requests } = fixture((msg, send) => {
    const finish = result => send({ id: msg.id, result });
    if (['fs/createDirectory', 'thread/name/set', 'thread/settings/update'].includes(msg.method)) finish({});
    if (msg.method === 'permissionProfile/list') finish({ data: [{ id: ':danger-full-access', allowed: true }] });
    if (msg.method === 'project/create') finish({ project: { id: 'p', name: msg.params.name, roots: msg.params.roots } });
    if (msg.method === 'project/read') {
      if (msg.params.projectId !== 'p') send({ id: msg.id, error: { code: -32602, message: 'project not found' } });
      else finish({ project: { id: 'p', roots: [{ path: '/remote/work/app' }] } });
    }
    if (msg.method === 'thread/start') finish({ sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', thread: {
      id: 'normal', ...msg.params, status: { type: 'idle' }, updatedAt: 1,
    } });
  }, { codexHome: '/remote/codex', platformFamily: 'unix' });
  try {
    assert.deepEqual(await client.createProject({ name: 'App', path: '/remote/work/app' }), {
      id: 'p', name: 'App', roots: ['/remote/work/app'],
    });
    await client.createProject({ name: 'App', path: '/remote/work/app' });
    const projectCalls = requests.filter(r => r.method === 'project/create');
    assert.equal(projectCalls[0].params.idempotencyKey, projectCalls[1].params.idempotencyKey);
    const native = await client.createThread({ projectId: 'p' });
    assert.equal(native.projectId, 'p');
    assert.equal(native.cwd, '/remote/work/app');
    await assert.rejects(client.createThread(), /先创建或选择项目/);
    await assert.rejects(client.createThread({cwd:'/remote/work/app'}), /先创建或选择项目/);
    await assert.rejects(client.createThread({projectId:'p', cwd:'/elsewhere'}), /工作目录不属于/);
    await assert.rejects(client.createThread({projectId:'removed', cwd:'/remote/work/app'}), /project not found/);
    assert.equal(requests.filter(r => r.method === 'fs/createDirectory').length, 2);
    const starts = requests.filter(r => r.method === 'thread/start');
    assert.deepEqual(starts.map(r => r.params.permissions), [':danger-full-access']);
    assert.ok(starts.every(r => r.params.approvalPolicy === 'never' && !r.params.sandbox));
    const named = requests.findIndex(r => r.method === 'thread/name/set');
    const saved = requests.findIndex(r => r.method === 'thread/settings/update');
    const unloaded = requests.findIndex(r => r.method === 'thread/unsubscribe');
    assert.ok(named < saved && saved < unloaded);
    assert.deepEqual(requests[saved].params, { threadId: 'normal', permissions: ':danger-full-access', approvalPolicy: 'never' });
    assert.equal(requests.some(r => r.method === 'turn/start'), false);
    await assert.rejects(client.createProject({ name: 'App', path: 'relative' }), /绝对/);
  } finally {
    client.close();
  }
});

test('empty or removed projects and old servers are distinguished without filtering empty active roots', async () => {
  const project = { id: 'p', name: 'Empty project', roots: [{ path: '/empty' }], recencyAt: null };
  const states = [[project], [], -32601, -32600, -32602];
  const { client } = fixture((msg, send) => {
    assert.equal(msg.method, 'project/list');
    const state = states.shift();
    if (Array.isArray(state)) send({id:msg.id, result:{data:state}});
    else send({id:msg.id, error:{ code:state, message: state === -32600 ?
      'Invalid request: unknown variant `project/list`, expected one of ...' : 'method not found' }});
  });
  try {
    assert.deepEqual(await client.listProjects(), [{id:'p',name:'Empty project',roots:['/empty']}]);
    assert.deepEqual(await client.projectCatalog(), {projects:[], authoritative:true});
    for (let i=0; i<2; i++) assert.deepEqual(await client.projectCatalog(), {projects:[], authoritative:false});
    await assert.rejects(client.projectCatalog(), /method not found/);
  } finally { client.close(); }
});

test('archived empty conversations are checked in protocol-sized batches and never included in the active list', async () => {
  const ids = Array.from({length:101}, (_, i) => 'candidate-' + i);
  const { client, requests } = fixture((msg, send) => {
    assert.equal(msg.method, 'thread/list');
    const data = msg.params.archived ? [
      {id: msg.params.includedThreadIds[0]}, {id:'unrelated-archive'},
    ] : [{id:'visible',forkedFromId:'earlier'}, {id:'subagent',source:{subAgent:'review'}},
      {id:'background',threadSource:'ambient_suggestions'}, {id:'transient',ephemeral:true},
      {id:'run',source:'exec'}, {id:'attached',attachedToThreadId:'owner'}, {id:'child',parentThreadId:'owner'},
      {id:'archive',path:'C:\\codex\\archived_sessions\\rollout-test.jsonl'}, {id:'flag',archived:true}];
    send({ id:msg.id, result:{data} });
  });
  try {
    assert.deepEqual((await client.listThreads({includeTurnStatus:false})).map(t=>t.id), ['visible']);
    assert.deepEqual([...await client.archivedThreadIds(ids)], [ids[0],ids[100]]);
    const lists = requests.filter(r=>r.method === 'thread/list').map(r=>r.params);
    assert.deepEqual(lists.map(p=>p.archived),[false,true,true]);
    assert.ok(lists.every(p=>p.useStateDbOnly && p.currentAccountOnly && p.sourceKinds?.length === 0));
    assert.deepEqual(lists.slice(1).map(p=>p.includedThreadIds.length),[100,1]);
  } finally { client.close(); }
});

test('recent conversations fill bounded native pages without loading turns or requiring a current project', async () => {
  const responses = [
    {data:[{id:'old-project',projectId:'removed',recencyAt:30,updatedAt:3},{id:'archived',archived:true},{id:'internal',threadSource:'ambient_suggestions'}],nextCursor:'native-2'},
    {data:[{id:'old-project'},{id:'private',cwd:'/excluded'}],nextCursor:'native-3'},
    {data:[{id:'standalone',threadSource:'codex-proxy-standalone',recencyAt:20},{id:'cli',source:'cli',updatedAt:10}],nextCursor:'native-4'},
    {data:[{id:'fork',forkedFromId:'earlier',recencyAt:4}],nextCursor:null},
  ];
  const {client,requests} = fixture((msg,send) => {
    assert.equal(msg.method,'thread/list');
    send({id:msg.id,result:responses.shift()});
  });
  try {
    const first = await client.listRecentThreads({limit:3}, t => t.cwd !== '/excluded');
    assert.deepEqual(first.threads.map(t => [t.id,t.recencyAt]), [['old-project',30],['standalone',20],['cli',10]]);
    assert.equal(first.threads[0].projectId,'removed');
    assert.equal(first.threads[1].standalone,true);
    const next = await client.listRecentThreads({limit:2,cursor:first.nextCursor});
    assert.deepEqual(next.threads.map(t => t.id),['fork']);
    assert.equal(next.nextCursor,null);
    const params = requests.filter(r => r.method === 'thread/list').map(r => r.params);
    assert.deepEqual(params.map(p => [p.limit,p.cursor]),[[3,null],[2,'native-2'],[2,'native-3'],[2,'native-4']]);
    for (const p of params) {
      assert.equal(p.sortKey,'recency_at');
      assert.equal(p.sortDirection,'desc');
      assert.equal(p.archived,false);
      assert.equal(p.useStateDbOnly,true);
      assert.equal(p.currentAccountOnly,true);
      assert.deepEqual(p.sourceKinds,[]);
      assert.equal(p.projectId,undefined);
      assert.equal(p.cwd,undefined);
    }
  } finally {client.close();}
});

test('recent pages fall back only on a rejected recency enum, remember the order, and reject cursor loops', async () => {
  let fail = true;
  const {client,requests} = fixture((msg,send) => {
    if (fail) return send({id:msg.id,error:{code:-32600,message:'unavailable'}});
    if (msg.params.sortKey === 'recency_at') {
      return send({id:msg.id,error:{code:-32600,message:"Invalid request: unknown variant 'recency_at', expected one of 'created_at', 'updated_at'"}});
    }
    send({id:msg.id,result:msg.params.cursor ? {data:[],nextCursor:msg.params.cursor} :
      {data:[{id:'old',recencyAt:0,updatedAt:2}],nextCursor:'repeat'}});
  });
  try {
    await assert.rejects(client.listRecentThreads({limit:0}),/1 至 100/);
    await assert.rejects(client.listRecentThreads({limit:1}),/unavailable/);
    fail = false;
    const page = await client.listRecentThreads({limit:1});
    assert.equal(page.threads[0].recencyAt,2);
    await assert.rejects(client.listRecentThreads({limit:1,cursor:page.nextCursor}),/重复/);
    assert.deepEqual(requests.filter(r => r.method === 'thread/list').map(r => r.params.sortKey),
      ['recency_at','recency_at','updated_at','updated_at']);
  } finally {client.close();}
});

test('native rename updates one title without resuming a thread or starting a turn', async () => {
  const {client,requests} = fixture((msg,send) => {
    assert.equal(msg.method,'thread/name/set');
    send(msg.params.threadId==='blocked' ? {id:msg.id,error:{code:-32600,message:'rename failed'}} : {id:msg.id,result:{}});
  });
  try {
    await assert.rejects(client.renameThread('a','  '),/不能为空/);
    assert.deepEqual(await client.renameThread('a','  本周计划  '),{id:'a',title:'本周计划'});
    await assert.rejects(client.renameThread('blocked','other'),/rename failed/);
    assert.deepEqual(requests.filter(r => r.method==='thread/name/set').map(r=>r.params),[
      {threadId:'a',name:'本周计划'},{threadId:'blocked',name:'other'},
    ]);
  } finally {client.close();}
});

test('cold context uses the last genuine rollout sample, live frames win races, and missing limits stay unknown', async () => {
  const id = '00000000-0000-4000-a000-000000000010';
  const other = '00000000-0000-4000-a000-000000000011';
  const path = '/home/test/.codex/sessions/2026/12/01/rollout-date-' + id + '.jsonl';
  const row = info => JSON.stringify({type:'event_msg',payload:{type:'token_count',info}});
  const records = [row({last_token_usage:{total_tokens:200},model_context_window:800}),
    row({last_token_usage:{total_tokens:42},total_token_usage:{total_tokens:999},model_context_window:500}),
    row(null),JSON.stringify({type:'response_item',payload:{text:row({last_token_usage:{total_tokens:30}})}})].join('\n');
  let race;
  const {client,requests} = fixture((msg,send) => {
    const reply = result => send({id:msg.id,result});
    if (msg.method==='thread/read') return reply({thread:{id,path,historyMode:'paginated',updatedAt:race?2:1}});
    if (msg.method==='thread/turns/list') return reply({data:[{id:'turn-'+(race?2:1),status:'completed',items:[]}]});
    if (msg.method==='fs/getMetadata') return reply({isFile:true,sizeBytes:records.length});
    if (msg.method==='fs/readFile') {
      assert.deepEqual(msg.params,{path});
      if (race) send({method:'thread/tokenUsage/updated',params:{threadId:id,turnId:'turn-2',
        tokenUsage:{total:{totalTokens:5000},last:{totalTokens:0},modelContextWindow:null}}});
      return reply({dataBase64:Buffer.from(records).toString('base64')});
    }
    assert.fail(msg.method);
  },{platformFamily:'unix'});
  try {
    assert.equal((await client.getThread(id,{includeContextUsage:false})).contextUsage,null);
    assert.ok(!requests.some(r=>r.method.startsWith('fs/')));
    assert.deepEqual((await client.getThread(id)).contextUsage,{used:42,limit:500});
    assert.deepEqual(client.peekContextUsage(id),{used:42,limit:500});
    assert.equal(client.peekContextUsage(other),null);
    race=true;
    assert.deepEqual((await client.getThread(id)).contextUsage,{used:0,limit:null});
    client.receive({method:'thread/tokenUsage/updated',params:{threadId:other,turnId:'other',tokenUsage:{total:{totalTokens:999}}}});
    assert.equal(client.peekContextUsage(other),null);
  } finally {client.close();}
});

test('legacy and oversized remote rollouts use bounded host-side reads; failures leave the conversation readable', async () => {
  const id='00000000-0000-4000-a000-000000000010';
  const path="/home/user's workspace/.codex/sessions/2026/12/01/rollout-date-"+id+'.jsonl';
  let step = 0;
  const {client,requests} = fixture((msg,send) => {
    const reply = result => send({id:msg.id,result});
    if (msg.method==='thread/read') return reply({thread:{id,path:step===2?'/private/file':path,historyMode:'paginated',updatedAt:step}});
    if (msg.method==='thread/turns/list') return reply({data:[{id:'t'+step,status:'completed',items:[]}]});
    if (msg.method==='fs/getMetadata') return reply(step ? {isFile:true,sizeBytes:4_000_000} : {isFile:true});
    if (msg.method==='command/exec') {
      assert.equal(msg.params.command.at(-1),path);
      assert.equal(msg.params.command.slice(0,-1).some(arg=>arg.includes(path)),false);
      assert.ok(msg.params.outputBytesCap <= 1024 && msg.params.timeoutMs <= 8000);
      return reply(step ? {exitCode:1,stdout:'',stderr:'unavailable'} : {exitCode:0,stdout:'{"usage":[100,1000],"model":"recorded"}'});
    }
    assert.fail(msg.method);
  },{platformFamily:'unix'});
  try {
    assert.deepEqual((await client.getThread(id)).contextUsage,{used:100,limit:1000});
    step=1;
    assert.equal((await client.getThread(id)).contextUsage,null);
    step=2;
    assert.equal((await client.getThread(id)).contextUsage,null);
    assert.equal(requests.filter(r=>r.method==='command/exec').length,2);
    assert.ok(!requests.some(r=>r.method==='fs/readFile'));
  } finally {client.close();}
});

test('inactive local threads read compressed siblings, long histories, and only post-compaction usage without loading a writer', async t => {
  const dir=await mkdtemp(join(tmpdir(),'codex-usage-'));
  const location=join(dir,'sessions','2026','12','01');
  await mkdir(location,{recursive:true});
  const id='00000000-0000-4000-a000-000000000017';
  const plain=join(location,'rollout-date-'+id+'.jsonl'), zipped=plain+'.zst';
  let path=plain, revision=0, nativeModel=null;
  const {client,requests}=fixture((msg,send)=>{
    const result=value=>send({id:msg.id,result:value});
    if (msg.method==='thread/read') return result({thread:{id,path,historyMode:'paginated',model:nativeModel,updatedAt:revision,status:{type:'notLoaded'}}});
    if (msg.method==='thread/turns/list') return result({data:[{id:'turn-'+revision,status:'completed',items:[]}]});
    assert.fail(msg.method);
  });
  client.localRollouts=true;
  t.after(async()=>{client.close();await rm(dir,{recursive:true,force:true});});
  const sample=n=>JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{
    last_token_usage:{total_tokens:n},total_token_usage:{total_tokens:99999},model_context_window:700,
  }}});
  const model=JSON.stringify({type:'turn_context',payload:{model:'prior-model'}});
  const large=JSON.stringify({type:'response_item',payload:'a'.repeat(5*1024*1024)});
  const snapshot=async()=>{revision++;return client.getThread(id,{limit:1,observe:false});};
  await writeFile(zipped,zstdCompressSync(Buffer.from([model,sample(90),sample(40),large].join('\n'))));
  let result=await snapshot();
  assert.deepEqual(result.contextUsage,{used:40,limit:700});
  assert.equal(result.model,'prior-model');
  nativeModel='actual-current-model';
  path=zipped;
  result=await snapshot();
  assert.equal(result.contextUsage.used,40);
  assert.equal(result.model,nativeModel);
  const cutoff=JSON.stringify({timestamp:'now',type:'compacted',payload:'c'.repeat(200_000)});
  await writeFile(zipped,zstdCompressSync(Buffer.from([sample(80),cutoff,large].join('\n'))));
  assert.equal((await snapshot()).contextUsage,null);
  await writeFile(zipped,zstdCompressSync(Buffer.from([sample(80),cutoff,sample(12)].join('\n'))));
  assert.deepEqual((await snapshot()).contextUsage,{used:12,limit:700});
  await writeFile(zipped,'invalid compressed contents');
  assert.equal((await snapshot()).contextUsage,null);
  await rm(zipped);
  await writeFile(plain,[sample(64),large].join('\n'));
  assert.deepEqual((await snapshot()).contextUsage,{used:64,limit:700});
  assert.ok(requests.every(r=>['initialize','initialized','thread/read','thread/turns/list'].includes(r.method)));
});

test('a remote compacted rollout is read only on its owner, including when a host has no decompressor', async () => {
  const id='00000000-0000-4000-a000-000000000018', path='/srv/codex/sessions/2026/12/01/rollout-date-'+id+'.jsonl';
  const zipped=zstdCompressSync(Buffer.from(JSON.stringify({type:'event_msg',payload:{type:'token_count',
    info:{last_token_usage:{total_tokens:88},model_context_window:888}}})));
  let step=0;
  const {client,requests}=fixture((msg,send)=>{
    const result=value=>send({id:msg.id,result:value});
    if(msg.method==='thread/read') return result({thread:{id,path,historyMode:'paginated',updatedAt:step}});
    if(msg.method==='thread/turns/list') return result({data:[{id:'t'+step,items:[],status:'completed'}]});
    if(msg.method==='fs/getMetadata') {
      if(msg.params.path===path) return send({id:msg.id,error:{code:-32603,message:'No such file or directory (os error 2)'}});
      assert.equal(msg.params.path,path+'.zst');
      return result({isFile:true,...(step===0&&{sizeBytes:zipped.length})});
    }
    if(msg.method==='command/exec') {
      assert.equal(msg.params.command.at(-1),path+'.zst');
      return result({exitCode:0,stdout:JSON.stringify({size:step===1?zipped.length:12_000_000})});
    }
    if(msg.method==='fs/readFile') {
      assert.equal(msg.params.path,path+'.zst');
      return result({dataBase64:zipped.toString('base64')});
    }
    assert.fail(msg.method);
  },{platformFamily:'unix'});
  try {
    assert.deepEqual((await client.getThread(id)).contextUsage,{used:88,limit:888});
    step++;
    assert.deepEqual((await client.getThread(id)).contextUsage,{used:88,limit:888});
    step++;
    assert.equal((await client.getThread(id)).contextUsage,null);
    assert.equal(requests.filter(r=>r.method==='fs/readFile').length,2);
  } finally {client.close();}
});

test('manual compaction distinguishes acceptance, its own terminal turn, failure, and busy or archived threads', async () => {
  let state='idle', archived=false, early=false;
  const {client,requests} = fixture((msg,send) => {
    const result = value => send({id:msg.id,result:value});
    if (msg.method==='thread/resume') return result({thread:{id:'chat',archived,status:{type:state}},initialTurnsPage:{data:[]}});
    if (msg.method==='thread/compact/start') {
      if (early) {
        send({method:'item/started',params:{threadId:'chat',turnId:'fast',item:{type:'contextCompaction'}}});
        send({method:'turn/completed',params:{threadId:'chat',turn:{id:'fast',status:'completed',items:[]}}});
      }
      return result({});
    }
    assert.fail(msg.method);
  });
  try {
    state='active';
    await assert.rejects(client.compactThread('chat'),/正在运行/);
    state='idle';archived=true;
    await assert.rejects(client.compactThread('chat'),/已归档/);
    assert.ok(!requests.some(r=>r.method==='thread/compact/start'));
    archived=false;
    const waiting=client.compactThread('chat');
    await assert.rejects(client.sendTurn('chat','busy'),/压缩/);
    assert.deepEqual(await waiting,{status:'started'});
    await assert.rejects(client.compactThread('chat'),/正在压缩/);
    await assert.rejects(client.steerTurn('chat','busy'),/压缩/);
    client.receive({method:'item/started',params:{threadId:'chat',turnId:'real',item:{type:'contextCompaction'}}});
    client.receive({method:'turn/completed',params:{threadId:'chat',turn:{id:'other',status:'completed',items:[]}}});
    assert.equal(client.compactionHistory.get('chat').status,'inProgress');
    client.receive({method:'turn/completed',params:{threadId:'chat',turn:{id:'real',status:'failed',items:[]}}});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(client.compactions.size,0);
    assert.equal(client.compactionHistory.get('chat').status,'failed');
    early=true;
    assert.deepEqual(await client.compactThread('chat'),{status:'completed'});
    assert.equal(client.compactions.size,0);
  } finally {client.close();}
});

test('history can establish compact completion without notifications and cannot mistake a previous compact turn for it', async () => {
  let last='old';
  const {client} = fixture((msg,send) => {
    const result = value => send({id:msg.id,result:value});
    const thread = {id:'chat',historyMode:'paginated',status:{type:'idle'}};
    if (msg.method==='thread/resume' || msg.method==='thread/read') return result({thread});
    if (msg.method==='thread/turns/list') return result({data:[{id:last,status:'completed',items:[{type:'contextCompaction',id:'item'}]}]});
    if (msg.method==='thread/compact/start') return result({});
    assert.fail(msg.method);
  });
  try {
    assert.deepEqual(await client.compactThread('chat'),{status:'started'});
    assert.equal((await client.getThread('chat')).compactionStatus,'started');
    last='new';
    assert.equal((await client.getThread('chat')).compactionStatus,'completed');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(client.compactions.size,0);
    assert.deepEqual(await client.compactThread('chat'),{status:'started'});
    client.close();
    assert.equal(client.compactionHistory.get('chat').status,'unknown');
    assert.equal(client.compactions.size,0);
  } finally {client.close();}
});

test('proxy-created chats remain visible across first-turn indexing, using native identity and current membership', async () => {
  const candidates = ['empty','legacy','archived','deleted','background','started','moved','other','wrong-id'].map(id =>
    ({id,projectId:'desktop-root',cwd:'/actual'}));
  let offline = false;
  const {client,requests} = fixture((msg,send) => {
    const reply = result => send({id:msg.id,result});
    const error = message => send({id:msg.id,error:{code:-32600,message}});
    const id = msg.params.threadId;
    if (msg.method === 'thread/list') return reply({data:msg.params.archived ? [{id:'archived'}] : []});
    if (msg.method === 'thread/turns/list') {
      assert.equal(msg.params.itemsView,'notLoaded');
      return reply({data:id === 'started' ? [{id:'first-turn',status:'inProgress'}] : []});
    }
    assert.equal(msg.method,'thread/read');
    if (offline) return error('temporary storage failure');
    if (id === 'deleted') return error('thread not loaded: deleted');
    return reply({ thread:{
      id:id === 'wrong-id' ? 'different' : id, name:'已核实的对话', cwd:id === 'moved' ? '/different/project' : '/actual',
      threadSource:id === 'other' ? null : 'codex-proxy', source:id === 'background' ? {subAgent:'review'} : 'vscode',
      historyMode:id === 'legacy' ? 'rollout' : 'paginated', turns:[], projectId:id === 'legacy' ? 'native' : null,
    }});
  });
  try {
    assert.deepEqual(await client.listThreads({includeTurnStatus:false,includedThreadIds:['started']}),[]);
    const fast = await client.visibleCreatedThreads(candidates,{includeTurnStatus:false});
    assert.ok(fast.some(t=>t.id === 'started'));
    assert.ok(!requests.some(m=>m.method === 'thread/turns/list' || m.params?.includeTurns));
    const recovered = await client.visibleCreatedThreads(candidates);
    assert.deepEqual(recovered.map(t=>[t.id,t.projectId,t.lastTurnStatus]),[
      ['empty',null,'empty'],['legacy','native','empty'],['started',null,'inProgress'],['moved',null,'empty'],
    ]);
    assert.ok(!requests.some(m=>m.method === 'thread/read' && m.params.threadId === 'archived'));
    offline = true;
    await assert.rejects(client.visibleCreatedThreads(candidates),/temporary storage failure/);
  } finally { client.close(); }
});

test('only a missing profile API uses legacy sandbox fields, and an unavailable settings API leaves no visible empty thread', async () => {
  let settingsUnsupported = false;
  const { client, requests } = fixture((msg, send) => {
    const reply = result => send({ id: msg.id, result });
    const missing = () => send({ id: msg.id, error: { code: -32601, message: 'method not found' } });
    switch (msg.method) {
      case 'project/read': return reply({project:{id:'p',roots:[{path:'/work'}]}});
      case 'permissionProfile/list': return send({ id: msg.id,
        error: { code: -32600, message: 'Invalid request: unknown variant `permissionProfile/list`, expected one of ...' } });
      case 'thread/start': return reply({ thread: { id: settingsUnsupported ? 'unconfigured' : 'first', cwd: '/work' },
        approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } });
      case 'thread/read': return reply({ thread: { id: 'unconfigured', status: { type: 'idle' }, turns: [] } });
      case 'thread/settings/update': return settingsUnsupported ? missing() : reply({});
      default: return reply({});
    }
  });
  try {
    await client.createThread({ projectId: 'p' });
    const start = requests.find(r => r.method === 'thread/start').params;
    assert.equal(start.sandbox, 'danger-full-access');
    assert.equal(start.permissions, undefined);
    assert.equal(start.approvalPolicy, 'never');
    assert.deepEqual(requests.find(r => r.method === 'thread/settings/update').params,
      { threadId: 'first', sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' });
    settingsUnsupported = true;
    await assert.rejects(client.createThread({ projectId: 'p' }), /升级该连接/);
    assert.equal(requests.filter(r => r.method === 'thread/start').length, 2);
    assert.deepEqual(requests.filter(r => r.method === 'thread/archive').map(r => r.params.threadId), ['unconfigured']);
    assert.equal(requests.some(r => r.method === 'turn/start'), false);
  } finally { client.close(); }
});

test('an unavailable or policy-disabled full access profile cannot create a thread or fall back to legacy permissions', async () => {
  let deniedByPolicy = false;
  const { client, requests } = fixture((msg, send) => {
    if (msg.method === 'project/read') send({id:msg.id,result:{ project:{id:'p',roots:[{path:'/work'}]} }});
    else if (deniedByPolicy) send({ id: msg.id, error: { code: -32602, message: 'unsupported method: denied by policy' } });
    else send({ id: msg.id, result: { data: [{ id: ':danger-full-access', allowed: false }] } });
  }, { codexHome: '/codex', platformFamily: 'unix' });
  try {
    await assert.rejects(client.createThread({ projectId: 'p' }), /策略不允许/);
    deniedByPolicy = true;
    await assert.rejects(client.createThread({ projectId: 'p' }), /denied by policy/);
    assert.equal(requests.some(r => r.method === 'thread/start' || r.method === 'fs/createDirectory'), false);
  } finally { client.close(); }
});

test('a server-enforced narrower policy is reported without escalation, and a thread already in use is retained', async () => {
  const { client, requests } = fixture((msg, send) => {
    const reply = result => send({ id: msg.id, result });
    if (msg.method === 'project/read') reply({ project:{id:'p',roots:[{path:'/work'}]} });
    else if (msg.method === 'permissionProfile/list') reply({ data: [{ id: ':danger-full-access', allowed: true }] });
    else if (msg.method === 'thread/start') reply({ thread: { id: 'narrow' }, approvalPolicy: 'on-request', sandbox: { type: 'readOnly' } });
    else if (msg.method === 'thread/read') reply({ thread: { id: 'narrow', status: { type: 'idle' }, turns: [
      { id: 'user-turn', status: 'completed', items: [] },
    ] } });
    else reply({});
  });
  try {
    await assert.rejects(client.createThread({ projectId: 'p' }), /未授予[\s\S]*narrow/);
    assert.equal(requests.some(r => r.method === 'thread/settings/update' || r.method === 'thread/archive'), false);
  } finally { client.close(); }
});

test('shared observation reports late fragments, ignores another client’s approval, and falls back to history', async () => {
  const { client, child, requests } = fixture((msg, send) => {
    const { threadId } = msg.params ?? {};
    if (msg.method === 'thread/read') send({ id: msg.id, result: { thread: {
      id: threadId, historyMode: 'paginated', status: { type: 'active' },
    } } });
    if (msg.method === 'thread/resume') {
      if (threadId === 'locked') send({ id: msg.id, error: { code: -32000, message: 'already has an active writer' } });
      else {
        send({ id: msg.id, result: { thread: { status: { type: 'active' } } } });
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'running', itemId: 'a', delta: 'suffix' } });
        send({ method: 'item/fileChange/requestApproval', id: 7001, params: { threadId, turnId: 'running' } });
      }
    }
    if (msg.method === 'thread/turns/list') send({ id: msg.id, result: { data: [
      { id: 'running', status: 'inProgress', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'task' }] }] },
    ], nextCursor: null } });
  });
  try {
    await client.connect();
    // The fixture carries the same RPC frames as the real shared WebSocket.
    client.endpoint = 'ws://fixture';
    child.stdout.write(JSON.stringify({ method: 'thread/status/changed', params: {
      threadId: 'unseen', status: { type: 'active' },
    } }) + '\n');
    const turn = (await client.getThread('viewed')).turns[0];
    assert.equal(turn.liveText, 'suffix');
    assert.equal(turn.liveTextPartial, true);
    assert.equal(requests.some(message => message.id === 7001), false);
    assert.equal(requests.some(message => message.method === 'thread/resume' && message.params.threadId === 'unseen'), false);
    assert.equal((await client.getThread('locked')).turns[0].userText, 'task');
  } finally {
    client.close();
  }
});
