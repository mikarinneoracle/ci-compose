let apiGatewayEditor = null;
let apiGatewayStatusSequence = 0;
function apiGatewayScope() { return JSON.stringify({ id: configurationState.id, config: getConfiguration() }); }
function apiGatewaySettings() { return configurationResources[getConfiguration().projectName]?.apiGateway; }
async function apiGatewayRequest(path = '', body, configId = configurationState.id) {
    const response = await fetch(buildOCIUrl(`/api/api-gateway${path}`, { configId }), body === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'API Gateway request failed');
    return data;
}
function renderApiGatewayCard() {
    const panel = document.getElementById('apiGatewayCardContent');
    if (!panel) return;
    const settings = apiGatewaySettings();
    document.getElementById('apiGatewayEditButton').textContent = settings ? 'Edit' : '+ Add';
    panel.innerHTML = settings ? `<strong>${escapeHtml(settings.displayName)}</strong><p class="small mb-2">${escapeHtml(settings.endpointType)} · ${settings.routes.length} routes · ${escapeHtml(settings.pathPrefix)}</p><p class="small text-muted">Applied automatically with CI Create or Edit → Save. Stop suspends routes; Delete removes the owned gateway.</p><div id="agStatus" class="small mb-2"></div><button class="btn btn-outline-secondary btn-sm" onclick="refreshApiGatewayStatus()" aria-label="Refresh API Gateway"><i class="bi bi-arrow-clockwise"></i></button> <button class="btn btn-outline-danger btn-sm" onclick="removeApiGatewaySettings()">Remove settings</button>` : '<p class="text-muted mb-0">Not configured. Save settings to include API Gateway with CI Create or Edit → Save.</p>';
    renderCreateApiGatewaySummary();
    if (settings && configurationState.id) void refreshApiGatewayStatus();
}
async function refreshApiGatewayStatus() {
    const scope = apiGatewayScope(), sequence = ++apiGatewayStatusSequence;
    try {
        const data = await apiGatewayRequest();
        if (scope !== apiGatewayScope() || sequence !== apiGatewayStatusSequence) return;
        const panel = document.getElementById('agStatus'); if (!panel) return;
        panel.replaceChildren();
        for (const deployment of data.deployments || []) {
            const row = document.createElement('p'); row.className = 'mb-2';
            row.textContent = `${deployment.name}: ${deployment.message || deployment.status}${deployment.error ? ` — ${deployment.error}` : ''}`;
            if (deployment.endpoint) { try { const url = new URL(deployment.endpoint); if (url.protocol === 'https:') { const link = document.createElement('a'); link.href = url.href; link.textContent = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; row.appendChild(document.createElement('br')); row.appendChild(link); } } catch (_) {} }
            panel.appendChild(row);
        }
        if (!(data.deployments || []).length) panel.textContent = 'No deployed gateway yet. Apply with CI Create or Edit → Save.';
    } catch (error) {
        if (scope === apiGatewayScope() && sequence === apiGatewayStatusSequence && document.getElementById('agStatus')) document.getElementById('agStatus').textContent = error.message;
    }
}
async function showApiGatewaySettings() {
    if (!configurationState.id) return showNotification('Save a shared configuration first.', 'warning');
    const scope = apiGatewayScope();
    try {
        const options = await apiGatewayRequest('/options');
        if (scope !== apiGatewayScope()) return;
        apiGatewayEditor = { scope, configId: configurationState.id, backends: [...(options.deploymentPorts || []).map(p => ({ instanceId: 'CURRENT_DEPLOYMENT', port: Number(p.port), displayName: 'This deployment', containerName: '' })), ...options.backends] };
        const saved = apiGatewaySettings();
        document.getElementById('apiGatewayForm').reset();
        document.getElementById('agName').value = saved?.displayName || `${getConfiguration().projectName} API`;
        document.getElementById('agVisibility').value = saved?.endpointType || 'PUBLIC';
        document.getElementById('agPrefix').value = saved?.pathPrefix || '/';
        const subnet = document.getElementById('agSubnet');
        subnet.replaceChildren(new Option('Select subnet…', ''));
        options.subnets.forEach(s => subnet.add(new Option(`${s.displayName || s.id} (${s.prohibitPublicIpOnVnic ? 'private' : 'public'})`, s.id)));
        subnet.value = saved?.subnetId || getConfiguration().subnetId || '';
        document.getElementById('agRoutes').replaceChildren();
        (saved?.routes || [{ path: '/{path*}', methods: ['GET','POST','OPTIONS'] }]).forEach(addApiGatewayRoute);
        document.getElementById('agJson').value = JSON.stringify({ routes: saved?.routes || [{ path: '/{path*}', methods: ['GET','POST','OPTIONS'], backend: { type: 'HTTP_BACKEND', instanceId: 'CURRENT_DEPLOYMENT', port: 8080, readTimeoutInSeconds: 30 } }] }, null, 2);
        document.getElementById('agPreview').hidden = true;
        bootstrap.Modal.getOrCreateInstance(document.getElementById('apiGatewayModal')).show();
    } catch (error) { showNotification(error.message, 'error'); }
}
function addApiGatewayRoute(route = {}) {
    if (!apiGatewayEditor) return;
    const row = document.createElement('div'); row.className = 'border rounded p-3 mb-3 ag-route';
    row.innerHTML = `<div class="row g-2"><div class="col-md-4"><label class="form-label">Route path<input class="form-control" data-path required placeholder="/{path*}"></label></div><div class="col-md-4"><label class="form-label">Methods (comma separated)<input class="form-control" data-methods required placeholder="GET, POST, OPTIONS"></label></div><div class="col-md-3"><label class="form-label">Read timeout (s)<input class="form-control" data-timeout type="number" min="0" max="300" step="any" required></label></div><div class="col-md-1"><button type="button" class="btn btn-outline-danger btn-sm" data-remove aria-label="Remove route">×</button></div><div class="col-12"><label class="form-label w-100">Backend container / configured port<select data-backend class="form-select" required></select></label></div></div>`;
    row.querySelector('[data-path]').value = route.path || '/{path*}';
    row.querySelector('[data-methods]').value = (route.methods || ['GET','POST','OPTIONS']).join(', ');
    row.querySelector('[data-timeout]').value = route.backend?.readTimeoutInSeconds ?? 30;
    const select = row.querySelector('[data-backend]'); select.add(new Option(apiGatewayEditor.backends.length ? 'Select backend…' : 'No active containers with configured ports', ''));
    apiGatewayEditor.backends.forEach((b, index) => {
        const option = new Option(`${b.displayName} / ${b.containerName || 'configured port'}:${b.port}`, String(index));
        option.selected = b.instanceId === route.backend?.instanceId && (b.containerName ? b.containerName === route.backend?.containerName : b.port === route.backend?.port);
        select.add(option);
    });
    row.querySelector('[data-remove]').addEventListener('click', () => row.remove());
    document.getElementById('agRoutes').appendChild(row);
}
function readApiGatewayForm() {
    if (apiGatewayEditor?.scope !== apiGatewayScope()) throw new Error('Configuration changed. Reopen the editor.');
    if (!document.getElementById('apiGatewayForm').reportValidity()) return null;
    return { displayName: document.getElementById('agName').value, subnetId: document.getElementById('agSubnet').value,
        endpointType: document.getElementById('agVisibility').value, pathPrefix: document.getElementById('agPrefix').value,
        routes: [...document.querySelectorAll('#agRoutes .ag-route')].map(row => {
            const backend = apiGatewayEditor.backends[Number(row.querySelector('[data-backend]').value)];
            return { path: row.querySelector('[data-path]').value, methods: row.querySelector('[data-methods]').value.split(',').map(s => s.trim().toUpperCase()),
                backend: { type: 'HTTP_BACKEND', instanceId: backend.instanceId, ...(backend.containerName ? { containerName: backend.containerName } : {}), port: backend.port, readTimeoutInSeconds: Number(row.querySelector('[data-timeout]').value) } };
        }) };
}
function importApiGatewayRoutes() {
    try {
        const input = JSON.parse(document.getElementById('agJson').value);
        if (!Array.isArray(input.routes) || !input.routes.length || input.routes.length > 50 || input.routes.some(r => !r || typeof r.path !== 'string' || !Array.isArray(r.methods) || r.methods.some(m => typeof m !== 'string') || r.backend?.type !== 'HTTP_BACKEND')) throw new Error('Expected 1–50 routes with path, methods and HTTP_BACKEND backend');
        document.getElementById('agRoutes').replaceChildren(); input.routes.forEach(addApiGatewayRoute);
        document.getElementById('agPreview').hidden = true;
    } catch (error) { showNotification(error.message, 'error'); }
}
async function previewApiGateway() {
    try {
        const settings = readApiGatewayForm(); if (!settings) return;
        const scope = apiGatewayScope(), data = await apiGatewayRequest('/preview', { settings });
        if (scope !== apiGatewayScope()) return;
        const panel = document.getElementById('agPreview'); panel.textContent = JSON.stringify(data.specification, null, 2); panel.hidden = false;
    } catch (error) { showNotification(error.message, 'error'); }
}
async function saveApiGatewaySettings() {
    const button = document.getElementById('agSave'); button.disabled = true;
    try {
        const settings = readApiGatewayForm(); if (!settings) return;
        const scope = apiGatewayScope(); await apiGatewayRequest('/preview', { settings });
        if (scope !== apiGatewayScope()) throw new Error('Configuration changed. Reopen the editor.');
        const name = getConfiguration().projectName, previous = configurationResources[name];
        configurationResources[name] = { ...previous, apiGateway: settings }; delete configurationResources[name].removeApiGateway;
        try { await persistSharedConfiguration(); } catch (error) { configurationResources[name] = previous; throw error; }
        bootstrap.Modal.getInstance(document.getElementById('apiGatewayModal')).hide();
        renderApiGatewayCard(); showNotification('API Gateway settings saved. Applied with CI Create or Edit → Save, like load balancing.', 'success');
    } catch (error) { showNotification(error.message, 'error'); }
    finally { button.disabled = false; }
}
function renderCreateApiGatewaySummary() {
    const panel = document.getElementById('createApiGatewaySummary');
    if (!panel) return;
    const settings = apiGatewaySettings(); panel.hidden = !settings;
    panel.textContent = settings ? `API Gateway: ${settings.endpointType}, prefix ${settings.pathPrefix}, ${settings.routes.length} HTTP routes. Created/updated automatically with this deployment using its configured backend ports. Stop returns 503; Delete removes the owned gateway.` : '';
}
async function removeApiGatewaySettings() {
    try {
        const name = getConfiguration().projectName, previous = configurationResources[name];
        configurationResources[name] = { ...previous }; delete configurationResources[name].apiGateway; configurationResources[name].removeApiGateway = true;
        try { await persistSharedConfiguration(); } catch (error) { configurationResources[name] = previous; throw error; }
        renderApiGatewayCard(); showNotification('Settings removed. CI Edit → Save removes the deployed gateway.', 'info');
    } catch (error) { showNotification(error.message, 'error'); }
}
async function waitForApiGatewayOperation(id, configId) {
    for (let attempt = 0; attempt < 300; attempt++) {
        if (configurationState.id !== configId) throw new Error('Configuration changed. Original CI retained; inspect gateway progress before retrying.');
        const data = await apiGatewayRequest('', undefined, configId);
        const operation = data.deployments?.find(d => d.id === id);
        if (!operation) throw new Error('Gateway operation not found; original CI retained.');
        if (operation.status === 'failed') throw new Error(`Gateway operation failed: ${operation.error}. Original CI retained.`);
        if (operation.status === 'complete') return;
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
    throw new Error('Gateway deployment is still pending. Original CI retained; check gateway status before retrying.');
}
