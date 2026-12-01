'use strict';
const { GROUP_TAG, ROLE_TAG } = require('./model');
const { executeRollingRestart } = require('./rolling-restart');
function conflict(message) { const error = new Error(message); error.statusCode = 409; throw error; }

// Desired power states and drain checkpoints make lost responses resumable.
async function executeGroupPower(engine, job, adapter) {
  if (job.restartMode === 'rolling') return executeRollingRestart(engine, job, adapter);
  const settings = job.plan.settings;
  job.powerSteps ||= {}; engine.persist(job);
  const read = async (id, role) => {
    const { instance } = await adapter.getTaggedInstance(id);
    if (!instance) conflict('A group member disappeared; review before resuming');
    engine.owned(job, instance, [role]);
    if (['FAILED', 'DELETING', 'DELETED'].includes(instance.lifecycleState)) conflict('A group member is unavailable; no further power actions were issued');
    return instance;
  };
  const stable = (id, role) => engine.wait(job, 'Stable member power state', async () => {
    const instance = await read(id, role);
    return ['ACTIVE', 'INACTIVE'].includes(instance.lifecycleState) ? instance : false;
  });
  const stop = async (id, role) => {
    const step = job.powerSteps[id] ||= {}; engine.persist(job);
    if (step.stopped) {
      if ((await read(id, role)).lifecycleState !== 'INACTIVE') conflict('A stopped member was started outside this operation; review before resuming');
      return;
    }
    const instance = await stable(id, role);
    engine.progress(job, 'stopping', `Stopping ${instance.displayName}`, instance.displayName);
    if (instance.lifecycleState !== 'INACTIVE') await adapter.setGroupInstancePower(id, role, 'stop');
    await engine.wait(job, 'Member stop', async () => (await read(id, role)).lifecycleState === 'INACTIVE');
    step.stopped = true; engine.persist(job);
  };
  const drainStopped = async (id, role) => {
    if (job.kind !== 'stop' || !job.balancerId || job.powerSteps[id]?.drained) return;
    await read(id, role);
    const ip = await adapter.privateIp(await adapter.getInstance(id));
    if (!ip) conflict('Stopped backend IP is unavailable; inspect the load balancer before resuming');
    await adapter.drainBackend(job.balancerId, ip);
    job.powerSteps[id].drained = true; engine.persist(job);
  };
  const start = async (id, role) => {
    const instance = await stable(id, role);
    engine.progress(job, 'starting', `Starting ${instance.displayName}`, instance.displayName);
    if (instance.lifecycleState !== 'ACTIVE') await adapter.setGroupInstancePower(id, role, 'start');
    await engine.wait(job, 'Member start', async () => (await read(id, role)).lifecycleState === 'ACTIVE');
  };
  const freeze = async () => {
    if ((await read(job.sourceMasterId, 'master')).lifecycleState !== 'INACTIVE') conflict('The controller must remain stopped until all replicas have been processed');
  };
  const discover = async () => {
    const all = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.lifecycleState !== 'DELETED');
    all.forEach(i => engine.owned(job, i, ['master', 'child']));
    if (all.filter(i => i.freeformTags[ROLE_TAG] === 'master').length !== 1 || !all.some(i => i.id === job.sourceMasterId)) conflict('Group membership changed');
    if (job.targets.some(target => !all.some(i => i.id === target.id))) conflict('A reviewed replica disappeared; review before resuming');
    // Include a child accepted by the controller immediately before it was stopped.
    for (const child of all.filter(i => i.freeformTags[ROLE_TAG] === 'child')) {
      if (!job.targets.some(target => target.id === child.id)) job.targets.push({ id: child.id, name: child.displayName });
    }
    job.total = job.targets.length + 1; job.target = job.total; engine.persist(job);
    return all;
  };
  const healthy = async (id, role) => {
    if (!job.balancerId) return; // Power operations must work even if initial LB creation failed.
    engine.progress(job, 'health', `Waiting for backend health: ${(await read(id, role)).displayName}`);
    await engine.wait(job, 'Restarted backend health', async () => {
      const instance = await read(id, role);
      if (instance.lifecycleState !== 'ACTIVE') return false;
      const ip = await adapter.privateIp(await adapter.getInstance(id));
      if (ip && await adapter.backendStatus(job.balancerId, ip) === 'DRAINING') await adapter.resumeBackend(job.balancerId, ip);
      return ip && await adapter.backendStatus(job.balancerId, ip) === 'OK';
    });
  };
  if (!job.masterStartRequested) {
    await stop(job.sourceMasterId, 'master');
    await drainStopped(job.sourceMasterId, 'master');
    if (job.kind === 'stop') { job.powerSteps[job.sourceMasterId].done = true; job.completed = 1; engine.persist(job); }
    let quiet = 0;
    while (quiet < 3) {
      await freeze(); await discover();
      let processed = false;
      for (const target of job.targets) {
        const step = job.powerSteps[target.id] ||= {};
        if (step.done) {
          const current = await read(target.id, 'child');
          if (current.lifecycleState !== (job.kind === 'stop' ? 'INACTIVE' : 'ACTIVE')) conflict('A processed replica changed power state; review before resuming');
          continue;
        }
        await freeze();
        // On Resume a successfully started replica must never be stopped twice.
        if (!step.startRequested) await stop(target.id, 'child');
        await drainStopped(target.id, 'child');
        if (job.kind === 'restart') {
          step.startRequested = true; engine.persist(job);
          await start(target.id, 'child'); await healthy(target.id, 'child');
        }
        step.done = true; job.completed = Object.values(job.powerSteps).filter(s => s.done).length;
        engine.persist(job); processed = true;
      }
      quiet = processed ? 0 : quiet + 1;
      if (quiet < 3) await engine.delay(3000);
    }
    await freeze();
  }
  if (job.kind === 'restart') {
    await discover();
    for (const target of job.targets) {
      if (!job.powerSteps[target.id]?.done || (await read(target.id, 'child')).lifecycleState !== 'ACTIVE') conflict('All replicas must be running before the controller is started');
      await healthy(target.id, 'child');
    }
    // Save this fence before the controller may run again; Resume only verifies it.
    job.masterStartRequested = true; engine.persist(job);
    await start(job.sourceMasterId, 'master'); await healthy(job.sourceMasterId, 'master');
  }
  await engine.afterDeployment?.(job);
  job.status = 'complete'; job.phase = 'complete'; job.completed = job.total; job.current = null;
  job.message = job.kind === 'stop' ? 'Group stopped: master and all replicas. LB/NLB retained; backends drained.' : 'Group restarted: master and all replicas. LB/NLB retained; backend traffic restored.';
  job.plan.details = null; engine.persist(job);
}
module.exports = { executeGroupPower };
