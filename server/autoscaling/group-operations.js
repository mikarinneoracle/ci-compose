'use strict';
const { createHash } = require('node:crypto');
const { GROUP_TAG, ROLE_TAG, OP_TAG } = require('./model');
const { executeGroupPower } = require('./group-power');
function conflict(message) { const error = new Error(message); error.statusCode = 409; throw error; }
const remaining = i => i.lifecycleState !== 'DELETED';
const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

async function operationPlan({ settings, adapter, master, configuration, apiGateway }, kind) {
  if (!['delete', 'scaleDown', 'stop', 'restart'].includes(kind)) conflict('Unknown group operation');
  const power = ['stop', 'restart'].includes(kind);
  if (power && settings.stateMode !== 'runtime') conflict('Use master Edit → Save to upgrade this legacy group before group Stop or Restart');
  if (kind === 'scaleDown' && settings.stateMode !== 'runtime') conflict('Use master Edit → Save to upgrade this legacy group before scaling down');
  const members = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && remaining(i));
  if (members.some(i => i.compartmentId !== settings.compartmentId || !['master', 'child'].includes(i.freeformTags[ROLE_TAG])) ||
      members.filter(i => i.freeformTags[ROLE_TAG] === 'master').length !== 1 || !members.some(i => i.id === master.id)) conflict('Group ownership or membership changed');
  let balancer;
  try { balancer = settings.loadBalancer.id ? await adapter.getBalancer(settings.loadBalancer.id) : await adapter.findBalancer({ includeInactive: true }); }
  catch (error) { if (error.statusCode !== 404) throw error; }
  if (balancer && (balancer.compartmentId !== settings.compartmentId || balancer.freeformTags?.[GROUP_TAG] !== settings.groupId)) conflict('Load balancer ownership does not match this group');
  const children = members.filter(i => i.freeformTags[ROLE_TAG] === 'child').sort((a,b) =>
    Number(b.displayName?.match(/ auto-scaled (\d+)$/)?.[1] || 0) - Number(a.displayName?.match(/ auto-scaled (\d+)$/)?.[1] || 0) || b.id.localeCompare(a.id));
  if (kind === 'scaleDown' && (members.some(i => i.lifecycleState !== 'ACTIVE') || members.length <= settings.minReplicas)) conflict('Wait for active members above the deployed minimum before scaling down');
  if (power && members.some(i => !['ACTIVE', 'INACTIVE'].includes(i.lifecycleState))) conflict('Wait for stable ACTIVE or INACTIVE members before group Stop or Restart');
  const targets = kind === 'delete' || power ? children : children.slice(0, members.length - settings.minReplicas);
  const summary = { ...(apiGateway ? { apiGateway: { id: apiGateway.id, name: apiGateway.name, endpoint: apiGateway.endpoint } } : {}), kind, groupId: settings.groupId, master: { id: master.id, name: master.displayName }, minimum: settings.minReplicas,
    balancer: balancer ? { id: balancer.id, type: settings.loadBalancer.type } : null,
    ...(kind === 'restart' ? { restartMode: members.every(i => i.lifecycleState === 'ACTIVE') && balancer?.lifecycleState === 'ACTIVE' ? 'rolling' : 'power' } : {}),
    children: targets.map(i => ({ id: i.id, name: i.displayName })) };
  summary.token = hash({ summary, members: members.map(i => [i.id, i.lifecycleState]).sort(), revision: configuration.revision });
  return summary;
}

