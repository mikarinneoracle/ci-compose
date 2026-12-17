'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const testDirectories = [];
test.after(() => testDirectories.forEach(directory => fs.rmSync(directory, { recursive: true, force: true })));
const { normalizeSettings, CONTROLLER_NAME, childFromMaster } = require('../server/autoscaling/model');
const { tag: principalTag } = require('../public/js/container-resource-principals');
function server() {
  const routes = new Map(); const requests = []; const rollingPlans = []; const archiveEntries = [];
  const app = { use() {}, listen() {}, get(p, h) { routes.set(`GET ${p}`, h); }, post(p, h) { routes.set(`POST ${p}`, h); }, put() {}, delete(p,h) {routes.set(`DELETE ${p}`,h);} };
  const file = path.join(__dirname, '../server.js'); const realRequire = createRequire(file);
  const express = Object.assign(() => app, { json() {}, static() {} });
  const planned = normalizeSettings({ enabled: true, region: 'us-phoenix-1', compartmentId: 'compartment',
    loadBalancer: { type: 'lb', create: { displayName: 'nginx LB', subnetIds: ['subnet'] }, containerName: 'nginx', backendPort: 8080 } });
  const clients = {
    identityClient: { async listAvailabilityDomains() { return { items: [{ name: 'AD-1' }] }; } },
    virtualNetworkClient: { async getSubnet() { return { subnet: { prohibitPublicIpOnVnic: true } }; } },
    containerInstancesClient: { async createContainerInstance(request) { requests.push(request); return { containerInstance: { ...request.createContainerInstanceDetails, id: 'master-id' } }; } }
  };
  const context = vm.createContext({
    require(name) {
      if (name === 'express') return express;
      if (name === './server/replacement-jobs') {
        const { ReplacementJobs } = realRequire(name);
        return { ReplacementJobs: class extends ReplacementJobs {
          constructor(options) {
            const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ci-create-replacement-'));
            testDirectories.push(directory); super({ ...options, directory, schedule() {} });
          }
        } };
      }
      if (name === './server/api-gateway/lifecycle') {
        const lifecycle = realRequire(name);
        return { ...lifecycle, DeploymentGateways: class extends lifecycle.DeploymentGateways {
          constructor(options) {
            const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ci-create-gateway-'));
            testDirectories.push(directory); super({ ...options, directory, schedule() {} });
          }
        } };
      }
      if (name === './server/utils/subnet-cli') return { listSubnets: async () => [{ id: 'subnet', prohibitPublicIpOnVnic: false }] };
      if (name === 'archiver') return { ZipArchive: class extends realRequire(name).ZipArchive {
        append(content, options) { archiveEntries.push({ content, options }); return super.append(content, options); }
      } };
      if (name.startsWith('oci-')) return {};
      if (name === './server/autoscaling/rolling-jobs') return { RollingJobs: class {
        assertIdle() {}
        start(plan) { rollingPlans.push(plan); return { id: 'job', status: 'running' }; }
        startOperation(context,kind,summary,details) { rollingPlans.push({kind,summary,details,context});return {id:'operation',status:'running'}; }
      } };
      if (name === './server/autoscaling/oci') return { OciAdapter: class {
        constructor(provider,settings) {this.settings=settings;}
        async listInstances() {return (await clients.containerInstancesClient.listContainerInstances()).containerInstanceCollection.items;}
        async findBalancer() {return {id:'lb',compartmentId:'compartment',freeformTags:{ciComposeGroup:this.settings.groupId}};}
      } };
      return realRequire(name);
    },
    __dirname: path.dirname(file), process, console: { error() {} },
    clients, planned, scope: { compartmentId: 'compartment', configuration: { id: 'selected', revision: 1, config: { compartmentId: 'compartment', projectName: 'nginx', region: 'us-phoenix-1' }, projectResources: { autoscaling: planned } } }
  });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  vm.runInContext(`createOCIClients = () => clients;
    getConfigurationScope = () => scope;
    readOCIConfig = () => ({ tenancy: 'tenancy' });
    createOCIProviderWithRegion = () => ({ getTenantId: () => 'tenancy' });
    validateSidecarConfigs = async () => ({ errors: [], warnings: [] });`, context);
  const body = () => ({ displayName: 'nginx 1', compartmentId: 'compartment', shape: 'CI.Standard.A1.Flex',
    shapeConfig: { ocpus: 1, memoryInGBs: 6 }, subnetId: 'subnet',
    containers: [{ displayName: 'nginx', imageUrl: 'nginx:alpine', freeformTags: { nginx: '8080' } }],
    freeformTags: { nginx: '8080' }, autoscaling: structuredClone(planned) });
  async function call(payload = body()) {
    let code = 200; let data;
    await routes.get('POST /api/oci/container-instances')({ query: { region: 'us-phoenix-1', configId: 'selected' }, body: payload }, {
      status(value) { code = value; return this; }, json(value) { data = value; }
    });
    return { code, data };
  }
  return { requests, rollingPlans, planned, clients, context, body, call, routes, archiveEntries };
}

