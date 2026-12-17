'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { GROUP_TAG, ROLE_TAG, OP_TAG, CONTROL_TAG, ENDPOINT_TAG, REVISION_TAG, childFromMaster, nextName, sanitizeCreateSecurityContexts, prepareMaster, isController } = require('./model');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const { operationToken } = require('./runtime-state');
const { executeOperation } = require('./group-operations');
const { imageContainer, inspectRolloutGroup } = require('./image-rollout');
const { MAINTENANCE_TAG, paused, requested } = require('./maintenance');
const { matchesName } = require('../../public/js/project-instances');
const resourcePrincipals = require('../../public/js/container-resource-principals');
function conflict(message) { const error = new Error(message); error.statusCode = 409; throw error; }
const live = instance => !['DELETED', 'DELETING'].includes(instance.lifecycleState);
const finished = job => ['complete', 'cancelled', 'archived'].includes(job.status);
// Rolling preflight only reads OCI. Its persisted completion precedes every cloud write.
const canCancel = job => job.version === 2 && job.status === 'failed' && (
  !job.kind && !job.originalDeleted && !job.replacementId && !job.bootstrap && !job.completed &&
    (job.imageRollout ? !job.imageRolloutMaintenanceRequested && !job.imageRolloutDrainStarted : !job.preflightDone) ||
  job.kind === 'restart' && job.restartMode === 'rolling' && !job.releaseRequested &&
    !Object.values(job.restartSteps || {}).some(step => step.drainRequested || step.stopRequested || step.startRequested || step.done));

