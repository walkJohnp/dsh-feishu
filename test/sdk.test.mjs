import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { createFeishuTransport } from '../src/feishu/sdk.mjs';
import { registerDocumentTools } from '../src/feishu/documents.mjs';

function mockHttp(handle) {
  return { request: handle,
    get: (url, options) => handle({ ...options, url, method: 'GET' }),
    post: (url, data, options) => handle({ ...options, url, data, method: 'POST' }) };
}

test('official SDK authenticates bot identity and sends replies with the durable UUID', async () => {
  const requests = [];
  async function handle(options) {
    requests.push(options);
    if (options.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-test-only', expire: 7200 };
    if (options.url.includes('/bot/v3/info')) return { code: 0, bot: { open_id: 'ou_bot' } };
    if (options.url.includes('/reply')) return { code: 0, data: { message_id: 'om_reply' } };
    throw new Error('unexpected SDK request');
  }
  const httpInstance = mockHttp(handle);
  const transport = await createFeishuTransport({ appId: 'cli_0123456789abcdef', appSecret: 'test-only', domain: 'feishu' }, { httpInstance });
  try {
    assert.equal(await transport.identity(), 'ou_bot');
    await transport.reply('om_incoming', '接入验证', 'stable-reply-id');
    const sent = requests.find(request => request.url.includes('/reply'));
    assert.equal(sent.data.uuid, 'stable-reply-id');
    assert.deepEqual(JSON.parse(sent.data.content), { text: '接入验证' });
    assert.ok(requests.some(request => request.url.includes('tenant_access_token')));
  } finally { await transport.close(); }
});

test('the official SDK downloads message-scoped media and only returns quotes from the source chat', async () => {
  const requests = [];
  const httpInstance = mockHttp(async options => {
    requests.push(options);
    if (options.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-test-only', expire: 7200 };
    if (options.url.endsWith('/resources/file_report')) return { data: Readable.from([Buffer.from('first,second')]), headers: {} };
    if (options.url.endsWith('/messages/om_quoted')) {
      return { code: 0, data: { items: [{ message_id: 'om_quoted', chat_id: 'oc_elsewhere' },
        { message_id: 'om_quoted', chat_id: 'oc_chat', msg_type: 'text', body: { content: '{"text":"原问题"}' } }] } };
    }
    throw new Error('unexpected SDK request');
  });
  const transport = await createFeishuTransport({ appId: 'cli_1111111111111111', appSecret: 'test-only', domain: 'lark' }, { httpInstance });
  const stream = await transport.download('om_source', { type: 'file', key: 'file_report' }, new AbortController().signal);
  assert.equal(await text(stream), 'first,second');
  const resource = requests.find(request => request.url.includes('/resources/'));
  assert.equal(resource.url, 'https://open.larksuite.com/open-apis/im/v1/messages/om_source/resources/file_report');
  assert.deepEqual(resource.params, { type: 'file' });
  assert.equal(resource.responseType, 'stream');
  assert.equal(await transport.parentMessage('om_quoted', 'oc_missing'), undefined);
  assert.equal((await transport.parentMessage('om_quoted', 'oc_chat')).msg_type, 'text');
});

test('the official SDK sends thread-local Markdown and exposes format rejections from HTTP error bodies', async () => {
  let sent;
  const httpInstance = mockHttp(async options => {
    if (options.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-test-only', expire: 7200 };
    sent = options;
    throw Object.assign(new Error('raw headers'), { response: { data: { code: 230001 } } });
  });
  const transport = await createFeishuTransport({ appId: 'cli_2222222222222222', appSecret: 'test-only', domain: 'feishu' }, { httpInstance });
  await assert.rejects(transport.reply('om_topic', '**完成**', 'stable-id', { format: 'post', inThread: true }),
    error => error.code === 'feishu-230001' && error.message === 'feishu-send-failed');
  assert.deepEqual(sent.data, { msg_type: 'post', uuid: 'stable-id', reply_in_thread: true,
    content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: '**完成**' }]] } }) });
});

