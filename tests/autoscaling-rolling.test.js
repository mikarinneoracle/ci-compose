'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RollingJobs } = require('../server/autoscaling/rolling-jobs');
const { prepareMaster, GROUP_TAG, ROLE_TAG, CONTROL_TAG, OP_TAG, REVISION_TAG, isController } = require('../server/autoscaling/model');
const { prepareMasterRedeploy } = require('../server/autoscaling/redeploy');
const { registerRoutes } = require('../server/autoscaling/routes');
const { MAINTENANCE_TAG, paused } = require('../server/autoscaling/maintenance');
const { tag: principalTag } = require('../public/js/container-resource-principals');
function fixture(t, { children = 2, minimum = 2, scale = true, runtimeSource = false,
  vnics = [{ subnetId: 'private', purpose: 'PRIMARY' }], queue = true, application = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-compose-rolling-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let now = 1000, sequence = 0, blocked = false, loseResponse = false;
  const events = [], instances = new Map(), backends = new Map(), etags = new Map(), tokens = new Map();
  const app = { compartmentId: 'compartment', displayName: 'PHP 2', shape: 'CI.Standard.E4.Flex', shapeConfig: { ocpus: 1, memoryInGBs: 4 },
    freeformTags: { app: '8080' }, volumes: [], vnics,
    containers: [{ displayName: 'app', imageUrl: 'php:new', environmentVariables: { PRIVATE_TEST_VALUE: 'never-in-status' } }], ...application };
  const master = { ...prepareMaster(app, { enabled: true, region: 'eu-frankfurt-1', compartmentId: app.compartmentId, scaleOutEnabled: scale,
    minReplicas: minimum, maxReplicas: 4, rollingUpdate: { drainSeconds: 5 }, startupTimeoutSeconds: 60,
    loadBalancer: { type: 'lb', backendPort: 8080, create: { displayName: 'PHP LB', subnetIds: ['public'] } } },
  { ...(runtimeSource ? { stateMode: 'runtime' } : {}), ...(queue ? {} : { projectName: 'PHP' }) }), id: 'old-master', lifecycleState: 'ACTIVE', ip: '10.0.0.1' };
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
  const jobs = new RollingJobs(options); const job = queue ? jobs.start(prepareMasterRedeploy(context, app), { configId: 'selected', requestConfig: {} }) : null;
  return { jobs, job, options, events, instances, settings, backends, adapter, client,
    blockHealth: value => { blocked = value; }, loseNextCreate: () => { loseResponse = true; } };
}

const digest = `sha256:${'a'.repeat(64)}`;
const rolloutBody = { container: 'php', digest };
const imageUrl = `registry.example:5000/demo/php@${digest}`;
const rolloutRoute = '/api/autoscaling/groups/:groupId/rollouts';
const statusRoute = '/api/autoscaling/rolling-updates/:jobId';

function rolloutFixture(t) {
  const f = fixture(t, { children: 1, queue: false, runtimeSource: true, application: {
    availabilityDomain: 'AD-1', freeformTags: { php: '8080' },
    volumes: [{ name: 'secret', volumeType: 'EMPTYDIR' }, { name: 'logs', volumeType: 'EMPTYDIR' }],
    vnics: [{ subnetId: 'private', purpose: 'PRIMARY', isPublicIpAssigned: false, nsgIds: ['master-nsg'] }],
    containers: [
      { displayName: 'php', imageUrl: 'registry.example:5000/demo/php:latest', isResourcePrincipalDisabled: true, environmentVariables: { APP_MODE: 'demo' },
        resourceConfig: { vcpusLimit: 0.5, memoryLimitInGBs: 1 }, volumeMounts: [{ volumeName: 'secret', mountPath: '/secret', isReadOnly: true },
          { volumeName: 'logs', mountPath: '/var/log', isReadOnly: false }] },
      { displayName: 'VaultReader', imageUrl: 'vaultreader:2.0.2', isResourcePrincipalDisabled: false, environmentVariables: { secret_ocid: 'vault-reference' },
        volumeMounts: [{ volumeName: 'secret', mountPath: '/secret', isReadOnly: false }] },
      { displayName: 'LogWriter', imageUrl: 'logwriter:2.0.2', isResourcePrincipalDisabled: false,
        volumeMounts: [{ volumeName: 'logs', mountPath: '/var/log', isReadOnly: true }] }
    ]
  } });
  const child = f.instances.get('child-1');
  child.containers = child.containers.filter(container => !isController(container));
  child.vnics[0].nsgIds = ['replica-specific-nsg'];
  child.containers[0].environmentVariables.APP_MODE = 'replica';
  const balancer = { id: 'lb', compartmentId: f.settings.compartmentId, lifecycleState: 'ACTIVE', freeformTags: { [GROUP_TAG]: f.settings.groupId } };
  f.adapter.findBalancer = async () => structuredClone(balancer);
  f.adapter.getBalancer = async id => { assert.equal(id, balancer.id); return structuredClone(balancer); };
  f.adapter.readBackendSet = async id => {
    assert.equal(id, balancer.id);
    return { backends: [...f.backends.keys()].map(ipAddress => ({ ipAddress, port: f.settings.loadBalancer.backendPort })) };
  };
  f.adapter.maintenance = async (id, jobId, action) => {
    assert.equal(id, balancer.id);
    f.events.push(`maintenance:${action}`);
    if (action === 'begin') balancer.freeformTags[MAINTENANCE_TAG] = paused(jobId);
    else delete balancer.freeformTags[MAINTENANCE_TAG];
  };
  f.adapter.containers = async source => source.containers;
  f.client.getContainerInstance = async ({ containerInstanceId }) => {
    const { instance, etag } = await f.adapter.getTaggedInstance(containerInstanceId);
    instance.containers.find(isController).containerId = containerInstanceId;
    return { containerInstance: instance, etag };
  };
  f.client.getContainer = async ({ containerId }) => ({ container: f.instances.get(containerId).containers.find(isController) });
  const configuration = { id: 'selected', name: 'PHP', config: { projectName: 'PHP', region: f.settings.region, compartmentId: f.settings.compartmentId,
    ociConfigFile: '/runner/oci/config', ociConfigProfile: 'pipeline' } };
  const routes = new Map(), providers = [];
  function register(rollingJobs) {
    registerRoutes({ get: (path, handler) => routes.set(path, handler), post: (path, handler) => routes.set(path, handler) }, {
      getScope(req) {
        const selected = req.query.configId === 'other' ? { ...configuration, id: 'other', config: { ...configuration.config, projectName: 'PHP 2-other' } } : configuration;
        if (!req.query.configId) throw Object.assign(new Error('configId is required'), { statusCode: 400 });
        return { configuration: selected, compartmentId: selected.config.compartmentId };
      }, rollingJobs, getRequestConfig: () => ({}), createProvider: config => providers.push(config), createAdapter: () => f.adapter,
      createClients: () => ({ containerInstancesClient: f.client })
    });
  }
  register(f.jobs);
  async function call(path, body, configId = 'selected', jobId) {
    let status = 200, data;
    await routes.get(path)({ params: { groupId: f.settings.groupId, jobId }, query: { configId, profile: 'ignore-override' }, body }, {
      status(code) { status = code; return this; }, json(value) { data = value; }
    });
    return { status, data };
  }
  return { ...f, register, providers, post: (body = rolloutBody, configId) => call(rolloutRoute, body, configId),
    poll: jobId => call(statusRoute, undefined, 'selected', jobId) };
}

test('image-only REST rollout checkpoints both member templates and resumes a lost create response', async t => {
  const f = rolloutFixture(t);
  // The recorded tag can lag behind OCI. The replica also has different actual access.
  f.instances.get('old-master').freeformTags[principalTag] = '{"php":false}';
  f.instances.get('child-1').containers[0].isResourcePrincipalDisabled = false;
  f.instances.get('child-1').freeformTags[principalTag] = '{"php":true}';
  for (const [id, owner] of [['old-master', 'master'], ['child-1', 'replica']]) {
    const member = f.instances.get(id);
    member.freeformTags.owner = owner;
    member.definedTags = { Demo: { owner } };
    member.containers[0].freeformTags = { owner: 'stale', oldPort: '1234' };
    member.containers[0].definedTags = { Demo: { owner: 'stale' } };
  }
  const { status, data } = await f.post();
  assert.equal(status, 202, data.error);
  assert.equal(data.statusUrl, `/api/autoscaling/rolling-updates/${data.jobId}?configId=selected`);
  assert.deepEqual(f.providers, [{ region: f.settings.region, configPath: '/runner/oci/config', profile: 'pipeline' }]);
  assert.equal((await f.post()).data.jobId, data.jobId);
  assert.equal((await f.post(rolloutBody, 'other')).status, 404);
  assert.equal((await f.post({ ...rolloutBody, digest: `sha256:${'b'.repeat(64)}` })).status, 409);
  assert.deepEqual(f.events, []);
  const checkpoint = path.join(f.options.directory, `${data.jobId}.json`);
  const readCheckpoint = () => JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
  const queued = readCheckpoint();
  assert.equal(fs.statSync(checkpoint).mode & 0o777, 0o600);
  assert.deepEqual(queued.plan.details.vnics[0].nsgIds, ['master-nsg']);
  assert.deepEqual(queued.steps[0].details.vnics[0].nsgIds, ['replica-specific-nsg']);
  assert.deepEqual(JSON.parse(queued.plan.details.freeformTags[principalTag]), { php: true, VaultReader: false, LogWriter: false });
  assert.deepEqual(JSON.parse(queued.steps[0].details.freeformTags[principalTag]), { php: false, VaultReader: false, LogWriter: false });
  for (const [details, owner] of [[queued.plan.details, 'master'], [queued.steps[0].details, 'replica']]) {
    assert.equal(details.freeformTags.owner, owner);
    assert.deepEqual(details.definedTags, { Demo: { owner } });
    for (const container of details.containers) {
      assert.deepEqual(container.freeformTags, details.freeformTags);
      assert.equal(container.definedTags, undefined);
    }
  }
  const deleteInstance = f.adapter.deleteGroupInstance;
  f.adapter.deleteGroupInstance = async (id, role) => {
    await deleteInstance(id, role);
    if (id === 'old-master') {
      const repeated = await f.post();
      assert.equal(repeated.status, 202, repeated.data.error);
      assert.equal(repeated.data.jobId, data.jobId, 'the stable group ID works during the master deletion gap');
    }
  };
  f.loseNextCreate();
  await f.jobs.run(data.jobId);
  assert.match((await f.poll(data.jobId)).data.job.error, /Lost create response/);
  const restarted = new RollingJobs(f.options);
  f.register(restarted);
  const saved = readCheckpoint();
  assert.equal(saved.plan.operation.t, queued.plan.operation.t);
  assert.equal(saved.steps[0].token, queued.steps[0].token);
  restarted.retry(data.jobId, 'selected');
  await restarted.run(data.jobId);
  const final = (await f.poll(data.jobId)).data.job;
  assert.equal(final.status, 'complete', final.error);
  assert.equal(f.events.filter(event => event.startsWith('create:')).length, 2);
  assert.ok(f.events.indexOf('healthy:10.0.1.1') < f.events.indexOf('delete:child-1'));
  assert.equal(f.events.at(-1), 'maintenance:end');
  for (const [id, nsg, appMode] of [[final.replacementId, 'master-nsg', 'demo'], ['new-2', 'replica-specific-nsg', 'replica']]) {
    const replacement = f.instances.get(id);
    const [php, vault, logs] = replacement.containers;
    assert.equal(php.imageUrl, imageUrl);
    assert.equal(php.environmentVariables.APP_MODE, appMode);
    assert.equal(php.isResourcePrincipalDisabled, appMode === 'demo');
    assert.equal(vault.isResourcePrincipalDisabled, false);
    assert.equal(logs.isResourcePrincipalDisabled, false);
    assert.deepEqual(JSON.parse(replacement.freeformTags[principalTag]), { php: appMode === 'demo', VaultReader: false, LogWriter: false });
    assert.deepEqual(php.resourceConfig, { vcpusLimit: 0.5, memoryLimitInGBs: 1 });
    assert.deepEqual(replacement.vnics[0].nsgIds, [nsg]);
    assert.equal(replacement.freeformTags[REVISION_TAG], data.jobId);
    assert.deepEqual(php.volumeMounts, [{ volumeName: 'secret', mountPath: '/secret', isReadOnly: true },
      { volumeName: 'logs', mountPath: '/var/log', isReadOnly: false }]);
    assert.deepEqual(vault.volumeMounts, [{ volumeName: 'secret', mountPath: '/secret', isReadOnly: false }]);
    assert.deepEqual(logs.volumeMounts, [{ volumeName: 'logs', mountPath: '/var/log', isReadOnly: true }]);
    assert.equal(vault.imageUrl, 'vaultreader:2.0.2');
    assert.equal(logs.imageUrl, 'logwriter:2.0.2');
  }
  assert.deepEqual(await f.post(), { status: 200, data: { success: true, status: 'already_deployed' } });
});

test('image rollouts retain legacy omissions and reject unverifiable disabled values before OCI writes', async t => {
  const f = rolloutFixture(t);
  for (const instance of f.instances.values()) {
    delete instance.freeformTags[principalTag];
    for (const container of instance.containers) delete container.isResourcePrincipalDisabled;
  }
  f.instances.get('child-1').freeformTags[principalTag] = '{"php":true}';
  const rejected = await f.post();
  assert.equal(rejected.status, 409);
  assert.match(rejected.data.error, /verify a disabled OCI resource principal/);
  assert.deepEqual(f.events, []);
  delete f.instances.get('child-1').freeformTags[principalTag];
  const accepted = await f.post();
  assert.equal(accepted.status, 202, accepted.data.error);
  await f.jobs.run(accepted.data.jobId);
  const final = (await f.poll(accepted.data.jobId)).data.job;
  assert.equal(final.status, 'complete', final.error);
  for (const instance of [...f.instances.values()].filter(item => item.lifecycleState === 'ACTIVE')) {
    assert.equal(instance.freeformTags[principalTag], undefined);
    assert.equal(instance.containers[0].isResourcePrincipalDisabled, undefined);
  }
});

test('simultaneous rollouts reserve one group job and deduplicate matching requests', async t => {
  const f = rolloutFixture(t);
  const competing = { ...rolloutBody, digest: `sha256:${'b'.repeat(64)}` };
  const [first, duplicate, other] = await Promise.all([f.post(), f.post(), f.post(competing)]);
  assert.equal(first.status, 202, first.data.error);
  assert.equal(duplicate.data.jobId, first.data.jobId);
  assert.equal(other.status, 409);
  assert.equal(f.jobs.list('selected').length, 1);
  assert.deepEqual(f.events, []);
});

test('an image rollout cannot overlap a group operation and restarts from a queued checkpoint', async t => {
  const f = rolloutFixture(t);
  const operation = { id: 'existing', configId: 'selected', kind: 'restart', deploymentName: 'PHP 2',
    status: 'running', plan: { settings: f.settings } };
  // Keep the synthetic ID in memory only. Persisted checkpoints use UUIDs.
  f.jobs.jobs.set(operation.id, operation);
  assert.equal((await f.post()).status, 409);
  assert.deepEqual(f.events, []);
  f.jobs.jobs.delete(operation.id);
  const accepted = await f.post();
  assert.equal(accepted.status, 202, accepted.data.error);
  const scheduled = [];
  const restarted = new RollingJobs({ ...f.options, schedule: action => scheduled.push(action) });
  f.register(restarted);
  assert.equal((await f.post()).data.jobId, accepted.data.jobId);
  assert.equal(scheduled.length, 1);
  await scheduled[0]();
  assert.equal((await f.poll(accepted.data.jobId)).data.job.status, 'complete');
});

test('a replacement with the wrong digest stops before the next member is drained', async t => {
  const f = rolloutFixture(t);
  const accepted = await f.post();
  const create = f.adapter.createChild;
  f.adapter.createChild = async (details, token) => {
    const result = await create(details, token);
    f.instances.get(result.id).containers[0].imageUrl = 'registry.example:5000/demo/php:latest';
    return result;
  };
  await f.jobs.run(accepted.data.jobId);
  assert.match((await f.poll(accepted.data.jobId)).data.job.error, /requested image digest/);
  assert.equal(f.events.includes('drain:10.0.0.2'), false);
  assert.equal(f.events.includes('delete:child-1'), false);
});

test('image rollout rejects wrong scope, unhealthy backends and unreadable templates without OCI writes', async t => {
  const f = rolloutFixture(t);
  assert.equal((await f.post(rolloutBody, 'other')).status, 404);
  assert.equal((await f.post({ ...rolloutBody, digest: 'latest' })).status, 400);
  f.backends.set('10.0.0.2', 'CRITICAL');
  const unhealthy = await f.post();
  assert.equal(unhealthy.status, 409);
  assert.match(unhealthy.data.error, /two healthy/);
  f.backends.set('10.0.0.2', 'OK');
  const readTemplate = f.adapter.replacementTemplate;
  f.adapter.replacementTemplate = async member => {
    const result = await readTemplate(member);
    if (member.id === 'child-1') result.master.vnics = [];
    return result;
  };
  const incomplete = await f.post();
  assert.equal(incomplete.status, 409);
  assert.match(incomplete.data.error, /incomplete create settings/);
  assert.deepEqual(f.jobs.list('selected'), []);
  assert.deepEqual(f.events, []);
  f.adapter.replacementTemplate = readTemplate;
  const accepted = await f.post();
  f.backends.set('10.0.0.2', 'CRITICAL');
  await f.jobs.run(accepted.data.jobId);
  assert.match((await f.poll(accepted.data.jobId)).data.job.error, /two healthy/);
  assert.deepEqual(f.events, []);
});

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
