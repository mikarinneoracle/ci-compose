'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TagState } = require('../server/autoscaling/state');
const { Controller } = require('../server/autoscaling/controller');
const { OciAdapter } = require('../server/autoscaling/oci');
const { GROUP_TAG, ROLE_TAG, CONTROL_TAG, PENDING_TAG } = require('../server/autoscaling/model');

function fixture() {
  let time = 1000000; let etag = 1; let updatingUntil = 0; let completionPending = false;
  const writes = []; const waits = [];
  const instance = { id: 'master', lifecycleState: 'ACTIVE', freeformTags: {
    [GROUP_TAG]: 'group', [ROLE_TAG]: 'master', architecture: 'ARM64',
    [CONTROL_TAG]: JSON.stringify({ v: 1, d: 1, p: false, c: 0, s: 'STARTING' })
  } };
  const adapter = {
    listInstances: async () => [structuredClone(instance)],
    async getTaggedInstance() {
      if (completionPending && time >= updatingUntil) { etag++; completionPending = false; }
      return { instance: { ...structuredClone(instance), lifecycleState: time < updatingUntil ? 'UPDATING' : 'ACTIVE' }, etag: String(etag) };
    },
    async updateTags(id, tags, match) {
      assert.equal(time >= updatingUntil, true, 'no write during an asynchronous update');
      assert.equal(match, String(etag), 'fresh ETag');
      writes.push({ time, tags: structuredClone(tags) });
      instance.freeformTags = structuredClone(tags); etag++; updatingUntil = time + 6000; completionPending = true;
    }
  };
  const clock = () => time;
  const store = new TagState(adapter, { groupId: 'group' }, clock, async ms => { waits.push(ms); time += ms; });
  return { adapter, instance, store, clock, writes, waits, changeEtag: () => etag++, advance: ms => { time += ms; } };
}

test('tag visibility alone is insufficient: wait for ACTIVE and a stable final ETag', async () => {
  const f = fixture(); const initial = await f.store.acquire();
  initial.data.status = 'LB_STARTING';
  const snapshot = await f.store.save(initial);
  assert.equal(snapshot.instance.lifecycleState, 'ACTIVE');
  assert.equal(snapshot.etag, '3');
  assert.ok(f.clock() >= f.writes[0].time + 6000);
});

test('unchanged fences do not write tags; changed states respect write spacing', async () => {
  const f = fixture(); let snapshot = await f.store.acquire();
  snapshot.data.status = 'LB_STARTING'; snapshot = await f.store.save(snapshot);
  for (let n = 0; n < 3; n++) snapshot = await f.store.save(snapshot, { fence: true });
  assert.equal(f.writes.length, 1);
  snapshot.data.status = 'WAITING_FOR_METADATA';
  snapshot = await f.store.save(snapshot, { fence: true });
  snapshot.data.status = 'LB_STARTING';
  await f.store.save(snapshot);
  assert.equal(f.writes.length, 3);
  assert.ok(f.writes[1].time - f.writes[0].time >= 10000);
  assert.ok(f.writes[2].time - f.writes[1].time >= 10000);
});

test('stale snapshot aborts with 412 before any metadata write', async () => {
  const f = fixture(); const snapshot = await f.store.read(); f.changeEtag();
  await assert.rejects(f.store.save(snapshot, { fence: true }), error => error.statusCode === 412);
  assert.equal(f.writes.length, 0);
});

test('409 and 429 conditional writes are not blindly retried by the SDK', async () => {
  for (const code of [409, 429, 412]) {
    let request; let calls = 0;
    const adapter = Object.create(OciAdapter.prototype);
    adapter.ci = { updateContainerInstance: async input => { request = input; calls++; throw Object.assign(new Error('simulated'), { statusCode: code }); } };
    await assert.rejects(adapter.updateTags('master', {}, 'etag'), error => error.statusCode === code);
    assert.equal(calls, 1);
    // Verify retry behavior even when the standalone controller has its own SDK install.
    assert.equal(request.retryConfiguration.terminationStrategy.shouldTerminate({ attemptCount: 0 }), true);
    assert.equal(request.retryConfiguration.backupBinaryBody, false);
  }
});