test('managed Terraform JSON export packages the correct filename and creates only a Resource Manager stack', async () => {
  const s = server(), stacks = [];
  s.context.Buffer = Buffer;
  s.context.scope.configuration.config.compartmentId = 'compartment';
  s.context.scope.configuration.revision = 7;
  s.clients.resourceManagerClient = { async createStack(request) { stacks.push(request); return { stack: { id: 'stack' } }; },
    createJob() { assert.fail('Export must not run Plan or Apply'); } };
  const body = { displayName: 'copy-stack', compartmentId: 'compartment', terraformFileName: 'main.tf.json', configurationRevision: 7, terraformConfig: '{"terraform":{}}' };
  for (const changed of [{configurationRevision:6},{compartmentId:'other'},{terraformFileName:'../main.tf.json'}]) {
    let code = 200;
    const rejected = await new Promise((resolve, reject) => {
      s.routes.get('POST /api/oci/resource-manager/stacks')({query:{configId:'selected'},body:{...body,...changed}}, {
        status(value) {code=value;return this;}, json(data) {resolve({code,data});}
      }).catch(reject);
    });
    assert.equal(rejected.code, changed.configurationRevision ? 409 : changed.compartmentId ? 403 : 400);
    assert.equal(stacks.length,0);
  }
  const result = await new Promise((resolve, reject) => {
    const res = { status(code) { this.code = code; return this; }, json(data) { resolve({code:this.code || 200,data}); } };
    s.routes.get('POST /api/oci/resource-manager/stacks')({query:{configId:'selected'},body},res).catch(reject);
  });
  assert.equal(result.code, 200); assert.equal(result.data.data.id, 'stack'); assert.equal(stacks.length, 1);
  assert.equal(s.archiveEntries[0].options.name, 'main.tf.json'); assert.equal(s.archiveEntries[0].content, body.terraformConfig);
  assert.ok(Buffer.from(stacks[0].createStackDetails.configSource.zipFileBase64Encoded,'base64').includes(Buffer.from('main.tf.json')));
  assert.equal(stacks[0].createStackDetails.configSource.configSourceType, 'ZIP_UPLOAD');
});
test('real deployment REST path injects exactly one controller and preserves application ports', async () => {
  const s = server(); const result = await s.call();
  assert.equal(result.code, 200); assert.equal(s.requests.length, 1);
  const details = s.requests[0].createContainerInstanceDetails;
  assert.equal(details.containers.filter(c => c.displayName === CONTROLLER_NAME).length, 1);
  assert.equal(details.containers[0].displayName, 'nginx');
  assert.equal(details.freeformTags.nginx, '8080');
  assert.equal(details.containerRestartPolicy, 'ALWAYS');
  assert.equal(details.freeformTags.ciComposeRole, 'master');
  assert.equal(details.containers[0].isResourcePrincipalDisabled, false);
  assert.equal(details.freeformTags[principalTag], undefined);
  assert.equal(JSON.parse(details.containers[1].environmentVariables.CI_COMPOSE_AUTOSCALING).groupId, details.freeformTags.ciComposeGroup);
});
test('HA create sets resource principal access independently and carries the deployment tag to replicas', async () => {
  const s = server(), body = s.body();
  Object.assign(body.containers[0], { displayName: 'php', isResourcePrincipalDisabled: true });
  body.containers.push({ displayName: 'VaultReader', imageUrl: 'vaultreader:1', isResourcePrincipalDisabled: false },
    { displayName: 'LogWriter', imageUrl: 'logwriter:1', isResourcePrincipalDisabled: false });
  body.freeformTags = { php: '8080', owner: 'demo' };
  body.autoscaling.minReplicas = s.context.scope.configuration.projectResources.autoscaling.minReplicas = 2;
  const result = await s.call(body);
  assert.equal(result.code, 200, result.data.error);
  const master = s.requests[0].createContainerInstanceDetails;
  const expected = { php: true, VaultReader: false, LogWriter: false };
  assert.deepEqual(JSON.parse(master.freeformTags[principalTag]), expected);
  assert.equal(master.freeformTags.owner, 'demo');
  assert.equal(master.containers.find(container => container.displayName === CONTROLLER_NAME).isResourcePrincipalDisabled, false);
  const replica = childFromMaster(master, master.containers, 'retry-token', 'nginx 1 auto-scaled 1');
  for (const instance of [master, replica]) {
    assert.deepEqual(JSON.parse(instance.freeformTags[principalTag]), expected);
    for (const container of instance.containers) assert.equal(container.isResourcePrincipalDisabled, expected[container.displayName] ?? false);
  }
});

