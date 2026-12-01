'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../public/js/main'), 'utf8');
const context = vm.createContext({ ProjectInstances: require('../public/js/project-instances') });
vm.runInContext(source.slice(source.indexOf('function escapeRegExp('), source.indexOf('function isDeletedContainerInstance(')), context);
function filter(instances, projectName) {
  context.instances = instances; context.projectName = projectName;
  return [...vm.runInContext('filterContainerInstancesForProject(instances, projectName)', context)].map(i => i.id);
}
const instance = (id, displayName, group, role) => ({ id, displayName, freeformTags: { ciComposeGroup: group, ciComposeRole: role } });
test('project list includes auto-scaled replicas by master group without including foreign groups', () => {
  const data = [instance('master', 'PHP 2', 'php-group', 'master'), instance('replica', 'PHP 2 auto-scaled 1', 'php-group', 'child'),
    instance('legacy', 'Legacy child', 'php-group', 'child'), instance('foreign', 'PHP 2 auto-scaled 9', 'other-group', 'child'),
    instance('other-master', 'Other 1', 'other-group', 'master'), instance('foreign-plain-name', 'PHP 99', 'other-group', 'child'), instance('standalone', 'PHP 3')];
  assert.deepEqual(filter(data, 'PHP'), ['master', 'replica', 'legacy', 'standalone']);
});
test('retired or deleted master still anchors replica visibility during replacement and orphan cleanup', () => {
  for (const role of ['master', 'retired']) {
    const parent = instance('old', 'PHP 2', 'group', role); parent.lifecycleState = 'DELETED';
    assert.deepEqual(filter([parent, instance('child', 'PHP 2 auto-scaled 1', 'group', 'child')], 'PHP'), ['old', 'child']);
  }
  assert.deepEqual(filter([instance('orphan', 'PHP 2 auto-scaled 1', 'unrelated', 'child')], 'PHP'), []);
});
