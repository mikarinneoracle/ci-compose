'use strict';
const { createHash, randomUUID } = require('node:crypto');
const common = require('oci-common');
const { GROUP_TAG, ROLE_TAG, OP_TAG, CONTROL_TAG, PENDING_TAG, CONFIG_TAG, isController, normalizeSettings, prepareMaster } = require('./model');
const { parseTag, tagValue } = require('./state');

function conflict(message) { const error = new Error(message); error.statusCode = 409; throw error; }

async function loadMasterRedeploy(client, masterId, scope) {
  const { containerInstance: master, etag } = await client.getContainerInstance({ containerInstanceId: masterId });
  if (master.compartmentId !== scope.compartmentId) { const error = new Error('Master is outside the selected compartment'); error.statusCode = 403; throw error; }
  if (master.imagePullSecrets?.length) conflict('Master redeployment cannot restore masked image-pull credentials');
  const tags = master.freeformTags || {};
  const pending = parseTag(tags, PENDING_TAG, null);
  if (!['master', 'retired'].includes(tags[ROLE_TAG]) || !tags[GROUP_TAG]) conflict('Select the master, not an auto-scaled replica');
  if (!['ACTIVE', 'UPDATING', 'INACTIVE'].includes(master.lifecycleState)) conflict('The master must be active or stopped before editing');
  if (pending && pending.k !== 'redeploy') conflict('Wait for the current group operation before editing the master');
  if (tags[ROLE_TAG] === 'retired' && !pending) conflict('This master has already been replaced');
  if (pending && (!/^[a-f0-9-]{36}$/.test(pending.t) || !/^[a-f0-9]{64}$/.test(pending.h) || !Number.isSafeInteger(pending.a) || typeof pending.p !== 'boolean')) conflict('Invalid master redeployment metadata');
  const summary = parseTag(tags, CONFIG_TAG, {});
  const control = summary.v === 2 ? { v: 1, d: summary.n, p: false, c: 0 } : parseTag(tags, CONTROL_TAG, {});
  if (control.v !== 1 || !Number.isInteger(control.d) || control.d < 1 || typeof control.p !== 'boolean' || control.x) conflict('The group is disabled or its control metadata is invalid');
  const reference = master.containers.find(isController);
  if (!reference) conflict('Master controller was not found');
  const { container } = await client.getContainer({ containerId: reference.containerId || reference.id });
  const input = JSON.parse(container.environmentVariables?.CI_COMPOSE_AUTOSCALING || '{}');
  if (input.groupId !== tags[GROUP_TAG] || input.region !== scope.region || input.compartmentId !== scope.compartmentId) conflict('Master configuration does not match the selected scope');
  const settings = normalizeSettings(input); settings.groupId = input.groupId;
  settings.stateMode = input.stateMode; settings.revisionId = input.revisionId;
  if (input.rolloutBarrier) settings.rolloutBarrier = input.rolloutBarrier;
  if (!etag) conflict('Master ETag is required');
  return { client, master, etag, pending, control, settings };
}

function prepareMasterRedeploy(context, applicationDetails) {
  if (applicationDetails.displayName !== context.master.displayName) conflict('Master redeployment must retain the deployment name');
  const hash = createHash('sha256').update(JSON.stringify(applicationDetails)).digest('hex');
  if (context.pending && context.pending.h !== hash) conflict('A master redeployment is pending. Retry with the same application settings before making other changes');
  const operation = context.pending || { k: 'redeploy', t: randomUUID(), a: Date.now(), h: hash, p: context.control.p };
  const details = prepareMaster(applicationDetails, context.settings, { region: context.settings.region,
    groupId: context.settings.groupId, stateMode: context.stateMode, preserveContainerTags: context.preserveContainerTags });
  details.freeformTags[OP_TAG] = operation.t;
  if (context.stateMode !== 'runtime') details.freeformTags[CONTROL_TAG] = tagValue({ v: 1, d: context.control.d, p: operation.p, c: operation.a, s: 'STARTING' });
  if (Object.keys(details.freeformTags).length + (context.stateMode === 'runtime' ? 0 : 2) > 10) conflict('Master redeployment requires one additional tag slot for its retry token');
  details.containers = details.containers.map(container => ({ ...container, freeformTags: { ...container.freeformTags, ...details.freeformTags } }));
  return { ...context, operation, details };
}