test('explicit false is tagged and invalid flags or metadata overflow never reach OCI create', async () => {
  const s = server();
  const standalone = s.body(); delete standalone.autoscaling;
  standalone.containers[0].isResourcePrincipalDisabled = false;
  assert.equal((await s.call(standalone)).code, 200);
  assert.deepEqual(JSON.parse(s.requests[0].createContainerInstanceDetails.freeformTags[principalTag]), { nginx: false });
  const invalid = s.body(); invalid.containers[0].isResourcePrincipalDisabled = 'false';
  assert.equal((await s.call(invalid)).code, 400);
  const tooLong = s.body(); tooLong.containers.push({ displayName: 'x'.repeat(250), imageUrl: 'example/image:1', isResourcePrincipalDisabled: true });
  assert.match((await s.call(tooLong)).data.error, /256 characters/);
  const tooMany = s.body(); tooMany.containers[0].isResourcePrincipalDisabled = true;
  for (let index = 0; index < 5; index++) tooMany.freeformTags[`custom${index}`] = 'keep';
  assert.equal((await s.call(tooMany)).code, 400);
  assert.equal(s.requests.length, 1);
});
test('region discovery requires region in the selected CLI profile and does not use SDK defaults', () => {
  for (const configured of ['us-phoenix-1',undefined]) {
    const s=server();s.context.regionConfig={region:configured};
    vm.runInContext('createOCIProvider = () => { throw new Error("SDK defaults must not be consulted"); }; readOCIConfig = () => regionConfig;',s.context);
    let status=200,data;
    s.routes.get('GET /api/oci/config/region')({query:{configPath:'/config',profile:'PHX'}},{status(code){status=code;return this;},json(value){data=value;}});
    assert.equal(status,configured?200:404);
    if(configured)assert.equal(data.region,configured);else assert.match(data.error,/Add region=.*\[PHX\]/);
  }
});
test('unsaved settings and manually copied controller/group metadata are rejected before creation', async () => {
  const s = server(); const body = s.body(); body.autoscaling.maxReplicas = 9;
  assert.equal((await s.call(body)).code, 409);
  const copied = s.body(); copied.freeformTags.ciComposeGroup = 'copied';
  assert.equal((await s.call(copied)).code, 400);
  assert.equal(s.requests.length, 0);
});
test('retired automatic IAM flag cannot create IAM resources during deployment', async () => {
  const s = server(); s.planned.automatePolicies = true;
  let iamCalls = 0;
  s.clients.identityClient.listRegionSubscriptions = async () => { iamCalls++; throw new Error('IAM must not be called'); };
  const body = s.body(); body.autoscaling.automatePolicies = true;
  const result = await s.call(body);
  assert.equal(result.code, 200); assert.equal(result.data.success, true);
  assert.equal(result.data.data.id, 'master-id'); assert.equal(s.requests.length, 1);
  assert.equal(iamCalls, 0);
  assert.equal(result.data.controllerPolicies, undefined);
  assert.equal(JSON.parse(s.requests[0].createContainerInstanceDetails.containers.find(c => c.displayName === CONTROLLER_NAME).environmentVariables.CI_COMPOSE_AUTOSCALING).automatePolicies, false);
});

