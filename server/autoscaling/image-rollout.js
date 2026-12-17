'use strict';
const { randomUUID } = require('node:crypto');
const { matchesName } = require('../../public/js/project-instances');
const { backendSetName } = require('../../public/js/autoscaling-names');
const { GROUP_TAG, ROLE_TAG, REVISION_TAG, childFromMaster, isController } = require('./model');
const { MAINTENANCE_TAG } = require('./maintenance');
const { paginate } = require('./oci');
const { loadMasterRedeploy, prepareMasterRedeploy } = require('./redeploy');

function reject(message, statusCode = 409) {
  throw Object.assign(new Error(message), { statusCode });
}

function imageContainer(containers, name) {
  const matches = containers.filter(container => container.displayName === name && !isController(container));
  if (matches.length !== 1 || typeof matches[0].imageUrl !== 'string') reject('The named application container must exist exactly once on every member');
  return matches[0];
}

// A registry port is before the last slash. Remove only the tag on the last
// component and any existing digest, keeping the repository from OCI.
function repository(imageUrl) {
  const [name, digest, extra] = imageUrl.split('@');
  const tag = name.lastIndexOf(':');
  const value = tag > name.lastIndexOf('/') ? name.slice(0, tag) : name;
  if (!value || /\s|:\/\/|\/$/.test(value) || extra !== undefined || (digest !== undefined && !/^[a-z0-9_+.-]+:[a-f0-9]+$/i.test(digest))) {
    reject('Could not determine the current image repository');
  }
  return value;
}

async function inspectRolloutGroup(adapter, settings, balancerId) {
  const members = (await adapter.listInstances()).filter(instance => instance.freeformTags?.[GROUP_TAG] === settings.groupId && instance.lifecycleState !== 'DELETED');
  const masters = members.filter(instance => instance.freeformTags[ROLE_TAG] === 'master');
  if (masters.length !== 1 || masters[0].lifecycleState !== 'ACTIVE' || members.some(instance => instance.compartmentId !== settings.compartmentId ||
    !['ACTIVE', 'INACTIVE', 'FAILED'].includes(instance.lifecycleState) || !['master', 'child'].includes(instance.freeformTags[ROLE_TAG]))) {
    reject('Image rollout requires one active master and stable replicas in the selected group');
  }
  const id = balancerId || settings.loadBalancer.id || (await adapter.findBalancer())?.id;
  if (!id) reject('Image rollout requires an active group-owned LB/NLB');
  const balancer = await adapter.getBalancer(id);
  if (balancer.id !== id || balancer.compartmentId !== settings.compartmentId || balancer.lifecycleState !== 'ACTIVE' || balancer.freeformTags?.[GROUP_TAG] !== settings.groupId) {
    reject('Image rollout requires an active group-owned LB/NLB');
  }
  adapter.validateBalancer(balancer);
  const set = await adapter.readBackendSet(id);
  const endpoints = await Promise.all(members.map(async member => adapter.privateIp(await adapter.getInstance(member.id))));
  if (endpoints.some(ip => !ip) || new Set(endpoints).size !== members.length ||
    set.backends?.some(backend => !endpoints.includes(backend.ipAddress) || backend.port !== settings.loadBalancer.backendPort)) {
    reject('Could not verify that all LB backends belong to the selected group');
  }
  const healthy = (await Promise.all(endpoints.map((ip, index) => members[index].lifecycleState === 'ACTIVE'
    ? adapter.backendStatus(id, ip) : null))).filter(status => status === 'OK').length;
  return { members, master: masters[0], balancer, healthy };
}

