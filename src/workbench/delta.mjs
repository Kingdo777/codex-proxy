// Both peers operate on JSON snapshots. Null is "unchanged", [value] is a
// literal replacement. Short scalars can be written directly. The remaining
// patch forms depend on the type at the referenced position in the old tree.
const invalid = () => { throw new TypeError('Invalid workbench delta'); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const index = (n,length) => Number.isInteger(n) && n >= 0 && n < length;

function literal(value) {
  return value === null || typeof value === 'object' || (typeof value === 'string' && value.startsWith('+'))
    ? [value] : value;
}

function splitPair(text,at) {
  return at > 0 && at < text.length && text.charCodeAt(at-1) >= 0xd800 && text.charCodeAt(at-1) <= 0xdbff
    && text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff;
}

// A live transcript can drop old leading text while appending new output,
// or revise several passages in one poll. Find unchanged islands between the
// common ends using bounded anchors. A match is always checked in full.
function textIslands(old,next,head,tail) {
  const end = old.length-tail, limit = next.length-tail, width = 24;
  if (Math.min(end,limit)-head < 2*width) return null;
  const positions = new Map(), stride = Math.max(width,Math.ceil((end-head)/32768));
  const key = (s,i) => Math.imul((s.charCodeAt(i)<<16)|s.charCodeAt(i+7),31)
    ^ (s.charCodeAt(i+15)<<16) ^ s.charCodeAt(i+23);
  for (let i=end-width;i>=head;i-=stride) {
    const token = key(old,i);
    if (!positions.has(token)) positions.set(token,[]);
    positions.get(token).push(i);
  }
  let previous = head, cursor = head;
  const parts = [-1];
  if (head) parts.push([0,head]);
  for (let j=head;j+width<=limit;j++) {
    const candidates = positions.get(key(next,j));
    if (!candidates) continue;
    while (candidates.length && candidates.at(-1) < previous) candidates.pop();
    if (!candidates.length) continue;
    const needle = next.slice(j,j+width);
    if (!old.startsWith(needle,candidates.at(-1))) continue;
    // A repeated passage may start before the first sampled position.
    // The search never revisits consumed input.
    const anchor = old.indexOf(needle,previous);
    let from = anchor, start = j, to = anchor+width, stop = j+width;
    while (from>previous && start>cursor && old.charCodeAt(from-1) === next.charCodeAt(start-1)) {from--;start--;}
    while (to<end && stop<limit && old.charCodeAt(to) === next.charCodeAt(stop)) {to++;stop++;}
    if (splitPair(old,from) || splitPair(next,start)) {from++;start++;}
    if (splitPair(old,to) || splitPair(next,stop)) {to--;stop--;}
    if (start>cursor) parts.push(next.slice(cursor,start));
    parts.push([from,to-from]);
    previous = to;
    cursor = stop;
    j = stop-1;
  }
  if (previous === head) return null;
  if (cursor<limit) parts.push(next.slice(cursor,limit));
  if (tail) parts.push([end,tail]);
  return parts;
}

function diffText(old,next) {
  if (old && next.startsWith(old) && !splitPair(next,old.length)) return '+' + next.slice(old.length);
  const size = Math.min(old.length,next.length);
  let head = 0, tail = 0;
  while (head < size && old.charCodeAt(head) === next.charCodeAt(head)) head++;
  if (splitPair(old,head) || splitPair(next,head)) head--;
  while (head+tail < size && old.charCodeAt(old.length-1-tail) === next.charCodeAt(next.length-1-tail)) tail++;
  if (splitPair(old,old.length-tail) || splitPair(next,next.length-tail)) tail--;
  const islands = textIslands(old,next,head,tail);
  if (islands) return islands;
  if (tail) return [head,next.slice(head,-tail),tail];
  return head ? [head,next.slice(head)] : literal(next);
}

// IDs in recent conversations can be identical on two different hosts.
// Projects, turns, models and skills are scoped by their surrounding array.
function identity(item) {
  if (!object(item)) return null;
  const id = item.id ?? item.threadId;
  if (id != null) return JSON.stringify([item.connectionId ?? item.hostId,item.projectId,id]);
  return typeof item.path === 'string' ? 'path:'+item.path : null;
}

function matchRows(old,next) {
  const positions = new Map();
  const key = item => identity(item) ?? '=' + JSON.stringify(item);
  for (let i=old.length-1;i>=0;i--) {
    const id = key(old[i]);
    if (!positions.has(id)) positions.set(id,[]);
    positions.get(id).push(i);
  }
  const used = new Uint8Array(old.length);
  const sources = next.map(item => {
    const i = positions.get(key(item))?.pop();
    if (i !== undefined) used[i] = 1;
    return i;
  });
  // Pair edits to unkeyed rows after claiming unchanged/moved rows.
  for (let i=0;i<Math.min(old.length,next.length);i++) {
    if (sources[i] === undefined && !used[i] && identity(old[i]) === null && identity(next[i]) === null) sources[i] = i;
  }
  return sources;
}

// Most polls only need [oldIndex, patch, ...]. With insertions, removals or
// moves, prefix this with -1 and the desired order. Each order entry is an
// old index, [start,count] for a run or [literal] for a new item.
function diffRows(old,next,depth) {
  if (!old.length || !next.length) return old.length === next.length ? null : [next];
  const sources = matchRows(old,next);
  if (sources.every(from=>from === undefined)) return [next];
  const changes = [];
  for (let i=0;i<sources.length;i++) {
    const from = sources[i];
    if (from === undefined) continue;
    const patch = diff(old[from],next[i],depth+1);
    if (patch !== null) changes.push(from,patch);
  }
  if (old.length === next.length && sources.every((from,i)=>from === i)) return changes.length ? changes : null;
  const order = [];
  for (let i=0;i<sources.length;) {
    const from = sources[i];
    if (from === undefined) { order.push([next[i++]]); continue; }
    let count = 1;
    while (sources[i+count] === from+count) count++;
    if (count >= 3) order.push([from,count]);
    else for (let j=0;j<count;j++) order.push(from+j);
    i += count;
  }
  return [-1,order,...changes];
}

function diff(old,next,depth) {
  if (depth > 128) invalid();
  if (old === next) return null;
  if (typeof old === 'string' && typeof next === 'string') return diffText(old,next);
  if (Array.isArray(old) && Array.isArray(next)) return diffRows(old,next,depth);
  if (!object(old) || !object(next)) return literal(next);
  // Stable field positions avoid repeatedly transmitting field names.
  const changes = [];
  const keys = Object.keys(old).sort();
  for (let i=0;i<keys.length;i++) {
    const name = keys[i];
    if (!Object.hasOwn(next,name)) changes.push(i,null);
    else {
      const patch = diff(old[name],next[name],depth+1);
      if (patch !== null) changes.push(i,patch);
    }
  }
  for (const name of Object.keys(next)) if (!Object.hasOwn(old,name)) changes.push(name,next[name]);
  return changes.length ? changes : null;
}

export function diffValue(previous,next) {
  return diff(previous,next,0);
}

function editText(old,patch) {
  if (patch[0] === -1) {
    let cursor = 0, result = '';
    for (let i=1;i<patch.length;i++) {
      const part = patch[i];
      if (typeof part === 'string') {result += part;continue;}
      if (!Array.isArray(part) || part.length !== 2) invalid();
      const [from,length] = part;
      if (!index(from,old.length) || from<cursor || !Number.isInteger(length) || length < 1 || length > old.length-from) invalid();
      cursor = from+length;
      result += old.slice(from,cursor);
    }
    return result;
  }
  const [head,middle,tail=0] = patch;
  if (patch.length > 3 || typeof middle !== 'string' || !index(head,old.length+1)
    || !index(tail,old.length-head+1)) invalid();
  return old.slice(0,head) + middle + old.slice(old.length-tail);
}

function editObject(old,patch,depth) {
  if (patch.length%2) invalid();
  const keys = Object.keys(old).sort();
  const result = {...old}, changed = new Set();
  for (let i=0;i<patch.length;i+=2) {
    const field = patch[i], value = patch[i+1];
    if (changed.has(field)) invalid();
    changed.add(field);
    if (typeof field === 'string') {
      if (Object.hasOwn(old,field)) invalid();
      // JSON permits keys such as "__proto__". They must stay data.
      Object.defineProperty(result,field,{value,writable:true,enumerable:true,configurable:true});
    } else {
      if (!index(field,keys.length)) invalid();
      const name = keys[field];
      if (value === null) delete result[name];
      else result[name] = apply(old[name],value,depth+1);
    }
  }
  return result;
}

function editRows(old,patch,depth) {
  if (patch.length%2) invalid();
  const reordered = patch[0] === -1;
  const edited = new Map();
  for (let i=reordered ? 2 : 0;i<patch.length;i+=2) {
    const from = patch[i];
    if (!index(from,old.length) || edited.has(from)) invalid();
    edited.set(from,apply(old[from],patch[i+1],depth+1));
  }
  if (!reordered) {
    const result = old.slice();
    for (const [i,value] of edited) result[i] = value;
    return result;
  }
  const order = patch[1];
  if (!Array.isArray(order)) invalid();
  // Consume each original row at most once. Even a malicious compact range
  // cannot multiply a large cached transcript or replay edits on new data.
  const used = new Uint8Array(old.length), result = [];
  for (const item of order) {
    if (Array.isArray(item) && item.length === 1) {result.push(item[0]);continue;}
    if (Array.isArray(item) && item.length !== 2) invalid();
    const [from,count] = Array.isArray(item) ? item : [item,1];
    if (!index(from,old.length) || !Number.isInteger(count) || count < 1 || count > old.length-from) invalid();
    for (let i=from;i<from+count;i++) {
      if (used[i]) invalid();
      used[i] = 1;
      result.push(edited.has(i) ? edited.get(i) : old[i]);
    }
  }
  return result;
}

function apply(old,patch,depth) {
  if (depth > 128) invalid();
  if (patch === null) return old;
  if (typeof patch === 'boolean' || Number.isFinite(patch)) return patch;
  if (typeof patch === 'string') {
    if (!patch.startsWith('+')) return patch;
    if (typeof old !== 'string') invalid();
    return old + patch.slice(1);
  }
  if (!Array.isArray(patch) || !patch.length) invalid();
  if (patch.length === 1) return patch[0];
  if (typeof old === 'string') return editText(old,patch);
  if (Array.isArray(old)) return editRows(old,patch,depth);
  if (object(old)) return editObject(old,patch,depth);
  invalid();
}

// Inputs are decoded JSON. Callers treat snapshots as immutable, so unchanged
// branches can be shared without cloning a whole conversation on every token.
export function applyDelta(previous,patch) {
  return apply(previous,patch,0);
}
