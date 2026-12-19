'use strict';
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { setTimeout: sleep } = require('node:timers/promises');

function required(name) {
  const value = process.env[name];
  if (!value?.trim()) throw new Error('Missing ' + name);
  return value;
}

async function provider(common) {
  try {
    await fs.access('/config', constants.R_OK);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return common.ResourcePrincipalAuthenticationDetailsProvider.builder();
  }
  return new common.ConfigFileAuthenticationDetailsProvider('/config', 'DEFAULT');
}

function parts(name) {
  const segments = name.split('/');
  if (name.includes('\\') || name.includes('\0') || segments.some(s => !s || s === '.' || s === '..')) {
    throw new Error('Invalid relative file name');
  }
  return segments;
}

// On Linux, resolve each child relative to an open directory, even if a
// concurrent writer swaps the original path. Never follow a child symlink.
async function directory(root, segments, mode, action) {
  await fs.mkdir(root, { recursive: true, mode });
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY;
  let handle = await fs.open(root, flags);
  let current = root;
  try {
    for (const segment of segments) {
      if (process.platform === 'linux') current = '/proc/self/fd/' + handle.fd;
      const child = path.join(current, segment);
      try { await fs.mkdir(child, { mode }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const next = await fs.open(child, flags);
      await handle.close();
      handle = next;
      current = child;
    }
    return await action(process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : current);
  } finally {
    await handle.close();
  }
}

async function atomicWrite(root, name, data, mode = 0o600) {
  const segments = parts(name);
  const filename = segments.pop();
  await directory(root, segments, mode === 0o644 ? 0o755 : 0o700, async dir => {
    const temporary = path.join(dir, '.ci-' + randomUUID());
    const target = path.join(dir, filename);
    const file = await fs.open(temporary, 'wx', mode);
    try {
      if (Buffer.isBuffer(data)) await file.writeFile(data);
      else await pipeline(data, file.createWriteStream());
      await file.close();
      await fs.rename(temporary, target);
    } finally {
      await file.close();
      await fs.rm(temporary, { force: true });
    }
  });
}

async function run(refresh, defaultDelay = 0) {
  const delay = Number(process.env.reload_delay ?? defaultDelay);
  if (!Number.isInteger(delay) || delay < 0 || delay > 2147483647) throw new Error('Invalid reload_delay');
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
  let retry = 1000;
  while (!stop.signal.aborted) {
    let wait = delay;
    try {
      await refresh();
      retry = 1000;
      console.log('Refresh completed');
      // A one-shot sidecar must stay alive under the master's ALWAYS restart policy.
      if (!delay) {
        while (!stop.signal.aborted) {
          await sleep(60000, undefined, { signal: stop.signal });
        }
        return;
      }
    } catch (error) {
      if (stop.signal.aborted) return;
      wait = retry;
      retry = Math.min(60000, retry * 2);
      console.error('Refresh failed, retrying in', wait, 'ms', error.statusCode || error.code || '');
    }
    await sleep(wait, undefined, { signal: stop.signal }).catch(error => {
      if (error.name !== 'AbortError') throw error;
    });
  }
}

module.exports = { required, provider, parts, directory, atomicWrite, run };
