import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}

test('desktop command exits during a stalled Codex request and can immediately reopen the same ports and database', {timeout:16000}, async t => {
  const directory = await mkdtemp(join(tmpdir(),'codex-proxy-shutdown-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const reserved = [createServer(),createServer()];
  const [admin,callback] = await Promise.all(reserved.map(listen));
  await Promise.all(reserved.map(s=>new Promise(resolve=>s.close(resolve))));
  const backend = createServer(), sockets = new Set();
  const connected = Promise.withResolvers();
  backend.on('upgrade',(request,socket)=>{
    sockets.add(socket);
    socket.once('close',()=>sockets.delete(socket));
    socket.on('error',()=>{});
    const accept = createHash('sha1').update(request.headers['sec-websocket-key']+
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
    socket.once('data',()=>connected.resolve()); // The simulated Codex never answers initialize.
  });
  const backendPort = await listen(backend);
  t.after(()=>{ for (const socket of sockets) socket.destroy(); backend.close(); });
  const env = {...process.env, CODEX_HOME:directory, CODEX_PROXY_DATA_DIR:directory, CODEX_PROXY_DESKTOP_HOST:'1',
    CODEX_PROXY_PORT:String(admin), CODEX_PROXY_CALLBACK_PORT:String(callback), CODEX_PROXY_CONNECTIONS_FILE:'',
    CODEX_APP_SERVER_URL:'ws://127.0.0.1:'+backendPort, CODEX_APP_SERVER_TOKEN_FILE:''};
  const service = () => {
    const proc = spawn(process.execPath,['server.mjs'],{env,windowsHide:true,stdio:['pipe','ignore','pipe']});
    t.after(()=>{ if (proc.exitCode === null && !proc.signalCode) proc.kill(); });
    return proc;
  };
  const origin = 'http://127.0.0.1:'+admin;
  async function ready(proc) {
    for (let i=0;i<80;i++) {
      if (proc.exitCode !== null) assert.fail('Desktop service exited during startup');
      try { if ((await (await fetch(origin+'/api/desktop/status')).json()).pid === proc.pid) return; } catch {}
      await delay(25);
    }
    assert.fail('Desktop service never became ready');
  }
  const first = service();
  await ready(first);
  const sessionId='shutdown-test';
  const reply = await fetch(origin+'/api/simulator/messages',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({sessionId,text:'/projects'})});
  assert.equal(reply.status,202);
  await connected.promise;
  const firstExit=once(first,'exit');
  first.stdin.write('shutdown\r\n'); // Intentionally keep the writer open.
  assert.equal((await firstExit)[0],0);
  const second=service();
  await ready(second);
  const rows=await (await fetch(origin+'/api/simulator/messages?sessionId='+sessionId)).json();
  assert.equal(rows.pending,false);
  assert.deepEqual(rows.messages.map(x=>x.role),['user','assistant']);
  const secondExit=once(second,'exit');
  second.stdin.end(); // Desktop crashing/closing its pipe still works.
  assert.equal((await secondExit)[0],0);
});
