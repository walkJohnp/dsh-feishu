export const messageIdPattern = /^om_[\w-]+$/;
export const threadIdPattern = /^omt_[\w-]+$/;
export const attachmentKeyPattern = /^[\w-]{1,200}$/;
const maxAttachments = 8;

export function inboundMessage(event, config, botOpenId) {
  const sender = event?.sender, message = event?.message;
  const openId = sender?.sender_id?.open_id;
  if (sender?.sender_type !== 'user' || !config.allowedOpenIds.includes(openId)) return undefined;
  if (typeof message?.message_id !== 'string' || !messageIdPattern.test(message.message_id)
    || typeof message.chat_id !== 'string' || !/^oc_[\w-]+$/.test(message.chat_id)) return undefined;
  if (!['p2p', 'group'].includes(message.chat_type)) return undefined;
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  if (message.chat_type === 'group' && (!config.allowedChatIds.includes(message.chat_id)
    || !botOpenId || !mentions.some(mention => mention?.id?.open_id === botOpenId))) return undefined;
  const parsed = messageContent(message.message_type, message.content, mentions, botOpenId);
  const { text, attachments } = parsed ?? { text: '', attachments: [] };
  const thread = typeof message.thread_id === 'string' && threadIdPattern.test(message.thread_id) ? message.thread_id : '';
  const parent = message.parent_id || message.root_id;
  const parentMessageId = typeof parent === 'string' && messageIdPattern.test(parent) && parent !== message.message_id ? parent : null;
  let notice = null;
  if (!['text', 'post', 'image', 'file'].includes(message.message_type)) notice = '当前支持文字、富文本、图片和文件。';
  else if (!parsed || (['image', 'file'].includes(message.message_type) && !attachments.length)) notice = '无法读取这条消息，请重新发送。';
  else if (Buffer.byteLength(text) > 32768) notice = '消息过长，请将任务拆成较短的消息发送。';
  else if (attachments.length > maxAttachments) notice = `一条消息最多支持 ${maxAttachments} 个附件，请分批发送。`;
  else if (!text && !attachments.length) return undefined;
  return { messageId: message.message_id, chatId: message.chat_id, chatType: message.chat_type, openId,
    conversation: JSON.stringify([message.chat_id, openId, thread]),
    text: notice ? '' : text, attachments: notice ? [] : attachments, parentMessageId, notice };
}

export function messageContent(type, raw, mentions, botOpenId) {
  let value;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;

  mentions = Array.isArray(mentions) ? mentions : [];
  const attachments = new Map();
  const add = (type, key, name) => {
    if (typeof key !== 'string' || !attachmentKeyPattern.test(key)) return;
    const entry = { type, key };
    if (typeof name === 'string' && name.trim()) entry.name = Array.from(name.trim()).slice(0, 120).join('');
    const id = `${type}:${key}`;
    if (!attachments.has(id) || (entry.name && !attachments.get(id).name)) attachments.set(id, entry);
  };
  const displayMention = id => botOpenId && id === botOpenId ? '' : id === 'all' ? '@所有人' : undefined;
  let text = '';
  switch (type) {
    case 'text':
      if (typeof value.text !== 'string') return undefined;
      text = value.text;
      break;
    case 'post': {
      const post = [value, value.zh_cn, value.en_us, ...Object.values(value)].find(item => Array.isArray(item?.content));
      if (!post) return undefined;
      const lines = [typeof post.title === 'string' ? post.title : ''];
      for (const line of post.content) {
        if (!Array.isArray(line)) continue;
        lines.push(line.map(part => {
          switch (part?.tag) {
            case 'text':
            case 'md':
            case 'code_block':
              return typeof part.text === 'string' ? part.text : '';
            case 'a': {
              const label = typeof part.text === 'string' ? part.text : '';
              const href = typeof part.href === 'string' && /^https?:\/\//i.test(part.href) ? part.href : '';
              return label && href && label !== href ? `${label} (${href})` : label || href;
            }
            case 'at': {
              const mention = mentions.find(item => item?.key === part.user_id);
              const id = mention?.id?.open_id ?? mention?.id ?? part.user_id;
              const name = mention?.name ?? part.user_name;
              return displayMention(id) ?? (typeof name === 'string' && name ? '@' + name : '@成员');
            }
            case 'img':
              add('image', part.image_key);
              return '';
            case 'file':
              add('file', part.file_key, part.file_name);
              return '';
            default:
              return '';
          }
        }).join(''));
      }
      text = lines.join('\n');
      break;
    }
    case 'image':
      add('image', value.image_key);
      break;
    case 'file':
      add('file', value.file_key, value.file_name);
      break;
    default:
      return undefined;
  }
  for (const file of Array.isArray(value.files) ? value.files : []) {
    if (file?.file_type === 'folder') continue;
    add('file', file?.file_key, file?.file_name);
  }
  const names = new Map();
  for (const mention of mentions) {
    if (typeof mention?.key !== 'string' || !/^@_[\w-]+$/.test(mention.key)) continue;
    const id = mention.id?.open_id ?? mention.id;
    names.set(mention.key, displayMention(id) ?? (typeof mention.name === 'string' && mention.name ? '@' + mention.name : mention.key));
  }
  text = text.replace(/@_user_\d+|@_all|@_[\w-]+/g, key => names.get(key) ?? key).trim();
  return { text, attachments: [...attachments.values()] };
}

export function truncateReply(text, limit = 60000) {
  const characters = Array.from(text);
  return characters.length > limit
    ? characters.slice(0, limit).join('') + '\n\n回复较长，完整内容可在 DSH 网页查看。'
    : text;
}

export function splitReply(text) {
  const rich = /(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|`{3,}|~{3,}|\|.*\|)|\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)/.test(text);
  const limit = rich ? 3500 : 1500;
  const characters = Array.from(text);
  const parts = [];
  let fence;
  for (let offset = 0; offset < characters.length;) {
    const window = characters.slice(offset, offset + limit);
    const newline = window.lastIndexOf('\n');
    const length = window.length === limit && newline >= limit / 2 ? newline + 1 : window.length;
    const prefix = fence ? fence.line + '\n' : '';
    const content = window.slice(0, length).join('');
    for (const match of content.matchAll(/^ {0,3}(`{3,128}(?!`)|~{3,128}(?!~))([^\n]*)/gm)) {
      const marker = match[1];
      if (!fence) fence = { marker, line: match[0].slice(0, 128) };
      else if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length && !match[2].trim()) fence = undefined;
    }
    offset += length;
    const suffix = fence && offset < characters.length ? '\n' + fence.marker : '';
    parts.push({ content: prefix + content + suffix, format: rich ? 'post' : 'text' });
  }
  return parts;
}
