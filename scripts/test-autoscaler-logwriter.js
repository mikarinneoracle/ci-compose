'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readerImage = process.argv[2] || 'mikarinneoracle/ci-sidecar-log:0.1.1-arm';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'autoscaler-tail-'));
const loggerFile = path.resolve(__dirname, '../server/autoscaling/logger.js');
const program = `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const TailFile = require('@logdna/tail-file');
const { createLogger } = require('/test/logger.js');
const file = '/shared/autoscaler.log';
const logger = createLogger(file, { maxBytes: 300, output: { info() {}, error() {} } });
let received = '';
const tail = new TailFile(file, { encoding: 'utf8' }).on('data', chunk => { received += chunk.toString(); });
async function seen(type) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (received.includes(type)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Reader did not receive ' + type);
}
(async () => {
  await tail.start();
  try {
    for (const type of ['SCALE_REQUESTED', 'CHILD_CREATED', 'SCALE_COMPLETE', 'RECONCILE_ERROR']) {
      logger.info({ type, groupId: 'test-group', detail: 'local integration test' });
      await seen(type);
    }
    assert.ok(fs.existsSync(file + '.1'));
    console.log('Published LogWriter tail library received all controller events across log rotation; no OCI calls made.');
  } finally { await tail.quit(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;
try {
  const output = execFileSync('docker', ['run', '--rm', '--network', 'none', '--entrypoint', 'node',
    '-v', `${directory}:/shared`, '-v', `${loggerFile}:/test/logger.js:ro`, readerImage, '-e', program], { encoding: 'utf8' });
  process.stdout.write(output);
} finally { fs.rmSync(directory, { recursive: true, force: true }); }
