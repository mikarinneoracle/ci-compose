// Master-only autoscaling controls. No OCI credentials or application secrets are stored here.
let reviewedAutoscaling = null;
const rollingJobFinished = job => ['complete', 'cancelled', 'archived'].includes(job?.status);
let deploymentBalancers = { scope: '', entries: new Map() };
let recoveredAutoscaling = { scope: '', masterId: null, settings: null };
function autoscalingCardSettings() {
    const resources = configurationResources[getConfiguration().projectName];
    if (resources?.removeAutoscaling) return null;
    const saved = resources?.autoscaling;
    if (saved) return saved;
    return recoveredAutoscaling.settings && recoveredAutoscaling.scope === autoscalingCardLinkScope() ? recoveredAutoscaling.settings : null;
}
function autoscalingCardLinkScope() {
    return JSON.stringify({ configId: configurationState.id, config: getConfiguration() });
}
function autoscalingApplicationLink(data, masterName) {
    if (!data.loadBalancerId || data.disabled) return '';
    const ip = data.addresses?.find(address => address.ipAddress)?.ipAddress;
    if (!ip || !/^(?:[0-9.]+|[a-fA-F0-9:]+)$/.test(ip)) return '';
    const label = masterName ? '' : 'IP address';
    const protocol = data.listener?.protocol;
    const port = Number(data.listener?.port);
    if (!['HTTP', 'HTTPS'].includes(protocol) || !Number.isInteger(port) || port < 1 || port > 65535) return `<p class="small mt-2 mb-0">${label ? `${label}: ` : ''}${escapeHtml(ip)}</p>`;
    const url = new URL(`${protocol.toLowerCase()}://${ip.includes(':') ? `[${ip}]` : ip}:${port}/`).href;
    return `<p class="small mt-2 mb-0">${label ? `${label}<br>` : ''}<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)} <i class="bi bi-box-arrow-up-right" aria-hidden="true"></i></a></p>`;
}
async function refreshDeploymentBalancers(instances, canRender = () => true) {
    if (!canRender()) return;
    const master = instances.filter(instance => instance.freeformTags?.ciComposeRole === 'master' && !['DELETED', 'DELETING', 'FAILED'].includes(instance.lifecycleState))
        .sort((a, b) => new Date(b.timeCreated || 0) - new Date(a.timeCreated || 0))[0];
    if (master && !configurationResources[getConfiguration().projectName]?.autoscaling) {
        try {
            const config = JSON.parse(master.freeformTags.ciComposeConfig || 'null');
            if (config?.v === 2 && ['lb','nlb'].includes(config.lb) && typeof config.a === 'boolean' && Number.isInteger(config.n) && config.n >= 1 && Number.isInteger(config.x) && config.x >= config.n && config.x <= 100) {
                if (recoveredAutoscaling.masterId !== master.id || recoveredAutoscaling.scope !== autoscalingCardLinkScope()) {
                    recoveredAutoscaling = { scope: autoscalingCardLinkScope(), masterId: master.id, settings: { enabled: true,
                        scaleOutEnabled: config.a, minReplicas: config.n, maxReplicas: config.x, loadBalancer: { type: config.lb, backendPort: config.bp } } };
                    renderAutoscalingCard();
                }
            }
        } catch (_) { /* Unrecognized deployment tags do not become saved configuration. */ }
    }
    if (!master && recoveredAutoscaling.settings) { recoveredAutoscaling = { scope: '', masterId: null, settings: null }; renderAutoscalingCard(); }
    const scope = autoscalingCardLinkScope();
    if (deploymentBalancers.scope !== scope) deploymentBalancers = { scope, entries: new Map() };
    const masters = instances.filter(instance => instance.freeformTags?.ciComposeRole === 'master' && instance.lifecycleState !== 'DELETED');
    const ids = new Set(masters.map(instance => instance.id));
    for (const id of deploymentBalancers.entries.keys()) if (!ids.has(id)) deploymentBalancers.entries.delete(id);
    for (const instance of masters) {
        const existing = deploymentBalancers.entries.get(instance.id);
        if (existing) existing.name = instance.displayName;
        else deploymentBalancers.entries.set(instance.id, { id: instance.id, groupId: instance.freeformTags?.ciComposeGroup, name: instance.displayName, loading: false, checkedAt: 0, data: null });
    }
    renderDeploymentBalancers();
    await Promise.all(masters.map(async instance => {
        const entry = deploymentBalancers.entries.get(instance.id);
        if (entry.loading || Date.now() - entry.checkedAt < 10000) return;
        entry.loading = true;
        const current = () => deploymentBalancers.scope === scope && autoscalingCardLinkScope() === scope && deploymentBalancers.entries.get(instance.id) === entry;
        try {
            const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${encodeURIComponent(instance.id)}/autoscaling`, { configId: configurationState.id }));
            const data = await response.json();
            if (!response.ok) throw new Error('Status unavailable');
            if (!current()) return;
            entry.data = data; entry.failed = false;
        } catch (_) { if (current()) entry.failed = true; }
        finally { entry.loading = false; entry.checkedAt = Date.now(); if (current()) renderDeploymentBalancers(); }
    }));
}
function renderDeploymentBalancers() {
    const card = document.getElementById('deploymentLoadBalancerCard');
    const panel = document.getElementById('deploymentLoadBalancerContent');
    if (!card || !panel) return;
    if (loadBalancerModalContext && loadBalancerModalContext.scope !== autoscalingCardLinkScope()) closeLoadBalancerDetails();
    const entries = deploymentBalancers.scope === autoscalingCardLinkScope() ? [...deploymentBalancers.entries.values()].map(entry => ({ ...entry, job: jobForBalancer(entry.id, entry.groupId) })) : [];
    for (const job of currentRollingJobs().filter(job => !rollingJobFinished(job))) {
        if (!entries.some(entry => entry.job?.id === job.id)) entries.push({ id: job.replacementId || job.sourceMasterId, name: job.deploymentName || 'Deployment group', job, data: null });
    }
    card.hidden = entries.length === 0;
    if (!entries.length) { panel.innerHTML = ''; return; }
    const rows = entries.map(entry => {
        const data = entry.data;
        const badge = renderBalancerLifecycleBadge(data, entry.failed);
        const link = data ? autoscalingApplicationLink(data, entry.name).replace(/^<p[^>]*>/, '').replace(/<\/p>$/, '') : '';
        return `<tr style="cursor: pointer;" tabindex="0" data-balancer-master="${encodeURIComponent(entry.id)}" ${entry.job ? `data-balancer-job="${encodeURIComponent(entry.job.id)}"` : ''}><td><div class="d-flex flex-wrap align-items-center gap-2">${badge}${renderBalancerOperationBadge(entry.job)}</div></td><td><strong>${escapeHtml(entry.name)}</strong>${data ? `<br><small class="text-muted">${escapeHtml(String(data.loadBalancerType || 'LB').toUpperCase())}</small>` : ''}</td>
            <td>${link || 'N/A'}</td><td>${data ? `${data.ready || 0} / ${data.members?.length || 0} healthy` : 'N/A'}</td></tr>
            ${entry.failed || data?.stale ? `<tr><td colspan="4" class="small text-warning">${data ? 'Live refresh unavailable. Showing the last known status.' : 'Could not read LB/NLB status. Retrying on the next refresh.'}</td></tr>` : ''}`;
    }).join('');
    panel.innerHTML = `<div class="table-responsive"><table class="table table-hover"><thead class="table-light"><tr><th>State</th><th>Name</th><th>IP Address</th><th>Backends</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    panel.querySelectorAll?.('[data-balancer-master]').forEach(row => {
        const open = event => {
            if (event.target.closest('a')) return;
            if (event.type === 'keydown') {
                if (!['Enter', ' '].includes(event.key)) return;
                event.preventDefault();
            }
            if (row.dataset.balancerJob) void withModalWaitCursor(showRollingUpdateProgress, decodeURIComponent(row.dataset.balancerJob), configurationState.id);
            else void withModalWaitCursor(showLoadBalancerDetails, decodeURIComponent(row.dataset.balancerMaster));
        };
        row.addEventListener('click', open);
        row.addEventListener('keydown', open);
    });
}
function asValue(id) { return document.getElementById(id).value.trim(); }
function confirmAutomaticScaleOut() {
    const checkbox = document.getElementById('asScaleOut');
    if (checkbox.checked && !confirm('Enable automatic scale-out? Republished tags can give new replicas a different version from the master. Keep tags unchanged or use immutable image digests.')) checkbox.checked = false;
    toggleAutoscalingForm();
}
function toggleAutoscalingForm() {
    const enabled = document.getElementById('asEnabled').checked;
    const fields = document.getElementById('autoscalingFields');
    fields.disabled = !enabled; fields.hidden = !enabled;
    const nlb = asValue('asType') === 'nlb';
    const protocol = document.getElementById('asProtocol');
    Array.from(protocol.options).forEach(option => { option.disabled = nlb ? option.value === 'HTTP' : option.value === 'UDP'; });
    if (protocol.selectedOptions[0]?.disabled) protocol.value = nlb ? 'TCP' : 'HTTP';
    document.getElementById('asMinBandwidth').disabled = nlb;
    document.getElementById('asMaxBandwidth').disabled = nlb;
    const source = document.getElementById('asSource');
    source.querySelector('[value="lbMetrics"]').disabled = nlb || protocol.value !== 'HTTP';
    if ((nlb || protocol.value !== 'HTTP') && source.value === 'lbMetrics') source.value = 'httpProbe';
    document.getElementById('asProbePath').disabled = source.value !== 'httpProbe';
    document.getElementById('asMinRequests').disabled = source.value !== 'lbMetrics';
    const scale = document.getElementById('asScaleOut').checked;
    ['asSource', 'asThreshold', 'asWindows', 'asCooldown'].forEach(id => { document.getElementById(id).disabled = !scale; });
    document.getElementById('asProbePath').disabled = !scale || source.value !== 'httpProbe';
    document.getElementById('asMinRequests').disabled = !scale || source.value !== 'lbMetrics';
}
function updateAutoscalingPortOptions(backendPort = '', healthPort = '') {
    const ports = portsData.filter(p => Number.isInteger(Number(p.port)) && Number(p.port) > 0 && Number(p.port) <= 65535);
    const defaultPort = ports[0]?.port;
    [['asBackendPort', backendPort], ['asHealthPort', healthPort]].forEach(([id, selected]) => {
        const select = document.getElementById(id);
        select.replaceChildren(new Option(ports.length ? 'Select a configured port...' : 'Configure an application port first', ''));
        const seen = new Set();
        ports.forEach(port => {
            const value = String(port.port);
            if (seen.has(value)) return;
            seen.add(value);
            select.appendChild(new Option(port.name ? `${port.name} (${value})` : value, value));
        });
        select.value = String(selected || defaultPort || '');
    });
}
let autoscalingSubnetRequest = 0;
async function loadAutoscalingSubnets(selectedSubnet) {
    const request = ++autoscalingSubnetRequest;
    const config = getConfiguration();
    const select = document.getElementById('asSubnets');
    select.replaceChildren(new Option('Loading subnets...', ''));
    try {
        const response = await fetch(buildOCIUrl('/api/autoscaling/subnets', { configId: configurationState.id }, config));
        const data = await response.json();
        if (request !== autoscalingSubnetRequest) return;
        if (!response.ok || !data.success) throw new Error(data.error || 'Could not load subnets');
        select.replaceChildren(new Option(data.data.length ? 'Select a subnet...' : 'No subnets found', ''));
        data.data.forEach(subnet => select.appendChild(new Option(
            `${subnet.displayName || subnet.id}${subnet.cidrBlock ? ` (${subnet.cidrBlock})` : ''}${typeof subnet.prohibitPublicIpOnVnic === 'boolean' ? ` · ${subnet.prohibitPublicIpOnVnic ? 'Private' : 'Public'}` : ''}`, subnet.id)));
        select.value = selectedSubnet || '';
    } catch (error) {
        if (request !== autoscalingSubnetRequest) return;
        select.replaceChildren(new Option('Could not load subnets', ''));
        showNotification(error.message, 'error');
    }
}
function readAutoscalingForm() {
    if (!document.getElementById('asEnabled').checked) return { enabled: false };
    const number = id => Number(asValue(id));
    return {
        enabled: true, scaleOutEnabled: document.getElementById('asScaleOut').checked,
        automatePolicies: false, controllerImage: asValue('asImage'),
        minReplicas: number('asMin'), maxReplicas: number('asMax'), cooldownSeconds: number('asCooldown'), rollingUpdate: { drainSeconds: number('asDrain') },
        loadBalancer: {
            type: asValue('asType'), backendSetName: AutoscalingNames.backendSetName(getConfiguration().projectName),
            backendPort: number('asBackendPort'), protocol: asValue('asProtocol'),
            create: { displayName: asValue('asLbName'), subnetIds: [asValue('asSubnets')].filter(Boolean),
                    isPrivate: asValue('asPrivate') === 'true', listenerPort: number('asListenerPort'), protocol: asValue('asProtocol'),
                    minBandwidthMbps: number('asMinBandwidth'), maxBandwidthMbps: number('asMaxBandwidth') }
        },
        health: { path: asValue('asHealthPath'), port: number('asHealthPort'), status: number('asHealthStatus') },
        signal: { source: asValue('asSource'), path: asValue('asProbePath'), thresholdMs: number('asThreshold'),
            consecutiveWindows: number('asWindows'), minRequests: number('asMinRequests') }
    };
}
function resetAutoscalingForm(overrideSettings) {
    reviewedAutoscaling = null;
    const saved = overrideSettings || configurationResources[getConfiguration().projectName]?.autoscaling;
    document.getElementById('asEnabled').checked = Boolean(saved?.enabled);
    document.getElementById('asLbName').value = `${getConfiguration().projectName || 'app'} LB`;
    if (saved) {
        const lb = saved.loadBalancer;
        const values = {
            asScaleOut: saved.scaleOutEnabled, asImage: saved.controllerImage, asType: lb.type,
            asLbName: lb.create?.displayName || `${getConfiguration().projectName || 'app'} LB`,
            asPrivate: String(lb.create?.isPrivate || false), asListenerPort: lb.create?.listenerPort || 80,
            asProtocol: lb.protocol, asBackendPort: lb.backendPort,
            asMinBandwidth: lb.create?.minBandwidthMbps || 10, asMaxBandwidth: lb.create?.maxBandwidthMbps || 100,
            asHealthPort: saved.health.port, asHealthPath: saved.health.path, asHealthStatus: saved.health.status,
            asSource: saved.signal.source, asProbePath: saved.signal.path, asThreshold: saved.signal.thresholdMs,
            asWindows: saved.signal.consecutiveWindows, asMinRequests: saved.signal.minRequests,
            asMin: saved.minReplicas || 1, asMax: saved.maxReplicas, asDrain: saved.rollingUpdate?.drainSeconds || 30, asCooldown: saved.cooldownSeconds
        };
        Object.entries(values).forEach(([id, value]) => { const input = document.getElementById(id); if (input.type === 'checkbox') input.checked = value; else input.value = value; });
    }
    document.getElementById('asBackendSet').value = AutoscalingNames.backendSetName(getConfiguration().projectName);
    toggleAutoscalingForm();
    updateAutoscalingPortOptions(saved?.loadBalancer.backendPort, saved?.health.port);
    const config = getConfiguration();
    loadAutoscalingSubnets(saved?.loadBalancer.create?.subnetIds[0] || config.defaultSubnetId || config.subnetId);
}
async function reviewAutoscaling() {
    const input = configurationResources[getConfiguration().projectName]?.autoscaling || { enabled: false };
    if (!input.enabled) { reviewedAutoscaling = null; return ''; }
    if (!configurationState.id) throw new Error('Save a shared configuration before enabling autoscaling');
    const assigned = containersData.some(container => container.portIndex !== null && container.portIndex !== undefined && container.portIndex !== '' && Number(portsData[container.portIndex]?.port) === input.loadBalancer.backendPort);
    if (!assigned) throw new Error('The selected backend port must be assigned to a container in this deployment');
    const response = await fetch(buildOCIUrl('/api/autoscaling/validate', { configId: configurationState.id }), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoscaling: input })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Invalid autoscaling settings');
    reviewedAutoscaling = data.settings;
    const s = reviewedAutoscaling;
    const lb = s.loadBalancer;
    return `<div class="col-12 mb-4"><h5 class="border-bottom pb-2">LB and Auto Scaling</h5>
        <p><strong>${escapeHtml(lb.type.toUpperCase())}: ${escapeHtml(lb.create?.displayName || lb.id)}</strong>${lb.create ? ` · ${lb.create.isPrivate ? 'Private' : 'Public'} · ${escapeHtml(lb.create.protocol)} port ${lb.create.listenerPort}` : ''}<br>
        Backend port: ${lb.backendPort} · Readiness: ${escapeHtml(s.health.path)} on port ${s.health.port}<br>
        ${s.scaleOutEnabled ? `Automatic scale-out · Minimum ${s.minReplicas}, maximum ${s.maxReplicas} instances, including master` : `Fixed group · ${s.minReplicas} instances, including master · Automatic scale-out OFF`}</p>
        <p class="small text-muted">The controller uses the shared dynamic group policies configured in Policies Setup.</p>
        <details class="small"><summary>More details</summary><p class="mt-2 mb-0">Backend set: ${escapeHtml(lb.backendSetName)}<br>
        ${lb.create ? `Subnet: ${escapeHtml(lb.create.subnetIds.join(', '))}<br>` : ''}
        Readiness status: ${s.health.status}<br>
        ${s.scaleOutEnabled ? `Scale-out signal: ${escapeHtml(s.signal.source)}, mean &gt; ${s.signal.thresholdMs} ms for ${s.signal.consecutiveWindows} consecutive windows. Cooldown: ${s.cooldownSeconds}s.<br>` : ''}
        Restart policy: ALWAYS. Replicas have private IPs. Master loss stops auto-scaling; existing replicas and the load balancer remain running.</p></details></div>`;
}
function renderAutoscalingContainerRow(settings = reviewedAutoscaling) {
    if (!settings?.enabled) return '';
    return `<tr><td><strong>CIComposeAutoscaler</strong><br><small class="text-muted">Added automatically · master only</small></td><td><code>${escapeHtml(settings.controllerImage)}</code></td><td>-</td><td>0.5</td><td>0.25</td></tr>`;
}
let loadBalancerModalContext = null;
let loadBalancerOpenSequence = 0;
function renderBalancerLifecycleBadge(data, failed = false) {
    const state = String(data?.loadBalancerState || '').toUpperCase();
    return ['ACTIVE','RUNNING','CREATING','UPDATING','INACTIVE','STOPPED','STOPPING','FAILED','DELETING','DELETED'].includes(state)
        ? getStateBadgeHtml(state) : `<span class="badge bg-warning text-dark">${failed && !data ? 'Unavailable' : 'Pending'}</span>`;
}
function closeLoadBalancerDetails() {
    loadBalancerOpenSequence++;
    const context = loadBalancerModalContext;
    loadBalancerModalContext = null;
    if (context?.timer) clearInterval(context.timer);
    const element = document.getElementById('loadBalancerModal');
    if (element) bootstrap.Modal.getInstance(element)?.hide();
}
async function readLoadBalancerData(instanceId, configId, includeSettings = true) {
    const path = `/api/oci/container-instances/${encodeURIComponent(instanceId)}/autoscaling`;
    const read = async suffix => {
        const response = await fetch(buildOCIUrl(`${path}${suffix}`, { configId }));
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not read load balancer details');
        return result;
    };
    const results = await Promise.allSettled([read(''), ...(includeSettings ? [read('/configuration')] : [])]);
    return { status: results[0], configuration: results[1] };
}
async function showLoadBalancerDetails(instanceId, options = {}) {
    const sequence = ++loadBalancerOpenSequence;
    const scope = autoscalingCardLinkScope(), configId = configurationState.id;
    const entry = deploymentBalancers.scope === scope && deploymentBalancers.entries.get(instanceId);
    const job = options.job || jobForBalancer(instanceId, entry?.groupId);
    if (!entry && !job) return;
    const result = await readLoadBalancerData(instanceId, configId);
    if (sequence !== loadBalancerOpenSequence || scope !== autoscalingCardLinkScope() || !job && deploymentBalancers.entries.get(instanceId) !== entry) return;
    const data = result.status.status === 'fulfilled' ? result.status.value : entry?.data ? { ...entry.data, stale: true } : null;
    if (!data && !job) return showNotification('Could not read load balancer details. Try again after the next refresh.', 'error');
    const settings = result.configuration.status === 'fulfilled' ? result.configuration.value.settings : job?.settings || entry?.settings || null;
    if (settings && entry) entry.settings = settings;
    if (loadBalancerModalContext?.timer) clearInterval(loadBalancerModalContext.timer);
    const context = { instanceId, groupId: job?.groupId || entry?.groupId || data?.groupId, name: job?.deploymentName || entry?.name, scope, configId, settings, job, loading: false };
    loadBalancerModalContext = context;
    renderLoadBalancerDetails(data, context);
    const progress = document.getElementById('loadBalancerOperationProgress');
    if (progress) progress.hidden = !job;
    if (job) renderRollingProgress(job, configId, scope);
    const element = document.getElementById('loadBalancerModal');
    element.addEventListener('hidden.bs.modal', () => {
        if (loadBalancerModalContext === context) { loadBalancerOpenSequence++; clearInterval(context.timer); loadBalancerModalContext = null; }
    }, { once: true });
    const modal = bootstrap.Modal.getInstance(element) || new bootstrap.Modal(element);
    modal.show();
    context.timer = setInterval(() => refreshLoadBalancerDetails(context), 10000);
}
async function refreshLoadBalancerDetails(context) {
    if (loadBalancerModalContext !== context || context.loading) return;
    if (context.scope !== autoscalingCardLinkScope()) return closeLoadBalancerDetails();
    context.loading = true;
    const instanceId = context.instanceId;
    try {
        const result = await readLoadBalancerData(instanceId, context.configId, false);
        if (loadBalancerModalContext !== context || context.scope !== autoscalingCardLinkScope() || context.instanceId !== instanceId) return;
        if (context.job?.status === 'complete' && ['delete','detach'].includes(context.job.kind)) return;
        const data = result.status.status === 'fulfilled' ? result.status.value : context.data ? { ...context.data, stale: true } : null;
        renderLoadBalancerDetails(data, context);
    } finally { context.loading = false; if (loadBalancerModalContext === context && context.instanceId !== instanceId) void refreshLoadBalancerDetails(context); }
}
function renderLoadBalancerDetails(data, context) {
    context.data = data;
    const panel = document.getElementById('loadBalancerDetails');
    if (!data) { panel.innerHTML = '<p class="text-muted mb-0">Live LB details are temporarily unavailable while deployment members are being replaced. Operation progress continues above.</p>'; return; }
    const settings = context.settings, lb = settings?.loadBalancer;
    const value = input => escapeHtml(String(input ?? 'N/A'));
    const shape = data.loadBalancerShape;
    const shapeText = shape?.name ? `${shape.name}${Number.isFinite(shape.minBandwidthMbps) && Number.isFinite(shape.maxBandwidthMbps) ? ` (${shape.minBandwidthMbps}–${shape.maxBandwidthMbps} Mbps)` : ''}` : 'N/A';
    const listener = data.listener || lb?.create;
    const members = data.members || [];
    const addresses = (data.addresses || []).map(address => autoscalingApplicationLink({ ...data, addresses: [address] }, 'address')).join('') || 'N/A';
    panel.innerHTML = `<div class="row"><div class="col-md-6 mb-4"><h5 class="border-bottom pb-2">Load balancer</h5><dl class="row">
        <dt class="col-sm-4">Name:</dt><dd class="col-sm-8">${value(lb?.create?.displayName || context.name)}</dd>
        <dt class="col-sm-4">State:</dt><dd class="col-sm-8">${renderBalancerLifecycleBadge(data)}</dd>
        <dt class="col-sm-4">Type:</dt><dd class="col-sm-8">${value(String(data.loadBalancerType || '').toUpperCase())}</dd>
        <dt class="col-sm-4">IP address:</dt><dd class="col-sm-8">${addresses}</dd>
        <dt class="col-sm-4">Shape:</dt><dd class="col-sm-8">${value(shapeText)}</dd></dl></div>
        <div class="col-md-6 mb-4"><h5 class="border-bottom pb-2">Listener and backends</h5><dl class="row">
        <dt class="col-sm-5">Deployment:</dt><dd class="col-sm-7">${value(context.name)}</dd>
        <dt class="col-sm-5">Listener:</dt><dd class="col-sm-7">${value(listener?.protocol)} · ${value(listener?.port ?? listener?.listenerPort)}</dd>
        <dt class="col-sm-5">Backend set:</dt><dd class="col-sm-7">${value(lb?.backendSetName)}</dd>
        <dt class="col-sm-5">Backend port:</dt><dd class="col-sm-7">${value(lb?.backendPort)}</dd>
        <dt class="col-sm-5">Readiness:</dt><dd class="col-sm-7">${value(settings?.health?.path)} · port ${value(settings?.health?.port)}</dd>
        <dt class="col-sm-5">Healthy:</dt><dd class="col-sm-7">${value(data.ready)} / ${members.length}</dd></dl></div></div>
        ${!settings ? '<p class="text-warning small">Deployment settings are temporarily unavailable.</p>' : ''}
        ${data.stale ? '<p class="text-warning small">Live refresh unavailable. Showing the last known status.</p>' : ''}
        ${data.operationError ? `<p class="text-warning small">${value(data.operationError)}</p>` : ''}
        ${data.lastError ? `<p class="text-warning small">Controller error: ${value(data.lastError.code)}. See controller logs for details.</p>` : ''}
        <h5 class="border-bottom pb-2">Backends</h5><div class="table-responsive"><table class="table table-hover"><thead class="table-light"><tr><th>Health</th><th>Name</th><th>IP Address</th><th>Port</th></tr></thead><tbody>
        ${members.map(member => `<tr><td><span class="badge bg-${member.backendHealth === 'OK' ? 'success' : ['CRITICAL','ERROR'].includes(member.backendHealth) ? 'danger' : 'warning text-dark'}">${value(member.backendHealth)}</span></td><td><strong>${value(member.name)}</strong></td><td>${value(member.privateIp)}</td><td>${value(lb?.backendPort)}</td></tr>`).join('')}</tbody></table></div>`;
    const actions = document.getElementById('loadBalancerFooterActions');
    if (!actions) return;
    const exportDisabled = !settings || data.stateMode !== 'runtime' || data.stale || data.pending || data.rollingUpdate ||
        context.job && !rollingJobFinished(context.job) || !members.some(member => member.role === 'master' && ['ACTIVE','INACTIVE'].includes(member.lifecycleState));
    actions.innerHTML = `<button type="button" class="btn btn-success me-2" data-export-group ${exportDisabled ? 'disabled' : ''}><i class="bi bi-cloud-upload"></i> Save in Resource Manager</button>${members.filter(member => member.lifecycleState !== 'DELETED').length > data.minReplicas ? `<button type="button" class="btn btn-warning" data-scale-down ${context.job && !rollingJobFinished(context.job) || data.rollingUpdate || data.stale || data.pending || data.stateMode !== 'runtime' || members.some(member => member.lifecycleState !== 'ACTIVE') ? 'disabled' : ''}>Scale down to minimum (${value(data.minReplicas)})</button>` : ''}`;
    actions.querySelector('[data-scale-down]')?.addEventListener('click', () => runGroupOperation(context.instanceId, 'scaleDown'));
    actions.querySelector('[data-export-group]')?.addEventListener('click', () => {
        if (exportDisabled || loadBalancerModalContext !== context || configurationState.id !== context.configId) return;
        return saveManagedGroupToResourceManager(context.instanceId, {
            id: context.instanceId, displayName: context.name, compartmentId: settings.compartmentId,
            freeformTags: { ciComposeRole: 'master' }
        }, () => loadBalancerModalContext === context);
    });
}
async function runGroupOperation(instanceId, kind) {
    const configId = configurationState.id;
    const path = `/api/oci/container-instances/${encodeURIComponent(instanceId)}/autoscaling`;
    try {
        const preview = await fetch(buildOCIUrl(`${path}/operation-plan`, { configId, kind }));
        const data = await preview.json();
        if (!preview.ok) throw new Error(data.error || 'Could not review the group');
        const plan = data.plan;
        const names = plan.children.map(child => child.name).join(', ') || 'none';
        const targets = `Replicas (${plan.children.length}): ${names}`;
        const text = kind === 'delete'
            ? `Delete the entire deployment group "${plan.master.name}"?\n${targets}\n${plan.balancer ? `${plan.balancer.type.toUpperCase()}: ${plan.balancer.id}` : 'No LB/NLB found.'}\nMaster and replicas are deleted. LB/NLB and API Gateway are retained; delete them manually in OCI. Ephemeral data is lost; external storage and saved settings stay.`
            : ['stop', 'restart'].includes(kind)
            ? `${kind === 'stop' ? 'Stop' : 'Restart'} the entire deployment group "${plan.master.name}"?\n${targets}\n${kind === 'restart' && plan.restartMode === 'rolling' ? 'Scaling pauses. Members restart one at a time after drain and health checks. LB and instance IDs stay.\nEphemeral data is lost. Single-instance groups have downtime; images may update.' : kind === 'stop' ? 'Controller stops first, then replicas. LB backends drain and API Gateway routes return 503. Gateway, LB and instance IDs stay.\nEphemeral data is lost. Use Restart group to start again.' : 'Controller stops first; replicas start before the master. LB traffic and API Gateway routes are restored. Gateway, LB and instance IDs stay.\nEphemeral data is lost. Service may stop; images may update.'}`
            : `Scale down "${plan.master.name}" to ${plan.minimum} instances (including master)?\nDelete ${plan.children.length} replicas: ${names}\nMaster and LB stay. Ephemeral data is lost. Auto-scaling may grow the group again.`;
        if (!confirm(text) || configurationState.id !== configId) return;
        const response = await fetch(buildOCIUrl(`${path}/operations`, { configId }), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind, confirm: true, planToken: plan.token })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Group operation failed');
        if (configurationState.id === configId && typeof currentEditingInstance !== 'undefined' && currentEditingInstance?.id === instanceId) closeDetailsModal();
        trackRollingUpdate(result.job.id, configId, result.job);
    } catch (error) { showNotification(error.message, 'error'); }
}

function renderAutoscalingCard() {
    const panel = document.getElementById('autoscalingCardContent');
    if (!panel) return;
    const settings = autoscalingCardSettings();
    const add = document.getElementById('autoscalingAddButton');
    if (add) {
        add.textContent = '+ Add'; add.disabled = Boolean(settings?.enabled);
        add.title = settings?.enabled ? 'Already configured. Use the pencil button to edit.' : 'Add auto-scaling configuration';
    }
    const labels = `<div class="d-flex flex-wrap gap-2"><span class="badge bg-success">LB enabled</span><span class="badge bg-${settings?.scaleOutEnabled ? 'success' : 'warning text-dark'}">Auto-scaling ${settings?.scaleOutEnabled ? 'ON' : 'OFF'}</span></div>`;
    panel.innerHTML = settings?.enabled ? `<div class="d-flex justify-content-between align-items-start gap-2"><div id="autoscalingCardStatusLabels">${labels}</div><div class="d-flex gap-1 flex-shrink-0"><button type="button" class="btn btn-success btn-sm" onclick="withModalWaitCursor(showAutoscalingSettings)" title="Edit auto-scaling configuration" aria-label="Edit auto-scaling configuration"><i class="bi bi-pencil" aria-hidden="true"></i></button><button type="button" class="btn btn-danger btn-sm" onclick="deleteAutoscalingConfiguration()" ${!configurationResources[getConfiguration().projectName]?.autoscaling ? 'disabled' : ''} title="Delete saved auto-scaling configuration" aria-label="Delete auto-scaling configuration"><i class="bi bi-trash" aria-hidden="true"></i></button></div></div>` : configurationResources[getConfiguration().projectName]?.removeAutoscaling
        ? '<p class="text-muted mb-0">Configuration removed. Apply with master Edit → Save.</p>'
        : '<p class="text-muted mb-0">Not configured</p>';
    renderDeploymentBalancers();
}
async function deleteAutoscalingConfiguration() {
    const name = getConfiguration().projectName;
    const previous = configurationResources[name];
    if (!previous?.autoscaling) return;
    if (!confirm('Remove saved LB/auto-scaling settings? Running deployments stay unchanged. Master Edit → Save returns to standalone and removes replicas and controller. LB/NLB is retained; delete it manually in OCI.')) return;
    configurationResources[name] = { ...previous };
    delete configurationResources[name].autoscaling;
    configurationResources[name].removeAutoscaling = true;
    try {
        await persistSharedConfiguration();
    } catch (error) {
        configurationResources[name] = previous;
        showNotification(`Could not delete auto-scaling configuration: ${error.message}`, 'error');
        return;
    }
    renderAutoscalingCard();
    renderCreateAutoscalingSummary();
    showNotification('Settings removed. Apply with master Edit → Save.', 'success');
}
function renderEditAutoscalingSummary() {
    const enablement = !currentEditingInstance?.freeformTags?.ciComposeGroup && Boolean(configurationResources[getConfiguration().projectName]?.autoscaling?.enabled);
    const saveButton = document.getElementById('detailsSaveBtn');
    if (saveButton) saveButton.innerHTML = enablement ? '<i class="bi bi-arrow-right"></i> Next' : 'Save';
    const panel = document.getElementById('editAutoscalingSummary');
    if (!panel) return;
    if (currentEditingInstance?.freeformTags?.ciComposeGroup && ['master', 'retired'].includes(currentEditingInstance.freeformTags.ciComposeRole)) {
        if (configurationResources[getConfiguration().projectName]?.removeAutoscaling) {
            panel.hidden = false;
            panel.textContent = 'Save creates a standalone replacement, then deletes the old master and all replicas. LB/NLB is retained; delete it manually in OCI. External storage stays; ephemeral data will be lost.';
            return;
        }
        panel.hidden = false;
        panel.textContent = 'Save rolls out saved scaling settings one member at a time, waiting for healthy backends. LB and readiness settings stay unchanged; excess replicas are removed. Single-instance groups have downtime. IPs may change and ephemeral data will be lost.';
        return;
    }
    const settings = configurationResources[getConfiguration().projectName]?.autoscaling;
    panel.hidden = !settings?.enabled;
    panel.textContent = settings?.enabled ? `Choose Next > to review the automatically added controller and new ${settings.loadBalancer.type.toUpperCase()} on port ${settings.loadBalancer.backendPort}. IPs may change and ephemeral data will be lost.` : '';
}
async function reviewEditedAutoscaling(payload) {
    const input = configurationResources[getConfiguration().projectName]?.autoscaling;
    if (!input?.enabled) return null;
    if (!configurationState.id) throw new Error('Save a shared configuration before enabling autoscaling');
    const assigned = payload.containers.some(container => Number(ContainerPortTags.port(payload.freeformTags, container.displayName)) === Number(input.loadBalancer.backendPort));
    if (!assigned) throw new Error('The selected backend port must be assigned to a container in this deployment');
    const response = await fetch(buildOCIUrl('/api/autoscaling/validate', { configId: configurationState.id }), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoscaling: input })
    });
    const data = await response.json();
    if (!response.ok || !data.settings?.enabled) throw new Error(data.error || 'Invalid autoscaling settings');
    return data.settings;
}
function renderAutoscalingEnablementSummary(payload, settings) {
    const value = input => escapeHtml(String(input ?? 'N/A'));
    const lb = settings.loadBalancer;
    const rows = payload.containers.map(container => `<tr><td><strong>${value(container.displayName)}</strong></td><td><code>${value(container.imageUrl)}</code></td><td>${value(ContainerPortTags.port(payload.freeformTags, container.displayName) || '-')}</td><td>${value(container.resourceConfig?.memoryLimitInGBs ?? payload.shapeConfig?.memoryInGBs)}</td><td>${value(container.resourceConfig?.vcpusLimit ?? payload.shapeConfig?.ocpus)}</td></tr>`).join('');
    return `<h5 class="border-bottom pb-2">Basic Information</h5><dl class="row">
        <dt class="col-sm-4">Name:</dt><dd class="col-sm-8">${value(payload.displayName)}</dd>
        <dt class="col-sm-4">Shape:</dt><dd class="col-sm-8">${value(payload.shape)}</dd>
        <dt class="col-sm-4">Memory / OCPUs:</dt><dd class="col-sm-8">${value(payload.shapeConfig?.memoryInGBs)} GB / ${value(payload.shapeConfig?.ocpus)}</dd>
        <dt class="col-sm-4">Compartment:</dt><dd class="col-sm-8 text-break">${value(payload.compartmentId)}</dd>
        <dt class="col-sm-4">Subnet:</dt><dd class="col-sm-8 text-break">${value(payload.subnetId)}</dd></dl>
        <h5 class="border-bottom pb-2">Containers</h5><div class="table-responsive"><table class="table table-sm"><thead><tr><th>Name</th><th>Image</th><th>Port</th><th>Memory (GB)</th><th>VCPUs</th></tr></thead><tbody>${rows}${renderAutoscalingContainerRow(settings)}</tbody></table></div>
        ${payload.volumes?.length ? `<h5 class="border-bottom pb-2">Volumes</h5><ul>${payload.volumes.map(volume => `<li>${value(volume.name)} · ${value(volume.volumeType)}</li>`).join('')}</ul>` : ''}
        <h5 class="border-bottom pb-2">LB and Auto Scaling</h5><p>${value(lb.type.toUpperCase())} · ${value(lb.create?.displayName)} · ${lb.create?.isPrivate ? 'Private' : 'Public'}<br>
        Listener: ${value(lb.protocol)} port ${value(lb.create?.listenerPort)} · Backend port: ${value(lb.backendPort)}<br>
        Readiness: ${value(settings.health?.path)} on port ${value(settings.health?.port)}<br>
        Minimum ${value(settings.minReplicas)}, maximum ${value(settings.maxReplicas)} instances, including master · Automatic scale-out ${settings.scaleOutEnabled ? 'ON' : 'OFF'}</p>
        <p class="small text-muted">Controller permissions come from the shared dynamic group policies in Policies Setup. Network configuration and required port access remain your responsibility.</p>
        <div class="alert alert-warning mb-0">Saving creates a replacement with the same name, then deletes the original instance. The controller will create the LB/NLB. IP addresses may change and ephemeral data will be lost.</div>`;
}
function confirmAutoscalingEnablement(payload, settings) {
    if (document.getElementById('autoscalingEnablementSummary')) return Promise.resolve(false);
    const parent = document.getElementById('containerInstanceModal');
    const dialog = document.createElement('dialog');
    dialog.id = 'autoscalingEnablementSummary';
    dialog.className = 'autoscaling-actions-dialog autoscaling-enable-summary';
    dialog.setAttribute('aria-labelledby', 'autoscalingEnablementTitle');
    dialog.innerHTML = `<div class="modal-header"><h5 id="autoscalingEnablementTitle" class="modal-title">Container Instance Summary</h5><button type="button" class="btn-close btn-close-white" data-back aria-label="Back to edit"></button></div><div class="modal-body">${renderAutoscalingEnablementSummary(payload, settings)}</div><div class="modal-footer"><button type="button" class="btn btn-secondary" data-back>Back</button><button type="button" class="btn btn-primary" data-save>Save</button></div>`;
    return new Promise(resolve => {
        let approved = false;
        const close = () => dialog.close();
        dialog.querySelectorAll('[data-back]').forEach(button => button.onclick = close);
        dialog.querySelector('[data-save]').onclick = () => { approved = true; close(); };
        dialog.addEventListener('close', () => { parent.removeEventListener('hidden.bs.modal', close); dialog.remove(); resolve(approved); }, { once: true });
        parent.addEventListener('hidden.bs.modal', close);
        parent.appendChild(dialog); dialog.showModal();
    });
}
function renderCreateAutoscalingSummary() {
    const panel = document.getElementById('createAutoscalingSummary');
    if (!panel) return;
    const settings = configurationResources[getConfiguration().projectName]?.autoscaling;
    panel.hidden = !settings?.enabled;
    panel.textContent = settings?.enabled ? `${settings.scaleOutEnabled ? 'Automatic scale-out' : 'Load balancing only'}: ${settings.loadBalancer.type.toUpperCase()}, backend port ${settings.loadBalancer.backendPort}. The controller is added to this master automatically.` : '';
}
async function showAutoscalingSettings() {
    if (!configurationState.id) return showNotification('Save a shared configuration first.', 'warning');
    let recovered;
    if (!configurationResources[getConfiguration().projectName]?.autoscaling && recoveredAutoscaling.masterId && recoveredAutoscaling.scope === autoscalingCardLinkScope()) {
        try {
            const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${encodeURIComponent(recoveredAutoscaling.masterId)}/autoscaling/configuration`, { configId: configurationState.id }));
            const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not restore deployment configuration');
            recovered = data.settings;
        } catch (error) { showNotification(error.message, 'error'); return; }
    }
    document.getElementById('autoscalingSettingsForm').reset();
    resetAutoscalingForm(recovered);
    if (recovered) for (const [id, port] of [['asBackendPort', recovered.loadBalancer.backendPort], ['asHealthPort', recovered.health.port]]) {
        const select = document.getElementById(id);
        if (![...select.options].some(option => Number(option.value) === port)) select.add(new Option(`Deployment port (${port})`, String(port)));
        select.value = String(port);
    }
    new bootstrap.Modal(document.getElementById('autoscalingSettingsModal')).show();
}
async function saveAutoscalingSettings() {
    const form = document.getElementById('autoscalingSettingsForm');
    if (!form.reportValidity()) return;
    try {
        const response = await fetch(buildOCIUrl('/api/autoscaling/validate', { configId: configurationState.id }), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoscaling: readAutoscalingForm() })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Invalid load balancing configuration');
        const name = getConfiguration().projectName;
        const previous = configurationResources[name];
        configurationResources[name] = { ...previous };
        if (data.settings) { configurationResources[name].autoscaling = data.settings; delete configurationResources[name].removeAutoscaling; }
        else { delete configurationResources[name].autoscaling; configurationResources[name].removeAutoscaling = true; }
        try { await persistSharedConfiguration(); }
        catch (error) { configurationResources[name] = previous; throw error; }
        bootstrap.Modal.getInstance(document.getElementById('autoscalingSettingsModal')).hide();
        renderAutoscalingCard(); renderCreateAutoscalingSummary();
        showNotification('Settings saved. Apply with master Edit → Save.', 'success');
    } catch (error) { showNotification(error.message, 'error'); }
}

// Operation progress belongs to the server job, not to the lifetime of the LB modal.
const rollingMonitors = new Map();
const rollingJobViews = new Map();
let rollingNoticeChecked = { scope: null, at: 0 };
function rememberRollingJob(job, configId, scope = autoscalingCardLinkScope()) {
    if (!job || configId !== configurationState.id || scope !== autoscalingCardLinkScope()) return false;
    const key = `${configId}:${job.id}`;
    if (rollingJobViews.get(key)?.job.status === 'archived' && job.status !== 'archived') return false;
    rollingJobViews.set(key, { job, configId, scope });
    return true;
}
function currentRollingJobs() {
    const scope = autoscalingCardLinkScope();
    return [...rollingJobViews.values()].filter(view => view.configId === configurationState.id && view.scope === scope).map(view => view.job)
        .sort((a,b) => Number(rollingJobFinished(a)) - Number(rollingJobFinished(b)) || b.createdAt - a.createdAt);
}
function jobForBalancer(instanceId, groupId) {
    return currentRollingJobs().find(job => !rollingJobFinished(job) && (groupId && job.groupId === groupId || job.sourceMasterId === instanceId || job.replacementId === instanceId));
}
function renderRollingProgress(job, configId = configurationState.id, scope = autoscalingCardLinkScope()) {
    if (!rememberRollingJob(job, configId, scope)) return;
    const context = loadBalancerModalContext;
    if (!context || context.configId !== configId || context.scope !== scope || scope !== autoscalingCardLinkScope()) return;
    if (job.status === 'archived') {
        if (context.job?.id === job.id) closeLoadBalancerDetails();
        return;
    }
    if (!context.job && rollingJobFinished(job)) return;
    if (context.job?.id !== job.id) {
        const related = context.groupId && context.groupId === job.groupId || job.sourceMasterId === context.instanceId || job.replacementId === context.instanceId;
        if (!related || context.job && (!rollingJobFinished(context.job) || job.createdAt < context.job.createdAt)) return;
    }
    if (job.status === 'cancelled') {
        context.job = null;
        const panel = document.getElementById('loadBalancerOperationProgress');
        if (panel) panel.hidden = true;
        void refreshLoadBalancerDetails(context);
        return;
    }
    context.job = job;
    const previousId = context.instanceId;
    if (job.kind === 'rolling' || !job.kind) context.instanceId = job.replacementId || job.sourceMasterId;
    if (job.settings) context.settings = job.settings;
    if (job.status === 'complete' && ['delete','detach'].includes(job.kind)) {
        renderLoadBalancerDetails({ ...context.data, members: [], ready: 0, stale: false }, context);
    }
    const panel = document.getElementById('loadBalancerOperationProgress');
    if (!panel) return;
    panel.hidden = false;
    panel.querySelector('[data-operation-title]').textContent = job.restartMode === 'rolling' ? 'Rolling restart' : ({ delete: 'Delete deployment group', scaleDown: 'Scale down to minimum', detach: 'Remove auto-scaling group', stop: 'Stop deployment group', restart: 'Restart deployment group' })[job.kind] || 'Rolling update';
    panel.querySelector('[data-phase]').textContent = job.message;
    panel.querySelector('[data-count]').textContent = `${job.completed} / ${job.total} steps complete`;
    const progress = panel.querySelector('progress'); progress.max = job.total; progress.value = job.completed;
    panel.querySelector('[data-error]').textContent = job.error || '';
    const resume = panel.querySelector('[data-resume]'); resume.hidden = job.status !== 'failed';
    resume.onclick = async event => {
        if (loadBalancerModalContext !== context || context.scope !== autoscalingCardLinkScope()) return;
        event.target.disabled = true;
        try {
            const response = await fetch(buildOCIUrl(`/api/autoscaling/rolling-updates/${encodeURIComponent(job.id)}/resume`, { configId }), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            const result = await response.json(); if (!response.ok) throw new Error(result.error);
            renderRollingProgress(result.job, configId, scope); renderRollingNotice(result.job, configId, scope); monitorRollingUpdate(job.id, configId, scope);
        } catch (error) { if (loadBalancerModalContext === context) panel.querySelector('[data-error]').textContent = error.message; }
        finally { event.target.disabled = false; }
    };
    const cancel = panel.querySelector('[data-cancel-update]');
    cancel.hidden = !job.canCancel;
    cancel.onclick = async event => {
        if (loadBalancerModalContext !== context || context.scope !== autoscalingCardLinkScope()) return;
        if (!confirm(job.restartMode === 'rolling' ? 'Cancel rolling restart? No members were restarted. Scaling may resume.' : 'Cancel update? No resources changed. Review settings, then use master Edit → Save.')) return;
        event.target.disabled = true;
        try {
            const response = await fetch(buildOCIUrl(`/api/autoscaling/rolling-updates/${encodeURIComponent(job.id)}/cancel`, { configId }), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            const result = await response.json(); if (!response.ok) throw new Error(result.error);
            renderRollingProgress(result.job, configId, scope); renderRollingNotice(result.job, configId, scope);
            showNotification(result.job.message, 'success');
        } catch (error) { if (loadBalancerModalContext === context) panel.querySelector('[data-error]').textContent = error.message; }
        finally { event.target.disabled = false; }
    };
    const archive = panel.querySelector('[data-archive-update]');
    archive.hidden = job.status !== 'failed' || (job.kind !== 'rolling' && Boolean(job.kind));
    archive.onclick = async event => {
        if (loadBalancerModalContext !== context || context.scope !== autoscalingCardLinkScope()) return;
        const button = event.currentTarget;
        button.disabled = true;
        try {
            const response = await fetch(buildOCIUrl(`/api/autoscaling/rolling-updates/${encodeURIComponent(job.id)}/archive`, { configId }), { method: 'POST' });
            const result = await response.json(); if (!response.ok) throw new Error(result.error);
            renderRollingProgress(result.job, configId, scope); renderRollingNotice(result.job, configId, scope);
            if (scope === autoscalingCardLinkScope()) showNotification('Failed update archived.', 'success');
        } catch (error) { if (loadBalancerModalContext === context) panel.querySelector('[data-error]').textContent = error.message; }
        finally { button.disabled = false; }
    };
    panel.querySelector('[data-events]').replaceChildren(...(job.events || []).map(event => {
        const item = document.createElement('li'); item.textContent = `${new Date(event.at).toLocaleTimeString()} · ${event.message}`; return item;
    }));
    if (previousId !== context.instanceId || job.status === 'complete' && !['delete','detach'].includes(job.kind) && context.lastJobStatus !== 'complete') void refreshLoadBalancerDetails(context);
    context.lastJobStatus = job.status;
}
function renderBalancerOperationBadge(job) {
    if (!job || rollingJobFinished(job)) return '';
    const removing = ['delete', 'detach'].includes(job.kind);
    const label = ['stop', 'restart'].includes(job.kind) ? (job.status === 'failed' ? `${job.kind === 'stop' ? 'Stop' : 'Restart'} failed` : job.kind === 'stop' ? 'Stopping group' : 'Restarting group') : job.status === 'failed' ? (removing ? 'Removal stopped' : 'Update stopped')
        : removing ? 'Removing group'
        : ({ preflight: 'Checking', bootstrap: 'Preparing', draining: 'Draining', master: 'Replacing', creating: 'Creating', deleting: 'Deleting', health: 'Health check', finishing: 'Verifying' })[job.phase] || 'Updating';
    return `<span class="badge bg-${job.status === 'failed' ? 'warning text-dark' : 'info'}" title="Open update progress">${label}</span>`;
}
function renderRollingNotice(job, configId, scope = autoscalingCardLinkScope()) {
    if (configurationState.id !== configId || scope !== autoscalingCardLinkScope()) return;
    rememberRollingJob(job, configId, scope);
    if (job?.status === 'archived' && deploymentBalancers.scope === scope) {
        for (const [id, entry] of deploymentBalancers.entries) {
            if (entry.groupId === job.groupId || id === job.sourceMasterId || id === job.replacementId) deploymentBalancers.entries.delete(id);
        }
    }
    renderDeploymentBalancers();
}
// Starting an operation updates status in the background; only a row click opens the LB modal.
function trackRollingUpdate(jobId, configId, job = null) {
    if (configurationState.id !== configId) return;
    const scope = autoscalingCardLinkScope();
    if (job) renderRollingNotice(job, configId, scope);
    monitorRollingUpdate(jobId, configId, scope);
}
function monitorRollingUpdate(jobId, configId, scope = autoscalingCardLinkScope()) {
    const key = `${configId}:${jobId}:${scope}`;
    if (rollingMonitors.has(key)) return;
    rollingMonitors.set(key, true);
    const tick = async () => {
        if (configurationState.id !== configId || scope !== autoscalingCardLinkScope()) { rollingMonitors.delete(key); return; }
        let again = true;
        try {
            const response = await fetch(buildOCIUrl(`/api/autoscaling/rolling-updates/${encodeURIComponent(jobId)}`, { configId }));
            const data = await response.json(); if (!response.ok) throw new Error(data.error);
            renderRollingProgress(data.job, configId, scope); renderRollingNotice(data.job, configId, scope);
            if (configurationState.id === configId && scope === autoscalingCardLinkScope()) await loadContainerInstances();
            again = data.job.status === 'running';
        } catch (_) {
            if (loadBalancerModalContext?.job?.id === jobId && loadBalancerModalContext.scope === scope) document.getElementById('loadBalancerOperationProgress')?.querySelector('[data-error]')?.replaceChildren('Progress connection lost. Retrying; the server job continues.');
        }
        if (again) setTimeout(tick, 3000); else rollingMonitors.delete(key);
    };
    void tick();
}
async function refreshRollingUpdateNotice() {
    const configId = configurationState.id; if (!configId) return;
    const scope = autoscalingCardLinkScope();
    if (rollingNoticeChecked.scope === scope && Date.now() - rollingNoticeChecked.at < 15000) return;
    rollingNoticeChecked = { scope, at: Date.now() };
    try {
        const response = await fetch(buildOCIUrl('/api/autoscaling/rolling-updates', { configId }));
        const data = await response.json(); if (!response.ok || scope !== autoscalingCardLinkScope()) return;
        for (const [key, view] of rollingJobViews) if (view.scope === scope && !data.jobs.some(job => job.id === view.job.id)) rollingJobViews.delete(key);
        data.jobs.forEach(job => rememberRollingJob(job, configId, scope));
        const job = data.jobs.find(item => !rollingJobFinished(item));
        renderRollingNotice(job, configId, scope);
        const context = loadBalancerModalContext;
        const associated = context && jobForBalancer(context.instanceId, context.groupId);
        if (associated) renderRollingProgress(associated, configId, scope);
        if (job?.status === 'running') monitorRollingUpdate(job.id, configId, scope);
    } catch (_) { /* Deployment listing remains usable without job status. */ }
}
async function showRollingUpdateProgress(jobId, configId) {
    const sequence = ++loadBalancerOpenSequence;
    const scope = autoscalingCardLinkScope();
    if (configId !== configurationState.id) return;
    try {
        const response = await fetch(buildOCIUrl(`/api/autoscaling/rolling-updates/${encodeURIComponent(jobId)}`, { configId }));
        const result = await response.json(); if (!response.ok) throw new Error(result.error);
        if (sequence !== loadBalancerOpenSequence || scope !== autoscalingCardLinkScope() || configId !== configurationState.id) return;
        if (!rememberRollingJob(result.job, configId, scope) || result.job.status === 'archived') return;
        const parent = document.getElementById('containerInstanceModal'), modal = parent && bootstrap.Modal.getInstance(parent);
        if (modal && parent.classList.contains('show')) await new Promise(resolve => { parent.addEventListener('hidden.bs.modal', resolve, { once: true }); modal.hide(); });
        if (sequence !== loadBalancerOpenSequence || scope !== autoscalingCardLinkScope()) return;
        const job = result.job;
        const instanceId = (job.kind === 'rolling' || !job.kind) && job.replacementId || job.sourceMasterId;
        await showLoadBalancerDetails(instanceId, { job });
        monitorRollingUpdate(jobId, configId, scope);
    } catch (error) { if (scope === autoscalingCardLinkScope()) showNotification(error.message, 'error'); }
}
