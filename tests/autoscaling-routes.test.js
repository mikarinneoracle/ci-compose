'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerRoutes } = require('../server/autoscaling/routes');
const { normalizeSettings, prepareMaster, CONTROLLER_NAME } = require('../server/autoscaling/model');
const { TagState } = require('../server/autoscaling/state');
function fixture(overrides = {}, rollingJobs, runtimeCache) {
  const settings = normalizeSettings({ enabled: true, region: 'us-phoenix-1', compartmentId: 'compartment',
    loadBalancer: { type: 'lb', create: { displayName: 'nginx LB', subnetIds: ['subnet'] }, containerName: 'nginx', backendPort: 8080 }, ...overrides });
  const master = { ...prepareMaster({ displayName: 'nginx 1', compartmentId: 'compartment', containers: [{ displayName: 'nginx' }], freeformTags: { nginx: '8080' } }, settings, overrides.stateMode === 'runtime' ? { stateMode: 'runtime' } : {}), id: 'master', lifecycleState: 'ACTIVE' };
  const controller = master.containers.find(c => c.displayName === CONTROLLER_NAME);
  const deployed = JSON.parse(controller.environmentVariables.CI_COMPOSE_AUTOSCALING);
  const configuration = { id: 'selected', config: { region: 'us-phoenix-1' } };
  const routes = new Map(); let revision = 1; let writes = 0;
  const adapter = {
    async listInstances() { return [master]; },
    async getInstance() { return master; },
    async privateIp() { return '10.0.0.2'; },
    async backendStatus() { return 'OK'; },
    async getTaggedInstance() { return { instance: structuredClone(master), etag: String(revision) }; },
    async updateTags(id, tags, etag) { assert.equal(etag, String(revision)); master.freeformTags = tags; revision++; writes++; },
    async findBalancer() { return { id: 'lb', lifecycleState: 'ACTIVE', compartmentId: 'compartment', freeformTags: { ciComposeGroup: deployed.groupId } }; },
    async getBalancer() { return { id: 'lb', lifecycleState: 'ACTIVE', ipAddresses: [{ ipAddress: '192.0.2.1' }] }; }
  };
  registerRoutes({ get(path, fn) { routes.set(`GET ${path}`, fn); }, post(path, fn) { routes.set(`POST ${path}`, fn); } }, {
    getScope(req) { if (req.query.configId !== 'selected') { const e = new Error('configId is required'); e.statusCode = 400; throw e; } return { compartmentId: 'compartment', configuration }; },
    getRequestConfig() { return {}; }, createProvider() { return {}; },
    createClients() { return { containerInstancesClient: {
      async getContainerInstance() { return { containerInstance: master }; },
      async getContainer() { return { container: controller }; }
    } }; },
    async listConfiguredSubnets() { return [{ id: 'subnet', prohibitPublicIpOnVnic: false }]; },
    rollingJobs, runtimeCache, createAdapter() { return adapter; }
  });
  return { routes, master, adapter, configuration, settings: deployed, writes: () => writes };
}
async function call(fixture, method, path, body = {}, query = { configId: 'selected' }) {
  let data; let status = 200;
  const res = { status(code) { status = code; return this; }, json(value) { data = value; } };
  await fixture.routes.get(`${method} ${path}`)({ query, params: { instanceId: 'master', jobId: 'job' }, body }, res);
  return { status, data };
}
const route = '/api/oci/container-instances/:instanceId/autoscaling';
test('destructive REST actions require explicit confirmation before any OCI or metadata changes', async () => {
  const f = fixture();
  for (const action of ['disable', 'scaleDown']) {
    const result = await call(f, 'POST', route, { action });
    assert.equal(result.status, 400); assert.match(result.data.error, /confirm=true/);
  }
  assert.equal(f.writes(), 0);
});