test('REST master edit validates then queues rolling work without inline cloud mutations', async () => {
  const s = server(), create = s.body();
  create.containers[0].isResourcePrincipalDisabled = true;
  const initial = await s.call(create);
  const original = { ...s.requests[0].createContainerInstanceDetails, id: 'old', lifecycleState: 'ACTIVE' };
  const controller = original.containers.find(c => c.displayName === CONTROLLER_NAME);
  const app = original.containers[0];
  original.containers = [{ displayName: CONTROLLER_NAME, containerId: 'controller' }, { displayName: 'nginx', containerId: 'app' }];
  let etag = '1'; const mutations = [];
  Object.assign(s.clients.containerInstancesClient, {
    async getContainerInstance() { return { containerInstance: structuredClone(original), etag }; },
    async getContainer({ containerId }) { return { container: containerId === 'controller' ? controller : app }; },
    async updateContainerInstance(r) { mutations.push('retire'); original.freeformTags = r.updateContainerInstanceDetails.freeformTags; etag = '2'; },
    async stopContainerInstance() { mutations.push('stop'); original.lifecycleState = 'INACTIVE'; etag = '3'; },
    async listContainerInstances() { return { containerInstanceCollection: { items: [original] } }; }
  });
  const body = s.body(); delete body.autoscaling; body.redeployMasterId = 'old';
  body.containers[0].imageUrl = 'nginx:new';
  // A different saved template must not alter the current group's settings.
  s.planned.loadBalancer.backendPort = 9090;
  const bad = structuredClone(body); bad.freeformTags.nginx = '7070';
  assert.equal((await s.call(bad)).code, 400); assert.deepEqual(mutations, []);
  const result = await s.call(body);
  assert.equal(result.code, 202, result.data.error);
  assert.deepEqual(mutations, []);
  assert.equal(result.data.job.id, 'job');
  const request = { createContainerInstanceDetails: s.rollingPlans[0].details };
  assert.equal(request.createContainerInstanceDetails.freeformTags.ciComposeGroup, initial.data.data.freeformTags.ciComposeGroup);
  assert.equal(request.createContainerInstanceDetails.containers[0].imageUrl, 'nginx:new');
  assert.equal(request.createContainerInstanceDetails.containers[0].isResourcePrincipalDisabled, true);
  assert.deepEqual(JSON.parse(request.createContainerInstanceDetails.freeformTags[principalTag]), { nginx: true });
  assert.equal(JSON.parse(request.createContainerInstanceDetails.containers.at(-1).environmentVariables.CI_COMPOSE_AUTOSCALING).loadBalancer.backendPort, 8080);
  body.containers[0].isResourcePrincipalDisabled = false;
  assert.equal((await s.call(body)).code, 202);
  assert.deepEqual(JSON.parse(s.rollingPlans.at(-1).details.freeformTags[principalTag]), { nginx: false });
  assert.equal(s.rollingPlans.at(-1).details.containers[0].isResourcePrincipalDisabled, false);
});

