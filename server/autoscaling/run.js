'use strict';
const common = require('oci-common');
const { normalizeSettings } = require('./model');
const { TagState } = require('./state');
const { RuntimeState } = require('./runtime-state');
const { OciAdapter } = require('./oci');
const { Controller } = require('./controller');
const { createLogger } = require('./logger');
const logger = createLogger(process.env.CI_COMPOSE_AUTOSCALER_LOG_FILE);

async function main() {
  const input = JSON.parse(process.env.CI_COMPOSE_AUTOSCALING || '{}');
  const settings = normalizeSettings(input);
  if (!settings || !/^[a-f0-9-]{36}$/.test(input.groupId || '')) throw new Error('Valid enabled autoscaling group settings are required');
  settings.groupId = input.groupId;
  settings.stateMode = input.stateMode;
  settings.revisionId = input.revisionId;
  if (input.rolloutBarrier) {
    if (!/^[a-f0-9-]{36}$/.test(input.rolloutBarrier.revision || '') || !Number.isInteger(input.rolloutBarrier.count) || input.rolloutBarrier.count < 1 || input.rolloutBarrier.count > 100) throw new Error('Invalid rollout barrier');
    settings.rolloutBarrier = input.rolloutBarrier;
  }
  const provider = await common.ResourcePrincipalAuthenticationDetailsProvider.builder();
  const adapter = new OciAdapter(provider, settings);
  const store = input.stateMode === 'runtime' ? new RuntimeState(adapter, settings) : new TagState(adapter, settings);
  const controller = new Controller({ settings, adapter, store, logger });
  let stop = false;
  process.on('SIGTERM', () => { stop = true; });
  process.on('SIGINT', () => { stop = true; });
  logger.info({ type: 'CONTROLLER_STARTED', groupId: settings.groupId, message: 'Upward scaling only; manual scale-down uses the local API' });
  while (!stop) {
    await controller.tick();
    if (!stop) await new Promise(resolve => {
      const timer = setTimeout(done, 10000);
      function done() { clearTimeout(timer); process.off('SIGTERM', done); process.off('SIGINT', done); resolve(); }
      process.once('SIGTERM', done); process.once('SIGINT', done);
    });
  }
}
if (require.main === module) main().catch(() => { logger.error({ type: 'CONTROLLER_START_FAILED', message: 'Check configuration and Resource Principal permissions' }); process.exitCode = 1; });
module.exports = { main };