// Payloads can contain application environment variables. They stay in private local files,
// never in OCI tags, status responses or logs. Checkpoints precede destructive actions.
class RollingJobs {
  constructor({ directory = path.join(__dirname, '../../.ci-compose/rolling-updates'), createContext, clock = Date.now, delay = sleep, schedule = setImmediate, afterDeployment = async () => {} }) {
    Object.assign(this, { directory, createContext, clock, delay, schedule, afterDeployment });
    this.jobs = new Map(); this.running = new Set();
    if (fs.existsSync(directory)) for (const filename of fs.readdirSync(directory).filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
      const job = JSON.parse(fs.readFileSync(path.join(directory, filename), 'utf8'));
      if (![1, 2].includes(job.version) || `${job.id}.json` !== filename) throw new Error('Invalid rolling update checkpoint');
      this.jobs.set(job.id, job);
      if (job.version === 1 && !finished(job)) {
        job.status = 'failed'; job.error = 'Legacy rolling update checkpoint requires reconciliation before using the no-metadata update engine.'; this.persist(job);
      } else if (job.status === 'running') schedule(() => this.run(job.id));
    }
  }
  persist(job) {
    job.updatedAt = this.clock();
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, `${job.id}.json`), temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(job), { mode: 0o600 }); fs.renameSync(temporary, file);
    this.jobs.set(job.id, job);
  }
  public(job) {
    return { id: job.id, kind: job.kind || 'rolling', status: job.status, phase: job.phase, message: job.message, error: job.error || null,
      restartMode: job.restartMode || null,
      sourceMasterId: job.sourceMasterId, replacementId: job.replacementId || null, canCancel: canCancel(job),
      groupId: job.plan.settings.groupId, deploymentName: job.deploymentName || job.plan.master?.displayName || job.sourceMasterId,
      settings: { loadBalancer: job.plan.settings.loadBalancer, health: job.plan.settings.health },
      completed: job.completed || 0, total: job.total || 1, current: job.current || null,
      target: job.target,
      createdAt: job.createdAt, updatedAt: job.updatedAt, events: job.events || [] };
  }
  get(id, configId) {
    const job = this.jobs.get(id);
    if (!job || job.configId !== configId) { const error = new Error('Rolling update not found in the selected configuration'); error.statusCode = 404; throw error; }
    return this.public(job);
  }
  list(configId) { return [...this.jobs.values()].filter(job => job.configId === configId).sort((a, b) => Number(finished(a)) - Number(finished(b)) || b.createdAt - a.createdAt).slice(0, 20).map(job => this.public(job)); }
  forGroup(groupId) {
    const job = [...this.jobs.values()].find(job => job.plan.settings.groupId === groupId && !finished(job));
    return job ? this.public(job) : null;
  }
  assertIdle(configId, groupId) {
    const found = [...this.jobs.values()].find(job => job.plan.settings.groupId === groupId && !finished(job));
    if (found) { const error = new Error('A rolling update owns this group. Open its progress dialog and resume it if needed.'); error.statusCode = 409; error.jobId = found.id; throw error; }
  }
  pendingImageRollout(configuration, groupId, target) {
    const job = [...this.jobs.values()].find(item => item.plan.settings.groupId === groupId && !finished(item));
    if (!job) return null;
    const config = configuration.config;
    if (job.configId !== configuration.id || job.plan.settings.region !== config.region ||
      job.plan.settings.compartmentId !== config.compartmentId || !matchesName({ displayName: job.deploymentName }, config.projectName || configuration.name)) {
      throw Object.assign(new Error('Group not found in the selected configuration'), { statusCode: 404 });
    }
    if (job.status === 'running' && job.imageRollout?.container === target.container && job.imageRollout.digest === target.digest) return this.public(job);
    this.assertIdle(configuration.id, groupId);
  }
  start(plan, { configId, requestConfig, apiGateway, imageRollout, steps }) {
    this.assertIdle(configId, plan.settings.groupId);
    const { client, ...serializable } = plan;
    const id = randomUUID();
    const app = structuredClone(serializable.details);
    app.containers = app.containers.filter(container => !isController(container));
    serializable.settings = { ...serializable.settings, stateMode: 'runtime', revisionId: id };
    serializable.details = prepareMaster(app, serializable.settings, { groupId: serializable.settings.groupId,
      region: serializable.settings.region, stateMode: 'runtime', revisionId: id, preserveContainerTags: Boolean(imageRollout) });
    serializable.details.freeformTags[OP_TAG] = serializable.operation.t;
    serializable.details.containers.forEach(container => {
      container.freeformTags = { ...container.freeformTags, ...serializable.details.freeformTags };
      if (Object.keys(container.freeformTags).length > 10) conflict('Container tags exceed the OCI limit in the planned replacement');
      resourcePrincipals.validateTags(container.freeformTags);
    });
    const job = { version: 2, id, configId, requestConfig, apiGateway, plan: serializable, sourceMasterId: plan.master.id,
      deploymentName: plan.master.displayName,
      sourceRevision: plan.settings.revisionId, sourceStateMode: plan.settings.stateMode,
      status: 'running', phase: 'preflight', message: 'Checking group and backend health', createdAt: this.clock(), completed: 0, total: 1, events: [] };
    if (imageRollout) {
      for (const step of steps) for (const body of [step.details, ...step.details.containers]) {
        body.freeformTags[REVISION_TAG] = id;
        if (Object.keys(body.freeformTags).length > 10) conflict('Replica tags exceed the OCI limit in the planned replacement');
        resourcePrincipals.validateTags(body.freeformTags);
      }
      Object.assign(job, { imageRollout, steps, balancerId: imageRollout.balancerId, total: 1 + steps.length });
    }
    this.persist(job); this.schedule(() => this.run(id)); return this.public(job);
  }
  startOperation(context, kind, summary, details) {
    this.assertIdle(context.configuration.id, context.settings.groupId);
    const id = randomUUID();
    if (details) {
      details = structuredClone(details);
      details.freeformTags = { ...details.freeformTags, [OP_TAG]: id };
      if (Object.keys(details.freeformTags).length > 10) conflict('Replacement metadata exceeds the OCI limit of 10 free-form tags');
      resourcePrincipals.validateTags(details.freeformTags);
      details.containers.forEach(c => { c.freeformTags = { ...details.freeformTags }; });
    }
    const job = { version: 2, id, kind, apiGateway: context.configuration.projectResources?.apiGateway || (context.configuration.projectResources?.removeApiGateway === true ? null : undefined), configId: context.configuration.id, requestConfig: context.requestConfig,
      deploymentName: context.master.displayName,
      plan: { settings: context.settings, details }, sourceMasterId: context.master.id,
      targets: summary.children, restartMode: summary.restartMode, balancerId: summary.balancer?.id || null,
      target: ['stop', 'restart'].includes(kind) ? summary.children.length + 1 : kind === 'scaleDown' ? context.settings.minReplicas : kind === 'detach' ? 1 : 0,
      status: 'running', phase: 'preflight', message: kind === 'stop' ? 'Stopping the deployment group' : kind === 'restart' ? 'Restarting the deployment group' : kind === 'delete' ? 'Deleting the deployment group' : kind === 'detach' ? 'Replacing the group with a standalone application' : 'Scaling down to the deployed minimum',
      createdAt: this.clock(), completed: 0, total: summary.children.length + (kind === 'scaleDown' ? 0 : ['stop', 'restart'].includes(kind) ? 1 : 2), events: [] };
    this.persist(job); this.schedule(() => this.run(id)); return this.public(job);
  }
  retry(id, configId) {
    const job = this.jobs.get(id); this.get(id, configId);
    if (job.status !== 'failed' || this.running.has(id)) conflict('Only a failed rolling update that is not already running can be resumed');
    if (job.version !== 2) conflict('Finish reconciling the legacy rolling update before starting a new update');
    // A definitive service rejection may be repaired. Never change a create token
    // for an ambiguous response or before checking for an already created instance.
    if (/\b404\b.*not whitelisted to use seLinuxOptions parameter/i.test(job.error || '')) job.repairSecurityDefaults = true;
    job.status = 'running'; delete job.error; this.persist(job); this.schedule(() => this.run(id)); return this.public(job);
  }
  cancel(id, configId) {
    const job = this.jobs.get(id); this.get(id, configId);
    if (!canCancel(job) || this.running.has(id)) conflict('Only a failed update stopped before any resource changes can be cancelled. Resume this operation instead.');
    if (job.kind === 'restart') return this.cancelRestart(job);
    job.status = 'cancelled'; job.phase = 'cancelled'; delete job.error;
    job.message = 'Update cancelled before any resource changes. Review the configuration, then use master Edit → Save.';
    job.plan.details = null;
    if (job.imageRollout) job.steps.forEach(step => { delete step.details; });
    this.persist(job); return this.public(job);
  }
  async archive(id, configId) {
    const job = this.jobs.get(id); this.get(id, configId);
    if (job.status === 'archived') return this.public(job);
    if (job.status !== 'failed' || (job.kind && job.kind !== 'rolling') || this.running.has(id)) conflict('Only a failed rolling update can be archived');

    this.running.add(id);
    try {
      const { adapter } = await this.createContext(job);
      const { groupId, loadBalancer } = job.plan.settings;
      const exists = async read => {
        try { return (await read()).lifecycleState !== 'DELETED'; }
        catch (error) { if (error.statusCode === 404) return false; throw error; }
      };
      const members = await adapter.listInstances();
      const instanceIds = new Set([job.sourceMasterId, job.replacementId, job.bootstrap?.newId,
        ...(job.steps || []).flatMap(step => [step.oldId, step.newId])].filter(Boolean));
      if (members.some(instance => instance.lifecycleState !== 'DELETED' &&
        (instanceIds.has(instance.id) || instance.freeformTags?.[GROUP_TAG] === groupId)) ||
        (await Promise.all([...instanceIds].map(instanceId => exists(async () => (await adapter.getTaggedInstance(instanceId)).instance)))).some(Boolean)) {
        conflict('Container Instances still exist in OCI. Archive the update after they have been deleted.');
      }
      const balancerIds = new Set([job.balancerId, loadBalancer.id].filter(Boolean));
      if (await adapter.findBalancer({ includeInactive: true }) ||
        (await Promise.all([...balancerIds].map(balancerId => exists(() => adapter.getBalancer(balancerId))))).some(Boolean)) {
        conflict('The load balancer still exists in OCI. Archive the update after it has been deleted.');
      }
      const archived = { ...job, status: 'archived' };
      this.persist(archived);
      return this.public(archived);
    } finally { this.running.delete(id); }
  }
  async cancelRestart(job) {
    // Reserve cancellation while clearing the owned pause marker. No member has
    // been drained/restarted; only the controller's maintenance request is undone.
    this.running.add(job.id);
    try {
      const { adapter } = await this.createContext(job);
      await adapter.maintenance(job.balancerId, job.id, 'end');
      job.status = 'cancelled'; job.phase = 'cancelled'; delete job.error;
      job.message = 'Rolling restart cancelled before any member restart. Automatic scaling may resume; review the controller image before retrying.';
      job.plan.details = null; this.persist(job); return this.public(job);
    } finally { this.running.delete(job.id); }
  }
  progress(job, phase, message, current) {
    job.phase = phase; job.message = message; job.current = current || null;
    job.events = [...job.events, { at: this.clock(), message }].slice(-40); this.persist(job);
  }
  async wait(job, message, check) {
    const deadline = this.clock() + job.plan.settings.startupTimeoutSeconds * 1000;
    do { const value = await check(); if (value) return value; await this.delay(3000); } while (this.clock() < deadline);
    throw new Error(`${message} timed out. Later replicas were left unchanged. Resume after correcting the problem.`);
  }
  owned(job, instance, roles) {
    if (instance.compartmentId !== job.plan.settings.compartmentId || instance.freeformTags?.[GROUP_TAG] !== job.plan.settings.groupId || !roles.includes(instance.freeformTags?.[ROLE_TAG])) conflict('Instance ownership changed; rolling update stopped');
    return instance;
  }
  async run(id) {
    if (this.running.has(id) || this.jobs.get(id)?.status !== 'running') return;
    this.running.add(id); const job = this.jobs.get(id);
    let context;
    try { context = await this.createContext(job); await (job.kind ? executeOperation(this, job, context) : this.execute(job, context)); }
    catch (error) {
      job.status = 'failed'; job.error = error.statusCode ? `OCI or validation error ${error.statusCode}: ${error.message}` : error.message;
      if (context && job.imageRolloutMaintenanceRequested && !job.imageRolloutDrainStarted) {
        try {
          const balancer = await context.adapter.getBalancer(job.balancerId);
          if ([requested(job.id), paused(job.id)].includes(balancer.freeformTags?.[MAINTENANCE_TAG])) await context.adapter.maintenance(job.balancerId, job.id, 'end');
          job.imageRolloutMaintenanceRequested = false;
        } catch (releaseError) { job.error = `${job.error}. Could not release controller maintenance: ${releaseError.message}`; }
      }
      job.error = job.error.slice(0, 1500); job.message = job.kind ? 'Operation stopped. Review the error, then Resume the same operation.' : 'Update stopped. Correct the problem, then Resume. Later replicas remain unchanged.';
      this.persist(job);
    } finally { this.running.delete(id); }
  }
  async checkImageRolloutCohort(job, adapter) {
    const view = await inspectRolloutGroup(adapter, job.plan.settings, job.balancerId);
    const ids = new Set([job.sourceMasterId, ...job.steps.map(step => step.oldId)]);
    if (view.master.id !== job.sourceMasterId || view.members.length !== ids.size || view.members.some(member => !ids.has(member.id))) {
      conflict('Group membership changed after the image rollout was prepared');
    }
    if (view.healthy < 2) conflict('Image rollout requires at least two healthy LB backends');
    return view;
  }
  savePreflight(job, target, steps, bootstrap) {
    Object.assign(job, { target, steps, bootstrap });
    const controller = job.plan.details.containers.find(isController);
    const input = JSON.parse(controller.environmentVariables.CI_COMPOSE_AUTOSCALING);
    input.rolloutBarrier = { revision: job.id, count: target };
    controller.environmentVariables.CI_COMPOSE_AUTOSCALING = JSON.stringify(input);
    job.total = 1 + steps.length; job.preflightDone = true; this.persist(job);
  }
  async imageRolloutPaused(job, adapter) {
    const balancer = await adapter.getBalancer(job.balancerId);
    return balancer.id === job.balancerId && balancer.lifecycleState === 'ACTIVE' && balancer.compartmentId === job.plan.settings.compartmentId &&
      balancer.freeformTags?.[GROUP_TAG] === job.plan.settings.groupId && balancer.freeformTags[MAINTENANCE_TAG] === paused(job.id);
  }
  async pauseForImageRollout(job, adapter) {
    if (job.imageRolloutDrainStarted) {
      if (!await this.imageRolloutPaused(job, adapter)) conflict('Image rollout no longer owns load balancer maintenance');
      return;
    }
    await this.checkImageRolloutCohort(job, adapter);
    job.imageRolloutMaintenanceRequested = true;
    this.progress(job, 'pausing', 'Pausing automatic scaling for image rollout');
    await adapter.maintenance(job.balancerId, job.id, 'begin');
    await this.wait(job, 'Controller maintenance acknowledgement', () => this.imageRolloutPaused(job, adapter));
    // The controller can finish a scale-out tick before acknowledging the pause.
    await this.checkImageRolloutCohort(job, adapter);
  }
  async finishImageRollout(job, adapter) {
    await adapter.maintenance(job.balancerId, job.id, 'end');
    await this.wait(job, 'Image rollout maintenance release', async () => {
      const balancer = await adapter.getBalancer(job.balancerId);
      if (balancer.id !== job.balancerId || balancer.compartmentId !== job.plan.settings.compartmentId ||
        balancer.freeformTags?.[GROUP_TAG] !== job.plan.settings.groupId) conflict('Rollout load balancer ownership changed');
      return balancer.lifecycleState === 'ACTIVE' && !balancer.freeformTags[MAINTENANCE_TAG];
    });
    this.complete(job);
  }
  complete(job) {
    job.status = 'complete'; job.completed = job.total; job.message = 'Rolling update complete. All planned backends are healthy.';
    job.phase = 'complete'; job.current = null;
    // Erase application payloads after success and retain diagnostic metadata.
    job.plan.details = null; job.plan.master = null;
    job.steps.forEach(step => { delete step.details; }); if (job.bootstrap) delete job.bootstrap.details;
    this.persist(job);
  }
  async execute(job, { adapter, client }) {
    const settings = job.plan.settings;
    if (job.imageRolloutReleaseRequested) return this.finishImageRollout(job, adapter);
    const tagged = async id => {
      try { return (await adapter.getTaggedInstance(id)).instance; }
      catch (error) { if (error.statusCode === 404) return null; throw error; }
    };
    const group = async () => (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && live(i));
    const snapshotMasterVnics = async () => {
      const { master } = await adapter.replacementTemplate({ id: job.sourceMasterId });
      if (!master.vnics?.length || master.vnics.some(vnic => !vnic.subnetId)) conflict('Could not read the master VNIC configuration before replacement');
      const sourceVnics = [...master.vnics];
      job.plan.details.vnics = job.plan.details.vnics.map((vnic, index) => {
        const purpose = vnic.purpose || (index === 0 ? 'PRIMARY' : 'SECONDARY');
        const sourceIndex = sourceVnics.findIndex(source => source.subnetId === vnic.subnetId && source.purpose === purpose);
        if (sourceIndex === -1) return vnic;
        const [source] = sourceVnics.splice(sourceIndex, 1);
        return { ...vnic, nsgIds: source.nsgIds ?? [],
          ...(typeof source.skipSourceDestCheck === 'boolean' ? { skipSourceDestCheck: source.skipSourceDestCheck } : {}),
          ...(typeof source.isPublicIpAssigned === 'boolean' ? { isPublicIpAssigned: source.isPublicIpAssigned } : {}) };
      });
      job.masterVnicsCaptured = true;
    };
    const endpoint = async instance => instance.freeformTags?.[ENDPOINT_TAG] || await adapter.privateIp(await adapter.getInstance(instance.id));
    const serving = async excluded => {
      const members = await group(); let count = 0;
      for (const member of members.filter(i => i.id !== excluded && ['master', 'child'].includes(i.freeformTags[ROLE_TAG]) && ['ACTIVE', 'UPDATING'].includes(i.lifecycleState))) {
        this.owned(job, member, ['master', 'child']);
        const ip = await endpoint(member);
        if (ip && await adapter.backendStatus(job.balancerId, ip) === 'OK') count++;
      }
      return count;
    };
    const healthy = async (id, details) => this.wait(job, 'Replacement readiness / backend health', async () => {
      const instance = await tagged(id); if (!instance) return false;
      this.owned(job, instance, ['master', 'child']);
      if (['FAILED', 'DELETED', 'DELETING', 'INACTIVE'].includes(instance.lifecycleState)) throw new Error('Replacement is not running; inspect its container logs before resuming');
      if (instance.lifecycleState !== 'ACTIVE') return false;
      const ip = await endpoint(instance); if (!ip) return false;
      if (job.imageRollout) {
        const containers = await adapter.containers(await adapter.getInstance(id));
        if (imageContainer(containers, job.imageRollout.container).imageUrl !== job.imageRollout.imageUrl) conflict('A replacement backend does not use the requested image digest');
        const byName = new Map(containers.map(container => [container.displayName, container]));
        if (details.containers.some(container => {
          const actual = byName.get(container.displayName);
          return !actual || (actual.isResourcePrincipalDisabled === true) !== (container.isResourcePrincipalDisabled === true);
        }) || instance.freeformTags?.[resourcePrincipals.tag] !== details.freeformTags?.[resourcePrincipals.tag]) {
          conflict('A replacement container does not match the saved OCI resource principal settings');
        }
      }
      return await adapter.register(job.balancerId, ip) ? instance : false;
    });
    const drain = async (id, step, requirePeer = true) => {
      if (requirePeer && !await serving(id)) conflict('No other healthy backend is available. No further instance was stopped or deleted');
      const instance = await tagged(id); if (!instance || !live(instance)) return;
      this.owned(job, instance, ['master', 'retired', 'child']);
      const ip = await endpoint(instance);
      if (!ip) {
        if (job.imageRollout) conflict('Could not verify the old backend IP before removal');
        return;
      }
      if (job.imageRollout) {
        if (!await this.imageRolloutPaused(job, adapter)) conflict('Image rollout no longer owns load balancer maintenance');
        job.imageRolloutDrainStarted = true;
      }
      this.progress(job, 'draining', `Draining ${step.name}`, step.name);
      await adapter.drainBackend(job.balancerId, ip);
      await this.wait(job, 'Backend drain configuration', async () => ['DRAINING', 'NOT_REGISTERED'].includes(await adapter.backendStatus(job.balancerId, ip)));
      // Restarting this grace period after a server restart is safe; it never shortens it.
      const until = this.clock() + settings.rollingUpdate.drainSeconds * 1000;
      while (this.clock() < until) await this.delay(Math.min(3000, until - this.clock()));
      if (requirePeer && !await serving(id)) conflict('The remaining backend became unhealthy during drain; deletion was stopped');
      await adapter.deregister(job.balancerId, ip);
      await this.wait(job, 'Backend removal', async () => await adapter.backendStatus(job.balancerId, ip) === 'NOT_REGISTERED');
    };
    const deleted = async (id, role) => {
      await adapter.deleteGroupInstance(id, role);
      await this.wait(job, 'Instance deletion', async () => { const instance = await tagged(id); return !instance || instance.lifecycleState === 'DELETED'; });
    };
    const createChild = async step => {
      const matches = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.freeformTags?.[OP_TAG] === step.token);
      if (matches.length > 1) conflict('Multiple replicas share a replacement token; reconcile them before resuming');
      if (matches.length) {
        this.owned(job, matches[0], ['child']);
        if (!live(matches[0]) || matches[0].lifecycleState === 'FAILED') conflict('The previous replacement is unavailable; inspect it before resuming');
        return matches[0].id;
      }
      if (job.repairSecurityDefaults) {
        const sanitized = sanitizeCreateSecurityContexts(step.details);
        if (JSON.stringify(sanitized) !== JSON.stringify(step.details)) {
          step.token = randomUUID();
          sanitized.freeformTags[OP_TAG] = step.token;
          sanitized.containers.forEach(container => { container.freeformTags[OP_TAG] = step.token; });
          step.details = sanitized;
          this.persist(job); // Persist the repaired body and its new retry token before creation.
        }
      }
      return (await adapter.createChild(step.details, step.token)).id;
    };
    const childStep = async (step, templateId, count = true) => {
      if (step.done) return;
      if (!step.details) {
        const template = await adapter.replacementTemplate({ id: templateId });
        step.details = childFromMaster(template.master, template.containers, step.token, step.name);
        this.persist(job);
      }
      if (!step.removed && step.oldId) {
        await drain(step.oldId, step);
        this.progress(job, 'deleting', `Deleting ${step.name}`, step.name);
        await deleted(step.oldId, 'child'); step.removed = true; this.persist(job);
      }
      if (!step.newId) {
        this.progress(job, 'creating', `Creating ${step.name}`, step.name);
        step.newId = await createChild(step); this.persist(job);
      }
      this.progress(job, 'health', `Waiting for backend health: ${step.name}`, step.name);
      await healthy(step.newId, step.details); step.done = true; if (count) job.completed++; this.persist(job);
    };
    if (job.imageRollout && !job.preflightDone) {
      const { balancer } = await this.checkImageRolloutCohort(job, adapter);
      if (balancer.freeformTags?.[MAINTENANCE_TAG]) conflict('Another operation owns load balancer maintenance');
      this.savePreflight(job, job.steps.length + 1, job.steps);
    } else if (!job.preflightDone) {
      const members = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.lifecycleState !== 'DELETED');
      if (members.some(i => !['master', 'child'].includes(i.freeformTags?.[ROLE_TAG]))) conflict('Another group operation is pending');
      if (members.filter(i => i.freeformTags[ROLE_TAG] === 'master').length !== 1 || !members.some(i => i.id === job.sourceMasterId)) conflict('Group membership changed before rolling update');
      members.forEach(i => this.owned(job, i, ['master', 'child']));
      const balancer = settings.loadBalancer.id ? await adapter.getBalancer(settings.loadBalancer.id) : await adapter.findBalancer();
      if (!balancer || balancer.lifecycleState !== 'ACTIVE' || balancer.compartmentId !== settings.compartmentId || balancer.freeformTags?.[GROUP_TAG] !== settings.groupId) conflict('An active owned LB/NLB is required before editing the group');
      job.balancerId = balancer.id; adapter.validateBalancer(balancer);
      const children = members.filter(i => i.freeformTags[ROLE_TAG] === 'child').sort((a, b) => a.displayName.localeCompare(b.displayName));
      if (children.some(i => i.lifecycleState !== 'ACTIVE')) conflict('Wait for all replicas to be active before rolling update');
      if (children.length && !await serving(job.sourceMasterId)) conflict('At least one healthy replica is required before replacing the master');
      const target = settings.scaleOutEnabled ? Math.min(settings.maxReplicas, Math.max(settings.minReplicas, members.length)) : settings.minReplicas;
      // Save the complete ordered plan before the first cloud write.
      const steps = children.map((child, index) => ({ oldId: child.id, name: child.displayName, token: randomUUID(), removeOnly: index >= target - 1 }));
      let bootstrap;
      if (!children.length && target > 1) {
        bootstrap = { name: nextName(job.plan.master.displayName, await adapter.listInstances()), token: randomUUID() };
        if (job.sourceStateMode === 'runtime') bootstrap.token = operationToken({ groupId: settings.groupId, revisionId: job.sourceRevision }, 'child', Number(bootstrap.name.match(/(\d+)$/)[1]));
        // The bootstrap is created from the old application first, then updated below.
        steps.push({ name: bootstrap.name, token: randomUUID(), bootstrap: true });
      }
      const plannedChildren = steps.filter(step => !step.removeOnly).length;
      const names = [...await adapter.listInstances(), ...steps.map(step => ({ displayName: step.name }))];
      for (let n = plannedChildren; n < target - 1; n++) {
        const name = nextName(job.plan.master.displayName, names); names.push({ displayName: name });
        steps.push({ name, token: randomUUID() });
      }
      if (!job.masterVnicsCaptured) await snapshotMasterVnics();
      this.savePreflight(job, target, steps, bootstrap);
    } else if (!job.imageRollout && !job.masterVnicsCaptured && !job.originalDeleted) {
      // Older checkpoints can capture live VNIC settings while the source still exists.
      const source = await tagged(job.sourceMasterId);
      if (source && live(source)) {
        await snapshotMasterVnics();
        this.persist(job);
      }
    }
    if (job.imageRollout) await this.pauseForImageRollout(job, adapter);
    if (job.bootstrap && !job.bootstrap.done) {
      this.progress(job, 'bootstrap', 'Creating a healthy peer before master replacement', job.bootstrap.name);
      await childStep(job.bootstrap, job.sourceMasterId, false);
    }
    if (job.bootstrap?.done && !job.steps.find(step => step.bootstrap).oldId) {
      job.steps.find(step => step.bootstrap).oldId = job.bootstrap.newId; this.persist(job);
    }
    if (!job.originalDeleted) {
      this.progress(job, 'master', 'Draining and deleting old master; replicas continue serving', job.plan.master.displayName);
      await drain(job.sourceMasterId, { name: job.plan.master.displayName }, job.target > 1 || job.steps.some(step => step.oldId));
      await deleted(job.sourceMasterId, 'master');
      job.originalDeleted = true; this.persist(job);
    }
    if (!job.replacementId) {
      this.progress(job, 'master', 'Creating replacement master', job.plan.master.displayName);
      const matches = (await adapter.listInstances()).filter(instance => instance.freeformTags?.[GROUP_TAG] === settings.groupId && instance.freeformTags?.[OP_TAG] === job.plan.operation.t);
      if (matches.length > 1) conflict('Multiple master replacements share an operation token');
      if (matches.length) {
        this.owned(job, matches[0], ['master']);
        if (['DELETING', 'DELETED', 'FAILED'].includes(matches[0].lifecycleState)) conflict('Master replacement is unavailable; inspect it before resuming');
        job.replacementId = matches[0].id;
      } else job.replacementId = (await adapter.createChild(job.plan.details, job.plan.operation.t)).id;
      this.persist(job);
    }
    this.progress(job, 'health', 'Waiting for master backend health', job.plan.master.displayName);
    await healthy(job.replacementId, job.plan.details);
    job.completed = Math.max(job.completed, 1); this.persist(job);
    for (const step of job.steps) {
      if (step.done) continue;
      if (step.removeOnly) {
        await drain(step.oldId, step); this.progress(job, 'deleting', `Removing surplus replica ${step.name}`, step.name);
        await deleted(step.oldId, 'child'); step.done = true; job.completed++; this.persist(job);
      } else await childStep(step, job.replacementId);
    }
    this.progress(job, 'finishing', 'Verifying group health; controller resumes from resource state');
    if (!job.finalVerified) {
      const members = (await group()).filter(i => ['master', 'child'].includes(i.freeformTags[ROLE_TAG]));
      if (members.length !== job.target || await serving(null) !== job.target) conflict('Final group count or backend health does not match the update plan');
      job.finalVerified = true; this.persist(job);
    }
    if (!job.revisionSealed) {
      await adapter.sealRevision(job.balancerId, job.id);
      job.revisionSealed = true; this.persist(job);
    }
    if (!job.imageRollout || !job.imageRolloutGatewayDone) {
      await this.afterDeployment(job);
      if (job.imageRollout) { job.imageRolloutGatewayDone = true; this.persist(job); }
    }
    if (job.imageRollout) {
      const view = await inspectRolloutGroup(adapter, settings, job.balancerId);
      const expectedIds = new Set([job.replacementId, ...job.steps.map(step => step.newId)]);
      if (view.healthy !== job.target || view.members.length !== job.target || view.members.some(member => !expectedIds.has(member.id))) {
        conflict('Final image rollout membership or backend health does not match the update plan');
      }
      const images = await Promise.all(view.members.map(async member => imageContainer(await adapter.containers(await adapter.getInstance(member.id)), job.imageRollout.container).imageUrl));
      if (images.some(image => image !== job.imageRollout.imageUrl)) conflict('Final LB backends do not all use the requested image digest');
      job.imageRolloutReleaseRequested = true;
      this.persist(job);
      return this.finishImageRollout(job, adapter);
    }
    this.complete(job);
  }
}
module.exports = { RollingJobs };
