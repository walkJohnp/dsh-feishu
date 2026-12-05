import { addAbortSignal } from 'node:stream';
import { attachmentKeyPattern, messageIdPattern } from '../channel/messages.mjs';
import { createDocumentApi } from './document-api.mjs';

function apiError(code, message) {
  const error = new Error(message);
  error.code = Number.isInteger(code) && code !== 0 ? `feishu-${code}` : message;
  return error;
}

function receiptError(code, status) {
  const error = apiError(code, 'feishu-read-receipt-failed');
  error.retryable = code === 231015 || code === 99991400 || status === 429 || status >= 500
    || (code === undefined && status === undefined);
  return error;
}

async function sendMessage(text, uuid, format, send) {
  const content = format === 'post' ? { zh_cn: { content: [[{ tag: 'md', text }]] } } : { text };
  let result;
  try {
    result = await send({ msg_type: format, content: JSON.stringify(content), uuid });
  } catch (error) {
    // Axios rejects non-2xx responses before the SDK can return the Feishu error code.
    throw apiError(error?.response?.data?.code, 'feishu-send-failed');
  }
  if (result?.code !== 0) throw apiError(result?.code, 'feishu-send-failed');
}

export async function createFeishuTransport(config, { httpInstance } = {}) {
  const lark = await import('@larksuiteoapi/node-sdk');
  const sdk = lark.Client ? lark : lark.default;
  const domain = config.domain === 'lark' ? sdk.Domain.Lark : sdk.Domain.Feishu;
  // SDK errors may contain HTTP request headers. Keep its raw logger away from container logs.
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  const base = sdk.defaultHttpInstance;
  const boundedHttp = { request: options => base.request({ ...options, timeout: 15000 }) };
  for (const method of ['get', 'delete']) boundedHttp[method] = (url, options) => base[method](url, { ...options, timeout: 15000 });
  for (const method of ['post', 'put', 'patch']) boundedHttp[method] = (url, data, options) => base[method](url, data, { ...options, timeout: 15000 });
  const options = { appId: config.appId, appSecret: config.appSecret, domain, logger, loggerLevel: sdk.LoggerLevel.error,
    httpInstance: httpInstance || boundedHttp };
  const client = new sdk.Client(options);
  let socket, watchdog;
  const events = {};
  return {
    ...createDocumentApi(client, config.domain),
    async identity() {
      let result;
      try {
        result = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info/' });
      } catch (error) {
        throw apiError(error?.response?.data?.code, 'feishu-authentication-failed');
      }
      if (result?.code !== 0 || !result.bot?.open_id) throw apiError(result?.code, 'feishu-authentication-failed');
      return result.bot.open_id;
    },
    async connect(receive) {
      const dispatcher = new sdk.EventDispatcher({ logger }).register({
        // Only persist the event here; model execution happens outside the SDK acknowledgement path.
        'im.message.receive_v1': event => {
          events.lastMessageEventAt = new Date().toISOString();
          try {
            if (receive(event)) events.lastAcceptedMessageAt = events.lastMessageEventAt;
            delete events.messageEventError;
          } catch (error) {
            events.messageEventError = 'inbox-write-failed';
            throw error;
          }
        },
      });
      socket = new sdk.WSClient({ ...options, autoReconnect: true, handshakeTimeoutMs: 15000, wsConfig: { pingTimeout: 15 } });
      await socket.start({ eventDispatcher: dispatcher });
      watchdog = setInterval(() => {
        if (['failed', 'idle'].includes(socket.getConnectionStatus().state)) {
          void socket.start({ eventDispatcher: dispatcher }).catch(() => {});
        }
      }, 30000);
      watchdog.unref();
    },
    async parentMessage(messageId, chatId) {
      const result = await client.im.message.get({ path: { message_id: messageId } });
      if (result?.code !== 0) throw apiError(result?.code, 'feishu-read-failed');
      return result.data?.items?.find(item => item.message_id === messageId && item.chat_id === chatId && !item.deleted);
    },
    async chatType(chatId) {
      let result;
      try {
        result = await client.im.chat.get({ path: { chat_id: chatId } });
      } catch (error) {
        throw apiError(error?.response?.data?.code, 'feishu-chat-lookup-failed');
      }
      if (result?.code !== 0) throw apiError(result?.code, 'feishu-chat-lookup-failed');
      const mode = result.data?.chat_mode;
      if (mode === 'p2p') return 'p2p';
      if (mode === 'group' || mode === 'topic') return 'group';
      throw apiError(undefined, 'feishu-chat-mode-unknown');
    },
    async download(messageId, attachment, signal) {
      if (!messageIdPattern.test(messageId) || !attachmentKeyPattern.test(attachment.key) || !['image', 'file'].includes(attachment.type)) {
        throw apiError(undefined, 'feishu-invalid-resource');
      }
      signal.throwIfAborted();
      const result = await client.request({
        method: 'GET',
        url: `/open-apis/im/v1/messages/${messageId}/resources/${attachment.key}`,
        params: { type: attachment.type },
        responseType: 'stream',
        $return_headers: true,
        signal,
      });
      const stream = result?.data ?? result;
      if (!stream || typeof stream.pipe !== 'function') throw apiError(result?.code, 'feishu-download-failed');
      return addAbortSignal(signal, stream);
    },
    async addReadReceipt(messageId) {
      let result;
      try {
        result = await client.im.messageReaction.create({ path: { message_id: messageId },
          data: { reaction_type: { emoji_type: 'Typing' } } });
      } catch (error) {
        throw receiptError(error?.response?.data?.code, error?.response?.status);
      }
      if (result?.code !== 0) throw receiptError(result?.code);
    },
    reply(messageId, text, uuid, { format = 'text', inThread = false } = {}) {
      return sendMessage(text, uuid, format, data => client.im.message.reply({
        path: { message_id: messageId }, data: { ...data, ...(inThread ? { reply_in_thread: true } : {}) },
      }));
    },
    sendToChat(chatId, text, uuid, { format = 'text' } = {}) {
      return sendMessage(text, uuid, format, data => client.im.message.create({
        params: { receive_id_type: 'chat_id' }, data: { ...data, receive_id: chatId },
      }));
    },
    state() { return socket?.getConnectionStatus().state || 'idle'; },
    eventStatus() { return { ...events }; },
    async close() { clearInterval(watchdog); if (socket) await socket.close({ force: true }); },
  };
}
