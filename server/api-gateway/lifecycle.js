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
function validateTemplate(settings, details, { loadBalancer, replacesInstanceId, replacedInstanceIds = [] } = {}) {
  if (Array.isArray(settings)) return require('./model').normalizeTemplates(settings).map(s => validateTemplate(s, details, { loadBalancer, replacesInstanceId, replacedInstanceIds }));
  settings = normalizeSettings(settings);
  if (!settings) return null;
  const ports = require('../../public/js/container-port-tags');
  for (const route of settings.routes) {
    const backend = route.backend;
    if (backend.instanceId === 'DEPLOYMENT_LB') {
      if (!loadBalancer) throw new Error('Configure deployment load balancing before selecting its listener');
      continue;
    }
    if (backend.instanceId !== 'CURRENT_DEPLOYMENT' && backend.instanceId !== replacesInstanceId && !replacedInstanceIds.includes(backend.instanceId)) continue;
    const container = (details.containers || []).find(c => backend.containerName ? c.displayName === backend.containerName : Number(ports.port(details.freeformTags, c.displayName)) === backend.port);
    if (!container || !Number(ports.port(details.freeformTags, container.displayName))) throw new Error('API Gateway routes must select a configured port/container in this deployment');
    backend.containerName = container.displayName;
    backend.port = Number(ports.port(details.freeformTags, container.displayName));
    backend.instanceId = 'CURRENT_DEPLOYMENT';
  }
  return settings;
}
class DeploymentGateways {
  constructor({ directory = path.join(__dirname, '../../.ci-compose/api-gateways'), getConfiguration, createContext, delay = sleep, schedule = setImmediate, logger = console }) {
    Object.assign(this, { directory, getConfiguration, createContext, delay, schedule, logger });
    this.records = new Map(); this.running = new Map();
    if (fs.existsSync(directory)) for (const name of fs.readdirSync(directory).filter(n => /^[a-f0-9-]{36}\.json$/.test(n))) {
      const record = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
      if (`${record.id}.json` !== name) throw new Error('Invalid API Gateway checkpoint');
      record.createdAt ||= fs.statSync(path.join(directory, name)).mtime.toISOString();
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
  list(configId) { return [...this.records.values()].filter(r => r.configId === configId).map(r => ({ id: r.id, createdAt: r.createdAt, instanceId: r.instanceId, name: r.name, templateId: r.templateId || 'default', gatewayName: r.settings?.displayName || r.deployedSettings?.displayName, groupId: r.groupId, status: r.status, action: r.action, error: r.error, endpoint: r.endpoint, routePath: r.deployedSettings?.routes?.[0]?.path, message: r.message })); }
  matching(configId, instanceId, groupId) {
    return [...this.records.values()].filter(r => r.configId === configId && !['deleted', 'retained'].includes(r.action) && (r.instanceId === instanceId || groupId && r.groupId === groupId));
  }
  find(configId, instanceId, groupId, templateId) {
    const records = this.matching(configId, instanceId, groupId);
    return templateId === undefined ? records.find(r => r.status === 'running') || records[0] : records.find(r => (r.templateId || 'default') === templateId);
  }
  enqueue(input) {
    const { configuration, instance, replacesInstanceId, settings, action = 'apply' } = input;
    const existing = this.matching(configuration.id, replacesInstanceId || instance.id, instance.freeformTags?.ciComposeGroup);
    if (action === 'apply' && existing.some(r => r.status === 'running')) throw new Error('An API Gateway operation is pending for this deployment. Wait before editing.');
    const desired = action === 'apply' && settings !== undefined
      ? (settings == null ? [] : [].concat(require('./model').normalizeTemplates(settings)))
      : existing.map(r => ({ ...(r.deployedSettings || r.settings), id: r.templateId || 'default' }));
    const records = desired.map(template => this.enqueueOne({ ...input, settings: template, templateId: template.id || 'default', action }));
    if (action === 'apply' && settings !== undefined) for (const record of existing) {
      if (!desired.some(t => (t.id || 'default') === (record.templateId || 'default'))) records.push(this.enqueueOne({ ...input, settings: null, templateId: record.templateId || 'default' }));
    }
    const operations = records.filter(Boolean);
    return operations.length > 1 ? { id: operations[0].id, ids: operations.map(r => r.id), status: 'running' } : operations[0] || null;
  }
  enqueueOne({ configuration, instance, settings, replacesInstanceId, groupSettings, action = 'apply', templateId = 'default' }) {
    const groupId = instance.freeformTags?.ciComposeGroup;
    let record = this.find(configuration.id, replacesInstanceId || instance.id, groupId, templateId);
    if (!record && (!settings || action !== 'apply')) return null;
    if (record?.status === 'running') {
      if (['stop','delete'].includes(action) && record.action !== 'delete') {
        record.nextAction = action; this.persist(record); return record;
      }
      throw new Error('An API Gateway operation is pending for this deployment. Wait before editing or changing power state.');
    }
    if (!record) record = { id: randomUUID(), createdAt: new Date().toISOString(), configId: configuration.id, compartmentId: configuration.config.compartmentId, region: configuration.config.region };
    const replacedInstanceIds = [...new Set([...(record.replacedInstanceIds || []), ...(replacesInstanceId ? [replacesInstanceId] : []), ...(record.instanceId && record.instanceId !== instance.id ? [record.instanceId] : [])])];
    const desired = structuredClone(settings === undefined ? record.deployedSettings || record.settings : normalizeSettings(settings));
    // A selected original CI follows its replacement; unrelated explicit CIs stay fixed.
    for (const route of desired?.routes || []) {
      if (replacedInstanceIds.includes(route.backend.instanceId)) route.backend.instanceId = 'CURRENT_DEPLOYMENT';
    }
    record = { ...record, replacedInstanceIds, templateId, instanceId: instance.id, groupId: groupId || null, name: instance.displayName,
      settings: action === 'apply' ? desired : record.deployedSettings || record.settings,
      groupSettings: groupSettings === undefined ? record.groupSettings : groupSettings, action: action === 'apply' && !desired ? 'delete' : action,
      status: 'running', error: null, message: 'Waiting for deployment resources' };
    this.persist(record); this.schedule(() => this.run(record.id)); return record;
  }
  async wait(record) {
    if (!record) return;
    if (record.ids) {
      const results = await Promise.allSettled(record.ids.map(id => this.wait(this.records.get(id))));
      const failure = results.find(r => r.status === 'rejected');
      if (failure) throw failure.reason;
      return;
    }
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
          if (!record.nextAction) {
            this.logger.error('API Gateway operation failed', {
              operationId: record.id, configId: record.configId,
              gateway: record.settings?.displayName || record.deployedSettings?.displayName,
              action: record.action, error: error.message
            });
            record.status = 'failed'; record.error = error.message;
            record.message = 'API Gateway operation failed. Correct the issue and use CI Edit → Save.';
            this.persist(record); return;
          }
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
    // CI deletion / template removal never deletes networking resources. This
    // also handles checkpoints left by older versions while a gateway creates.
    if (record.action === 'delete') {
      record.action = 'retained'; record.status = 'complete'; record.error = null;
      record.message = 'Gateway and API deployment retained. Delete them manually in OCI when no longer needed.';
      this.persist(record); return;
    }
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
    if (record.action === 'stop' && record.deploymentCreateRequested && !deployment) {
      deployment = await wait('Discovering accepted API deployment creation', async () => (await resources()).deployment);
    }
    {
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
        settings.routes.forEach(r => { if (r.backend.instanceId === 'CURRENT_DEPLOYMENT') r.backend.instanceId = instance.id; });
        let loadBalancerUrl;
        if (settings.routes.some(r => r.backend.instanceId === 'DEPLOYMENT_LB')) {
          if (!record.groupSettings || !ctx.loadBalancerUrl) throw new Error('Configure deployment load balancing before selecting its listener');
          loadBalancerUrl = await wait('Waiting for the deployment load balancer', () => ctx.loadBalancerUrl(record.groupSettings));
        }
        let allowedInstanceIds;
        if (configuration.config.projectName) {
          const summaries = await collect(ci, 'listContainerInstances', 'containerInstanceCollection', { compartmentId: record.compartmentId });
          allowedInstanceIds = new Set(require('../../public/js/project-instances').filter(summaries, configuration.config.projectName).map(i => i.id));
          allowedInstanceIds.add(instance.id);
        }
        specification = await resolveSpecification(settings, { ci, network, compartmentId: record.compartmentId, loadBalancerUrl, allowedInstanceIds });
      }
      const tags = { [CONFIG]: record.configId, [OWNER]: record.id };
      if (!gateway) {
        if (record.action === 'stop') throw new Error('Owned gateway is missing');
        record.gatewayCreateRequested = true; this.persist(record);
        await client.createGateway({ opcRetryToken: record.id, createGatewayDetails: { compartmentId: record.compartmentId, displayName: record.settings.displayName, subnetId: record.settings.subnetId, endpointType: record.settings.endpointType, freeformTags: tags } });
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
    record.status = 'complete'; record.message = record.action === 'stop' ? 'Stopped: API routes return 503; gateway retained' : 'API routes active'; this.persist(record);
  }
}
module.exports = { DeploymentGateways, validateTemplate, collect };