function memberDetails({ master, containers }, token, target) {
  if (!master.availabilityDomain || !master.shape || !Number.isFinite(master.shapeConfig?.ocpus) || !Number.isFinite(master.shapeConfig?.memoryInGBs) ||
    !master.vnics?.length || master.vnics.some(vnic => !vnic.subnetId || typeof vnic.isPublicIpAssigned !== 'boolean' ||
      (vnic.nsgIds != null && !Array.isArray(vnic.nsgIds))) ||
    !containers.length || (master.containerCount && master.containerCount !== containers.length) ||
    master.imagePullSecrets?.length) reject('A member has incomplete create settings or masked image-pull credentials');
  const volumes = master.volumes || [];
  if ((master.volumeCount && master.volumeCount !== volumes.length) || volumes.some(volume => !volume.name ||
    !['EMPTYDIR', 'OCI_FSS_FILE_SYSTEM', 'CONFIGFILE'].includes(volume.volumeType) ||
    (volume.volumeType === 'OCI_FSS_FILE_SYSTEM' && (!volume.mountTarget?.id || !volume.export?.id)) ||
    (volume.volumeType === 'CONFIGFILE' && (!volume.configs?.length || volume.configs.some(config => !config.fileName || typeof config.data !== 'string'))))) {
    reject('A member has incomplete or unsupported volume definitions');
  }
  for (const container of containers) {
    if (!container.displayName || !container.imageUrl || container.volumeMounts?.some(mount => !mount.mountPath || !volumes.some(volume => volume.name === mount.volumeName))) {
      reject('A member has an unreadable container image or volume mount');
    }
    if (isController(container) && container.isResourcePrincipalDisabled === true) {
      reject('The managed controller requires OCI resource principal access before an image rollout');
    }
  }
  const details = childFromMaster(master, containers, token, master.displayName);
  for (const key of ['gracefulShutdownTimeoutInSeconds', 'definedTags', 'securityContext']) if (master[key] != null) details[key] = master[key];
  details.vnics.forEach((vnic, index) => {
    const source = master.vnics[index];
    vnic.isPublicIpAssigned = source.isPublicIpAssigned;
    for (const key of ['displayName', 'definedTags', 'freeformTags']) if (source[key] != null) vnic[key] = source[key];
  });
  const application = containers.filter(container => !isController(container));
  for (const [index, container] of details.containers.entries()) {
    const original = application[index];
    for (const key of ['workingDirectory', 'definedTags']) if (original[key] != null) container[key] = original[key];
    const tagOverrides = Object.fromEntries(Object.entries(original.freeformTags || {}).filter(([key]) => !key.startsWith('ciCompose')));
    container.freeformTags = { ...container.freeformTags, ...tagOverrides };
  }
  details.containerRestartPolicy = master.containerRestartPolicy || details.containerRestartPolicy;
  imageContainer(details.containers, target.container).imageUrl = target.imageUrl;
  return details;
}

async function requestImageRollout({ configuration, compartmentId, groupId, body, requestConfig, createClient, createAdapter, rollingJobs, gatewayLifecycle }) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(groupId)) reject('A valid groupId is required', 400);
  if (!body || typeof body.container !== 'string' || !body.container.trim() ||
    typeof body.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(body.digest) ||
    Object.keys(body).some(key => !['container', 'digest'].includes(key))) reject('Provide a container name and a sha256 digest with 64 hexadecimal characters', 400);
  const target = { container: body.container.trim(), digest: body.digest.toLowerCase() };
  if (isController({ displayName: target.container })) reject('The autoscaling controller image cannot be updated through this endpoint', 400);
  const currentJob = () => rollingJobs.pendingImageRollout(configuration, groupId, target);
  const running = currentJob();
  if (running) return { job: running };
  try {
    return await prepareImageRollout({ configuration, compartmentId, groupId, requestConfig, createClient, createAdapter, rollingJobs, gatewayLifecycle, target, currentJob });
  } catch (error) {
    // Another request can queue this rollout while this request is reading
    // the old master. Its checkpoint is authoritative during the deletion gap.
    const queued = currentJob();
    if (queued) return { job: queued };
    throw error;
  }
}

