import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readFeishuConfig } from './config.mjs';
import { FeishuStore } from './store.mjs';
import { DshBridge } from './bridge.mjs';
import { FeishuEngine, errorCode } from './engine.mjs';
import { createFeishuTransport } from './sdk.mjs';
import { registerDocumentTools } from './documents.mjs';
import { ScheduledTurns } from './scheduled-turns.mjs';

export { Config } from './config.mjs';
export const name = 'business-agents-feishu';
export const inject = ['profileContext', 'sandboxPolicy', 'credentials', 'sessionController', 'workspaceController', 'fileUploads', 'tools'];

export function apply(ctx, options) {
  const directory = join(ctx.profileContext.home, 'feishu');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let current, removeDocumentTools, retryTimer, stopped = false, reload = Promise.resolve();
  let scheduleService;
  function observeSchedules() {
    if (current) current.engine.scheduledTurns = scheduleService && new ScheduledTurns({
      schedule: scheduleService, sessions: ctx.sessionController, store: current.store,
    });
  }
  ctx.inject(['schedule'], scope => {
    scheduleService = scope.schedule;
    observeSchedules();
    return () => { scheduleService = undefined; observeSchedules(); };
  });
  let lastStatusKey;
  const status = value => {
    const key = JSON.stringify(value);
    if (key === lastStatusKey) return;
    lastStatusKey = key;
    const target = join(directory, 'status.json'), temporary = target + '.tmp';
    writeFileSync(temporary, JSON.stringify({ updatedAt: new Date().toISOString(), ...value }) + '\n', { mode: 0o600 });
    renameSync(temporary, target);
  };
  async function closeCurrent() {
    removeDocumentTools?.();
    removeDocumentTools = undefined;
    if (!current) return;
    const previous = current; current = undefined;
    try { await previous.transport.close(); }
    finally { await previous.engine.stop(); previous.store.close(); }
  }
  async function configure() {
    clearTimeout(retryTimer);
    await closeCurrent();
    if (stopped) return;
    if (!options.enabled) {
      status({ state: 'disabled' });
      return;
    }
    if (!options.appId || !options.allowedOpenIds.length) {
      status({ state: 'unconfigured', missing: options.appId ? 'allowedOpenIds' : 'appId' });
      return;
    }
    const secret = await ctx.credentials.resolve(options.appSecretEnv);
    if (stopped) return;
    if (!secret?.value) {
      status({ state: 'unconfigured', missing: 'appSecret', credentialRef: options.appSecretEnv });
      return;
    }
    let config;
    try {
      config = readFeishuConfig({ ...options, appSecret: secret.value }, ctx.sandboxPolicy.workspaceRoot);
    } catch (error) {
      status({ state: 'configuration-error', error: errorCode(error) });
      return;
    }
    const transport = await createFeishuTransport(config);
    if (stopped) { await transport.close(); return; }
    let store, engine;
    try {
      // The document API uses HTTPS independently of the messaging socket.
      removeDocumentTools = registerDocumentTools(ctx, transport);
      status({ state: 'connecting', appId: config.appId });
      const botOpenId = await transport.identity();
      if (stopped) {
        removeDocumentTools?.(); removeDocumentTools = undefined;
        await transport.close();
        return;
      }
      store = new FeishuStore(directory, config.appId);
      engine = new FeishuEngine({ config, store, transport, botOpenId,
        bridge: new DshBridge(ctx.sessionController, ctx.workspaceController, config, { transport, fileUploads: ctx.fileUploads, botOpenId }),
        onStatus: counts => status({ state: transport.state(), appId: config.appId, ...transport.eventStatus(), ...counts }) });
      current = { transport, store, engine };
      observeSchedules();
      await transport.connect(event => engine.receive(event));
      if (stopped) { await closeCurrent(); return; }
      engine.start();
    } catch (error) {
      if (engine) await engine.stop();
      await transport.close();
      store?.close(); current = undefined;
      if (stopped) return;
      status({ state: 'connection-error', error: errorCode(error), appId: config.appId });
      retryTimer = setTimeout(schedule, 30000); retryTimer.unref();
    }
  }
  function schedule() {
    reload = reload.then(configure).catch(error => status({ state: 'error', error: errorCode(error) }));
  }
  ctx.on('credentials/reference-updated', ref => {
    if (ref === options.appSecretEnv) schedule();
  });
  ctx.effect(() => {
    schedule();
    return async () => {
      stopped = true;
      clearTimeout(retryTimer);
      await reload;
      await closeCurrent();
      status({ state: 'stopped' });
    };
  });
}
