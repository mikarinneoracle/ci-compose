'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RollingJobs } = require('../server/autoscaling/rolling-jobs');
const { operationPlan } = require('../server/autoscaling/group-operations');
const { prepareMaster, standaloneFromMaster, GROUP_TAG, ROLE_TAG, REVISION_TAG, OP_TAG } = require('../server/autoscaling/model');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-group-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const revision = '11111111-1111-4111-a111-111111111111';
  const master = { ...prepareMaster({ displayName: 'PHP 2', compartmentId: 'compartment', containers: [{ displayName: 'php', imageUrl: 'php:1', environmentVariables: { PRIVATE: 'do-not-leak' } }],
    freeformTags: { php: '8080' }, vnics: [{ subnetId: 'private' }], shape: 'CI.Standard.E4.Flex', shapeConfig: { ocpus: 1, memoryInGBs: 4 } }, {
    enabled: true, scaleOutEnabled: true, minReplicas: 2, maxReplicas: 5, region: 'eu-frankfurt-1', startupTimeoutSeconds: 60, rollingUpdate: { drainSeconds: 5 },
    loadBalancer: { type: 'lb', backendPort: 8080, create: { displayName: 'PHP LB', subnetIds: ['public'] } }
  }, { stateMode: 'runtime', revisionId: revision, rolloutBarrier: { revision, count: 4 } }), id: 'master', lifecycleState: 'ACTIVE', ip: '10.0.0.1' };
  const settings = JSON.parse(master.containers.at(-1).environmentVariables.CI_COMPOSE_AUTOSCALING);
  const instances = new Map([[master.id, master]]), events = [], backends = new Map([[master.ip, 'OK']]);
  for (let n=1;n<=3;n++) {
    const child = { ...structuredClone(master), id: `child-${n}`, displayName: `PHP 2 auto-scaled ${n}`, ip: `10.0.0.${n+1}` };
    child.freeformTags[ROLE_TAG] = 'child'; instances.set(child.id, child); backends.set(child.ip,'OK');
  }
  const balancer = { id: 'lb', lifecycleState: 'ACTIVE', compartmentId: 'compartment', freeformTags: { [GROUP_TAG]: settings.groupId } };
  const adapter = {
    async listInstances() { return structuredClone([...instances.values()]); },
    async getTaggedInstance(id) { return { instance: structuredClone(instances.get(id)) }; },
    async getInstance(id) { return structuredClone(instances.get(id)); },
    async privateIp(i) { return i.ip; }, async findBalancer() { return structuredClone(balancer); }, async getBalancer() { return structuredClone(balancer); },
    async backendStatus(id, ip) { return backends.get(ip) || 'NOT_REGISTERED'; },
    async sealRevision(id, rev) { balancer.freeformTags[REVISION_TAG] = rev; events.push('seal-lb'); },
    async drainBackend(id, ip) { events.push(`drain:${ip}`); backends.set(ip, 'DRAINING'); },
    async deregister(id, ip) { events.push(`deregister:${ip}`); backends.delete(ip); },
    async register(id, ip) { backends.set(ip,'OK'); return true; },
    async deleteGroupInstance(id, role) {
      const i = instances.get(id); assert.equal(i.freeformTags[ROLE_TAG],role);
      if (i.lifecycleState === 'DELETED') return;
      events.push(`delete:${id}`); i.lifecycleState = 'DELETED';
    },
    async deleteBalancer() { events.push('delete:lb'); balancer.lifecycleState = 'DELETED'; },
    async createChild(details, token) { events.push(`create:${token}`); const i = { ...structuredClone(details), id: 'standalone', lifecycleState:'ACTIVE', ip:'10.0.0.9' }; instances.set(i.id,i); return i; },
    async updateTags() { throw new Error('Master metadata is immutable'); }
  };
  let now=1000;
  const options = { directory, createContext: async () => ({ adapter }), clock: () => now, delay: async ms => { now+=ms; }, schedule() {} };
  const jobs = new RollingJobs(options);
  const context = { settings, adapter, master:structuredClone(master), configuration: { id:'selected',revision:1 }, requestConfig:{} };
  return { jobs, context, settings, instances, events, backends, balancer, adapter, options };
}
test('Scale down removes highest numbered excess replicas to deployed minimum without recreating or updating master', async t => {
  const f=fixture(t), before=JSON.stringify(f.instances.get('master'));
  const plan=await operationPlan(f.context,'scaleDown'); assert.deepEqual(plan.children.map(i=>i.id), ['child-3','child-2']);
  const job=f.jobs.startOperation(f.context,'scaleDown',plan); await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id,'selected').status,'complete');
  assert.equal(JSON.stringify(f.instances.get('master')),before); assert.equal(f.balancer.lifecycleState,'ACTIVE');
  assert.deepEqual(f.events.filter(e=>e.startsWith('delete:')),['delete:child-3','delete:child-2']);
  assert.ok(f.events.indexOf('drain:10.0.0.4') < f.events.indexOf('delete:child-3'));
  assert.ok(f.events.indexOf('delete:child-3') < f.events.indexOf('deregister:10.0.0.4'));
  assert.equal([...f.instances.values()].filter(i=>i.lifecycleState==='ACTIVE').length,2);
  await assert.rejects(operationPlan(f.context,'scaleDown'),/above the deployed minimum/);
});
test('Delete removes controller first, includes a late child, retains LB for manual cleanup, and resumes after a lost delete response', async t => {
  const f=fixture(t), plan=await operationPlan(f.context,'delete');
  const remove=f.adapter.deleteGroupInstance; let lost=true;
  f.adapter.deleteGroupInstance=async (id,role)=>{
    await remove(id,role);
    if (id==='master' && lost) {
      lost=false;
      const child={ ...structuredClone(f.instances.get('child-1')),id:'late',displayName:'PHP 2 auto-scaled 4' }; f.instances.set(child.id,child);
      throw new Error('Lost delete response');
    }
  };
  const job=f.jobs.startOperation(f.context,'delete',plan); await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id,'selected').status,'failed'); assert.equal(f.balancer.lifecycleState,'ACTIVE');
  const restored=new RollingJobs(f.options); restored.retry(job.id,'selected'); await restored.run(job.id);
  assert.equal(restored.get(job.id,'selected').status,'complete');
  assert.equal(f.events.filter(e=>e==='delete:master').length,1); assert.equal(f.events[0],'delete:master'); assert.equal(f.events.includes('delete:lb'),false); assert.equal(f.balancer.lifecycleState,'ACTIVE');
  assert.ok([...f.instances.values()].every(i=>i.lifecycleState==='DELETED'));
  assert.equal(JSON.stringify(restored.get(job.id,'selected')).includes('do-not-leak'),false);
});
test('Removing configuration creates and checks a standalone replacement before deleting group, preserving one application', async t => {
  const f=fixture(t), plan=await operationPlan(f.context,'delete');
  const details=standaloneFromMaster(f.context.master,f.context.master.containers,'temporary');
  const job=f.jobs.startOperation(f.context,'detach',plan,details); await f.jobs.run(job.id);
  const result=f.jobs.get(job.id,'selected'); assert.equal(result.status,'complete',result.error);
  const standalone=f.instances.get(result.replacementId);
  assert.equal(standalone.freeformTags[GROUP_TAG],undefined); assert.equal(standalone.freeformTags[OP_TAG],job.id);
  assert.equal(standalone.containers.length,1); assert.equal(standalone.lifecycleState,'ACTIVE');
  assert.ok(f.events.findIndex(e=>e.startsWith('create:')) < f.events.indexOf('delete:master'));
  assert.equal(f.events.includes('delete:lb'),false); assert.equal(f.balancer.lifecycleState,'ACTIVE');
  const checkpoint=fs.readFileSync(path.join(f.options.directory,`${job.id}.json`),'utf8'); assert.equal(checkpoint.includes('do-not-leak'),false);
});
test('Group plans reject foreign resources and scope changes before mutations', async t => {
  const f=fixture(t); f.instances.get('child-1').compartmentId='foreign';
  await assert.rejects(operationPlan(f.context,'delete'),/ownership/); assert.equal(f.events.length,0);
  f.instances.get('child-1').compartmentId='compartment'; f.balancer.freeformTags[GROUP_TAG]='foreign';
  await assert.rejects(operationPlan(f.context,'delete'),/ownership/); assert.equal(f.events.length,0);
});

