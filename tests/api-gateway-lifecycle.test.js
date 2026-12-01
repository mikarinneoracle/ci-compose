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
  const instances = new Map(), gateways = new Map(), deployments = new Map(), calls = [], errors = [];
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
  const options = { logger: { error: (...args) => errors.push(args) }, directory, getConfiguration: () => configuration, createContext: () => ({ gateway: client, ci, network }), delay: async () => {}, schedule() {} };
  const manager = new DeploymentGateways(options);
  const enqueue = changes => manager.enqueue({ configuration, instance: instances.get('ci-one'), settings: validateTemplate(settings(), { containers: [{ displayName: 'app' }], freeformTags: { app: '8080' } }), ...changes });
  return { manager, options, configuration, calls, errors, instances, instance, gateways, deployments, enqueue, client, setEtag: value => { etag = value; }, staleOnce: spec => { delayed = spec; } };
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
  replacement.vnics = [{ vnicId: 'replacement-vnic' }];
  f.manager.createContext = () => ({ ...f.options.createContext(), network: { getVnic: async ({ vnicId }) => ({ vnic: { privateIp: vnicId === 'replacement-vnic' ? '10.0.0.3' : '10.0.0.2' } }) } });
  const edited = f.enqueue({ instance: replacement, replacesInstanceId: 'ci-one' }); await f.manager.wait(edited);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.3:8080/${request.path[path]}');
  assert.equal(f.calls.filter(c => c[0] === 'updateDeployment').length, 1);
  assert.equal(edited.id, record.id); assert.equal(edited.instanceId, 'ci-two'); assert.equal(f.gateways.size, 1);
  assert.equal(f.manager.find('selected', 'ci-one'), undefined, 'deleting replaced original must not delete the replacement gateway');
});
test('Stop publishes 503, Restart restores HTTP, Delete retains gateway/deployment for manual cleanup', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  f.gateways.set('foreign', { id: 'foreign', freeformTags: { ciComposeConfiguration: 'other' }, lifecycleState: 'ACTIVE' });
  const stopped = f.enqueue({ action: 'stop', settings: undefined }); await f.manager.wait(stopped);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.status, 503);
  assert.equal(f.gateways.size, 2);
  const restarted = f.enqueue({ action: 'restart', settings: undefined }); await f.manager.wait(restarted);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.type, 'HTTP_BACKEND');
  const deleted = f.enqueue({ action: 'delete', settings: undefined }); await f.manager.wait(deleted);
  assert.equal(f.deployments.size, 1); assert.equal(f.gateways.size, 2);
  assert.equal(deleted.action, 'retained');
  assert.equal(f.manager.find('selected', 'ci-one'), undefined);
  assert.equal(f.calls.some(c => c[0].startsWith('delete')), false);
});
test('group routes use LB only when explicitly selected, alongside independent direct routes', async t => {
  const f = fixture(t); f.options.createContext = () => ({ gateway: f.client, ci: { getContainerInstance: async () => ({ containerInstance: f.instances.get('master') }), getContainer: async () => ({ container: { displayName: 'app' } }) }, network: { getVnic: async () => ({ vnic: { privateIp: '10.0.0.9' } }) }, loadBalancerUrl: async () => 'http://10.0.0.100:80' });
  const manager = new DeploymentGateways(f.options), master = f.instance('master','group');
  const template = settings();
  template.routes.push({ ...structuredClone(template.routes[0]), path: '/direct' });
  template.routes[0].backend = { type: 'HTTP_BACKEND', instanceId: 'DEPLOYMENT_LB', readTimeoutInSeconds: 30 };
  const record = manager.enqueue({ configuration: f.configuration, instance: master, settings: validateTemplate(template, { containers: [{ displayName: 'app' }], freeformTags: { app: '8080' } }, { loadBalancer: {} }), groupSettings: { groupId: 'group' } }); await manager.wait(record);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.100:80/${request.path[path]}');
  assert.equal([...f.deployments.values()][0].specification.routes[1].backend.url, 'http://10.0.0.9:8080/direct');
  assert.equal(manager.find('selected','replacement-master','group').id, record.id);
});
test('pending operations survive server restart and duplicate submits cannot race resource creation', async t => {
  const f = fixture(t); const record = f.enqueue();
  assert.throws(() => f.enqueue(), /pending/);
  const restored = new DeploymentGateways(f.options); await restored.wait(restored.records.get(record.id));
  assert.equal(f.calls.filter(c => c[0] === 'createGateway').length, 1); assert.equal(restored.list('selected')[0].status, 'complete');
});
test('a removed template detaches an existing gateway on edit and retains it for manual cleanup', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  const record = f.enqueue({ settings: null }); await f.manager.wait(record);
  assert.equal(record.action, 'retained'); assert.equal(f.gateways.size, 1); assert.equal(f.deployments.size, 1);
});
test('deletion detaches a Creating gateway without needing cloud reads, ETags or delete permissions', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue()); f.setEtag(undefined);
  [...f.gateways.values()][0].lifecycleState = 'CREATING';
  f.manager.createContext = () => { throw new Error('Deletion must not access OCI'); };
  await f.manager.wait(f.enqueue({ action: 'delete', settings: undefined }));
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

