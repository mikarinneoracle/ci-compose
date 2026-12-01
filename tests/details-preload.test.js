'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const main = fs.readFileSync(require.resolve('../public/js/main'), 'utf8');
const showSource = main.slice(main.indexOf('async function showContainerInstanceDetails('), main.indexOf('// Helper function to refresh container instance modal content'));
const refreshSource = main.slice(main.indexOf('async function refreshContainerInstanceModal('), main.indexOf('// Store original instance data for edit operations'));

function fixture() {
  const pending = new Map(); const shown = []; const timers = []; const details = { innerHTML: '' };
  const modal = { addEventListener() {}, setAttribute() {}, classList: { contains: () => true } };
  const config = { projectName: 'PHP', autoReloadTime: 5 };
  class Modal {
    static getInstance() { return null; }
    show() { shown.push(details.innerHTML); }
  }
  const context = vm.createContext({
    bootstrap: { Modal }, document: { getElementById: id => id === 'containerInstanceModal' ? modal : details },
    currentModalInstanceId: null, containerDetailsOpenSequence: 0,
    getConfiguration: () => config, getContainerInstancesStateScope: value => JSON.stringify(value),
    setInterval: callback => { timers.push(callback); return 1; },
    refreshContainerInstanceModal: (id, canRender) => new Promise(resolve => {
      pending.set(id, () => { if (canRender()) details.innerHTML = `Complete ${id}, including autoscaling`; resolve(); });
    })
  });
  vm.runInContext(showSource, context);
  return { context, pending, shown, timers, config, open: id => vm.runInContext(`showContainerInstanceDetails('${id}')`, context) };
}

test('details modal opens and polling starts only after all preload work finishes', async () => {
  const f = fixture(); const opening = f.open('master');
  assert.equal(f.shown.length, 0); assert.equal(f.timers.length, 0);
  f.pending.get('master')(); await opening;
  assert.deepEqual(f.shown, ['Complete master, including autoscaling']);
  assert.equal(f.timers.length, 1);
});

test('a later selection or configuration change prevents a stale preload from opening', async () => {
  const f = fixture(); const first = f.open('old'); const second = f.open('new');
  f.pending.get('new')(); await second;
  f.pending.get('old')(); await first;
  assert.deepEqual(f.shown, ['Complete new, including autoscaling']);
  const changed = fixture(); const opening = changed.open('master');
  changed.config.projectName = 'Other'; changed.pending.get('master')(); await opening;
  assert.equal(changed.shown.length, 0);
});

test('refresh awaits asynchronous rendering, including the autoscaling status request', async () => {
  let finish; let completed = false;
  const context = vm.createContext({
    currentModalInstanceId: 'master', isInEditMode: false, configurationState: { id: 'selected' },
    document: { getElementById: () => ({}) }, buildOCIUrl: path => path,
    fetch: async () => ({ json: async () => ({ success: true, data: { id: 'master', containers: [] } }) }),
    displayContainerInstanceDetails: () => new Promise(resolve => { finish = resolve; })
  });
  vm.runInContext(refreshSource, context);
  const refreshing = vm.runInContext("refreshContainerInstanceModal('master')", context).then(() => { completed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  finish(); await refreshing; assert.equal(completed, true);
});
