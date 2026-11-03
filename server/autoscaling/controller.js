'use strict';
const { randomUUID, createHash } = require('node:crypto');
const { GROUP_TAG, ROLE_TAG, OP_TAG, ENDPOINT_TAG, childFromMaster, nextName } = require('./model');
const { operationToken } = require('./runtime-state');
const { MAINTENANCE_TAG, parseMaintenance } = require('./maintenance');

class Controller {
  constructor({ settings, adapter, store, clock = () => Date.now(), logger = console, random = Math.random }) {
    Object.assign(this, { settings, adapter, store, clock, logger, random });
    this.running = false;
    this.retryAt = 0; this.failures = 0;
  }
  record(state, now, type, detail) {
    state.events.push({ at: now, type, detail });
    state.events = state.events.slice(-100);
    this.logger.info?.(JSON.stringify({ groupId: state.groupId, at: now, type, detail }));
  }
  async tick() {
    if (this.running || this.clock() < this.retryAt) return;
    this.running = true;
    try { await this.reconcile(); this.failures = 0; this.retryAt = 0; this.store.clearError?.(); }
    catch (error) {
      const code = error.statusCode || error.code || 'error';
      const delay = Math.round(Math.min(300000, (code === 429 ? 30000 : 10000) * 2 ** Math.min(this.failures++, 5)) * (1 + this.random() * 0.2));
      this.retryAt = this.clock() + delay;
      this.store.noteError?.(code, this.retryAt);
      this.logger.error({ type: 'RECONCILE_ERROR', code, retryAt: new Date(this.retryAt).toISOString(), retryInMs: delay,
        message: code === 412 ? 'Master metadata changed; waiting before reading fresh state' : code === 429 ? 'OCI rate limit; backing off before retrying' : 'Autoscaler reconciliation failed; backing off before retrying' });
    }
    finally { this.running = false; }
  }
  async reconcile() {
    let snapshot = await this.store.acquire();
    if (!snapshot) return;
    const state = snapshot.data;
    const save = async (fence = false) => { snapshot = await this.store.save(snapshot, { fence }); };
    const now = this.clock();
    const { settings: config, adapter } = this;
    if (state.disabled) return;
    // Pausing is persisted remotely; no new OCI operations occur while paused.
    if (state.paused) { state.status = 'PAUSED'; await save(); return; }
    const all = await adapter.listInstances();
    const group = all.filter(i => i.freeformTags?.[GROUP_TAG] === config.groupId && i.lifecycleState !== 'DELETED');
    const masters = group.filter(i => i.freeformTags?.[ROLE_TAG] === 'master');
    if (masters.length !== 1 || (state.masterId && state.masterId !== masters[0].id)) {
      state.status = 'MASTER_UNAVAILABLE'; await save(); return;
    }
    const masterSummary = masters[0];
    state.masterId = masterSummary.id;
    if (!['ACTIVE', 'UPDATING'].includes(masterSummary.lifecycleState)) { state.status = 'MASTER_STARTING'; await save(); return; }
    const members = group.filter(i => i.freeformTags?.[ROLE_TAG] === 'master' || i.freeformTags?.[ROLE_TAG] === 'child');
    // Count failed/inactive/deleting replicas too. They consume budget until an operator removes them.
    state.total = members.length;
    state.desired = Math.min(config.maxReplicas, Math.max(config.minReplicas, state.desired || config.minReplicas));
    if (!state.loadBalancerId) {
      if (config.loadBalancer.id) state.loadBalancerId = config.loadBalancer.id;
      else {
        const found = await adapter.findBalancer();
        if (found) { state.loadBalancerId = found.id; delete state.lbOperation; }
        else {
          if (!state.lbOperation) {
            state.lbOperation = { token: config.stateMode === 'runtime' ? operationToken(config, 'lb') : randomUUID(), startedAt: now };
          }
          if (now - state.lbOperation.startedAt > config.startupTimeoutSeconds * 1000) {
            state.status = 'LB_CREATE_BLOCKED'; await save(); return;
          }
          state.status = config.stateMode === 'runtime' ? 'REQUESTING_LB' : 'WAITING_FOR_METADATA';
          await save(true); // Persist the retry token before the request, including ambiguous failures.
          this.record(state, this.clock(), 'LB_CREATE', 'Requesting creation of the group load balancer');
          state.loadBalancerId = await adapter.createBalancer(state.lbOperation.token) || null;
          state.status = 'LB_STARTING'; await save(); return;
        }
      }
    }
    let balancer;
    try { balancer = await adapter.getBalancer(state.loadBalancerId); }
    catch (error) {
      if (!config.loadBalancer.create || error.statusCode !== 404) throw error;
      delete state.loadBalancerId;
      state.status = 'LB_DISCOVERY'; await save(); return;
    }
    if (balancer.compartmentId !== config.compartmentId) throw new Error('Load balancer is outside the selected compartment');
    if (config.stateMode === 'runtime' && balancer.freeformTags?.[MAINTENANCE_TAG]) {
      if (balancer.freeformTags?.[GROUP_TAG] !== config.groupId) throw new Error('Maintenance balancer ownership changed');
      const maintenance = parseMaintenance(balancer.freeformTags[MAINTENANCE_TAG]);
      if (!maintenance) throw new Error('Invalid load balancer maintenance marker');
      if (maintenance.phase === 'requested') await adapter.maintenance(state.loadBalancerId, maintenance.jobId, 'ack');
      if (state.status !== 'MAINTENANCE') this.record(state, now, 'MAINTENANCE_PAUSED', 'Automatic scaling paused for rolling restart');
      state.status = 'MAINTENANCE'; state.signal = { windows: 0, samples: [] }; await save(); return;
    }
    if (state.status === 'MAINTENANCE') {
      this.record(state, now, 'MAINTENANCE_RESUMED', 'Rolling restart finished; automatic scaling resumes after cooldown');
      state.lastScaleAt = now; state.signal = { windows: 0, samples: [] };
    }
    delete state.lbOperation;
    state.loadBalancerAddress = (balancer.ipAddresses || []).map(ip => ip.ipAddress).filter(Boolean).join(', ');
    if (balancer.lifecycleState !== 'ACTIVE') { state.status = 'LB_STARTING'; await save(); return; }
    if (config.stateMode === 'runtime' && balancer.backendSets?.[config.loadBalancer.backendSetName]) {
      const ip = await adapter.privateIp(await adapter.getInstance(masterSummary.id));
      if (ip && await adapter.backendStatus(state.loadBalancerId, ip) === 'DRAINING') {
        state.status = 'DRAINING_FOR_UPDATE'; return;
      }
    }
    if (config.loadBalancer.create) {
      await save(true);
      if (!await adapter.reconcileBalancer(balancer)) { state.status = 'LB_UPDATING'; await save(); return; }
    }
    adapter.validateBalancer(balancer);
    // Remove only endpoints proven to belong to deleted members of this group.
    const liveEndpoints = new Set(config.stateMode === 'runtime'
      ? (await Promise.all(members.filter(i => ['ACTIVE','UPDATING'].includes(i.lifecycleState)).map(async member => adapter.privateIp(await adapter.getInstance(member.id))))).filter(Boolean)
      : members.map(i => i.freeformTags?.[ENDPOINT_TAG]).filter(Boolean));
    for (const deleted of all.filter(i => i.freeformTags?.[GROUP_TAG] === config.groupId && i.lifecycleState === 'DELETED')) {
      const ip = deleted.freeformTags[ENDPOINT_TAG] || state.members[deleted.id]?.ip;
      if (ip && !liveEndpoints.has(ip)) { await save(true); await adapter.deregister(state.loadBalancerId, ip); }
    }
    // Do not modify the configuration or unrelated backends of an existing backend set.
    const ready = [];
    const currentIds = new Set(members.map(member => member.id));
    for (const id of Object.keys(state.members)) if (!currentIds.has(id)) delete state.members[id];
    for (const summary of members) {
      const record = state.members[summary.id] ||= { discoveredAt: now };
      record.name = summary.displayName;
      record.lifecycleState = summary.lifecycleState;
      if (!['ACTIVE', 'UPDATING'].includes(summary.lifecycleState)) { record.status = summary.lifecycleState; continue; }
      const instance = await adapter.getInstance(summary.id);
      const ip = await adapter.privateIp(instance);
      if (!ip) { record.status = 'WAITING_FOR_IP'; continue; }
      record.ip = ip;
      const health = await adapter.probe(ip, config.health.path, true);
      if (!health.ok) { record.status = 'NOT_READY'; continue; }
      // Recheck the snapshot before a mutation; unchanged metadata is never rewritten.
      if (summary.id === state.masterId) state.masterEndpoint = ip;
      await save(true);
      if (config.stateMode !== 'runtime' && summary.id !== state.masterId && !await adapter.claimEndpoint(summary.id, ip)) { record.status = 'WAITING_FOR_METADATA'; continue; }
      const healthy = await adapter.register(state.loadBalancerId, ip);
      record.status = healthy ? 'SERVING' : 'WAITING_FOR_LB_HEALTH';
      if (healthy) ready.push(record);
    }
    state.ready = ready.length;
    if (state.pending) {
      const child = members.find(i => i.freeformTags?.[OP_TAG] === state.pending.token);
      if (child) {
        state.pending.instanceId = child.id;
        if (state.members[child.id]?.status === 'SERVING') {
          state.lastScaleAt = now;
          this.record(state, now, 'SCALE_COMPLETE', child.displayName);
          delete state.pending;
          state.signal = { windows: 0, samples: [] };
        } else if (now - state.pending.startedAt > config.startupTimeoutSeconds * 1000) {
          state.status = 'REPLICA_STARTUP_BLOCKED';
          this.record(state, now, 'STARTUP_TIMEOUT', child.id);
          state.pending.blocked = true;
        }
        if (state.pending) { state.status = state.pending.blocked ? 'REPLICA_STARTUP_BLOCKED' : 'REPLICA_STARTING'; await save(); return; }
      } else {
        // A missing result may be a timed-out create: retry the identical payload and token, never mint a new operation.
        if (now - state.pending.startedAt > config.startupTimeoutSeconds * 1000) {
          state.status = 'CREATE_RESULT_UNKNOWN'; await save(); return;
        }
        await this.createPending(snapshot, save, masterSummary);
        return;
      }
    }
    if (state.total >= config.maxReplicas) { state.status = 'AT_MAXIMUM'; state.signal = { windows: 0, samples: [] }; await save(); return; }
    if (state.total < state.desired) {
      await this.beginCreate(snapshot, save, masterSummary, all); return;
    }
    if (!config.scaleOutEnabled) { state.status = 'LOAD_BALANCING_ONLY'; await save(); return; }
    if (!ready.length || now - state.lastScaleAt < config.cooldownSeconds * 1000) {
      state.status = !ready.length ? 'NO_HEALTHY_BACKENDS' : 'COOLDOWN';
      state.signal = { windows: 0, samples: [] }; await save(); return;
    }
    // One unready member is treated as a fault requiring investigation, not an endless scale trigger.
    if (ready.length !== members.length) { state.status = 'UNHEALTHY_MEMBERS'; state.signal = { windows: 0, samples: [] }; await save(); return; }
    const breached = await this.sample(state, ready, now);
    if (breached) {
      state.desired = Math.min(config.maxReplicas, state.total + 1);
      this.record(state, now, 'SCALE_REQUESTED', `Mean response ${Math.round(state.lastLatencyMs)} ms`);
      await this.beginCreate(snapshot, save, masterSummary, all);
    } else { state.status = 'MONITORING'; await save(); }
  }
  async sample(state, ready, now) {
    const { settings: config, adapter } = this;
    const signal = state.signal;
    if (config.signal.source === 'lbMetrics') {
      const metric = await adapter.metrics(state.loadBalancerId, now);
      if (!metric || now - metric.id > 120000) { signal.windows = 0; return false; }
      if (signal.lastMetricId && metric.id <= signal.lastMetricId) return false;
      if (signal.lastMetricId && metric.id - signal.lastMetricId > 90000) signal.windows = 0;
      signal.lastMetricId = metric.id;
      state.lastLatencyMs = metric.ms;
      signal.windows = metric.requests >= config.signal.minRequests && metric.ms > config.signal.thresholdMs ? signal.windows + 1 : 0;
    } else {
      const results = await Promise.all(ready.map(member => adapter.probe(member.ip, config.signal.path)));
      if (results.some(result => !result.ok)) { signal.windows = 0; signal.samples = []; signal.windowStart = now; return false; }
      if (!signal.windowStart) signal.windowStart = now;
      // Discard stale partial windows after a controller outage; do not infer sustained overload from two distant samples.
      if (now - (signal.lastSampleAt || now) > 30000) { signal.samples = []; signal.windows = 0; signal.windowStart = now; }
      signal.lastSampleAt = now;
      signal.samples.push(...results.map(result => result.ms));
      if (now - signal.windowStart < config.signal.windowSeconds * 1000) return false;
      const elapsed = now - signal.windowStart;
      const minimumSamples = Math.max(3, Math.floor(config.signal.windowSeconds / 20)) * ready.length;
      state.lastLatencyMs = signal.samples.reduce((a, b) => a + b, 0) / signal.samples.length;
      signal.windows = elapsed <= config.signal.windowSeconds * 1500 && signal.samples.length >= minimumSamples && state.lastLatencyMs > config.signal.thresholdMs ? signal.windows + 1 : 0;
      signal.samples = []; signal.windowStart = now;
    }
    return signal.windows >= config.signal.consecutiveWindows;
  }
  async beginCreate(snapshot, save, master, all) {
    const state = snapshot.data;
    const name = nextName(master.displayName, all);
    const number = Number(name.match(/(\d+)$/)[1]);
    state.pending = { token: this.settings.stateMode === 'runtime' ? operationToken(this.settings, 'child', number) : randomUUID(), number, startedAt: this.clock() };
    state.signal = { windows: 0, samples: [] };
    state.status = 'CREATING_REPLICA';
    await save();
    await this.createPending(snapshot, save, master);
  }
  async createPending(snapshot, save, masterSummary) {
    const state = snapshot.data;
    const template = this.settings.stateMode === 'runtime' && this.adapter.replacementTemplate ? await this.adapter.replacementTemplate(masterSummary) : null;
    const master = template?.master || await this.adapter.getInstance(masterSummary.id);
    const containers = template?.containers || await this.adapter.containers(master);
    const name = `${master.displayName} auto-scaled ${state.pending.number}`;
    const details = childFromMaster(master, containers, state.pending.token, name);
    const hash = createHash('sha256').update(JSON.stringify(details)).digest('hex');
    if (state.pending.hash && state.pending.hash !== hash) throw new Error('Master template changed during a pending create; manual reconciliation required');
    state.pending.hash = hash;
    await save(true);
    const child = await this.adapter.createChild(details, state.pending.token);
    state.pending.instanceId = child.id;
    state.status = 'REPLICA_STARTING';
    this.record(state, this.clock(), 'CHILD_CREATED', child.id);
    await save();
  }
}
module.exports = { Controller };
