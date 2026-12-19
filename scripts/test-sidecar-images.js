'use strict';
// Local image contracts with synthetic OCI responses. No cloud requests or credentials.
// DOCKER_CONTEXT=colima node scripts/test-sidecar-images.js [version]
const { execFileSync } = require('node:child_process');
const version = process.argv[2] || require('../server/autoscaling/package.json').version;
if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw new Error('Invalid image version');
function contract(kind, expectedVersion) {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const { Readable } = require('node:stream');
  const { pipeline } = require('node:stream/promises');
  const path = require('node:path');
  assert.equal(process.version, 'v22.23.5');
  assert.equal(process.getuid(), 1000);
  assert.equal(process.getgid(), kind === 'log' ? 33 : 1000);
  assert.equal(fs.existsSync('/bin/sh'), false);
  const pkg = require(kind === 'autoscaler' ? './server/autoscaling/package.json' : './package.json');
  assert.equal(pkg.version, expectedVersion);
  for (const file of ['/config','/oci_api_key.pem','/app/.oci','/.oci','/app/secret.txt','/app/log.data',
    '/usr/local/lib/node_modules/npm','/usr/local/lib/node_modules/corepack']) assert.equal(fs.existsSync(file), false, file);
  if (kind === 'autoscaler') {
    const { normalizeSettings } = require('./server/autoscaling/model');
    const settings = normalizeSettings({ enabled: true, compartmentId: 'test-compartment', region: 'eu-frankfurt-1',
      loadBalancer: { type: 'lb', backendPort: 8080, create: { displayName: 'Test', subnetIds: ['test-subnet'] } } });
    assert.equal(settings.loadBalancer.backendPort, 8080);
    require('./server/autoscaling/run');
    return;
  }
  const serviceName = { os: 'oci-objectstorage', log: 'oci-loggingingestion', vault: 'oci-secrets', adbwallet: 'oci-database' }[kind];
  const realService = require(serviceName);
  const className = { os: 'ObjectStorageClient', log: 'LoggingClient', vault: 'SecretsClient', adbwallet: 'DatabaseClient' }[kind];
  assert.equal(typeof realService[className], 'function');
  const root = fs.mkdtempSync('/tmp/sidecar-contract-');
  const logs = [], writes = [], password = 'synthetic-wallet-password', secret = 'synthetic-secret-content';
  const env = { data_path: root, os_bucket: 'synthetic-bucket', reload_delay: '0',
    secrets_file: path.join(root,'secret.txt'), secret_ocid: 'synthetic-secret-id',
    log_ocid: 'synthetic-log-id', log_file: path.join(root,'app.log'), log_header: 'contract',
    adb_ocid: 'ocid1.autonomousdatabase.oc1.eu-frankfurt-1.synthetic', wallet_password: password, wallet_path: root };
  let wallet;
  if (kind === 'adbwallet') { const Zip = require('adm-zip'); const zip = new Zip(); zip.addFile('nested/tnsnames.ora', Buffer.from('synthetic-wallet')); wallet = zip.toBuffer(); }
  class Client {
    async getNamespace() { return { value: 'synthetic-namespace' }; }
    async listObjects() { return { listObjects: { objects: [{ name: 'nested/config.txt' }] } }; }
    async getObject(request) { assert.equal(request.objectName, 'nested/config.txt'); return { value: Readable.from([Buffer.from('synthetic-object')]), contentType: 'text/plain' }; }
    async getSecretBundle(request) { assert.equal(request.stage, 'CURRENT'); return { secretBundle: { secretBundleContent: { content: Buffer.from(secret).toString('base64') } } }; }
    async putLogs(request) { writes.push(request); }
    async generateAutonomousDatabaseWallet(request) {
      assert.equal(this.regionId, 'eu-frankfurt-1');
      assert.equal(request.generateAutonomousDatabaseWalletDetails.password, password);
      return { value: Readable.from([wallet]) };
    }
  }
  Object.assign(process.env, env);
  const sidecar = require('./index');
  const client = new Client();
  const oldLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  const result = kind === 'log'
    ? pipeline(Readable.from(['synthetic-log-line']), sidecar.sink(client))
    : sidecar.refresh(client);
  return result.then(() => {
    if (kind === 'os') assert.equal(fs.readFileSync(path.join(root,'nested/config.txt'),'utf8'), 'synthetic-object');
    if (kind === 'vault') assert.equal(fs.readFileSync(env.secrets_file,'utf8'), secret);
    if (kind === 'log') {
      assert.equal(writes.length, 1);
      assert.equal(writes[0].logId, env.log_ocid);
      assert.equal(writes[0].putLogsDetails.logEntryBatches[0].entries[0].data, 'synthetic-log-line');
    }
    if (kind === 'adbwallet') assert.equal(fs.readFileSync(path.join(root,'nested/tnsnames.ora'),'utf8'), 'synthetic-wallet');
    assert.ok(logs.every(line => !line.includes(secret) && !line.includes(password)));
  }).finally(() => { console.log = oldLog; fs.rmSync(root, { recursive: true, force: true }); });
}
for (const kind of ['os','log','vault','adbwallet','autoscaler']) {
  for (const arch of ['arm64','amd64']) {
    const image = `mikarinneoracle/ci-sidecar-${kind}:${version}${arch === 'amd64' ? '-amd64' : ''}`;
    const program = `Promise.resolve((${contract.toString()})(${JSON.stringify(kind)},${JSON.stringify(version)})).then(() => console.log('PASS ${kind} ${arch}'), error => { console.error(error); process.exitCode = 1; });`;
    process.stdout.write(execFileSync('docker', ['run','--rm','--network','none','--platform',`linux/${arch}`,'--entrypoint','node',image,'-e',program], { encoding: 'utf8', timeout: 60000 }));
  }
}