test('omitted Gateway settings preserve a deployed endpoint; explicit removal retains it for manual cleanup', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  await f.manager.wait(f.enqueue({ settings: undefined }));
  assert.equal(f.gateways.size, 1); assert.equal(f.deployments.size, 1);
});

test('raw current-deployment port templates also resolve after detaching a managed group', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue({ settings: settings() }));
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.2:8080/${request.path[path]}');
});

test('pending deletion checkpoints from an older server resume without calling OCI', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  const pending = f.enqueue({ action: 'delete', settings: undefined });
  const manager = new DeploymentGateways({ ...f.options, createContext() { throw new Error('Must retain resources'); } });
  await manager.wait(manager.records.get(pending.id));
  assert.equal(manager.list('selected')[0].action, 'retained');
  assert.equal(manager.list('selected')[0].status, 'complete');
  assert.equal(f.gateways.size, 1); assert.equal(f.deployments.size, 1);
});

test('multiple Gateway templates create separate resources and all follow replacement, Stop, Restart and Delete', async t => {
  const f = fixture(t);
  const templates = [{ ...settings(), id: 'public', displayName: 'Public API' }, { ...settings(), id: 'private', displayName: 'Private API', endpointType: 'PRIVATE' }];
  const created = f.enqueue({ settings: templates }); await f.manager.wait(created);
  assert.equal(created.ids.length, 2); assert.equal(f.gateways.size, 2); assert.equal(f.deployments.size, 2);
  assert.deepEqual([...f.gateways.values()].map(g => g.displayName).sort(), ['Private API', 'Public API']);
  const replacement = f.instance('ci-two');
  await f.manager.wait(f.enqueue({ settings: templates, instance: replacement, replacesInstanceId: 'ci-one' }));
  assert.equal(f.manager.matching('selected', 'ci-one').length, 0);
  assert.equal(f.manager.matching('selected', 'ci-two').length, 2);
  const power = action => f.enqueue({ instance: replacement, settings: undefined, action });
  await f.manager.wait(power('stop'));
  assert.ok([...f.deployments.values()].every(d => d.specification.routes[0].backend.status === 503));
  await f.manager.wait(power('restart'));
  assert.ok([...f.deployments.values()].every(d => d.specification.routes[0].backend.type === 'HTTP_BACKEND'));
  await f.manager.wait(power('delete'));
  assert.equal(f.manager.matching('selected', 'ci-two').length, 0);
  assert.equal(f.gateways.size, 2); assert.equal(f.deployments.size, 2);
});
test('legacy single Gateway migrates into the list and removing one entry retains its cloud resources', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  const original = f.manager.find('selected', 'ci-one');
  const first = { ...settings(), id: 'default' }, second = { ...settings(), id: 'second', displayName: 'Second' };
  await f.manager.wait(f.enqueue({ settings: [first, second] }));
  assert.equal(f.gateways.size, 2); assert.equal(f.manager.find('selected', 'ci-one', undefined, 'default').id, original.id);
  await f.manager.wait(f.enqueue({ settings: [second] }));
  assert.equal(f.manager.find('selected', 'ci-one', undefined, 'default'), undefined);
  assert.equal(f.manager.find('selected', 'ci-one', undefined, 'second').status, 'complete');
  assert.equal(f.gateways.size, 2); assert.equal(f.deployments.size, 2);
});
test('multiple Gateway operations retain the original on any failed cutover', async t => {
  const f = fixture(t);
  const templates = [{ ...settings(), id: 'one' }, { ...settings(), id: 'two' }];
  await f.manager.wait(f.enqueue({ settings: templates }));
  templates[1].pathPrefix = '/changed';
  await assert.rejects(f.manager.wait(f.enqueue({ settings: templates })), /path prefix/);
  assert.equal(f.manager.matching('selected', 'ci-one').filter(r => r.status === 'failed').length, 1);
  assert.equal(f.errors.length, 1); assert.match(f.errors[0][1].error, /path prefix/); assert.equal(f.errors[0][1].configId, 'selected');
});

