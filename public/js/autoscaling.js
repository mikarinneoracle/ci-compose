// Master-only autoscaling controls. No OCI credentials or application secrets are stored here.
let reviewedAutoscaling = null;
function asValue(id) { return document.getElementById(id).value.trim(); }
function toggleAutoscalingForm() {
    const enabled = document.getElementById('asEnabled').checked;
    const fields = document.getElementById('autoscalingFields');
    fields.disabled = !enabled; fields.hidden = !enabled;
    const existing = asValue('asMode') === 'existing';
    document.getElementById('asExisting').hidden = !existing;
    document.getElementById('asLbId').disabled = !existing;
    document.getElementById('asNew').hidden = existing;
    document.querySelectorAll('#asNew input, #asNew select').forEach(input => { input.disabled = existing; });
    const nlb = asValue('asType') === 'nlb';
    const protocol = document.getElementById('asProtocol');
    Array.from(protocol.options).forEach(option => { option.disabled = nlb ? option.value === 'HTTP' : option.value === 'UDP'; });
    if (protocol.selectedOptions[0]?.disabled) protocol.value = nlb ? 'TCP' : 'HTTP';
    document.getElementById('asMinBandwidth').disabled = existing || nlb;
    document.getElementById('asMaxBandwidth').disabled = existing || nlb;
    const source = document.getElementById('asSource');
    source.querySelector('[value="lbMetrics"]').disabled = nlb || protocol.value !== 'HTTP';
    if ((nlb || protocol.value !== 'HTTP') && source.value === 'lbMetrics') source.value = 'httpProbe';
    document.getElementById('asProbePath').disabled = source.value !== 'httpProbe';
    document.getElementById('asMinRequests').disabled = source.value !== 'lbMetrics';
    const scale = document.getElementById('asScaleOut').checked;
    ['asSource', 'asThreshold', 'asWindows', 'asMin', 'asMax', 'asCooldown'].forEach(id => { document.getElementById(id).disabled = !scale; });
    document.getElementById('asProbePath').disabled = !scale || source.value !== 'httpProbe';
    document.getElementById('asMinRequests').disabled = !scale || source.value !== 'lbMetrics';
}
function updateAutoscalingContainerOptions() {
    const list = document.getElementById('asContainerNames');
    if (!list) return;
    list.replaceChildren();
    containersData.forEach(container => {
        if (container.portIndex === undefined || container.portIndex === null || container.portIndex === '' || !portsData[container.portIndex]) return;
        list.appendChild(new Option(container.displayName, container.displayName));
    });
}
function updateAutoscalingPort() {
    const container = containersData.find(c => c.displayName === asValue('asContainer'));
    const port = container ? portsData[container.portIndex]?.port : '';
    if (port) document.getElementById('asBackendPort').value = port;
    if (!document.getElementById('asHealthPort').value) document.getElementById('asHealthPort').value = port || '';
}
function readAutoscalingForm() {
    if (!document.getElementById('asEnabled').checked) return { enabled: false };
    const number = id => Number(asValue(id));
    return {
        enabled: true, scaleOutEnabled: document.getElementById('asScaleOut').checked,
        automatePolicies: document.getElementById('asPolicies').checked, controllerImage: asValue('asImage'),
        minReplicas: number('asMin'), maxReplicas: number('asMax'), cooldownSeconds: number('asCooldown'),
        loadBalancer: {
            type: asValue('asType'), backendSetName: asValue('asBackendSet'),
            containerName: asValue('asContainer'), backendPort: number('asBackendPort'), protocol: asValue('asProtocol'),
            ...(asValue('asMode') === 'existing' ? { id: asValue('asLbId') } : {
                create: { displayName: asValue('asLbName'), subnetIds: asValue('asSubnets').split(',').map(s => s.trim()).filter(Boolean),
                    isPrivate: asValue('asPrivate') === 'true', listenerPort: number('asListenerPort'), protocol: asValue('asProtocol'),
                    minBandwidthMbps: number('asMinBandwidth'), maxBandwidthMbps: number('asMaxBandwidth') }
            })
        },
        health: { path: asValue('asHealthPath'), port: number('asHealthPort'), status: number('asHealthStatus') },
        signal: { source: asValue('asSource'), path: asValue('asProbePath'), thresholdMs: number('asThreshold'),
            consecutiveWindows: number('asWindows'), minRequests: number('asMinRequests') }
    };
}
function resetAutoscalingForm() {
    reviewedAutoscaling = null;
    const saved = configurationResources[getConfiguration().projectName]?.autoscaling;
    document.getElementById('asEnabled').checked = Boolean(saved?.enabled);
    document.getElementById('asLbName').value = `${getConfiguration().projectName || 'app'} LB`;
    if (saved) {
        const lb = saved.loadBalancer;
        const values = {
            asScaleOut: saved.scaleOutEnabled, asPolicies: saved.automatePolicies, asContainer: lb.containerName, asImage: saved.controllerImage, asType: lb.type, asMode: lb.id ? 'existing' : 'new', asLbId: lb.id || '',
            asLbName: lb.create?.displayName || '', asSubnets: lb.create?.subnetIds.join(', ') || '',
            asPrivate: String(lb.create?.isPrivate || false), asListenerPort: lb.create?.listenerPort || 80,
            asProtocol: lb.protocol, asBackendSet: lb.backendSetName, asBackendPort: lb.backendPort,
            asMinBandwidth: lb.create?.minBandwidthMbps || 10, asMaxBandwidth: lb.create?.maxBandwidthMbps || 100,
            asHealthPort: saved.health.port, asHealthPath: saved.health.path, asHealthStatus: saved.health.status,
            asSource: saved.signal.source, asProbePath: saved.signal.path, asThreshold: saved.signal.thresholdMs,
            asWindows: saved.signal.consecutiveWindows, asMinRequests: saved.signal.minRequests,
            asMin: saved.minReplicas, asMax: saved.maxReplicas, asCooldown: saved.cooldownSeconds
        };
        Object.entries(values).forEach(([id, value]) => { const input = document.getElementById(id); if (input.type === 'checkbox') input.checked = value; else input.value = value; });
    }
    toggleAutoscalingForm(); updateAutoscalingContainerOptions();
}
async function reviewAutoscaling() {
    const input = configurationResources[getConfiguration().projectName]?.autoscaling || { enabled: false };
    if (!input.enabled) { reviewedAutoscaling = null; return ''; }
    if (!configurationState.id) throw new Error('Save a shared configuration before enabling autoscaling');
    const selected = containersData.find(c => c.displayName === input.loadBalancer.containerName);
    if (!selected || Number(portsData[selected.portIndex]?.port) !== input.loadBalancer.backendPort) throw new Error('Load balancing requires the configured application container and backend port in this deployment');
    const response = await fetch(buildOCIUrl('/api/autoscaling/validate', { configId: configurationState.id }), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoscaling: input })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Invalid autoscaling settings');
    reviewedAutoscaling = data.settings;
    const s = reviewedAutoscaling;
    const target = s.loadBalancer.id || `Create ${s.loadBalancer.type.toUpperCase()}: ${s.loadBalancer.create.displayName}`;
    return `<div class="col-12 mb-4"><h5 class="border-bottom pb-2">Load balancing master</h5>
        <p>${escapeHtml(target)}<br>Backend: ${escapeHtml(s.loadBalancer.containerName)}:${s.loadBalancer.backendPort} / ${escapeHtml(s.loadBalancer.backendSetName)}<br>
        Mode: ${s.scaleOutEnabled ? 'Automatic scale-out' : 'Load balancing only'}. Replicas: ${s.minReplicas}–${s.maxReplicas}, including master.<br>
        ${s.scaleOutEnabled ? `Signal: ${escapeHtml(s.signal.source)}, mean &gt; ${s.signal.thresholdMs} ms for ${s.signal.consecutiveWindows} consecutive windows. Cooldown: ${s.cooldownSeconds}s.<br>` : ''}
        ${s.loadBalancer.create ? `Listener: ${escapeHtml(s.loadBalancer.create.protocol)} :${s.loadBalancer.create.listenerPort}, ${s.loadBalancer.create.isPrivate ? 'private' : 'public'}. Subnets: ${escapeHtml(s.loadBalancer.create.subnetIds.join(', '))}.<br>` : `Existing listener protocol: ${escapeHtml(s.loadBalancer.protocol)}.<br>`}
        Readiness: ${escapeHtml(s.health.path)} on port ${s.health.port}.<br>
        Controller: ${escapeHtml(s.controllerImage)} (master only). Restart policy: ALWAYS. Children have private IPs.</p>
        <p class="text-muted">${s.scaleOutEnabled ? 'Creating this master enables automatic replica creation within these limits.' : 'This master configures load balancing without creating replicas.'} ${s.automatePolicies ? 'A master-specific IAM dynamic group and controller policy will be created automatically.' : 'Controller IAM permissions must be configured separately.'} Master loss stops autoscaling; existing children and the load balancer remain running.</p></div>`;
}
async function loadAutoscalingStatus(instanceId) {
    const panel = document.getElementById('autoscalingStatus');
    if (!panel || panel.dataset.instance !== instanceId) return;
    try {
        const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${encodeURIComponent(instanceId)}/autoscaling`, { configId: configurationState.id }));
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not read autoscaling status');
        if (!panel.isConnected) return;
        panel.innerHTML = `<h5>Load balancing &amp; autoscaling master</h5><p>${escapeHtml(data.status)} · ${data.members.length}/${data.maxReplicas} replicas (${data.ready} healthy) · target ${data.desired}${data.paused ? ' · PAUSED' : ''}</p>
            <p class="small">LB/NLB: ${escapeHtml(data.loadBalancerId || 'Creating…')}<br>${escapeHtml((data.addresses || []).map(a => a.ipAddress).join(', '))}${data.lastLatencyMs === null ? '' : `<br>Last measured mean: ${data.lastLatencyMs} ms`}</p>
            <button type="button" class="btn btn-outline-secondary btn-sm me-2" data-action="${data.paused ? 'resume' : 'pause'}">${data.paused ? 'Resume' : 'Pause'} controller</button>
            <button type="button" class="btn btn-outline-secondary btn-sm me-2" data-policy-setup>Configure controller IAM</button><button type="button" class="btn btn-outline-primary btn-sm" data-action="scaleOut" ${!data.scaleOutEnabled || data.pending || data.members.length >= data.maxReplicas || data.paused ? 'disabled' : ''}>Add replica</button>`;
        panel.querySelector('[data-policy-setup]').addEventListener('click', () => configureControllerIam(instanceId));
        panel.querySelectorAll('[data-action]').forEach(button => {
            button.addEventListener('click', () => controlAutoscaling(instanceId, button.dataset.action));
        });
    } catch (error) { if (panel.isConnected) panel.textContent = `Autoscaling status: ${error.message}`; }
}
async function controlAutoscaling(instanceId, action) {
    if (action === 'scaleOut' && !confirm('Create one additional application replica?')) return;
    try {
        const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${encodeURIComponent(instanceId)}/autoscaling`, { configId: configurationState.id }), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action })
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Autoscaling command failed');
        await loadAutoscalingStatus(instanceId);
    } catch (error) { showNotification(error.message, 'error'); }
}

