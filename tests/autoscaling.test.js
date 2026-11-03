'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { normalizeSettings, prepareMaster, childFromMaster, loadBalancerDetails, CONTROLLER_NAME, GROUP_TAG, ROLE_TAG, OP_TAG, CONTROL_TAG, PENDING_TAG } = require('../server/autoscaling/model');
const { TagState, tagValue } = require('../server/autoscaling/state');
const { Controller } = require('../server/autoscaling/controller');
const { OciAdapter, probe } = require('../server/autoscaling/oci');
const { models: lbModels } = require('oci-loadbalancer');
const { models: nlbModels } = require('oci-networkloadbalancer');
const http = require('node:http');

function settings(overrides = {}) {
  return normalizeSettings({ enabled: true, region: 'us-phoenix-1', compartmentId: 'compartment', controllerImage: 'example/controller:1',
    loadBalancer: { type: 'lb', id: 'ocid1.loadbalancer.oc1.phx.example', containerName: 'Super Jet', backendPort: 8080 },
    ...overrides });
}
function base() {
  return { displayName: 'Super Jet 1', compartmentId: 'compartment', availabilityDomain: 'AD-1', shape: 'CI.Standard.A1.Flex',
    shapeConfig: { ocpus: 1, memoryInGBs: 6 }, containerRestartPolicy: 'NEVER',
    vnics: [{ subnetId: 'subnet', vnicId: 'generated-vnic', privateIp: '10.0.0.2', hostnameLabel: 'generated-name' }],
    freeformTags: { architecture: 'ARM64', 'Super%20Jet': '8080', volumes: 'wallet:/wallet' },
    volumes: [{ name: 'wallet', volumeType: 'EMPTYDIR' }],
    containers: [{ displayName: 'Super Jet', imageUrl: 'example/app:1', resourceConfig: { vcpusLimit: 0.5, memoryLimitInGBs: 4 } },
      { displayName: 'AdbWallet', imageUrl: 'example/wallet:1', environmentVariables: { wallet_password: 'test-password' }, volumeMounts: [{ volumeName: 'wallet', mountPath: '/wallet' }] }]
  };
}
function fixture(overrides = {}) {
  const config = settings(overrides);
  const master = { ...prepareMaster(base(), config, {}), id: 'master', lifecycleState: 'ACTIVE' };
  config.groupId = master.freeformTags[GROUP_TAG];
  // Start beyond the initial cooldown, without wall-clock sleeps.
  const initial = JSON.parse(master.freeformTags[CONTROL_TAG]); initial.c = 0; master.freeformTags[CONTROL_TAG] = JSON.stringify(initial);
  let time = 1000000; let etag = 1;
  const instances = [master]; const creates = []; const registered = [];
  const adapter = {
    async listInstances() { return structuredClone(instances); },
    async getTaggedInstance(id) { assert.equal(id, 'master'); return { instance: structuredClone(master), etag: String(etag) }; },
    async updateTags(id, tags, match) {
      assert.equal(id, 'master');
      if (match !== String(etag)) { const e = new Error('ETag conflict'); e.statusCode = 412; throw e; }
      master.freeformTags = structuredClone(tags); etag++;
    },
    async getInstance(id) { return structuredClone(instances.find(i => i.id === id)); },
    async containers() { return structuredClone(master.containers); },
    async privateIp(instance) { return instance.id === 'master' ? '10.0.0.2' : '10.0.0.3'; },
    validateBalancer() {},
    async findBalancer() { return { id: 'lb', lifecycleState: 'ACTIVE' }; },
    async getBalancer() { return { id: 'lb', compartmentId: 'compartment', lifecycleState: 'ACTIVE', ipAddresses: [{ ipAddress: '192.0.2.2' }] }; },
    async claimEndpoint() { return true; },
    async deregister() {},
    async register(id, ip) { registered.push(ip); return true; },
    async probe(ip, path, health) { return { ok: true, ms: health ? 2 : 900 }; },
    async createChild(details, token) {
      creates.push({ details: structuredClone(details), token });
      const existing = instances.find(i => i.freeformTags?.[OP_TAG] === token);
      if (existing) return existing;
      const child = { ...structuredClone(details), id: `child-${creates.length}`, lifecycleState: 'ACTIVE' };
      instances.push(child); return child;
    }
  };
  const clock = () => time;
  const store = new TagState(adapter, config, clock, async () => {});
  const controller = new Controller({ settings: config, adapter, store, clock, logger: { error() {} } });
  return { config, master, instances, creates, adapter, registered, store, controller, clock, advance(ms) { time += ms; } };
}