test('direct routes with LB configured never read or wait for the balancer', async t => {
  const f = fixture(t);
  f.manager.createContext = () => ({ ...f.options.createContext(), loadBalancerUrl: async () => { throw new Error('LB must not be used'); } });
  await f.manager.wait(f.enqueue({ groupSettings: { loadBalancer: { backendPort: 9090 } } }));
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.2:8080/${request.path[path]}');
});
test('LB routes require configured load balancing and do not require a CI port', () => {
  const template = settings(); template.routes[0].backend = { type: 'HTTP_BACKEND', instanceId: 'DEPLOYMENT_LB' };
  assert.throws(() => validateTemplate(template, {}), /Configure deployment load balancing/);
  assert.equal(validateTemplate(template, {}, { loadBalancer: {} }).routes[0].backend.instanceId, 'DEPLOYMENT_LB');
});
test('explicit unrelated CI stays selected; selected original follows replacement', async t => {
  const f = fixture(t), externalId = 'ocid1.computecontainerinstance.oc1.external';
  f.instance(externalId);
  const template = settings(); template.routes[0].backend.instanceId = externalId;
  assert.equal(validateTemplate(template, {}).routes[0].backend.instanceId, externalId);
  await f.manager.wait(f.enqueue({ settings: template }));
  const replacement = f.instance('ci-two');
  await f.manager.wait(f.enqueue({ instance: replacement, replacesInstanceId: 'ci-one', settings: template }));
  assert.equal(f.manager.find('selected', 'ci-two').settings.routes[0].backend.instanceId, externalId);
  const own = settings(); own.routes[0].backend.instanceId = 'ocid1.computecontainerinstance.oc1.original';
  assert.equal(validateTemplate(own, { containers: [{ displayName: 'app' }], freeformTags: { app: '8080' } }, { replacesInstanceId: own.routes[0].backend.instanceId }).routes[0].backend.instanceId, 'CURRENT_DEPLOYMENT');
});

test('a saved explicit original target follows successive replacements and checkpoint reloads', async t => {
  const f = fixture(t), originalId = 'ocid1.computecontainerinstance.oc1.original';
  const original = f.instance(originalId), template = settings();
  template.routes[0].backend.instanceId = originalId;
  await f.manager.wait(f.enqueue({ instance: original, settings: template }));
  const replacement = f.instance('ci-two'); replacement.vnics = [{ vnicId: 'vnic-two' }];
  f.options.createContext = () => ({ gateway: f.client, ci: { getContainerInstance: async ({ containerInstanceId }) => ({ containerInstance: f.instances.get(containerInstanceId) }), getContainer: async () => ({ container: { displayName: 'app' } }) }, network: { getVnic: async ({ vnicId }) => ({ vnic: { privateIp: vnicId === 'vnic-two' ? '10.0.0.3' : '10.0.0.4' } }) } });
  const manager = new DeploymentGateways(f.options);
  await manager.wait(manager.enqueue({ configuration: f.configuration, instance: replacement, replacesInstanceId: originalId, settings: template }));
  f.instances.delete(originalId);
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.3:8080/${request.path[path]}');
  const restored = new DeploymentGateways(f.options), third = f.instance('ci-three');
  await restored.wait(restored.enqueue({ configuration: f.configuration, instance: third, replacesInstanceId: replacement.id, settings: template }));
  assert.equal([...f.deployments.values()][0].specification.routes[0].backend.url, 'http://10.0.0.4:8080/${request.path[path]}');
  assert.equal(f.gateways.size, 1);
});

