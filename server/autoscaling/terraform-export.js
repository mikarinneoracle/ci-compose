'use strict';
const { normalizeSettings, prepareMaster, isController, sanitizeCreateSecurityContexts, GROUP_TAG, ROLE_TAG, CONFIG_TAG, REVISION_TAG } = require('./model');
const resourcePrincipals = require('../../public/js/container-resource-principals');

function reject(message) { const error = new Error(message); error.statusCode = 409; throw error; }
class Expression { constructor(value) { this.value = value; } }
const expression = value => new Expression(value);
// Terraform JSON evaluates string templates too. Only generated expressions may execute.
function literal(value) {
  if (value instanceof Expression) return '${' + value.value + '}';
  if (typeof value === 'string') return value.replace(/\$\{/g, '$$${').replace(/%\{/g, '%%{');
  if (Array.isArray(value)) return value.map(literal);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([,v]) => v !== undefined && v !== null).map(([k,v]) => [k, literal(v)]));
  return value;
}
const snake = value => value.replace(/GBs/g, 'Gbs').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase();
const fields = (source, names) => Object.fromEntries(names.filter(name => source?.[name] != null).map(name => [snake(name), source[name]]));

function containerBlock(container, tags) {
  const result = fields(container, ['imageUrl', 'displayName', 'environmentVariables', 'command', 'arguments', 'workingDirectory', 'isResourcePrincipalDisabled']);
  result.freeform_tags = tags;
  if (container.resourceConfig) result.resource_config = [fields(container.resourceConfig, ['memoryLimitInGBs', 'vcpusLimit'])];
  result.volume_mounts = (container.volumeMounts || []).map(m => fields(m, ['mountPath', 'volumeName', 'subPath', 'isReadOnly', 'partition']));
  if (container.securityContext) {
    const security = container.securityContext;
    result.security_context = [{ ...fields(security, ['securityContextType', 'runAsUser', 'runAsGroup', 'isNonRootUserCheckEnabled', 'isRootFileSystemReadonly']),
      ...(security.capabilities ? { capabilities: [fields(security.capabilities, ['addCapabilities','dropCapabilities'])] } : {}) }];
  }
  result.health_checks = (container.healthChecks || []).map(check => ({
    ...fields(check, ['healthCheckType', 'failureAction', 'failureThreshold', 'initialDelayInSeconds', 'intervalInSeconds', 'name', 'path', 'port', 'successThreshold', 'timeoutInSeconds']),
    ...(check.headers?.length ? { headers: check.headers.map(h => fields(h,['name','value'])) } : {})
  }));
  return result;
}
function volumeBlock(volume) {
  if (volume.volumeType === 'EMPTYDIR') return fields(volume, ['name', 'volumeType', 'backingStore']);
  if (volume.volumeType !== 'OCI_FSS_FILE_SYSTEM' || !volume.mountTarget?.id || !volume.export?.id) reject('Export requires complete supported volume definitions');
  return { ...fields(volume,['name','volumeType','subnetId']),
    mount_target: [{ id: volume.mountTarget.id, oci_fss_mount_target_type: 'OCID' }],
    export: [{ id: volume.export.id, oci_fss_export_type: 'OCID' }],
    security: [{ auth: volume.security?.auth || 'SYS', is_encrypted_in_transit: volume.security?.isEncryptedInTransit !== false }],
    ...(volume.mountCommand?.mountOptions?.length ? { mount_command: [{ mount_options: volume.mountCommand.mountOptions.map(m => fields(m,['option','value'])) }] } : {}) };
}

