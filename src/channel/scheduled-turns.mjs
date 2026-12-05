import { truncateReply } from './messages.mjs';

// SessionController pages are chronological, with an exclusive backwards cursor.
// Read one turn at a time without activating a dormant scheduled Session.
async function* turns(sessions, sessionId, signal) {
  let beforeSeq;
  let events = [];
  do {
    signal.throwIfAborted();
    const page = await sessions.events({ address: { kind: 'session', sessionId }, beforeSeq, maxMessages: 100 }, signal);
    for (let i = page.records.length - 1; i >= 0; i--) {
      const { event } = page.records[i];
      events.push(event);
      if (event.type === 'turn/start') {
        yield events.reverse();
        events = [];
      }
    }
    if (!page.hasMore) break;
    const first = page.records[0]?.event.seq;
    if (!Number.isInteger(first) || (beforeSeq !== undefined && first >= beforeSeq)) throw new Error('dsh-history-cursor');
    beforeSeq = first;
  } while (true);
}

const contextSources = new Set(['runtime-context', 'time-context']);
const inputs = events => events.filter(event => event.type === 'user/message' && !contextSources.has(event.data.source?.kind));

// A receipt identifies a real reminder. DSH also marks task-management notices
// as kind=schedule, so never route on the source kind or prompt text alone.
async function completedResult(sessions, receipt, signal) {
  for await (const events of turns(sessions, receipt.targetSessionId, signal)) {
    const messages = inputs(events);
    const reminder = messages.find(({ data }) => data.id === receipt.messageId && data.source?.kind === 'schedule');
    if (reminder) {
      const turn = events[0].data.turn;
      const end = events.find(event => event.type === 'turn/end' && event.data.turn === turn);
      if (!end) return;
      if (messages.length !== 1) return { skip: true };
      if (end.data.reason.kind !== 'completed') return { text: '定时任务未完成，请在 DSH 工作区查看详情。' };
      const final = events.findLast(event => event.type === 'assistant/message' && event.data.turn === turn);
      const content = final?.data.message.content ?? [];
      const text = content.some(part => part.type === 'tool-call') ? '' :
        content.filter(part => part.type === 'text').map(part => part.text).join('').trim();
      return { text: text || '定时任务已完成，未生成文本回复。' };
    }
    if (events.some(event => event.type === 'agent/inbox/spliced' &&
      event.data.inserted?.some(message => message.id === receipt.messageId))) return;
  }
}

// A bound Session can also be used on the Web. Require the creation tool's
// receipt in a turn originating from an actual Feishu inbox record.
async function creationTarget(sessions, origin, task, store, signal) {
  for await (const events of turns(sessions, origin, signal)) {
    const messages = inputs(events);
    if (messages.length === 1 && messages[0].data.source?.kind === 'user'
        && store.scheduleSource(origin, messages[0].data.source.rpcId)) {
      for (const event of events) {
        if (event.type !== 'tool/call' || event.data.name !== 'schedule_create') continue;
        const result = events.find(row => row.type === 'tool/result' && row.data.message.toolCallId === event.data.callId);
        if (!result || result.data.message.isError) continue;
        const body = result.data.message.content.find(block => block.type === 'text')?.text;
        let created;
        try { created = JSON.parse(body); } catch { continue; }
        if (created?.id === task.id) return created.target;
      }
    }
    // Creation is committed between the tool call and its result within this turn.
    if (events[0].time < Date.parse(task.createdAt)) break;
  }
}

export class ScheduledTurns {
  constructor({ schedule, sessions, store }) {
    Object.assign(this, { schedule, sessions, store });
    this.latest = new Map();
    this.pending = new Map();
    this.origins = new Map();
  }

  async discover(task, signal) {
    const latest = task.lastDelivery;
    const previous = this.latest.get(task.id);
    if (!latest || latest.messageId === previous || Date.parse(latest.deliveredAt) < this.store.scheduleSince) return;
    let before;
    do {
      signal.throwIfAborted();
      const page = await this.schedule.history({ id: task.id, limit: 100, before });
      if (!page.records) throw new Error('schedule-history-unavailable');
      let reachedPrevious = false;
      for (const receipt of page.records) {
        if (receipt.messageId === previous || Date.parse(receipt.deliveredAt) < this.store.scheduleSince) {
          reachedPrevious = true;
          break;
        }
        if (!this.store.scheduleHandled(receipt.messageId)) {
          const pending = this.pending.get(receipt.messageId) ?? { receipt, taskIds: new Set() };
          pending.taskIds.add(task.id);
          this.pending.set(receipt.messageId, pending);
        }
      }
      if (reachedPrevious || !page.nextBefore) break;
      if (before === page.nextBefore) throw new Error('schedule-history-cursor');
      before = page.nextBefore;
    } while (true);
    this.latest.set(task.id, latest.messageId);
  }

  async destination(task, receipt, signal) {
    const target = receipt.targetSessionId;
    const origin = task.involvedSessionIds[0];
    if (!origin || !this.store.scheduleDestination(origin) ||
        task.involvedSessionIds.some(id => id !== origin && id !== target)) return;
    if (origin !== target && this.store.scheduleDestination(target)) return;
    if (!this.origins.has(task.id)) {
      const created = await creationTarget(this.sessions, origin, task, this.store, signal);
      // Missing history is not positive evidence of a routable origin.
      if (created) this.origins.set(task.id, created);
    }
    const created = this.origins.get(task.id);
    if (created?.kind === 'session' && origin === target && created.sessionId === target ||
        created?.kind === 'new_once' && created.sessionId === target ||
        created?.kind === 'new' && task.target.kind === 'new') return origin;
  }

  async poll(signal) {
    const catalog = await this.schedule.catalog();
    const tasks = new Map(catalog.map(task => [task.id, task]));
    for (const id of this.latest.keys()) {
      if (!tasks.has(id)) { this.latest.delete(id); this.origins.delete(id); }
    }
    let firstError;
    for (const task of catalog) {
      try { await this.discover(task, signal); }
      catch (error) { signal.throwIfAborted(); firstError ??= error; }
    }
    const pending = [...this.pending.values()].sort((a, b) => a.receipt.deliveredAt.localeCompare(b.receipt.deliveredAt));
    for (const { receipt, taskIds } of pending) {
      signal.throwIfAborted();
      try {
        const destinations = new Set();
        for (const id of taskIds) {
          const task = tasks.get(id);
          destinations.add(task && await this.destination(task, receipt, signal));
        }
        const [destination] = destinations;
        if (destinations.size === 1 && destination) {
          const result = await completedResult(this.sessions, receipt, signal);
          if (!result) continue;
          signal.throwIfAborted();
          if (!result.skip) this.store.enqueueSchedule(destination, receipt.messageId, truncateReply(result.text));
        }
        this.pending.delete(receipt.messageId);
      } catch (error) { signal.throwIfAborted(); firstError ??= error; }
    }
    if (firstError) throw firstError;
  }
}
