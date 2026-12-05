import test from 'node:test';
import assert from 'node:assert/strict';
import { ScheduledTurns } from '../src/channel/scheduled-turns.mjs';

const signal = new AbortController().signal;
const iso = n => new Date(n).toISOString();
const text = value => ({ type: 'text', text: value });
const event = (type, data) => ({ type, data });
const user = (id, source) => event('user/message', { id, source });
const assistant = (content, turn = 1) => event('assistant/message', { turn, message: { content } });
const start = () => event('turn/start', { turn: 1 });
const end = (reason = 'completed') => event('turn/end', { turn: 1, reason: { kind: reason } });
const receipt = (messageId, targetSessionId = 'chat', time = 10) => ({ messageId, targetSessionId, deliveredAt: iso(time), scheduledAt: iso(time) });
const task = (id, lastDelivery, origin = 'chat', target = { kind: 'session', sessionId: lastDelivery.targetSessionId }) => ({
  id, createdAt: iso(1), target, lastDelivery, involvedSessionIds: [origin], status: 'ended',
});
const scheduleTurn = id => [start(), user(id, { kind: 'schedule' }), assistant([text('结果')]), end()];
const createEvents = (id, target, rpcId) => [
  start(), user('message', { kind: 'user', rpcId }), event('tool/call', { name: 'schedule_create', callId: 'call' }),
  event('tool/result', { message: { toolCallId: 'call', content: [text(JSON.stringify({ id, target }))] } }), end(),
];
const directCreation = (id, rpcId = 'feishu:app:user') => createEvents(id, { kind: 'session', sessionId: 'chat' }, rpcId);

function fixture(tasks, histories, logs) {
  const sent = [], known = new Set(), calls = [];
  const store = {
    appId: 'app', scheduleSince: 2,
    scheduleDestination: id => id === 'chat' && { chatId: 'c1' },
    scheduleSource: (id, rpcId) => id === 'chat' && rpcId === 'feishu:app:user',
    scheduleHandled: id => known.has(id),
    enqueueSchedule(sessionId, id, result) { known.add(id); sent.push([sessionId, id, result]); },
  };
  const schedule = {
    catalog: async () => tasks,
    history: async ({ id, before }) => {
      calls.push(id);
      const rows = histories[id];
      const offset = before ? rows.findIndex(row => row.messageId === before) + 1 : 0;
      const item = rows[offset];
      return { records: item ? [item] : [], nextBefore: rows[offset + 1] && item.messageId };
    },
  };
  const sessions = {
    events: async ({ address: { sessionId }, beforeSeq }, signal) => {
      signal.throwIfAborted();
      if (logs[sessionId] instanceof Error) throw logs[sessionId];
      const events = logs[sessionId].map((entry, seq) => ({ event: { time: seq, seq, ...entry } }));
      const limit = beforeSeq ?? events.length;
      return { records: events.slice(Math.max(0, limit - 3), limit), hasMore: limit > 3 };
    },
  };
  return { store, sent, calls, make: () => new ScheduledTurns({ store, schedule, sessions }) };
}

test('forwards only the final text of a native scheduled turn once, including after reconnection', async () => {
  const recent = receipt('occurrence'), old = receipt('pre-upgrade', 'chat', 1);
  const logs = { chat: [
    ...directCreation('weather'), ...scheduleTurn('pre-upgrade'), start(), user('notice', { kind: 'schedule' }), assistant([text('管理通知')]), end(),
    start(), user('occurrence', { kind: 'schedule' }), user('snapshot', { kind: 'runtime-context' }),
    user('clock', { kind: 'time-context', form: 'snapshot' }),
    assistant([text('正在查询'), { type: 'tool-call', name: 'web_fetch' }]),
    event('tool/result', { message: { content: [text('工具返回值')] } }),
    assistant([{ type: 'thinking', text: '推理' }, text('广州明天天气')]),
  ] };
  const f = fixture([task('weather', recent)], { weather: [recent, old] }, logs);
  const observer = f.make();
  await observer.poll(signal);
  assert.deepEqual(f.sent, []);
  logs.chat.push(end());
  await observer.poll(signal);
  await observer.poll(signal);
  assert.equal(f.calls.length, 2, 'unchanged catalog does not rescan history');
  await f.make().poll(signal);
  assert.deepEqual(f.sent, [['chat', 'occurrence', '广州明天天气']]);
});