test('removed Auto-scaling intent queues a controller-free standalone job; missing intent cannot remove a group', async () => {
  const s=server();await s.call();
  const original={...s.requests[0].createContainerInstanceDetails,id:'old',lifecycleState:'ACTIVE'};
  const controller=original.containers.find(c=>c.displayName===CONTROLLER_NAME);
  original.containers=[{displayName:CONTROLLER_NAME,containerId:'controller'}];
  Object.assign(s.clients.containerInstancesClient,{
    async getContainerInstance(){return {containerInstance:structuredClone(original),etag:'current'};},
    async getContainer(){return {container:controller};},
    async listContainerInstances(){return {containerInstanceCollection:{items:[original]}};}
  });
  const body=s.body();delete body.autoscaling;body.redeployMasterId='old';body.removeAutoscaling=true;
  assert.equal((await s.call(body)).code,409);
  vm.runInContext('delete scope.configuration.projectResources.autoscaling',s.context);
  assert.equal((await s.call(body)).code,409,'empty local settings alone do not authorize removal');
  vm.runInContext('scope.configuration.projectResources.removeAutoscaling = true',s.context);
  const result=await s.call(body);assert.equal(result.code,202,result.data.error);
  const plan=s.rollingPlans.at(-1);assert.equal(plan.kind,'detach');assert.equal(plan.context.adapter.settings.groupId,original.freeformTags.ciComposeGroup);
  assert.equal(plan.details.containers.some(c=>c.displayName===CONTROLLER_NAME),false);
  assert.equal(plan.details.freeformTags.ciComposeGroup,undefined);assert.equal(s.requests.length,1,'no inline create or delete');
});

test('generic Delete cannot remove a managed master or replica, including the retired preserve-children bypass',async()=>{
  const s=server();let mutations=0;
  s.clients.containerInstancesClient.deleteContainerInstance=async()=>{mutations++;};
  for(const role of ['master','child']){
    s.clients.containerInstancesClient.getContainerInstance=async()=>({containerInstance:{id:'member',freeformTags:{ciComposeGroup:'group',ciComposeRole:role}}});
    let code=200,data;
    await s.routes.get('DELETE /api/oci/container-instances/:instanceId')({params:{instanceId:'member'},query:{preserveAutoscalingChildren:'true'}},{status(c){code=c;return this;},json(v){data=v;}});
    assert.equal(code,409);assert.match(data.error,/whole group/);
  }
  assert.equal(mutations,0);
});

test('master Edit Save applies the reviewed scaling policy to the replacement controller while retaining its LB and readiness', async () => {
  const s = server(); await s.call();
  const original = { ...s.requests[0].createContainerInstanceDetails, id: 'old', lifecycleState: 'ACTIVE' };
  const controller = original.containers.find(c => c.displayName === CONTROLLER_NAME);
  const deployed = JSON.parse(controller.environmentVariables.CI_COMPOSE_AUTOSCALING);
  original.containers = [{ displayName: CONTROLLER_NAME, containerId: 'controller' }];
  Object.assign(s.clients.containerInstancesClient, {
    async getContainerInstance() { return { containerInstance: structuredClone(original), etag: 'current' }; },
    async getContainer() { return { container: controller }; }
  });
  s.planned.signal = { ...s.planned.signal, path: '/work', thresholdMs: 350, consecutiveWindows: 2, minRequests: 25, timeoutMs: 6000 };
  s.planned.cooldownSeconds = 60; s.planned.minReplicas = 2; s.planned.maxReplicas = 4;
  // The saved policy must not accidentally overwrite deployed networking/readiness.
  s.planned.loadBalancer.create.subnetIds = ['different-subnet']; s.planned.health.path = '/other-ready';
  const body = s.body(); delete body.autoscaling; body.redeployMasterId = 'old';
  body.autoscalingBounds = { minReplicas: 2, maxReplicas: 4, scaleOutEnabled: true, drainSeconds: s.planned.rollingUpdate.drainSeconds };
  body.autoscalingPolicy = { signal: structuredClone(s.planned.signal), cooldownSeconds: 60 };
  for (const change of [p => p.signal.path = '/', p => p.cooldownSeconds = 300, p => p.signal.extra = true]) {
    const stale = structuredClone(body); change(stale.autoscalingPolicy);
    assert.equal((await s.call(stale)).code, 409);
    assert.equal(s.rollingPlans.length, 0);
  }
  const result = await s.call(body); assert.equal(result.code, 202, result.data.error);
  const plan = s.rollingPlans.at(-1);
  const updated = JSON.parse(plan.details.containers.find(c => c.displayName === CONTROLLER_NAME).environmentVariables.CI_COMPOSE_AUTOSCALING);
  assert.deepEqual(updated.signal, s.planned.signal);
  assert.equal(updated.cooldownSeconds, 60); assert.equal(updated.minReplicas, 2); assert.equal(updated.maxReplicas, 4);
  assert.deepEqual(updated.loadBalancer, deployed.loadBalancer); assert.deepEqual(updated.health, deployed.health);
  assert.equal(updated.groupId, deployed.groupId);
  assert.equal(s.requests.length, 1, 'only the initial create runs inline; replacement belongs to rolling job');
});

