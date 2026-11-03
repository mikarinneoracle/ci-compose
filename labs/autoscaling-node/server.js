'use strict';
const http = require('node:http');
const os = require('node:os');

function integer(value, fallback, min, max, name) {
  const result = Number(value ?? fallback);
  if (!Number.isInteger(result) || result < min || result > max) throw new Error(`${name} must be ${min}..${max}`);
  return result;
}
function createApp(env = process.env) {
  const idleMs = integer(env.IDLE_MS, 100, 0, 30000, 'IDLE_MS');
  const workers = integer(env.APP_WORKERS, 1, 1, 128, 'APP_WORKERS');
  const maxQueue = integer(env.MAX_QUEUE, 1024, 1, 10000, 'MAX_QUEUE');
  const instance = env.HOSTNAME || os.hostname();
  const queue = []; const active = new Set();
  let completed = 0; let rejected = 0; let aborted = 0;
  const stats = () => ({ instance, idleMs, workers, active: active.size, queued: queue.length, completed, rejected, aborted });
  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  function pump() {
    while (active.size < workers && queue.length) {
      const job = queue.shift(); active.add(job);
      job.timer = setTimeout(() => {
        active.delete(job); completed++;
        send(job.res, 200, { ...stats(), elapsedMs: Math.round(performance.now() - job.start) });
        pump();
      }, idleMs);
    }
  }
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method !== 'GET') { send(res, 405, { error: 'Use GET' }); return; }
    if (path === '/ready') { send(res, 200, { ready: true, instance }); return; }
    if (path === '/' || path === '/stats') { send(res, 200, { ...stats(), endpoints: ['/ready', '/work', '/stats'] }); return; }
    if (path !== '/work') { send(res, 404, { error: 'Not found' }); return; }
    if (queue.length >= maxQueue && active.size >= workers) { rejected++; send(res, 503, { ...stats(), error: 'Work queue is full' }); return; }
    const job = { res, start: performance.now() };
    res.on('close', () => {
      if (res.writableEnded) return;
      const index = queue.indexOf(job);
      if (index >= 0) { queue.splice(index, 1); aborted++; }
      if (active.delete(job)) { clearTimeout(job.timer); aborted++; }
      pump();
    });
    queue.push(job); pump();
  });
  server.on('close', () => {
    for (const job of active) clearTimeout(job.timer);
    active.clear(); queue.length = 0;
  });
  return server;
}
if (require.main === module) {
  const port = integer(process.env.PORT, 8080, 1, 65535, 'PORT');
  const server = createApp();
  server.listen(port, '0.0.0.0', () => console.log(JSON.stringify({ port, idleMs: process.env.IDLE_MS || '100', workers: process.env.APP_WORKERS || '1' })));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    server.close(); server.closeAllConnections();
  });
}
module.exports = { createApp };
