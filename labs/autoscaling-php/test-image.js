'use strict';
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { isIP } = require('node:net');
const image = process.argv[2] || 'mikarinneoracle/ci-compose-autoscaling-php:0.1.0';
const platform = process.argv[3];
const readOnly = process.argv[4] === '--read-only';
const docker = args => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function main() {
  const id = docker(['run', '-d', '--rm', ...(platform ? ['--platform', platform] : []),
    ...(readOnly ? ['--read-only', '--tmpfs', '/tmp'] : ['--mount', 'type=tmpfs,destination=/var/log']),
    '-e', 'IDLE_MS=150', '-e', 'APP_WORKERS=1', '-p', '127.0.0.1::8080', image]);
  try {
    const base = `http://${docker(['port', id, '8080/tcp'])}`;
    let ready;
    for (let i = 0; i < 60; i++) {
      try { ready = await fetch(`${base}/ready`); if (ready.ok) break; } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(ready?.status, 200); assert.deepEqual(await ready.json(), { ready: true });
    assert.equal(docker(['exec', id, 'cat', '/tmp/ci-compose-httpd.pid']), '1');
    for (const path of ['/health', '/health/']) {
      const health = await fetch(`${base}${path}`);
      assert.equal(health.status, 200);
      assert.match(health.headers.get('content-type'), /application\/json/);
      assert.deepEqual(await health.json(), { healthy: true });
    }
    const statsResponse = await fetch(`${base}/stats`, { headers: { 'X-Forwarded-For': '198.51.100.123', 'X-Real-IP': '198.51.100.123' } });
    const stats = await statsResponse.json();
    assert.ok(isIP(stats.instance), 'Replica identity must be a local IP address');
    const addresses = docker(['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{.GlobalIPv6Address}} {{end}}', id]).split(/\s+/);
    assert.ok(addresses.includes(stats.instance), 'Replica identity must belong to the serving container');
    assert.equal(statsResponse.headers.get('x-replica'), stats.instance);
    assert.notEqual(stats.instance, '198.51.100.123', 'Client forwarding headers cannot set replica identity');
    assert.equal(stats.idleMs, 150);
    assert.match(stats.phpVersion, /^8\.5\./); assert.ok(Number(stats.phpVersion.split('.')[2]) >= 12);
    assert.ok(['', '0'].includes(stats.sessionUploadProgress)); assert.ok(['', '0'].includes(stats.fileUploads));
    const apache = docker(['exec', id, 'httpd', '-v']);
    assert.match(apache, /Apache\/2\.4\./); assert.ok(Number(apache.match(/Apache\/2\.4\.(\d+)/)[1]) >= 69);
    let completed = 0;
    const requests = Promise.all(Array.from({ length: 8 }, async () => {
      const requestedAt = performance.now();
      const response = await fetch(`${base}/work`); assert.equal(response.status, 200);
      assert.ok(response.headers.get('x-replica')); completed++;
      return { ...await response.json(), clientElapsedMs: performance.now() - requestedAt };
    }));
    await new Promise(resolve => setTimeout(resolve, 50));
    const start = performance.now();
    assert.equal((await fetch(`${base}/ready`)).status, 200);
    const readinessMs = Math.round(performance.now() - start);
    assert.ok(completed < 8, 'Readiness must respond while work is still in progress');
    const results = await requests;
    assert.ok(results.every(result => result.instance === stats.instance));
    const longest = Math.round(Math.max(...results.map(result => result.clientElapsedMs)));
    assert.ok(longest >= 800, 'Work requests must queue behind one work slot');
    assert.ok(readinessMs < longest / 2, 'Readiness must bypass the simulated work queue');
    assert.equal((await fetch(`${base}/work`, { method: 'POST', body: 'not accepted' })).status, 405);
    await new Promise(resolve => setTimeout(resolve, 200));
    const entries = (readOnly ? docker(['logs', id]) : docker(['exec', id, 'cat', '/var/log/ci-compose/autoscaler.log']))
      .split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    assert.ok(entries.some(entry => entry.source === 'php-app' && entry.type === 'APP_HTTP_REQUEST' && entry.path === '/work' && entry.status === 200));
    assert.ok(entries.some(entry => entry.status === 405));
    // Simulate the controller moving the shared file during rotation.
    if (!readOnly) docker(['exec', id, 'mv', '/var/log/ci-compose/autoscaler.log', '/var/log/ci-compose/autoscaler.log.1']);
    await fetch(`${base}/stats?private_test_value=do-not-log`);
    await new Promise(resolve => setTimeout(resolve, 200));
    const rotated = readOnly ? docker(['logs', id]) : docker(['exec', id, 'cat', '/var/log/ci-compose/autoscaler.log']);
    assert.ok(rotated.includes('"path":"/stats"')); assert.ok(!rotated.includes('do-not-log'));
    console.log(JSON.stringify({ image, platform, readOnly, phpVersion: stats.phpVersion, apache: apache.split('\n')[0],
      sessionUploadProgress: stats.sessionUploadProgress, fileUploads: stats.fileUploads,
      concurrentRequests: 8, longestWorkMs: longest, readinessMs, status: 'passed' }));
  } catch (error) {
    console.error(docker(['logs', id])); throw error;
  } finally { docker(['stop', id]); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
