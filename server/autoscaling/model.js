'use strict';
const { randomUUID } = require('node:crypto');
const PORT_TAGS = require('../../public/js/container-port-tags');
const resourcePrincipals = require('../../public/js/container-resource-principals');
const { backendSetName } = require('../../public/js/autoscaling-names');
const CONTROLLER_NAME = 'CIComposeAutoscaler';
// Retain support for masters deployed before the capitalization change.
const isController = container => [CONTROLLER_NAME, 'CiComposeAutoscaler'].includes(container.displayName);
const CONTROLLER_LOG_FILE = '/var/log/ci-compose/autoscaler.log';
const isControllerLogWriter = container => container.environmentVariables?.log_file === CONTROLLER_LOG_FILE;
const GROUP_TAG = 'ciComposeGroup';
const ROLE_TAG = 'ciComposeRole';
const OP_TAG = 'ciComposeOperation';
const CONTROL_TAG = 'ciComposeControl';
const PENDING_TAG = 'ciComposePending';
const ENDPOINT_TAG = 'ciComposeEndpoint';
const CONFIG_TAG = 'ciComposeConfig';
const REVISION_TAG = 'ciComposeRevision';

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
    // Shared dynamic-group policies are configured once through Policies Setup.
    // Ignore the retired flag in older saved configurations and API payloads.
    automatePolicies: false,
    controllerLogEnabled: input.controllerLogEnabled === true,
    region: required(context.region || input.region, 'region', /^[a-z0-9-]+$/),
    compartmentId: required(context.compartmentId || input.compartmentId, 'compartmentId'),
    controllerImage: required(input.controllerImage || 'mikarinneoracle/ci-sidecar-autoscaler:2.0.2', 'controllerImage'),
    maxReplicas: integer(input.maxReplicas, 4, 1, 100, 'maxReplicas'),
    minReplicas: integer(input.minReplicas, 1, 1, 100, 'minReplicas'),
    cooldownSeconds: integer(input.cooldownSeconds, 300, 30, 86400, 'cooldownSeconds'),
    startupTimeoutSeconds: integer(input.startupTimeoutSeconds, 600, 60, 3600, 'startupTimeoutSeconds'),
    rollingUpdate: { drainSeconds: integer(input.rollingUpdate?.drainSeconds, 30, 5, 3600, 'rollingUpdate.drainSeconds') },
    loadBalancer: {
      type: lb.type,
      backendSetName: context.projectName ? backendSetName(context.projectName) : required(lb.backendSetName || 'app', 'backendSetName', /^[a-zA-Z0-9_-]{1,32}$/),
      backendPort: integer(lb.backendPort, undefined, 1, 65535, 'backendPort')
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
  if (role === 'child') delete result[CONFIG_TAG];
  if (operation) result[OP_TAG] = operation;
  if (Object.keys(result).length > 10) fail('Autoscaling metadata exceeds OCI limit of 10 free-form tags; reduce exposed port tags');
  return result;
}
function prepareMaster(details, input, context) {
  const settings = normalizeSettings(input, { ...context, compartmentId: details.compartmentId });
  if (!settings) return details;
  if ((details.containers || []).some(isController)) fail(`${CONTROLLER_NAME} is reserved`);
  const application = (details.containers || []).find(container => Number(PORT_TAGS.port(details.freeformTags, container.displayName)) === settings.loadBalancer.backendPort);
  if (!application) fail('Autoscaling backendPort must match the deployment port configuration');
  // Older controller images require this internal field. Derive it from the port; never require a UI selection.
  settings.loadBalancer.containerName = application.displayName;
  const groupId = context?.groupId || randomUUID();
  // The controller always uses OCI identity and is injected only on the master.
  // Keep the map to user containers so existing controllers can copy it to replicas.
  const tags = groupTags(resourcePrincipals.withTag(details.freeformTags, details.containers), groupId, 'master');
  if (context?.stateMode === 'runtime') {
    settings.stateMode = 'runtime';
    settings.revisionId = context.revisionId || randomUUID();
    if (context.rolloutBarrier) settings.rolloutBarrier = context.rolloutBarrier;
    const config = { v: 2, n: settings.minReplicas, x: settings.maxReplicas, a: settings.scaleOutEnabled,
      lb: settings.loadBalancer.type, bp: settings.loadBalancer.backendPort, bs: settings.loadBalancer.backendSetName,
      hp: settings.health.port, h: settings.health.path, lp: settings.loadBalancer.create?.listenerPort, p: settings.loadBalancer.protocol };
    tags[CONFIG_TAG] = JSON.stringify(config);
    if ([...tags[CONFIG_TAG]].length > 256) { delete config.h; tags[CONFIG_TAG] = JSON.stringify(config); }
    if ([...tags[CONFIG_TAG]].length > 256) fail('Master configuration snapshot exceeds the OCI tag value limit');
    tags[REVISION_TAG] = settings.revisionId;
  } else tags[CONTROL_TAG] = JSON.stringify({ v: 1, d: settings.minReplicas, p: false, c: Date.now(), s: 'STARTING' });
  if (Object.keys(tags).length + (context?.stateMode === 'runtime' ? 1 : 2) > 10) fail('Autoscaling requires five free-form tag slots on the master');
  resourcePrincipals.validateTags(tags);
  groupTags(tags, groupId, 'child', randomUUID()); // Validate child tag budget before creating the master.
  settings.groupId = groupId;
  // Copy only SDK create fields supplied by the existing create path; no credentials are stored in state.
  const master = structuredClone(details);
  master.freeformTags = tags;
  master.containerRestartPolicy = 'ALWAYS';
  master.containers = master.containers.map(c => ({ ...c, freeformTags: {
    ...(context?.preserveContainerTags ? c.freeformTags : {}), ...tags
  } }));
  const logWriters = master.containers.filter(isControllerLogWriter);
  if (logWriters.length > 1) fail('Configure only one LogWriter for the controller log');
  let logMount;
  if (logWriters.length) {
    const writer = logWriters[0];
    required(writer.environmentVariables.log_ocid, 'controller LogWriter log_ocid', /^ocid1\.log\.[a-zA-Z0-9._-]+$/);
    required(writer.environmentVariables.log_header, 'controller LogWriter log_header');
    logMount = (writer.volumeMounts || []).filter(mount => mount.mountPath && CONTROLLER_LOG_FILE.startsWith(`${mount.mountPath.replace(/\/$/, '')}/`))
      .sort((a, b) => b.mountPath.length - a.mountPath.length)[0];
    if (!logMount || !master.volumes?.some(volume => volume.name === logMount.volumeName && volume.volumeType === 'EMPTYDIR')) fail('Controller LogWriter requires a shared EMPTYDIR volume covering its log_file');
  }
  settings.controllerLogEnabled = Boolean(logMount);
  master.containers.push({
    displayName: CONTROLLER_NAME,
    imageUrl: settings.controllerImage,
    isResourcePrincipalDisabled: false,
    resourceConfig: { memoryLimitInGBs: 0.5, vcpusLimit: 0.25 },
    freeformTags: { ...tags },
    environmentVariables: { CI_COMPOSE_AUTOSCALING: JSON.stringify(settings), ...(logMount ? { CI_COMPOSE_AUTOSCALER_LOG_FILE: CONTROLLER_LOG_FILE } : {}) },
    ...(logMount ? { volumeMounts: [{ ...logMount, isReadOnly: false }] } : {})
  });
  return master;
}
function pick(object, fields) {
  return Object.fromEntries(fields.filter(key => object[key] !== undefined).map(key => [key, structuredClone(object[key])]));
}
function emptySecurityDefault(value) {
  return value === undefined || value === null || value === '' ||
    typeof value === 'object' && Object.values(value).every(emptySecurityDefault);
}
// GET responses contain service defaults which are not public CREATE inputs.
// In particular, seLinuxOptions:{type:null} still triggers the service whitelist.
function createSecurityContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) fail('Invalid container security context');
  if (context.securityContextType && context.securityContextType !== 'LINUX') fail('Unsupported container security context type');
  const fields = ['securityContextType', 'runAsUser', 'runAsGroup', 'isNonRootUserCheckEnabled', 'isRootFileSystemReadonly', 'capabilities'];
  for (const [key, value] of Object.entries(context)) {
    if (!fields.includes(key) && !emptySecurityDefault(value)) fail(`Cannot clone non-default unsupported container security field: ${key}`);
  }
  const result = { securityContextType: 'LINUX' };
  for (const key of fields.slice(1, -1)) if (context[key] !== undefined && context[key] !== null) result[key] = structuredClone(context[key]);
  if (context.capabilities != null) {
    for (const [key, value] of Object.entries(context.capabilities)) {
      if (!['addCapabilities', 'dropCapabilities'].includes(key) && !emptySecurityDefault(value)) fail(`Cannot clone unsupported container capability field: ${key}`);
    }
    result.capabilities = pick(context.capabilities, ['addCapabilities', 'dropCapabilities'].filter(key => context.capabilities[key] != null));
  }
  return result;
}
function sanitizeCreateSecurityContexts(details) {
  const result = structuredClone(details);
  for (const container of result.containers || []) {
    if (container.securityContext == null) delete container.securityContext;
    else container.securityContext = createSecurityContext(container.securityContext);
  }
  return result;
}
function childFromMaster(master, containers, operation, displayName) {
  const details = pick(master, ['compartmentId', 'availabilityDomain', 'faultDomain', 'shape', 'volumes', 'dnsConfig']);
  if (master.imagePullSecrets?.length) fail('Autoscaling replicas require images accessible without stored imagePullSecrets');
  details.displayName = displayName;
  details.shapeConfig = pick(master.shapeConfig, ['ocpus', 'memoryInGBs']);
  details.containerRestartPolicy = 'ALWAYS';
  const application = containers.filter(c => !isController(c));
  resourcePrincipals.assertReadable(master.freeformTags, application);
  details.freeformTags = groupTags(resourcePrincipals.withTag(master.freeformTags, application), master.freeformTags[GROUP_TAG], 'child', operation);
  resourcePrincipals.validateTags(details.freeformTags);
  details.vnics = master.vnics.map((vnic, index) => ({
    ...pick(vnic, ['subnetId', 'nsgIds', 'skipSourceDestCheck']),
    isPublicIpAssigned: false,
    ...(vnic.purpose ? { purpose: vnic.purpose } : index === 0 ? { purpose: 'PRIMARY' } : {})
  }));
  details.containers = application.map(c => ({
    ...pick(c, ['displayName', 'imageUrl']),
    ...(typeof c.isResourcePrincipalDisabled === 'boolean' ? { isResourcePrincipalDisabled: c.isResourcePrincipalDisabled } : {}),
    ...pick(c, ['resourceConfig', 'environmentVariables', 'arguments', 'command', 'volumeMounts', 'securityContext', 'healthChecks']),
    freeformTags: { ...details.freeformTags }
  }));
  if (!details.containers.length) fail('Replica template has no application containers');
  // Never propagate the controller, its settings, fixed VNIC IPs or generated DNS names.
  return sanitizeCreateSecurityContexts(details);
}
function nextName(masterName, instances) {
  const base = `${masterName} auto-scaled`;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}\\s*(\\d+)$`, 'i');
  const numbers = instances.map(item => Number(pattern.exec(item.displayName || '')?.[1] || 0));
  return `${base} ${Math.max(0, ...numbers) + 1}`;
}
function standaloneFromMaster(master, containers, operation) {
  const details = childFromMaster(master, containers, operation, master.displayName);
  for (const key of [GROUP_TAG, ROLE_TAG, CONTROL_TAG, PENDING_TAG, ENDPOINT_TAG, CONFIG_TAG, REVISION_TAG]) delete details.freeformTags[key];
  // The operation token allows a retried disable to find the replacement instead of creating it twice.
  details.freeformTags[OP_TAG] = operation;
  details.vnics = master.vnics.map((vnic, index) => ({ ...details.vnics[index],
    isPublicIpAssigned: Boolean(vnic.isPublicIpAssigned),
    ...(vnic.displayName ? { displayName: vnic.displayName } : {}) }));
  details.containers.forEach(container => { container.freeformTags = { ...details.freeformTags }; });
  return details;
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
module.exports = { CONTROLLER_NAME, isController, CONTROLLER_LOG_FILE, GROUP_TAG, ROLE_TAG, OP_TAG, CONTROL_TAG, PENDING_TAG, ENDPOINT_TAG, CONFIG_TAG, REVISION_TAG, normalizeSettings, prepareMaster, childFromMaster, standaloneFromMaster, nextName, loadBalancerDetails, sanitizeCreateSecurityContexts };
