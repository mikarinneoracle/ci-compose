'use strict';
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const runFile = promisify(execFile);

async function listSubnets(config, run = runFile) {
  const configPath = config.ociConfigFile || process.env.OCI_CONFIG_FILE || '~/.oci/config';
  const args = ['network', 'subnet', 'list', '--compartment-id', config.compartmentId,
    '--all', '--output', 'json', '--config-file', configPath.replace(/^~(?=\/|$)/, os.homedir()),
    '--profile', config.ociConfigProfile || process.env.OCI_CONFIG_PROFILE || 'DEFAULT'];
  if (config.region) args.push('--region', config.region);
  let stdout;
  try {
    ({ stdout } = await run('oci', args, { timeout: 60000, maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, OCI_CLI_SUPPRESS_FILE_PERMISSIONS_WARNING: 'True' } }));
  } catch (error) {
    throw new Error(error.code === 'ENOENT' ? 'OCI CLI is not installed or is not on the server PATH' :
      'OCI CLI could not list subnets. Check the selected configuration profile, region and networking permissions.');
  }
  const result = JSON.parse(stdout);
  if (!Array.isArray(result.data)) throw new Error('OCI CLI returned an invalid subnet list');
  return result.data.filter(subnet => subnet['lifecycle-state'] === 'AVAILABLE').map(subnet => ({
    id: subnet.id, displayName: subnet['display-name'], cidrBlock: subnet['cidr-block'],
    prohibitPublicIpOnVnic: subnet['prohibit-public-ip-on-vnic']
  }));
}

module.exports = { listSubnets };
