'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { normalizeSettings, resolveSpecification } = require('./model');
const CONFIG = 'ciComposeConfiguration', OWNER = 'ciComposeDeployment';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function collect(client, method, field, params) {
  const items = []; let page;
  do { const response = await client[method]({ ...params, page }); items.push(...(response[field]?.items || [])); page = response.opcNextPage; } while (page);
  return items;
}
function matches(actual, expected) {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((value, i) => matches(actual[i], value));
  if (expected && typeof expected === 'object') return actual && Object.entries(expected).every(([key, value]) => matches(actual[key], value));
  return actual === expected;
}
function validateTemplate(settings, details) {
  settings = normalizeSettings(settings);
  if (!settings) return null;
  const ports = require('../../public/js/container-port-tags');
  for (const route of settings.routes) {
    const backend = route.backend;
    const container = (details.containers || []).find(c => backend.containerName ? c.displayName === backend.containerName : Number(ports.port(details.freeformTags, c.displayName)) === backend.port);
    if (!container || !Number(ports.port(details.freeformTags, container.displayName))) throw new Error('API Gateway routes must select a configured port/container in this deployment');
    backend.containerName = container.displayName;
    backend.port = Number(ports.port(details.freeformTags, container.displayName));
    backend.instanceId = 'CURRENT_DEPLOYMENT';
  }
  return settings;
}
class DeploymentGateways {
  constructor({ directory = path.join(__dirname, '../../.ci-compose/api-gateways'), getConfiguration, createContext, delay = sleep, schedule = setImmediate }) {
    Object.assign(this, { directory, getConfiguration, createContext, delay, schedule });
    this.records = new Map(); this.running = new Map();
    if (fs.existsSync(directory)) for (const name of fs.readdirSync(directory).filter(n => /^[a-f0-9-]{36}\.json$/.test(n))) {
      const record = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
      if (`${record.id}.json` !== name) throw new Error('Invalid API Gateway checkpoint');
      this.records.set(record.id, record);
      if (record.status === 'running') schedule(() => this.run(record.id));
    }
  }
  persist(record) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, `${record.id}.json`);
    fs.writeFileSync(file + '.tmp', JSON.stringify(record), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
    this.records.set(record.id, record);
  }
  list(configId) { return [...this.records.values()].filter(r => r.configId === configId).map(r => ({ id: r.id, instanceId: r.instanceId, name: r.name, groupId: r.groupId, status: r.status, action: r.action, error: r.error, endpoint: r.endpoint, message: r.message })); }
  find(configId, instanceId, groupId) { return [...this.records.values()].find(r => r.configId === configId && r.action !== 'deleted' && (groupId ? r.groupId === groupId : r.instanceId === instanceId)); }
  enqueue({ configuration, instance, settings, replacesInstanceId, groupSettings, action = 'apply' }) {
    const groupId = instance.freeformTags?.ciComposeGroup;
    let record = this.find(configuration.id, replacesInstanceId || instance.id, groupId);
    if (!record && (!settings || action !== 'apply')) return null;
    if (record?.status === 'running') {
      if (['stop','delete'].includes(action) && record.action !== 'delete') {
        record.nextAction = action; this.persist(record); return record;
      }
      throw new Error('An API Gateway operation is pending for this deployment. Wait before editing or changing power state.');
    }
    if (!record) record = { id: randomUUID(), configId: configuration.id, compartmentId: configuration.config.compartmentId, region: configuration.config.region };
    const desired = settings === undefined ? record.deployedSettings || record.settings : normalizeSettings(settings);
    record = { ...record, instanceId: instance.id, groupId: groupId || null, name: instance.displayName,
      settings: action === 'apply' ? desired : record.deployedSettings || record.settings,
      groupSettings: groupSettings === undefined ? record.groupSettings : groupSettings, action: action === 'apply' && !desired ? 'delete' : action,
      status: 'running', error: null, message: 'Waiting for deployment resources' };
    this.persist(record); this.schedule(() => this.run(record.id)); return record;
  }
  async wait(record) {
    if (!record) return;
    await this.run(record.id);
    const current = this.records.get(record.id);
    if (current.status === 'failed') throw new Error(current.error);
  }
  run(id) {
    if (this.running.has(id)) return this.running.get(id);
    const record = this.records.get(id);
    if (!record || record.status !== 'running') return Promise.resolve();
    const promise = (async () => {
      while (true) {
        try { await this.process(record); }
        catch (error) {
          if (!record.nextAction) { record.status = 'failed'; record.error = error.message; record.message = 'API Gateway operation failed. Correct the issue and use CI Edit → Save.'; this.persist(record); return; }
        }
        if (!record.nextAction) return;
        record.action = record.nextAction; delete record.nextAction;
        record.settings = record.deployedSettings || record.settings;
        record.status = 'running'; record.error = null; this.persist(record);
      }
    })().finally(() => this.running.delete(id));
    this.running.set(id, promise); return promise;
  }
  async process(record) {
    const configuration = this.getConfiguration(record.configId);
    if (!configuration || configuration.config.compartmentId !== record.compartmentId || configuration.config.region !== record.region) throw new Error('API Gateway configuration scope changed');
    const ctx = this.createContext(configuration, record.groupSettings);
    const { gateway: client, ci, network } = ctx;
    const wait = async (label, read) => {
      record.message = label; this.persist(record);
      for (let attempt = 0; attempt < 300; attempt++) {
        if (record.nextAction) throw new Error('Gateway operation superseded by CI lifecycle action');
        const result = await read(); if (result) return result; await this.delay(2000);
      }
      throw new Error(`${label} timed out; inspect resources before retrying CI Edit → Save`);
    };
    const owned = item => item.compartmentId === record.compartmentId && item.freeformTags?.[CONFIG] === record.configId && item.freeformTags?.[OWNER] === record.id;
    const resources = async () => {
      const params = { compartmentId: record.compartmentId };
      const [gateways, deployments] = await Promise.all([collect(client, 'listGateways', 'gatewayCollection', params), collect(client, 'listDeployments', 'deploymentCollection', params)]);
      const select = items => { const matches = items.filter(i => owned(i) && i.lifecycleState !== 'DELETED'); if (matches.length > 1) throw new Error('Duplicate owned gateway resources'); return matches[0]; };
      return { gateway: select(gateways), deployment: select(deployments) };
    };
    let { gateway, deployment } = await resources();
    if (['stop','delete'].includes(record.action) && record.deploymentCreateRequested && !record.deploymentDeleteRequested && !deployment) {
      deployment = await wait('Discovering accepted API deployment creation', async () => (await resources()).deployment);
    }
    if (record.action === 'delete' && record.gatewayCreateRequested && !record.gatewayDeleteRequested && !gateway) {
      gateway = await wait('Discovering accepted API Gateway creation', async () => (await resources()).gateway);
    }
    const absent = async fn => { try { return await fn(); } catch (e) { if (e.statusCode !== 404) throw e; return null; } };
    if (record.action === 'delete') {
      if (deployment) {
        if (deployment.lifecycleState !== 'DELETING') {
          const current = await client.getDeployment({ deploymentId: deployment.id });
          if (!owned(current.deployment) || !current.etag) throw new Error('API deployment ownership or ETag changed before deletion');
          record.deploymentDeleteRequested = true; this.persist(record);
          await client.deleteDeployment({ deploymentId: deployment.id, ifMatch: current.etag });
        }
        await wait('Deleting API deployment', async () => { const r = await absent(() => client.getDeployment({ deploymentId: deployment.id })); return !r || r.deployment.lifecycleState === 'DELETED'; });
      }
      if (gateway) {
        if (gateway.lifecycleState !== 'DELETING') {
          const current = await client.getGateway({ gatewayId: gateway.id });
          if (!owned(current.gateway) || !current.etag) throw new Error('API Gateway ownership or ETag changed before deletion');
          record.gatewayDeleteRequested = true; this.persist(record);
          await client.deleteGateway({ gatewayId: gateway.id, ifMatch: current.etag });
        }
        await wait('Deleting API Gateway', async () => { const r = await absent(() => client.getGateway({ gatewayId: gateway.id })); return !r || r.gateway.lifecycleState === 'DELETED'; });
      }
      record.action = 'deleted'; record.endpoint = null;
    } else {
      let specification;
      if (record.action === 'stop') {
        if (!deployment) { record.status = 'complete'; record.message = 'Deployment stopped'; this.persist(record); return; }
        specification = { routes: record.settings.routes.map(r => ({ path: r.path, methods: r.methods, backend: { type: 'STOCK_RESPONSE_BACKEND', status: 503, body: 'Deployment stopped', headers: [{ name: 'Content-Type', value: 'text/plain' }] } })) };
      } else {
        const instance = await wait('Waiting for ACTIVE Container Instance', async () => {
          const { containerInstance: i } = await ci.getContainerInstance({ containerInstanceId: record.instanceId });
          if (i.compartmentId !== record.compartmentId || ['DELETED','DELETING','FAILED'].includes(i.lifecycleState)) throw new Error('Gateway backend is unavailable or outside its scope');
          return i.lifecycleState === 'ACTIVE' ? i : false;
        });
        const settings = structuredClone(record.settings);
        settings.routes.forEach(r => { r.backend.instanceId = instance.id; });
        specification = await resolveSpecification(settings, { ci, network, compartmentId: record.compartmentId });
        if (record.groupSettings && ctx.loadBalancerUrl) {
          const url = await wait('Waiting for the deployment load balancer', () => ctx.loadBalancerUrl(record.groupSettings));
          specification.routes.forEach(r => { const backendPath = r.backend.url.slice(r.backend.url.indexOf('/', 7)); r.backend.url = url + backendPath; });
        }
      }
      const tags = { [CONFIG]: record.configId, [OWNER]: record.id };
      if (!gateway) {
        if (record.action === 'stop') throw new Error('Owned gateway is missing');
        record.gatewayCreateRequested = true; this.persist(record);
        await client.createGateway({ opcRetryToken: record.id, createGatewayDetails: { compartmentId: record.compartmentId, displayName: `${record.name} API`, subnetId: record.settings.subnetId, endpointType: record.settings.endpointType, freeformTags: tags } });
      }
      gateway = await wait('Waiting for ACTIVE API Gateway', async () => {
        const r = (await resources()).gateway;
        if (r?.lifecycleState === 'FAILED') throw new Error('API Gateway creation failed');
        return r?.lifecycleState === 'ACTIVE' ? r : false;
      });
      if (gateway.subnetId !== record.settings.subnetId || gateway.endpointType !== record.settings.endpointType) throw new Error('An existing gateway subnet/visibility cannot be changed through CI Edit → Save');
      if (deployment) {
        const current = await wait('Waiting for API deployment', async () => { const r = await client.getDeployment({ deploymentId: deployment.id }); if (r.deployment.lifecycleState === 'FAILED') throw new Error('API deployment failed'); return r.deployment.lifecycleState === 'ACTIVE' ? r : false; });
        if (!owned(current.deployment) || current.deployment.gatewayId !== gateway.id || !current.etag) throw new Error('API deployment ownership or ETag changed');
        if (current.deployment.pathPrefix !== record.settings.pathPrefix) throw new Error('An existing API path prefix cannot be changed here');
        if (!matches(current.deployment.specification, specification)) await client.updateDeployment({ deploymentId: deployment.id, ifMatch: current.etag, updateDeploymentDetails: { specification } });
      } else {
        record.deploymentCreateRequested = true; this.persist(record);
        await client.createDeployment({ opcRetryToken: record.id, createDeploymentDetails: { compartmentId: record.compartmentId, gatewayId: gateway.id, displayName: record.name, pathPrefix: record.settings.pathPrefix, specification, freeformTags: tags } });
      }
      deployment = await wait('Waiting for ACTIVE API routes', async () => {
        const summary = (await resources()).deployment;
        if (summary?.lifecycleState === 'FAILED') throw new Error('API deployment failed');
        if (!summary || summary.lifecycleState !== 'ACTIVE') return false;
        const { deployment: current } = await client.getDeployment({ deploymentId: summary.id });
        if (!owned(current)) throw new Error('API deployment ownership changed');
        return current.lifecycleState === 'ACTIVE' && matches(current.specification, specification) ? current : false;
      });
      record.endpoint = deployment.endpoint;
    }
    if (record.action === 'apply') record.deployedSettings = structuredClone(record.settings);
    record.status = 'complete'; record.message = record.action === 'stop' ? 'Stopped: API routes return 503; gateway retained' : record.action === 'deleted' ? 'Gateway and API deployment deleted' : 'API routes active'; this.persist(record);
  }
}
module.exports = { DeploymentGateways, validateTemplate, collect };
