import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexClient } from '../src/codex.mjs';

function fixture(rpc) {
  const client = new CodexClient();
  client.connect=async()=>{};
  client.rpc=rpc;
  return client;
}
const candidate=(turnId,threadId='thread')=>({threadId,turnId,completedAt:10000});
const row=(turnId,item)=>({turnId,item,outputDeferred:false});

test('targeted native item pages exclude compactions, tools and commentary, accept a final or legacy answer, and cache no text',async()=>{
  const calls=[], events=['compact','tools','comment','blank','real','legacy','partial'].map(t=>candidate(t));
  const client=fixture(async(method,params)=>{
    assert.equal(method,'thread/items/list');
    assert.equal(params.threadId,'thread'); assert.ok(params.turnId); assert.equal(params.sortDirection,'desc');
    assert.deepEqual(params.deferOutput,{commandExecution:true,mcpToolCall:true});
    const {turnId:id,cursor}=params;calls.push([id,cursor]);
    if(id==='real' && !cursor) return {data:[row(id,{type:'commandExecution'})],nextCursor:'later'};
    const item=({compact:{type:'contextCompaction'},tools:{type:'mcpToolCall'},comment:{type:'agentMessage',phase:'commentary',text:'working'},
      blank:{type:'agentMessage',phase:'final_answer',text:'  '},real:{type:'agentMessage',phase:'final_answer',text:'result'},
      partial:{type:'agentMessage',phase:'partial_answer',text:'answer'},legacy:{type:'agentMessage',text:'old model'}})[id];
    return {data:[row(id,item)],nextCursor:null};
  });
  assert.deepEqual((await client.confirmCompletionOutput(events)).map(e=>e.turnId),['real','legacy','partial']);
  const count=calls.length;
  assert.equal(count,8);
  assert.ok(calls.some(([id,cur])=>id==='real' && cur==='later'));
  assert.deepEqual((await client.confirmCompletionOutput(events)).map(e=>e.turnId),['real','legacy','partial']);
  assert.equal(calls.length,count);
  assert.ok([...client.completionContent.verdicts.values()].every(v=>typeof v==='boolean'));
});

test('a temporary empty item snapshot is retried, whereas a failed read never masquerades as an empty success',async()=>{
  const t=candidate('t');let attempts=0;
  const client=fixture(async()=>{
    attempts++;
    if(attempts===1) throw Object.assign(new Error('storage temporarily offline'),{code:-32600});
    if(attempts===2) return {data:[],nextCursor:null};
    return {data:[row('t',{type:'agentMessage',text:'yes'})],nextCursor:null};
  });
  await assert.rejects(client.confirmCompletionOutput([t]),/temporarily offline/);
  assert.deepEqual(await client.confirmCompletionOutput([t]),[]);
  assert.deepEqual(await client.confirmCompletionOutput([t]),[t]);
  assert.equal(attempts,3);
});

test('older hosts fetch full items only for the selected turns, validating the native header position',async()=>{
  const history=['unrelated3','compact','unrelated2','wanted','unrelated1'];
  const full=[];
  let featureProbe=0;
  const client=fixture(async(method,params)=>{
    if(method==='thread/items/list') { featureProbe++;throw Object.assign(new Error('method not found'),{code:-32601}); }
    assert.equal(method,'thread/turns/list');
    const start=Number(params.cursor??0);
    const ids=history.slice(start,start+params.limit), end=start+ids.length;
    if(params.itemsView==='full') {assert.equal(params.limit,1); full.push(ids[0]);}
    return {data:ids.map(id=>({id,status:'completed',itemsView:params.itemsView,
      items:params.itemsView!=='full'?[]:id==='compact'?[{type:'contextCompaction'}]:[{type:'agentMessage',text:'old host answer'}]})),
      nextCursor:end<history.length?String(end):null};
  });
  const events=[candidate('wanted'),candidate('compact')];
  assert.deepEqual(await client.confirmCompletionOutput(events),[events[0]]);
  assert.deepEqual(full,['compact','wanted']);
  assert.equal(featureProbe,1);
  await assert.rejects(client.confirmCompletionOutput([candidate('removed')]),/重新确认/);
});

test('invalid native pages fail the check; abort stops an outstanding page before another RPC or cache update',async()=>{
  const t=candidate('t'), controller=new AbortController(), started=Promise.withResolvers(), ended=Promise.withResolvers();
  let count=0;
  const client=fixture(async()=>{count++;started.resolve();return ended.promise;});
  const reading=client.confirmCompletionOutput([t],{signal:controller.signal});
  await started.promise;controller.abort();
  await assert.rejects(reading,{name:'AbortError'});
  ended.resolve({data:[],nextCursor:'extra'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(count,1);
  assert.equal(client.completionContent.verdicts.size,0);
  for(const resp of [{data:null},{data:[],nextCursor:'cycle'},{data:[row('other',{type:'agentMessage',text:'stray'})]},
    {data:[row('t',{type:'agentMessage'})]}]) {
    await assert.rejects(fixture(async()=>resp).confirmCompletionOutput([t]),/重新确认/);
  }
});
