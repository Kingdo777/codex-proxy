import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Office account keys are JSON arrays. The local simulator has a separate namespace.
export const SIMULATOR_ACCOUNT = 'local-simulator';

export function accountKey({ url, appId }) {
  return JSON.stringify([url, appId]);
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
        text TEXT NOT NULL, running INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS simulator_messages (
        id INTEGER PRIMARY KEY, sessionId TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user','assistant')), text TEXT NOT NULL, createdAt INTEGER NOT NULL,
        scene TEXT NOT NULL DEFAULT 'pc' CHECK (scene IN ('pc','mobile'))
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY, account TEXT NOT NULL, sessionId TEXT NOT NULL,
        text TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, nextTry INTEGER NOT NULL DEFAULT 0,
        remainder TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS inbox_session ON inbox(account,sessionId,id);
      CREATE INDEX IF NOT EXISTS outbox_session ON outbox(account,sessionId,id);
      CREATE INDEX IF NOT EXISTS simulator_session ON simulator_messages(sessionId,id);
    `);
    if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'remainder')) {
      this.db.exec("ALTER TABLE outbox ADD COLUMN remainder TEXT NOT NULL DEFAULT '[]'");
    }
    if (!this.db.prepare('PRAGMA table_info(simulator_messages)').all().some(column => column.name === 'scene')) {
      this.db.exec("ALTER TABLE simulator_messages ADD COLUMN scene TEXT NOT NULL DEFAULT 'pc' CHECK (scene IN ('pc','mobile'))");
    }
    this.db.prepare('INSERT OR IGNORE INTO settings(id,secret) VALUES(1,?)').run(randomBytes(32).toString('hex'));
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
    this.db.prepare('UPDATE settings SET url=?,appId=?,token=?,secret=? WHERE id=1').run(url, appId, token, secret);
  }

  enqueue(account, sessionId, text) {
    const insert = this.db.prepare('INSERT INTO inbox(account,sessionId,text) VALUES(?,?,?)');
    if (account === SIMULATOR_ACCOUNT) {
      this.transaction(() => {
        insert.run(account, sessionId, text);
        this.recordSimulatorMessage(sessionId, 'user', text);
      });
    } else {
      insert.run(account, sessionId, text);
    }
  }

  recordSimulatorMessage(sessionId, role, text, scene = 'pc') {
    this.db.prepare('INSERT INTO simulator_messages(sessionId,role,text,createdAt,scene) VALUES(?,?,?,?,?)')
      .run(sessionId, role, text, Date.now(), scene);
  }

  simulatorMessages(sessionId, after = 0) {
    const messages = this.db.prepare(`SELECT id,role,text,createdAt,scene FROM simulator_messages
      WHERE sessionId=? AND id>? ORDER BY id LIMIT 101`).all(sessionId, after);
    const pending = Boolean(this.db.prepare('SELECT 1 FROM inbox WHERE account=? AND sessionId=? LIMIT 1')
      .get(SIMULATOR_ACCOUNT, sessionId));
    return { messages: messages.slice(0, 100).map(({ scene, ...row }) =>
      row.role === 'assistant' ? { ...row, scene } : row), hasMore: messages.length > 100, pending };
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

  awaitTurn(job, state) {
    // Publish the navigation state and release this session's input queue together.
    // The row remains pending until the background turn has produced its final reply.
    this.transaction(() => {
      this.saveSession(job, state);
      this.db.prepare('UPDATE inbox SET running=2 WHERE id=?').run(job.id);
    });
  }

  addReply(job, text, scene) {
    if (job.account === SIMULATOR_ACCOUNT) {
      this.recordSimulatorMessage(job.sessionId, 'assistant', text, scene ?? this.defaultScene());
    } else {
      this.db.prepare('INSERT INTO outbox(account,sessionId,text) VALUES(?,?,?)').run(job.account, job.sessionId, text);
    }
  }

  transaction(write) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      write();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finishJob(job, state, replies) {
    this.transaction(() => {
      this.saveSession(job, state);
      for (const reply of replies) {
        if (typeof reply === 'string') this.addReply(job, reply);
        else this.addReply(job, reply.text, reply.scene);
      }
      this.db.prepare('DELETE FROM inbox WHERE id=?').run(job.id);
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
    return this.db.prepare(`SELECT o.* FROM outbox o WHERE account=? AND nextTry BETWEEN 0 AND ? AND
      NOT EXISTS(SELECT 1 FROM outbox p WHERE p.account=o.account AND p.sessionId=o.sessionId AND p.id<o.id AND p.nextTry>=0)
      ORDER BY id LIMIT ?`).all(account, Date.now(), limit);
  }

  replaceParts(id, parts) {
    this.db.prepare('UPDATE outbox SET text=?, remainder=?, attempts=0,nextTry=0 WHERE id=?')
      .run(parts[0], JSON.stringify(parts.slice(1)), id);
  }

  delivered(reply) {
    const rest = JSON.parse(reply.remainder);
    if (rest.length) this.replaceParts(reply.id, rest);
    else this.db.prepare('DELETE FROM outbox WHERE id=?').run(reply.id);
  }

  rejectReply(reply) {
    // Retain rejected content locally while allowing later replies to proceed.
    this.db.prepare('UPDATE outbox SET nextTry=-1 WHERE id=?').run(reply.id);
  }

  retry({ id, attempts }) {
    const delay = Math.min(300_000, 1000 * 2 ** Math.min(attempts, 9));
    this.db.prepare('UPDATE outbox SET attempts=attempts+1,nextTry=? WHERE id=?').run(Date.now() + delay, id);
  }

  close() {
    this.db.close();
  }
}
