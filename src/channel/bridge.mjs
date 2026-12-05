import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { stageAttachments } from './attachments.mjs';
import { messageContent } from './messages.mjs';

export function requestId(appId, messageId) { return `feishu:${appId}:${messageId}`; }

export function turnResult(records, rpcId) {
  let currentTurn, targetTurn;
  const texts = [];
  for (const { event } of [...records].sort((a, b) => a.event.seq - b.event.seq)) {
    if (event.type === 'turn/start') currentTurn = event.data.turn;
    if (event.type === 'user/message' && event.data.source?.rpcId === rpcId) targetTurn = currentTurn;
    if (targetTurn === undefined) continue;
    if (event.type === 'assistant/message' && event.data.turn === targetTurn) {
      const text = event.data.message.content.filter(part => part.type === 'text').map(part => part.text).join('');
      if (text.trim()) texts.push(text);
    }
    if (event.type === 'turn/end' && event.data.turn === targetTurn) {
      const kind = event.data.reason.kind;
      if (kind === 'error') return { error: 'dsh-turn-failed', text: '任务执行失败，请在 DSH 网页查看详情。' };
      if (kind !== 'completed') return { text: texts.join('\n\n') || '本次对话已停止。' };
      return { text: texts.join('\n\n') || '本次对话已结束，未生成文本回复。' };
    }
  }
  return undefined;
}

export class DshBridge {
  constructor(session, workspace, config, { transport, fileUploads, botOpenId } = {}) {
    Object.assign(this, { session, workspace, config, transport, fileUploads, botOpenId });
  }
  async ensure(sessionId, signal) {
    const existing = await this.session.list({}, signal);
    if (existing.items.some(item => item.sessionId === sessionId)) return;
    await mkdir(this.config.workspacePath, { recursive: true });
    const value = await this.workspace.create({ path: this.config.workspacePath });
    await this.session.create({ sessionId, workspaceId: value.workspace.workspaceId });
  }
  async records(sessionId, baseCursor, throughSeq, signal) {
    const records = [];
    let beforeSeq;
    do {
      const page = await this.session.events({ address: { kind: 'session', sessionId }, throughSeq,
        ...(beforeSeq === undefined ? {} : { beforeSeq }), maxMessages: 100 }, signal);
      records.unshift(...page.records);
      const first = page.records[0]?.event.seq;
      if (!page.hasMore || first === undefined || (first <= baseCursor
        && records.some(row => row.event.type === 'turn/start' && row.event.seq <= baseCursor))) break;
      if (beforeSeq !== undefined && first >= beforeSeq) throw new Error('dsh-history-cursor');
      beforeSeq = first;
    } while (true);
    return records;
  }
  async promptContent(job, sessionId, attachments, signal) {
    const parts = attachments.length
      ? await stageAttachments(this.transport, this.fileUploads, sessionId, job.message_id, attachments, signal)
      : [];
    if (!job.text && !parts.length) return [];
    const text = [job.text || '请查看这条飞书消息中的附件。'];
    if (parts.length < attachments.length) {
      text.push(`（飞书通道读取了 ${parts.length}/${attachments.length} 个附件，请在回复中提醒附件缺失。）`);
    }
    if (job.parent_message_id) {
      try {
        const parent = await this.transport.parentMessage(job.parent_message_id, job.chat_id);
        const quoted = messageContent(parent?.msg_type, parent?.body?.content, parent?.mentions, this.botOpenId)?.text;
        if (quoted) text.push('飞书引用消息\n' + JSON.stringify(Array.from(quoted).slice(0, 4000).join('')));
      } catch {
        // A deleted or inaccessible quote should not block the user's own message.
      }
    }
    signal.throwIfAborted();
    return [{ type: 'text', text: text.join('\n\n') }, ...parts];
  }
  async run(job, store, signal) {
    const sessionId = job.session_id || store.binding(job.conversation);
    await this.ensure(sessionId, signal);
    const rpcId = requestId(store.appId, job.message_id);
    // DSH persists this receipt. Retrying after a crash cannot admit the same prompt twice.
    if (!job.admitted) {
      const attachments = JSON.parse(job.attachments);
      const state = job.base_cursor === null || attachments.length ? await this.session.state({ sessionId }, signal) : undefined;
      let alreadyAdmitted = state?.queue?.some(item => item.rpcId === rpcId);
      if (!alreadyAdmitted && attachments.length && job.base_cursor !== null && state.cursor > job.base_cursor) {
        const records = await this.records(sessionId, job.base_cursor, state.cursor, signal);
        alreadyAdmitted = records.some(({ event }) => (event.type === 'user/message' && event.data.source?.rpcId === rpcId)
          || (event.type === 'agent/inbox/spliced' && event.data.inserted?.some(item => item.source?.rpcId === rpcId)));
      }
      if (!alreadyAdmitted) {
        const content = await this.promptContent(job, sessionId, attachments, signal);
        if (!content.length) return { error: 'feishu-attachments-unavailable', text: '无法读取附件。请确认机器人有附件权限，或缩小附件后重新发送。' };
        if (job.base_cursor === null) {
          store.prepare(job.id, sessionId, state.cursor);
          job = store.get(job.id);
        }
        try {
          await this.session.prompt({ sessionId, requestId: rpcId, mode: 'queue', content }, signal);
        } catch (error) {
          if (error?.details?.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES') {
            return { error: 'feishu-model-does-not-support-images', text: '当前模型不支持图片输入，请改用支持图片的模型或用文字描述。' };
          }
          throw error;
        }
      }
      store.admitted(job.id);
    }
    let afterSeq = job.base_cursor, scannedCursor = -1;
    while (!signal.aborted) {
      const value = await this.session.wait({ sessionId, afterSeq, timeoutMs: 10000, maxMessages: 100 }, signal);
      if (value.state.cursor > scannedCursor) {
        const records = await this.records(sessionId, job.base_cursor, value.state.cursor, signal);
        const result = turnResult(records, rpcId);
        if (result) return result;
        scannedCursor = value.state.cursor;
      }
      afterSeq = Math.max(afterSeq, value.state.cursor);
      if (value.reason === 'input-required') store.inputRequired(job.id, '任务需要确认，请在 DSH 网页完成审批或回答问题，完成后我会继续回传结果。');
      if (value.reason !== 'timeout') await delay(500, undefined, { signal });
    }
    signal.throwIfAborted();
  }
}
