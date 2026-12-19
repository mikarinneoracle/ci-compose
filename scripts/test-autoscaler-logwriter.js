'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readerImage = process.argv[2] || 'mikarinneoracle/ci-sidecar-log:2.0.3';
const loggerFile = path.resolve(__dirname, '../server/autoscaling/logger.js');
const program = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const TailFile = require('@logdna/tail-file');
const { createLogger } = (() => {
  const module = {};
  ${fs.readFileSync(loggerFile, 'utf8')}
  return module.exports;
})();
const file = '/shared/autoscaler.log';
const logger = createLogger(file, { maxBytes: 300, output: { info() {}, error() {} } });
let received = '';
const tail = new TailFile(file, { encoding: 'utf8' });
const { sink } = require('./index');
const { pipeline } = require('node:stream/promises');
Object.assign(process.env, { log_file: file, log_header: 'test', log_ocid: 'synthetic' });
const client = { async putLogs(request) { received += request.putLogsDetails.logEntryBatches[0].entries[0].data; } };
async function seen(type) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (received.includes(type)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Reader did not receive ' + type);
}
(async () => {
  await tail.start();
  const delivery = pipeline(tail, sink(client));
  try {
    for (const type of ['SCALE_REQUESTED', 'CHILD_CREATED', 'SCALE_COMPLETE', 'RECONCILE_ERROR']) {
      logger.info({ type, groupId: 'test-group', detail: 'local integration test' });
      await seen(type);
    }
    assert.ok(fs.existsSync(file + '.1'));
    console.log('LogWriter received all controller events across log rotation; no OCI calls made.');
  } finally { await tail.quit(); await delivery; }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;
const output = execFileSync('docker', ['run', '--rm', '--network', 'none', '--read-only',
  '--tmpfs', '/shared:uid=1000,gid=1000,mode=0700', '--entrypoint', 'node', readerImage, '-e', program],
  { encoding: 'utf8', timeout: 30000 });
process.stdout.write(output);
