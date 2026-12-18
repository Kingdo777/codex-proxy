import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createTransportBackend,createTransportPeer,decodeTransportMessage } from '../src/workbench/transport.mjs';
import { simulatorCommandPrefix as prefix } from '../src/workbench/contract.mjs';

const project={connectionId:'host-1',projectId:'project:alpha'};
const thread={...project,threadId:'active-thread'};
const body=message=>decodeTransportMessage(message).data;
const size=message=>Buffer.byteLength(message.text);
const noise=n=>Array.from({length:n},(_,i)=>createHash('sha256').update(String(i)).digest('hex')).join('');
const envelope=(data,operation='reply')=>({sessionId:'test',text:prefix+operation+'\n'+JSON.stringify(data)});

async function channel(t,read) {
  const wire={requests:[],replies:[],restart(){wire.peer=createTransportPeer(read);}};
  wire.restart();
  wire.client=await createTransportBackend(({onMessage})=>{
    wire.receive=onMessage;
    return {sessionId:'test',async send(request){
      wire.requests.push(request);
      const response=await wire.peer(request);
      wire.replies.push(response);
      if (wire.deliver) return wire.deliver(response,onMessage);
      onMessage(response);
    }};
  },{timeoutMs:1000});
  t.after(()=>wire.client.dispose());
  return wire;
}

test('directory polls are conditional even on refresh, and moves and status changes never replay existing titles',async t=>{
  const rows=Array.from({length:1000},(_,i)=>({id:String(i),title:'勿重传-'+i+' x'.repeat(30),status:'idle'}));
  const calls=[];
  const w=await channel(t,(op,args)=>{calls.push(args);return {threads:rows};});
  const first=await w.client.recent();
  first.threads[0].title='caller mutation';
  assert.deepEqual((await w.client.recent({refresh:true})).threads,rows);
  assert.deepEqual(calls,[{},{refresh:true}]);
  assert.ok(size(w.replies[1])<80);
  assert.deepEqual(Object.keys(body(w.replies[1])).sort(),['h','id']);
  assert.equal(body(w.requests[1]).b,body(w.replies[0]).h);
  rows.unshift(rows.pop()); rows[0].status='active';
  assert.deepEqual((await w.client.recent()).threads,rows);
  assert.ok(size(w.replies[2])<140);
  assert.doesNotMatch(w.replies[2].text,/勿重传/);
  rows.splice(55,1);rows.push({id:'new',title:'新对话'});
  assert.deepEqual((await w.client.recent()).threads,rows);
  assert.ok(size(w.replies[3])<180);
  assert.doesNotMatch(w.replies[3].text,/勿重传/);
  assert.deepEqual(calls.at(-1),{});
  t.diagnostic('1000 rows, UTF-8 reply text bytes [first, unchanged, move+status, delete+insert] '+w.replies.map(size));
});

test('every read-only scope can reuse a snapshot, never guessing an ID from another host, page, or command',async t=>{
  const calls=[];
  const w=await channel(t,(command,args)=>{calls.push([command,args]);return {ok:true};});
  const queries=[['projects',{}],['recent',{}],['threads',project],['content',thread],['models',thread],
    ['context',thread],['skills',thread],['content',{...thread,connectionId:'other'}],
    ['content',{...thread,projectId:'other'}],['content',{...thread,beforeTurnId:'turn-1'}]];
  for(let i=0;i<2;i++) for (const [op,args] of queries) {
    assert.deepEqual(await w.client[op](Object.fromEntries(Object.entries(args).reverse())),{ok:true});
    const request=body(w.requests.at(-1));
    if (i) {
      assert.deepEqual(Object.keys(request).sort(),['b','id']);
      assert.ok(size(w.requests.at(-1))<80);
    } else assert.deepEqual(request.a,args);
  }
  assert.equal(new Set(w.replies.map(r=>body(r).h)).size,queries.length);
  assert.deepEqual(calls,queries.concat(queries).map(([op,args])=>[prefix+op,args]));
  const receipt={...thread,turnId:'turn-1'};
  await w.client.read(receipt);await w.client.read(receipt);
  for (const req of w.requests.slice(-2)) assert.deepEqual(body(req).args,receipt);
  const foreign={...w.requests[queries.length+3],sessionId:'elsewhere'};
  assert.equal(body(await w.peer(foreign)).m,1);
  assert.equal(body(await w.peer(envelope(body(foreign),'skills'))).m,1);
  assert.equal(calls.length,2*queries.length+2);
});