test('Terraform export is scoped, read-only and refuses a group owned by an operation', async () => {
  let busy = false;
  const f = fixture({ stateMode: 'runtime' }, { assertIdle() { if (busy) throw Object.assign(new Error('Group busy'), {statusCode:409}); } });
  f.configuration.config.compartmentId = 'compartment'; f.configuration.config.projectName = 'nginx'; f.configuration.revision = 1;
  f.configuration.projectResources = { autoscaling: f.settings };
  Object.assign(f.master, { availabilityDomain: 'AD-1', shape: 'CI.Standard.E4.Flex', shapeConfig: {ocpus:1,memoryInGBs:6}, vnics:[{vnicId:'source-vnic'}] });
  f.adapter.containers = async () => [{displayName:'nginx',imageUrl:'nginx:test'}];
  f.adapter.network = {async getVnic() {return {vnic:{subnetId:'private',publicIp:null}};}};
  const exported = await call(f, 'GET', route+'/terraform-export');
  assert.equal(exported.status,200); assert.equal(exported.data.terraformFileName,'main.tf.json');
  assert.equal(f.writes(),0); assert.ok(exported.data.terraformConfig.includes('random_uuid'));
  assert.equal((await call(f,'GET',route+'/terraform-export',{},{})).status,400);
  busy = true; assert.equal((await call(f,'GET',route+'/terraform-export')).status,409);
  assert.equal(f.writes(),0);
});

test('group operations require confirmation, selected scope and an unchanged reviewed plan before queuing', async () => {
  const queued = [];
  const f = fixture({ stateMode: 'runtime' }, { assertIdle() {}, startOperation(...args) { queued.push(args); return { id: 'operation' }; } });
  assert.equal((await call(f,'POST',`${route}/operations`,{kind:'delete'})).status,400);
  const preview = await call(f,'GET',`${route}/operation-plan`,{}, {configId:'selected',kind:'delete'});
  assert.equal(preview.status,200);
  assert.equal((await call(f,'POST',`${route}/operations`,{kind:'delete',confirm:true,planToken:'stale'})).status,409);
  assert.equal(queued.length,0);
  const body = {kind:'delete',confirm:true,planToken:preview.data.plan.token};
  assert.equal((await call(f,'POST',`${route}/operations`,body,{})).status,400);
  assert.equal((await call(f,'POST',`${route}/operations`,body)).status,202);
  assert.equal(queued.length,1); assert.equal(queued[0][1],'delete'); assert.equal(f.writes(),0);
});
test('REST validation requires selected scope and accepts LB-only configuration without OCI writes', async () => {
  const f = fixture();
  assert.equal((await call(f, 'POST', '/api/autoscaling/validate', { autoscaling: f.settings }, {})).status, 400);
  const result = await call(f, 'POST', '/api/autoscaling/validate', { autoscaling: { ...f.settings, scaleOutEnabled: false } });
  assert.equal(result.status, 200); assert.equal(result.data.settings.maxReplicas, 4); assert.equal(f.writes(), 0);
});
test('REST status reconstructs actual members and backend health without changing tags', async () => {
  const f = fixture();
  const result = await call(f, 'GET', route);
  assert.equal(result.status, 200); assert.equal(result.data.members[0].privateIp, '10.0.0.2');
  assert.equal(result.data.ready, 1); assert.equal(f.writes(), 0);
});
test('Terraform-created balancer status gets its listener port from the live LB when controller settings reference its ID', async () => {
  const f = fixture({ stateMode:'runtime', loadBalancer:{type:'lb',id:'ocid1.loadbalancer.oc1.region.new',backendPort:8080,protocol:'HTTP'} });
  f.adapter.getBalancer = async () => ({id:'lb',lifecycleState:'ACTIVE',listeners:{app:{defaultBackendSetName:'app',protocol:'HTTP',port:8081}}});
  const result = await call(f,'GET',route);
  assert.deepEqual(result.data.listener,{protocol:'HTTP',port:8081});
  assert.equal(f.writes(),0);
});
test('pause/resume and bounded scale-out save commands without a controller lease', async () => {
  const f = fixture();
  const store = new TagState(f.adapter, f.settings, () => Date.now(), async () => {});
  await store.acquire();
  let result = await call(f, 'POST', route, { action: 'pause' });
  assert.equal(result.status, 200); assert.equal(result.data.paused, true);
  const control = JSON.parse(f.master.freeformTags.ciComposeControl);
  assert.equal(control.o, undefined); assert.equal(control.e, undefined);
  result = await call(f, 'POST', route, { action: 'resume' }); assert.equal(result.data.paused, false);
  result = await call(f, 'POST', route, { action: 'scaleOut' }); assert.equal(result.data.desired, 2);
  assert.equal((await call(f, 'POST', route, { action: 'scaleOut' })).status, 409);
});
test('LB-only scale requests and cross-compartment group access are rejected', async () => {
  const f = fixture({ scaleOutEnabled: false });
  assert.equal((await call(f, 'POST', route, { action: 'scaleOut' })).status, 409);
  f.master.compartmentId = 'other';
  assert.equal((await call(f, 'GET', route)).status, 403);
});
test('controller policy setup requires explicit confirmation before any IAM mutation', async () => {
  const f = fixture();
  const result = await call(f, 'POST', `${route}/policies`, {});
  assert.equal(result.status, 400); assert.equal(f.writes(), 0);
  const preview = await call(f, 'GET', `${route}/policies`);
  assert.equal(preview.status, 200); assert.match(preview.data.plan.matchingRule, /resource.id = 'master'/);
});


