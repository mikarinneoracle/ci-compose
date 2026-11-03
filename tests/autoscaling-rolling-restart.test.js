'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RollingJobs } = require('../server/autoscaling/rolling-jobs');
const { operationPlan } = require('../server/autoscaling/group-operations');
const { MAINTENANCE_TAG, requested, paused } = require('../server/autoscaling/maintenance');
function fixture(t, { acknowledge = true, count = 3 } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'ci-rolling-restart-')); t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const settings = { groupId:'group', stateMode:'runtime', compartmentId:'compartment', startupTimeoutSeconds:60,
    minReplicas:2, maxReplicas:4, rollingUpdate:{drainSeconds:5}, loadBalancer:{type:'lb'} };
  const instances = new Map(Array.from({length:count},(_,n)=>{const id=n?`child-${n}`:'master';return [id,{id,displayName:id,ip:`10.0.0.${n+1}`,image:'old',compartmentId:'compartment',lifecycleState:'ACTIVE',freeformTags:{ciComposeGroup:'group',ciComposeRole:n?'child':'master',keep:'static'}}];}));
  const lb={id:'lb',compartmentId:'compartment',lifecycleState:'ACTIVE',freeformTags:{ciComposeGroup:'group',ciComposeRevision:'keep'}};
  const states=new Map([...instances.values()].map(i=>[i.ip,'OK'])),events=[];let now=1000,lost=null,health=true;
  const fail=event=>{if(lost===event){lost=null;throw new Error('Lost response');}};
  const adapter={
    async listInstances(){return structuredClone([...instances.values()]);},
    async getTaggedInstance(id){return {instance:structuredClone(instances.get(id))};},
    async getInstance(id){return structuredClone(instances.get(id));},async privateIp(i){return i.ip;},
    async findBalancer(){return structuredClone(lb);},async getBalancer(){return structuredClone(lb);},
    async maintenance(id,jobId,action){
      const current=lb.freeformTags[MAINTENANCE_TAG];
      if(current&&! [requested(jobId),paused(jobId)].includes(current))throw new Error('Foreign maintenance');
      if(action==='end'){delete lb.freeformTags[MAINTENANCE_TAG];events.push('resume-scaling');fail('resume-scaling');}
      else {lb.freeformTags[MAINTENANCE_TAG]=acknowledge?paused(jobId):requested(jobId);events.push('pause-scaling');}
    },
    async backendStatus(id,ip){return states.get(ip)||'NOT_REGISTERED';},
    async drainBackend(id,ip){assert.ok(lb.freeformTags[MAINTENANCE_TAG]?.endsWith(':paused'));if(states.get(ip)!=='DRAINING'){states.set(ip,'DRAINING');events.push(`drain:${ip}`);fail(`drain:${ip}`);}},
    async resumeBackend(id,ip){if(states.get(ip)==='DRAINING'){states.set(ip,'OK');events.push(`undrain:${ip}`);fail(`undrain:${ip}`);}},
    async register(id,ip){events.push(`health:${ip}`);return health&&states.get(ip)==='OK';},
    async setGroupInstancePower(id,role,action){
      assert.ok(lb.freeformTags[MAINTENANCE_TAG]?.endsWith(':paused'));
      const i=instances.get(id);assert.equal(i.freeformTags.ciComposeRole,role);
      if(action==='stop'){
        assert.equal(states.get(i.ip),'DRAINING');
        if(count>1)assert.ok([...instances.values()].some(peer=>peer.id!==id&&peer.lifecycleState==='ACTIVE'&&states.get(peer.ip)==='OK'),'a healthy peer must keep serving');
      }
      events.push(`${action}:${id}`);i.lifecycleState=action==='stop'?'INACTIVE':'ACTIVE';if(action==='start')i.image='new';fail(`${action}:${id}`);
    }
  };
  for(const name of ['createChild','deleteGroupInstance','updateTags','deleteBalancer','sealRevision','deregister'])adapter[name]=async()=>assert.fail(`Restart must not call ${name}`);
  const context={settings,adapter,master:structuredClone(instances.get('master')),configuration:{id:'selected',revision:1}};
  const options={directory,createContext:async()=>({adapter}),clock:()=>now,delay:async ms=>{now+=ms;},schedule(){}};
  const jobs=new RollingJobs(options);
  return {instances,lb,events,states,jobs,options,settings,healthy:value=>{health=value;},lose:value=>{lost=value;},
    async start(){const plan=await operationPlan(context,'restart');assert.equal(plan.restartMode,'rolling');return jobs.startOperation(context,'restart',plan);}};
}

test('rolling restart pauses scaling, drains/cycles one member at a time and retains IDs/tags/LB while pulling new versions',async t=>{
  const f=fixture(t),before=structuredClone([...f.instances]),lb=structuredClone(f.lb),job=await f.start();await f.jobs.run(job.id);
  const result=f.jobs.get(job.id,'selected');assert.equal(result.status,'complete',result.error);
  assert.equal(f.events[0],'pause-scaling');assert.equal(f.events.at(-1),'resume-scaling');
  const actions=f.events.filter(e=>/^(stop|start):/.test(e));assert.deepEqual(actions,['stop:master','start:master','stop:child-2','start:child-2','stop:child-1','start:child-1']);
  before.forEach(([id,i])=>{assert.deepEqual(f.instances.get(id).freeformTags,i.freeformTags);assert.equal(f.instances.get(id).image,'new');});
  assert.deepEqual(f.lb,lb);assert.equal(result.completed,3);
  assert.ok(f.events.indexOf('health:10.0.0.1')<f.events.indexOf('stop:child-2'));
});

