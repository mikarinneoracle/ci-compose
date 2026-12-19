'use strict';
const path = require('node:path');
const common = require('oci-common');
const { SecretsClient } = require('oci-secrets');
const { atomicWrite, provider, required, run } = require('../runtime');

async function refresh(client) {
  const file = required('secrets_file');
  const { secretBundle } = await client.getSecretBundle({ secretId: required('secret_ocid'), stage: 'CURRENT' });
  const encoded = secretBundle?.secretBundleContent?.content;
  if (!encoded) throw new Error('Empty secret');
  const content = Buffer.from(encoded, 'base64');
  if (!content.length || content.toString('base64') !== encoded) throw new Error('Invalid secret');
  await atomicWrite(path.dirname(file), path.basename(file), content);
}

if (require.main === module) {
  run(async () => refresh(new SecretsClient({ authenticationDetailsProvider: await provider(common) })), 300000)
    .catch(() => { console.error('Invalid VaultReader configuration'); process.exitCode = 1; });
}
module.exports = { refresh };
