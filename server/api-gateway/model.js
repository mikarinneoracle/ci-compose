'use strict';
const PORT_TAGS = require('../../public/js/container-port-tags');
const TYPE = 'HTTP_BACKEND';
function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} is required`);
  return value.trim();
}
function normalizeSettings(input) {
  if (input == null) return null;
  const displayName = required(input.displayName, 'Gateway name');
  const subnetId = required(input.subnetId, 'Subnet');
  const endpointType = input.endpointType || 'PUBLIC';
  if (!['PUBLIC', 'PRIVATE'].includes(endpointType)) throw new Error('Invalid gateway visibility');
  const pathPrefix = input.pathPrefix || '/';
  if (!/^\/(?:[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)$/.test(pathPrefix)) throw new Error('Invalid deployment path prefix');
  if (!Array.isArray(input.routes) || !input.routes.length || input.routes.length > 50) throw new Error('Configure 1–50 routes');
  const seen = new Map();
  const routes = input.routes.map(route => {
    const path = required(route.path, 'Route path');
    if (!path.startsWith('/') || /[\s?#]/.test(path)) throw new Error('Route paths must start with / and contain no spaces, query or fragment');
    const segments = path.split('/').slice(1);
    if (segments.some((segment, index) => /[{}*]/.test(segment) && (!/^\{[A-Za-z_][A-Za-z0-9_-]*\*?\}$/.test(segment) || segment.includes('*') && index !== segments.length - 1))) throw new Error('Use whole path parameters, with a wildcard only in the last segment');
    if (!Array.isArray(route.methods) || !route.methods.length) throw new Error('Select at least one HTTP method');
    const methods = [...new Set(route.methods.map(method => String(method).toUpperCase()))];
    if (methods.some(method => !['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS','ANY'].includes(method)) || methods.includes('ANY') && methods.length > 1) throw new Error('Invalid HTTP methods (ANY must be used alone)');
    const previous = seen.get(path.replace(/\{[^}]+\}/g, '{}')) || [];
    if (previous.length && (previous.includes('ANY') || methods.includes('ANY') || methods.some(m => previous.includes(m)))) throw new Error(`Overlapping methods for ${path}`);
    seen.set(path.replace(/\{[^}]+\}/g, '{}'), [...previous, ...methods]);
    if (route.backend?.type !== TYPE) throw new Error(`Backend type must be ${TYPE}`);
    const instanceId = route.backend.instanceId || 'CURRENT_DEPLOYMENT';
    if (!['CURRENT_DEPLOYMENT', 'DEPLOYMENT_LB'].includes(instanceId) && !/^ocid1\.computecontainerinstance\.[a-zA-Z0-9._-]+$/.test(instanceId)) throw new Error('Select a valid backend Container Instance OCID');
    const containerName = String(route.backend.containerName || '').trim();
    const port = route.backend.port === undefined ? undefined : Number(route.backend.port);
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Invalid backend port');
    if (instanceId !== 'DEPLOYMENT_LB' && !containerName && port === undefined) throw new Error('Select a backend container or configured deployment port');
    const readTimeoutInSeconds = Number(route.backend.readTimeoutInSeconds ?? 30);
    if (!Number.isFinite(readTimeoutInSeconds) || readTimeoutInSeconds < 0 || readTimeoutInSeconds > 300) throw new Error('Read timeout must be between 0 and 300 seconds');
    return { path, methods, backend: { type: TYPE, instanceId, ...(containerName ? { containerName } : {}), ...(port !== undefined ? { port } : {}), readTimeoutInSeconds } };
  });
  const id = input.id === undefined ? undefined : required(input.id, 'Gateway configuration ID');
  if (id && !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Invalid Gateway configuration ID');
  return { ...(id ? { id } : {}), displayName, subnetId, endpointType, pathPrefix, routes };
}
function normalizeTemplates(input) {
  if (!Array.isArray(input)) return normalizeSettings(input);
  if (!input.length || input.length > 20) throw new Error('Configure 1–20 gateways');
  const templates = input.map(normalizeSettings);
  if (templates.some(t => !t?.id) || new Set(templates.map(t => t.id)).size !== templates.length) throw new Error('Gateway configuration IDs must be present and unique');
  return templates;
}
async function resolveSpecification(settings, { ci, network, compartmentId, allowedInstanceIds, loadBalancerUrl }) {
  const instances = new Map();
  const routes = [];
  for (const route of settings.routes) {
    const backend = route.backend;
    if (backend.instanceId === 'DEPLOYMENT_LB') {
      if (!loadBalancerUrl) throw new Error('Configure deployment load balancing before selecting its listener');
      routes.push({ path: route.path, methods: route.methods, backend: { type: TYPE, url: loadBalancerUrl + route.path.replace(/\{([A-Za-z_][A-Za-z0-9_-]*)\*?\}/g, (_, name) => '${request.path[' + name + ']}'), readTimeoutInSeconds: backend.readTimeoutInSeconds } });
      continue;
    }
    if (backend.instanceId === 'CURRENT_DEPLOYMENT') {
      const port = backend.port || '<configured-container-port>';
      routes.push({ path: route.path, methods: route.methods, backend: { type: 'HTTP_BACKEND', url: 'http://${deployment.privateIp}:' + port + route.path.replace(/\{([A-Za-z_][A-Za-z0-9_-]*)\*?\}/g, (_, name) => '${request.path[' + name + ']}'), readTimeoutInSeconds: backend.readTimeoutInSeconds } });
      continue;
    }
    if (allowedInstanceIds && !allowedInstanceIds.has(backend.instanceId)) throw new Error('Backend deployment does not match the selected configuration name');
    if (!instances.has(backend.instanceId)) {
      const { containerInstance: instance } = await ci.getContainerInstance({ containerInstanceId: backend.instanceId });
      if (instance.compartmentId !== compartmentId || instance.lifecycleState !== 'ACTIVE') throw new Error('Backend must be an ACTIVE Container Instance in the selected compartment');
      const containers = await Promise.all(instance.containers.map(ref => ci.getContainer({ containerId: ref.containerId || ref.id })));
      const { vnic } = await network.getVnic({ vnicId: instance.vnics[0]?.vnicId || instance.vnics[0]?.id });
      if (!vnic.privateIp) throw new Error('Backend private IP is unavailable');
      instances.set(backend.instanceId, { instance, containers: containers.map(r => r.container), ip: vnic.privateIp });
    }
    const { instance, containers, ip } = instances.get(backend.instanceId);
    const container = containers.find(c => backend.containerName ? c.displayName === backend.containerName : Number(PORT_TAGS.port(instance.freeformTags, c.displayName)) === backend.port);
    if (!container) throw new Error('Backend container no longer exists or configured port changed');
    const port = Number(PORT_TAGS.port(instance.freeformTags, container.displayName));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Configure a port for ${container.displayName} on the deployed instance first`);
    routes.push({ path: route.path, methods: route.methods, backend: { type: 'HTTP_BACKEND', url: `http://${ip.includes(':') ? `[${ip}]` : ip}:${port}${route.path.replace(/\{([A-Za-z_][A-Za-z0-9_-]*)\*?\}/g, (_, name) => '${request.path[' + name + ']}')}`, readTimeoutInSeconds: backend.readTimeoutInSeconds } });
  }
  return { routes };
}
module.exports = { normalizeSettings, normalizeTemplates, resolveSpecification };
