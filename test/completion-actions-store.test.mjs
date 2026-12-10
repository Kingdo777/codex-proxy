import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completionEventKey, Store, SIMULATOR_ACCOUNT } from '../src/store.mjs';
import { formatCompletionDigest } from '../src/completion-menu.mjs';

const config = {url:'https://office.invalid',appId:'fixture',token:'test'};
const ordinary = '正文\n\n---\n\n**快捷指令 · 主菜单**\n\n`1` 最近对话';

function fixture(t, simulator = false) {
  const dir = mkdtempSync(join(tmpdir(),'codex-completion-actions-'));
  let store = new Store(dir);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  store.saveSettings(config);
  const account = simulator ? SIMULATOR_ACCOUNT : store.activeOfficeAccount();
  const sessionId = 'room';
  store.setCompletionEnabled(account,sessionId,true,100);
  const target = store.completionTargets().find(row=>row.account===account);
  const event = n=>({connectionId:'ssh:lab',threadId:'t'+n,turnId:'result',completedAt:100+n});
  return {
    get store() {return store;}, account,sessionId, target,event,
    reopen() {store.close();store = new Store(dir);},
    notice(n) {
      const e = event(n);
      return store.enqueueCompletionDigest(target,[{connectionId:e.connectionId,threadId:e.threadId,title:'任务 '+n,
        host:'lab',projectName:'Demo',projectKey:'project:p',revision:3,events:[e]}],new Set([completionEventKey(e)]),()=>'提醒 '+n,'mobile');
    },
    active:()=>store.activeCompletion(account,sessionId),
    send:(text,id)=>store.enqueue(account,sessionId,text,id),
    job:()=>store.pending(account,1)[0],
    out:()=>store.dueReplies(account,1)[0],
    transcript:()=>store.simulatorMessages(sessionId).messages.map(m=>m.text),
  };
}

test('office actions activate after the last accepted part and bind each incoming choice to the card visible then', t=>{
  const f = fixture(t);
  assert.equal(f.notice(1),true);
  assert.equal(f.notice(2),true);
  assert.equal(f.active(),null);
  const pending = f.out();
  f.store.replaceParts(pending.id,['part one','part two']);
  f.store.delivered(f.out());
  assert.equal(f.active(),null);
  assert.equal(f.send('older menu input'),true);
  f.reopen();
  assert.equal(f.out().text,'part two');
  assert.equal(f.active(),null);
  f.store.delivered(f.out());
  const card = f.active();
  assert.deepEqual(card.items,[{connectionId:'ssh:lab',threadId:'t1',title:'任务 1',host:'lab',projectName:'Demo',projectKey:'project:p',revision:3}]);
  assert.equal(card.scene,'mobile');
  assert.equal(f.store.completionForJob(f.job()),null);
  f.store.finishJob(f.job(),undefined,[]);
  f.send('2');
  f.send('2');
  const first = f.job();
  assert.equal(f.store.completionForJob(first).id,card.id);
  assert.equal(f.store.finishJob(first,{screen:'previous'},['回到菜单'],card.id),true);
  assert.equal(f.active(),null);
  assert.equal(f.out().text,'提醒 2','every notice enters the ordinary outbox immediately and in order');
  f.store.delivered(f.out());
  assert.equal(f.out().text,'回到菜单');
  f.store.delivered(f.out());
  f.reopen();
  const duplicate = f.job();
  assert.equal(duplicate.completionActionId,card.id);
  assert.equal(f.store.completionForJob(duplicate),null);
  assert.equal(f.store.finishJob(duplicate,{screen:'incorrect'},['incorrect'],card.id),false);
  assert.equal(f.store.finishJob(duplicate,undefined,[],f.active().id),false);
  assert.equal(f.store.session(f.account,f.sessionId).screen,'previous');
  assert.equal(f.store.finishJob(duplicate,undefined,['过期']),true);
  assert.equal(f.active().items[0].threadId,'t2');
  assert.equal(f.notice(1),false);
  assert.equal(f.notice(2),false);
});

