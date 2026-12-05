import { isAbsolute, relative, resolve, sep } from 'node:path';
import Schema from '@deepseek-ai/schemastery';

const appIdPattern = /^cli_[0-9a-fA-F]{16}$/;
const openIdPattern = /^ou_[\w-]+$/;
const chatIdPattern = /^oc_[\w-]+$/;

export const Config = Schema.object({
  enabled: Schema.boolean().default(true),
  appId: Schema.string().pattern(appIdPattern),
  appSecretEnv: Schema.string().pattern(/^[A-Za-z_][A-Za-z0-9_]*$/).role('credential-ref').default('FEISHU_APP_SECRET')
    .description('DSH credential reference for the Feishu App Secret.'),
  allowedOpenIds: Schema.array(Schema.string().pattern(openIdPattern)).default([])
    .description('Optional Feishu user open_id allowlist. Leave empty to claim ownership via a one-time pairing code in direct message.'),
  allowedChatIds: Schema.array(Schema.string().pattern(chatIdPattern)).default([])
    .description('Optional group chat allowlist. Leave empty to accept mentions from authorized users in any group the bot joins.'),
  domain: Schema.union(['feishu', 'lark']).default('feishu'),
  workspacePath: Schema.string().min(1).default('feishu').description('Subdirectory of the DSH workspace for Feishu sessions.'),
});

function configError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function readFeishuConfig(value, workspaceRoot = process.cwd()) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw configError('invalid-config', '飞书配置必须是 JSON 对象');
  if (value.enabled === false) return { enabled: false };
  for (const key of ['appId', 'appSecret']) {
    if (typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 256) {
      throw configError(key === 'appId' ? 'missing-app-id' : 'missing-app-secret', `请配置 ${key}`);
    }
  }
  if (!appIdPattern.test(value.appId.trim())) throw configError('invalid-app-id', 'appId 必须是 cli_ 开头的飞书应用 ID');
  const allowedOpenIds = value.allowedOpenIds || [];
  if (!Array.isArray(allowedOpenIds)
    || allowedOpenIds.some(id => typeof id !== 'string' || !openIdPattern.test(id))) {
    throw configError('invalid-allowed-open-ids', 'allowedOpenIds 必须是飞书 open_id 数组');
  }
  const allowedChatIds = value.allowedChatIds || [];
  if (!Array.isArray(allowedChatIds) || allowedChatIds.some(id => typeof id !== 'string' || !chatIdPattern.test(id))) {
    throw configError('invalid-allowed-chat-ids', 'allowedChatIds 必须是飞书群 chat_id 数组');
  }
  if (value.domain !== undefined && !['feishu', 'lark'].includes(value.domain)) {
    throw configError('invalid-domain', 'domain 仅支持 feishu 或 lark');
  }
  const workspacePath = resolve(workspaceRoot, value.workspacePath || 'feishu');
  const subdirectory = relative(workspaceRoot, workspacePath);
  if (!subdirectory || subdirectory === '..' || subdirectory.startsWith('..' + sep) || isAbsolute(subdirectory)) {
    throw configError('invalid-workspace-path', 'workspacePath 必须是 DSH 工作区根目录下的子目录');
  }
  return { enabled: true, appId: value.appId.trim(), appSecret: value.appSecret.trim(),
    allowedOpenIds: [...new Set(allowedOpenIds)], allowedChatIds: [...new Set(allowedChatIds)],
    domain: value.domain || 'feishu', workspacePath };
}
