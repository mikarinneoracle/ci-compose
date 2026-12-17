'use strict';
const { normalizeSettings, GROUP_TAG, ROLE_TAG, isController } = require('./model');
const { TagState, parseTag } = require('./state');
const { OciAdapter } = require('./oci');
const { policyPlan, setupControllerPolicies, auditControllerPolicies } = require('./policies');
const { listSubnets } = require('../utils/subnet-cli');
const { disablePlan, disableGroup } = require('./disable');
const { scaleDownPlan, scaleDown } = require('./scale-down');
const { LocalRuntimeState } = require('./runtime-cache');
const { Controller } = require('./controller');
const { operationPlan } = require('./group-operations');
const { buildGroupTerraform } = require('./terraform-export');
const { requestImageRollout } = require('./image-rollout');

function registerRoutes(app, { getScope, getRequestConfig, createProvider, createClients, rollingJobs, runtimeCache, gatewayLifecycle, listConfiguredSubnets = listSubnets, saveDisabledConfiguration = async () => { throw new Error('Configuration persistence is unavailable'); }, createAdapter = (provider, settings) => new OciAdapter(provider, settings) }) {
  if (rollingJobs) {
    app.post('/api/autoscaling/groups/:groupId/rollouts', async (req, res) => {
      try {
        const { configuration, compartmentId } = getScope(req);
        const { region, ociConfigFile, ociConfigProfile } = configuration.config;
        if (!region) return res.status(400).json({ success: false, error: 'The selected configuration must have an OCI region' });
        const requestConfig = { ...getRequestConfig({}), region,
          ...(ociConfigFile ? { configPath: ociConfigFile } : {}), ...(ociConfigProfile ? { profile: ociConfigProfile } : {}) };
        const result = await requestImageRollout({ configuration, compartmentId, groupId: req.params.groupId, body: req.body,
          requestConfig, createClient: () => createClients(requestConfig).containerInstancesClient,
          createAdapter: settings => createAdapter(createProvider(requestConfig), settings), rollingJobs, gatewayLifecycle });
        if (!result.job) return res.json({ success: true, status: result.status });
        const { job } = result;
        const statusUrl = `/api/autoscaling/rolling-updates/${encodeURIComponent(job.id)}?configId=${encodeURIComponent(configuration.id)}`;
        return res.status(202).json({ success: true, jobId: job.id, statusUrl, job });
      } catch (error) { return res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
    });
    app.get('/api/autoscaling/rolling-updates', (req, res) => {
      try { const { configuration } = getScope(req); res.json({ success: true, jobs: rollingJobs.list(configuration.id) }); }
      catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
    });
    app.get('/api/autoscaling/rolling-updates/:jobId', (req, res) => {
      try { const { configuration } = getScope(req); res.json({ success: true, job: rollingJobs.get(req.params.jobId, configuration.id) }); }
      catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
    });
    app.post('/api/autoscaling/rolling-updates/:jobId/resume', (req, res) => {
      try { const { configuration } = getScope(req); res.status(202).json({ success: true, job: rollingJobs.retry(req.params.jobId, configuration.id) }); }
      catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
    });
    app.post('/api/autoscaling/rolling-updates/:jobId/cancel', async (req, res) => {
      try { const { configuration } = getScope(req); res.json({ success: true, job: await rollingJobs.cancel(req.params.jobId, configuration.id) }); }
      catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
    });
    app.post('/api/autoscaling/rolling-updates/:jobId/archive', async (req, res) => {
      try { const { configuration } = getScope(req); res.json({ success: true, job: await rollingJobs.archive(req.params.jobId, configuration.id) }); }
      catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
    });
  }
  app.get('/api/autoscaling/subnets', async (req, res) => {
    try {
      const { configuration, compartmentId } = getScope(req);
      const data = await listConfiguredSubnets({ ...configuration.config, compartmentId });
      res.json({ success: true, data });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.post('/api/autoscaling/validate', async (req, res) => {
    try {
      const { configuration, compartmentId } = getScope(req);
      if (req.body.autoscaling?.enabled && req.body.autoscaling.loadBalancer?.id) throw new Error('The deployment manages its own load balancer; an external LB/NLB OCID is not supported');
      const settings = normalizeSettings(req.body.autoscaling, { compartmentId, region: configuration.config.region, projectName: configuration.config.projectName || configuration.name });
      if (settings?.loadBalancer.create) {
        const subnets = await listConfiguredSubnets({ ...configuration.config, compartmentId });
        for (const id of settings.loadBalancer.create.subnetIds) {
          const subnet = subnets.find(item => item.id === id);
          if (!subnet) throw new Error('The selected load balancer subnet is unavailable in this configuration. Refresh the subnet list.');
          if (!settings.loadBalancer.create.isPrivate) {
            if (subnet.prohibitPublicIpOnVnic === true) throw new Error(`A public ${settings.loadBalancer.type.toUpperCase()} requires a public subnet. "${subnet.displayName || id}" is private. Select a public subnet or change load balancer visibility to Private.`);
            if (subnet.prohibitPublicIpOnVnic !== false) throw new Error('Could not verify whether the selected load balancer subnet is public. Refresh the subnet list and try again.');
          }
        }
      }
      res.json({ success: true, settings });
    } catch (error) { res.status(error.statusCode || 400).json({ success: false, error: error.message }); }
  });
  async function groupContext(req) {
    const { configuration, compartmentId } = getScope(req);
    const requestConfig = { ...getRequestConfig(req),
      ...(configuration.config.ociConfigFile ? { configPath: configuration.config.ociConfigFile } : {}),
      ...(configuration.config.ociConfigProfile ? { profile: configuration.config.ociConfigProfile } : {}),
      region: configuration.config.region };
    const clients = createClients(requestConfig);
    const { containerInstance: master } = await clients.containerInstancesClient.getContainerInstance({ containerInstanceId: req.params.instanceId });
    if (master.compartmentId !== compartmentId) { const e = new Error('Instance is outside the selected configuration'); e.statusCode = 403; throw e; }
    if (master.freeformTags?.[ROLE_TAG] !== 'master') { const e = new Error('Select the autoscaling master'); e.statusCode = 400; throw e; }
    const containers = await Promise.all(master.containers.map(c => clients.containerInstancesClient.getContainer({ containerId: c.containerId || c.id })));
    const controller = containers.map(r => r.container).find(isController);
    const input = JSON.parse(controller?.environmentVariables?.CI_COMPOSE_AUTOSCALING || '{}');
    if (input.groupId !== master.freeformTags[GROUP_TAG] || input.compartmentId !== compartmentId ||
      configuration.config.region && input.region !== configuration.config.region) throw new Error('Master group configuration does not match the selected scope');
    const settings = normalizeSettings(input, { compartmentId }); settings.groupId = input.groupId;
    settings.stateMode = input.stateMode; settings.revisionId = input.revisionId;
    if (input.rolloutBarrier) settings.rolloutBarrier = input.rolloutBarrier;
    const adapter = createAdapter(createProvider(requestConfig), settings);
    const store = input.stateMode === 'runtime' ? new LocalRuntimeState(adapter, settings, runtimeCache, configuration.id) : new TagState(adapter, settings);
    return { settings, adapter, store, master, clients, requestConfig, configuration, apiGateway: gatewayLifecycle?.find(configuration.id, master.id, settings.groupId) };
  }
  app.get('/api/oci/container-instances/:instanceId/autoscaling/configuration', async (req, res) => {
    try { const { settings } = await groupContext(req); res.json({ success: true, settings }); }
    catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.get('/api/oci/container-instances/:instanceId/autoscaling/terraform-export', async (req, res) => {
    try {
      const context = await groupContext(req);
      rollingJobs?.assertIdle(context.configuration.id, context.settings.groupId);
      const master = await context.adapter.getInstance(context.master.id);
      const containers = await context.adapter.containers(master);
      const vnics = await Promise.all((master.vnics || []).map(async ref => {
        const { vnic } = await context.adapter.network.getVnic({ vnicId: ref.vnicId || ref.id });
        return { ...vnic, isPublicIpAssigned: Boolean(vnic.publicIp) };
      }));
      const result = buildGroupTerraform({ ...context, master, containers, vnics });
      res.set?.('Cache-Control', 'no-store');
      res.json({ success: true, ...result });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.get('/api/oci/container-instances/:instanceId/autoscaling/operation-plan', async (req, res) => {
    try {
      const context = await groupContext(req);
      rollingJobs?.assertIdle(context.configuration.id, context.settings.groupId);
      res.json({ success: true, plan: await operationPlan(context, req.query.kind) });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.post('/api/oci/container-instances/:instanceId/autoscaling/operations', async (req, res) => {
    try {
      if (req.body.confirm !== true) return res.status(400).json({ success: false, error: 'confirm=true is required for group deletion, scale down, stop or restart' });
      if (!rollingJobs) throw new Error('Group operation engine is unavailable');
      const context = await groupContext(req);
      rollingJobs.assertIdle(context.configuration.id, context.settings.groupId);
      const plan = await operationPlan(context, req.body.kind);
      if (req.body.planToken !== plan.token) return res.status(409).json({ success: false, error: 'Group membership or configuration changed. Review the targets again.' });
      res.status(202).json({ success: true, job: rollingJobs.startOperation(context, req.body.kind, plan) });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.get('/api/oci/container-instances/:instanceId/autoscaling/disable-plan', async (req, res) => {
    try {
      const plan = await disablePlan(await groupContext(req));
      res.json({ success: true, plan: plan.summary });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.get('/api/oci/container-instances/:instanceId/autoscaling/scale-down-plan', async (req, res) => {
    try {
      const plan = await scaleDownPlan(await groupContext(req));
      res.json({ success: true, plan: plan.summary });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message }); }
  });
  app.get('/api/oci/container-instances/:instanceId/autoscaling/policies', async (req, res) => {
    try {
      const { settings, master, clients, requestConfig } = await groupContext(req);
      if (req.query.audit === 'true') {
        const audit = await auditControllerPolicies(settings, master, createProvider(requestConfig), clients.identityClient);
        return res.json({ success: true, audit });
      }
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
      const { settings, adapter, store, configuration } = await groupContext(req);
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
      if (settings.stateMode === 'runtime') {
        data.status = details.some(member => member.backendHealth !== 'OK') ? 'WAITING_FOR_BACKENDS' : settings.scaleOutEnabled ? 'MONITORING' : 'FIXED_SIZE';
        if (data.pending && details.some(member => member.backendHealth === 'OK' && members.find(i => i.id === member.id)?.freeformTags?.ciComposeOperation === data.pending.token)) {
          delete data.pending; await store.save(snapshot);
        }
      }
      const job = rollingJobs?.forGroup?.(settings.groupId);
      const listener = Object.values(balancer?.listeners || {}).find(item => item.defaultBackendSetName === settings.loadBalancer.backendSetName && item.protocol === settings.loadBalancer.protocol);
      const response = { success: true, stateMode: settings.stateMode || 'tags', groupId: settings.groupId, scaleOutEnabled: settings.scaleOutEnabled, maxReplicas: settings.maxReplicas,
        minReplicas: settings.minReplicas, rollingUpdate: Boolean(data.rollingUpdateToken), desired: data.desired, paused: data.paused, disabled: data.disabled, scaleDownPending: Boolean(data.scaleDownOperation), loadBalancerType: settings.loadBalancer.type, lastScaleAt: data.lastScaleAt,
        status: data.status, lastError: data.lastError || null, lastLatencyMs: data.lastLatencyMs ?? null, ready: details.filter(m => m.backendHealth === 'OK').length, pending: data.pending ? { startedAt: data.pending.startedAt } : null,
        loadBalancerId: balancer?.id || null, loadBalancerState: balancer?.lifecycleState || null, addresses: balancer?.ipAddresses || [],
        loadBalancerShape: balancer?.shapeName ? { name: balancer.shapeName, minBandwidthMbps: balancer.shapeDetails?.minimumBandwidthInMbps ?? null, maxBandwidthMbps: balancer.shapeDetails?.maximumBandwidthInMbps ?? null } : null,
        listener: listener ? { protocol: listener.protocol, port: listener.port } : settings.loadBalancer.create ? { protocol: settings.loadBalancer.create.protocol, port: settings.loadBalancer.create.listenerPort } : null,
        members: details, ...(job ? { rollingUpdate: true, paused: true, status: 'ROLLING_UPDATE', operationError: job.error, desired: job.target || data.desired } : {}) };
      res.json(runtimeCache ? runtimeCache.put(configuration.id, req.params.instanceId, response, { region: settings.region, compartmentId: settings.compartmentId }) : response);
    } catch (error) {
      let cached;
      try { const { configuration, compartmentId } = getScope(req); if (!error.statusCode || error.statusCode >= 500 || error.statusCode === 429) cached = runtimeCache?.get(configuration.id, req.params.instanceId, { compartmentId, region: configuration.config.region }); } catch (_) {}
      if (cached) return res.json({ ...cached, stale: true });
      res.status(error.statusCode || 500).json({ success: false, error: error.message });
    }
  });
  app.post('/api/oci/container-instances/:instanceId/autoscaling', async (req, res) => {
    try {
      if (!['pause', 'resume', 'scaleOut', 'scaleDown', 'disable'].includes(req.body.action)) { const e = new Error('action must be pause, resume, scaleOut, scaleDown or disable'); e.statusCode = 400; throw e; }
      if (req.body.action === 'disable' && req.body.confirm !== true) return res.status(400).json({ success: false, error: 'confirm=true is required to disable load balancing and delete the deployment LB/NLB' });
      if (req.body.action === 'scaleDown' && req.body.confirm !== true) return res.status(400).json({ success: false, error: 'confirm=true is required to delete a replica' });
      const context = await groupContext(req);
      rollingJobs?.assertIdle(context.configuration.id, context.settings.groupId);
      if (context.settings.stateMode === 'runtime' && ['pause', 'resume', 'disable'].includes(req.body.action)) {
        return res.status(409).json({ success: false, error: 'Legacy pause/resume/disable commands are retired for runtime groups. Use Delete for the whole group, or remove the saved LB and Auto Scaling configuration and apply it with master Edit → Save.' });
      }
      if (req.body.action === 'disable') {
        const result = await disableGroup(context, req.body, saveDisabledConfiguration);
        return res.json({ success: true, ...result });
      }
      if (req.body.action === 'scaleDown') {
        return res.json({ success: true, ...await scaleDown(context, req.body.targetInstanceId) });
      }
      const { settings, adapter, store } = context;
      const snapshot = await store.read();
      const state = snapshot.data;
      if (state.scaleDownOperation) return res.status(409).json({ success: false, error: 'Scale-down is pending. Retry that operation before changing the controller state.' });
      if (state.disabled) return res.status(409).json({ success: false, error: 'Load balancing is disabled for this deployment. Create a new deployment to enable it again.' });
      if (req.body.action === 'pause') { state.paused = true; state.status = 'PAUSED'; }
      if (req.body.action === 'resume') { state.paused = false; state.status = 'RESUMING'; }
      if (req.body.action === 'scaleOut') {
        if (!settings.scaleOutEnabled) { const e = new Error('This master is configured for load balancing only'); e.statusCode = 409; throw e; }
        const members = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.lifecycleState !== 'DELETED');
        const retrying = settings.stateMode === 'runtime' && Boolean(state.pending);
        if (!retrying && (state.pending || state.desired > members.length || members.length >= settings.maxReplicas)) {
          const e = new Error('A replica is already pending or the maximum has been reached'); e.statusCode = 409; throw e;
        }
        if (!retrying) state.desired = members.length + 1;
        if (settings.stateMode === 'runtime') {
          let current = snapshot;
          const controller = new Controller({ settings, adapter, store, logger: { info() {}, error() {} } });
          if (state.pending && !members.some(member => member.freeformTags?.ciComposeOperation === state.pending.token)) await controller.createPending(current, async fence => { current = await store.save(current, { fence }); }, context.master);
          else if (state.pending) return res.json({ success: true, desired: state.desired, paused: false });
          else await controller.beginCreate(current, async fence => { current = await store.save(current, { fence }); }, context.master, await adapter.listInstances());
          return res.json({ success: true, desired: state.desired, paused: false });
        }
      }
      // Change the ETag so the controller must observe this command before its next mutation.
      await store.save(snapshot, { fence: true });
      res.json({ success: true, desired: state.desired, paused: state.paused });
    } catch (error) { res.status(error.statusCode || 500).json({ success: false, error: error.message, ...(error.replacementId ? { replacementId: error.replacementId } : {}) }); }
  });
}
module.exports = { registerRoutes };
