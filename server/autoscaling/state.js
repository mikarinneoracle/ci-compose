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
  constructor(adapter, settings, owner = randomUUID(), clock = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms))) {
    Object.assign(this, { adapter, settings, owner, clock, sleep });
    this.runtime = { members: {}, events: [], signal: { windows: 0, samples: [] } };
  }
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
    if (pending && (!['ci', 'lb'].includes(pending.k) || !/^[a-f0-9-]{36}$/.test(pending.t) || !Number.isFinite(pending.a))) {
      throw new Error('Invalid autoscaling operation metadata');
    }
    if (pending?.k === 'ci' && (!Number.isSafeInteger(pending.n) || pending.n < 1 ||
      pending.h !== undefined && !/^[a-f0-9]{64}$/.test(pending.h))) throw new Error('Invalid pending child number or template fingerprint');
    const data = Object.assign(this.runtime, {
      groupId: this.settings.groupId, masterId: instance.id, desired: control.d, paused: control.p,
      masterEndpoint: instance.freeformTags[ENDPOINT_TAG],
      lastScaleAt: control.c, lastLatencyMs: control.a, status: control.s || 'STARTING',
      lease: control.o ? { owner: control.o, expiresAt: control.e } : null,
      pending: pending?.k === 'ci' ? { token: pending.t, startedAt: pending.a, number: pending.n, hash: pending.h } : undefined,
      lbOperation: pending?.k === 'lb' ? { token: pending.t, startedAt: pending.a } : undefined
    });
    return { data, instance, etag };
  }
  async acquire() {
    const snapshot = await this.read();
    const lease = snapshot.data.lease;
    if (lease && lease.owner !== this.owner && lease.expiresAt > this.clock()) return null;
    try { return await this.save(snapshot, { fence: true }); }
    catch (error) { if ([409, 412].includes(error.statusCode)) return null; throw error; }
  }
  async save(snapshot, { fence = false, renewLease = true } = {}) {
    const data = snapshot.data;
    const previous = parseTag(snapshot.instance.freeformTags, CONTROL_TAG);
    const lease = renewLease ? { owner: this.owner, expiresAt: this.clock() + 120000 } : data.lease;
    const control = { v: 1, d: data.desired, p: Boolean(data.paused), c: data.lastScaleAt || 0,
      ...(lease ? { o: lease.owner, e: lease.expiresAt } : {}), s: data.status || 'STARTING', ...(Number.isFinite(data.lastLatencyMs) ? { a: Math.round(data.lastLatencyMs) } : {}) };
    const pending = data.pending ? { k: 'ci', t: data.pending.token, a: data.pending.startedAt, n: data.pending.number,
      ...(data.pending.hash ? { h: data.pending.hash } : {}) }
      : data.lbOperation ? { k: 'lb', t: data.lbOperation.token, a: data.lbOperation.startedAt } : null;
    const tags = { ...snapshot.instance.freeformTags, [CONTROL_TAG]: tagValue(control) };
    if (data.masterEndpoint) tags[ENDPOINT_TAG] = data.masterEndpoint;
    if (pending) tags[PENDING_TAG] = tagValue(pending); else delete tags[PENDING_TAG];
    if (Object.keys(tags).length > 10) throw new Error('Autoscaling metadata exceeds OCI tag count limit');
    // Avoid a tag update every ten seconds when only the local measurement window changes.
    const unchanged = previous.d === control.d && previous.p === control.p && previous.c === control.c && previous.s === control.s && previous.a === control.a &&
      previous.o === control.o && previous.e > this.clock() + 60000 &&
      snapshot.instance.freeformTags[PENDING_TAG] === tags[PENDING_TAG] && snapshot.instance.freeformTags[ENDPOINT_TAG] === tags[ENDPOINT_TAG];
    if (!fence && unchanged) return snapshot;
    control.r = randomUUID().slice(0, 8);
    tags[CONTROL_TAG] = tagValue(control);
    await this.adapter.updateTags(snapshot.instance.id, tags, snapshot.etag);
    // CI metadata updates can be asynchronous. Do not act until our exact fenced revision is visible.
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = await this.adapter.getTaggedInstance(snapshot.instance.id);
      if (current.instance.freeformTags?.[CONTROL_TAG] === tags[CONTROL_TAG]) {
        data.lease = lease;
        return { data, ...current };
      }
      // Another writer won after our update. Refuse to overwrite or act using stale metadata.
      const seen = parseTag(current.instance.freeformTags || {}, CONTROL_TAG, {});
      if (seen.r !== previous.r && seen.r !== control.r) {
        const error = new Error('Autoscaling metadata changed concurrently'); error.statusCode = 412; throw error;
      }
      await this.sleep(1000);
    }
    throw new Error('Master metadata update is not yet visible; reconcile on the next tick');
  }
}
module.exports = { TagState, parseTag, tagValue };
