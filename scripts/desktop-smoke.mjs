import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { installSmokeRelay, startSmokePeer } from './desktop-smoke-backend.mjs';

const [app, temp] = process.argv.slice(2);
assert.ok(app && temp && process.platform === 'win32');
assert.equal(dirname(resolve(app)),resolve(temp));
assert.match(temp,/[\\/]codex-proxy-window-[0-9a-f]{32}$/i);
const exe = join(app, 'CodexProxy.exe');
const original = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).version;
const [major,minor,patch]=original.split('.').map(Number);
const nextVersion=[major,minor,patch+1].join('.');
const driver=readFileSync(new URL('./desktop-smoke-client.js',import.meta.url),'utf8')
  .replace('__SMOKE_ORIGINAL__',JSON.stringify(original)).replace('__SMOKE_NEXT__',JSON.stringify(nextVersion));
appendFileSync(join(app,'public','app.js'),'\n;\n'+driver+'\n');
const reserved = await Promise.all(Array.from({length:2}, () => new Promise(resolve => {
  const server = createServer();
  server.listen(0,'127.0.0.1',()=>resolve(server));
})));
const [admin, callback] = reserved.map(s=>s.address().port);
const home = 'http://127.0.0.1:'+admin;
const env = {...process.env, CODEX_PROXY_PORT:String(admin), CODEX_PROXY_CALLBACK_PORT:String(callback),
  CODEX_HOME:join(temp,'codex-home'),
  CODEX_PROXY_DATA_DIR:join(temp,'data'), WEBVIEW2_USER_DATA_FOLDER:join(temp,'browser-profile'),
  CODEX_PROXY_DESKTOP_DIAGNOSTICS:'1'};
