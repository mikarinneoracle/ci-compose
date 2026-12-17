// Track currently viewed instance in modal

// Helper function to escape HTML
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// Helper function to escape JSON for HTML attributes
function escapeHtmlAttribute(jsonString) {
    if (!jsonString) return '';
    return String(jsonString)
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

const ENABLE_CONTAINER_ROW_TOOLTIPS = false;
let configModalTransitioning = false;

// Helper function to throttle API calls - process in batches with delays
async function throttleApiCalls(items, batchSize, delayMs, asyncFn) {
    const results = [];
    for (let i = 0; i < items.length; i += batchSize) {
        const batch = items.slice(i, i + batchSize);
        const batchResults = await Promise.all(batch.map(asyncFn));
        results.push(...batchResults);
        
        // Add delay between batches (except for the last batch)
        if (i + batchSize < items.length) {
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
    return results;
}

// Helper function to add delay between API calls
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function initializeStaticPopovers() {
    if (!window.bootstrap || !bootstrap.Popover) {
        return;
    }

    document.querySelectorAll('[data-bs-toggle="popover"]').forEach((popoverTriggerEl) => {
        if (!bootstrap.Popover.getInstance(popoverTriggerEl)) {
            new bootstrap.Popover(popoverTriggerEl, {
                container: 'body'
            });
        }
    });
}

// Handle modal stacking so nested modals/backdrops overlay correctly
document.addEventListener('DOMContentLoaded', () => {
    initializeStaticPopovers();

    document.addEventListener('show.bs.modal', (event) => {
        const modal = event.target;
        if (modal.id === 'configModal') {
            configModalTransitioning = true;
        }
        const openCount = document.querySelectorAll('.modal.show').length; // modals already open before this one
        
        // Defer to ensure backdrop is in DOM
        setTimeout(() => {
            const backdrops = document.querySelectorAll('.modal-backdrop');
            const latestBackdrop = backdrops[backdrops.length - 1];

            // Normalize classes
            modal.classList.remove('modal-level-2', 'modal-level-3');
            if (latestBackdrop) latestBackdrop.classList.remove('modal-backdrop-level-2', 'modal-backdrop-level-3');

            // If another modal is already open, bump the new modal/backdrop; 2 levels => level-3
            if (openCount === 1) {
                modal.classList.add('modal-level-2');
                if (latestBackdrop) latestBackdrop.classList.add('modal-backdrop-level-2');
            } else if (openCount >= 2) {
                modal.classList.add('modal-level-3');
                if (latestBackdrop) latestBackdrop.classList.add('modal-backdrop-level-3');
            }
        }, 0);
    });

    document.addEventListener('hide.bs.modal', (event) => {
        if (event.target.id === 'configModal') {
            // Keep background refresh paused until Bootstrap has completed its
            // fade-out and removed the modal's backdrop.
            configModalTransitioning = true;
        }
    });
    
    document.addEventListener('hidden.bs.modal', (event) => {
        const closedModal = event.target;
        
        // Clean up classes from the closed modal
        closedModal.classList.remove('modal-level-2', 'modal-level-3');
        
        // Find and remove the backdrop that belongs to this modal (the last one before it was removed)
        // Bootstrap removes the backdrop when modal closes, but we need to re-evaluate remaining modals
        setTimeout(() => {
            // Re-evaluate remaining open modals and assign correct levels
            const openModals = document.querySelectorAll('.modal.show');
            const backdrops = document.querySelectorAll('.modal-backdrop');
            
            openModals.forEach((modal, index) => {
                // Normalize classes first
                modal.classList.remove('modal-level-2', 'modal-level-3');
                
                // Find corresponding backdrop (backdrops are in same order as modals)
                const backdrop = backdrops[index];
                
                if (backdrop) {
                    backdrop.classList.remove('modal-backdrop-level-2', 'modal-backdrop-level-3');
                }
                
                // Assign correct level based on how many modals are before this one
                if (index === 0) {
                    // First modal - no level classes needed (base level)
                } else if (index === 1) {
                    // Second modal - level-2
                    modal.classList.add('modal-level-2');
                    if (backdrop) backdrop.classList.add('modal-backdrop-level-2');
                } else if (index >= 2) {
                    // Third+ modal - level-3
                    modal.classList.add('modal-level-3');
                    if (backdrop) backdrop.classList.add('modal-backdrop-level-3');
                }
            });

            // A Configuration modal is an editing surface. Defer shared
            // configuration refreshes until it has closed so background
            // polling cannot replace an open dropdown or form field.
            if (closedModal.id === 'configModal') {
                configModalTransitioning = false;

                // Bootstrap normally removes its own backdrop. If a previous
                // transition was interrupted, clear only an orphaned backdrop
                // after the Configuration modal has fully closed. Never touch
                // a backdrop while another modal remains visible.
                if (document.querySelectorAll('.modal.show').length === 0) {
                    document.querySelectorAll('.modal-backdrop').forEach(backdrop => backdrop.remove());
                    document.body.classList.remove('modal-open');
                    document.body.style.overflow = '';
                    document.body.style.paddingRight = '';
                }
                void pollSharedConfiguration();
            }
        }, 0);
    });
});

// Initialize hover tooltips for container rows
function initializeContainerTooltips() {
    // Remove existing tooltip if any
    const existingTooltip = document.querySelector('.container-tooltip');
    if (existingTooltip) {
        existingTooltip.remove();
    }

    if (!ENABLE_CONTAINER_ROW_TOOLTIPS) {
        return;
    }
    
    const containerRows = document.querySelectorAll('.container-row-hover');
    containerRows.forEach(row => {
        // Remove existing event listeners by cloning
        const newRow = row.cloneNode(true);
        row.parentNode.replaceChild(newRow, row);
        
        let tooltip = null;
        
        newRow.addEventListener('mouseenter', function(e) {
            if (tooltip) {
                tooltip.remove();
            }
            
            // Get data from attributes
            let envVarsJson = newRow.getAttribute('data-env-vars');
            let cmdJson = newRow.getAttribute('data-cmd');
            let argsJson = newRow.getAttribute('data-args');
            
            if (!envVarsJson && !cmdJson && !argsJson) return;
            
            // Unescape HTML entities
            function unescapeHtmlAttribute(str) {
                if (!str) return str;
                return String(str)
                    .replace(/&quot;/g, '"')
                    .replace(/&#39;/g, "'")
                    .replace(/&lt;/g, '<')
                    .replace(/&gt;/g, '>')
                    .replace(/&amp;/g, '&');
            }
            
            if (envVarsJson) envVarsJson = unescapeHtmlAttribute(envVarsJson);
            if (cmdJson) cmdJson = unescapeHtmlAttribute(cmdJson);
            if (argsJson) argsJson = unescapeHtmlAttribute(argsJson);
            
            // Parse JSON data
            let envVars = {};
            let cmd = [];
            let args = [];
            
            try {
                if (envVarsJson) envVars = JSON.parse(envVarsJson);
                if (cmdJson) cmd = JSON.parse(cmdJson);
                if (argsJson) args = JSON.parse(argsJson);
            } catch (e) {
                console.error('Error parsing tooltip data:', e);
                return;
            }
            
            // Build tooltip content
            let tooltipContent = '';
            
            if (envVars && typeof envVars === 'object' && Object.keys(envVars).length > 0) {
                tooltipContent += '<strong>Environment Variables:</strong><br>';
                Object.entries(envVars).forEach(([key, value]) => {
                    tooltipContent += `<code>${escapeHtml(key)}=${escapeHtml(String(value))}</code><br>`;
                });
                tooltipContent += '<br>';
            }
            
            if (cmd && cmd.length > 0) {
                tooltipContent += '<strong>Command:</strong><br><code>' + escapeHtml(cmd.join(' ')) + '</code><br><br>';
            }
            
            if (args && args.length > 0) {
                tooltipContent += '<strong>Arguments:</strong><br><code>' + escapeHtml(args.join(' ')) + '</code>';
            }
            
            if (!tooltipContent) {
                tooltipContent = '<em class="text-muted">No environment variables, command, or arguments</em>';
            }
            
            tooltip = document.createElement('div');
            tooltip.className = 'container-tooltip';
            tooltip.innerHTML = tooltipContent;
            document.body.appendChild(tooltip);
            
            // Position tooltip - wait a moment for tooltip to be rendered to get accurate dimensions
            setTimeout(() => {
                const rect = newRow.getBoundingClientRect();
                const tooltipRect = tooltip.getBoundingClientRect();
                
                // Try to position to the right of the row first
                let left = rect.right + 15;
                let top = rect.top + (rect.height / 2) - (tooltipRect.height / 2);
                
                // Adjust if tooltip would go off screen to the right
                if (left + tooltipRect.width > window.innerWidth - 10) {
                    // Try left side
                    left = rect.left - tooltipRect.width - 15;
                    // If still off screen, position it below the row
                    if (left < 10) {
                        left = rect.left + 10;
                        top = rect.bottom + 10;
                    }
                }
                
                // Ensure tooltip doesn't go off screen vertically
                if (top + tooltipRect.height > window.innerHeight - 10) {
                    top = window.innerHeight - tooltipRect.height - 10;
                }
                
                if (top < 10) {
                    top = 10;
                }
                
                // Ensure tooltip doesn't go off screen horizontally
                if (left < 10) {
                    left = 10;
                }
                if (left + tooltipRect.width > window.innerWidth - 10) {
                    left = window.innerWidth - tooltipRect.width - 10;
                }
                
                tooltip.style.left = left + 'px';
                tooltip.style.top = top + 'px';
            }, 0);
            
            // Show tooltip with slight delay for smooth animation
            setTimeout(() => {
                if (tooltip) {
                    tooltip.classList.add('show');
                }
            }, 10);
        });
        
        newRow.addEventListener('mouseleave', function() {
            if (tooltip) {
                tooltip.classList.remove('show');
                setTimeout(() => {
                    if (tooltip && tooltip.parentNode) {
                        tooltip.remove();
                    }
                    tooltip = null;
                }, 200);
            }
        });
    });
}
let currentModalInstanceId = null;
let containerDetailsOpenSequence = 0;

// Track previous container instance states to detect changes
let previousInstanceStates = new Map(); // Map of instanceId -> lifecycleState
let containerInstancesLoadSequence = 0;
let pendingContainerInstancesLoad = null;
let containerInstancesStateScope = null;

// Store main page auto-reload interval ID
let mainPageAutoReloadInterval = null;
let configurationState = { id: null, revision: null, config: {} };
let configurationResources = {};
let configurationPollInterval = null;
let configurationPollInFlight = false;
let configurationRetryAfter = 0;
let configurationRetryDelay = 0;
let configurationConnectionLost = false;
let configurationConnectionNotification = null;
const ACTIVE_CONFIGURATION_STORAGE_KEY = 'ciComposeActiveConfigurationId';
const CONFIGURATION_POLL_INTERVAL_MS = 1000;
const CONFIGURATION_RETRY_DELAY_MS = 5000;
const CONFIGURATION_MAX_RETRY_DELAY_MS = 30000;

function configurationPayload() {
    const name = configurationState.config.projectName || '';
    return { name, revision: configurationState.revision, config: configurationState.config,
        projectResources: configurationResources[name] || { ports: [], volumes: [], fileStorages: [] } };
}

function applySharedConfiguration(saved) {
    configurationState = { id: saved.id, revision: saved.revision, config: saved.config || {} };
    configurationResources[saved.name] = saved.projectResources || { ports: [], volumes: [], fileStorages: [] };
    localStorage.setItem(ACTIVE_CONFIGURATION_STORAGE_KEY, saved.id);
    renderAutoscalingCard();
    if (typeof renderApiGatewayCard === 'function') renderApiGatewayCard();
    loadPortsAndVolumesForCIName(saved.name, false);
    renderSavedConfigurationSelect();
}

function isConfigurationModalActive() {
    if (document.getElementById('apiGatewayModal')?.classList.contains('show')) return true;
    if (document.getElementById('autoscalingSettingsModal')?.classList.contains('show')) return true;
    return configModalTransitioning || document.getElementById('configModal')?.classList.contains('show');
}

function showConfigurationConnectionLost() {
    if (configurationConnectionLost) return;
    configurationConnectionLost = true;
    configurationConnectionNotification = showNotification(
        'CI Compose server is unavailable. Reconnecting automatically…',
        'warning',
        0
    );
}

function markConfigurationConnectionRecovered() {
    const wasDisconnected = configurationConnectionLost;
    configurationConnectionLost = false;
    configurationRetryAfter = 0;
    configurationRetryDelay = 0;

    if (configurationConnectionNotification) {
        configurationConnectionNotification.remove();
        if (configurationConnectionNotification === warningNotificationElement) {
            warningNotificationElement = null;
        }
        configurationConnectionNotification = null;
    }
    if (wasDisconnected) {
        showNotification('CI Compose server connection restored.', 'success');
    }
}

async function fetchSavedConfigurations() {
    const response = await fetch('/api/configs');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load configurations');
    window.ciComposeSavedConfigurations = data.configs || [];
    renderSavedConfigurationSelect();
}

function renderSavedConfigurationSelect() {
    const select = document.getElementById('savedConfigSelect');
    if (!select) return;
    const deleteButton = document.getElementById('deleteSavedConfigButton');
    const configs = window.ciComposeSavedConfigurations || [];
    select.innerHTML = '<option value="">New configuration</option>';
    configs.forEach(item => {
        const option = document.createElement('option'); option.value = item.id; option.textContent = item.name;
        option.selected = item.id === configurationState.id; select.appendChild(option);
    });
    select.value = configurationState.id || '';
    if (deleteButton) deleteButton.disabled = !configurationState.id;
}

async function selectSavedConfiguration(id) {
    if (!id) return createNewConfiguration();
    const response = await fetch(`/api/configs/${encodeURIComponent(id)}`); const data = await response.json();
    if (!response.ok) return showNotification(data.error || 'Could not load configuration', 'error');
    applySharedConfiguration(data.config);
    const selectedConfigId = data.config.id;
    loadConfiguration();

    // The compartment, subnet and log-group inputs are populated from OCI
    // asynchronously. Reload them for the newly selected configuration so
    // the modal never retains empty options from the previously selected one.
    await loadOCIProfiles();
    if (await loadRegionFromConfig()) await loadCompartments();

    // A newer selection may have completed while OCI form data was loading.
    // Never let this older selection overwrite that newer page state.
    if (configurationState.id !== selectedConfigId) return;
    updatePortsTable(); updateVolumesTable(); updateFileStoragesTable(); await loadPageContent();
}

async function refreshActiveSharedConfiguration() {
    if (!configurationState.id) return true;

    const configId = configurationState.id;
    try {
        const response = await fetch(`/api/configs/${encodeURIComponent(configId)}`);
        const data = await response.json();
        if (!response.ok || !data.config) {
            throw new Error(data.error || 'Could not load configuration');
        }

        applySharedConfiguration(data.config);
        await fetchSavedConfigurations();
        return true;
    } catch (error) {
        // Never leave values from a previous configuration in the modal when
        // the active entry no longer exists or cannot be read from the server.
        if (configurationState.id === configId) {
            configurationState = { id: null, revision: null, config: {} };
            portsData = [];
            volumesData = [];
            fileStoragesData = [];
            localStorage.removeItem(ACTIVE_CONFIGURATION_STORAGE_KEY);
            renderSavedConfigurationSelect();
        }
        console.error('Could not refresh active configuration:', error);
        showNotification(`Could not load the latest configuration: ${error.message}`, 'error');
        return false;
    }
}

function createNewConfiguration() {
    configurationState = { id: null, revision: null, config: {} }; portsData = []; volumesData = []; fileStoragesData = [];
    localStorage.removeItem(ACTIVE_CONFIGURATION_STORAGE_KEY);
    resetConfigurationForm();
    renderSavedConfigurationSelect(); updatePortsTable(); updateVolumesTable(); updateFileStoragesTable();
    loadPageContent();
    startMainPageAutoReload();
}

async function deleteSelectedConfiguration() {
    if (!configurationState.id) {
        showNotification('Select a saved configuration to delete.', 'error');
        return;
    }

    const name = configurationState.config.projectName || 'this configuration';
    if (!confirm(`Are you sure you want to delete the configuration "${name}"? This cannot be undone.`)) return;

    try {
        const params = new URLSearchParams({ revision: String(configurationState.revision) });
        const response = await fetch(`/api/configs/${encodeURIComponent(configurationState.id)}?${params.toString()}`, { method: 'DELETE' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not delete configuration');

        delete configurationResources[name];
        localStorage.removeItem(ACTIVE_CONFIGURATION_STORAGE_KEY);
        await fetchSavedConfigurations();

        const remaining = window.ciComposeSavedConfigurations || [];
        if (remaining.length > 0) {
            await selectSavedConfiguration(remaining[0].id);
        } else {
            createNewConfiguration();
            await loadPageContent();
        }
        startMainPageAutoReload();
        showNotification('Configuration deleted successfully.', 'success');
    } catch (error) {
        showNotification(error.message, 'error');
    }
}

function resetConfigurationForm() {
    const form = document.getElementById('configForm');
    if (form) form.reset();

    // The saved-configuration selector lives inside this form. A native form
    // reset would otherwise revert it to its first option ("New
    // configuration"), even when a saved configuration is still active.
    renderSavedConfigurationSelect();

    // `form.reset()` restores markup defaults. Set explicit defaults as the
    // configuration fields may have been populated while editing another entry.
    document.getElementById('projectName').value = '';
    document.getElementById('ociConfigFile').value = '';
    setOCIProfileValue('DEFAULT');
    const regionSelect = document.getElementById('region');
    regionSelect.innerHTML = '<option value="">Load region from the selected CLI profile...</option>';
    regionSelect.disabled = true;
    delete regionSelect.dataset.configPath;
    delete regionSelect.dataset.profile;
    document.getElementById('compartmentId').innerHTML = '<option value="">Select a compartment...</option>';
    document.getElementById('subnetId').innerHTML = '<option value="">Select a compartment first...</option>';
    document.getElementById('logGroupId').innerHTML = '<option value="">Select a compartment first...</option>';
    document.getElementById('autoReloadTime').value = '5';
}

async function persistSharedConfiguration() {
    const payload = configurationPayload();
    const creating = !configurationState.id;
    let response = await fetch(creating ? '/api/configs' : `/api/configs/${encodeURIComponent(configurationState.id)}`, {
        method: creating ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    let data = await response.json();
    if (response.status === 409 && data.code === 'CONFIG_EXISTS' && creating && confirm(`A configuration named "${payload.name}" already exists. Overwrite it?`)) {
        const existing = (window.ciComposeSavedConfigurations || []).find(item => item.name.toLocaleLowerCase() === payload.name.toLocaleLowerCase());
        configurationState.id = existing?.id; configurationState.revision = existing?.revision;
        return persistSharedConfiguration();
    }
    if (!response.ok) throw new Error(data.error || 'Could not save configuration');
    applySharedConfiguration(data.config); await fetchSavedConfigurations();
}

function applyExternalConfigurationUpdate(savedConfiguration) {
    applySharedConfiguration(savedConfiguration);

    // Update all locally rendered configuration values immediately. Do not
    // wait for the separate OCI Container Instances query to complete.
    displayProjectName(savedConfiguration.config?.projectName);
    updateContainerInstancesFooter();
    updatePortsTable();
    updateVolumesTable();
    updateFileStoragesTable();

    // The table is intentionally refreshed separately. Its OCI request must
    // never delay or prevent the file-backed configuration from updating.
    void loadPageContent().catch(error => {
        console.error('Could not refresh page after external configuration update:', error);
    });
}

async function restoreConfigurationAfterServerRecovery() {
    await fetchSavedConfigurations();
    if (configurationState.id) return;

    const savedId = localStorage.getItem(ACTIVE_CONFIGURATION_STORAGE_KEY);
    const savedConfiguration = (window.ciComposeSavedConfigurations || []).find(config => config.id === savedId)
        || (window.ciComposeSavedConfigurations || [])[0];
    if (!savedConfiguration) return;

    const response = await fetch(`/api/configs/${encodeURIComponent(savedConfiguration.id)}`);
    const data = await response.json();
    if (!response.ok || !data.config) {
        throw new Error(data.error || 'Could not restore configuration');
    }

    applyExternalConfigurationUpdate(data.config);
    startMainPageAutoReload();
    markConfigurationConnectionRecovered();
}

async function pollSharedConfiguration() {
    if (isConfigurationModalActive() || configurationPollInFlight || Date.now() < configurationRetryAfter) return;

    configurationPollInFlight = true;
    try {
        if (!configurationState.id) {
            await restoreConfigurationAfterServerRecovery();
            return;
        }

        const response = await fetch(`/api/configs/${encodeURIComponent(configurationState.id)}`);
        const data = await response.json();

        if (response.ok && data.config && data.config.revision !== configurationState.revision) {
            applyExternalConfigurationUpdate(data.config);
            showNotification('Configuration updated externally.', 'info');
        } else if (response.status === 404) {
            await refreshActiveSharedConfiguration();
        }

        // Keep the saved configuration selector current without blocking
        // the active configuration update above.
        await fetchSavedConfigurations();
        markConfigurationConnectionRecovered();
    } catch (error) {
        // A refused local-server request is reported by the browser's
        // network layer already. Back off progressively to keep the
        // console usable while still reconnecting automatically.
        configurationRetryDelay = configurationRetryDelay
            ? Math.min(configurationRetryDelay * 2, CONFIGURATION_MAX_RETRY_DELAY_MS)
            : CONFIGURATION_RETRY_DELAY_MS;
        configurationRetryAfter = Date.now() + configurationRetryDelay;
        showConfigurationConnectionLost();
    } finally {
        configurationPollInFlight = false;
    }
}

function startConfigurationPolling() {
    if (configurationPollInterval) clearInterval(configurationPollInterval);

    configurationPollInterval = setInterval(() => {
        if (isConfigurationModalActive()) return;
        void pollSharedConfiguration();
    }, CONFIGURATION_POLL_INTERVAL_MS);
}

async function initialiseSharedConfiguration() {
    // Keep retrying even if the server is unavailable during initial page
    // load. The UI can then recover without requiring a browser reload.
    startConfigurationPolling();
    await fetchSavedConfigurations();
    if ((window.ciComposeSavedConfigurations || []).length === 0) {
        const legacy = JSON.parse(localStorage.getItem('appConfig') || '{}');
        if (legacy.projectName) {
            const legacyResources = JSON.parse(localStorage.getItem(`ciPortsVolumes_${legacy.projectName}`) || '{"ports":[],"volumes":[],"fileStorages":[]}');
            configurationState.config = legacy; configurationResources[legacy.projectName] = legacyResources;
            await persistSharedConfiguration();
        }
    }
    if (!configurationState.id && (window.ciComposeSavedConfigurations || []).length > 0) {
        const savedId = localStorage.getItem(ACTIVE_CONFIGURATION_STORAGE_KEY);
        const savedConfiguration = (window.ciComposeSavedConfigurations || []).find(config => config.id === savedId);
        await selectSavedConfiguration(savedConfiguration?.id || window.ciComposeSavedConfigurations[0].id);
    }
}

// Function to start/restart main page auto-reload
function startMainPageAutoReload() {
    // Clear existing interval if any
    if (mainPageAutoReloadInterval) {
        clearInterval(mainPageAutoReloadInterval);
        mainPageAutoReloadInterval = null;
    }
    
    const config = getConfiguration();
    const autoReloadTime = config.autoReloadTime !== undefined ? config.autoReloadTime : 5;
    
    // Only start interval if autoReloadTime > 0
    if (autoReloadTime > 0) {
        mainPageAutoReloadInterval = setInterval(async () => {
            const currentConfig = getConfiguration();
            if (!isConfigurationModalActive() && currentConfig.compartmentId && currentConfig.projectName) {
                await loadContainerInstances();
            }
        }, autoReloadTime * 1000);
    }
}

// Check server status on page load
document.addEventListener('DOMContentLoaded', async function() {
    try {
        await initialiseSharedConfiguration();
        await loadPageContent();
        startMainPageAutoReload();
    } catch (error) {
        resetConfigurationForm();
        await loadPageContent();
        startMainPageAutoReload();
        showConfigurationConnectionLost();
    }
});

async function loadPageContent() {
    renderAutoscalingCard();
    if (typeof renderApiGatewayCard === 'function') renderApiGatewayCard();
    const config = getConfiguration();
    
    // Display CI name
    displayProjectName(config.projectName);
    
    // Update footer with compartment and CI name
    updateContainerInstancesFooter();
    
    // Load ports and volumes for the CI name
    if (config.projectName) {
        loadPortsAndVolumesForCIName(config.projectName);
        updatePortsTable();
        updateVolumesTable();
        updateFileStoragesTable();
    }
    
    // Load container instances if we have required config
    if (config.compartmentId && config.projectName) {
        await loadContainerInstances(false, config);
    } else {
        document.getElementById('containerInstancesContent').innerHTML = 
            '<p class="text-muted">Please configure compartment and CI name to view container instances.</p>';
    }
}

function displayProjectName(projectName) {
    const projectNameDisplay = document.getElementById('projectNameDisplay');
    if (projectName) {
        projectNameDisplay.textContent = projectName;
    } else {
        projectNameDisplay.textContent = 'CI Name (Not Set)';
        projectNameDisplay.classList.add('text-muted');
    }
}

function updateContainerInstancesFooter() {
    const config = getConfiguration();
    const footerText = document.getElementById('containerInstancesFooterText');
    
    if (!footerText) return;
    
    let compartmentName = 'N/A';
    const ciName = config.projectName || 'N/A';
    
    // Try to get compartment name from the dropdown if available
    const compartmentSelect = document.getElementById('compartmentId');
    if (compartmentSelect && compartmentSelect.value) {
        const selectedOption = compartmentSelect.options[compartmentSelect.selectedIndex];
        if (selectedOption && selectedOption.textContent) {
            // Extract just the name (before any description)
            compartmentName = selectedOption.textContent.split(' - ')[0];
        }
    }
    
    // If dropdown not available, try to get from config or use compartmentId
    if (compartmentName === 'N/A' && config.compartmentId) {
        // Try to fetch compartment name from API
        fetchCompartmentName(config.compartmentId).then(name => {
            if (name) {
                compartmentName = name;
                footerText.textContent = `Showing Containers Instances deployments in compartment ${compartmentName} with name: ${ciName}`;
            } else {
                footerText.textContent = `Showing Containers Instances deployments in compartment ${config.compartmentId} with name: ${ciName}`;
            }
        }).catch(() => {
            footerText.textContent = `Showing Containers Instances deployments in compartment ${config.compartmentId} with name: ${ciName}`;
        });
        return;
    }
    
    footerText.textContent = `Showing Containers Instances deployments in compartment ${compartmentName} with name: ${ciName}`;
}

async function fetchCompartmentName(compartmentId) {
    try {
        const config = getConfiguration();
        const params = new URLSearchParams();
        
        if (config.ociConfigFile) {
            params.append('configPath', config.ociConfigFile);
        }
        if (config.ociConfigProfile) {
            params.append('profile', config.ociConfigProfile);
        }
        
        const response = await fetch(`/api/oci/compartments/${compartmentId}?${params.toString()}`);
        const data = await response.json();
        
        if (data.success && data.data && data.data.name) {
            return data.data.name;
        }
    } catch (error) {
        console.error('Error fetching compartment name:', error);
    }
    return null;
}

// Configuration management functions
function loadConfiguration() {
    const config = getConfiguration();

    resetConfigurationForm();
    
    // Compartment and subnet will be set after they are loaded
    if (config.projectName) document.getElementById('projectName').value = config.projectName;
    if (config.ociConfigFile) document.getElementById('ociConfigFile').value = config.ociConfigFile;
    setOCIProfileValue(config.ociConfigProfile || 'DEFAULT');
    if (config.logGroupId) {
        const logGroupSelect = document.getElementById('logGroupId');
        logGroupSelect.value = config.logGroupId;
    }
    if (config.autoReloadTime !== undefined) {
        document.getElementById('autoReloadTime').value = config.autoReloadTime;
    }
}

function setOCIProfileValue(profileName) {
    const profileSelect = document.getElementById('ociConfigProfile');
    if (!profileSelect) return;

    const selectedProfile = (profileName || 'DEFAULT').trim() || 'DEFAULT';
    const hasOption = Array.from(profileSelect.options).some(option => option.value === selectedProfile);

    if (!hasOption) {
        const option = document.createElement('option');
        option.value = selectedProfile;
        option.textContent = selectedProfile;
        profileSelect.appendChild(option);
    }

    profileSelect.value = selectedProfile;
}

function normalizeOCIProfileOptions(profiles, selectedProfile = 'DEFAULT') {
    const profileSet = new Set(['DEFAULT']);
    if (selectedProfile) {
        profileSet.add(selectedProfile);
    }

    (profiles || []).forEach(profile => {
        const profileName = String(profile || '').trim();
        if (profileName) {
            profileSet.add(profileName);
        }
    });

    return ['DEFAULT', ...Array.from(profileSet).filter(profile => profile !== 'DEFAULT')];
}

async function loadOCIProfiles() {
    const profileSelect = document.getElementById('ociConfigProfile');
    if (!profileSelect) return;

    const currentConfig = getCurrentOCIConfigSelection();
    const selectedProfile = currentConfig.ociConfigProfile || 'DEFAULT';

    try {
        profileSelect.innerHTML = '<option value="">Loading profiles...</option>';

        const params = new URLSearchParams();
        if (currentConfig.ociConfigFile) {
            params.append('configPath', currentConfig.ociConfigFile);
        }

        const response = await fetch(`/api/oci/config/profiles?${params.toString()}`);
        const data = await response.json();

        if (!data.success || !Array.isArray(data.profiles) || data.profiles.length === 0) {
            throw new Error(data.error || 'No profiles found');
        }

        const profiles = normalizeOCIProfileOptions(data.profiles, selectedProfile);

        profileSelect.innerHTML = '';
        profiles.forEach(profile => {
            const option = document.createElement('option');
            option.value = profile;
            option.textContent = profile;
            profileSelect.appendChild(option);
        });

        setOCIProfileValue(profiles.includes(selectedProfile) ? selectedProfile : 'DEFAULT');
    } catch (error) {
        console.error('Could not load OCI profiles:', error);
        profileSelect.innerHTML = '';
        normalizeOCIProfileOptions([], selectedProfile).forEach(profile => {
            const option = document.createElement('option');
            option.value = profile;
            option.textContent = profile;
            profileSelect.appendChild(option);
        });
        setOCIProfileValue(selectedProfile || 'DEFAULT');
    }
}

async function saveConfiguration() {
    const oldConfig = getConfiguration();
    const oldProjectName = oldConfig.projectName;
    
    const config = {
        projectName: document.getElementById('projectName').value.trim(),
        compartmentId: document.getElementById('compartmentId').value.trim(),
        subnetId: document.getElementById('subnetId').value.trim(),
        region: document.getElementById('region').value.trim(),
        ociConfigFile: document.getElementById('ociConfigFile').value.trim() || '~/.oci/config',
        ociConfigProfile: document.getElementById('ociConfigProfile').value.trim() || 'DEFAULT',
        logGroupId: document.getElementById('logGroupId').value.trim() || '',
        autoReloadTime: (() => {
            const value = parseInt(document.getElementById('autoReloadTime').value);
            return isNaN(value) ? 5 : value;
        })()
    };

    const regionSelect = document.getElementById('region');
    if (!config.region || regionSelect.disabled || regionSelect.dataset.configPath !== config.ociConfigFile || regionSelect.dataset.profile !== config.ociConfigProfile) {
        showNotification('Add region to the selected OCI CLI profile, then click Refresh.', 'error');
        return;
    }
    
    // Validate required fields
    if (!config.compartmentId) {
        showNotification('Compartment is required', 'error');
        return;
    }
    
    if (!config.subnetId) {
        showNotification('Subnet is required', 'error');
        return;
    }
    
    configurationState.config = config;
    
    // Restart auto-reload with new interval
    startMainPageAutoReload();
    
    // If projectName (CI name) changed, save current ports/volumes under old name
    // and load ports/volumes for new name (if any exist)
    const ciNameChanged = oldProjectName && oldProjectName !== config.projectName;
    const compartmentChanged = oldConfig.compartmentId !== config.compartmentId;
    
    // Clear previous instance states if CI name or compartment changed to force refresh
    if (ciNameChanged || compartmentChanged) {
        previousInstanceStates.clear();
    }
    
    if (ciNameChanged) {
        // Save current ports/volumes under old name before switching
        savePortsAndVolumesForCIName(oldProjectName);
        // Load ports/volumes for new CI name
        loadPortsAndVolumesForCIName(config.projectName);
        updatePortsTable();
        updateVolumesTable();
        updateFileStoragesTable();
    }

    await persistSharedConfiguration();
    
    // Close modal
    const modal = bootstrap.Modal.getInstance(document.getElementById('configModal'));
    modal.hide();
    
    // Show success message
    showNotification('Configuration saved successfully!', 'success');
    
    // Update displayed CI name
    displayProjectName(config.projectName);
    
    // Update footer with compartment and CI name
    updateContainerInstancesFooter();
    
    // Always reload container instances table if we have valid config
    // Force refresh by clearing previous states and reloading
    if (config.compartmentId && config.projectName) {
        // Show spinner when config has changed (CI name or compartment changed)
        const showSpinner = ciNameChanged || compartmentChanged;
        await loadContainerInstances(showSpinner);
    } else {
        // If config is invalid, show message
        document.getElementById('containerInstancesContent').innerHTML = 
            '<p class="text-muted">Please configure compartment and CI name to view container instances.</p>';
    }
}

function getConfiguration() {
    return { ...configurationState.config };
}

function getCurrentOCIConfigSelection() {
    const savedConfig = getConfiguration();
    const configFileInput = document.getElementById('ociConfigFile');
    const profileInput = document.getElementById('ociConfigProfile');

    return {
        ...savedConfig,
        region: document.getElementById('region') ? document.getElementById('region').value.trim() : savedConfig.region,
        ociConfigFile: configFileInput ? (configFileInput.value.trim() || '~/.oci/config') : (savedConfig.ociConfigFile || '~/.oci/config'),
        ociConfigProfile: profileInput ? (profileInput.value.trim() || 'DEFAULT') : (savedConfig.ociConfigProfile || 'DEFAULT')
    };
}

function getSavedOCIConfigSelection() {
    const savedConfig = getConfiguration();
    return {
        ...savedConfig,
        ociConfigFile: savedConfig.ociConfigFile || '~/.oci/config',
        ociConfigProfile: savedConfig.ociConfigProfile || 'DEFAULT'
    };
}

// Container Instance Creation Functions - declare arrays early so they're accessible to save/load functions
let containersData = []; // Array to store container data for creation
let volumesData = []; // Array to store volume data for creation
let portsData = []; // Array to store port data for creation
let fileStoragesData = []; // Array to store OCI File System data for creation
let containerInstancesCount = 0; // Count of container instances found on front page (total including deleted)
let showDeletedCIs = false; // Toggle state for showing/hiding deleted CIs

function toggleResourceCard(cardId) {
    const card = document.getElementById(cardId);
    if (!card) return;

    const isMinimized = card.classList.toggle('resource-card-minimized');
    const toggle = card.querySelector('.resource-card-toggle');
    if (!toggle) return;

    const title = card.querySelector('h3')?.textContent.trim() || 'card';
    toggle.setAttribute('aria-label', `${isMinimized ? 'Restore' : 'Minimize'} ${title}`);
    toggle.setAttribute('title', isMinimized ? 'Restore' : 'Minimize');
    toggle.innerHTML = `<i class="bi ${isMinimized ? 'bi-window' : 'bi-dash-lg'}" aria-hidden="true"></i>`;
}

// Save ports, volumes and file systems for a specific CI name (projectName)
function savePortsAndVolumesForCIName(ciName) {
    if (!ciName) return;
    configurationResources[ciName] = {
        ...configurationResources[ciName],
        ports: portsData,
        volumes: volumesData,
        fileStorages: fileStoragesData
    };
    persistSharedConfiguration().catch(error => showNotification(`Could not save configuration: ${error.message}`, 'error'));
}

function readProjectResources(saved) {
    if (typeof saved === 'string') return JSON.parse(saved);
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
    throw new Error('Invalid saved ports, volumes, and file systems');
}

// Load ports, volumes and file systems for a specific CI name (projectName)
function loadPortsAndVolumesForCIName(ciName, updateTables = true) {
    if (!ciName) {
        volumesData = [];
        portsData = [];
        fileStoragesData = [];
        if (updateTables) {
            updatePortsTable();
            updateVolumesTable();
            updateFileStoragesTable();
        }
        return;
    }
    
    const saved = configurationResources[ciName];
    
    if (saved) {
        try {
            const data = readProjectResources(saved);
            portsData = data.ports || [];
            volumesData = data.volumes || [];
            fileStoragesData = data.fileStorages || [];
            console.log(`Loaded ${portsData.length} ports, ${volumesData.length} volumes and ${fileStoragesData.length} file systems for CI name: ${ciName}`);
            if (updateTables) {
                updatePortsTable();
                updateVolumesTable();
                updateFileStoragesTable();
            }
        } catch (error) {
            console.error('Error loading ports and volumes:', error);
            volumesData = [];
            portsData = [];
            fileStoragesData = [];
            if (updateTables) {
                updatePortsTable();
                updateVolumesTable();
                updateFileStoragesTable();
            }
        }
    } else {
        console.log(`No saved ports/volumes found for CI name: ${ciName}`);
        volumesData = [];
        portsData = [];
        fileStoragesData = [];
        if (updateTables) {
            updatePortsTable();
            updateVolumesTable();
            updateFileStoragesTable();
        }
    }
}

// Load ports, volumes and file systems for details edit mode (returns data, doesn't modify global variables)
function loadPortsAndVolumesForCINameForDetails(ciName) {
    if (!ciName) {
        return { ports: [], volumes: [], fileStorages: [] };
    }
    
    const saved = configurationResources[ciName];
    
    if (saved) {
        try {
            const data = readProjectResources(saved);
            return {
                ports: data.ports || [],
                volumes: data.volumes || [],
                fileStorages: data.fileStorages || []
            };
        } catch (error) {
            console.error('Error loading ports and volumes:', error);
            return { ports: [], volumes: [], fileStorages: [] };
        }
    } else {
        return { ports: [], volumes: [], fileStorages: [] };
    }
}

function getFileStorageName(fileStorage, index) {
    return (fileStorage.name && fileStorage.name.trim()) || `fss-${index}`;
}

function buildFileStoragesTag(sourceFileStorages = fileStoragesData) {
    return (sourceFileStorages || [])
        .map((fileStorage, idx) => {
            const fileStorageName = getFileStorageName(fileStorage, idx);
            const mountPath = fileStorage.mountPath || fileStorage.path || '';
            return `${fileStorageName}:${mountPath}`;
        })
        .join(',');
}

function hasFileStoragesTag(freeformTags = {}) {
    return Boolean(
        typeof freeformTags.fileSystems === 'string' && freeformTags.fileSystems.trim()
    );
}

const FSS_MOUNT_OPTIONS_WITHOUT_VALUE = new Set(['sync', 'async', 'ro', 'rw', 'soft', 'hard', 'ac', 'noac']);
const DEFAULT_FSS_MOUNT_OPTIONS = 'hard,noac,retrans=11';

function normalizeMountOptions(mountOptions) {
    if (!mountOptions) {
        return [];
    }

    if (Array.isArray(mountOptions)) {
        return mountOptions
            .map((item) => {
                if (!item) return null;
                if (typeof item === 'string') {
                    const [option, ...valueParts] = item.split('=');
                    const normalized = { option: option.trim().toLowerCase() };
                    const value = valueParts.join('=').trim();
                    if (value) normalized.value = value;
                    return normalized.option ? normalized : null;
                }
                if (typeof item === 'object' && item.option) {
                    const normalized = { option: String(item.option).trim().toLowerCase() };
                    if (item.value !== undefined && item.value !== null && String(item.value).trim() !== '') {
                        normalized.value = String(item.value).trim();
                    }
                    return normalized.option ? normalized : null;
                }
                return null;
            })
            .filter(Boolean);
    }

    return String(mountOptions)
        .split(',')
        .map((rawOption) => rawOption.trim())
        .filter(Boolean)
        .map((rawOption) => {
            const [option, ...valueParts] = rawOption.split('=');
            const normalized = { option: option.trim().toLowerCase() };
            const value = valueParts.join('=').trim();
            if (value) {
                normalized.value = value;
            }
            return normalized;
        })
        .filter((item) => item.option);
}

function validateFssMountOptions(mountOptions) {
    const normalizedMountOptions = normalizeMountOptions(mountOptions);
    for (const mountOption of normalizedMountOptions) {
        if (mountOption.option === 'retrans') {
            if (!mountOption.value || !/^\d+$/.test(mountOption.value)) {
                return 'retrans requires a digits-only value, for example retrans=11.';
            }
            continue;
        }

        if (!FSS_MOUNT_OPTIONS_WITHOUT_VALUE.has(mountOption.option)) {
            return `Unsupported FSS mount option "${mountOption.option}".`;
        }

        if (mountOption.value) {
            return `${mountOption.option} does not support a value.`;
        }
    }

    return null;
}

function formatMountOptions(mountOptions) {
    return normalizeMountOptions(mountOptions)
        .map((item) => item.value ? `${item.option}=${item.value}` : item.option)
        .join(',');
}

function buildEmptyDirVolumes() {
    return volumesData.map((v, idx) => {
        const volumeName = (v.name && v.name.trim()) || `volume-${idx}`;
        return {
            name: volumeName,
            volumeType: 'EMPTYDIR',
            backingStore: 'EPHEMERAL_STORAGE'
        };
    });
}

function buildFileStorageVolumes(sourceFileStorages = fileStoragesData) {
    return sourceFileStorages.map((fileStorage, idx) => {
        const volume = {
            name: getFileStorageName(fileStorage, idx),
            volumeType: 'OCI_FSS_FILE_SYSTEM',
            mountTarget: {
                ociFssMountTargetType: 'OCID',
                id: fileStorage.mountTargetId
            },
            export: {
                ociFssExportType: 'OCID',
                id: fileStorage.exportId
            },
            security: {
                auth: 'SYS',
                isEncryptedInTransit: fileStorage.isEncryptedInTransit !== false
            }
        };

        const mountOptions = normalizeMountOptions(fileStorage.mountOptions);
        if (mountOptions.length > 0) {
            volume.mountCommand = { mountOptions };
        }

        if (fileStorage.subnetId && fileStorage.subnetId.trim()) {
            volume.subnetId = fileStorage.subnetId.trim();
        }

        return volume;
    });
}

function buildAllStorageVolumes() {
    return [
        ...buildEmptyDirVolumes(),
        ...buildFileStorageVolumes()
    ];
}

function buildEmptyDirVolumeMounts() {
    return volumesData.map((v, idx) => {
        const volumeName = (v.name && v.name.trim()) || `volume-${idx}`;
        return {
            mountPath: v.path,
            volumeName: volumeName
        };
    });
}

function buildFileStorageVolumeMounts(sourceFileStorages = fileStoragesData) {
    return sourceFileStorages.map((fileStorage, idx) => {
        const volumeMount = {
            mountPath: fileStorage.mountPath,
            volumeName: getFileStorageName(fileStorage, idx)
        };

        if (fileStorage.subPath && fileStorage.subPath.trim()) {
            volumeMount.subPath = fileStorage.subPath.trim();
        }

        if (typeof fileStorage.isReadOnly === 'boolean') {
            volumeMount.isReadOnly = fileStorage.isReadOnly;
        }

        return volumeMount;
    });
}

function buildAllStorageVolumeMounts() {
    return [
        ...buildEmptyDirVolumeMounts(),
        ...buildFileStorageVolumeMounts()
    ];
}

function buildVnicsWithFileStorageSubnets(primarySubnetId, sourceFileStorages = fileStoragesData) {
    const trimmedPrimarySubnetId = (primarySubnetId || '').trim();
    if (!trimmedPrimarySubnetId) {
        return [];
    }

    const vnics = [{
        subnetId: trimmedPrimarySubnetId,
        purpose: 'PRIMARY'
    }];

    const secondarySubnetIds = Array.from(new Set(
        (sourceFileStorages || [])
            .map((fileStorage) => (fileStorage.subnetId || '').trim())
            .filter((subnetId) => subnetId && subnetId !== trimmedPrimarySubnetId)
    ));

    secondarySubnetIds.forEach((subnetId) => {
        vnics.push({
            subnetId,
            purpose: 'SECONDARY'
        });
    });

    return vnics;
}

function isOciFssVolume(volume) {
    if (!volume || typeof volume !== 'object') {
        return false;
    }

    const volumeType = String(volume.volumeType || volume.volume_type || '').toUpperCase();
    return volumeType === 'OCI_FSS_FILE_SYSTEM' || Boolean(volume.mountTarget || volume.mount_target || volume.export);
}

function getVolumeObjectId(object) {
    if (!object || typeof object !== 'object') {
        return '';
    }

    return object.id || object.ocid || '';
}

function findVolumeMountInContainerInstance(instance, volumeName) {
    const containers = Array.isArray(instance?.containers) ? instance.containers : [];

    for (const container of containers) {
        const volumeMounts = Array.isArray(container.volumeMounts)
            ? container.volumeMounts
            : (Array.isArray(container.volume_mounts) ? container.volume_mounts : []);

        const matchingMount = volumeMounts.find((mount) =>
            (mount.volumeName || mount.volume_name) === volumeName
        );

        if (matchingMount) {
            return matchingMount;
        }
    }

    return null;
}

function extractFileStoragesFromContainerInstance(instance) {
    const fssVolumes = (Array.isArray(instance?.volumes) ? instance.volumes : []).filter(isOciFssVolume);

    return fssVolumes.map((volume, index) => {
        const name = (volume.name && String(volume.name).trim()) || `fss-${index}`;
        const mount = findVolumeMountInContainerInstance(instance, name);
        const mountOptions = volume.mountCommand?.mountOptions || volume.mount_command?.mount_options || [];
        const security = volume.security || {};

        return {
            name,
            mountPath: mount?.mountPath || mount?.mount_path || '',
            mountTargetId: getVolumeObjectId(volume.mountTarget || volume.mount_target),
            exportId: getVolumeObjectId(volume.export),
            subnetId: volume.subnetId || volume.subnet_id || '',
            subPath: mount?.subPath || mount?.sub_path || '',
            mountOptions: formatMountOptions(mountOptions),
            isReadOnly: typeof mount?.isReadOnly === 'boolean'
                ? mount.isReadOnly
                : (typeof mount?.is_read_only === 'boolean' ? mount.is_read_only : false),
            isEncryptedInTransit: security.isEncryptedInTransit !== false && security.is_encrypted_in_transit !== false
        };
    });
}

function hasIncompleteFileStorageDefinitions(fileStorages = []) {
    return fileStorages.some((fileStorage) =>
        !fileStorage.mountPath ||
        !fileStorage.mountTargetId ||
        !fileStorage.exportId
    );
}

function showMissingFileStorageDefinitionsWarning() {
    const message = 'This Container Instance has File Systems (FSS), but CI Compose does not have enough FSS metadata to safely recreate it. Add the missing File System definitions before saving changes.';
    showNotification(message, 'error', 10000);
}

async function showConfigModal() {
    // Pause polling before asynchronous form preparation starts, not only
    // after Bootstrap has displayed the modal.
    configModalTransitioning = true;

    // Clear the form before reading from the shared store so stale values are
    // never visible while the latest saved configuration is being loaded.
    resetConfigurationForm();
    await refreshActiveSharedConfiguration();
    loadConfiguration();
    await loadOCIProfiles();
    
    // Fetch region and compartments from OCI config
    if (await loadRegionFromConfig()) await loadCompartments();
    
    const modal = new bootstrap.Modal(document.getElementById('configModal'));
    modal.show();
}

// Show Policies Setup modal
async function showPoliciesSetupModal() {
    await loadPoliciesCompartments();
    
    // Restore saved compartment if exists
    const savedConfig = getConfiguration();
    const policiesCompartmentSelect = document.getElementById('policiesCompartmentId');
    if (savedConfig.compartmentId && policiesCompartmentSelect) {
        policiesCompartmentSelect.value = savedConfig.compartmentId;
        // Load dynamic group and policies for saved compartment
        if (savedConfig.compartmentId) {
            await loadPoliciesCompartmentData(savedConfig.compartmentId);
        }
    }
    
    const modal = new bootstrap.Modal(document.getElementById('policiesSetupModal'));
    modal.show();
}

// Load compartments for Policies Setup modal
async function loadPoliciesCompartments() {
    try {
        const config = getConfiguration();
        const params = new URLSearchParams();
        
        if (config.ociConfigFile) {
            params.append('configPath', config.ociConfigFile);
        }
        if (config.ociConfigProfile) {
            params.append('profile', config.ociConfigProfile);
        }
        
        // First get the tenancy ID
        const tenancyResponse = await fetch(`/api/oci/config/tenancy?${params.toString()}`);
        const tenancyData = await tenancyResponse.json();
        
        if (!tenancyData.success || !tenancyData.tenancyId) {
            throw new Error('Could not get tenancy ID');
        }
        
        // Then get compartments
        params.append('tenancyId', tenancyData.tenancyId);
        const response = await fetch(`/api/oci/compartments?${params.toString()}`);
        const data = await response.json();
        
        const compartmentSelect = document.getElementById('policiesCompartmentId');
        
        if (data.success && data.compartments) {
            // Clear existing options
            compartmentSelect.innerHTML = '<option value="">Select a compartment...</option>';
            
            // Add compartments to dropdown
            data.compartments.forEach(comp => {
                const option = document.createElement('option');
                option.value = comp.id;
                option.textContent = comp.name + (comp.description ? ` - ${comp.description}` : '');
                compartmentSelect.appendChild(option);
            });
        } else {
            compartmentSelect.innerHTML = '<option value="">Error loading compartments</option>';
        }
    } catch (error) {
        console.error('Could not load compartments:', error);
        const compartmentSelect = document.getElementById('policiesCompartmentId');
        compartmentSelect.innerHTML = '<option value="">Error: ' + error.message + '</option>';
    }
}

// Load dynamic group and policies when compartment is selected in Policies Setup modal
async function loadPoliciesCompartmentData(compartmentId) {
    if (!compartmentId) {
        return;
    }
    
    await generatePoliciesDynamicGroupAndPolicies(
        compartmentId,
        'policiesDynamicGroupRule',
        'policiesText',
        'policiesDynamicGroupRuleLabel'
    );
}

let regionLoadSequence = 0;
async function refreshOCIConfiguration(refreshProfiles = false) {
    document.getElementById('region').disabled = true;
    for (const id of ['compartmentId', 'subnetId', 'logGroupId']) {
        document.getElementById(id).innerHTML = '<option value="">Refresh CLI profile and region first...</option>';
    }
    if (refreshProfiles) await loadOCIProfiles();
    if (await loadRegionFromConfig()) await loadCompartments();
}

async function loadRegionFromConfig() {
    const select = document.getElementById('region');
    const config = getCurrentOCIConfigSelection();
    const sequence = ++regionLoadSequence;
    select.innerHTML = '<option value="">Loading region...</option>';
    select.disabled = true;
    delete select.dataset.configPath;
    delete select.dataset.profile;
    const isCurrent = () => {
        const current = getCurrentOCIConfigSelection();
        return sequence === regionLoadSequence && current.ociConfigFile === config.ociConfigFile && current.ociConfigProfile === config.ociConfigProfile;
    };
    try {
        const params = new URLSearchParams();
        
        if (config.ociConfigFile) {
            params.append('configPath', config.ociConfigFile);
        }
        if (config.ociConfigProfile) {
            params.append('profile', config.ociConfigProfile);
        }
        
        const response = await fetch(`/api/oci/config/region?${params.toString()}`);
        const data = await response.json();
        
        if (!isCurrent()) return false;
        if (!response.ok || !data.success || !data.region) throw new Error(data.error || 'Region is missing from the selected CLI profile');
        select.innerHTML = '';
        const option = document.createElement('option');
        option.value = data.region; option.textContent = data.region;
        select.appendChild(option); select.value = data.region;
        select.disabled = false;
        select.dataset.configPath = config.ociConfigFile;
        select.dataset.profile = config.ociConfigProfile;
        return true;
    } catch (error) {
        if (!isCurrent()) return false;
        select.innerHTML = '<option value="">Add region to the selected CLI profile, then Refresh</option>';
        showNotification('Cannot load region. Add region to the selected OCI CLI profile, then click Refresh.', 'warning');
        return false;
    }
}

async function loadCompartments() {
    try {
        const config = getCurrentOCIConfigSelection();
        const params = new URLSearchParams();
        
        if (config.ociConfigFile) {
            params.append('configPath', config.ociConfigFile);
        }
        if (config.ociConfigProfile) {
            params.append('profile', config.ociConfigProfile);
        }
        
        // First get the tenancy ID
        const tenancyResponse = await fetch(`/api/oci/config/tenancy?${params.toString()}`);
        const tenancyData = await tenancyResponse.json();
        
        if (!tenancyData.success || !tenancyData.tenancyId) {
            throw new Error('Could not get tenancy ID');
        }
        
        // Then get compartments
        params.append('tenancyId', tenancyData.tenancyId);
        const response = await fetch(`/api/oci/compartments?${params.toString()}`);
        const data = await response.json();
        
        const compartmentSelect = document.getElementById('compartmentId');
        
        if (data.success && data.compartments) {
            // Clear existing options
            compartmentSelect.innerHTML = '<option value="">Select a compartment...</option>';
            
            // Add compartments to dropdown
            data.compartments.forEach(comp => {
                const option = document.createElement('option');
                option.value = comp.id;
                option.textContent = comp.name + (comp.description ? ` - ${comp.description}` : '');
                compartmentSelect.appendChild(option);
            });
            
            // Restore saved compartment if exists
            const savedConfig = getConfiguration();
            if (savedConfig.compartmentId) {
                compartmentSelect.value = savedConfig.compartmentId;
                // Load subnets after compartment is selected
                if (savedConfig.compartmentId) {
                    await Promise.all([loadSubnets(), loadLogGroups()]);
                }
                // Update footer with compartment name
                updateContainerInstancesFooter();
            }
        } else {
            compartmentSelect.innerHTML = '<option value="">Error loading compartments</option>';
        }
    } catch (error) {
        console.error('Could not load compartments:', error);
        const compartmentSelect = document.getElementById('compartmentId');
        compartmentSelect.innerHTML = '<option value="">Error: ' + error.message + '</option>';
    }
}

// Generate dynamic group rule and policies based on selected compartment (for Policies Setup modal)
async function generateDynamicGroupAndPolicies(compartmentId) {
    // This function is kept for backward compatibility but now delegates to the policies modal version
    await generatePoliciesDynamicGroupAndPolicies(compartmentId, 'dynamicGroupRule', 'policiesText', 'dynamicGroupRuleLabel');
}

// Generate dynamic group rule and policies based on selected compartment (for Policies Setup modal)
async function generatePoliciesDynamicGroupAndPolicies(compartmentId, ruleElementId, policiesElementId, labelElementId) {
    if (!compartmentId) {
        const ruleElement = document.getElementById(ruleElementId);
        const policiesElement = document.getElementById(policiesElementId);
        if (ruleElement) ruleElement.value = '';
        if (policiesElement) policiesElement.value = '';
        // Reset label
        const labelElement = document.getElementById(labelElementId);
        if (labelElement) {
            labelElement.textContent = 'Dynamic Group Rule for dynamic-group "ci-compose" for your active domain';
        }
        return;
    }
    
    try {
        // Get compartment name for policies
        const config = getConfiguration();
        const params = new URLSearchParams();
        
        if (config.ociConfigFile) {
            params.append('configPath', config.ociConfigFile);
        }
        if (config.ociConfigProfile) {
            params.append('profile', config.ociConfigProfile);
        }
        
        // Get compartment details
        const compartmentResponse = await fetch(`/api/oci/compartments/${compartmentId}?${params.toString()}`);
        const compartmentData = await compartmentResponse.json();
        
        let compartmentName = 'your-compartment';
        if (compartmentData.success && compartmentData.data) {
            compartmentName = compartmentData.data.name || compartmentName;
        }
        
        // Get active domain from root compartment
        const domainResponse = await fetch(`/api/oci/identity/active-domain?${params.toString()}`);
        const domainData = await domainResponse.json();
        
        // Update label with domain name if available
        const labelElement = document.getElementById(labelElementId);
        if (labelElement) {
            if (domainData.success && domainData.domainName) {
                labelElement.textContent = `Dynamic Group Rule for dynamic-group "ci-compose" for your active domain (${domainData.domainName})`;
            } else {
                labelElement.textContent = 'Dynamic Group Rule for dynamic-group "ci-compose" for your active domain';
            }
        }
        
        // Dynamic group name for policies uses format: oracleidentitycloudservice/<domain_name>
        // The actual dynamic group name is "ci-compose"
        let dynamicGroupNameForPolicies = 'oracleidentitycloudservice/ci-compose';
        if (domainData.success && domainData.domainName) {
            // Use domain name in the format: oracleidentitycloudservice/<domain_name>
            dynamicGroupNameForPolicies = `oracleidentitycloudservice/${domainData.domainName}`;
        }
        
        // Generate dynamic group rule
        const dynamicGroupRule = `ALL {resource.type = 'computecontainerinstance', resource.compartment.id = '${compartmentId}'}`;
        const ruleElement = document.getElementById(ruleElementId);
        if (ruleElement) {
            ruleElement.value = dynamicGroupRule;
        }
        
        // Generate policies
        const policies = [
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage api-gateway-family in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage object-family in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to use log-content in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage secret-family in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage virtual-network-family in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage instance-family in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage orm-stacks in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage orm-jobs in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage compute-container-family in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to {LOAD_BALANCER_INSPECT, LOAD_BALANCER_READ, LOAD_BALANCER_CREATE, LOAD_BALANCER_UPDATE} in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to {NETWORK_LOAD_BALANCER_INSPECT, NETWORK_LOAD_BALANCER_READ, NETWORK_LOAD_BALANCER_CREATE, NETWORK_LOAD_BALANCER_UPDATE} in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to read metrics in compartment ${compartmentName}`,
            `Allow dynamic-group ${dynamicGroupNameForPolicies} to manage autonomous-database in compartment ${compartmentName}`
        ];
        
        const policiesElement = document.getElementById(policiesElementId);
        if (policiesElement) {
            policiesElement.value = policies.join('\n');
        }
    } catch (error) {
        console.error('Error generating dynamic group and policies:', error);
        showNotification('Error generating dynamic group and policies: ' + error.message, 'error');
    }
}

// Create or update dynamic group (for Policies Setup modal)
async function createPoliciesDynamicGroup() {
    const compartmentId = document.getElementById('policiesCompartmentId').value;
    const dynamicGroupRule = document.getElementById('policiesDynamicGroupRule').value;
    
    if (!compartmentId) {
        showNotification('Please select a compartment first', 'error');
        return;
    }
    
    if (!dynamicGroupRule) {
        showNotification('Dynamic group rule is empty. Please select a compartment to generate it.', 'error');
        return;
    }
    
    try {
        showNotification('Creating/updating dynamic group...', 'info');
        
        const config = getConfiguration();
        const params = new URLSearchParams();
        
        if (config.ociConfigFile) {
            params.append('configPath', config.ociConfigFile);
        }
        if (config.ociConfigProfile) {
            params.append('profile', config.ociConfigProfile);
        }
        
        const response = await fetch(`/api/oci/identity/dynamic-group?${params.toString()}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                name: 'ci-compose',
                description: 'Dynamic group for CI Compose container instances',
                matchingRule: dynamicGroupRule
            })
        });
        
        const data = await response.json();
        
        if (data.success) {
            showNotification('Dynamic group created/updated successfully!', 'success');
        } else {
            throw new Error(data.error || 'Failed to create/update dynamic group');
        }
    } catch (error) {
        console.error('Error creating dynamic group:', error);
        showNotification('Error creating dynamic group: ' + error.message, 'error');
    }
}

// Create or update policies (for Policies Setup modal)
async function createPoliciesPolicies() {
    const compartmentId = document.getElementById('policiesCompartmentId').value;
    const policiesText = document.getElementById('policiesText').value;
    
    if (!compartmentId) {
        showNotification('Please select a compartment first', 'error');
        return;
    }
    
    if (!policiesText || !policiesText.trim()) {
        showNotification('Policies are empty. Please select a compartment to generate them.', 'error');
        return;
    }
    
    try {
        showNotification('Creating/updating policies...', 'info');
        
        const config = getConfiguration();
        const params = new URLSearchParams();
        
        if (config.ociConfigFile) {
            params.append('configPath', config.ociConfigFile);
        }
        if (config.ociConfigProfile) {
            params.append('profile', config.ociConfigProfile);
        }
        
        // Parse policies from text
        const policies = policiesText.split('\n').filter(p => p.trim().length > 0);
        
        const response = await fetch(`/api/oci/identity/policies?${params.toString()}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                compartmentId: compartmentId,
                policies: policies
            })
        });
        
        const data = await response.json();
        
        if (data.success) {
            showNotification(`Policies created/updated successfully! (${policies.length} policies)`, 'success');
        } else {
            throw new Error(data.error || 'Failed to create/update policies');
        }
    } catch (error) {
        console.error('Error creating policies:', error);
        showNotification('Error creating policies: ' + error.message, 'error');
    }
}

// Legacy functions for backward compatibility (kept for any remaining references)
async function createDynamicGroup() {
    // Redirect to policies modal version
    await createPoliciesDynamicGroup();
}

async function createPolicies() {
    // Redirect to policies modal version
    await createPoliciesPolicies();
}

async function loadLogGroups() {
    const compartmentId = document.getElementById('compartmentId').value;
    const logGroupSelect = document.getElementById('logGroupId');
    
    if (!logGroupSelect) {
        return;
    }
    
    if (!compartmentId) {
        logGroupSelect.innerHTML = '<option value="">Select a compartment first...</option>';
        return;
    }
    
    try {
        logGroupSelect.innerHTML = '<option value="">Loading log groups...</option>';
        
        const response = await fetch(buildOCIUrl('/api/oci/logging/log-groups', { compartmentId }, getCurrentOCIConfigSelection()));
        const data = await response.json();
        
        if (data.success && data.data) {
            logGroupSelect.innerHTML = '<option value="">Select a default log group...</option>';
            data.data.forEach(logGroup => {
                const option = document.createElement('option');
                option.value = logGroup.id;
                option.textContent = logGroup.displayName || logGroup.id;
                logGroupSelect.appendChild(option);
            });
            
            // Restore only the currently selected shared configuration. Do not
            // carry a legacy localStorage value into a new configuration.
            const savedConfig = getConfiguration();
            if (savedConfig.logGroupId) {
                logGroupSelect.value = savedConfig.logGroupId;
            }
        } else {
            logGroupSelect.innerHTML = '<option value="">No log groups found</option>';
        }
    } catch (error) {
        console.error('Could not load log groups:', error);
        logGroupSelect.innerHTML = '<option value="">Error loading log groups</option>';
    }
}

async function loadSubnets() {
    const compartmentId = document.getElementById('compartmentId').value;
    const subnetSelect = document.getElementById('subnetId');
    
    if (!compartmentId) {
        subnetSelect.innerHTML = '<option value="">Select a compartment first...</option>';
        return;
    }
    
    try {
        subnetSelect.innerHTML = '<option value="">Loading subnets...</option>';
        
        const response = await fetch(buildOCIUrl('/api/oci/networking/subnets', { compartmentId }, getCurrentOCIConfigSelection()));
        const data = await response.json();
        
        if (data.success && data.data && data.data.length > 0) {
            // Clear existing options
            subnetSelect.innerHTML = '<option value="">Select a subnet...</option>';
            
            // Add subnets to dropdown
            data.data.forEach(subnet => {
                const option = document.createElement('option');
                option.value = subnet.id;
                option.textContent = subnet.displayName || subnet.id;
                if (subnet.cidrBlock) {
                    option.textContent += ` (${subnet.cidrBlock})`;
                }
                subnetSelect.appendChild(option);
            });
            
            // Restore saved subnet if exists
            const savedConfig = getConfiguration();
            if (savedConfig.subnetId) {
                subnetSelect.value = savedConfig.subnetId;
            }
        } else {
            subnetSelect.innerHTML = '<option value="">No subnets found</option>';
        }
    } catch (error) {
        console.error('Could not load subnets:', error);
        subnetSelect.innerHTML = '<option value="">Error loading subnets</option>';
    }
}

// Load subnets for CI create/edit modals
async function loadSubnetsForCI(compartmentId) {
    const subnetSelect = document.getElementById('ciSubnetId');
    
    if (!subnetSelect) {
        return;
    }
    
    if (!compartmentId) {
        subnetSelect.innerHTML = '<option value="">Select a compartment first...</option>';
        return;
    }
    
    try {
        subnetSelect.innerHTML = '<option value="">Loading subnets...</option>';
        
        const response = await fetch(buildOCIUrl('/api/oci/networking/subnets', { compartmentId }));
        const data = await response.json();
        
        if (data.success && data.data && data.data.length > 0) {
            // Clear existing options
            subnetSelect.innerHTML = '<option value="">Select a subnet...</option>';
            
            // Add subnets to dropdown
            data.data.forEach(subnet => {
                const option = document.createElement('option');
                option.value = subnet.id;
                option.textContent = subnet.displayName || subnet.id;
                if (subnet.cidrBlock) {
                    option.textContent += ` (${subnet.cidrBlock})`;
                }
                subnetSelect.appendChild(option);
            });
            
            // Preselect default subnet from config
            const config = getConfiguration();
            if (config.subnetId) {
                subnetSelect.value = config.subnetId;
            }
        } else {
            subnetSelect.innerHTML = '<option value="">No subnets found</option>';
        }
    } catch (error) {
        console.error('Could not load subnets:', error);
        subnetSelect.innerHTML = '<option value="">Error loading subnets</option>';
    }
}

// Load subnets for CI details edit mode
async function loadSubnetsForDetails(compartmentId, currentSubnetId, providedDefaultSubnetId = null) {
    const subnetSelect = document.getElementById('detailsSubnetId');
    
    if (!subnetSelect) {
        return;
    }
    
    if (!compartmentId) {
        subnetSelect.innerHTML = '<option value="">Select a compartment first...</option>';
        return;
    }
    
    try {
        subnetSelect.innerHTML = '<option value="">Loading subnets...</option>';
        
        const response = await fetch(buildOCIUrl('/api/oci/networking/subnets', { compartmentId }));
        const data = await response.json();
        
        if (data.success && data.data && data.data.length > 0) {
            // Clear existing options
            subnetSelect.innerHTML = '<option value="">Select a subnet...</option>';
            
            // Add subnets to dropdown
            data.data.forEach(subnet => {
                const option = document.createElement('option');
                option.value = subnet.id;
                option.textContent = subnet.displayName || subnet.id;
                if (subnet.cidrBlock) {
                    option.textContent += ` (${subnet.cidrBlock})`;
                }
                subnetSelect.appendChild(option);
            });
            
            // Ensure default subnet exists as an option
            // Preselect current subnet (the one used when CI was created)
            // For failed CIs without subnet, use default subnet from config
            const config = getConfiguration();
            const defaultSubnetId = providedDefaultSubnetId || config.defaultSubnetId || config.subnetId;
            const isFailed = currentEditingInstance?.lifecycleState === 'FAILED';
            const hasNoSubnet = !currentSubnetId || currentSubnetId === '' || currentSubnetId === null;
            
            console.log('loadSubnetsForDetails:', { 
                isFailed, 
                hasNoSubnet, 
                currentSubnetId, 
                defaultSubnetId: config.defaultSubnetId,
                lifecycleState: currentEditingInstance?.lifecycleState 
            });
            
            // Ensure default subnet exists as an option if we have one
            if (defaultSubnetId) {
                const existingDefault = subnetSelect.querySelector(`option[value="${defaultSubnetId}"]`);
                if (!existingDefault) {
                    const opt = document.createElement('option');
                    opt.value = defaultSubnetId;
                    opt.textContent = 'Default Subnet (from config)';
                    subnetSelect.appendChild(opt);
                    console.log('Added default subnet option:', defaultSubnetId);
                }
            }
            
            // Set the selected value after options are added
            let selected = false;
            if (currentSubnetId && currentSubnetId !== null && currentSubnetId !== '') {
                const option = subnetSelect.querySelector(`option[value="${currentSubnetId}"]`);
                if (option) {
                    subnetSelect.value = currentSubnetId;
                    selected = true;
                    console.log('Selected existing subnet:', currentSubnetId);
                }
            }
            
            // For failed CIs without subnet, preselect default subnet
            if (!selected && isFailed && hasNoSubnet && defaultSubnetId) {
                const defaultOption = subnetSelect.querySelector(`option[value="${defaultSubnetId}"]`);
                if (defaultOption) {
                    subnetSelect.value = defaultSubnetId;
                    // Verify the value was set
                    if (subnetSelect.value === defaultSubnetId) {
                        selected = true;
                        console.log('Selected default subnet for failed CI:', defaultSubnetId);
                    } else {
                        console.error('Failed to set subnet value, retrying...');
                        // Retry after a brief delay
                        setTimeout(() => {
                            subnetSelect.value = defaultSubnetId;
                            if (subnetSelect.value === defaultSubnetId) {
                                console.log('Successfully set subnet value on retry');
                            }
                        }, 100);
                    }
                } else {
                    console.warn('Default subnet option not found after adding:', defaultSubnetId);
                }
            }
            
            // Fallback to default subnet if available and nothing selected
            if (!selected && defaultSubnetId) {
                const defaultOption = subnetSelect.querySelector(`option[value="${defaultSubnetId}"]`);
                if (defaultOption) {
                    subnetSelect.value = defaultSubnetId;
                    if (subnetSelect.value === defaultSubnetId) {
                        selected = true;
                        console.log('Selected default subnet as fallback:', defaultSubnetId);
                    }
                }
            }
            
            // If still nothing selected, disable the placeholder option to force a choice
            const firstOption = subnetSelect.querySelector('option[value=""]');
            if (firstOption) {
                firstOption.disabled = true;
                firstOption.textContent = 'Select a subnet (required)';
            }
            
            console.log('Final subnet selection:', subnetSelect.value, 'selected:', selected, 'required:', subnetSelect.required);
            
            // Force validation - trigger change event to ensure form validation works
            subnetSelect.dispatchEvent(new Event('change', { bubbles: true }));
            subnetSelect.dispatchEvent(new Event('input', { bubbles: true }));
            
            // If nothing selected after all attempts, focus the dropdown
            if (!subnetSelect.value || subnetSelect.value === '') {
                subnetSelect.focus();
            }
        } else {
            subnetSelect.innerHTML = '<option value="">No subnets found</option>';
        }
    } catch (error) {
        console.error('Could not load subnets:', error);
        subnetSelect.innerHTML = '<option value="">Error loading subnets</option>';
    }
}

function showNotification(message, type = 'info', duration = null) {
    let alertClass;
    if (type === 'success') {
        alertClass = 'alert-success';
    } else if (type === 'error') {
        alertClass = 'alert-danger';
    } else if (type === 'warning') {
        alertClass = 'alert-warning';
    } else {
        alertClass = 'alert-info';
    }
    
    // Default durations: warnings stay longer (15s), others default to 3s
    const defaultDuration = type === 'warning' ? 15000 : 3000;
    const timeoutDuration = duration !== null ? duration : defaultDuration;
    
    const notification = document.createElement('div');
    notification.className = `alert ${alertClass} alert-dismissible fade show position-fixed top-0 start-50 translate-middle-x mt-3`;
    notification.style.zIndex = '9999';
    notification.innerHTML = `
        ${message}
        <button type="button" class="btn-close" data-bs-dismiss="alert"></button>
    `;
    document.body.appendChild(notification);
    
    // Store reference to warning notifications so they can be dismissed when exiting edit mode
    if (type === 'warning') {
        warningNotificationElement = notification;
    }
    
    if (timeoutDuration > 0) {
        setTimeout(() => {
            notification.remove();
            // Clear reference if it was the warning notification
            if (notification === warningNotificationElement) {
                warningNotificationElement = null;
            }
        }, timeoutDuration);
    }

    return notification;
}

// Check server health
async function checkServerStatus() {
    try {
        const response = await fetch('/api/health');
        const data = await response.json();
        
        const statusAlert = document.getElementById('statusAlert');
        statusAlert.className = 'alert alert-success';
        statusAlert.textContent = `✅ ${data.message} - ${data.status}`;
    } catch (error) {
        const statusAlert = document.getElementById('statusAlert');
        statusAlert.className = 'alert alert-danger';
        statusAlert.textContent = '❌ Server is not responding';
        console.error('Error:', error);
    }
}

// Helper function to build query string with configuration
function buildQueryString(additionalParams = {}, configOverride = null) {
    const config = configOverride || getConfiguration();
    const params = new URLSearchParams();
    const hasAdditionalParam = (key) => Object.prototype.hasOwnProperty.call(additionalParams, key);
    const appendIfPresent = (key, value) => {
        if (value !== undefined && value !== null && value !== '') {
            params.append(key, value);
        }
    };
    
    appendIfPresent('compartmentId', hasAdditionalParam('compartmentId') ? additionalParams.compartmentId : config.compartmentId);
    appendIfPresent('namespace', hasAdditionalParam('namespace') ? additionalParams.namespace : config.namespace);
    appendIfPresent('region', hasAdditionalParam('region') ? additionalParams.region : config.region);
    appendIfPresent('configPath', hasAdditionalParam('configPath') ? additionalParams.configPath : (config.ociConfigFile || '~/.oci/config'));
    appendIfPresent('profile', hasAdditionalParam('profile') ? additionalParams.profile : (config.ociConfigProfile || 'DEFAULT'));
    
    // Add any additional parameters
    Object.keys(additionalParams).forEach(key => {
        if (key === 'compartmentId' || key === 'namespace' || key === 'region' || key === 'configPath' || key === 'profile') return;
        appendIfPresent(key, additionalParams[key]);
    });
    
    return params.toString();
}

function buildOCIUrl(path, additionalParams = {}, configOverride = null) {
    const queryString = buildQueryString(additionalParams, configOverride);
    return queryString ? `${path}?${queryString}` : path;
}

function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containerInstanceMatchesProjectName(instance, projectName) {
    return ProjectInstances.matchesName(instance, projectName);
}

function filterContainerInstancesForProject(instances, projectName) {
    return ProjectInstances.filter(instances, projectName);
}

function isDeletedContainerInstance(instance) {
    return String(instance.lifecycleState || '').toUpperCase() === 'DELETED';
}

function isCurrentContainerInstancesLoad(loadId, config) {
    const activeConfig = getConfiguration();
    return loadId === containerInstancesLoadSequence
        && activeConfig.projectName === config.projectName
        && activeConfig.compartmentId === config.compartmentId
        && activeConfig.region === config.region
        && activeConfig.ociConfigFile === config.ociConfigFile
        && activeConfig.ociConfigProfile === config.ociConfigProfile;
}

function getContainerInstancesStateScope(config) {
    return JSON.stringify({
        projectName: config.projectName || '',
        compartmentId: config.compartmentId || '',
        region: config.region || '',
        ociConfigFile: config.ociConfigFile || '',
        ociConfigProfile: config.ociConfigProfile || ''
    });
}

// Load and display container instances
async function loadContainerInstances(showSpinner = false, configOverride = null) {
    if (typeof refreshApiGatewayLinks === 'function') void refreshApiGatewayLinks();
    const config = configOverride || getConfiguration();
    const scope = JSON.stringify({ configId: configurationState.id, state: getContainerInstancesStateScope(config) });
    // List/detail hydration may take longer than the polling interval. Join it
    // rather than invalidating its render on every background refresh.
    if (!showSpinner && pendingContainerInstancesLoad?.scope === scope) return pendingContainerInstancesLoad.promise;
    const flight = { scope };
    pendingContainerInstancesLoad = flight;
    flight.promise = performContainerInstancesLoad(showSpinner, configOverride).finally(() => {
        if (pendingContainerInstancesLoad === flight) pendingContainerInstancesLoad = null;
    });
    return flight.promise;
}

async function performContainerInstancesLoad(showSpinner = false, configOverride = null) {
    const contentDiv = document.getElementById('containerInstancesContent');
    const config = configOverride || getConfiguration();
    void refreshRollingUpdateNotice();
    if (configOverride && !isCurrentContainerInstancesLoad(containerInstancesLoadSequence, config)) return;
    const loadId = ++containerInstancesLoadSequence;
    const canRender = () => isCurrentContainerInstancesLoad(loadId, config);
    const stateScope = getContainerInstancesStateScope(config);

    // Instance lifecycle state comparisons are valid only within one selected
    // configuration. Switching configuration must render its own table even
    // if OCI happens to return unchanged lifecycle states from a previous
    // configuration.
    if (containerInstancesStateScope !== stateScope) {
        previousInstanceStates.clear();
        containerInstancesStateScope = stateScope;
    }
    
    if (!config.compartmentId) {
        if (canRender()) contentDiv.innerHTML = '<p class="text-muted">Compartment ID is required. Please configure it first.</p>';
        return;
    }
    
    if (!config.projectName) {
        if (canRender()) contentDiv.innerHTML = '<p class="text-muted">CI name is required. Please configure it first.</p>';
        return;
    }
    
    // Show spinner if requested
    if (showSpinner && canRender()) {
        contentDiv.innerHTML = '<div class="text-center"><div class="spinner-border text-primary" role="status"><span class="visually-hidden">Loading...</span></div><p class="text-muted mt-2">Loading container instances...</p></div>';
    }
    
    try {
        const params = buildQueryString({ configId: configurationState.id }, config);
        const response = await fetch(`/api/oci/container-instances?${params}`);
        const data = await response.json();
        if (!canRender()) return;
        
        if (data.success && data.data && data.data.length > 0) {
            const matchingInstances = filterContainerInstancesForProject(data.data, config.projectName);
            void refreshDeploymentBalancers(matchingInstances, canRender);
            
            if (matchingInstances.length > 0) {
                // Store the count of unique display names (including deleted) for default CI name
                // Multiple CIs with the same name count as 1
                const uniqueNames = new Set(matchingInstances.filter(instance => instance.freeformTags?.ciComposeRole !== 'child')
                    .map(instance => instance.displayName || ''));
                containerInstancesCount = uniqueNames.size;
                
                // Sort by creation date (most recent first). Deleted filtering and display limit
                // happen after sorting so deleted items cannot hide active instances.
                const sortedInstances = matchingInstances
                    .sort((a, b) => {
                        const dateA = a.timeCreated ? new Date(a.timeCreated).getTime() : 0;
                        const dateB = b.timeCreated ? new Date(b.timeCreated).getTime() : 0;
                        return dateB - dateA; // Descending order (newest first)
                    });
                
                // Skip fetching details on initial load to avoid rate limiting
                // Details will be fetched when user clicks on an instance
                // Only check states from the list response (may not be 100% accurate but avoids extra API calls)
                const instancesWithDetails = sortedInstances;
                
                // Check if any instance states have changed
                let hasStateChange = previousInstanceStates.size !== instancesWithDetails.length;
                const currentStates = new Map();
                
                instancesWithDetails.forEach(instance => {
                    const currentState = (instance.lifecycleState || 'UNKNOWN') + (instance.replacementOperation ? `:${instance.replacementOperation.id}:${instance.replacementOperation.status}:${instance.replacementOperation.phase}` : '') + (instance.gatewayOperation ? `:gateway:${instance.gatewayOperation.status}` : '');
                    currentStates.set(instance.id, currentState);
                    const previousState = previousInstanceStates.get(instance.id);
                    if (previousState !== currentState) {
                        hasStateChange = true;
                    }
                });
                
                // A failed request leaves an error alert in the table. Render the
                // next successful response even when OCI lifecycle states have
                // not changed, otherwise a recovered server can leave stale
                // "Failed to fetch" content visible indefinitely.
                const hasVisibleLoadError = contentDiv.querySelector('.alert-danger') !== null;

                // Only update the display if there's a state change, if this is
                // the first load, or if a previous request rendered an error.
                if (showSpinner || hasStateChange || previousInstanceStates.size === 0 || hasVisibleLoadError) {
                    // Commit the cache only after the matching table was painted.
                    // A discarded/failed render must be retried even if the next
                    // OCI response contains exactly the same lifecycle states.
                    const rendered = await displayContainerInstancesWithDetails(instancesWithDetails, loadId, config);
                    if (rendered && canRender()) previousInstanceStates = currentStates;
                }
                // If no state change, silently skip the update to avoid unnecessary DOM manipulation
            } else {
                containerInstancesCount = 0;
                // Always update the message with the current CI name
                    if (canRender()) contentDiv.innerHTML = `<p class="text-muted">No container instances found matching CI name "${config.projectName}".</p>`;
            }
        } else {
            containerInstancesCount = 0;
            void refreshDeploymentBalancers([], canRender);
            // Only update if content div is empty or shows error
            if (canRender() && contentDiv.innerHTML.includes('No container instances found.') === false) {
                contentDiv.innerHTML = '<p class="text-muted">No container instances found.</p>';
            }
        }
    } catch (error) {
        console.error('Error loading container instances:', error);
        if (canRender()) contentDiv.innerHTML = `<div class="alert alert-danger">Error loading container instances: ${error.message}</div>`;
    }
}

async function displayContainerInstancesWithDetails(instances, loadId = null, config = null) {
    const contentDiv = document.getElementById('containerInstancesContent');
    const canRender = () => loadId === null || isCurrentContainerInstancesLoad(loadId, config);
    if (!canRender()) return false;
    const totalMatchingInstances = instances.length;
    const hiddenDeletedCount = showDeletedCIs ? 0 : instances.filter(isDeletedContainerInstance).length;
    
    // Filter out DELETED instances if toggle is off
    let instancesToDisplay = instances;
    if (!showDeletedCIs) {
        instancesToDisplay = instances.filter(instance => !isDeletedContainerInstance(instance));
    }

    instancesToDisplay = instancesToDisplay.slice(0, 10);
    
    if (instancesToDisplay.length === 0) {
        if (!canRender()) return false;
        if (instances.length > 0 && !showDeletedCIs) {
            contentDiv.innerHTML = '<p class="text-muted">No container instances to display (deleted instances are hidden).</p>';
        } else {
            contentDiv.innerHTML = '<p class="text-muted">No container instances to display.</p>';
        }
        return true;
    }
    
    // Fetch instance details first to get vnicId, then fetch VNIC details for IPs
    // Throttle to avoid rate limiting: process 2 at a time with 300ms delay
    const instancesWithDetails = await throttleApiCalls(
        instancesToDisplay,
        2, // batch size (smaller to reduce load)
        300, // delay between batches in ms
        async (instance) => {
            // First, fetch instance details to get vnicId if not in list response
            let vnicId = null;
            if (instance.vnics && instance.vnics.length > 0) {
                vnicId = instance.vnics[0].vnicId || instance.vnics[0].id;
            }
            
            // If vnicId not in list response, fetch instance details
            if (!vnicId && instance.id) {
                try {
                    const instanceResponse = await fetch(buildOCIUrl(`/api/oci/container-instances/${instance.id}`, {}, config));
                    const instanceData = await instanceResponse.json();
                    if (instanceData.success && instanceData.data && instanceData.data.vnics && instanceData.data.vnics.length > 0) {
                        vnicId = instanceData.data.vnics[0].vnicId || instanceData.data.vnics[0].id;
                        // Update instance with vnics from detail response
                        if (!instance.vnics) {
                            instance.vnics = instanceData.data.vnics;
                        } else if (instanceData.data.vnics[0].vnicId) {
                            instance.vnics[0].vnicId = instanceData.data.vnics[0].vnicId;
                        }
                        // Also get containers from detail response if not in list
                        if (!instance.containers && instanceData.data.containers) {
                            instance.containers = instanceData.data.containers;
                        }
                    }
                } catch (instanceError) {
                    console.error(`Error fetching instance details for ${instance.id}:`, instanceError);
                }
            }
            
            // Now fetch VNIC details to get IPs
            if (vnicId) {
                try {
                    const vnicResponse = await fetch(buildOCIUrl(`/api/oci/networking/vnics/${vnicId}`, {}, config));
                    const vnicData = await vnicResponse.json();
                    const vnic = vnicData.vnic || vnicData.data;
                    if (vnic) {
                        // Initialize vnics array if needed
                        if (!instance.vnics || instance.vnics.length === 0) {
                            instance.vnics = [{}];
                        }
                        // Add private IP
                        if (vnic.privateIp) {
                            instance.vnics[0].privateIp = vnic.privateIp;
                        } else if (vnic.privateIpAddress) {
                            instance.vnics[0].privateIp = vnic.privateIpAddress;
                        }
                        // Add public IP
                        if (vnic.publicIp) {
                            instance.vnics[0].publicIp = vnic.publicIp;
                        } else if (vnic.publicIpAddress) {
                            instance.vnics[0].publicIp = vnic.publicIpAddress;
                        }
                    }
                } catch (vnicError) {
                    console.error(`Error fetching VNIC details for ${vnicId}:`, vnicError);
                }
            }
            return instance;
        }
    );
    
    if (!canRender()) return false;
    let html = `<p class="text-muted mb-3">Showing ${instancesWithDetails.length} of ${totalMatchingInstances} container instance(s)`;
    if (hiddenDeletedCount > 0) {
        html += ` (${hiddenDeletedCount} deleted hidden)`;
    }
    html += `</p>`;
    html += '<div class="table-responsive"><table class="table table-hover">';
    html += '<thead class="table-light"><tr><th>State</th><th>Name</th><th>IP Address</th><th>Containers</th><th>Created</th></tr></thead>';
    html += '<tbody>';
    
    instancesWithDetails.forEach(instance => {
        // Get private and public IP from vnics[0] - should be populated from VNIC detail fetch above
        let privateIp = 'N/A';
        let publicIp = 'N/A';
        if (instance.vnics && instance.vnics.length > 0) {
            const vnic = instance.vnics[0];
            privateIp = vnic.privateIp || vnic.privateIpAddress || 'N/A';
            publicIp = vnic.publicIp || vnic.publicIpAddress || 'N/A';
        }
        
        // Format IP display: show both private and public if available
        let ipDisplay = privateIp;
        if (publicIp !== 'N/A' && publicIp) {
            ipDisplay = `${privateIp} / ${publicIp}`;
        }
        
        // Show all containers - first try from instance.containers, then fall back to tags
        const freeformTags = instance.freeformTags || {};
        const containers = instance.containers || [];
        const containersList = [];
        
        // First, try to get containers from instance.containers array
        if (containers.length > 0) {
            // Containers are in the response, show all and append port from tags if available
            containers.forEach(container => {
                const containerName = container.displayName || container.name || 'N/A';
                // Look for port in freeformTags using container name as key
                const port = ContainerPortTags.port(freeformTags, containerName);
                if (port && /^\d+$/.test(port)) {
                    containersList.push({ name: containerName, port: port });
                } else {
                    // If no port found in tags, just show container name
                    containersList.push({ name: containerName, port: null });
                }
            });
        }
        
        // Also parse containers from tags (in case containers array is empty or missing)
        // This ensures we show all containers even if list response doesn't include them
        Object.entries(freeformTags).forEach(([key, value]) => {
            // Skip 'volumes' tag, only process container name -> port mappings
            if (key !== 'volumes' && typeof value === 'string' && /^\d+$/.test(value)) {
                // Only add if not already in list (avoid duplicates)
                const exists = containersList.some(c => c.name === key || ContainerPortTags.key(c.name) === key);
                if (!exists) {
                    containersList.push({ name: ContainerPortTags.name(key), port: value });
                }
            }
        });
        
        // Build containers display with links when public IP and port exist
        let containersDisplay = 'N/A';
        if (containersList.length > 0) {
            const hasPublicIp = publicIp !== 'N/A' && publicIp && publicIp.trim() !== '';
            const containerElements = containersList.map(container => {
                const containerName = escapeHtml(container.name);
                if (hasPublicIp && container.port) {
                    // Create link in form http://public_ip:port
                    const url = `http://${publicIp}:${container.port}`;
                    return `<a href="${url}" target="_blank" onclick="event.stopPropagation();" class="text-decoration-none">${containerName}:${container.port}</a>`;
                } else if (container.port) {
                    // Has port but no public IP, show as text
                    return `${containerName}:${container.port}`;
                } else {
                    // No port, just show name
                    return containerName;
                }
            });
            containersDisplay = containerElements.join(', ');
        }
        
        html += '<tr style="cursor: pointer;" onclick="withModalWaitCursor(showContainerInstanceDetails, \'' + instance.id + '\')">';
        const operation = instance.replacementOperation;
        const operationLabel = operation?.status === 'failed' ? 'Update failed — see server log'
            : ({ creating: 'Creating replacement', deleting: 'Removing original CI' })[operation?.phase];
        const operationBadge = operationLabel ? `<div class="mt-1"><span class="badge bg-${operation.status === 'failed' ? 'danger' : 'info text-dark'}">${operationLabel}</span></div>` : '';
        const gatewayStatus = instance.gatewayOperation?.status;
        const gatewayBadge = ['running', 'failed'].includes(gatewayStatus) ? `<div class="mt-1"><span class="badge bg-${gatewayStatus === 'failed' ? 'danger' : 'info text-dark'}">${gatewayStatus === 'failed' ? 'Gateway failed — see server log' : 'Configuring Gateway'}</span></div>` : '';
        html += `<td>${getStateBadgeHtml(instance.lifecycleState)}${operationBadge}${gatewayBadge}</td>`;
        const groupRole = instance.freeformTags?.ciComposeGroup ? instance.freeformTags.ciComposeRole : null;
        const roleLabel = groupRole === 'master' ? '<div class="mt-1"><span class="badge bg-info text-dark">Master</span></div>'
            : groupRole === 'child' ? '<div class="mt-1"><span class="badge bg-secondary">Replica</span></div>' : '';
        html += `<td><strong>${instance.displayName || 'N/A'}</strong>${roleLabel}</td>`;
        html += `<td>${ipDisplay}</td>`;
        html += `<td><small>${containersDisplay}</small></td>`;
        html += `<td>${instance.timeCreated ? new Date(instance.timeCreated).toLocaleString() : 'N/A'}</td>`;
        html += '</tr>';
    });
    
    html += '</tbody></table></div>';
    if (!canRender()) return false;
    contentDiv.innerHTML = html;
    return true;
}

// Toggle function to show/hide deleted container instances
function toggleDeletedCIs() {
    const toggle = document.getElementById('showDeletedToggle');
    if (toggle) {
        showDeletedCIs = toggle.checked;
        // Force reload by clearing previous states to trigger display update
        previousInstanceStates.clear();
        // Reload container instances to apply the filter with spinner
        loadContainerInstances(true);
    }
}

let pendingModalOpens = 0;
async function withModalWaitCursor(openModal, ...args) {
    const root = document.documentElement;
    pendingModalOpens++;
    root.classList.add('modal-opening');
    try {
        return await openModal(...args);
    } finally {
        if (--pendingModalOpens === 0) root.classList.remove('modal-opening');
    }
}

async function showContainerInstanceDetails(instanceId) {
    const modalElement = document.getElementById('containerInstanceModal');
    const modal = bootstrap.Modal.getInstance(modalElement) || new bootstrap.Modal(modalElement);
    const detailsDiv = document.getElementById('containerInstanceDetails');
    const openSequence = ++containerDetailsOpenSequence;
    const scope = getContainerInstancesStateScope(getConfiguration());
    const canOpen = () => openSequence === containerDetailsOpenSequence && currentModalInstanceId === instanceId && scope === getContainerInstancesStateScope(getConfiguration());
    
    // Track which instance is currently being viewed
    currentModalInstanceId = instanceId;

    // Populate all details, including autoscaling, before showing the modal.
    detailsDiv.innerHTML = '<p class="text-muted">Loading container instance details...</p>';
    await refreshContainerInstanceModal(instanceId, canOpen);
    if (!canOpen()) return;
    
    // Clean up any existing interval when modal closes
    modalElement.addEventListener('hidden.bs.modal', function() {
        const existingIntervalId = modalElement.getAttribute('data-refresh-interval-id');
        if (existingIntervalId) {
            clearInterval(parseInt(existingIntervalId));
            modalElement.removeAttribute('data-refresh-interval-id');
        }
        currentModalInstanceId = null;
        exitEditMode(); // Exit edit mode and reset flags when modal closes
        editingDetailsContext = null;
        
        // Dismiss warning notification if it exists
        if (warningNotificationElement) {
            warningNotificationElement.remove();
            warningNotificationElement = null;
        }
    }, { once: true });
    
    // Set up interval to refresh modal content based on config
    const config = getConfiguration();
    const autoReloadTime = config.autoReloadTime !== undefined ? config.autoReloadTime : 5;
    
    let modalRefreshInterval = null;
    if (autoReloadTime > 0) {
        modalRefreshInterval = setInterval(async () => {
            const modalInstance = bootstrap.Modal.getInstance(modalElement);
            // Only refresh if modal is still open, viewing the same instance, and not in edit mode
            if (modalInstance && modalElement.classList.contains('show') && currentModalInstanceId === instanceId && !isInEditMode) {
                await refreshContainerInstanceModal(instanceId);
            } else {
                // Modal closed, clear interval
                if (modalRefreshInterval) {
                    clearInterval(modalRefreshInterval);
                }
                currentModalInstanceId = null;
            }
        }, autoReloadTime * 1000);
    }
    
    // Store interval ID so we can clear it when modal closes
    if (modalRefreshInterval) {
        modalElement.setAttribute('data-refresh-interval-id', modalRefreshInterval);
    }
    
    modal.show();
}

// Helper function to refresh container instance modal content
async function refreshContainerInstanceModal(instanceId, canRender = () => currentModalInstanceId === instanceId) {
    // Don't refresh if we're in edit mode to prevent resetting the page
    if (isInEditMode || !canRender()) {
        return;
    }
    
    const detailsDiv = document.getElementById('containerInstanceDetails');
    
    try {
        const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${instanceId}`, { configId: configurationState.id }));
        const data = await response.json();
        if (!canRender()) return;
        
        if (data.success && data.data) {
            const instanceDetails = data.data;
            
            // If we have a VNIC ID, fetch VNIC details to get private IP, public IP, and subnet ID
            // Add delay to avoid rate limiting
            if (instanceDetails.vnics && instanceDetails.vnics.length > 0 && instanceDetails.vnics[0].vnicId) {
                await delay(100); // Small delay before VNIC call
                try {
                    const vnicId = instanceDetails.vnics[0].vnicId;
                    const vnicResponse = await fetch(buildOCIUrl(`/api/oci/networking/vnics/${vnicId}`));
                    const vnicData = await vnicResponse.json();
                    // Try vnic property first, then fallback to data
                    const vnic = vnicData.vnic || vnicData.data;
                    if (vnic) {
                        const privateIp = vnic.privateIp;
                        if (privateIp) {
                            // Add private IP to the vnic object
                            instanceDetails.vnics[0].privateIp = privateIp;
                        }
                        // Add public IP to the vnic object if it exists
                        if (vnic.publicIp) {
                            instanceDetails.vnics[0].publicIp = vnic.publicIp;
                        }
                        // Get subnet ID from VNIC
                        if (vnic.subnetId) {
                            instanceDetails.subnetId = vnic.subnetId;
                        }
                    }
                } catch (vnicError) {
                    console.error(`Error fetching VNIC details for ${instanceDetails.vnics[0].vnicId}:`, vnicError);
                }
            }
            
            // Fetch subnet details to get subnet name
            // Add delay to avoid rate limiting
            if (instanceDetails.subnetId) {
                await delay(100); // Small delay before subnet call
                try {
                    const subnetResponse = await fetch(buildOCIUrl('/api/oci/networking/subnets', { subnetId: instanceDetails.subnetId }));
                    const subnetData = await subnetResponse.json();
                    if (subnetData.success && subnetData.data) {
                        instanceDetails.subnetName = subnetData.data.displayName || subnetData.data.name;
                    }
                } catch (subnetError) {
                    console.error(`Error fetching subnet details for ${instanceDetails.subnetId}:`, subnetError);
                }
            }
            
            // Fetch compartment details to get compartment name
            // Add delay to avoid rate limiting
            if (instanceDetails.compartmentId) {
                await delay(100); // Small delay before compartment call
                try {
                    const compartmentResponse = await fetch(buildOCIUrl(`/api/oci/compartments/${instanceDetails.compartmentId}`));
                    const compartmentData = await compartmentResponse.json();
                    if (compartmentData.success && compartmentData.data) {
                        instanceDetails.compartmentName = compartmentData.data.name;
                    }
                } catch (compartmentError) {
                    console.error(`Error fetching compartment details for ${instanceDetails.compartmentId}:`, compartmentError);
                }
            }
            
            // The container instance details should already include full container information
            // But if containers only have id and displayName, try fetching details for each
            if (instanceDetails.containers && instanceDetails.containers.length > 0) {
                // Check if containers already have full details (imageUrl, resourceConfig, etc.)
                const firstContainer = instanceDetails.containers[0];
                const hasFullDetails = firstContainer.imageUrl || (firstContainer.resourceConfig && Object.keys(firstContainer.resourceConfig).length > 0);
                
                if (!hasFullDetails) {
                    // Need to fetch container details - containers use containerId, not id
                    // Throttle API calls to avoid rate limiting: process 2 at a time with 150ms delay
                    const containersWithDetails = await throttleApiCalls(
                        instanceDetails.containers,
                        2, // batch size
                        150, // delay between batches in ms
                        async (container) => {
                            const containerId = container.containerId || container.id;
                            if (containerId) {
                                try {
                                    const containerResponse = await fetch(buildOCIUrl(`/api/oci/containers/${containerId}`));
                                    const containerData = await containerResponse.json();
                                    
                                    if (containerData.success && containerData.data) {
                                        const containerDetails = containerData.data;
                                        
                                        // Merge the details with the original container to preserve displayName and containerId
                                        const merged = {
                                            ...container,
                                            ...containerDetails,
                                            displayName: container.displayName || containerDetails.displayName,
                                            containerId: containerId
                                        };
                                        
                                        return merged;
                                    }
                                } catch (containerError) {
                                    console.error(`Error fetching container details for ${containerId}:`, containerError);
                                }
                            }
                            return container; // Fallback to original container if fetch fails
                        }
                    );
                    instanceDetails.containers = containersWithDetails;
                }
            }
            
            // Double-check we're not in edit mode before refreshing (async operations might have completed after we entered edit mode)
            if (!isInEditMode && canRender()) {
                await displayContainerInstanceDetails(instanceDetails);
            }
        } else {
            if (canRender()) detailsDiv.innerHTML = '<div class="alert alert-danger">Error loading container instance details.</div>';
        }
    } catch (error) {
        console.error('Error fetching container instance details:', error);
        if (canRender()) detailsDiv.innerHTML = `<div class="alert alert-danger">Error: ${escapeHtml(error.message)}</div>`;
    }
}

// Store original instance data for edit operations
let currentEditingInstance = null;
// Track if we're in edit mode to prevent auto-refresh
let isInEditMode = false;
// Store reference to warning notification so it can be dismissed
let warningNotificationElement = null;

async function displayContainerInstanceDetails(instance) {
    // Don't rebuild the modal if we're in edit mode - this would reset all user changes
    if (isInEditMode) {
        return;
    }
    
    const detailsDiv = document.getElementById('containerInstanceDetails');
    
    // Store the original instance data for later use in save operation
    currentEditingInstance = {
        id: instance.id,
        displayName: instance.displayName,
        compartmentId: instance.compartmentId,
        subnetId: instance.subnetId,
        shape: instance.shape,
        shapeConfig: instance.shapeConfig,
        containerRestartPolicy: instance.containerRestartPolicy || 'NEVER',
        lifecycleState: instance.lifecycleState,
        freeformTags: instance.freeformTags || {},
        containers: instance.containers || [],
        volumes: instance.volumes || [],
        vnics: instance.vnics || []
    };
    
    const isAutoscalingReplica = instance.freeformTags?.ciComposeRole === 'child';
    const infoColumnClass = 'col-md-6 mb-4';
    let html = '<div class="row">';
    if (instance.freeformTags?.ciComposeRole === 'child') {
        html += '<div class="col-12 mb-3"><div class="alert alert-info mb-0">This is an auto-scaled replica. Edit the master deployment to change the application. Use Scale down to minimum in Load Balancer Details to remove excess replicas.</div></div>';
    }
    // Basic Information
    html += `<div class="${infoColumnClass}"><div class="border rounded p-3 h-100">`;
    html += '<h5 class="border-bottom pb-2 mb-3">Basic Information</h5>';
    html += '<dl class="row">';
    html += `<dt class="col-sm-4">Display Name:</dt><dd class="col-sm-8"><strong>${instance.displayName || 'N/A'}</strong></dd>`;
    html += `<dt class="col-sm-4">State:</dt><dd class="col-sm-8">${getStateBadgeHtml(instance.lifecycleState)}</dd>`;
    html += '</dl>';
    
    // Compact details section
    html += '<div class="mt-3 pt-3 border-top">';
    html += '<dl class="row small mb-0">';
    html += `<dt class="col-5 text-muted">Compartment:</dt><dd class="col-7">${instance.compartmentName || 'N/A'}</dd>`;
    html += `<dt class="col-5 text-muted">Created:</dt><dd class="col-7">${instance.timeCreated ? new Date(instance.timeCreated).toLocaleString() : 'N/A'}</dd>`;
    html += `<dt class="col-5 text-muted">Updated:</dt><dd class="col-7">${instance.timeUpdated ? new Date(instance.timeUpdated).toLocaleString() : 'N/A'}</dd>`;
    html += '</dl>';
    html += '</div>';
    
    html += '</div>';
    
    html += '</div>';

    // Network Information
    html += `<div class="${infoColumnClass}"><div class="border rounded p-3 h-100">`;
    html += '<h5 class="border-bottom pb-2 mb-3">Network Information</h5>';
    html += '<dl class="row">';
    if (instance.vnics && instance.vnics.length > 0) {
        const vnic = instance.vnics[0];
        const privateIp = vnic.privateIp || vnic.privateIpAddress || 'N/A';
        const publicIp = vnic.publicIp || vnic.publicIpAddress || 'N/A';
        html += `<dt class="col-sm-4">Private IP:</dt><dd class="col-sm-8">${privateIp}</dd>`;
        html += `<dt class="col-sm-4">Public IP:</dt><dd class="col-sm-8">${publicIp}</dd>`;
    }
    html += '</dl>';
    
    // Compact subnet and shape section
    html += '<div class="mt-3 pt-3 border-top">';
    html += '<dl class="row small mb-0">';
    html += `<dt class="col-5 text-muted">Subnet:</dt>`;
    html += `<dd class="col-7">`;
    html += `<span id="detailsSubnetDisplay">${instance.subnetName || 'N/A'}</span>`;
    html += `<select class="form-select form-select-sm" id="detailsSubnetId" style="display: none;" required>`;
    html += `<option value="">Loading subnets...</option>`;
    html += `</select></dd>`;
    html += `<dt class="col-5 text-muted">Shape:</dt><dd class="col-7">${instance.shape || 'N/A'}</dd>`;
    if (instance.shapeConfig) {
        const memoryValue = instance.shapeConfig.memoryInGBs || '16';
        const ocpusValue = instance.shapeConfig.ocpus || '1';
        
        // Architecture - read-only display (on top)
        const architectureValue = instance.freeformTags?.architecture || 'x86';
        html += `<dt class="col-5 text-muted">Architecture:</dt>`;
        html += `<dd class="col-7">${architectureValue}</dd>`;
        
        // OCPUs - show dropdown in edit mode, text in view mode
        html += `<dt class="col-5 text-muted">OCPUs:</dt>`;
        html += `<dd class="col-7">`;
        html += `<span id="detailsOcpusDisplay">${ocpusValue}</span>`;
        html += `<select class="form-select form-select-sm" id="detailsShapeOcpus" style="display: none;">`;
        if (architectureValue === 'ARM64') {
            // ARM64: 1-16
            for (let ocpu = 1; ocpu <= 16; ocpu++) {
                html += `<option value="${ocpu}" ${ocpusValue == ocpu.toString() ? 'selected' : ''}>${ocpu} OCPU</option>`;
            }
        } else {
            // x86: 1-8
            for (let ocpu = 1; ocpu <= 8; ocpu++) {
                html += `<option value="${ocpu}" ${ocpusValue == ocpu.toString() ? 'selected' : ''}>${ocpu} OCPU</option>`;
            }
        }
        html += `</select></dd>`;
        
        // Memory - show dropdown in edit mode, text in view mode
        html += `<dt class="col-5 text-muted">Memory:</dt>`;
        html += `<dd class="col-7">`;
        html += `<span id="detailsMemoryDisplay">${memoryValue} GB</span>`;
        html += `<select class="form-select form-select-sm" id="detailsShapeMemory" style="display: none;">`;
        if (architectureValue === 'ARM64') {
            // ARM64: 6 to 96 in increments of 6
            for (let mem = 6; mem <= 96; mem += 6) {
                html += `<option value="${mem}" ${memoryValue == mem.toString() ? 'selected' : ''}>${mem} GB</option>`;
            }
        } else {
            // x86: 16, 32, 64, 96, 128
            const x86MemoryOptions = [16, 32, 64, 96, 128];
            x86MemoryOptions.forEach(mem => {
                html += `<option value="${mem}" ${memoryValue == mem.toString() ? 'selected' : ''}>${mem} GB</option>`;
            });
        }
        html += `</select></dd>`;
    }
    html += '</dl>';
    html += '</div>';
    
    html += '</div>';
    
    html += '</div>';

    html += '</div>';

    // Parse freeformTags to extract volumes and port mappings
    const freeformTags = instance.freeformTags || {};
    let volumesList = [];
    const portMap = {}; // containerName -> port
    
    // Parse volumes tag (format: "name1:path1,name2:path2")
    if (freeformTags.volumes) {
        const volumesStr = freeformTags.volumes;
        volumesStr.split(',').forEach(volumeStr => {
            const parts = volumeStr.split(':');
            if (parts.length >= 2) {
                const name = parts[0].trim();
                const path = parts.slice(1).join(':'); // Handle paths that might contain ':'
                volumesList.push({ name, path });
            }
        });
    }
    
    // Parse port mappings (containerName -> port)
    Object.entries(freeformTags).forEach(([key, value]) => {
        if (key !== 'volumes' && typeof value === 'string' && /^\d+$/.test(value)) {
            // If value is a number (port), it's a container name -> port mapping
            portMap[ContainerPortTags.name(key)] = value;
        }
    });
    
    // Store ports data for this instance - initialize before containers table
    // First try to load from localStorage (if CI was edited before)
    let detailsPortsData = [];
    const config = getConfiguration();
    if (config.projectName) {
        const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
        detailsPortsData = existingData.ports || [];
    }
    
    // Merge with ports from portMap (tags) - add any missing ports
    const portsFromTags = new Set();
    Object.entries(portMap).forEach(([containerName, portNum]) => {
        portsFromTags.add(parseInt(portNum));
    });
    
    // Add any ports from tags that aren't already in detailsPortsData
    portsFromTags.forEach(portNum => {
        const exists = detailsPortsData.some(p => p.port === portNum);
        if (!exists) {
            detailsPortsData.push({
                port: portNum,
                name: null // We don't have port names in the tags, just numbers
            });
        }
    });
    
    html += '<div id="editAutoscalingSummary" class="alert alert-info" hidden></div>';
    // Containers Information
    html += '<div class="row">';
    html += '<div class="col-12 mb-4">';
    html += '<div class="d-flex justify-content-between align-items-center mb-3">';
    html += '<h5 class="border-bottom pb-2 mb-0">Containers</h5>';
    // CRUD buttons only visible in edit mode (controlled by isInEditMode flag) - grouped together
    html += '<div class="d-flex">';
    html += `<button class="btn btn-info btn-sm me-1" id="detailsAddContainerBtn" onclick="addContainerToDetails()" style="display: none;"><i class="bi bi-plus"></i> Add Container</button>`;
    html += `<button class="btn btn-secondary btn-sm me-1" id="detailsAddSidecarBtn" onclick="withModalWaitCursor(showAddSidecarModalToDetails)" style="display: none;"><i class="bi bi-plus"></i> Add Sidecar</button>`;
    html += '</div>';
    html += '</div>';
    
    // Store containers data for CRUD operations (convert to editable format)
    const recordedPrincipals = ContainerResourcePrincipals.read(freeformTags);
    const detailsContainersData = (instance.containers || []).map((container, idx) => {
        const containerName = container.displayName || container.name || 'N/A';
        const resourceConfig = container.resourceConfig || {};
        const memory = resourceConfig.memoryInGBs || resourceConfig.memoryLimitInGBs || 1;
        const vcpus = resourceConfig.vcpus || resourceConfig.vcpusLimit || 1;
        
        const portNum = ContainerPortTags.port(freeformTags, containerName) || null;
        const principalDisabled = ContainerResourcePrincipals.value({ ...container, displayName: containerName }, recordedPrincipals);
        return {
            index: idx,
            containerId: container.containerId || container.id, // Preserve containerId for logs
            displayName: containerName,
            imageUrl: container.imageUrl || container.image || container.imageName || 'N/A',
            isResourcePrincipalDisabled: principalDisabled === true || Object.hasOwn(recordedPrincipals, containerName) ? principalDisabled : undefined,
            resourceConfig: {
                memoryInGBs: memory,
                vcpus: vcpus
            },
            environmentVariables: container.environmentVariables || {},
            arguments: container.arguments || [],
            command: container.command || [],
            lifecycleState: container.lifecycleState,
            port: portNum ? portNum.toString() : null,
            portIndex: null // Will be set when editing if port matches a port in detailsPortsData
        };
    });
    
    // Store in data attribute for access by CRUD functions
    const containerInstanceId = instance.id;
    
    if (detailsContainersData.length > 0) {
        // Check if log column should be shown (need to check at least one container)
        const config = getConfiguration();
        const hasLogColumn = !isInEditMode && detailsContainersData.some(container => {
            const envVars = container.environmentVariables || {};
            return envVars.log_ocid && config.logGroupId;
        });
        
        // Image header spans 2 columns (Image + Actions/Log) to extend border to right edge
        // No separate Actions header - Image header covers both Image and Actions/Log columns
        const imageColspan = (isInEditMode || hasLogColumn) ? 2 : 1;
        
        html += '<table class="table table-sm" style="width: 100%; table-layout: auto;">';
        html += `<thead class="table-light"><tr><th>State</th><th>Name</th><th>Port</th><th colspan="${imageColspan}">Image</th></tr></thead>`;
        html += '<tbody id="detailsContainersTableBody">';
        
        detailsContainersData.forEach((container, idx) => {
            const containerName = container.displayName;
            
            // Store tooltip data in data attributes
            const envVars = container.environmentVariables || {};
            const cmd = container.command || [];
            const args = container.arguments || [];
            
            const envVarsJson = escapeHtmlAttribute(JSON.stringify(envVars));
            const cmdJson = escapeHtmlAttribute(JSON.stringify(cmd));
            const argsJson = escapeHtmlAttribute(JSON.stringify(args));
            
            html += `<tr class="container-row-hover" data-env-vars="${envVarsJson}" data-cmd="${cmdJson}" data-args="${argsJson}">`;
            
            // State - first column
            html += `<td style="border-bottom: 1px solid #dee2e6;">${getStateBadgeHtml(container.lifecycleState)}</td>`;
            
            // Container name with text-primary class
            html += `<td style="border-bottom: 1px solid #dee2e6;"><strong class="text-primary">${containerName}</strong></td>`;
            
            // Port - show "name(port)" or just "port" if name is empty
            let portDisplay = '-';
            if (container.port) {
                const portNum = parseInt(container.port);
                const portData = detailsPortsData.find(p => p.port === portNum);
                if (portData) {
                    portDisplay = portData.name && portData.name.trim() ? `${portData.name} (${portNum})` : `${portNum}`;
                } else {
                    portDisplay = `${portNum}`;
                }
            }
            html += `<td style="border-bottom: 1px solid #dee2e6;">${portDisplay}</td>`;
            
            // Image URL
            html += `<td style="border-bottom: 1px solid #dee2e6;"><code>${container.imageUrl}</code></td>`;
            
            // Actions column - only show CRUD buttons in edit mode
            html += `<td id="containerActions_${idx}" style="display: ${isInEditMode ? 'table-cell' : 'none'}; white-space: nowrap; text-align: right; border-bottom: 1px solid #dee2e6;">`;
            html += `<button class="btn btn-info btn-sm me-1" onclick="editContainerInDetails(${idx}, '${containerInstanceId}')">Edit</button>`;
            html += `<button class="btn btn-danger btn-sm" onclick="deleteContainerInDetails(${idx}, '${containerInstanceId}')">Delete</button>`;
            html += `</td>`;
            
            // Log button - only show in non-edit mode, if container has log_ocid env var, and log group is configured
            if (!isInEditMode) {
                const logOcid = envVars.log_ocid;
                const config = getConfiguration();
                if (logOcid && config.logGroupId) {
                    html += `<td style="white-space: nowrap;">`;
                    html += `<button class="btn btn-secondary btn-sm" onclick="showContainerLogs('${escapeHtml(logOcid)}', '${escapeHtml(containerName)}')" title="View container logs">`;
                    html += `<i class="bi bi-file-text"></i> Log`;
                    html += `</button>`;
                    html += `</td>`;
                } else if (hasLogColumn) {
                    // Add empty cell to maintain column alignment if log column exists but this container doesn't have logs
                    html += `<td></td>`;
                }
            }
            
            html += '</tr>';
        });
        
        html += '</tbody></table>';
    } else {
        html += '<p class="text-muted">No containers found.</p>';
        html += '<tbody id="detailsContainersTableBody"></tbody>';
    }
    
    // Store containers data globally for this instance
    window[`detailsContainers_${containerInstanceId}`] = detailsContainersData;
    
    // Initialize hover tooltips for container rows
    setTimeout(() => {
        initializeContainerTooltips();
    }, 100);
    
    // Store ports data globally for this instance (already initialized above)
    window[`detailsPorts_${containerInstanceId}`] = detailsPortsData;
    
    // Also load volumes from localStorage if available
    if (config.projectName) {
        const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
        if (existingData.volumes && existingData.volumes.length > 0) {
            // Use volumes from localStorage (they may have been edited previously)
            const mergedVolumes = existingData.volumes.map((v, idx) => ({
                index: idx,
                name: v.name || '',
                path: v.path || ''
            }));
            window[`detailsVolumes_${containerInstanceId}`] = mergedVolumes;
            // Update the volumes list used in display
            volumesList = existingData.volumes.map(v => ({ name: v.name || '', path: v.path || '' }));
        }
    }

    let detailsFileStoragesData = [];
    if (config.projectName) {
        const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
        detailsFileStoragesData = (existingData.fileStorages || []).map((fileStorage) => ({ ...fileStorage }));
    }
    window[`detailsFileStorages_${containerInstanceId}`] = detailsFileStoragesData;
    
    html += '</div>';
    html += '</div>';
    
    // Volumes Information
    html += '<div class="row mt-3">';
    html += '<div class="col-12 mb-4">';
    html += '<div class="d-flex justify-content-between align-items-center mb-3">';
    html += '<h5 class="border-bottom pb-2 mb-0">Volumes</h5>';
    // CRUD buttons only visible in edit mode
    html += `<button class="btn btn-success btn-sm" id="detailsAddVolumeBtn" onclick="addVolumeToDetails('${containerInstanceId}')" style="display: none;"><i class="bi bi-plus"></i> Add Volume</button>`;
    html += '</div>';
    html += '<p class="text-muted small mb-2">Volumes are accessible to all containers in the deployment via their mounted paths.</p>';
    
    // Store volumes data for CRUD operations
    // volumesList was potentially updated above from localStorage
    const detailsVolumesData = volumesList.map((volume, idx) => ({
        index: idx,
        name: volume.name || '',
        path: volume.path || ''
    }));
    
    window[`detailsVolumes_${containerInstanceId}`] = detailsVolumesData;
    
    if (detailsVolumesData.length > 0) {
        html += '<div class="table-responsive"><table class="table table-sm">';
        // Path header spans over Actions column (always, since Actions column always exists in view mode too)
        html += `<thead class="table-light"><tr><th>Name</th><th colspan="2">Path</th></tr></thead>`;
        html += '<tbody id="detailsVolumesTableBody_' + containerInstanceId + '">';
        
        detailsVolumesData.forEach((volume, idx) => {
            html += '<tr>';
            html += `<td style="border-bottom: 1px solid #dee2e6;">${volume.name || '-'}</td>`;
            html += `<td style="border-bottom: 1px solid #dee2e6;"><code>${volume.path || 'N/A'}</code></td>`;
            // Actions column - only show CRUD buttons in edit mode
            html += `<td id="volumeActions_${idx}" style="display: none; border-bottom: 1px solid #dee2e6;">`;
            html += `<button class="btn btn-success btn-sm me-1" onclick="editVolumeInDetails(${idx}, '${containerInstanceId}')"><i class="bi bi-pencil"></i></button>`;
            html += `<button class="btn btn-danger btn-sm" onclick="deleteVolumeInDetails(${idx}, '${containerInstanceId}')"><i class="bi bi-trash"></i></button>`;
            html += `</td>`;
            html += '</tr>';
        });
        
        html += '</tbody></table></div>';
    } else {
        html += '<p class="text-muted">No volumes found.</p>';
        html += '<tbody id="detailsVolumesTableBody_' + containerInstanceId + '"></tbody>';
    }
    
    html += '</div>';
    html += '</div>';

    // File Systems Information
    html += '<div class="row mt-3">';
    html += '<div class="col-12 mb-4">';
    html += '<div class="d-flex justify-content-between align-items-center mb-3">';
    html += '<h5 class="border-bottom pb-2 mb-0">File Systems</h5>';
    html += `<button class="btn btn-success btn-sm" id="detailsAddFileSystemBtn" onclick="withModalWaitCursor(addFileSystemToDetails, '${containerInstanceId}')" style="display: none;"><i class="bi bi-plus"></i> Add File System</button>`;
    html += '</div>';
    html += '<p class="text-muted small mb-2">OCI File Storage exports are mounted into the containers through their mount paths.</p>';
    html += '<div class="table-responsive"><table class="table table-sm">';
    html += '<thead class="table-light"><tr><th>Name</th><th>Mount Path</th><th colspan="2">Export</th></tr></thead>';
    html += '<tbody id="detailsFileSystemsTableBody_' + containerInstanceId + '">';

    if (detailsFileStoragesData.length > 0) {
        html += detailsFileStoragesData.map((fileStorage, idx) => renderDetailsFileSystemRow(fileStorage, idx, containerInstanceId)).join('');
    } else {
        html += '<tr><td colspan="4" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No file systems</td></tr>';
    }

    html += '</tbody></table></div>';
    html += '</div>';
    html += '</div>';
    
    // Edit, Save, Cancel, Restart, Delete, and Close buttons
    const isDeleted = (instance.lifecycleState || '').toUpperCase() === 'DELETED';
    const canEdit = instance.lifecycleState !== 'UPDATING' && instance.lifecycleState !== 'CREATING' && instance.lifecycleState !== 'DELETING' && instance.lifecycleState !== 'DELETED';
    const editDisabledAttr = canEdit ? '' : 'disabled';
    // Deleted standalone instances can be restored; managed groups cannot be restored individually.
    // For active CIs, enable restart if not in a transitional state
    const canRestart = instance.freeformTags?.ciComposeGroup && isDeleted ? false : isDeleted ? true : (instance.lifecycleState !== 'UPDATING' && instance.lifecycleState !== 'CREATING' && instance.lifecycleState !== 'DELETING' && instance.lifecycleState !== 'DELETED' && instance.lifecycleState !== 'FAILED');
    const restartDisabledAttr = canRestart ? '' : 'disabled';
    const canDelete = instance.lifecycleState !== 'UPDATING' && instance.lifecycleState !== 'CREATING' && instance.lifecycleState !== 'DELETING' && instance.lifecycleState !== 'DELETED';
    const deleteDisabledAttr = canDelete ? '' : 'disabled';
    html += '<div class="row mt-4">';
    html += '<div class="col-12 text-end">';
    if (!isAutoscalingReplica) {
    if (!instance.freeformTags?.ciComposeGroup || instance.freeformTags?.ciComposeRole === 'master' && !isDeleted) {
    html += `<button class="btn btn-success me-2" id="detailsSaveResourceManagerBtn" onclick="saveToResourceManager('${containerInstanceId}')" style="display: inline-block;">`;
    html += '<i class="bi bi-cloud-upload"></i> Save in Resource Manager';
    html += '</button>';
    }
    html += `<button class="btn ${isDeleted ? 'btn-primary' : 'btn-info'} me-2" id="detailsRestartBtn" onclick="restartContainerInstance('${containerInstanceId}')" ${restartDisabledAttr}>`;
    html += `<i class="bi ${isDeleted ? 'bi-arrow-counterclockwise' : 'bi-arrow-clockwise'}"></i> ${instance.freeformTags?.ciComposeGroup ? 'Restart group' : isDeleted ? 'Restore' : 'Restart'}`;
    html += '</button>';
    html += `<button class="btn btn-light me-2" id="detailsStopBtn" onclick="stopContainerInstance('${containerInstanceId}')" ${restartDisabledAttr}>`;
    html += `<i class="bi bi-stop"></i> ${instance.freeformTags?.ciComposeGroup ? 'Stop group' : 'Stop'}`;
    html += '</button>';
    html += `<button class="btn btn-danger me-2" id="detailsDeleteBtn" onclick="deleteContainerInstance('${containerInstanceId}')" ${deleteDisabledAttr}>`;
    html += '<i class="bi bi-trash"></i> Delete';
    html += '</button>';
    html += `<button class="btn btn-warning me-2" id="detailsEditBtn" onclick="enterEditMode('${containerInstanceId}')" ${editDisabledAttr}>`;
    html += '<i class="bi bi-pencil"></i> Edit';
    html += '</button>';
    if (!instance.freeformTags?.ciComposeGroup) {
    html += `<button class="btn btn-secondary me-2" id="detailsDuplicateBtn" onclick="duplicateContainerInstance('${containerInstanceId}')" ${editDisabledAttr}>`;
    html += '<i class="bi bi-files"></i> Duplicate';
    html += '</button>';
    }
    }
    html += `<button class="btn btn-secondary me-2" id="detailsCloseBtn" onclick="closeDetailsModal()" style="display: inline-block;">`;
    html += 'Close';
    html += '</button>';
    if (!isAutoscalingReplica) {
    html += `<button class="btn btn-warning me-2" id="detailsCancelBtn" onclick="exitEditMode()" style="display: none;">`;
    html += 'Cancel';
    html += '</button>';
    html += `<button class="btn btn-primary me-2" id="detailsSaveBtn" onclick="saveCIChanges('${containerInstanceId}')" style="display: none;">`;
    html += 'Save';
    html += '</button>';
    }
    html += '</div>';
    html += '</div>';
    
    detailsDiv.innerHTML = html;
    hydrateDetailsFileStorageExportPaths(containerInstanceId);
}

// CRUD functions for Containers in Details Modal
let editingDetailsContext = null; // Store { type: 'details', instanceId: '...' } when editing in details modal

// Enter edit mode - show CRUD buttons
function enterEditMode(instanceId) {
    if (currentEditingInstance?.freeformTags?.ciComposeRole === 'child') return showNotification('This is an auto-scaled replica. Edit the master deployment instead.', 'warning');
    const editingMaster = Boolean(currentEditingInstance?.freeformTags?.ciComposeGroup);
    isInEditMode = true;
    
    // Clear the modal refresh interval to prevent any auto-reload during edit mode
    const modalElement = document.getElementById('containerInstanceModal');
    if (modalElement) {
        const existingIntervalId = modalElement.getAttribute('data-refresh-interval-id');
        if (existingIntervalId) {
            clearInterval(parseInt(existingIntervalId));
            modalElement.removeAttribute('data-refresh-interval-id');
        }
    }
    
    // Show warning about delete-create (5 second duration)
    showNotification(editingMaster
        ? 'Saving drains and deletes the master, then creates its replacement. The group and LB are retained; replicas serve during replacement. IP addresses may change and ephemeral data will be lost.'
        : 'Warning: Saving changes will create a replacement instance and then delete the current one. IP addresses may change and ephemeral data will be lost.', 'warning', 5000);
    renderEditAutoscalingSummary();
    
    // Show Add buttons
    const addContainerBtn = document.getElementById('detailsAddContainerBtn');
    if (addContainerBtn) addContainerBtn.style.display = 'inline-block';
    
    const addSidecarBtn = document.getElementById('detailsAddSidecarBtn');
    if (addSidecarBtn) addSidecarBtn.style.display = 'inline-block';
    
    const addVolumeBtn = document.getElementById('detailsAddVolumeBtn');
    if (addVolumeBtn) addVolumeBtn.style.display = 'inline-block';

    const addFileSystemBtn = document.getElementById('detailsAddFileSystemBtn');
    if (addFileSystemBtn) addFileSystemBtn.style.display = 'inline-block';
    
    // Initialize and display volumes table
    refreshDetailsVolumesTable(instanceId);

    // Initialize and display file systems table
    refreshDetailsFileSystemsTable(instanceId);
    
    // Refresh containers table to hide log column and show action buttons
    refreshDetailsContainersTable(instanceId);
    
    // Show Edit/Delete buttons for volumes
    const volumes = window[`detailsVolumes_${instanceId}`] || [];
    volumes.forEach((volume, idx) => {
        const actionsCell = document.getElementById(`volumeActions_${idx}`);
        if (actionsCell) actionsCell.style.display = 'table-cell';
    });

    // Show Edit/Delete buttons for file systems
    const fileSystems = window[`detailsFileStorages_${instanceId}`] || [];
    fileSystems.forEach((fileSystem, idx) => {
        const actionsCell = document.getElementById(`fileSystemActions_${idx}`);
        if (actionsCell) actionsCell.style.display = 'table-cell';
    });
    
    // Show Save, Cancel buttons; hide Edit, Restart, Delete, and Close buttons
    const editBtn = document.getElementById('detailsEditBtn');
    if (editBtn) editBtn.style.display = 'none';
    
    const closeBtn = document.getElementById('detailsCloseBtn');
    if (closeBtn) closeBtn.style.display = 'none';
    
    const restartBtn = document.getElementById('detailsRestartBtn');
    if (restartBtn) restartBtn.style.display = 'none';
    
    const stopBtn = document.getElementById('detailsStopBtn');
    if (stopBtn) stopBtn.style.display = 'none';
    
    const deleteBtn = document.getElementById('detailsDeleteBtn');
    if (deleteBtn) deleteBtn.style.display = 'none';
    
    const saveResourceManagerBtn = document.getElementById('detailsSaveResourceManagerBtn');
    if (saveResourceManagerBtn) saveResourceManagerBtn.style.display = 'none';
    
    const saveBtn = document.getElementById('detailsSaveBtn');
    if (saveBtn) saveBtn.style.display = 'inline-block';
    
    const cancelBtn = document.getElementById('detailsCancelBtn');
    if (cancelBtn) cancelBtn.style.display = 'inline-block';
    
    // Show editable dropdowns for Memory and OCPUs
    const memoryDisplay = document.getElementById('detailsMemoryDisplay');
    const memorySelect = document.getElementById('detailsShapeMemory');
    if (memoryDisplay) memoryDisplay.style.display = 'none';
    if (memorySelect) memorySelect.style.display = 'block';
    
    const ocpusDisplay = document.getElementById('detailsOcpusDisplay');
    const ocpusSelect = document.getElementById('detailsShapeOcpus');
    if (ocpusDisplay) ocpusDisplay.style.display = 'none';
    if (ocpusSelect) ocpusSelect.style.display = 'block';
    
    // Load and show subnet dropdown
    const subnetDisplay = document.getElementById('detailsSubnetDisplay');
    const subnetSelect = document.getElementById('detailsSubnetId');
    if (subnetDisplay && subnetSelect) {
        subnetDisplay.style.display = 'none';
        subnetSelect.style.display = 'inline-block';
        // Make subnet required
        subnetSelect.setAttribute('required', 'required');
        // Remove any existing required attribute to avoid duplicates
        subnetSelect.required = true;
        
        // Load subnets for the compartment
        const config = getConfiguration();
        const defaultSubnetId = config.defaultSubnetId || config.subnetId;
        if (config.compartmentId && currentEditingInstance) {
            // For failed CIs, pass null as currentSubnetId to trigger default subnet selection
            const currentSubnetId = currentEditingInstance.lifecycleState === 'FAILED' && !currentEditingInstance.subnetId 
                ? null 
                : currentEditingInstance.subnetId;
            
            console.log('enterEditMode - calling loadSubnetsForDetails:', {
                compartmentId: config.compartmentId,
                currentSubnetId,
                lifecycleState: currentEditingInstance.lifecycleState,
                hasSubnetId: !!currentEditingInstance.subnetId
            });
            
            loadSubnetsForDetails(config.compartmentId, currentSubnetId, defaultSubnetId);
        }
    }
}

// Helper function to populate VCPU dropdown based on architecture
function populateContainerVcpuDropdown(architecture, selectedValue = null) {
    const vcpuSelect = document.getElementById('editContainerVcpus');
    if (!vcpuSelect) return;
    
    vcpuSelect.innerHTML = '';
    const defaultVcpu = '1';
    const valueToSelect = selectedValue || defaultVcpu;
    
    if (architecture === 'ARM64') {
        // ARM64: 1-16 OCPU
        for (let i = 1; i <= 16; i++) {
            const option = document.createElement('option');
            option.value = i.toString();
            option.textContent = `${i} vOCPU`;
            if (i.toString() === valueToSelect.toString()) {
                option.selected = true;
            }
            vcpuSelect.appendChild(option);
        }
    } else {
        // x86: 1-8 OCPU (current options)
        for (let i = 1; i <= 8; i++) {
            const option = document.createElement('option');
            option.value = i.toString();
            option.textContent = `${i} vOCPU`;
            if (i.toString() === valueToSelect.toString()) {
                option.selected = true;
            }
            vcpuSelect.appendChild(option);
        }
    }
    // If no option was selected (value doesn't match), select the first one
    if (!vcpuSelect.value && vcpuSelect.options.length > 0) {
        vcpuSelect.selectedIndex = 0;
    }
}

// Helper function to populate memory dropdown based on architecture
function populateContainerMemoryDropdown(architecture, selectedValue = null) {
    const memorySelect = document.getElementById('editContainerMemory');
    if (!memorySelect) return;
    
    memorySelect.innerHTML = '';
    const defaultMemory = architecture === 'ARM64' ? '6' : '16';
    const valueToSelect = selectedValue || defaultMemory;
    
    if (architecture === 'ARM64') {
        // ARM64: 6 to 96 in increments of 6
        for (let mem = 6; mem <= 96; mem += 6) {
            const option = document.createElement('option');
            option.value = mem.toString();
            option.textContent = `${mem} GB`;
            if (mem.toString() === valueToSelect.toString()) {
                option.selected = true;
            }
            memorySelect.appendChild(option);
        }
    } else {
        // x86: 16, 32, 64, 96, 128
        const x86MemoryOptions = [16, 32, 64, 96, 128];
        x86MemoryOptions.forEach(mem => {
            const option = document.createElement('option');
            option.value = mem.toString();
            option.textContent = `${mem} GB`;
            if (mem.toString() === valueToSelect.toString()) {
                option.selected = true;
            }
            memorySelect.appendChild(option);
        });
    }
    // If no option was selected (value doesn't match), select the first one
    if (!memorySelect.value && memorySelect.options.length > 0) {
        memorySelect.selectedIndex = 0;
    }
}

function addContainerToDetails() {
    // Ensure we're in edit mode
    if (!isInEditMode) {
        isInEditMode = true;
    }
    
    // Set editing context
    const instanceId = currentEditingInstance?.id;
    if (!instanceId) return;
    
    editingDetailsContext = { type: 'details', instanceId: instanceId };
    
    // Reset edit form
    document.getElementById('editContainerForm').reset();
    document.getElementById('editContainerIndex').value = '';
    
    // Set modal title to "Add Container"
    const modalTitle = document.getElementById('editContainerModalTitle');
    if (modalTitle) {
        modalTitle.textContent = 'Add Container';
    }
    
    // Populate memory dropdown based on CI architecture
    const architecture = currentEditingInstance?.freeformTags?.architecture || 'x86';
    
    // Get CI's memory and OCPU as defaults
    const ciMemory = currentEditingInstance?.shapeConfig?.memoryInGBs || (architecture === 'ARM64' ? '6' : '16');
    const ciOcpus = currentEditingInstance?.shapeConfig?.ocpus || '1';
    
    populateContainerMemoryDropdown(architecture, ciMemory);
    populateContainerVcpuDropdown(architecture, ciOcpus);
    
    // Load ports from localStorage for this CI name and update port dropdown
    let detailsPorts = [];
    const config = getConfiguration();
    if (config.projectName) {
        const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
        detailsPorts = (existingData.ports || []).map(p => ({
            port: typeof p.port === 'number' ? p.port : parseInt(p.port),
            name: p.name || null
        }));
    }
    
    // Also include ports from detailsPorts (from tags)
    const portsFromTags = window[`detailsPorts_${instanceId}`] || [];
    // Merge: add ports from tags that don't already exist in localStorage ports
    portsFromTags.forEach(tagPort => {
        const tagPortNum = typeof tagPort.port === 'number' ? tagPort.port : parseInt(tagPort.port);
        const exists = detailsPorts.some(p => {
            const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
            return pPortNum === tagPortNum;
        });
        if (!exists) {
            detailsPorts.push({
                port: tagPortNum,
                name: tagPort.name || null
            });
        }
    });
    
    // Update port dropdown
    const portSelect = document.getElementById('editContainerPort');
    if (portSelect) {
        portSelect.innerHTML = '<option value="">No port</option>';
        detailsPorts.forEach((port, index) => {
            const option = document.createElement('option');
            option.value = index.toString();
            const portNum = typeof port.port === 'number' ? port.port : parseInt(port.port);
            const displayText = port.name ? `${port.name} (${portNum})` : `Port ${portNum}`;
            option.textContent = displayText;
            portSelect.appendChild(option);
        });
    }
    
    // Reset tabs to first tab
    const envTab = document.getElementById('env-tab');
    const envPane = document.getElementById('env-pane');
    if (envTab) envTab.classList.add('active');
    if (envPane) envPane.classList.add('show', 'active');
    
    const argsTab = document.getElementById('args-tab');
    const cmdTab = document.getElementById('cmd-tab');
    const argsPane = document.getElementById('args-pane');
    const cmdPane = document.getElementById('cmd-pane');
    if (argsTab) argsTab.classList.remove('active');
    if (cmdTab) cmdTab.classList.remove('active');
    if (argsPane) argsPane.classList.remove('show', 'active');
    if (cmdPane) cmdPane.classList.remove('show', 'active');
    
    const modalElement = document.getElementById('editContainerModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function editContainerInDetails(index, instanceId) {
    const containers = window[`detailsContainers_${instanceId}`] || [];
    const container = containers[index];
    if (!container) return;
    
    // Set edit mode flag to prevent auto-refresh
    isInEditMode = true;
    
    // Set editing context
    editingDetailsContext = { type: 'details', instanceId: instanceId, index: index };
    
    // Set modal title to "Edit Container"
    const modalTitle = document.getElementById('editContainerModalTitle');
    if (modalTitle) {
        modalTitle.textContent = 'Edit Container';
    }
    
    // Populate edit form with container data
    document.getElementById('editContainerIndex').value = index;
    document.getElementById('editContainerName').value = container.displayName || '';
    document.getElementById('editContainerImage').value = container.imageUrl || '';
    document.getElementById('editContainerDisableResourcePrincipal').checked = container.isResourcePrincipalDisabled === true;
    
    // Get architecture from CI to populate memory dropdown correctly
    const architecture = currentEditingInstance?.freeformTags?.architecture || 'x86';
    const memoryValue = container.resourceConfig?.memoryInGBs || (architecture === 'ARM64' ? '6' : '16');
    const vcpuValue = container.resourceConfig?.vcpus || '1';
    
    // Update memory and VCPU dropdowns based on architecture
    populateContainerMemoryDropdown(architecture, memoryValue);
    populateContainerVcpuDropdown(architecture, vcpuValue);
    
    // Load ports from localStorage for this CI name and update port dropdown
    let detailsPorts = [];
    const config = getConfiguration();
    if (config.projectName) {
        const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
        detailsPorts = (existingData.ports || []).map(p => ({
            port: typeof p.port === 'number' ? p.port : parseInt(p.port),
            name: p.name || null
        }));
    }
    
    // Also include ports from detailsPorts (from tags)
    const portsFromTags = window[`detailsPorts_${instanceId}`] || [];
    // Merge: add ports from tags that don't already exist in localStorage ports
    portsFromTags.forEach(tagPort => {
        const tagPortNum = typeof tagPort.port === 'number' ? tagPort.port : parseInt(tagPort.port);
        const exists = detailsPorts.some(p => {
            const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
            return pPortNum === tagPortNum;
        });
        if (!exists) {
            detailsPorts.push({
                port: tagPortNum,
                name: tagPort.name || null
            });
        }
    });
    
    // Update port dropdown
    const portSelect = document.getElementById('editContainerPort');
    if (portSelect) {
        portSelect.innerHTML = '<option value="">No port</option>';
        let selectedPortIndex = '';
        detailsPorts.forEach((port, idx) => {
            const option = document.createElement('option');
            option.value = idx.toString();
            const portNum = typeof port.port === 'number' ? port.port : parseInt(port.port);
            const displayText = port.name ? `${port.name} (${portNum})` : `Port ${portNum}`;
            option.textContent = displayText;
            const containerPortNum = container.port ? parseInt(container.port) : null;
            if (containerPortNum && portNum === containerPortNum) {
                option.selected = true;
                selectedPortIndex = idx.toString();
            }
            portSelect.appendChild(option);
        });
        // Set the selected value
        if (selectedPortIndex) {
            portSelect.value = selectedPortIndex;
            container.portIndex = parseInt(selectedPortIndex);
        }
    }
    
    // Convert env vars object to comma-separated KEY=VALUE string
    if (container.environmentVariables && typeof container.environmentVariables === 'object') {
        const envArray = Object.entries(container.environmentVariables).map(([key, value]) => `${key}=${value}`);
        document.getElementById('editContainerEnvVars').value = envArray.join(', ');
    } else {
        document.getElementById('editContainerEnvVars').value = '';
    }
    
    // Convert args array to comma-separated string
    if (Array.isArray(container.arguments) && container.arguments.length > 0) {
        document.getElementById('editContainerArgs').value = container.arguments.join(', ');
    } else {
        document.getElementById('editContainerArgs').value = '';
    }
    
    // Convert command array to comma-separated string
    if (Array.isArray(container.command) && container.command.length > 0) {
        document.getElementById('editContainerCmd').value = container.command.join(', ');
    } else {
        document.getElementById('editContainerCmd').value = '';
    }
    
    // Reset tabs to first tab
    const envTab = document.getElementById('env-tab');
    const envPane = document.getElementById('env-pane');
    if (envTab) envTab.classList.add('active');
    if (envPane) envPane.classList.add('show', 'active');
    
    const argsTab = document.getElementById('args-tab');
    const cmdTab = document.getElementById('cmd-tab');
    const argsPane = document.getElementById('args-pane');
    const cmdPane = document.getElementById('cmd-pane');
    if (argsTab) argsTab.classList.remove('active');
    if (cmdTab) cmdTab.classList.remove('active');
    if (argsPane) argsPane.classList.remove('show', 'active');
    if (cmdPane) cmdPane.classList.remove('show', 'active');
    
    const modalElement = document.getElementById('editContainerModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function deleteContainerInDetails(index, instanceId) {
    const containers = window[`detailsContainers_${instanceId}`] || [];
    const container = containers[index];
    if (!container) return;
    
    // Remove from local array and refresh display
    containers.splice(index, 1);
    window[`detailsContainers_${instanceId}`] = containers;
    
    // Refresh the display by re-rendering the containers table
    refreshDetailsContainersTable(instanceId);
    
    // Ensure buttons are still visible after refresh if in edit mode
    // Use setTimeout to ensure the table has been fully rendered
    if (isInEditMode) {
        setTimeout(() => {
            const updatedContainers = window[`detailsContainers_${instanceId}`] || [];
            updatedContainers.forEach((container, idx) => {
                const actionsCell = document.getElementById(`containerActions_${idx}`);
                if (actionsCell) {
                    actionsCell.style.display = 'table-cell';
                }
            });
            // Also ensure the Actions header is visible
            const table = document.getElementById('detailsContainersTableBody')?.closest('table');
            if (table) {
                const thead = table.querySelector('thead tr');
                if (thead) {
                    const headers = thead.querySelectorAll('th');
                    if (headers.length > 5) {
                        const actionsHeader = headers[headers.length - 2];
                        if (actionsHeader) {
                            actionsHeader.style.display = 'table-cell';
                            actionsHeader.style.borderBottom = '1px solid #dee2e6';
                        }
                    }
                }
            }
        }, 100);
    }
}

function refreshDetailsContainersTable(instanceId) {
    const tbody = document.getElementById('detailsContainersTableBody');
    if (!tbody) return;
    
    const containers = window[`detailsContainers_${instanceId}`] || [];
    
    // Check if log column should be shown
    const config = getConfiguration();
    const hasLogColumn = !isInEditMode && containers.some(c => {
        const cEnvVars = c.environmentVariables || {};
        return cEnvVars.log_ocid && config.logGroupId;
    });
    
    // Get instance state from currentEditingInstance
    const instanceCanEdit = currentEditingInstance && currentEditingInstance.id === instanceId
        ? (currentEditingInstance.lifecycleState !== 'UPDATING' && currentEditingInstance.lifecycleState !== 'CREATING' && currentEditingInstance.lifecycleState !== 'DELETING')
        : true; // Default to true if we can't determine state
    
    if (containers.length === 0) {
        // 4 base columns (State, Name, Port, Image) + 1 conditional column (Actions/Log in edit/view mode)
        tbody.innerHTML = '<tr><td colspan="5" class="text-center text-muted">No containers</td></tr>';
        return;
    }
    
    // Detect overlapping ports
    const portMap = new Map(); // port number -> array of container indices
    const detailsPorts = window[`detailsPorts_${instanceId}`] || [];
    
    containers.forEach((container, idx) => {
        let portNum = null;
        if (container.port) {
            portNum = parseInt(container.port);
        } else if (container.portIndex !== undefined && container.portIndex !== null && container.portIndex !== '') {
            const portIndex = parseInt(container.portIndex);
            if (detailsPorts[portIndex]) {
                const port = detailsPorts[portIndex];
                portNum = typeof port.port === 'number' ? port.port : parseInt(port.port);
            }
        }
        
        if (portNum !== null && !isNaN(portNum)) {
            if (!portMap.has(portNum)) {
                portMap.set(portNum, []);
            }
            portMap.get(portNum).push(idx);
        }
    });
    
    // Find containers with overlapping ports
    const overlappingIndices = new Set();
    let hasOverlapping = false;
    portMap.forEach((indices, portNum) => {
        if (indices.length > 1) {
            hasOverlapping = true;
            indices.forEach(idx => overlappingIndices.add(idx));
        }
    });
    
    // Show notification if overlapping ports detected
    if (hasOverlapping) {
        showNotification('Warning: Some containers have overlapping port numbers. Please ensure each container uses a unique port.', 'warning', 5000);
    }
    
    // Ensure table doesn't have table-bordered class (we only want horizontal borders)
    const table = tbody.closest('table');
    if (table) {
        if (table.classList.contains('table-bordered')) {
            table.classList.remove('table-bordered');
        }
        
        // Ensure thead has table-light class for light gray background
        const thead = table.querySelector('thead');
        if (thead && !thead.classList.contains('table-light')) {
            thead.classList.add('table-light');
        }
        
        // Show/hide Actions column header and ensure horizontal borders only
        const theadRow = table.querySelector('thead tr');
        if (theadRow) {
            const headers = theadRow.querySelectorAll('th');
            headers.forEach(header => {
                header.style.borderBottom = '1px solid #dee2e6';
                header.style.borderLeft = 'none';
                header.style.borderRight = 'none';
                header.style.borderTop = 'none';
            });
            
            // Update Image header colspan based on whether Actions/Log column exists
            const imageHeader = Array.from(headers).find(h => h.textContent.includes('Image'));
            if (imageHeader) {
                const hasActionsOrLog = isInEditMode || hasLogColumn;
                imageHeader.setAttribute('colspan', hasActionsOrLog ? '2' : '1');
            }
        }
    }
    
    tbody.innerHTML = containers.map((container, idx) => {
        if (isInEditMode && ['CIComposeAutoscaler', 'CiComposeAutoscaler'].includes(container.displayName)) return '';
        const containerName = container.displayName;
        
        // Store tooltip data in data attributes
        const envVars = container.environmentVariables || {};
        const cmd = container.command || [];
        const args = container.arguments || [];
        
        const envVarsJson = escapeHtmlAttribute(JSON.stringify(envVars));
        const cmdJson = escapeHtmlAttribute(JSON.stringify(cmd));
        const argsJson = escapeHtmlAttribute(JSON.stringify(args));
        
        // Get port from portIndex if port is not set
        // Get port display - show "name(port)" or just "port" if name is empty
        let portDisplay = '-';
        if (container.port) {
            const portNum = parseInt(container.port);
            const detailsPorts = window[`detailsPorts_${instanceId}`] || [];
            const portData = detailsPorts.find(p => {
                const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
                return pPortNum === portNum;
            });
            if (portData) {
                portDisplay = portData.name && portData.name.trim() ? `${portData.name} (${portNum})` : `${portNum}`;
            } else {
                portDisplay = `${portNum}`;
            }
        } else if (container.portIndex !== undefined && container.portIndex !== null && container.portIndex !== '') {
            const detailsPorts = window[`detailsPorts_${instanceId}`] || [];
            const portIndex = parseInt(container.portIndex);
            if (detailsPorts[portIndex]) {
                const port = detailsPorts[portIndex];
                const portNum = typeof port.port === 'number' ? port.port : parseInt(port.port);
                portDisplay = port.name && port.name.trim() ? `${port.name} (${portNum})` : `${portNum}`;
            }
        }
        
        // Check if log column should be shown
        const config = getConfiguration();
        const hasLogColumn = !isInEditMode && containers.some(c => {
            const cEnvVars = c.environmentVariables || {};
            return cEnvVars.log_ocid && config.logGroupId;
        });
        
        // Apply red background only to port cell if port overlaps
        const isOverlapping = overlappingIndices.has(idx);
        const portCellStyle = isOverlapping ? 'background-color: #dc3545 !important; color: #ffffff !important;' : '';
        
        let html = `<tr class="container-row-hover" data-env-vars="${envVarsJson}" data-cmd="${cmdJson}" data-args="${argsJson}">`;
        
        html += `<td style="border-bottom: 1px solid #dee2e6;">${getStateBadgeHtml(container.lifecycleState)}</td>`;
        html += `<td style="border-bottom: 1px solid #dee2e6;"><strong class="text-primary">${containerName}</strong></td>`;
        html += `<td style="border-bottom: 1px solid #dee2e6; ${portCellStyle}">${portDisplay}</td>`;
        html += `<td style="border-bottom: 1px solid #dee2e6;"><code>${container.imageUrl}</code></td>`;
        
        // Actions column - visibility controlled by edit mode
        const actionsDisplay = isInEditMode ? 'table-cell' : 'none';
        html += `<td id="containerActions_${idx}" style="display: ${actionsDisplay}; white-space: nowrap; text-align: right; border-bottom: 1px solid #dee2e6;">`;
        html += `<button class="btn btn-info btn-sm me-1" onclick="editContainerInDetails(${idx}, '${instanceId}')">Edit</button>`;
        html += `<button class="btn btn-danger btn-sm" onclick="deleteContainerInDetails(${idx}, '${instanceId}')">Delete</button>`;
        html += `</td>`;
        
        // Log button - only show in non-edit mode, if container has log_ocid env var, and log group is configured
        if (!isInEditMode) {
            const logOcid = envVars.log_ocid;
            if (logOcid && config.logGroupId) {
                html += `<td style="white-space: nowrap; border-bottom: 1px solid #dee2e6;">`;
                html += `<button class="btn btn-secondary btn-sm" onclick="showContainerLogs('${escapeHtml(logOcid)}', '${escapeHtml(containerName)}')" title="View container logs">`;
                html += `<i class="bi bi-file-text"></i> Log`;
                html += `</button>`;
                html += `</td>`;
            } else if (hasLogColumn) {
                // Add empty cell to maintain column alignment if log column exists but this container doesn't have logs
                html += `<td style="border-bottom: 1px solid #dee2e6;"></td>`;
            }
        }
        
        html += '</tr>';
        return html;
    }).join('');
    
    // Initialize hover tooltips for container rows
    setTimeout(() => {
        initializeContainerTooltips();
    }, 100);
}

// CRUD functions for Volumes in Details Modal
function addVolumeToDetails(instanceId) {
    // Set edit mode flag to prevent auto-refresh
    isInEditMode = true;
    
    // Set editing context
    editingDetailsContext = { type: 'details', instanceId: instanceId, itemType: 'volume' };
    
    // Reset edit form
    document.getElementById('editVolumeForm').reset();
    document.getElementById('editVolumeIndex').value = '';
    const volumeModalTitle = document.querySelector('#editVolumeModal .modal-title');
    if (volumeModalTitle) volumeModalTitle.textContent = 'Add Volume';
    
    const modalElement = document.getElementById('editVolumeModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'volume') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function editVolumeInDetails(index, instanceId) {
    const volumes = window[`detailsVolumes_${instanceId}`] || [];
    const volume = volumes[index];
    if (!volume) return;
    
    // Set edit mode flag to prevent auto-refresh
    isInEditMode = true;
    
    // Set editing context
    editingDetailsContext = { type: 'details', instanceId: instanceId, index: index, itemType: 'volume' };
    
    // Populate edit form
    document.getElementById('editVolumeIndex').value = index;
    document.getElementById('editVolumeName').value = volume.name || '';
    document.getElementById('editVolumePath').value = volume.path || '';
    const volumeModalTitle = document.querySelector('#editVolumeModal .modal-title');
    if (volumeModalTitle) volumeModalTitle.textContent = 'Edit Volume';
    
    const modalElement = document.getElementById('editVolumeModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'volume') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function deleteVolumeInDetails(index, instanceId) {
    const volumes = window[`detailsVolumes_${instanceId}`] || [];
    const volume = volumes[index];
    if (!volume) return;
    
    if (confirm('Are you sure you want to delete this volume?')) {
        // Remove from local array and refresh display
        volumes.splice(index, 1);
        window[`detailsVolumes_${instanceId}`] = volumes;
        
        // Save volumes to localStorage using CI name from configuration
        const config = getConfiguration();
        if (config.projectName) {
            const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
            volumesData = volumes.map(v => ({ name: v.name, path: v.path }));
            portsData = existingData.ports || [];
            fileStoragesData = existingData.fileStorages || [];
            savePortsAndVolumesForCIName(config.projectName);
            
            // Reload from localStorage to ensure consistency
            loadPortsAndVolumesForCIName(config.projectName);
            
            // Update index page tables
            updatePortsTable();
            updateVolumesTable();
            updateFileStoragesTable();
        }
        
        // Refresh the display by re-rendering the volumes table
        refreshDetailsVolumesTable(instanceId);
    }
}

// Port CRUD functions for Details Modal
function addPortToDetails(instanceId) {
    // Set edit mode flag to prevent auto-refresh
    isInEditMode = true;
    
    // Set editing context
    editingDetailsContext = { type: 'details', instanceId: instanceId, itemType: 'port' };
    
    // Reset edit form
    document.getElementById('editPortForm').reset();
    document.getElementById('editPortIndex').value = '';
    const portModalTitle = document.querySelector('#editPortModal .modal-title');
    if (portModalTitle) portModalTitle.textContent = 'Add Port';
    
    const modalElement = document.getElementById('editPortModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'port') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function refreshDetailsVolumesTable(instanceId) {
    let tbody = document.getElementById(`detailsVolumesTableBody_${instanceId}`);
    const volumes = window[`detailsVolumes_${instanceId}`] || [];
    
    // If tbody doesn't exist or is not inside a table, we need to create/fix the table structure
    if (!tbody || !tbody.closest('table')) {
        // Find the volumes section
        const addVolumeBtn = document.getElementById('detailsAddVolumeBtn');
        const volumesContainer = addVolumeBtn?.closest('.col-12');
        
        if (!volumesContainer) {
            console.error('Could not find volumes container');
            return;
        }
        
        // Remove "No volumes found" message if it exists
        const noVolumesMsg = volumesContainer.querySelector('p.text-muted');
        if (noVolumesMsg) {
            noVolumesMsg.remove();
        }
        
        // Remove orphaned tbody if it exists
        if (tbody && !tbody.closest('table')) {
            tbody.remove();
        }
        
        // Create table structure
        // Path header spans over Actions column (always, since Actions column always exists)
        const tableHtml = `
            <div class="table-responsive">
                <table class="table table-sm">
                    <thead class="table-light">
                        <tr><th style="border-bottom: 1px solid #dee2e6;">Name</th><th colspan="2" style="border-bottom: 1px solid #dee2e6;">Path</th></tr>
                    </thead>
                    <tbody id="detailsVolumesTableBody_${instanceId}"></tbody>
                </table>
            </div>
        `;
        
        // Insert table after the header row (which contains the Add Volume button)
        const headerRow = volumesContainer.querySelector('.d-flex');
        if (headerRow) {
            headerRow.insertAdjacentHTML('afterend', tableHtml);
        } else {
            volumesContainer.insertAdjacentHTML('beforeend', tableHtml);
        }
        
        // Get the newly created tbody
        tbody = document.getElementById(`detailsVolumesTableBody_${instanceId}`);
    }
    
    if (!tbody) {
        console.error('Could not find or create volumes table body');
        return;
    }
    
    // Path header always spans 2 columns (over Actions column)
    const table = tbody.closest('table');
    if (table) {
        const thead = table.querySelector('thead');
        if (thead) {
            const pathHeader = thead.querySelector('th:nth-child(2)'); // Path is the 2nd header
            if (pathHeader) {
                pathHeader.setAttribute('colspan', '2');
            }
        }
    }
    
    // Get instance state from currentEditingInstance
    const canEditVolumesRefresh = currentEditingInstance && currentEditingInstance.id === instanceId 
        ? (currentEditingInstance.lifecycleState !== 'UPDATING' && currentEditingInstance.lifecycleState !== 'CREATING' && currentEditingInstance.lifecycleState !== 'DELETING')
        : true; // Default to true if we can't determine state
    
    if (volumes.length === 0) {
        tbody.innerHTML = '<tr><td colspan="2" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No volumes</td></tr>';
        return;
    }
    
    // Actions column visibility controlled by edit mode
    const actionsDisplay = isInEditMode ? 'table-cell' : 'none';
    
    tbody.innerHTML = volumes.map((volume, idx) => {
        return `
            <tr>
                <td style="border-bottom: 1px solid #dee2e6;">${volume.name || '-'}</td>
                <td style="border-bottom: 1px solid #dee2e6;"><code>${volume.path || 'N/A'}</code></td>
                <td id="volumeActions_${idx}" style="display: ${actionsDisplay}; border-bottom: 1px solid #dee2e6;">
                    <button class="btn btn-success btn-sm me-1" onclick="editVolumeInDetails(${idx}, '${instanceId}')"><i class="bi bi-pencil"></i></button>
                    <button class="btn btn-danger btn-sm" onclick="deleteVolumeInDetails(${idx}, '${instanceId}')"><i class="bi bi-trash"></i></button>
                </td>
            </tr>
        `;
    }).join('');
}

function getFileStorageDetailsTooltip(fileStorage) {
    return [
        `Mount path: ${fileStorage.mountPath || 'N/A'}`,
        fileStorage.exportPath ? `Export path: ${fileStorage.exportPath}` : null,
        `Export OCID: ${fileStorage.exportId || 'N/A'}`,
        `Mount target: ${fileStorage.mountTargetId || 'N/A'}`,
        fileStorage.subnetId ? `Subnet: ${fileStorage.subnetId}` : null,
        fileStorage.subPath ? `Sub path: ${fileStorage.subPath}` : null
    ].filter(Boolean).join(' | ');
}

function getFileStorageExportDisplay(fileStorage) {
    return (fileStorage.exportPath && fileStorage.exportPath.trim()) || getShortOcid(fileStorage.exportId) || 'N/A';
}

function renderDetailsFileSystemRow(fileStorage, idx, instanceId) {
    const displayName = getFileStorageName(fileStorage, idx);
    const mountPath = fileStorage.mountPath || 'N/A';
    const exportId = fileStorage.exportId || '';
    const exportDisplay = getFileStorageExportDisplay(fileStorage);
    const tooltip = getFileStorageDetailsTooltip(fileStorage);
    const actionsDisplay = isInEditMode ? 'table-cell' : 'none';

    return `
        <tr>
            <td style="border-bottom: 1px solid #dee2e6;">
                <span title="${escapeHtmlAttribute(tooltip)}">${escapeHtml(displayName)}</span>
            </td>
            <td style="border-bottom: 1px solid #dee2e6;">
                <code>${escapeHtml(mountPath)}</code>
            </td>
            <td style="border-bottom: 1px solid #dee2e6;">
                <code title="${escapeHtmlAttribute(exportId)}">${escapeHtml(exportDisplay)}</code>
            </td>
            <td id="fileSystemActions_${idx}" style="display: ${actionsDisplay}; border-bottom: 1px solid #dee2e6; white-space: nowrap;">
                <button class="btn btn-success btn-sm me-1" onclick="withModalWaitCursor(editFileSystemInDetails, ${idx}, '${instanceId}')"><i class="bi bi-pencil"></i></button>
                <button class="btn btn-danger btn-sm" onclick="deleteFileSystemInDetails(${idx}, '${instanceId}')"><i class="bi bi-trash"></i></button>
            </td>
        </tr>
    `;
}

function persistDetailsFileStorages(instanceId, fileStorages) {
    const config = getConfiguration();
    if (!config.projectName) return;

    const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
    portsData = existingData.ports || [];
    volumesData = existingData.volumes || [];
    fileStoragesData = fileStorages.map((fileStorage) => ({ ...fileStorage }));
    savePortsAndVolumesForCIName(config.projectName);

    loadPortsAndVolumesForCIName(config.projectName);
    updatePortsTable();
    updateVolumesTable();
    updateFileStoragesTable();
}

async function addFileSystemToDetails(instanceId) {
    isInEditMode = true;
    editingDetailsContext = { type: 'details', instanceId: instanceId, itemType: 'fileSystem' };

    document.getElementById('editFileStorageForm').reset();
    document.getElementById('editFileStorageIndex').value = '';
    document.getElementById('editFileStorageMountOptions').value = DEFAULT_FSS_MOUNT_OPTIONS;
    document.getElementById('editFileStorageEncrypted').checked = true;
    document.getElementById('editFileStorageReadOnly').checked = false;
    setSelectMessage(document.getElementById('editFileStorageMountTargetId'), 'Loading mount targets...');
    setSelectMessage(document.getElementById('editFileStorageExportId'), 'Select a mount target first...');
    setSelectMessage(document.getElementById('editFileStorageSubnetId'), 'Loading subnets...');

    const fileStorageModalTitle = document.querySelector('#editFileStorageModal .modal-title');
    if (fileStorageModalTitle) fileStorageModalTitle.textContent = 'Add File System';

    const modalElement = document.getElementById('editFileStorageModal');
    const modal = new bootstrap.Modal(modalElement);

    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'fileSystem') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });

    modal.show();
    await loadFileStorageSelectors();
}

async function editFileSystemInDetails(index, instanceId) {
    const fileStorages = window[`detailsFileStorages_${instanceId}`] || [];
    const fileStorage = fileStorages[index];
    if (!fileStorage) return;

    isInEditMode = true;
    editingDetailsContext = { type: 'details', instanceId: instanceId, index: index, itemType: 'fileSystem' };

    document.getElementById('editFileStorageIndex').value = index;
    document.getElementById('editFileStorageName').value = fileStorage.name || '';
    document.getElementById('editFileStorageMountPath').value = fileStorage.mountPath || '';
    setSelectMessage(document.getElementById('editFileStorageMountTargetId'), 'Loading mount targets...');
    setSelectMessage(document.getElementById('editFileStorageExportId'), 'Select a mount target first...');
    setSelectMessage(document.getElementById('editFileStorageSubnetId'), 'Loading subnets...');
    document.getElementById('editFileStorageSubPath').value = fileStorage.subPath || '';
    document.getElementById('editFileStorageMountOptions').value = formatMountOptions(fileStorage.mountOptions);
    document.getElementById('editFileStorageReadOnly').checked = fileStorage.isReadOnly === true;
    document.getElementById('editFileStorageEncrypted').checked = fileStorage.isEncryptedInTransit !== false;

    const fileStorageModalTitle = document.querySelector('#editFileStorageModal .modal-title');
    if (fileStorageModalTitle) fileStorageModalTitle.textContent = 'Edit File System';

    const modalElement = document.getElementById('editFileStorageModal');
    const modal = new bootstrap.Modal(modalElement);

    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'fileSystem') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });

    modal.show();
    await loadFileStorageSelectors(fileStorage);
}

function deleteFileSystemInDetails(index, instanceId) {
    const fileStorages = window[`detailsFileStorages_${instanceId}`] || [];
    const fileStorage = fileStorages[index];
    if (!fileStorage) return;

    if (confirm('Are you sure you want to delete this file system?')) {
        fileStorages.splice(index, 1);
        window[`detailsFileStorages_${instanceId}`] = fileStorages;
        persistDetailsFileStorages(instanceId, fileStorages);
        refreshDetailsFileSystemsTable(instanceId);
    }
}

function refreshDetailsFileSystemsTable(instanceId) {
    let tbody = document.getElementById(`detailsFileSystemsTableBody_${instanceId}`);
    const fileStorages = window[`detailsFileStorages_${instanceId}`] || [];

    if (!tbody || !tbody.closest('table')) {
        const addFileSystemBtn = document.getElementById('detailsAddFileSystemBtn');
        const fileSystemsContainer = addFileSystemBtn?.closest('.col-12');

        if (!fileSystemsContainer) {
            console.error('Could not find file systems container');
            return;
        }

        const tableHtml = `
            <div class="table-responsive">
                <table class="table table-sm">
                    <thead class="table-light">
                        <tr><th>Name</th><th>Mount Path</th><th colspan="2">Export</th></tr>
                    </thead>
                    <tbody id="detailsFileSystemsTableBody_${instanceId}"></tbody>
                </table>
            </div>
        `;

        const headerRow = fileSystemsContainer.querySelector('.d-flex');
        if (headerRow) {
            headerRow.insertAdjacentHTML('afterend', tableHtml);
        } else {
            fileSystemsContainer.insertAdjacentHTML('beforeend', tableHtml);
        }

        tbody = document.getElementById(`detailsFileSystemsTableBody_${instanceId}`);
    }

    if (!tbody) {
        console.error('Could not find or create file systems table body');
        return;
    }

    if (fileStorages.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No file systems</td></tr>';
        return;
    }

    tbody.innerHTML = fileStorages
        .map((fileStorage, idx) => renderDetailsFileSystemRow(fileStorage, idx, instanceId))
        .join('');
}

// Save CI changes by deleting old CI and creating new one with same name
async function saveCIChanges(instanceId) {
    if (currentEditingInstance?.freeformTags?.ciComposeRole === 'child') return showNotification('This is an auto-scaled replica. Edit the master deployment instead.', 'warning');
    if (!currentEditingInstance || currentEditingInstance.id !== instanceId) {
        showNotification('Error: Instance data not available', 'error');
        return;
    }
    
    // Validate subnet before showing confirmation (mandatory field)
    const subnetSelect = document.getElementById('detailsSubnetId');
    if (subnetSelect) {
        // Check HTML5 validation
        if (!subnetSelect.checkValidity()) {
            showNotification('Error: Subnet is required. Please select a subnet from the dropdown.', 'error');
            subnetSelect.focus();
            subnetSelect.reportValidity();
            return;
        }
        
        // Double-check value is not empty
        if (!subnetSelect.value || subnetSelect.value === '' || subnetSelect.value === null) {
            showNotification('Error: Subnet is required. Please select a subnet from the dropdown.', 'error');
            subnetSelect.focus();
            return;
        }
    } else {
        showNotification('Error: Subnet dropdown not found. Please refresh and try again.', 'error');
        return;
    }
    
    const submitButton = document.getElementById('detailsSaveBtn');
    if (submitButton?.disabled) return;
    if (submitButton) submitButton.disabled = true;
    const editConfigId = configurationState.id;
    const editedInstance = currentEditingInstance;
    let editorClosed = false;
    const closeSubmittedEditor = () => {
        if (editorClosed || configurationState.id !== editConfigId || currentEditingInstance !== editedInstance) return;
        editorClosed = true;
        // Hide first so exitEditMode does not restart this modal's refresh timer.
        closeDetailsModal();
        exitEditMode();
    };
    try {
        const config = getConfiguration();
        const editingMaster = Boolean(currentEditingInstance.freeformTags?.ciComposeGroup);
        // Get updated containers and volumes
        const containers = (window[`detailsContainers_${instanceId}`] || []).filter(container => !editingMaster || !['CIComposeAutoscaler', 'CiComposeAutoscaler'].includes(container.displayName));
        const volumes = window[`detailsVolumes_${instanceId}`] || [];
        const ports = window[`detailsPorts_${instanceId}`] || [];
        const savedPortsVolumes = loadPortsAndVolumesForCINameForDetails(config.projectName || currentEditingInstance.displayName);
        const detailsFileStorages = window[`detailsFileStorages_${instanceId}`];
        const fileStorages = Array.isArray(detailsFileStorages) ? detailsFileStorages : (savedPortsVolumes.fileStorages || []);
        const instanceFileStorages = extractFileStoragesFromContainerInstance(currentEditingInstance);
        const instanceHasFss = instanceFileStorages.length > 0 ||
            (Array.isArray(currentEditingInstance.volumes) && currentEditingInstance.volumes.some(isOciFssVolume)) ||
            hasFileStoragesTag(currentEditingInstance.freeformTags);
        
        if (containers.length === 0) {
            showNotification('Error: At least one container is required', 'error');
            return;
        }

        if (instanceHasFss && fileStorages.length === 0) {
            showMissingFileStorageDefinitionsWarning();
            return;
        }

        if (instanceHasFss && hasIncompleteFileStorageDefinitions(fileStorages)) {
            showMissingFileStorageDefinitionsWarning();
            return;
        }

        const invalidFileStorageIndex = fileStorages.findIndex(fileStorage =>
            !fileStorage.mountPath ||
            !fileStorage.mountTargetId ||
            !fileStorage.exportId
        );
        if (invalidFileStorageIndex !== -1) {
            showNotification(`Error: File System ${invalidFileStorageIndex + 1} is missing mount path, mount target OCID or export OCID.`, 'error');
            return;
        }

        for (const [index, fileStorage] of fileStorages.entries()) {
            const mountOptionsError = validateFssMountOptions(fileStorage.mountOptions);
            if (mountOptionsError) {
                showNotification(`Error: File System ${index + 1} has invalid mount options: ${mountOptionsError}`, 'error');
                return;
            }
        }
        
        // Build containers payload (similar to confirmCreateContainerInstance)
        const cleanedContainers = containers.map(container => {
            const cleaned = {
                displayName: container.displayName,
                imageUrl: container.imageUrl,
                isResourcePrincipalDisabled: container.isResourcePrincipalDisabled,
                resourceConfig: {
                    memoryInGBs: parseFloat(container.resourceConfig?.memoryInGBs) || 16,
                    vcpus: parseFloat(container.resourceConfig?.vcpus) || 1
                }
            };
            
            if (container.environmentVariables && typeof container.environmentVariables === 'object' && Object.keys(container.environmentVariables).length > 0) {
                cleaned.environmentVariables = container.environmentVariables;
            }
            if (container.arguments && Array.isArray(container.arguments) && container.arguments.length > 0) {
                cleaned.arguments = container.arguments;
            }
            if (container.command && Array.isArray(container.command) && container.command.length > 0) {
                cleaned.command = container.command;
            }
            
            return cleaned;
        });
        
        // Build volumes payload
        const volumesPayload = [
            ...volumes.map((v, idx) => ({
                name: v.name || `volume-${idx}`,
                volumeType: 'EMPTYDIR',
                backingStore: 'EPHEMERAL_STORAGE'
            })),
            ...buildFileStorageVolumes(fileStorages)
        ];
        
        // Map volumes to containers
        if (volumesPayload.length > 0) {
            const emptyDirVolumeMounts = volumes.map((v, idx) => ({
                mountPath: v.path,
                volumeName: v.name || `volume-${idx}`
            }));
            const fileStorageVolumeMounts = buildFileStorageVolumeMounts(fileStorages);
            cleanedContainers.forEach(container => {
                container.volumeMounts = [
                    ...emptyDirVolumeMounts,
                    ...fileStorageVolumeMounts
                ];
            });
        }
        
        // Build freeformTags (architecture, volumes and ports)
        const priorTags = currentEditingInstance.freeformTags || {};
        const previousPortKeys = new Set((currentEditingInstance.containers || []).flatMap(container => container.displayName &&
            /^\d+$/.test(ContainerPortTags.port(priorTags, container.displayName)) ? [container.displayName, ContainerPortTags.key(container.displayName)] : []));
        const baseFreeformTags = Object.fromEntries(Object.entries(priorTags).filter(([key]) =>
            !['volumes', 'fileSystems'].includes(key) && !previousPortKeys.has(key) &&
            !/^ciCompose(?:Group|Role|Operation|Control|Pending|Endpoint|Config|Revision)$/.test(key)));
        
        // Add architecture tag from current instance or default to x86
        const architecture = currentEditingInstance.freeformTags?.architecture || 'x86';
        baseFreeformTags.architecture = architecture;
        
        // Preserve composeImport tag if it exists
        if (currentEditingInstance.freeformTags?.composeImport) {
            baseFreeformTags.composeImport = currentEditingInstance.freeformTags.composeImport;
        }
        
        if (volumes.length > 0) {
            const volumesTag = volumes.map((v, idx) => {
                const volumeName = v.name || `volume-${idx}`;
                return `${volumeName}:${v.path}`;
            }).join(',');
            baseFreeformTags.volumes = volumesTag;
        }

        if (fileStorages.length > 0) {
            baseFreeformTags.fileSystems = buildFileStoragesTag(fileStorages);
        }
        
        // Add port mappings - resolve from portIndex if port is not set
        const detailsPorts = window[`detailsPorts_${instanceId}`] || [];
        containers.forEach((container) => {
            let portValue = container.port;
            
            // If port is not set but portIndex is, resolve it from detailsPorts
            if (!portValue && container.portIndex !== undefined && container.portIndex !== null && container.portIndex !== '') {
                const portIndex = parseInt(container.portIndex);
                if (detailsPorts[portIndex]) {
                    portValue = detailsPorts[portIndex].port.toString();
                }
            }
            
            // Add to tags if port is available
            if (portValue) {
                baseFreeformTags[ContainerPortTags.key(container.displayName)] = portValue;
            }
        });
        
        // Get shape config from dropdowns if in edit mode, otherwise use current values
        let shapeConfig = currentEditingInstance.shapeConfig || { memoryInGBs: 16, ocpus: 1 };
        const memorySelect = document.getElementById('detailsShapeMemory');
        const ocpusSelect = document.getElementById('detailsShapeOcpus');
        if (memorySelect && ocpusSelect && isInEditMode) {
            shapeConfig = {
                memoryInGBs: parseFloat(memorySelect.value) || shapeConfig.memoryInGBs,
                ocpus: parseFloat(ocpusSelect.value) || shapeConfig.ocpus
            };
        }
        
        // Get required fields with fallbacks for failed CIs
        const displayName = currentEditingInstance.displayName || document.getElementById('ciName')?.value || config.projectName || 'CI';
        const compartmentId = currentEditingInstance.compartmentId || config.compartmentId;
        
        // Get subnet - validate it's selected (required field)
        const subnetSelect = document.getElementById('detailsSubnetId');
        let subnetId = null;
        
        // Subnet is mandatory - must be selected from dropdown
        if (!subnetSelect) {
            showNotification('Error: Subnet dropdown not found. Please refresh and try again.', 'error');
            return;
        }
        
        // Check if subnet is selected (empty string or null means not selected)
        if (!subnetSelect.value || subnetSelect.value === '' || subnetSelect.value === null) {
            showNotification('Error: Subnet is required. Please select a subnet from the dropdown.', 'error');
            // Focus the subnet dropdown to help user
            subnetSelect.focus();
            return;
        }
        
        subnetId = subnetSelect.value;
        
        // Final validation - ensure we have a subnet ID
        if (!subnetId) {
            showNotification('Error: Subnet is required. Please select a subnet from the dropdown.', 'error');
            subnetSelect.focus();
            return;
        }
        
        // Determine shape from architecture tag or instance shape, with fallback
        let shape = currentEditingInstance.shape;
        if (!shape) {
            // Try to get architecture from freeformTags or determine from shape name
            const architecture = baseFreeformTags.architecture || 'x86';
            shape = architecture === 'ARM64' ? 'CI.Standard.A1.Flex' : 'CI.Standard.E4.Flex';
        }
        
        // Validate required fields
        if (!displayName || !compartmentId || !shape) {
            const missingFields = [];
            if (!displayName) missingFields.push('displayName');
            if (!compartmentId) missingFields.push('compartmentId');
            if (!shape) missingFields.push('shape');
            throw new Error(`Missing required fields: ${missingFields.join(', ')}. Please ensure the container instance has all required information or check your configuration.`);
        }
        
        const payload = {
            displayName: displayName,
            compartmentId: compartmentId,
            shape: shape,
            shapeConfig: shapeConfig,
            subnetId: subnetId,
            containers: cleanedContainers,
            containerRestartPolicy: currentEditingInstance.containerRestartPolicy || 'NEVER',
            volumes: volumesPayload,
            freeformTags: Object.keys(baseFreeformTags).length > 0 ? baseFreeformTags : undefined,
            logGroupId: config.logGroupId || null
        };

        if (fileStorages.length > 0) {
            payload.vnics = buildVnicsWithFileStorageSubnets(subnetId, fileStorages);
        }

        if (!editingMaster) payload.replacesInstanceId = instanceId;
        if (editingMaster) {
            payload.redeployMasterId = instanceId;
            payload.rollingUpdate = true;
            if (configurationResources[config.projectName]?.removeAutoscaling) payload.removeAutoscaling = true;
            const saved = configurationResources[config.projectName]?.autoscaling;
            if (saved?.enabled) {
                payload.autoscalingBounds = { minReplicas: saved.minReplicas || 1, maxReplicas: saved.maxReplicas,
                    scaleOutEnabled: saved.scaleOutEnabled, drainSeconds: saved.rollingUpdate?.drainSeconds || 30 };
                payload.autoscalingPolicy = { signal: { ...saved.signal }, cooldownSeconds: saved.cooldownSeconds };
            }
        }
        const editAutoscaling = editingMaster ? null : await reviewEditedAutoscaling(payload);
        if (editAutoscaling) payload.autoscaling = editAutoscaling;
        
        // Validate sidecar configurations before proceeding with delete
        showNotification('Validating sidecar configurations...', 'info');
        const tenancyResponse = await fetch(buildOCIUrl('/api/oci/config/tenancy')).catch(() => null);
        const tenancyData = tenancyResponse ? await tenancyResponse.json().catch(() => ({})) : {};
        const tenancyId = tenancyData.tenancyId || config.tenancyId;
        
        const validateResponse = await fetch(buildOCIUrl('/api/oci/container-instances/validate'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                containers: cleanedContainers,
                compartmentId: compartmentId,
                tenancyId: tenancyId,
                logGroupId: config.logGroupId || null
            })
        });
        
        const validateData = await validateResponse.json();
        
        if (!validateData.success) {
            // Show all validation errors using the notification system
            if (validateData.errors && validateData.errors.length > 0) {
                validateData.errors.forEach(error => {
                    showNotification(error, 'error', 8000);
                });
            } else {
                showNotification(validateData.error || 'Sidecar configuration validation failed', 'error', 8000);
            }
            
            // Show warnings if any
            if (validateData.warnings && validateData.warnings.length > 0) {
                validateData.warnings.forEach(warning => {
                    showNotification(warning, 'warning', 6000);
                });
            }
            
            // Don't proceed with delete - return early
            return;
        }
        
        // Show warnings if any (but validation passed)
        if (validateData.warnings && validateData.warnings.length > 0) {
            validateData.warnings.forEach(warning => {
                showNotification(warning, 'warning', 6000);
            });
        }
        
        // Confirm with user that delete/create will happen (only after validation passes)
        const autoscalingConfirmation = editAutoscaling ? ` Adds the controller and creates a ${editAutoscaling.loadBalancer.type.toUpperCase()}. ${editAutoscaling.scaleOutEnabled ? 'Automatic scale-out will be enabled.' : 'Only load balancing will be enabled.'} Set permissions in Policies Setup.` : '';
        const gatewayConfirmation = configurationResources[config.projectName]?.apiGateway ? '\nAPI Gateway routes will be applied to this deployment. Stop suspends routes; Delete retains Gateway/LB resources; remove them manually in OCI.\n' : '';
        const boundsConfirmation = payload.autoscalingBounds ? `\nInstances: ${payload.autoscalingBounds.scaleOutEnabled ? `${payload.autoscalingBounds.minReplicas}–${payload.autoscalingBounds.maxReplicas}` : payload.autoscalingBounds.minReplicas} (including master). Auto-scale: ${payload.autoscalingBounds.scaleOutEnabled ? 'ON' : 'OFF'}. Drain: ${payload.autoscalingBounds.drainSeconds}s.\n` : '';
        const confirmation = payload.removeAutoscaling
            ? 'Create a standalone replacement? Once healthy, delete the old master and all replicas. LB/NLB is retained for manual deletion in OCI. External storage stays; ephemeral data is lost. Continue?'
            : editingMaster
            ? 'Apply a rolling update?\n\nReplace the master and replicas one at a time, waiting for healthy backends. Keep the LB and apply saved scaling settings. Remove excess replicas.\n\nIPs may change; ephemeral data is lost. Single-instance groups have downtime. Long connections may be interrupted.\n\nContinue?'
            : `Warning: This will create a replacement container instance with the same name, then delete the current instance. IP addresses may change and ephemeral data will be lost.${autoscalingConfirmation} Continue?`;
        const reviewConfigId = editConfigId;
        if (currentEditingInstance?.id !== instanceId || configurationState.id !== reviewConfigId) return;
        const approved = editAutoscaling
            ? await confirmAutoscalingEnablement(payload, editAutoscaling)
            : confirm(editingMaster ? confirmation.replace('Continue?', `${boundsConfirmation}${gatewayConfirmation}Continue?`) : confirmation.replace('Continue?', `${gatewayConfirmation}Continue?`));
        if (!approved || currentEditingInstance?.id !== instanceId || configurationState.id !== reviewConfigId) {
            return;
        }

        // Keep the original instance if replacement creation fails.
        showNotification(editingMaster ? 'Stopping and replacing master...' : 'Creating new container instance...', 'info');
        const createResponse = await fetch(buildOCIUrl('/api/oci/container-instances', { configId: configurationState.id }), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });
        
        const createData = await createResponse.json();
        
        if (createData.job || createData.jobId) {
            const jobId = createData.job?.id || createData.jobId;
            closeSubmittedEditor();
            trackRollingUpdate(jobId, editConfigId, createData.job);
            await loadContainerInstances();
            return;
        }
        if (createData.success) {
            closeSubmittedEditor();
            (createData.warnings || []).forEach(warning => showNotification(warning, 'warning', 10000));
            showNotification('Container Instance update accepted. Follow progress on the main page.', 'success');
            void loadContainerInstances().catch(error => console.error('Error refreshing replacement list:', error));
        } else {
            throw new Error(createData.error || 'Failed to create new container instance');
        }
    } catch (error) {
        console.error('Error saving CI changes:', error);
        showNotification(`Error saving changes: ${error.message}`, 'error');
        // Retain the edited template so a failed master replacement can reuse its retry token.
        if (!editorClosed && configurationState.id === editConfigId && currentEditingInstance === editedInstance && !editedInstance.freeformTags?.ciComposeGroup) exitEditMode();
    } finally {
        if (submitButton) submitButton.disabled = false;
    }
}

// Duplicate current Container Instance configuration into the Create CI modal
async function duplicateContainerInstance(instanceId) {
    if (currentEditingInstance?.freeformTags?.ciComposeGroup) return showNotification('Duplicate is only available for standalone deployments.', 'warning');
    if (!currentEditingInstance || currentEditingInstance.id !== instanceId) {
        showNotification('Error: Instance data not available for duplication', 'error');
        return;
    }

    try {
        const config = getConfiguration();

        // Open the Create CI modal to initialize form, name counter, and defaults
        await withModalWaitCursor(showCreateContainerInstanceModal);

        // Determine architecture from tags or shape
        let architecture = currentEditingInstance.freeformTags?.architecture;
        if (!architecture && currentEditingInstance.shape) {
            architecture = currentEditingInstance.shape === 'CI.Standard.A1.Flex' ? 'ARM64' : 'x86';
        }
        architecture = architecture || 'x86';

        // Set architecture radio
        const archRadio = document.querySelector(`input[name="ciArchitecture"][value="${architecture}"]`);
        if (archRadio) {
            archRadio.checked = true;
        }

        // Set shape (read-only field)
        const shapeInput = document.getElementById('ciShape');
        if (shapeInput) {
            shapeInput.value = currentEditingInstance.shape || (architecture === 'ARM64' ? 'CI.Standard.A1.Flex' : 'CI.Standard.E4.Flex');
        }

        // Set shape memory and OCPUs from current instance, with safe fallbacks
        const memorySelect = document.getElementById('ciShapeMemory');
        const ocpusSelect = document.getElementById('ciShapeOcpus');
        const instanceMemory = currentEditingInstance.shapeConfig?.memoryInGBs || 16;
        const instanceOcpus = currentEditingInstance.shapeConfig?.ocpus || 1;

        if (memorySelect) {
            const memoryValue = instanceMemory.toString();
            const optionExists = Array.from(memorySelect.options).some(opt => opt.value === memoryValue);
            memorySelect.value = optionExists ? memoryValue : '16';
        }
        if (ocpusSelect) {
            ocpusSelect.value = instanceOcpus.toString();
        }

        // Set subnet to match the original instance
        const subnetSelect = document.getElementById('ciSubnetId');
        if (subnetSelect && currentEditingInstance.compartmentId && currentEditingInstance.subnetId) {
            // Ensure subnets are loaded for this compartment
            await loadSubnetsForCI(currentEditingInstance.compartmentId);
            subnetSelect.value = currentEditingInstance.subnetId;
        }

        // Build portsData from details view ports
        const detailsPorts = window[`detailsPorts_${instanceId}`] || [];
        portsData = detailsPorts.map(p => ({
            port: typeof p.port === 'number' ? p.port : parseInt(p.port, 10),
            name: p.name || null
        }));

        // Build volumesData from details view volumes
        const detailsVolumes = window[`detailsVolumes_${instanceId}`] || [];
        volumesData = detailsVolumes.map(v => ({
            name: v.name || '',
            path: v.path || ''
        }));

        const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
        const detailsFileStorages = window[`detailsFileStorages_${instanceId}`];
        fileStoragesData = Array.isArray(detailsFileStorages)
            ? detailsFileStorages.map((fileStorage) => ({ ...fileStorage }))
            : (existingData.fileStorages || []);

        updatePortsTable();
        updateVolumesTable();
        updateFileStoragesTable();

        // Build containersData from detailsContainers for this instance
        const detailsContainers = window[`detailsContainers_${instanceId}`] || [];
        containersData = detailsContainers.map(container => {
            // Find port index in portsData based on the container's port number
            let portIndex = null;
            if (container.port) {
                const portNum = parseInt(container.port, 10);
                if (!isNaN(portNum)) {
                    const foundIndex = portsData.findIndex(p => {
                        const pNum = typeof p.port === 'number' ? p.port : parseInt(p.port, 10);
                        return pNum === portNum;
                    });
                    if (foundIndex !== -1) {
                        portIndex = foundIndex;
                    }
                }
            }

            return {
                displayName: container.displayName,
                imageUrl: container.imageUrl,
                isResourcePrincipalDisabled: container.isResourcePrincipalDisabled,
                resourceConfig: {
                    memoryInGBs: container.resourceConfig?.memoryInGBs || instanceMemory,
                    vcpus: container.resourceConfig?.vcpus || instanceOcpus
                },
                environmentVariables: container.environmentVariables || {},
                command: container.command || [],
                arguments: container.arguments || [],
                portIndex: portIndex
            };
        });

        updateContainersTable();

        // Close the details modal so user focuses on the Create CI flow
        const detailsModalEl = document.getElementById('containerInstanceModal');
        const detailsModal = detailsModalEl ? bootstrap.Modal.getInstance(detailsModalEl) : null;
        if (detailsModal) {
            detailsModal.hide();
        }

        showNotification('Container Instance duplicated into Create CI form. Review and create a new instance.', 'success');
    } catch (error) {
        console.error('Error duplicating Container Instance:', error);
        showNotification(`Error duplicating Container Instance: ${error.message}`, 'error');
    }
}

// Exit edit mode - hide CRUD buttons
function exitEditMode() {
    isInEditMode = false;
    const autoscalingSummary = document.getElementById('editAutoscalingSummary');
    if (autoscalingSummary) autoscalingSummary.hidden = true;
    
    // Dismiss warning notification if it exists
    if (warningNotificationElement) {
        warningNotificationElement.remove();
        warningNotificationElement = null;
    }
    
    // Hide Add buttons
    const addContainerBtn = document.getElementById('detailsAddContainerBtn');
    if (addContainerBtn) addContainerBtn.style.display = 'none';
    
    const addSidecarBtn = document.getElementById('detailsAddSidecarBtn');
    if (addSidecarBtn) addSidecarBtn.style.display = 'none';
    
    const addVolumeBtn = document.getElementById('detailsAddVolumeBtn');
    if (addVolumeBtn) addVolumeBtn.style.display = 'none';

    const addFileSystemBtn = document.getElementById('detailsAddFileSystemBtn');
    if (addFileSystemBtn) addFileSystemBtn.style.display = 'none';
    
    // Hide all container action buttons
    const containerActions = document.querySelectorAll('[id^="containerActions_"]');
    containerActions.forEach(el => el.style.display = 'none');
    
    // Hide all volume action buttons
    const volumeActions = document.querySelectorAll('[id^="volumeActions_"]');
    volumeActions.forEach(el => el.style.display = 'none');

    // Hide all file system action buttons
    const fileSystemActions = document.querySelectorAll('[id^="fileSystemActions_"]');
    fileSystemActions.forEach(el => el.style.display = 'none');
    
    // Refresh containers table to show log column and hide action buttons
    if (currentEditingInstance && currentEditingInstance.id) {
        refreshDetailsContainersTable(currentEditingInstance.id);
    }
    
    // Show Edit, Restart, Delete, and Close buttons; hide Save and Cancel buttons
    const editBtn = document.getElementById('detailsEditBtn');
    if (editBtn) editBtn.style.display = 'inline-block';
    
    const restartBtn = document.getElementById('detailsRestartBtn');
    if (restartBtn) restartBtn.style.display = 'inline-block';
    
    const stopBtn = document.getElementById('detailsStopBtn');
    if (stopBtn) stopBtn.style.display = 'inline-block';
    
    const deleteBtn = document.getElementById('detailsDeleteBtn');
    if (deleteBtn) deleteBtn.style.display = 'inline-block';
    
    const closeBtn = document.getElementById('detailsCloseBtn');
    if (closeBtn) closeBtn.style.display = 'inline-block';
    
    const saveResourceManagerBtn = document.getElementById('detailsSaveResourceManagerBtn');
    if (saveResourceManagerBtn) saveResourceManagerBtn.style.display = 'inline-block';
    
    const saveBtn = document.getElementById('detailsSaveBtn');
    if (saveBtn) saveBtn.style.display = 'none';
    
    const cancelBtn = document.getElementById('detailsCancelBtn');
    if (cancelBtn) cancelBtn.style.display = 'none';
    
    // Hide editable dropdowns for Memory and OCPUs, show read-only text
    const memoryDisplay = document.getElementById('detailsMemoryDisplay');
    const memorySelect = document.getElementById('detailsShapeMemory');
    if (memoryDisplay) memoryDisplay.style.display = 'inline';
    if (memorySelect) memorySelect.style.display = 'none';
    
    const ocpusDisplay = document.getElementById('detailsOcpusDisplay');
    const ocpusSelect = document.getElementById('detailsShapeOcpus');
    if (ocpusDisplay) ocpusDisplay.style.display = 'inline';
    if (ocpusSelect) ocpusSelect.style.display = 'none';
    
    // Hide subnet dropdown and show display
    const subnetDisplay = document.getElementById('detailsSubnetDisplay');
    const subnetSelect = document.getElementById('detailsSubnetId');
    if (subnetDisplay && subnetSelect) {
        subnetDisplay.style.display = 'inline';
        subnetSelect.style.display = 'none';
    }
    
    // Restart the modal refresh interval if modal is still open
    const modalElement = document.getElementById('containerInstanceModal');
    if (modalElement && modalElement.classList.contains('show') && currentEditingInstance && currentEditingInstance.id) {
        const instanceId = currentEditingInstance.id;
        currentModalInstanceId = instanceId;
        
        // Set up interval to refresh modal content based on config
        const currentConfig = getConfiguration();
        const autoReloadTime = currentConfig.autoReloadTime !== undefined ? currentConfig.autoReloadTime : 5;
        
        let modalRefreshInterval = null;
        if (autoReloadTime > 0) {
            modalRefreshInterval = setInterval(async () => {
                const modalInstance = bootstrap.Modal.getInstance(modalElement);
                // Only refresh if modal is still open, viewing the same instance, and not in edit mode
                if (modalInstance && modalElement.classList.contains('show') && currentModalInstanceId === instanceId && !isInEditMode) {
                    await refreshContainerInstanceModal(instanceId);
                } else {
                    // Modal closed, clear interval
                    if (modalRefreshInterval) {
                        clearInterval(modalRefreshInterval);
                    }
                    currentModalInstanceId = null;
                }
            }, autoReloadTime * 1000);
        }
        
        // Store interval ID so we can clear it when modal closes
        if (modalRefreshInterval) {
            modalElement.setAttribute('data-refresh-interval-id', modalRefreshInterval);
        }
        
        // Reload the modal content to get fresh data
        // Wait a bit to ensure state has updated on the server
        setTimeout(async () => {
            await refreshContainerInstanceModal(instanceId);
        }, 1000);
    }
}

// Close details modal
function closeDetailsModal() {
    const modalElement = document.getElementById('containerInstanceModal');
    if (modalElement) {
        const modal = bootstrap.Modal.getInstance(modalElement);
        if (modal) {
            modal.hide();
        }
    }
}

// Restart container instance (or restore if deleted)
async function restartContainerInstance(instanceId) {
    if (currentEditingInstance?.id === instanceId && currentEditingInstance.freeformTags?.ciComposeGroup) {
        if (currentEditingInstance.freeformTags.ciComposeRole !== 'master') return showNotification('Manage this group through its master.', 'warning');
        return runGroupOperation(instanceId, 'restart');
    }
    try {
        // First, check the actual instance state
        const instanceResponse = await fetch(buildOCIUrl(`/api/oci/container-instances/${instanceId}`, { configId: configurationState.id }));
        const instanceData = await instanceResponse.json();
        
        let isDeleted = false;
        let instance = null;
        
        if (instanceData.success && instanceData.data) {
            instance = instanceData.data;
            const lifecycleState = (instance.lifecycleState || '').toUpperCase();
            isDeleted = lifecycleState === 'DELETED' || lifecycleState === 'DELETING';
        }
        
        if (isDeleted && instance) {
            // Restore the deleted CI using instance data
            if (!confirm('Restore this instance? A new instance uses the saved configuration and current volume definitions.')) {
                return;
            }
            
            try {
                // Build restore configuration from instance data
                const restoreConfig = {
                    displayName: instance.displayName,
                    compartmentId: instance.compartmentId,
                    shape: instance.shape,
                    shapeConfig: instance.shapeConfig,
                    subnetId: instance.subnetId || (instance.vnics && instance.vnics.length > 0 ? instance.vnics[0].subnetId : null),
                    containerRestartPolicy: instance.containerRestartPolicy || 'NEVER',
                    freeformTags: instance.freeformTags || {},
                    containers: [],
                    volumes: [],
                    fileStorages: []
                };
                
                // Get volumes from current config (localStorage) for the CI name, not from deleted container
                const config = getConfiguration();
                // Use current CI name from config, not the deleted instance's displayName
                const ciName = config.projectName || restoreConfig.displayName;
                const savedPortsVolumes = loadPortsAndVolumesForCINameForDetails(ciName);
                const volumesFromStorage = savedPortsVolumes.volumes || [];
                const fileStoragesFromStorage = savedPortsVolumes.fileStorages || [];
                
                console.log('Loading volumes for restore:', {
                    ciName: ciName,
                    volumesFromStorage: volumesFromStorage,
                    volumesCount: volumesFromStorage.length
                });
                
                if (volumesFromStorage.length > 0) {
                    restoreConfig.volumes = volumesFromStorage.map((vol, idx) => {
                        // Ensure both name and path are present, use temporary names if missing
                        const volumeName = (vol.name && vol.name.trim()) || `volume-${idx}`;
                        const volumePath = (vol.path && vol.path.trim()) || `/mnt/${volumeName}`;
                        return {
                            name: volumeName,
                            path: volumePath
                        };
                    });
                    console.log('Restore volumes set from current config:', restoreConfig.volumes);
                } else {
                    restoreConfig.volumes = [];
                    console.log('No volumes found in current config for CI name:', ciName);
                }
                restoreConfig.fileStorages = fileStoragesFromStorage;
                
                // Fetch container details to get full configuration
                // Note: We'll replace volumeMounts later with volumes from current config
                const recordedPrincipals = ContainerResourcePrincipals.read(instance.freeformTags);
                if (instance.containers && instance.containers.length > 0) {
                    for (const container of instance.containers) {
                        const containerId = container.containerId || container.id;
                        if (containerId) {
                            try {
                                const containerResponse = await fetch(buildOCIUrl(`/api/oci/containers/${containerId}`));
                                const containerData = await containerResponse.json();
                                
                                if (containerData.success && containerData.data) {
                                    const containerDetails = containerData.data;
                                    restoreConfig.containers.push({
                                        displayName: containerDetails.displayName || container.displayName,
                                        imageUrl: containerDetails.imageUrl,
                                        isResourcePrincipalDisabled: ContainerResourcePrincipals.value({ ...container, ...containerDetails }, recordedPrincipals),
                                        resourceConfig: containerDetails.resourceConfig,
                                        environmentVariables: containerDetails.environmentVariables || {},
                                        command: containerDetails.command,
                                        arguments: containerDetails.arguments,
                                        // Don't include volumeMounts here - we'll set them from current config volumes
                                        volumeMounts: []
                                    });
                                } else {
                                    // Fallback to basic container info
                                    restoreConfig.containers.push({
                                        displayName: container.displayName,
                                        imageUrl: container.imageUrl,
                                        isResourcePrincipalDisabled: ContainerResourcePrincipals.value(container, recordedPrincipals),
                                        resourceConfig: container.resourceConfig || { memoryInGBs: 16, vcpus: 1 },
                                        environmentVariables: container.environmentVariables || {},
                                        command: container.command,
                                        arguments: container.arguments,
                                        // Don't include volumeMounts here - we'll set them from current config volumes
                                        volumeMounts: []
                                    });
                                }
                            } catch (containerError) {
                                console.error(`Error fetching container details for ${containerId}:`, containerError);
                                // Fallback to basic container info
                                restoreConfig.containers.push({
                                    displayName: container.displayName,
                                    imageUrl: container.imageUrl,
                                    isResourcePrincipalDisabled: ContainerResourcePrincipals.value(container, recordedPrincipals),
                                    resourceConfig: container.resourceConfig || { memoryInGBs: 16, vcpus: 1 },
                                    environmentVariables: container.environmentVariables || {},
                                    command: container.command,
                                    arguments: container.arguments,
                                    // Don't include volumeMounts here - we'll set them from current config volumes
                                    volumeMounts: []
                                });
                            }
                        }
                    }
                }
                
                // Use default subnet from config if subnetId is missing
                if (!restoreConfig.subnetId) {
                    const config = getConfiguration();
                    const defaultSubnetId = config.defaultSubnetId || config.subnetId;
                    if (defaultSubnetId) {
                        restoreConfig.subnetId = defaultSubnetId;
                        console.log('Using default subnet from config:', defaultSubnetId);
                    }
                }
                
                // Validate required fields with detailed debugging
                const missingFields = [];
                if (!restoreConfig.displayName) missingFields.push('displayName');
                if (!restoreConfig.compartmentId) missingFields.push('compartmentId');
                if (!restoreConfig.shape) missingFields.push('shape');
                if (!restoreConfig.subnetId) missingFields.push('subnetId');
                if (!restoreConfig.containers || restoreConfig.containers.length === 0) missingFields.push('containers (or empty)');
                
                if (missingFields.length > 0) {
                    console.error('Restore config validation failed. Missing fields:', missingFields);
                    console.error('Restore config:', JSON.stringify(restoreConfig, null, 2));
                    console.error('Instance data:', JSON.stringify(instance, null, 2));
                    showNotification(`Error: Invalid restore configuration. Missing required fields: ${missingFields.join(', ')}`, 'error');
                    return;
                }
                
                console.log('Restore config validation passed:', {
                    displayName: restoreConfig.displayName,
                    compartmentId: restoreConfig.compartmentId,
                    shape: restoreConfig.shape,
                    subnetId: restoreConfig.subnetId,
                    containersCount: restoreConfig.containers.length,
                    volumesCount: restoreConfig.volumes?.length || 0,
                    fileStoragesCount: restoreConfig.fileStorages?.length || 0
                });
                
                showNotification('Restoring container instance...', 'info');
                
                // Build base freeformTags (preserve from original)
                const baseFreeformTags = restoreConfig.freeformTags || {};
                
                // Ensure architecture tag is set
                if (!baseFreeformTags.architecture) {
                    // Determine from shape
                    baseFreeformTags.architecture = restoreConfig.shape === 'CI.Standard.A1.Flex' ? 'ARM64' : 'x86';
                }
                
                // Update volumes tag from current config (not from deleted container)
                if (restoreConfig.volumes && restoreConfig.volumes.length > 0) {
                    const volumesTag = restoreConfig.volumes.map((v, idx) => {
                        const volumeName = (v.name && v.name.trim()) || `volume-${idx}`;
                        return `${volumeName}:${v.path}`;
                    }).join(',');
                    baseFreeformTags.volumes = volumesTag;
                } else {
                    // Remove volumes tag if no volumes
                    delete baseFreeformTags.volumes;
                }

                if (restoreConfig.fileStorages && restoreConfig.fileStorages.length > 0) {
                    baseFreeformTags.fileSystems = buildFileStoragesTag(restoreConfig.fileStorages);
                } else {
                    delete baseFreeformTags.fileSystems;
                }
                
                // Clean containers data
                const cleanedContainers = restoreConfig.containers.map(container => {
                    const cleaned = {
                        displayName: container.displayName,
                        imageUrl: container.imageUrl,
                        isResourcePrincipalDisabled: container.isResourcePrincipalDisabled,
                        resourceConfig: container.resourceConfig || {
                            memoryInGBs: 16,
                            vcpus: 1
                        }
                    };
                    
                    // Add freeformTags to containers (OCI requirement)
                    if (Object.keys(baseFreeformTags).length > 0) {
                        cleaned.freeformTags = { ...baseFreeformTags };
                    }
                    
                    // Include optional fields if they exist
                    if (container.environmentVariables && Object.keys(container.environmentVariables).length > 0) {
                        cleaned.environmentVariables = container.environmentVariables;
                    }
                    if (container.command && Array.isArray(container.command) && container.command.length > 0) {
                        cleaned.command = container.command;
                    }
                    if (container.arguments && Array.isArray(container.arguments) && container.arguments.length > 0) {
                        cleaned.arguments = container.arguments;
                    }
                    
                    return cleaned;
                });
                
                // Build volumes array from restore config (from current config/localStorage)
                let volumesArray = [];
                const fileStorageVolumes = buildFileStorageVolumes(restoreConfig.fileStorages || []);
                if ((restoreConfig.volumes && restoreConfig.volumes.length > 0) || fileStorageVolumes.length > 0) {
                    const emptyDirVolumes = (restoreConfig.volumes || []).map((vol) => {
                        const volumeName = (vol.name && vol.name.trim()) || vol.name;
                        return {
                            name: volumeName,
                            volumeType: 'EMPTYDIR',
                            backingStore: 'EPHEMERAL_STORAGE'
                        };
                    });
                    volumesArray = [
                        ...emptyDirVolumes,
                        ...fileStorageVolumes
                    ];
                    
                    // Map volumes from current config to all containers as volumeMounts
                    // Don't use old volumeMounts from deleted container - recreate from current volumes config
                    console.log('Mapping volumes to containers:', {
                        volumesCount: restoreConfig.volumes.length,
                        fileStoragesCount: restoreConfig.fileStorages.length,
                        containersCount: cleanedContainers.length,
                        volumes: restoreConfig.volumes,
                        fileStorages: restoreConfig.fileStorages
                    });

                    const emptyDirVolumeMounts = (restoreConfig.volumes || []).map((vol) => {
                        const volumeName = (vol.name && vol.name.trim()) || `volume-${Date.now()}`;
                        const mountPath = (vol.path && vol.path.trim()) || `/mnt/${volumeName}`;

                        if (!volumeName || !mountPath) {
                            console.error('Invalid volume mapping:', vol);
                            throw new Error(`Invalid volume: name="${volumeName}", path="${mountPath}"`);
                        }

                        return {
                            mountPath: mountPath,
                            volumeName: volumeName
                        };
                    });
                    const fileStorageVolumeMounts = buildFileStorageVolumeMounts(restoreConfig.fileStorages || []);
                    
                    cleanedContainers.forEach(container => {
                        container.volumeMounts = [
                            ...emptyDirVolumeMounts,
                            ...fileStorageVolumeMounts
                        ];
                        console.log(`Set volumeMounts for container ${container.displayName}:`, container.volumeMounts);
                    });
                } else {
                    console.log('No volumes to map - volumes array is empty');
                }
                
                // Build payload
                const payload = {
                    displayName: restoreConfig.displayName,
                    compartmentId: restoreConfig.compartmentId,
                    shape: restoreConfig.shape,
                    shapeConfig: restoreConfig.shapeConfig || {
                        memoryInGBs: 32,
                        ocpus: 2
                    },
                    subnetId: restoreConfig.subnetId,
                    containers: cleanedContainers,
                    containerRestartPolicy: restoreConfig.containerRestartPolicy || 'NEVER'
                };

                if ((restoreConfig.fileStorages || []).length > 0) {
                    payload.vnics = buildVnicsWithFileStorageSubnets(restoreConfig.subnetId, restoreConfig.fileStorages || []);
                }
                
                // Add freeformTags
                if (Object.keys(baseFreeformTags).length > 0) {
                    payload.freeformTags = baseFreeformTags;
                }
                
                // Add volumes if any
                if (volumesArray.length > 0) {
                    payload.volumes = volumesArray;
                }
                
                // Create the container instance
                const response = await fetch(buildOCIUrl('/api/oci/container-instances', { configId: configurationState.id }), {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(payload)
                });
                
                const data = await response.json();
                
                if (data.success) {
                    showNotification('Container Instance restored successfully!', 'success');
                    
                    // Close the modal
                    const modalElement = document.getElementById('containerInstanceModal');
                    if (modalElement) {
                        const modal = bootstrap.Modal.getInstance(modalElement);
                        if (modal) {
                            modal.hide();
                        }
                    }
                    
                    // Reload container instances
                    await loadContainerInstances();
                } else {
                    throw new Error(data.error || 'Failed to restore container instance');
                }
            } catch (restoreError) {
                console.error('Error restoring container instance:', restoreError);
                showNotification(`Error restoring container instance: ${restoreError.message}`, 'error');
            }
        } else {
            // Normal restart for active CI
    // Confirm restart action
    if (!confirm('Are you sure you want to restart this container instance?')) {
        return;
    }
    
    try {
        showNotification('Restarting container instance...', 'info');
        
        const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${instanceId}/restart`, { configId: configurationState.id }), {
            method: 'POST'
        });
        
        const data = await response.json();
        
        if (data.success) {
            showNotification('Container instance restart initiated successfully!', 'success');
            
            // Close the modal
            const modalElement = document.getElementById('containerInstanceModal');
            if (modalElement) {
                const modal = bootstrap.Modal.getInstance(modalElement);
                if (modal) {
                    modal.hide();
                }
            }
            
            // Reload container instances to reflect the new state
            await loadContainerInstances();
        } else {
            throw new Error(data.error || 'Failed to restart container instance');
                }
            } catch (restartError) {
                console.error('Error restarting container instance:', restartError);
                showNotification(`Error restarting container instance: ${restartError.message}`, 'error');
            }
        }
    } catch (error) {
        console.error('Error in restartContainerInstance:', error);
        showNotification(`Error: ${error.message}`, 'error');
    }
}

// Stop container instance
async function stopContainerInstance(instanceId) {
    if (currentEditingInstance?.id === instanceId && currentEditingInstance.freeformTags?.ciComposeGroup) {
        if (currentEditingInstance.freeformTags.ciComposeRole !== 'master') return showNotification('Manage this group through its master.', 'warning');
        return runGroupOperation(instanceId, 'stop');
    }
    // Confirm stop action
    if (!confirm('Are you sure you want to stop this container instance?')) {
        return;
    }
    
    try {
        showNotification('Stopping container instance...', 'info');
        
        const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${instanceId}/stop`, { configId: configurationState.id }), {
            method: 'POST'
        });
        
        const data = await response.json();
        
        if (data.success) {
            showNotification('Container instance stop initiated successfully!', 'success');
            
            // Close the modal
            const modalElement = document.getElementById('containerInstanceModal');
            if (modalElement) {
                const modal = bootstrap.Modal.getInstance(modalElement);
                if (modal) {
                    modal.hide();
                }
            }
            
            // Reload container instances to reflect the new state
            await loadContainerInstances();
        } else {
            throw new Error(data.error || 'Failed to stop container instance');
        }
    } catch (error) {
        console.error('Error stopping container instance:', error);
        showNotification(`Error stopping container instance: ${error.message}`, 'error');
    }
}

// Save to Resource Manager
async function saveToResourceManager(instanceId) {
    if (!currentEditingInstance || currentEditingInstance.id !== instanceId) {
        showNotification('Error: Instance data not available', 'error');
        return;
    }
    if (currentEditingInstance.freeformTags?.ciComposeGroup) return saveManagedGroupToResourceManager(instanceId);
    
    try {
        // Get current instance data
        const containers = window[`detailsContainers_${instanceId}`] || [];
        const exportTags = ContainerResourcePrincipals.withTag(currentEditingInstance.freeformTags, containers);
        const volumes = window[`detailsVolumes_${instanceId}`] || [];
        const ports = window[`detailsPorts_${instanceId}`] || [];
        const config = getConfiguration();
        const savedPortsVolumes = loadPortsAndVolumesForCINameForDetails(config.projectName || currentEditingInstance.displayName);
        const detailsFileStorages = window[`detailsFileStorages_${instanceId}`];
        const configuredFileStorages = Array.isArray(detailsFileStorages)
            ? detailsFileStorages
            : (savedPortsVolumes.fileStorages || []);
        const instanceHasFssVolumes = Array.isArray(currentEditingInstance.volumes) &&
            currentEditingInstance.volumes.some((volume) => volume.volumeType === 'OCI_FSS_FILE_SYSTEM');

        if (instanceHasFssVolumes && configuredFileStorages.length === 0) {
            showNotification('Resource Manager export needs the File System definition (mount path, mount target and export OCIDs) to recreate this FSS volume. Add the missing definition before exporting.', 'error', 10000);
            return;
        }

        if (hasIncompleteFileStorageDefinitions(configuredFileStorages)) {
            showNotification('Each File System needs a mount path, mount target OCID and export OCID before it can be exported to Resource Manager.', 'error', 10000);
            return;
        }

        for (const [index, fileStorage] of configuredFileStorages.entries()) {
            const mountOptionsError = validateFssMountOptions(fileStorage.mountOptions);
            if (mountOptionsError) {
                showNotification(`File System ${index + 1} has invalid mount options: ${mountOptionsError}`, 'error', 10000);
                return;
            }
        }

        // Build Terraform configuration
        const architecture = currentEditingInstance.freeformTags?.architecture || 'x86';
        const shape = architecture === 'ARM64' ? 'CI.Standard.A1.Flex' : 'CI.Standard.E4.Flex';
        
        // Get region from config or extract from subnet OCID
        let region = config.region || '';
        if (!region && currentEditingInstance.subnetId) {
            // Extract region from subnet OCID (format: ocid1.subnet.oc1.<region>...)
            const subnetMatch = currentEditingInstance.subnetId.match(/ocid1\.subnet\.oc1\.([^.]+)/);
            if (subnetMatch) {
                region = subnetMatch[1];
            }
        }
        // Fallback to common regions if still not found
        if (!region) {
            region = 'us-ashburn-1'; // Default fallback
        }
        
        // Get shape config
        const memorySelect = document.getElementById('detailsShapeMemory');
        const ocpusSelect = document.getElementById('detailsShapeOcpus');
        const shapeMemory = memorySelect ? memorySelect.value : (currentEditingInstance.shapeConfig?.memoryInGBs || '16');
        const shapeOcpus = ocpusSelect ? ocpusSelect.value : (currentEditingInstance.shapeConfig?.ocpus || '1');
        
        // Get subnet
        const subnetSelect = document.getElementById('detailsSubnetId');
        const subnetId = subnetSelect && subnetSelect.value ? subnetSelect.value : currentEditingInstance.subnetId;
        
        // Build containers configuration
        const containersConfig = containers.map((container, idx) => {
            const containerConfig = {
                display_name: container.displayName,
                image_url: container.imageUrl,
                resource_config: {
                    memory_limit_in_gbs: container.resourceConfig?.memoryInGBs || 16,
                    vcpus_limit: container.resourceConfig?.vcpus || 1
                },
                is_resource_principal_disabled: container.isResourcePrincipalDisabled === true
            };
            
            if (container.environmentVariables && Object.keys(container.environmentVariables).length > 0) {
                containerConfig.environment_variables = container.environmentVariables;
            }
            
            if (container.command && Array.isArray(container.command) && container.command.length > 0) {
                containerConfig.command = container.command;
            }
            
            if (container.arguments && Array.isArray(container.arguments) && container.arguments.length > 0) {
                containerConfig.arguments = container.arguments;
            }
            
            // Add volume mounts (will be generated as blocks in Terraform).
            const emptyDirMounts = volumes.map((v, volIdx) => ({
                mount_path: v.path,
                volume_name: v.name || `volume-${volIdx}`
            }));
            const fssMounts = buildFileStorageVolumeMounts(configuredFileStorages).map((mount) => ({
                mount_path: mount.mountPath,
                volume_name: mount.volumeName,
                sub_path: mount.subPath,
                is_read_only: mount.isReadOnly
            }));

            if (emptyDirMounts.length > 0 || fssMounts.length > 0) {
                containerConfig.volume_mounts = [...emptyDirMounts, ...fssMounts];
            }
            
            return containerConfig;
        });
        
        // Build volumes configuration
        const volumesConfig = volumes.map((v, idx) => ({
            name: v.name || `volume-${idx}`,
            volume_type: 'EMPTYDIR',
            backing_store: 'EPHEMERAL_STORAGE'
        }));
        const fssVolumesConfig = configuredFileStorages.map((fileStorage, idx) => ({
            name: getFileStorageName(fileStorage, idx),
            volume_type: 'OCI_FSS_FILE_SYSTEM',
            mount_target_id: fileStorage.mountTargetId,
            export_id: fileStorage.exportId,
            subnet_id: fileStorage.subnetId?.trim() || '',
            mount_options: normalizeMountOptions(fileStorage.mountOptions),
            is_encrypted_in_transit: fileStorage.isEncryptedInTransit !== false
        }));
        
        // Get availability domain - use data source to get first AD
        // In Terraform, we'll use a data source to get availability domains
        const terraformConfig = `# Terraform configuration for Container Instance: ${currentEditingInstance.displayName}
# Generated by CI Compose

terraform {
  required_providers {
    oci = {
      source  = "oracle/oci"
      # FSS Container Instance volume support is available in this provider version.
      version = ">= 7.25.0"
    }
  }
}

# Provider configuration for OCI Resource Manager
# Uses instance principal authentication (automatic in Resource Manager)
provider "oci" {
  region = var.region
}

# Get availability domain
data "oci_identity_availability_domain" "oci_ad" {
  compartment_id = "${currentEditingInstance.compartmentId}"
  ad_number      = 1
}

resource "oci_container_instances_container_instance" "this" {
  availability_domain = data.oci_identity_availability_domain.oci_ad.name
  compartment_id      = "${currentEditingInstance.compartmentId}"
  display_name        = "${currentEditingInstance.displayName}"
  shape               = "${shape}"
  
  shape_config {
    memory_in_gbs = ${shapeMemory}
    ocpus         = ${shapeOcpus}
  }
  
  vnics {
    subnet_id = "${subnetId}"
  }
  
  container_restart_policy = "${currentEditingInstance.containerRestartPolicy || 'NEVER'}"
  
  graceful_shutdown_timeout_in_seconds = "10"
  
  state = "ACTIVE"
  
${containersConfig.map((container, idx) => {
    let containerBlock = `  containers {
    image_url    = "${container.image_url}"
    display_name = "${container.display_name}"
    
    is_resource_principal_disabled = ${container.is_resource_principal_disabled}
    
    resource_config {
      memory_limit_in_gbs = "${container.resource_config.memory_limit_in_gbs}"
      vcpus_limit         = "${container.resource_config.vcpus_limit}"
    }`;
    
    if (container.environment_variables && Object.keys(container.environment_variables).length > 0) {
        containerBlock += `\n    environment_variables = {\n${Object.entries(container.environment_variables).map(([k, v]) => `      "${k}" = "${String(v).replace(/"/g, '\\"')}"`).join('\n')}\n    }`;
    }
    
    if (container.command && Array.isArray(container.command) && container.command.length > 0) {
        containerBlock += `\n    command = ${JSON.stringify(container.command)}`;
    }
    
    if (container.arguments && Array.isArray(container.arguments) && container.arguments.length > 0) {
        containerBlock += `\n    arguments = ${JSON.stringify(container.arguments)}`;
    }
    
    if (container.volume_mounts && container.volume_mounts.length > 0) {
        containerBlock += `\n${container.volume_mounts.map(vm => `    volume_mounts {\n      mount_path  = "${vm.mount_path}"\n      volume_name = "${vm.volume_name}"${vm.sub_path ? `\n      sub_path    = "${vm.sub_path}"` : ''}${typeof vm.is_read_only === 'boolean' ? `\n      is_read_only = ${vm.is_read_only}` : ''}\n    }`).join('\n')}`;
    }
    
    containerBlock += `\n  }`;
    return containerBlock;
}).join('\n\n')}
${volumesConfig.length > 0 ? volumesConfig.map(vol => `  volumes {
    name         = "${vol.name}"
    volume_type  = "${vol.volume_type}"
    backing_store = "${vol.backing_store}"
  }`).join('\n\n') : ''}
${fssVolumesConfig.length > 0 ? fssVolumesConfig.map(vol => `  volumes {
    name        = "${vol.name}"
    volume_type = "${vol.volume_type}"

    mount_target {
      id                        = "${vol.mount_target_id}"
      oci_fss_mount_target_type = "OCID"
    }

    export {
      id                  = "${vol.export_id}"
      oci_fss_export_type = "OCID"
    }
${vol.mount_options.length > 0 ? `
    mount_command {
${vol.mount_options.map(option => `      mount_options {
        option = "${option.option}"
${option.value ? `        value  = "${option.value}"\n` : ''}      }`).join('\n')}
    }
` : ''}
    security {
      auth                    = "SYS"
      is_encrypted_in_transit = ${vol.is_encrypted_in_transit}
    }
${vol.subnet_id ? `
    subnet_id = "${vol.subnet_id}"
` : ''}  }`).join('\n\n') : ''}
  
  freeform_tags = {
${Object.entries(exportTags).map(([key, value]) => `    ${JSON.stringify(key)} = ${JSON.stringify(String(value).replace(/\$\{/g, () => '$${').replace(/%\{/g, '%%{'))}`).join('\n')}

  }
}

# Variable for region (required by provider)
variable "region" {
  type        = string
  default     = "${region}"
  description = "OCI region"
}
`;
        
        // Send to backend to create Resource Manager stack
        showNotification('Creating Resource Manager stack...', 'info');
        
        const response = await fetch(buildOCIUrl('/api/oci/resource-manager/stacks'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                displayName: `${currentEditingInstance.displayName}-stack`,
                description: `Container Instance configuration stack for ${currentEditingInstance.displayName}`,
                compartmentId: currentEditingInstance.compartmentId,
                terraformConfig: terraformConfig
            })
        });
        
        const data = await response.json();
        
        if (data.success) {
            showNotification(`Resource Manager stack created successfully! Stack ID: ${data.data.id}`, 'success');
        } else {
            throw new Error(data.error || 'Failed to create Resource Manager stack');
        }
    } catch (error) {
        console.error('Error saving to Resource Manager:', error);
        showNotification(`Error saving to Resource Manager: ${error.message}`, 'error');
    }
}

async function saveManagedGroupToResourceManager(instanceId, source = currentEditingInstance, isCurrent = () => currentEditingInstance?.id === instanceId) {
    if (source?.id !== instanceId || source.freeformTags?.ciComposeRole !== 'master') {
        return showNotification('Export this group through its master.', 'warning');
    }
    const configId = configurationState.id;
    if (!configId) return showNotification('Select a saved configuration first.', 'warning');
    try {
        const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${encodeURIComponent(instanceId)}/autoscaling/terraform-export`, { configId }));
        const data = await response.json();
        if (!response.ok || !data.success) throw new Error(data.error || 'Cannot prepare group export');
        if (configurationState.id !== configId || !isCurrent()) return;
        const summary = data.summary;
        if (!confirm(`Create a Resource Manager stack for an independent copy?\n${summary.initialInstances} instances (including master), ${summary.balancerType}, scale-out ${summary.scaleOutEnabled ? 'ON' : 'OFF'} (maximum ${summary.maxInstances}).\nIncludes application settings and sidecars. Existing networking, logs and storage are reused.\nTerraform owns the baseline and LB; extra autoscaled replicas are outside its state. Delete the exported group before destroying its stack.\nNo Plan or Apply is run.`)) return;
        if (configurationState.id !== configId || !isCurrent()) return;
        const configResponse = await fetch(`/api/configs/${encodeURIComponent(configId)}`);
        const latest = await configResponse.json();
        if (!configResponse.ok || latest.config?.revision !== data.configurationRevision) throw new Error('Configuration changed. Review the export again.');
        if (configurationState.id !== configId || !isCurrent()) return;
        showNotification('Creating Resource Manager stack...', 'info');
        const saved = await fetch(buildOCIUrl('/api/oci/resource-manager/stacks', { configId }), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ displayName: `${summary.name}-stack`, description: `Independent managed group copy of ${source.displayName}`,
                compartmentId: source.compartmentId, terraformConfig: data.terraformConfig, terraformFileName: data.terraformFileName,
                configurationRevision: data.configurationRevision })
        });
        const result = await saved.json();
        if (!saved.ok || !result.success) throw new Error(result.error || 'Failed to create Resource Manager stack');
        showNotification(`Stack created: ${result.data.id}. No Plan or Apply was run.`, 'success');
    } catch (error) { showNotification(`Resource Manager export: ${error.message}`, 'error'); }
}

// Delete container instance
async function deleteContainerInstance(instanceId) {
    const isMaster = currentEditingInstance?.id === instanceId && currentEditingInstance?.freeformTags?.ciComposeRole === 'master';
    if (isMaster) return runGroupOperation(instanceId, 'delete');
    if (currentEditingInstance?.id === instanceId && currentEditingInstance?.freeformTags?.ciComposeRole === 'child') return showNotification('Auto-scaled replica. Manage this group through its master.', 'warning');
    if (!confirm('Are you sure you want to delete this container instance?')) {
        return;
    }
    
    try {
        showNotification('Deleting container instance...', 'info');
        
        const response = await fetch(buildOCIUrl(`/api/oci/container-instances/${instanceId}`, { configId: configurationState.id }), {
            method: 'DELETE'
        });
        
        const data = await response.json();
        
        if (data.success) {
            showNotification('Container Instance delete submitted succesfully!', 'success');
            
            // Close the details modal
            const modalElement = document.getElementById('containerInstanceModal');
            if (modalElement) {
                const modal = bootstrap.Modal.getInstance(modalElement);
                if (modal) {
                    modal.hide();
                }
            }
            
            // Reload container instances
            await loadContainerInstances();
        } else {
            throw new Error(data.error || 'Failed to delete container instance');
        }
    } catch (error) {
        console.error('Error deleting container instance:', error);
        showNotification(`Error deleting container instance: ${error.message}`, 'error');
    }
}

function getStateColor(state) {
    if (!state) return 'secondary';
    const stateLower = state.toLowerCase();
    if (stateLower === 'active' || stateLower === 'running') return 'success';
    if (stateLower === 'creating' || stateLower === 'updating' || stateLower === 'inactive') return 'warning';
    if (stateLower === 'stopped' || stateLower === 'stopping') return 'info';
    if (stateLower === 'failed' || stateLower === 'deleting') return 'danger';
    if (stateLower === 'deleted') return 'secondary';
    return 'secondary';
}

// Check if state should show a spinner
function shouldShowSpinner(state) {
    if (!state) return false;
    const stateLower = state.toLowerCase();
    return stateLower === 'creating' || stateLower === 'updating' || stateLower === 'deleting';
}

// Get state badge HTML with optional spinner
function getStateBadgeHtml(state) {
    const stateLower = (state || '').toLowerCase();
    const spinnerHtml = shouldShowSpinner(state) 
        ? '<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>'
        : '';
    return `<span class="badge bg-${getStateColor(state)}">${spinnerHtml}${state || 'N/A'}</span>`;
}


// Sidecar data storage
let defaultSidecars = [];
let customSidecars = [];
let sidecars = []; // Combined array for backward compatibility

// Load sidecars from JSON and localStorage
async function loadSidecars() {
    try {
        // Load default sidecars from JSON
        const response = await fetch('/sidecars.json');
        if (response.ok) {
            defaultSidecars = await response.json();
            // Mark as default
            defaultSidecars.forEach(sidecar => {
                sidecar.isDefault = true;
            });
        } else {
            console.error('Failed to load sidecars.json');
            defaultSidecars = [];
        }
    } catch (error) {
        console.error('Error loading sidecars.json:', error);
        defaultSidecars = [];
    }
    
    // Load custom sidecars from localStorage
    try {
        const savedCustomSidecars = localStorage.getItem('customSidecars');
        if (savedCustomSidecars) {
            customSidecars = JSON.parse(savedCustomSidecars);
        } else {
            customSidecars = [];
        }
    } catch (error) {
        console.error('Error loading custom sidecars:', error);
        customSidecars = [];
    }
    
    // Combine for backward compatibility
    sidecars = [...defaultSidecars, ...customSidecars];
}

// Initialize sidecars on page load
loadSidecars();

// Shape configurations with max resources
const shapeConfigs = {
    'CI.Standard.E2.Flex': { maxMemory: 8, maxVcpu: 1 },
    'CI.Standard.E3.Flex': { maxMemory: 16, maxVcpu: 2 },
    'CI.Standard.E4.Flex': { maxMemory: 32, maxVcpu: 4 },
    'CI.Standard.E5.Flex': { maxMemory: 64, maxVcpu: 8 }
};

async function showCreateContainerInstanceModal() {
    // Reset form and containers
    containersData = [];
    document.getElementById('createContainerInstanceForm').reset();
    reviewedAutoscaling = configurationResources[getConfiguration().projectName]?.autoscaling || null;
    renderCreateAutoscalingSummary();
    if (typeof renderCreateApiGatewaySummary === 'function') renderCreateApiGatewaySummary();
    
    // Load ports and volumes for the current CI name (projectName) from localStorage
    const config = getConfiguration();
    loadPortsAndVolumesForCIName(config.projectName);
    
    // Calculate next container instance number by finding the highest existing number
    let nextNumber = 1;
    if (config.projectName) {
        try {
            const params = buildQueryString();
            const response = await fetch(`/api/oci/container-instances?${params}`);
            const data = await response.json();
            
            if (data.success && data.data && data.data.length > 0) {
                const matchingInstances = data.data.filter(instance =>
                    containerInstanceMatchesProjectName(instance, config.projectName)
                );
                
                // Extract numbers from display names matching pattern "projectName N"
                const numbers = [];
                matchingInstances.forEach(instance => {
                    const displayName = instance.displayName || '';
                    // Match pattern: "projectName N" or "projectNameN" where N is a number
                    const regex = new RegExp(`^${escapeRegExp(config.projectName)}\\s*(\\d+)$`, 'i');
                    const match = displayName.match(regex);
                    if (match) {
                        numbers.push(parseInt(match[1], 10));
                    }
                });
                
                if (numbers.length > 0) {
                    nextNumber = Math.max(...numbers) + 1;
                }
            }
        } catch (error) {
            console.error('Error fetching container instances for name calculation:', error);
            // Fallback to using containerInstancesCount if fetch fails
            nextNumber = containerInstancesCount + 1;
        }
    }
    
    // Set default CI name: projectName (nextNumber)
    const defaultName = config.projectName ? `${config.projectName} ${nextNumber}` : '';
    document.getElementById('ciName').value = defaultName;
    
    // Set default shape config: CI.Standard.E4.Flex (readonly), memory 16GB, ocpus 1
    document.getElementById('ciShape').value = 'CI.Standard.E4.Flex';
    document.getElementById('ciShapeMemory').value = '16';
    document.getElementById('ciShapeOcpus').value = '1';
    // Set default architecture to x86
    const archX86 = document.getElementById('ciArchX86');
    const archARM64 = document.getElementById('ciArchARM64');
    if (archX86) archX86.checked = true;
    if (archARM64) archARM64.checked = false;
    
    // Track previous architecture to detect changes
    let previousArchitecture = 'x86';
    
    // Function to update memory and OCPU dropdowns based on architecture
    const updateMemoryAndOcpuDropdowns = (architecture) => {
        const memorySelect = document.getElementById('ciShapeMemory');
        const ocpusSelect = document.getElementById('ciShapeOcpus');
        
        if (memorySelect) {
            memorySelect.innerHTML = '';
            if (architecture === 'ARM64') {
                // ARM64: 6 to 96 in increments of 6
                for (let mem = 6; mem <= 96; mem += 6) {
                    const option = document.createElement('option');
                    option.value = mem.toString();
                    option.textContent = `${mem} GB`;
                    if (mem === 6) option.selected = true; // Default to 6
                    memorySelect.appendChild(option);
                }
            } else {
                // x86: 16, 32, 64, 96, 128
                const x86MemoryOptions = [16, 32, 64, 96, 128];
                x86MemoryOptions.forEach(mem => {
                    const option = document.createElement('option');
                    option.value = mem.toString();
                    option.textContent = `${mem} GB`;
                    if (mem === 16) option.selected = true; // Default to 16
                    memorySelect.appendChild(option);
                });
            }
        }
        
        if (ocpusSelect) {
            ocpusSelect.innerHTML = '';
            if (architecture === 'ARM64') {
                // ARM64: 1-16
                for (let ocpu = 1; ocpu <= 16; ocpu++) {
                    const option = document.createElement('option');
                    option.value = ocpu.toString();
                    option.textContent = `${ocpu} OCPU`;
                    if (ocpu === 1) option.selected = true; // Default to 1
                    ocpusSelect.appendChild(option);
                }
            } else {
                // x86: 1-8
                for (let ocpu = 1; ocpu <= 8; ocpu++) {
                    const option = document.createElement('option');
                    option.value = ocpu.toString();
                    option.textContent = `${ocpu} OCPU`;
                    if (ocpu === 1) option.selected = true; // Default to 1
                    ocpusSelect.appendChild(option);
                }
            }
        }
    };
    
    // Add event listeners to update shape and dropdowns when architecture changes
    const updateShapeFromArchitecture = () => {
        const selectedArch = document.querySelector('input[name="ciArchitecture"]:checked')?.value || 'x86';
        
        // Check if architecture actually changed and containers are already added
        if (selectedArch !== previousArchitecture && containersData && containersData.length > 0) {
            showNotification('You are changing the deployment architecture. Please make sure containers are compatible with this change.', 'warning', 8000);
        }
        
        // Update previous architecture
        previousArchitecture = selectedArch;
        
        const shapeField = document.getElementById('ciShape');
        if (shapeField) {
            shapeField.value = selectedArch === 'ARM64' ? 'CI.Standard.A1.Flex' : 'CI.Standard.E4.Flex';
        }
        // Update memory and OCPU dropdowns
        updateMemoryAndOcpuDropdowns(selectedArch);
    };
    
    // Initialize dropdowns for default architecture (x86)
    updateMemoryAndOcpuDropdowns('x86');
    
    // Remove existing listeners to avoid duplicates
    if (archX86) {
        archX86.removeEventListener('change', updateShapeFromArchitecture);
        archX86.addEventListener('change', updateShapeFromArchitecture);
    }
    if (archARM64) {
        archARM64.removeEventListener('change', updateShapeFromArchitecture);
        archARM64.addEventListener('change', updateShapeFromArchitecture);
    }
    
    // Load compartment name
    try {
        if (config.compartmentId) {
            const compResponse = await fetch(buildOCIUrl(`/api/oci/compartments/${config.compartmentId}`));
            const compData = await compResponse.json();
            if (compData.success && compData.data) {
                document.getElementById('ciCompartmentName').value = compData.data.name || config.compartmentId;
            } else {
                document.getElementById('ciCompartmentName').value = config.compartmentId;
            }
        }
    } catch (error) {
        console.error('Error loading compartment name:', error);
    }
    
    // Load subnets dropdown
    await loadSubnetsForCI(config.compartmentId);
    
    // Update tables
    updateContainersTable();
    updateVolumesTable();
    updatePortsTable();
    updateFileStoragesTable();
    
    // Show modal
    const modal = new bootstrap.Modal(document.getElementById('createContainerInstanceModal'));
    modal.show();
}

function updateShapeInfo() {
    const shapeSelect = document.getElementById('ciShape');
    const shapeInfo = document.getElementById('shapeInfo');
    const selectedShape = shapeSelect.value;
    
    if (selectedShape && shapeConfigs[selectedShape]) {
        const config = shapeConfigs[selectedShape];
        shapeInfo.textContent = `Max resources: ${config.maxMemory} GB memory, ${config.maxVcpu} vOCPU`;
    } else {
        shapeInfo.textContent = 'Select a shape to see max resources';
    }
}

// Update port dropdown in container edit modal
function updateContainerPortDropdown() {
    const portSelect = document.getElementById('editContainerPort');
    if (!portSelect) return;
    
    // Save current selection before rebuilding (by port number if possible)
    let currentSelection = portSelect.value;
    let currentPortNumber = null;
    if (currentSelection && currentSelection !== '') {
        const selectedOption = portSelect.options[portSelect.selectedIndex];
        if (selectedOption && selectedOption.textContent) {
            // Try to extract port number from selected option text
            const portMatch = selectedOption.textContent.match(/\((\d+)\)|Port (\d+)/);
            if (portMatch) {
                currentPortNumber = parseInt(portMatch[1] || portMatch[2]);
            }
        }
    }
    
    // Clear existing options except "No port"
    portSelect.innerHTML = '<option value="">No port</option>';
    
    // Determine which ports to use based on context
    let portsToUse = portsData;
    
    // If we're in CI edit mode (details context), use details ports
    if (editingDetailsContext && editingDetailsContext.type === 'details') {
        const instanceId = editingDetailsContext.instanceId || currentEditingInstance?.id;
        if (instanceId) {
            const detailsPorts = window[`detailsPorts_${instanceId}`] || [];
            // Also load from localStorage for this CI name
            const config = getConfiguration();
            if (config.projectName) {
                const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
                const localStoragePorts = existingData.ports || [];
                // Merge: use detailsPorts from tags, but also include localStorage ports that don't exist
                const mergedPorts = [...detailsPorts];
                localStoragePorts.forEach(localPort => {
                    const portNum = typeof localPort.port === 'number' ? localPort.port : parseInt(localPort.port);
                    const exists = mergedPorts.some(p => {
                        const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
                        return pPortNum === portNum;
                    });
                    if (!exists) {
                        mergedPorts.push({
                            port: portNum,
                            name: localPort.name || null
                        });
                    }
                });
                portsToUse = mergedPorts;
            } else {
                portsToUse = detailsPorts;
            }
        }
    }
    
    // Add options for each port
    let restoredIndex = -1;
    portsToUse.forEach((port, index) => {
        const option = document.createElement('option');
        option.value = index.toString();
        const portNum = typeof port.port === 'number' ? port.port : parseInt(port.port);
        const displayText = port.name ? `${port.name} (${portNum})` : `Port ${portNum}`;
        option.textContent = displayText;
        portSelect.appendChild(option);
        
        // If we had a selection, try to restore it by matching port number
        if (currentPortNumber !== null && portNum === currentPortNumber) {
            restoredIndex = index;
        }
    });
    
    // Restore selection if we had one
    if (restoredIndex >= 0) {
        portSelect.value = restoredIndex.toString();
        portSelect.selectedIndex = restoredIndex + 1; // +1 because of "No port" option
    } else if (currentSelection && currentSelection !== '') {
        // Try to restore by index if port number didn't match
        const indexNum = parseInt(currentSelection);
        if (!isNaN(indexNum) && indexNum >= 0 && indexNum < portsToUse.length) {
            portSelect.value = currentSelection;
            portSelect.selectedIndex = indexNum + 1; // +1 because of "No port" option
        }
    }
    
    // Also check for data-selected-port attribute and restore selection
    const selectedPortAttr = portSelect.getAttribute('data-selected-port');
    if (selectedPortAttr) {
        const targetPortNum = parseInt(selectedPortAttr);
        for (let i = 0; i < portsToUse.length; i++) {
            const port = portsToUse[i];
            const portNum = typeof port.port === 'number' ? port.port : parseInt(port.port);
            if (portNum === targetPortNum) {
                portSelect.value = i.toString();
                portSelect.selectedIndex = i + 1; // +1 because of "No port" option
                break;
            }
        }
    }
}

// Container CRUD functions
function addContainerToTable() {
    // Reset edit form
    document.getElementById('editContainerForm').reset();
    document.getElementById('editContainerIndex').value = '';
    
    // Set modal title to "Add Container"
    const modalTitle = document.getElementById('editContainerModalTitle');
    if (modalTitle) {
        modalTitle.textContent = 'Add Container';
    }
    
    // Populate memory dropdown based on CI architecture
    const archRadio = document.querySelector('input[name="ciArchitecture"]:checked');
    const architecture = archRadio ? archRadio.value : 'x86';
    
    // Get CI's memory and OCPU as defaults
    const ciMemory = document.getElementById('ciShapeMemory')?.value || (architecture === 'ARM64' ? '6' : '16');
    const ciOcpus = document.getElementById('ciShapeOcpus')?.value || '1';
    
    populateContainerMemoryDropdown(architecture, ciMemory);
    populateContainerVcpuDropdown(architecture, ciOcpus);
    
    // Update port dropdown
    updateContainerPortDropdown();
    
    // Reset tabs to first tab
    const envTab = document.getElementById('env-tab');
    const envPane = document.getElementById('env-pane');
    envTab.classList.add('active');
    envPane.classList.add('show', 'active');
    
    const argsTab = document.getElementById('args-tab');
    const cmdTab = document.getElementById('cmd-tab');
    const argsPane = document.getElementById('args-pane');
    const cmdPane = document.getElementById('cmd-pane');
    argsTab.classList.remove('active');
    cmdTab.classList.remove('active');
    argsPane.classList.remove('show', 'active');
    cmdPane.classList.remove('show', 'active');
    
    // Show modal
    const modalElement = document.getElementById('editContainerModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function editContainer(index) {
    const container = containersData[index];
    
    // Set modal title to "Edit Container"
    const modalTitle = document.getElementById('editContainerModalTitle');
    if (modalTitle) {
        modalTitle.textContent = 'Edit Container';
    }
    
    document.getElementById('editContainerIndex').value = index;
    document.getElementById('editContainerName').value = container.displayName || '';
    document.getElementById('editContainerImage').value = container.imageUrl || '';
    document.getElementById('editContainerDisableResourcePrincipal').checked = container.isResourcePrincipalDisabled === true;
    
    // Populate memory dropdown based on CI architecture
    const archRadio = document.querySelector('input[name="ciArchitecture"]:checked');
    const architecture = archRadio ? archRadio.value : 'x86';
    const memoryValue = container.resourceConfig?.memoryInGBs || (architecture === 'ARM64' ? '6' : '16');
    const vcpuValue = container.resourceConfig?.vcpus || '1';
    
    populateContainerMemoryDropdown(architecture, memoryValue);
    populateContainerVcpuDropdown(architecture, vcpuValue);
    
    // Update port dropdown
    updateContainerPortDropdown();
    
    // Set selected port if container has one
    if (container.portIndex !== undefined && container.portIndex !== null && container.portIndex !== '') {
        document.getElementById('editContainerPort').value = container.portIndex.toString();
    } else {
        document.getElementById('editContainerPort').value = '';
    }
    
    // Convert env vars object to comma-separated KEY=VALUE string
    if (container.environmentVariables && typeof container.environmentVariables === 'object') {
        const envArray = Object.entries(container.environmentVariables).map(([key, value]) => `${key}=${value}`);
        document.getElementById('editContainerEnvVars').value = envArray.join(', ');
    } else {
        document.getElementById('editContainerEnvVars').value = '';
    }
    
    // Convert args array to comma-separated string
    if (Array.isArray(container.arguments) && container.arguments.length > 0) {
        document.getElementById('editContainerArgs').value = container.arguments.join(', ');
    } else {
        document.getElementById('editContainerArgs').value = '';
    }
    
    // Convert command array to comma-separated string
    if (Array.isArray(container.command) && container.command.length > 0) {
        document.getElementById('editContainerCmd').value = container.command.join(', ');
    } else {
        document.getElementById('editContainerCmd').value = '';
    }
    
    // Reset tabs to first tab
    const envTab = document.getElementById('env-tab');
    const envPane = document.getElementById('env-pane');
    envTab.classList.add('active');
    envPane.classList.add('show', 'active');
    
    const argsTab = document.getElementById('args-tab');
    const cmdTab = document.getElementById('cmd-tab');
    const argsPane = document.getElementById('args-pane');
    const cmdPane = document.getElementById('cmd-pane');
    argsTab.classList.remove('active');
    cmdTab.classList.remove('active');
    argsPane.classList.remove('show', 'active');
    cmdPane.classList.remove('show', 'active');
    
    const modalElement = document.getElementById('editContainerModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function deleteContainer(index) {
    if (confirm('Are you sure you want to delete this container?')) {
        containersData.splice(index, 1);
        updateContainersTable();
    }
}

function saveEditedContainer() {
    const form = document.getElementById('editContainerForm');
    if (!form.checkValidity()) {
        form.reportValidity();
        return;
    }
    
    const index = document.getElementById('editContainerIndex').value;
    const container = {
        displayName: document.getElementById('editContainerName').value.trim(),
        imageUrl: document.getElementById('editContainerImage').value.trim(),
        isResourcePrincipalDisabled: document.getElementById('editContainerDisableResourcePrincipal').checked,
        resourceConfig: {
            memoryInGBs: parseFloat(document.getElementById('editContainerMemory').value),
            vcpus: parseFloat(document.getElementById('editContainerVcpus').value)
        }
    };
    
    // Store selected port index
    // Store selected port index - handle 0 as valid index
    const portSelect = document.getElementById('editContainerPort');
    let portIndex = '';
    
    // First, try to get from editing context (set when port was added)
    if (editingDetailsContext && editingDetailsContext.selectedPortIndex !== undefined) {
        portIndex = editingDetailsContext.selectedPortIndex.toString();
        // Clear it after using
        delete editingDetailsContext.selectedPortIndex;
    }
    
    // If not in context, try reading from dropdown
    if ((!portIndex || portIndex === '') && portSelect) {
        // Try value first
        portIndex = portSelect.value;
        // If value is empty but selectedIndex is set, use that
        if ((!portIndex || portIndex === '') && portSelect.selectedIndex > 0) {
            portIndex = portSelect.options[portSelect.selectedIndex].value;
        }
        // If still empty, try to find by data-selected-port attribute
        if ((!portIndex || portIndex === '') && portSelect.hasAttribute('data-selected-port')) {
            const selectedPortNum = parseInt(portSelect.getAttribute('data-selected-port'));
            // Find the port in the dropdown by port number
            for (let i = 0; i < portSelect.options.length; i++) {
                const option = portSelect.options[i];
                if (option.value !== '') {
                    const portMatch = option.textContent.match(/\((\d+)\)|Port (\d+)/);
                    if (portMatch && (parseInt(portMatch[1] || portMatch[2]) === selectedPortNum)) {
                        portIndex = option.value;
                        break;
                    }
                }
            }
        }
    }
    
    if (portIndex !== '' && portIndex !== null && portIndex !== undefined && !isNaN(parseInt(portIndex))) {
        container.portIndex = parseInt(portIndex);
    } else {
        container.portIndex = null;
    }
    
    // Clear the data attribute after reading
    if (portSelect) {
        portSelect.removeAttribute('data-selected-port');
    }
    
    // Parse environment variables (comma-separated KEY=VALUE pairs)
    const envVarsStr = document.getElementById('editContainerEnvVars').value.trim();
    if (envVarsStr) {
        const envVars = {};
        envVarsStr.split(',').forEach(pair => {
            const trimmed = pair.trim();
            const eqIndex = trimmed.indexOf('=');
            if (eqIndex > 0) {
                const key = trimmed.substring(0, eqIndex).trim();
                const value = trimmed.substring(eqIndex + 1).trim();
                if (key) {
                    envVars[key] = value;
                }
            }
        });
        if (Object.keys(envVars).length > 0) {
            container.environmentVariables = envVars;
        }
    }
    
    // Parse arguments (comma-separated values)
    const argsStr = document.getElementById('editContainerArgs').value.trim();
    if (argsStr) {
        container.arguments = argsStr.split(',').map(arg => arg.trim()).filter(arg => arg.length > 0);
    }
    
    // Parse command (comma-separated values)
    const cmdStr = document.getElementById('editContainerCmd').value.trim();
    if (cmdStr) {
        container.command = cmdStr.split(',').map(cmd => cmd.trim()).filter(cmd => cmd.length > 0);
    }
    
    // Check if we're editing in details modal context
    if (editingDetailsContext && editingDetailsContext.type === 'details') {
        const instanceId = editingDetailsContext.instanceId;
        const containers = window[`detailsContainers_${instanceId}`] || [];
        
        // Add port info from details ports - use portIndex if set, otherwise keep existing port
        // Use the same merged ports array logic as updateContainerPortDropdown
        if (container.portIndex !== undefined && container.portIndex !== null) {
            const detailsPorts = window[`detailsPorts_${instanceId}`] || [];
            let portsToUse = detailsPorts;
            
            // Merge with localStorage ports (same logic as dropdown)
            const config = getConfiguration();
            if (config.projectName) {
                const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
                const localStoragePorts = existingData.ports || [];
                const mergedPorts = [...detailsPorts];
                localStoragePorts.forEach(localPort => {
                    const portNum = typeof localPort.port === 'number' ? localPort.port : parseInt(localPort.port);
                    const exists = mergedPorts.some(p => {
                        const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
                        return pPortNum === portNum;
                    });
                    if (!exists) {
                        mergedPorts.push({
                            port: portNum,
                            name: localPort.name || null
                        });
                    }
                });
                portsToUse = mergedPorts;
            }
            
            // Use the merged array to look up the port by index
            const portIndex = parseInt(container.portIndex);
            if (portsToUse[portIndex]) {
                container.port = portsToUse[portIndex].port.toString();
                // Preserve portIndex for saveCIChanges
                container.portIndex = portIndex;
            } else {
                // If portIndex doesn't match, clear port and portIndex
                container.port = null;
                container.portIndex = null;
            }
        } else {
            // If no portIndex selected, clear port and portIndex
            container.port = null;
            container.portIndex = null;
        }
        
        // Preserve lifecycleState
        if (index !== '' && index !== null && containers[parseInt(index)]) {
            container.lifecycleState = containers[parseInt(index)].lifecycleState;
        }
        
        if (index === '' || index === null) {
            // Add new container
            containers.push(container);
        } else {
            // Update existing container
            containers[parseInt(index)] = container;
        }
        
        window[`detailsContainers_${instanceId}`] = containers;
        refreshDetailsContainersTable(instanceId);
        editingDetailsContext = null;
        // Don't reset isInEditMode - we're still in edit mode after saving a container
        // Ensure buttons are still visible after refresh
        // Use setTimeout to ensure the table has been fully rendered
        if (isInEditMode) {
            setTimeout(() => {
                const updatedContainers = window[`detailsContainers_${instanceId}`] || [];
                updatedContainers.forEach((container, idx) => {
                    const actionsCell = document.getElementById(`containerActions_${idx}`);
                    if (actionsCell) {
                        actionsCell.style.display = 'table-cell';
                    }
                });
                // Also ensure the Actions header is visible
                const table = document.getElementById('detailsContainersTableBody')?.closest('table');
                if (table) {
                    const thead = table.querySelector('thead tr');
                    if (thead) {
                        const headers = thead.querySelectorAll('th');
                        if (headers.length > 5) {
                            const actionsHeader = headers[headers.length - 2];
                            if (actionsHeader) {
                                actionsHeader.style.display = 'table-cell';
                                actionsHeader.style.borderBottom = '1px solid #dee2e6';
                            }
                        }
                    }
                }
            }, 100);
        }
    } else {
        // Normal creation flow
        if (index === '' || index === null) {
            // Add new container
            containersData.push(container);
        } else {
            // Update existing container
            containersData[parseInt(index)] = container;
        }
        
        updateContainersTable();
    }
    
    const modal = bootstrap.Modal.getInstance(document.getElementById('editContainerModal'));
    modal.hide();
}

function updateContainersTable() {
    const tbody = document.getElementById('containersTableBody');
    
    if (containersData.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No containers added yet. Click "Add Container" to add one.</td></tr>';
        return;
    }
    
    // Detect overlapping ports
    const portMap = new Map(); // port number -> array of container indices
    containersData.forEach((container, index) => {
        if (container.portIndex !== undefined && container.portIndex !== null && container.portIndex !== '') {
            const portIndex = parseInt(container.portIndex);
            if (portsData[portIndex]) {
                const port = portsData[portIndex];
                const portNum = typeof port.port === 'number' ? port.port : parseInt(port.port);
                if (!isNaN(portNum)) {
                    if (!portMap.has(portNum)) {
                        portMap.set(portNum, []);
                    }
                    portMap.get(portNum).push(index);
                }
            }
        }
    });
    
    // Find containers with overlapping ports
    const overlappingIndices = new Set();
    let hasOverlapping = false;
    portMap.forEach((indices, portNum) => {
        if (indices.length > 1) {
            hasOverlapping = true;
            indices.forEach(idx => overlappingIndices.add(idx));
        }
    });
    
    // Show notification if overlapping ports detected
    if (hasOverlapping) {
        showNotification('Warning: Some containers have overlapping port numbers. Please ensure each container uses a unique port.', 'warning', 5000);
    }
    
    tbody.innerHTML = containersData.map((container, index) => {
        const memory = container.resourceConfig?.memoryInGBs || 'N/A';
        const vcpus = container.resourceConfig?.vcpus || 'N/A';
        
        // Get port display text - show "name(port)" or just "port" if name is empty
        let portDisplay = '-';
        if (container.portIndex !== undefined && container.portIndex !== null && container.portIndex !== '') {
            const portIndex = parseInt(container.portIndex);
            if (portsData[portIndex]) {
                const port = portsData[portIndex];
                portDisplay = port.name && port.name.trim() ? `${port.name} (${port.port})` : `${port.port}`;
            }
        }
        
        // Apply red background only to port cell if port overlaps
        const isOverlapping = overlappingIndices.has(index);
        const portCellStyle = isOverlapping ? 'background-color: #dc3545 !important; color: #ffffff !important;' : '';
        
        // Prepare tooltip data attributes
        const envVars = container.environmentVariables || {};
        const cmd = container.command || [];
        const args = container.arguments || [];
        const envVarsJson = escapeHtmlAttribute(JSON.stringify(envVars));
        const cmdJson = escapeHtmlAttribute(JSON.stringify(cmd));
        const argsJson = escapeHtmlAttribute(JSON.stringify(args));
        
        return `
            <tr class="container-row-hover" data-env-vars="${envVarsJson}" data-cmd="${cmdJson}" data-args="${argsJson}">
                <td style="border-bottom: 1px solid #dee2e6;">${container.displayName || 'N/A'}</td>
                <td style="border-bottom: 1px solid #dee2e6;"><code>${container.imageUrl || 'N/A'}</code></td>
                <td style="border-bottom: 1px solid #dee2e6; ${portCellStyle}">${portDisplay}</td>
                <td style="border-bottom: 1px solid #dee2e6;">${memory}</td>
                <td style="border-bottom: 1px solid #dee2e6;">${vcpus}</td>
                <td style="border-bottom: 1px solid #dee2e6;">
                    <button type="button" class="btn btn-info btn-sm me-1" onclick="editContainer(${index})"><i class="bi bi-pencil"></i></button>
                    <button type="button" class="btn btn-danger btn-sm" onclick="deleteContainer(${index})"><i class="bi bi-trash"></i></button>
                </td>
            </tr>
        `;
    }).join('');
    
    // Initialize hover tooltips for container rows
    setTimeout(() => {
        initializeContainerTooltips();
    }, 100);
}

// Sidecar functions
async function showAddSidecarModal() {
    await loadSidecars();
    populateAddSidecarModal();
    const modal = new bootstrap.Modal(document.getElementById('addSidecarModal'));
    modal.show();
}

function populateAddSidecarModal() {
    const container = document.getElementById('addSidecarModalBody');
    if (sidecars.length === 0) {
        container.innerHTML = '<p class="text-muted">No sidecars available. Please add sidecars in the Sidecar Gallery.</p>';
        return;
    }
    
    // Get architecture from CI create modal or CI edit mode
    let selectedArchitecture = 'x86'; // default
    if (editingDetailsContext && editingDetailsContext.type === 'details') {
        // In CI edit mode, get architecture from currentEditingInstance
        // First try freeformTags, then fall back to shape
        selectedArchitecture = currentEditingInstance?.freeformTags?.architecture;
        if (!selectedArchitecture && currentEditingInstance?.shape) {
            // Determine architecture from shape: CI.Standard.A1.Flex is ARM64, others are x86
            selectedArchitecture = currentEditingInstance.shape === 'CI.Standard.A1.Flex' ? 'ARM64' : 'x86';
        }
        selectedArchitecture = selectedArchitecture || 'x86';
    } else {
        // In CI create mode, get architecture from radio buttons
        const archRadio = document.querySelector('input[name="ciArchitecture"]:checked');
        selectedArchitecture = archRadio ? archRadio.value : 'x86';
    }
    
    // Filter sidecars by architecture (only based on arch field, ignore image tag)
    // Map sidecars to their original index in the full sidecars array
    const filteredSidecars = sidecars
        .map((sidecar, originalIndex) => ({ sidecar, originalIndex }))
        .filter(({ sidecar }) => {
            const sidecarArch = sidecar.arch || 'x86'; // Default to x86 if not specified
            
            // Normalize architecture comparison (case-insensitive)
            const normalizedSidecarArch = sidecarArch.toUpperCase();
            const normalizedSelectedArch = selectedArchitecture.toUpperCase();
            
            // Filter only based on arch field, ignore image tag
            return normalizedSidecarArch === normalizedSelectedArch;
        });
    
    if (filteredSidecars.length === 0) {
        container.innerHTML = `<p class="text-muted">No sidecars available for ${selectedArchitecture} architecture. Please add sidecars in the Sidecar Gallery.</p>`;
        return;
    }
    
    container.innerHTML = filteredSidecars.map(({ sidecar, originalIndex }) => `
        <div class="col-md-6">
            <div class="card h-100">
                <div class="card-body">
                    <h6 class="card-title">${sidecar.name}</h6>
                    <p class="card-text small text-muted">${sidecar.image}</p>
                    <button type="button" class="btn btn-secondary btn-sm w-100" onclick="addSidecar(${originalIndex})">
                        Add ${sidecar.name}
                    </button>
                </div>
            </div>
        </div>
    `).join('');
}

function addSidecar(index) {
    const sidecar = sidecars[index];
    if (!sidecar) return;
    
    // Check if we're in details edit mode
    if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'sidecar') {
        addSidecarToDetails(index);
        return;
    }
    
    // Get config early for use throughout the function
    const config = getConfiguration();
    
    // Check for saved defaults (only for default sidecars)
    let effectiveSidecar = { ...sidecar };
    if (sidecar.isDefault) {
        try {
            const savedDefaults = localStorage.getItem(`sidecarDefaults_${sidecar.id}`);
            if (savedDefaults) {
                const defaults = JSON.parse(savedDefaults);
                // Merge defaults with original sidecar (defaults override)
                effectiveSidecar = {
                    ...sidecar,
                    port: defaults.port || sidecar.port || '',
                    mem: defaults.mem || sidecar.mem || '16',
                    ocpu: defaults.ocpu || sidecar.ocpu || '1',
                    envs: defaults.envs && defaults.envs.length > 0 ? defaults.envs : sidecar.envs,
                    volumes: defaults.volumes && defaults.volumes.length > 0 ? defaults.volumes : (sidecar.volumes || [])
                };
            }
        } catch (error) {
            console.error('Error loading sidecar defaults:', error);
        }
    }
    
    // Convert envs array to object format
    const environmentVariables = {};
    if (Array.isArray(effectiveSidecar.envs)) {
        effectiveSidecar.envs.forEach(env => {
            if (env.var && env.value !== undefined) {
                environmentVariables[env.var] = env.value;
            }
        });
    }
    
    // Handle port: add to ports list if it doesn't exist, then preselect it
    let portIndex = null;
    if (effectiveSidecar.port && effectiveSidecar.port.trim()) {
        const portNum = parseInt(effectiveSidecar.port.trim());
        if (!isNaN(portNum)) {
            // Check if port already exists in portsData
            const existingPortIndex = portsData.findIndex(p => {
                const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
                return pPortNum === portNum;
            });
            
            if (existingPortIndex !== -1) {
                portIndex = existingPortIndex;
            } else {
                // Add port to portsData (name can be empty)
                const newPort = { port: portNum };
                portsData.push(newPort);
                portIndex = portsData.length - 1;
                
                // Save ports to localStorage
                savePortsAndVolumesForCIName(config.projectName);
                updatePortsTable();
            }
        }
    }
    
    // Merge volumes from sidecar into volumesData (avoid duplicates by path)
    // Skip volume merging if CI was created from Docker Compose (check parsedComposeData for create flow)
    const isComposeImport = parsedComposeData !== null;
    
    // Ensure volumes is an array
    const sidecarVolumes = effectiveSidecar.volumes || sidecar.volumes || [];
    
    if (!isComposeImport && Array.isArray(sidecarVolumes) && sidecarVolumes.length > 0) {
        // Get enabled volumes from defaults if available
        let enabledVolumes = sidecarVolumes;
        if (sidecar.isDefault) {
            try {
                const savedDefaults = localStorage.getItem(`sidecarDefaults_${sidecar.id}`);
                if (savedDefaults) {
                    const defaults = JSON.parse(savedDefaults);
                    if (defaults.volumes && defaults.volumes.length > 0) {
                        // Use volumes from defaults, filtering by enabled flag
                        enabledVolumes = defaults.volumes.filter(vol => vol.enabled !== false);
                    }
                }
            } catch (error) {
                console.error('Error loading sidecar volume defaults:', error);
            }
        } else {
            // For custom sidecars, filter by enabled flag directly from volumes
            enabledVolumes = sidecarVolumes.filter(vol => vol.enabled !== false);
        }
        
        enabledVolumes.forEach(sidecarVolume => {
            if (sidecarVolume.path) {
                // Check if volume with same path already exists
                const existingVolumeIndex = volumesData.findIndex(v => v.path === sidecarVolume.path);
                if (existingVolumeIndex === -1) {
                    // Add new volume
                    volumesData.push({
                        name: sidecarVolume.name || '',
                        path: sidecarVolume.path
                    });
                } else {
                    // Update name if sidecar volume has a name and existing doesn't
                    if (sidecarVolume.name && sidecarVolume.name.trim() && (!volumesData[existingVolumeIndex].name || !volumesData[existingVolumeIndex].name.trim())) {
                        volumesData[existingVolumeIndex].name = sidecarVolume.name.trim();
                    }
                }
            }
        });
        
        // Save volumes to localStorage
        savePortsAndVolumesForCIName(config.projectName);
        
        // Force update the main page volumes table immediately using a helper function
        const updateMainVolumesTable = () => {
            const tbody = document.getElementById('volumesTableBody');
            if (tbody) {
                if (volumesData.length === 0) {
                    tbody.innerHTML = '<tr><td colspan="2" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No volumes added yet. Click "Add Volume" to add one.</td></tr>';
                } else {
                    // Dispose of existing tooltips before updating
                    const existingTooltips = tbody.querySelectorAll('[data-bs-toggle="tooltip"]');
                    existingTooltips.forEach(el => {
                        const tooltipInstance = bootstrap.Tooltip.getInstance(el);
                        if (tooltipInstance) {
                            tooltipInstance.dispose();
                        }
                    });
                    
                    tbody.innerHTML = volumesData.map((volume, index) => {
                        const path = volume.path || 'N/A';
                        const escapedPath = escapeHtml(path);
                        // If name is empty, show path instead; otherwise show name
                        const displayText = volume.name && volume.name.trim() ? volume.name : path;
                        
                        return `
                            <tr>
                                <td style="border-bottom: 1px solid #dee2e6;">
                                    <span 
                                        data-bs-toggle="tooltip" 
                                        data-bs-placement="top" 
                                        data-bs-title="${escapedPath}"
                                        style="cursor: default;"
                                    >${escapeHtml(displayText)}</span>
                                </td>
                                <td style="border-bottom: 1px solid #dee2e6;">
                                    <button type="button" class="btn btn-success btn-sm me-1" onclick="editVolume(${index})"><i class="bi bi-pencil"></i></button>
                                    <button type="button" class="btn btn-danger btn-sm" onclick="deleteVolume(${index})"><i class="bi bi-trash"></i></button>
                                </td>
                            </tr>
                        `;
                    }).join('');
                    
                    // Initialize Bootstrap tooltips for the volume paths
                    const tooltipTriggerList = tbody.querySelectorAll('[data-bs-toggle="tooltip"]');
                    const tooltipList = [...tooltipTriggerList].map(tooltipTriggerEl => new bootstrap.Tooltip(tooltipTriggerEl));
                }
            } else {
                console.warn('volumesTableBody not found in DOM');
            }
        };
        
        // Update immediately
        updateMainVolumesTable();
        
        // Also update after a very short delay to ensure DOM is ready
        setTimeout(updateMainVolumesTable, 50);
    }
    
    const container = {
        displayName: effectiveSidecar.name,
        imageUrl: effectiveSidecar.image,
        resourceConfig: {
            memoryInGBs: parseFloat(effectiveSidecar.mem || '16'),
            vcpus: parseFloat(effectiveSidecar.ocpu || '1')
        },
        environmentVariables: environmentVariables,
        portIndex: portIndex !== null ? portIndex.toString() : null
    };
    
    containersData.push(container);
    updateContainersTable();
    
    // Show notification if sidecar has environment variables that need configuration
    if (effectiveSidecar.envs && Array.isArray(effectiveSidecar.envs) && effectiveSidecar.envs.length > 0) {
        showNotification('Sidecar has been added. Please configure its environment variables and add any required volumes for proper operation.', 'info', 10000);
    }
    
    const modal = bootstrap.Modal.getInstance(document.getElementById('addSidecarModal'));
    
    // Update volumes table using the function as well
    updateVolumesTable();
    
    modal.hide();
    
    // Update volumes table after modal closes to ensure it's visible
    modal._element.addEventListener('hidden.bs.modal', function() {
        // Reload from localStorage to ensure we have the latest data (updateTables=true by default)
        const config = getConfiguration();
        loadPortsAndVolumesForCIName(config.projectName, true); // This will call updateVolumesTable() internally
        
        // Also update after a short delay to be absolutely sure
        setTimeout(() => {
            loadPortsAndVolumesForCIName(config.projectName, true); // This will call updateVolumesTable() internally
        }, 300);
    }, { once: true });
}

// Show sidecar modal for details edit mode
async function showAddSidecarModalToDetails() {
    // Ensure we're in edit mode
    if (!isInEditMode) {
        isInEditMode = true;
    }
    
    // Store context that we're adding to details BEFORE populating modal
    // This ensures populateAddSidecarModal() can detect we're in details edit mode
    editingDetailsContext = { type: 'details', instanceId: currentEditingInstance?.id, itemType: 'sidecar' };
    
    // Load and populate sidecars before showing modal
    await loadSidecars();
    populateAddSidecarModal();
    
    const modal = new bootstrap.Modal(document.getElementById('addSidecarModal'));
    modal.show();
}

// Add sidecar to details (edit mode)
function addSidecarToDetails(index) {
    const sidecar = sidecars[index];
    if (!sidecar) return;
    
    if (!editingDetailsContext || editingDetailsContext.type !== 'details' || editingDetailsContext.itemType !== 'sidecar') {
        // Fallback to normal creation flow
        addSidecar(index);
        return;
    }
    
    const instanceId = editingDetailsContext.instanceId;
    if (!instanceId) return;
    
    // Get config early for use throughout the function
    const config = getConfiguration();
    
    // Check for saved defaults (only for default sidecars)
    let effectiveSidecar = { ...sidecar };
    if (sidecar.isDefault) {
        try {
            const savedDefaults = localStorage.getItem(`sidecarDefaults_${sidecar.id}`);
            if (savedDefaults) {
                const defaults = JSON.parse(savedDefaults);
                // Merge defaults with original sidecar (defaults override)
                effectiveSidecar = {
                    ...sidecar,
                    port: defaults.port || sidecar.port || '',
                    mem: defaults.mem || sidecar.mem || '16',
                    ocpu: defaults.ocpu || sidecar.ocpu || '1',
                    envs: defaults.envs && defaults.envs.length > 0 ? defaults.envs : sidecar.envs,
                    volumes: defaults.volumes && defaults.volumes.length > 0 ? defaults.volumes : (sidecar.volumes || [])
                };
            }
        } catch (error) {
            console.error('Error loading sidecar defaults:', error);
        }
    }
    
    // Convert envs array to object format
    const environmentVariables = {};
    if (Array.isArray(effectiveSidecar.envs)) {
        effectiveSidecar.envs.forEach(env => {
            if (env.var && env.value !== undefined) {
                environmentVariables[env.var] = env.value;
            }
        });
    }
    
    // Handle port: add to detailsPorts if it doesn't exist, then preselect it
    let portIndex = null;
    if (effectiveSidecar.port && effectiveSidecar.port.trim()) {
        const portNum = parseInt(effectiveSidecar.port.trim());
        if (!isNaN(portNum)) {
            let detailsPorts = window[`detailsPorts_${instanceId}`] || [];
            
            // Check if port already exists in detailsPorts
            const existingPortIndex = detailsPorts.findIndex(p => {
                const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
                return pPortNum === portNum;
            });
            
            if (existingPortIndex !== -1) {
                portIndex = existingPortIndex;
            } else {
                // Add port to detailsPorts (name can be empty)
                const newPort = { port: portNum };
                detailsPorts.push(newPort);
                portIndex = detailsPorts.length - 1;
                window[`detailsPorts_${instanceId}`] = detailsPorts;
                
                // Also save to localStorage
                const config = getConfiguration();
                if (config.projectName) {
                    const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
                    volumesData = existingData.volumes || [];
                    fileStoragesData = existingData.fileStorages || [];
                    portsData = detailsPorts.map(p => {
                        const portObj = {
                            port: typeof p.port === 'number' ? p.port : parseInt(p.port)
                        };
                        if (p.name && p.name.trim()) {
                            portObj.name = p.name.trim();
                        }
                        return portObj;
                    });
                    savePortsAndVolumesForCIName(config.projectName);
                    updatePortsTable();
                }
                
                // Update port dropdown
                updateContainerPortDropdown();
            }
        }
    }
    
    // Merge volumes from sidecar into volumesData (avoid duplicates by path)
    // Always allow volume merging when editing an existing CI (even if originally created from compose)
    let detailsVolumes = window[`detailsVolumes_${instanceId}`] || [];
    if (effectiveSidecar.volumes && Array.isArray(effectiveSidecar.volumes) && effectiveSidecar.volumes.length > 0) {
        // Get enabled volumes from defaults if available
        let enabledVolumes = effectiveSidecar.volumes;
        if (sidecar.isDefault) {
            try {
                const savedDefaults = localStorage.getItem(`sidecarDefaults_${sidecar.id}`);
                if (savedDefaults) {
                    const defaults = JSON.parse(savedDefaults);
                    if (defaults.volumes && defaults.volumes.length > 0) {
                        // Use volumes from defaults, filtering by enabled flag
                        enabledVolumes = defaults.volumes.filter(vol => vol.enabled !== false);
                    }
                }
            } catch (error) {
                console.error('Error loading sidecar volume defaults:', error);
            }
        } else {
            // For custom sidecars, filter by enabled flag directly from volumes
            enabledVolumes = effectiveSidecar.volumes.filter(vol => vol.enabled !== false);
        }
        
        enabledVolumes.forEach(sidecarVolume => {
            if (sidecarVolume.path) {
                // Check if volume with same path already exists
                const existingVolumeIndex = detailsVolumes.findIndex(v => v.path === sidecarVolume.path);
                if (existingVolumeIndex === -1) {
                    // Add new volume
                    detailsVolumes.push({
                        name: sidecarVolume.name || '',
                        path: sidecarVolume.path
                    });
                } else {
                    // Update name if sidecar volume has a name and existing doesn't
                    if (sidecarVolume.name && sidecarVolume.name.trim() && (!detailsVolumes[existingVolumeIndex].name || !detailsVolumes[existingVolumeIndex].name.trim())) {
                        detailsVolumes[existingVolumeIndex].name = sidecarVolume.name.trim();
                    }
                }
            }
        });
        
        window[`detailsVolumes_${instanceId}`] = detailsVolumes;
        
        // Also save to localStorage
        if (config.projectName) {
            const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
            volumesData = detailsVolumes;
            portsData = existingData.ports || [];
            fileStoragesData = existingData.fileStorages || [];
            savePortsAndVolumesForCIName(config.projectName);
            // Reload volumesData from localStorage to ensure consistency
            loadPortsAndVolumesForCIName(config.projectName);
            // Refresh details volumes table
            setTimeout(() => {
                refreshDetailsVolumesTable(instanceId);
            }, 100);
        }
    }
    
    const container = {
        displayName: effectiveSidecar.name,
        imageUrl: effectiveSidecar.image,
        resourceConfig: {
            memoryInGBs: parseFloat(effectiveSidecar.mem || '16'),
            vcpus: parseFloat(effectiveSidecar.ocpu || '1')
        },
        environmentVariables: environmentVariables,
        lifecycleState: 'ACTIVE',
        portIndex: portIndex !== null ? portIndex.toString() : null
    };
    
    const containers = window[`detailsContainers_${instanceId}`] || [];
    containers.push(container);
    window[`detailsContainers_${instanceId}`] = containers;
    
    // Show notification if sidecar has environment variables that need configuration
    if (effectiveSidecar.envs && Array.isArray(effectiveSidecar.envs) && effectiveSidecar.envs.length > 0) {
        showNotification('Sidecar has been added. Please configure its environment variables and add any required volumes for proper operation.', 'info', 10000);
    }
    
    refreshDetailsContainersTable(instanceId);
    
    // Show action buttons for all containers (including the newly added one) if in edit mode
    // Use setTimeout to ensure the table has been fully rendered
    if (isInEditMode) {
        setTimeout(() => {
            const updatedContainers = window[`detailsContainers_${instanceId}`] || [];
            updatedContainers.forEach((container, idx) => {
                const actionsCell = document.getElementById(`containerActions_${idx}`);
                if (actionsCell) {
                    actionsCell.style.display = 'table-cell';
                }
            });
            // Also ensure the Actions header is visible
            const table = document.getElementById('detailsContainersTableBody')?.closest('table');
            if (table) {
                const thead = table.querySelector('thead tr');
                if (thead) {
                    const headers = thead.querySelectorAll('th');
                    if (headers.length > 5) {
                        const actionsHeader = headers[headers.length - 2];
                        if (actionsHeader) {
                            actionsHeader.style.display = 'table-cell';
                            actionsHeader.style.borderBottom = '1px solid #dee2e6';
                        }
                    }
                }
            }
        }, 100);
    }
    
    const modal = bootstrap.Modal.getInstance(document.getElementById('addSidecarModal'));
    modal.hide();
    
    editingDetailsContext = null;
    // Don't reset isInEditMode - we're still in edit mode
}

// Show About modal
function showAboutModal() {
    const modal = new bootstrap.Modal(document.getElementById('aboutModal'));
    modal.show();
}

// Sidecar Gallery functions
async function showSidecarGalleryModal() {
    await loadSidecars();
    displaySidecarGallery();
    const modal = new bootstrap.Modal(document.getElementById('sidecarGalleryModal'));
    modal.show();
}

function displaySidecarGallery() {
    const defaultContainer = document.getElementById('defaultSidecarsContainer');
    const customContainer = document.getElementById('customSidecarsContainer');
    
    // Display stock sidecars
    if (defaultSidecars.length === 0) {
        defaultContainer.innerHTML = '<p class="text-muted">No stock sidecars available.</p>';
    } else {
        defaultContainer.innerHTML = defaultSidecars.map((sidecar, index) => `
            <div class="col-md-4">
                <div class="card h-100">
                    <div class="card-body">
                        <div class="mb-2">
                            <h6 class="card-title mb-1">${sidecar.name}</h6>
                            <p class="card-text small text-muted mb-0">${sidecar.image}</p>
                        </div>
                        <div class="mb-2 small">
                            <span class="text-muted">Arch:</span> ${sidecar.arch || 'N/A'} | 
                            <span class="text-muted">Mem:</span> ${sidecar.mem || 'N/A'} GB | 
                            <span class="text-muted">OCPU:</span> ${sidecar.ocpu || 'N/A'} | 
                            <span class="text-muted">Port:</span> ${sidecar.port || '(none)'}
                        </div>
                        <button type="button" class="btn btn-secondary btn-sm w-100" onclick="viewSidecar('default', ${index})">
                            View Details
                        </button>
                    </div>
                </div>
            </div>
        `).join('');
    }
    
    // Display custom sidecars
    if (customSidecars.length === 0) {
        customContainer.innerHTML = '<p class="text-muted">No custom sidecars yet. Click "Add Custom Sidecar" to create one.</p>';
    } else {
        customContainer.innerHTML = customSidecars.map((sidecar, index) => `
            <div class="col-md-4">
                <div class="card h-100">
                    <div class="card-body">
                        <div class="mb-2">
                            <h6 class="card-title mb-1">${sidecar.name}</h6>
                            <p class="card-text small text-muted mb-0">${sidecar.image}</p>
                        </div>
                        <div class="mb-2 small">
                            <span class="text-muted">Arch:</span> ${sidecar.arch || 'N/A'} | 
                            <span class="text-muted">Mem:</span> ${sidecar.mem || 'N/A'} GB | 
                            <span class="text-muted">OCPU:</span> ${sidecar.ocpu || 'N/A'} | 
                            <span class="text-muted">Port:</span> ${sidecar.port || '(none)'}
                        </div>
                        <button type="button" class="btn btn-secondary btn-sm w-100" onclick="viewSidecar('custom', ${index})">
                            View Details
                        </button>
                    </div>
                </div>
            </div>
        `).join('');
    }
}

function viewSidecar(type, index) {
    // Only handle default sidecars; custom sidecars go directly to edit
    if (type !== 'default') {
        editCustomSidecarByIndex(index);
        return;
    }
    
    const sidecar = defaultSidecars[index];
    if (!sidecar) return;
    
    // Populate view modal
    document.getElementById('viewSidecarId').value = sidecar.id;
    document.getElementById('viewSidecarIsDefault').value = 'true';
    document.getElementById('viewSidecarName').value = sidecar.name || '';
    document.getElementById('viewSidecarImage').value = sidecar.image || '';
    // Show "(none)" when port is empty for stock sidecars
    const portValue = sidecar.port && sidecar.port.trim() ? sidecar.port : '(none)';
    document.getElementById('viewSidecarPort').value = portValue;
    document.getElementById('viewSidecarMem').value = sidecar.mem || '';
    document.getElementById('viewSidecarOcpu').value = sidecar.ocpu || '';
    document.getElementById('viewSidecarArch').value = sidecar.arch || '';
    
    // Display environment variables
    const envsContainer = document.getElementById('viewSidecarEnvs');
    if (sidecar.envs && sidecar.envs.length > 0) {
        envsContainer.innerHTML = sidecar.envs.map(env => 
            `<div class="mb-1"><strong>${env.var}:</strong> ${env.value || ''}</div>`
        ).join('');
    } else {
        envsContainer.innerHTML = '<p class="text-muted mb-0">No environment variables</p>';
    }
    
    // Hide custom sidecar buttons, show defaults button
    document.getElementById('deleteCustomSidecarBtn').style.display = 'none';
    document.getElementById('editCustomSidecarBtn').style.display = 'none';
    document.getElementById('saveDefaultsBtn').style.display = 'inline-block';
    document.getElementById('defaultSidecarDefaultsSection').style.display = 'block';
    
    // Load saved defaults for default sidecars
        loadSidecarDefaults(sidecar.id);
    
    document.getElementById('viewSidecarModalTitle').textContent = `Sidecar: ${sidecar.name}`;
    const modal = new bootstrap.Modal(document.getElementById('viewSidecarModal'));
    modal.show();
}

function loadSidecarDefaults(sidecarId) {
    try {
        const savedDefaults = localStorage.getItem(`sidecarDefaults_${sidecarId}`);
        if (savedDefaults) {
            const defaults = JSON.parse(savedDefaults);
            document.getElementById('defaultSidecarPort').value = defaults.port || '';
            document.getElementById('defaultSidecarMem').value = defaults.mem || '';
            document.getElementById('defaultSidecarOcpu').value = defaults.ocpu || '';
            
            // Display environment variable defaults
            const envsContainer = document.getElementById('defaultSidecarEnvs');
            if (defaults.envs && defaults.envs.length > 0) {
                envsContainer.innerHTML = defaults.envs.map((env, idx) => `
                    <div class="mb-2">
                        <div class="input-group input-group-sm">
                            <span class="input-group-text">${env.var}</span>
                            <input type="text" class="form-control" id="defaultEnv_${idx}" value="${env.value || ''}" data-var="${env.var}">
                        </div>
                    </div>
                `).join('');
            } else {
                // Load from original sidecar
                const sidecar = defaultSidecars.find(s => s.id === sidecarId);
                if (sidecar && sidecar.envs && sidecar.envs.length > 0) {
                    envsContainer.innerHTML = sidecar.envs.map((env, idx) => `
                        <div class="mb-2">
                            <div class="input-group input-group-sm">
                                <span class="input-group-text">${env.var}</span>
                                <input type="text" class="form-control" id="defaultEnv_${idx}" value="${env.value || ''}" data-var="${env.var}">
                            </div>
                        </div>
                    `).join('');
                } else {
                    envsContainer.innerHTML = '<p class="text-muted mb-0">No environment variables</p>';
                }
            }
            
            // Display volume defaults
            const volumesContainer = document.getElementById('defaultSidecarVolumes');
            if (defaults.volumes && defaults.volumes.length > 0) {
                volumesContainer.innerHTML = defaults.volumes.map((vol, idx) => `
                    <div class="mb-2 volume-row">
                        <div class="input-group input-group-sm">
                            <span class="input-group-text">
                                <input type="checkbox" class="form-check-input" data-volume-enabled ${vol.enabled !== false ? 'checked' : ''} title="Enable automatic volume merging">
                            </span>
                            <span class="input-group-text">Name</span>
                            <input type="text" class="form-control" data-volume-name value="${vol.name || ''}" placeholder="e.g., data">
                            <span class="input-group-text">Path</span>
                            <input type="text" class="form-control" data-volume-path value="${vol.path || ''}" placeholder="e.g., /data" required>
                        </div>
                    </div>
                `).join('');
            } else {
                // Load from original sidecar
                const sidecar = defaultSidecars.find(s => s.id === sidecarId);
                if (sidecar && sidecar.volumes && sidecar.volumes.length > 0) {
                    volumesContainer.innerHTML = sidecar.volumes.map((vol, idx) => `
                        <div class="mb-2 volume-row">
                            <div class="input-group input-group-sm">
                                <span class="input-group-text">
                                    <input type="checkbox" class="form-check-input" data-volume-enabled checked title="Enable automatic volume merging">
                                </span>
                                <span class="input-group-text">Name</span>
                                <input type="text" class="form-control" data-volume-name value="${vol.name || ''}" placeholder="e.g., data">
                                <span class="input-group-text">Path</span>
                                <input type="text" class="form-control" data-volume-path value="${vol.path || ''}" placeholder="e.g., /data" required>
                            </div>
                        </div>
                    `).join('');
                } else {
                    volumesContainer.innerHTML = '<p class="text-muted mb-0">No volumes</p>';
                }
            }
        } else {
            // Load from original sidecar
            const sidecar = defaultSidecars.find(s => s.id === sidecarId);
            if (sidecar) {
                document.getElementById('defaultSidecarPort').value = sidecar.port || '';
                document.getElementById('defaultSidecarMem').value = sidecar.mem || '';
                document.getElementById('defaultSidecarOcpu').value = sidecar.ocpu || '';
                
                const envsContainer = document.getElementById('defaultSidecarEnvs');
                if (sidecar.envs && sidecar.envs.length > 0) {
                    envsContainer.innerHTML = sidecar.envs.map((env, idx) => `
                        <div class="mb-2">
                            <div class="input-group input-group-sm">
                                <span class="input-group-text">${env.var}</span>
                                <input type="text" class="form-control" id="defaultEnv_${idx}" value="${env.value || ''}" data-var="${env.var}">
                            </div>
                        </div>
                    `).join('');
                } else {
                    envsContainer.innerHTML = '<p class="text-muted mb-0">No environment variables</p>';
                }
                
                // Load volumes from original sidecar
                const volumesContainer = document.getElementById('defaultSidecarVolumes');
                if (sidecar.volumes && sidecar.volumes.length > 0) {
                    volumesContainer.innerHTML = sidecar.volumes.map((vol, idx) => `
                        <div class="mb-2 volume-row">
                            <div class="input-group input-group-sm">
                                <span class="input-group-text">
                                    <input type="checkbox" class="form-check-input" data-volume-enabled checked title="Enable automatic volume merging">
                                </span>
                                <span class="input-group-text">Name</span>
                                <input type="text" class="form-control" data-volume-name value="${vol.name || ''}" placeholder="e.g., data">
                                <span class="input-group-text">Path</span>
                                <input type="text" class="form-control" data-volume-path value="${vol.path || ''}" placeholder="e.g., /data" required>
                            </div>
                        </div>
                    `).join('');
                } else {
                    volumesContainer.innerHTML = '<p class="text-muted mb-0">No volumes</p>';
                }
            }
        }
    } catch (error) {
        console.error('Error loading sidecar defaults:', error);
    }
}

function saveSidecarDefaults() {
    const sidecarId = document.getElementById('viewSidecarId').value;
    const defaults = {
        port: document.getElementById('defaultSidecarPort').value,
        mem: document.getElementById('defaultSidecarMem').value,
        ocpu: document.getElementById('defaultSidecarOcpu').value,
        envs: [],
        volumes: []
    };
    
    // Collect environment variable defaults
    const envsContainer = document.getElementById('defaultSidecarEnvs');
    const envInputs = envsContainer.querySelectorAll('input[data-var]');
    envInputs.forEach(input => {
        defaults.envs.push({
            var: input.getAttribute('data-var'),
            value: input.value
        });
    });
    
    // Collect volume defaults
    const volumesContainer = document.getElementById('defaultSidecarVolumes');
    const volumeRows = volumesContainer.querySelectorAll('.volume-row');
    volumeRows.forEach(row => {
        const nameInput = row.querySelector('input[data-volume-name]');
        const pathInput = row.querySelector('input[data-volume-path]');
        const enabledCheckbox = row.querySelector('input[data-volume-enabled]');
        if (pathInput && pathInput.value.trim()) {
            defaults.volumes.push({
                name: nameInput ? nameInput.value.trim() : '',
                path: pathInput.value.trim(),
                enabled: enabledCheckbox ? enabledCheckbox.checked : true
            });
        }
    });
    
    try {
        localStorage.setItem(`sidecarDefaults_${sidecarId}`, JSON.stringify(defaults));
        showNotification('Default values saved successfully!', 'success');
        
        // Close the view modal
        const modal = bootstrap.Modal.getInstance(document.getElementById('viewSidecarModal'));
        modal.hide();
    } catch (error) {
        console.error('Error saving sidecar defaults:', error);
        showNotification('Error saving defaults', 'error');
    }
}

function showAddCustomSidecarModal() {
    document.getElementById('addEditCustomSidecarForm').reset();
    document.getElementById('editCustomSidecarId').value = '';
    document.getElementById('addEditCustomSidecarModalTitle').textContent = 'Add Custom Sidecar';
    document.getElementById('editCustomSidecarEnvs').innerHTML = '<p class="text-muted mb-2">No environment variables added</p>';
    document.getElementById('editCustomSidecarVolumes').innerHTML = '<p class="text-muted mb-2">No volumes added</p>';
    document.getElementById('editCustomSidecarArch').value = '';
    
    // Hide delete button when adding new sidecar
    document.getElementById('deleteCustomSidecarBtnInEdit').style.display = 'none';
    
    const modal = new bootstrap.Modal(document.getElementById('addEditCustomSidecarModal'));
    modal.show();
}

function editCustomSidecarByIndex(index) {
    const sidecar = customSidecars[index];
    if (!sidecar) return;
    
    // Populate edit form
    document.getElementById('editCustomSidecarId').value = sidecar.id;
    document.getElementById('editCustomSidecarName').value = sidecar.name || '';
    document.getElementById('editCustomSidecarImage').value = sidecar.image || '';
    document.getElementById('editCustomSidecarPort').value = sidecar.port || '';
    document.getElementById('editCustomSidecarMem').value = sidecar.mem || '';
    document.getElementById('editCustomSidecarOcpu').value = sidecar.ocpu || '';
    document.getElementById('editCustomSidecarArch').value = sidecar.arch || '';
    
    // Display environment variables
    const envsContainer = document.getElementById('editCustomSidecarEnvs');
    if (sidecar.envs && sidecar.envs.length > 0) {
        envsContainer.innerHTML = sidecar.envs.map((env, idx) => `
            <div class="d-flex justify-content-between align-items-center mb-2">
                <div class="flex-grow-1 me-2">
                    <input type="text" class="form-control form-control-sm" placeholder="Variable name" value="${env.var || ''}" data-env-var="${idx}">
                </div>
                <div class="flex-grow-1 me-2">
                    <input type="text" class="form-control form-control-sm" placeholder="Value" value="${env.value || ''}" data-env-value="${idx}">
                </div>
                <button type="button" class="btn btn-sm btn-danger" onclick="removeEnvFromCustomSidecar(${idx})">
                    <i class="bi bi-trash"></i>
                </button>
            </div>
        `).join('');
        window.currentCustomSidecarEnvs = [...sidecar.envs];
    } else {
        envsContainer.innerHTML = '<p class="text-muted mb-2">No environment variables added</p>';
        window.currentCustomSidecarEnvs = [];
    }
    
    // Display volumes
    const volumesContainer = document.getElementById('editCustomSidecarVolumes');
    if (sidecar.volumes && sidecar.volumes.length > 0) {
        volumesContainer.innerHTML = sidecar.volumes.map((vol, idx) => `
            <div class="mb-2 volume-row">
                <div class="input-group input-group-sm">
                    <span class="input-group-text">
                        <input type="checkbox" class="form-check-input" data-volume-enabled ${vol.enabled !== false ? 'checked' : ''} title="Enable automatic volume merging">
                    </span>
                    <span class="input-group-text">Name</span>
                    <input type="text" class="form-control" data-volume-name value="${vol.name || ''}" placeholder="e.g., data">
                    <span class="input-group-text">Path</span>
                    <input type="text" class="form-control" data-volume-path value="${vol.path || ''}" placeholder="e.g., /data" required>
                    <button type="button" class="btn btn-outline-danger btn-sm" onclick="removeVolumeFromCustomSidecar(${idx})">
                        <i class="bi bi-trash"></i>
                    </button>
                </div>
            </div>
        `).join('');
    } else {
        volumesContainer.innerHTML = '<p class="text-muted mb-2">No volumes added</p>';
    }
    
    // Show delete button and set modal title
    document.getElementById('deleteCustomSidecarBtnInEdit').style.display = 'inline-block';
    document.getElementById('addEditCustomSidecarModalTitle').textContent = 'Edit Custom Sidecar';
    
    const editModal = new bootstrap.Modal(document.getElementById('addEditCustomSidecarModal'));
    editModal.show();
}

function editCustomSidecar() {
    // Legacy function - called from view modal for default sidecars (shouldn't happen now)
    const sidecarId = document.getElementById('viewSidecarId').value;
    const sidecar = customSidecars.find(s => s.id === sidecarId);
    if (!sidecar) return;
    
    editCustomSidecarByIndex(customSidecars.findIndex(s => s.id === sidecarId));
}

function deleteCustomSidecarFromEdit() {
    const sidecarId = document.getElementById('editCustomSidecarId').value;
    const sidecar = customSidecars.find(s => s.id === sidecarId);
    if (!sidecar) return;
    
    if (!confirm(`Are you sure you want to delete the sidecar "${sidecar.name}"?`)) {
        return;
    }
    
    customSidecars = customSidecars.filter(s => s.id !== sidecarId);
    try {
        localStorage.setItem('customSidecars', JSON.stringify(customSidecars));
        sidecars = [...defaultSidecars, ...customSidecars];
        showNotification('Sidecar deleted successfully!', 'success');
        
        // Close modal and refresh gallery
        const modal = bootstrap.Modal.getInstance(document.getElementById('addEditCustomSidecarModal'));
        modal.hide();
        displaySidecarGallery();
    } catch (error) {
        console.error('Error deleting sidecar:', error);
        showNotification('Error deleting sidecar', 'error');
    }
}

function deleteCustomSidecar() {
    // Legacy function - kept for backward compatibility
    const sidecarId = document.getElementById('viewSidecarId').value;
    const sidecar = customSidecars.find(s => s.id === sidecarId);
    if (!sidecar) return;
    
    if (!confirm(`Are you sure you want to delete the sidecar "${sidecar.name}"?`)) {
        return;
    }
    
    customSidecars = customSidecars.filter(s => s.id !== sidecarId);
    try {
        localStorage.setItem('customSidecars', JSON.stringify(customSidecars));
        sidecars = [...defaultSidecars, ...customSidecars];
        showNotification('Sidecar deleted successfully!', 'success');
        
        // Close modal and refresh gallery
        const modal = bootstrap.Modal.getInstance(document.getElementById('viewSidecarModal'));
        modal.hide();
        displaySidecarGallery();
    } catch (error) {
        console.error('Error deleting sidecar:', error);
        showNotification('Error deleting sidecar', 'error');
    }
}

function addVolumeToCustomSidecar() {
    const volumesContainer = document.getElementById('editCustomSidecarVolumes');
    const volumeRow = document.createElement('div');
    volumeRow.className = 'mb-2 volume-row';
    const index = volumesContainer.querySelectorAll('.volume-row').length;
    volumeRow.innerHTML = `
        <div class="input-group input-group-sm">
            <span class="input-group-text">
                <input type="checkbox" class="form-check-input" data-volume-enabled checked title="Enable automatic volume merging">
            </span>
            <span class="input-group-text">Name</span>
            <input type="text" class="form-control" data-volume-name placeholder="e.g., data">
            <span class="input-group-text">Path</span>
            <input type="text" class="form-control" data-volume-path placeholder="e.g., /data" required>
            <button type="button" class="btn btn-outline-danger btn-sm" onclick="removeVolumeFromCustomSidecar(${index})">
                <i class="bi bi-trash"></i>
            </button>
        </div>
    `;
    
    // Remove "No volumes" message if present
    const noVolumesMsg = volumesContainer.querySelector('p.text-muted');
    if (noVolumesMsg) {
        noVolumesMsg.remove();
    }
    
    volumesContainer.appendChild(volumeRow);
}

function removeVolumeFromCustomSidecar(index) {
        const volumesContainer = document.getElementById('editCustomSidecarVolumes');
    const volumeRows = volumesContainer.querySelectorAll('.volume-row');
    if (volumeRows[index]) {
        volumeRows[index].remove();
        
        // Update display
        if (volumesContainer.querySelectorAll('.volume-row').length === 0) {
            volumesContainer.innerHTML = '<p class="text-muted mb-2">No volumes added</p>';
        }
    }
}

function addEnvToCustomSidecar() {
    if (!window.currentCustomSidecarEnvs) {
        window.currentCustomSidecarEnvs = [];
    }
    window.currentCustomSidecarEnvs.push({ var: '', value: '' });
    
    const envsContainer = document.getElementById('editCustomSidecarEnvs');
    envsContainer.innerHTML = window.currentCustomSidecarEnvs.map((env, idx) => `
        <div class="d-flex justify-content-between align-items-center mb-2">
            <div class="flex-grow-1 me-2">
                <input type="text" class="form-control form-control-sm" placeholder="Variable name" value="${env.var || ''}" data-env-var="${idx}">
            </div>
            <div class="flex-grow-1 me-2">
                <input type="text" class="form-control form-control-sm" placeholder="Value" value="${env.value || ''}" data-env-value="${idx}">
            </div>
            <button type="button" class="btn btn-sm btn-danger" onclick="removeEnvFromCustomSidecar(${idx})">
                <i class="bi bi-trash"></i>
            </button>
        </div>
    `).join('');
}

function removeEnvFromCustomSidecar(index) {
    if (window.currentCustomSidecarEnvs) {
        window.currentCustomSidecarEnvs.splice(index, 1);
        const envsContainer = document.getElementById('editCustomSidecarEnvs');
        if (window.currentCustomSidecarEnvs.length === 0) {
            envsContainer.innerHTML = '<p class="text-muted mb-2">No environment variables added</p>';
        } else {
            envsContainer.innerHTML = window.currentCustomSidecarEnvs.map((env, idx) => `
                <div class="d-flex justify-content-between align-items-center mb-2">
                    <div class="flex-grow-1 me-2">
                        <input type="text" class="form-control form-control-sm" placeholder="Variable name" value="${env.var || ''}" data-env-var="${idx}">
                    </div>
                    <div class="flex-grow-1 me-2">
                        <input type="text" class="form-control form-control-sm" placeholder="Value" value="${env.value || ''}" data-env-value="${idx}">
                    </div>
                    <button type="button" class="btn btn-sm btn-danger" onclick="removeEnvFromCustomSidecar(${idx})">
                        <i class="bi bi-trash"></i>
                    </button>
                </div>
            `).join('');
        }
    }
}

function saveCustomSidecar() {
    const form = document.getElementById('addEditCustomSidecarForm');
    if (!form.checkValidity()) {
        form.reportValidity();
        return;
    }
    
    const sidecarId = document.getElementById('editCustomSidecarId').value;
    const isEdit = sidecarId !== '';
    
    // Collect form data
    const sidecar = {
        id: isEdit ? sidecarId : `custom_${Date.now()}`,
        name: document.getElementById('editCustomSidecarName').value,
        image: document.getElementById('editCustomSidecarImage').value,
        port: document.getElementById('editCustomSidecarPort').value,
        mem: document.getElementById('editCustomSidecarMem').value,
        ocpu: document.getElementById('editCustomSidecarOcpu').value,
        arch: document.getElementById('editCustomSidecarArch').value,
        envs: [],
        volumes: []
    };
    
    // Collect environment variables
    const envsContainer = document.getElementById('editCustomSidecarEnvs');
    const varInputs = envsContainer.querySelectorAll('input[data-env-var]');
    const valueInputs = envsContainer.querySelectorAll('input[data-env-value]');
    
    for (let i = 0; i < varInputs.length; i++) {
        const varInput = varInputs[i];
        const valueInput = valueInputs[i];
        if (varInput.value.trim()) {
            sidecar.envs.push({
                var: varInput.value.trim(),
                value: valueInput.value || ''
            });
        }
    }
    
    // Collect volumes
    const volumesContainer = document.getElementById('editCustomSidecarVolumes');
    const volumeRows = volumesContainer.querySelectorAll('.volume-row');
    volumeRows.forEach(row => {
        const nameInput = row.querySelector('input[data-volume-name]');
        const pathInput = row.querySelector('input[data-volume-path]');
        const enabledCheckbox = row.querySelector('input[data-volume-enabled]');
        if (pathInput && pathInput.value.trim()) {
            sidecar.volumes.push({
                name: nameInput ? nameInput.value.trim() : '',
                path: pathInput.value.trim(),
                enabled: enabledCheckbox ? enabledCheckbox.checked : true
            });
        }
    });
    
    if (isEdit) {
        // Update existing sidecar
        const index = customSidecars.findIndex(s => s.id === sidecarId);
        if (index !== -1) {
            customSidecars[index] = sidecar;
        }
    } else {
        // Add new sidecar
        customSidecars.push(sidecar);
    }
    
    try {
        localStorage.setItem('customSidecars', JSON.stringify(customSidecars));
        sidecars = [...defaultSidecars, ...customSidecars];
        showNotification(isEdit ? 'Sidecar updated successfully!' : 'Sidecar created successfully!', 'success');
        
        // Close modal and refresh gallery
        const modal = bootstrap.Modal.getInstance(document.getElementById('addEditCustomSidecarModal'));
        modal.hide();
        displaySidecarGallery();
    } catch (error) {
        console.error('Error saving custom sidecar:', error);
        showNotification('Error saving sidecar', 'error');
    }
}

// Volume CRUD functions
function addVolumeToTable() {
    document.getElementById('editVolumeForm').reset();
    document.getElementById('editVolumeIndex').value = '';
    const volumeModalTitle = document.querySelector('#editVolumeModal .modal-title');
    if (volumeModalTitle) volumeModalTitle.textContent = 'Add Volume';
    
    const modalElement = document.getElementById('editVolumeModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'volume') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function editVolume(index) {
    const volume = volumesData[index];
    
    document.getElementById('editVolumeIndex').value = index;
    document.getElementById('editVolumeName').value = volume.name || '';
    document.getElementById('editVolumePath').value = volume.path || '';
    const volumeModalTitle = document.querySelector('#editVolumeModal .modal-title');
    if (volumeModalTitle) volumeModalTitle.textContent = 'Edit Volume';
    
    const modalElement = document.getElementById('editVolumeModal');
    const modal = new bootstrap.Modal(modalElement);
    
    // Reset edit mode when modal is closed without saving
    modalElement.addEventListener('hidden.bs.modal', function() {
        if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'volume') {
            isInEditMode = false;
            editingDetailsContext = null;
        }
    }, { once: true });
    
    modal.show();
}

function deleteVolume(index) {
    if (confirm('Are you sure you want to delete this volume?')) {
        volumesData.splice(index, 1);
        
        // Save volumes to localStorage for current CI name
        const config = getConfiguration();
        savePortsAndVolumesForCIName(config.projectName);
        
        updateVolumesTable();
    }
}

function saveEditedVolume() {
    const form = document.getElementById('editVolumeForm');
    if (!form.checkValidity()) {
        form.reportValidity();
        return;
    }
    
    const index = document.getElementById('editVolumeIndex').value;
    const volume = {
        path: document.getElementById('editVolumePath').value.trim()
    };
    
    const name = document.getElementById('editVolumeName').value.trim();
    if (name) {
        volume.name = name;
    }
    
    // Check if we're editing in details modal context
    if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'volume') {
        const instanceId = editingDetailsContext.instanceId;
        const volumes = window[`detailsVolumes_${instanceId}`] || [];
        
        if (index === '' || index === null) {
            volumes.push(volume);
        } else {
            volumes[parseInt(index)] = volume;
        }
        
        window[`detailsVolumes_${instanceId}`] = volumes;
        refreshDetailsVolumesTable(instanceId);
        
        // Ensure buttons are visible after refresh if in edit mode
        if (isInEditMode) {
            volumes.forEach((volume, idx) => {
                const actionsCell = document.getElementById(`volumeActions_${idx}`);
                if (actionsCell) actionsCell.style.display = 'table-cell';
            });
        }
        
        // Save volumes to localStorage using CI name from configuration
        const config = getConfiguration();
        if (config.projectName) {
            const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
            volumesData = volumes.map(v => ({ name: v.name, path: v.path }));
            portsData = existingData.ports || [];
            fileStoragesData = existingData.fileStorages || [];
            savePortsAndVolumesForCIName(config.projectName);
            
            // Reload from localStorage to ensure consistency
            loadPortsAndVolumesForCIName(config.projectName);
            
            // Update index page tables
            updatePortsTable();
            updateVolumesTable();
            updateFileStoragesTable();
        }
        
        editingDetailsContext = null;
        // Don't set isInEditMode = false here, we're still in edit mode
    } else {
        // Normal creation flow
        if (index === '' || index === null) {
            volumesData.push(volume);
        } else {
            volumesData[parseInt(index)] = volume;
        }
        
        // Save volumes to localStorage for current CI name
        const config = getConfiguration();
        savePortsAndVolumesForCIName(config.projectName);
        
        updateVolumesTable();
    }
    
    const modal = bootstrap.Modal.getInstance(document.getElementById('editVolumeModal'));
    modal.hide();
}

function updateVolumesTable() {
    // Update index page volumes table
    const tbody = document.getElementById('volumesTableBody');
    if (tbody) {
        if (volumesData.length === 0) {
            tbody.innerHTML = '<tr><td colspan="2" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No volumes added yet. Click "Add Volume" to add one.</td></tr>';
        } else {
            // Dispose of existing tooltips before updating
            const existingTooltips = tbody.querySelectorAll('[data-bs-toggle="tooltip"]');
            existingTooltips.forEach(el => {
                const tooltipInstance = bootstrap.Tooltip.getInstance(el);
                if (tooltipInstance) {
                    tooltipInstance.dispose();
                }
            });
            
            tbody.innerHTML = volumesData.map((volume, index) => {
                const path = volume.path || 'N/A';
                const escapedPath = escapeHtml(path);
                // If name is empty, show path instead; otherwise show name
                const displayText = volume.name && volume.name.trim() ? volume.name : path;
                
                return `
                    <tr>
                        <td style="border-bottom: 1px solid #dee2e6;">
                            <span 
                                data-bs-toggle="tooltip" 
                                data-bs-placement="top" 
                                data-bs-title="${escapedPath}"
                                style="cursor: default;"
                            >${escapeHtml(displayText)}</span>
                        </td>
                        <td style="border-bottom: 1px solid #dee2e6;">
                            <button type="button" class="btn btn-success btn-sm me-1" onclick="editVolume(${index})"><i class="bi bi-pencil"></i></button>
                            <button type="button" class="btn btn-danger btn-sm" onclick="deleteVolume(${index})"><i class="bi bi-trash"></i></button>
                        </td>
                    </tr>
                `;
            }).join('');
            
            // Initialize Bootstrap tooltips for the volume paths
            const tooltipTriggerList = tbody.querySelectorAll('[data-bs-toggle="tooltip"]');
            const tooltipList = [...tooltipTriggerList].map(tooltipTriggerEl => new bootstrap.Tooltip(tooltipTriggerEl));
        }
    }
    
    // Update create modal volumes table
    const createTbody = document.getElementById('createVolumesTableBody');
    if (createTbody) {
        if (volumesData.length === 0) {
            createTbody.innerHTML = '<tr><td colspan="3" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No volumes added yet. Click "Add Volume" to add one.</td></tr>';
        } else {
            createTbody.innerHTML = volumesData.map((volume, index) => {
                return `
                    <tr>
                        <td style="border-bottom: 1px solid #dee2e6;">${escapeHtml(volume.name || '-')}</td>
                        <td style="border-bottom: 1px solid #dee2e6;"><code>${escapeHtml(volume.path || 'N/A')}</code></td>
                        <td style="border-bottom: 1px solid #dee2e6;">
                            <button type="button" class="btn btn-success btn-sm me-1" onclick="editVolume(${index})"><i class="bi bi-pencil"></i></button>
                            <button type="button" class="btn btn-danger btn-sm" onclick="deleteVolume(${index})"><i class="bi bi-trash"></i></button>
                        </td>
                    </tr>
                `;
            }).join('');
        }
    }
}

// File System CRUD functions
let fileStorageMountTargetsCache = [];
const fileStorageExportPathCache = new Map();

function getShortOcid(ocid) {
    if (!ocid || ocid.length <= 24) {
        return ocid || '';
    }
    return `${ocid.slice(0, 18)}...${ocid.slice(-8)}`;
}

function setSelectMessage(select, message, value = '') {
    if (!select) return;
    select.innerHTML = '';
    const option = document.createElement('option');
    option.value = value;
    option.textContent = message;
    select.appendChild(option);
}

function addSelectOption(select, value, label, dataset = {}) {
    if (!select || !value) return null;

    let option = Array.from(select.options).find((existingOption) => existingOption.value === value);
    if (!option) {
        option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        select.appendChild(option);
    } else {
        option.textContent = label;
    }

    Object.entries(dataset).forEach(([key, datasetValue]) => {
        if (datasetValue !== undefined && datasetValue !== null && datasetValue !== '') {
            option.dataset[key] = datasetValue;
        }
    });

    return option;
}

function ensurePreviousSelectValue(select, value, labelPrefix) {
    if (!select || !value) return;
    const existingOption = Array.from(select.options).find((option) => option.value === value);
    if (!existingOption) {
        addSelectOption(select, value, `${labelPrefix}: ${getShortOcid(value)}`);
    }
    select.value = value;
}

function getFileStorageExportPathCacheKey(mountTargetId, exportId) {
    return `${mountTargetId || ''}|${exportId || ''}`;
}

async function hydrateFileStorageExportPath(fileStorage) {
    if (!fileStorage || fileStorage.exportPath || !fileStorage.mountTargetId || !fileStorage.exportId) {
        return false;
    }

    const cacheKey = getFileStorageExportPathCacheKey(fileStorage.mountTargetId, fileStorage.exportId);
    if (fileStorageExportPathCache.has(cacheKey)) {
        const cachedPath = fileStorageExportPathCache.get(cacheKey);
        if (cachedPath) {
            fileStorage.exportPath = cachedPath;
            return true;
        }
        return false;
    }

    const config = getSavedOCIConfigSelection();
    if (!config.compartmentId) {
        return false;
    }

    try {
        const response = await fetch(buildOCIUrl('/api/oci/filestorage/exports', {
            compartmentId: config.compartmentId,
            mountTargetId: fileStorage.mountTargetId
        }, config));
        const data = await response.json();
        const matchingExport = data.success && Array.isArray(data.data)
            ? data.data.find((fssExport) => fssExport.id === fileStorage.exportId)
            : null;

        const exportPath = matchingExport?.path || '';
        fileStorageExportPathCache.set(cacheKey, exportPath);
        if (exportPath) {
            fileStorage.exportPath = exportPath;
            return true;
        }
    } catch (error) {
        console.warn('Could not hydrate FSS export path:', error);
    }

    return false;
}

async function hydrateDetailsFileStorageExportPaths(instanceId) {
    const fileStorages = window[`detailsFileStorages_${instanceId}`] || [];
    if (fileStorages.length === 0) {
        return;
    }

    const changedResults = await Promise.all(fileStorages.map((fileStorage) => hydrateFileStorageExportPath(fileStorage)));
    if (!changedResults.some(Boolean)) {
        return;
    }

    window[`detailsFileStorages_${instanceId}`] = fileStorages;
    refreshDetailsFileSystemsTable(instanceId);
    persistDetailsFileStorages(instanceId, fileStorages);
}

function updateFileStorageExportRequirementMessage() {
    const exportSelect = document.getElementById('editFileStorageExportId');
    const hint = document.getElementById('editFileStorageExportRequirement');
    if (!exportSelect || !hint) return;

    const icon = hint.querySelector('i');
    const text = hint.querySelector('span');
    const selectedOption = exportSelect.options[exportSelect.selectedIndex];
    const status = selectedOption?.dataset?.privilegedSourcePortStatus || '';
    const optionCount = selectedOption?.dataset?.exportOptionsCount || '';

    hint.classList.remove('is-ok', 'is-error');
    if (icon) {
        icon.className = 'bi bi-exclamation-triangle';
    }

    if (!exportSelect.value) {
        if (text) {
            text.textContent = 'CI FSS requires every NFS client export option to use Ports: Privileged.';
        }
        return;
    }

    if (status === 'invalid') {
        hint.classList.add('is-error');
        if (text) {
            text.textContent = 'This export has at least one client option without Ports: Privileged. CI FSS create will fail until every option uses privileged source ports.';
        }
        return;
    }

    if (status === 'valid') {
        hint.classList.add('is-ok');
        if (icon) {
            icon.className = 'bi bi-check-circle';
        }
        if (text) {
            text.textContent = `Export options look compatible: ${optionCount || 'all'} client option(s) use privileged source ports.`;
        }
        return;
    }

    if (text) {
        text.textContent = 'CI FSS requires every NFS client export option to use Ports: Privileged.';
    }
}

async function loadFileStorageSubnets(selectedSubnetId = '') {
    const subnetSelect = document.getElementById('editFileStorageSubnetId');
    if (!subnetSelect) return;

    const config = getSavedOCIConfigSelection();
    const compartmentId = config.compartmentId;

    if (!compartmentId) {
        setSelectMessage(subnetSelect, 'Configure a compartment first...');
        return;
    }

    try {
        subnetSelect.disabled = true;
        setSelectMessage(subnetSelect, 'Loading subnets...');

        const response = await fetch(buildOCIUrl('/api/oci/networking/subnets', { compartmentId }, config));
        const data = await response.json();

        subnetSelect.innerHTML = '<option value="">Use CI primary subnet</option>';
        if (data.success && Array.isArray(data.data) && data.data.length > 0) {
            data.data.forEach((subnet) => {
                let label = subnet.displayName || subnet.id;
                if (subnet.cidrBlock) {
                    label += ` (${subnet.cidrBlock})`;
                }
                addSelectOption(subnetSelect, subnet.id, label);
            });
        } else if (!data.success) {
            setSelectMessage(subnetSelect, data.error || 'Error loading subnets');
        }

        ensurePreviousSelectValue(subnetSelect, selectedSubnetId, 'Previous subnet');
        subnetSelect.value = selectedSubnetId || '';
    } catch (error) {
        console.error('Could not load FSS subnets:', error);
        setSelectMessage(subnetSelect, 'Error loading subnets');
        ensurePreviousSelectValue(subnetSelect, selectedSubnetId, 'Previous subnet');
    } finally {
        subnetSelect.disabled = false;
    }
}

async function loadFileStorageMountTargets(selectedMountTargetId = '') {
    const mountTargetSelect = document.getElementById('editFileStorageMountTargetId');
    if (!mountTargetSelect) return;

    const config = getSavedOCIConfigSelection();
    const compartmentId = config.compartmentId;

    if (!compartmentId) {
        setSelectMessage(mountTargetSelect, 'Configure a compartment first...');
        return;
    }

    try {
        mountTargetSelect.disabled = true;
        setSelectMessage(mountTargetSelect, 'Loading mount targets...');

        const response = await fetch(buildOCIUrl('/api/oci/filestorage/mount-targets', { compartmentId }, config));
        const data = await response.json();

        fileStorageMountTargetsCache = Array.isArray(data.data) ? data.data : [];
        mountTargetSelect.innerHTML = '<option value="">Select a mount target...</option>';

        if (data.success && fileStorageMountTargetsCache.length > 0) {
            fileStorageMountTargetsCache.forEach((mountTarget) => {
                const labelParts = [
                    mountTarget.displayName || 'Mount target',
                    mountTarget.availabilityDomain,
                    getShortOcid(mountTarget.id)
                ].filter(Boolean);

                addSelectOption(mountTargetSelect, mountTarget.id, labelParts.join(' - '), {
                    exportSetId: mountTarget.exportSetId,
                    subnetId: mountTarget.subnetId
                });
            });
        } else if (!data.success) {
            setSelectMessage(mountTargetSelect, data.error || 'Error loading mount targets');
        } else {
            setSelectMessage(mountTargetSelect, 'No mount targets found');
        }

        ensurePreviousSelectValue(mountTargetSelect, selectedMountTargetId, 'Previous mount target');
        mountTargetSelect.value = selectedMountTargetId || '';
    } catch (error) {
        console.error('Could not load FSS mount targets:', error);
        setSelectMessage(mountTargetSelect, 'Error loading mount targets');
        ensurePreviousSelectValue(mountTargetSelect, selectedMountTargetId, 'Previous mount target');
    } finally {
        mountTargetSelect.disabled = false;
    }
}

async function loadFileStorageExports(selectedExportId = '') {
    const mountTargetSelect = document.getElementById('editFileStorageMountTargetId');
    const exportSelect = document.getElementById('editFileStorageExportId');
    if (!mountTargetSelect || !exportSelect) return;

    const mountTargetId = mountTargetSelect.value;
    if (!mountTargetId) {
        setSelectMessage(exportSelect, 'Select a mount target first...');
        exportSelect.disabled = true;
        updateFileStorageExportRequirementMessage();
        return;
    }

    const selectedMountTargetOption = mountTargetSelect.options[mountTargetSelect.selectedIndex];
    const exportSetId = selectedMountTargetOption?.dataset?.exportSetId || '';
    const config = getSavedOCIConfigSelection();

    try {
        exportSelect.disabled = true;
        setSelectMessage(exportSelect, 'Loading exports...');

        const response = await fetch(buildOCIUrl('/api/oci/filestorage/exports', {
            compartmentId: config.compartmentId,
            exportSetId,
            mountTargetId
        }, config));
        const data = await response.json();

        exportSelect.innerHTML = '<option value="">Select an export...</option>';
        if (data.success && Array.isArray(data.data) && data.data.length > 0) {
            data.data.forEach((fssExport) => {
                const labelParts = [
                    fssExport.path || 'Export',
                    getShortOcid(fssExport.id)
                ].filter(Boolean);
                const exportOptions = Array.isArray(fssExport.exportOptions) ? fssExport.exportOptions : [];
                const hasUnprivilegedSourcePort = exportOptions.some((option) => option.requirePrivilegedSourcePort === false);
                const privilegedSourcePortStatus = hasUnprivilegedSourcePort
                    ? 'invalid'
                    : (exportOptions.length > 0 ? 'valid' : 'unknown');
                if (fssExport.path) {
                    fileStorageExportPathCache.set(getFileStorageExportPathCacheKey(mountTargetId, fssExport.id), fssExport.path);
                }

                addSelectOption(exportSelect, fssExport.id, labelParts.join(' - '), {
                    fileSystemId: fssExport.fileSystemId,
                    exportSetId: fssExport.exportSetId,
                    exportPath: fssExport.path || '',
                    exportOptionsCount: exportOptions.length.toString(),
                    privilegedSourcePortStatus
                });
            });
        } else if (!data.success) {
            setSelectMessage(exportSelect, data.error || 'Error loading exports');
        } else {
            setSelectMessage(exportSelect, 'No exports found for mount target');
        }

        ensurePreviousSelectValue(exportSelect, selectedExportId, 'Previous export');
        exportSelect.value = selectedExportId || '';
        updateFileStorageExportRequirementMessage();
    } catch (error) {
        console.error('Could not load FSS exports:', error);
        setSelectMessage(exportSelect, 'Error loading exports');
        ensurePreviousSelectValue(exportSelect, selectedExportId, 'Previous export');
        updateFileStorageExportRequirementMessage();
    } finally {
        exportSelect.disabled = false;
    }
}

async function handleFileStorageMountTargetChange(selectedExportId = '') {
    const mountTargetSelect = document.getElementById('editFileStorageMountTargetId');
    const subnetSelect = document.getElementById('editFileStorageSubnetId');
    const selectedMountTargetOption = mountTargetSelect?.options[mountTargetSelect.selectedIndex];

    if (subnetSelect && selectedMountTargetOption?.dataset?.subnetId && !subnetSelect.value) {
        const matchingSubnetOption = Array.from(subnetSelect.options).find((option) => option.value === selectedMountTargetOption.dataset.subnetId);
        if (matchingSubnetOption) {
            subnetSelect.value = selectedMountTargetOption.dataset.subnetId;
        }
    }

    await loadFileStorageExports(selectedExportId);
}

async function loadFileStorageSelectors(fileStorage = {}) {
    await Promise.all([
        loadFileStorageSubnets(fileStorage.subnetId || ''),
        loadFileStorageMountTargets(fileStorage.mountTargetId || '')
    ]);
    await handleFileStorageMountTargetChange(fileStorage.exportId || '');
}

async function addFileStorageToTable() {
    document.getElementById('editFileStorageForm').reset();
    document.getElementById('editFileStorageIndex').value = '';
    document.getElementById('editFileStorageMountOptions').value = DEFAULT_FSS_MOUNT_OPTIONS;
    document.getElementById('editFileStorageEncrypted').checked = true;
    document.getElementById('editFileStorageReadOnly').checked = false;
    const fileStorageModalTitle = document.querySelector('#editFileStorageModal .modal-title');
    if (fileStorageModalTitle) fileStorageModalTitle.textContent = 'Add File System';

    const modal = new bootstrap.Modal(document.getElementById('editFileStorageModal'));
    modal.show();
    await loadFileStorageSelectors();
}

async function editFileStorage(index) {
    const fileStorage = fileStoragesData[index];
    if (!fileStorage) return;

    document.getElementById('editFileStorageIndex').value = index;
    document.getElementById('editFileStorageName').value = fileStorage.name || '';
    document.getElementById('editFileStorageMountPath').value = fileStorage.mountPath || '';
    setSelectMessage(document.getElementById('editFileStorageMountTargetId'), 'Loading mount targets...');
    setSelectMessage(document.getElementById('editFileStorageExportId'), 'Select a mount target first...');
    setSelectMessage(document.getElementById('editFileStorageSubnetId'), 'Loading subnets...');
    document.getElementById('editFileStorageSubPath').value = fileStorage.subPath || '';
    document.getElementById('editFileStorageMountOptions').value = formatMountOptions(fileStorage.mountOptions);
    document.getElementById('editFileStorageReadOnly').checked = fileStorage.isReadOnly === true;
    document.getElementById('editFileStorageEncrypted').checked = fileStorage.isEncryptedInTransit !== false;

    const fileStorageModalTitle = document.querySelector('#editFileStorageModal .modal-title');
    if (fileStorageModalTitle) fileStorageModalTitle.textContent = 'Edit File System';

    const modal = new bootstrap.Modal(document.getElementById('editFileStorageModal'));
    modal.show();
    await loadFileStorageSelectors(fileStorage);
}

function deleteFileStorage(index) {
    if (confirm('Are you sure you want to delete this file system?')) {
        fileStoragesData.splice(index, 1);

        const config = getConfiguration();
        savePortsAndVolumesForCIName(config.projectName);

        updateFileStoragesTable();
    }
}

function saveEditedFileStorage() {
    const form = document.getElementById('editFileStorageForm');
    if (!form.checkValidity()) {
        form.reportValidity();
        return;
    }

    const index = document.getElementById('editFileStorageIndex').value;
    const exportSelect = document.getElementById('editFileStorageExportId');
    const selectedExportOption = exportSelect?.options[exportSelect.selectedIndex];
    if (selectedExportOption?.dataset?.privilegedSourcePortStatus === 'invalid') {
        showNotification('Invalid FSS export options: every NFS client export option must use Ports: Privileged.', 'error');
        exportSelect.focus();
        return;
    }

    const fileStorage = {
        mountPath: document.getElementById('editFileStorageMountPath').value.trim(),
        mountTargetId: document.getElementById('editFileStorageMountTargetId').value.trim(),
        exportId: exportSelect.value.trim(),
        isReadOnly: document.getElementById('editFileStorageReadOnly').checked,
        isEncryptedInTransit: document.getElementById('editFileStorageEncrypted').checked
    };

    const name = document.getElementById('editFileStorageName').value.trim();
    if (name) {
        fileStorage.name = name;
    }

    const exportPath = selectedExportOption?.dataset?.exportPath || '';
    if (exportPath) {
        fileStorage.exportPath = exportPath;
    }

    const subnetId = document.getElementById('editFileStorageSubnetId').value.trim();
    if (subnetId) {
        fileStorage.subnetId = subnetId;
    }

    const subPath = document.getElementById('editFileStorageSubPath').value.trim();
    if (subPath) {
        fileStorage.subPath = subPath;
    }

    const mountOptionsInput = document.getElementById('editFileStorageMountOptions');
    const mountOptions = normalizeMountOptions(mountOptionsInput.value);
    const mountOptionsError = validateFssMountOptions(mountOptions);
    if (mountOptionsError) {
        showNotification(`Invalid FSS mount options: ${mountOptionsError}`, 'error');
        mountOptionsInput.focus();
        return;
    }

    if (mountOptions.length > 0) {
        fileStorage.mountOptions = mountOptions;
    }

    if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'fileSystem') {
        const instanceId = editingDetailsContext.instanceId;
        const fileStorages = window[`detailsFileStorages_${instanceId}`] || [];

        if (index === '' || index === null) {
            fileStorages.push(fileStorage);
        } else {
            fileStorages[parseInt(index, 10)] = fileStorage;
        }

        window[`detailsFileStorages_${instanceId}`] = fileStorages;
        persistDetailsFileStorages(instanceId, fileStorages);
        refreshDetailsFileSystemsTable(instanceId);

        editingDetailsContext = null;

        const modal = bootstrap.Modal.getInstance(document.getElementById('editFileStorageModal'));
        modal.hide();
        return;
    }

    if (index === '' || index === null) {
        fileStoragesData.push(fileStorage);
    } else {
        fileStoragesData[parseInt(index, 10)] = fileStorage;
    }

    const config = getConfiguration();
    savePortsAndVolumesForCIName(config.projectName);

    updateFileStoragesTable();

    const modal = bootstrap.Modal.getInstance(document.getElementById('editFileStorageModal'));
    modal.hide();
}

function updateFileStoragesTable() {
    const tbody = document.getElementById('fileStoragesTableBody');
    if (tbody) {
        if (fileStoragesData.length === 0) {
            tbody.innerHTML = '<tr><td colspan="2" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No file systems added yet. Click "Add File System" to add one.</td></tr>';
        } else {
            const existingTooltips = tbody.querySelectorAll('[data-bs-toggle="tooltip"]');
            existingTooltips.forEach(el => {
                const tooltipInstance = bootstrap.Tooltip.getInstance(el);
                if (tooltipInstance) {
                    tooltipInstance.dispose();
                }
            });

            tbody.innerHTML = fileStoragesData.map((fileStorage, index) => {
                const displayName = getFileStorageName(fileStorage, index);
                const mountPath = fileStorage.mountPath || 'N/A';
                const tooltip = [
                    `Mount path: ${mountPath}`,
                    `Mount target: ${fileStorage.mountTargetId || 'N/A'}`,
                    fileStorage.exportPath ? `Export path: ${fileStorage.exportPath}` : null,
                    `Export OCID: ${fileStorage.exportId || 'N/A'}`
                ].filter(Boolean).join(' | ');

                return `
                    <tr>
                        <td style="border-bottom: 1px solid #dee2e6;">
                            <span
                                data-bs-toggle="tooltip"
                                data-bs-placement="top"
                                data-bs-title="${escapeHtmlAttribute(tooltip)}"
                                style="cursor: default;"
                            >${escapeHtml(displayName)}</span>
                        </td>
                        <td style="border-bottom: 1px solid #dee2e6;">
                            <button type="button" class="btn btn-success btn-sm me-1" onclick="withModalWaitCursor(editFileStorage, ${index})"><i class="bi bi-pencil"></i></button>
                            <button type="button" class="btn btn-danger btn-sm" onclick="deleteFileStorage(${index})"><i class="bi bi-trash"></i></button>
                        </td>
                    </tr>
                `;
            }).join('');

            const tooltipTriggerList = tbody.querySelectorAll('[data-bs-toggle="tooltip"]');
            [...tooltipTriggerList].map(tooltipTriggerEl => new bootstrap.Tooltip(tooltipTriggerEl));
        }
    }

    const createTbody = document.getElementById('createFileStoragesTableBody');
    if (createTbody) {
        if (fileStoragesData.length === 0) {
            createTbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No file systems added yet. Click "Add File System" to add one.</td></tr>';
        } else {
            createTbody.innerHTML = fileStoragesData.map((fileStorage, index) => {
                const exportDisplay = getFileStorageExportDisplay(fileStorage);
                return `
                    <tr>
                        <td style="border-bottom: 1px solid #dee2e6;">${escapeHtml(getFileStorageName(fileStorage, index))}</td>
                        <td style="border-bottom: 1px solid #dee2e6;"><code>${escapeHtml(fileStorage.mountPath || 'N/A')}</code></td>
                        <td style="border-bottom: 1px solid #dee2e6;"><code title="${escapeHtmlAttribute(fileStorage.exportId || '')}">${escapeHtml(exportDisplay)}</code></td>
                        <td style="border-bottom: 1px solid #dee2e6;">
                            <button type="button" class="btn btn-success btn-sm me-1" onclick="withModalWaitCursor(editFileStorage, ${index})"><i class="bi bi-pencil"></i></button>
                            <button type="button" class="btn btn-danger btn-sm" onclick="deleteFileStorage(${index})"><i class="bi bi-trash"></i></button>
                        </td>
                    </tr>
                `;
            }).join('');
        }
    }
}

// Port CRUD functions
// Show Add Port modal from container edit - handles both CI create and CI edit contexts
function showAddPortFromContainerEdit() {
    // Check if we're in CI edit mode (details context)
    if (editingDetailsContext && editingDetailsContext.type === 'details') {
        const instanceId = editingDetailsContext.instanceId || currentEditingInstance?.id;
        if (instanceId) {
            addPortToDetails(instanceId);
            return;
        }
    }
    
    // Otherwise, use normal create flow
    addPortToTable();
}

function addPortToTable() {
    document.getElementById('editPortForm').reset();
    document.getElementById('editPortIndex').value = '';
    const portModalTitle = document.querySelector('#editPortModal .modal-title');
    if (portModalTitle) portModalTitle.textContent = 'Add Port';
    
    const modalElement = document.getElementById('editPortModal');
    const modal = new bootstrap.Modal(modalElement);
    modal.show();
}

function editPort(index) {
    const port = portsData[index];
    
    document.getElementById('editPortIndex').value = index;
    document.getElementById('editPortName').value = port.name || '';
    document.getElementById('editPortNumber').value = port.port || '';
    const portModalTitle = document.querySelector('#editPortModal .modal-title');
    if (portModalTitle) portModalTitle.textContent = 'Edit Port';
    
    const modalElement = document.getElementById('editPortModal');
    const modal = new bootstrap.Modal(modalElement);
    modal.show();
}

function deletePort(index) {
    if (confirm('Are you sure you want to delete this port?')) {
        portsData.splice(index, 1);
        
        // Save ports to localStorage for current CI name
        const config = getConfiguration();
        savePortsAndVolumesForCIName(config.projectName);
        
        updatePortsTable();
    }
}

function saveEditedPort() {
    const form = document.getElementById('editPortForm');
    if (!form.checkValidity()) {
        form.reportValidity();
        return;
    }
    
    const index = document.getElementById('editPortIndex').value;
    const port = {
        port: parseInt(document.getElementById('editPortNumber').value)
    };
    
    const name = document.getElementById('editPortName').value.trim();
    if (name) {
        port.name = name;
    }
    
    // Check if we're editing in details modal context
    if (editingDetailsContext && editingDetailsContext.type === 'details' && editingDetailsContext.itemType === 'port') {
        const instanceId = editingDetailsContext.instanceId;
        const ports = window[`detailsPorts_${instanceId}`] || [];
        
        if (index === '' || index === null) {
            ports.push(port);
        } else {
            ports[parseInt(index)] = port;
        }
        
        window[`detailsPorts_${instanceId}`] = ports;
        
        // Save ports to localStorage using CI name from configuration
        const config = getConfiguration();
        if (config.projectName) {
            const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
            volumesData = existingData.volumes || [];
            fileStoragesData = existingData.fileStorages || [];
            // Ensure ports have proper structure for localStorage
            portsData = ports.map(p => {
                const portObj = {
                    port: typeof p.port === 'number' ? p.port : parseInt(p.port)
                };
                if (p.name && p.name.trim()) {
                    portObj.name = p.name.trim();
                }
                return portObj;
            });
            savePortsAndVolumesForCIName(config.projectName);
            
            // Don't reload from localStorage - we just saved and portsData is already updated
            // Reloading might cause timing issues or overwrite the new port
            
            // Update index page tables
            updatePortsTable();
            updateVolumesTable();
            updateFileStoragesTable();
        }
        
        // If container edit modal is open, store the port number to select BEFORE updating dropdown
        const portNumber = port.port;
        const containerModal = document.getElementById('editContainerModal');
        if (containerModal && containerModal.classList.contains('show')) {
            const containerPortSelect = document.getElementById('editContainerPort');
            if (containerPortSelect) {
                // Store the port number to select in a data attribute BEFORE dropdown update
                containerPortSelect.setAttribute('data-selected-port', portNumber.toString());
            }
        }
        
        // Update port dropdown in container edit modal if it's open
        // This will restore the selection from the data attribute
        updateContainerPortDropdown();
        
        // Also explicitly select the port after dropdown update and store in editing context
        // Calculate the port index in the merged array that will be used by the dropdown
        let calculatedPortIndex = -1;
        if (editingDetailsContext && editingDetailsContext.type === 'details') {
            const instanceId = editingDetailsContext.instanceId;
            const detailsPorts = window[`detailsPorts_${instanceId}`] || [];
            const config = getConfiguration();
            let mergedPorts = [...detailsPorts];
            
            // Merge with localStorage ports (same logic as updateContainerPortDropdown)
            if (config.projectName) {
                const existingData = loadPortsAndVolumesForCINameForDetails(config.projectName);
                const localStoragePorts = existingData.ports || [];
                localStoragePorts.forEach(localPort => {
                    const portNum = typeof localPort.port === 'number' ? localPort.port : parseInt(localPort.port);
                    const exists = mergedPorts.some(p => {
                        const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
                        return pPortNum === portNum;
                    });
                    if (!exists) {
                        mergedPorts.push({
                            port: portNum,
                            name: localPort.name || null
                        });
                    }
                });
            }
            
            // Find the index of the newly added port in the merged array
            const portNumber = port.port;
            for (let i = 0; i < mergedPorts.length; i++) {
                const p = mergedPorts[i];
                const pPortNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
                if (pPortNum === portNumber) {
                    calculatedPortIndex = i;
                    break;
                }
            }
            
            // Store in editing context for save function to use
            if (calculatedPortIndex >= 0) {
                editingDetailsContext.selectedPortIndex = calculatedPortIndex;
            }
        }
        
        const selectPort = () => {
            const containerModal = document.getElementById('editContainerModal');
            if (containerModal && containerModal.classList.contains('show')) {
                const containerPortSelect = document.getElementById('editContainerPort');
                if (containerPortSelect) {
                    // Get the port number to select from data attribute
                    const portToSelect = containerPortSelect.getAttribute('data-selected-port');
                    if (portToSelect) {
                        const targetPortNum = parseInt(portToSelect);
                        
                        // Find the port by port number in the dropdown options
                    for (let i = 0; i < containerPortSelect.options.length; i++) {
                        const option = containerPortSelect.options[i];
                        if (option.value !== '') {
                            // Check if this option matches the port number
                            // Format can be "Port 8080" or "name (8080)"
                            const portMatch = option.textContent.match(/\((\d+)\)|Port (\d+)/);
                                if (portMatch && (parseInt(portMatch[1] || portMatch[2]) === targetPortNum)) {
                                    const portIndexValue = option.value;
                                    containerPortSelect.value = portIndexValue;
                                    containerPortSelect.selectedIndex = i;
                                    // Also set the option as selected
                                    option.selected = true;
                                    
                                    // Update editing context with the actual index from dropdown
                                    if (editingDetailsContext && editingDetailsContext.type === 'details') {
                                        editingDetailsContext.selectedPortIndex = parseInt(portIndexValue);
                                    }
                                    
                                    // Trigger change event to ensure the value is properly set
                                    containerPortSelect.dispatchEvent(new Event('change', { bubbles: true }));
                                    return true; // Found and selected
                                }
                            }
                        }
                    }
                }
            }
            return false; // Not found yet
        };
        
        // Try immediately, then with delays to ensure selection
        setTimeout(() => {
            if (!selectPort()) {
                setTimeout(() => {
                    selectPort();
                }, 100);
            }
        }, 50);
        
        // Don't clear editingDetailsContext here - we need it for container save
        // Only clear the itemType since we're done with port editing
        if (editingDetailsContext) {
            editingDetailsContext.itemType = null;
        }
        // Don't set isInEditMode = false here, we're still in edit mode
    } else {
        // Normal creation flow
        if (index === '' || index === null) {
            portsData.push(port);
        } else {
            portsData[parseInt(index)] = port;
        }
        
        // Save ports to localStorage for current CI name
        const config = getConfiguration();
        savePortsAndVolumesForCIName(config.projectName);
        
        updatePortsTable();
        
        // Update port dropdown in container edit modal if it's open
        updateContainerPortDropdown();
        
        // If container edit modal is open, pre-select the newly created port
        // Store the port number in a data attribute so it persists across dropdown updates
        const portNumber = port.port;
            const containerModal = document.getElementById('editContainerModal');
            if (containerModal && containerModal.classList.contains('show')) {
                const containerPortSelect = document.getElementById('editContainerPort');
            if (containerPortSelect) {
                // Store the port number to select in a data attribute
                containerPortSelect.setAttribute('data-selected-port', portNumber.toString());
            }
        }
        
        // Update and select the port
        const selectPort = () => {
            const containerModal = document.getElementById('editContainerModal');
            if (containerModal && containerModal.classList.contains('show')) {
                const containerPortSelect = document.getElementById('editContainerPort');
                if (containerPortSelect) {
                    // Get the port number to select from data attribute or use the new port
                    const portToSelect = containerPortSelect.getAttribute('data-selected-port') || portNumber.toString();
                    const targetPortNum = parseInt(portToSelect);
                    
                    // Find the port by port number in the dropdown options
                    for (let i = 0; i < containerPortSelect.options.length; i++) {
                        const option = containerPortSelect.options[i];
                        if (option.value !== '') {
                            // Check if this option matches the port number
                            // Format can be "Port 8080" or "name (8080)"
                            const portMatch = option.textContent.match(/\((\d+)\)|Port (\d+)/);
                            if (portMatch && (parseInt(portMatch[1] || portMatch[2]) === targetPortNum)) {
                                containerPortSelect.value = option.value;
                                containerPortSelect.selectedIndex = i;
                                // Also set the option as selected
                                option.selected = true;
                                // Keep the data attribute
                                containerPortSelect.setAttribute('data-selected-port', targetPortNum.toString());
                                // Trigger change event to ensure the value is properly set
                                containerPortSelect.dispatchEvent(new Event('change', { bubbles: true }));
                                return true; // Found and selected
                            }
                        }
                    }
                }
            }
            return false; // Not found yet
        };
        
        // Try immediately, then with delays
        if (!selectPort()) {
            setTimeout(() => {
                if (!selectPort()) {
                    setTimeout(() => {
                        selectPort();
                    }, 100);
                }
            }, 100);
        }
    }
    
    const modal = bootstrap.Modal.getInstance(document.getElementById('editPortModal'));
    modal.hide();
}

function updatePortsTable() {
    const tbody = document.getElementById('portsTableBody');
    
    if (portsData.length === 0) {
        tbody.innerHTML = '<tr><td colspan="2" class="text-center text-muted" style="border-bottom: 1px solid #dee2e6;">No ports added yet. Click "Add Port" to add one.</td></tr>';
        return;
    }
    
    tbody.innerHTML = portsData.map((port, index) => {
        // Show "name(port)" if name exists, otherwise just show port
        const portNumber = port.port || 'N/A';
        const displayText = port.name && port.name.trim() 
            ? `${escapeHtml(port.name)} (${portNumber})` 
            : portNumber;
        
        return `
            <tr>
                <td style="border-bottom: 1px solid #dee2e6;">${displayText}</td>
                <td style="border-bottom: 1px solid #dee2e6;">
                    <button type="button" class="btn btn-success btn-sm me-1" onclick="editPort(${index})"><i class="bi bi-pencil"></i></button>
                    <button type="button" class="btn btn-danger btn-sm" onclick="deletePort(${index})"><i class="bi bi-trash"></i></button>
                </td>
            </tr>
        `;
    }).join('');
    
    // Update port dropdown in container edit modal if it's open
    updateContainerPortDropdown();
}

// Show CI summary modal
async function showCISummaryModal() {
    const form = document.getElementById('createContainerInstanceForm');
    if (!form.checkValidity()) {
        form.reportValidity();
        return;
    }
    
    if (containersData.length === 0) {
        showNotification('Please add at least one container before creating the container instance.', 'error');
        return;
    }

    const invalidFileStorageIndex = fileStoragesData.findIndex(fileStorage =>
        !fileStorage.mountPath ||
        !fileStorage.mountTargetId ||
        !fileStorage.exportId
    );
    if (invalidFileStorageIndex !== -1) {
        showNotification(`File System ${invalidFileStorageIndex + 1} is missing mount path, mount target OCID or export OCID.`, 'error');
        return;
    }

    for (const [index, fileStorage] of fileStoragesData.entries()) {
        const mountOptionsError = validateFssMountOptions(fileStorage.mountOptions);
        if (mountOptionsError) {
            showNotification(`File System ${index + 1} has invalid mount options: ${mountOptionsError}`, 'error');
            return;
        }
    }
    
    const config = getConfiguration();
    const ciName = document.getElementById('ciName').value.trim();
    const ciShape = document.getElementById('ciShape').value;
    const ciShapeMemory = document.getElementById('ciShapeMemory').value;
    const ciShapeOcpus = document.getElementById('ciShapeOcpus').value;
    const ciArchitecture = document.querySelector('input[name="ciArchitecture"]:checked')?.value || 'x86';
    const compartmentName = document.getElementById('ciCompartmentName').value;
    const subnetId = document.getElementById('ciSubnetId').value;
    if (!subnetId) {
        showNotification('Please select a subnet', 'error');
        return;
    }
    
    // Get subnet name for display
    const subnetSelect = document.getElementById('ciSubnetId');
    const subnetName = subnetSelect.options[subnetSelect.selectedIndex].text;

    // Validate first so the summary includes the exact controller image that will be injected.
    let autoscalingSummary;
    try { autoscalingSummary = await reviewAutoscaling(); }
    catch (error) { showNotification(error.message, 'error'); return; }
    
    // Build summary HTML
    let html = '<div class="row mb-4">';
    
    // Basic Information
    html += '<div class="col-md-6">';
    html += '<h5 class="border-bottom pb-2 mb-3">Basic Information</h5>';
    html += '<dl class="row">';
    html += `<dt class="col-sm-4">Name:</dt><dd class="col-sm-8"><strong>${ciName}</strong></dd>`;
    html += `<dt class="col-sm-4">Subnet:</dt><dd class="col-sm-8">${subnetName}</dd>`;
    html += `<dt class="col-sm-4">Shape:</dt><dd class="col-sm-8">${ciShape}</dd>`;
    html += `<dt class="col-sm-4">Architecture:</dt><dd class="col-sm-8">${ciArchitecture}</dd>`;
    html += `<dt class="col-sm-4">Shape Memory:</dt><dd class="col-sm-8">${ciShapeMemory} GB</dd>`;
    html += `<dt class="col-sm-4">Shape OCPUs:</dt><dd class="col-sm-8">${ciShapeOcpus}</dd>`;
    html += `<dt class="col-sm-4">Compartment:</dt><dd class="col-sm-8">${compartmentName}</dd>`;
    html += '</dl>';
    html += '</div>';
    
    html += '</div>';
    
    // Containers with Ports
    html += '<div class="row mb-4">';
    html += '<div class="col-12">';
    html += '<h5 class="border-bottom pb-2 mb-3">Containers</h5>';
    html += '<div class="table-responsive"><table class="table table-sm">';
    html += '<thead class="table-light"><tr><th>Name</th><th>Image</th><th>Port</th><th>Memory (GB)</th><th>VCPUs</th></tr></thead>';
    html += '<tbody>';
    
    containersData.forEach(container => {
        const memory = container.resourceConfig?.memoryInGBs || 'N/A';
        const vcpus = container.resourceConfig?.vcpus || 'N/A';
        
        // Get port display text - show "name(port)" or just "port" if name is empty
        let portDisplay = '-';
        if (container.portIndex !== undefined && container.portIndex !== null && container.portIndex !== '') {
            const portIndex = parseInt(container.portIndex);
            if (portsData[portIndex]) {
                const port = portsData[portIndex];
                portDisplay = port.name && port.name.trim() ? `${port.name} (${port.port})` : `${port.port}`;
            }
        }
        
        html += `<tr>`;
        html += `<td><strong>${container.displayName || 'N/A'}</strong></td>`;
        html += `<td><code>${container.imageUrl || 'N/A'}</code></td>`;
        html += `<td>${portDisplay}</td>`;
        html += `<td>${memory}</td>`;
        html += `<td>${vcpus}</td>`;
        html += `</tr>`;
        
        // Show environment variables, command, and arguments if not empty
        let hasAdditionalInfo = false;
        let additionalInfoHtml = '';
        
        // Environment Variables
        if (container.environmentVariables && typeof container.environmentVariables === 'object' && Object.keys(container.environmentVariables).length > 0) {
            hasAdditionalInfo = true;
            const envEntries = Object.entries(container.environmentVariables).map(([key, value]) => `${key}=${value}`);
            additionalInfoHtml += `<tr><td colspan="5" class="small text-muted"><strong>Environment Variables:</strong> ${envEntries.join(', ')}</td></tr>`;
        }
        
        // Arguments
        if (container.arguments && Array.isArray(container.arguments) && container.arguments.length > 0) {
            hasAdditionalInfo = true;
            additionalInfoHtml += `<tr><td colspan="5" class="small text-muted"><strong>Arguments:</strong> ${container.arguments.join(', ')}</td></tr>`;
        }
        
        // Command
        if (container.command && Array.isArray(container.command) && container.command.length > 0) {
            hasAdditionalInfo = true;
            additionalInfoHtml += `<tr><td colspan="5" class="small text-muted"><strong>Command:</strong> ${container.command.join(', ')}</td></tr>`;
        }
        
        if (hasAdditionalInfo) {
            html += additionalInfoHtml;
        }
    });

    html += renderAutoscalingContainerRow();
    html += '</tbody></table></div>';
    html += '</div>';
    html += '</div>';
    
    // Volumes
    if (volumesData.length > 0) {
        html += '<div class="row mb-4">';
        html += '<div class="col-12">';
        html += '<h5 class="border-bottom pb-2 mb-3">Volumes</h5>';
        html += '<div class="table-responsive"><table class="table table-sm">';
        html += '<thead class="table-light"><tr><th>Name</th><th>Path</th></tr></thead>';
        html += '<tbody>';
        
        volumesData.forEach(volume => {
            html += `<tr>`;
            html += `<td>${volume.name || '-'}</td>`;
            html += `<td><code>${volume.path || 'N/A'}</code></td>`;
            html += `</tr>`;
        });
        
        html += '</tbody></table></div>';
        html += '</div>';
        html += '</div>';
    } else {
        html += '<div class="row mb-4">';
        html += '<div class="col-12">';
        html += '<h5 class="border-bottom pb-2 mb-3">Volumes</h5>';
        html += '<p class="text-muted">No volumes configured</p>';
        html += '</div>';
        html += '</div>';
    }

    // File Systems
    if (fileStoragesData.length > 0) {
        html += '<div class="row mb-4">';
        html += '<div class="col-12">';
        html += '<h5 class="border-bottom pb-2 mb-3">File Systems</h5>';
        html += '<div class="table-responsive"><table class="table table-sm">';
        html += '<thead class="table-light"><tr><th>Name</th><th>Mount Path</th><th>Export</th><th>Read Only</th></tr></thead>';
        html += '<tbody>';

        fileStoragesData.forEach((fileStorage, index) => {
            const exportDisplay = getFileStorageExportDisplay(fileStorage);
            html += `<tr>`;
            html += `<td>${escapeHtml(getFileStorageName(fileStorage, index))}</td>`;
            html += `<td><code>${escapeHtml(fileStorage.mountPath || 'N/A')}</code></td>`;
            html += `<td><code title="${escapeHtmlAttribute(fileStorage.exportId || '')}">${escapeHtml(exportDisplay)}</code></td>`;
            html += `<td>${fileStorage.isReadOnly ? 'Yes' : 'No'}</td>`;
            html += `</tr>`;
        });

        html += '</tbody></table></div>';
        html += '</div>';
        html += '</div>';
    } else {
        html += '<div class="row mb-4">';
        html += '<div class="col-12">';
        html += '<h5 class="border-bottom pb-2 mb-3">File Systems</h5>';
        html += '<p class="text-muted">No file systems configured</p>';
        html += '</div>';
        html += '</div>';
    }
    
    html += autoscalingSummary;
    document.getElementById('ciSummaryContent').innerHTML = html;
    
    // Show summary modal
    const summaryModal = new bootstrap.Modal(document.getElementById('ciSummaryModal'));
    summaryModal.show();
}

// Go back to create CI modal from summary
function goBackToCreateCI() {
    // Close summary modal
    const summaryModalElement = document.getElementById('ciSummaryModal');
    const summaryModal = bootstrap.Modal.getInstance(summaryModalElement);
    
    if (summaryModal) {
        // Remove backdrop if it exists
        const backdrop = document.querySelector('.modal-backdrop');
        if (backdrop) {
            backdrop.remove();
        }
        
        // Hide the modal
        summaryModal.hide();
        
        // Wait for modal to be fully hidden, then show create modal
        summaryModalElement.addEventListener('hidden.bs.modal', function onHidden() {
            summaryModalElement.removeEventListener('hidden.bs.modal', onHidden);
            
            // Remove any remaining backdrop
            const remainingBackdrop = document.querySelector('.modal-backdrop');
            if (remainingBackdrop) {
                remainingBackdrop.remove();
            }
            
            // Remove modal-open class from body if present
            document.body.classList.remove('modal-open');
            document.body.style.overflow = '';
            document.body.style.paddingRight = '';
            
            // Reopen create modal
            const createModal = new bootstrap.Modal(document.getElementById('createContainerInstanceModal'));
            createModal.show();
        }, { once: true });
    } else {
        // If no modal instance, just show create modal directly
        const createModal = new bootstrap.Modal(document.getElementById('createContainerInstanceModal'));
        createModal.show();
    }
}

// Create container instance (called from summary modal)
async function confirmCreateContainerInstance() {
    const config = getConfiguration();
    
    // Get architecture value
    const ciArchitecture = document.querySelector('input[name="ciArchitecture"]:checked')?.value || 'x86';
    
    // Build base freeformTags for CI instance (volumes, ports, and architecture)
    // Note: OCI requires all containers to have the same tags as the instance
    const baseFreeformTags = {};
    
    // Add architecture tag
    baseFreeformTags.architecture = ciArchitecture;
    
    // Add composeImport tag if this CI was created from Docker Compose
    if (parsedComposeData) {
        baseFreeformTags.composeImport = 'true';
    }
    
    // Add volumes tag
    if (volumesData.length > 0) {
        const volumesTag = volumesData.map((v, idx) => {
            const volumeName = (v.name && v.name.trim()) || `volume-${idx}`;
            return `${volumeName}:${v.path}`;
        }).join(',');
        baseFreeformTags.volumes = volumesTag;
    }

    if (fileStoragesData.length > 0) {
        baseFreeformTags.fileSystems = buildFileStoragesTag(fileStoragesData);
    }
    
    // Collect ports per container and add to tags as containerName=port pairs
    containersData.forEach((container, idx) => {
        if (container.portIndex !== undefined && container.portIndex !== null && container.portIndex !== '' && portsData[container.portIndex]) {
            const port = portsData[container.portIndex];
            const containerName = container.displayName || `container-${idx}`;
            // Encode the name for OCI's tag-key restrictions; keep displayName unchanged.
            baseFreeformTags[ContainerPortTags.key(containerName)] = port.port.toString();
        }
    });
    
    // Clean containers data - remove frontend-only fields like portIndex
    const cleanedContainers = containersData.map((container, containerIdx) => {
        // Ensure resourceConfig values are numbers
        const memoryInGBs = parseFloat(container.resourceConfig?.memoryInGBs) || 16;
        const vcpus = parseFloat(container.resourceConfig?.vcpus) || 1;
        
        const cleaned = {
            displayName: container.displayName,
            imageUrl: container.imageUrl,
            isResourcePrincipalDisabled: container.isResourcePrincipalDisabled,
            resourceConfig: {
                memoryInGBs: memoryInGBs,
                vcpus: vcpus
            }
        };
        
        // OCI requires all containers to have the same freeformTags as the instance
        // So we add the same base tags (volumes, ports, and architecture) to all containers
        if (Object.keys(baseFreeformTags).length > 0) {
            cleaned.freeformTags = { ...baseFreeformTags };
        }
        
        // Only include environmentVariables if they exist and have values
        if (container.environmentVariables && typeof container.environmentVariables === 'object' && Object.keys(container.environmentVariables).length > 0) {
            cleaned.environmentVariables = container.environmentVariables;
        }
        
        // Only include optional fields if they have values
        if (container.arguments && Array.isArray(container.arguments) && container.arguments.length > 0) {
            cleaned.arguments = container.arguments;
        }
        if (container.command && Array.isArray(container.command) && container.command.length > 0) {
            cleaned.command = container.command;
        }
        if (container.volumeMounts && Array.isArray(container.volumeMounts) && container.volumeMounts.length > 0) {
            cleaned.volumeMounts = container.volumeMounts;
        }
        
        return cleaned;
    });
    
    // Set shape based on architecture
    const ciShape = ciArchitecture === 'ARM64' ? 'CI.Standard.A1.Flex' : 'CI.Standard.E4.Flex';
    
    const primarySubnetId = document.getElementById('ciSubnetId').value;
    const payload = {
        displayName: document.getElementById('ciName').value.trim(),
        compartmentId: config.compartmentId,
        shape: ciShape,
        shapeConfig: {
            memoryInGBs: parseFloat(document.getElementById('ciShapeMemory').value),
            ocpus: parseFloat(document.getElementById('ciShapeOcpus').value)
        },
        architecture: ciArchitecture,
        subnetId: primarySubnetId,
        containers: cleanedContainers,
        containerRestartPolicy: 'NEVER',
        logGroupId: config.logGroupId || null
    };

    if (fileStoragesData.length > 0) {
        payload.vnics = buildVnicsWithFileStorageSubnets(primarySubnetId, fileStoragesData);
    }
    
    // Add freeformTags to CI instance (must match container tags per OCI requirement)
    // baseFreeformTags already includes arch, volumes, and ports
    if (Object.keys(baseFreeformTags).length > 0) {
        payload.freeformTags = baseFreeformTags;
    }
    
    const storageVolumes = buildAllStorageVolumes();
    const storageVolumeMounts = buildAllStorageVolumeMounts();
    if (storageVolumes.length > 0) {
        payload.volumes = storageVolumes;

        // Map volumes and file systems to all containers.
        cleanedContainers.forEach(container => {
            container.volumeMounts = storageVolumeMounts;
        });
    }
    
    // Note: Ports/ingress IPs are assigned by OCI after container instance creation
    // They cannot be specified during creation - OCI assigns them automatically
    
    try {
        if (reviewedAutoscaling) {
            payload.autoscaling = reviewedAutoscaling;
            configurationResources[config.projectName] = {
                ports: portsData, volumes: volumesData, fileStorages: fileStoragesData, autoscaling: reviewedAutoscaling
            };
            await persistSharedConfiguration();
        }
        // Validate sidecar configurations before creating
        showNotification('Validating sidecar configurations...', 'info');
        const tenancyResponse = await fetch(buildOCIUrl('/api/oci/config/tenancy')).catch(() => null);
        const tenancyData = tenancyResponse ? await tenancyResponse.json().catch(() => ({})) : {};
        const tenancyId = tenancyData.tenancyId || config.tenancyId;
        
        const validateResponse = await fetch(buildOCIUrl('/api/oci/container-instances/validate'), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                containers: cleanedContainers,
                compartmentId: config.compartmentId,
                tenancyId: tenancyId,
                logGroupId: config.logGroupId || null
            })
        });
        
        const validateData = await validateResponse.json();
        
        if (!validateData.success) {
            // Show all validation errors using the notification system
            if (validateData.errors && validateData.errors.length > 0) {
                validateData.errors.forEach(error => {
                    showNotification(error, 'error', 8000);
                });
            } else {
                showNotification(validateData.error || 'Sidecar configuration validation failed', 'error', 8000);
            }
            
            // Show warnings if any
            if (validateData.warnings && validateData.warnings.length > 0) {
                validateData.warnings.forEach(warning => {
                    showNotification(warning, 'warning', 6000);
                });
            }
            
            // Don't proceed with create - return early
            return;
        }
        
        // Show warnings if any (but validation passed)
        if (validateData.warnings && validateData.warnings.length > 0) {
            validateData.warnings.forEach(warning => {
                showNotification(warning, 'warning', 6000);
            });
        }
        
        const response = await fetch(buildOCIUrl('/api/oci/container-instances', { configId: configurationState.id }), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });
        
        const data = await response.json();
        
        if (data.success) {
            (data.warnings || []).forEach(warning => showNotification(warning, 'warning', 12000));
            // Close both modals
            const summaryModal = bootstrap.Modal.getInstance(document.getElementById('ciSummaryModal'));
            summaryModal.hide();
            
            const createModal = bootstrap.Modal.getInstance(document.getElementById('createContainerInstanceModal'));
            createModal.hide();
            
            // Show success notification
            showNotification('Container Instance create submitted succesfully!', 'success');
            
            // Reload container instances
            await loadContainerInstances();
        } else {
            // Show all errors from the response
            if (data.details && Array.isArray(data.details) && data.details.length > 0) {
                data.details.forEach(error => {
                    showNotification(error, 'error', 8000);
                });
            } else {
                showNotification(`Error creating container instance: ${data.error || 'Unknown error'}`, 'error', 8000);
            }
            
            // Show warnings if any
            if (data.warnings && Array.isArray(data.warnings) && data.warnings.length > 0) {
                data.warnings.forEach(warning => {
                    showNotification(warning, 'warning', 6000);
                });
            }
        }
    } catch (error) {
        console.error('Error creating container instance:', error);
        showNotification(`Error creating container instance: ${error.message}`, 'error');
    }
}

// Fetch data from API
async function fetchData() {
    try {
        const response = await fetch('/api/data');
        const data = await response.json();
        
        const dataDisplay = document.getElementById('dataDisplay');
        dataDisplay.innerHTML = `
            <div class="card fade-in">
                <div class="card-body">
                    <h5 class="card-title">API Response</h5>
                    <p class="card-text"><strong>Message:</strong> ${data.message}</p>
                    <p class="card-text"><strong>Timestamp:</strong> ${data.timestamp}</p>
                    <p class="card-text"><strong>Data:</strong></p>
                    <ul class="list-group">
                        ${data.data.map(item => `<li class="list-group-item">${item}</li>`).join('')}
                    </ul>
                </div>
            </div>
        `;
    } catch (error) {
        const dataDisplay = document.getElementById('dataDisplay');
        dataDisplay.innerHTML = `
            <div class="alert alert-danger fade-in">
                Error fetching data: ${error.message}
            </div>
        `;
        console.error('Error:', error);
    }
}

// Store current log context for refresh functionality
let currentLogOcid = null;
let currentContainerName = null;

// Show container logs modal using log OCID
async function showContainerLogs(logOcid, containerName) {
    // Store for refresh functionality
    currentLogOcid = logOcid;
    currentContainerName = containerName;
    
    const modalElement = document.getElementById('containerLogsModal');
    const modal = new bootstrap.Modal(modalElement);
    const logsContent = document.getElementById('containerLogsContent');
    const modalTitle = document.getElementById('containerLogsModalTitle');
    
    // Set modal title
    modalTitle.textContent = `Logs: ${containerName}`;
    
    // Show loading state
    logsContent.innerHTML = '<p style="color: #ffffff;">Loading logs...</p>';
    
    modal.show();
    
    // Fetch and display logs
    await fetchAndDisplayLogs(logOcid, logsContent);
}

// Refresh container logs
async function refreshContainerLogs() {
    if (!currentLogOcid || !currentContainerName) {
        return;
    }
    
    const logsContent = document.getElementById('containerLogsContent');
    logsContent.innerHTML = '<p style="color: #ffffff;">Refreshing logs...</p>';
    
    await fetchAndDisplayLogs(currentLogOcid, logsContent);
}

// Fetch and display logs (extracted for reuse)
async function fetchAndDisplayLogs(logOcid, logsContent) {
    try {
        // Get log group ID from config if available
        const config = getConfiguration();
        const params = new URLSearchParams();
        params.append('tail', '10');
        if (config.logGroupId) {
            params.append('logGroupId', config.logGroupId);
        }
        
        const response = await fetch(buildOCIUrl(`/api/oci/logging/logs/${encodeURIComponent(logOcid)}`, Object.fromEntries(params.entries())));
        const data = await response.json();
        
        if (data.success && data.data) {
            const logs = data.data;
            let logsHtml = '<pre style="background-color: #000000; color: #ffffff; padding: 15px; border-radius: 5px; font-family: monospace; font-size: 12px; white-space: pre-wrap; word-wrap: break-word;">';
            
            // Handle different log formats
            if (logs.content) {
                // If logs have a content property
                logsHtml += escapeHtml(logs.content);
            } else if (Array.isArray(logs)) {
                // If logs is an array
                logs.forEach(log => {
                    if (typeof log === 'string') {
                        logsHtml += escapeHtml(log) + '\n';
                    } else if (log.content) {
                        logsHtml += escapeHtml(log.content) + '\n';
                    } else if (log.message) {
                        logsHtml += escapeHtml(log.message) + '\n';
                    } else if (log.data) {
                        logsHtml += escapeHtml(log.data) + '\n';
                    }
                });
            } else if (typeof logs === 'string') {
                logsHtml += escapeHtml(logs);
            } else if (logs.data) {
                // If logs have a data property
                logsHtml += escapeHtml(logs.data);
            } else {
                logsHtml += escapeHtml(JSON.stringify(logs, null, 2));
            }
            
            logsHtml += '</pre>';
            logsContent.innerHTML = logsHtml;
        } else {
            logsContent.innerHTML = `<div class="alert alert-warning">No logs available or error: ${data.error || 'Unknown error'}</div>`;
        }
    } catch (error) {
        console.error('Error fetching container logs:', error);
        logsContent.innerHTML = `<div class="alert alert-danger">Error loading logs: ${error.message}</div>`;
    }
}

// Show form modal
function showForm() {
    const modal = new bootstrap.Modal(document.getElementById('dataModal'));
    modal.show();
}

// Handle form submission (only if element exists)
const dataForm = document.getElementById('dataForm');
if (dataForm) {
    dataForm.addEventListener('submit', async function(e) {
    e.preventDefault();
    
    const messageInput = document.getElementById('messageInput');
    const message = messageInput.value;
    
    try {
        const response = await fetch('/api/data', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ message: message })
        });
        
        const data = await response.json();
        
        // Close modal
        const modal = bootstrap.Modal.getInstance(document.getElementById('dataModal'));
        modal.hide();
        
        // Show success message
        const dataDisplay = document.getElementById('dataDisplay');
        dataDisplay.innerHTML = `
            <div class="alert alert-success fade-in">
                <h5>Success!</h5>
                <p><strong>Response:</strong> ${data.message}</p>
                <p><strong>Timestamp:</strong> ${data.timestamp}</p>
            </div>
        `;
        
        // Clear form
        messageInput.value = '';
    } catch (error) {
        const dataDisplay = document.getElementById('dataDisplay');
        dataDisplay.innerHTML = `
            <div class="alert alert-danger fade-in">
                Error sending data: ${error.message}
            </div>
        `;
        console.error('Error:', error);
    }
    });
}

// Docker Compose Import Functions

// Store parsed data for import
let parsedComposeData = null;

// Show Import Docker Compose Modal
async function showImportDockerComposeModal() {
    const modal = new bootstrap.Modal(document.getElementById('importDockerComposeModal'));
    
    // Reset form
    document.getElementById('composeYaml').value = '';
    document.getElementById('composeFileUpload').value = '';
    document.getElementById('importWarnings').style.display = 'none';
    document.getElementById('importErrors').style.display = 'none';
    parsedComposeData = null;
    
    // Load current configuration
    const config = getConfiguration();
    
    // Load compartments
    await loadImportCompartments();
    
    // Pre-fill OCI fields from config
    if (config.compartmentId) {
        const compartmentSelect = document.getElementById('importCompartmentId');
        compartmentSelect.value = config.compartmentId;
        await loadImportSubnets(config.compartmentId);
    }
    
    if (config.subnetId || config.defaultSubnetId) {
        const subnetSelect = document.getElementById('importSubnetId');
        subnetSelect.value = config.subnetId || config.defaultSubnetId;
    }
    
    // Set architecture (default to x86)
    const architecture = config.architecture || 'x86';
    document.getElementById(`importArchitecture${architecture === 'ARM64' ? 'ARM64' : 'X86'}`).checked = true;
    
    // Set dependency delay (default: 10)
    document.getElementById('importDependencyDelay').value = 10;
    
    // Handle file upload
    document.getElementById('composeFileUpload').addEventListener('change', async function(e) {
        const file = e.target.files[0];
        if (file) {
            const text = await file.text();
            document.getElementById('composeYaml').value = text;
        }
    });
    
    modal.show();
}

// Load compartments for import modal
async function loadImportCompartments() {
    try {
        const config = getConfiguration();
        const params = new URLSearchParams();
        
        if (config.ociConfigFile) {
            params.append('configPath', config.ociConfigFile);
        }
        if (config.ociConfigProfile) {
            params.append('profile', config.ociConfigProfile);
        }
        
        // Get tenancy ID
        const tenancyResponse = await fetch(`/api/oci/config/tenancy?${params.toString()}`);
        const tenancyData = await tenancyResponse.json();
        
        if (!tenancyData.success || !tenancyData.tenancyId) {
            throw new Error('Could not get tenancy ID');
        }
        
        // Get compartments
        params.append('tenancyId', tenancyData.tenancyId);
        const response = await fetch(`/api/oci/compartments?${params.toString()}`);
        const data = await response.json();
        
        const compartmentSelect = document.getElementById('importCompartmentId');
        
        if (data.success && data.compartments) {
            compartmentSelect.innerHTML = '<option value="">Select a compartment...</option>';
            
            data.compartments.forEach(comp => {
                const option = document.createElement('option');
                option.value = comp.id;
                option.textContent = comp.name + (comp.description ? ` - ${comp.description}` : '');
                compartmentSelect.appendChild(option);
            });
            
            // Pre-select from config
            const savedConfig = getConfiguration();
            if (savedConfig.compartmentId) {
                compartmentSelect.value = savedConfig.compartmentId;
                await loadImportSubnets(savedConfig.compartmentId);
            }
        } else {
            compartmentSelect.innerHTML = '<option value="">Error loading compartments</option>';
        }
        
        // Add change listener
        compartmentSelect.addEventListener('change', async function() {
            await loadImportSubnets(this.value);
        });
    } catch (error) {
        console.error('Could not load compartments:', error);
        const compartmentSelect = document.getElementById('importCompartmentId');
        compartmentSelect.innerHTML = '<option value="">Error: ' + error.message + '</option>';
    }
}

// Load subnets for import modal
async function loadImportSubnets(compartmentId) {
    const subnetSelect = document.getElementById('importSubnetId');
    
    if (!compartmentId) {
        subnetSelect.innerHTML = '<option value="">Select a compartment first...</option>';
        return;
    }
    
    try {
        subnetSelect.innerHTML = '<option value="">Loading subnets...</option>';
        
        const response = await fetch(buildOCIUrl('/api/oci/networking/subnets', { compartmentId }));
        const data = await response.json();
        
        if (data.success && data.data && data.data.length > 0) {
            subnetSelect.innerHTML = '<option value="">Select a subnet...</option>';
            
            data.data.forEach(subnet => {
                const option = document.createElement('option');
                option.value = subnet.id;
                option.textContent = subnet.displayName || subnet.id;
                if (subnet.cidrBlock) {
                    option.textContent += ` (${subnet.cidrBlock})`;
                }
                subnetSelect.appendChild(option);
            });
            
            // Pre-select from config
            const savedConfig = getConfiguration();
            if (savedConfig.subnetId || savedConfig.defaultSubnetId) {
                subnetSelect.value = savedConfig.subnetId || savedConfig.defaultSubnetId;
            }
        } else {
            subnetSelect.innerHTML = '<option value="">No subnets found</option>';
        }
    } catch (error) {
        console.error('Could not load subnets:', error);
        subnetSelect.innerHTML = '<option value="">Error loading subnets</option>';
    }
}

// Parse Docker Compose YAML (internal function, called by importToCreateCI)
async function parseDockerCompose() {
    const yamlText = document.getElementById('composeYaml').value.trim();
    const compartmentId = document.getElementById('importCompartmentId').value;
    const subnetId = document.getElementById('importSubnetId').value;
    const architecture = document.querySelector('input[name="importArchitecture"]:checked')?.value || 'x86';
    const dependencyDelaySeconds = parseInt(document.getElementById('importDependencyDelay').value) || 10;
    
    // Hide previous errors/warnings
    document.getElementById('importWarnings').style.display = 'none';
    document.getElementById('importErrors').style.display = 'none';
    
    // Validate inputs
    if (!yamlText) {
        throw new Error('Please provide Docker Compose YAML content or upload a file.');
    }
    
    if (!compartmentId) {
        throw new Error('Please select a compartment.');
    }
    
    if (!subnetId) {
        throw new Error('Please select a subnet.');
    }
    
    // Send to parse API
    const response = await fetch('/api/docker-compose/parse', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            yaml: yamlText,
            ociConfig: {
                compartmentId: compartmentId,
                subnetId: subnetId,
                architecture: architecture,
                dependencyDelaySeconds: dependencyDelaySeconds
            }
        })
    });
    
    const data = await response.json();
    
    if (!data.success) {
        throw new Error(data.error || 'Failed to parse Docker Compose');
    }
    
    // Store parsed data
    parsedComposeData = data.payload;
    
    // Show warnings if any
    if (data.warnings && data.warnings.length > 0) {
        const warningsList = document.getElementById('importWarningsList');
        warningsList.innerHTML = '';
        data.warnings.forEach(warning => {
            const li = document.createElement('li');
            li.textContent = warning;
            warningsList.appendChild(li);
        });
        document.getElementById('importWarnings').style.display = 'block';
    }
    
    return parsedComposeData;
}

// Show import error
function showImportError(message) {
    const errorsList = document.getElementById('importErrorsList');
    errorsList.innerHTML = '';
    const li = document.createElement('li');
    li.textContent = message;
    errorsList.appendChild(li);
    document.getElementById('importErrors').style.display = 'block';
}

// Merge volumes with existing data
function mergeVolumes(existingVolumes, newVolumes) {
    const merged = [...existingVolumes];
    
    newVolumes.forEach(newVol => {
        // Check for duplicate by path (primary identifier)
        const exists = merged.some(existing => existing.path === newVol.path);
        if (!exists) {
            merged.push(newVol);
        } else {
            console.log(`Skipping duplicate volume with path: ${newVol.path}`);
        }
    });
    
    return merged;
}

// Merge ports with existing data
function mergePorts(existingPorts, newPorts) {
    const merged = [...existingPorts];
    
    newPorts.forEach(newPort => {
        // Check for duplicate by port number (primary identifier)
        const portNum = typeof newPort.port === 'number' ? newPort.port : parseInt(newPort.port);
        const exists = merged.some(existing => {
            const existingPortNum = typeof existing.port === 'number' ? existing.port : parseInt(existing.port);
            return existingPortNum === portNum;
        });
        if (!exists) {
            merged.push(newPort);
        } else {
            console.log(`Skipping duplicate port: ${portNum}`);
        }
    });
    
    return merged;
}

// Import to Create CI
async function importToCreateCI() {
    try {
        // Parse Docker Compose first (implicit parsing)
        await parseDockerCompose();
        
        if (!parsedComposeData) {
            showNotification('Failed to parse Docker Compose.', 'error');
            return;
        }
        const config = getConfiguration();
        
        // Load existing volumes and ports from localStorage
        loadPortsAndVolumesForCIName(config.projectName);
        
        // Extract volumes and ports from parsed data
        // Volumes from parsed data are in format: { name, volumeType, backingStore }
        // We need to get mount paths from container volumeMounts
        const parsedVolumesMap = new Map();
        (parsedComposeData.containers || []).forEach(container => {
            if (container.volumeMounts) {
                container.volumeMounts.forEach(mount => {
                    if (!parsedVolumesMap.has(mount.volumeName)) {
                        parsedVolumesMap.set(mount.volumeName, mount.mountPath);
                    }
                });
            }
        });
        
        const parsedVolumes = (parsedComposeData.volumes || []).map(vol => ({
            name: vol.name || `volume-${volumesData.length}`,
            path: parsedVolumesMap.get(vol.name) || `/mnt/${vol.name}`
        }));
        
        const parsedPorts = [];
        // Extract ports from freeformTags
        if (parsedComposeData.freeformTags) {
            Object.entries(parsedComposeData.freeformTags).forEach(([key, value]) => {
                if (key !== 'architecture' && key !== 'volumes' && !isNaN(parseInt(value))) {
                    parsedPorts.push({
                        port: parseInt(value),
                        name: ContainerPortTags.name(key)
                    });
                }
            });
        }
        
        // Merge with existing data
        volumesData = mergeVolumes(volumesData, parsedVolumes);
        portsData = mergePorts(portsData, parsedPorts);
        
        // Save merged data to localStorage
        savePortsAndVolumesForCIName(config.projectName);
        
        // Update UI tables
        updateVolumesTable();
        updatePortsTable();
        updateFileStoragesTable();
        
        // Close import modal first
        const importModal = bootstrap.Modal.getInstance(document.getElementById('importDockerComposeModal'));
        importModal.hide();
        
        // Open create CI modal (this will reset containersData and reload volumes/ports, so we populate after)
        void withModalWaitCursor(showCreateContainerInstanceModal);
        
        // Re-load volumes/ports after modal opens (to get the merged data we just saved)
        loadPortsAndVolumesForCIName(config.projectName);
        updateVolumesTable();
        updatePortsTable();
        updateFileStoragesTable();
        
        // Populate containers data AFTER modal is opened (to avoid being cleared)
        console.log('Importing containers from parsed data:', parsedComposeData.containers);
        
        // Get architecture for minimum resource defaults
        const architecture = parsedComposeData.freeformTags?.architecture || 'x86';
        const minMemory = architecture === 'ARM64' ? 6 : 16;
        
        containersData = (parsedComposeData.containers || []).map(container => {
            // Find port index for this container
            let portIndex = null;
            if (ContainerPortTags.port(container.freeformTags, container.displayName)) {
                const portNum = parseInt(ContainerPortTags.port(container.freeformTags, container.displayName));
                portIndex = portsData.findIndex(p => {
                    const pNum = typeof p.port === 'number' ? p.port : parseInt(p.port);
                    return pNum === portNum;
                });
                if (portIndex === -1) portIndex = null;
            }
            
            // Normalize resourceConfig from parser format (memoryLimitInGBs/vcpusLimit) to UI format (memoryInGBs/vcpus)
            const parserResourceConfig = container.resourceConfig || {};
            const memoryFromParser = parserResourceConfig.memoryLimitInGBs || parserResourceConfig.memoryInGBs;
            const vcpusFromParser = parserResourceConfig.vcpusLimit || parserResourceConfig.vcpus;
            
            // Use parsed values or defaults based on architecture
            const resourceConfig = {
                memoryInGBs: memoryFromParser || minMemory,
                vcpus: vcpusFromParser || 1
            };
            
            return {
                displayName: container.displayName,
                imageUrl: container.imageUrl,
                isResourcePrincipalDisabled: container.isResourcePrincipalDisabled,
                resourceConfig: resourceConfig,
                environmentVariables: container.environmentVariables || {},
                command: container.command || [],
                arguments: container.arguments || [],
                portIndex: portIndex
            };
        });
        
        // Update containers table
        console.log('Populated containersData:', containersData);
        updateContainersTable();
        
        // Set architecture (reuse architecture variable from above)
        const archRadio = document.querySelector(`input[name="ciArchitecture"][value="${architecture}"]`);
        if (archRadio) {
            archRadio.checked = true;
        }
        
        // Set shape config if available
        const memorySelect = document.getElementById('ciShapeMemory');
        const ocpusSelect = document.getElementById('ciShapeOcpus');
        
        console.log('Setting CI shape config from parsed data:', parsedComposeData.shapeConfig);
        
        if (parsedComposeData.shapeConfig) {
            // Set OCPU (should always be valid)
            if (ocpusSelect) {
                ocpusSelect.value = (parsedComposeData.shapeConfig.ocpus || 1).toString();
            }
            
            // Set memory - ensure value exists in dropdown (create modal has fixed options: 16, 32, 64, 96, 128)
            if (memorySelect) {
                const memoryValue = parsedComposeData.shapeConfig.memoryInGBs || 16;
                // Check if value exists in dropdown options
                const optionExists = Array.from(memorySelect.options).some(opt => opt.value === memoryValue.toString());
                if (optionExists) {
                    memorySelect.value = memoryValue.toString();
                } else {
                    // Use 16GB as minimum (lowest available option in create modal dropdown)
                    memorySelect.value = '16';
                }
            }
        } else {
            // No shapeConfig from parser, use architecture-specific defaults
            // Note: Create modal dropdown only has 16, 32, 64, 96, 128, so use 16GB as minimum
            if (memorySelect) {
                memorySelect.value = '16';
            }
            if (ocpusSelect) {
                ocpusSelect.value = '1';
            }
        }
        
        // Set subnet
        const subnetSelect = document.getElementById('ciSubnetId');
        if (subnetSelect && parsedComposeData.subnetId) {
            // Load subnets if needed
            if (subnetSelect.options.length === 0 || subnetSelect.value !== parsedComposeData.subnetId) {
                await loadSubnetsForCI(parsedComposeData.compartmentId);
            }
            subnetSelect.value = parsedComposeData.subnetId;
        }
        
        showNotification('Docker Compose imported successfully! Review and create the Container Instance.', 'success');
    } catch (error) {
        console.error('Error importing to Create CI:', error);
        showImportError(error.message || 'Error importing Docker Compose');
        showNotification(`Error importing: ${error.message}`, 'error');
    }
}



// Paste Docker Compose YAML from clipboard
async function pasteComposeYaml() {
    try {
        const text = await navigator.clipboard.readText();
        const composeYamlTextarea = document.getElementById("composeYaml");
        if (composeYamlTextarea) {
            composeYamlTextarea.value = text;
            showNotification("Docker Compose YAML pasted from clipboard!", "success", 2000);
        } else {
            showNotification("Compose YAML textarea not found", "error");
        }
    } catch (error) {
        console.error("Error pasting from clipboard:", error);
        showNotification("Failed to paste from clipboard. Please paste manually.", "error");
    }
}