test('autoscaling is opt-in and validates limits, ports, metrics, names and tag budgets', () => {
  const original = base();
  assert.equal(prepareMaster(original, { enabled: false }, {}), original);
  assert.throws(() => settings({ minReplicas: 5, maxReplicas: 4 }), /minReplicas/);
  assert.throws(() => settings({ signal: { source: 'unknown' } }), /signal.source/);
  assert.throws(() => settings({ loadBalancer: { type: 'nlb', id: 'ocid1.networkloadbalancer.oc1.phx.example', containerName: 'Super Jet', backendPort: 8080 }, signal: { source: 'lbMetrics' } }), /lbMetrics/);
  assert.throws(() => prepareMaster(original, settings({ loadBalancer: { type: 'lb', id: 'ocid1.loadbalancer.oc1.phx.example', containerName: 'Super Jet', backendPort: 9999 } }), {}), /port configuration/);
  const crowded = base(); for (let n = 0; n < 4; n++) crowded.freeformTags[`extra${n}`] = 'value';
  assert.throws(() => prepareMaster(crowded, settings(), {}), /tag slots/);
});

test('only master receives the controller; child preserves app/sidecars and strips controller, metadata and fixed IPs', () => {
  const f = fixture();
  assert.equal(f.master.containers.filter(c => c.displayName === CONTROLLER_NAME).length, 1);
  const child = childFromMaster(f.master, f.master.containers, randomUUID(), 'Super Jet 2');
  assert.deepEqual(child.containers.map(c => c.displayName), ['Super Jet', 'AdbWallet']);
  assert.equal(child.containers[1].environmentVariables.wallet_password, 'test-password');
  assert.equal(child.vnics[0].isPublicIpAssigned, false);
  assert.equal(child.vnics[0].vnicId, undefined); assert.equal(child.vnics[0].privateIp, undefined);
  assert.equal(child.freeformTags[CONTROL_TAG], undefined); assert.equal(child.freeformTags[PENDING_TAG], undefined);
  assert.equal(child.freeformTags[ROLE_TAG], 'child');
  child.containers.forEach(c => assert.deepEqual(c.freeformTags, child.freeformTags));
  assert.ok(!JSON.stringify(f.master.containers.find(c => c.displayName === CONTROLLER_NAME)).includes('test-password'));
});

test('LB and NLB create payloads survive SDK serialization with the correct listener, health and subnet model', () => {
  for (const type of ['lb', 'nlb']) {
    const config = settings({ loadBalancer: { type, containerName: 'Super Jet', backendPort: 8080,
      create: { displayName: 'App LB', subnetIds: ['subnet'], protocol: type === 'lb' ? 'HTTP' : 'TCP' } } });
    config.groupId = randomUUID();
    const details = loadBalancerDetails(config);
    const serialized = type === 'lb' ? lbModels.CreateLoadBalancerDetails.getJsonObj(details) : nlbModels.CreateNetworkLoadBalancerDetails.getJsonObj(details);
    assert.equal(serialized.listeners.app.defaultBackendSetName, 'app');
    assert.equal(serialized.backendSets.app.healthChecker.urlPath, '/ready');
    assert.equal(serialized.backendSets.app.healthChecker.port, 8080);
    if (type === 'lb') assert.deepEqual(serialized.subnetIds, ['subnet']);
    else { assert.equal(serialized.subnetId, 'subnet'); assert.equal(serialized.backendSets.app.isPreserveSource, false); }
  }
});

