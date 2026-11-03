'use strict';
const { randomUUID } = require('node:crypto');
const { GROUP_TAG, ROLE_TAG, ENDPOINT_TAG } = require('./model');
function conflict(message) { const error = new Error(message); error.statusCode = 409; throw error; }

async function scaleDownPlan({ adapter, store, settings, master }) {
  const snapshot = await store.read();
  const state = snapshot.data;
  if (state.disabled || state.pending || state.lbOperation || state.disableOperation) conflict('The group is disabled or another scaling operation is pending');
  const members = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.lifecycleState !== 'DELETED');
  if (members.some(i => i.compartmentId !== settings.compartmentId)) conflict('Group membership is outside the selected compartment');
  if (members.some(i => !['master', 'child'].includes(i.freeformTags[ROLE_TAG])) || members.filter(i => i.freeformTags[ROLE_TAG] === 'master').length !== 1 || !members.some(i => i.id === master.id)) conflict('Group membership does not match this master');
  const children = members.filter(i => i.freeformTags[ROLE_TAG] === 'child');
  if (!state.scaleDownOperation && settings.stateMode === 'runtime' && members.length <= (settings.rolloutBarrier?.count || 0)) conflict('Use master Edit → Save to reduce capacity below the rolling-update startup count');
  if (!state.scaleDownOperation && members.length <= settings.minReplicas) conflict('No replica can be removed without going below the minimum');
  // Prefer the highest auto-scaled sequence. IDs provide deterministic ordering for legacy names.
  children.sort((a, b) => Number(b.displayName?.match(/ auto-scaled (\d+)$/)?.[1] || 0) - Number(a.displayName?.match(/ auto-scaled (\d+)$/)?.[1] || 0) || b.id.localeCompare(a.id));
  const candidate = state.scaleDownOperation ? children.find(child => child.id === state.scaleDownOperation.instanceId) : children.find(child => child.lifecycleState !== 'DELETING');
  if (!candidate && !state.scaleDownOperation) conflict('No replica is available to scale down');
  return { snapshot, members, candidate, summary: { masterId: master.id,
    target: { id: candidate?.id || state.scaleDownOperation.instanceId, name: candidate?.displayName || state.scaleDownOperation.instanceId } } };
}

async function scaleDown(context, targetInstanceId) {
  const plan = await scaleDownPlan(context);
  if (targetInstanceId !== plan.summary.target.id || targetInstanceId === context.master.id) conflict('The scale-down target changed. Review the selected replica again.');
  const { store, adapter, settings } = context;
  const state = plan.snapshot.data;
  if (!state.scaleDownOperation) {
    state.scaleDownOperation = { token: randomUUID(), startedAt: Date.now(), instanceId: targetInstanceId };
    state.desired = Math.max(settings.minReplicas, plan.members.length - 1);
  }
  state.status = 'SCALING_DOWN';
  let stopped = await store.save(plan.snapshot, { fence: true });
  if (plan.candidate) {
    const { instance } = await adapter.getTaggedInstance(targetInstanceId);
    if (instance.compartmentId !== settings.compartmentId || instance.freeformTags?.[GROUP_TAG] !== settings.groupId || instance.freeformTags?.[ROLE_TAG] !== 'child') conflict('Replica ownership changed; it was left unchanged');
    const ip = instance.freeformTags[ENDPOINT_TAG] || state.scaleDownOperation.ip ||
      (settings.stateMode === 'runtime' && ['ACTIVE','UPDATING'].includes(instance.lifecycleState) ? await adapter.privateIp(await adapter.getInstance(targetInstanceId)) : null);
    if (settings.stateMode === 'runtime' && !ip) conflict('Replica IP could not be verified; it was not deleted');
    if (settings.stateMode === 'runtime' && !state.scaleDownOperation.ip) { state.scaleDownOperation.ip = ip; stopped = await store.save(stopped, { fence: true }); }
    if (ip) {
      if (plan.members.some(member => member.id !== targetInstanceId && member.freeformTags?.[ENDPOINT_TAG] === ip)) conflict('The replica endpoint is shared with another member; review the deployment');
      if (settings.stateMode === 'runtime') {
        const peers = plan.members.filter(member => member.id !== targetInstanceId && ['ACTIVE','UPDATING'].includes(member.lifecycleState));
        const ips = await Promise.all(peers.map(async member => adapter.privateIp(await adapter.getInstance(member.id))));
        if (ips.includes(ip)) conflict('The replica endpoint is shared with another member; review the deployment');
      }
      const balancer = settings.loadBalancer.id ? await adapter.getBalancer(settings.loadBalancer.id) : await adapter.findBalancer();
      if (balancer) {
        if (balancer.compartmentId !== settings.compartmentId || balancer.freeformTags?.[GROUP_TAG] !== settings.groupId) conflict('Load balancer ownership does not match the deployment');
        await adapter.deregister(balancer.id, ip);
      }
    }
    await adapter.deleteGroupInstance(targetInstanceId, 'child');
  }
  delete stopped.data.scaleDownOperation;
  stopped.data.lastScaleAt = Date.now();
  stopped.data.signal = { windows: 0, samples: [] };
  stopped.data.status = stopped.data.paused ? 'PAUSED' : 'COOLDOWN';
  await store.save(stopped, { fence: true });
  return { desired: state.desired, deletionRequested: targetInstanceId };
}
module.exports = { scaleDownPlan, scaleDown };