test('429 and 412 back off with jitter, skip early ticks and restart reconciliation with fresh state', async () => {
  for (const code of [429, 412]) {
    let time = 1000000; let calls = 0; let noted; const logs = [];
    const controller = new Controller({ store: { noteError: (...args) => { noted = args; }, clearError() {} }, clock: () => time, random: () => 0.5, logger: { error: log => logs.push(log) } });
    controller.reconcile = async () => { calls++; if (calls <= 2) throw Object.assign(new Error('simulated'), { statusCode: code }); };
    await controller.tick(); const firstDelay = controller.retryAt - time;
    assert.equal(firstDelay, code === 429 ? 33000 : 11000);
    await controller.tick(); assert.equal(calls, 1);
    time = controller.retryAt; await controller.tick(); assert.equal(calls, 2);
    assert.equal(controller.retryAt - time, firstDelay * 2);
    assert.equal(noted[0], code); assert.equal(logs[0].code, code);
    time = controller.retryAt; await controller.tick(); assert.equal(calls, 3);
    assert.equal(controller.retryAt, 0); assert.equal(controller.failures, 0);
  }
});

test('LB intent survives restarts with the same token and LB_CREATE is logged only after metadata is durable', async () => {
  const f = fixture(); const token = '12345678-1234-1234-1234-123456789012';
  f.instance.freeformTags[PENDING_TAG] = JSON.stringify({ k: 'lb', t: token, a: f.clock() });
  const events = []; const tokens = [];
  const controller = new Controller({ settings: { groupId: 'group', minReplicas: 1, maxReplicas: 1, startupTimeoutSeconds: 600, loadBalancer: {} }, store: f.store, adapter: {
    ...f.adapter,
    findBalancer: async () => null,
    createBalancer: async value => { events.push('create'); tokens.push(value); throw new Error('ambiguous timeout'); }
  }, clock: f.clock, logger: { info: () => events.push('log') } });
  await assert.rejects(controller.reconcile(), /ambiguous timeout/);
  assert.deepEqual(tokens, [token]); assert.deepEqual(events, ['log', 'create']);
  const saved = JSON.parse(f.instance.freeformTags[PENDING_TAG]); assert.equal(saved.t, token);
  const resumed = await f.store.read(); assert.equal(resumed.data.lbOperation.token, token);
  // A conflicting writer stops us before either logging or requesting LB creation.
  f.adapter.findBalancer = async () => { f.changeEtag(); return null; };
  controller.adapter.findBalancer = f.adapter.findBalancer; events.length = 0;
  await assert.rejects(controller.reconcile(), error => error.statusCode === 412);
  assert.deepEqual(events, []);
});

test('last error is bounded, persisted on the next successful write and cleared after recovery', async () => {
  const f = fixture(); f.store.noteError(429, f.clock() + 30000);
  await f.store.save(await f.store.acquire());
  const control = JSON.parse(f.instance.freeformTags[CONTROL_TAG]); assert.equal(control.f.code, '429');
  assert.ok([...f.instance.freeformTags[CONTROL_TAG]].length <= 256);
  f.store.clearError(); await f.store.save(await f.store.acquire());
  assert.equal(JSON.parse(f.instance.freeformTags[CONTROL_TAG]).f, undefined);
});

test('routine reads and changing latency samples cause zero tag writes over 24 hours', async () => {
  const f = fixture();
  for (let hour = 0; hour < 24; hour++) {
    const snapshot = await f.store.acquire();
    snapshot.data.lastLatencyMs = 100 + hour;
    await f.store.save(snapshot, { fence: true });
    f.advance(3600000);
  }
  assert.equal(f.writes.length, 0);
});

test('legacy owner and expiry never block a restart and are removed in one migration write', async () => {
  const f = fixture();
  const control = JSON.parse(f.instance.freeformTags[CONTROL_TAG]);
  f.instance.freeformTags[CONTROL_TAG] = JSON.stringify({ ...control, o: 'old-controller', e: f.clock() + 99999999 });
  const snapshot = await f.store.acquire(); assert.ok(snapshot);
  assert.equal(f.writes.length, 0);
  await f.store.save(snapshot);
  const migrated = JSON.parse(f.instance.freeformTags[CONTROL_TAG]);
  assert.equal(migrated.o, undefined); assert.equal(migrated.e, undefined);
  f.advance(86400000); await f.store.save(await f.store.acquire());
  assert.equal(f.writes.length, 1);
});