function renderAutoscalingCard() {
    const panel = document.getElementById('autoscalingCardContent');
    if (!panel) return;
    const settings = configurationResources[getConfiguration().projectName]?.autoscaling;
    panel.innerHTML = settings ? `<p class="mb-1"><strong>${settings.scaleOutEnabled ? 'Automatic scale-out' : 'Load balancing only'}</strong></p><p class="small mb-0">${escapeHtml(settings.loadBalancer.type.toUpperCase())} · ${escapeHtml(settings.loadBalancer.containerName)}:${settings.loadBalancer.backendPort}<br>${settings.minReplicas}–${settings.maxReplicas} replicas · master controller</p>` : '<p class="text-muted mb-0">Not configured</p>';
}
function renderCreateAutoscalingSummary() {
    const panel = document.getElementById('createAutoscalingSummary');
    if (!panel) return;
    const settings = configurationResources[getConfiguration().projectName]?.autoscaling;
    panel.textContent = settings ? `${settings.scaleOutEnabled ? 'Automatic scale-out' : 'Load balancing only'}: ${settings.loadBalancer.type.toUpperCase()}, backend ${settings.loadBalancer.containerName}:${settings.loadBalancer.backendPort}. The controller is added to this master automatically.` : 'Load balancing is not configured. Configure it in the Load Balancing & Autoscaling card before creating a master.';
}
function showAutoscalingSettings() {
    if (!configurationState.id) return showNotification('Save a shared configuration first.', 'warning');
    document.getElementById('autoscalingSettingsForm').reset();
    resetAutoscalingForm();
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
        if (data.settings) configurationResources[name].autoscaling = data.settings;
        else delete configurationResources[name].autoscaling;
        try { await persistSharedConfiguration(); }
        catch (error) { configurationResources[name] = previous; throw error; }
        bootstrap.Modal.getInstance(document.getElementById('autoscalingSettingsModal')).hide();
        renderAutoscalingCard(); renderCreateAutoscalingSummary();
        showNotification('Load balancing configuration saved for new master deployments.', 'success');
    } catch (error) { showNotification(error.message, 'error'); }
}

async function configureControllerIam(instanceId) {
    try {
        const path = `/api/oci/container-instances/${encodeURIComponent(instanceId)}/autoscaling/policies`;
        const url = buildOCIUrl(path, { configId: configurationState.id });
        const preview = await fetch(url); const data = await preview.json();
        if (!preview.ok) throw new Error(data.error || 'Could not preview controller IAM');
        if (!confirm(`Create this master-specific dynamic group and controller policy?\n\n${data.plan.matchingRule}\n\n${data.plan.statements.join('\n')}`)) return;
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Controller IAM setup failed');
        showNotification('Controller IAM configured. Allow time for OCI IAM propagation.', 'success');
    } catch (error) { showNotification(error.message, 'error'); }
}
