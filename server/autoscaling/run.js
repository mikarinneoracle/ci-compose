'use strict';
const { randomUUID } = require('node:crypto');
const common = require('oci-common');
const { normalizeSettings } = require('./model');
const { TagState } = require('./state');
const { OciAdapter } = require('./oci');
const { Controller } = require('./controller');

async function main() {
  const input = JSON.parse(process.env.CI_COMPOSE_AUTOSCALING || '{}');
  const settings = normalizeSettings(input);
  if (!settings || !/^[a-f0-9-]{36}$/.test(input.groupId || '')) throw new Error('Valid enabled autoscaling group settings are required');
  settings.groupId = input.groupId;
  const provider = await common.ResourcePrincipalAuthenticationDetailsProvider.builder();
  const adapter = new OciAdapter(provider, settings);
  const store = new TagState(adapter, settings, randomUUID());
  const controller = new Controller({ settings, adapter, store });
  let stop = false;
  process.on('SIGTERM', () => { stop = true; });
  process.on('SIGINT', () => { stop = true; });
  console.log(`Autoscaling controller started for group ${settings.groupId}; upward scaling only`);
  while (!stop) {
    await controller.tick();
    if (!stop) await new Promise(resolve => {
      const timer = setTimeout(done, 10000);
      function done() { clearTimeout(timer); process.off('SIGTERM', done); process.off('SIGINT', done); resolve(); }
      process.once('SIGTERM', done); process.once('SIGINT', done);
    });
  }
}
if (require.main === module) main().catch(() => { console.error('Autoscaling controller startup failed; check configuration and Resource Principal permissions'); process.exitCode = 1; });
module.exports = { main };
