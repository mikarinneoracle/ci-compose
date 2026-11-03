'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('Policies Setup includes LB, NLB, CI and metrics rights in the shared dynamic group without WHERE or IAM administration', async () => {
  const source = fs.readFileSync(require.resolve('../public/js/main'), 'utf8');
  const start = source.indexOf('async function generatePoliciesDynamicGroupAndPolicies(');
  const end = source.indexOf('// Create or update dynamic group (for Policies Setup modal)', start);
  const nodes = {}; const calls = [];
  const context = vm.createContext({
    URLSearchParams, getConfiguration: () => ({}),
    document: { getElementById: id => nodes[id] ||= {} },
    fetch: async (url, options = {}) => {
      calls.push(options.method || 'GET');
      return { json: async () => url.includes('/compartments/') ? { success: true, data: { name: 'mika.rinne' } } : { success: true, domainName: 'CI_MR' } };
    },
    showNotification: message => assert.fail(message)
  });
  vm.runInContext(source.slice(start, end), context);
  await vm.runInContext("generatePoliciesDynamicGroupAndPolicies('selected', 'rule', 'policies', 'label')", context);
  const policies = nodes.policies.value;
  assert.match(policies, /Allow dynamic-group oracleidentitycloudservice\/CI_MR to \{LOAD_BALANCER_INSPECT, LOAD_BALANCER_READ, LOAD_BALANCER_CREATE, LOAD_BALANCER_UPDATE\} in compartment mika.rinne/);
  assert.match(policies, /NETWORK_LOAD_BALANCER_CREATE, NETWORK_LOAD_BALANCER_UPDATE/);
  assert.match(policies, /manage compute-container-family/);
  assert.match(policies, /manage virtual-network-family/);
  assert.match(policies, /use log-content/);
  assert.match(policies, /read metrics in compartment mika.rinne/);
  assert.doesNotMatch(policies, /where|DYNAMIC_GROUP_|POLICY_CREATE|POLICY_UPDATE|LOAD_BALANCER_DELETE/i);
  assert.deepEqual(calls, ['GET', 'GET']);
});
