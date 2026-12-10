const changed = () => new Error('待核验的完成记录已改变，下次扫描将重新确认。');
const answer = item => item?.type === 'agentMessage' && item.phase !== 'commentary' &&
  typeof item.text === 'string' && Boolean(item.text.trim());
const validItem = item => typeof item?.type === 'string' && (item.type !== 'agentMessage' || typeof item.text === 'string');
const key = event => JSON.stringify([event.threadId,event.turnId,event.completedAt]);

async function* pages(read, method, params, signal) {
  let cursor = null;
  const seen = new Set();
  do {
    signal?.throwIfAborted();
    const page = await read(method,{...params,cursor});
    signal?.throwIfAborted();
    if (!Array.isArray(page?.data)) throw changed();
    yield {page,cursor};
    cursor = page.nextCursor;
    if (cursor != null && (typeof cursor!=='string' || !cursor || seen.has(cursor))) throw changed();
    seen.add(cursor);
  } while (cursor);
}

async function nativeAnswer(read, event, signal) {
  let hasItems = false;
  for await (const {page} of pages(read,'thread/items/list',{
    threadId:event.threadId,turnId:event.turnId,sortDirection:'desc',limit:12,
    deferOutput:{commandExecution:true,mcpToolCall:true},
  },signal)) {
    if (page.data.some(row=>row?.turnId!==event.turnId || !validItem(row.item))) throw changed();
    if (page.data.length) hasItems = true;
    if (page.data.some(row=>answer(row.item))) return true;
  }
  return hasItems ? false : null;
}

// Older app-servers have no turn-scoped items RPC. Locate requested turns by
// small headers, then fetch exactly one full turn at each matched position.
async function legacyAnswers(read, events, signal, remember) {
  const wanted = new Map(events.map(e=>[e.turnId,e]));
  const params = {threadId:events[0].threadId,sortDirection:'desc',itemsView:'notLoaded'};
  for await (const {page,cursor} of pages(read,'thread/turns/list',{...params,limit:100},signal)) {
    for (const [index,header] of page.data.entries()) {
      const event = wanted.get(header.id);
      if (!event) continue;
      let before = cursor;
      if (index) {
        const prefix = await read('thread/turns/list',{...params,cursor,limit:index});
        if (prefix.data?.at(-1)?.id!==page.data[index-1].id || !prefix.nextCursor) throw changed();
        before = prefix.nextCursor;
      }
      const result = await read('thread/turns/list',{...params,cursor:before,limit:1,itemsView:'full'});
      const turn = result.data?.[0];
      if (turn?.id!==event.turnId || turn.status!=='completed' || !Array.isArray(turn.items) || !turn.items.every(validItem) ||
          (turn.itemsView && turn.itemsView!=='full')) throw changed();
      remember(event,turn.items.length ? turn.items.some(answer) : null);
      wanted.delete(event.turnId);
    }
    if (!wanted.size) return;
  }
  throw changed();
}

export class CompletionContent {
  constructor() {
    this.verdicts = new Map();
    this.useLegacy = false;
  }

  async confirm(events, request, signal, methodUnavailable) {
    signal?.throwIfAborted();
    const accepted = new Set(), unknown = new Map();
    for (const event of events) {
      const id = key(event);
      if (!this.verdicts.has(id)) unknown.set(id,event);
      else if (this.verdicts.get(id)) accepted.add(id);
    }
    const remember = (event,value) => {
      // A completed header can become visible before its saved items. Skip its
      // empty snapshot this sweep, then recheck within the overlapping window.
      if (value === null) return;
      const id = key(event);
      if (value) accepted.add(id);
      this.verdicts.set(id,value);
      if (this.verdicts.size > 4096) this.verdicts.delete(this.verdicts.keys().next().value);
    };
    const read = async (method,params) => {
      signal?.throwIfAborted();
      const result = await request(method,params);
      signal?.throwIfAborted();
      return result;
    };
    const groups = [...Map.groupBy(unknown.values(),e=>e.threadId).values()];
    const checkThread = async events => {
      for (let i=0;i<events.length;i++) {
        if (!this.useLegacy) {
          try { remember(events[i],await nativeAnswer(read,events[i],signal)); continue; }
          catch (error) {
            if (!methodUnavailable(error,'thread/items/list')) throw error;
            this.useLegacy = true;
          }
        }
        return legacyAnswers(read,events.slice(i),signal,remember);
      }
    };
    const run = async () => {
      for (let i=0;i<groups.length;i+=4) await Promise.all(groups.slice(i,i+4).map(checkThread));
      return events.filter(event=>accepted.has(key(event)));
    };
    if (!signal) return run();
    const stopped = Promise.withResolvers();
    const abort = () => stopped.reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    try { return await Promise.race([run(),stopped.promise]); }
    finally { signal.removeEventListener('abort',abort); }
  }
}
