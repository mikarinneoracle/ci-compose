'use strict';
const { randomUUID } = require('node:crypto');
const { normalizeSettings, GROUP_TAG, ROLE_TAG, CONTROLLER_NAME } = require('./model');
const { TagState, parseTag } = require('./state');
const { OciAdapter } = require('./oci');
const { policyPlan, setupControllerPolicies } = require('./policies');

function registerRoutes(app, { getScope, getRequestConfig, createProvider, createClients, createAdapter = (provider, settings) => new OciAdapter(provider, settings) }) {
  app.post('/api/autoscaling/validate', (req, res) => {
    try {
      const { configuration, compartmentId } = getScope(req);
      const settings = normalizeSettings(req.body.autoscaling, { compartmentId, region: configuration.config.region });
      res.json({ success: true, settings });
    } catch (error) { res.status(error.statusCode || 400).json({ success: false, error: error.message }); }
  });
  async function groupContext(req) {
    const { configuration, compartmentId } = getScope(req);
    const requestConfig = getRequestConfig(req);
    const clients = createClients(requestConfig);
    const { containerInstance: master } = await clients.containerInstancesClient.getContainerInstance({ containerInstanceId: req.params.instanceId });
    if (master.compartmentId !== compartmentId) { const e = new Error('Instance is outside the selected configuration'); e.statusCode = 403; throw e; }
    if (master.freeformTags?.[ROLE_TAG] !== 'master') { const e = new Error('Select the autoscaling master'); e.statusCode = 400; throw e; }
    const containers = await Promise.all(master.containers.map(c => clients.containerInstancesClient.getContainer({ containerId: c.containerId || c.id })));
    const controller = containers.map(r => r.container).find(c => c.displayName === CONTROLLER_NAME);
    const input = JSON.parse(controller?.environmentVariables?.CI_COMPOSE_AUTOSCALING || '{}');
    if (input.groupId !== master.freeformTags[GROUP_TAG] || input.compartmentId !== compartmentId ||
      configuration.config.region && input.region !== configuration.config.region) throw new Error('Master group configuration does not match the selected scope');
    const settings = normalizeSettings(input, { compartmentId }); settings.groupId = input.groupId;
    const adapter = createAdapter(createProvider(requestConfig), settings);
    return { settings, adapter, store: new TagState(adapter, settings, randomUUID()), master, clients, requestConfig };
  }
  app.get('/api/oci/container-instances/:instanceId/autoscaling/policies', async (req, res) => {
    try {
      const { settings, master } = await groupContext(req);
      res.json({ success: true, plan: policyPlan(settings, master.id, '<dynamic-group-ocid>') });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.post('/api/oci/container-instances/:instanceId/autoscaling/policies', async (req, res) => {
    try {
      if (req.body.confirm !== true) return res.status(400).json({ success: false, error: 'confirm=true is required to create controller IAM resources' });
      const { settings, master, clients, requestConfig } = await groupContext(req);
      const result = await setupControllerPolicies(settings, master, createProvider(requestConfig), clients.identityClient);
      res.json({ success: true, ...result });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.get('/api/oci/container-instances/:instanceId/autoscaling', async (req, res) => {
    try {
      const { settings, adapter, store } = await groupContext(req);
      const snapshot = await store.read();
      const members = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.lifecycleState !== 'DELETED');
      const balancer = settings.loadBalancer.id ? await adapter.getBalancer(settings.loadBalancer.id) : await adapter.findBalancer();
      const data = snapshot.data;
      const details = await Promise.all(members.map(async member => {
        const instance = await adapter.getInstance(member.id);
        const ip = ['ACTIVE', 'UPDATING'].includes(member.lifecycleState) ? await adapter.privateIp(instance) : null;
        const backendHealth = balancer?.lifecycleState === 'ACTIVE' && ip ? await adapter.backendStatus(balancer.id, ip) : 'PENDING';
        return { id: member.id, name: member.displayName, role: member.freeformTags[ROLE_TAG], lifecycleState: member.lifecycleState, privateIp: ip, backendHealth };
      }));
      res.json({ success: true, groupId: settings.groupId, scaleOutEnabled: settings.scaleOutEnabled, maxReplicas: settings.maxReplicas,
        desired: data.desired, paused: data.paused, lastScaleAt: data.lastScaleAt,
        status: data.status, lastLatencyMs: data.lastLatencyMs ?? null, controllerLeaseExpiresAt: data.lease?.expiresAt || null, ready: details.filter(m => m.backendHealth === 'OK').length, pending: data.pending ? { startedAt: data.pending.startedAt } : null,
        loadBalancerId: balancer?.id || null, addresses: balancer?.ipAddresses || [],
        members: details });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.post('/api/oci/container-instances/:instanceId/autoscaling', async (req, res) => {
    try {
      if (!['pause', 'resume', 'scaleOut'].includes(req.body.action)) { const e = new Error('action must be pause, resume or scaleOut'); e.statusCode = 400; throw e; }
      const { settings, adapter, store } = await groupContext(req);
      const snapshot = await store.read();
      const state = snapshot.data;
      if (req.body.action === 'pause') { state.paused = true; state.status = 'PAUSED'; }
      if (req.body.action === 'resume') { state.paused = false; state.status = 'RESUMING'; }
      if (req.body.action === 'scaleOut') {
        if (!settings.scaleOutEnabled) { const e = new Error('This master is configured for load balancing only'); e.statusCode = 409; throw e; }
        const members = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.lifecycleState !== 'DELETED');
        if (state.pending || state.desired > members.length || members.length >= settings.maxReplicas) {
          const e = new Error('A replica is already pending or the maximum has been reached'); e.statusCode = 409; throw e;
        }
        state.desired = members.length + 1;
      }
      // Keep the running controller's lease, but change the ETag so it must observe this command before its next mutation.
      await store.save(snapshot, { fence: true, renewLease: false });
      res.json({ success: true, desired: state.desired, paused: state.paused });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
}
module.exports = { registerRoutes };
