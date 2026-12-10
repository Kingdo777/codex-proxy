// Attached by the smoke test to the end of the *temporary* app.js extracted
// from the finished ZIP. Every interaction goes through the shipped WebView2 UI.
// The two placeholders below are replaced with the test's actual version values.
(async function exerciseDesktopWindow() {
  if (!window.chrome?.webview || window.top!==window) return;
  const currentVersion=__SMOKE_ORIGINAL__, nextVersion=__SMOKE_NEXT__;
  const key='codex-proxy.window-smoke.phase';
  const report=name=>window.chrome.webview.postMessage('codex-proxy:probe:'+name);
  const phase=localStorage.getItem(key) || 'first';
  const setPhase=value=>localStorage.setItem(key,value);
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  async function wait(check) {
    const end=Date.now()+45000;
    while (Date.now()<end) { if (await check()) return; await delay(100); }
    throw new Error('UI did not reach expected state');
  }
  function click(selector) {
    const node=document.querySelector(selector);
    if (!node) throw new Error('Expected control not found');
    node.click();
  }
  try {
    if (phase==='first' || phase==='rapid') {
      await wait(()=>document.querySelector('#main h1'));
      if (phase==='first') {
        const hostVisible=()=>[...document.querySelectorAll('.host-heading')].some(el=>el.textContent==='Smoke remote host');
        await wait(()=>document.querySelector('.host-heading'));
        report('discovery-ready');
        await wait(hostVisible);
        report('discovered-host');
        await wait(()=>!hostVisible());
      }
      const counter='codex-proxy.window-smoke.jumps';
      const jumps=Number(sessionStorage.getItem(counter) || 0);
      if (jumps<8) {
        sessionStorage.setItem(counter,String(jumps+1)); setPhase('rapid');
        click(location.pathname==='/chat'?'#overview-link':'#chat-link');
      } else {
        report('rapid-navigation'); setPhase('check'); click('#updates-link');
      }
      return;
    }
    if (location.pathname==='/') {
      await wait(()=>document.querySelector('h1')?.textContent==='工作台概览');
      report('dashboard');
      if (phase==='applied') { click('#updates-link'); }
      else if (phase==='idle') {
        await wait(async()=>{
          const response=await fetch('/api/updates');
          return response.ok && (await response.json()).status==='ready';
        });
        setPhase('restart'); click('#updates-link');
      }
    } else if (location.pathname==='/settings/updates') {
      const action=()=>document.querySelector('#update-action');
      const version=()=>document.querySelector('#app-version')?.textContent;
      if (phase==='check') {
        await wait(()=>version()?.includes(currentVersion) && !action()?.disabled && action()?.textContent==='检查更新');
        report('version-and-check'); setPhase('workbench'); click('#workbench-link');
      } else if (phase==='restart') {
        await wait(()=>action()?.textContent==='重启应用' && !action().hidden && !action().disabled);
        setPhase('applied'); report('restart-button'); click('#update-action');
      } else if (phase==='applied') {
        await wait(()=>version()?.includes(nextVersion));
        report('updated-version'); setPhase('done');
      }
    } else if (location.pathname==='/workbench' && phase==='workbench') {
      const host='[data-wb-host="ssh:smoke"]';
      const project='[data-connection-id="ssh:smoke"][data-wb-project="project:desktop-smoke"]';
      const thread='[data-connection-id="ssh:smoke"][data-project-id="project:desktop-smoke"][data-wb-thread="smoke-chat"]';
      await wait(()=>document.querySelector(host));
      if (document.querySelector(host).getAttribute('aria-expanded')!=='true') click(host);
      await wait(()=>document.querySelector(project));
      if (document.querySelector(project).getAttribute('aria-expanded')!=='true') click(project);
      await wait(()=>document.querySelector(thread));
      click(thread);
      await wait(()=>document.querySelector(thread)?.getAttribute('aria-current')==='page' &&
        document.querySelector('#wb-input') && !document.querySelector('#wb-input').disabled);
      const input=document.querySelector('#wb-input');
      input.value='验证客户端发送';
      input.dispatchEvent(new Event('input',{bubbles:true}));
      await wait(()=>!document.querySelector('#wb-send').disabled);
      click('#wb-send');
      await wait(()=>document.querySelector('#wb-transcript')?.textContent.includes('工作台消息已送达。'));
      report('workbench-chat'); setPhase('chat'); click('#chat-link');
    } else if (location.pathname==='/chat' && phase==='chat') {
      await wait(()=>document.querySelector('#sim-state')?.dataset.state==='ready');
      const input=document.querySelector('#sim-input');
      input.value='00';
      input.dispatchEvent(new Event('input',{bubbles:true}));
      click('#sim-send');
      await wait(()=>[...document.querySelectorAll('.sim-message:not(.mine) .sim-bubble')].some(bubble=>{
        const divider=bubble.querySelector('hr:last-of-type');
        if (!divider?.nextElementSibling?.textContent.startsWith('可输入')) return false;
        const table=bubble.querySelector('hr:last-of-type ~ .sim-table-wrap table');
        const headings=[...(table?.tHead?.rows[0]?.cells || [])].map(cell=>cell.textContent);
        if (headings.join('|')!=='输入|操作') return false;
        const rows=table.tBodies[0]?.rows;
        const labels=['最近对话','选择对话','新对话','显示场景'];
        return rows?.length===labels.length && labels.every((label,i)=>rows[i].cells.length===2 &&
          rows[i].cells[0].querySelector('code')?.textContent===String(i+1) && rows[i].cells[1].textContent===label);
      }));
      setPhase('idle'); report('chat-menu');
    }
  } catch { report('failed-'+phase); }
})();
