'use strict';
const common = require('oci-common');
const { LoggingClient } = require('oci-loggingingestion');
const TailFile = require('@logdna/tail-file');
const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { provider, required } = require('../runtime');

async function send(client, data, wait = sleep) {
  const subject = required('log_file');
  const entry = { id: randomUUID(), data, time: new Date() };
  const request = {
    logId: required('log_ocid'),
    putLogsDetails: {
      specversion: '1.0',
      logEntryBatches: [{ source: subject, subject, type: required('log_header'), entries: [entry] }]
    },
    timestampOpcAgentProcessing: new Date()
  };
  for (let attempt = 0; ; attempt++) {
    try {
      await client.putLogs(request);
      return;
    } catch (error) {
      const status = error.statusCode;
      if (attempt >= 5 || (status && status < 500 && ![408, 429].includes(status))) {
        console.error('Log entry dropped after delivery failure', entry.id, status || '');
        return;
      }
      console.error('Retrying log delivery', entry.id, status || '');
      await wait(250 * 2 ** attempt);
    }
  }
}

function sink(client) {
  // A slow OCI call backpressures the tail stream instead of spawning promises.
  return new Writable({
    highWaterMark: 65536,
    decodeStrings: false,
    write(chunk, encoding, done) {
      async function flush() {
        const text = chunk.toString();
        for (let offset = 0; offset < text.length;) {
          let end = Math.min(offset + 10000, text.length);
          if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
          await send(client, text.slice(offset, end));
          offset = end;
        }
      }
      flush().then(() => done(), done);
    }
  });
}

async function start() {
  const file = required('log_file');
  required('log_ocid');
  required('log_header');
  let stopping = false;
  let tail;
  function stop() {
    if (stopping) return;
    stopping = true;
    setTimeout(() => {
      console.error('Timed out draining log queue');
      process.exit(1);
    }, 15000).unref();
    const reader = tail;
    reader?.quit().catch(() => reader.destroy());
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  while (!stopping) {
    try {
      const client = new LoggingClient({ authenticationDetailsProvider: await provider(common) });
      if (stopping) break;
      tail = new TailFile(file, { encoding: 'utf8' });
      tail.on('tail_error', () => console.error('Tail read failed'));
      tail.on('error', () => console.error('Log stream failed'));
      await tail.start();
      await pipeline(tail, sink(client));
    } catch {
      console.error('Log reader unavailable');
    } finally {
      tail = undefined;
    }
    if (!stopping) await sleep(2000);
  }
}

if (require.main === module) start().catch(() => {
  console.error('Invalid LogWriter configuration');
  process.exitCode = 1;
});
module.exports = { send, sink };