function buildGroupTerraform({ master, containers, vnics, settings, configuration }) {
  if (master.compartmentId !== configuration.config.compartmentId) reject('Export source is outside the selected compartment');
  if (master.freeformTags?.[ROLE_TAG] !== 'master' || !master.freeformTags?.[GROUP_TAG]) reject('Export the managed master, not a replica');
  if (settings.stateMode !== 'runtime') reject('Upgrade the group through master Edit → Save before exporting');
  if (!['ACTIVE','INACTIVE'].includes(master.lifecycleState)) reject('Wait for a stable master before exporting');
  if (master.imagePullSecrets?.length) reject('Export cannot copy masked image-pull credentials');
  if (!containers.length || !vnics.length || vnics.some(v => !v.subnetId)) reject('Export source containers or VNIC subnets are incomplete');
  const input = configuration.projectResources?.autoscaling;
  if (!input?.enabled || configuration.projectResources.removeAutoscaling) reject('Save the intended LB and Auto Scaling configuration before exporting');
  if (input.loadBalancer?.id) reject('Export requires a new group-owned balancer definition');
  const saved = normalizeSettings(input, { compartmentId: master.compartmentId, region: configuration.config.region,
    projectName: configuration.config.projectName || configuration.name });
  const app = sanitizeCreateSecurityContexts({ containers: containers.filter(c => !isController(c)) }).containers;
  resourcePrincipals.assertReadable(master.freeformTags, app);
  const sourceTags = Object.fromEntries(Object.entries(master.freeformTags || {}).filter(([key]) => !key.startsWith('ciCompose') || key === resourcePrincipals.tag));
  const details = prepareMaster({ displayName: master.displayName, compartmentId: master.compartmentId,
    freeformTags: sourceTags, containers: app, volumes: master.volumes || [] }, saved, { stateMode: 'runtime' });
  const controller = details.containers.find(isController);
  const controllerSettings = JSON.parse(controller.environmentVariables.CI_COMPOSE_AUTOSCALING);
  const generatedGroup = expression('random_uuid.group.result'), revision = expression('random_uuid.revision.result');
  controllerSettings.groupId = generatedGroup; controllerSettings.revisionId = revision;
  // Terraform creates the LB, listener and baseline children before starting the controller.
  const nlb = saved.loadBalancer.type === 'nlb';
  const lbType = nlb ? 'oci_network_load_balancer_network_load_balancer' : 'oci_load_balancer_load_balancer';
  const setType = nlb ? 'oci_network_load_balancer_backend_set' : 'oci_load_balancer_backend_set';
  const listenerType = nlb ? 'oci_network_load_balancer_listener' : 'oci_load_balancer_listener';
  const lbRef = `${lbType}.group`, setRef = `${setType}.app`, listenerRef = `${listenerType}.app`;
  controllerSettings.loadBalancer = { type: saved.loadBalancer.type, id: expression(`${lbRef}.id`),
    protocol: saved.loadBalancer.protocol, backendPort: saved.loadBalancer.backendPort,
    backendSetName: saved.loadBalancer.backendSetName, containerName: controllerSettings.loadBalancer.containerName };
  const masterTags = { ...details.freeformTags, [GROUP_TAG]: generatedGroup, [REVISION_TAG]: revision };
  // prepareMaster's compact summary has no generated identifiers, so it remains literal.
  const childTags = { ...masterTags, [ROLE_TAG]: 'child' }; delete childTags[CONFIG_TAG];
  const makeInstance = (child) => ({
    availability_domain: master.availabilityDomain, compartment_id: master.compartmentId,
    display_name: child ? expression('format("%s auto-scaled %d", var.deployment_name, count.index + 1)') : expression('var.deployment_name'),
    shape: master.shape, shape_config: [fields(master.shapeConfig, ['ocpus','memoryInGBs'])],
    ...(master.faultDomain ? { fault_domain: master.faultDomain } : {}),
    container_restart_policy: 'ALWAYS', state: 'ACTIVE',
    graceful_shutdown_timeout_in_seconds: master.gracefulShutdownTimeoutInSeconds ?? 10,
    freeform_tags: child ? childTags : masterTags,
    vnics: vnics.map(v => ({ ...fields(v,['subnetId','nsgIds','skipSourceDestCheck']), is_public_ip_assigned: child ? false : v.isPublicIpAssigned === true })),
    volumes: (master.volumes || []).map(volumeBlock),
    ...(master.dnsConfig ? { dns_config: [fields(master.dnsConfig,['nameservers','searches','options'])] } : {}),
    containers: (child ? app : details.containers).map(c => {
      const block = containerBlock(c, child ? childTags : masterTags);
      if (isController(c)) block.environment_variables.CI_COMPOSE_AUTOSCALING = expression('jsonencode(local.controller_settings)');
      return block;
    }),
    depends_on: child ? [listenerRef] : [listenerRef, 'oci_container_instances_container_instance.replica']
  });
  const create = saved.loadBalancer.create;
  const lb = { compartment_id: master.compartmentId, display_name: expression('var.load_balancer_name'), is_private: create.isPrivate,
    freeform_tags: { [GROUP_TAG]: generatedGroup },
    lifecycle: { ignore_changes: ['freeform_tags["ciComposeMaintenance"]','freeform_tags["ciComposeRevision"]'] } };
  if (nlb) Object.assign(lb, { subnet_id: create.subnetIds[0], is_preserve_source_destination: false });
  else Object.assign(lb, { subnet_ids: create.subnetIds, shape: 'flexible', shape_details: [{ minimum_bandwidth_in_mbps: create.minBandwidthMbps, maximum_bandwidth_in_mbps: create.maxBandwidthMbps }] });
  const backendSet = { name: saved.loadBalancer.backendSetName, policy: nlb ? 'FIVE_TUPLE' : 'ROUND_ROBIN',
    [nlb ? 'network_load_balancer_id' : 'load_balancer_id']: expression(`${lbRef}.id`),
    health_checker: [{ protocol: 'HTTP', port: saved.health.port, url_path: saved.health.path,
      return_code: saved.health.status, retries: 3, timeout_in_millis: saved.health.timeoutMs,
      [nlb ? 'interval_in_millis' : 'interval_ms']: 10000 }],
    ...(nlb ? { is_preserve_source: false, is_fail_open: false } : {}) };
  const listener = { name: 'app', default_backend_set_name: expression(`${setRef}.name`), port: create.listenerPort,
    protocol: create.protocol, [nlb ? 'network_load_balancer_id' : 'load_balancer_id']: expression(`${lbRef}.id`) };
  const notes = [
    'Independent new group. This export does not import or alter the source group. Stack creation does not run Plan or Apply.',
    'Terraform owns the master, configured minimum instances, LB, listener and backend set. Controller owns backend membership and any extra autoscaled replicas outside Terraform state.',
    'Do not mix CI Compose rolling/delete operations with Terraform Apply on this copy: replacements/deletions cause Terraform drift. Terraform Apply is not a CI Compose rolling update.',
    'Before destroying the stack, delete this exported group through CI Compose to remove extra autoscaled replicas too, then destroy/refresh the stack. Terraform alone cannot delete replicas outside its state.',
    'Existing subnets, NSGs, logs, FSS and IAM are reused; no network rules or IAM are created. App environment variables are present in this sensitive stack configuration.'
  ];
  const doc = { terraform: { required_version: '>= 1.5.0', required_providers: {
    oci: { source: 'oracle/oci', version: '>= 7.25.0, < 10.0.0' }, random: { source: 'hashicorp/random', version: '~> 3.6' } } },
    provider: { oci: { region: expression('var.region') } },
    variable: { region: { type: 'string', default: saved.region }, deployment_name: { type: 'string', default: `${master.displayName} copy` },
      load_balancer_name: { type: 'string', default: `${create.displayName} copy` } },
    locals: { controller_settings: controllerSettings, export_notes: notes },
    resource: { random_uuid: { group: {}, revision: {} }, [lbType]: { group: lb }, [setType]: { app: backendSet }, [listenerType]: { app: listener },
      oci_container_instances_container_instance: { replica: { count: saved.minReplicas - 1, ...makeInstance(true) }, master: makeInstance(false) } },
    output: { group_id: { value: generatedGroup }, master_id: { value: expression('oci_container_instances_container_instance.master.id') },
      replica_ids: { value: expression('oci_container_instances_container_instance.replica[*].id') },
      load_balancer_id: { value: expression(`${lbRef}.id`) }, load_balancer_addresses: { value: expression(`${lbRef}.${nlb ? 'ip_addresses' : 'ip_address_details'}`) },
      ownership_notes: { value: expression('local.export_notes') } } };
  return { terraformConfig: JSON.stringify(literal(doc), null, 2), terraformFileName: 'main.tf.json',
    summary: { name: `${master.displayName} copy`, initialInstances: saved.minReplicas, maxInstances: saved.maxReplicas,
      scaleOutEnabled: saved.scaleOutEnabled, balancerType: saved.loadBalancer.type.toUpperCase(), containers: app.map(c => c.displayName), notes },
    configurationRevision: configuration.revision };
}
module.exports = { buildGroupTerraform, literal };
