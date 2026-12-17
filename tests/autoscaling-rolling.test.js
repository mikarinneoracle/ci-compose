'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RollingJobs } = require('../server/autoscaling/rolling-jobs');
const { prepareMaster, GROUP_TAG, ROLE_TAG, CONTROL_TAG, OP_TAG } = require('../server/autoscaling/model');
const { prepareMasterRedeploy } = require('../server/autoscaling/redeploy');
function fixture(t, { children = 2, minimum = 2, scale = true, runtimeSource = false,
  vnics = [{ subnetId: 'private', purpose: 'PRIMARY' }] } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-compose-rolling-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = 1000, sequence = 0, blocked = false, loseResponse = false;
  const events = [], instances = new Map(), backends = new Map(), etags = new Map(), tokens = new Map();
  const app = { compartmentId: 'compartment', displayName: 'PHP 2', shape: 'CI.Standard.E4.Flex', shapeConfig: { ocpus: 1, memoryInGBs: 4 },
    freeformTags: { app: '8080' }, volumes: [], vnics,
    containers: [{ displayName: 'app', imageUrl: 'php:new', environmentVariables: { PRIVATE_TEST_VALUE: 'never-in-status' } }] };
  const master = { ...prepareMaster(app, { enabled: true, region: 'eu-frankfurt-1', compartmentId: app.compartmentId, scaleOutEnabled: scale,
    minReplicas: minimum, maxReplicas: 4, rollingUpdate: { drainSeconds: 5 }, startupTimeoutSeconds: 60,
    loadBalancer: { type: 'lb', backendPort: 8080, create: { displayName: 'PHP LB', subnetIds: ['public'] } } }, runtimeSource ? { stateMode: 'runtime' } : {}), id: 'old-master', lifecycleState: 'ACTIVE', ip: '10.0.0.1' };
  const settings = JSON.parse(master.containers.at(-1).environmentVariables.CI_COMPOSE_AUTOSCALING);
  instances.set(master.id, master); etags.set(master.id, '1'); backends.set(master.ip, 'OK');
  for (let n = 1; n <= children; n++) {
    const child = { ...structuredClone(master), id: `child-${n}`, displayName: `PHP 2 auto-scaled ${n}`, ip: `10.0.0.${n + 1}` };
    child.freeformTags[ROLE_TAG] = 'child'; instances.set(child.id, child); etags.set(child.id, '1'); backends.set(child.ip, 'OK');
  }
  const adapter = {
    async listInstances() { return [...instances.values()].map(i => structuredClone(i)); },
    async getTaggedInstance(id) { return { instance: structuredClone(instances.get(id)), etag: etags.get(id) }; },
    async getInstance(id) { return structuredClone(instances.get(id)); },
    async privateIp(instance) { return instance.ip; },
    async findBalancer() { return { id: 'lb', compartmentId: 'compartment', lifecycleState: 'ACTIVE', freeformTags: { [GROUP_TAG]: settings.groupId } }; },
    async sealRevision(id, revision) { events.push(`revision:${id}:${revision}`); },
    validateBalancer() {},
    async backendStatus(id, ip) { return backends.get(ip) || 'NOT_REGISTERED'; },
    async updateTags() { throw new Error('Rolling update must not update instance metadata'); },
    async claimEndpoint() { throw new Error('Rolling update must not add endpoint tags'); },
    async drainBackend(id, ip) { events.push(`drain:${ip}`); backends.set(ip, 'DRAINING'); },
    async deregister(id, ip) { events.push(`deregister:${ip}`); backends.delete(ip); },
    async register(id, ip) { if (blocked && ip === '10.0.1.2') return false; events.push(`healthy:${ip}`); backends.set(ip, 'OK'); return true; },
    async deleteGroupInstance(id, role) {
      if (['DELETED', 'DELETING'].includes(instances.get(id).lifecycleState)) return;
      assert.equal(instances.get(id).freeformTags[ROLE_TAG], role);
      assert.equal(backends.has(instances.get(id).ip), false, 'backend must be removed before deletion');
      assert.ok([...backends.values()].includes('OK'), 'a healthy peer must serve throughout deletion');
      events.push(`delete:${id}`); instances.get(id).lifecycleState = 'DELETED';
    },
    async replacementTemplate({ id }) { const source = structuredClone(instances.get(id)); return { master: source, containers: source.containers }; },
    async createChild(details, token) {
      assert.equal(tokens.has(token), false, 'ambiguous responses must be discovered instead of creating twice');
      const id = `new-${++sequence}`;
      const instance = { ...structuredClone(details), id, lifecycleState: 'ACTIVE', ip: `10.0.1.${sequence}` };
      instances.set(id, instance); etags.set(id, '1'); tokens.set(token, id); events.push(`create:${id}:${details.displayName}`);
      if (loseResponse) { loseResponse = false; throw new Error('Lost create response'); }
      return structuredClone(instance);
    }
  };
  const client = {
    async getContainerInstance({ containerInstanceId }) { const r = await adapter.getTaggedInstance(containerInstanceId); return { containerInstance: r.instance, etag: r.etag }; },
    async updateContainerInstance(r) { await adapter.updateTags(r.containerInstanceId, r.updateContainerInstanceDetails.freeformTags, r.ifMatch); },
    async stopContainerInstance({ containerInstanceId }) {
      assert.equal(backends.has(instances.get(containerInstanceId).ip), false);
      events.push(`stop:${containerInstanceId}`); instances.get(containerInstanceId).lifecycleState = 'INACTIVE'; etags.set(containerInstanceId, 'stopped');
    },
    async listContainerInstances() { return { containerInstanceCollection: { items: await adapter.listInstances() } }; }
  };
  const context = { settings, master: structuredClone(master), control: master.freeformTags[CONTROL_TAG] ? JSON.parse(master.freeformTags[CONTROL_TAG]) : { v: 1, d: settings.minReplicas, p: false, c: 0 }, etag: '1', client };
  const options = { directory, createContext: async () => ({ adapter, client }), clock: () => now, delay: async ms => { now += ms; }, schedule() {} };
  const jobs = new RollingJobs(options); const job = jobs.start(prepareMasterRedeploy(context, app), { configId: 'selected', requestConfig: {} });
  return { jobs, job, options, events, instances, settings, backends, adapter,
    blockHealth: value => { blocked = value; }, loseNextCreate: () => { loseResponse = true; } };
}

