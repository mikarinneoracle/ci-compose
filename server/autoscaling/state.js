'use strict';
const { randomUUID } = require('node:crypto');
const { GROUP_TAG, ROLE_TAG, CONTROL_TAG, PENDING_TAG, ENDPOINT_TAG } = require('./model');

function parseTag(tags, key, fallback) {
  if (tags[key] === undefined) return fallback;
  try { return JSON.parse(tags[key]); }
  catch (_) { throw new Error(`Invalid ${key} tag; reconcile it before resuming autoscaling`); }
}
function tagValue(value) {
  const json = JSON.stringify(value);
  if ([...json].length > 256) throw new Error('Autoscaling metadata exceeds the OCI 256-character tag value limit');
  return json;
}

// OCI is the source of truth. Only bounded control metadata lives in master tags.
// Members, IPs and LB backends are queried from OCI; samples/events are process-local.
class TagState {
  constructor(adapter, settings, clock = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms))) {
    Object.assign(this, { adapter, settings, clock, sleep });
    this.runtime = { members: {}, events: [], signal: { windows: 0, samples: [] } };
    this.lastWriteAt = -Infinity;
  }
  noteError(code, retryAt) { this.lastError = { code: String(code).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24), retryAt }; }
  clearError() { this.lastError = null; }
  async read() {
    const instances = await this.adapter.listInstances();
    const masters = instances.filter(i => i.freeformTags?.[GROUP_TAG] === this.settings.groupId &&
      i.freeformTags?.[ROLE_TAG] === 'master' && !['DELETED', 'DELETING', 'FAILED'].includes(i.lifecycleState));
    if (masters.length !== 1) throw new Error('Exactly one master is required for this autoscaling group');
    const { instance, etag } = await this.adapter.getTaggedInstance(masters[0].id);
    if (!etag) throw new Error('Master ETag is required for conditional metadata updates');
    const control = parseTag(instance.freeformTags, CONTROL_TAG);
    if (control?.v !== 1 || !Number.isInteger(control.d) || control.d < 1 || typeof control.p !== 'boolean' || !Number.isFinite(control.c)) {
      throw new Error('Invalid autoscaling control metadata');
    }
    const pending = parseTag(instance.freeformTags, PENDING_TAG, null);
    if (pending && (!['ci', 'lb', 'disable', 'down'].includes(pending.k) || !/^[a-f0-9-]{36}$/.test(pending.t) || !Number.isFinite(pending.a))) {
      throw new Error('Invalid autoscaling operation metadata');
    }
    if (pending?.k === 'ci' && (!Number.isSafeInteger(pending.n) || pending.n < 1 ||
      pending.h !== undefined && !/^[a-f0-9]{64}$/.test(pending.h))) throw new Error('Invalid pending child number or template fingerprint');
    if (pending?.k === 'disable' && !['balancer', 'group'].includes(pending.m)) throw new Error('Invalid disable operation');
    if (pending?.k === 'down' && (typeof pending.i !== 'string' || !pending.i)) throw new Error('Invalid scale-down target');
    const data = Object.assign(this.runtime, {
      groupId: this.settings.groupId, masterId: instance.id, desired: control.d, paused: control.p, disabled: control.x === true,
      rollingUpdateToken: control.u,
      masterEndpoint: instance.freeformTags[ENDPOINT_TAG],
      lastScaleAt: control.c, lastLatencyMs: this.runtime.lastLatencyMs ?? control.a, status: control.s || 'STARTING',
      lastError: this.lastError === undefined ? (control.f || null) : this.lastError,
      pending: pending?.k === 'ci' ? { token: pending.t, startedAt: pending.a, number: pending.n, hash: pending.h } : undefined,
      lbOperation: pending?.k === 'lb' ? { token: pending.t, startedAt: pending.a } : undefined,
      disableOperation: pending?.k === 'disable' ? { token: pending.t, startedAt: pending.a, mode: pending.m, hash: pending.h } : undefined,
      scaleDownOperation: pending?.k === 'down' ? { token: pending.t, startedAt: pending.a, instanceId: pending.i } : undefined
    });
    return { data, instance, etag };
  }
  async acquire() {
    const snapshot = await this.read();
    if (snapshot.data.disabled || snapshot.data.scaleDownOperation || snapshot.data.rollingUpdateToken) return null;
    // One controller per group. Operators coordinate overlapping manual actions.
    // A routine tick only reads; there is no heartbeat, owner token or expiring lease.
    return snapshot;
  }
  async settled(snapshot, writtenTags) {
    let stableEtag;
    for (let attempt = 0; attempt < 16; attempt++) {
      const current = await this.adapter.getTaggedInstance(snapshot.instance.id);
      const seen = current.instance.freeformTags || {};
      const expected = writtenTags || snapshot.instance.freeformTags;
      if (writtenTags) {
        const revision = parseTag(seen, CONTROL_TAG, {}).r;
        const previous = parseTag(snapshot.instance.freeformTags, CONTROL_TAG, {}).r;
        if (revision !== previous && revision !== parseTag(writtenTags, CONTROL_TAG).r) {
          const error = new Error('Autoscaling metadata changed concurrently'); error.statusCode = 412; throw error;
        }
      } else if (current.etag !== snapshot.etag) {
        // Re-evaluate the entire reconciliation; never rebase a stale decision onto a new ETag.
        const error = new Error('Autoscaling metadata changed concurrently'); error.statusCode = 412; throw error;
      }
      const visible = [CONTROL_TAG, PENDING_TAG, ENDPOINT_TAG].every(key => seen[key] === expected[key]);
      if (visible && current.instance.lifecycleState === 'ACTIVE' && current.etag && current.etag === stableEtag) return current;
      stableEtag = visible && current.instance.lifecycleState === 'ACTIVE' ? current.etag : undefined;
      await this.sleep(Math.min(2000 * (attempt + 1), 5000));
    }
    const error = new Error('Waiting for master metadata update to finish'); error.code = 'METADATA_PENDING'; throw error;
  }
  async save(snapshot, { fence = false } = {}) {
    const data = snapshot.data;
    const previous = parseTag(snapshot.instance.freeformTags, CONTROL_TAG);
    const control = { v: 1, d: data.desired, p: Boolean(data.paused), c: data.lastScaleAt || 0, ...(data.disabled ? { x: true } : {}),
      s: data.status || 'STARTING', ...(Number.isFinite(data.lastLatencyMs) ? { a: Math.round(data.lastLatencyMs) } : {}) };
    if (data.lastError) control.f = data.lastError;
    if (data.rollingUpdateToken) control.u = data.rollingUpdateToken;
    const pending = data.scaleDownOperation ? { k: 'down', t: data.scaleDownOperation.token, a: data.scaleDownOperation.startedAt, i: data.scaleDownOperation.instanceId }
      : data.pending ? { k: 'ci', t: data.pending.token, a: data.pending.startedAt, n: data.pending.number,
      ...(data.pending.hash ? { h: data.pending.hash } : {}) }
      : data.lbOperation ? { k: 'lb', t: data.lbOperation.token, a: data.lbOperation.startedAt }
      : data.disableOperation ? { k: 'disable', t: data.disableOperation.token, a: data.disableOperation.startedAt, m: data.disableOperation.mode,
        ...(data.disableOperation.hash ? { h: data.disableOperation.hash } : {}) } : null;
    const tags = { ...snapshot.instance.freeformTags, [CONTROL_TAG]: tagValue(control) };
    if (data.masterEndpoint) tags[ENDPOINT_TAG] = data.masterEndpoint;
    if (pending) tags[PENDING_TAG] = tagValue(pending); else delete tags[PENDING_TAG];
    if (Object.keys(tags).length > 10) throw new Error('Autoscaling metadata exceeds OCI tag count limit');
    // Measurements stay process-local. Include the latest value only when a real
    // state transition already requires a write. Remove legacy lease fields once.
    const unchanged = previous.u === control.u && previous.x === control.x && previous.d === control.d && previous.p === control.p && previous.c === control.c && previous.s === control.s &&
      previous.o === undefined && previous.e === undefined &&
      JSON.stringify(previous.f || null) === JSON.stringify(control.f || null) &&
      snapshot.instance.freeformTags[PENDING_TAG] === tags[PENDING_TAG] && snapshot.instance.freeformTags[ENDPOINT_TAG] === tags[ENDPOINT_TAG];
    if (unchanged) {
      if (!fence) return snapshot;
      const current = await this.settled(snapshot);
      return { ...snapshot, ...current };
    }
    // Space writes even when several distinct state transitions occur in one reconciliation.
    const delay = 10000 - (this.clock() - this.lastWriteAt);
    if (delay > 0) await this.sleep(delay);
    const ready = await this.settled(snapshot);
    control.r = randomUUID().slice(0, 8);
    tags[CONTROL_TAG] = tagValue(control);
    this.lastWriteAt = this.clock();
    await this.adapter.updateTags(snapshot.instance.id, tags, ready.etag);
    const current = await this.settled(snapshot, tags);
    return { data, ...current };
  }
}
module.exports = { TagState, parseTag, tagValue };