for(const event of ['drain:10.0.0.1','stop:master','start:master','undrain:10.0.0.1','stop:child-2','resume-scaling'])test(`rolling restart Resume recovers accepted ${event} without repeating a completed power cycle`,async t=>{
  const f=fixture(t);f.lose(event);const job=await f.start();await f.jobs.run(job.id);assert.equal(f.jobs.get(job.id,'selected').status,'failed');
  const restored=new RollingJobs(f.options);restored.retry(job.id,'selected');await restored.run(job.id);
  const result=restored.get(job.id,'selected');assert.equal(result.status,'complete',result.error);
  for(const id of f.instances.keys())for(const action of ['stop','start'])assert.equal(f.events.filter(e=>e===`${action}:${id}`).length,1);
  assert.equal(f.lb.freeformTags[MAINTENANCE_TAG],undefined);
});

test('old controller without pause acknowledgement changes no member; cancellation clears maintenance and releases the group',async t=>{
  const f=fixture(t,{acknowledge:false}),job=await f.start();await f.jobs.run(job.id);
  const result=f.jobs.get(job.id,'selected');assert.equal(result.status,'failed');assert.match(result.error,/acknowledgement/);assert.equal(result.canCancel,true);
  assert.equal(f.events.some(e=>/^(stop|start|drain):/.test(e)),false);
  await f.jobs.cancel(job.id,'selected');assert.equal(f.lb.freeformTags[MAINTENANCE_TAG],undefined);assert.equal(f.jobs.forGroup('group'),null);
});

test('readiness failure keeps maintenance held and later members unchanged; Resume verifies rather than cycling the master twice',async t=>{
  const f=fixture(t),job=await f.start();f.healthy(false);await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id,'selected').status,'failed');assert.equal(f.jobs.get(job.id,'selected').canCancel,false);
  assert.equal(f.events.includes('stop:child-2'),false);assert.equal(f.lb.freeformTags[MAINTENANCE_TAG],paused(job.id));
  f.healthy(true);f.jobs.retry(job.id,'selected');await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id,'selected').status,'complete');assert.equal(f.events.filter(e=>e==='stop:master').length,1);
});

test('one-instance rolling restart is permitted with interruption and never adds a temporary replica',async t=>{
  const f=fixture(t,{count:1}),job=await f.start();await f.jobs.run(job.id);
  assert.equal(f.jobs.get(job.id,'selected').status,'complete');assert.equal(f.instances.size,1);
});

for (const type of ['lb','nlb']) test(`${type} maintenance uses conditional tags and preserves all unrelated LB settings`,async()=>{
  const { OciAdapter } = require('../server/autoscaling/oci');
  const jobId='bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  const settings={region:'eu-frankfurt-1',compartmentId:'compartment',groupId:'group',signal:{source:'httpProbe'},loadBalancer:{type}};
  const resource={compartmentId:'compartment',freeformTags:{ciComposeGroup:'group',ciComposeRevision:'revision',owner:'keep'}};
  const requests=[];
  const clients={
    async getLoadBalancer(){return {loadBalancer:structuredClone(resource),eTag:'fresh'};},
    async getNetworkLoadBalancer(){return {networkLoadBalancer:structuredClone(resource),etag:'fresh'};},
    async updateLoadBalancer(r){requests.push(r);resource.freeformTags=r.updateLoadBalancerDetails.freeformTags;},
    async updateNetworkLoadBalancer(r){requests.push(r);resource.freeformTags=r.updateNetworkLoadBalancerDetails.freeformTags;}
  };
  const adapter=new OciAdapter({},settings,{ci:{},network:{},balancer:clients});
  await adapter.maintenance('lb',jobId,'begin');await adapter.maintenance('lb',jobId,'begin');
  assert.equal(requests.length,1);assert.equal(resource.freeformTags[MAINTENANCE_TAG],requested(jobId));
  await adapter.maintenance('lb',jobId,'ack');assert.equal(resource.freeformTags[MAINTENANCE_TAG],paused(jobId));
  await assert.rejects(adapter.maintenance('lb','cccccccc-cccc-4ccc-cccc-cccccccccccc','end'),/Another operation/);
  await adapter.maintenance('lb',jobId,'end');await adapter.maintenance('lb',jobId,'end');
  assert.equal(requests.length,3);assert.deepEqual(resource.freeformTags,{ciComposeGroup:'group',ciComposeRevision:'revision',owner:'keep'});
  assert.ok(requests.every(r=>r.ifMatch==='fresh'&&r.retryConfiguration));
  for(const r of requests)assert.deepEqual(Object.keys(r[type==='lb'?'updateLoadBalancerDetails':'updateNetworkLoadBalancerDetails']),['freeformTags']);
});
