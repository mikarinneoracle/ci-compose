'use strict';
const { GROUP_TAG } = require('./model');
const { paginate } = require('./oci');

function policyPlan(settings, masterId, dynamicGroupId) {
  const subject = `dynamic-group id ${dynamicGroupId}`;
  const location = `compartment id ${settings.compartmentId}`;
  const allow = permissions => `Allow ${subject} to {${permissions.join(', ')}} in ${location}`;
  const ci = ['COMPUTE_CONTAINER_INSTANCE_INSPECT', 'COMPUTE_CONTAINER_INSTANCE_READ', 'COMPUTE_CONTAINER_INSTANCE_UPDATE', 'COMPUTE_CONTAINER_INSPECT'];
  if (settings.scaleOutEnabled) ci.push('COMPUTE_CONTAINER_INSTANCE_CREATE', 'COMPUTE_CONTAINER_CREATE', 'COMPUTE_CONTAINER_READ');
  const prefix = settings.loadBalancer.type === 'nlb' ? 'NETWORK_LOAD_BALANCER' : 'LOAD_BALANCER';
  const statements = [allow(ci), `Allow ${subject} to read virtual-network-family in ${location}`,
    allow([`${prefix}_INSPECT`, `${prefix}_READ`, `${prefix}_UPDATE`, ...(!settings.loadBalancer.id ? [`${prefix}_CREATE`] : [])])];
  if (settings.scaleOutEnabled || !settings.loadBalancer.id) {
    statements.push(`Allow ${subject} to use vnics in ${location}`, `Allow ${subject} to use subnets in ${location}`,
      `Allow ${subject} to use network-security-groups in ${location}`);
  }
  if (settings.signal.source === 'lbMetrics' && settings.scaleOutEnabled) statements.push(`Allow ${subject} to read metrics in ${location} where target.metrics.namespace = 'oci_lbaas'`);
  return {
    name: `ci-compose-autoscaler-${settings.groupId}`,
    matchingRule: `ALL {resource.type = 'computecontainerinstance', resource.id = '${masterId}'}`,
    statements
  };
}
function conflict(message) { const error = new Error(message); error.statusCode = 409; throw error; }
async function setupControllerPolicies(settings, master, provider, identity) {
  if (master.freeformTags?.[GROUP_TAG] !== settings.groupId || master.compartmentId !== settings.compartmentId) throw new Error('Master does not match the policy scope');
  const tenancyId = provider.getTenantId();
  const subscriptions = await identity.listRegionSubscriptions({ tenancyId });
  const home = subscriptions.items.find(region => region.isHomeRegion);
  if (!home) throw new Error('Tenancy home region could not be resolved for IAM setup');
  identity.regionId = home.regionName;
  const preview = policyPlan(settings, master.id, '<dynamic-group-ocid>');
  const groups = await paginate(page => identity.listDynamicGroups({ compartmentId: tenancyId, page }), r => r.items);
  let group = groups.find(item => item.name === preview.name && item.lifecycleState !== 'DELETED');
  if (group && (group.freeformTags?.[GROUP_TAG] !== settings.groupId || group.matchingRule !== preview.matchingRule)) conflict('A different dynamic group already uses this controller IAM name; it was left unchanged');
  if (!group) {
    group = (await identity.createDynamicGroup({ createDynamicGroupDetails: {
      compartmentId: tenancyId, name: preview.name, matchingRule: preview.matchingRule,
      description: `CI Compose controller for master ${master.id}`,
      freeformTags: { [GROUP_TAG]: settings.groupId }
    } })).dynamicGroup;
  }
  const plan = policyPlan(settings, master.id, group.id);
  const policies = await paginate(page => identity.listPolicies({ compartmentId: settings.compartmentId, page }), r => r.items);
  let policy = policies.find(item => item.name === plan.name && item.lifecycleState !== 'DELETED');
  if (policy && (policy.freeformTags?.[GROUP_TAG] !== settings.groupId || JSON.stringify(policy.statements) !== JSON.stringify(plan.statements))) conflict('An existing controller policy differs from the requested plan; it was left unchanged');
  if (!policy) {
    policy = (await identity.createPolicy({ createPolicyDetails: {
      compartmentId: settings.compartmentId, name: plan.name, statements: plan.statements,
      description: `Controller-only permissions for master ${master.id}; no Container Instance or LB deletion`,
      freeformTags: { [GROUP_TAG]: settings.groupId }
    } })).policy;
  }
  return { dynamicGroupId: group.id, policyId: policy.id, homeRegion: home.regionName, ...plan };
}
module.exports = { policyPlan, setupControllerPolicies };
