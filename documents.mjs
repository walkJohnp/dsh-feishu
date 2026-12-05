import { documentOperationToken, isDocumentToken } from './document-api.mjs';

const defaultPageSize = 4000;
const maxPageSize = 8000;

function parseReference(reference, defaultType) {
  const value = typeof reference === 'string' ? reference.trim() : '';
  if (isDocumentToken(value)) return { type: defaultType, token: value };
  const url = URL.parse(value);
  // Shared links can use a custom domain. Only take the resource type and token from the URL.
  const match = url?.protocol === 'https:' && /^\/(docx|wiki)\/([A-Za-z0-9_-]{1,128})\/?$/.exec(url.pathname);
  if (!match) throw new Error('请提供飞书 /docx/ 或 /wiki/ 链接，或对应的资源 token。');
  return { type: match[1], token: match[2] };
}

function objectSchema(properties, required) {
  return { type: 'object', properties, required, additionalProperties: false };
}

const text = { type: 'string' };
const integer = { type: 'integer' };
const nativeBlock = { type: 'object' };
const strings = { type: 'array', items: text };
const reference = { type: 'string', description: '飞书 /docx/ 或 /wiki/ 链接，或 Docx 文档 token。' };
const revisionId = { type: 'integer', description: '文档版本号，来自读取结果或上一次成功写入。' };
const parentBlockId = { type: 'string', description: '父块 ID，默认是文档根块。' };
const clientToken = { type: 'string', description: '可省略。重试结果不确定的写入时，复用上次的 UUID。' };
const editResult = objectSchema({ documentToken: text, revisionId: integer, clientToken: text, blockIds: strings,
  blockIdRelations: { type: 'array', items: nativeBlock } }, ['documentToken', 'revisionId', 'clientToken']);
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