test('generic individual Stop and Restart reject managed masters and children before issuing any power calls', async () => {
  const s = server(); let mutations = 0;
  s.clients.containerInstancesClient.stopContainerInstance = async () => { mutations++; };
  s.clients.containerInstancesClient.restartContainerInstance = async () => { mutations++; };
  for (const role of ['master', 'child']) for (const action of ['stop', 'restart']) {
    s.clients.containerInstancesClient.getContainerInstance = async () => ({ containerInstance: { id: 'member', freeformTags: { ciComposeGroup: 'group', ciComposeRole: role } } });
    let code = 200; let data;
    await s.routes.get(`POST /api/oci/container-instances/:instanceId/${action}`)({ params: { instanceId: 'member' }, query: {} }, {
      status(value) { code = value; return this; }, json(value) { data = value; }
    });
    assert.equal(code, 409); assert.match(data.error, /Stop group or Restart group/);
  }
  assert.equal(mutations, 0);
});

function configureGatewayFixture(s) {
  s.context.scope.configuration.projectResources.apiGateway = { displayName: 'nginx API', subnetId: 'subnet', endpointType: 'PUBLIC', pathPrefix: '/',
    routes: [{ path: '/{path*}', methods: ['GET'], backend: { type: 'HTTP_BACKEND', instanceId: 'CURRENT_DEPLOYMENT', port: 8080, readTimeoutInSeconds: 30 } }] };
  s.context.gatewayCalls = [];
  vm.runInContext("gatewayLifecycle.enqueue = input => { gatewayCalls.push(input); return { id: 'gateway-operation', status: 'running' }; }; gatewayLifecycle.wait = async record => { gatewayCalls.push({ waited: record.id }); };", s.context);
}
test('CI Create automatically queues the saved Gateway template using the newly created master and its LB', async () => {
  const s = server(); configureGatewayFixture(s);
  const result = await s.call(); assert.equal(result.code, 200, result.data.error);
  assert.equal(result.data.gatewayOperation.id, 'gateway-operation');
  const gateway = s.context.gatewayCalls[0]; assert.equal(gateway.instance.id, 'master-id');
  assert.equal(gateway.settings.routes[0].backend.containerName, 'nginx');
  assert.equal(gateway.settings.routes[0].backend.instanceId, 'CURRENT_DEPLOYMENT');
  assert.equal(gateway.groupSettings.groupId, s.requests[0].createContainerInstanceDetails.freeformTags.ciComposeGroup);
});
test('Gateway template mismatches fail before any CI creation', async () => {
  const s = server(); configureGatewayFixture(s); s.context.scope.configuration.projectResources.apiGateway.routes[0].backend.port = 9090;
  const result = await s.call(); assert.equal(result.data.success, false); assert.match(result.data.error, /configured port/);
  assert.equal(s.requests.length, 0); assert.equal(s.context.gatewayCalls.length, 0);
});
test('standalone Stop and Delete finish Gateway lifecycle changes before mutating the CI', async () => {
  for (const action of ['stop','delete']) {
    const s = server(); configureGatewayFixture(s);
    s.clients.containerInstancesClient.getContainerInstance = async () => ({ containerInstance: { id: 'standalone', displayName: 'nginx 1', compartmentId: 'compartment', freeformTags: {} } });
    s.clients.containerInstancesClient[action === 'stop' ? 'stopContainerInstance' : 'deleteContainerInstance'] = async () => { assert.equal(s.context.gatewayCalls[1].waited, 'gateway-operation'); };
    let data;
    const route = s.routes.get(action === 'stop' ? 'POST /api/oci/container-instances/:instanceId/stop' : 'DELETE /api/oci/container-instances/:instanceId');
    await route({ query: { configId: 'selected' }, params: { instanceId: 'standalone' } }, { json: value => { data = value; }, status() { return this; } });
    assert.equal(data.success, true, data.error); assert.equal(s.context.gatewayCalls[0].action, action);
  }
});