test('fork reuses verified parent turns without copying its revision, body, or host into a child query',async t=>{
  const large=noise(340);
  const child={...thread,threadId:'fork'};
  const data={thread:{id:child.threadId,title:'forked'},turns:[
    {id:'a',assistantText:large},{id:'b',assistantText:'child-only'}
  ]};
  const w=await channel(t,(op,args)=>{
    if (op===prefix+'forkThread') return {thread:data.thread};
    if (args.connectionId!=='host-1') return {thread:{id:'fork'},turns:[]};
    if (args.threadId===child.threadId) return data;
    return {thread:{id:thread.threadId},turns:[data.turns[0],{id:'b',assistantText:'parent-only'}]};
  });
  const original=await w.client.content(thread);
  await w.client.forkThread({...thread,requestId:'fork-1'});
  assert.equal(w.requests.length,2,'a fork does not trigger a read');
  assert.deepEqual(body(w.requests[1]).args,{...thread,requestId:'fork-1'});
  assert.ok(size(w.replies[1])<150);
  assert.deepEqual(await w.client.content(child),data);
  const req=body(w.requests[2]), reply=body(w.replies[2]);
  assert.deepEqual(req.a,child);
  assert.equal(req.b,undefined);
  assert.equal(req.t.length,2);
  assert.deepEqual(reply.k.turns,[0,data.turns[1]]);
  assert.ok(size(w.replies[2])<300 && size(w.requests[2])<300);
  assert.notEqual(reply.h,body(w.replies[0]).h);
  assert.deepEqual(await w.client.content(thread),original);
  assert.equal(body(w.requests[3]).b,body(w.replies[0]).h);
  assert.deepEqual(await w.client.content(child),data);
  assert.equal(body(w.requests[4]).b,reply.h);
  await w.client.content({...child,connectionId:'another'});
  assert.equal(body(w.requests[5]).t,undefined);
});

test('lost replies do not move the confirmed base; the next response spans missed updates and late frames do nothing',async t=>{
  const data={turns:[{id:'abc',assistantText:'原始正文'.repeat(2000)}]};
  const w=await channel(t,()=>data);
  await w.client.content(thread);
  const h=body(w.replies[0]).h;
  w.deliver=()=>{throw Error('simulated dropped response');};
  data.turns[0].assistantText+='一';
  await assert.rejects(w.client.content(thread),{code:'transport_unavailable'});
  data.turns[0].assistantText+='二';
  w.deliver=null;
  assert.deepEqual(await w.client.content(thread),data);
  assert.equal(body(w.requests[2]).b,h);
  assert.ok(w.replies[2].text.includes('一二'));
  assert.ok(size(w.replies[2])<110);
  w.receive(w.replies[1]);
  assert.deepEqual(await w.client.content(thread),data);
  assert.equal(body(w.requests[3]).b,body(w.replies[2]).h);
  assert.equal(w.requests.length,4);
});

test('restart recovers an authoritative rolling window without sending an old turn or streamed prefix again',async t=>{
  const text=noise(1100);
  const data={thread:{id:'chat',status:'active'},hasMore:true,
    turns:Array.from({length:20},(_,i)=>({id:'turn-'+i,userText:'已有提问'.repeat(400),assistantText:text+i}))};
  const w=await channel(t,()=>data);
  await w.client.content(thread);
  w.restart();
  data.turns.shift();
  data.turns.at(-1).assistantText+='最后一段';
  data.turns.at(-1).status='completed';
  data.turns.push({id:'new',userText:'新问题',assistantText:'刚开始'});
  assert.deepEqual(await w.client.content(thread),data);
  assert.equal(w.requests.length,3);
  assert.equal(body(w.replies[1]).m,1);
  assert.equal(body(w.requests[2]).p,body(w.replies[0]).h);
  assert.ok(size(w.requests[2])<720);
  assert.ok(size(w.replies[2])<340);
  assert.ok(!w.replies[2].text.includes(text.slice(0,20)));
  assert.ok(!w.replies[2].text.includes('已有提问'));
  assert.match(w.replies[2].text,/最后一段/);
  w.restart();
  assert.deepEqual(await w.client.content(thread),data);
  assert.equal(w.requests.length,5);
  assert.ok(size(w.replies[4])<80,'no replay for an unchanged snapshot after restart');
  t.diagnostic('Recovery after restart, actual UTF-8 reply bytes '+w.replies.map(size));
});

