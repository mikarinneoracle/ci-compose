'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeSettings, resolveSpecification } = require('../server/api-gateway/model');
const { registerRoutes } = require('../server/api-gateway/routes');
const instanceId = 'ocid1.computecontainerinstance.oc1.test.backend';
const route = { path: '/{path*}', methods: ['GET','POST','OPTIONS'], backend: { type: 'HTTP_BACKEND', instanceId, containerName: 'web.app', readTimeoutInSeconds: 30 } };
const input = () => ({ displayName: 'App API', subnetId: 'subnet', endpointType: 'PUBLIC', pathPrefix: '/api', routes: [structuredClone(route)] });
function fixture() {
  const handlers = {}, calls = [];
  const instance = { id: instanceId, displayName: 'App', compartmentId: 'compartment', lifecycleState: 'ACTIVE', freeformTags: { 'web%2Eapp': '8080' }, containers: [{ containerId: 'container' }], vnics: [{ vnicId: 'vnic' }] };
  const ci = { getContainerInstance: async () => ({ containerInstance: instance }), getContainer: async () => ({ container: { displayName: 'web.app' } }), listContainerInstances: async () => ({ containerInstanceCollection: { items: [{ id: instanceId, displayName: 'App', lifecycleState: 'ACTIVE' }] } }) };
  const network = { getVnic: async () => ({ vnic: { privateIp: '10.0.0.7' } }) };
  const gateway = { id: 'gateway', displayName: 'App API', compartmentId: 'compartment', subnetId: 'subnet', endpointType: 'PUBLIC', lifecycleState: 'ACTIVE', freeformTags: { ciComposeConfiguration: 'config' } };
  const deployment = { id: 'deployment', gatewayId: 'gateway', pathPrefix: '/api', lifecycleState: 'ACTIVE', freeformTags: { ciComposeConfiguration: 'config' } };
  const state = { gateways: [], deployments: [] };
  const client = {
    listGateways: async () => ({ gatewayCollection: { items: state.gateways } }),
    listDeployments: async () => ({ deploymentCollection: { items: state.deployments } }),
    createGateway: async args => { calls.push(['gateway', args]); state.gateways.push(gateway); return { gateway }; },
    createDeployment: async args => { calls.push(['create', args]); state.deployments.push(deployment); },
    getDeployment: async () => ({ deployment, etag: 'version' }),
    updateDeployment: async args => calls.push(['update', args])
  };
  const configuration = { id: 'config', revision: 3, config: { projectName: 'App', compartmentId: 'compartment', region: 'selected-region', ociConfigFile: 'selected-file', ociConfigProfile: 'SELECTED' }, projectResources: { apiGateway: input() } };
  registerRoutes({ get: (path, fn) => { handlers[`GET ${path}`] = fn; }, post: (path, fn) => { handlers[`POST ${path}`] = fn; } }, {
    getScope: () => ({ configuration, compartmentId: 'compartment' }),
    createClients: auth => { assert.equal(auth.region, 'selected-region'); assert.equal(auth.profile, 'SELECTED'); return { containerInstancesClient: ci, virtualNetworkClient: network }; },
    createGatewayClient: () => client,
    listSubnets: async () => [{ id: 'subnet', prohibitPublicIpOnVnic: false }]
  });
  async function request(path, body = {}, method = 'POST') {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
    const handler = handlers[`${method} /api/api-gateway${path}`];
    if (!handler) return res.status(404).json({ error: 'Endpoint not found' });
    await handler({ body, query: {} }, res); return res;
  }
  return { instance, ci, network, calls, state, gateway, deployment, configuration, client, request };
}
test('validates methods, overlapping routes, placeholders and timeout', () => {
  assert.deepEqual(normalizeSettings(input()), input());
  for (const change of [s => s.routes[0].methods = ['ANY','GET'], s => s.routes.push(structuredClone(route)), s => s.routes[0].backend.instanceId = '${container_instance_id}', s => s.routes[0].backend.readTimeoutInSeconds = 301, s => s.routes = []]) {
    const settings = input(); change(settings); assert.throws(() => normalizeSettings(settings));
  }
});
test('resolves configured port and greedy path into OCI HTTP backend', async () => {
  const f = fixture();
  const specification = await resolveSpecification(input(), { ...f, compartmentId: 'compartment' });
  assert.deepEqual(specification.routes[0].backend, { type: 'HTTP_BACKEND', url: 'http://10.0.0.7:8080/${request.path[path]}', readTimeoutInSeconds: 30 });
});
test('resolves named parameters and literal route segments', async () => {
  const f = fixture(), settings = input(); settings.routes[0].path = '/users/{id}';
  const spec = await resolveSpecification(settings, { ...f, compartmentId: 'compartment' });
  assert.equal(spec.routes[0].backend.url, 'http://10.0.0.7:8080/users/${request.path[id]}');
});
test('rejects foreign, inactive and unconfigured backends', async () => {
  for (const change of [i => i.compartmentId = 'foreign', i => i.lifecycleState = 'DELETED', i => i.freeformTags = {}, i => i.freeformTags['web%2Eapp'] = '70000']) {
    const f = fixture(); change(f.instance);
    await assert.rejects(resolveSpecification(input(), { ...f, compartmentId: 'compartment' }));
  }
});
test('options read container details because OCI summaries contain no container list', async () => {
  const f = fixture(), res = await f.request('/options', {}, 'GET');
  assert.equal(res.statusCode, 200); assert.equal(res.data.backends[0].port, 8080); assert.equal(res.data.backends[0].containerName, 'web.app');
});
test('preview is read-only and refuses invalid backends before any mutation', async () => {
  const f = fixture();
  const good = await f.request('/preview', { settings: input() }); assert.equal(good.statusCode, 200);
  assert.equal(good.data.specification.routes[0].backend.type, 'HTTP_BACKEND');
  f.instance.compartmentId = 'foreign';
  assert.equal((await f.request('/preview', { settings: input() })).statusCode, 400);
  assert.equal(f.calls.length, 0);
});
test('configuration store preserves API Gateway settings across ordinary resource saves', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-compose-api-gateway-'));
  try {
    const context = vm.createContext({ require: require('node:module').createRequire(require.resolve('../server/config-store')), __dirname: path.join(directory, 'server'), module: { exports: {} }, process });
    vm.runInContext(fs.readFileSync(require.resolve('../server/config-store'), 'utf8'), context);
    const store = context.module.exports;
    const saved = store.create({ name: 'App', config: { compartmentId: 'compartment' }, projectResources: { ports: [{ port: 8080 }], apiGateway: input() } });
    const updated = store.update(saved.id, { ...saved, projectResources: { ...saved.projectResources, volumes: [{ name: 'data' }] } });
    assert.deepEqual(JSON.parse(JSON.stringify(store.get(saved.id).projectResources.apiGateway)), input());
    assert.equal(updated.projectResources.volumes[0].name, 'data');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
function uiFixture() {
  const vm = require('node:vm'), fs = require('node:fs');
  const node = () => ({ innerHTML: '', textContent: '', hidden: true, replaceChildren() { this.innerHTML = ''; }, appendChild(child) { this.innerHTML += child.innerHTML || child.textContent || ''; } });
  const panels = Object.fromEntries(['apiGatewayCardContent','apiGatewayEditButton','agStatus','agPreview'].map(id => [id, node()]));
  const requests = [], pending = [];
  const context = vm.createContext({ URL, configurationState: { id: 'config', revision: 3 },
    configurationResources: { App: { apiGateway: input() } }, getConfiguration: () => ({ projectName: 'App' }),
    document: { getElementById: id => panels[id], createElement: node },
    escapeHtml: text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    buildOCIUrl: (path, params) => `${path}?configId=${params.configId}`,
    fetch: (url, options) => { requests.push({ url, options }); return new Promise(resolve => pending.push(resolve)); }
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/api-gateway'), 'utf8'), context);
  return { context, panels, requests, pending, run: source => vm.runInContext(source, context) };
}
test('API Gateway card renders saved routes, scopes requests and escapes names', async () => {
  const f = uiFixture(); f.context.configurationResources.App.apiGateway.displayName = '<img src=x>';
  f.run('renderApiGatewayCard()');
  assert.match(f.panels.apiGatewayCardContent.innerHTML, /&lt;img/); assert.doesNotMatch(f.panels.apiGatewayCardContent.innerHTML, /<img/);
  assert.equal(f.panels.apiGatewayEditButton.textContent, 'Edit'); assert.equal(f.requests[0].url, '/api/api-gateway?configId=config');
  f.pending[0]({ ok: true, json: async () => ({ deployments: [{ name: 'App', status: 'complete', endpoint: 'https://example.org/api' }] }) });
  await new Promise(resolve => setImmediate(resolve)); assert.match(f.panels.agStatus.innerHTML, /https:\/\/example.org\/api/);
});
test('late status and editor previews do not overwrite another configuration', async () => {
  const f = uiFixture(), refresh = f.run('refreshApiGatewayStatus()');
  f.context.configurationState.id = 'other';
  f.pending[0]({ ok: true, json: async () => ({ gateway: { lifecycleState: 'ACTIVE' } }) }); await refresh;
  assert.equal(f.panels.agStatus.innerHTML, '');
  f.run("apiGatewayEditor = {scope:'old-configuration'}");
  assert.throws(() => f.run('readApiGatewayForm()'), /Configuration changed/);
});
test('backend options use configuration naming and group membership before reading container details', async () => {
  const f = fixture(), reads = [];
  const summary = (id, displayName, lifecycleState = 'ACTIVE', group, role) => ({ id, displayName, lifecycleState, freeformTags: { ciComposeGroup: group, ciComposeRole: role } });
  const summaries = [summary('exact','App'), summary('numbered','App 2'), summary('suffix','App-blue'),
    summary('foreign','Other 1'), summary('prefix-only','Application 1'), summary('inactive','App 5','STOPPED'),
    summary('old-master','App 1','DELETED','app-group','retired'), summary('child','Legacy replica','ACTIVE','app-group','child'),
    summary('foreign-child','App 9','ACTIVE','other-group','child')];
  f.ci.listContainerInstances = async () => ({ containerInstanceCollection: { items: summaries } });
  f.ci.getContainerInstance = async ({ containerInstanceId: id }) => {
    reads.push(id); return { containerInstance: { ...f.instance, ...summaries.find(s => s.id === id), freeformTags: { 'web%2Eapp': '8080' } } };
  };
  const res = await f.request('/options', {}, 'GET');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.data.backends.map(b => b.instanceId), ['exact','numbered','suffix','child']);
  assert.deepEqual(reads, ['exact','numbered','suffix','child']);
});
test('configuration name changes filter options and reject saved or submitted foreign backends', async () => {
  const f = fixture(); f.configuration.config.projectName = 'Other';
  assert.deepEqual((await f.request('/options', {}, 'GET')).data.backends, []);
  const preview = await f.request('/preview', { settings: input() });
  assert.equal(preview.statusCode, 400); assert.match(preview.data.error, /configuration name/);
  const apply = await f.request('/apply', { revision: 3 });
  assert.equal(apply.statusCode, 404);
  assert.equal(f.calls.length, 0);
});

test('there is no separate API Gateway deployment endpoint', async () => { const f = fixture(); assert.equal((await f.request('/apply', {})).statusCode, 404); });
