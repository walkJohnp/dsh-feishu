import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { readFeishuConfig } from '../src/config.mjs';
import { inboundMessage } from '../src/channel/messages.mjs';
import { FeishuStore } from '../src/channel/store.mjs';
import { FeishuEngine } from '../src/channel/engine.mjs';
import { DshBridge, requestId, turnResult } from '../src/channel/bridge.mjs';

const appId = 'cli_0123456789abcdef';
const config = () => readFeishuConfig({ appId, appSecret: 'test-only-secret', allowedOpenIds: ['ou_owner'] });
function event(id = 'om_a', overrides = {}) {
  return { sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: { message_id: id, chat_id: 'oc_chat', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '你好' }), ...overrides } };
}
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'business-feishu-'));
  const store = new FeishuStore(directory, appId);
  let engine;
  t.after(async () => { await engine?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { directory, store, engine(options = {}) {
    const { transport, ...overrides } = options;
    engine = new FeishuEngine({ config: config(), store, botOpenId: 'ou_bot',
      bridge: { run: async job => ({ text: `reply ${job.message_id}` }) },
      transport: { reply: async () => {}, addReadReceipt: async () => {}, ...transport }, ...overrides });
    return engine;
  } };
}
async function until(check, engine) {
  for (let i = 0; i < 300; i++) { engine?.pump(); if (await check()) return; await delay(5); }
  assert.fail('condition not reached');
}
function record(type, seq, data) { return { type: 'event', event: { type, seq, data } }; }
function completed(rpcId, text = '成功') {
  return [record('turn/start', 1, { turn: 1 }), record('user/message', 2, { source: { kind: 'user', rpcId } }),
    record('assistant/message', 3, { turn: 1, message: { content: [{ type: 'text', text }] } }),
    record('turn/end', 4, { turn: 1, reason: { kind: 'completed' } })];
}

test('Feishu configuration allows optional allowlists while validating IDs and host workspace subdirectory', () => {
  const root = join(tmpdir(), 'host-workspace');
  const input = { appId, appSecret: 'x' };
  assert.deepEqual(readFeishuConfig(input, root).allowedOpenIds, []);
  assert.deepEqual(readFeishuConfig(input, root).allowedChatIds, []);
  assert.throws(() => readFeishuConfig({ ...input, allowedOpenIds: ['bad-id'] }, root), /allowedOpenIds/);
  assert.throws(() => readFeishuConfig({ ...input, allowedChatIds: ['bad-chat'] }, root), /allowedChatIds/);
  assert.equal(readFeishuConfig(input, root).workspacePath, join(root, 'feishu'));
  assert.equal(readFeishuConfig({ ...input, workspacePath: 'bots/sales' }, root).workspacePath, join(root, 'bots', 'sales'));
  assert.equal(readFeishuConfig({ ...input, workspacePath: join(root, 'old-bot') }, root).workspacePath, join(root, 'old-bot'));
  for (const workspacePath of [root, join(tmpdir(), 'host-workspace-other'), '../outside']) {
    assert.throws(() => readFeishuConfig({ ...input, workspacePath }, root), /workspacePath/);
  }
  assert.throws(() => readFeishuConfig({ ...config(), domain: 'https://other.example' }), /domain/);
  assert.deepEqual(readFeishuConfig({ enabled: false }), { enabled: false });
});

test('new chat sessions use the host default agent preset and the configured workspace', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-feishu-workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspacePath = join(root, 'feishu');
  const created = [];
  const bridge = new DshBridge({
    list: async () => ({ items: created }),
    create: async input => { created.push(input); },
  }, { create: async ({ path }) => {
    assert.equal(path, workspacePath);
    return { workspace: { workspaceId: 'ws-feishu' } };
  } }, { workspacePath });
  await bridge.ensure('session-feishu', new AbortController().signal);
  await bridge.ensure('session-feishu', new AbortController().signal);
  assert.deepEqual(created, [{ sessionId: 'session-feishu', workspaceId: 'ws-feishu' }]);
});

