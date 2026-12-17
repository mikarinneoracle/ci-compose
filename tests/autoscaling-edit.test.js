'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ContainerPortTags = require('../public/js/container-port-tags');
const main = fs.readFileSync(require.resolve('../public/js/main'), 'utf8');
const saveSource = main.slice(main.indexOf('async function saveCIChanges('), main.indexOf('// Duplicate current Container Instance'));

function fixture({ enabled = true, createFails = false, deleteFails = false, approved = true, assignedPort = 8080, rollingJob = false, gatewayOperation = null } = {}) {
  const requests = []; const notices = []; const confirmations = []; const reviews = [];
  const settings = { enabled, loadBalancer: { type: 'lb', backendPort: 8080 }, scaleOutEnabled: false, automatePolicies: false };
  const panel = { hidden: true, textContent: '' };
  const saveButton = { disabled: false };
  const context = vm.createContext({
    console: { error() {} }, ContainerPortTags,
    configurationState: { id: 'selected' }, configurationResources: { PHP: { autoscaling: settings } },
    getConfiguration: () => ({ projectName: 'PHP', compartmentId: 'compartment' }),
    currentEditingInstance: { id: 'old', displayName: 'PHP test', compartmentId: 'compartment', shape: 'CI.Standard.E4.Flex', shapeConfig: { ocpus: 1, memoryInGBs: 4 } },
    isInEditMode: true,
    document: { getElementById: id => id === 'detailsSubnetId' ? { value: 'private-subnet', checkValidity: () => true } : id === 'editAutoscalingSummary' ? panel : id === 'detailsSaveBtn' ? saveButton : null },
    window: { detailsContainers_old: [{ displayName: 'php-app', imageUrl: 'example/php:1', port: assignedPort }], detailsVolumes_old: [], detailsPorts_old: [], detailsFileStorages_old: [] },
    loadPortsAndVolumesForCINameForDetails: () => ({}), extractFileStoragesFromContainerInstance: () => [],
    hasFileStoragesTag: () => false, hasIncompleteFileStorageDefinitions: () => false,
    buildFileStorageVolumes: () => [], buildFileStorageVolumeMounts: () => [],
    buildOCIUrl: (path, params = {}) => path + (params.configId ? `?configId=${params.configId}` : ''),
    showNotification: text => notices.push(text), confirm: text => { confirmations.push(text); return approved; },
    bootstrap: { Modal: { getInstance: () => null } }, exitEditMode() {}, closeDetailsModal: () => notices.push('details:closed'), loadContainerInstances: async () => {}, recordRollingProgress: async (id, configId) => { notices.push(`job:${id}:${configId}`); },
    fetch: async (url, options = {}) => {
      requests.push({ url, method: options.method || 'GET', body: options.body && JSON.parse(options.body) });
      const result = url.includes('/autoscaling/validate') ? { settings } : options.method === 'POST' && !url.endsWith('/validate')
        ? rollingJob ? { success: true, job: { id: 'rolling-job', status: 'running' } } : { success: !createFails, error: createFails ? 'Create rejected' : undefined, data: { id: 'replacement' }, ...(gatewayOperation ? { gatewayOperation } : {}) }
        : { success: !(deleteFails && options.method === 'DELETE'), error: 'Deletion failed' };
      return { ok: !(deleteFails && options.method === 'DELETE'), json: async () => result };
    }
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/js/autoscaling'), 'utf8'), context);
  context.recordEnablementReview = async (payload, settings) => { reviews.push({ payload, settings, mutationsBeforeReview: requests.filter(r => r.method === 'DELETE' || r.url.startsWith('/api/oci/container-instances?')).length }); return approved; };
  vm.runInContext('confirmAutoscalingEnablement = recordEnablementReview', context);
  vm.runInContext("trackRollingUpdate = recordRollingProgress", context);
  vm.runInContext(saveSource, context);
  return { context, requests, notices, confirmations, reviews, panel, saveButton, run: () => vm.runInContext("saveCIChanges('old')", context) };
}

test('Edit Save submits the replacement and closes without browser-side deletion', async () => {
  const f = fixture(); await f.run();
  const mutations = f.requests.filter(r => r.method === 'DELETE' || r.url.includes('/container-instances?'));
  assert.deepEqual(mutations.map(r => r.method), ['POST']);
  assert.equal(mutations[0].body.replacesInstanceId, 'old');
  assert.equal(mutations[0].url, '/api/oci/container-instances?configId=selected');
  assert.equal(mutations[0].body.autoscaling.enabled, true);
  assert.equal(mutations[0].body.subnetId, 'private-subnet');
  assert.equal(f.reviews.length, 1); assert.equal(f.reviews[0].mutationsBeforeReview, 0);
  assert.equal(f.confirmations.length, 0, 'summary Save replaces the additional browser confirmation');
  assert.equal(f.reviews[0].settings.loadBalancer.backendPort, 8080);
});

test('replacement creation failure preserves original instance', async () => {
  const f = fixture({ createFails: true }); await f.run();
  assert.equal(f.requests.some(r => r.method === 'DELETE'), false);
  assert.ok(f.notices.some(n => n.includes('Create rejected')));
});

test('disabled card leaves ordinary Edit Save without autoscaling', async () => {
  const f = fixture({ enabled: false }); await f.run();
  const create = f.requests.find(r => r.url === '/api/oci/container-instances?configId=selected' && r.method === 'POST');
  assert.ok(create); assert.equal(create.body.autoscaling, undefined);
  assert.equal(f.requests.some(r => r.url.includes('/autoscaling/validate')), false);
  assert.equal(f.reviews.length, 0);
  vm.runInContext('renderEditAutoscalingSummary()', f.context);
  assert.equal(f.panel.hidden, true);
});

test('Cancel and missing backend assignment perform no deployment mutations', async () => {
  for (const options of [{ approved: false }, { assignedPort: 9090 }]) {
    const f = fixture(options); await f.run();
    assert.equal(f.requests.some(r => r.method === 'DELETE' || r.method === 'POST' && !r.url.includes('/validate')), false);
  }
});

test('enabled edit notice describes redeployment, controller and data loss', () => {
  const f = fixture(); vm.runInContext('renderEditAutoscalingSummary()', f.context);
  assert.equal(f.panel.hidden, false);
  assert.match(f.panel.textContent, /Choose Next >/);
  assert.match(f.panel.textContent, /automatically added controller/);
  assert.match(f.panel.textContent, /ephemeral data will be lost/);
});

test('master Edit Save retains group settings independently of card and omits managed controller', async () => {
  const f = fixture({ enabled: false });
  f.context.currentEditingInstance.freeformTags = { ciComposeGroup: 'existing', ciComposeRole: 'master', owner: 'keep' };
  f.context.window.detailsContainers_old[0].isResourcePrincipalDisabled = true;
  f.context.window.detailsContainers_old.push({ displayName: 'CIComposeAutoscaler', imageUrl: 'managed:1' });
  await f.run();
  const create = f.requests.find(r => r.url === '/api/oci/container-instances?configId=selected');
  assert.equal(create.body.redeployMasterId, 'old');
  assert.equal(create.body.autoscaling, undefined);
  assert.deepEqual(create.body.containers.map(c => c.displayName), ['php-app']);
  assert.equal(create.body.containers[0].isResourcePrincipalDisabled, true);
  assert.equal(create.body.freeformTags.owner, 'keep');
  assert.equal(create.body.freeformTags.ciComposeGroup, undefined);
  assert.equal(f.requests.some(r => r.url.includes('/autoscaling/validate')), false);
  assert.match(f.confirmations[0], /Replace the master and replicas one at a time/);
  assert.equal(f.reviews.length, 0);
  assert.match(f.confirmations[0], /Remove excess replicas/);
  vm.runInContext('renderEditAutoscalingSummary()', f.context);
  assert.equal(f.panel.hidden, false);
  assert.match(f.panel.textContent, /saved scaling settings.*LB and readiness settings stay unchanged/);
});

test('child Save is blocked before any API request', async () => {
  const f = fixture(); f.context.currentEditingInstance.freeformTags = { ciComposeGroup: 'existing', ciComposeRole: 'child' };
  await f.run(); assert.equal(f.requests.length, 0);
  assert.match(f.notices[0], /Edit the master/);
});


test('master Save tracks job progress in the background and never deletes the source in the browser', async () => {
  const f = fixture({ rollingJob: true });
  f.context.currentEditingInstance.freeformTags = { ciComposeGroup: 'group', ciComposeRole: 'master' };
  await f.run();
  const request = f.requests.find(item => item.body?.redeployMasterId);
  assert.equal(request.body.rollingUpdate, true);
  assert.equal(f.requests.some(item => item.method === 'DELETE'), false);
  assert.ok(f.notices.includes('job:rolling-job:selected'));
  assert.equal(f.notices.filter(item => item === 'details:closed').length, 1);
  assert.ok(f.notices.indexOf('details:closed') < f.notices.indexOf('job:rolling-job:selected'));
});

test('explicitly removed configuration uses standalone replacement confirmation and the server job', async () => {
  const f = fixture({ enabled:false, rollingJob:true });
  f.context.currentEditingInstance.freeformTags = { ciComposeGroup:'group', ciComposeRole:'master' };
  f.context.configurationResources.PHP.removeAutoscaling = true;
  await f.run();
  const request = f.requests.find(item => item.body?.redeployMasterId);
  assert.equal(request.body.removeAutoscaling,true);
  assert.match(f.confirmations.at(-1),/standalone replacement/);
  assert.match(f.confirmations.at(-1),/all replicas\. LB\/NLB is retained for manual deletion/);
  assert.equal(f.requests.some(item=>item.method==='DELETE'),false);
});

test('Create-style Next is reserved for initial LB enablement; ordinary and managed saves retain Save',()=>{
  const f=fixture();vm.runInContext('renderEditAutoscalingSummary()',f.context);assert.equal(f.saveButton.innerHTML,'<i class="bi bi-arrow-right"></i> Next');
  f.context.currentEditingInstance.freeformTags={ciComposeGroup:'group',ciComposeRole:'master'};
  vm.runInContext('renderEditAutoscalingSummary()',f.context);assert.equal(f.saveButton.innerHTML,'Save');
  delete f.context.currentEditingInstance.freeformTags;f.context.configurationResources.PHP.autoscaling.enabled=false;
  vm.runInContext('renderEditAutoscalingSummary()',f.context);assert.equal(f.saveButton.innerHTML,'Save');
});

test('changing selected configuration during enablement review cannot submit the reviewed replacement',async()=>{
  const f=fixture();
  f.context.recordOtherReview=async()=>{f.context.configurationState.id='other';return true;};
  vm.runInContext('confirmAutoscalingEnablement = recordOtherReview',f.context);
  await f.run();assert.equal(f.requests.some(r=>r.method==='DELETE'||r.url.includes('/container-instances?')),false);
  assert.equal(f.saveButton.disabled,false);
});

test('master editor submits the reviewed signal/cooldown policy with concise confirmation', async () => {
  const f = fixture({ rollingJob: true });
  f.context.currentEditingInstance.freeformTags = { ciComposeGroup: 'group', ciComposeRole: 'master' };
  const saved = f.context.configurationResources.PHP.autoscaling;
  saved.minReplicas = 2; saved.maxReplicas = 4; saved.scaleOutEnabled = true; saved.cooldownSeconds = 60;
  saved.signal = { source: 'httpProbe', path: '/work', thresholdMs: 350, windowSeconds: 60, consecutiveWindows: 2, minRequests: 60, timeoutMs: 5000 };
  await f.run();
  const request = f.requests.find(r => r.url.startsWith('/api/oci/container-instances?') && r.method === 'POST');
  assert.ok(request, f.notices.join('\n'));
  assert.deepEqual(request.body.autoscalingPolicy, { signal: saved.signal, cooldownSeconds: 60 });
  assert.match(f.confirmations.at(-1), /Instances: 2–4 \(including master\)\. Auto-scale: ON/);
  assert.equal(request.body.autoscalingBounds.minReplicas, 2);
  assert.equal(f.requests.some(r => r.method === 'DELETE'), false);
});

test('standalone Save returns immediately without polling Gateways or deleting the original in the browser', async () => {
  const operation = { id: 'one', ids: ['one', 'two'] };
  const f = fixture({ enabled: false, gatewayOperation: operation });
  f.context.waitForApiGatewayOperation = () => assert.fail('Save must not wait for resources');
  await f.run();
  assert.equal(f.notices.filter(n => n === 'details:closed').length, 1);
  assert.equal(f.requests.some(r => r.method === 'DELETE'), false);
  assert.ok(f.notices.some(n => /update accepted.*main page/.test(n)));
  assert.equal(f.saveButton.disabled, false);
});
test('queued master Save hides the modal before leaving edit mode and does not reopen it', async () => {
  const f = fixture({ rollingJob: true });
  f.context.currentEditingInstance.freeformTags = { ciComposeGroup: 'group', ciComposeRole: 'master' };
  f.context.exitEditMode = () => { f.notices.push('edit:exited'); f.context.currentEditingInstance = null; };
  await f.run();
  assert.equal(f.notices.filter(n => n === 'details:closed').length, 1);
  assert.ok(f.notices.indexOf('details:closed') < f.notices.indexOf('edit:exited'));
});
