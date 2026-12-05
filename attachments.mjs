import { buffer } from 'node:stream/consumers';

const mebibyte = 1024 * 1024;

async function* limitedBytes(stream, limit, budget, signal) {
  let bytes = 0;
  for await (const chunk of stream) {
    signal.throwIfAborted();
    bytes += chunk.length;
    budget.remaining -= chunk.length;
    if (bytes > limit || budget.remaining < 0) throw new Error('feishu-attachment-too-large');
    yield chunk;
  }
  if (!bytes) throw new Error('feishu-attachment-empty');
}

function imageMediaType(data) {
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (/^GIF8[79]a$/.test(data.toString('ascii', 0, 6))) return 'image/gif';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

export async function stageAttachments(transport, uploads, sessionId, messageId, attachments, signal) {
  const parts = [];
  const budget = { remaining: 40 * mebibyte };
  for (const attachment of attachments) {
    if (budget.remaining <= 0) break;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    let stream;
    try {
      stream = await transport.download(messageId, attachment, deadline);
      const isImage = attachment.type === 'image';
      const data = limitedBytes(stream, (isImage ? 8 : 20) * mebibyte, budget, deadline);
      let receipt;
      if (isImage) {
        const bytes = await buffer(data);
        const mediaType = imageMediaType(bytes);
        if (!mediaType) throw new Error('feishu-image-type-unsupported');
        receipt = await uploads.uploadImageStream({ sessionId, data: [bytes], mediaType, signal: deadline });
      } else {
        receipt = await uploads.uploadStream({ sessionId, data, name: attachment.name, signal: deadline });
      }
      parts.push({ type: 'file', receiptId: receipt.receiptId });
    } catch {
      signal.throwIfAborted();
    } finally {
      stream?.destroy();
    }
  }
  return parts;
}
