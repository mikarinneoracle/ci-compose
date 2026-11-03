'use strict';
const { createHash, randomUUID } = require('node:crypto');
const { GROUP_TAG, ROLE_TAG, OP_TAG, standaloneFromMaster } = require('./model');
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function conflict(message) { const error = new Error(message); error.statusCode = 409; throw error; }
function owned(instance, settings) {
  return instance.compartmentId === settings.compartmentId && instance.freeformTags?.[GROUP_TAG] === settings.groupId;
}

async function disablePlan({ settings, adapter, master, configuration, store }) {
  const snapshot = await store.read();
  if (snapshot.data.pending || snapshot.data.lbOperation || snapshot.data.scaleDownOperation) conflict('A scaling or load balancer operation is pending. Wait for it to finish before disabling the group.');
  const members = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.lifecycleState !== 'DELETED');
  if (members.some(i => !owned(i, settings) || !['master', 'child'].includes(i.freeformTags[ROLE_TAG]))) conflict('Group membership does not match this deployment');
  if (members.filter(i => i.freeformTags[ROLE_TAG] === 'master').length !== 1 || !members.some(i => i.id === master.id)) conflict('Exactly one matching master is required');
  let balancer;
  try { balancer = settings.loadBalancer.id ? await adapter.getBalancer(settings.loadBalancer.id) : await adapter.findBalancer({ includeInactive: true }); }
  catch (error) { if (error.statusCode !== 404) throw error; }
  if (balancer && !owned(balancer, settings)) conflict('Load balancer ownership does not match this deployment; it was left unchanged');
  let template; let groupUnavailable;
  try {
    template = await adapter.replacementTemplate(master);
    // Validate before presenting the destructive choice. Never include application secrets in the preview.
    standaloneFromMaster(template.master, template.containers, '00000000-0000-0000-0000-000000000000');
  } catch (_) { groupUnavailable = 'The master replacement template could not be read or validated. Check image credentials, networking and application configuration.'; }
  const summary = {
    groupId: settings.groupId, master: { id: master.id, name: master.displayName },
    balancer: balancer ? { id: balancer.id, type: settings.loadBalancer.type } : null,
    children: members.filter(i => i.freeformTags[ROLE_TAG] === 'child').map(i => ({ id: i.id, name: i.displayName })).sort((a, b) => a.id.localeCompare(b.id)),
    groupUnavailable: groupUnavailable || null
  };
  summary.token = fingerprint({ ...summary, revision: configuration.revision,
    template: template && !groupUnavailable ? standaloneFromMaster(template.master, template.containers, '00000000-0000-0000-0000-000000000000') : null });
  return { summary, snapshot, template, balancer };
}

async function disableGroup(context, request, saveConfiguration) {
  if (!['balancer', 'group'].includes(request.mode)) conflict('Choose balancer-only deletion or group dismantling');
  const plan = await disablePlan(context);
  if (request.planToken !== plan.summary.token) conflict('The deployment changed. Review the disable options again before confirming.');
  if (request.mode === 'group' && plan.summary.groupUnavailable) conflict(plan.summary.groupUnavailable);
  const { settings, adapter, store } = context;
  const state = plan.snapshot.data;
  if (state.disableOperation?.mode === 'group' && request.mode !== 'group') conflict('Group dismantling has already started. Retry that operation to finish it.');
  const operation = state.disableOperation?.mode === request.mode ? state.disableOperation : { token: randomUUID(), startedAt: Date.now(), mode: request.mode };
  let replacement;
  let stage = 'save configuration';
  try {
    if (request.mode === 'group') await saveConfiguration(context);
    state.disabled = true; state.paused = true; state.status = 'DISABLING'; state.disableOperation = operation;
    let stopped = await store.save(plan.snapshot, { fence: true });
    if (request.mode === 'group') {
      stage = 'create replacement';
      const details = standaloneFromMaster(plan.template.master, plan.template.containers, operation.token);
      const hash = fingerprint(details);
      if (operation.hash && operation.hash !== hash) conflict('The master template changed during dismantling. Existing resources were retained.');
      operation.hash = hash;
      stopped = await store.save(stopped, { fence: true });
      const replacements = (await adapter.listInstances()).filter(i => i.freeformTags?.[OP_TAG] === operation.token && !i.freeformTags[GROUP_TAG] && i.lifecycleState !== 'DELETED');
      if (replacements.length > 1 || replacements.some(i => i.compartmentId !== settings.compartmentId || ['FAILED', 'DELETING'].includes(i.lifecycleState))) conflict('The replacement needs manual reconciliation; no group resources were deleted.');
      replacement = replacements[0] || await adapter.createChild(details, operation.token);
      if (!replacement?.id || replacement.lifecycleState === 'FAILED') throw new Error('Master replacement was not accepted');
      const children = (await adapter.listInstances()).filter(i => i.freeformTags?.[GROUP_TAG] === settings.groupId && i.freeformTags[ROLE_TAG] === 'child' && i.lifecycleState !== 'DELETED');
      if (children.some(i => !plan.summary.children.some(target => target.id === i.id))) conflict('Group membership changed. Review the new targets before continuing.');
    }
    stage = 'delete balancer';
    if (plan.balancer) {
      let current;
      try { current = await adapter.getBalancer(plan.balancer.id); } catch (error) { if (error.statusCode !== 404) throw error; }
      if (current) await adapter.deleteBalancer(current);
    }
    if (request.mode === 'group') {
      stage = 'delete replicas';
      for (const child of plan.summary.children) await adapter.deleteGroupInstance(child.id, 'child');
      stopped.data.status = 'DISMANTLING';
      await store.save(stopped, { fence: true });
      stage = 'delete original master';
      await adapter.deleteGroupInstance(context.master.id, 'master');
    } else {
      stopped.data.status = 'DISABLED';
      await store.save(stopped, { fence: true });
    }
    return { disabled: true, mode: request.mode, replacementId: replacement?.id || null,
      deletionRequested: Boolean(plan.balancer), replicaDeletionsRequested: request.mode === 'group' ? plan.summary.children.length : 0 };
  } catch (error) {
    const failure = new Error(`Disable stopped at: ${stage}. ${error.message} Review the deployment before retrying.`);
    failure.statusCode = error.statusCode || 500;
    failure.replacementId = replacement?.id;
    throw failure;
  }
}
module.exports = { disablePlan, disableGroup };
