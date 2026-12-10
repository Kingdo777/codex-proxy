import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { formatCompletionDigest, withCompletionChoices } from './completion-menu.mjs';

// Office account keys are JSON arrays. The local simulator has a separate namespace.
export const SIMULATOR_ACCOUNT = 'local-simulator';

export function accountKey({ url, appId }) {
  return JSON.stringify([url, appId]);
}

// A canceled delivery may still have an HTTP request in flight. Never reuse its
// ID for a new reply, even after the queue becomes empty.
const createOutbox = `CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, sessionId TEXT NOT NULL,
  text TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, nextTry INTEGER NOT NULL DEFAULT 0,
  remainder TEXT NOT NULL DEFAULT '[]', completionId INTEGER, readTurn TEXT
)`;

function validCompletion(event) {
  return [event?.connectionId, event?.threadId, event?.turnId].every(id => typeof id === 'string' && id.length > 0);
}

function completionOrder(event) {
  return Number.isSafeInteger(event.orderAtTime) && event.orderAtTime >= 0 ? event.orderAtTime : null;
}

export function completionEventKey({connectionId,threadId,turnId}) {
  return JSON.stringify([connectionId,threadId,turnId]);
}

function coveredByRead(cutoff, event) {
  if (!cutoff) return false;
  if (event.completedAt !== cutoff.completedAt) return event.completedAt < cutoff.completedAt;
  const order = completionOrder(event);
  return order !== null && cutoff.orderAtTime !== null && order < cutoff.orderAtTime;
}

function inventoryGroups(items) {
  const groups = new Map();
  for (const {events, ...item} of items) {
    const key = JSON.stringify([item.connectionId,item.threadId]);
    if (!groups.has(key)) groups.set(key,{item, turns:new Map()});
    const group = groups.get(key);
    for (const source of events || []) {
      const event = {connectionId:item.connectionId,threadId:item.threadId,...source};
      if (!validCompletion(event) || event.connectionId !== item.connectionId || event.threadId !== item.threadId ||
          !Number.isSafeInteger(event.completedAt) || event.completedAt < 0) continue;
      if (group.turns.get(event.turnId)?.nativeUnread !== false) group.turns.set(event.turnId,event);
    }
  }
  return groups.values();
}

