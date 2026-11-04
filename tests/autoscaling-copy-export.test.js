'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const main = fs.readFileSync(require.resolve('../public/js/main'), 'utf8');
const duplicate = main.slice(main.indexOf('async function duplicateContainerInstance('), main.indexOf('// Exit edit mode - hide CRUD buttons'));
const exportAction = main.slice(main.indexOf('async function saveToResourceManager('), main.indexOf('// Delete container instance\n'));
const footerStart = main.indexOf('// Edit, Save, Cancel, Restart, Delete, and Close buttons');
const footer = main.slice(footerStart, main.indexOf('    detailsDiv.innerHTML = html;', footerStart));

test('all managed members reject Duplicate; replicas and retired masters cannot export', async () => {
  for (const role of ['retired', 'child']) {
    const notices = [];
    const context = vm.createContext({
      currentEditingInstance: { id: 'managed', freeformTags: { ciComposeGroup: 'group', ciComposeRole: role } },
      showNotification(message, kind) { notices.push({ message, kind }); },
      fetch() { assert.fail('Managed export must not create a stack'); },
      showCreateContainerInstanceModal() { assert.fail('Managed duplication must not open Create'); }
    });
    vm.runInContext(duplicate + '\n' + exportAction, context);
    await vm.runInContext("duplicateContainerInstance('managed'); saveToResourceManager('managed')", context);
    assert.equal(notices.length, 2);
    assert.match(notices[0].message, /Duplicate is only available for standalone deployments/);
    assert.match(notices[1].message, /Export this group through its master/);
    assert.ok(notices.every(n => n.kind === 'warning'));
  }
});

test('details footer offers export on the current master and standalone, while Duplicate remains standalone-only', () => {
  for (const role of [null, 'master', 'retired', 'child']) {
    const context = vm.createContext({
      instance: { lifecycleState: 'ACTIVE', freeformTags: role ? { ciComposeGroup: 'group', ciComposeRole: role } : {} },
      containerInstanceId: 'instance', isAutoscalingReplica: role === 'child', html: ''
    });
    const html = vm.runInContext(footer + '\nhtml;', context);
    assert.equal(html.includes('detailsDuplicateBtn'), role === null);
    assert.equal(html.includes('detailsSaveResourceManagerBtn'), role === null || role === 'master');
    assert.equal(html.includes('detailsEditBtn'), role !== 'child');
    assert.equal(html.includes('detailsDeleteBtn'), role !== 'child');
    assert.ok(html.includes('detailsCloseBtn'));
  }
});

test('group export creates only a stack after confirmation; Cancel and changed scope/configuration do not mutate', async () => {
  for (const scenario of ['accepted','balancer-context','cancelled','changed-scope','changed-revision','failed-preview']) {
    const requests = [], notices = [], confirmations = [];
    const context = vm.createContext({ configurationState: { id: 'selected' },
      currentEditingInstance: { id: 'master', displayName: 'PHP 3', compartmentId: 'compartment', freeformTags: { ciComposeGroup: 'group', ciComposeRole: 'master' } },
      showNotification: text => notices.push(text),
      confirm: text => { confirmations.push(text); return scenario !== 'cancelled'; },
      buildOCIUrl: (url, params) => `${url}?configId=${params.configId}`,
      fetch: async (url, options = {}) => {
        requests.push({ url, options });
        if (url.includes('terraform-export')) {
          if (scenario === 'changed-scope') context.configurationState.id = 'other';
          return { ok: scenario !== 'failed-preview', json: async () => ({ success: scenario !== 'failed-preview', error: 'Preview rejected',
            configurationRevision: 7, terraformConfig: '{}', terraformFileName: 'main.tf.json', summary: { name: 'PHP copy', initialInstances: 2, maxInstances: 4, balancerType: 'LB', scaleOutEnabled: true } }) };
        }
        if (url.startsWith('/api/configs/')) return { ok: true, json: async () => ({ config: { revision: scenario === 'changed-revision' ? 8 : 7 } }) };
        assert.match(url, /resource-manager\/stacks/);
        return { ok: true, json: async () => ({ success: true, data: { id: 'stack' } }) };
      }
    });
    vm.runInContext(exportAction, context);
    if(scenario==='balancer-context') await vm.runInContext("const source = currentEditingInstance; currentEditingInstance = null; saveManagedGroupToResourceManager('master', source, () => true)", context);
    else await vm.runInContext("saveToResourceManager('master')", context);
    assert.equal(requests.filter(r => r.options.method === 'POST').length, ['accepted','balancer-context'].includes(scenario) ? 1 : 0, scenario);
    assert.ok(!requests.some(r => /jobs|apply|plan/.test(r.url)));
    if (['accepted','balancer-context'].includes(scenario)) {
      assert.match(confirmations[0], /No Plan or Apply/);
      assert.equal(JSON.parse(requests.at(-1).options.body).terraformFileName, 'main.tf.json');
      assert.match(notices.at(-1), /No Plan or Apply was run/);
    }
  }
});
