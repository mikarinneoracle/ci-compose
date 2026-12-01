'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RollingJobs } = require('../server/autoscaling/rolling-jobs');
const { operationPlan } = require('../server/autoscaling/group-operations');
const { OciAdapter } = require('../server/autoscaling/oci');
const { GROUP_TAG, ROLE_TAG } = require('../server/autoscaling/model');
function fixture(t, { stopped = false, balancer = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-power-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const settings = { groupId: 'group', stateMode: 'runtime', compartmentId: 'compartment', region: 'eu-frankfurt-1',
    minReplicas: 2, maxReplicas: 4, startupTimeoutSeconds: 60, loadBalancer: { type: 'lb' } };
  const instances = new Map(['master','child-1','child-2'].map((id,n) => [id, { id, displayName: id, compartmentId: 'compartment',
    lifecycleState: stopped ? 'INACTIVE' : 'ACTIVE', ip: `10.0.0.${n+1}`, freeformTags: { [GROUP_TAG]: 'group', [ROLE_TAG]: n ? 'child' : 'master', ciComposeConfig: 'static' } }]));
  const lb = { id: 'lb', compartmentId: 'compartment', lifecycleState: 'ACTIVE', freeformTags: { [GROUP_TAG]: 'group' } };
  const drained = new Set(); const events = []; let lost = null; let health = true; let late = false; let now = 1000;
  const adapter = {
    async listInstances() { return structuredClone([...instances.values()]); },
    async getTaggedInstance(id) { return { instance: structuredClone(instances.get(id)) }; },
    async getInstance(id) { return structuredClone(instances.get(id)); },
    async privateIp(i) { return i.ip; },
    async findBalancer() { return balancer ? structuredClone(lb) : null; },
    async backendStatus(id, ip) { events.push(`health:${ip}`); return drained.has(ip) ? 'DRAINING' : health ? 'OK' : 'CRITICAL'; },
    async setGroupInstancePower(id, role, action) {
      const instance = instances.get(id); assert.equal(instance.freeformTags[ROLE_TAG], role);
      if (role === 'child') assert.equal(instances.get('master').lifecycleState, 'INACTIVE');
      if (id === 'master' && action === 'start') assert.ok([...instances.values()].filter(i => i.id !== 'master').every(i => i.lifecycleState === 'ACTIVE'));
      events.push(`${action}:${id}`); instance.lifecycleState = action === 'stop' ? 'INACTIVE' : 'ACTIVE';
      if (late && id === 'master' && action === 'stop') { late = false; instances.set('late', { ...structuredClone(instances.get('child-1')), id: 'late', displayName: 'late' }); }
      if (lost === `${action}:${id}`) { lost = null; throw new Error('Lost power response'); }
    }
  };
  for (const name of ['deleteGroupInstance','createChild','updateTags','register','deregister','deleteBalancer','sealRevision']) adapter[name] = async () => assert.fail(`Power operation must not call ${name}`);
  adapter.drainBackend = async (id, ip) => { events.push(`drain:${ip}`); drained.add(ip); };
  adapter.resumeBackend = async (id, ip) => { events.push(`resume:${ip}`); drained.delete(ip); };
  const context = { settings, adapter, master: structuredClone(instances.get('master')), configuration: { id: 'selected', revision: 1 } };
  const options = { directory, createContext: async () => ({ adapter }), clock: () => now, delay: async ms => { now += ms; }, schedule() {} };
  const jobs = new RollingJobs(options);
  return { drained, settings, instances, events, context, adapter, options, jobs, lb,
    lose: value => { lost = value; }, healthy: value => { health = value; }, late: () => { late = true; },
    async start(kind) { const plan = await operationPlan(context, kind); delete plan.restartMode; return jobs.startOperation(context, kind, plan); } };
}

test('Stop group stops controller first, captures late children, and preserves all IDs/tags and LB state', async t => {
  const f = fixture(t); const before = structuredClone([...f.instances]); const lb = structuredClone(f.lb); f.late();
  const job = await f.start('stop'); await f.jobs.run(job.id);
  const result = f.jobs.get(job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  assert.equal(f.events[0], 'stop:master'); assert.ok(f.instances.get('late'));
  assert.ok([...f.instances.values()].every(i => i.lifecycleState === 'INACTIVE'));
  assert.deepEqual([...f.instances.keys()].slice(0,3), before.map(([id]) => id));
  before.forEach(([id,i]) => assert.deepEqual(f.instances.get(id).freeformTags, i.freeformTags));
  assert.deepEqual(f.lb, lb); assert.equal(result.total, 4); assert.equal(result.completed, 4);
  assert.equal(f.events.some(e => e.startsWith('health:')), false);
});

test('Restart group cycles replicas one at a time, waits for health and starts controller last and restores stopped backend traffic', async t => {
  const f = fixture(t); const job = await f.start('restart'); await f.jobs.run(job.id);
  const result = f.jobs.get(job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  const actions = f.events.filter(e => !e.startsWith('health:'));
  assert.equal(actions[0], 'stop:master'); assert.equal(actions.at(-1), 'start:master');
  for (const id of ['child-1','child-2']) assert.equal(actions.indexOf(`start:${id}`), actions.indexOf(`stop:${id}`)+1);
  assert.ok(f.events.indexOf('health:10.0.0.3') < f.events.indexOf('start:master'));
  assert.ok([...f.instances.values()].every(i => i.lifecycleState === 'ACTIVE'));
  assert.equal(result.completed, 3); assert.match(result.message, /LB\/NLB retained/);
});

test('Restart starts an already stopped group even when no balancer exists', async t => {
  const f = fixture(t, { stopped: true, balancer: false }); const job = await f.start('restart'); await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id, 'selected').status, 'complete');
  assert.deepEqual(f.events, ['start:child-2','start:child-1','start:master']);
});

for (const lost of ['stop:master','stop:child-2','start:child-2','start:master']) test(`persisted Resume adopts accepted ${lost} after lost response without repeating the power cycle`, async t => {
  const f = fixture(t); f.lose(lost); const job = await f.start('restart'); await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id, 'selected').status, 'failed');
  const restored = new RollingJobs(f.options); restored.retry(job.id, 'selected'); await restored.run(job.id);
  const result = restored.get(job.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  for (const action of ['stop:master','start:master','stop:child-1','start:child-1','stop:child-2','start:child-2']) assert.equal(f.events.filter(e => e === action).length, 1, action);
});

