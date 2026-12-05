import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Config, apply } from '@business-agents/dsh-feishu';

test('the installed entry resolves the configured secret from DSH and follows its update event', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-feishu-profile-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = Config({
    appId: 'cli_0123456789abcdef', allowedOpenIds: ['ou_owner'], appSecretEnv: 'SALES_BOT_SECRET',
  });
  const reads = [];
  const listeners = new Map();
  let dispose;
  const ctx = {
    profileContext: { home }, sandboxPolicy: { workspaceRoot: home },
    credentials: { async resolve(ref) { reads.push(ref); } },
    inject() {}, on(event, callback) { listeners.set(event, callback); },
    effect(start) { dispose = start(); },
  };
  const status = () => JSON.parse(readFileSync(join(home, 'feishu', 'status.json'), 'utf8'));
  apply(ctx, config);
  try {
    await setImmediate();
    assert.equal(status().state, 'unconfigured');
    assert.equal(status().missing, 'appSecret');
    assert.equal(status().credentialRef, 'SALES_BOT_SECRET');
    const changed = listeners.get('credentials/reference-updated');
    changed('ANOTHER_BOT_SECRET');
    await setImmediate();
    assert.deepEqual(reads, ['SALES_BOT_SECRET']);
    changed('SALES_BOT_SECRET');
    await setImmediate();
    assert.deepEqual(reads, ['SALES_BOT_SECRET', 'SALES_BOT_SECRET']);
  } finally {
    await dispose();
  }
  assert.equal(status().state, 'stopped');
});

test('configuration errors expose a safe code, unchanged status avoids rewrites, and stopping cancels pending configure', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-feishu-profile-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const statusPath = join(home, 'feishu', 'status.json');
  const status = () => JSON.parse(readFileSync(statusPath, 'utf8'));

  let dispose, listeners = new Map();
  const invalidConfig = Config({
    appId: 'cli_0123456789abcdef', allowedOpenIds: ['ou_owner'], workspacePath: '../outside',
  });
  apply({
    profileContext: { home }, sandboxPolicy: { workspaceRoot: home },
    credentials: { async resolve() { return { value: 'test-only-secret' }; } },
    inject() {}, on(event, callback) { listeners.set(event, callback); },
    effect(start) { dispose = start(); },
  }, invalidConfig);
  try {
    await setImmediate();
    const first = status();
    assert.equal(first.state, 'configuration-error');
    assert.equal(first.error, 'invalid-workspace-path');
    listeners.get('credentials/reference-updated')('FEISHU_APP_SECRET');
    await setImmediate();
    assert.equal(status().updatedAt, first.updatedAt);
  } finally {
    await dispose();
  }
  assert.equal(status().state, 'stopped');

  let releaseSecret;
  let toolsRegistered = 0;
  const pendingSecret = new Promise(resolve => { releaseSecret = resolve; });
  const validConfig = Config({ appId: 'cli_0123456789abcdef', allowedOpenIds: ['ou_owner'] });
  apply({
    profileContext: { home }, sandboxPolicy: { workspaceRoot: home },
    credentials: { resolve: () => pendingSecret },
    tools: { register() { toolsRegistered++; return () => {}; } },
    inject() {}, on() {}, effect(start) { dispose = start(); },
  }, validConfig);
  await setImmediate();
  const stopping = dispose();
  releaseSecret({ value: 'test-only-secret' });
  await stopping;
  assert.equal(toolsRegistered, 0);
  assert.equal(status().state, 'stopped');
});