test('Scale down resumes backend cleanup after an accepted deletion with a lost response',async t=>{
  const f=fixture(t),plan=await operationPlan(f.context,'scaleDown'),remove=f.adapter.deleteGroupInstance;let lost=true;
  f.adapter.deleteGroupInstance=async(id,role)=>{await remove(id,role);if(lost){lost=false;throw new Error('Lost delete response');}};
  const job=f.jobs.startOperation(f.context,'scaleDown',plan);await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id,'selected').status,'failed');assert.equal(f.backends.get('10.0.0.4'),'DRAINING');
  const restored=new RollingJobs(f.options);restored.retry(job.id,'selected');await restored.run(job.id);
  assert.equal(restored.get(job.id,'selected').status,'complete');assert.equal(f.backends.has('10.0.0.4'),false);
  assert.equal(f.events.filter(e=>e==='delete:child-3').length,1);
});

test('Standalone health failure preserves the entire original group and stops deletion',async t=>{
  const f=fixture(t);f.adapter.register=async()=>false;
  const plan=await operationPlan(f.context,'delete'),details=standaloneFromMaster(f.context.master,f.context.master.containers,'temporary');
  const job=f.jobs.startOperation(f.context,'detach',plan,details);await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id,'selected').status,'failed');assert.equal(f.events.some(e=>e.startsWith('delete:')),false);
  assert.equal(f.instances.get('master').lifecycleState,'ACTIVE');assert.equal(f.balancer.lifecycleState,'ACTIVE');
});

