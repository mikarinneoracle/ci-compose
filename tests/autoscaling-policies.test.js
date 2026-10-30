'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { policyPlan, setupControllerPolicies } = require('../server/autoscaling/policies');
const { GROUP_TAG } = require('../server/autoscaling/model');

const config = { groupId: 'group-123', compartmentId: 'compartment', scaleOutEnabled: true,
  loadBalancer: { type: 'lb' }, signal: { source: 'lbMetrics' } };
function fixture() {
  const groups = []; const policies = []; const writes = [];
  const identity = {
    async listRegionSubscriptions() { return { items: [{ regionName: 'us-phoenix-1', isHomeRegion: true }] }; },
    async listDynamicGroups() { return { items: groups }; },
    async createDynamicGroup(request) {
      writes.push(request); const group = { ...request.createDynamicGroupDetails, id: 'dg-id' }; groups.push(group); return { dynamicGroup: group };
    },
    async listPolicies() { return { items: policies }; },
    async createPolicy(request) { writes.push(request); const policy = { ...request.createPolicyDetails, id: 'policy-id' }; policies.push(policy); return { policy }; }
  };
  const master = { id: 'master-id', compartmentId: 'compartment', freeformTags: { [GROUP_TAG]: config.groupId } };
  const provider = { getTenantId() { return 'tenancy'; } };
  return { identity, groups, policies, writes, master, provider };
}
test('controller policy grants master-scoped creation and required reads, never IAM, state storage or CI/LB deletion', () => {
  const plan = policyPlan(config, 'master-id', 'dg-id');
  assert.equal(plan.matchingRule, "ALL {resource.type = 'computecontainerinstance', resource.id = 'master-id'}");
  const statements = plan.statements.join('\n');
  assert.match(statements, /dynamic-group id dg-id/);
  assert.match(statements, /COMPUTE_CONTAINER_INSTANCE_CREATE/);
  assert.match(statements, /LOAD_BALANCER_CREATE/);
  assert.match(statements, /target.metrics.namespace = 'oci_lbaas'/);
  assert.doesNotMatch(statements, /DELETE|MOVE|START|STOP|RESTART|object-family|secret-family|policies|dynamic-groups/);
  const onlyLb = policyPlan({ ...config, scaleOutEnabled: false, loadBalancer: { type: 'nlb', id: 'existing' } }, 'master-id', 'dg-id').statements.join('\n');
  assert.match(onlyLb, /NETWORK_LOAD_BALANCER_UPDATE/);
  assert.doesNotMatch(onlyLb, /COMPUTE_CONTAINER_INSTANCE_CREATE|COMPUTE_CONTAINER_CREATE|NETWORK_LOAD_BALANCER_CREATE|metrics/);
});
test('IAM setup discovers home region, preserves separate policy names and is idempotent', async () => {
  const f = fixture();
  const first = await setupControllerPolicies(config, f.master, f.provider, f.identity);
  const second = await setupControllerPolicies(config, f.master, f.provider, f.identity);
  assert.equal(f.identity.regionId, 'us-phoenix-1');
  assert.equal(first.dynamicGroupId, 'dg-id'); assert.equal(second.policyId, 'policy-id');
  assert.equal(f.writes.length, 2);
  assert.equal(f.groups[0].compartmentId, 'tenancy'); assert.equal(f.policies[0].compartmentId, 'compartment');
  assert.notEqual(f.policies[0].name, 'ci-compose');
});
test('IAM setup refuses conflicting objects without overwriting matching rules or policies', async () => {
  const f = fixture();
  await setupControllerPolicies(config, f.master, f.provider, f.identity);
  f.policies[0].statements = ['Manually tightened policy'];
  await assert.rejects(setupControllerPolicies(config, f.master, f.provider, f.identity), e => e.statusCode === 409);
  assert.equal(f.writes.length, 2);
  f.groups[0].matchingRule = 'Different principal';
  await assert.rejects(setupControllerPolicies(config, f.master, f.provider, f.identity), e => e.statusCode === 409);
  assert.equal(f.writes.length, 2);
});
