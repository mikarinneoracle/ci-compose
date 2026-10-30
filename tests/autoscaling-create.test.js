'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { normalizeSettings, CONTROLLER_NAME } = require('../server/autoscaling/model');
function server() {
  const routes = new Map(); const requests = [];
  const app = { use() {}, listen() {}, get(p, h) { routes.set(`GET ${p}`, h); }, post(p, h) { routes.set(`POST ${p}`, h); }, put() {}, delete() {} };
  const file = path.join(__dirname, '../server.js'); const realRequire = createRequire(file);
  const express = Object.assign(() => app, { json() {}, static() {} });
  const planned = normalizeSettings({ enabled: true, region: 'us-phoenix-1', compartmentId: 'compartment',
    loadBalancer: { type: 'lb', id: 'ocid1.loadbalancer.oc1.phx.example', containerName: 'nginx', backendPort: 8080 } });
  const clients = {
    identityClient: { async listAvailabilityDomains() { return { items: [{ name: 'AD-1' }] }; } },
    virtualNetworkClient: { async getSubnet() { return { subnet: { prohibitPublicIpOnVnic: true } }; } },
    containerInstancesClient: { async createContainerInstance(request) { requests.push(request); return { containerInstance: { ...request.createContainerInstanceDetails, id: 'master-id' } }; } }
  };
  const context = vm.createContext({
    require(name) { if (name === 'express') return express; if (name.startsWith('oci-')) return {}; return realRequire(name); },
    __dirname: path.dirname(file), process, console: { error() {} },
    clients, planned, scope: { compartmentId: 'compartment', configuration: { config: { region: 'us-phoenix-1' }, projectResources: { autoscaling: planned } } }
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
  return { requests, planned, clients, context, body, call };
}
test('real deployment REST path injects exactly one controller and preserves application ports', async () => {
  const s = server(); const result = await s.call();
  assert.equal(result.code, 200); assert.equal(s.requests.length, 1);
  const details = s.requests[0].createContainerInstanceDetails;
  assert.equal(details.containers.filter(c => c.displayName === CONTROLLER_NAME).length, 1);
  assert.equal(details.containers[0].displayName, 'nginx');
  assert.equal(details.freeformTags.nginx, '8080');
  assert.equal(details.containerRestartPolicy, 'ALWAYS');
  assert.equal(details.freeformTags.ciComposeRole, 'master');
  assert.equal(JSON.parse(details.containers[1].environmentVariables.CI_COMPOSE_AUTOSCALING).groupId, details.freeformTags.ciComposeGroup);
});
test('unsaved settings and manually copied controller/group metadata are rejected before creation', async () => {
  const s = server(); const body = s.body(); body.autoscaling.maxReplicas = 9;
  assert.equal((await s.call(body)).code, 409);
  const copied = s.body(); copied.freeformTags.ciComposeGroup = 'copied';
  assert.equal((await s.call(copied)).code, 400);
  assert.equal(s.requests.length, 0);
});
test('failed IAM bootstrap reports a successful master plus warning without retrying deployment creation', async () => {
  const s = server(); s.planned.automatePolicies = true;
  s.clients.identityClient.listRegionSubscriptions = async () => { const e = new Error('Not authorized'); e.statusCode = 403; throw e; };
  const body = s.body(); body.autoscaling.automatePolicies = true;
  const result = await s.call(body);
  assert.equal(result.code, 200); assert.equal(result.data.success, true);
  assert.equal(result.data.data.id, 'master-id'); assert.equal(s.requests.length, 1);
  assert.match(result.data.warnings[0], /Master created/);
});