test('owner checks apply to both direct and group messages; groups require bot mention and optional chat allowlist', () => {
  const restricted = { ...config(), allowedChatIds: ['oc_other'] };
  const unknown = event(); unknown.sender.sender_id.open_id = 'ou_stranger';
  assert.equal(inboundMessage(unknown, config(), 'ou_bot'), undefined);
  const group = event('om_group', { chat_type: 'group', mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }], content: '{"text":"@_user_1 你好"}' });
  // Empty allowedChatIds permits any group when an authorized user mentions the bot.
  assert.equal(inboundMessage(group, config(), 'ou_bot').text, '你好');
  // Non-empty allowedChatIds restricts group mentions to listed chats.
  assert.equal(inboundMessage(group, restricted, 'ou_bot'), undefined);
  assert.equal(inboundMessage({ ...group, sender: unknown.sender }, config(), 'ou_bot'), undefined);
  assert.equal(inboundMessage(event('om_no_mention', { chat_type: 'group' }), config(), 'ou_bot'), undefined);
});

test('unsupported and malformed inputs are handled without being admitted to the model', async t => {
  const f = fixture(t); let modelCalls = 0;
  const engine = f.engine({ bridge: { run: async () => { modelCalls++; } } });
  engine.receive(event('om_audio', { message_type: 'audio', content: '{"file_key":"file_audio"}' }));
  engine.receive(event('om_image', { message_type: 'image', content: '{"image_key":"../bad"}' }));
  await until(() => f.store.counts().inbox.some(row => row.status === 'done' && row.count === 2), engine);
  assert.equal(modelCalls, 0);
});

test('rich text keeps the title, links, and deduplicated attachments under the same group gate', () => {
  const group = event('om_post', { chat_type: 'group', thread_id: 'omt_topic', parent_id: 'om_parent',
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
    message_type: 'post', content: JSON.stringify({
      zh_cn: { title: '任务', content: [[{ tag: 'at', user_id: 'ou_bot' }, { tag: 'text', text: '对照 ' },
        { tag: 'a', text: '清单', href: 'https://example.test/list' }, { tag: 'img', image_key: 'img_a' },
        { tag: 'file', file_key: 'file_b' }]] },
      files: [{ file_key: 'file_b', file_name: '清单.csv' }, { file_key: 'folder_a', file_type: 'folder' }],
    }) });
  assert.equal(inboundMessage(group, { ...config(), allowedChatIds: ['oc_other'] }, 'ou_bot'), undefined);
  const result = inboundMessage(group, config(), 'ou_bot');
  assert.equal(result.text, '任务\n对照 清单 (https://example.test/list)');
  assert.deepEqual(result.attachments, [{ type: 'image', key: 'img_a' }, { type: 'file', key: 'file_b', name: '清单.csv' }]);
  assert.equal(result.parentMessageId, 'om_parent');
  assert.deepEqual(JSON.parse(result.conversation), ['oc_chat', 'ou_owner', 'omt_topic']);
});

test('durable inbox deduplication survives reopening and is scoped to the application', t => {
  const f = fixture(t), message = inboundMessage(event(), config(), 'ou_bot');
  assert.equal(f.store.receive(message), true);
  const reopened = new FeishuStore(f.directory, appId);
  try { assert.equal(reopened.receive(message), false); } finally { reopened.close(); }
  const other = new FeishuStore(f.directory, 'cli_fedcba9876543210');
  try { assert.equal(other.receive(message), true); } finally { other.close(); }
});

test('bindings remain stable across messages but separate users, chats and topics', t => {
  const f = fixture(t), a = inboundMessage(event(), config(), 'ou_bot');
  assert.equal(f.store.binding(a.conversation), f.store.binding(a.conversation));
  for (const conversation of [JSON.stringify(['oc_other', 'ou_owner', '']), JSON.stringify(['oc_chat', 'ou_other', '']), JSON.stringify(['oc_chat', 'ou_owner', 'omt_topic'])]) {
    assert.notEqual(f.store.binding(a.conversation), f.store.binding(conversation));
  }
});

