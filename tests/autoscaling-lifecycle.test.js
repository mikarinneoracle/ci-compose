'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { normalizeSettings, prepareMaster, loadBalancerDetails, nextName, GROUP_TAG, ROLE_TAG, OP_TAG, ENDPOINT_TAG, CONTROL_TAG, CONTROLLER_NAME } = require('../server/autoscaling/model');
const { TagState } = require('../server/autoscaling/state');
const { Controller } = require('../server/autoscaling/controller');
const { OciAdapter } = require('../server/autoscaling/oci');
const { disablePlan, disableGroup } = require('../server/autoscaling/disable');
const { scaleDownPlan, scaleDown } = require('../server/autoscaling/scale-down');
const { backendSetName } = require('../public/js/autoscaling-names');

function fixture() {
  const settings = normalizeSettings({ enabled: true, region: 'us-phoenix-1', compartmentId: 'compartment',
    loadBalancer: { type: 'lb', backendPort: 8080, containerName: 'app', create: { displayName: 'App LB', subnetIds: ['subnet'] } } });
  const master = { ...prepareMaster({ displayName: 'App 1', compartmentId: 'compartment', availabilityDomain: 'AD',
    shape: 'CI.Standard.A1.Flex', shapeConfig: { ocpus: 1, memoryInGBs: 6 },
    vnics: [{ subnetId: 'subnet', isPublicIpAssigned: true, privateIp: '10.0.0.1' }],
    freeformTags: { app: '8080', architecture: 'ARM64' }, containers: [{ displayName: 'app', imageUrl: 'app:1', environmentVariables: { secret: 'not-in-preview' } }]
  }, settings, {}), id: 'master', lifecycleState: 'ACTIVE' };
  settings.groupId = master.freeformTags[GROUP_TAG];
  const child = n => ({ id: `child-${n}`, displayName: `App 1 auto-scaled ${n}`, compartmentId: 'compartment', lifecycleState: 'ACTIVE',
    freeformTags: { [GROUP_TAG]: settings.groupId, [ROLE_TAG]: 'child', [ENDPOINT_TAG]: `10.0.0.${n + 1}` } });
  const instances = [master, child(1), child(2), { id: 'unrelated', compartmentId: 'other', lifecycleState: 'ACTIVE', freeformTags: {} }];
  let balancer = { id: 'lb', compartmentId: 'compartment', lifecycleState: 'ACTIVE', freeformTags: { [GROUP_TAG]: settings.groupId } };
  let revision = 1; const calls = []; const faults = {};
  const adapter = {
    async listInstances() { return structuredClone(instances); },
    async getTaggedInstance(id) { const instance = instances.find(i => i.id === id); return { instance: structuredClone(instance), etag: String(revision) }; },
    async updateTags(id, tags, etag) { assert.equal(etag, String(revision)); instances.find(i => i.id === id).freeformTags = structuredClone(tags); revision++; },
    async findBalancer() { return structuredClone(balancer); },
    async getBalancer() { return structuredClone(balancer); },
    async replacementTemplate() { return { master: structuredClone(master), containers: structuredClone(master.containers) }; },
    async createChild(details, token) {
      calls.push('create replacement'); if (faults.create) throw new Error('create failed');
      assert.equal(details.freeformTags[OP_TAG], token);
      const replacement = { ...structuredClone(details), id: 'replacement', lifecycleState: 'CREATING' }; instances.push(replacement); return replacement;
    },
    async deleteBalancer(target) {
      assert.equal(target.freeformTags[GROUP_TAG], settings.groupId);
      assert.equal(JSON.parse(master.freeformTags[CONTROL_TAG]).p, true);
      calls.push('delete lb'); if (faults.balancer) throw new Error('delete failed'); balancer = null;
    },
    async deleteGroupInstance(id, role) {
      calls.push(`delete ${id}`);
      if (faults[id]) throw new Error('delete failed');
      const instance = instances.find(i => i.id === id);
      assert.equal(instance.freeformTags[GROUP_TAG], settings.groupId); assert.equal(instance.freeformTags[ROLE_TAG], role);
      instance.lifecycleState = 'DELETED';
    },
    async deregister(id, ip) { calls.push(`deregister ${ip}`); if (faults.deregister) throw new Error('deregister failed'); }
  };
  const store = new TagState(adapter, settings, () => 1000000, async () => {});
  const configuration = { id: 'config', revision: 1, config: { projectName: 'App' }, projectResources: { ports: [{ port: 8080 }], autoscaling: settings } };
  const context = { settings, adapter, store, master, configuration };
  async function saveConfig() { calls.push('save config'); if (faults.config) throw new Error('configuration conflict'); configuration.revision++; }
  async function disable(mode) { const plan = await disablePlan(context); return disableGroup(context, { mode, planToken: plan.summary.token }, saveConfig); }
  return { context, instances, master, calls, faults, disable, saveConfig, balancer: () => balancer };
}

