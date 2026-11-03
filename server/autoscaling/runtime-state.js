'use strict';
const { createHash } = require('node:crypto');
const { GROUP_TAG, ROLE_TAG, OP_TAG, REVISION_TAG } = require('./model');

// A process-local state store. No OCI metadata writes, leases or remote commands.
class RuntimeState {
  constructor(adapter, settings, clock = Date.now) {
    Object.assign(this, { adapter, settings, clock });
    this.runtime = null; this.barrierPassed = false;
  }
  noteError(code, retryAt) { this.lastError = { code: String(code).slice(0, 24), retryAt }; }
  clearError() { this.lastError = null; }
  async read() {
    const all = await this.adapter.listInstances();
    const members = all.filter(i => i.freeformTags?.[GROUP_TAG] === this.settings.groupId && !['DELETED', 'DELETING'].includes(i.lifecycleState));
    const masters = members.filter(i => i.freeformTags?.[ROLE_TAG] === 'master');
    if (masters.length !== 1) throw new Error('Exactly one master is required for this autoscaling group');
    const { instance, etag } = await this.adapter.getTaggedInstance(masters[0].id);
    if (!this.runtime) this.runtime = { groupId: this.settings.groupId, masterId: instance.id,
      desired: Math.max(this.settings.minReplicas, members.length), paused: false, disabled: false,
      lastScaleAt: this.clock(), status: 'STARTING', members: {}, events: [], signal: { windows: 0, samples: [] } };
    if (this.runtime.masterId !== instance.id) throw new Error('The controller master has been replaced');
    if (this.memberCount !== undefined && members.length < this.memberCount) {
      this.runtime.lastScaleAt = this.clock(); this.runtime.signal = { windows: 0, samples: [] };
    }
    this.memberCount = members.length;
    this.runtime.lastError = this.lastError || null;
    if (!this.runtime.pending) this.runtime.desired = Math.min(this.settings.maxReplicas, Math.max(this.settings.minReplicas, members.length));
    return { data: this.runtime, instance, etag, all };
  }
  async acquire() {
    const snapshot = await this.read();
    const barrier = this.settings.rolloutBarrier;
    if (barrier && !this.barrierPassed) {
      const sameGroup = snapshot.all.filter(i => i.freeformTags?.[GROUP_TAG] === this.settings.groupId);
      const live = sameGroup.filter(i => i.lifecycleState !== 'DELETED');
      const balancer = await this.adapter.findBalancer();
      if (!balancer || balancer.lifecycleState !== 'ACTIVE') return null;
      // A completed group revision is recorded once on the LB, never on the CI.
      // It remains discoverable after scale-down and controller/CI restarts.
      const floor = balancer.freeformTags?.[REVISION_TAG] === barrier.revision ? this.settings.minReplicas : barrier.count;
      if (live.length < floor || live.some(i => i.freeformTags?.[REVISION_TAG] !== barrier.revision || i.lifecycleState !== 'ACTIVE')) return null;
      for (const member of live) {
        const ip = await this.adapter.privateIp(await this.adapter.getInstance(member.id));
        if (!ip || await this.adapter.backendStatus(balancer.id, ip) !== 'OK') return null;
      }
      this.barrierPassed = true;
      snapshot.data.lastScaleAt = this.clock();
    }
    return snapshot;
  }
  async save(snapshot, { fence = false } = {}) {
    if (fence) {
      const { instance } = await this.adapter.getTaggedInstance(snapshot.instance.id);
      if (instance.freeformTags?.[GROUP_TAG] !== this.settings.groupId || instance.freeformTags?.[ROLE_TAG] !== 'master' || !['ACTIVE', 'UPDATING'].includes(instance.lifecycleState)) {
        const error = new Error('Master is no longer available'); error.statusCode = 412; throw error;
      }
    }
    return snapshot;
  }
}
// Stable across process restarts, unlike a fresh random retry token. Template
// changes with the same token are rejected by OCI rather than duplicated.
function operationToken(settings, kind, slot = '') {
  const hash = createHash('sha256').update(`${settings.groupId}:${settings.revisionId || ''}:${kind}:${slot}`).digest('hex');
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-5${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
}
module.exports = { RuntimeState, operationToken };