test('an interrupted task reopens queued with its admitted receipt and original history cursor', t => {
  const f = fixture(t); f.store.receive(inboundMessage(event(), config(), 'ou_bot'));
  const job = f.store.ready()[0], sessionId = f.store.binding(job.conversation);
  f.store.prepare(job.id, sessionId, 42); f.store.admitted(job.id); f.store.running(job.id);
  const recovered = new FeishuStore(f.directory, appId);
  try {
    const next = recovered.ready()[0];
    assert.equal(next.id, job.id); assert.equal(next.session_id, sessionId);
    assert.equal(next.base_cursor, 42); assert.equal(next.admitted, 1);
    assert.deepEqual(recovered.counts().outbox, []);
  } finally { recovered.close(); }
});

test('upgrading the persisted SQLite database preserves pending messages and their UUIDs', t => {
  const directory = mkdtempSync(join(tmpdir(), 'business-feishu-upgrade-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const current = new FeishuStore(directory, appId);
  current.receive(inboundMessage(event(), config(), 'ou_bot'));
  const job = current.ready()[0];
  current.inputRequired(job.id, '请确认');
  current.running(job.id);
  const previous = current.outgoing();
  current.close();
  const legacy = new DatabaseSync(join(directory, 'messages.sqlite'));
  legacy.exec(`DROP INDEX inbox_receipts_due;
    ALTER TABLE inbox DROP COLUMN attachments;
    ALTER TABLE inbox DROP COLUMN parent_message_id;
    ALTER TABLE inbox DROP COLUMN receipt_due_at;
    ALTER TABLE inbox DROP COLUMN receipt_attempts;
    ALTER TABLE outbox DROP COLUMN format`);
  legacy.close();
  const upgraded = new FeishuStore(directory, appId);
  try {
    assert.equal(upgraded.ready()[0].attachments, '[]');
    assert.equal(upgraded.ready()[0].parent_message_id, null);
    assert.equal(upgraded.pendingReceipt(Date.now()), undefined);
    assert.equal(upgraded.outgoing().format, 'text');
    assert.equal(upgraded.outgoing().uuid, previous.uuid);
  } finally { upgraded.close(); }
});

test('message intake returns with durable state while model execution is still pending', async t => {
  const f = fixture(t); let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const engine = f.engine({ bridge: { run: async () => { await blocked; return { text: '完成' }; } } });
  assert.equal(engine.receive(event()), true);
  assert.equal(f.store.ready().length, 1);
  assert.equal(engine.receive(event()), false);
  release(); await until(() => f.store.counts().inbox.some(row => row.status === 'done'), engine);
});

test('only accepted messages get a receipt, even when their model turn has to wait', async t => {
  const f = fixture(t), receipts = [], turns = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const engine = f.engine({ bridge: { run: async job => {
    turns.push(job.message_id);
    if (job.message_id === 'om_first') await blocked;
    return { text: '完成' };
  } }, transport: { async addReadReceipt(id) {
    assert.ok(f.store.db.prepare('SELECT 1 FROM inbox WHERE message_id=?').get(id));
    receipts.push(id);
  } } });
  const denied = event('om_denied');
  denied.sender.sender_id.open_id = 'ou_other';
  try {
    assert.equal(engine.receive(denied), false);
    assert.equal(engine.receive(event('om_first')), true);
    assert.equal(engine.receive(event('om_second')), true);
    assert.equal(engine.receive(event('om_second')), false);
    await until(() => receipts.length === 2, engine);
    assert.deepEqual(receipts, ['om_first', 'om_second']);
    assert.deepEqual(turns, ['om_first']);
  } finally { release(); }
});

test('an unsent receipt survives restart and can retry after the normal reply is delivered', async t => {
  const f = fixture(t), receipts = [], replies = [];
  f.store.receive(inboundMessage(event(), config(), 'ou_bot'));
  const reopened = new FeishuStore(f.directory, appId);
  try {
    const engine = new FeishuEngine({ config: config(), store: reopened, botOpenId: 'ou_bot',
      bridge: { run: async () => ({ text: '完成' }) }, transport: {
        async addReadReceipt(id) {
          receipts.push(id);
          if (receipts.length === 1) throw new Error('temporary');
        },
        async reply(id) { replies.push(id); },
      } });
    try {
      await until(() => replies.length === 1, engine);
      assert.deepEqual(receipts, ['om_a']);
      reopened.db.prepare('UPDATE inbox SET receipt_due_at=0').run();
      await until(() => receipts.length === 2, engine);
      assert.deepEqual(receipts, ['om_a', 'om_a']);
      assert.deepEqual(replies, ['om_a']);
      assert.equal(reopened.pendingReceipt(Infinity), undefined);
    } finally { await engine.stop(); }
  } finally { reopened.close(); }
});

test('permanent receipt errors are visible in status while normal replies continue', async t => {
  const f = fixture(t), replies = [];
  let status;
  const engine = f.engine({ onStatus: value => { status = value; }, transport: {
    async addReadReceipt() {
      throw Object.assign(new Error('permission missing'), { code: 'feishu-99991672', retryable: false });
    },
    async reply(id) { replies.push(id); },
  } });
  engine.receive(event());
  await until(() => replies.length === 1 && status?.readReceiptError, engine);
  assert.equal(status.readReceiptError, 'feishu-99991672');
  assert.equal(f.store.pendingReceipt(Infinity), undefined);
});

test('messages in one conversation execute serially while another chat can progress', async t => {
  const f = fixture(t), order = []; let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const engine = f.engine({ bridge: { run: async job => {
    order.push(job.message_id); if (job.message_id === 'om_first') await blocked; return { text: '完成' };
  } } });
  engine.receive(event('om_first')); engine.receive(event('om_second')); engine.receive(event('om_other', { chat_id: 'oc_other' }));
  await until(() => order.includes('om_other'), engine);
  assert.deepEqual(order, ['om_first', 'om_other']);
  release(); await until(() => order.includes('om_second'), engine);
});

test('outgoing retries preserve UUID and do not repeat the model task', async t => {
  const f = fixture(t), sends = []; let modelCalls = 0;
  const engine = f.engine({ bridge: { run: async () => { modelCalls++; return { text: '完成' }; } },
    transport: { reply: async (...args) => { sends.push(args); if (sends.length === 1) throw new Error('temporary'); } } });
  engine.receive(event()); await until(() => sends.length === 1, engine);
  f.store.db.prepare('UPDATE outbox SET available_at=0').run();
  await until(() => sends.length === 2, engine);
  assert.equal(sends[0][2], sends[1][2]); assert.equal(modelCalls, 1);
});

test('a rejected Markdown reply persists the text fallback, and ambiguous retries retain its thread and UUID', async t => {
  const f = fixture(t), sends = [];
  f.store.receive(inboundMessage(event('om_topic', { thread_id: 'omt_topic' }), config(), 'ou_bot'));
  f.store.finish(f.store.ready()[0].id, '## 结果\n\n**已完成**');
  const engine = f.engine({ transport: { reply: async (...args) => {
    sends.push(args);
    if (sends.length === 1) throw Object.assign(new Error('invalid post'), { code: 'feishu-230001' });
    if (sends.length === 2) throw new Error('ambiguous response');
  } } });
  await engine.send();
  assert.equal(f.store.outgoing().format, 'text');
  await engine.send();
  f.store.db.prepare('UPDATE outbox SET available_at=0').run();
  await engine.send();
  assert.deepEqual(sends.map(args => args[3]), [
    { format: 'post', inThread: true }, { format: 'text', inThread: true }, { format: 'text', inThread: true },
  ]);
  assert.notEqual(sends[0][2], sends[1][2]);
  assert.equal(sends[1][2], sends[2][2]);
  assert.equal(f.store.counts().outbox[0].status, 'sent');
});

test('an ambiguous send beyond the Feishu idempotency window is not resent', async t => {
  const f = fixture(t); let sends = 0;
  f.store.receive(inboundMessage(event(), config(), 'ou_bot'));
  f.store.finish(f.store.ready()[0].id, '完成');
  f.store.db.prepare('UPDATE outbox SET created_at=0').run();
  const engine = f.engine({ transport: { reply: async () => { sends++; } } });
  await engine.send();
  assert.equal(sends, 0); assert.equal(f.store.counts().outbox[0].status, 'uncertain');
});

test('scheduled results start a message in the original chat, or reply within the original thread', async t => {
  const f = fixture(t);
  const cfg = { ...config(), allowedChatIds: ['oc_group'] };
  const dm = inboundMessage(event(), cfg, 'ou_bot');
  const group = inboundMessage(event('om_thread', { chat_id: 'oc_group', chat_type: 'group',
    thread_id: 'omt_topic', mentions: [{ id: { open_id: 'ou_bot' } }] }), cfg, 'ou_bot');
  const sent = [], replies = [];
  const engine = f.engine({ config: cfg, transport: {
    sendToChat: async (...args) => sent.push(args),
    reply: async (...args) => replies.push(args),
  } });
  for (const message of [dm, group]) {
    f.store.receive(message);
    const session = f.store.binding(message.conversation);
    f.store.enqueueSchedule(session, 'reminder-' + session, '天气提醒');
    await engine.send();
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'oc_chat');
  assert.equal(sent[0][1], '天气提醒');
  assert.equal(replies.length, 1);
  assert.equal(replies[0][0], 'om_thread');
  assert.equal(replies[0][3].inThread, true);
});

test('scheduled delivery checks current access and verifies ambiguous chats when allowedChatIds is set', async t => {
  const f = fixture(t), cfg = { ...config(), allowedChatIds: ['oc_allowed_group'] }, checked = [], sent = [];
  const engine = f.engine({ config: cfg, transport: {
    chatType: async id => { checked.push(id); return id === 'oc_dm' ? 'p2p' : 'group'; },
    sendToChat: async id => sent.push(id),
  } });
  for (const id of ['dm', 'former_group', 'former_owner']) {
    const message = inboundMessage(event('om_' + id, { chat_id: 'oc_' + id }), cfg, 'ou_bot');
    delete message.chatType;
    f.store.receive(message);
    f.store.enqueueSchedule(f.store.binding(message.conversation), id, '天气提醒');
    if (id === 'former_owner') cfg.allowedOpenIds = [];
    await engine.send();
  }
  assert.deepEqual(sent, ['oc_dm']);
  assert.deepEqual(checked, ['oc_dm', 'oc_former_group']);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM outbox WHERE error='feishu-schedule-destination-denied'").get().n, 2);
});

test('first-DM pairing binds the claiming open_id without manual configuration and survives restart', async t => {
  const f = fixture(t);
  const unpairedConfig = readFeishuConfig({ appId, appSecret: 'test-only-secret' });
  const statuses = [], replies = [];
  let modelCalls = 0;
  const engine = f.engine({
    config: unpairedConfig,
    onStatus: value => statuses.push(value),
    bridge: { run: async job => { modelCalls++; return { text: `ok:${job.text}` }; } },
    transport: { reply: async (...args) => replies.push(args), addReadReceipt: async () => {} },
  });
  engine.pump();
  const initial = statuses.at(-1);
  assert.equal(initial.pairingRequired, true);
  assert.match(initial.pairingCode, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);

  // Normal messages, wrong codes, and group claims are all rejected before pairing.
  assert.equal(engine.receive(event('om_before')), false);
  assert.equal(engine.receive(event('om_wrong', { content: JSON.stringify({ text: 'WRONG-CODE1' }) })), false);
  assert.equal(engine.receive(event('om_group_claim', {
    chat_type: 'group', mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
    content: JSON.stringify({ text: initial.pairingCode }),
  })), false);
  assert.equal(modelCalls, 0);

  // Sending the one-time code in DM (case-insensitive with surrounding whitespace) claims ownership.
  assert.equal(engine.receive(event('om_claim', {
    content: JSON.stringify({ text: `  ${initial.pairingCode.toLowerCase()}  ` }),
  })), true);
  await until(() => replies.length === 1, engine);
  assert.equal(modelCalls, 0);
  assert.match(replies[0][1], /配对成功/);
  assert.equal(statuses.at(-1).pairingRequired, undefined);
  assert.equal(statuses.at(-1).pairingCode, undefined);

  // Another user cannot reuse the code or chat with the bot.
  const stranger = event('om_stranger', { content: JSON.stringify({ text: initial.pairingCode }) });
  stranger.sender.sender_id.open_id = 'ou_stranger';
  assert.equal(engine.receive(stranger), false);

  // Paired user can now chat in DM and mention the bot in any group without configuring allowedChatIds.
  assert.equal(engine.receive(event('om_after', { content: JSON.stringify({ text: '继续' }) })), true);
  assert.equal(engine.receive(event('om_group_after', {
    chat_id: 'oc_any_group', chat_type: 'group',
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
    content: JSON.stringify({ text: '@_user_1 群里你好' }),
  })), true);
  await until(() => replies.length === 3, engine);
  assert.equal(modelCalls, 2);

  // Reopening the database keeps the paired user and does not require pairing again.
  const reopened = new FeishuStore(f.directory, appId);
  try {
    assert.deepEqual(reopened.authorizedOpenIds(), ['ou_owner']);
    const restarted = new FeishuEngine({ config: unpairedConfig, store: reopened, botOpenId: 'ou_bot',
      bridge: { run: async () => ({ text: 'ok' }) }, transport: { reply: async () => {}, addReadReceipt: async () => {} } });
    try {
      assert.equal(restarted.pairingCode, undefined);
    } finally { await restarted.stop(); }
  } finally { reopened.close(); }
});

test('Unicode replies are split without breaking surrogate pairs', t => {
  const f = fixture(t), text = '😀'.repeat(1600);
  f.store.receive(inboundMessage(event(), config(), 'ou_bot')); f.store.finish(f.store.ready()[0].id, text);
  const parts = f.store.db.prepare('SELECT content FROM outbox ORDER BY id').all();
  assert.equal(parts.map(row => row.content).join(''), text); assert.equal(Array.from(parts[0].content).length, 1500);
});

test('long Markdown keeps code fences and each encoded Feishu post fits the request limit', t => {
  const f = fixture(t);
  f.store.receive(inboundMessage(event(), config(), 'ou_bot'));
  f.store.finish(f.store.ready()[0].id, '\x60\x60\x60js\n' + 'console.log("好");\n'.repeat(400) + '\x60\x60\x60');
  const parts = f.store.db.prepare('SELECT content,format FROM outbox ORDER BY id').all();
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.equal(part.format, 'post');
    assert.match(part.content, /^\x60\x60\x60js\n[\s\S]+\n\x60\x60\x60$/);
    const content = JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: part.content }]] } });
    assert.ok(Buffer.byteLength(JSON.stringify({ content })) < 30000);
  }
});