test('scheduled posts are created in the original chat using the same UUID on retry', async t => {
  const requests = [];
  const httpInstance = mockHttp(async request => {
    if (request.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-test-only', expire: 7200 };
    requests.push(request);
    if (requests.length === 1) return { code: 99991400, msg: 'details must stay private' };
    return { code: 0, data: { message_id: 'om_scheduled' } };
  });
  const transport = await createFeishuTransport({ appId: 'cli_6666666666666666', appSecret: 'test-only', domain: 'feishu' }, { httpInstance });
  t.after(() => transport.close());
  const send = () => transport.sendToChat('oc_source', '**天气**', 'durable-uuid', { format: 'post' });
  await assert.rejects(send, { code: 'feishu-99991400', message: 'feishu-send-failed' });
  await send();
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, 'https://open.feishu.cn/open-apis/im/v1/messages');
    assert.deepEqual(request.params, { receive_id_type: 'chat_id' });
    assert.deepEqual(request.data, { receive_id: 'oc_source', msg_type: 'post', uuid: 'durable-uuid',
      content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: '**天气**' }]] } }) });
  }
});

test('resolves chat modes for old bindings and fails closed on unavailable or unknown modes', async t => {
  let response;
  const httpInstance = mockHttp(async request => {
    if (request.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-test-only', expire: 7200 };
    assert.equal(request.method, 'GET');
    assert.equal(request.url, 'https://open.feishu.cn/open-apis/im/v1/chats/oc_source');
    if (response instanceof Error) throw response;
    return response;
  });
  const transport = await createFeishuTransport({ appId: 'cli_7777777777777777', appSecret: 'test-only', domain: 'feishu' }, { httpInstance });
  t.after(() => transport.close());
  for (const [chat_mode, expected] of [['p2p', 'p2p'], ['group', 'group'], ['topic', 'group']]) {
    response = { code: 0, data: { chat_mode } };
    assert.equal(await transport.chatType('oc_source'), expected);
  }
  response = { code: 0, data: {} };
  await assert.rejects(transport.chatType('oc_source'), { code: 'feishu-chat-mode-unknown' });
  response = Object.assign(new Error('private HTTP request'), { response: { data: { code: 99991672 } } });
  await assert.rejects(transport.chatType('oc_source'), { code: 'feishu-99991672', message: 'feishu-chat-lookup-failed' });
});

test('the official SDK adds the native Typing reaction to the original Feishu message', async () => {
  let sent;
  const httpInstance = mockHttp(async options => {
    if (options.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-test-only', expire: 7200 };
    sent = options;
    return { code: 0, data: { reaction_id: 'test-reaction' } };
  });
  const transport = await createFeishuTransport({ appId: 'cli_3333333333333333', appSecret: 'test-only', domain: 'feishu' }, { httpInstance });
  await transport.addReadReceipt('om_message');
  assert.equal(sent.method, 'POST');
  assert.equal(sent.url, 'https://open.feishu.cn/open-apis/im/v1/messages/om_message/reactions');
  assert.deepEqual(sent.data, { reaction_type: { emoji_type: 'Typing' } });
});

test('Feishu permission denials are terminal for the receipt and repeated in-flight requests can retry', async () => {
  let status = 403, code = 99991672;
  const httpInstance = mockHttp(async options => {
    if (options.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-test-only', expire: 7200 };
    throw Object.assign(new Error('raw SDK detail'), { response: { status, data: { code } } });
  });
  const transport = await createFeishuTransport({ appId: 'cli_4444444444444444', appSecret: 'test-only', domain: 'feishu' }, { httpInstance });
  await assert.rejects(transport.addReadReceipt('om_message'),
    error => error.code === 'feishu-99991672' && !error.retryable && !error.message.includes('raw SDK detail'));
  status = 400; code = 231015;
  await assert.rejects(transport.addReadReceipt('om_message'), error => error.code === 'feishu-231015' && error.retryable);
});

test('SDK API failures report only the error code and do not expose response secrets', async () => {
  let rejectHttp = false;
  const handle = async options => {
    if (options.url.includes('tenant_access_token')) return { code: 0, tenant_access_token: 't-test-only', expire: 7200 };
    if (rejectHttp) throw Object.assign(new Error('raw Axios headers'), { code: 'ERR_BAD_REQUEST', response: { status: 400, data: { code: 10014 } } });
    return { code: 99991661, msg: 'secret-must-not-escape' };
  };
  const httpInstance = mockHttp(handle);
  const transport = await createFeishuTransport({ appId: 'cli_fedcba9876543210', appSecret: 'test-only', domain: 'feishu' }, { httpInstance });
  try {
    await assert.rejects(transport.identity(), error => error.code === 'feishu-99991661' && !error.message.includes('secret-must-not-escape'));
    rejectHttp = true;
    await assert.rejects(transport.identity(), error => error.code === 'feishu-10014' && error.message === 'feishu-authentication-failed');
  } finally { await transport.close(); }
});

test('attachment download forwards AbortSignal to cancel an in-flight HTTP request', async t => {
  let started;
  const pending = new Promise(resolve => { started = resolve; });
  const httpInstance = mockHttp(options => {
    if (options.url.includes('tenant_access_token')) return Promise.resolve({ code: 0, tenant_access_token: 't-test-only', expire: 7200 });
    started();
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
  });
  const transport = await createFeishuTransport({ appId: 'cli_8888888888888888', appSecret: 'test-only', domain: 'feishu' }, { httpInstance });
  t.after(() => transport.close());
  const controller = new AbortController();
  const download = transport.download('om_source', { type: 'file', key: 'file_report' }, controller.signal);
  await pending;
  controller.abort();
  await assert.rejects(download, { name: 'AbortError' });
});

async function documentTools(t, handle) {
  const httpInstance = mockHttp(async request => request.url.includes('tenant_access_token')
    ? { code: 0, tenant_access_token: 't-test-documents', expire: 7200 } : handle(request));
  const transport = await createFeishuTransport({ appId: 'cli_5555555555555555', appSecret: 'test-only', domain: 'lark' }, { httpInstance });
  const definitions = new Map();
  const dispose = registerDocumentTools({ tools: { register(tool) {
    definitions.set(tool.name, tool);
    return () => definitions.delete(tool.name);
  } } }, transport);
  t.after(async () => { dispose(); await transport.close(); });
  const exec = { signal: new AbortController().signal };
  return { call: (name, args, callId = name) => definitions.get(name).execute(args, { ...exec, name, callId }),
    read: args => definitions.get('feishu_read_document').execute(args, exec),
    node: reference => definitions.get('feishu_get_wiki_node').execute({ reference }, exec), definitions, dispose };
}

test('model tools resolve Wiki links, read Docx links and page through Unicode text', async t => {
  const requests = [];
  const tools = await documentTools(t, request => {
    requests.push(request);
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.Authorization, 'Bearer t-test-documents');
    if (request.url === 'https://open.larksuite.com/open-apis/wiki/v2/spaces/get_node') {
      assert.deepEqual(request.params, { token: 'wikiNode' });
      return { code: 0, data: { node: { title: '测试文档', obj_type: 'docx', obj_token: 'documentId', creator: 'private' } } };
    }
    assert.equal(request.url, 'https://open.larksuite.com/open-apis/docx/v1/documents/documentId/raw_content');
    return { code: 0, data: { content: '一🌱三' } };
  });
  const reference = 'https://tenant.feishu.cn/wiki/wikiNode?from=from_copylink#ignored';
  const first = await tools.read({ reference, limit: 2 });
  assert.deepEqual(first, { title: '测试文档', documentToken: 'documentId', content: '一🌱', nextOffset: 2 });
  assert.deepEqual(await tools.read({ reference: 'https://example.larksuite.com/docx/documentId', offset: first.nextOffset }),
    { documentToken: 'documentId', content: '三' });
  assert.deepEqual(await tools.read({ reference: 'documentId', offset: 3 }), { documentToken: 'documentId', content: '' });
  assert.deepEqual(await tools.node('wikiNode'), { title: '测试文档', objectType: 'docx', objectToken: 'documentId' });
  assert.equal(requests.length, 5);
});

test('a non-document Wiki node remains inspectable and malformed references never request documents', async t => {
  let calls = 0;
  const tools = await documentTools(t, () => {
    calls++;
    return { code: 0, data: { node: { title: '表格', obj_type: 'sheet', obj_token: 'sheetId' } } };
  });
  await assert.rejects(tools.read({ reference: 'https://tenant.feishu.cn/wiki/node' }), /sheet/);
  assert.equal((await tools.node('node')).objectType, 'sheet');
  for (const reference of ['https://tenant.feishu.cn/sheets/table', 'https://tenant.feishu.cn/wiki/bad%2Fid', '../bad']) {
    await assert.rejects(tools.read({ reference }), /链接/);
  }
  await assert.rejects(tools.node('https://tenant.feishu.cn/docx/documentId'), /Wiki/);
  await assert.rejects(tools.read({ reference: 'documentId', limit: 8001 }), /limit/);
  assert.equal(calls, 2);
});

test('document tools identify the failing permission and never expose raw SDK errors', async t => {
  let response = { code: 99991672, msg: 'private SDK response' };
  let status;
  const tools = await documentTools(t, () => {
    if (status) throw Object.assign(new Error('private HTTP request headers'), { response: { status, data: response } });
    return response;
  });
  await assert.rejects(tools.node('wikiToken'), /wiki:node:read.*99991672/);
  await assert.rejects(tools.read({ reference: 'documentId' }), /docx:document:readonly.*99991672/);
  status = 403;
  response = { code: 1770032 };
  await assert.rejects(tools.read({ reference: 'documentId' }), error => /共享.*1770032/.test(error.message) && !error.message.includes('private'));
  status = 500;
  response = {};
  await assert.rejects(tools.node('wikiToken'), error => /HTTP 500/.test(error.message) && !error.message.includes('private'));
});

test('removing the configured tools cancels an in-flight read and revokes old definitions', async t => {
  let started;
  const pending = new Promise(resolve => { started = resolve; });
  let calls = 0;
  const tools = await documentTools(t, ({ signal }) => {
    calls++;
    started();
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const tool = tools.definitions.get('feishu_read_document');
  const read = tools.read({ reference: 'docxToken' });
  await pending;
  tools.dispose();
  await assert.rejects(read, { name: 'AbortError' });
  assert.equal(tools.definitions.size, 0);
  await assert.rejects(tool.execute({ reference: 'docxToken' }, { signal: new AbortController().signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('create, inspect and paginate a Wiki-backed Docx at the same revision using the configured SDK domain', async t => {
  const root = 'https://open.larksuite.com/open-apis/docx/v1/documents';
  const document = { document_id: 'docA', revision_id: 3, title: '测试' };
  const page = { block_id: 'docA', block_type: 1, children: ['paraA'] };
  const paragraph = { block_id: 'paraA', block_type: 2, text: { elements: [{ text_run: { content: '内容' } }] } };
  let infoQueries = 0;
  const tools = await documentTools(t, request => {
    assert.equal(request.headers.Authorization, 'Bearer t-test-documents');
    if (request.method === 'POST' && request.url === root) {
      assert.deepEqual(request.data, { title: '测试', folder_token: 'folderA' });
      return { code: 0, data: { document } };
    }
    assert.equal(request.method, 'GET');
    if (request.url.endsWith('/wiki/v2/spaces/get_node')) return { code: 0, data: { node: { title: 'Wiki', obj_type: 'docx', obj_token: 'docA' } } };
    if (request.url === root + '/docA') { infoQueries++; return { code: 0, data: { document } }; }
    assert.equal(request.params.document_revision_id, 3);
    if (request.url === root + '/docA/blocks') {
      assert.equal(request.params.page_size, 1);
      return { code: 0, data: request.params.page_token ? { items: [paragraph], has_more: false } : { items: [page], has_more: true, page_token: 'page2' } };
    }
    if (request.url === root + '/docA/blocks/paraA/children') return { code: 0, data: { has_more: false } };
    assert.equal(request.url, root + '/docA/blocks/docA');
    return { code: 0, data: { block: page } };
  });
  const doc = await tools.call('feishu_create_document', { title: '测试', folderToken: 'folderA' });
  assert.deepEqual(doc, { documentToken: 'docA', revisionId: 3, title: '测试', url: 'https://www.larksuite.com/docx/docA' });
  const reference = 'https://tenant.feishu.cn/wiki/wikiA';
  const first = await tools.call('feishu_list_document_blocks', { reference, pageSize: 1 });
  assert.deepEqual(first, { documentToken: 'docA', revisionId: 3, blocks: [page], nextPageToken: 'page2' });
  const next = await tools.call('feishu_list_document_blocks', { reference, pageSize: 1, revisionId: first.revisionId, pageToken: first.nextPageToken });
  assert.deepEqual(next.blocks, [paragraph]);
  assert.equal(next.nextPageToken, undefined);
  const leaf = await tools.call('feishu_list_document_blocks', { reference: doc.url, parentBlockId: 'paraA', revisionId: 3 });
  assert.deepEqual(leaf.blocks, []);
  const rootBlock = await tools.call('feishu_get_document_block', { reference: doc.documentToken, revisionId: 3 });
  assert.deepEqual(rootBlock.block, page);
  assert.equal(infoQueries, 1);
});

test('inserts native blocks or converts Markdown and HTML into a single nested write including table cells', async t => {
  const table = { block_id: 'tmpT', block_type: 31, children: ['tmpC'],
    table: { property: { row_size: 1, column_size: 1, merge_info: [{ row_span: 1, col_span: 1 }] } } };
  const cell = { block_id: 'tmpC', block_type: 32, table_cell: {} };
  const conversion = { first_level_block_ids: ['tmpT'], blocks: [table, cell] };
  const calls = [];
  const tools = await documentTools(t, req => {
    calls.push(req);
    if (req.url.endsWith('/wiki/v2/spaces/get_node')) return { code: 0, data: { node: { title: 'Wiki', obj_token: 'documentB', obj_type: 'docx' } } };
    assert.equal(req.method, 'POST');
    if (req.url.endsWith('/blocks/convert')) return { code: 0, data: conversion };
    assert.equal(req.params.document_revision_id, 6);
    if (req.url.endsWith('/blocks/parent/descendant')) {
      assert.deepEqual(req.data, { index: 1, children_id: ['tmpT'], descendants: [
        { ...table, table: { property: { row_size: 1, column_size: 1 } } }, cell] });
    } else {
      assert.ok(req.url.endsWith('/documents/documentB/blocks/documentB/children'));
      assert.deepEqual(req.data, { index: -1, children: [{ block_type: 2, text: { elements: [{ text_run: { content: '一段话' } }] } }] });
    }
    return { code: 0, data: { children: [{ block_id: 'newBlock' }], document_revision_id: 7 } };
  });
  const common = { reference: 'https://tenant.feishu.cn/wiki/node', revisionId: 6 };
  const args = { ...common, content: '|A|\n|---|\n|1|', parentBlockId: 'parent', index: 1 };
  const md = await tools.call('feishu_insert_document_blocks', args, 'attempt-a');
  assert.deepEqual(md.blockIds, ['newBlock']);
  assert.equal(md.revisionId, 7);
  assert.equal(calls.find(row => row.url.endsWith('/blocks/convert')).data.content_type, 'markdown');
  const html = await tools.call('feishu_insert_document_blocks', { ...args, content: '<table></table>', format: 'html' }, 'attempt-b');
  assert.notEqual(md.clientToken, html.clientToken);
  assert.equal(calls.filter(row => row.url.endsWith('/blocks/convert')).at(-1).data.content_type, 'html');
  const native = { ...common, blocks: [{ block_type: 2, text: { elements: [{ text_run: { content: '一段话' } }] } }] };
  const first = await tools.call('feishu_insert_document_blocks', native, 'durable-id');
  const replay = await tools.call('feishu_insert_document_blocks', native, 'durable-id');
  assert.equal(first.clientToken, replay.clientToken);
  assert.equal(calls.at(-1).params.client_token, replay.clientToken);
  assert.equal(table.table.property.merge_info.length, 1);
});

test('updates rich text, batches different blocks and deletes only the requested range at a checked revision', async t => {
  const clientToken = '01020304-0506-4708-890a-0b0c0d0e0f10';
  const reference = 'documentC';
  const textUpdate = { block_id: 'para', update_text_elements: { elements: [{ text_run: { content: '粗体', text_element_style: { bold: true } } }] } };
  const rowUpdate = { block_id: 'table', insert_table_row: { row_index: 1 } };
  let version = 9;
  const mutations = [];
  const tools = await documentTools(t, req => {
    if (req.method === 'GET') return { code: 0, data: { document: { document_id: reference, revision_id: version, title: '测试' } } };
    mutations.push(req);
    assert.equal(req.params.client_token, clientToken);
    assert.equal(req.params.document_revision_id, version);
    version++;
    if (req.url.endsWith('/blocks/para')) {
      assert.equal(req.method, 'PATCH');
      assert.deepEqual(req.data, { update_text_elements: textUpdate.update_text_elements });
      return { code: 0, data: { block: { block_id: 'para' }, document_revision_id: version } };
    }
    if (req.url.endsWith('/blocks/batch_update')) {
      assert.equal(req.method, 'PATCH');
      assert.deepEqual(req.data.requests, [textUpdate, rowUpdate]);
      return { code: 0, data: { blocks: [{ block_id: 'para' }, { block_id: 'table' }], document_revision_id: version } };
    }
    assert.ok(req.url.endsWith('/blocks/parent/children/batch_delete'));
    assert.equal(req.method, 'DELETE');
    assert.deepEqual(req.data, { start_index: 1, end_index: 3 });
    return { code: 0, data: { document_revision_id: version } };
  });
  const first = await tools.call('feishu_update_document_blocks', { reference, revisionId: 9, updates: [textUpdate], clientToken });
  const batch = await tools.call('feishu_update_document_blocks', { reference, revisionId: first.revisionId, updates: [textUpdate, rowUpdate], clientToken });
  assert.deepEqual(batch.blockIds, ['para', 'table']);
  await assert.rejects(tools.call('feishu_update_document_blocks', { reference, updates: [textUpdate, textUpdate] }), /不同/);
  const range = { reference, parentBlockId: 'parent', startIndex: 1, endIndex: 3, clientToken };
  await assert.rejects(tools.call('feishu_delete_document_blocks', { ...range, revisionId: 10 }), /版本已变化/);
  assert.equal(mutations.length, 2);
  const deleted = await tools.call('feishu_delete_document_blocks', { ...range, revisionId: batch.revisionId });
  assert.equal(deleted.revisionId, 12);
  assert.equal(mutations.length, 3);
});

test('rejects malformed writes and distinguishes read-only grants, resource access and uncertain creates', async t => {
  let calls = 0, failure = 99991672;
  const tools = await documentTools(t, req => {
    calls++;
    if (req.url.endsWith('/get_node')) return { code: 0, data: { node: { title: '表', obj_type: 'sheet', obj_token: 'sheet' } } };
    if (failure === 500) throw Object.assign(new Error('private headers'), { response: { status: 500 } });
    return { code: failure, msg: 'secret hidden' };
  });
  await assert.rejects(tools.call('feishu_insert_document_blocks', { reference: 'doc', parentBlockId: '../x', content: 'text' }), /资源标识/);
  await assert.rejects(tools.call('feishu_insert_document_blocks', { reference: 'doc', content: 'text', blocks: [] }), /正文/);
  await assert.rejects(tools.call('feishu_delete_document_blocks', { reference: 'doc', startIndex: 1, endIndex: 1, revisionId: 2 }), /删除范围/);
  assert.equal(calls, 0);
  await assert.rejects(tools.call('feishu_insert_document_blocks', { reference: 'https://site.feishu.cn/wiki/node', content: 'x' }), /sheet/);
  await assert.rejects(tools.call('feishu_create_document', { title: '文档' }), /docx:document.*99991672/);
  failure = 1770032;
  await assert.rejects(tools.call('feishu_create_document', { title: '文档' }), /编辑权限.*1770032/);
  failure = 500;
  await assert.rejects(tools.call('feishu_create_document', { title: '文档' }), error => /结果待确认/.test(error.message) && !error.message.includes('private'));
  assert.equal(calls, 4);
});

test('accepts the empty root folder sent by the live model and Feishu latest-revision conventions', async t => {
  const block = { block_id: 'paragraph' };
  const tools = await documentTools(t, req => {
    if (req.url.endsWith('/documents')) {
      assert.deepEqual(req.data, { title: '根目录文档' });
      return { code: 0, data: { document: { document_id: 'docRoot', revision_id: 1, title: '根目录文档' } } };
    }
    if (req.method === 'GET' && req.url.endsWith('/documents/docRoot/blocks')) {
      assert.equal(req.params.page_token, undefined);
      return { code: 0, data: { items: [], has_more: false } };
    }
    assert.ok(req.url.endsWith('/documents/docRoot/blocks/docRoot/children'));
    assert.equal(req.params.document_revision_id, undefined);
    assert.ok(req.params.client_token);
    return { code: 0, data: { children: [block], document_revision_id: 2 } };
  });
  const doc = await tools.call('feishu_create_document', { title: '根目录文档', folderToken: '' });
  const listed = await tools.call('feishu_list_document_blocks', { reference: doc.documentToken, revisionId: 1, pageToken: '' });
  assert.deepEqual(listed.blocks, []);
  const result = await tools.call('feishu_insert_document_blocks', { reference: doc.documentToken, parentBlockId: '',
    revisionId: -1, clientToken: '', blocks: [{ block_type: 2, text: { elements: [{ text_run: { content: '正文' } }] } }] });
  assert.deepEqual(result.blockIds, ['paragraph']);
});
