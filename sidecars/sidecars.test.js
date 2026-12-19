'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createRequire } = require('node:module');
const Zip = createRequire(require.resolve('./adbwallet'))('adm-zip');
const vault = require('./vault');
const wallet = require('./adbwallet');
const objects = require('./os');
const log = require('./log');

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sidecar-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('VaultReader replaces secrets privately and preserves the last good value on failure', async t => {
  const file = path.join(await workspace(t), 'secret');
  process.env.secret_ocid = 'synthetic';
  process.env.secrets_file = file;
  const client = {
    async getSecretBundle({ stage }) {
      assert.equal(stage, 'CURRENT');
      return { secretBundle: { secretBundleContent: { content: Buffer.from('new').toString('base64') } } };
    }
  };
  await fs.writeFile(file, 'previous', { mode: 0o644 });
  await vault.refresh(client);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await assert.rejects(vault.refresh({ getSecretBundle: async () => ({}) }));
  assert.equal(await fs.readFile(file, 'utf8'), 'new');
});

test('OsReader handles pagination, unsafe paths and an interrupted stream independently', async t => {
  const root = await workspace(t);
  process.env.data_path = path.join(root, 'data');
  process.env.os_bucket = 'synthetic';
  await fs.mkdir(process.env.data_path);
  await fs.symlink(root, path.join(root, 'data', 'link'));
  await fs.writeFile(path.join(root, 'data', 'old'), 'previous');
  const pages = [];
  const client = {
    async getNamespace() { return { value: 'test' }; },
    async listObjects({ start }) {
      pages.push(start);
      const names = start ? ['nested/last'] : ['../outside', 'link/outside', 'old'];
      return { listObjects: { objects: names.map(name => ({ name })), nextStartWith: start ? undefined : 'page2' } };
    },
    async getObject({ objectName }) {
      async function* chunks() {
        yield 'new';
        if (objectName === 'old') throw new Error('interrupted');
      }
      return { value: Readable.from(chunks()) };
    }
  };
  await assert.rejects(objects.refresh(client), /Incomplete/);
  assert.deepEqual(pages, [undefined, 'page2']);
  assert.equal(await fs.readFile(path.join(root, 'data', 'nested', 'last'), 'utf8'), 'new');
  assert.equal(await fs.readFile(path.join(root, 'data', 'old'), 'utf8'), 'previous');
  await assert.rejects(fs.stat(path.join(root, 'outside')), { code: 'ENOENT' });
  assert.deepEqual((await fs.readdir(process.env.data_path)).sort(), ['link', 'nested', 'old']);
});

test('LogWriter drains in order after transient failure, preserving IDs and unicode', async () => {
  Object.assign(process.env, { log_file: '/log', log_ocid: 'synthetic', log_header: 'test' });
  const entries = [];
  const client = {
    async putLogs(request) {
      entries.push(request.putLogsDetails.logEntryBatches[0].entries[0]);
      if (entries.length === 1) throw Object.assign(new Error('offline'), { statusCode: 503 });
    }
  };
  const data = 'a'.repeat(9999) + '😀';
  await pipeline(Readable.from([data, 'next']), log.sink(client));
  assert.equal(entries[0].id, entries[1].id);
  assert.equal(new Set(entries.map(entry => entry.id)).size, 3);
  assert.equal(entries.slice(1).map(entry => entry.data).join(''), data + 'next');
});

test('AdbWallet resolves region, uses a password file and restricts extracted files', async t => {
  const root = await workspace(t);
  const file = path.join(root, 'password');
  await fs.writeFile(file, 'synthetic\n');
  Object.assign(process.env, { wallet_password_file: file, wallet_path: root, adb_ocid: 'ocid1.autonomousdatabase.oc1.phx.demo' });
  const zip = new Zip();
  zip.addFile('nested/cwallet.sso', Buffer.from('wallet'));
  await wallet.refresh({
    async generateAutonomousDatabaseWallet(request) {
      assert.equal(this.regionId, 'us-phoenix-1');
      assert.equal(request.generateAutonomousDatabaseWalletDetails.password, 'synthetic');
      return { value: Readable.from([zip.toBuffer()]) };
    }
  });
  assert.equal((await fs.stat(path.join(root, 'nested', 'cwallet.sso'))).mode & 0o777, 0o600);
});
