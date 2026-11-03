'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RuntimeState, operationToken } = require('../server/autoscaling/runtime-state');
const { RuntimeCache, LocalRuntimeState } = require('../server/autoscaling/runtime-cache');
const { Controller } = require('../server/autoscaling/controller');
const { prepareMaster, normalizeSettings, childFromMaster, CONFIG_TAG, CONTROL_TAG } = require('../server/autoscaling/model');
function fixture() {
  let time = 1000000;
  const settings = normalizeSettings({ enabled: true, scaleOutEnabled: false, region: 'eu-frankfurt-1', compartmentId: 'compartment', minReplicas: 2, maxReplicas: 3,
    loadBalancer: { type: 'lb', backendPort: 8080, create: { displayName: 'LB', subnetIds: ['public'] } } });
  const master = { ...prepareMaster({ displayName: 'App 1', compartmentId: 'compartment', shape: 'CI.Standard.E4.Flex', shapeConfig: { ocpus: 1, memoryInGBs: 4 },
    freeformTags: { app: '8080' }, vnics: [{ subnetId: 'private' }], containers: [{ displayName: 'app', imageUrl: 'app:1' }] }, settings,
    { stateMode: 'runtime', revisionId: '11111111-1111-4111-a111-111111111111' }), id: 'master', lifecycleState: 'ACTIVE' };
  Object.assign(settings, JSON.parse(master.containers.at(-1).environmentVariables.CI_COMPOSE_AUTOSCALING));
  const instances = [master], creates = [], registered = new Set();
  const adapter = {
    async listInstances() { return structuredClone(instances); },
    async getTaggedInstance(id) { return { instance: structuredClone(instances.find(i => i.id === id)), etag: 'unchanged' }; },
    async getInstance(id) { return structuredClone(instances.find(i => i.id === id)); },
    async containers(instance) { return instance.containers; },
    async privateIp(instance) { return instance.id === 'master' ? '10.0.0.1' : '10.0.0.2'; },
    async findBalancer() { return { id: 'lb', lifecycleState: 'ACTIVE' }; },
    async getBalancer() { return { id: 'lb', compartmentId: 'compartment', lifecycleState: 'ACTIVE' }; },
    async reconcileBalancer() { return true; }, validateBalancer() {},
    async probe() { return { ok: true, ms: 1 }; },
    async register(id, ip) { registered.add(ip); return true; },
    async backendStatus(id, ip) { return registered.has(ip) ? 'OK' : 'PENDING'; },
    async updateTags() { throw new Error('Runtime must not write tags'); },
    async claimEndpoint() { throw new Error('Runtime must not write endpoint tags'); },
    async createChild(details, token) { creates.push({ details, token }); const child = { ...structuredClone(details), id: `child-${creates.length}`, lifecycleState: 'ACTIVE' }; instances.push(child); return child; }
  };
  const store = new RuntimeState(adapter, settings, () => time);
  return { settings, master, instances, adapter, store, creates, registered, advance(ms) { time += ms; } };
}
test('runtime controller creates minimum and maintains backends with zero instance metadata writes', async () => {
  const f = fixture(), before = JSON.stringify(f.master);
  const controller = new Controller({ settings: f.settings, adapter: f.adapter, store: f.store, clock: () => 1000000, logger: { info() {} } });
  for (let tick = 0; tick < 10; tick++) await controller.reconcile();
  assert.equal(f.creates.length, 1); assert.equal(f.registered.size, 2);
  assert.equal(JSON.stringify(f.master), before); assert.equal(f.master.freeformTags[CONTROL_TAG], undefined);
  assert.equal(JSON.parse(f.master.freeformTags[CONFIG_TAG]).n, 2);
  assert.equal(f.creates[0].token, operationToken(f.settings, 'child', 1));
  const child = f.instances[1];
  assert.equal(child.freeformTags[CONFIG_TAG], undefined); assert.equal(child.freeformTags.ciComposeRevision, f.master.freeformTags.ciComposeRevision);
});
test('rollout barrier waits for live revision membership and health without a release write', async () => {
  const f = fixture(); f.settings.rolloutBarrier = { revision: f.settings.revisionId, count: 2 };
  assert.equal(await f.store.acquire(), null);
  const child = { ...childFromMaster(f.master, f.master.containers, 'token', 'App 1 auto-scaled 1'), id: 'child', lifecycleState: 'ACTIVE' };
  f.instances.push(child);
  assert.equal(await f.store.acquire(), null, 'ACTIVE alone is not backend readiness');
  f.registered.add('10.0.0.1'); f.registered.add('10.0.0.2');
  assert.ok(await f.store.acquire());
  child.lifecycleState = 'DELETED';
  const restarted = new RuntimeState(f.adapter, f.settings);
  assert.equal(await restarted.acquire(), null, 'deleted resources never prove completion');
  const { scaleDownPlan } = require('../server/autoscaling/scale-down');
  child.lifecycleState = 'ACTIVE';
  await assert.rejects(scaleDownPlan({ adapter: f.adapter, store: f.store, settings: f.settings, master: f.master }), /Edit → Save/);
  assert.ok(await restarted.acquire(), 'the maintained live startup count permits restart');
});
test('server runtime snapshots and pending operations persist across reload with no configuration mutation', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-runtime-cache-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'runtime.json'), cache = new RuntimeCache(file);
  const snapshot = { success: true, groupId: 'group', members: [{ id: 'child', privateIp: '10.0.0.2', backendHealth: 'OK' }] };
  cache.put('selected', 'master', snapshot);
  const f = fixture(); const store = new LocalRuntimeState(f.adapter, f.settings, cache, 'selected');
  const state = await store.read(); state.data.scaleDownOperation = { token: 'token', instanceId: 'child', ip: '10.0.0.2' };
  await store.save(state, { fence: true });
  const afterRestart = new RuntimeCache(file);
  assert.deepEqual(afterRestart.get('selected', 'master').members, snapshot.members);
  assert.equal(afterRestart.get('other-config', 'master'), null);
  const restored = await new LocalRuntimeState(f.adapter, f.settings, afterRestart, 'selected').read();
  assert.equal(restored.data.scaleDownOperation.ip, '10.0.0.2');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('completed LB revision allows restart at the configured minimum after scaling down, without master tag writes', async () => {
  const f = fixture(); f.settings.minReplicas = 1;
  f.settings.rolloutBarrier = { revision: f.settings.revisionId, count: 3 };
  assert.equal(await f.store.acquire(), null);
  f.adapter.findBalancer = async () => ({ id: 'lb', lifecycleState: 'ACTIVE', freeformTags: { ciComposeRevision: f.settings.revisionId } });
  f.registered.add('10.0.0.1');
  const restarted = new RuntimeState(f.adapter, f.settings);
  assert.ok(await restarted.acquire());
});

