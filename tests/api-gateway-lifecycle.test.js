'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeploymentGateways, validateTemplate } = require('../server/api-gateway/lifecycle');
const settings = () => ({ displayName: 'App API', subnetId: 'subnet', endpointType: 'PUBLIC', pathPrefix: '/api', routes: [{ path: '/{path*}', methods: ['GET','POST'], backend: { type: 'HTTP_BACKEND', instanceId: 'CURRENT_DEPLOYMENT', port: 8080, readTimeoutInSeconds: 30 } }] });
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gateway-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configuration = { id: 'selected', config: { compartmentId: 'compartment', region: 'eu-frankfurt-1' } };
  const instances = new Map(), gateways = new Map(), deployments = new Map(), calls = [];
  const instance = (id = 'ci-one', groupId) => { const i = { id, displayName: 'App 1', compartmentId: 'compartment', lifecycleState: 'ACTIVE', freeformTags: { app: '8080', ...(groupId ? { ciComposeGroup: groupId } : {}) }, containers: [{ containerId: 'app' }], vnics: [{ vnicId: 'vnic' }] }; instances.set(id, i); return i; };
  instance();
  const ci = { getContainerInstance: async ({ containerInstanceId: id }) => ({ containerInstance: instances.get(id) }), getContainer: async () => ({ container: { displayName: 'app' } }) };
  const network = { getVnic: async () => ({ vnic: { privateIp: '10.0.0.2' } }) };
  let etag = 'version', delayed;
  const client = {
    listGateways: async () => ({ gatewayCollection: { items: [...gateways.values()] } }),
    listDeployments: async () => ({ deploymentCollection: { items: [...deployments.values()] } }),
    getGateway: async ({ gatewayId }) => { if (!gateways.has(gatewayId)) throw Object.assign(new Error('gone'), { statusCode: 404 }); return { gateway: gateways.get(gatewayId), etag }; },
    getDeployment: async ({ deploymentId }) => { if (!deployments.has(deploymentId)) throw Object.assign(new Error('gone'), { statusCode: 404 }); if (delayed) { const current = deployments.get(deploymentId), next = delayed; delayed = null; return { deployment: { ...current, specification: next }, etag }; } return { deployment: deployments.get(deploymentId), etag }; },
    createGateway: async request => { calls.push(['createGateway', request]); const g = { ...request.createGatewayDetails, id: `gateway-${gateways.size}`, lifecycleState: 'ACTIVE' }; gateways.set(g.id, g); return { gateway: g }; },
    createDeployment: async request => { calls.push(['createDeployment', request]); const d = { ...request.createDeploymentDetails, id: `deployment-${deployments.size}`, lifecycleState: 'ACTIVE', endpoint: 'https://example.test/api' }; deployments.set(d.id, d); return { deployment: d }; },
    updateDeployment: async request => { calls.push(['updateDeployment', request]); const d = deployments.get(request.deploymentId); d.specification = request.updateDeploymentDetails.specification; },
    deleteDeployment: async request => { calls.push(['deleteDeployment', request]); deployments.delete(request.deploymentId); },
    deleteGateway: async request => { calls.push(['deleteGateway', request]); gateways.delete(request.gatewayId); }
  };
  const options = { directory, getConfiguration: () => configuration, createContext: () => ({ gateway: client, ci, network }), delay: async () => {}, schedule() {} };
  const manager = new DeploymentGateways(options);
  const enqueue = changes => manager.enqueue({ configuration, instance: instances.get('ci-one'), settings: validateTemplate(settings(), { containers: [{ displayName: 'app' }], freeformTags: { app: '8080' } }), ...changes });
  return { manager, options, configuration, calls, instances, instance, gateways, deployments, enqueue, client, setEtag: value => { etag = value; }, staleOnce: spec => { delayed = spec; } };
}
test('templates bind a configured port to this deployment and reject missing ports before CI creation', () => {
  const plan = validateTemplate(settings(), { containers: [{ displayName: 'app' }], freeformTags: { app: '8080' } });
  assert.equal(plan.routes[0].backend.containerName, 'app');
  assert.equal(plan.routes[0].backend.instanceId, 'CURRENT_DEPLOYMENT');
  assert.throws(() => validateTemplate(settings(), { containers: [{ displayName: 'app' }], freeformTags: { app: '9090' } }), /configured port/);
});
test('CI create provisions gateway and routes in one operation; edit preserves gateway and remaps backend', async t => {
  const f = fixture(t), record = f.enqueue(); await f.manager.wait(record);
  assert.equal(record.status, 'complete'); assert.equal(f.gateways.size, 1); assert.equal(f.deployments.size, 1);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.2:8080/${request.path[path]}');
  const replacement = f.instance('ci-two');
  const edited = f.enqueue({ instance: replacement, replacesInstanceId: 'ci-one' }); await f.manager.wait(edited);
  assert.equal(edited.id, record.id); assert.equal(edited.instanceId, 'ci-two'); assert.equal(f.gateways.size, 1);
  assert.equal(f.manager.find('selected', 'ci-one'), undefined, 'deleting replaced original must not delete the replacement gateway');
});
test('Stop publishes 503, Restart restores HTTP, Delete removes only owned gateway/deployment', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  f.gateways.set('foreign', { id: 'foreign', freeformTags: { ciComposeConfiguration: 'other' }, lifecycleState: 'ACTIVE' });
  const stopped = f.enqueue({ action: 'stop', settings: undefined }); await f.manager.wait(stopped);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.status, 503);
  assert.equal(f.gateways.size, 2);
  const restarted = f.enqueue({ action: 'restart', settings: undefined }); await f.manager.wait(restarted);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.type, 'HTTP_BACKEND');
  const deleted = f.enqueue({ action: 'delete', settings: undefined }); await f.manager.wait(deleted);
  assert.equal(f.deployments.size, 0); assert.deepEqual([...f.gateways.keys()], ['foreign']);
  assert.ok(f.calls.findIndex(c => c[0] === 'deleteDeployment') < f.calls.findIndex(c => c[0] === 'deleteGateway'));
  assert.equal(f.calls.find(c => c[0] === 'deleteGateway')[1].ifMatch, 'version');
});
test('group replacement reuses gateway and routes through stable LB endpoint', async t => {
  const f = fixture(t); f.options.createContext = () => ({ gateway: f.client, ci: { getContainerInstance: async () => ({ containerInstance: f.instances.get('master') }), getContainer: async () => ({ container: { displayName: 'app' } }) }, network: { getVnic: async () => ({ vnic: { privateIp: '10.0.0.9' } }) }, loadBalancerUrl: async () => 'http://10.0.0.100:80' });
  const manager = new DeploymentGateways(f.options), master = f.instance('master','group');
  const record = manager.enqueue({ configuration: f.configuration, instance: master, settings: validateTemplate(settings(), { containers: [{ displayName: 'app' }], freeformTags: { app: '8080' } }), groupSettings: { groupId: 'group' } }); await manager.wait(record);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.100:80/${request.path[path]}');
  assert.equal(manager.find('selected','replacement-master','group').id, record.id);
});
test('pending operations survive server restart and duplicate submits cannot race resource creation', async t => {
  const f = fixture(t); const record = f.enqueue();
  assert.throws(() => f.enqueue(), /pending/);
  const restored = new DeploymentGateways(f.options); await restored.wait(restored.records.get(record.id));
  assert.equal(f.calls.filter(c => c[0] === 'createGateway').length, 1); assert.equal(restored.list('selected')[0].status, 'complete');
});
test('a removed template deletes an existing gateway on edit, without creating a new one', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  const record = f.enqueue({ settings: null }); await f.manager.wait(record);
  assert.equal(record.action, 'deleted'); assert.equal(f.gateways.size, 0);
});
test('missing ETags fail closed and retain the owned resources', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue()); f.setEtag(undefined);
  await assert.rejects(f.manager.wait(f.enqueue({ action: 'delete', settings: undefined })), /ETag/);
  assert.equal(f.deployments.size, 1); assert.equal(f.gateways.size, 1);
});
test('scope changes do not create or delete cloud resources', async t => {
  const f = fixture(t), record = f.enqueue(); f.configuration.config.compartmentId = 'foreign';
  await assert.rejects(f.manager.wait(record), /scope changed/); assert.equal(f.calls.length, 0);
});
test('Stop supersedes a pending initial gateway apply before a CI becomes active', async t => {
  const f = fixture(t); f.instances.get('ci-one').lifecycleState = 'CREATING';
  let release, waiting;
  const paused = new Promise(resolve => { waiting = resolve; });
  f.options.delay = () => new Promise(resolve => { release = resolve; waiting(); });
  const manager = new DeploymentGateways(f.options);
  const record = manager.enqueue({ configuration: f.configuration, instance: f.instances.get('ci-one'), settings: validateTemplate(settings(), { containers: [{ displayName: 'app' }], freeformTags: { app: '8080' } }) });
  const processing = manager.run(record.id); await paused;
  manager.enqueue({ configuration: f.configuration, instance: f.instances.get('ci-one'), action: 'stop' });
  release(); await processing;
  assert.equal(record.status, 'complete'); assert.equal(record.action, 'stop'); assert.equal(f.calls.length, 0);
});
test('failed desired template changes do not prevent Stop from suspending the last deployed routes', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  const edited = validateTemplate(settings(), { containers: [{ displayName: 'app' }], freeformTags: { app: '8080' } }); edited.pathPrefix = '/changed';
  await assert.rejects(f.manager.wait(f.enqueue({ settings: edited })), /path prefix/);
  await f.manager.wait(f.enqueue({ action: 'stop', settings: undefined }));
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.status, 503);
});

test('omitted Gateway settings preserve a deployed endpoint; only explicit removal deletes it', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  await f.manager.wait(f.enqueue({ settings: undefined }));
  assert.equal(f.gateways.size, 1); assert.equal(f.deployments.size, 1);
});

test('raw current-deployment port templates also resolve after detaching a managed group', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue({ settings: settings() }));
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.2:8080/${request.path[path]}');
});
