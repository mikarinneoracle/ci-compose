'use strict';
const common = require('oci-common');
const database = require('oci-database');
const AdmZip = require('adm-zip');
const fs = require('node:fs/promises');
const { atomicWrite, parts, provider, required, run } = require('../runtime');

const maxSize = 16 * 1024 * 1024;

async function refresh(client) {
  const id = required('adb_ocid');
  const root = required('wallet_path');
  const region = process.env.adb_region?.trim() || id.split('.')[3];
  if (!region) throw new Error('Missing ADB region');
  client.regionId = common.Region.getRegionIdFromShortCode(region);
  const password = process.env.wallet_password_file
    ? (await fs.readFile(process.env.wallet_password_file, 'utf8')).trimEnd()
    : required('wallet_password');
  if (!password) throw new Error('Empty wallet password');
  const { value } = await client.generateAutonomousDatabaseWallet({
    autonomousDatabaseId: id,
    generateAutonomousDatabaseWalletDetails: {
      generateType: database.models.GenerateAutonomousDatabaseWalletDetails.GenerateType.All,
      password
    }
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of value) {
    size += chunk.length;
    if (size > maxSize) throw new Error('Oversized wallet');
    chunks.push(chunk);
  }
  const files = new Map();
  let total = 0;
  for (const entry of new AdmZip(Buffer.concat(chunks)).getEntries()) {
    if (entry.isDirectory) continue;
    parts(entry.entryName);
    total += entry.header.size;
    if (total > maxSize || files.has(entry.entryName) || files.size >= 256) throw new Error('Invalid wallet');
    files.set(entry.entryName, entry.getData());
  }
  if (!files.size) throw new Error('Empty wallet');
  for (const [name, data] of files) await atomicWrite(root, name, data);
}

if (require.main === module) {
  run(async () => refresh(new database.DatabaseClient({ authenticationDetailsProvider: await provider(common) })))
    .catch(() => { console.error('Invalid AdbWallet configuration'); process.exitCode = 1; });
}
module.exports = { refresh };
