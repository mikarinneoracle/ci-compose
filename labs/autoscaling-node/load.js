'use strict';
// Usage: node labs/autoscaling-node/load.js http://<LB-IP>:80/work 20 360
const target = new URL(process.argv[2]);
const concurrency = Number(process.argv[3] || 20);
const seconds = Number(process.argv[4] || 360);
if (!['http:', 'https:'].includes(target.protocol) || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 1000 || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error('Use an HTTP URL, concurrency 1..1000, duration 1..3600 seconds');
const started = Date.now(); const end = started + seconds * 1000;
let latencies = []; let errors = 0; let completed = 0; let totalErrors = 0;
const instances = new Map();
function report() {
  if (!latencies.length && !errors) return;
  latencies.sort((a, b) => a - b);
  console.log(JSON.stringify({ elapsedSeconds: Math.round((Date.now() - started) / 1000), requests: latencies.length, errors,
    meanMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    p95Ms: latencies.length ? Math.round(latencies[Math.ceil(latencies.length * 0.95) - 1]) : null,
    totalCompleted: completed, totalErrors, instances: Object.fromEntries(instances) }));
  latencies = []; errors = 0;
}
async function worker() {
  while (Date.now() < end) {
    const at = performance.now();
    try {
      const response = await fetch(target, { signal: AbortSignal.timeout(30000) });
      const body = await response.json();
      if (!response.ok) { errors++; totalErrors++; }
      else { latencies.push(performance.now() - at); completed++; if (body.instance) instances.set(body.instance, (instances.get(body.instance) || 0) + 1); }
    } catch (_) { errors++; totalErrors++; }
  }
}
const timer = setInterval(report, 10000);
Promise.all(Array.from({ length: concurrency }, worker)).finally(() => { clearInterval(timer); report(); });