test('backend set name is derived consistently in browser and server and stays within OCI name limits', () => {
  const browser = vm.createContext({}); vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling-names'), 'utf8'), browser);
  for (const name of ['My Configuration', 'Ää öö', 'x'.repeat(100), '!!!']) {
    const result = backendSetName(name); assert.match(result, /^[A-Za-z0-9_-]{1,32}$/);
    assert.equal(result, browser.AutoscalingNames.backendSetName(name));
  }
  const f = fixture();
  assert.equal(normalizeSettings(f.context.settings, { projectName: 'My Configuration' }).loadBalancer.backendSetName, 'My-Configuration');
});

test('auto-scaled numbering uses the complete master name and does not reuse deleted names', () => {
  assert.equal(nextName('App 1', [{ displayName: 'App 1 auto-scaled 2', lifecycleState: 'DELETED' }, { displayName: 'App 2 auto-scaled 99' }]), 'App 1 auto-scaled 3');
});
test('backend selection needs only a deployed port and ignores a stale legacy container name', () => {
  const f = fixture();
  const settings = normalizeSettings({ ...f.context.settings, loadBalancer: { ...f.context.settings.loadBalancer, containerName: 'no-longer-present' } });
  assert.equal(settings.loadBalancer.containerName, undefined);
  const original = { ...structuredClone(f.master), containers: f.master.containers.filter(c => c.displayName !== CONTROLLER_NAME) };
  const result = prepareMaster(original, settings, {});
  assert.equal(result.containers.filter(c => c.displayName === CONTROLLER_NAME).length, 1);
  assert.throws(() => prepareMaster(original, { ...settings, loadBalancer: { ...settings.loadBalancer, backendPort: 9999 } }, {}), /deployment port configuration/);
});

test('balancer-only disable freezes controller and retains all application instances and configuration', async () => {
  const f = fixture(); const plan = await disablePlan(f.context);
  assert.equal(JSON.stringify(plan.summary).includes('not-in-preview'), false);
  await f.disable('balancer');
  assert.deepEqual(f.calls, ['delete lb']); assert.equal(f.instances.length, 4);
  const state = await f.context.store.read(); assert.equal(state.data.disabled, true); assert.equal(state.data.paused, true);
  await new Controller({ ...f.context, logger: { error() {} } }).tick(); assert.deepEqual(f.calls, ['delete lb']);
});

test('full dismantling creates controller-free replacement before deleting owned balancer, children and original master', async () => {
  const f = fixture(); const result = await f.disable('group');
  assert.deepEqual(f.calls, ['save config', 'create replacement', 'delete lb', 'delete child-1', 'delete child-2', 'delete master']);
  assert.equal(result.replacementId, 'replacement');
  const replacement = f.instances.find(i => i.id === 'replacement');
  assert.equal(replacement.displayName, 'App 1'); assert.equal(replacement.vnics[0].isPublicIpAssigned, true);
  assert.equal(replacement.vnics[0].privateIp, undefined); assert.equal(replacement.freeformTags[GROUP_TAG], undefined);
  assert.equal(replacement.containers.some(c => c.displayName === CONTROLLER_NAME), false);
  assert.equal(replacement.containers[0].environmentVariables.secret, 'not-in-preview');
  assert.equal(f.instances.find(i => i.id === 'unrelated').lifecycleState, 'ACTIVE');
});

