import { generatePairingCode, inboundMessage, pairingClaim, threadIdPattern, truncateReply } from './messages.mjs';

export const errorCode = error => typeof error?.code === 'string' && /^[\w-]{1,80}$/.test(error.code) ? error.code : 'operation-failed';
const formatErrors = new Set(['feishu-230001', 'feishu-230099']);
const receiptLifetime = 2 * 60000;
const receiptRetryDelay = 5000;
const receiptAttemptLimit = 3;

export class FeishuEngine {
  constructor({ config, store, bridge, transport, scheduledTurns, botOpenId, onStatus = () => {} }) {
    Object.assign(this, { config, store, bridge, transport, scheduledTurns, botOpenId, onStatus });
    this.running = new Map(); this.sending = undefined; this.sendingReceipt = undefined; this.stopped = false;
    this.abort = new AbortController();
    this.nextSchedulePoll = 0;
    this.pairingCode = this.allowedOpenIds().length ? undefined : generatePairingCode();
  }
  allowedOpenIds() {
    return this.config.allowedOpenIds.length ? this.config.allowedOpenIds : this.store.authorizedOpenIds();
  }
  receive(event) {
    if (this.stopped) return false;
    if (this.pairingCode) {
      const claim = pairingClaim(event, this.pairingCode);
      if (!claim) return false;
      const claimed = this.store.claimPairing(claim);
      this.pairingCode = undefined;
      if (claimed) queueMicrotask(() => this.pump());
      return claimed;
    }
    const message = inboundMessage(event, { ...this.config, allowedOpenIds: this.allowedOpenIds() }, this.botOpenId);
    if (!message) return false;
    const inserted = this.store.receive(message);
    if (inserted) queueMicrotask(() => this.pump());
    return inserted;
  }
  start() {
    this.timer = setInterval(() => this.pump(), 1000); this.timer.unref(); this.pump();
  }
  pump() {
    if (this.stopped) return;
    if (this.scheduledTurns && !this.polling && Date.now() >= this.nextSchedulePoll) {
      this.polling = this.scheduledTurns.poll(this.abort.signal)
        .then(() => { this.scheduleError = undefined; this.lastScheduleCheckAt = new Date().toISOString(); })
        .catch(error => { this.scheduleError = errorCode(error); })
        .finally(() => { this.polling = undefined; this.nextSchedulePoll = Date.now() + 5000; });
    }
    if (!this.sendingReceipt) this.sendingReceipt = this.sendReceipt().finally(() => { this.sendingReceipt = undefined; });
    for (const job of this.store.ready(4 - this.running.size)) {
      if (this.running.has(job.id)) continue;
      this.store.running(job.id);
      const task = this.process(job).finally(() => {
        this.running.delete(job.id);
        if (!this.stopped) queueMicrotask(() => this.pump());
      });
      this.running.set(job.id, task);
    }
    if (!this.sending) this.sending = this.send().finally(() => { this.sending = undefined; });
    this.onStatus({ ...this.store.counts(),
      ...(this.pairingCode ? { pairingRequired: true, pairingCode: this.pairingCode } : {}),
      readReceiptError: this.readReceiptError,
      lastScheduleCheckAt: this.lastScheduleCheckAt, scheduleError: this.scheduleError });
  }
  async process(job) {
    try {
      const result = job.notice ? { text: job.notice } : await this.bridge.run(job, this.store, this.abort.signal);
      if (this.stopped) { this.store.requeue(job.id); return; }
      this.store.finish(job.id, truncateReply(result.text), result.error || null);
    } catch (error) {
      if (this.abort.signal.aborted) this.store.requeue(job.id);
      else this.store.finish(job.id, '任务未能完成，请在 DSH 网页查看详情。', errorCode(error));
    }
  }
  async send() {
    const row = this.store.outgoing();
    if (!row) return;
    // An older unacknowledged send is ambiguous after Feishu's UUID deduplication window.
    if (Date.now() - row.created_at >= 55 * 60000) { this.store.expire(row.id); return; }
    try {
      const inThread = threadIdPattern.test(JSON.parse(row.conversation)[2] ?? '');
      if (row.scheduled && !await this.canSendSchedule(row)) {
        this.store.fail(row.id, 'feishu-schedule-destination-denied');
        return;
      }
      if (this.stopped) return;
      if (row.scheduled && !inThread) {
        await this.transport.sendToChat(row.chat_id, row.content, row.uuid, { format: row.format });
      } else {
        await this.transport.reply(row.message_id, row.content, row.uuid, { format: row.format, inThread });
      }
      this.store.sent(row.id);
    } catch (error) {
      const code = errorCode(error);
      if (row.format === 'post' && row.attempts === 0 && formatErrors.has(code)) this.store.fallbackToText(row.id);
      else this.store.retry(row.id, code);
    }
  }
  async canSendSchedule(row) {
    if (!this.allowedOpenIds().includes(row.open_id)) return false;
    if (!this.config.allowedChatIds.length) return true;
    if (this.config.allowedChatIds.includes(row.chat_id)) return true;
    if (row.chat_type) return row.chat_type === 'p2p';
    // Older inbox rows lack chat type. Verify the original chat before using the private-chat route.
    const type = await this.transport.chatType(row.chat_id);
    this.store.rememberChatType(row.inbox_id, type);
    return type === 'p2p';
  }
  async sendReceipt() {
    const now = Date.now();
    let row = this.store.pendingReceipt(now);
    if (row && row.created_at <= now - receiptLifetime) {
      this.store.expireReceipts(now - receiptLifetime);
      row = this.store.pendingReceipt(now);
    }
    if (!row) return;
    let retryAt = null;
    try {
      await this.transport.addReadReceipt(row.message_id);
      this.readReceiptError = undefined;
    } catch (error) {
      this.readReceiptError = errorCode(error);
      const next = Date.now() + receiptRetryDelay;
      if (error?.retryable !== false && row.receipt_attempts + 1 < receiptAttemptLimit && next < row.created_at + receiptLifetime) {
        retryAt = next;
      }
    }
    this.store.settleReceipt(row.id, retryAt);
  }
  async stop() {
    this.stopped = true; clearInterval(this.timer); this.abort.abort();
    await Promise.allSettled([...this.running.values(), this.sending, this.sendingReceipt, this.polling]);
  }
}