test('tag state uses ETag CAS, preserves unrelated tags and stores no application secrets or sample history', async () => {
  const f = fixture();
  const one = await f.store.read(); const two = await f.store.read();
  one.data.desired = 2;
  await f.store.save(one, { fence: true });
  await assert.rejects(f.store.save(two, { fence: true }), e => e.statusCode === 412);
  assert.equal(f.master.freeformTags.architecture, 'ARM64');
  assert.equal(JSON.parse(f.master.freeformTags[CONTROL_TAG]).d, 2);
  assert.ok(!JSON.stringify(f.master.freeformTags).includes('test-password'));
  assert.throws(() => tagValue({ data: 'x'.repeat(256) }), /256/);
});

test('controller startup reads existing metadata without creating a lease', async () => {
  const f = fixture({ minReplicas: 2 });
  const competitor = new TagState(f.adapter, f.config, f.clock, async () => {});
  await f.store.acquire();
  assert.ok(await competitor.acquire());
  await f.controller.reconcile();
  assert.equal(f.creates.length, 1);
  const control = JSON.parse(f.master.freeformTags[CONTROL_TAG]);
  assert.equal(control.o, undefined); assert.equal(control.e, undefined);
});

test('a stable LB-only deployment does not update metadata during hours of polling', async () => {
  const f = fixture({ scaleOutEnabled: false });
  let writes = 0; const update = f.adapter.updateTags;
  f.adapter.updateTags = async (...args) => { writes++; return update(...args); };
  await f.controller.reconcile();
  assert.ok(writes > 0, 'initial endpoint and state are saved');
  writes = 0;
  for (let n = 0; n < 24; n++) { f.advance(3600000); await f.controller.reconcile(); }
  assert.equal(writes, 0);
});

test('automatic scale-out monitoring keeps changing measurements local without heartbeat writes', async () => {
  const f = fixture({ maxReplicas: 3, signal: { source: 'httpProbe', thresholdMs: 10000 } });
  let writes = 0; let sample = 10; const update = f.adapter.updateTags;
  f.adapter.updateTags = async (...args) => { writes++; return update(...args); };
  f.adapter.probe = async (ip, path, health) => ({ ok: true, ms: health ? 2 : sample++ });
  await f.controller.reconcile(); writes = 0;
  for (let n = 0; n < 120; n++) { f.advance(10000); await f.controller.reconcile(); }
  assert.ok(f.store.runtime.lastLatencyMs > 10, 'new monitoring measurements remain available locally');
  assert.equal(writes, 0); assert.equal(f.creates.length, 0);
});

test('minimum count creates a child, registers it and starts cooldown without deleting any existing instance', async () => {
  const f = fixture({ minReplicas: 2 });
  await f.controller.reconcile();
  assert.equal(f.creates.length, 1);
  assert.equal(f.creates[0].details.containers.some(c => c.displayName === CONTROLLER_NAME), false);
  assert.ok(f.master.freeformTags[PENDING_TAG]);
  await f.controller.reconcile();
  assert.equal(f.master.freeformTags[PENDING_TAG], undefined);
  assert.equal(JSON.parse(f.master.freeformTags[CONTROL_TAG]).s, 'COOLDOWN');
  assert.equal(f.instances.length, 2);
  assert.ok(f.registered.includes('10.0.0.3'));
});

test('ambiguous create survives restart and reuses the same operation token and payload', async () => {
  const f = fixture({ minReplicas: 2 });
  const realCreate = f.adapter.createChild;
  let first = true;
  f.adapter.createChild = async (details, token) => {
    if (first) { first = false; f.creates.push({ details: structuredClone(details), token }); throw new Error('Network timeout'); }
    return realCreate(details, token);
  };
  await assert.rejects(f.controller.reconcile(), /Network timeout/);
  const store = new TagState(f.adapter, f.config, f.clock, async () => {});
  const controller = new Controller({ settings: f.config, adapter: f.adapter, store, clock: f.clock });
  await controller.reconcile();
  assert.equal(f.creates.length, 2);
  assert.equal(f.creates[0].token, f.creates[1].token);
  assert.deepEqual(f.creates[0].details, f.creates[1].details);
  assert.equal(f.instances.length, 2);
});

