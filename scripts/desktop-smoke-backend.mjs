import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function listen(server) {
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+server.address().port;
}
const close = server => new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});

export async function installSmokeRelay(origin) {
  const pack=await fetch(origin+'/workbench/plugins/example-backend.tgz');
  assert.equal(pack.status,200,'Packaged example must be downloadable');
  const base=origin+'/api/workbench/backends';
  const install=await fetch(base+'/install',{method:'POST',headers:{Origin:origin,'Content-Type':'application/octet-stream'},
    body:await pack.arrayBuffer()});
  assert.equal(install.status,200,'Downloaded plugin must install');
  const installed=await install.json();
  assert.equal(installed.installed,'example-npm');
  assert.equal(installed.active,'simulator','Installation alone cannot activate a plugin');
  const select=await fetch(base+'/select',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-Workbench-Backend':installed.active},
    body:JSON.stringify({id:installed.installed})});
  assert.equal(select.status,200,'Installed plugin must activate');
  assert.equal((await select.json()).active,installed.installed);
}

// The isolated peer runs the packaged simulator protocol. Its only test double
// is the Codex client; the desktop installs and uses the actual downloadable plugin.
export async function startSmokePeer(app, temp) {
  const fromApp = file => import(pathToFileURL(join(app,'src',file)).href);
  const [{adminServer},{createSimulatorAgent},{Store}] = await Promise.all([
    fromApp('http.mjs'), fromApp('simulator-agent.mjs'), fromApp('store.mjs'),
  ]);
  const host = {id:'ssh:smoke',name:'工作台测试主机',kind:'ssh'};
  const project = {id:'desktop-smoke',name:'工作台验收项目',roots:['/smoke']};
  const thread = {id:'smoke-chat',title:'工作台验收对话',status:'idle',projectId:project.id,cwd:project.roots[0]};
  const turns = [], prompts = [];
  const client = {
    async projectCatalog() { return {projects:[project],authoritative:true}; },
    async listThreads() { return [thread]; },
    async listRecentThreads() { return {threads:[thread],nextCursor:null}; },
    async getThread(id) { assert.equal(id,thread.id);return {...thread,turns}; },
    async sendTurn(id,text,{onStarted}) {
      assert.equal(id,thread.id);
      assert.equal(text,'验证客户端发送');
      assert.equal(prompts.length,0);
      const turn={id:'first',status:'completed',userText:text,assistantText:'工作台消息已送达。',completedAt:Math.floor(Date.now()/1000)};
      prompts.push(text); turns.push(turn); onStarted({id:turn.id});
      return turn.assistantText;
    },
  };
  const codex = {listConnections:()=>[host],forConnection(id){assert.equal(id,host.id);return client;}};
  const store = new Store(join(temp,'peer-data'));
  const agent = createSimulatorAgent({codex,store});
  const server = adminServer({sendSimulatorCommand:agent});
  let origin;
  try { origin=await listen(server); }
  catch(error) { agent.dispose();store.close();throw error; }
  return {
    url:origin+'/api/simulator/transport',
    prompts,
    async close() {
      agent.dispose();
      await close(server);
      store.close();
    },
  };
}

// Exercise the packaged relay on machines where the unsigned desktop window cannot run.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [app,temp]=process.argv.slice(2);
  assert.ok(app && temp,'Expected extracted application and temporary test directory');
  const {createWorkbench}=await import(pathToFileURL(join(app,'src/workbench/index.mjs')).href);
  const {adminServer}=await import(pathToFileURL(join(app,'src/http.mjs')).href);
  const peer=await startSmokePeer(app,temp);
  const workbench=createWorkbench({dataDir:join(temp,'relay-client-data'),configPath:join(app,'src/workbench/config.json')});
  const server=adminServer({workbench});
  try {
    // Also cover the default simulator URL on a non-default port.
    delete process.env.CODEX_PROXY_PEER_URL;
    process.env.CODEX_PROXY_PORT=new URL(peer.url).port;
    const origin=await listen(server);
    await installSmokeRelay(origin);
    let identity;
    const call=async(op,args)=>{
      const response=await fetch(origin+'/api/workbench/'+op,{method:'POST',headers:{
        Origin:origin,'Content-Type':'application/json',...(identity && {'X-Workbench-Backend':identity})},body:JSON.stringify(args)});
      assert.equal(response.status,200,op);
      identity??=response.headers.get('X-Workbench-Backend');assert.ok(identity);
      return response.json();
    };
    const [host]=(await call('projects',{})).hosts;
    const scope={connectionId:host.id,projectId:host.projects[0].id};
    const [thread]=(await call('threads',scope)).threads;
    scope.threadId=thread.id;
    assert.equal((await call('send',{...scope,requestId:crypto.randomUUID(),text:'验证客户端发送'})).accepted,true);
    assert.equal((await call('content',scope)).turns[0].assistantText,'工作台消息已送达。');
    assert.deepEqual(peer.prompts,['验证客户端发送']);
    console.log('Packaged npm relay installed, activated and exchanged the test chat through its HTTP peer.');
  } finally {await close(server);await workbench.close();await peer.close();}
}
