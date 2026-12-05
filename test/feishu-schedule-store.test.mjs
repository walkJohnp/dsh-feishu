import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FeishuStore } from '../src/channel/store.mjs';
import { requestId } from '../src/channel/bridge.mjs';

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), 'feishu-schedule-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function inbound(messageId, thread = '') {
  return { messageId, chatId: 'oc_chat', chatType: 'group', openId: 'ou_user',
    conversation: JSON.stringify(['oc_chat', 'ou_user', thread]), text: '任务', notice: null };
}

test('bound schedule results are queued once per occurrence with their original topic and stable chunk UUIDs', t => {
  const directory = temporaryDirectory(t);
  const store = new FeishuStore(directory, 'app-a');
  const origin = inbound('om_original', 'omt_topic');
  try {
    store.receive(origin);
    const sessionId = store.binding(origin.conversation);
    store.receive(inbound('om_latest', 'omt_topic'));
    store.receive(inbound('om_other_topic', 'omt_other'));
    const destination = store.scheduleDestination(sessionId);
    assert.equal(destination.anchorId, 'om_latest');
    assert.equal(destination.conversation, origin.conversation);
    assert.equal(destination.chatType, 'group');
    assert.equal(store.enqueueSchedule('unbound', 'occurrence', '不能投递'), false);
    assert.equal(store.scheduleHandled('occurrence'), false);
    store.db.exec(`CREATE TEMP TRIGGER fail_second_chunk BEFORE INSERT ON outbox WHEN NEW.content='A'
      BEGIN SELECT RAISE(ABORT, 'test write failure'); END`);
    assert.throws(() => store.enqueueSchedule(sessionId, 'occurrence', 'A'.repeat(1501)), /test write failure/);
    assert.equal(store.outgoing(), undefined);
    assert.equal(store.scheduleHandled('occurrence'), false);
    store.db.exec('DROP TRIGGER fail_second_chunk');
    assert.equal(store.enqueueSchedule(sessionId, 'occurrence', 'A'.repeat(1501)), true);
    assert.equal(store.enqueueSchedule(sessionId, 'occurrence', '重复'), false);
    const first = store.outgoing();
    assert.equal(first.scheduled, 1);
    assert.equal(first.content.length, 1500);
    assert.equal(first.message_id, 'om_latest');
    assert.equal(first.open_id, origin.openId);
    assert.equal(first.chat_id, origin.chatId);
    assert.equal(first.chat_type, 'group');
    const reopened = new FeishuStore(directory, 'app-a');
    const otherApp = new FeishuStore(directory, 'app-b');
    try {
      assert.equal(reopened.scheduleSince, store.scheduleSince);
      assert.equal(reopened.scheduleHandled('occurrence'), true);
      assert.equal(reopened.enqueueSchedule(sessionId, 'occurrence', '重复'), false);
      assert.equal(reopened.outgoing().uuid, first.uuid);
      assert.equal(otherApp.scheduleDestination(sessionId), undefined);
      assert.equal(otherApp.scheduleHandled('occurrence'), false);
      reopened.sent(first.id);
      const second = reopened.outgoing();
      assert.equal(second.content, 'A');
      assert.notEqual(second.uuid, first.uuid);
      reopened.fail(second.id, 'feishu-destination-disabled');
      assert.equal(reopened.outgoing(), undefined);
      assert.equal(reopened.scheduleHandled('occurrence'), true);
      assert.equal(reopened.enqueueSchedule(sessionId, 'next-occurrence', '下一次'), true);
    } finally { reopened.close(); otherApp.close(); }
  } finally { store.close(); }
});

test('upgrading a legacy binding preserves its pending reply and leaves unknown chat type unresolved', t => {
  const directory = temporaryDirectory(t);
  const store = new FeishuStore(directory, 'app');
  const origin = inbound('om_anchor');
  const sessionId = store.binding(origin.conversation);
  store.receive(origin);
  store.finish(store.ready()[0].id, '旧回复');
  const pending = store.outgoing();
  store.close();
  const legacy = new DatabaseSync(join(directory, 'messages.sqlite'));
  try {
    legacy.exec(`DROP INDEX outbox_schedule;
      ALTER TABLE outbox DROP COLUMN schedule_occurrence;
      ALTER TABLE inbox DROP COLUMN chat_type;
      DROP TABLE schedule_channel`);
  } finally { legacy.close(); }
  const before = Date.now();
  const upgraded = new FeishuStore(directory, 'app');
  try {
    assert.ok(upgraded.scheduleSince >= before);
    assert.equal(upgraded.outgoing().uuid, pending.uuid);
    assert.equal(upgraded.outgoing().scheduled, 0);
    const destination = upgraded.scheduleDestination(sessionId);
    assert.equal(destination.chatType, null);
    upgraded.sent(pending.id);
    assert.equal(upgraded.enqueueSchedule(sessionId, 'upgraded', '新结果'), true);
    assert.equal(upgraded.outgoing().chat_type, null);
    upgraded.rememberChatType(destination.inboxId, 'p2p');
    assert.equal(upgraded.outgoing().chat_type, 'p2p');
    assert.equal(upgraded.outgoing().message_id, origin.messageId);
  } finally { upgraded.close(); }
});

test('schedule creation requires the actual Feishu inbound message in the same bound session', t => {
  const directory = temporaryDirectory(t);
  const store = new FeishuStore(directory, 'app');
  try {
    const origin = inbound('om_origin'), other = inbound('om_other', 'omt_other');
    store.receive(origin);
    store.receive(other);
    for (const job of store.ready()) store.prepare(job.id, store.binding(job.conversation), 0);
    const session = store.binding(origin.conversation);
    // A crash after DSH recorded the prompt may leave admitted=0 in the Feishu inbox.
    assert.equal(store.scheduleSource(session, requestId('app', origin.messageId)), true);
    assert.equal(store.scheduleSource(session, requestId('another-app', origin.messageId)), false);
    assert.equal(store.scheduleSource(session, requestId('app', other.messageId)), false);
    assert.equal(store.scheduleSource(session, requestId('app', 'om_missing')), false);
    assert.equal(store.scheduleSource(session, 'web:om_origin'), false);
    assert.equal(store.scheduleSource(session), false);
  } finally { store.close(); }
});