test('restart discovers a child created before the response was lost, without creating again', async () => {
  const f = fixture({ minReplicas: 2 });
  const create = f.adapter.createChild;
  f.adapter.createChild = async (details, token) => { await create(details, token); throw new Error('Lost response'); };
  await assert.rejects(f.controller.reconcile(), /Lost response/);
  const restarted = new Controller({ settings: f.config, adapter: f.adapter,
    store: new TagState(f.adapter, f.config, f.clock, async () => {}), clock: f.clock });
  await restarted.reconcile();
  assert.equal(f.creates.length, 1);
  assert.equal(f.master.freeformTags[PENDING_TAG], undefined);
});

test('sustained response times scale exactly one replica and max includes failed/inactive instances', async () => {
  const f = fixture({ signal: { source: 'httpProbe', consecutiveWindows: 2, windowSeconds: 30 }, maxReplicas: 2 });
  for (let n = 0; n < 7; n++) { await f.controller.reconcile(); f.advance(10000); }
  assert.equal(f.creates.length, 1);
  f.instances[1].lifecycleState = 'FAILED';
  f.advance(700000);
  await f.controller.reconcile(); await f.controller.reconcile();
  assert.equal(f.creates.length, 1);
});

test('failed probes, missing metrics and a paused master never trigger replica creation', async () => {
  const f = fixture({ signal: { source: 'lbMetrics', consecutiveWindows: 1 } });
  f.adapter.metrics = async () => null;
  await f.controller.reconcile(); assert.equal(f.creates.length, 0);
  const snapshot = await f.store.read(); snapshot.data.paused = true;
  await f.store.save(snapshot, { fence: true });
  const registrations = f.registered.length;
  await f.controller.reconcile(); assert.equal(f.creates.length, 0);
  assert.equal(f.registered.length, registrations);
});

test('LB metric samples must be fresh, have enough requests, and not count a minute twice', async () => {
  const f = fixture({ signal: { source: 'lbMetrics', consecutiveWindows: 2 } });
  let metric = { id: f.clock(), ms: 900, requests: 100 };
  f.adapter.metrics = async () => metric;
  await f.controller.reconcile(); await f.controller.reconcile();
  assert.equal(f.creates.length, 0);
  f.advance(60000); metric = { ...metric, id: f.clock(), requests: 1 };
  await f.controller.reconcile(); assert.equal(f.creates.length, 0);
  f.advance(60000); metric = { ...metric, id: f.clock(), requests: 100 };
  await f.controller.reconcile(); assert.equal(f.creates.length, 0);
  f.advance(60000); metric = { ...metric, id: f.clock() };
  await f.controller.reconcile(); assert.equal(f.creates.length, 1);
});

test('registration uses an existing NLB backend name and never duplicates its address', async () => {
  const requests = [];
  const config = settings({ loadBalancer: { type: 'nlb', id: 'ocid1.networkloadbalancer.oc1.phx.example', backendPort: 8080, containerName: 'Super Jet' } });
  const balancer = { async getBackendSet() { return { backendSet: { backends: [{ name: 'custom-backend', ipAddress: '10.0.0.2', port: 8080 }] } }; },
    async getBackendHealth(request) { requests.push(request); return { backendHealth: { status: 'OK' } }; } };
  const adapter = new OciAdapter({}, config, { ci: {}, network: {}, balancer });
  assert.equal(await adapter.register('lb', '10.0.0.2'), true);
  assert.equal(requests[0].backendName, 'custom-backend');
});

