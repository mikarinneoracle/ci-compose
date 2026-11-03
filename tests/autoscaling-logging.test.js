'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLogger } = require('../server/autoscaling/logger');
const { policyPlan } = require('../server/autoscaling/policies');
const { normalizeSettings, prepareMaster, childFromMaster, standaloneFromMaster, CONTROLLER_NAME, CONTROLLER_LOG_FILE } = require('../server/autoscaling/model');

function fixture() {
  const settings = normalizeSettings({ enabled: true, compartmentId: 'compartment', region: 'eu-frankfurt-1',
    loadBalancer: { type: 'lb', backendPort: 8080, create: { displayName: 'Test LB', subnetIds: ['subnet'] } } });
  const details = { displayName: 'Test 1', compartmentId: 'compartment', shapeConfig: { ocpus: 1, memoryInGBs: 6 },
    vnics: [{ subnetId: 'subnet' }], freeformTags: { app: '8080' },
    volumes: [{ name: 'logs', volumeType: 'EMPTYDIR' }], containers: [
      { displayName: 'app', imageUrl: 'app:1' },
      { displayName: 'LogWriter', imageUrl: 'mikarinneoracle/ci-sidecar-log:0.1.1',
        environmentVariables: { log_file: CONTROLLER_LOG_FILE, log_ocid: 'ocid1.log.oc1.eu-frankfurt-1.example', log_header: 'autoscaler' },
        volumeMounts: [{ volumeName: 'logs', mountPath: '/var/log' }] }
    ] };
  return { settings, details };
}
test('controller shares the configured log volume while replicas and standalone replacements retain every user sidecar', () => {
  const { details, settings } = fixture(); const master = prepareMaster(details, settings, {});
  const controller = master.containers.find(c => c.displayName === CONTROLLER_NAME);
  assert.deepEqual(controller.volumeMounts, [{ volumeName: 'logs', mountPath: '/var/log', isReadOnly: false }]);
  assert.equal(controller.environmentVariables.CI_COMPOSE_AUTOSCALER_LOG_FILE, CONTROLLER_LOG_FILE);
  const runtime = JSON.parse(controller.environmentVariables.CI_COMPOSE_AUTOSCALING);
  assert.equal(normalizeSettings(runtime).controllerLogEnabled, true);
  assert.match(policyPlan(runtime, 'master', 'group').statements.join('\n'), /Allow dynamic-group id group to use log-content in compartment id compartment/);
  const child = childFromMaster(master, master.containers, 'token', 'Test 1 auto-scaled 1');
  assert.deepEqual(child.containers.map(c => c.displayName), ['app', 'LogWriter']);
  const { freeformTags: childTags, ...replicaWriter } = child.containers.find(c => c.displayName === 'LogWriter');
  const { freeformTags: masterTags, ...masterWriter } = master.containers.find(c => c.displayName === 'LogWriter');
  assert.deepEqual(replicaWriter, masterWriter, 'log destination, file path, image and mounts must remain unchanged');
  assert.deepEqual(child.volumes, master.volumes);
  const ordinary = standaloneFromMaster(master, master.containers, 'token');
  assert.deepEqual(ordinary.containers.map(c => c.displayName), ['app', 'LogWriter']);
  controller.displayName = 'CiComposeAutoscaler';
  assert.deepEqual(childFromMaster(master, master.containers, 'token', 'Legacy child').containers.map(c => c.displayName), ['app', 'LogWriter']);
  assert.deepEqual(standaloneFromMaster(master, master.containers, 'token').containers.map(c => c.displayName), ['app', 'LogWriter']);
  assert.throws(() => prepareMaster(master, settings, {}), /reserved/);
});
test('ordinary sidecar readers remain replicated and logging stays optional', () => {
  const { details, settings } = fixture(); details.containers[1].environmentVariables.log_file = '/var/log/app.log';
  const master = prepareMaster(details, settings, {});
  const controller = master.containers.find(c => c.displayName === CONTROLLER_NAME);
  assert.equal(controller.environmentVariables.CI_COMPOSE_AUTOSCALER_LOG_FILE, undefined);
  assert.equal(controller.volumeMounts, undefined);
  assert.equal(JSON.parse(controller.environmentVariables.CI_COMPOSE_AUTOSCALING).controllerLogEnabled, false);
  assert.equal(childFromMaster(master, master.containers, 'token', 'child').containers.length, 2);
});
test('controller log setup rejects missing volume or log destination before deployment', () => {
  const { details, settings } = fixture(); details.containers[1].volumeMounts = [];
  assert.throws(() => prepareMaster(details, settings, {}), /shared EMPTYDIR/);
  details.containers[1].environmentVariables.log_ocid = '***put here log OCID***';
  assert.throws(() => prepareMaster(details, settings, {}), /log_ocid/);
});
test('structured events reach stdout and file, including rotation without losing the newest event', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'autoscaler-log-'));
  try {
    const file = path.join(directory, 'controller.log'); const output = [];
    const logger = createLogger(file, { maxBytes: 230, output: { info: line => output.push(line), error: line => output.push(line) } });
    logger.info(JSON.stringify({ type: 'SCALE_REQUESTED', groupId: 'group' }));
    logger.info(JSON.stringify({ type: 'CHILD_CREATED', detail: 'child' }));
    logger.error({ type: 'RECONCILE_ERROR', code: 403 });
    assert.equal(output.length, 3); assert.ok(fs.existsSync(`${file}.1`));
    const last = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    assert.equal(last.type, 'RECONCILE_ERROR'); assert.equal(last.level, 'error'); assert.equal(last.code, 403);
    assert.equal(JSON.parse(output[0]).type, 'SCALE_REQUESTED');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
test('unwritable file cannot stop controller events from reaching stdout', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'autoscaler-log-fail-'));
  try {
    const blocker = path.join(directory, 'file'); fs.writeFileSync(blocker, 'not a directory');
    const output = [];
    const logger = createLogger(path.join(blocker, 'log'), { output: { info: line => output.push(line), error: line => output.push(line) } });
    assert.doesNotThrow(() => logger.info({ type: 'SCALE_COMPLETE' }));
    assert.ok(output.some(line => line.includes('SCALE_COMPLETE')));
    assert.equal(output.filter(line => line.includes('unavailable')).length, 1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
