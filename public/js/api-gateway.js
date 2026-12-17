let apiGatewayEditor = null;
let apiGatewayLinkSequence = 0;
function apiGatewayScope() { return JSON.stringify({ id: configurationState.id, config: getConfiguration() }); }
function apiGatewaySettings() { return configurationResources[getConfiguration().projectName]?.apiGateway; }
function apiGatewayTemplates() { const saved = apiGatewaySettings(); return saved ? [].concat(saved) : []; }
function apiGatewayTemplateId(settings) { return settings.id || 'default'; }
function resourcesWithApiGateways(previous, templates) {
    const resources = { ...previous };
    if (templates.length) { resources.apiGateway = templates; delete resources.removeApiGateway; }
    else { delete resources.apiGateway; resources.removeApiGateway = true; }
    return resources;
}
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
    const templates = apiGatewayTemplates();
    const add = document.getElementById('apiGatewayEditButton');
    add.textContent = '+ Add';
    panel.innerHTML = templates.length ? templates.map((settings, index) => `<div class="d-flex justify-content-between align-items-start gap-2${index ? ' border-top pt-3 mt-3' : ''}"><div class="overflow-hidden"><strong>${escapeHtml(settings.displayName)}</strong><div class="small text-muted">${escapeHtml(settings.endpointType)} · ${settings.routes.length} routes · ${escapeHtml(settings.pathPrefix)}</div><div id="apiGatewayLinks_${index}" class="small text-break"></div></div><div class="d-flex gap-1 flex-shrink-0"><button type="button" class="btn btn-success btn-sm" onclick="withModalWaitCursor(showApiGatewaySettings, ${index})" title="Edit API Gateway configuration" aria-label="Edit API Gateway configuration"><i class="bi bi-pencil" aria-hidden="true"></i></button><button type="button" class="btn btn-danger btn-sm" onclick="removeApiGatewaySettings(${index})" title="Remove saved API Gateway configuration" aria-label="Remove saved API Gateway configuration"><i class="bi bi-trash" aria-hidden="true"></i></button></div></div>`).join('') : '<p class="text-muted mb-0">Not configured</p>';

    renderCreateApiGatewaySummary();
    void refreshApiGatewayLinks();
}
function apiGatewayDeploymentUrl(deployment) {
    try {
        const url = new URL(deployment.endpoint);
        if (url.protocol !== 'https:' || url.username || url.password) return null;
        // OCI's endpoint already contains the API deployment path prefix.
        const route = (deployment.routePath || '/').replace(/\/\{[A-Za-z_][A-Za-z0-9_-]*\*\}$/, '/');
        if (route.startsWith('/') && !/[{}]/.test(route)) url.pathname = url.pathname.replace(/\/$/, '') + route;
        return url.href;
    } catch (_) { return null; }
}
async function refreshApiGatewayLinks() {
    const templates = apiGatewayTemplates();
    const sequence = ++apiGatewayLinkSequence, scope = apiGatewayScope();
    if (!configurationState.id || !templates.length) return;
    try {
        const data = await apiGatewayRequest();
        if (scope !== apiGatewayScope() || sequence !== apiGatewayLinkSequence) return;
        templates.forEach((settings, index) => {
            const slot = document.getElementById(`apiGatewayLinks_${index}`); if (!slot) return;
            slot.replaceChildren();
            const deployments = (data.deployments || []).map((deployment, order) => ({ ...deployment, order }))
                .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0) || b.order - a.order);
            for (const deployment of deployments) {
                if ((deployment.templateId || 'default') !== apiGatewayTemplateId(settings) || ['retained', 'deleted'].includes(deployment.action)) continue;
                const href = apiGatewayDeploymentUrl(deployment); if (!href) continue;
                const link = document.createElement('a'); link.href = href;
                link.target = '_blank'; link.rel = 'noopener noreferrer'; link.className = 'd-block';
                link.textContent = `${deployment.name}: ${href}`;
                slot.appendChild(link);
                break;
            }
        });
    } catch (_) { /* Keep links quiet: operation errors belong in the server log. */ }
}
async function showApiGatewaySettings(index = null) {
    if (!configurationState.id) return showNotification('Save a shared configuration first.', 'warning');
    const scope = apiGatewayScope();
    try {
        const options = await apiGatewayRequest('/options');
        if (scope !== apiGatewayScope()) return;
        const saved = index === null ? null : apiGatewayTemplates()[index];
        if (index !== null && !saved) throw new Error('Gateway settings changed. Reopen the editor.');
        apiGatewayEditor = { templateId: saved ? apiGatewayTemplateId(saved) : crypto.randomUUID(), editing: Boolean(saved), scope, configId: configurationState.id, backends: [...(options.deploymentLoadBalancer ? [{ instanceId: 'DEPLOYMENT_LB', displayName: 'This deployment / load balancer listener' }] : []), ...(options.deploymentPorts || []).map(p => ({ instanceId: 'CURRENT_DEPLOYMENT', port: Number(p.port), displayName: 'This deployment', containerName: '' })), ...options.backends] };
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
    row.innerHTML = `<div class="row g-2"><div class="col-md-4"><label class="form-label">Route path<input class="form-control" data-path required placeholder="/{path*}"></label></div><div class="col-md-4"><label class="form-label">Methods (comma separated)<input class="form-control" data-methods required placeholder="GET, POST, OPTIONS"></label></div><div class="col-md-3"><label class="form-label">Read timeout (s)<input class="form-control" data-timeout type="number" min="0" max="300" step="any" required></label></div><div class="col-md-1"><button type="button" class="btn btn-outline-danger btn-sm" data-remove aria-label="Remove route">×</button></div><div class="col-12"><label class="form-label w-100">Backend target<select data-backend class="form-select" required></select></label></div></div>`;
    row.querySelector('[data-path]').value = route.path || '/{path*}';
    row.querySelector('[data-methods]').value = (route.methods || ['GET','POST','OPTIONS']).join(', ');
    row.querySelector('[data-timeout]').value = route.backend?.readTimeoutInSeconds ?? 30;
    const select = row.querySelector('[data-backend]'); select.add(new Option(apiGatewayEditor.backends.length ? 'Select backend…' : 'No active containers with configured ports', ''));
    apiGatewayEditor.backends.forEach((b, index) => {
        const option = new Option(b.instanceId === 'DEPLOYMENT_LB' ? b.displayName : `${b.displayName} / ${b.containerName || 'configured port'}:${b.port}`, String(index));
        option.selected = b.instanceId === route.backend?.instanceId && (b.instanceId === 'DEPLOYMENT_LB' || (b.containerName ? b.containerName === route.backend?.containerName : b.port === route.backend?.port));
        select.add(option);
    });
    row.querySelector('[data-remove]').addEventListener('click', () => row.remove());
    document.getElementById('agRoutes').appendChild(row);
}
function readApiGatewayForm() {
    if (apiGatewayEditor?.scope !== apiGatewayScope()) throw new Error('Configuration changed. Reopen the editor.');
    if (!document.getElementById('apiGatewayForm').reportValidity()) return null;
    return { id: apiGatewayEditor.templateId, displayName: document.getElementById('agName').value, subnetId: document.getElementById('agSubnet').value,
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
        const templates = apiGatewayTemplates().map(t => ({ ...t, id: apiGatewayTemplateId(t) }));
        const index = templates.findIndex(t => t.id === apiGatewayEditor.templateId);
        if (apiGatewayEditor.editing && index === -1) throw new Error('Gateway settings changed. Reopen the editor.');
        if (index === -1) templates.push(settings); else templates[index] = settings;
        configurationResources[name] = resourcesWithApiGateways(previous, templates);
        try { await persistSharedConfiguration(); } catch (error) { configurationResources[name] = previous; throw error; }
        bootstrap.Modal.getInstance(document.getElementById('apiGatewayModal')).hide();
        renderApiGatewayCard(); showNotification('API Gateway settings saved. Applied with CI Create or Edit → Save, like load balancing.', 'success');
    } catch (error) { showNotification(error.message, 'error'); }
    finally { button.disabled = false; }
}
function renderCreateApiGatewaySummary() {
    const panel = document.getElementById('createApiGatewaySummary');
    if (!panel) return;
    const templates = apiGatewayTemplates(); panel.hidden = !templates.length;
    panel.textContent = templates.length ? `API Gateways: ${templates.map(s => `${s.displayName} (${s.endpointType}, ${s.pathPrefix}, ${s.routes.length} routes)`).join('; ')}. Applied with this deployment. Stop returns 503; delete retained Gateway resources manually in OCI.` : '';
}
async function removeApiGatewaySettings(index) {
    try {
        const name = getConfiguration().projectName, previous = configurationResources[name];
        const templates = apiGatewayTemplates().map(t => ({ ...t, id: apiGatewayTemplateId(t) }));
        const selected = templates[index]; if (!selected) return;
        if (!confirm(`Remove saved API Gateway configuration "${selected.displayName}"? Apply with CI Edit → Save. Delete its API deployment and gateway manually in OCI when no longer needed.`)) return;
        templates.splice(index, 1);
        configurationResources[name] = resourcesWithApiGateways(previous, templates);
        try { await persistSharedConfiguration(); } catch (error) { configurationResources[name] = previous; throw error; }
        renderApiGatewayCard(); showNotification('Settings removed. CI Edit → Save detaches the gateway. Delete the API deployment and gateway manually in OCI.', 'info');
    } catch (error) { showNotification(error.message, 'error'); }
}
