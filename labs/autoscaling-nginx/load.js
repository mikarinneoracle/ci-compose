'use strict';
// A bounded, local load generator for the lab's /work endpoint.
const { performance } = require('node:perf_hooks');
async function run(target, concurrency = 4, seconds = 300) {
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol) || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 50 || !Number.isInteger(seconds) || seconds < 1 || seconds > 1800) {
    throw new Error('Use an HTTP(S) URL, concurrency 1..50 and duration 1..1800 seconds');
  }
  const deadline = performance.now() + seconds * 1000;
  const stats = { success: 0, failed: 0, totalMs: 0, replicas: new Set() };
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < deadline) {
      const start = performance.now();
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
        await response.text();
        if (!response.ok) throw new Error('HTTP failure');
        stats.success++; stats.totalMs += performance.now() - start;
        if (response.headers.get('x-replica')) stats.replicas.add(response.headers.get('x-replica'));
      } catch (_) { stats.failed++; }
    }
  }));
  console.log(JSON.stringify({ requests: stats.success, failed: stats.failed, meanMs: Math.round(stats.totalMs / Math.max(stats.success, 1)), replicas: [...stats.replicas] }, null, 2));
  return stats;
}
if (require.main === module) run(process.argv[2], Number(process.argv[3] || 4), Number(process.argv[4] || 300))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { run };