test('Scale down rechecks retained health after drain before deleting any child',async t=>{
  const f=fixture(t),delay=f.jobs.delay;
  f.jobs.delay=async ms=>{await delay(ms);f.backends.set('10.0.0.1','CRITICAL');f.backends.set('10.0.0.2','CRITICAL');};
  const plan=await operationPlan(f.context,'scaleDown'),job=f.jobs.startOperation(f.context,'scaleDown',plan);await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id,'selected').status,'failed');assert.equal(f.events.some(e=>e.startsWith('delete:')),false);
});

test('removing configuration recovers a group whose LB was never created, without creating an LB', async t => {
  const f = fixture(t);
  for (const id of ['child-1', 'child-2', 'child-3']) f.instances.delete(id);
  f.adapter.findBalancer = async () => null;
  f.adapter.getBalancer = async () => { throw new Error('No balancer should be queried'); };
  f.adapter.register = async () => { throw new Error('No balancer should be registered'); };
  const plan = await operationPlan(f.context, 'delete');
  assert.equal(plan.balancer, null);
  const details = standaloneFromMaster(f.context.master, f.context.master.containers, 'temporary');
  const job = f.jobs.startOperation(f.context, 'detach', plan, details);
  await f.jobs.run(job.id);
  const result = f.jobs.get(job.id, 'selected');
  assert.equal(result.status, 'complete', result.error);
  assert.equal(f.instances.get('master').lifecycleState, 'DELETED');
  assert.equal(f.instances.get(result.replacementId).lifecycleState, 'ACTIVE');
  assert.equal(f.instances.get(result.replacementId).freeformTags[GROUP_TAG], undefined);
  assert.deepEqual(f.events.filter(e => e.startsWith('delete:')), ['delete:master']);
  assert.ok(f.events[0].startsWith('create:'));
});
