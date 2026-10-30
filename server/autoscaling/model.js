'use strict';
const { randomUUID } = require('node:crypto');
const PORT_TAGS = require('../../public/js/container-port-tags');
const CONTROLLER_NAME = 'CiComposeAutoscaler';
const GROUP_TAG = 'ciComposeGroup';
const ROLE_TAG = 'ciComposeRole';
const OP_TAG = 'ciComposeOperation';
const CONTROL_TAG = 'ciComposeControl';
const PENDING_TAG = 'ciComposePending';
const ENDPOINT_TAG = 'ciComposeEndpoint';

function fail(message) {
  const error = new Error(message); error.statusCode = 400; throw error;
}
function integer(value, fallback, min, max, name) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) fail(`${name} must be ${min}..${max}`);
  return number;
}
function required(value, name, pattern) {
  if (typeof value !== 'string' || !value.trim() || (pattern && !pattern.test(value.trim()))) fail(`Invalid or missing ${name}`);
  return value.trim();
}
function httpPath(value, name) {
  const result = required(value, name);
  if (!result.startsWith('/') || result.startsWith('//') || /[\r\n?#]/.test(result)) fail(`${name} must be an absolute URL path without query or fragment`);
  return result;
}
function normalizeSettings(input, context = {}) {
  if (!input || input.enabled === false) return null;
  if (input.enabled !== true) fail('autoscaling.enabled must be boolean');
  const lb = input.loadBalancer || {};
  if (!['lb', 'nlb'].includes(lb.type)) fail('loadBalancer.type must be lb or nlb');
  const source = input.signal?.source || 'httpProbe';
  if (!['httpProbe', 'lbMetrics'].includes(source)) fail('signal.source must be httpProbe or lbMetrics');
  if (source === 'lbMetrics' && lb.type !== 'lb') fail('lbMetrics requires an HTTP OCI Load Balancer');
  const result = {
    enabled: true,
    scaleOutEnabled: input.scaleOutEnabled !== false,
    automatePolicies: input.automatePolicies === true,
    region: required(context.region || input.region, 'region', /^[a-z0-9-]+$/),
    compartmentId: required(context.compartmentId || input.compartmentId, 'compartmentId'),
    controllerImage: required(input.controllerImage || 'mikarinneoracle/ci-sidecar-autoscaler:0.1.0', 'controllerImage'),
    maxReplicas: integer(input.maxReplicas, 4, 1, 100, 'maxReplicas'),
    minReplicas: integer(input.minReplicas, 1, 1, 100, 'minReplicas'),
    cooldownSeconds: integer(input.cooldownSeconds, 300, 30, 86400, 'cooldownSeconds'),
    startupTimeoutSeconds: integer(input.startupTimeoutSeconds, 600, 60, 3600, 'startupTimeoutSeconds'),
    loadBalancer: {
      type: lb.type,
      backendSetName: required(lb.backendSetName || 'app', 'backendSetName', /^[a-zA-Z0-9_-]{1,32}$/),
      backendPort: integer(lb.backendPort, undefined, 1, 65535, 'backendPort'),
      containerName: required(lb.containerName, 'containerName')
    },
    health: {
      path: httpPath(input.health?.path || '/ready', 'health.path'),
      port: integer(input.health?.port, Number(lb.backendPort), 1, 65535, 'health.port'),
      timeoutMs: integer(input.health?.timeoutMs, 3000, 100, 10000, 'health.timeoutMs'),
      status: integer(input.health?.status, 200, 200, 399, 'health.status')
    },
    signal: {
      source,
      path: httpPath(input.signal?.path || '/', 'signal.path'),
      thresholdMs: integer(input.signal?.thresholdMs, 500, 1, 60000, 'signal.thresholdMs'),
      windowSeconds: integer(input.signal?.windowSeconds, 60, 30, 600, 'signal.windowSeconds'),
      consecutiveWindows: integer(input.signal?.consecutiveWindows, 3, 1, 10, 'signal.consecutiveWindows'),
      minRequests: integer(input.signal?.minRequests, 60, 1, 1000000, 'signal.minRequests'),
      timeoutMs: integer(input.signal?.timeoutMs, 5000, 100, 30000, 'signal.timeoutMs')
    }
  };
  if (!result.scaleOutEnabled) { result.minReplicas = 1; result.maxReplicas = 1; }
  if (result.minReplicas > result.maxReplicas) fail('minReplicas exceeds maxReplicas');
  if (lb.id) {
    result.loadBalancer.id = required(lb.id, 'loadBalancer.id', /^ocid1\.(loadbalancer|networkloadbalancer)\.[a-z0-9._-]+$/);
    const protocol = lb.protocol || (lb.type === 'nlb' ? 'TCP' : 'HTTP');
    if (!['HTTP', 'TCP', 'UDP'].includes(protocol) || (lb.type === 'lb' && protocol === 'UDP')) fail('Invalid listener protocol');
    result.loadBalancer.protocol = protocol;
  } else {
    const create = lb.create || {};
    if (!Array.isArray(create.subnetIds) || !create.subnetIds.length || create.subnetIds.some(id => typeof id !== 'string' || !id.trim())) fail('loadBalancer.create.subnetIds is required');
    if (lb.type === 'nlb' && create.subnetIds.length !== 1) fail('NLB requires exactly one subnet');
    const protocol = create.protocol || (lb.type === 'nlb' ? 'TCP' : 'HTTP');
    if (!(lb.type === 'lb' ? ['HTTP', 'TCP'] : ['TCP', 'UDP']).includes(protocol)) fail('Invalid listener protocol');
    result.loadBalancer.protocol = protocol;
    result.loadBalancer.create = {
      displayName: required(create.displayName, 'loadBalancer displayName'),
      subnetIds: create.subnetIds.map(id => id.trim()),
      isPrivate: create.isPrivate === true,
      listenerPort: integer(create.listenerPort, 80, 1, 65535, 'listenerPort'),
      protocol,
      minBandwidthMbps: integer(create.minBandwidthMbps, 10, 10, 8000, 'minBandwidthMbps'),
      maxBandwidthMbps: integer(create.maxBandwidthMbps, 100, 10, 8000, 'maxBandwidthMbps')
    };
    if (result.loadBalancer.create.minBandwidthMbps > result.loadBalancer.create.maxBandwidthMbps) fail('Minimum LB bandwidth exceeds maximum');
  }
  if (source === 'lbMetrics' && result.signal.windowSeconds !== 60) fail('lbMetrics uses one-minute windows');
  if (source === 'lbMetrics' && result.loadBalancer.protocol !== 'HTTP') fail('lbMetrics requires an HTTP listener; use httpProbe for TCP/UDP');
  return result;
}
function groupTags(tags, groupId, role, operation) {
  const result = { ...tags, [GROUP_TAG]: groupId, [ROLE_TAG]: role };
  delete result[OP_TAG];
  delete result[CONTROL_TAG];
  delete result[PENDING_TAG];
  delete result[ENDPOINT_TAG];
  if (operation) result[OP_TAG] = operation;
  if (Object.keys(result).length > 10) fail('Autoscaling metadata exceeds OCI limit of 10 free-form tags; reduce exposed port tags');
  return result;
}
function prepareMaster(details, input, context) {
  const settings = normalizeSettings(input, { ...context, compartmentId: details.compartmentId });
  if (!settings) return details;
  if ((details.containers || []).some(c => c.displayName === CONTROLLER_NAME)) fail(`${CONTROLLER_NAME} is reserved`);
  const application = details.containers.find(c => c.displayName === settings.loadBalancer.containerName);
  if (!application) fail('Autoscaling backend container was not found');
  const taggedPort = PORT_TAGS.port(details.freeformTags, application.displayName);
  if (String(taggedPort) !== String(settings.loadBalancer.backendPort)) fail('Autoscaling backendPort must match the selected container port configuration');
  const groupId = randomUUID();
  const tags = groupTags(details.freeformTags, groupId, 'master');
  tags[CONTROL_TAG] = JSON.stringify({ v: 1, d: settings.minReplicas, p: false, c: Date.now(), s: 'STARTING' });
  if (Object.keys(tags).length + 2 > 10) fail('Autoscaling requires five free-form tag slots on the master');
  groupTags(tags, groupId, 'child', randomUUID()); // Validate child tag budget before creating the master.
  settings.groupId = groupId;
  // Copy only SDK create fields supplied by the existing create path; no credentials are stored in state.
  const master = structuredClone(details);
  master.freeformTags = tags;
  master.containerRestartPolicy = 'ALWAYS';
  master.containers = master.containers.map(c => ({ ...c, freeformTags: { ...tags } }));
  master.containers.push({
    displayName: CONTROLLER_NAME,
    imageUrl: settings.controllerImage,
    isResourcePrincipalDisabled: false,
    resourceConfig: { memoryLimitInGBs: 0.5, vcpusLimit: 0.25 },
    freeformTags: { ...tags },
    environmentVariables: { CI_COMPOSE_AUTOSCALING: JSON.stringify(settings) }
  });
  return master;
}
function pick(object, fields) {
  return Object.fromEntries(fields.filter(key => object[key] !== undefined).map(key => [key, structuredClone(object[key])]));
}
function childFromMaster(master, containers, operation, displayName) {
  const details = pick(master, ['compartmentId', 'availabilityDomain', 'faultDomain', 'shape', 'volumes', 'dnsConfig']);
  if (master.imagePullSecrets?.length) fail('Autoscaling replicas require images accessible without stored imagePullSecrets');
  details.displayName = displayName;
  details.shapeConfig = pick(master.shapeConfig, ['ocpus', 'memoryInGBs']);
  details.containerRestartPolicy = 'ALWAYS';
  details.freeformTags = groupTags(master.freeformTags, master.freeformTags[GROUP_TAG], 'child', operation);
  details.vnics = master.vnics.map((vnic, index) => ({
    ...pick(vnic, ['subnetId', 'nsgIds', 'skipSourceDestCheck']),
    isPublicIpAssigned: false,
    ...(vnic.purpose ? { purpose: vnic.purpose } : index === 0 ? { purpose: 'PRIMARY' } : {})
  }));
  details.containers = containers.filter(c => c.displayName !== CONTROLLER_NAME).map(c => ({
    ...pick(c, ['displayName', 'imageUrl', 'isResourcePrincipalDisabled', 'resourceConfig', 'environmentVariables', 'arguments', 'command', 'volumeMounts', 'securityContext', 'healthChecks']),
    freeformTags: { ...details.freeformTags }
  }));
  if (!details.containers.length) fail('Replica template has no application containers');
  // Never propagate the controller, its settings, fixed VNIC IPs or generated DNS names.
  return details;
}
function nextName(masterName, instances) {
  const base = masterName.replace(/\s+\d+$/, '');
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}\\s*(\\d+)$`, 'i');
  const numbers = instances.map(item => Number(pattern.exec(item.displayName || '')?.[1] || 0));
  return `${base} ${Math.max(0, ...numbers) + 1}`;
}
function loadBalancerDetails(settings) {
  const lb = settings.loadBalancer;
  const create = lb.create;
  const healthChecker = { protocol: 'HTTP', port: settings.health.port, urlPath: settings.health.path,
    returnCode: settings.health.status, retries: 3, timeoutInMillis: settings.health.timeoutMs, intervalInMillis: 10000 };
  const backendSet = { name: lb.backendSetName, policy: lb.type === 'lb' ? 'ROUND_ROBIN' : 'FIVE_TUPLE', healthChecker, backends: [] };
  if (lb.type === 'nlb') { backendSet.isPreserveSource = false; backendSet.isFailOpen = false; }
  const result = {
    compartmentId: settings.compartmentId, displayName: create.displayName, isPrivate: create.isPrivate,
    freeformTags: { [GROUP_TAG]: settings.groupId },
    backendSets: { [lb.backendSetName]: backendSet },
    listeners: { app: { name: 'app', defaultBackendSetName: lb.backendSetName, port: create.listenerPort, protocol: create.protocol } }
  };
  if (lb.type === 'nlb') Object.assign(result, { subnetId: create.subnetIds[0], isPreserveSourceDestination: false });
  else Object.assign(result, { subnetIds: create.subnetIds, shapeName: 'flexible',
    shapeDetails: { minimumBandwidthInMbps: create.minBandwidthMbps, maximumBandwidthInMbps: create.maxBandwidthMbps } });
  return result;
}
module.exports = { CONTROLLER_NAME, GROUP_TAG, ROLE_TAG, OP_TAG, CONTROL_TAG, PENDING_TAG, ENDPOINT_TAG, normalizeSettings, prepareMaster, childFromMaster, nextName, loadBalancerDetails };