export function registerDocumentTools(ctx, transport) {
  const lifetime = new AbortController();
  const unregister = [];
  function dispose() {
    lifetime.abort();
    for (const remove of unregister.splice(0)) remove();
  }
  function tool(name, description, parameters, schema, run) {
    return { name, description, parameters, output: { schema, render },
      async execute(args, exec) {
        const signal = AbortSignal.any([lifetime.signal, exec.signal]);
        signal.throwIfAborted();
        return run(args, signal, exec);
      } };
  }
  function onDocument(run) {
    return async (args, signal, exec) => {
      const { type, token } = parseReference(args.reference, 'docx');
      const node = type === 'wiki' ? await transport.getWikiNode(token, signal) : undefined;
      if (node && node.objectType !== 'docx') throw new Error(`该 Wiki 节点的类型为 ${node.objectType}，此操作支持新版文档（docx）。`);
      return run(node?.objectToken ?? token, args, signal, exec, node);
    };
  }
  function edit(method) {
    return onDocument((id, args, signal, exec) => method(id, args, documentOperationToken(exec, args.clientToken), signal));
  }
  const tools = [
    tool('feishu_read_document', '读取新版文档纯文本。Wiki 链接会自动解析到底层文档，返回 nextOffset 时可继续读取。',
      objectSchema({ reference,
        offset: { type: 'integer', description: '从第几个字符开始，默认 0。' },
        limit: { type: 'integer', description: '本次最多返回的字符数，默认 4000，上限 8000。' },
      }, ['reference']),
      objectSchema({ documentToken: text, title: text, content: text, nextOffset: integer }, ['documentToken', 'content']),
      onDocument(async (documentToken, { offset = 0, limit = defaultPageSize }, signal, _exec, node) => {
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > maxPageSize) {
          throw new Error('offset 必须为非负整数，limit 必须为 1 至 8000 的整数。');
        }
        const characters = Array.from(await transport.readDocument(documentToken, signal));
        const end = offset + limit;
        return { documentToken, ...(node && { title: node.title }), content: characters.slice(offset, end).join(''),
          ...(end < characters.length && { nextOffset: end }) };
      })),
    tool('feishu_get_wiki_node', '获取知识库节点的标题、对象类型和关联对象 token。',
      objectSchema({ reference: { type: 'string', description: 'Wiki 节点链接或节点 token。' } }, ['reference']),
      objectSchema({ title: text, objectType: text, objectToken: text }, ['title', 'objectType', 'objectToken']),
      ({ reference }, signal) => {
        const { type, token } = parseReference(reference, 'wiki');
        if (type !== 'wiki') throw new Error('请提供 Wiki 节点链接或节点 token。');
        return transport.getWikiNode(token, signal);
      }),
    tool('feishu_create_document', '创建新版飞书文档，返回 documentToken 和 revisionId，接着用 feishu_insert_document_blocks 写入正文。',
      objectSchema({ title: text, folderToken: { type: 'string', description: '目标文件夹 token。省略或留空会创建到当前应用的根目录。' } }, ['title']),
      objectSchema({ documentToken: text, revisionId: integer, title: text, url: text }, ['documentToken', 'revisionId', 'title', 'url']),
      (args, signal) => transport.createDocument(args, signal)),
    tool('feishu_list_document_blocks', '分页读取结构化内容、块 ID 和版本号。默认列出整篇文档。指定 parentBlockId 可按顺序列出直接子块，适合核对插入或删除位置。翻页沿用返回的版本号。',
      objectSchema({ reference, parentBlockId: { type: 'string', description: '只列出此父块的直接子块，文档根块使用 documentToken。' },
        revisionId, pageToken: text, pageSize: { type: 'integer', description: '每页 1 至 500 块，默认 20。' } }, ['reference']),
      objectSchema({ documentToken: text, revisionId: integer, blocks: { type: 'array', items: nativeBlock }, nextPageToken: text }, ['documentToken', 'revisionId', 'blocks']),
      onDocument((id, args, signal) => transport.listDocumentBlocks(id, args, signal))),
    tool('feishu_get_document_block', '读取一个块的原生富文本、样式和有序子块 ID。省略 blockId 可获取文档根块及当前版本。',
      objectSchema({ reference, blockId: text, revisionId }, ['reference']),
      objectSchema({ documentToken: text, revisionId: integer, block: nativeBlock }, ['documentToken', 'revisionId', 'block']),
      onDocument((id, args, signal) => transport.getDocumentBlock(id, args, signal))),
    tool('feishu_insert_document_blocks', '插入段落、富文本、标题、表格等。通常传 Markdown 正文（表格含表头分隔行），也可传 HTML 或原生块。返回新块 ID 和版本号。',
      objectSchema({ reference, parentBlockId, revisionId, clientToken,
        index: { type: 'integer', description: '父块内从 0 开始的位置，默认 -1 追加。' },
        content: { type: 'string', description: 'Markdown 或 HTML 正文，与 blocks 二选一。' },
        format: { type: 'string', enum: ['markdown', 'html'], description: 'content 的格式，默认 markdown。' },
        blocks: { type: 'array', items: nativeBlock, description: '原生飞书块数组，每项包含 block_type 及对应内容字段。' },
        firstLevelBlockIds: { ...strings, description: '插入原生嵌套树时，传顶层临时块 ID，blocks 中用 block_id 和 children 建立关系。' },
      }, ['reference']), editResult, edit(transport.insertDocumentBlocks)),
    tool('feishu_update_document_blocks', '修改文字或富文本样式、表格行列和单元格等。一次修改一个或多个已知块，使用飞书原生更新字段。',
      objectSchema({ reference, revisionId, clientToken, updates: { type: 'array',
        items: { type: 'object', properties: { block_id: text }, required: ['block_id'], additionalProperties: true },
        description: '每项含 block_id 和一项更新，如 {"block_id":"块ID","update_text_elements":{"elements":[{"text_run":{"content":"新文本","text_element_style":{"bold":true}}}]}}。表格支持 insert_table_row、merge_table_cells 等。一次最多 200 个不同块。',
      } }, ['reference', 'updates']), editResult, edit(transport.updateDocumentBlocks)),
    tool('feishu_delete_document_blocks', '删除同一父块中一段连续的直接子块及其后代。先读取父块的有序 children 和 revisionId，用同一版本指定删除区间。',
      objectSchema({ reference, parentBlockId, revisionId, clientToken,
        startIndex: { type: 'integer', description: '从 0 开始，包含此位置。' },
        endIndex: { type: 'integer', description: '到此位置之前结束。例如 [2,3) 只删第 3 个子块。' },
      }, ['reference', 'revisionId', 'startIndex', 'endIndex']), editResult, edit(transport.deleteDocumentBlocks)),
  ];
  try {
    for (const tool of tools) unregister.push(ctx.tools.register(tool));
  } catch (error) { dispose(); throw error; }
  return dispose;
}
