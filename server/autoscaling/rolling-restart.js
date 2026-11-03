'use strict';
const { GROUP_TAG, ROLE_TAG } = require('./model');
const { MAINTENANCE_TAG, paused } = require('./maintenance');
function conflict(message) { const error = new Error(message); error.statusCode = 409; throw error; }

async function executeRollingRestart(engine, job, adapter) {
  const settings = job.plan.settings;
  job.restartSteps ||= {}; engine.persist(job);
  const read = async (id, role) => {
    const { instance } = await adapter.getTaggedInstance(id);
    if (!instance || ['FAILED','DELETED','DELETING'].includes(instance.lifecycleState)) conflict('Restart member is unavailable; later members remain unchanged');
    return engine.owned(job, instance, [role]);
  };
  const balancer = async () => {
    const lb = await adapter.getBalancer(job.balancerId);
    if (lb.compartmentId !== settings.compartmentId || lb.freeformTags?.[GROUP_TAG] !== settings.groupId) conflict('Restart balancer ownership changed');
    return lb;
  };
  const maintenance = () => engine.wait(job, 'Controller maintenance acknowledgement (upgrade the controller image and cancel/retry if unsupported)', async () => {
    const lb = await balancer();
    return lb.lifecycleState === 'ACTIVE' && lb.freeformTags?.[MAINTENANCE_TAG] === paused(job.id);
  });
  const discover = async () => {
    const all = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.lifecycleState !== 'DELETED');
    all.forEach(i => engine.owned(job, i, ['master','child']));
    if (all.filter(i => i.freeformTags[ROLE_TAG] === 'master').length !== 1 || !all.some(i => i.id === job.sourceMasterId)) conflict('Restart group ownership changed');
    if (job.targets.some(t => !all.some(i => i.id === t.id))) conflict('A restart target disappeared');
    for (const i of all.filter(i => i.freeformTags[ROLE_TAG] === 'child')) if (!job.targets.some(t => t.id === i.id)) {
      job.targets.push({ id: i.id, name: i.displayName });
    }
    job.total = job.targets.length + 1; job.target = job.total; engine.persist(job);
    return all;
  };
  const ipOf = async i => adapter.privateIp(await adapter.getInstance(i.id));
  const healthy = async (id, role) => engine.wait(job, 'Restarted member readiness / LB health', async () => {
    const i = await read(id, role);
    return i.lifecycleState === 'ACTIVE' && await adapter.register(job.balancerId, await ipOf(i));
  });
  const stable = (id, role) => engine.wait(job, 'Stable restart member state', async () => {
    const i = await read(id, role); return ['ACTIVE','INACTIVE'].includes(i.lifecycleState) ? i : false;
  });
  if (!job.maintenanceStarted && !job.releaseRequested) {
    const all = await discover();
    for (const i of all) if (i.lifecycleState !== 'ACTIVE' || await adapter.backendStatus(job.balancerId, await ipOf(i)) !== 'OK') conflict('Wait for all members and backends to be healthy before rolling restart');
    engine.progress(job, 'pausing', 'Pausing automatic scaling for rolling restart');
    await adapter.maintenance(job.balancerId, job.id, 'begin');
    // Acknowledgement proves that the controller has finished its current tick
    // and will remain paused across its own restart. No CI tag/ENV update.
    await maintenance(); job.maintenanceStarted = true; engine.persist(job);
  }
  if (!job.releaseRequested) {
    let quiet = 0;
    while (quiet < 3) {
      await maintenance(); await discover();
      let changed = false;
      const targets = [{ id: job.sourceMasterId, role: 'master' }, ...job.targets.map(t => ({ ...t, role: 'child' }))];
      for (const target of targets) {
        const step = job.restartSteps[target.id] ||= {}; engine.persist(job);
        if (step.done) continue;
        await maintenance();
        if (!step.startRequested) {
          const all = await discover();
          let peers = 0;
          for (const i of all.filter(i => i.id !== target.id && i.lifecycleState === 'ACTIVE')) {
            if (await adapter.backendStatus(job.balancerId, await ipOf(i)) === 'OK') peers++;
          }
          if (all.length > 1 && !peers) conflict('No healthy peer is serving; no further member will be restarted');
          const i = await stable(target.id, target.role);
          step.ip ||= await ipOf(i); if (!step.ip) conflict('Could not verify restart backend IP');
          step.drainRequested = true; engine.persist(job);
          engine.progress(job, 'draining', `Draining ${i.displayName}`, i.displayName);
          await adapter.drainBackend(job.balancerId, step.ip);
          await engine.wait(job, 'Restart backend drain', async () => await adapter.backendStatus(job.balancerId, step.ip) === 'DRAINING');
          if (!step.drainComplete) { await engine.delay(settings.rollingUpdate.drainSeconds * 1000); step.drainComplete = true; engine.persist(job); }
          step.stopRequested = true; engine.persist(job);
          const current = await stable(target.id, target.role);
          engine.progress(job, 'stopping', `Stopping ${current.displayName}`, current.displayName);
          if (current.lifecycleState !== 'INACTIVE') await adapter.setGroupInstancePower(target.id, target.role, 'stop');
          await engine.wait(job, 'Rolling restart stop', async () => (await read(target.id, target.role)).lifecycleState === 'INACTIVE');
          step.startRequested = true; engine.persist(job);
        }
        const current = await stable(target.id, target.role);
        engine.progress(job, 'starting', `Starting ${current.displayName}`, current.displayName);
        if (current.lifecycleState !== 'ACTIVE') await adapter.setGroupInstancePower(target.id, target.role, 'start');
        await engine.wait(job, 'Rolling restart start', async () => (await read(target.id, target.role)).lifecycleState === 'ACTIVE');
        if (await ipOf(await read(target.id, target.role)) !== step.ip) conflict('Backend IP changed during restart; review before resuming');
        await adapter.resumeBackend(job.balancerId, step.ip);
        engine.progress(job, 'health', `Waiting for backend health: ${current.displayName}`, current.displayName);
        await healthy(target.id, target.role);
        step.done = true; job.completed = Object.values(job.restartSteps).filter(s => s.done).length;
        engine.persist(job); changed = true;
      }
      quiet = changed ? 0 : quiet + 1;
      if (quiet < 3) await engine.delay(3000);
    }
    await maintenance();
    for (const i of await discover()) await healthy(i.id, i.freeformTags[ROLE_TAG]);
    job.releaseRequested = true; engine.persist(job);
  }
  engine.progress(job, 'resuming', 'All members healthy; resuming automatic scaling');
  await adapter.maintenance(job.balancerId, job.id, 'end');
  await engine.wait(job, 'Maintenance release', async () => { const lb = await balancer(); return lb.lifecycleState === 'ACTIVE' && !lb.freeformTags?.[MAINTENANCE_TAG]; });
  job.status = 'complete'; job.phase = 'complete'; job.completed = job.total; job.current = null;
  job.message = 'Rolling restart complete. All backends healthy; automatic scaling resumed.';
  job.plan.details = null; engine.persist(job);
}
module.exports = { executeRollingRestart };
