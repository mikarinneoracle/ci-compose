'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Standalone Edit → Save completion belongs to the server, not a browser tab.
class ReplacementJobs {
  constructor({ directory = path.join(__dirname, '../.ci-compose/replacements'), getConfiguration, createClient, schedule = setImmediate, delay = sleep, logger = console }) {
    Object.assign(this, { directory, getConfiguration, createClient, schedule, delay, logger });
    this.records = new Map(); this.running = new Map();
    if (fs.existsSync(directory)) for (const file of fs.readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
      const job = JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
      if (`${job.id}.json` !== file) throw new Error('Invalid replacement checkpoint');
      this.records.set(job.id, job);
      if (job.status === 'running') schedule(() => this.run(job.id));
    }
  }
  persist(job) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, `${job.id}.json`);
    fs.writeFileSync(file + '.tmp', JSON.stringify(job), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file); this.records.set(job.id, job);
  }
  summary(job) {
    return { id: job.id, sourceId: job.sourceId, replacementId: job.replacementId, status: job.status, phase: job.phase };
  }
  list(configId) {
    return [...this.records.values()].filter(job => job.configId === configId).map(job => this.summary(job));
  }
  assertIdle(configId, instanceId) {
    if ([...this.records.values()].some(job => job.configId === configId && job.status === 'running' && [job.sourceId, job.replacementId].includes(instanceId))) {
      throw new Error('A replacement is already running. Follow its progress on the main page.');
    }
  }
  start({ configuration, sourceId, replacement }) {
    this.assertIdle(configuration.id, sourceId);
    if (!replacement?.id || sourceId === replacement.id) throw new Error('Invalid standalone replacement');
    const job = { id: randomUUID(), configId: configuration.id, compartmentId: configuration.config.compartmentId,
      region: configuration.config.region, name: replacement.displayName, sourceId, replacementId: replacement.id,
      replacementGroupId: replacement.freeformTags?.ciComposeGroup || null,
      status: 'running', phase: 'creating' };
    this.persist(job); this.schedule(() => this.run(job.id)); return this.summary(job);
  }
  run(id) {
    if (this.running.has(id)) return this.running.get(id);
    const job = this.records.get(id);
    if (!job || job.status !== 'running') return Promise.resolve();
    const processing = this.process(job).catch(error => {
      job.status = 'failed'; job.error = error.message; this.persist(job);
      this.logger.error('Standalone replacement failed; inspect both CIs before retrying', { operationId: id, configId: job.configId, sourceId: job.sourceId, replacementId: job.replacementId, phase: job.phase, error: error.message });
    }).finally(() => this.running.delete(id));
    this.running.set(id, processing); return processing;
  }
  async process(job) {
    const scope = () => {
      const configuration = this.getConfiguration(job.configId);
      if (!configuration || configuration.config.compartmentId !== job.compartmentId || configuration.config.region !== job.region) throw new Error('Replacement configuration scope changed');
      return configuration;
    };
    const client = this.createClient(scope());
    const read = async id => {
      try { return await client.getContainerInstance({ containerInstanceId: id }); }
      catch (error) { if (error.statusCode === 404) return null; throw error; }
    };
    const owned = (instance, replacement = false) => {
      const group = instance?.freeformTags?.ciComposeGroup || null;
      if (!instance || instance.compartmentId !== job.compartmentId || instance.displayName !== job.name ||
          group !== (replacement ? job.replacementGroupId || null : null) ||
          group && instance.freeformTags.ciComposeRole !== 'master') throw new Error('Replacement or original ownership changed');
      return instance;
    };
    const activeReplacement = async () => {
      const instance = owned((await read(job.replacementId))?.containerInstance, true);
      if (['FAILED', 'DELETING', 'DELETED', 'INACTIVE'].includes(instance.lifecycleState)) throw new Error('Replacement is not running; original retained');
      return instance.lifecycleState === 'ACTIVE';
    };
    const wait = async (phase, check) => {
      job.phase = phase; this.persist(job);
      for (let attempt = 0; attempt < 600; attempt++) {
        scope(); if (await check()) return; await this.delay(2000);
      }
      throw new Error(`Replacement ${phase} timed out; inspect resources before retrying`);
    };
    await wait('creating', activeReplacement);
    // Gateway provisioning is independent: it must never delay old-CI cleanup.
    scope();
    if (!await activeReplacement()) throw new Error('Replacement is no longer ACTIVE; original retained');
    const original = await read(job.sourceId);
    if (original && original.containerInstance.lifecycleState !== 'DELETED') {
      const instance = owned(original.containerInstance);
      if (instance.lifecycleState !== 'DELETING') {
        if (!original.etag) throw new Error('Original CI ETag unavailable; original retained');
        job.phase = 'deleting'; this.persist(job);
        try { await client.deleteContainerInstance({ containerInstanceId: job.sourceId, ifMatch: original.etag }); }
        catch (error) {
          const current = await read(job.sourceId);
          if (current && !['DELETING', 'DELETED'].includes(current.containerInstance.lifecycleState)) throw error;
        }
      }
      await wait('deleting', async () => {
        const current = await read(job.sourceId);
        return !current || current.containerInstance.lifecycleState === 'DELETED';
      });
    }
    job.status = 'complete'; job.phase = 'complete'; delete job.error; this.persist(job);
  }
}
module.exports = { ReplacementJobs };