test('rolling update drains and replaces one member at a time, waiting for health before the next deletion', async t => {
  const f = fixture(t); await f.jobs.run(f.job.id);
  const result = f.jobs.get(f.job.id, 'selected');
  assert.equal(result.status, 'complete', result.error);
  assert.equal(result.completed, 3);
  assert.equal(result.deploymentName, 'PHP 2');
  assert.equal(result.groupId, f.settings.groupId);
  assert.equal(result.settings.loadBalancer.backendPort, 8080);
  assert.ok(f.events.indexOf('healthy:10.0.1.1') < f.events.indexOf('delete:child-1'));
  assert.ok(f.events.indexOf('healthy:10.0.1.2') < f.events.indexOf('delete:child-2'));
  const master = f.instances.get(result.replacementId);
  assert.equal(master.freeformTags[GROUP_TAG], f.settings.groupId);
  assert.equal(master.freeformTags[CONTROL_TAG], undefined);
  assert.equal(JSON.parse(master.freeformTags.ciComposeConfig).v, 2);
  assert.equal(master.freeformTags.ciComposeRevision, f.job.id);
  assert.equal(f.events.filter(e => e === 'delete:old-master').length, 1);
  assert.equal(f.events.some(e => e.startsWith('stop:')), false);
  assert.equal(JSON.stringify(result).includes('never-in-status'), false);
  const checkpoint = fs.readFileSync(path.join(f.options.directory, `${f.job.id}.json`), 'utf8');
  assert.equal(checkpoint.includes('never-in-status'), false, 'successful jobs erase application payloads');
});

