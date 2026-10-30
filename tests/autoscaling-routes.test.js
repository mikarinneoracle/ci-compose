'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { registerRoutes } = require('../server/autoscaling/routes');
const { normalizeSettings, prepareMaster, CONTROLLER_NAME } = require('../server/autoscaling/model');
const { TagState } = require('../server/autoscaling/state');
function fixture(overrides = {}) {
  const settings = normalizeSettings({ enabled: true, region: 'us-phoenix-1', compartmentId: 'compartment',
    loadBalancer: { type: 'lb', id: 'ocid1.loadbalancer.oc1.phx.example', containerName: 'nginx', backendPort: 8080 }, ...overrides });
  const master = { ...prepareMaster({ displayName: 'nginx 1', compartmentId: 'compartment', containers: [{ displayName: 'nginx' }], freeformTags: { nginx: '8080' } }, settings, {}), id: 'master', lifecycleState: 'ACTIVE' };
  const controller = master.containers.find(c => c.displayName === CONTROLLER_NAME);
  const deployed = JSON.parse(controller.environmentVariables.CI_COMPOSE_AUTOSCALING);
  const routes = new Map(); let revision = 1; let writes = 0;
  const adapter = {
    async listInstances() { return [master]; },
    async getInstance() { return master; },
    async privateIp() { return '10.0.0.2'; },
    async backendStatus() { return 'OK'; },
    async getTaggedInstance() { return { instance: structuredClone(master), etag: String(revision) }; },
    async updateTags(id, tags, etag) { assert.equal(etag, String(revision)); master.freeformTags = tags; revision++; writes++; },
    async getBalancer() { return { id: settings.loadBalancer.id, lifecycleState: 'ACTIVE', ipAddresses: [{ ipAddress: '192.0.2.1' }] }; }
  };
  registerRoutes({ get(path, fn) { routes.set(`GET ${path}`, fn); }, post(path, fn) { routes.set(`POST ${path}`, fn); } }, {
    getScope(req) { if (req.query.configId !== 'selected') { const e = new Error('configId is required'); e.statusCode = 400; throw e; } return { compartmentId: 'compartment', configuration: { config: { region: 'us-phoenix-1' } } }; },
    getRequestConfig() { return {}; }, createProvider() { return {}; },
    createClients() { return { containerInstancesClient: {
      async getContainerInstance() { return { containerInstance: master }; },
      async getContainer() { return { container: controller }; }
    } }; },
    createAdapter() { return adapter; }
  });
  return { routes, master, adapter, settings: deployed, writes: () => writes };
}
async function call(fixture, method, path, body = {}, query = { configId: 'selected' }) {
  let data; let status = 200;
  const res = { status(code) { status = code; return this; }, json(value) { data = value; } };
  await fixture.routes.get(`${method} ${path}`)({ query, params: { instanceId: 'master' }, body }, res);
  return { status, data };
}
const route = '/api/oci/container-instances/:instanceId/autoscaling';
test('REST validation requires selected scope and accepts LB-only configuration without OCI writes', async () => {
  const f = fixture();
  assert.equal((await call(f, 'POST', '/api/autoscaling/validate', { autoscaling: f.settings }, {})).status, 400);
  const result = await call(f, 'POST', '/api/autoscaling/validate', { autoscaling: { ...f.settings, scaleOutEnabled: false } });
  assert.equal(result.status, 200); assert.equal(result.data.settings.maxReplicas, 1); assert.equal(f.writes(), 0);
});
test('REST status reconstructs actual members and backend health without changing tags', async () => {
  const f = fixture();
  const result = await call(f, 'GET', route);
  assert.equal(result.status, 200); assert.equal(result.data.members[0].privateIp, '10.0.0.2');
  assert.equal(result.data.ready, 1); assert.equal(f.writes(), 0);
});
test('pause/resume and bounded scale-out update tags while preserving an active controller lease', async () => {
  const f = fixture();
  const store = new TagState(f.adapter, f.settings, 'active-controller', () => Date.now(), async () => {});
  await store.acquire();
  let result = await call(f, 'POST', route, { action: 'pause' });
  assert.equal(result.status, 200); assert.equal(result.data.paused, true);
  assert.equal((await store.read()).data.lease.owner, 'active-controller');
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