test('only the turn containing this Feishu request is returned, excluding tool arguments and later turns', () => {
  const events = [...completed('request-a', 'first'), ...completed('request-b', 'other').map(row => ({ ...row,
    event: { ...row.event, seq: row.event.seq + 4, data: { ...row.event.data, ...(row.event.data.turn ? { turn: 2 } : {}) } } }))];
  assert.deepEqual(turnResult(events, 'request-a'), { text: 'first' });
  assert.equal(turnResult(events, 'absent'), undefined);
});

test('recovery after prompt admission retries the exact DSH request id and original session', async t => {
  const f = fixture(t); f.store.receive(inboundMessage(event(), config(), 'ou_bot'));
  const job = f.store.ready()[0], sessionId = f.store.binding(job.conversation);
  f.store.prepare(job.id, sessionId, 0);
  const receipts = new Set([requestId(appId, job.message_id)]), submissions = [];
  const session = { list: async () => ({ items: [{ sessionId }] }), prompt: async request => {
    submissions.push(request); receipts.add(request.requestId); return { accepted: true };
  }, wait: async () => ({ reason: 'idle', state: { cursor: 4 } }),
  events: async () => ({ records: completed(requestId(appId, job.message_id)), hasMore: false }) };
  const bridge = new DshBridge(session, {}, config());
  assert.deepEqual(await bridge.run(f.store.get(job.id), f.store, new AbortController().signal), { text: '成功' });
  assert.equal(receipts.size, 1); assert.equal(submissions[0].sessionId, sessionId);
});