test('Gateway creation order survives edits and legacy checkpoints expose their saved timestamp', async t => {
  const f = fixture(t), record = f.enqueue();
  const createdAt = record.createdAt;
  assert.ok(Number.isFinite(Date.parse(createdAt)));
  await f.manager.wait(record);
  const edited = f.enqueue(); await f.manager.wait(edited);
  assert.equal(edited.createdAt, createdAt);
  const file = path.join(f.options.directory, `${record.id}.json`);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')); delete saved.createdAt;
  fs.writeFileSync(file, JSON.stringify(saved));
  const legacyTime = new Date('2026-11-30T10:00:00Z'); fs.utimesSync(file, legacyTime, legacyTime);
  const restored = new DeploymentGateways(f.options);
  assert.equal(restored.list('selected')[0].createdAt, legacyTime.toISOString());
});

test('Edit enabling LB reuses the standalone Gateway and API deployment and updates their backend', async t => {
  const f = fixture(t);
  const original = f.enqueue(); await f.manager.wait(original);
  const gatewayId = [...f.gateways.keys()][0], deploymentId = [...f.deployments.keys()][0];
  const replacement = f.instance('new-master', 'new-group');
  replacement.vnics = [{ vnicId: 'new-vnic' }];
  f.manager.createContext = () => ({ ...f.options.createContext(), network: { getVnic: async ({ vnicId }) => ({ vnic: { privateIp: vnicId === 'new-vnic' ? '10.0.0.50' : '10.0.0.2' } }) }, loadBalancerUrl: async () => { throw new Error('Direct route must not use LB'); } });
  const edited = f.enqueue({ instance: replacement, replacesInstanceId: 'ci-one', groupSettings: { groupId: 'new-group' } });
  await f.manager.wait(edited);
  assert.equal(edited.id, original.id);
  assert.deepEqual([...f.gateways.keys()], [gatewayId]);
  assert.deepEqual([...f.deployments.keys()], [deploymentId]);
  assert.equal(f.calls.filter(c => c[0] === 'createGateway').length, 1);
  assert.equal(f.calls.filter(c => c[0] === 'createDeployment').length, 1);
  const updates = f.calls.filter(c => c[0] === 'updateDeployment');
  assert.equal(updates.length, 1);
  assert.equal(updates[0][1].deploymentId, deploymentId);
  assert.equal(updates[0][1].updateDeploymentDetails.specification.routes[0].backend.url, 'http://10.0.0.50:8080/${request.path[path]}');
  assert.equal(edited.endpoint, original.endpoint);
  assert.equal(edited.groupId, 'new-group');
  assert.equal(f.manager.find('selected', 'ci-one'), undefined);
  // Removing LB again must keep those same cloud resources too.
  const standalone = f.instance('standalone-again');
  await f.manager.wait(f.enqueue({ instance: standalone, replacesInstanceId: replacement.id, groupSettings: null }));
  assert.deepEqual([...f.gateways.keys()], [gatewayId]);
  assert.deepEqual([...f.deployments.keys()], [deploymentId]);
});
test('a separate new group does not adopt another deployments Gateway', async t => {
  const f = fixture(t); await f.manager.wait(f.enqueue());
  await f.manager.wait(f.enqueue({ instance: f.instance('other-master', 'other-group'), groupSettings: { groupId: 'other-group' } }));
  assert.equal(f.gateways.size, 2);
  assert.equal(f.deployments.size, 2);
});