test('HTTP readiness rejects redirects and unsuccessful status codes', async t => {
  const server = http.createServer((req, res) => { res.writeHead(req.url === '/ready' ? 200 : 302, { Location: '/ready' }); res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  assert.equal((await probe('127.0.0.1', port, '/ready', 1000)).ok, true);
  assert.equal((await probe('127.0.0.1', port, '/redirect', 1000)).ok, false);
});

test('load-balancing-only mode maintains registration without metrics or child creation', async () => {
  const f = fixture({ scaleOutEnabled: false, minReplicas: 1, maxReplicas: 4 });
  assert.equal(f.config.minReplicas, 1); assert.equal(f.config.maxReplicas, 4);
  f.adapter.metrics = async () => { throw new Error('LB-only mode must not read scaling metrics'); };
  for (let n = 0; n < 4; n++) { await f.controller.reconcile(); f.advance(600000); }
  assert.equal(f.creates.length, 0);
  assert.ok(f.registered.length > 0);
  assert.equal(JSON.parse(f.master.freeformTags[CONTROL_TAG]).s, 'LOAD_BALANCING_ONLY');
});

test('an unhealthy application never triggers load-based scaling or premature registration', async () => {
  const f = fixture({ signal: { source: 'httpProbe', consecutiveWindows: 1, windowSeconds: 30 } });
  f.adapter.probe = async () => ({ ok: false, ms: 5000 });
  for (let n = 0; n < 10; n++) { await f.controller.reconcile(); f.advance(10000); }
  assert.equal(f.creates.length, 0); assert.equal(f.registered.length, 0);
});

test('a deleted master blocks creation and a changed pending template is never retried', async () => {
  const f = fixture({ minReplicas: 2 });
  const create = f.adapter.createChild;
  f.adapter.createChild = async () => { throw new Error('Ambiguous timeout'); };
  await assert.rejects(f.controller.reconcile(), /Ambiguous/);
  f.master.containers[0].imageUrl = 'example/app:changed';
  f.adapter.createChild = create;
  await assert.rejects(f.controller.reconcile(), /template changed/);
  assert.equal(f.creates.length, 0);
  f.master.lifecycleState = 'DELETED';
  await assert.rejects(f.controller.reconcile(), /Exactly one master/);
  assert.equal(f.creates.length, 0);
});

test('endpoint cleanup touches only deleted members belonging to the current group', async () => {
  const { ENDPOINT_TAG } = require('../server/autoscaling/model');
  const f = fixture({ scaleOutEnabled: false });
  const removed = [];
  f.instances.push({ id: 'old-child', lifecycleState: 'DELETED', freeformTags: { [GROUP_TAG]: f.config.groupId, [ROLE_TAG]: 'child', [ENDPOINT_TAG]: '10.0.0.9' } },
    { id: 'other-child', lifecycleState: 'DELETED', freeformTags: { [GROUP_TAG]: 'other', [ROLE_TAG]: 'child', [ENDPOINT_TAG]: '10.0.0.8' } });
  f.adapter.deregister = async (id, ip) => removed.push(ip);
  await f.controller.reconcile();
  assert.deepEqual(removed, ['10.0.0.9']);
});

test('PHP lab imports as a single application with port 8080 and configurable work slots', () => {
  const fs = require('node:fs');
  const parser = require('../server/utils/docker-compose-parser');
  const compose = parser.parseDockerCompose(fs.readFileSync(require('node:path').join(__dirname, '../labs/autoscaling-php/compose.yaml'), 'utf8'));
  const { payload } = parser.convertToOCIPayload(compose, { compartmentId: 'compartment', subnetId: 'subnet' });
  assert.deepEqual(payload.containers.map(c => c.displayName), ['php-app']);
  assert.equal(payload.containers[0].imageUrl, 'mikarinneoracle/ci-compose-autoscaling-php:0.1.0');
  assert.equal(payload.containers[0].environmentVariables.IDLE_MS, '100');
  assert.equal(payload.containers[0].environmentVariables.APP_WORKERS, '1');
  assert.equal(payload.freeformTags['php-app'], '8080');
});

test('minimum instances are created immediately with automatic scale-out OFF, then stay fixed', async () => {
  const f = fixture({ scaleOutEnabled: false, minReplicas: 3, maxReplicas: 4 });
  f.adapter.probe = async (ip, path, health) => { assert.equal(health, true, 'fixed groups do not sample load'); return { ok: true, ms: 1 }; };
  f.adapter.metrics = async () => { throw new Error('No scaling metrics for fixed groups'); };
  for (let n = 0; n < 12; n++) { await f.controller.reconcile(); f.advance(600000); }
  assert.equal(f.creates.length, 2); assert.equal(f.instances.length, 3);
  assert.equal(JSON.parse(f.master.freeformTags[CONTROL_TAG]).d, 3);
});

test('controller does not reconcile or write metadata while a rolling update owns the master', async () => {
  const f = fixture({ minReplicas: 2 });
  const control = JSON.parse(f.master.freeformTags[CONTROL_TAG]); control.u = randomUUID(); control.p = true;
  f.master.freeformTags[CONTROL_TAG] = JSON.stringify(control);
  const previous = JSON.stringify(f.master.freeformTags);
  for (let n = 0; n < 4; n++) await f.controller.reconcile();
  assert.equal(f.creates.length, 0); assert.equal(f.registered.length, 0);
  assert.equal(JSON.stringify(f.master.freeformTags), previous);
});

for (const type of ['lb', 'nlb']) test(`${type} drain uses SDK-supported fields, preserves backend options and rejects foreign balancers`, async () => {
  const config = settings({ loadBalancer: { type, backendPort: 8080, create: { displayName: 'LB', subnetIds: ['subnet'] } } }); config.groupId = randomUUID();
  let owner = config.groupId; const requests = [];
  const backend = { name: 'provider-name', ipAddress: '10.0.0.3', port: 8080, weight: 2, backup: false, offline: false, isBackup: false, isOffline: false };
  const balancer = {
    async getLoadBalancer() { return { loadBalancer: { id: 'lb', compartmentId: 'compartment', freeformTags: { [GROUP_TAG]: owner } } }; },
    async getNetworkLoadBalancer() { return { networkLoadBalancer: { id: 'lb', compartmentId: 'compartment', freeformTags: { [GROUP_TAG]: owner } } }; },
    async getBackendSet() { return { backendSet: { backends: [backend] } }; },
    async updateBackend(request) { requests.push(request); Object.assign(backend, request.updateBackendDetails); }
  };
  const adapter = new OciAdapter({}, config, { ci: {}, network: {}, balancer });
  await adapter.drainBackend('lb', '10.0.0.3');
  const details = type === 'lb' ? lbModels.UpdateBackendDetails.getJsonObj(requests[0].updateBackendDetails) : nlbModels.UpdateBackendDetails.getJsonObj(requests[0].updateBackendDetails);
  assert.equal(details[type === 'lb' ? 'drain' : 'isDrain'], true); assert.equal(details.weight, 2);
  assert.equal(requests[0].backendName, 'provider-name'); assert.equal(await adapter.backendStatus('lb', '10.0.0.3'), 'DRAINING');
  await adapter.drainBackend('lb', '10.0.0.3'); assert.equal(requests.length, 1);
  owner = 'foreign'; await assert.rejects(adapter.drainBackend('lb', '10.0.0.3'), /ownership/);
});

for (const type of ['lb','nlb']) test(`${type} completed group revision is sealed once with ETag and preserves unrelated LB tags`, async () => {
  const config=settings({loadBalancer:{type,backendPort:8080,create:{displayName:'LB',subnetIds:['subnet']}}});config.groupId=randomUUID();
  const resource={id:'lb',compartmentId:'compartment',freeformTags:{[GROUP_TAG]:config.groupId,owner:'keep'}};
  const requests=[];
  const response=()=>({[type==='lb'?'loadBalancer':'networkLoadBalancer']:structuredClone(resource),[type==='lb'?'eTag':'etag']:'current'});
  const balancer={getLoadBalancer:async()=>response(),getNetworkLoadBalancer:async()=>response(),
    updateLoadBalancer:async r=>{requests.push(r);resource.freeformTags=r.updateLoadBalancerDetails.freeformTags;},
    updateNetworkLoadBalancer:async r=>{requests.push(r);resource.freeformTags=r.updateNetworkLoadBalancerDetails.freeformTags;}};
  const adapter=new OciAdapter({},config,{ci:{},network:{},balancer});
  await adapter.sealRevision('lb','revision');await adapter.sealRevision('lb','revision');
  assert.equal(requests.length,1);assert.equal(requests[0].ifMatch,'current');
  const input=requests[0][type==='lb'?'updateLoadBalancerDetails':'updateNetworkLoadBalancerDetails'];
  const serialized=type==='lb'?lbModels.UpdateLoadBalancerDetails.getJsonObj(input):nlbModels.UpdateNetworkLoadBalancerDetails.getJsonObj(input);
  assert.equal(serialized.freeformTags.owner,'keep');assert.equal(serialized.freeformTags.ciComposeRevision,'revision');
  resource.freeformTags[GROUP_TAG]='foreign';await assert.rejects(adapter.sealRevision('lb','another'),/ownership/);assert.equal(requests.length,1);
});