test('rolling progress and Resume use selected scope and conflicting Actions do not mutate OCI', async () => {
  const seen = [];
  const jobs = {
    list(id) { seen.push(['list', id]); return [{ id: 'job', status: 'running' }]; },
    get(id, scope) { seen.push(['get', id, scope]); return { id, status: 'failed' }; },
    retry(id, scope) { seen.push(['resume', id, scope]); return { id, status: 'running' }; },
    assertIdle() { throw Object.assign(new Error('Rolling update owns group'), { statusCode: 409 }); }
  };
  const f = fixture({}, jobs);
  assert.equal((await call(f, 'GET', '/api/autoscaling/rolling-updates', {}, {})).status, 400);
  assert.equal((await call(f, 'GET', '/api/autoscaling/rolling-updates')).status, 200);
  assert.equal((await call(f, 'GET', '/api/autoscaling/rolling-updates/:jobId')).status, 200);
  assert.equal((await call(f, 'POST', '/api/autoscaling/rolling-updates/:jobId/resume')).status, 202);
  assert.deepEqual(seen, [['list', 'selected'], ['get', 'job', 'selected'], ['resume', 'job', 'selected']]);
  for (const action of ['scaleOut', 'pause', 'resume', 'scaleDown', 'disable']) {
    const result = await call(f, 'POST', route, { action, confirm: true }); assert.equal(result.status, 409);
  }
  assert.equal(f.writes(), 0);
});


test('runtime API caches observed state locally, restores it during outage and never writes master metadata', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { RuntimeCache } = require('../server/autoscaling/runtime-cache');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-runtime-status-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cache = new RuntimeCache(path.join(directory, 'runtime.json'));
  const f = fixture({ stateMode: 'runtime' }, undefined, cache), tags = JSON.stringify(f.master.freeformTags);
  const live = await call(f, 'GET', route);
  assert.equal(live.status, 200); assert.equal(live.data.stateMode, 'runtime'); assert.equal(live.data.ready, 1);
  assert.equal(JSON.stringify(f.master.freeformTags), tags); assert.equal(f.writes(), 0);
  assert.equal(cache.get('selected', 'master').ready, 1);
  for (const action of ['pause', 'resume', 'disable']) assert.equal((await call(f, 'POST', route, { action, confirm: true })).status, 409);
  f.adapter.listInstances = async () => { throw Object.assign(new Error('OCI unavailable'), { statusCode: 503 }); };
  const stale = await call(f, 'GET', route); assert.equal(stale.status, 200); assert.equal(stale.data.stale, true);
  f.configuration.config.region = 'eu-frankfurt-1';
  const changedScope = await call(f, 'GET', route); assert.notEqual(changedScope.status, 200);
  assert.equal(f.writes(), 0);
});