test('failed replacement health stops later deletions and server restart resumes with the same token', async t => {
  const f = fixture(t); f.blockHealth(true); await f.jobs.run(f.job.id);
  const failed = f.jobs.get(f.job.id, 'selected');
  assert.equal(failed.status, 'failed'); assert.match(failed.error, /health.*timed out/);
  assert.equal(f.events.includes('delete:child-2'), false);
  assert.equal(f.instances.get(failed.replacementId).freeformTags[CONTROL_TAG], undefined);
  assert.equal(JSON.parse(f.instances.get(failed.replacementId).containers.at(-1).environmentVariables.CI_COMPOSE_AUTOSCALING).rolloutBarrier.revision, f.job.id);
  assert.throws(() => f.jobs.assertIdle('other-config', f.settings.groupId), /rolling update owns/);
  const restarted = new RollingJobs(f.options); f.blockHealth(false);
  restarted.retry(f.job.id, 'selected'); await restarted.run(f.job.id);
  assert.equal(restarted.get(f.job.id, 'selected').status, 'complete');
  assert.equal(f.events.filter(e => e.startsWith('create:')).length, 3);
});

test('fixed minimum reduction removes surplus replicas only through the rolling update', async t => {
  const f = fixture(t, { minimum: 2, scale: false }); await f.jobs.run(f.job.id);
  const result = f.jobs.get(f.job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  assert.equal([...f.instances.values()].filter(i => i.lifecycleState === 'ACTIVE').length, 2);
  assert.equal(f.events.filter(e => e.startsWith('create:')).length, 2);
  assert.ok(f.events.includes('delete:child-2'));
});

test('raising minimum from one creates a healthy peer before deleting master and uses unique child names', async t => {
  const f = fixture(t, { children: 0, minimum: 3, scale: false }); await f.jobs.run(f.job.id);
  const result = f.jobs.get(f.job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  assert.ok(f.events.indexOf('healthy:10.0.1.1') < f.events.indexOf('delete:old-master'));
  const active = [...f.instances.values()].filter(i => i.lifecycleState === 'ACTIVE');
  assert.equal(active.length, 3); assert.equal(new Set(active.map(i => i.displayName)).size, 3);
});

test('lost master create response resumes without duplicate creation or deleting later replicas', async t => {
  const f = fixture(t); f.loseNextCreate(); await f.jobs.run(f.job.id);
  assert.equal(f.jobs.get(f.job.id, 'selected').status, 'failed');
  assert.equal(f.events.some(e => e.startsWith('delete:child')), false);
  f.jobs.retry(f.job.id, 'selected'); await f.jobs.run(f.job.id);
  const result = f.jobs.get(f.job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  assert.equal(f.events.filter(e => e.startsWith('create:')).length, 3);
  assert.throws(() => f.jobs.get(f.job.id, 'unrelated'), /not found/);
});

test('server startup automatically continues a persisted running job with private checkpoints', async t => {
  const f = fixture(t); const scheduled = [];
  const restarted = new RollingJobs({ ...f.options, schedule: callback => scheduled.push(callback) });
  assert.equal(scheduled.length, 1);
  assert.equal(fs.statSync(path.join(f.options.directory, `${f.job.id}.json`)).mode & 0o777, 0o600);
  await scheduled[0]();
  const result = restarted.get(f.job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
});

for (const existing of [false, true]) test(`Resume repairs a persisted rejected SELinux default request; existing result ${existing}`, async t => {
  const f = fixture(t, { children: 0, minimum: 2, scale: false });
  const create = f.adapter.createChild; let reject = true, rejectedToken;
  f.adapter.createChild = async (details, token) => {
    if (reject) {
      reject = false; rejectedToken = token;
      details.containers[0].securityContext = { securityContextType: 'LINUX', runAsUser: null, runAsGroup: null,
        isNonRootUserCheckEnabled: false, isRootFileSystemReadonly: false, seLinuxOptions: { type: null }, seccompProfile: null };
      if (existing) await create(details, token);
      throw Object.assign(new Error('User not whitelisted to use seLinuxOptions parameter'), { statusCode: 404 });
    }
    for (const container of details.containers) if (container.securityContext) {
      assert.equal(Object.hasOwn(container.securityContext, 'seLinuxOptions'), false);
      assert.equal(container.securityContext.isRootFileSystemReadonly, false);
    }
    return create(details, token);
  };
  await f.jobs.run(f.job.id);
  assert.match(f.jobs.get(f.job.id, 'selected').error, /404.*seLinuxOptions/);
  assert.equal(f.events.includes('stop:old-master'), false, 'bootstrap rejection must not stop the only serving master');
  const restarted = new RollingJobs(f.options);
  restarted.retry(f.job.id, 'selected'); await restarted.run(f.job.id);
  const result = restarted.get(f.job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  assert.equal(restarted.jobs.get(f.job.id).bootstrap.token === rejectedToken, existing);
  assert.equal(f.events.filter(event => event.startsWith('create:')).length, 3, 'existing result is adopted without duplicate creation');
});

test('ambiguous create failures retain original security payload and token on Resume', async t => {
  const f = fixture(t, { children: 0, minimum: 2, scale: false }); let token;
  f.adapter.createChild = async (details, incomingToken) => {
    token ||= incomingToken; assert.equal(incomingToken, token);
    details.containers[0].securityContext = { securityContextType: 'LINUX', seLinuxOptions: { type: null } };
    throw new Error('Network response lost');
  };
  await f.jobs.run(f.job.id);
  const restarted = new RollingJobs(f.options); restarted.retry(f.job.id, 'selected'); await restarted.run(f.job.id);
  assert.equal(restarted.jobs.get(f.job.id).bootstrap.token, token);
  assert.equal(Object.hasOwn(restarted.jobs.get(f.job.id).bootstrap.details.containers[0].securityContext, 'seLinuxOptions'), true);
});


test('lost master deletion response resumes with no second delete, stop or metadata write', async t => {
  const f = fixture(t), remove = f.adapter.deleteGroupInstance; let lose = true;
  f.adapter.deleteGroupInstance = async (id, role) => { await remove(id, role); if (id === 'old-master' && lose) { lose = false; throw new Error('Lost deletion response'); } };
  await f.jobs.run(f.job.id); assert.equal(f.jobs.get(f.job.id, 'selected').status, 'failed');
  f.jobs.retry(f.job.id, 'selected'); await f.jobs.run(f.job.id);
  assert.equal(f.jobs.get(f.job.id, 'selected').status, 'complete');
  assert.equal(f.events.filter(e => e === 'delete:old-master').length, 1);
  assert.equal(f.events.some(e => e.startsWith('stop:')), false);
});

test('master VNIC security settings are checkpointed before drain and inherited after resume', async t => {
  const f = fixture(t, { vnics: [{ subnetId: 'private', purpose: 'PRIMARY', isPublicIpAssigned: true },
    { subnetId: 'storage', purpose: 'SECONDARY' }, { subnetId: 'new-storage', purpose: 'SECONDARY' }] });
  const drain = f.adapter.drainBackend, remove = f.adapter.deleteGroupInstance;
  const liveVnics = f.instances.get('old-master').vnics;
  liveVnics.pop();
  Object.assign(liveVnics[0], { nsgIds: ['manual-nsg'], skipSourceDestCheck: true, isPublicIpAssigned: false,
    privateIp: '10.0.0.1', hostnameLabel: 'old-master' });
  Object.assign(liveVnics[1], { nsgIds: ['storage-nsg'], skipSourceDestCheck: false, isPublicIpAssigned: false });
  liveVnics.reverse();
  const expected = [{ subnetId: 'private', purpose: 'PRIMARY', nsgIds: ['manual-nsg'],
    skipSourceDestCheck: true, isPublicIpAssigned: false }, { subnetId: 'storage', purpose: 'SECONDARY',
    nsgIds: ['storage-nsg'], skipSourceDestCheck: false, isPublicIpAssigned: false },
    { subnetId: 'new-storage', purpose: 'SECONDARY' }];
  const checkpoint = path.join(f.options.directory, `${f.job.id}.json`);
  f.adapter.drainBackend = async (id, ip) => {
    if (ip === '10.0.0.1') assert.deepEqual(JSON.parse(fs.readFileSync(checkpoint, 'utf8')).plan.details.vnics, expected);
    await drain(id, ip);
  };
  f.adapter.deleteGroupInstance = async (id, role) => {
    await remove(id, role);
    if (id === 'old-master') throw new Error('Lost deletion response');
  };
  await f.jobs.run(f.job.id);
  assert.match(f.jobs.get(f.job.id, 'selected').error, /Lost deletion response/);
  f.adapter.deleteGroupInstance = remove;
  const readTemplate = f.adapter.replacementTemplate;
  f.adapter.replacementTemplate = async request => {
    assert.notEqual(request.id, 'old-master');
    return readTemplate(request);
  };
  const resumed = new RollingJobs(f.options);
  resumed.retry(f.job.id, 'selected'); await resumed.run(f.job.id);
  assert.equal(resumed.get(f.job.id, 'selected').status, 'complete');
  const replacements = [...f.instances.values()].filter(instance => instance.id.startsWith('new-'));
  assert.equal(replacements.length, 3);
  assert.deepEqual(f.instances.get(resumed.get(f.job.id, 'selected').replacementId).vnics, expected);
  for (const replacement of replacements.filter(instance => instance.freeformTags[ROLE_TAG] === 'child')) {
    assert.deepEqual(replacement.vnics, expected.map(vnic => ({ ...vnic, isPublicIpAssigned: false })));
  }
});

test('a failed source VNIC read stops rolling update before any resource changes', async t => {
  const f = fixture(t, { children: 0 });
  f.adapter.replacementTemplate = async () => { throw new Error('VNIC read denied'); };
  await f.jobs.run(f.job.id);
  const failed = f.jobs.get(f.job.id, 'selected');
  assert.match(failed.error, /VNIC read denied/);
  assert.equal(failed.canCancel, true);
  assert.deepEqual(f.events, []);
});

test('archive verifies group removal in OCI and retains the failed checkpoint across restart', async t => {
  const f = fixture(t);
  const checkpoint = f.jobs.jobs.get(f.job.id);
  Object.assign(checkpoint, { status: 'failed', phase: 'health', error: 'Backend health timeout', balancerId: 'lb' });
  f.jobs.persist(checkpoint);
  const archive = () => f.jobs.archive(f.job.id, 'selected');
  await assert.rejects(f.jobs.archive(f.job.id, 'other-config'), { statusCode: 404 });
  f.instances.get('old-master').lifecycleState = 'DELETING';
  await assert.rejects(archive(), /Container Instances still exist/);
  for (const instance of f.instances.values()) instance.lifecycleState = 'DELETED';
  f.instances.get('old-master').freeformTags = {};
  f.adapter.listInstances = async () => [];
  f.instances.get('old-master').lifecycleState = 'FAILED';
  await assert.rejects(archive(), /Container Instances still exist/);
  f.instances.get('old-master').lifecycleState = 'DELETED';
  f.adapter.findBalancer = async options => {
    assert.equal(options.includeInactive, true);
    return { lifecycleState: 'DELETING' };
  };
  await assert.rejects(archive(), /load balancer still exists/);
  f.adapter.findBalancer = async () => undefined;
  f.adapter.getBalancer = async id => { assert.equal(id, 'lb'); return { lifecycleState: 'FAILED' }; };
  await assert.rejects(archive(), /load balancer still exists/);
  f.adapter.getBalancer = async () => { throw Object.assign(new Error('Forbidden'), { statusCode: 403 }); };
  await assert.rejects(archive(), { statusCode: 403 });
  assert.equal(f.jobs.get(f.job.id, 'selected').status, 'failed');
  f.adapter.getBalancer = async () => { throw Object.assign(new Error('Not found'), { statusCode: 404 }); };
  const archived = await archive();
  assert.equal(archived.status, 'archived');
  assert.equal(archived.error, checkpoint.error);
  assert.deepEqual(f.jobs.jobs.get(f.job.id).plan, checkpoint.plan);
  assert.deepEqual(f.events, []);
  const restarted = new RollingJobs(f.options);
  assert.equal(restarted.get(f.job.id, 'selected').status, 'archived');
  assert.equal(restarted.forGroup(f.settings.groupId), null);
  assert.doesNotThrow(() => restarted.assertIdle('selected', f.settings.groupId));
  assert.throws(() => restarted.retry(f.job.id, 'selected'), /Only a failed rolling update/);
  assert.equal((await archive()).status, 'archived');
});

test('runtime bootstrap adopts an automatically created slot using the shared stable token', async t => {
  const { operationToken } = require('../server/autoscaling/runtime-state');
  const { childFromMaster } = require('../server/autoscaling/model');
  const f = fixture(t, { children: 0, minimum: 2, runtimeSource: true });
  const template = f.adapter.replacementTemplate, token = operationToken(f.settings, 'child', 1); let injected;
  f.adapter.replacementTemplate = async request => {
    const result = await template(request);
    if (request.id === 'old-master' && !injected) injected = await f.adapter.createChild(childFromMaster(result.master, result.containers, token, 'PHP 2 auto-scaled 1'), token);
    return result;
  };
  await f.jobs.run(f.job.id);
  const result = f.jobs.get(f.job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  assert.equal(f.jobs.jobs.get(f.job.id).bootstrap.newId, injected.id);
  assert.equal(f.events.filter(e => e.startsWith('create:')).length, 3);
});

test('Resume after final LB revision failure finalizes the existing healthy group without recreating or deleting members', async t => {
  const f = fixture(t), seal = f.adapter.sealRevision; let fail = true;
  f.adapter.sealRevision = async (...args) => { if (fail) throw new Error('Missing version ETag'); return seal(...args); };
  await f.jobs.run(f.job.id);
  const failed = f.jobs.get(f.job.id, 'selected');
  assert.equal(failed.status, 'failed'); assert.equal(failed.completed, failed.total);
  const mutations = f.events.filter(event => /^(create|delete|stop):/.test(event));
  fail = false; f.jobs.retry(f.job.id, 'selected'); await f.jobs.run(f.job.id);
  assert.equal(f.jobs.get(f.job.id, 'selected').status, 'complete');
  assert.deepEqual(f.events.filter(event => /^(create|delete|stop):/.test(event)), mutations);
});

test('failed read-only preflight can be cancelled and releases the group across server restart', async t => {
  const f = fixture(t, { children: 0 });
  f.adapter.findBalancer = async () => null;
  const before = JSON.stringify([...f.instances]);
  await f.jobs.run(f.job.id);
  assert.equal(f.jobs.get(f.job.id, 'selected').canCancel, true);
  assert.equal(f.events.length, 0);
  assert.throws(() => f.jobs.cancel(f.job.id, 'other-config'), /not found/);
  assert.equal(f.jobs.forGroup(f.settings.groupId).status, 'failed');
  const result = f.jobs.cancel(f.job.id, 'selected');
  assert.equal(result.status, 'cancelled'); assert.equal(result.canCancel, false);
  assert.equal(JSON.stringify([...f.instances]), before);
  assert.equal(f.jobs.forGroup(f.settings.groupId), null);
  const restored = new RollingJobs(f.options);
  assert.doesNotThrow(() => restored.assertIdle('selected', f.settings.groupId));
  assert.throws(() => restored.retry(f.job.id, 'selected'), /Only a failed/);
  assert.equal(f.events.length, 0);
});

test('cancellation is rejected for running, completed and partially executed rolling updates', async t => {
  const f = fixture(t);
  assert.throws(() => f.jobs.cancel(f.job.id, 'selected'), /before any resource changes/);
  f.blockHealth(true); await f.jobs.run(f.job.id);
  assert.equal(f.jobs.get(f.job.id, 'selected').status, 'failed');
  assert.equal(f.jobs.get(f.job.id, 'selected').canCancel, false);
  assert.throws(() => f.jobs.cancel(f.job.id, 'selected'), /before any resource changes/);
  assert.throws(() => f.jobs.assertIdle('selected', f.settings.groupId), /owns this group/);
  f.blockHealth(false); f.jobs.retry(f.job.id, 'selected'); await f.jobs.run(f.job.id);
  assert.equal(f.jobs.get(f.job.id, 'selected').status, 'complete');
  assert.throws(() => f.jobs.cancel(f.job.id, 'selected'), /before any resource changes/);
});
