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
    const templates = [{ ...input(), id: 'default' }, { ...input(), id: 'second', displayName: 'Second API' }];
    const listed = store.update(saved.id, { ...updated, projectResources: { ...updated.projectResources, apiGateway: templates } });
    assert.deepEqual(JSON.parse(JSON.stringify(listed.projectResources.apiGateway)), templates);
    assert.throws(() => store.update(saved.id, { ...listed, projectResources: { apiGateway: [templates[0], templates[0]] } }), /unique/);

  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
function uiFixture() {
  const vm = require('node:vm'), fs = require('node:fs');
  const node = () => ({ innerHTML: '', textContent: '', hidden: true, replaceChildren() { this.innerHTML = ''; }, appendChild(child) { this.innerHTML += child.innerHTML || child.textContent || ''; } });
  const panels = Object.fromEntries(['apiGatewayCardContent','apiGatewayEditButton','agStatus','agPreview','agSave','apiGatewayLinks_0','apiGatewayLinks_1'].map(id => [id, node()]));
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
test('API Gateway card escapes names and fetches links without displaying deployment errors', () => {
  const f = uiFixture(); f.context.configurationResources.App.apiGateway.displayName = '<img src=x>';
  f.run('renderApiGatewayCard()');
  assert.match(f.panels.apiGatewayCardContent.innerHTML, /&lt;img/); assert.doesNotMatch(f.panels.apiGatewayCardContent.innerHTML, /<img/);
  assert.equal(f.panels.apiGatewayEditButton.textContent, '+ Add');
  assert.equal(f.requests[0].url, '/api/api-gateway?configId=config');
  assert.doesNotMatch(f.panels.apiGatewayCardContent.innerHTML, /agStatus|operation failed|Creating state/);
});
test('late editor options do not overwrite another configuration', async () => {
  const f = uiFixture(), loading = f.run('showApiGatewaySettings()');
  f.context.configurationState.id = 'other';
  assert.equal(f.requests[0].url, '/api/api-gateway/options?configId=config');
  f.pending[0]({ ok: true, json: async () => ({ subnets: [], backends: [] }) }); await loading;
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

test('Gateway card lists each template with row edit/remove controls and leaves Add in header', () => {
  const f = uiFixture();
  f.context.configurationResources.App.apiGateway = [{ ...input(), id: 'one' }, { ...input(), id: 'two', displayName: 'Private API', endpointType: 'PRIVATE' }];
  f.run('renderApiGatewayCard()');
  const html = f.panels.apiGatewayCardContent.innerHTML;
  assert.equal(f.panels.apiGatewayEditButton.textContent, '+ Add');
  for (const index of [0, 1]) {
    assert.ok(html.includes(`withModalWaitCursor(showApiGatewaySettings, ${index})`));
    assert.ok(html.includes(`removeApiGatewaySettings(${index})`));
  }
  assert.match(html, /Private API/);
  assert.doesNotMatch(html, /Remove settings|refreshApiGatewayStatus\(\)/);
});
test('removing one saved gateway preserves its siblings and requires manual OCI cleanup', async () => {
  const f = uiFixture(); const confirmations = [], snapshots = [];
  f.context.confirm = message => { confirmations.push(message); return true; };
  f.context.showNotification = () => {};
  f.context.persistSharedConfiguration = async () => snapshots.push(JSON.parse(JSON.stringify(f.context.configurationResources.App)));
  f.context.configurationResources.App.apiGateway = [{ ...input(), id: 'one' }, { ...input(), id: 'two' }];
  await f.run('removeApiGatewaySettings(0)');
  assert.deepEqual(snapshots[0].apiGateway.map(t => t.id), ['two']);
  assert.equal(snapshots[0].removeApiGateway, undefined);
  assert.match(confirmations[0], /manually in OCI/);
  await f.run('removeApiGatewaySettings(0)');
  assert.equal(snapshots[1].apiGateway, undefined);
  assert.equal(snapshots[1].removeApiGateway, true);
});
test('saving an added or renamed gateway preserves sibling IDs and unrelated resources', async () => {
  const f = uiFixture(); const snapshots = [];
  f.context.configurationResources.App.ports = [{ port: 8080 }];
  f.context.configurationResources.App.apiGateway = [{ ...input(), id: 'one' }];
  f.context.persistSharedConfiguration = async () => snapshots.push(JSON.parse(JSON.stringify(f.context.configurationResources.App)));
  f.context.bootstrap = { Modal: { getInstance: () => ({ hide() {} }) } };
  f.context.showNotification = () => {};
  f.context.settings = { ...input(), id: 'two', displayName: 'Second API' };
  f.run("readApiGatewayForm = () => settings; apiGatewayEditor = {templateId:'two', editing:false}; apiGatewayRequest = async () => ({});");
  await f.run('saveApiGatewaySettings()');
  assert.deepEqual(snapshots[0].apiGateway.map(t => t.id), ['one', 'two']);
  f.context.settings.displayName = 'Renamed API'; f.run('apiGatewayEditor.editing = true');
  await f.run('saveApiGatewaySettings()');
  assert.deepEqual(snapshots[1].apiGateway.map(t => t.id), ['one', 'two']);
  assert.equal(snapshots[1].apiGateway[1].displayName, 'Renamed API');
  assert.deepEqual(snapshots[1].ports, [{ port: 8080 }]);
});

test('Gateway deployment links preserve deployment prefix and use the first concrete or wildcard route', async () => {
  const f = uiFixture();
  const url = data => f.run(`apiGatewayDeploymentUrl(${JSON.stringify(data)})`);
  assert.equal(url({ endpoint: 'https://gateway.test/api', routePath: '/health' }), 'https://gateway.test/api/health');
  assert.equal(url({ endpoint: 'https://gateway.test/api/', routePath: '/{path*}' }), 'https://gateway.test/api/');
  assert.equal(url({ endpoint: 'https://gateway.test/api', routePath: '/items/{id}' }), 'https://gateway.test/api');
  assert.equal(url({ endpoint: 'javascript:alert(1)' }), null);
  const loading = f.run('refreshApiGatewayLinks()');
  f.pending[0]({ ok: true, json: async () => ({ deployments: [
    { name: 'App 1', endpoint: 'https://gateway.test/api', routePath: '/health', templateId: 'default' },
    { name: 'Other', endpoint: 'https://other.test', templateId: 'other' },
    { name: 'Retained', endpoint: 'https://old.test', action: 'retained' },
    { name: 'Failed', status: 'failed', error: 'Do not show this error' }
  ] }) });
  await loading;
  assert.match(f.panels.apiGatewayLinks_0.innerHTML, /https:\/\/gateway.test\/api\/health/);
  assert.doesNotMatch(f.panels.apiGatewayLinks_0.innerHTML, /Other|Retained|Do not show/);
});
test('late Gateway link responses cannot leak into a different selected configuration', async () => {
  const f = uiFixture(), loading = f.run('refreshApiGatewayLinks()');
  f.context.configurationState.id = 'other';
  f.pending[0]({ ok: true, json: async () => ({ deployments: [{ name: 'Old', endpoint: 'https://old.test' }] }) });
  await loading; assert.equal(f.panels.apiGatewayLinks_0.innerHTML, '');
});

test('LB is an optional backend in the editor and survives form serialization', async () => {
  const f = uiFixture(), rows = [];
  const fields = () => Object.fromEntries(['[data-path]', '[data-methods]', '[data-timeout]', '[data-backend]', '[data-remove]'].map(key => [key, { value: '', options: [], addEventListener() {}, add(option) { this.options.push(option); if (option.selected) this.value = option.value; } }]));
  f.context.Option = function(text, value) { this.text = text; this.value = value; };
  f.context.bootstrap = { Modal: { getOrCreateInstance: () => ({ show() {} }) } };
  f.panels.apiGatewayForm = { reset() {}, reportValidity: () => true };
  for (const id of ['agName', 'agVisibility', 'agPrefix', 'agSubnet', 'agJson']) f.panels[id] = { value: '', replaceChildren() {}, add() {} };
  f.panels.agRoutes = { replaceChildren() { rows.length = 0; }, appendChild(row) { rows.push(row); } };
  f.context.document.createElement = () => { const controls = fields(); return { controls, querySelector: key => controls[key] }; };
  f.context.document.querySelectorAll = () => rows;
  f.context.configurationResources.App.apiGateway.routes[0].backend = { type: 'HTTP_BACKEND', instanceId: 'DEPLOYMENT_LB', readTimeoutInSeconds: 30 };
  const loading = f.run('showApiGatewaySettings(0)');
  f.pending[0]({ ok: true, json: async () => ({ subnets: [], backends: [{ instanceId, containerName: 'web.app', port: 8080, displayName: 'App 1' }], deploymentPorts: [{ port: 9090 }], deploymentLoadBalancer: true }) });
  await loading;
  const select = rows[0].controls['[data-backend]'];
  assert.equal(select.options.length, 4, 'placeholder, optional LB, current CI port, fixed CI');
  assert.match(select.options.find(o => o.selected).text, /load balancer listener/);
  let saved = JSON.parse(JSON.stringify(f.run('readApiGatewayForm()')));
  assert.equal(saved.routes[0].backend.instanceId, 'DEPLOYMENT_LB');
  assert.equal(saved.routes[0].backend.port, undefined);
  select.value = '1';
  saved = JSON.parse(JSON.stringify(f.run('readApiGatewayForm()')));
  assert.equal(saved.routes[0].backend.instanceId, 'CURRENT_DEPLOYMENT');
  assert.equal(saved.routes[0].backend.port, 9090);
});
test('LB options and preview require saved LB configuration', async () => {
  const f = fixture(), settings = input();
  settings.routes[0].backend = { type: 'HTTP_BACKEND', instanceId: 'DEPLOYMENT_LB' };
  assert.equal((await f.request('/options', {}, 'GET')).data.deploymentLoadBalancer, false);
  assert.equal((await f.request('/preview', { settings })).statusCode, 400);
  f.configuration.projectResources.autoscaling = { enabled: true };
  assert.equal((await f.request('/options', {}, 'GET')).data.deploymentLoadBalancer, true);
  const preview = await f.request('/preview', { settings });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.data.specification.routes[0].backend.url, 'http://${deployment.loadBalancerListener}/${request.path[path]}');
  assert.equal(f.calls.length, 0);
});

test('Gateway card shows only the newest available endpoint per template regardless of response order', async () => {
  const f = uiFixture();
  f.context.configurationResources.App.apiGateway = [{ ...input(), id: 'one' }, { ...input(), id: 'two' }];
  const loading = f.run('refreshApiGatewayLinks()');
  f.pending[0]({ ok: true, json: async () => ({ deployments: [
    { name: 'App 2', templateId: 'one', createdAt: '2026-12-01T10:00:00Z', endpoint: 'https://new.test/api' },
    { name: 'App 2', templateId: 'one', createdAt: '2026-11-30T10:00:00Z', endpoint: 'https://old.test/api' },
    { name: 'Other gateway', templateId: 'two', createdAt: '2026-12-01T11:00:00Z', endpoint: 'https://other.test/api' },
    { name: 'Retained', templateId: 'one', createdAt: '2026-12-01T12:00:00Z', endpoint: 'https://retained.test', action: 'retained' },
    { name: 'Pending', templateId: 'one', createdAt: '2026-12-01T13:00:00Z' }
  ] }) });
  await loading;
  assert.match(f.panels.apiGatewayLinks_0.innerHTML, /https:\/\/new.test/);
  assert.doesNotMatch(f.panels.apiGatewayLinks_0.innerHTML, /old.test|other.test|retained.test/);
  assert.match(f.panels.apiGatewayLinks_1.innerHTML, /https:\/\/other.test/);
});
