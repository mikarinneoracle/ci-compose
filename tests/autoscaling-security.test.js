'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { models } = require('oci-containerinstances');
const { childFromMaster, sanitizeCreateSecurityContexts, GROUP_TAG, ROLE_TAG } = require('../server/autoscaling/model');
const responseDefaults = () => ({ securityContextType: 'LINUX', runAsUser: null, runAsGroup: null,
  isNonRootUserCheckEnabled: false, isRootFileSystemReadonly: false, seLinuxOptions: { type: null }, seccompProfile: null });

test('OCI GET security defaults are omitted from replica CREATE, including SDK and raw FSS serialization', () => {
  const master = { compartmentId: 'compartment', shapeConfig: { ocpus: 1, memoryInGBs: 4 },
    vnics: [{ subnetId: 'private' }], volumes: [{ name: 'data', volumeType: 'OCI_FSS_FILE_SYSTEM' }],
    freeformTags: { [GROUP_TAG]: 'group', [ROLE_TAG]: 'master' } };
  const containers = [{ displayName: 'php-app', imageUrl: 'php:1', securityContext: responseDefaults() }];
  const before = structuredClone(containers);
  const child = childFromMaster(master, containers, 'operation', 'PHP 2 auto-scaled 1');
  for (const serialized of [child, models.CreateContainerInstanceDetails.getJsonObj(child)]) {
    assert.deepEqual(JSON.parse(JSON.stringify(serialized)).containers[0].securityContext,
      { securityContextType: 'LINUX', isNonRootUserCheckEnabled: false, isRootFileSystemReadonly: false });
  }
  assert.deepEqual(containers, before);
});

test('replica security filtering preserves UID/GID zero, hardening flags and capability lists', () => {
  const input = { containers: [{ securityContext: { ...responseDefaults(), runAsUser: 0, runAsGroup: 0,
    isNonRootUserCheckEnabled: true, isRootFileSystemReadonly: true,
    capabilities: { addCapabilities: ['CAP_NET_BIND_SERVICE'], dropCapabilities: ['CAP_NET_RAW'], serviceDefault: null } } }] };
  assert.deepEqual(sanitizeCreateSecurityContexts(input).containers[0].securityContext, { securityContextType: 'LINUX',
    runAsUser: 0, runAsGroup: 0, isNonRootUserCheckEnabled: true, isRootFileSystemReadonly: true,
    capabilities: { addCapabilities: ['CAP_NET_BIND_SERVICE'], dropCapabilities: ['CAP_NET_RAW'] } });
  assert.throws(() => sanitizeCreateSecurityContexts({ containers: [{ securityContext: { ...responseDefaults(), seLinuxOptions: { type: 'custom_t' } } }] }), /non-default unsupported.*seLinuxOptions/);
  assert.equal(sanitizeCreateSecurityContexts({ containers: [{ securityContext: null }] }).containers[0].securityContext, undefined);
});
