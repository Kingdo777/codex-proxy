import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDelta, diffValue } from '../src/workbench/delta.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value));
function check(previous,next) {
  const before = JSON.stringify(previous);
  const encoded = JSON.stringify(diffValue(previous,next));
  const restored = applyDelta(previous,JSON.parse(encoded));
  assert.deepEqual(restored,next);
  assert.equal(JSON.stringify(previous),before);
  assert.equal(diffValue(restored,next),null);
  return encoded;
}

test('unchanged turns never reappear on append, completion or a sliding twenty-turn window', t => {
  const history = Array.from({length:20},(_,index)=>({
    id:'turn-'+index,status:'completed',userText:'private prompt '+index,
    assistantText:('private answer '+index+' 这是之前发过的正文\n').repeat(160),
  }));
  const old = {thread:{id:'thread-private',status:'active'},turns:history,hasMore:true};
  const active = history.at(-1);
  Object.assign(active,{status:'inProgress',liveTextPartial:true,progress:'执行中'});
  assert.equal(check(old,structuredClone(old)),'null');
  const next = structuredClone(old);
  next.turns.at(-1).assistantText += '新内容😄';
  const append = check(old,next);
  assert.ok(Buffer.byteLength(append)<40);
  assert.match(append,/新内容😄/);
  assert.doesNotMatch(append,/private|执行中|turn-|assistantText/);
  const done = structuredClone(next);
  const last = done.turns.at(-1);
  delete last.liveTextPartial;
  delete last.progress;
  last.completedAt = 1940000000;
  last.status = 'completed';
  done.thread.status = 'idle';
  assert.doesNotMatch(check(next,done),/private|执行中|新内容|turn-/);
  const more = structuredClone(done);
  more.turns.shift();
  more.turns.push({id:'turn-20',status:'inProgress',userText:'next',assistantText:''});
  more.thread.status = 'active';
  const window = check(done,more);
  assert.doesNotMatch(window,/private|新内容|turn-19|completed/);
  assert.match(window,/turn-20/);
  assert.ok(Buffer.byteLength(window)<140);
  t.diagnostic('JSON payload bytes (before framing) '+JSON.stringify({snapshot:bytes(next),
    append:Buffer.byteLength(append),window:Buffer.byteLength(window)}));
});

test('reordered hosts, nested project rows and duplicate thread IDs stay scoped to their source', () => {
  const hosts = [{id:'local',projects:[{id:'same',name:'local unchanged',threadCount:5}]},
    {id:'ssh',name:'old remote',projects:[{id:'other',name:'remove me'},{id:'same',name:'unchanged project'}]}];
  const changed = structuredClone(hosts).reverse();
  changed[0].name = 'new remote';
  changed[0].projects.shift();
  changed[0].projects.push({id:'new',name:'new project'});
  changed[1].projects[0].threadCount++;
  const patch = check({hosts},{hosts:changed});
  assert.doesNotMatch(patch,/unchanged|remove me|remote|threadCount|local|ssh/);
  const rows = Array.from({length:3000},(_,i)=>({
    connectionId:i%2?'remote':'local',projectId:'project-'+(i>>1),
    id:'same',title:'sensitive title '+i,status:'idle',
  }));
  const next = structuredClone(rows);
  next.unshift(next.pop());
  next[0].status = 'active';
  const reordered = check({threads:rows},{threads:next});
  assert.doesNotMatch(reordered,/project|remote|local|sensitive|same/);
  assert.ok(Buffer.byteLength(reordered)<65);
});

test('editing long streamed text sends only changed spans, including a sliding view and surrogate pairs', () => {
  const first = ('confidential🙌 part A\n').repeat(500);
  const second = ('机密👩🏽‍💻 part B\n').repeat(300);
  for (const [old,next] of [
    ['prefix '+first+'🙂'+second, 'prefix '+first+'🙃'+second],
    ['old header '+first+' old footer','new header '+first+' new footer'],
    ['old '+first+second, first+second+' new'],
    ['a'+first+'X'+second+'1', 'b'+first+'Y'+second+'2'],
    [first+second,first],
  ]) {
    const patch = check(old,next);
    assert.doesNotMatch(patch,/confidential|机密|\\ud[89a-f]/i);
    assert.ok(Buffer.byteLength(patch)<150);
  }
  check('😃hi🙉','😎hi🐒');
  check('abc\ud800','abc\ud800\udc00');
  check('🤖1','🤖1+');
});

test('JSON types, absent vs null, unusual names and literal marker strings survive successive patches', () => {
  const names = JSON.parse('{"__proto__":{"data":"old"},"constructor":true,"toString":null,"8":[-1]}');
  const values = [null,0,false,true,1,'plain','+prefix','++prefix','',{},[],[null],[1,[true]],names,
    JSON.parse('{"__proto__":{"data":"new"},"prototype":{"leak":true},"8":[null],"0":null}'),
    {constructor:{prototype:{leak:true}}},{a:1,b:2},{b:2,a:1}];
  for (const old of values) for (const next of values) check(old,next);
  assert.equal(Object.prototype.leak,undefined);
  assert.equal(check({a:1,b:'old'},{b:'old',a:1}),'null');
});

test('overlapping references, duplicate edits, invalid indexes and nested amplification are rejected', () => {
  const old = [{id:'secret',text:'x'.repeat(4000)},[1,2],null];
  for (const patch of [
    [],{},[-1,3],[-1,[0,0]],[-1,[[0,2],1]],[-1,[[0,2**32]]],[-1,[[1,-2]]],
    [-1,[0,1,2,3]],[-1,[[-1,1]]],[-1,[['1',1]]],[-1,[{}]],[0,true,0,false],[0,true,1],
    [1,[-1,[0,0]]],[0,[1,[4000,'x',4000]]],[0,[1,[-1,[0,4000],[0,4000]]]],
  ]) assert.throws(()=>applyDelta(old,patch),TypeError);
  const value = {a:'old'};
  for (const patch of [[0,'x',0,'y'],['b','x','b','y'],['a',{}],[1,0],[-1,0],[{},true],[0,[1,2]]]) {
    assert.throws(()=>applyDelta(value,patch),TypeError);
  }
  assert.deepEqual(value,{a:'old'});
  assert.equal(old[0].text.length,4000);
});

test('unkeyed, repeated and nested values survive mixes of edits, additions and removals', () => {
  let seed = 37;
  const random = n => (seed = (Math.imul(seed,1664525)+1013904223)>>>0) % n;
  const names = ['alpha','beta','id','prototype','__proto__','path','0'];
  const values = [null,false,true,'','🧪','+','zero',0,17];
  function value(depth) {
    const mode = depth ? random(4) : 0;
    if (mode===1) return Object.fromEntries(Array.from({length:random(5)},()=>[names[random(names.length)],value(depth-1)]));
    if (mode===2) return Array.from({length:random(6)},()=>value(depth-1));
    return values[random(values.length)];
  }
  for (let i=0;i<400;i++) {
    const old = Array.from({length:random(9)},()=>value(4));
    const next = structuredClone(old).reverse();
    next.splice(random(next.length+1),random(3),value(4));
    check(old,next);
  }
});
