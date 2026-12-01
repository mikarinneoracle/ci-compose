'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ReplacementJobs } = require('../server/replacement-jobs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-replacement-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configuration = { id: 'selected', config: { compartmentId: 'compartment', region: 'region', password: 'must-not-persist' } };
  const instance = id => ({ id, displayName: 'App 1', compartmentId: 'compartment', lifecycleState: 'ACTIVE', freeformTags: {} });
  const instances = new Map([['old', instance('old')], ['new', instance('new')]]), calls = [], errors = [];
  const client = {
    async getContainerInstance({ containerInstanceId: id }) {
      calls.push(`read:${id}`);
      if (!instances.has(id)) throw Object.assign(new Error('gone'), { statusCode: 404 });
      return { containerInstance: structuredClone(instances.get(id)), etag: 'fresh-etag' };
    },
    async deleteContainerInstance(request) {
      calls.push(`delete:${request.containerInstanceId}`); assert.equal(request.ifMatch, 'fresh-etag');
      instances.get(request.containerInstanceId).lifecycleState = 'DELETED';
    }
  };
  const gateways = { records: new Map(), async wait() {} };
  const options = { directory, getConfiguration: () => configuration, createClient: () => client, gateways,
    delay: async () => {}, schedule() {}, logger: { error: (...args) => errors.push(args) } };
  const jobs = new ReplacementJobs(options);
  const start = gatewayOperation => jobs.start({ configuration, sourceId: 'old', replacement: instances.get('new'), gatewayOperation });
  return { jobs, start, options, instances, configuration, calls, errors, client, gateways };
}
test('standalone replacement deletes original once the new CI is ACTIVE without waiting for Gateways', async t => {
  const f = fixture(t);
  f.instances.get('new').lifecycleState = 'CREATING';
  f.jobs.delay = async () => {
    assert.equal(f.calls.includes('delete:old'), false);
    f.instances.get('new').lifecycleState = 'ACTIVE';
  };
  f.gateways.wait = () => assert.fail('Gateway provisioning must not block original-CI deletion');
  const accepted = f.start({ id: 'one', ids: ['one', 'two'] });
  assert.equal(accepted.status, 'running'); assert.equal(f.calls.length, 0);
  await f.jobs.run(accepted.id);
  assert.equal(f.jobs.list('selected')[0].status, 'complete');
  assert.equal(f.calls.filter(call => call === 'delete:old').length, 1);
  assert.equal(f.instances.get('new').lifecycleState, 'ACTIVE');
});
test('server restart resumes persisted replacement without browser state or another CI create', async t => {
  const f = fixture(t), accepted = f.start();
  const restored = new ReplacementJobs(f.options); await restored.run(accepted.id);
  assert.equal(restored.list('selected')[0].status, 'complete');
  assert.equal(f.calls.filter(call => call === 'delete:old').length, 1);
  const checkpoint = fs.readFileSync(path.join(f.options.directory, `${accepted.id}.json`), 'utf8');
  assert.equal(checkpoint.includes('must-not-persist'), false);
  assert.deepEqual(restored.list('other'), []);
});
test('failed Gateway does not retain the old CI when the replacement is ACTIVE', async t => {
  const f = fixture(t);
  f.gateways.records.set('gateway', { id: 'gateway', configId: 'selected', instanceId: 'new', status: 'failed' });
  f.gateways.wait = () => assert.fail('Failed Gateway must not gate CI cleanup');
  const job = f.start({ id: 'gateway' }); await f.jobs.run(job.id);
  assert.equal(f.jobs.list('selected')[0].status, 'complete');
  assert.equal(f.calls.includes('delete:old'), true);
  assert.equal(f.gateways.records.get('gateway').status, 'failed');
});
test('configuration scope changes fail before OCI access', async t => {
  const f = fixture(t), job = f.start(); f.configuration.config.compartmentId = 'foreign';
  await f.jobs.run(job.id);
  assert.equal(f.jobs.list('selected')[0].status, 'failed'); assert.equal(f.calls.length, 0);
});
test('changed ownership, managed-group membership, missing ETag or inactive replacement retains the original', async t => {
  for (const fault of ['source-scope', 'target-scope', 'group', 'etag', 'stopped']) {
    const f = fixture(t), job = f.start();
    if (fault === 'source-scope') f.instances.get('old').compartmentId = 'foreign';
    if (fault === 'target-scope') f.instances.get('new').compartmentId = 'foreign';
    if (fault === 'group') f.instances.get('old').freeformTags.ciComposeGroup = 'managed';
    if (fault === 'stopped') f.instances.get('new').lifecycleState = 'INACTIVE';
    if (fault === 'etag') { const read = f.client.getContainerInstance; f.client.getContainerInstance = async req => ({ ...(await read(req)), etag: undefined }); }
    await f.jobs.run(job.id);
    assert.equal(f.jobs.list('selected')[0].status, 'failed', fault);
    assert.equal(f.calls.includes('delete:old'), false, fault);
  }
});
test('accepted deletion with lost response is reconciled without a duplicate delete', async t => {
  const f = fixture(t), job = f.start();
  f.client.deleteContainerInstance = async () => { f.calls.push('delete:old'); f.instances.get('old').lifecycleState = 'DELETING'; throw new Error('Lost response'); };
  f.jobs.delay = async () => { f.instances.get('old').lifecycleState = 'DELETED'; };
  await f.jobs.run(job.id);
  assert.equal(f.jobs.list('selected')[0].status, 'complete');
  assert.equal(f.calls.filter(call => call === 'delete:old').length, 1);
});
test('pending replacements block another Save of either CI', async t => {
  const f = fixture(t), job = f.start();
  assert.throws(() => f.start(), /already running/);
  assert.throws(() => f.jobs.assertIdle('selected', 'new'), /already running/);
  await f.jobs.run(job.id); assert.doesNotThrow(() => f.jobs.assertIdle('selected', 'new'));
});
test('legacy replacement checkpoints waiting on Gateway resume and clean up the original independently', async t => {
  const f = fixture(t), accepted = f.start({ id: 'old-gateway-operation' });
  const checkpoint = f.jobs.records.get(accepted.id); checkpoint.phase = 'gateway'; checkpoint.gatewayIds = ['old-gateway-operation']; f.jobs.persist(checkpoint);
  const restored = new ReplacementJobs(f.options); await restored.run(accepted.id);
  assert.equal(restored.list('selected')[0].status, 'complete');
  assert.equal(f.calls.filter(call => call === 'delete:old').length, 1);
});

test('enabling LB on a standalone CI permits only the exact newly created managed master as replacement', async t => {
  const f = fixture(t);
  f.instances.get('new').freeformTags = { ciComposeGroup: 'new-group', ciComposeRole: 'master' };
  const job = f.start(); await f.jobs.run(job.id);
  assert.equal(f.jobs.list('selected')[0].status, 'complete');
  assert.equal(f.instances.get('new').lifecycleState, 'ACTIVE');
  assert.equal(f.calls.includes('delete:old'), true);
});