async function prepareImageRollout({ configuration, compartmentId, groupId, requestConfig, createClient, createAdapter, rollingJobs, gatewayLifecycle, target, currentJob }) {
  const client = createClient();
  const projectName = configuration.config.projectName || configuration.name;
  const instances = await paginate(page => client.listContainerInstances({ compartmentId, page }), response => response.containerInstanceCollection.items);
  const masters = instances.filter(instance => instance.compartmentId === compartmentId && instance.freeformTags?.[GROUP_TAG] === groupId &&
    instance.freeformTags[ROLE_TAG] === 'master' && instance.lifecycleState === 'ACTIVE' && matchesName(instance, projectName));
  if (masters.length !== 1) reject('Active master not found in the selected configuration', 404);
  const context = await loadMasterRedeploy(client, masters[0].id, { compartmentId, region: requestConfig.region });
  const { settings } = context;
  if (settings.groupId !== groupId || !matchesName(context.master, projectName) || settings.loadBalancer.backendSetName !== backendSetName(projectName)) {
    reject('Active master not found in the selected configuration', 404);
  }
  if (context.master.lifecycleState !== 'ACTIVE' || context.pending) reject('Wait for the current group operation before rolling out an image');
  const adapter = createAdapter(settings);
  const view = await inspectRolloutGroup(adapter, settings);
  if (view.master.id !== context.master.id) reject('The group master changed during preflight');
  const snapshots = await Promise.all(view.members.map(member => adapter.replacementTemplate(member)));
  if (snapshots.some(({ master }, index) => master.id !== view.members[index].id || master.lifecycleState !== view.members[index].lifecycleState ||
    master.freeformTags?.[ROLE_TAG] !== view.members[index].freeformTags[ROLE_TAG])) reject('Group members changed while reading their create settings');
  const source = snapshots.find(({ master }) => master.id === view.master.id);
  const currentRepository = repository(imageContainer(source.containers, target.container).imageUrl);
  target.imageUrl = `${currentRepository}@${target.digest}`;
  const images = snapshots.map(({ containers }) => imageContainer(containers, target.container).imageUrl);
  const overlapping = currentJob();
  if (overlapping) return { job: overlapping };
  if (images.every(image => image === target.imageUrl) && view.healthy === view.members.length) return { status: 'already_deployed' };
  if (settings.stateMode !== 'runtime') reject('Apply a current controller through master Edit → Save before an image rollout');
  if (view.healthy < 2) reject('Image rollout requires at least two healthy LB backends');
  if (view.balancer.freeformTags?.[MAINTENANCE_TAG] || gatewayLifecycle?.matching(configuration.id, view.master.id, groupId).some(record => record.status === 'running')) {
    reject('Another operation is in progress for this deployment group');
  }
  if (Object.keys(view.balancer.freeformTags).length + (view.balancer.freeformTags[REVISION_TAG] ? 1 : 2) > 10) {
    reject('The load balancer needs free-form tag space for rollout maintenance and revision');
  }
  if (images.some(image => repository(image) !== currentRepository)) reject('The named container does not use the same image repository on all members');
  const app = memberDetails(source, undefined, target);
  if (app.containerRestartPolicy !== 'ALWAYS') reject('The managed master restart policy cannot be preserved by this rollout');
  const plan = prepareMasterRedeploy({ ...context, stateMode: 'runtime', preserveContainerTags: true }, app);
  const steps = snapshots.filter(snapshot => snapshot !== source).sort((a, b) => a.master.displayName.localeCompare(b.master.displayName)).map(snapshot => {
    const token = randomUUID();
    return { oldId: snapshot.master.id, name: snapshot.master.displayName, token, details: memberDetails(snapshot, token, target) };
  });
  return { job: rollingJobs.start(plan, { configId: configuration.id, requestConfig,
    imageRollout: { ...target, balancerId: view.balancer.id }, steps }) };
}

module.exports = { requestImageRollout, imageContainer, inspectRolloutGroup };
