'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildGroupTerraform } = require('../server/autoscaling/terraform-export');
const { normalizeSettings } = require('../server/autoscaling/model');

function fixture(type = 'lb') {
  const input = { enabled: true, minReplicas: 2, maxReplicas: 4, scaleOutEnabled: true,
    loadBalancer: { type, backendPort: 8080, create: { displayName: 'PHP LB', subnetIds: ['public-subnet'], protocol: type === 'lb' ? 'HTTP' : 'TCP' } } };
  return { master: { id: 'source-master', lifecycleState: 'ACTIVE', displayName: 'PHP 3', compartmentId: 'compartment',
    availabilityDomain: 'tenant:AD-1', shape: 'CI.Standard.A1.Flex', shapeConfig: { ocpus: 1, memoryInGBs: 6 },
    freeformTags: { architecture: 'ARM64', 'php-app': '8080', ciComposeGroup: 'old-group', ciComposeRevision: 'old-revision', ciComposeRole: 'master', ciComposeConfig: 'old-config', ciComposeOperation: 'old-operation' },
    volumes: [{ name: 'logs', volumeType: 'EMPTYDIR', backingStore: 'EPHEMERAL_STORAGE' }] },
    containers: [{ displayName: 'php-app', imageUrl: 'php:test', resourceConfig: { memoryLimitInGBs: 1, vcpusLimit: 0.5 },
      environmentVariables: { IDLE_MS: '100', TEMPLATE: '${secret} %{if true}', QUOTE: '"\n' }, command: ['apache'], arguments: ['-DFOREGROUND'],
      isResourcePrincipalDisabled: true, volumeMounts: [{ volumeName: 'logs', mountPath: '/var/log', isReadOnly: false }],
      securityContext: { securityContextType: 'LINUX', runAsUser: 1000, seLinuxOptions: { type: null } },
      healthChecks: [{ healthCheckType: 'HTTP', path: '/ready', port: 8080 }] },
    { displayName: 'LogWriter', imageUrl: 'log:test', environmentVariables: { log_file: '/var/log/ci-compose/autoscaler.log', log_ocid: 'ocid1.log.oc1.region.test', log_header: 'PHP' }, volumeMounts: [{ volumeName: 'logs', mountPath: '/var/log' }] },
    { displayName: 'CIComposeAutoscaler', imageUrl: 'old-controller', environmentVariables: { CI_COMPOSE_AUTOSCALING: 'old-group' } }],
    vnics: [{ subnetId: 'private-subnet', isPublicIpAssigned: true, nsgIds: ['existing-nsg'], privateIp: '10.0.0.1', hostnameLabel: 'source' }],
    settings: { ...normalizeSettings(input, { region: 'us-phoenix-1', compartmentId: 'compartment' }), stateMode: 'runtime' },
    configuration: { id: 'selected', revision: 7, name: 'PHP', config: { projectName: 'PHP', region: 'us-phoenix-1', compartmentId: 'compartment' }, projectResources: { autoscaling: input } } };
}