test('CI Create validates all Gateway templates and returns every operation ID', async () => {
  const s = server(); configureGatewayFixture(s);
  const template = s.context.scope.configuration.projectResources.apiGateway;
  s.context.scope.configuration.projectResources.apiGateway = [{ ...template, id: 'first' }, { ...template, id: 'second', displayName: 'Second API' }];
  vm.runInContext("gatewayLifecycle.enqueue = input => { gatewayCalls.push(input); return {id:'one', ids:['one','two'], status:'running'}; }", s.context);
  const result = await s.call(); assert.equal(result.code, 200, result.data.error);
  assert.deepEqual(Array.from(result.data.gatewayOperation.ids), ['one', 'two']);
  assert.equal(s.context.gatewayCalls[0].settings.length, 2);
  s.context.scope.configuration.projectResources.apiGateway[1].routes = [{ ...template.routes[0], backend: { ...template.routes[0].backend, port: 9090 } }];
  const failed = await s.call(); assert.equal(failed.data.success, false);
  assert.equal(s.requests.length, 1, 'Invalid second Gateway must fail before creating another CI');
});

test('standalone Edit Save sends the complete deployment tag map on every container', async () => {
  const s = server();
  s.clients.containerInstancesClient.getContainerInstance = async () => ({
    containerInstance: { id: 'old', displayName: 'nginx 1', compartmentId: 'compartment', freeformTags: {}, lifecycleState: 'ACTIVE' }
  });
  const payload = s.body();
  delete payload.autoscaling;
  payload.replacesInstanceId = 'old';
  payload.freeformTags = { architecture: 'x86', nginx: '8080', volumes: 'logs:/var/log/nginx' };
  payload.containers = [
    { displayName: 'nginx', imageUrl: 'nginx:latest', isResourcePrincipalDisabled: true },
    { displayName: 'OsReader', imageUrl: 'osreader:1', isResourcePrincipalDisabled: false },
    { displayName: 'LogWriter', imageUrl: 'logwriter:1', isResourcePrincipalDisabled: false }
  ];
  const result = await s.call(payload);
  assert.equal(result.code, 202, result.data.error);
  const { createContainerInstanceDetails: details } = s.requests[0];
  assert.deepEqual({ ...details.freeformTags }, {
    ...payload.freeformTags, [principalTag]: '{"nginx":true,"OsReader":false,"LogWriter":false}'
  });
  for (const [index, container] of details.containers.entries()) {
    assert.deepEqual({ ...container.freeformTags }, { ...details.freeformTags });
    assert.equal(container.definedTags, undefined);
    assert.equal(container.isResourcePrincipalDisabled, payload.containers[index].isResourcePrincipalDisabled);
  }
});

