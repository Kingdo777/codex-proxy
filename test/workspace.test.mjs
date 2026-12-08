import assert from 'node:assert/strict';
import test from 'node:test';
import { loadWorkspace } from '../src/chat-data.mjs';
import { overview } from '../src/http.mjs';

function client(projects, threads, authoritative = true) {
  return { projectCatalog: async () => ({projects, authoritative}), listThreads: async () => threads };
}

test('an authoritative catalogue keeps empty projects and cannot recreate a removed project from its threads', async () => {
  const source = client([
    {id:'active', name:'现有项目', roots:['C:\\Work\\App\\']},
    {id:'nested', name:'子项目', roots:['C:\\Work\\App\\src']},
    {id:'empty', name:'空项目', roots:['C:\\Empty']},
  ], [
    {id:'native', projectId:'active', cwd:'C:\\Other'},
    {id:'native', projectId:'active', cwd:'C:\\Other'},
    {id:'legacy-member', cwd:'c:/WORK/app/src/subdir'},
    {id:'removed-at-reused-root', projectId:'archived', cwd:'C:\\Work\\App'},
    {id:'no-longer-registered', cwd:'C:\\Archived'},
    {id:'similar-prefix', cwd:'C:\\Work\\Application'},
    {id:'old-proxy-cache', projectId:'removed', cwd:'C:\\Work\\App\\src', standalone:true},
    {id:'direct', cwd:'C:\\Work\\App', standalone:true},
  ]);
  const items = await loadWorkspace(source);
  const members = Object.fromEntries(items.map(p => [p.key, p.threads.map(t=>t.id)]));
  assert.deepEqual(members, {
    'project:active':['native'], 'project:nested':['legacy-member'], 'project:empty':[], standalone:['direct'],
  });
  assert.ok(items.filter(p=>p.key.startsWith('project:')).every(p=>p.canCreateThread));
  assert.equal(items.find(p=>p.key==='standalone').canCreateThread,false);
  const summary = await overview(source);
  assert.equal(summary.projectCount,3);
  assert.deepEqual(summary.projects.map(p=>p.id).sort(),Object.keys(members).sort());
});

test('refreshing a WSL catalogue drops former aliases and orphaned cached threads even if the catalogue is now empty', async () => {
  const aliases = [{id:'desktop-wsl-root:/work',name:'已登记的 WSL 项目',roots:['/work']}];
  const source = client(aliases,[
    {id:'old-linux-thread',cwd:'/work/sub'},
    {id:'cached-empty-thread',projectId:aliases[0].id,cwd:'/work'},
  ]);
  const [registered] = await loadWorkspace(source);
  assert.equal(registered.canCreateThread,true);
  assert.equal(registered.threads.length,2);
  aliases.length=0;
  assert.deepEqual(await loadWorkspace(source),[]);
  assert.deepEqual(await overview(source),{connected:true,projects:[],projectCount:0});
});

test('a host without a catalogue collects unverified conversations in one historical group', async () => {
  const source = client([],[
    {id:'b',cwd:'/work/repo',updatedAt:1},
    {id:'a',cwd:'/old/archived-project',updatedAt:2},
    {id:'direct',standalone:true},
  ],false);
  const groups = await loadWorkspace(source);
  assert.deepEqual(groups.map(p=>p.key),['history','standalone']);
  assert.equal(groups[0].name,'历史对话');
  assert.deepEqual(groups[0].roots,[]);
  assert.deepEqual(groups[0].threads.map(t=>t.id),['a','b']);
  assert.ok(groups.every(p=>!p.canCreateThread));
  assert.equal((await overview(source)).projectCount,0);
});
