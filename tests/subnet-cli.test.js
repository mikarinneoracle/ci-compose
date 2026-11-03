'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { listSubnets } = require('../server/utils/subnet-cli');
const { registerRoutes } = require('../server/autoscaling/routes');

test('subnet discovery passes saved scope as CLI arguments and normalizes available subnets', async () => {
  const result = await listSubnets({ compartmentId: 'compartment', region: 'eu-frankfurt-1',
    ociConfigFile: '~/OCI configs/config', ociConfigProfile: 'profile with spaces' }, async (command, args, options) => {
    assert.equal(command, 'oci');
    assert.deepEqual(args, ['network', 'subnet', 'list', '--compartment-id', 'compartment',
      '--all', '--output', 'json', '--config-file', `${os.homedir()}/OCI configs/config`,
      '--profile', 'profile with spaces', '--region', 'eu-frankfurt-1']);
    assert.equal(options.shell, undefined);
    return { stdout: JSON.stringify({ data: [
      { id: 'ready', 'display-name': 'Subnet', 'cidr-block': '10.0.0.0/24', 'lifecycle-state': 'AVAILABLE', 'prohibit-public-ip-on-vnic': true },
      { id: 'deleted', 'lifecycle-state': 'TERMINATED' }
    ] }) };
  });
  assert.deepEqual(result, [{ id: 'ready', displayName: 'Subnet', cidrBlock: '10.0.0.0/24', prohibitPublicIpOnVnic: true }]);
});

test('CLI failures are actionable and do not expose process output', async () => {
  await assert.rejects(listSubnets({ compartmentId: 'c' }, async () => {
    const error = new Error('sensitive process output'); error.code = 'ENOENT'; throw error;
  }), /OCI CLI is not installed/);
});

test('subnet route uses saved configuration and rejects missing scope before CLI execution', async () => {
  const routes = new Map(); let calls = 0;
  registerRoutes({ get(p, fn) { routes.set(p, fn); }, post() {} }, {
    getScope(req) {
      if (!req.query.configId) { const error = new Error('configId is required'); error.statusCode = 400; throw error; }
      return { configuration: { config: { region: 'saved-region', ociConfigProfile: 'saved-profile' } }, compartmentId: 'saved-compartment' };
    },
    async listConfiguredSubnets(config) {
      calls++;
      assert.deepEqual(config, { region: 'saved-region', ociConfigProfile: 'saved-profile', compartmentId: 'saved-compartment' });
      return [{ id: 'subnet' }];
    }
  });
  let status = 200; let data;
  const res = { status(value) { status = value; return this; }, json(value) { data = value; } };
  const handler = routes.get('/api/autoscaling/subnets');
  await handler({ query: {} }, res);
  assert.equal(status, 400); assert.equal(calls, 0);
  await handler({ query: { configId: 'selected', profile: 'untrusted-override' } }, res);
  assert.deepEqual(data, { success: true, data: [{ id: 'subnet' }] }); assert.equal(calls, 1);
});

test('card validation checks current scoped subnet visibility before saving public LB or NLB', async () => {
  const routes = new Map(); let discovered = []; let reads = 0;
  registerRoutes({ get() {}, post(path, fn) { routes.set(path, fn); } }, {
    getScope() { return { configuration: { config: { region: 'saved-region' } }, compartmentId: 'selected' }; },
    async listConfiguredSubnets(config) {
      assert.equal(config.compartmentId, 'selected'); assert.equal(config.region, 'saved-region');
      reads++; return discovered;
    }
  });
  const handler = routes.get('/api/autoscaling/validate');
  async function validate(type, isPrivate, enabled = true) {
    let status = 200; let data;
    await handler({ body: { autoscaling: { enabled, loadBalancer: {
      type, backendPort: 8080, create: { displayName: 'Test', subnetIds: ['subnet'], isPrivate }
    } } } }, { status(code) { status = code; return this; }, json(value) { data = value; } });
    return { status, data };
  }
  for (const type of ['lb', 'nlb']) {
    discovered = [{ id: 'subnet', displayName: 'Private subnet', prohibitPublicIpOnVnic: true }];
    const rejected = await validate(type, false);
    assert.equal(rejected.status, 400); assert.match(rejected.data.error, /requires a public subnet/);
    assert.equal((await validate(type, true)).status, 200);
    discovered = [{ id: 'subnet', prohibitPublicIpOnVnic: false }];
    assert.equal((await validate(type, false)).status, 200);
    discovered = [{ id: 'subnet' }];
    assert.match((await validate(type, false)).data.error, /Could not verify/);
    discovered = [];
    assert.match((await validate(type, false)).data.error, /unavailable/);
  }
  const before = reads;
  assert.equal((await validate('lb', false, false)).status, 200);
  assert.equal(reads, before, 'disabling does not require network discovery');
});
