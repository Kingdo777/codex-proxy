import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [app, temp] = process.argv.slice(2);
assert.ok(app && temp && process.platform === 'win32');
const exe = join(app, 'CodexProxy.exe');
const original = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).version;
const reserved = await Promise.all(Array.from({length:3}, () => new Promise(resolve => {
  const server = createServer();
  server.listen(0,'127.0.0.1',()=>resolve(server));
})));
const [admin, callback, debug] = reserved.map(s=>s.address().port);
await Promise.all(reserved.map(s=>new Promise(resolve=>s.close(resolve))));
const home = 'http://127.0.0.1:'+admin;
const env = {...process.env, CODEX_PROXY_PORT:String(admin), CODEX_PROXY_CALLBACK_PORT:String(callback),
  CODEX_PROXY_DATA_DIR:join(temp,'data'), WEBVIEW2_USER_DATA_FOLDER:join(temp,'browser-profile'),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+debug};
const children = new Set();
function launch(file,args=[]) {
  const p = spawn(file,args,{cwd:app,env,windowsHide:true,stdio:'ignore'});
  p.on('error',error=>{p.launchError=error;});
  children.add(p);
  return p;
}
async function until(description,check,timeout=45000) {
  const end = Date.now()+timeout;
  let last;
  while (Date.now()<end) {
    for (const child of children) if (child.launchError) throw child.launchError;
    try { const value=await check(); if (value) return value; } catch (error) { last=error; }
    await delay(150);
  }
  throw new Error(description+' timed out'+(last ? ': '+last.message : ''));
}
async function json(url) {
  const response=await fetch(url,{signal:AbortSignal.timeout(1000)});
  if (!response.ok) throw new Error('HTTP '+response.status);
  return response.json();
}
const status=()=>json(home+'/api/desktop/status');
function listening(port) {
  return new Promise(resolve=>{
    const socket=connect(port,'127.0.0.1');
    socket.once('connect',()=>{socket.destroy();resolve(true);});
    socket.once('error',()=>resolve(false));
  });
}

// A hidden WinForms window can lack Process.MainWindowHandle on CI. Select only
// a window of the known child PID and product title, and send ordinary WM_CLOSE.
function closeWindow(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid>0);
  const ps=`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class TestWindow {
    delegate bool Each(IntPtr hwnd, IntPtr state);
    [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr state);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
    public static bool Close(int target) {
        bool found=false;
        EnumWindows(delegate(IntPtr hwnd, IntPtr state) {
            uint pid; GetWindowThreadProcessId(hwnd,out pid);
            if(pid==target) { var title=new StringBuilder(512); GetWindowText(hwnd,title,title.Capacity);
                if(title.ToString()=="Codex Proxy") {found=PostMessage(hwnd,16,IntPtr.Zero,IntPtr.Zero);return false;} }
            return true;
        },IntPtr.Zero);
        return found;
    }
}
'@
if (-not [TestWindow]::Close(`+pid+`)) { throw 'Could not find the tested desktop window.' }`;
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true});
}

// Connect to the packaged application's WebView2 target, not a separate browser.
async function page() {
  const target=await until('WebView2 page',async()=>{
    const tabs=await json('http://127.0.0.1:'+debug+'/json/list');
    return tabs.find(t=>t.type==='page' && t.url.startsWith(home+'/'));
  });
  const socket=new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  let id=0;
  const pending=new Map();
  socket.addEventListener('message',e=>{
    const data=JSON.parse(e.data), waiting=pending.get(data.id);
    if (!waiting) return;
    pending.delete(data.id);
    if (data.error || data.result?.exceptionDetails) waiting.reject(new Error('WebView2 evaluation failed'));
    else waiting.resolve(data.result?.result?.value);
  });
  socket.addEventListener('close',()=>{
    pending.forEach(p=>p.reject(new Error('WebView2 target closed')));
    pending.clear();
  });
  function evaluate(expression) {
    return new Promise((resolve,reject)=>{
      const key=++id, timer=setTimeout(()=>{pending.delete(key);reject(new Error('WebView2 evaluation timed out'));},3000);
      pending.set(key,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:e=>{clearTimeout(timer);reject(e);}});
      socket.send(JSON.stringify({id:key,method:'Runtime.evaluate',params:{expression,returnByValue:true}}));
    });
  }
  return {evaluate, close:()=>socket.close()};
}