test('persisted Feishu attachments become native DSH upload receipts and the quoted text is included', async t => {
  const f = fixture(t), uploads = [], prompts = [];
  const message = event('om_post', { parent_id: 'om_parent', message_type: 'post', content: JSON.stringify({
    title: '对照附件', content: [[{ tag: 'img', image_key: 'img_photo' }, { tag: 'file', file_key: 'file_csv', file_name: '列表.csv' }]],
  }) });
  f.store.receive(inboundMessage(message, config(), 'ou_bot'));
  const reopened = new FeishuStore(f.directory, appId);
  try {
    const job = reopened.ready()[0], sessionId = reopened.binding(job.conversation);
    const session = { list: async () => ({ items: [{ sessionId }] }), state: async () => ({ cursor: 0 }),
      prompt: async request => { prompts.push(request); return { accepted: true }; },
      wait: async () => ({ reason: 'idle', state: { cursor: 4 } }),
      events: async () => ({ records: completed(requestId(appId, job.message_id)), hasMore: false }) };
    const image = Buffer.from('89504e470d0a1a0a', 'hex');
    const transport = { download: async (messageId, attachment) => {
      assert.equal(messageId, job.message_id);
      return Readable.from([attachment.type === 'image' ? image : Buffer.from('a,b\n1,2')]);
    }, parentMessage: async (messageId, chatId) => {
      assert.equal(messageId, 'om_parent'); assert.equal(chatId, 'oc_chat');
      return { msg_type: 'text', body: { content: '{"text":"原问题"}' } };
    } };
    const fileUploads = {
      async uploadImageStream(input) {
        uploads.push(input); assert.deepEqual(input.data, [image]);
        return { receiptId: 'image-receipt' };
      },
      async uploadStream(input) {
        uploads.push(input);
        for await (const bytes of input.data) assert.equal(bytes.toString(), 'a,b\n1,2');
        return { receiptId: 'file-receipt' };
      },
    };
    const bridge = new DshBridge(session, {}, config(), { transport, fileUploads });
    assert.deepEqual(await bridge.run(job, reopened, new AbortController().signal), { text: '成功' });
    assert.deepEqual(prompts[0].content, [
      { type: 'text', text: '对照附件\n\n飞书引用消息\n"原问题"' },
      { type: 'file', receiptId: 'image-receipt' }, { type: 'file', receiptId: 'file-receipt' },
    ]);
    assert.equal(uploads[0].mediaType, 'image/png');
    assert.equal(uploads[1].name, '列表.csv');
    assert.ok(uploads.every(input => input.sessionId === sessionId));
  } finally { reopened.close(); }
});