// Keep every local setting in the test's private directory.
env.CODEX_PROXY_WORKBENCH_CONFIG=join(temp,'workbench','config.json');
mkdirSync(dirname(env.CODEX_PROXY_WORKBENCH_CONFIG),{recursive:true});
writeFileSync(env.CODEX_PROXY_WORKBENCH_CONFIG,JSON.stringify({backend:'simulator'}));
const traceFile=join(env.CODEX_PROXY_DATA_DIR,'desktop-diagnostics.log');
mkdirSync(env.CODEX_HOME,{recursive:true});
const desktopRegistry=join(env.CODEX_HOME,'.codex-global-state.json');
const trace=()=>existsSync(traceFile)?readFileSync(traceFile,'utf8'):'';
const children = new Set();
function launch(file,args=[]) {
  // Exercise an ordinary visible desktop window on the isolated CI runner.
  const p = spawn(file,args,{cwd:app,env,windowsHide:file!==exe,stdio:'ignore'});
  p.on('error',error=>{p.launchError=error;});
  children.add(p);
  return p;
}
async function until(description,check,timeout=45000) {
  const end = Date.now()+timeout;
  let last;
  while (Date.now()<end) {
    for (const child of children) if (child.launchError) throw child.launchError;
    const failed=trace().match(/.*(?:codex-proxy:probe:failed-|window error:).*/);
    if (failed) throw new Error(failed[0]);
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
const identityProbe=fileURLToPath(new URL('./read-window-identity.ps1',import.meta.url));
function windowIdentity(pid) {
  return JSON.parse(execFileSync('powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
    '-File',identityProbe,'-ProcessId',String(pid)],{windowsHide:true,encoding:'utf8',timeout:10000}));
}

async function verifyTaskbarActivation(windowPid,backendPid) {
  const current=windowIdentity(windowPid);
  assert.equal(current.appId,'Kingdo.CodexProxy.Desktop','Unexpected taskbar AppUserModelID');
  const command=current.relaunch?.trim().toLowerCase();
  const stable=exe.toLowerCase();
  assert.ok(command==='"'+stable+'"' || (!/\s/.test(stable) && command===stable),
    'The taskbar relaunch command should run the installation-root CodexProxy.exe');
  assert.match(current.handle,/^[1-9]\d*$/);
  const minimize=`Add-Type -Name TestedWindow -Namespace Smoke -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);'
if (-not [Smoke.TestedWindow]::ShowWindowAsync([IntPtr][long]'`+current.handle+`',6)) { throw 'Could not minimize the tested window.' }`;
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',minimize],{windowsHide:true,timeout:10000});
  await until('tested window minimized',()=>windowIdentity(windowPid).minimized);
  const duplicate=launch(exe);
  await until('duplicate launcher exit',()=>duplicate.exitCode!==null);
  assert.equal(duplicate.exitCode,0);
  await until('original window restored',()=>{
    const active=windowIdentity(windowPid);
    return active.handle===current.handle && !active.minimized;
  });
  assert.equal((await status()).pid,backendPid);
}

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

async function checkpoint(pid,name) {
  await until(name,()=>trace().includes(' '+pid+' codex-proxy:probe:'+name),65000);
}
function stageNextVersion() {
  const version=nextVersion;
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
let updatedWindow, peer;
try {
  peer=await startSmokePeer(app,temp);
  env.CODEX_PROXY_PEER_URL=peer.url;
  await Promise.all(reserved.map(s=>new Promise(resolve=>s.close(resolve))));
  const owned=launch(exe);
  const first=await until('owned backend',async()=>{const s=await status();return s.product==='codex-proxy' && s;});
  assert.ok(await listening(callback));
  await installSmokeRelay(home);
  await checkpoint(owned.pid,'discovery-ready');
  writeFileSync(desktopRegistry,JSON.stringify({'codex-managed-remote-connections':[
    { hostId:'remote-control:smoke', displayName:'Smoke remote host' },
  ]}));
  await checkpoint(owned.pid,'discovered-host');
  writeFileSync(desktopRegistry,'{}');
  await checkpoint(owned.pid,'rapid-navigation');
  assert.ok(trace().includes(' '+owned.pid+' WebView2 controller ready; browser fills client area=True'),
    'The page should fill the whole window client area below the Windows title bar');
  await checkpoint(owned.pid,'version-and-check');
  assert.ok(trace().includes(' '+owned.pid+' WebView2 status bar enabled=False'));
  await checkpoint(owned.pid,'workbench-chat');
  assert.deepEqual(peer.prompts,['验证客户端发送'],'The packaged relay must deliver the original prompt exactly once');
  await checkpoint(owned.pid,'chat-menu');
  await verifyTaskbarActivation(owned.pid,first.pid);
  closeWindow(owned.pid);
  await until('owned desktop exit',()=>owned.exitCode!==null,12000);
  await until('release of both ports',async()=>!(await listening(admin)) && !(await listening(callback)));
  console.log('Native WebView2 loaded settings and a real simulator reply. Duplicate launch and owned service shutdown passed.');

  const independent=launch(join(app,'runtime','node.exe'),['server.mjs']);
  await until('independent backend',async()=>(await status()).pid===independent.pid);
  const attached=launch(exe);
  await checkpoint(attached.pid,'dashboard');
  closeWindow(attached.pid);
  await until('attached window exit',()=>attached.exitCode!==null);
  assert.equal((await status()).pid,independent.pid);
  independent.kill();
  await until('independent service exit',async()=>!(await listening(admin)) && !(await listening(callback)));
  console.log('Closing an attached window preserved the independently started service.');

  const oldWindow=launch(exe);
  const before=await until('backend before staged update',status);
  await checkpoint(oldWindow.pid,'dashboard');
  stageNextVersion();
  await checkpoint(oldWindow.pid,'restart-button');
  await until('old window stopped',()=>oldWindow.exitCode!==null);
  const after=await until('staged backend',async()=>{const s=await status();return s.pid!==before.pid && s;});
  const pid=Number(execFileSync('powershell.exe',['-NoProfile','-Command',
    '(Get-CimInstance Win32_Process -Filter "ProcessId = '+Number(after.pid)+'").ParentProcessId'],{windowsHide:true,encoding:'utf8'}).trim());
  assert.ok(Number.isSafeInteger(pid) && pid>0);
  updatedWindow=pid;
  await checkpoint(updatedWindow,'updated-version');
  await verifyTaskbarActivation(updatedWindow,after.pid);
  closeWindow(updatedWindow);
  await until('updated desktop shutdown',async()=>!(await listening(admin)) && !(await listening(callback)));
  updatedWindow=null;
  console.log('Staged app restarted its native window, read the new version and released both ports.');
} catch (error) {
  console.error('Native shell diagnostics:\n'+(trace() || '(none)'));
  try {
    const ps='Get-Process CodexProxy,msedgewebview2 -ErrorAction SilentlyContinue | Select-Object ProcessName,Id,SessionId,MainWindowTitle,Responding | Format-Table -AutoSize | Out-String; '+
      '$f=Get-ChildItem -LiteralPath $env:CODEX_PROXY_TEST_BIN -Filter *.dll; $f|ForEach-Object {$_.Name+" "+$_.VersionInfo.FileVersion}';
    console.error(execFileSync('powershell.exe',['-NoProfile','-Command',ps],{
      env:{...process.env,CODEX_PROXY_TEST_BIN:app},windowsHide:true,encoding:'utf8'}));
  } catch {}
  throw error;
} finally {
  if (updatedWindow) { try {closeWindow(updatedWindow);} catch {} }
  for (const child of children) if (child.exitCode===null && !child.killed) child.kill();
  for(const socket of reserved) if(socket.listening) socket.close();
  await peer?.close();
}