test('stale plans, pending creates and foreign balancers cannot trigger deletion', async () => {
  const f = fixture();
  await assert.rejects(disableGroup(f.context, { mode: 'group', planToken: 'stale' }, f.saveConfig), /deployment changed/);
  f.balancer().freeformTags[GROUP_TAG] = 'foreign';
  await assert.rejects(f.disable('balancer'), /ownership/); assert.deepEqual(f.calls, []);
});

test('configuration and replacement-create failures preserve all original group resources', async () => {
  for (const fault of ['config', 'create']) {
    const f = fixture(); f.faults[fault] = true;
    await assert.rejects(f.disable('group'), /Disable stopped/);
    assert.equal(f.calls.some(call => call.startsWith('delete')), false);
    assert.equal(f.master.lifecycleState, 'ACTIVE'); assert.ok(f.balancer());
  }
});

test('retry after partial dismantling reuses the replacement and deletes only remaining group members', async () => {
  const f = fixture(); f.faults['child-2'] = true;
  await assert.rejects(f.disable('group'), /delete replicas/);
  assert.equal(f.master.lifecycleState, 'ACTIVE');
  delete f.faults['child-2']; await f.disable('group');
  assert.equal(f.calls.filter(call => call === 'create replacement').length, 1);
  assert.equal(f.master.lifecycleState, 'DELETED');
});

test('scale down selects one highest-numbered child, deregisters before deleting and starts cooldown', async () => {
  const f = fixture(); const plan = await scaleDownPlan(f.context);
  assert.equal(plan.summary.target.name, 'App 1 auto-scaled 2');
  const result = await scaleDown(f.context, plan.summary.target.id);
  assert.equal(result.desired, 2); assert.deepEqual(f.calls, ['deregister 10.0.0.3', 'delete child-2']);
  assert.equal(f.master.lifecycleState, 'ACTIVE'); assert.ok(f.balancer());
  const state = await f.context.store.read(); assert.equal(state.data.scaleDownOperation, undefined); assert.equal(state.data.status, 'COOLDOWN');
});

test('scale down refuses the master and freezes new scaling when deregistration fails until retry', async () => {
  const f = fixture(); await assert.rejects(scaleDown(f.context, 'master'), /target changed/); assert.deepEqual(f.calls, []);
  f.faults.deregister = true; await assert.rejects(scaleDown(f.context, 'child-2'), /deregister failed/);
  assert.equal(await f.context.store.acquire(), null); assert.equal(f.master.lifecycleState, 'ACTIVE');
  delete f.faults.deregister; await scaleDown(f.context, 'child-2');
  assert.equal((await f.context.store.read()).data.desired, 2);
});

for (const type of ['lb', 'nlb']) test(`${type} reconciliation and deletion reject foreign ownership and preserve backends during updates`, async () => {
  const f = fixture(); const settings = normalizeSettings({ ...f.context.settings, loadBalancer: { ...f.context.settings.loadBalancer, type, create: { ...f.context.settings.loadBalancer.create, protocol: type === 'nlb' ? 'TCP' : 'HTTP' } } }); settings.groupId = f.context.settings.groupId;
  const desired = loadBalancerDetails(settings); const balancer = { ...desired, id: 'lb', lifecycleState: 'ACTIVE' };
  const requests = [];
  const client = { async updateBackendSet(req) { requests.push(req); }, async deleteLoadBalancer() { requests.push('delete'); }, async deleteNetworkLoadBalancer() { requests.push('delete'); } };
  const adapter = new OciAdapter({}, settings, { ci: {}, network: {}, balancer: client });
  const set = balancer.backendSets[settings.loadBalancer.backendSetName]; set.backends = [{ ipAddress: '10.0.0.1', port: 8080, weight: 1 }];
  assert.equal(await adapter.reconcileBalancer(balancer), true); assert.equal(requests.length, 0);
  set.healthChecker.urlPath = '/wrong'; assert.equal(await adapter.reconcileBalancer(balancer), false);
  assert.deepEqual(requests[0].updateBackendSetDetails.backends, set.backends);
  balancer.freeformTags[GROUP_TAG] = 'foreign';
  await assert.rejects(adapter.reconcileBalancer(balancer), /ownership/); await assert.rejects(adapter.deleteBalancer(balancer), /ownership/);
  assert.equal(requests.length, 1);
});