test('attachment recovery uses the existing DSH receipt without downloading again', async t => {
  const f = fixture(t);
  f.store.receive(inboundMessage(event('om_image', { message_type: 'image', content: '{"image_key":"img_photo"}' }), config(), 'ou_bot'));
  const job = f.store.ready()[0], sessionId = f.store.binding(job.conversation), rpcId = requestId(appId, job.message_id);
  f.store.prepare(job.id, sessionId, 0);
  const session = { list: async () => ({ items: [{ sessionId }] }),
    state: async () => ({ cursor: 4 }), wait: async () => ({ reason: 'idle', state: { cursor: 4 } }),
    events: async () => ({ records: completed(rpcId), hasMore: false }) };
  const bridge = new DshBridge(session, {}, config());
  assert.deepEqual(await bridge.run(f.store.get(job.id), f.store, new AbortController().signal), { text: '成功' });
  assert.equal(f.store.get(job.id).admitted, 1);
});

test('an oversize attachment is never admitted without user text', async t => {
  const f = fixture(t);
  f.store.receive(inboundMessage(event('om_file', { message_type: 'file', content: '{"file_key":"file_large"}' }), config(), 'ou_bot'));
  const job = f.store.ready()[0], sessionId = f.store.binding(job.conversation);
  const chunk = Buffer.alloc(1024 * 1024), stream = Readable.from(Array(21).fill(chunk));
  const session = { list: async () => ({ items: [{ sessionId }] }), state: async () => ({ cursor: 0 }) };
  const transport = { download: async () => stream };
  const fileUploads = { async uploadStream({ data }) {
    await assert.rejects(async () => { for await (const _ of data) { /* consume stream */ } }, /too-large/);
    throw new Error('upload-failed');
  } };
  const bridge = new DshBridge(session, {}, config(), { transport, fileUploads });
  const result = await bridge.run(job, f.store, new AbortController().signal);
  assert.equal(result.error, 'feishu-attachments-unavailable');
  assert.equal(f.store.get(job.id).admitted, 0);
  assert.ok(stream.destroyed);
});