export class Store {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'proxy.sqlite');
    this.db = new DatabaseSync(file);
    try {
      if (process.platform !== 'win32') chmodSync(file, 0o600);
      this.initialize();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  initialize() {
    this.db.exec(`
      PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id=1), url TEXT NOT NULL DEFAULT '',
        appId TEXT NOT NULL DEFAULT '', token TEXT NOT NULL DEFAULT '', secret TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_preferences (
        id INTEGER PRIMARY KEY CHECK (id=1), defaultScene TEXT NOT NULL CHECK (defaultScene IN ('pc','mobile'))
      );
      CREATE TABLE IF NOT EXISTS sessions (
        account TEXT NOT NULL, sessionId TEXT NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY (account, sessionId)
      );
      CREATE TABLE IF NOT EXISTS created_threads (
        connectionId TEXT NOT NULL, threadId TEXT NOT NULL, metadata TEXT NOT NULL,
        PRIMARY KEY (connectionId,threadId)
      );
      CREATE TABLE IF NOT EXISTS explicit_default_titles (
        connectionId TEXT NOT NULL, threadId TEXT NOT NULL, PRIMARY KEY (connectionId,threadId)
      );
      CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY, account TEXT NOT NULL, sessionId TEXT NOT NULL,
        text TEXT NOT NULL, running INTEGER NOT NULL DEFAULT 0, completionActionId INTEGER
      );
      CREATE TABLE IF NOT EXISTS simulator_messages (
        id INTEGER PRIMARY KEY, sessionId TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user','assistant')), text TEXT NOT NULL, createdAt INTEGER NOT NULL,
        scene TEXT NOT NULL DEFAULT 'pc' CHECK (scene IN ('pc','mobile')), readTurn TEXT
      );
      CREATE TABLE IF NOT EXISTS simulator_agent_requests (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, status INTEGER, result TEXT
      );
      CREATE TABLE IF NOT EXISTS simulator_agent_views (
        connectionId TEXT NOT NULL, projectId TEXT NOT NULL, threadId TEXT NOT NULL, turnId TEXT NOT NULL,
        completedAt INTEGER, PRIMARY KEY(connectionId,projectId,threadId,turnId)
      );
      CREATE TABLE IF NOT EXISTS completion_targets (
        subscriptionId INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, sessionId TEXT NOT NULL,
        enabledAt INTEGER NOT NULL, UNIQUE(account,sessionId)
      );
      CREATE TABLE IF NOT EXISTS completion_actions (
        id INTEGER PRIMARY KEY, account TEXT NOT NULL, sessionId TEXT NOT NULL, choice TEXT NOT NULL,
        text TEXT NOT NULL, scene TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('sending','active')),
        members TEXT, issued INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS completion_action_session ON completion_actions(account,sessionId);
      CREATE UNIQUE INDEX IF NOT EXISTS completion_active_session ON completion_actions(account,sessionId) WHERE phase='active';
      CREATE TABLE IF NOT EXISTS completion_binding_decisions (
        account TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS completion_receipts (
        id INTEGER PRIMARY KEY, account TEXT NOT NULL, sessionId TEXT NOT NULL, connectionId TEXT NOT NULL,
        threadId TEXT NOT NULL, turnId TEXT NOT NULL, completedAt INTEGER, orderAtTime INTEGER, deliveryId INTEGER,
        seen INTEGER NOT NULL DEFAULT 0, readThrough INTEGER NOT NULL DEFAULT 0,
        UNIQUE(account,sessionId,connectionId,threadId,turnId)
      );
      CREATE INDEX IF NOT EXISTS completion_unread_delivery ON completion_receipts(deliveryId) WHERE seen=0;
      CREATE INDEX IF NOT EXISTS completion_read_through ON completion_receipts(account,sessionId,connectionId,threadId,completedAt)
        WHERE readThrough=1;
      CREATE TABLE IF NOT EXISTS completion_scans (
        connectionId TEXT PRIMARY KEY, scannedAt INTEGER NOT NULL
      );
      ${createOutbox};
      CREATE INDEX IF NOT EXISTS inbox_session ON inbox(account,sessionId,id);
      CREATE INDEX IF NOT EXISTS outbox_session ON outbox(account,sessionId,id);
      CREATE INDEX IF NOT EXISTS simulator_session ON simulator_messages(sessionId,id);
    `);
    const outboxColumns = this.db.prepare('PRAGMA table_info(outbox)').all().map(column => column.name);
    if (!outboxColumns.includes('completionId')) {
      this.transaction(() => this.db.exec(`
        ALTER TABLE outbox RENAME TO legacy_outbox;
        ${createOutbox};
        INSERT INTO outbox(id,account,sessionId,text,attempts,nextTry,remainder)
          SELECT id,account,sessionId,text,attempts,nextTry,${outboxColumns.includes('remainder') ? 'remainder' : "'[]'"} FROM legacy_outbox;
        DROP TABLE legacy_outbox;
        CREATE INDEX outbox_session ON outbox(account,sessionId,id);
      `));
    } else if (!outboxColumns.includes('readTurn')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN readTurn TEXT');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS outbox_completion ON outbox(completionId) WHERE completionId IS NOT NULL');
    if (!this.db.prepare('PRAGMA table_info(simulator_messages)').all().some(column => column.name === 'scene')) {
      this.db.exec("ALTER TABLE simulator_messages ADD COLUMN scene TEXT NOT NULL DEFAULT 'pc' CHECK (scene IN ('pc','mobile'))");
    }
    if (!this.db.prepare('PRAGMA table_info(simulator_messages)').all().some(column => column.name === 'readTurn')) {
      this.db.exec('ALTER TABLE simulator_messages ADD COLUMN readTurn TEXT');
    }
    if (!this.db.prepare('PRAGMA table_info(completion_receipts)').all().some(column => column.name === 'orderAtTime')) {
      this.db.exec('ALTER TABLE completion_receipts ADD COLUMN orderAtTime INTEGER');
    }
    if (!this.db.prepare('PRAGMA table_info(inbox)').all().some(column => column.name === 'completionActionId')) {
      this.db.exec('ALTER TABLE inbox ADD COLUMN completionActionId INTEGER');
    }
    this.db.prepare('INSERT OR IGNORE INTO settings(id,secret) VALUES(1,?)').run(randomBytes(32).toString('hex'));
    this.transaction(() => this.bindSoleOfficeSession(this.activeOfficeAccount()));
  }

  settings() {
    return this.db.prepare('SELECT url,appId,token,secret FROM settings WHERE id=1').get();
  }

  defaultScene() {
    return this.db.prepare('SELECT defaultScene FROM chat_preferences WHERE id=1').get()?.defaultScene ?? 'pc';
  }

  saveDefaultScene(scene) {
    this.db.prepare('INSERT INTO chat_preferences(id,defaultScene) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET defaultScene=excluded.defaultScene').run(scene);
  }

  saveSettings({ url, appId, token }) {
    const before = this.settings();
    const changed = before.url && (before.url !== url || before.appId !== appId);
    const secret = changed ? randomBytes(32).toString('hex') : before.secret;
    this.transaction(() => {
      this.db.prepare('UPDATE settings SET url=?,appId=?,token=?,secret=? WHERE id=1').run(url, appId, token, secret);
      if (changed) {
        const previous = accountKey(before);
        this.db.prepare('DELETE FROM completion_targets WHERE account=?').run(previous);
        this.db.prepare('DELETE FROM completion_actions WHERE account=?').run(previous);
        this.db.prepare('DELETE FROM outbox WHERE account=? AND completionId IS NOT NULL').run(previous);
      }
      this.bindSoleOfficeSession(this.activeOfficeAccount());
    });
  }

  activeOfficeAccount() {
    const settings = this.settings();
    return settings.token ? accountKey(settings) : null;
  }

  // Called inside the settings, inbox or startup transaction. Once decided,
  // later sessions and restarts cannot silently change the chosen recipient.
  bindSoleOfficeSession(account) {
    if (!account || this.db.prepare('SELECT 1 FROM completion_binding_decisions WHERE account=?').get(account)) return;
    if (account !== this.activeOfficeAccount()) return;
    const candidates = this.db.prepare(`SELECT sessionId FROM sessions WHERE account=?
      UNION SELECT sessionId FROM inbox WHERE account=?
      UNION SELECT sessionId FROM outbox WHERE account=? LIMIT 2`).all(account, account, account);
    if (!candidates.length) return;
    this.db.prepare('INSERT INTO completion_binding_decisions(account) VALUES(?)').run(account);
    if (candidates.length === 1) {
      this.db.prepare('INSERT OR IGNORE INTO completion_targets(account,sessionId,enabledAt) VALUES(?,?,?)')
        .run(account, candidates[0].sessionId, Date.now());
    }
  }

  completionTargets() {
    return this.db.prepare(`SELECT account,sessionId,enabledAt,subscriptionId FROM completion_targets
      WHERE account IN (?,?) ORDER BY subscriptionId`).all(SIMULATOR_ACCOUNT, this.activeOfficeAccount());
  }

  completionEnabled(account, sessionId) {
    return Boolean(this.db.prepare('SELECT 1 FROM completion_targets WHERE account=? AND sessionId=?').get(account, sessionId));
  }

  setCompletionEnabled(account, sessionId, enabled, now = Date.now()) {
    return this.transaction(() => {
      if (account !== SIMULATOR_ACCOUNT) {
        if (account !== this.activeOfficeAccount()) return false;
        this.db.prepare('INSERT OR IGNORE INTO completion_binding_decisions(account) VALUES(?)').run(account);
      }
      if (enabled) {
        if (!Number.isSafeInteger(now) || now < 0) throw new RangeError('完成提醒启用时间无效。');
        this.db.prepare(`INSERT INTO completion_targets(account,sessionId,enabledAt) VALUES(?,?,?)
          ON CONFLICT(account,sessionId) DO NOTHING`).run(account,sessionId,now);
      } else {
        this.db.prepare('DELETE FROM completion_targets WHERE account=? AND sessionId=?').run(account,sessionId);
        this.db.prepare('DELETE FROM completion_actions WHERE account=? AND sessionId=?').run(account,sessionId);
        this.db.prepare('DELETE FROM outbox WHERE account=? AND sessionId=? AND completionId IS NOT NULL').run(account,sessionId);
      }
      return enabled;
    });
  }

  completionScanTime(connectionId) {
    return this.db.prepare('SELECT scannedAt FROM completion_scans WHERE connectionId=?').get(connectionId)?.scannedAt ?? null;
  }

  saveCompletionScanTime(connectionId, ms) {
    if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError('完成提醒扫描时间无效。');
    this.db.prepare(`INSERT INTO completion_scans(connectionId,scannedAt) VALUES(?,?)
      ON CONFLICT(connectionId) DO UPDATE SET scannedAt=max(scannedAt,excluded.scannedAt)`).run(connectionId,ms);
  }

  claimCompletion(account, sessionId, event, seen = false) {
    return this.db.prepare(`INSERT INTO completion_receipts(account,sessionId,connectionId,threadId,turnId,completedAt,orderAtTime,seen,readThrough)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(account,sessionId,connectionId,threadId,turnId) DO NOTHING RETURNING id`)
      .get(account, sessionId, event.connectionId, event.threadId, event.turnId,
        event.completedAt ?? null, completionOrder(event), Number(seen), Number(seen && event.readThrough === true))?.id;
  }

  activeCompletion(account, sessionId) {
    const row = this.db.prepare("SELECT id,choice,text,scene FROM completion_actions WHERE account=? AND sessionId=? AND phase='active'")
      .get(account,sessionId);
    return row ? { ...JSON.parse(row.choice), id:row.id, text:row.text, scene:row.scene } : null;
  }

  completionForJob(job) {
    if (!job.completionActionId) return null;
    const active = this.activeCompletion(job.account,job.sessionId);
    return active?.id === job.completionActionId ? active : null;
  }

  // The previous card keeps its numeric choices until the new one has been
  // fully delivered. A canceled or pre-upgrade outbox row has no action.
  activateCompletion(account, sessionId, id) {
    if (!this.db.prepare("SELECT 1 FROM completion_actions WHERE id=? AND account=? AND sessionId=? AND phase='sending'")
      .get(id,account,sessionId)) return;
    this.db.prepare("DELETE FROM completion_actions WHERE account=? AND sessionId=? AND phase='active'").run(account,sessionId);
    this.db.prepare("UPDATE completion_actions SET phase='active' WHERE id=?").run(id);
  }

  consumeCompletion(job, id) {
    const removed = this.db.prepare(`DELETE FROM completion_actions WHERE id=? AND account=? AND sessionId=? AND phase='active'
      AND EXISTS (SELECT 1 FROM inbox WHERE id=? AND account=? AND sessionId=? AND completionActionId=?)`)
      .run(id,job.account,job.sessionId,job.id,job.account,job.sessionId,id);
    return Boolean(removed.changes);
  }

  cancelReadDeliveries(account, sessionId) {
    this.db.prepare(`DELETE FROM outbox WHERE account=? AND sessionId=? AND completionId IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM completion_receipts WHERE deliveryId=outbox.completionId AND seen=0)`)
      .run(account, sessionId);
    this.db.prepare(`DELETE FROM completion_actions WHERE account=? AND sessionId=? AND phase='sending'
      AND NOT EXISTS (SELECT 1 FROM completion_receipts WHERE deliveryId=completion_actions.id AND seen=0)`).run(account,sessionId);
    // Once a network attempt starts, keep the numbering that may already
    // be on screen, including across retries and 413 splits.
    const pending = this.db.prepare(`SELECT id,choice,members,scene FROM completion_actions WHERE account=? AND sessionId=?
      AND phase='sending' AND issued=0 AND members IS NOT NULL`).all(account,sessionId);
    const selectUnread = this.db.prepare('SELECT id FROM completion_receipts WHERE seen=0 AND id IN (SELECT value FROM json_each(?))');
    for (const row of pending) {
      const {items} = JSON.parse(row.choice);
      const members = JSON.parse(row.members);
      const unread = new Set(selectUnread.all(JSON.stringify(members.flat())).map(r=>r.id));
      const keep = members.map(ids=>ids.some(id=>unread.has(id)));
      if (keep.every(Boolean)) continue;
      const remaining = items.filter((_,i)=>keep[i]);
      const text = formatCompletionDigest(remaining,row.scene);
      this.db.prepare('UPDATE completion_actions SET choice=?,members=?,text=? WHERE id=?').run(
        JSON.stringify({items:remaining}),JSON.stringify(members.filter((_,i)=>keep[i])),text,row.id);
      this.db.prepare('UPDATE outbox SET text=? WHERE completionId=?').run(text,row.id);
    }
  }

  readPosition(...scope) {
    return this.db.prepare(`SELECT completedAt,orderAtTime FROM completion_receipts WHERE account=? AND sessionId=?
      AND connectionId=? AND threadId=? AND readThrough=1 AND completedAt IS NOT NULL
      ORDER BY completedAt DESC, orderAtTime DESC LIMIT 1`).get(...scope);
  }

  applyReadThrough(...scope) {
    const cutoff = this.readPosition(...scope);
    if (cutoff) {
      // SQL row comparison settles ties only when both native orders are known.
      this.db.prepare(`UPDATE completion_receipts SET seen=1 WHERE account=? AND sessionId=? AND connectionId=?
        AND threadId=? AND seen=0 AND (completedAt,orderAtTime)<(?,?)`).run(...scope, cutoff.completedAt, cutoff.orderAtTime);
    }
    return cutoff;
  }

  // Older callers queue ordinary single-thread notices without interactive choices.
  enqueueCompletion(target, events, text, scene) {
    const batch = Array.isArray(events) ? events : [events];
    if (!batch.length) return false;
    const first = batch[0];
    if (!batch.every(event => validCompletion(event) && Number.isSafeInteger(event.completedAt) && event.completedAt >= 0 &&
        event.connectionId === first.connectionId && event.threadId === first.threadId)) return false;
    return this.enqueueCompletionDigest(target,[{connectionId:first.connectionId,threadId:first.threadId,events:batch}],
      new Set(batch.map(completionEventKey)),()=>text,scene,false);
  }

  currentCompletionTarget(target) {
    if (!Number.isSafeInteger(target?.subscriptionId)) return null;
    const {account,sessionId,subscriptionId} = target;
    if (account !== SIMULATOR_ACCOUNT && account !== this.activeOfficeAccount()) return null;
    return this.db.prepare('SELECT enabledAt FROM completion_targets WHERE account=? AND sessionId=? AND subscriptionId=?')
      .get(account,sessionId,subscriptionId);
  }

  hasFreshCompletion(target, events) {
    const current = this.currentCompletionTarget(target);
    if (!current) return false;
    const find = this.db.prepare('SELECT 1 FROM completion_receipts WHERE account=? AND sessionId=? AND connectionId=? AND threadId=? AND turnId=?');
    const positions = new Map();
    for (const event of events) {
      if (!validCompletion(event) || event.nativeUnread === false || !Number.isSafeInteger(event.completedAt) ||
          event.completedAt < current.enabledAt) continue;
      const scope = [target.account,target.sessionId,event.connectionId,event.threadId];
      if (find.get(...scope,event.turnId)) continue;
      const key = JSON.stringify([event.connectionId,event.threadId]);
      if (!positions.has(key)) positions.set(key,this.readPosition(...scope));
      if (!coveredByRead(positions.get(key),event)) return true;
    }
    return false;
  }

  enqueueCompletionDigest(target, items, freshKeys, format, scene = this.defaultScene(), actionable = true) {
    return this.transaction(() => {
      const current = this.currentCompletionTarget(target);
      if (!current) return false;
      const {account,sessionId} = target;
      const fillPosition = this.db.prepare(`UPDATE completion_receipts SET completedAt=coalesce(completedAt,?),
        orderAtTime=coalesce(orderAtTime,?) WHERE account=? AND sessionId=? AND connectionId=? AND threadId=? AND turnId=?
        AND (completedAt IS NULL OR (orderAtTime IS NULL AND ? IS NOT NULL))`);
      const receipts = this.db.prepare(`SELECT id,turnId,seen,readThrough FROM completion_receipts
        WHERE account=? AND sessionId=? AND connectionId=? AND threadId=? AND turnId IN (SELECT value FROM json_each(?))`);
      const snapshot = [];
      let hasTrigger = false;
      for (const {item, turns} of inventoryGroups(items)) {
        const scope = [account,sessionId,item.connectionId,item.threadId];
        const prior = new Map(receipts.all(...scope,JSON.stringify([...turns.keys()])).map(row=>[row.turnId,row]));
        let learned = false;
        for (const event of turns.values()) {
          if (!prior.get(event.turnId)?.readThrough) continue;
          const order = completionOrder(event);
          if (fillPosition.run(event.completedAt,order,...scope,event.turnId,order).changes) learned = true;
        }
        const cutoff = learned ? this.applyReadThrough(...scope) : this.readPosition(...scope);
        if (learned) this.cancelReadDeliveries(account,sessionId);
        const unread = [];
        for (const event of turns.values()) {
          const old = prior.get(event.turnId);
          if (old?.seen || event.nativeUnread === false || (event.completedAt < current.enabledAt && event.nativeUnread !== true)) continue;
          if (coveredByRead(cutoff,event)) {
            // Preserve the native tie order if a later legacy scan has only second precision.
            if (event.completedAt === cutoff.completedAt && !old) this.claimCompletion(account,sessionId,event,true);
            continue;
          }
          const trigger = !old && event.completedAt >= current.enabledAt && freshKeys.has(completionEventKey(event));
          if (trigger) hasTrigger = true;
          unread.push({event,receiptId:old?.id,trigger});
        }
        if (unread.length) snapshot.push({item,unread});
      }
      if (!hasTrigger) return false;

      // Only original triggers belong to this delivery. Reading those retracts
      // an unsent message even if another, previously announced chat stays unread.
      let deliveryId;
      const members = snapshot.map(({unread})=>unread.map(({event,receiptId,trigger})=>{
        const id = receiptId ?? this.claimCompletion(account,sessionId,event);
        if (trigger) {
          deliveryId ??= id;
          this.db.prepare('UPDATE completion_receipts SET deliveryId=? WHERE id=?').run(deliveryId,id);
        }
        return id;
      }));
      const display = snapshot.map(row=>row.item);
      const text = format(display,scene);
      if (actionable) {
        this.db.prepare(`INSERT INTO completion_actions(id,account,sessionId,choice,text,scene,phase,members)
          VALUES(?,?,?,?,?,?,'sending',?)`).run(deliveryId,account,sessionId,JSON.stringify({items:display}),text,scene,JSON.stringify(members));
      }
      this.addReply(target,text,scene,deliveryId);
      if (actionable && account === SIMULATOR_ACCOUNT) this.activateCompletion(account,sessionId,deliveryId);
      return true;
    });
  }

  recordSeenCompletion(account, sessionId, event) {
    if (!validCompletion(event)) return false;
    const completedAt = Number.isSafeInteger(event.completedAt) && event.completedAt >= 0 ? event.completedAt : null;
    const id = this.claimCompletion(account, sessionId, { ...event, completedAt }, true);
    const scope = [account, sessionId, event.connectionId, event.threadId];
    if (!id) {
      this.db.prepare(`UPDATE completion_receipts SET seen=1, readThrough=max(readThrough,?), completedAt=coalesce(completedAt,?)
        WHERE account=? AND sessionId=? AND connectionId=? AND threadId=? AND turnId=?`)
        .run(Number(event.readThrough === true), completedAt, ...scope, event.turnId);
    }
    if (event.readThrough === true) this.applyReadThrough(...scope);
    this.cancelReadDeliveries(account, sessionId);
    return Boolean(id);
  }

  markCompletionSeen(account, sessionId, event) {
    return this.transaction(() => this.recordSeenCompletion(account, sessionId, event));
  }

  claimAgentRequest(id, fingerprint) {
    const claim = this.db.prepare('INSERT OR IGNORE INTO simulator_agent_requests(id,fingerprint) VALUES(?,?)').run(id, fingerprint);
    if (claim.changes) return null;
    // Keep ownership of the key when only a read-only preflight failed. The
    // same operation may retry, but another payload must never acquire its ID.
    const retry = this.db.prepare(`UPDATE simulator_agent_requests SET status=NULL,result=NULL WHERE id=? AND fingerprint=?
      AND status=503 AND json_extract(result,'$.retryable')=1`).run(id,fingerprint);
    if (retry.changes) return null;
    return this.db.prepare('SELECT fingerprint,status,result FROM simulator_agent_requests WHERE id=?').get(id);
  }

  finishAgentRequest(id, status, result) {
    this.db.prepare('UPDATE simulator_agent_requests SET status=?,result=? WHERE id=? AND status IS NULL')
      .run(status, JSON.stringify(result), id);
  }

  exposeAgentTurns(connectionId, projectId, threadId, turns) {
    if (!turns.length) return;
    this.transaction(() => {
      const add = this.db.prepare('INSERT OR IGNORE INTO simulator_agent_views VALUES(?,?,?,?,?)');
      for (const turn of turns) add.run(connectionId, projectId, threadId, turn.turnId, turn.completedAt ?? null);
    });
  }

  singleOfficeRecipient() {
    const office = this.db.prepare('SELECT account,sessionId FROM completion_targets WHERE account=? LIMIT 2').all(this.activeOfficeAccount());
    return office.length === 1 ? office[0] : null;
  }

  acknowledgeAgentTurn(connectionId, projectId, threadId, turnId) {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT completedAt FROM simulator_agent_views WHERE connectionId=? AND projectId=?
        AND threadId=? AND turnId=?`).get(connectionId, projectId, threadId, turnId);
      if (!row) return false;
      const read = {connectionId, threadId, turnId, completedAt:row.completedAt, readThrough:false};
      this.recordSeenCompletion('simulator-agent', 'workbench', read);
      const office = this.singleOfficeRecipient();
      if (office) this.recordSeenCompletion(office.account, office.sessionId, read);
      return true;
    });
  }

  enqueue(account, sessionId, text, expectedCompletionId) {
    return this.transaction(() => {
      const activeId = this.db.prepare("SELECT id FROM completion_actions WHERE account=? AND sessionId=? AND phase='active'").get(account,sessionId)?.id ?? null;
      if (expectedCompletionId !== undefined && expectedCompletionId !== activeId) return false;
      this.db.prepare('INSERT INTO inbox(account,sessionId,text,completionActionId) VALUES(?,?,?,?)').run(account,sessionId,text,activeId);
      if (account === SIMULATOR_ACCOUNT) this.recordSimulatorMessage(sessionId, 'user', text);
      else this.bindSoleOfficeSession(account);
      return true;
    });
  }

  recordSimulatorMessage(sessionId, role, text, scene = 'pc', readTurn = null) {
    this.db.prepare('INSERT INTO simulator_messages(sessionId,role,text,createdAt,scene,readTurn) VALUES(?,?,?,?,?,?)')
      .run(sessionId, role, text, Date.now(), scene, readTurn);
  }

  acknowledgeSimulatorReads(sessionId, messageIds) {
    this.transaction(() => {
      const messages = this.db.prepare(`SELECT id,readTurn FROM simulator_messages WHERE sessionId=? AND
        role='assistant' AND readTurn IS NOT NULL AND id IN (SELECT value FROM json_each(?))`).all(sessionId, JSON.stringify(messageIds));
      // The local desktop can also be the personal robot's read surface. Multiple
      // office destinations have no user identity in the office callback protocol.
      const office = this.singleOfficeRecipient();
      for (const message of messages) {
        const read = JSON.parse(message.readTurn);
        this.recordSeenCompletion(SIMULATOR_ACCOUNT, sessionId, read);
        if (office) this.recordSeenCompletion(office.account, office.sessionId, read);
        this.db.prepare('UPDATE simulator_messages SET readTurn=NULL WHERE id=?').run(message.id);
      }
    });
  }

  simulatorMessages(sessionId, after = 0) {
    const messages = this.db.prepare(`SELECT id,role,text,createdAt,scene,readTurn IS NOT NULL AS canAcknowledge FROM simulator_messages
      WHERE sessionId=? AND id>? ORDER BY id LIMIT 101`).all(sessionId, after);
    const pending = Boolean(this.db.prepare('SELECT 1 FROM inbox WHERE account=? AND sessionId=? LIMIT 1')
      .get(SIMULATOR_ACCOUNT, sessionId));
    return { messages: messages.slice(0, 100).map(({ scene, canAcknowledge, ...row }) =>
      row.role === 'assistant' ? { ...row, scene, ...(canAcknowledge && {canAcknowledge:true}) } : row), hasMore: messages.length > 100, pending };
  }

  simulatorMenuPending(sessionId) {
    // Background turns already released the session's navigation state in awaitTurn().
    return Boolean(this.db.prepare('SELECT 1 FROM inbox WHERE account=? AND sessionId=? AND running<>2 LIMIT 1')
      .get(SIMULATOR_ACCOUNT,sessionId));
  }

  pending(account, limit) {
    return this.db.prepare(`SELECT i.* FROM inbox i WHERE account=? AND running=0 AND
      NOT EXISTS(SELECT 1 FROM inbox p WHERE p.account=i.account AND p.sessionId=i.sessionId
        AND p.running<>2 AND p.id<i.id)
      ORDER BY id LIMIT ?`).all(account, limit);
  }

  session(account, sessionId) {
    const row = this.db.prepare('SELECT state FROM sessions WHERE account=? AND sessionId=?').get(account, sessionId);
    return row ? JSON.parse(row.state) : null;
  }

  listCreatedThreads(connectionId, threadIds) {
    if (threadIds) {
      return this.db.prepare('SELECT metadata FROM created_threads WHERE connectionId=? AND threadId IN (SELECT value FROM json_each(?))')
        .all(connectionId, JSON.stringify(threadIds)).map(row => JSON.parse(row.metadata));
    }
    return this.db.prepare('SELECT metadata FROM created_threads WHERE connectionId=?')
      .all(connectionId).map(row => JSON.parse(row.metadata));
  }

  rememberCreatedThread(connectionId, thread) {
    this.db.prepare('INSERT OR REPLACE INTO created_threads(connectionId,threadId,metadata) VALUES(?,?,?)')
      .run(connectionId, thread.id, JSON.stringify(thread));
  }

  explicitDefaultTitleIds(connectionId) {
    return this.db.prepare('SELECT threadId FROM explicit_default_titles WHERE connectionId=?').all(connectionId).map(row => row.threadId);
  }

  recordThreadName(connectionId, threadId, title) {
    this.transaction(() => {
      this.db.prepare("UPDATE created_threads SET metadata=json_set(metadata,'$.title',?) WHERE connectionId=? AND threadId=?")
        .run(title, connectionId, threadId);
      // Codex stores the same native string for our empty-chat placeholder and a user-supplied name.
      if (title === '新对话') {
        this.db.prepare('INSERT OR IGNORE INTO explicit_default_titles(connectionId,threadId) VALUES(?,?)').run(connectionId, threadId);
      } else {
        this.db.prepare('DELETE FROM explicit_default_titles WHERE connectionId=? AND threadId=?').run(connectionId, threadId);
      }
    });
  }

  forgetCreatedThread(connectionId, threadId) {
    this.db.prepare('DELETE FROM created_threads WHERE connectionId=? AND threadId=?').run(connectionId, threadId);
  }

  startJob(id) {
    this.db.prepare('UPDATE inbox SET running=1 WHERE id=?').run(id);
  }

  saveSession(job, state) {
    if (state !== undefined) {
      this.db.prepare('INSERT OR REPLACE INTO sessions(account,sessionId,state) VALUES(?,?,?)')
        .run(job.account, job.sessionId, JSON.stringify(state));
    }
  }

  awaitTurn(job, state, consumeCompletionId) {
    // Publish the navigation state and release this session's input queue together.
    // The row remains pending until the background turn has produced its final reply.
    return this.transaction(() => {
      if (consumeCompletionId != null && !this.consumeCompletion(job,consumeCompletionId)) return false;
      this.saveSession(job, state);
      this.db.prepare('UPDATE inbox SET running=2 WHERE id=?').run(job.id);
      return true;
    });
  }

  addReply(job, text, scene, completionId = null, readTurn = null) {
    const position = validCompletion(readTurn) ? JSON.stringify(readTurn) : null;
    if (job.account === SIMULATOR_ACCOUNT) {
      const displayScene = scene ?? this.defaultScene();
      const active = !completionId && this.activeCompletion(job.account,job.sessionId);
      this.recordSimulatorMessage(job.sessionId, 'assistant', active ? withCompletionChoices(text,active,displayScene) : text, displayScene, position);
    } else {
      this.db.prepare('INSERT INTO outbox(account,sessionId,text,completionId,readTurn) VALUES(?,?,?,?,?)')
        .run(job.account, job.sessionId, text, completionId, position);
    }
  }

  transaction(write) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finishJob(job, state, replies, consumeCompletionId) {
    return this.transaction(() => {
      if (consumeCompletionId != null && !this.consumeCompletion(job,consumeCompletionId)) return false;
      this.saveSession(job, state);
      for (const reply of replies) {
        if (typeof reply === 'string') this.addReply(job, reply);
        else this.addReply(job, reply.text, reply.scene, null, reply.readTurn);
      }
      this.db.prepare('DELETE FROM inbox WHERE id=?').run(job.id);
      return true;
    });
  }

  recover(formatReply = (body) => body) {
    // A turn might already have reached Codex before the process stopped.
    for (const job of this.db.prepare('SELECT * FROM inbox WHERE running<>0 ORDER BY id').all()) {
      const state = this.session(job.account, job.sessionId);
      this.finishJob(job, undefined, [formatReply('**代理已重启**\n\n上一条消息的处理结果待确认。可以进入对话查看记录。', state, this.defaultScene())]);
    }
  }

  dueReplies(account, limit) {
    const rows = this.db.prepare(`SELECT o.* FROM outbox o WHERE account=? AND nextTry BETWEEN 0 AND ? AND
      NOT EXISTS(SELECT 1 FROM outbox p WHERE p.account=o.account AND p.sessionId=o.sessionId AND p.id<o.id AND p.nextTry>=0)
      ORDER BY id LIMIT ?`).all(account, Date.now(), limit);
    const ids = rows.filter(row=>row.completionId).map(row=>row.completionId);
    if (ids.length) this.db.prepare('UPDATE completion_actions SET issued=1 WHERE issued=0 AND id IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(ids));
    return rows;
  }

  replaceParts(id, parts) {
    this.db.prepare('UPDATE outbox SET text=?, remainder=?, attempts=0,nextTry=0 WHERE id=?')
      .run(parts[0], JSON.stringify(parts.slice(1)), id);
  }

  delivered(reply) {
    const rest = JSON.parse(reply.remainder);
    if (rest.length) this.replaceParts(reply.id, rest);
    else if (!reply.readTurn && !reply.completionId) this.db.prepare('DELETE FROM outbox WHERE id=?').run(reply.id);
    else this.transaction(() => {
      const removed = this.db.prepare('DELETE FROM outbox WHERE id=?').run(reply.id);
      if (!removed.changes) return;
      if (reply.readTurn) this.recordSeenCompletion(reply.account, reply.sessionId, JSON.parse(reply.readTurn));
      if (reply.completionId) this.activateCompletion(reply.account,reply.sessionId,reply.completionId);
    });
  }

  rejectReply(reply) {
    // Retain rejected content locally while allowing later replies to proceed.
    this.transaction(() => {
      this.db.prepare('UPDATE outbox SET nextTry=-1 WHERE id=?').run(reply.id);
      if (reply.completionId) this.db.prepare("DELETE FROM completion_actions WHERE id=? AND phase='sending'").run(reply.completionId);
    });
  }

  retry({ id, attempts }) {
    const delay = Math.min(300_000, 1000 * 2 ** Math.min(attempts, 9));
    this.db.prepare('UPDATE outbox SET attempts=attempts+1,nextTry=? WHERE id=?').run(Date.now() + delay, id);
  }

  close() {
    this.db.close();
  }
}
