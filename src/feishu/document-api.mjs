import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const documents = '/open-apis/docx/v1/documents';
const readScope = 'docx:document:readonly';
const writeScope = 'docx:document';

export function isDocumentToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function resourceId(value) {
  if (!isDocumentToken(value)) throw new Error('无效的飞书资源标识。');
  return value;
}

function revision(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('revisionId 必须是飞书返回的正整数版本号。');
  return value;
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A replay of the same DSH tool call uses the same Feishu operation token.
export function documentOperationToken(exec, supplied) {
  if (supplied !== undefined && supplied !== '') {
    if (typeof supplied !== 'string' || !/^[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$/.test(supplied)) {
      throw new Error('clientToken 必须是 UUID。');
    }
    return supplied;
  }
  if (!exec.callId) return randomUUID();
  const hash = createHash('sha256').update(JSON.stringify([exec.agent?.id, exec.name, exec.callId])).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '8' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

function apiFailure(code, status, scope) {
  const detail = Number.isInteger(code) ? `（飞书错误码 ${code}）` : status ? `（HTTP ${status}）` : '';
  if (code === 99991672) return new Error(`飞书应用缺少接口权限，请开通 ${scope} 并发布生效。${detail}`);
  if (code === 131006 || code === 1770032 || status === 403) {
    const access = scope === writeScope ? '编辑' : '阅读';
    return new Error(`请将目标资源共享给当前飞书应用，授予${access}权限。${detail}`);
  }
  if (code === 1770021) return new Error(`文档版本已过期，请重新读取目标块和版本号。${detail}`);
  return new Error(`飞书文档请求失败${detail}。`);
}

function documentInfo(data) {
  const doc = data?.document;
  if (!isDocumentToken(doc?.document_id) || !Number.isSafeInteger(doc.revision_id) || doc.revision_id < 1) {
    throw new Error('飞书未返回文档标识和版本号，请先核对文档。');
  }
  return { documentToken: doc.document_id, revisionId: doc.revision_id, title: doc.title ?? '' };
}

function mutationResult(id, data, clientToken, blocks) {
  if (!Number.isSafeInteger(data?.document_revision_id) || data.document_revision_id < 1
      || (blocks && !blocks.every(block => isDocumentToken(block?.block_id)))) {
    throw new Error('飞书已接受写入，但未返回完整的写入结果。请读取文档核对后再操作。');
  }
  return { documentToken: id, revisionId: data.document_revision_id, clientToken,
    ...(blocks && { blockIds: blocks.map(block => block.block_id) }),
    ...(data.block_id_relations?.length && { blockIdRelations: data.block_id_relations }) };
}

function insertableBlock(block) {
  // The convert API returns merge_info for tables; the descendant API rejects this read-only field.
  if (!block.table?.property?.merge_info) return block;
  const { merge_info, ...property } = block.table.property;
  return { ...block, table: { ...block.table, property } };
}

export function createDocumentApi(client, domain) {
  // The generated SDK methods discard AbortSignal. Its authenticated request API forwards it to HTTP.
  async function request(method, url, { params, data, scope = readScope, signal }) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let result, code, status;
      try {
        result = await client.request({ method, url, params, data, signal });
        code = result?.code;
      } catch (error) {
        code = error?.response?.data?.code;
        status = error?.response?.status;
      }
      signal.throwIfAborted();
      if (result?.code === 0) return result.data;
      if ((status === 429 || code === 99991400) && attempt < 2) {
        await delay(400 * (2 ** attempt), undefined, { signal });
        continue;
      }
      const error = apiFailure(code, status, scope);
      if (scope === writeScope && !result && (!status || status >= 500)) {
        error.message += params?.client_token ? `结果待确认，重试时沿用 clientToken ${params.client_token}。` : '结果待确认，请先核对文档再重试。';
      }
      throw error;
    }
  }

  const path = id => documents + '/' + resourceId(id);
  const blockPath = (id, blockId) => path(id) + '/blocks/' + resourceId(blockId);
  const getInfo = async (id, signal) => documentInfo(await request('GET', path(id), { signal }));
  async function readRevision(id, revisionId, signal) {
    return revisionId === undefined || revisionId === -1 ? (await getInfo(id, signal)).revisionId : revision(revisionId);
  }
  function writeOptions(args, clientToken, signal) {
    const params = { client_token: clientToken };
    if (args.revisionId !== undefined && args.revisionId !== -1) params.document_revision_id = revision(args.revisionId);
    return { params, scope: writeScope, signal };
  }

  return {
    async readDocument(id, signal) {
      const data = await request('GET', path(id) + '/raw_content', { signal });
      if (typeof data?.content !== 'string') throw new Error('飞书未返回文档正文。');
      return data.content;
    },
    async getWikiNode(token, signal) {
      const data = await request('GET', '/open-apis/wiki/v2/spaces/get_node', { params: { token: resourceId(token) }, scope: 'wiki:node:read', signal });
      const node = data?.node;
      if (!isDocumentToken(node?.obj_token) || typeof node.obj_type !== 'string' || typeof node.title !== 'string') {
        throw new Error('飞书未返回完整的 Wiki 节点信息。');
      }
      return { title: node.title, objectType: node.obj_type, objectToken: node.obj_token };
    },
    async createDocument({ title, folderToken }, signal) {
      if (typeof title !== 'string' || !title.trim() || Array.from(title).length > 800) throw new Error('文档标题需要 1 至 800 个字符。');
      const data = { title, ...(folderToken !== undefined && folderToken !== '' && { folder_token: resourceId(folderToken) }) };
      const info = documentInfo(await request('POST', documents, { data, scope: writeScope, signal }));
      const site = domain === 'lark' ? 'www.larksuite.com' : 'www.feishu.cn';
      return { ...info, url: `https://${site}/docx/${info.documentToken}` };
    },
    async listDocumentBlocks(id, { parentBlockId, pageToken, pageSize = 20, revisionId }, signal) {
      if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500) throw new Error('pageSize 必须为 1 至 500 的整数。');
      const url = parentBlockId === undefined || parentBlockId === '' ? path(id) + '/blocks' : blockPath(id, parentBlockId) + '/children';
      const version = await readRevision(id, revisionId, signal);
      const params = { document_revision_id: version, page_size: pageSize,
        ...(pageToken !== undefined && pageToken !== '' && { page_token: pageToken }) };
      const data = await request('GET', url, { params, signal });
      const blocks = data?.items ?? (data?.has_more === false ? [] : undefined);
      if (!Array.isArray(blocks) || (data.has_more && !data.page_token)) throw new Error('飞书返回的文档块分页不完整。');
      return { documentToken: id, revisionId: version, blocks, ...(data.has_more && { nextPageToken: data.page_token }) };
    },
    async getDocumentBlock(id, { blockId, revisionId }, signal) {
      const url = blockPath(id, blockId === '' || blockId === undefined ? id : blockId);
      const version = await readRevision(id, revisionId, signal);
      const data = await request('GET', url, { params: { document_revision_id: version }, signal });
      if (!isDocumentToken(data?.block?.block_id)) throw new Error('飞书未返回目标文档块。');
      return { documentToken: id, revisionId: version, block: data.block };
    },
    async insertDocumentBlocks(id, args, clientToken, signal) {
      const { content, format, blocks, firstLevelBlockIds, parentBlockId = id, index = -1 } = args;
      const target = blockPath(id, parentBlockId === '' ? id : parentBlockId);
      const options = writeOptions(args, clientToken, signal);
      if (!Number.isSafeInteger(index) || index < -1) throw new Error('index 必须为 -1 或非负整数。');
      let children = blocks, roots = firstLevelBlockIds;
      if (content !== undefined) {
        if (typeof content !== 'string' || !content.trim() || blocks !== undefined || roots !== undefined || !['markdown', 'html'].includes(format ?? 'markdown')) {
          throw new Error('请提供非空 Markdown 或 HTML 正文，或单独传入原生 blocks。');
        }
        const converted = await request('POST', documents + '/blocks/convert', {
          data: { content_type: format ?? 'markdown', content }, scope: writeScope, signal });
        if (converted?.block_id_to_image_urls?.length) throw new Error('转换结果含待上传的外链图片，请使用已有飞书素材，或单独提交文字和表格。');
        children = converted?.blocks;
        roots = converted?.first_level_block_ids;
        if (!Array.isArray(roots) || !roots.length) throw new Error('飞书未返回可插入的顶层块。');
      } else if (format !== undefined) throw new Error('format 仅用于 Markdown 或 HTML 正文。');
      if (!Array.isArray(children) || !children.length || !children.every(block => object(block) && Number.isInteger(block.block_type))) {
        throw new Error('请提供含 block_type 的非空文档块列表。');
      }
      let data;
      if (roots !== undefined) {
        if (!Array.isArray(roots) || !roots.length || !roots.every(root => typeof root === 'string' && root.length > 0)) {
          throw new Error('firstLevelBlockIds 必须包含顶层临时块标识。');
        }
        data = await request('POST', target + '/descendant', { ...options,
          data: { index, children_id: roots, descendants: children.map(insertableBlock) } });
      } else {
        data = await request('POST', target + '/children', { ...options, data: { index, children } });
      }
      if (!Array.isArray(data?.children) || !data.children.length) throw new Error('飞书已接受插入，请读取文档核对新增块。');
      return mutationResult(id, data, clientToken, data.children);
    },
    async updateDocumentBlocks(id, args, clientToken, signal) {
      const { updates } = args;
      if (!Array.isArray(updates) || !updates.length || updates.length > 200 ||
          !updates.every(item => object(item) && isDocumentToken(item.block_id) && Object.keys(item).length === 2) ||
          new Set(updates.map(item => item.block_id)).size !== updates.length) {
        throw new Error('updates 需包含 1 至 200 个不同的 block_id，每块指定一项飞书更新操作。');
      }
      const options = writeOptions(args, clientToken, signal);
      if (updates.length === 1) {
        const { block_id, ...data } = updates[0];
        const result = await request('PATCH', blockPath(id, block_id), { ...options, data });
        return mutationResult(id, result, clientToken, [result?.block]);
      }
      const result = await request('PATCH', path(id) + '/blocks/batch_update', { ...options, data: { requests: updates } });
      if (!Array.isArray(result?.blocks) || result.blocks.length !== updates.length) throw new Error('飞书已接受批量更新，请读取目标块核对结果。');
      return mutationResult(id, result, clientToken, result.blocks);
    },
    async deleteDocumentBlocks(id, args, clientToken, signal) {
      const { parentBlockId = id, startIndex, endIndex, revisionId } = args;
      const target = blockPath(id, parentBlockId === '' ? id : parentBlockId);
      if (!Number.isSafeInteger(startIndex) || !Number.isSafeInteger(endIndex) || startIndex < 0 || endIndex <= startIndex) {
        throw new Error('删除范围需满足 0 ≤ startIndex < endIndex，endIndex 本身会保留。');
      }
      const version = revision(revisionId);
      if ((await getInfo(id, signal)).revisionId !== version) throw new Error('文档版本已变化，请重新读取子块，核对删除范围后再操作。');
      const result = await request('DELETE', target + '/children/batch_delete', { ...writeOptions(args, clientToken, signal),
        data: { start_index: startIndex, end_index: endIndex } });
      return mutationResult(id, result, clientToken);
    },
  };
}
