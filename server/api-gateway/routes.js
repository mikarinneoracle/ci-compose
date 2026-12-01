'use strict';
const { normalizeSettings, resolveSpecification } = require('./model');
const ProjectInstances = require('../../public/js/project-instances');
const { collect } = require('./lifecycle');
function registerRoutes(app, { getScope, createClients, listSubnets, lifecycle }) {
  function context(req) {
    const { configuration, compartmentId } = getScope(req);
    const config = configuration.config;
    const auth = { configPath: config.ociConfigFile, profile: config.ociConfigProfile, region: config.region };
    return { configuration, compartmentId, clients: createClients(auth) };
  }
  async function backendInstances(ctx) {
    const instances = await collect(ctx.clients.containerInstancesClient, 'listContainerInstances', 'containerInstanceCollection', { compartmentId: ctx.compartmentId });
    return ProjectInstances.filter(instances, ctx.configuration.config.projectName || ctx.configuration.name)
      .filter(instance => instance.lifecycleState === 'ACTIVE');
  }
  async function specification(ctx, settings) {
    const allowedInstanceIds = new Set((await backendInstances(ctx)).map(instance => instance.id));
    return resolveSpecification(settings, { ci: ctx.clients.containerInstancesClient, network: ctx.clients.virtualNetworkClient, compartmentId: ctx.compartmentId, allowedInstanceIds,
      loadBalancerUrl: ctx.configuration.projectResources?.autoscaling?.enabled ? 'http://${deployment.loadBalancerListener}' : undefined });
  }
  const handle = fn => async (req, res) => {
    try { await fn(req, res); } catch (error) { res.status(error.statusCode || 400).json({ success: false, error: error.message }); }
  };
  app.get('/api/api-gateway', handle(async (req, res) => res.json({ success: true, deployments: lifecycle?.list(getScope(req).configuration.id) || [] })));
  app.get('/api/api-gateway/options', handle(async (req, res) => {
    const ctx = context(req);
    const [subnets, instances] = await Promise.all([
      listSubnets({ ...ctx.configuration.config, compartmentId: ctx.compartmentId }),
      backendInstances(ctx)
    ]);
    const backends = [];
    for (const summary of instances) {
      const { containerInstance: instance } = await ctx.clients.containerInstancesClient.getContainerInstance({ containerInstanceId: summary.id });
      const containers = await Promise.all((instance.containers || []).map(ref => ctx.clients.containerInstancesClient.getContainer({ containerId: ref.containerId || ref.id })));
      for (const { container } of containers) {
        const port = Number(require('../../public/js/container-port-tags').port(instance.freeformTags, container.displayName));
        if (Number.isInteger(port) && port > 0 && port <= 65535) backends.push({ instanceId: instance.id, containerName: container.displayName, port, displayName: instance.displayName });
      }
    }
    res.json({ success: true, subnets, backends, deploymentPorts: ctx.configuration.projectResources?.ports || [], deploymentLoadBalancer: ctx.configuration.projectResources?.autoscaling?.enabled === true });
  }));
  app.post('/api/api-gateway/preview', handle(async (req, res) => {
    const ctx = context(req), settings = normalizeSettings(req.body.settings);
    if (!settings) throw new Error('Gateway settings are required');
    res.json({ success: true, specification: await specification(ctx, settings) });
  }));
}
module.exports = { registerRoutes };
