import { createHash } from 'node:crypto';
import { createTransportPeer, decodeTransportMessage, transportErrorReply } from './workbench/transport.mjs';

const prefix = 'office-machine:';
const digest = value => createHash('sha256').update(value).digest('hex');
const error = (status,message) => Object.assign(new Error(message),{status});
const maxQueued = 32, concurrent = 4;

function smallReply(sessionId,id,writing) {
  const reason=writing ? Object.assign(error(409,'答复超过办公通道限制，操作结果待确认，请核对工作台。'),{code:'outcome_unknown'})
    : error(413,'答复超过办公通道的单条消息限制。');
  return transportErrorReply(sessionId,id,reason).text;
}

// Machine requests never enter a human inbox. Replies use the existing
// durable outbox under an account key that cannot represent an office user.
export class OfficeTransport {
  constructor({store,sessionId,sendSimulatorCommand,deliver,signal,schedule}) {
    if (typeof sessionId!=='string' || !sessionId.trim() || sessionId.length>1024) {
      throw Error('CODEX_PROXY_OFFICE_TRANSPORT_SESSION_ID 需要 1 到 1024 个字符的非空会话 ID。');
    }
    Object.assign(this,{store,sessionId,deliver,signal,schedule});
    this.peer=createTransportPeer(sendSimulatorCommand);
    this.jobs=new Map();
    this.deliveries=new Map();
    store.db.exec(`CREATE TABLE IF NOT EXISTS office_transport_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, frameId TEXT NOT NULL, fingerprint TEXT NOT NULL,
      text TEXT, writing INTEGER NOT NULL, finishedAt INTEGER, UNIQUE(scope,frameId)
    );
    CREATE INDEX IF NOT EXISTS office_transport_pending ON office_transport_requests(scope,id) WHERE text IS NOT NULL;
    CREATE INDEX IF NOT EXISTS office_transport_finished ON office_transport_requests(finishedAt) WHERE finishedAt IS NOT NULL;`);
  }

  scope(settings) {
    // The callback secret changes on a bot/account replacement. An old
    // request or pending reply must not transfer to its replacement.
    return prefix+digest(JSON.stringify([settings.url,settings.appId,settings.secret,this.sessionId]));
  }

  enqueue(settings,message) {
    if (message.sessionId!==this.sessionId || !settings.token) throw error(403,'机器会话不匹配。');
    const frame=decodeTransportMessage(message);
    if (!frame) throw error(400,'此会话需要有效的工作台机器消息。');
    if (frame.operation==='reply') return;
    if (this.signal.aborted) throw error(503,'工作台正在关闭。');
    const {id,args}=frame.data, scope=this.scope(settings), hash=digest(message.text), db=this.store.db;
    this.store.transaction(()=>{
      const old=db.prepare('SELECT fingerprint FROM office_transport_requests WHERE scope=? AND frameId=?').get(scope,id);
      if (old) {
        if (old.fingerprint!==hash) throw error(409,'此机器消息编号已用于另一条请求。');
        return;
      }
      const {n}=db.prepare(`SELECT (SELECT count(*) FROM office_transport_requests WHERE scope=? AND text IS NOT NULL)
        +(SELECT count(*) FROM outbox WHERE account=? AND nextTry>=0) AS n`).get(scope,scope);
      if (n>=maxQueued) throw error(429,'机器消息队列已满，请稍后重试。');
      db.prepare('INSERT INTO office_transport_requests(scope,frameId,fingerprint,text,writing) VALUES(?,?,?,?,?)')
        .run(scope,id,hash,message.text,Number(Boolean(args && Object.hasOwn(args,'requestId'))));
    });
    this.schedule();
  }

  start(rows,tasks,run) {
    for (const row of rows) {
      if (tasks.has(row.id) || tasks.size>=concurrent) continue;
      const task=run(row).catch(()=>console.error('办公机器消息的本地队列暂时不可用。'))
        .finally(()=>{tasks.delete(row.id);});
      tasks.set(row.id,task);
    }
  }

  tick(settings) {
    if (this.signal.aborted || !settings.token) return;
    const db=this.store.db, scope=this.scope(settings), now=Date.now();
    if (this.previousScope!==scope) {
      this.store.transaction(()=>{
        db.prepare('DELETE FROM office_transport_requests WHERE scope<>?').run(scope);
        db.prepare('DELETE FROM outbox WHERE account GLOB ? AND account<>?').run(prefix+'*',scope);
      });
      this.previousScope=scope;
    }
    if (!this.nextPrune || now>=this.nextPrune) {
      // Keep a small fingerprint, not content, for webhook retries after a
      // successful delivery; writes also have the agent's durable requestId.
      db.prepare('DELETE FROM office_transport_requests WHERE finishedAt<?').run(now-24*60*60*1000);
      this.nextPrune=now+60_000;
    }
    const jobs=db.prepare('SELECT * FROM office_transport_requests WHERE scope=? AND text IS NOT NULL ORDER BY id LIMIT ?').all(scope,concurrent);
    this.start(jobs,this.jobs,row=>this.process(row,settings));
    const replies=db.prepare('SELECT * FROM outbox WHERE account=? AND nextTry BETWEEN 0 AND ? ORDER BY id LIMIT ?').all(scope,now,concurrent);
    this.start(replies,this.deliveries,row=>this.send(row,settings));
  }

  async process(row,settings) {
    const message={sessionId:this.sessionId,text:row.text};
    const reply=await this.peer(message);
    if (this.signal.aborted || this.scope(this.store.settings())!==this.scope(settings)) return;
    this.store.transaction(()=>{
      const change=this.store.db.prepare('UPDATE office_transport_requests SET text=NULL WHERE id=? AND text IS NOT NULL').run(row.id);
      if (change.changes) this.store.addReply({account:row.scope,sessionId:this.sessionId},reply.text);
    });
    this.schedule();
  }

  async send(row,settings) {
    try {
      await this.deliver(settings,row.sessionId,row.text,AbortSignal.any([this.signal,AbortSignal.timeout(15_000)]));
    } catch (failure) {
      if (this.signal.aborted) return;
      if (failure.status===413) {
        const id=decodeTransportMessage(row)?.data.id;
        const lookup=id && this.store.db.prepare('SELECT writing FROM office_transport_requests WHERE scope=? AND frameId=?').get(row.account,id);
        const fallback=lookup && smallReply(row.sessionId,id,lookup.writing);
        if (fallback && fallback!==row.text) {
          this.store.replaceParts(row.id,[fallback]);this.schedule();return;
        }
      }
      if (![400,413,422].includes(failure.status)) { this.store.retry(row);return; }
      console.error('办公平台拒收机器答复（HTTP '+failure.status+'）。');
    }
    const id=decodeTransportMessage(row)?.data.id;
    this.store.transaction(()=>{
      this.store.delivered(row);
      if (id) this.store.db.prepare('UPDATE office_transport_requests SET finishedAt=? WHERE scope=? AND frameId=?')
        .run(Date.now(),row.account,id);
    });
    this.schedule();
  }

  stop() { return Promise.allSettled([...this.jobs.values(),...this.deliveries.values()]); }
}