test('simulator appends a card and activates it together; stale button IDs never enqueue a user message', t=>{
  const f = fixture(t,true);
  assert.equal(f.notice(1),true);
  const obsolete = f.active();
  assert.deepEqual(f.transcript(),['提醒 1']);
  assert.equal(f.notice(2),true);
  const current = f.active();
  assert.equal(current.items[0].threadId,'t2');
  assert.equal(f.send('2',obsolete.id),false);
  assert.deepEqual(f.transcript(),['提醒 1','提醒 2']);
  f.store.markCompletionSeen(f.account,f.sessionId,f.event(2));
  assert.equal(f.active().id,current.id,'another read surface cannot repurpose the numbers already on screen');
  f.store.addReply(f.target,ordinary,'mobile');
  f.store.addReply(f.target,'执行进展\n\n---\n\n结果仍在生成。\n\n---\n\n`?` 查看快捷指令','mobile');
  f.store.addReply(f.target,'执行完毕。\n\n---\n\n**可输入 · 对话交互**\n\n| 输入 | 操作 |','pc');
  assert.deepEqual(f.transcript().slice(-3),['正文','执行进展\n\n---\n\n结果仍在生成。','执行完毕。']);
  assert.equal(f.active().id,current.id);
  assert.equal(f.send('1',current.id),true);
  const job = f.job();
  // A reply-storage error rolls the selection and navigation back together.
  f.store.db.exec("CREATE TRIGGER fail_reply BEFORE INSERT ON simulator_messages WHEN new.text='failure' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(()=>f.store.finishJob(job,{screen:'opened'},['failure'],current.id),/fixture failure/);
  assert.equal(f.active().id,current.id);
  assert.equal(f.store.session(f.account,f.sessionId),null);
  assert.equal(f.store.finishJob(job,{screen:'opened'},[ordinary],current.id),true);
  assert.equal(f.transcript().at(-1),ordinary);
  assert.equal(f.active(),null);
  f.store.addReply(f.target,'后台结束','mobile');
  assert.equal(f.active(),null);
  assert.equal(f.send('1',current.id),false);
  assert.equal(f.transcript().at(-1),'后台结束');
});

test('an ordinary prompt can atomically dismiss its bound action before background generation', t=>{
  const f = fixture(t,true);
  f.notice(1);
  const first = f.active();
  f.send('继续做任务',first.id);
  const job = f.job();
  f.store.startJob(job.id);
  assert.equal(f.store.awaitTurn(job,{screen:'wrong'},first.id+1),false);
  assert.equal(f.active().id,first.id);
  assert.equal(f.store.session(f.account,f.sessionId),null);
  assert.equal(f.store.awaitTurn(job,{screen:'talk'},first.id),true);
  assert.equal(f.active(),null);
  f.notice(2);
  f.store.finishJob(job,undefined,['上次任务的最终回复']);
  assert.equal(f.store.session(f.account,f.sessionId).screen,'talk');
  assert.equal(f.active().items[0].threadId,'t2');
});

test('withdrawn or permanently rejected outgoing reminders cannot take the numeric menu, including late HTTP callbacks', t=>{
  const f = fixture(t);
  f.notice(1); f.notice(2); f.notice(3);
  const obsolete = f.out();
  f.store.retry(obsolete);
  assert.equal(f.active(),null);
  f.store.markCompletionSeen(f.account,f.sessionId,f.event(1));
  f.store.delivered(obsolete);
  assert.equal(f.active(),null);
  const rejected = f.out();
  assert.equal(rejected.text,'提醒 2');
  f.store.rejectReply(rejected);
  assert.equal(f.active(),null);
  assert.equal(f.out().text,'提醒 3');
  f.store.delivered(f.out());
  assert.equal(f.active().items[0].threadId,'t3');
  f.store.setCompletionEnabled(f.account,f.sessionId,false);
  assert.equal(f.active(),null);
  assert.equal(f.notice(4),false);
  f.store.setCompletionEnabled(f.account,f.sessionId,true,100);
  const renewed = f.store.completionTargets()[0];
  const e = f.event(5);
  assert.equal(f.store.enqueueCompletionDigest(renewed,[{connectionId:e.connectionId,threadId:e.threadId,title:'cutover',events:[e]}],
    new Set([completionEventKey(e)]),formatCompletionDigest,'pc'),true);
  const oldAccountMessage = f.out();
  f.store.saveSettings({...config,appId:'new'});
  f.store.delivered(oldAccountMessage);
  assert.equal(f.active(),null);
  assert.equal(f.store.activeCompletion(f.store.activeOfficeAccount(),f.sessionId),null);
});

test('a legacy queued reminder without action metadata never reserves a menu choice after upgrade', t=>{
  const f = fixture(t);
  f.store.enqueueCompletion(f.target,f.event(1),'旧提醒','pc');
  f.reopen();
  f.store.delivered(f.out());
  assert.equal(f.active(),null);
  assert.equal(f.send('1'),true);
  assert.equal(f.job().completionActionId,null);
});

test('the last complete office card stays actionable through partial delivery, rejection and cancellation of later cards', t=>{
  const f = fixture(t);
  f.notice(1); f.notice(2); f.notice(3); f.notice(4);
  f.store.delivered(f.out());
  const first = f.active();
  f.store.markCompletionSeen(f.account,f.sessionId,f.event(1));
  assert.equal(f.active().id,first.id);
  f.store.replaceParts(f.out().id,['second part A','second part B']);
  f.store.delivered(f.out());
  f.reopen();
  assert.equal(f.active().id,first.id);
  f.store.rejectReply(f.out());
  assert.equal(f.out().text,'提醒 3');
  assert.equal(f.active().id,first.id);
  const canceled = f.out();
  f.store.markCompletionSeen(f.account,f.sessionId,f.event(3));
  f.store.delivered(canceled);
  assert.equal(f.out().text,'提醒 4');
  assert.equal(f.active().id,first.id);
  f.send('2',first.id);
  f.store.delivered(f.out());
  assert.equal(f.active().items[0].threadId,'t4');
  assert.equal(f.store.completionForJob(f.job()),null);
  assert.equal(f.store.finishJob(f.job(),undefined,['wrong'],first.id),false);
});

function digest(f, events, fresh) {
  const items = events.map(e=>({connectionId:e.connectionId,threadId:e.threadId,title:e.threadId,
    host:e.connectionId,projectName:'demo',events:[e]}));
  return f.store.enqueueCompletionDigest(f.target,items,new Set(fresh.map(completionEventKey)),formatCompletionDigest,'mobile');
}

test('a full office answer suppresses a queued reminder only after its final part is accepted, without marking the turn read', t=>{
  const f = fixture(t);
  const turn = f.event(1), next = f.event(2);
  f.store.addReply(f.target,'final answer','pc',null,null,turn);
  assert.equal(f.notice(1),true);
  const reply = f.out();
  f.store.replaceParts(reply.id,['part one','part two']);
  f.store.delivered(f.out());
  f.reopen();
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM outbox WHERE completionId IS NOT NULL').get().n,1);
  assert.equal(f.out().text,'part two');
  f.store.delivered(f.out());
  assert.equal(f.out(),undefined);
  f.reopen();
  assert.equal(f.store.hasFreshCompletion(f.target,[turn]),false);
  assert.equal(digest(f,[turn],[turn]),false);
  assert.equal(digest(f,[turn,next],[next]),true);
  assert.match(f.out().text,/`1` t1[\s\S]*`2` t2/);
});

test('one new turn triggers one complete recipient-specific inventory, including previously announced unread chats after ignore and restart', t=>{
  const f = fixture(t,true);
  const nativeOld = {...f.event(0),completedAt:91,nativeUnread:true};
  const unknownOld = {...f.event(9),completedAt:98,nativeUnread:null};
  const legacy = f.event(1);
  const readInDesktop = {...f.event(7),nativeUnread:false};
  f.store.enqueueCompletion(f.target,legacy,'v17普通提醒','pc');
  const a = f.event(2);
  const anotherTurn = {...a,turnId:'another'};
  const b = {...f.event(3),connectionId:'local'};
  const inventory = [nativeOld,unknownOld,legacy,readInDesktop,a,anotherTurn,b];
  assert.equal(f.store.hasFreshCompletion(f.target,[legacy,nativeOld,readInDesktop]),false);
  assert.equal(digest(f,inventory,[legacy,nativeOld]),false);
  assert.equal(f.store.hasFreshCompletion(f.target,[a,b]),true);
  assert.equal(digest(f,inventory,[anotherTurn,a,b]),true);
  const card = f.active();
  assert.deepEqual(card.items.map(x=>x.title),['t0','t1','t2','t3']);
  assert.match(card.text,/`5` 忽略/);
  assert.equal(f.transcript().length,2);
  f.send('5',card.id);
  f.store.finishJob(f.job(),undefined,[],card.id);
  f.reopen();
  assert.equal(f.active(),null);
  assert.equal(f.store.hasFreshCompletion(f.target,inventory),false);
  assert.equal(digest(f,inventory,inventory),false);
  f.store.markCompletionSeen(f.account,f.sessionId,b);
  const next = f.event(4);
  assert.equal(digest(f,[...inventory,next],[next]),true);
  assert.deepEqual(f.active().items.map(x=>x.title),['t0','t1','t2','t4']);
});

test('pending digest removes newly read items before sending or cancels altogether if all original triggers are read', t=>{
  const f = fixture(t);
  const previous = f.event(1), a = f.event(2), b = f.event(3);
  f.store.enqueueCompletion(f.target,previous,'old notice','pc');
  f.store.delivered(f.out());
  assert.equal(digest(f,[previous,a,b],[a,b]),true);
  f.reopen();
  f.store.markCompletionSeen(f.account,f.sessionId,a);
  const reduced = f.out();
  assert.match(reduced.text,/`1` t1/);
  assert.match(reduced.text,/`2` t3/);
  assert.doesNotMatch(reduced.text,/t2/);
  f.store.markCompletionSeen(f.account,f.sessionId,b);
  assert.equal(f.out(),undefined);
  f.store.delivered(reduced);
  assert.equal(f.active(),null);
  assert.equal(f.store.hasFreshCompletion(f.target,[previous]),false);
});

test('a split or in-flight digest never renumbers earlier transmitted choices when only some items are read', t=>{
  const f = fixture(t);
  const a=f.event(1), b=f.event(2);
  digest(f,[a,b],[a,b]);
  const outgoing = f.out();
  assert.equal(f.store.beginNotice(outgoing),true);
  f.store.replaceParts(outgoing.id,['intro','choices']);
  f.store.delivered(f.out());
  f.store.markCompletionSeen(f.account,f.sessionId,a);
  f.reopen();
  assert.equal(f.out().text,'choices');
  f.store.delivered(f.out());
  assert.deepEqual(f.active().items.map(x=>x.title),['t1','t2']);
});