test('standalone Edit Save returns 202 and a durable server operation without waiting for Gateway or deleting inline', async () => {
  const s = server(); configureGatewayFixture(s);
  const old = { id: 'old', displayName: 'nginx 1', compartmentId: 'compartment', freeformTags: {}, lifecycleState: 'ACTIVE' };
  s.clients.containerInstancesClient.getContainerInstance = async () => ({ containerInstance: old });
  const payload = s.body(); payload.replacesInstanceId = 'old';
  const result = await s.call(payload);
  assert.equal(result.code, 202, result.data.error);
  assert.equal(result.data.replacementOperation.sourceId, 'old');
  assert.equal(result.data.replacementOperation.replacementId, 'master-id');
  assert.equal(result.data.replacementOperation.status, 'running');
  assert.equal(s.context.gatewayCalls.length, 1, 'No inline Gateway wait');
  assert.equal(s.requests.length, 1);
  let status;
  await s.routes.get('GET /api/replacements')({ query: { configId: 'selected' } }, { json: value => { status = value; } });
  assert.equal(status.operations[0].id, result.data.replacementOperation.id);
  s.clients.containerInstancesClient.listContainerInstances = async () => ({ containerInstanceCollection: { items: [old, { ...old, id: 'master-id' }] } });
  vm.runInContext("gatewayLifecycle.list = () => [{ instanceId: 'master-id', status: 'running', action: 'apply' }];", s.context);
  let listed;
  await s.routes.get('GET /api/oci/container-instances')({ query: { configId: 'selected', compartmentId: 'compartment' } }, { json: value => { listed = value; }, status() { return this; } });
  assert.equal(listed.data[0].replacementOperation.phase, 'creating');
  assert.equal(listed.data[1].replacementOperation.id, result.data.replacementOperation.id);
  assert.equal(listed.data[0].gatewayOperation, undefined);
  assert.equal(listed.data[1].gatewayOperation.status, 'running');
  const second = await s.call(payload);
  assert.equal(second.data.success, false); assert.match(second.data.error, /already running/);
  assert.equal(s.requests.length, 1, 'Repeated Save cannot create another replacement');
});

test('CI create accepts independent APIGW ports alongside LB and an optional LB route', async () => {
  const s = server(), payload = s.body();
  payload.containers.push({ displayName: 'metrics', imageUrl: 'metrics:latest' });
  payload.freeformTags.metrics = '9090';
  s.context.scope.configuration.projectResources.apiGateway = {
    displayName: 'Independent API', subnetId: 'subnet', pathPrefix: '/',
    routes: [
      { path: '/metrics', methods: ['GET'], backend: { type: 'HTTP_BACKEND', instanceId: 'CURRENT_DEPLOYMENT', port: 9090 } },
      { path: '/app', methods: ['GET'], backend: { type: 'HTTP_BACKEND', instanceId: 'DEPLOYMENT_LB' } }
    ]
  };
  const result = await s.call(payload);
  assert.equal(result.code, 200, JSON.stringify(result.data));
  assert.equal(s.requests.length, 1);
  assert.ok(result.data.gatewayOperation);
});

test('Edit enabling LB passes the standalone source CI to Gateway reconciliation', async () => {
  const s = server(); configureGatewayFixture(s);
  s.clients.containerInstancesClient.getContainerInstance = async () => ({ containerInstance: { id: 'old', displayName: 'nginx 1', compartmentId: 'compartment', freeformTags: {} } });
  const payload = s.body(); payload.replacesInstanceId = 'old';
  const result = await s.call(payload);
  assert.equal(result.code, 202, JSON.stringify(result.data));
  assert.equal(s.context.gatewayCalls[0].replacesInstanceId, 'old');
  assert.ok(s.context.gatewayCalls[0].instance.freeformTags.ciComposeGroup);
});