// Uses the same private, resumable checkpoints as rolling application updates.
async function executeOperation(engine, job, { adapter }) {
  if (['stop', 'restart'].includes(job.kind)) return executeGroupPower(engine, job, adapter);
  const settings = job.plan.settings;
  const read = async id => { try { return (await adapter.getTaggedInstance(id)).instance; } catch (e) { if (e.statusCode === 404) return null; throw e; } };
  const members = async () => {
    const list = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && remaining(i));
    list.forEach(i => engine.owned(job, i, ['master', 'child'])); return list;
  };
  const ipOf = async i => await adapter.privateIp(await adapter.getInstance(i.id));
  const getBalancer = async () => {
    try {
      const balancer = job.balancerId ? await adapter.getBalancer(job.balancerId) : null;
      if (balancer && (balancer.compartmentId !== settings.compartmentId || balancer.freeformTags?.[GROUP_TAG] !== settings.groupId)) conflict('Load balancer ownership changed');
      return balancer;
    } catch (e) { if (e.statusCode === 404) return null; throw e; }
  };
  const cleanupBackend = async (id, step) => {
    if (!step.ip || !job.balancerId || !await getBalancer()) return;
    for (const peer of await members()) {
      if (peer.id !== id && ['ACTIVE','UPDATING'].includes(peer.lifecycleState) && await ipOf(peer) === step.ip) return;
    }
    await adapter.deregister(job.balancerId, step.ip);
  };
  const drain = async i => {
    const balancer = await getBalancer(); if (!balancer || !['ACTIVE','UPDATING'].includes(i.lifecycleState)) return null;
    const ip = await ipOf(i); if (!ip) conflict('Could not verify the member endpoint');
    engine.progress(job, 'draining', `Draining ${i.displayName}`, i.displayName);
    await adapter.drainBackend(balancer.id, ip);
    await engine.wait(job, 'Backend drain', async () => ['DRAINING','NOT_REGISTERED'].includes(await adapter.backendStatus(balancer.id, ip)));
    await engine.delay(settings.rollingUpdate.drainSeconds * 1000);
    return ip;
  };
  const remove = async (id, role, drainFirst, verifyRetained = async () => {}) => {
    const i = await read(id);
    const step = job.removals[id] ||= {}; engine.persist(job);
    if (!i || i.lifecycleState === 'DELETED') {
      await cleanupBackend(id, step);
      step.done = true; engine.persist(job); return;
    }
    engine.owned(job, i, [role]);
    if (!step.ip && drainFirst && i.lifecycleState !== 'DELETING') { step.ip = await drain(i); engine.persist(job); }
    if (i.lifecycleState !== 'DELETING') await verifyRetained();
    engine.progress(job, 'deleting', `Deleting ${i.displayName}`, i.displayName);
    // Keep a draining backend until deletion has begun, so the live controller
    // cannot register it again between backend removal and instance deletion.
    await adapter.deleteGroupInstance(id, role);
    await engine.wait(job, 'Instance deletion', async () => { const current = await read(id); return !current || current.lifecycleState === 'DELETED'; });
    await cleanupBackend(id, step);
    step.done = true; engine.persist(job);
  };
  job.removals ||= {};
  if (job.kind === 'scaleDown') {
    const balancer = await getBalancer();
    if (!balancer || balancer.lifecycleState !== 'ACTIVE') conflict('An active owned LB/NLB is required for scale down');
    // Persist a group revision on the LB once, never on the master. This allows
    // controller restart after shrinking below the original rollout count.
    if (settings.stateMode === 'runtime' && settings.rolloutBarrier && !job.revisionSealed && balancer.freeformTags?.ciComposeRevision !== settings.revisionId) {
      const all = await members();
      if (all.length < settings.rolloutBarrier.count) conflict('The initial rolling update must finish before scaling down');
      for (const i of all) if (i.lifecycleState !== 'ACTIVE' || await adapter.backendStatus(balancer.id, await ipOf(i)) !== 'OK') conflict('All members must be healthy before scaling down');
      await adapter.sealRevision(balancer.id, settings.revisionId); job.revisionSealed = true; engine.persist(job);
    }
    for (const target of job.targets) {
      if (job.removals[target.id]?.done) continue;
      const verifyRetained = async () => {
        const all = await members();
        const peers = all.filter(i => i.id !== target.id && i.lifecycleState === 'ACTIVE');
        let healthy = 0;
        for (const peer of peers) if (await adapter.backendStatus(balancer.id, await ipOf(peer)) === 'OK') healthy++;
        if (peers.length < settings.minReplicas || healthy < settings.minReplicas) conflict('Scale down would go below the healthy deployed minimum');
      };
      const candidate = (await members()).find(i => i.id === target.id);
      if (candidate && candidate.lifecycleState !== 'DELETING') await verifyRetained();
      await remove(target.id, 'child', true, verifyRetained); job.completed++; engine.persist(job);
    }
    const all = await members();
    if (all.length !== settings.minReplicas) conflict('Group membership changed during scale down. Review and resume after reconciling it');
  } else {
    if (job.kind === 'detach' && !job.replacementReady) {
      if (!job.replacementId) {
        const matches = (await adapter.listInstances()).filter(i => i.freeformTags?.[OP_TAG] === job.id && !i.freeformTags?.[GROUP_TAG]);
        if (matches.length > 1 || matches.some(i => i.compartmentId !== settings.compartmentId || ['FAILED','DELETING','DELETED'].includes(i.lifecycleState))) conflict('Standalone replacement requires reconciliation');
        job.replacementId = matches[0]?.id || (await adapter.createChild(job.plan.details, job.id)).id; engine.persist(job);
      }
      engine.progress(job, 'health', 'Waiting for standalone replacement readiness');
      await engine.wait(job, 'Standalone replacement readiness', async () => {
        const instance = await read(job.replacementId);
        if (!instance || instance.lifecycleState !== 'ACTIVE') return false;
        if (instance.compartmentId !== settings.compartmentId || instance.freeformTags?.[GROUP_TAG] || instance.freeformTags?.[OP_TAG] !== job.id) conflict('Standalone replacement ownership changed');
        const balancer = await getBalancer();
        return balancer ? await adapter.register(balancer.id, await ipOf(instance)) : true;
      });
      job.replacementReady = true; engine.persist(job);
    }
    // Delete the controller first, then discover children again to include a
    // creation accepted just before the controller was deleted. LB is last.
    if (!job.masterRemoved) {
      await remove(job.sourceMasterId, 'master', job.kind === 'detach', async () => {
        if (job.kind !== 'detach') return;
        const replacement = await read(job.replacementId);
        if (!replacement || replacement.lifecycleState !== 'ACTIVE') conflict('Standalone replacement is no longer active');
        const balancer = await getBalancer();
        if (balancer && await adapter.backendStatus(balancer.id, await ipOf(replacement)) !== 'OK') conflict('Standalone replacement is no longer healthy');
      });
      job.masterRemoved = true; job.completed++; engine.persist(job);
    }
    let quiet = 0;
    await engine.wait(job, 'Group deletion and discovery', async () => {
      const all = await members();
      if (all.some(i => i.freeformTags[ROLE_TAG] !== 'child')) conflict('An unexpected master was found; group deletion stopped');
      for (const child of all) {
        if (job.removals[child.id]?.done) continue;
        await remove(child.id, 'child', false); job.completed++; engine.persist(job);
      }
      quiet = all.length ? 0 : quiet + 1;
      return quiet >= 3;
    });
    const balancer = await getBalancer();
    if (balancer) {
      engine.progress(job, 'deleting', `Deleting ${settings.loadBalancer.type.toUpperCase()}`);
      await adapter.deleteBalancer(balancer);
      await engine.wait(job, 'Load balancer deletion', async () => { const b = await getBalancer(); return !b || b.lifecycleState === 'DELETED'; });
    }
  }
  await engine.afterDeployment?.(job);
  job.status = 'complete'; job.phase = 'complete'; job.completed = job.total; job.current = null;
  job.message = job.kind === 'delete' ? 'Group deleted: master, replicas and LB/NLB.' : job.kind === 'detach' ? 'Group removed. The standalone application remains running.' : 'Scale down complete. The group is at its deployed minimum.';
  job.plan.details = null; engine.persist(job);
}
module.exports = { operationPlan, executeOperation };
