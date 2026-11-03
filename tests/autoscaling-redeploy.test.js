'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadMasterRedeploy, prepareMasterRedeploy, redeployMaster } = require('../server/autoscaling/redeploy');
const { prepareMaster, CONTROL_TAG, GROUP_TAG, ROLE_TAG, OP_TAG, PENDING_TAG } = require('../server/autoscaling/model');
const scope = { region: 'eu-frankfurt-1', compartmentId: 'compartment' };
function fixture() {
  const app = { displayName: 'PHP 2', compartmentId: scope.compartmentId, shape: 'CI.Standard.E4.Flex',
    freeformTags: { 'php-app': '8080' }, containers: [{ displayName: 'php-app', imageUrl: 'php:new' }] };
  const original = prepareMaster(app, { enabled: true, ...scope, loadBalancer: { type: 'lb', backendPort: 8080,
    create: { displayName: 'PHP LB', subnetIds: ['public-subnet'] } } }, scope);
  const controller = original.containers.at(-1);
  original.containers = [{ displayName: controller.displayName, containerId: 'controller' }];
  original.id = 'old'; original.lifecycleState = 'ACTIVE';
  const events = []; let etag = '1'; let replacements = [];
  const client = {
    async getContainerInstance() { return { containerInstance: structuredClone(original), etag }; },
    async getContainer() { return { container: controller }; },
    async updateContainerInstance(request) {
      events.push('retire'); assert.equal(request.ifMatch, etag);
      original.freeformTags = structuredClone(request.updateContainerInstanceDetails.freeformTags); etag = '2';
    },
    async stopContainerInstance() { events.push('stop'); original.lifecycleState = 'INACTIVE'; etag = '3'; },
    async listContainerInstances() { events.push('discover'); return { containerInstanceCollection: { items: replacements } }; }
  };
  return { app, original, client, events, async plan() { return prepareMasterRedeploy(await loadMasterRedeploy(client, 'old', scope), app); },
    setReplacements(items) { replacements = items; },
    async create(details, token) {
      events.push('create'); assert.equal(original.lifecycleState, 'INACTIVE'); assert.equal(original.freeformTags[ROLE_TAG], 'retired');
      assert.equal(details.freeformTags[OP_TAG], token);
      const result = { ...details, id: 'new', lifecycleState: 'CREATING' }; replacements = [result]; return { containerInstance: result };
    } };
}
const immediate = { sleep: async () => {} };
test('master replacement stops original before create and preserves group, target and pause state', async () => {
  const f = fixture();
  f.original.freeformTags[CONTROL_TAG] = JSON.stringify({ v: 1, d: 3, p: true, s: 'PAUSED' });
  const plan = await f.plan(); const response = await redeployMaster(plan, f.create, immediate);
  assert.deepEqual(f.events, ['retire', 'stop', 'discover', 'create']);
  assert.equal(response.containerInstance.freeformTags[GROUP_TAG], f.original.freeformTags[GROUP_TAG]);
  assert.equal(response.containerInstance.freeformTags[ROLE_TAG], 'master');
  assert.deepEqual(JSON.parse(response.containerInstance.freeformTags[CONTROL_TAG]).d, 3);
  assert.equal(JSON.parse(response.containerInstance.freeformTags[CONTROL_TAG]).p, true);
  assert.equal(response.containerInstance.containers[0].imageUrl, 'php:new');
  const settings = JSON.parse(response.containerInstance.containers.at(-1).environmentVariables.CI_COMPOSE_AUTOSCALING);
  assert.equal(settings.groupId, f.original.freeformTags[GROUP_TAG]);
  assert.equal(settings.loadBalancer.create.displayName, 'PHP LB');
});
test('failed or lost create response retains stopped original and retries with durable token', async () => {
  for (const lostResponse of [false, true]) {
    const f = fixture(); const first = await f.plan();
    await assert.rejects(redeployMaster(first, async (details, token) => {
      if (lostResponse) await f.create(details, token);
      throw Object.assign(new Error('network failure'), { statusCode: 502 });
    }, immediate), /original master is stopped and retained/);
    assert.equal(f.original.lifecycleState, 'INACTIVE');
    const retry = await f.plan(); assert.equal(retry.operation.t, first.operation.t);
    assert.deepEqual(retry.details, first.details, 'OCI retry token must use the exact same request body');
    const response = await redeployMaster(retry, f.create, immediate);
    assert.equal(response.containerInstance.id, 'new');
    assert.equal(f.events.filter(e => e === 'create').length, 1);
    assert.equal(f.events.filter(e => e === 'stop').length, 1);
  }
});
test('child, wrong scope, in-flight operations and changed retry template reject without mutations', async () => {
  const f = fixture(); f.original.freeformTags[ROLE_TAG] = 'child';
  await assert.rejects(f.plan(), /not an auto-scaled replica/);
  f.original.freeformTags[ROLE_TAG] = 'master';
  await assert.rejects(loadMasterRedeploy(f.client, 'old', { ...scope, compartmentId: 'other' }), /outside/);
  f.original.freeformTags[PENDING_TAG] = JSON.stringify({ k: 'ci' });
  await assert.rejects(f.plan(), /current group operation/);
  delete f.original.freeformTags[PENDING_TAG];
  assert.deepEqual(f.events, []);
  await assert.rejects(redeployMaster(await f.plan(), async () => { throw new Error('failed'); }, immediate));
  f.app.containers[0].imageUrl = 'php:different';
  await assert.rejects(f.plan(), /same application settings/);
});
test('stale metadata and incomplete stop never create a second master', async () => {
  const f = fixture(); const plan = await f.plan();
  const read = f.client.getContainerInstance;
  f.client.getContainerInstance = async () => ({ ...(await read()), etag: 'changed' });
  await assert.rejects(redeployMaster(plan, f.create, immediate), /changed after validation/);
  assert.deepEqual(f.events, []);
  const g = fixture(); g.client.stopContainerInstance = async () => { g.events.push('stop'); };
  await assert.rejects(redeployMaster(await g.plan(), g.create, immediate), /waiting for OCI/);
  assert.deepEqual(g.events, ['retire', 'stop']);
});
