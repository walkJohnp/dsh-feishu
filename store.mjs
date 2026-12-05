import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { splitReply } from './messages.mjs';
import { requestId } from './bridge.mjs';

export class FeishuStore {
  constructor(directory, appId) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const path = join(directory, 'messages.sqlite');
    this.db = new DatabaseSync(path); chmodSync(path, 0o600); this.appId = appId;
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS bindings (
        app_id TEXT NOT NULL, conversation TEXT NOT NULL, session_id TEXT NOT NULL,
        PRIMARY KEY(app_id,conversation)
      );
      CREATE TABLE IF NOT EXISTS authorized_users (
        app_id TEXT NOT NULL, open_id TEXT NOT NULL, paired_at INTEGER NOT NULL,
        PRIMARY KEY(app_id,open_id)
      );
      CREATE TABLE IF NOT EXISTS schedule_channel (
        app_id TEXT PRIMARY KEY, enabled_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY, app_id TEXT NOT NULL, message_id TEXT NOT NULL, chat_id TEXT NOT NULL,
        open_id TEXT NOT NULL, chat_type TEXT, conversation TEXT NOT NULL, text TEXT NOT NULL,
        session_id TEXT, base_cursor INTEGER, admitted INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'queued', notice TEXT, input_notice INTEGER NOT NULL DEFAULT 0,
        error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        attachments TEXT NOT NULL DEFAULT '[]', parent_message_id TEXT,
        receipt_due_at INTEGER, receipt_attempts INTEGER NOT NULL DEFAULT 0,
        UNIQUE(app_id,message_id)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY, inbox_id INTEGER NOT NULL, app_id TEXT NOT NULL,
        message_id TEXT NOT NULL, uuid TEXT NOT NULL UNIQUE, content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL, created_at INTEGER NOT NULL, error TEXT,
        format TEXT NOT NULL DEFAULT 'text', schedule_occurrence TEXT
      );
      CREATE INDEX IF NOT EXISTS inbox_ready ON inbox(app_id,status,id);
      CREATE INDEX IF NOT EXISTS outbox_ready ON outbox(app_id,status,available_at,id);`);
    this.transaction(() => {
      const inbox = this.db.prepare('PRAGMA table_info(inbox)').all().map(column => column.name);
      if (!inbox.includes('attachments')) this.db.exec("ALTER TABLE inbox ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'");
      if (!inbox.includes('parent_message_id')) this.db.exec('ALTER TABLE inbox ADD COLUMN parent_message_id TEXT');
      if (!inbox.includes('receipt_due_at')) this.db.exec('ALTER TABLE inbox ADD COLUMN receipt_due_at INTEGER');
      if (!inbox.includes('receipt_attempts')) this.db.exec('ALTER TABLE inbox ADD COLUMN receipt_attempts INTEGER NOT NULL DEFAULT 0');
      if (!inbox.includes('chat_type')) this.db.exec('ALTER TABLE inbox ADD COLUMN chat_type TEXT');
      this.db.exec('CREATE INDEX IF NOT EXISTS inbox_receipts_due ON inbox(app_id,receipt_due_at,id) WHERE receipt_due_at IS NOT NULL');
      const outbox = this.db.prepare('PRAGMA table_info(outbox)').all();
      if (!outbox.some(column => column.name === 'format')) this.db.exec("ALTER TABLE outbox ADD COLUMN format TEXT NOT NULL DEFAULT 'text'");
      if (!outbox.some(column => column.name === 'schedule_occurrence')) this.db.exec('ALTER TABLE outbox ADD COLUMN schedule_occurrence TEXT');
      this.db.exec('CREATE INDEX IF NOT EXISTS outbox_schedule ON outbox(app_id,schedule_occurrence) WHERE schedule_occurrence IS NOT NULL');
      this.db.prepare('INSERT INTO schedule_channel(app_id,enabled_at) VALUES(?,?) ON CONFLICT DO NOTHING').run(appId, Date.now());
      this.scheduleSince = this.db.prepare('SELECT enabled_at FROM schedule_channel WHERE app_id=?').get(appId).enabled_at;
      this.db.prepare("UPDATE inbox SET status='queued' WHERE app_id=? AND status='running'").run(appId);
    });
  }
  authorizedOpenIds() {
    return this.db.prepare('SELECT open_id FROM authorized_users WHERE app_id=? ORDER BY paired_at,open_id')
      .all(this.appId).map(row => row.open_id);
  }
  claimPairing(message) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM authorized_users WHERE app_id=? LIMIT 1').get(this.appId)) return false;
      this.db.prepare('INSERT INTO authorized_users(app_id,open_id,paired_at) VALUES(?,?,?)')
        .run(this.appId, message.openId, Date.now());
      return this.receive(message);
    });
  }
  receive(message) {
    const now = Date.now();
    return this.db.prepare(`INSERT INTO inbox(app_id,message_id,chat_id,open_id,chat_type,conversation,text,notice,attachments,parent_message_id,
      created_at,updated_at,receipt_due_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(app_id,message_id) DO NOTHING`)
      .run(this.appId, message.messageId, message.chatId, message.openId, message.chatType ?? null, message.conversation, message.text,
        message.notice, JSON.stringify(message.attachments ?? []), message.parentMessageId ?? null, now, now, now).changes > 0;
  }
  ready(limit = 4) {
    return this.db.prepare(`SELECT * FROM inbox AS a WHERE app_id=? AND status='queued'
      AND NOT EXISTS(SELECT 1 FROM inbox AS b WHERE b.app_id=a.app_id AND b.conversation=a.conversation
        AND b.id<a.id AND b.status IN ('queued','running')) ORDER BY id LIMIT ?`).all(this.appId, limit);
  }
  get(id) { return this.db.prepare('SELECT * FROM inbox WHERE id=? AND app_id=?').get(id, this.appId); }
  running(id) { this.db.prepare("UPDATE inbox SET status='running',updated_at=? WHERE id=? AND app_id=?").run(Date.now(), id, this.appId); }
  binding(conversation) {
    this.db.prepare('INSERT INTO bindings VALUES(?,?,?) ON CONFLICT DO NOTHING').run(this.appId, conversation, `session-${randomUUID()}`);
    return this.db.prepare('SELECT session_id FROM bindings WHERE app_id=? AND conversation=?').get(this.appId, conversation).session_id;
  }
  prepare(id, sessionId, cursor) {
    this.db.prepare('UPDATE inbox SET session_id=?,base_cursor=COALESCE(base_cursor,?),updated_at=? WHERE id=? AND app_id=?')
      .run(sessionId, cursor, Date.now(), id, this.appId);
  }
  admitted(id) { this.db.prepare('UPDATE inbox SET admitted=1,updated_at=? WHERE id=? AND app_id=?').run(Date.now(), id, this.appId); }
  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  scheduleDestination(sessionId) {
    return this.db.prepare(`SELECT i.id AS inboxId,i.message_id AS anchorId,i.chat_id AS chatId,
        i.open_id AS openId,i.chat_type AS chatType,i.conversation
      FROM bindings b JOIN inbox i ON i.app_id=b.app_id AND i.conversation=b.conversation
      WHERE b.app_id=? AND b.session_id=? ORDER BY i.id DESC LIMIT 1`).get(this.appId, sessionId);
  }
  scheduleSource(sessionId, rpcId) {
    const prefix = requestId(this.appId, '');
    if (typeof rpcId !== 'string' || !rpcId.startsWith(prefix)) return false;
    return !!this.db.prepare(`SELECT 1 FROM inbox i JOIN bindings b ON b.app_id=i.app_id AND b.conversation=i.conversation
      WHERE i.app_id=? AND i.message_id=? AND b.session_id=? AND i.session_id=b.session_id`)
      .get(this.appId, rpcId.slice(prefix.length), sessionId);
  }
  rememberChatType(inboxId, chatType) {
    if (chatType !== 'group' && chatType !== 'p2p') throw new Error('Invalid Feishu chat type');
    this.db.prepare('UPDATE inbox SET chat_type=? WHERE app_id=? AND id=? AND chat_type IS NULL').run(chatType, this.appId, inboxId);
  }
  scheduleHandled(occurrenceId) {
    return !!this.db.prepare('SELECT 1 FROM outbox WHERE app_id=? AND schedule_occurrence=? LIMIT 1').get(this.appId, occurrenceId);
  }
  enqueueSchedule(sessionId, occurrenceId, text) {
    return this.transaction(() => {
      if (this.scheduleHandled(occurrenceId)) return false;
      const destination = this.scheduleDestination(sessionId);
      if (!destination || !text.trim()) return false;
      this.enqueue(destination.inboxId, text, occurrenceId);
      return true;
    });
  }
  enqueue(id, text, occurrenceId = null) {
    const job = this.get(id), now = Date.now();
    // A stable UUID makes retrying a Feishu API call idempotent within its documented one-hour window.
    for (const { content, format } of splitReply(text)) {
      this.db.prepare('INSERT INTO outbox(inbox_id,app_id,message_id,uuid,content,available_at,created_at,format,schedule_occurrence) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(id, this.appId, job.message_id, randomUUID(), content, now, now, format, occurrenceId);
    }
  }
  inputRequired(id, text) {
    if (this.get(id).input_notice) return;
    this.transaction(() => { this.enqueue(id, text); this.db.prepare('UPDATE inbox SET input_notice=1 WHERE id=?').run(id); });
  }
  finish(id, text, error = null) {
    this.transaction(() => {
      this.enqueue(id, text);
      this.db.prepare('UPDATE inbox SET status=?,error=?,updated_at=? WHERE id=? AND app_id=?')
        .run(error ? 'failed' : 'done', error, Date.now(), id, this.appId);
    });
  }
  requeue(id) { this.db.prepare("UPDATE inbox SET status='queued' WHERE id=? AND app_id=? AND status='running'").run(id, this.appId); }
  pendingReceipt(now) {
    return this.db.prepare(`SELECT id,message_id,receipt_attempts,created_at FROM inbox WHERE app_id=? AND receipt_due_at<=?
      ORDER BY receipt_due_at,id LIMIT 1`).get(this.appId, now);
  }
  expireReceipts(before) {
    this.db.prepare('UPDATE inbox SET receipt_due_at=NULL WHERE app_id=? AND receipt_due_at IS NOT NULL AND created_at<=?')
      .run(this.appId, before);
  }
  settleReceipt(id, retryAt) {
    this.db.prepare('UPDATE inbox SET receipt_due_at=?,receipt_attempts=receipt_attempts+1 WHERE id=? AND app_id=?')
      .run(retryAt, id, this.appId);
  }
  outgoing(now = Date.now()) {
    return this.db.prepare(`SELECT a.*, a.schedule_occurrence IS NOT NULL AS scheduled, i.conversation,i.chat_id,i.open_id,i.chat_type
      FROM outbox AS a JOIN inbox AS i ON i.id=a.inbox_id AND i.app_id=a.app_id
      WHERE a.app_id=? AND a.status='pending' AND a.available_at<=?
      AND NOT EXISTS(SELECT 1 FROM outbox AS b WHERE b.inbox_id=a.inbox_id AND b.id<a.id AND b.status='pending')
      ORDER BY a.id LIMIT 1`).get(this.appId, now);
  }
  sent(id) { this.db.prepare("UPDATE outbox SET status='sent',error=NULL WHERE id=? AND app_id=?").run(id, this.appId); }
  fail(id, code) { this.db.prepare("UPDATE outbox SET status='failed',error=? WHERE id=? AND app_id=?").run(code, id, this.appId); }
  fallbackToText(id) {
    // The plain payload gets its own UUID, persisted before its first send.
    this.db.prepare("UPDATE outbox SET format='text',uuid=?,available_at=?,attempts=0 WHERE id=? AND app_id=? AND format='post'")
      .run(randomUUID(), Date.now(), id, this.appId);
  }
  retry(id, code, now = Date.now()) {
    this.db.prepare(`UPDATE outbox SET attempts=attempts+1,error=?,available_at=?,
      status=CASE WHEN attempts>=7 THEN 'failed' ELSE 'pending' END WHERE id=? AND app_id=?`)
      .run(code, now + 5000, id, this.appId);
  }
  expire(id) { this.db.prepare("UPDATE outbox SET status='uncertain',error='delivery-window-expired' WHERE id=? AND app_id=?").run(id, this.appId); }
  counts() {
    return { inbox: this.db.prepare('SELECT status,COUNT(*) AS count FROM inbox WHERE app_id=? GROUP BY status').all(this.appId),
      outbox: this.db.prepare('SELECT status,COUNT(*) AS count FROM outbox WHERE app_id=? GROUP BY status').all(this.appId) };
  }
  close() { this.db.close(); }
}