async function redeployMaster(plan, create, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), beforeStop = async () => {} } = {}) {
  if (plan.details.freeformTags?.[CONFIG_TAG] || plan.settings.stateMode === 'runtime') conflict('Runtime deployments use the local rolling update engine');
  const { client, master, operation, settings } = plan;
  async function wait(predicate) {
    let stableEtag;
    for (let attempt = 0; attempt < 90; attempt++) {
      const response = await client.getContainerInstance({ containerInstanceId: master.id });
      const instance = response.containerInstance;
      if (['DELETED', 'DELETING', 'FAILED'].includes(instance.lifecycleState)) conflict('Original master became unavailable during redeployment');
      if (predicate(instance) && response.etag && response.etag === stableEtag) return response;
      stableEtag = predicate(instance) ? response.etag : undefined;
      await sleep(2000);
    }
    conflict('Master redeployment is waiting for OCI. The original was retained; retry Save with the same settings');
  }
  let current = await wait(instance => ['ACTIVE', 'INACTIVE'].includes(instance.lifecycleState));
  const existingOperation = parseTag(current.containerInstance.freeformTags || {}, PENDING_TAG, null);
  if (existingOperation?.k === 'redeploy' && existingOperation.t !== operation.t) conflict('Another master redeployment is pending');
  if (!existingOperation) {
    if (current.etag !== plan.etag) conflict('Master changed after validation; refresh before editing');
    const originalState = current.containerInstance.lifecycleState;
    // Retiring the original removes it from controller discovery before the replacement exists.
    // Its runtime cannot mutate the new master because it is stopped before creation.
    const tags = { ...current.containerInstance.freeformTags, [ROLE_TAG]: 'retired',
      [CONTROL_TAG]: tagValue({ ...plan.control, p: true, s: 'REDEPLOYING' }), [PENDING_TAG]: tagValue(operation) };
    await client.updateContainerInstance({ containerInstanceId: master.id, ifMatch: current.etag,
      retryConfiguration: common.NoRetryConfigurationDetails, updateContainerInstanceDetails: { freeformTags: tags } });
    current = await wait(instance => instance.lifecycleState === originalState && instance.freeformTags?.[ROLE_TAG] === 'retired' && instance.freeformTags?.[PENDING_TAG] === tags[PENDING_TAG]);
  } else if (existingOperation.h !== operation.h || current.containerInstance.freeformTags[ROLE_TAG] !== 'retired') {
    conflict('Master redeployment metadata changed; no further changes were made');
  }
  await beforeStop();
  if (current.containerInstance.lifecycleState !== 'INACTIVE') {
    await client.stopContainerInstance({ containerInstanceId: master.id });
    await wait(instance => instance.lifecycleState === 'INACTIVE');
  }
  // Discover by a durable token before retrying an ambiguous create response.
  const matches = []; let page;
  do {
    const response = await client.listContainerInstances({ compartmentId: settings.compartmentId, page });
    matches.push(...response.containerInstanceCollection.items.filter(instance => instance.freeformTags?.[GROUP_TAG] === settings.groupId && instance.freeformTags?.[OP_TAG] === operation.t));
    page = response.opcNextPage;
  } while (page);
  if (matches.length > 1) conflict('Multiple replacements share this operation token; manual reconciliation is required');
  if (matches.length) {
    if (['DELETED', 'DELETING', 'FAILED'].includes(matches[0].lifecycleState)) conflict('The previous replacement is unavailable; inspect it before retrying');
    return { containerInstance: matches[0] };
  }
  try { return await create(plan.details, operation.t); }
  catch (error) {
    const wrapped = new Error(`Replacement creation failed (${error.statusCode || error.code || 'request error'}). The original master is stopped and retained, and the LB and replicas are unchanged. Retry Save with the same settings to resume safely.`);
    wrapped.statusCode = error.statusCode || 502; throw wrapped;
  }
}
module.exports = { loadMasterRedeploy, prepareMasterRedeploy, redeployMaster };