test('export creates a complete independent Terraform baseline; controller discovers it without copying source identity', () => {
  const source = fixture(), original = structuredClone(source);
  const result = buildGroupTerraform(source), tf = JSON.parse(result.terraformConfig);
  assert.deepEqual(source, original);
  assert.equal(result.terraformFileName, 'main.tf.json'); assert.equal(result.configurationRevision, 7);
  const { master, replica } = tf.resource.oci_container_instances_container_instance;
  assert.equal(replica.count, 1); assert.equal(replica.containers.length, 2); assert.equal(master.containers.length, 3);
  assert.equal(master.containers.filter(c => c.display_name === 'CIComposeAutoscaler').length, 1);
  assert.equal(master.shape_config[0].memory_in_gbs, 6);
  assert.equal(master.containers[0].resource_config[0].memory_limit_in_gbs, 1);
  assert.equal(master.containers[0].is_resource_principal_disabled, true);
  assert.equal(master.containers[0].environment_variables.TEMPLATE, '$${secret} %%{if true}');
  assert.equal(master.containers[0].security_context[0].run_as_user, 1000);
  assert.equal(master.vnics[0].subnet_id, 'private-subnet'); assert.equal(master.vnics[0].is_public_ip_assigned, true);
  assert.equal(replica.vnics[0].is_public_ip_assigned, false); assert.equal(master.vnics[0].private_ip, undefined);
  assert.equal(master.freeform_tags.ciComposeGroup, '${random_uuid.group.result}');
  assert.equal(replica.freeform_tags.ciComposeRole, 'child'); assert.equal(replica.freeform_tags.ciComposeConfig, undefined);
  assert.ok(master.depends_on.includes('oci_container_instances_container_instance.replica'));
  const controller = tf.locals.controller_settings;
  assert.equal(controller.loadBalancer.id, '${oci_load_balancer_load_balancer.group.id}');
  assert.equal(controller.loadBalancer.create, undefined); assert.equal(controller.rolloutBarrier, undefined);
  assert.equal(controller.minReplicas, 2); assert.equal(controller.maxReplicas, 4);
  // LB backend membership is computed-only; controller writes do not become configured Terraform backends.
  assert.equal(tf.resource.oci_load_balancer_backend_set.app.backend, undefined);
  for (const stale of ['old-group','old-operation','old-revision','old-controller','10.0.0.1','source-master']) assert.ok(!result.terraformConfig.includes(stale), stale);
});

test('NLB export uses the NLB-specific resources, health interval and source preservation settings', () => {
  const tf = JSON.parse(buildGroupTerraform(fixture('nlb')).terraformConfig);
  assert.equal(tf.resource.oci_network_load_balancer_network_load_balancer.group.subnet_id, 'public-subnet');
  const set = tf.resource.oci_network_load_balancer_backend_set.app;
  assert.equal(set.is_preserve_source, false); assert.equal(set.health_checker[0].interval_in_millis, 10000);
  assert.equal(set.backends, undefined);
  assert.equal(tf.resource.oci_network_load_balancer_listener.app.protocol, 'TCP');
});

test('export preserves FSS mounts, encryption and mount options; incomplete or unsupported definitions fail closed', () => {
  const f = fixture();
  f.master.volumes.push({ name: 'shared', volumeType: 'OCI_FSS_FILE_SYSTEM', mountTarget: { id: 'mt' }, export: { id: 'export' }, security: { isEncryptedInTransit: true }, mountCommand: { mountOptions: [{ option: 'nfsvers', value: '3' }] } });
  f.containers[0].volumeMounts.push({ volumeName: 'shared', mountPath: '/data', isReadOnly: true });
  const tf = JSON.parse(buildGroupTerraform(f).terraformConfig);
  const master = tf.resource.oci_container_instances_container_instance.master;
  assert.equal(master.volumes[1].mount_target[0].id, 'mt'); assert.equal(master.volumes[1].security[0].is_encrypted_in_transit, true);
  assert.equal(master.containers[0].volume_mounts[1].is_read_only, true);
  delete f.master.volumes[1].export; assert.throws(() => buildGroupTerraform(f), /complete supported volume/);
});

test('export refuses cross-scope sources, replicas, unstable/legacy groups and masked registry credentials', () => {
  for (const mutate of [f => f.master.compartmentId = 'other', f => f.master.freeformTags.ciComposeRole = 'child',
    f => f.master.lifecycleState = 'UPDATING', f => f.settings.stateMode = 'legacy', f => f.master.imagePullSecrets = [{}],
    f => f.configuration.projectResources.autoscaling.enabled = false]) {
    const f = fixture(); mutate(f); assert.throws(() => buildGroupTerraform(f), { statusCode: 409 });
  }
});

module.exports.fixture = fixture;