test('recovers missed receipts in order and isolates user inputs mixed into a scheduled turn', async () => {
  const r1 = receipt('first'), r2 = receipt('mixed', 'chat', 15), r3 = receipt('latest', 'chat', 20);
  const logs = { chat: [...directCreation('t'), ...scheduleTurn('first'), start(), user('mixed', { kind: 'schedule' }),
    user('chat', { kind: 'user', rpcId: 'feishu:app:chat' }), assistant([text('私人对话')]), end(),
    start(), user('latest', { kind: 'schedule' }), end('error')] };
  const f = fixture([task('t', r3)], { t: [r3, r2, r1] }, logs);
  await f.make().poll(signal);
  assert.deepEqual(f.sent, [['chat', 'first', '结果'], ['chat', 'latest', '定时任务未完成，请在 DSH 工作区查看详情。']]);
});

test('a task created on the Web in a bound Session is not forwarded even with a Feishu-shaped request ID', async () => {
  for (const rpcId of ['browser:user', 'feishu:app:not-in-inbox']) {
    const r = receipt('web-occurrence');
    const f = fixture([task('web-task', r)], { 'web-task': [r] },
      { chat: [...directCreation('web-task', rpcId), ...scheduleTurn('web-occurrence')] });
    await f.make().poll(signal);
    assert.deepEqual(f.sent, []);
  }
});

test('independent new and new_once sessions require the recorded creation tool result in their bound origin', async () => {
  for (const kind of ['new', 'new_once']) {
    const created = kind === 'new' ? { kind } : { kind, sessionId: 'job' };
    const current = kind === 'new' ? { kind } : { kind: 'session', sessionId: 'job' };
    for (const [rpcId, resultTarget, expected] of [
      ['feishu:app:user', created, 1], ['browser:user', created, 0], ['feishu:app:user', { kind: 'session', sessionId: 'other' }, 0],
    ]) {
      const r = receipt('occ', 'job');
      const f = fixture([task('t', r, 'chat', current)], { t: [r] }, {
        chat: createEvents('t', resultTarget, rpcId), job: scheduleTurn('occ'),
      });
      await f.make().poll(signal);
      assert.equal(f.sent.length, expected);
      if (expected) assert.equal(f.sent[0][0], 'chat');
    }
  }
});

test('a broken independent session does not block another completed receipt', async () => {
  const independent = receipt('broken', 'other'), good = receipt('good', 'chat', 15);
  const f = fixture([task('independent', independent, 'chat', { kind: 'new' }), task('direct', good)],
    { independent: [independent], direct: [good] }, { chat: [...createEvents('independent', { kind: 'new' }, 'feishu:app:user'),
      ...directCreation('direct'), ...scheduleTurn('good')], other: new Error('session unavailable') });
  await assert.rejects(f.make().poll(signal), /session unavailable/);
  assert.deepEqual(f.sent, [['chat', 'good', '结果']]);
});

test('oversized scheduled turn results are truncated to the same limit as interactive replies', async () => {
  const r = receipt('huge');
  const huge = '字'.repeat(60050);
  const f = fixture([task('report', r)], { report: [r] }, {
    chat: [...directCreation('report'), start(), user('huge', { kind: 'schedule' }), assistant([text(huge)]), end()],
  });
  await f.make().poll(signal);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0][2].startsWith('字'.repeat(60000)));
  assert.match(f.sent[0][2], /回复较长/);
});