test('backend health failure leaves controller stopped; Resume does not restart an already started child twice', async t => {
  const f = fixture(t); f.healthy(false); const job = await f.start('restart'); await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id, 'selected').status, 'failed'); assert.equal(f.instances.get('master').lifecycleState, 'INACTIVE');
  assert.equal(f.events.includes('start:master'), false);
  f.healthy(true); f.jobs.retry(job.id, 'selected'); await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id, 'selected').status, 'complete');
  assert.equal(f.events.filter(e => e === 'stop:child-2').length, 1);
});

test('power plans reject foreign and transitional members and an accepted job stops if ownership changes', async t => {
  const f = fixture(t); f.instances.get('child-1').compartmentId = 'foreign';
  await assert.rejects(f.start('stop'), /ownership/); assert.equal(f.events.length, 0);
  f.instances.get('child-1').compartmentId = 'compartment'; f.instances.get('child-1').lifecycleState = 'UPDATING';
  await assert.rejects(f.start('restart'), /stable/); assert.equal(f.events.length, 0);
  f.instances.get('child-1').lifecycleState = 'ACTIVE'; const job = await f.start('restart');
  f.instances.get('master').freeformTags[GROUP_TAG] = 'foreign'; await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id, 'selected').status, 'failed'); assert.equal(f.events.length, 0);
});

test('OCI group power adapter uses fresh ownership and ETag with SDK retries disabled', async () => {
  const requests = []; const settings = { region: 'eu-frankfurt-1', compartmentId: 'compartment', groupId: 'group', signal: { source: 'httpProbe' }, loadBalancer: { type: 'lb' } };
  const instance = { compartmentId: 'compartment', lifecycleState: 'ACTIVE', freeformTags: { [GROUP_TAG]: 'group', [ROLE_TAG]: 'master' } };
  const adapter = new OciAdapter({}, settings, { ci: { async getContainerInstance() { return { containerInstance: instance, etag: 'fresh' }; },
    async stopContainerInstance(r) { requests.push(['stop',r]); }, async startContainerInstance(r) { requests.push(['start',r]); } }, network: {}, balancer: {} });
  await adapter.setGroupInstancePower('master','master','stop'); instance.lifecycleState = 'INACTIVE';
  await adapter.setGroupInstancePower('master','master','start');
  assert.deepEqual(requests.map(([kind,r]) => [kind,r.containerInstanceId,r.ifMatch]), [['stop','master','fresh'],['start','master','fresh']]);
  assert.ok(requests.every(([,r]) => r.retryConfiguration));
  instance.freeformTags[GROUP_TAG] = 'foreign'; await assert.rejects(adapter.setGroupInstancePower('master','master','start'), /ownership/);
  assert.equal(requests.length, 2);
});

test('Stop drains owned LB backends and a subsequent Restart restores traffic before health checks', async t => {
  const f = fixture(t); const stopped = await f.start('stop'); await f.jobs.run(stopped.id);
  assert.equal(f.jobs.get(stopped.id, 'selected').status, 'complete'); assert.equal(f.drained.size, 3);
  const restarted = await f.start('restart'); await f.jobs.run(restarted.id);
  const result = f.jobs.get(restarted.id, 'selected'); assert.equal(result.status, 'complete', result.error);
  assert.equal(f.drained.size, 0); assert.ok(f.events.indexOf('resume:10.0.0.3') < f.events.lastIndexOf('start:master'));
});