test('tamper, eviction and a second failed verification recover at most once and keep the verified base',async t=>{
  const data={hosts:[{id:'alpha',name:'original'}]};
  const w=await channel(t,()=>data);
  await w.client.projects();
  data.hosts[0].name='updated';
  w.deliver=(message,receive)=>{
    w.deliver=null;
    receive(envelope({...body(message),d:[0,[999,'invalid']]}));
  };
  assert.deepEqual(await w.client.projects(),data);
  assert.equal(w.requests.length,3);
  assert.deepEqual(body(w.replies[2]).f,data);
  const good=body(w.replies[2]).h;
  data.hosts[0].name='later';
  w.deliver=(message,receive)=>receive(envelope({...body(message),h:'AAAAAAAAAAAAAAAA'}));
  await assert.rejects(w.client.projects(),{status:502,code:'transport_unavailable'});
  assert.equal(w.requests.length,5);
  w.deliver=null;
  assert.deepEqual(await w.client.projects(),data);
  assert.equal(body(w.requests[5]).b,good);
  assert.ok(Object.hasOwn(body(w.replies[5]),'d'));
  w.restart();data.hosts.length=0;
  assert.deepEqual(await w.client.projects(),data);
  assert.equal(w.requests.length,8);
  assert.deepEqual(body(w.replies.at(-1)).f,{hosts:[]});
});

test('same in-flight reads share one transfer and a late response cannot roll back the next request',async t=>{
  const pending=Promise.withResolvers(),entered=Promise.withResolvers();
  const w=await channel(t,async(op,args)=>{
    if (args.refresh) return {threads:['latest']};
    entered.resolve();return pending.promise;
  });
  const first=w.client.recent(), second=w.client.recent();
  await entered.promise;
  assert.equal(w.requests.length,1);
  assert.deepEqual(await w.client.recent({refresh:true}),{threads:['latest']});
  const good=body(w.replies[0]).h;
  pending.resolve({threads:['earlier']});
  const [older,duplicate]=await Promise.all([first,second]);
  assert.deepEqual(older,duplicate);assert.notEqual(older,duplicate);
  await w.client.recent({refresh:true});
  assert.equal(body(w.requests.at(-1)).b,good);
  assert.equal(body(w.replies.at(-1)).h,good);
});

test('old receivers cannot silently resend entire lists and compact frames cannot invoke writes',async t=>{
  let calls=0;
  const w=await channel(t,()=>{calls++;return {ok:true};});
  w.deliver=(message,receive)=>receive(envelope({id:body(message).id,error:{status:400,message:'工作台操作参数无效。'}}));
  await assert.rejects(w.client.projects(),e=>e.code==='transport_unavailable' && e.message.includes('升级接收端'));
  w.deliver=(message,receive)=>receive(envelope({id:body(message).id,result:{unverified:true}}));
  await assert.rejects(w.client.projects(),{status:502});
  assert.equal(w.requests.length,2);
  for (const [op,payload] of [['read',{v:1,a:{...thread,turnId:'a'}}],['send',{b:body(w.replies[0]).h}],
    ['content',{v:1,a:{}}],['projects',{v:1,a:{},t:['wrong']}],['projects',{b:'invalid'}]]) {
    assert.equal(body(await w.peer(envelope({id:'bad',...payload},op))).error.status,400);
  }
  assert.equal(calls,2);
});