test('history pagination walks past a later turn start to cover the active turn at baseCursor', async () => {
  const rpcId = requestId(appId, 'om_spliced');
  const all = [
    record('turn/start', 1, { turn: 1 }),
    record('user/message', 2, { source: { kind: 'user', rpcId: 'web:earlier' } }),
    record('user/message', 5, { source: { kind: 'user', rpcId } }),
    record('assistant/message', 6, { turn: 1, message: { content: [{ type: 'text', text: '合入回复' }] } }),
    record('turn/end', 7, { turn: 1, reason: { kind: 'completed' } }),
    record('turn/start', 8, { turn: 2 }),
  ];
  const session = {
    events: async ({ beforeSeq, throughSeq }) => {
      const visible = all.filter(row => row.event.seq <= throughSeq && (beforeSeq === undefined || row.event.seq < beforeSeq));
      const slice = visible.slice(-4);
      return { records: slice, hasMore: visible.length > slice.length };
    },
  };
  const bridge = new DshBridge(session, {}, config());
  // Page 1 returns seq 5..8 (first=5 > baseCursor=4); page 2 returns seq 1..4 (includes turn 1 start).
  // Even with baseCursor=5 where page 1 already has first=5 <= baseCursor and turn 2's turn/start at seq 8,
  // records() must still paginate back to seq 1 to pick up turn 1's turn/start.
  const records = await bridge.records('session-a', 5, 8, new AbortController().signal);
  assert.deepEqual(turnResult(records, rpcId), { text: '合入回复' });
});