test('controller restart retries a missing create result with the same body and token without tag persistence', async () => {
  const f = fixture(); const create = f.adapter.createChild; const requests = []; let first = true;
  f.adapter.createChild = async (details, token) => {
    requests.push({ details: structuredClone(details), token });
    if (first) { first = false; throw new Error('Ambiguous network failure'); }
    return create(details, token);
  };
  const controller = store => new Controller({ settings: f.settings, adapter: f.adapter, store, clock: () => 1000000, logger: { info() {} } });
  await assert.rejects(controller(f.store).reconcile(), /Ambiguous/);
  await controller(new RuntimeState(f.adapter, f.settings, () => 1000000)).reconcile();
  assert.equal(requests.length, 2); assert.deepEqual(requests[0], requests[1]); assert.equal(f.creates.length, 1);
});

test('runtime controller yields to backend drain and retains expanded network settings for shared create tokens', async () => {
  const f = fixture();
  f.adapter.getBalancer = async () => ({ id: 'lb', compartmentId: 'compartment', lifecycleState: 'ACTIVE', backendSets: { [f.settings.loadBalancer.backendSetName]: {} } });
  f.adapter.backendStatus = async () => 'DRAINING';
  const controller = new Controller({ settings: f.settings, adapter: f.adapter, store: f.store, clock: () => 1000000, logger: { info() {} } });
  await controller.reconcile(); assert.equal(f.creates.length, 0); assert.equal(f.registered.size, 0);
  f.adapter.backendStatus = async () => 'OK';
  f.adapter.replacementTemplate = async () => ({ master: { ...f.master, vnics: [{ subnetId: 'private', nsgIds: ['approved-nsg'], purpose: 'PRIMARY' }] }, containers: f.master.containers });
  await controller.reconcile(); assert.equal(f.creates.length, 1);
  assert.deepEqual(f.creates[0].details.vnics[0].nsgIds, ['approved-nsg']);
});

test('runtime controller acknowledges rolling maintenance before any reconciliation or scaling writes and stays paused across process restart', async () => {
  const { MAINTENANCE_TAG, requested, paused } = require('../server/autoscaling/maintenance');
  const f = fixture(); f.settings.minReplicas = 1; f.settings.scaleOutEnabled = true;
  const jobId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const lb = { id:'lb', compartmentId:'compartment', lifecycleState:'ACTIVE', freeformTags:{ciComposeGroup:f.settings.groupId,[MAINTENANCE_TAG]:requested(jobId)} };
  let acknowledgements = 0; const messages = [];
  f.adapter.getBalancer = async () => structuredClone(lb);
  f.adapter.maintenance = async (id, job, action) => { assert.equal(id,'lb');assert.equal(job,jobId);assert.equal(action,'ack');lb.freeformTags[MAINTENANCE_TAG]=paused(job);acknowledgements++; };
  const before = JSON.stringify(f.master);
  const run = async store => {
    const controller = new Controller({settings:f.settings,adapter:f.adapter,store,clock:()=>1000000,logger:{info:line=>messages.push(JSON.parse(line))}});
    await controller.reconcile(); await controller.reconcile();
    assert.equal((await store.read()).data.status,'MAINTENANCE');
    return controller;
  };
  await run(f.store);
  const restartedStore = new RuntimeState(f.adapter,f.settings,()=>1000000);
  const restarted = await run(restartedStore);
  assert.equal(acknowledgements,1);assert.equal(f.registered.size,0);assert.equal(f.creates.length,0);assert.equal(JSON.stringify(f.master),before);
  delete lb.freeformTags[MAINTENANCE_TAG];await restarted.reconcile();
  assert.ok(messages.some(m=>m.type==='MAINTENANCE_PAUSED'));assert.ok(messages.some(m=>m.type==='MAINTENANCE_RESUMED'));
  assert.equal(f.creates.length,0);
});
