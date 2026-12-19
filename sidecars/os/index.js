'use strict';
const common = require('oci-common');
const { ObjectStorageClient } = require('oci-objectstorage');
const { atomicWrite, directory, parts, provider, required, run } = require('../runtime');

async function download(client, bucket, root, name) {
  const folder = name.endsWith('/');
  const segments = parts(folder ? name.slice(0, -1) : name);
  if (folder) return directory(root, segments, 0o755, () => {});
  const { value, contentType } = await client.getObject({ ...bucket, objectName: name });
  try {
    if (contentType?.includes('directory')) return await directory(root, segments, 0o755, () => {});
    await atomicWrite(root, name, value, 0o644);
  } finally {
    value.destroy?.();
  }
}

async function refresh(client) {
  const root = required('data_path');
  const bucket = { bucketName: required('os_bucket'), namespaceName: (await client.getNamespace({})).value };
  let start;
  let failures = 0;
  do {
    const { listObjects } = await client.listObjects({ ...bucket, start });
    for (const file of listObjects.objects) {
      try { await download(client, bucket, root, file.name); }
      catch { failures++; }
    }
    start = listObjects.nextStartWith;
  } while (start);
  if (failures) {
    console.error('Objects skipped or failed:', failures);
    throw new Error('Incomplete refresh');
  }
}

if (require.main === module) {
  run(async () => refresh(new ObjectStorageClient({ authenticationDetailsProvider: await provider(common) })))
    .catch(() => { console.error('Invalid OsReader configuration'); process.exitCode = 1; });
}
module.exports = { refresh };
