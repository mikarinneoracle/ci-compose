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

test('managed masters, LB-only masters, retired masters and replicas cannot duplicate or export via action handlers', async () => {
  for (const role of ['master', 'retired', 'child']) {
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
    assert.match(notices[0].message, /Duplicate is not yet supported.*after.*tested/);
    assert.match(notices[1].message, /Resource Manager export is not yet supported.*after.*tested/);
    assert.ok(notices.every(n => n.kind === 'warning'));
  }
});

test('details footer hides copy/export for every managed member while standalone keeps both buttons', () => {
  for (const role of [null, 'master', 'retired', 'child']) {
    const context = vm.createContext({
      instance: { lifecycleState: 'ACTIVE', freeformTags: role ? { ciComposeGroup: 'group', ciComposeRole: role } : {} },
      containerInstanceId: 'instance', isAutoscalingReplica: role === 'child', html: ''
    });
    const html = vm.runInContext(footer + '\nhtml;', context);
    assert.equal(html.includes('detailsDuplicateBtn'), role === null);
    assert.equal(html.includes('detailsSaveResourceManagerBtn'), role === null);
    assert.equal(html.includes('detailsEditBtn'), role !== 'child');
    assert.equal(html.includes('detailsDeleteBtn'), role !== 'child');
    assert.ok(html.includes('detailsCloseBtn'));
  }
});