test('runtime Add replica and Scale down use local retry state and live IPs without changing master tags', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { RuntimeCache } = require('../server/autoscaling/runtime-cache');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-runtime-actions-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cache = new RuntimeCache(path.join(directory, 'runtime.json'));
  const f = fixture({ stateMode: 'runtime' }, undefined, cache), tags = JSON.stringify(f.master.freeformTags), children = [], calls = [];
  Object.assign(f.master, { shape: 'CI.Standard.E4.Flex', shapeConfig: { ocpus: 1, memoryInGBs: 4 }, availabilityDomain: 'AD-1', vnics: [{ subnetId: 'private' }] });
  f.master.containers[0].imageUrl = 'example/nginx:1';
  f.adapter.listInstances = async () => [f.master, ...children].filter(i => i.lifecycleState !== 'DELETED');
  f.adapter.getInstance = async id => id === 'master' ? f.master : children.find(i => i.id === id);
  f.adapter.getTaggedInstance = async id => ({ instance: await f.adapter.getInstance(id), etag: 'readonly' });
  f.adapter.containers = async instance => instance.containers;
  f.adapter.privateIp = async instance => instance.id === 'master' ? '10.0.0.2' : '10.0.0.3';
  f.adapter.createChild = async (details, token) => { calls.push(['create', token]); const child = { ...details, id: 'child', lifecycleState: 'ACTIVE' }; children.push(child); return child; };
  f.adapter.deregister = async (id, ip) => { calls.push(['deregister', ip]); };
  f.adapter.deleteGroupInstance = async id => { calls.push(['delete', id]); children.find(i => i.id === id).lifecycleState = 'DELETED'; };
  assert.equal((await call(f, 'POST', route, { action: 'scaleOut' })).status, 200);
  assert.equal(children.length, 1); assert.ok(cache.getOperation('selected', 'master').pending);
  assert.equal((await call(f, 'GET', route)).status, 200);
  assert.equal(cache.getOperation('selected', 'master').pending, undefined);
  const result = await call(f, 'POST', route, { action: 'scaleDown', confirm: true, targetInstanceId: 'child' });
  assert.equal(result.status, 200, result.data.error);
  assert.deepEqual(calls.slice(-2), [['deregister', '10.0.0.3'], ['delete', 'child']]);
  assert.equal(f.writes(), 0); assert.equal(JSON.stringify(f.master.freeformTags), tags);
});

test('preflight cancellation endpoint enforces selected configuration before releasing a local job', async () => {
  const cancelled = [];
  const f = fixture({}, { cancel(id, configId) { cancelled.push([id, configId]); return { id, status: 'cancelled' }; } });
  const path = '/api/autoscaling/rolling-updates/:jobId/cancel';
  assert.equal((await call(f, 'POST', path, {}, {})).status, 400);
  assert.equal(cancelled.length, 0);
  const result = await call(f, 'POST', path);
  assert.equal(result.status, 200); assert.equal(result.data.job.status, 'cancelled');
  assert.deepEqual(cancelled, [['job', 'selected']]); assert.equal(f.writes(), 0);
});

test('archive endpoint is scoped to the selected configuration and preserves check errors', async () => {
  const calls = [];
  const f = fixture({}, { async archive(id, configId) {
    calls.push([id, configId]);
    throw Object.assign(new Error('The load balancer still exists in OCI.'), { statusCode: 409 });
  } });
  const path = '/api/autoscaling/rolling-updates/:jobId/archive';
  assert.equal((await call(f, 'POST', path, {}, {})).status, 400);
  assert.equal(calls.length, 0);
  const result = await call(f, 'POST', path);
  assert.equal(result.status, 409);
  assert.match(result.data.error, /load balancer still exists/);
  assert.deepEqual(calls, [['job', 'selected']]);
});

test('group Stop and Restart require confirmation, current reviewed membership and selected scope before queuing', async () => {
  for (const kind of ['stop', 'restart']) {
    const queued = [];
    const f = fixture({ stateMode: 'runtime' }, { assertIdle() {}, startOperation(...args) { queued.push(args); return { id: kind, status: 'running' }; } });
    const endpoint = `${route}/operations`;
    assert.equal((await call(f, 'POST', endpoint, { kind })).status, 400);
    assert.equal((await call(f, 'POST', endpoint, { kind, confirm: true }, {})).status, 400);
    const preview = await call(f, 'GET', `${route}/operation-plan`, {}, { configId: 'selected', kind });
    assert.equal(preview.status, 200); assert.equal(preview.data.plan.kind, kind);
    assert.equal((await call(f, 'POST', endpoint, { kind, confirm: true, planToken: 'stale' })).status, 409);
    assert.equal(queued.length, 0);
    assert.equal((await call(f, 'POST', endpoint, { kind, confirm: true, planToken: preview.data.plan.token })).status, 202);
    assert.equal(queued.length, 1); assert.equal(queued[0][1], kind); assert.equal(f.writes(), 0);
  }
});
