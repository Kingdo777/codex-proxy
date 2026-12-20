import assert from 'node:assert/strict';
import test from 'node:test';
import { CodexClient } from '../src/codex.mjs';
import { createLocalCodexClient } from '../src/windows-codex.mjs';

// Keep both initialization handshakes, request maps and wire event routing real.
// Only the CLI processes and sockets are simulated.
function fixture(t) {
  const home = {platformFamily:'windows',codexHome:'C:/fixture/codex'};
  const state = {home,shared:home,probes:0,daemon:false,calls:[],closed:[]};
  const client = createLocalCodexClient({
    endpoint:null, executable:'fixture', spawnProcess:()=>assert.fail('unexpected process'),
    runCommand:async (exe,args) => {
      assert.equal(exe,'fixture');
      assert.deepEqual(args,['app-server','daemon','version']);
      state.probes++;
      return {stdout:JSON.stringify({status:state.daemon ? 'running' : 'stopped'})};
    },
  });
  function channel(owner,name) {
    const transport = {
      opened:Promise.resolve(),
      close:()=>state.closed.push(name),
      write(data) {
        const {id,method,params}=JSON.parse(data);
        state.calls.push([name,method]);
        if (!id) return;
        const reply = result => owner.frame(transport,JSON.stringify({id,result}));
        if (method==='initialize') {
          if (name==='stdio') return reply(home);
          if (state.pause) return state.pause.resolve(()=>reply(state.shared));
          if (!state.shared) return owner.disconnect(transport,new Error('stopped during handshake'));
          return reply(state.shared);
        }
        if (method==='thread/resume') {
          if (params.threadId==='locked' && name==='stdio') {
            return owner.frame(transport,JSON.stringify({id,error:{code:-32600,message:'thread already has an active writer'}}));
          }
          return reply({thread:{id:params.threadId,status:{type:'idle'}}});
        }
        if (method==='turn/start') return reply({turn:{id:'new',status:'completed',items:[]}});
        if (method==='fs/createDirectory') owner.onWriterConflict();
        if (method==='project/create') return reply({project:{...params,id:'created'}});
        if (method==='pause') { state.resume=()=>reply({name});return; }
        reply({name});
      },
    };
    return transport;
  }
  client.stdioTransport = () => channel(client,'stdio');
  t.mock.method(CodexClient.prototype,'websocketTransport',function() {return channel(this,'shared');});
  t.after(()=>client.close());
  state.client=client;
  state.conflict=()=>assert.rejects(client.sendTurn('locked','test'),{status:409});
  state.read=()=>client.request('thread/read',{threadId:'locked'});
  return state;
}

test('Windows stdio writer conflict rechecks a late daemon once on idle access, without replaying the submission',async t=>{
  const f=fixture(t);
  await f.conflict();
  assert.equal(f.probes,1);
  f.daemon=true;
  const data=await Promise.all([f.read(),f.read()]);
  assert.deepEqual(data,[{name:'shared'},{name:'shared'}]);
  assert.equal(f.probes,2);
  assert.deepEqual(f.closed,['stdio']);
  assert.deepEqual(f.calls.filter(([,method])=>method==='thread/resume'||method==='turn/start'),[['stdio','thread/resume']]);
  await f.client.sendTurn('locked','explicit retry');
  assert.deepEqual(f.calls.filter(([,method])=>method==='turn/start'),[['shared','turn/start']]);
  f.client.close();
  assert.deepEqual(f.closed,['stdio','shared']);
});

test('a missing daemon, failed handshake or different Codex home cannot replace the local connection',async t=>{
  const f=fixture(t);
  await f.conflict();
  const original=f.client.transport;
  assert.deepEqual(await f.read(),{name:'stdio'});
  assert.equal(f.probes,2);
  f.daemon=true;
  for (const info of [null,{...f.home,codexHome:'D:/other'}, {platformFamily:'windows'}]) {
    f.shared=info;
    await f.conflict();
    const count=f.probes;
    await Promise.all([f.read(),f.read()]);
    assert.deepEqual(await f.read(),{name:'stdio'});
    assert.equal(f.probes,count+1);
    assert.equal(f.client.transport,original);
  }
  assert.deepEqual(f.closed,['shared','shared','shared']);
});

test('an outstanding RPC or a new turn during the probe defers handoff until idle',async t=>{
  const f=fixture(t);
  await f.conflict();
  f.daemon=true;
  const pending=f.client.rpc('pause',{});
  assert.deepEqual(await f.read(),{name:'stdio'});
  assert.equal(f.probes,1);
  f.resume();
  assert.deepEqual(await pending,{name:'stdio'});
  f.pause=Promise.withResolvers();
  const reading=f.read();
  const release=await f.pause.promise;
  const sending=f.client.sendTurn('other','explicit message');
  release();
  assert.deepEqual(await reading,{name:'stdio'});
  await sending;
  assert.deepEqual(f.calls.filter(([,m])=>m==='turn/start'),[['stdio','turn/start']]);
  assert.deepEqual(f.closed,['shared']);
  f.pause=null;
  assert.deepEqual(await f.read(),{name:'shared'});
  assert.deepEqual(f.closed,['shared','stdio']);
});

test('closing a client while a candidate is initializing cancels both transports',async t=>{
  const f=fixture(t);
  await f.conflict();
  f.daemon=true;
  f.pause=Promise.withResolvers();
  const reading=f.read();
  await f.pause.promise;
  f.client.close();
  await assert.rejects(reading,/关闭/);
  assert.deepEqual(f.closed,['shared','stdio']);
  assert.equal(f.client.transport,null);
});

test('an unrelated conflict cannot move an in-progress project creation between servers',async t=>{
  const f=fixture(t);
  await f.client.connect();
  f.daemon=true;
  const project=await f.client.createProject({name:'sample',path:'C:/sample'});
  assert.equal(project.id,'created');
  assert.equal(f.probes,1);
  assert.deepEqual(f.calls.slice(-2),[['stdio','fs/createDirectory'],['stdio','project/create']]);
  assert.deepEqual(await f.read(),{name:'shared'});
});