async function assertPage(browser,route,condition) {
  await browser.evaluate('location.assign('+JSON.stringify(home+route)+'); true');
  await until(route+' is rendered',()=>browser.evaluate(condition));
}
function stageNextVersion() {
  const [major,minor,patch]=original.split('.').map(Number);
  const version=[major,minor,patch+1].join('.');
  const updates=join(app,'.codex-proxy-updates'), folder=join(updates,'versions',version);
  mkdirSync(folder,{recursive:true});
  for (const entry of readdirSync(app)) {
    if (entry==='runtime' || entry==='.codex-proxy-updates') continue;
    cpSync(join(app,entry),join(folder,entry),{recursive:true});
  }
  const pkg=JSON.parse(readFileSync(join(folder,'package.json'),'utf8'));
  writeFileSync(join(folder,'package.json'),JSON.stringify({...pkg,version}));
  writeFileSync(join(updates,'current'),version);
  return version;
}
let updatedWindow;
try {
  const owned=launch(exe);
  const first=await until('owned backend',async()=>{const s=await status();return s.product==='codex-proxy' && s;});
  assert.ok(await listening(callback));
  let browser=await page();
  await assertPage(browser,'/settings/updates',
    'document.querySelector("#app-version")?.textContent.includes('+JSON.stringify(original)+') && document.querySelector("#update-action")?.textContent === "检查更新"');
  await assertPage(browser,'/chat','document.querySelector("#sim-state")?.dataset.state === "ready"');
  await browser.evaluate('document.querySelector("#sim-input").value="00";document.querySelector("#sim-input").dispatchEvent(new Event("input"));document.querySelector("#sim-form").requestSubmit();true');
  await until('actual simulator menu',()=>browser.evaluate('[...document.querySelectorAll(".sim-message:not(.mine) .sim-bubble")].some(e=>e.querySelector("hr") && e.textContent.includes("查看模式") && e.textContent.includes("交互模式"))'));
  const second=launch(exe);
  await until('duplicate activation',()=>second.exitCode!==null);
  assert.equal(second.exitCode,0);
  assert.equal((await status()).pid,first.pid);
  browser.close(); closeWindow(owned.pid);
  await until('owned desktop exit',()=>owned.exitCode!==null);
  await until('release of both ports',async()=>!(await listening(admin)) && !(await listening(callback)));
  console.log('Native WebView2 loaded settings and a real simulator reply. Duplicate launch and owned service shutdown passed.');

  const independent=launch(join(app,'runtime','node.exe'),['server.mjs']);
  await until('independent backend',async()=>(await status()).pid===independent.pid);
  const attached=launch(exe);
  browser=await page();
  browser.close(); closeWindow(attached.pid);
  await until('attached window exit',()=>attached.exitCode!==null);
  assert.equal((await status()).pid,independent.pid);
  independent.kill();
  await until('independent service exit',async()=>!(await listening(admin)) && !(await listening(callback)));
  console.log('Closing an attached window preserved the independently started service.');

  const oldWindow=launch(exe);
  const before=await until('backend before staged update',status);
  browser=await page();
  const next=stageNextVersion();
  await assertPage(browser,'/settings/updates','document.querySelector("#update-action")?.textContent === "重启应用"');
  await browser.evaluate('setTimeout(()=>document.querySelector("#update-action").click(),75);true');
  browser.close();
  await until('old window stopped',()=>oldWindow.exitCode!==null);
  const after=await until('staged backend',async()=>{const s=await status();return s.pid!==before.pid && s;});
  const pid=Number(execFileSync('powershell.exe',['-NoProfile','-Command',
    '(Get-CimInstance Win32_Process -Filter "ProcessId = '+Number(after.pid)+'").ParentProcessId'],{windowsHide:true,encoding:'utf8'}).trim());
  assert.ok(Number.isSafeInteger(pid) && pid>0);
  updatedWindow=pid;
  browser=await page();
  await assertPage(browser,'/settings/updates','document.querySelector("#app-version")?.textContent.includes('+JSON.stringify(next)+')');
  browser.close(); closeWindow(updatedWindow);
  await until('updated desktop shutdown',async()=>!(await listening(admin)) && !(await listening(callback)));
  updatedWindow=null;
  console.log('Staged app restarted its native window, read the new version and released both ports.');
} finally {
  if (updatedWindow) { try {closeWindow(updatedWindow);} catch {} }
  for (const child of children) if (child.exitCode===null && !child.killed) child.kill();
}
