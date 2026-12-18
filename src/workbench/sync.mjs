import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';
import { applyDelta, diffValue } from './delta.mjs';
import { validateWorkbenchArgs } from './contract.mjs';

// Explicit allowlist. In particular, "read" is a receipt, not a query.
export const snapshotQueries = new Set(['projects','recent','threads','content','models','context','skills']);
const maxSnapshot = 16 * 1024 * 1024;
const fields = (value,allowed) => Object.keys(value).every(key=>allowed.includes(key));
const validHash = hash => typeof hash==='string' && /^[a-zA-Z0-9_-]{16}$/.test(hash);
const hash = text => createHash('sha256').update(text).digest('base64url').slice(0,16);
const invalid = () => { throw Object.assign(new Error('工作台快照请求无效。'),{status:400}); };
const outOfSync = () => Object.assign(new Error('工作台快照校验失败，已保留上次数据。请稍后刷新。'),
  {status:502,code:'transport_unavailable'});

// Stable object keys, preserved array order. Store the serialized snapshot so
// a caller mutating a result (or the simulator reusing it) can't change a base.
function canonical(value) {
  return JSON.stringify(value,(_,item)=>item && typeof item==='object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]])) : item);
}

function queryKey(operation,args) {
  const {refresh,...identity}=args;
  return canonical([operation,identity]);
}

function snapshot(key,value) {
  const json=canonical(value), size=Buffer.byteLength(json);
  if (size>maxSnapshot) throw Object.assign(new Error('单页工作台数据过大，无法安全同步。'),{status:413});
  return {json,size,h:hash(key+'\n'+json)};
}

// In-memory only. Peers retain several revisions of each page so a dropped
// response doesn't advance the other end's baseline or force a replay.
class Cache {
  entries=new Map();
  bytes=0;
  get(key) {
    const item=this.entries.get(key);
    if (item) { this.entries.delete(key);this.entries.set(key,item); }
    return item;
  }
  remove(key) {
    const item=this.entries.get(key);
    if (item) {this.bytes-=item.cost;this.entries.delete(key);}
  }
  put(key,item,group) {
    this.remove(key);
    if (group) {
      const same=[];
      for (const [id,row] of this.entries) if (row.group===group) same.push(id);
      if (same.length>=4) this.remove(same[0]);
    }
    const cost=item.size+Buffer.byteLength(key)+Buffer.byteLength(group || '');
    this.entries.set(key,{...item,cost,group});
    this.bytes+=cost;
    while (this.entries.size>256 || this.bytes>64*1024*1024) this.remove(this.entries.keys().next().value);
  }
  clear() {this.entries.clear();this.bytes=0;}
}

// Compress only the new payload, never use old text as a compression
// dictionary. Base64 expansion must still be smaller on a text-only link.
function encode(h,kind,value) {
  const json=JSON.stringify(value);
  if (json.length>=384 && json.length<=maxSnapshot && Buffer.byteLength(json)<=maxSnapshot) {
    const z=brotliCompressSync(json,{params:{[constants.BROTLI_PARAM_QUALITY]:3}}).toString('base64url');
    if (z.length+10<json.length) return {h,[kind]:z,z:1};
  }
  return {h,[kind]:value};
}

function decode(frame,kind) {
  if (!fields(frame,['id','h',kind,'z'])) throw outOfSync();
  if (!Object.hasOwn(frame,'z')) return frame[kind];
  const text=frame[kind];
  if (frame.z!==1 || typeof text!=='string' || text.length>maxSnapshot || !/^[\w-]+$/.test(text)) throw outOfSync();
  const json=brotliDecompressSync(Buffer.from(text,'base64url'),{maxOutputLength:maxSnapshot});
  return JSON.parse(json.toString('utf8'));
}

// Only on a cache miss, let the sender reconstruct a complete current page
// by referencing intact turns in the receiver's last verified page.
function turnHashes(value) {
  if (!Array.isArray(value?.turns) || value.turns.length>64) return;
  return value.turns.map(turn=>hash(canonical(turn)));
}

// A daemon restart in the middle of a long streamed answer need not replay
// the already displayed prefix, even if the turn has just completed.
function prefixHash(turn,length) {
  return hash(canonical([turn.id,turn.userText,turn.assistantText.slice(0,length)]));
}
function recoveryHints(base) {
  const value=JSON.parse(base.json), t=turnHashes(value);
  if (!t?.length) return {};
  const last=value.turns.at(-1);
  if (typeof last?.assistantText!=='string' || last.assistantText.length<256) return {t};
  const length=last.assistantText.length;
  return {t,s:[length,prefixHash(last,length)]};
}
function reuseTurns(value,known,stream) {
  const hashes=turnHashes(value);
  if (!hashes) return value;
  const indexes=new Map(known.map((h,i)=>[h,i]));
  const turns=value.turns.map((turn,i)=>{
    const index=indexes.get(hashes[i]);
    if (index!==undefined) {
      indexes.delete(hashes[i]);
      return index;
    }
    if (stream && typeof turn?.assistantText==='string' && turn.assistantText.length>=stream[0] &&
        prefixHash(turn,stream[0])===stream[1]) {
      const {userText,assistantText,...rest}=turn;
      const tail=assistantText.slice(stream[0]);
      stream=null;
      return [rest,tail];
    }
    return turn;
  });
  return {...value,turns};
}
function restoreTurns(value,previous) {
  if (!Array.isArray(value?.turns)) throw outOfSync();
  const used=new Set();
  const turns=value.turns.map(turn=>{
    if (Array.isArray(turn)) {
      const last=previous.turns.at(-1), index=previous.turns.length-1;
      if (used.has(index) || turn.length!==2 || turn[0]?.id!==last?.id ||
          typeof turn[1]!=='string' || typeof last?.assistantText!=='string') throw outOfSync();
      used.add(index);
      return {...turn[0],userText:last.userText,assistantText:last.assistantText+turn[1]};
    }
    if (typeof turn!=='number') return turn;
    if (!Number.isSafeInteger(turn) || turn<0 || turn>=previous.turns.length || used.has(turn)) throw outOfSync();
    used.add(turn);
    return previous.turns[turn];
  });
  return {...value,turns};
}

export function createSnapshotPeer() {
  const cache=new Cache();
  return async (scope,operation,data,execute)=>{
    if (!snapshotQueries.has(operation)) invalid();
    const namespace=hash(scope)+':'+operation+':';
    let base,args;
    if (Object.hasOwn(data,'b')) {
      if (!fields(data,['id','b','r']) || !validHash(data.b) ||
          (data.r!==undefined && data.r!==1 && data.r!==0)) invalid();
      base=cache.get(namespace+data.b);
      if (!base) return {m:1};
      args={...base.args,...(data.r!==undefined && {refresh:Boolean(data.r)})};
    } else {
      if (data.v!==1 || !fields(data,['id','v','a','p','t','s']) ||
          (data.p!==undefined && !validHash(data.p)) ||
          (data.t!==undefined && (operation!=='content' || !Array.isArray(data.t) ||
            data.t.length>64 || !data.t.every(validHash))) ||
          (data.s!==undefined && (!data.t?.length || !Array.isArray(data.s) || data.s.length!==2 ||
            !Number.isSafeInteger(data.s[0]) || data.s[0]<1 || !validHash(data.s[1])))) invalid();
      args=data.a;
    }
    validateWorkbenchArgs(operation,args);
    const key=queryKey(operation,args);
    const {refresh,...identity}=args;
    const next=snapshot(key,await execute(args));
    const {h}=next;
    if (h===base?.h) return {h};
    cache.put(namespace+h,{...next,args:identity},namespace+key);
    if (h===data.p) return {h};
    const value=JSON.parse(next.json);
    if (base) return encode(h,'d',diffValue(JSON.parse(base.json),value));
    if (data.t && Array.isArray(value?.turns)) return encode(h,'k',reuseTurns(value,data.t,data.s));
    return encode(h,'f',value);
  };
}

function verify(key,base,frame,repair) {
  if (!validHash(frame.h)) throw outOfSync();
  if (fields(frame,['id','h']) && base?.h===frame.h) return base;
  let value;
  if (base && !repair && Object.hasOwn(frame,'d')) {
    value=applyDelta(JSON.parse(base.json),decode(frame,'d'));
  } else if (base && repair && Object.hasOwn(frame,'k')) {
    value=restoreTurns(decode(frame,'k'),JSON.parse(base.json));
  } else if ((!base || repair) && Object.hasOwn(frame,'f')) {
    value=decode(frame,'f');
  } else throw outOfSync();
  const next=snapshot(key,value);
  if (next.h!==frame.h) throw outOfSync();
  return next;
}

export function createSnapshotClient() {
  const cache=new Cache(), fetching=new Map();
  let serial=0;

  // A fork can reuse verified turns, never its parent's revision, metadata
  // or read receipts. The peer still reads the child and proves its content.
  function forkKey({connectionId,projectId,threadId}) {
    return queryKey('forkSource',{connectionId,projectId,threadId});
  }
  function inheritedPage(args) {
    const link=cache.get(forkKey(args));
    if (!link) return;
    const parent=cache.get(queryKey('content',{...args,threadId:link.source}));
    if (parent?.h) return {json:parent.json};
  }

  // When a new turn pushes an old one off the live page, that turn is now
  // on a different cursor. Seed just that cursor with verified rows so even
  // reopening the conversation and paging back needn't replay those texts.
  function seedHistory(args,base,next) {
    const current=JSON.parse(next.json);
    const head=current.turns?.[0]?.id;
    if (!head || !current.hasMore) return;
    const previous=JSON.parse(base.json).turns;
    if (!Array.isArray(previous) || !previous.length || previous[0].id===head) return;
    const cursor=id=>queryKey('content',{...args,beforeTurnId:id});
    const key=cursor(head);
    if (cache.get(key)?.h) return;
    const predecessor=cursor(previous[0].id);
    const older=cache.get(predecessor);
    const rows=older ? JSON.parse(older.json).turns ?? [] : [];
    const visible=new Set(current.turns.map(t=>t.id));
    const turns=[...rows,...previous].filter(t=>!visible.has(t.id)).slice(-Math.min(20,previous.length));
    if (!turns.length) return;
    const json=JSON.stringify({turns}), size=Buffer.byteLength(json);
    if (size<=maxSnapshot) cache.put(key,{json,size,predecessor});
  }

  async function fetchPage(operation,args,key,send) {
    const order=++serial, base=cache.get(key) ?? (operation==='content' ? inheritedPage(args) : undefined);
    const first={v:1,a:args};
    const seed=Boolean(base && !base.h);
    if (seed) first.t=turnHashes(JSON.parse(base.json));
    const ref=base?.h && {b:base.h,...(args.refresh!==undefined && {r:Number(args.refresh)})};
    let frame=await send(ref || first);
    let next;
    try { next=verify(key,base,frame,seed); }
    catch {
      // One bounded recovery, never an unbounded loop, and never for a
      // transport failure, validation error from Codex, receipt or write.
      const hints=base && operation==='content' ? recoveryHints(base) : {};
      frame=await send({...first,...(base?.h && {p:base.h}),...hints});
      try { next=verify(key,base,frame,true); } catch { throw outOfSync(); }
    }
    if ((cache.get(key)?.order ?? -1)<order) {
      if (operation==='content' && base && next.h!==base.h) {
        const previous=seed ? base.predecessor && cache.get(base.predecessor) : base;
        if (previous) seedHistory(args,previous,next);
      }
      cache.put(key,{...next,order});
    }
    return next;
  }
  return {
    async query(operation,args,send,onRevision) {
      const key=queryKey(operation,args);
      const request=key+':'+String(args.refresh);
      let task=fetching.get(request);
      if (!task) {
        task=fetchPage(operation,args,key,send).finally(()=>{
          if (fetching.get(request)===task) fetching.delete(request);
        });
        fetching.set(request,task);
      }
      const {json,h}=await task;
      if (h && onRevision?.(h)===true) return;
      return JSON.parse(json);
    },
    rememberFork(args,childId) {
      if (typeof childId==='string' && childId && childId!==args.threadId) {
        cache.put(forkKey({...args,threadId:childId}),{source:args.threadId,size:Buffer.byteLength(args.threadId)});
      }
    },
    afterWrite() {fetching.clear();},
    clear() {cache.clear();fetching.clear();},
  };
}