test('wait loop advances afterSeq and skips rescanning history when cursor is unchanged', async t => {
  const f = fixture(t);
  f.store.receive(inboundMessage(event('om_wait'), config(), 'ou_bot'));
  const job = f.store.ready()[0], sessionId = f.store.binding(job.conversation);
  const rpcId = requestId(appId, job.message_id);
  const waits = [];
  let eventCalls = 0;
  const session = {
    list: async () => ({ items: [{ sessionId }] }),
    state: async () => ({ cursor: 0 }),
    prompt: async () => ({ accepted: true }),
    wait: async input => {
      waits.push(input.afterSeq);
      if (waits.length === 1) return { reason: 'timeout', state: { cursor: 2 } };
      if (waits.length === 2) return { reason: 'timeout', state: { cursor: 2 } };
      return { reason: 'idle', state: { cursor: 4 } };
    },
    events: async ({ throughSeq }) => {
      eventCalls++;
      return { records: completed(rpcId).filter(row => row.event.seq <= throughSeq), hasMore: false };
    },
  };
  const bridge = new DshBridge(session, {}, config());
  const result = await bridge.run(job, f.store, new AbortController().signal);
  assert.deepEqual(result, { text: '成功' });
  assert.deepEqual(waits, [0, 2, 2]);
  assert.equal(eventCalls, 2);
});
