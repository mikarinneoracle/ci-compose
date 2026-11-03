'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp } = require('../labs/autoscaling-node/server');

test('test app queues work, keeps readiness independent and reports the serving replica', async () => {
  const server = createApp({ IDLE_MS: '200', APP_WORKERS: '1', HOSTNAME: 'test-replica' });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const work = Promise.all(Array.from({ length: 3 }, async () => (await fetch(`${base}/work`)).json()));
    let stats;
    for (let i = 0; i < 30; i++) {
      stats = await (await fetch(`${base}/stats`)).json();
      if (stats.queued >= 2) break;
    }
    assert.equal(stats.active, 1); assert.equal(stats.queued, 2);
    assert.deepEqual(await (await fetch(`${base}/ready`)).json(), { ready: true, instance: 'test-replica' });
    const results = await work;
    assert.ok(results[2].elapsedMs > results[0].elapsedMs + 150);
    assert.ok(results.every(result => result.instance === 'test-replica'));
    const final = await (await fetch(`${base}/stats`)).json();
    assert.equal(final.completed, 3); assert.equal(final.active, 0); assert.equal(final.queued, 0);
  } finally { server.close(); server.closeAllConnections(); }
});
test('test app rejects invalid worker, delay and queue configuration', () => {
  assert.throws(() => createApp({ IDLE_MS: '-1' }), /IDLE_MS/);
  assert.throws(() => createApp({ APP_WORKERS: '0' }), /APP_WORKERS/);
  assert.throws(() => createApp({ MAX_QUEUE: '0' }), /MAX_QUEUE/);
});
