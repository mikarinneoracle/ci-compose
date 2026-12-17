const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const os = require('os');

// OCI SDK imports
const identity = require('oci-identity');
const core = require('oci-core');
const objectstorage = require('oci-objectstorage');
const containerinstances = require('oci-containerinstances');
const filestorage = require('oci-filestorage');
const logging = require('oci-logging');
const loggingsearch = require('oci-loggingsearch');
const database = require('oci-database');
const keymanagement = require('oci-keymanagement');
const resourcemanager = require('oci-resourcemanager');
const vault = require('oci-vault');
const secrets = require('oci-secrets');
const common = require('oci-common');

// Docker Compose Parser
const dockerComposeParser = require('./server/utils/docker-compose-parser');
const yaml = require('js-yaml');
const configStore = require('./server/config-store');
const ContainerPortTags = require('./public/js/container-port-tags');
const resourcePrincipals = require('./public/js/container-resource-principals');
const autoscaling = require('./server/autoscaling/model');
const { loadMasterRedeploy, prepareMasterRedeploy } = require('./server/autoscaling/redeploy');
const { RollingJobs } = require('./server/autoscaling/rolling-jobs');
const { OciAdapter } = require('./server/autoscaling/oci');
const { RuntimeCache } = require('./server/autoscaling/runtime-cache');
const { registerRoutes: registerAutoscalingRoutes } = require('./server/autoscaling/routes');

const { registerRoutes: registerApiGatewayRoutes } = require('./server/api-gateway/routes');
const app = express();
const PORT = process.env.PORT || 3000;

const DEFAULT_OCI_CONFIG_FILE = process.env.OCI_CONFIG_FILE || '~/.oci/config';
const DEFAULT_OCI_CONFIG_PROFILE = process.env.OCI_CONFIG_PROFILE || 'DEFAULT';
const CREATE_CONTAINER_INSTANCE_TIMEOUT_MS = 120000;

function normalizeOCIProfile(profileName) {
  const normalizedProfile = profileName ? String(profileName).trim() : '';
  return normalizedProfile || DEFAULT_OCI_CONFIG_PROFILE;
}

function getOCIRequestConfig(req = {}) {
  const query = req.query || {};
  const body = req.body || {};

  return {
    configPath: query.configPath || body.configPath || DEFAULT_OCI_CONFIG_FILE,
    profile: normalizeOCIProfile(query.profile || body.profile || DEFAULT_OCI_CONFIG_PROFILE),
    region: query.region || body.region || null
  };
}

function createOCIProvider({ configPath, profile }) {
  const requestProvider = new common.ConfigFileAuthenticationDetailsProvider(
    configPath || DEFAULT_OCI_CONFIG_FILE,
    normalizeOCIProfile(profile)
  );

  return requestProvider;
}

function createOCIProviderWithRegion(config) {
  const requestProvider = createOCIProvider(config);
  if (config.region && typeof requestProvider.setRegion === 'function') {
    requestProvider.setRegion(config.region);
  }

  return requestProvider;
}

function createOCIClients(config) {
  const requestProvider = createOCIProviderWithRegion(config);

  return {
    identityClient: new identity.IdentityClient({
      authenticationDetailsProvider: requestProvider
    }),
    computeClient: new core.ComputeClient({
      authenticationDetailsProvider: requestProvider
    }),
    objectStorageClient: new objectstorage.ObjectStorageClient({
      authenticationDetailsProvider: requestProvider
    }),
    containerInstancesClient: new containerinstances.ContainerInstanceClient({
      authenticationDetailsProvider: requestProvider
    }),
    fileStorageClient: new filestorage.FileStorageClient({
      authenticationDetailsProvider: requestProvider
    }),
    virtualNetworkClient: new core.VirtualNetworkClient({
      authenticationDetailsProvider: requestProvider
    }),
    loggingManagementClient: new logging.LoggingManagementClient({
      authenticationDetailsProvider: requestProvider
    }),
    databaseClient: new database.DatabaseClient({
      authenticationDetailsProvider: requestProvider
    }),
    kmsVaultClient: new keymanagement.KmsVaultClient({
      authenticationDetailsProvider: requestProvider
    }),
    logSearchClient: new loggingsearch.LogSearchClient({
      authenticationDetailsProvider: requestProvider
    }),
    resourceManagerClient: new resourcemanager.ResourceManagerClient({
      authenticationDetailsProvider: requestProvider
    }),
    vaultClient: new vault.VaultsClient({
      authenticationDetailsProvider: requestProvider
    })
  };
}

function hasOciFssVolumes(volumes = []) {
  return Array.isArray(volumes) && volumes.some(volume => volume.volumeType === 'OCI_FSS_FILE_SYSTEM');
}

function shortOcid(value) {
  const ocid = value ? String(value) : '';
  if (!ocid || ocid.length <= 28) return ocid || null;
  return `${ocid.slice(0, 18)}...${ocid.slice(-8)}`;
}

function summarizeCreateContainerInstanceDetails(details = {}) {
  return {
    displayName: details.displayName,
    compartmentId: shortOcid(details.compartmentId),
    availabilityDomain: details.availabilityDomain,
    shape: details.shape,
    shapeConfig: details.shapeConfig,
    containerRestartPolicy: details.containerRestartPolicy,
    containers: Array.isArray(details.containers)
      ? details.containers.map(container => ({
          displayName: container.displayName,
          imageUrl: container.imageUrl,
          volumeMounts: Array.isArray(container.volumeMounts)
            ? container.volumeMounts.map(mount => ({
                volumeName: mount.volumeName,
                mountPath: mount.mountPath,
                subPath: mount.subPath || null,
                isReadOnly: typeof mount.isReadOnly === 'boolean' ? mount.isReadOnly : null
              }))
            : []
        }))
      : [],
    volumes: Array.isArray(details.volumes)
      ? details.volumes.map(volume => ({
          name: volume.name,
          volumeType: volume.volumeType,
          mountTargetId: shortOcid(volume.mountTarget?.id),
          exportId: shortOcid(volume.export?.id),
          subnetId: shortOcid(volume.subnetId),
          mountOptions: volume.mountCommand?.mountOptions || [],
          isEncryptedInTransit: volume.security?.isEncryptedInTransit
        }))
      : [],
    vnics: Array.isArray(details.vnics)
      ? details.vnics.map(vnic => ({
          subnetId: shortOcid(vnic.subnetId),
          purpose: vnic.purpose || null,
          isPublicIpAssigned: typeof vnic.isPublicIpAssigned === 'boolean' ? vnic.isPublicIpAssigned : null
        }))
      : []
  };
}

async function createContainerInstanceRaw(requestConfig, containerInstancesClient, createContainerInstanceDetails, retryToken) {
  const requestProvider = createOCIProviderWithRegion(requestConfig);
  const signer = new common.DefaultRequestSigner(requestProvider);
  const endpoint = containerInstancesClient.endpoint;

  const request = await common.composeRequest({
    baseEndpoint: endpoint,
    defaultHeaders: {},
    path: '/containerInstances',
    method: 'POST',
    bodyContent: JSON.stringify(createContainerInstanceDetails),
    pathParams: {},
    headerParams: {
      'Content-Type': common.Constants.APPLICATION_JSON,
      ...(retryToken ? { 'opc-retry-token': retryToken } : {})
    },
    queryParams: {}
  });

  await signer.signHttpRequest({
    method: request.method,
    headers: request.headers,
    uri: request.uri,
    body: request.body
  }, false);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CREATE_CONTAINER_INSTANCE_TIMEOUT_MS);
  let response;

  try {
    response = await fetch(request.uri, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error(`OCI createContainerInstance timed out after ${CREATE_CONTAINER_INSTANCE_TIMEOUT_MS / 1000}s`);
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }

  const responseText = await response.text();
  let responseBody = {};
  if (responseText) {
    try {
      responseBody = JSON.parse(responseText);
    } catch (parseError) {
      responseBody = { message: responseText };
    }
  }

  if (!response.ok) {
    const requestId = response.headers.get('opc-request-id');
    const message = responseBody.message || responseBody.code || response.statusText || 'Unknown OCI error';
    const error = new Error(`OCI createContainerInstance failed (${response.status}${requestId ? `, opc-request-id: ${requestId}` : ''}): ${message}`);
    error.statusCode = response.status;
    error.opcRequestId = requestId;
    error.ociCode = responseBody.code;
    error.ociMessage = responseBody.message;
    error.ociResponseBody = responseBody;
    throw error;
  }

  return {
    containerInstance: responseBody,
    opcWorkRequestId: response.headers.get('opc-work-request-id'),
    opcRequestId: response.headers.get('opc-request-id')
  };
}

// Middleware
app.use(cors());
app.use(express.json());

// Shared local project configuration. This intentionally stores no OCI secrets.
app.get('/api/configs', (req, res) => {
  try { res.json({ success: true, configs: configStore.list() }); }
  catch (error) { res.status(500).json({ error: error.message }); }
});
app.get('/api/configs/:configId', (req, res) => {
  try { const config = configStore.get(req.params.configId); return config ? res.json({ success: true, config }) : res.status(404).json({ error: 'Configuration not found' }); }
  catch (error) { res.status(500).json({ error: error.message }); }
});
app.post('/api/configs', (req, res) => {
  try { res.status(201).json({ success: true, config: configStore.create(req.body) }); }
  catch (error) { res.status(error.code === 'CONFIG_EXISTS' ? 409 : 400).json({ error: error.message, code: error.code }); }
});
app.put('/api/configs/:configId', (req, res) => {
  try { const config = configStore.update(req.params.configId, req.body); return config ? res.json({ success: true, config }) : res.status(404).json({ error: 'Configuration not found' }); }
  catch (error) { res.status(error.code === 'CONFIG_CONFLICT' || error.code === 'CONFIG_EXISTS' ? 409 : 400).json({ error: error.message, code: error.code }); }
});
app.delete('/api/configs/:configId', (req, res) => {
  try { const config = configStore.remove(req.params.configId, req.query.revision); return config ? res.json({ success: true, config }) : res.status(404).json({ error: 'Configuration not found' }); }
  catch (error) { res.status(error.code === 'CONFIG_CONFLICT' ? 409 : 400).json({ error: error.message, code: error.code }); }
});

function getConfigurationScope(req) {
  const configId = String(req.query.configId || '').trim();
  if (!configId) {
    const error = new Error('configId is required'); error.statusCode = 400; throw error;
  }
  const configuration = configStore.get(configId);
  if (!configuration) {
    const error = new Error('Configuration not found'); error.statusCode = 404; throw error;
  }
  const compartmentId = configuration.config?.compartmentId;
  if (!compartmentId) {
    const error = new Error('Selected configuration has no compartmentId'); error.statusCode = 400; throw error;
  }
  if (req.query.compartmentId && req.query.compartmentId !== compartmentId) {
    const error = new Error('compartmentId must match the selected configuration'); error.statusCode = 403; throw error;
  }
  return { configuration, compartmentId };
}

// Helper function to read OCI config file
function readOCIConfig(configPath, profile) {
  try {
    // Expand ~ to home directory
    const expandedPath = configPath.replace('~', os.homedir());
    
    if (!fs.existsSync(expandedPath)) {
      return null;
    }
    
    const configContent = fs.readFileSync(expandedPath, 'utf8');
    const lines = configContent.split('\n');
    
    let currentProfile = null;
    const config = {};
    
    for (const line of lines) {
      const trimmedLine = line.trim();
      
      // Skip comments and empty lines
      if (trimmedLine.startsWith('#') || trimmedLine === '') {
        continue;
      }
      
      // Check if this is a profile header
      if (trimmedLine.startsWith('[') && trimmedLine.endsWith(']')) {
        currentProfile = trimmedLine.slice(1, -1);
        continue;
      }
      
      // If we're in the target profile, parse key-value pairs
      if (currentProfile === profile && trimmedLine.includes('=')) {
        const [key, ...valueParts] = trimmedLine.split('=');
        const value = valueParts.join('=').trim();
        config[key.trim()] = value;
      }
    }
    
    return config;
  } catch (error) {
    console.error('Error reading OCI config:', error);
    return null;
  }
}

function readOCIConfigProfiles(configPath) {
  try {
    const expandedPath = configPath.replace('~', os.homedir());

    if (!fs.existsSync(expandedPath)) {
      return null;
    }

    const configContent = fs.readFileSync(expandedPath, 'utf8');
    const profiles = [];

    for (const line of configContent.split('\n')) {
      const trimmedLine = line.trim();

      if (trimmedLine.startsWith('[') && trimmedLine.endsWith(']')) {
        const profileName = trimmedLine.slice(1, -1).trim();
        if (profileName && !profiles.includes(profileName)) {
          profiles.push(profileName);
        }
      }
    }

    return profiles;
  } catch (error) {
    console.error('Error reading OCI config profiles:', error);
    return null;
  }
}

function normalizeOCIConfigProfiles(profiles) {
  const profileSet = new Set(['DEFAULT']);

  (profiles || []).forEach(profile => {
    const profileName = String(profile || '').trim();
    if (profileName) {
      profileSet.add(profileName);
    }
  });

  return ['DEFAULT', ...Array.from(profileSet).filter(profile => profile !== 'DEFAULT')];
}

// Sample API routes
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', message: 'Server is running' });
});

// Get OCI config profiles
app.get('/api/oci/config/profiles', (req, res) => {
  try {
    const { configPath } = getOCIRequestConfig(req);
    const profiles = readOCIConfigProfiles(configPath);

    if (!profiles) {
      return res.status(404).json({ error: 'OCI config file not found or could not be read' });
    }

    res.json({
      success: true,
      profiles: normalizeOCIConfigProfiles(profiles),
      configPath: configPath
    });
  } catch (error) {
    console.error('Error getting OCI config profiles:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get OCI config region
app.get('/api/oci/config/region', (req, res) => {
  try {
    const { configPath, profile } = getOCIRequestConfig(req);
    
    // The form requires an explicit region in the selected CLI profile.
    // Do not synthesize a value from SDK/environment defaults or a saved UI region.
    const config = readOCIConfig(configPath, profile);
    const region = config?.region?.trim();
    
    if (!region) {
      return res.status(404).json({ error: `Add region=<region-id> to [${profile}] in the OCI CLI configuration file, then click Refresh.` });
    }
    
    res.json({
      success: true,
      region: region,
      configPath: configPath,
      profile: profile
    });
  } catch (error) {
    console.error('Error getting region from config:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get OCI namespace from Object Storage service
app.get('/api/oci/config/namespace', async (req, res) => {
  try {
    const { configPath, profile } = getOCIRequestConfig(req);
    const { objectStorageClient: osClient } = createOCIClients({ configPath, profile });
    
    // Get namespace from Object Storage API
    const getNamespaceRequest = {};
    const response = await osClient.getNamespace(getNamespaceRequest);
    
    res.json({
      success: true,
      namespace: response.value,
      configPath: configPath,
      profile: profile
    });
  } catch (error) {
    console.error('Error getting namespace:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get OCI tenancy ID from config
app.get('/api/oci/config/tenancy', (req, res) => {
  try {
    const { configPath, profile } = getOCIRequestConfig(req);
    
    // Create a provider for the requested config/profile
    const requestProvider = createOCIProvider({ configPath, profile });
    
    // Get tenancy ID from provider
    let tenancyId;
    try {
      tenancyId = requestProvider.getTenantId();
    } catch (e) {
      // If getTenantId() fails, fall back to reading config file directly
      const config = readOCIConfig(configPath, profile);
      tenancyId = config ? config.tenancy : null;
    }
    
    if (!tenancyId) {
      return res.status(404).json({ error: 'Tenancy ID not found in config file' });
    }
    
    res.json({
      success: true,
      tenancyId: tenancyId,
      configPath: configPath,
      profile: profile
    });
  } catch (error) {
    console.error('Error getting tenancy ID from config:', error);
    res.status(500).json({ error: error.message });
  }
});

// List all compartments for a tenancy
app.get('/api/oci/compartments', async (req, res) => {
  try {
    const { configPath, profile } = getOCIRequestConfig(req);
    const tenancyId = req.query.tenancyId;
    
    if (!tenancyId) {
      return res.status(400).json({ error: 'tenancyId is required' });
    }
    
    const { identityClient: idClient } = createOCIClients({ configPath, profile });
    
    // OCI returns this endpoint in pages (25 items by default). Fetch every page
    // so the dropdown has the same contents as `oci ... list --all`.
    const compartments = [];
    let page;
    do {
      const response = await idClient.listCompartments({
        compartmentId: tenancyId,
        compartmentIdInSubtree: true,
        accessLevel: 'ACCESSIBLE',
        // Do not expose deleted compartments in selection lists.
        lifecycleState: 'ACTIVE',
        page
      });
      compartments.push(...response.items);
      page = response.opcNextPage;
    } while (page);
    
    res.json({
      success: true,
      compartments
    });
  } catch (error) {
    console.error('Error listing compartments:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get compartment details by compartment ID
app.get('/api/oci/compartments/:compartmentId', async (req, res) => {
  try {
    const { identityClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = req.params.compartmentId;
    
    const getCompartmentRequest = {
      compartmentId: compartmentId
    };
    
    const response = await identityClient.getCompartment(getCompartmentRequest);
    
    res.json({
      success: true,
      data: response.compartment
    });
  } catch (error) {
    console.error('Error getting compartment:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get active domain from root compartment
app.get('/api/oci/identity/active-domain', async (req, res) => {
  try {
    const { configPath, profile } = getOCIRequestConfig(req);
    
    // Create a provider for the requested config/profile
    const requestProvider = createOCIProvider({ configPath, profile });
    
    // Get tenancy ID
    let tenancyId;
    try {
      tenancyId = requestProvider.getTenantId();
    } catch (e) {
      const config = readOCIConfig(configPath, profile);
      tenancyId = config ? config.tenancy : null;
    }
    
    if (!tenancyId) {
      return res.status(404).json({ error: 'Tenancy ID not found in config file' });
    }
    
    const { identityClient: idClient } = createOCIClients({ configPath, profile });
    
    // List domains in root compartment (tenancy)
    const listDomainsRequest = {
      compartmentId: tenancyId,
      lifecycleState: 'ACTIVE'
    };
    
    const response = await idClient.listDomains(listDomainsRequest);
    
    // Get the first active domain
    const activeDomain = response.items && response.items.length > 0 ? response.items[0] : null;
    
    if (!activeDomain) {
      return res.status(404).json({ error: 'No active domain found in root compartment' });
    }
    
    res.json({
      success: true,
      domainName: activeDomain.name,
      domainId: activeDomain.id
    });
  } catch (error) {
    console.error('Error getting active domain:', error);
    res.status(500).json({ error: error.message });
  }
});

// Create or update dynamic group
app.post('/api/oci/identity/dynamic-group', async (req, res) => {
  try {
    const { configPath, profile } = getOCIRequestConfig(req);
    const { name, description, matchingRule } = req.body;
    
    if (!name || !matchingRule) {
      return res.status(400).json({ error: 'name and matchingRule are required' });
    }
    
    // Create a provider for the requested config/profile
    const requestProvider = createOCIProvider({ configPath, profile });
    
    // Get tenancy ID
    let tenancyId;
    try {
      tenancyId = requestProvider.getTenantId();
    } catch (e) {
      const config = readOCIConfig(configPath, profile);
      tenancyId = config ? config.tenancy : null;
    }
    
    if (!tenancyId) {
      return res.status(404).json({ error: 'Tenancy ID not found in config file' });
    }
    
    const { identityClient: idClient } = createOCIClients({ configPath, profile });
    
    // Check if dynamic group already exists
    const listDynamicGroupsRequest = {
      compartmentId: tenancyId
    };
    
    let existingGroup = null;
    try {
      const listResponse = await idClient.listDynamicGroups(listDynamicGroupsRequest);
      existingGroup = listResponse.items.find(g => g.name === name);
    } catch (e) {
      // If listing fails, continue to create
    }
    
    if (existingGroup) {
      // Update existing dynamic group
      const updateDynamicGroupRequest = {
        dynamicGroupId: existingGroup.id,
        updateDynamicGroupDetails: {
          description: description || existingGroup.description,
          matchingRule: matchingRule
        }
      };
      
      await idClient.updateDynamicGroup(updateDynamicGroupRequest);
      
      res.json({
        success: true,
        message: 'Dynamic group updated successfully',
        dynamicGroupId: existingGroup.id
      });
    } else {
      // Create new dynamic group
      const createDynamicGroupRequest = {
        createDynamicGroupDetails: {
          compartmentId: tenancyId,
          name: name,
          description: description || '',
          matchingRule: matchingRule
        }
      };
      
      const response = await idClient.createDynamicGroup(createDynamicGroupRequest);
      
      res.json({
        success: true,
        message: 'Dynamic group created successfully',
        dynamicGroupId: response.dynamicGroup.id
      });
    }
  } catch (error) {
    console.error('Error creating/updating dynamic group:', error);
    res.status(500).json({ error: error.message });
  }
});

// Create or update policies
app.post('/api/oci/identity/policies', async (req, res) => {
  try {
    const { configPath, profile } = getOCIRequestConfig(req);
    const { compartmentId, policies } = req.body;
    
    if (!compartmentId || !policies || !Array.isArray(policies) || policies.length === 0) {
      return res.status(400).json({ error: 'compartmentId and policies array are required' });
    }
    
    const { identityClient: idClient } = createOCIClients({ configPath, profile });
    
    // Policy name is fixed as "ci-compose"
    const policyName = 'ci-compose';
    
    // Check if policy already exists
    const listPoliciesRequest = {
      compartmentId: compartmentId
    };
    
    let existingPolicy = null;
    try {
      const listResponse = await idClient.listPolicies(listPoliciesRequest);
      existingPolicy = listResponse.items.find(p => p.name === policyName);
    } catch (e) {
      // If listing fails, continue to create
    }
    
    const statements = policies.map(p => p.trim()).filter(p => p.length > 0);
    
    if (existingPolicy) {
      // Update existing policy
      const updatePolicyRequest = {
        policyId: existingPolicy.id,
        updatePolicyDetails: {
          statements: statements
        }
      };
      
      await idClient.updatePolicy(updatePolicyRequest);
      
      res.json({
        success: true,
        message: 'Policy updated successfully',
        policyId: existingPolicy.id,
        statementsCount: statements.length
      });
    } else {
      // Create new policy
      const createPolicyRequest = {
        createPolicyDetails: {
          compartmentId: compartmentId,
          name: policyName,
          description: 'Policies for CI Compose dynamic group',
          statements: statements
        }
      };
      
      const response = await idClient.createPolicy(createPolicyRequest);
      
      res.json({
        success: true,
        message: 'Policy created successfully',
        policyId: response.policy.id,
        statementsCount: statements.length
      });
    }
  } catch (error) {
    console.error('Error creating/updating policies:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/data', (req, res) => {
  res.json({
    message: 'Hello from the backend!',
    timestamp: new Date().toISOString(),
    data: ['Item 1', 'Item 2', 'Item 3']
  });
});

app.post('/api/data', (req, res) => {
  const { message } = req.body;
  res.json({
    success: true,
    message: `Received: ${message}`,
    timestamp: new Date().toISOString()
  });
});

// OCI API Routes

// Identity Service - List Availability Domains
app.get('/api/oci/availability-domains', async (req, res) => {
  try {
    const { identityClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    if (!compartmentId) {
      return res.status(400).json({ error: 'compartmentId is required' });
    }

    const listAvailabilityDomainsRequest = {
      compartmentId: compartmentId
    };

    const response = await identityClient.listAvailabilityDomains(listAvailabilityDomainsRequest);
    res.json({
      success: true,
      data: response.items
    });
  } catch (error) {
    console.error('Error listing availability domains:', error);
    res.status(500).json({ error: error.message });
  }
});

// Core Service - List Instances
app.get('/api/oci/instances', async (req, res) => {
  try {
    const { computeClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    if (!compartmentId) {
      return res.status(400).json({ error: 'compartmentId is required' });
    }

    const listInstancesRequest = {
      compartmentId: compartmentId
    };

    const response = await computeClient.listInstances(listInstancesRequest);
    res.json({
      success: true,
      data: response.items
    });
  } catch (error) {
    console.error('Error listing instances:', error);
    res.status(500).json({ error: error.message });
  }
});

// Object Storage - List Namespaces
app.get('/api/oci/object-storage/namespaces', async (req, res) => {
  try {
    const { objectStorageClient } = createOCIClients(getOCIRequestConfig(req));
    const getNamespaceRequest = {};
    const response = await objectStorageClient.getNamespace(getNamespaceRequest);
    res.json({
      success: true,
      namespace: response.value
    });
  } catch (error) {
    console.error('Error getting namespace:', error);
    res.status(500).json({ error: error.message });
  }
});

// Object Storage - List Buckets
app.get('/api/oci/object-storage/buckets', async (req, res) => {
  try {
    const { objectStorageClient } = createOCIClients(getOCIRequestConfig(req));
    const namespaceName = process.env.OCI_NAMESPACE || req.query.namespace;
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    
    if (!namespaceName || !compartmentId) {
      return res.status(400).json({ 
        error: 'namespace and compartmentId are required' 
      });
    }

    const listBucketsRequest = {
      namespaceName: namespaceName,
      compartmentId: compartmentId
    };

    const response = await objectStorageClient.listBuckets(listBucketsRequest);
    res.json({
      success: true,
      data: response.items
    });
  } catch (error) {
    console.error('Error listing buckets:', error);
    res.status(500).json({ error: error.message });
  }
});

// Object Storage - List Objects in a selected configuration's bucket
app.get('/api/oci/object-storage/objects', async (req, res) => {
  try {
    const { compartmentId } = getConfigurationScope(req);
    const { objectStorageClient } = createOCIClients(getOCIRequestConfig(req));
    const namespaceName = process.env.OCI_NAMESPACE || req.query.namespace;
    const bucketName = req.query.bucketName;
    if (!namespaceName || !bucketName) {
      return res.status(400).json({ error: 'namespace and bucketName are required' });
    }

    // Verify the bucket through the selected compartment's bucket list before
    // listing objects. This uses the same scoped lookup as sidecar validation
    // and avoids a getBucket response mismatch seen for valid buckets.
    const bucketsResponse = await objectStorageClient.listBuckets({
      namespaceName,
      compartmentId
    });
    const bucket = (bucketsResponse.items || []).find((item) => item.name === bucketName);
    if (!bucket) {
      return res.status(404).json({ error: `The bucket '${bucketName}' does not exist in the selected configuration compartment` });
    }

    const objects = [];
    const iterator = objectStorageClient.listObjectsRecordIterator({
      namespaceName,
      bucketName,
      fields: 'name,size,timeCreated,timeModified,storageTier'
    });
    for await (const object of iterator) {
      objects.push({
        name: object.name,
        size: object.size,
        timeCreated: object.timeCreated,
        timeModified: object.timeModified,
        storageTier: object.storageTier
      });
    }
    res.json({ success: true, data: objects });
  } catch (error) {
    console.error('Error listing Object Storage objects:', error);
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// Autonomous Database - List names and OCIDs for sidecar configuration
app.get('/api/oci/database/autonomous-databases', async (req, res) => {
  try {
    const { compartmentId } = getConfigurationScope(req);
    const { databaseClient } = createOCIClients(getOCIRequestConfig(req));
    const response = await databaseClient.listAutonomousDatabases({ compartmentId, lifecycleState: 'AVAILABLE' });
    res.json({
      success: true,
      data: (response.items || []).map(database => ({
        id: database.id,
        displayName: database.displayName,
        lifecycleState: database.lifecycleState
      }))
    });
  } catch (error) {
    console.error('Error listing Autonomous Databases:', error);
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// Vault - List names and OCIDs for sidecar configuration
app.get('/api/oci/key-management/vaults', async (req, res) => {
  try {
    const { compartmentId } = getConfigurationScope(req);
    const { kmsVaultClient } = createOCIClients(getOCIRequestConfig(req));
    const response = await kmsVaultClient.listVaults({ compartmentId, lifecycleState: 'ACTIVE' });
    res.json({
      success: true,
      data: (response.items || []).map(vault => ({
        id: vault.id,
        displayName: vault.displayName,
        lifecycleState: vault.lifecycleState
      }))
    });
  } catch (error) {
    console.error('Error listing Vaults:', error);
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// Vault - List active secret metadata for a selected vault in the configuration scope
app.get('/api/oci/key-management/secrets', async (req, res) => {
  try {
    const { compartmentId } = getConfigurationScope(req);
    const vaultId = String(req.query.vaultId || '').trim();
    if (!vaultId) {
      return res.status(400).json({ error: 'vaultId is required' });
    }

    const { vaultClient } = createOCIClients(getOCIRequestConfig(req));
    const secretMetadata = [];
    const iterator = vaultClient.listSecretsRecordIterator({
      compartmentId,
      vaultId,
      lifecycleState: 'ACTIVE',
      sortBy: 'NAME'
    });
    for await (const secret of iterator) {
      secretMetadata.push({
        id: secret.id,
        secretName: secret.secretName,
        vaultId: secret.vaultId,
        lifecycleState: secret.lifecycleState
      });
    }

    res.json({ success: true, data: secretMetadata });
  } catch (error) {
    console.error('Error listing Vault secrets:', error);
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// Container Instances - List Container Instances
app.get('/api/oci/container-instances', async (req, res) => {
  try {
    const { containerInstancesClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    if (!compartmentId) {
      return res.status(400).json({ error: 'compartmentId is required' });
    }

    const items = [];
    let page;
    do {
      const listContainerInstancesRequest = {
        compartmentId: compartmentId,
        limit: 100,
        page,
        sortBy: 'timeCreated',
        sortOrder: 'DESC'
      };

      const response = await containerInstancesClient.listContainerInstances(listContainerInstancesRequest);
      items.push(...(response.containerInstanceCollection?.items || []));
      page = response.opcNextPage;
    } while (page);

    const configuration = req.query.configId ? getConfigurationScope(req).configuration : null;
    if (configuration && configuration.config.compartmentId !== compartmentId) throw new Error('Replacement listing is outside the selected configuration');
    const operations = new Map();
    for (const job of configuration ? replacementJobs.list(configuration.id) : []) {
      operations.set(job.sourceId, job); operations.set(job.replacementId, job);
    }
    const gatewayStates = new Map();
    for (const gateway of configuration ? gatewayLifecycle.list(configuration.id) : []) {
      if (['retained', 'deleted'].includes(gateway.action) || !['running', 'failed'].includes(gateway.status)) continue;
      if (gatewayStates.get(gateway.instanceId)?.status !== 'failed') gatewayStates.set(gateway.instanceId, { status: gateway.status });
    }
    res.json({ success: true, data: items.map(instance => {
      const operation = operations.get(instance.id), gateway = gatewayStates.get(instance.id);
      return { ...instance,
        ...(operation && operation.status !== 'complete' ? { replacementOperation: operation } : {}),
        ...(gateway ? { gatewayOperation: gateway } : {}) };
    }) });
  } catch (error) {
    console.error('Error listing container instances:', error);
    res.status(500).json({ error: error.message });
  }
});

// Logging - List Log Groups
app.get('/api/oci/logging/log-groups', async (req, res) => {
  try {
    const { loggingManagementClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    if (!compartmentId) {
      return res.status(400).json({ error: 'compartmentId is required' });
    }

    const listLogGroupsRequest = {
      compartmentId: compartmentId
    };

    const response = await loggingManagementClient.listLogGroups(listLogGroupsRequest);
    res.json({
      success: true,
      data: response.items || []
    });
  } catch (error) {
    console.error('Error listing log groups:', error);
    res.status(500).json({ error: error.message });
  }
});

// Logging - List active logs in the selected configuration's default log group
app.get('/api/oci/logging/logs', async (req, res) => {
  try {
    const { configuration } = getConfigurationScope(req);
    const logGroupId = configuration.config?.logGroupId;
    if (!logGroupId) {
      return res.status(400).json({ error: 'Selected configuration has no logGroupId' });
    }
    if (req.query.logGroupId && req.query.logGroupId !== logGroupId) {
      return res.status(403).json({ error: 'logGroupId must match the selected configuration' });
    }

    const { loggingManagementClient } = createOCIClients(getOCIRequestConfig(req));
    const logs = [];
    let page;
    do {
      const response = await loggingManagementClient.listLogs({
        logGroupId,
        lifecycleState: 'ACTIVE',
        limit: 100,
        page
      });
      logs.push(...(response.items || []));
      page = response.opcNextPage;
    } while (page);

    res.json({
      success: true,
      data: logs.map(log => ({
        id: log.id,
        displayName: log.displayName,
        logGroupId: log.logGroupId,
        lifecycleState: log.lifecycleState,
        logType: log.logType
      }))
    });
  } catch (error) {
    console.error('Error listing logs:', error);
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

// Sidecar validation functions
async function validateBucketExists(bucketName, compartmentId, namespaceName, tenancyId, clients) {
  try {
    // First try in the specified compartment
    let listBucketsRequest = {
      namespaceName: namespaceName,
      compartmentId: compartmentId
    };
    let response = await clients.objectStorageClient.listBuckets(listBucketsRequest);
    let bucket = response.items.find(b => b.name === bucketName);
    
    // If not found and tenancyId is available, search in all accessible compartments
    if (!bucket && tenancyId) {
      listBucketsRequest = {
        namespaceName: namespaceName,
        compartmentId: tenancyId,
        compartmentIdInSubtree: true
      };
      response = await clients.objectStorageClient.listBuckets(listBucketsRequest);
      bucket = response.items.find(b => b.name === bucketName);
    }
    
    if (!bucket) {
      throw new Error(`Bucket '${bucketName}' not found in compartment ${compartmentId} or accessible compartments`);
    }
    return true;
  } catch (error) {
    throw new Error(`Failed to validate bucket '${bucketName}': ${error.message}`);
  }
}

async function validateLogExists(logOcid, logGroupId, clients) {
  try {
    // Validate log OCID format - log OCIDs start with "ocid1.log."
    if (!logOcid || typeof logOcid !== 'string') {
      throw new Error(`Invalid log OCID: must be a string`);
    }
    
    if (!logOcid.startsWith('ocid1.log.')) {
      throw new Error(`Invalid log OCID format: '${logOcid}' (must start with 'ocid1.log.')`);
    }
    
    // If logGroupId is provided, attempt to fetch the log to verify it exists
    if (logGroupId) {
      try {
        const getLogRequest = {
          logGroupId: logGroupId,
          logId: logOcid
        };
        await clients.loggingManagementClient.getLog(getLogRequest);
        return true;
      } catch (error) {
        if (error.statusCode === 404) {
          throw new Error(`Log with OCID '${logOcid}' not found in log group '${logGroupId}'`);
        }
        throw new Error(`Failed to validate log '${logOcid}': ${error.message}`);
      }
    }
    
    // If no logGroupId, just validate the OCID format
    // The actual log will be validated when used with the logGroupId from config
    return true;
  } catch (error) {
    throw new Error(`Failed to validate log OCID '${logOcid}': ${error.message}`);
  }
}

async function validateVaultExists(vaultOcid) {
  try {
    // Validate vault OCID format - vault OCIDs start with "ocid1.vault."
    // Note: VaultsClient doesn't have getVault() method, so we validate format only
    // The actual vault will be validated when the secret is used
    if (!vaultOcid || typeof vaultOcid !== 'string') {
      throw new Error(`Invalid vault OCID: must be a string`);
    }
    
    if (!vaultOcid.startsWith('ocid1.vault.')) {
      throw new Error(`Invalid vault OCID format: '${vaultOcid}' (must start with 'ocid1.vault.')`);
    }
    
    // OCID format is valid - we can't verify existence without additional API calls,
    // but the format check is sufficient for sidecar validation
    // The actual vault will be validated when the secret is accessed
    return true;
  } catch (error) {
    throw new Error(`Failed to validate vault OCID '${vaultOcid}': ${error.message}`);
  }
}

async function getVaultOcidFromSecret(secretOcid, clients) {
  try {
    // Use VaultsClient.getSecret() to get secret metadata including vaultId
    // VaultsClient manages secrets and vaults, SecretsClient only retrieves secret content via getSecretBundle()
    const getSecretRequest = {
      secretId: secretOcid
    };
    const secretResponse = await clients.vaultClient.getSecret(getSecretRequest);
    const vaultId = secretResponse.secret.vaultId;
    if (!vaultId) {
      throw new Error(`Secret '${secretOcid}' does not have a vaultId`);
    }
    return vaultId;
  } catch (error) {
    if (error.statusCode === 404) {
      throw new Error(`Secret with OCID '${secretOcid}' not found`);
    }
    throw new Error(`Failed to get vault OCID from secret '${secretOcid}': ${error.message}`);
  }
}

async function validateSidecarConfigs(containers, compartmentId, tenancyId, logGroupId, clients) {
  const errors = [];
  const warnings = [];
  
  // Get namespace for bucket validation
  let namespaceName;
  try {
    const getNamespaceRequest = {};
    const namespaceResponse = await clients.objectStorageClient.getNamespace(getNamespaceRequest);
    namespaceName = namespaceResponse.value;
  } catch (error) {
    warnings.push(`Could not get namespace for bucket validation: ${error.message}`);
  }
  
  for (const container of containers) {
    if (!container.environmentVariables || typeof container.environmentVariables !== 'object') {
      continue;
    }
    
    const envVars = container.environmentVariables;
    const containerName = container.displayName || 'Unknown';
    
    // Check for OsReader sidecar (os_bucket)
    if (envVars.os_bucket) {
      const bucketName = envVars.os_bucket;
      // Check if bucket name is a placeholder - must be replaced with actual value
      if (bucketName && (bucketName.includes('***') || bucketName.includes('put here'))) {
        errors.push(`Container '${containerName}': os_bucket contains placeholder value. Please replace with actual bucket name.`);
      } else if (bucketName) {
        // Validate bucket exists only if not a placeholder
        if (!namespaceName) {
          errors.push(`Container '${containerName}': Cannot validate bucket '${bucketName}' - namespace not available`);
        } else {
          try {
            await validateBucketExists(bucketName, compartmentId, namespaceName, tenancyId, clients);
          } catch (error) {
            errors.push(`Container '${containerName}': ${error.message}`);
          }
        }
      }
    }
    
    // Check for LogWriter sidecar (log_ocid)
    // Note: The log group ID comes from the application configuration, but the log_ocid
    // (specific log OCID) comes from the sidecar environment variables and should be validated.
    if (envVars.log_ocid) {
      const logOcid = envVars.log_ocid;
      // Check if log OCID is a placeholder - must be replaced with actual value
      if (logOcid && (logOcid.includes('***') || logOcid.includes('put here'))) {
        errors.push(`Container '${containerName}': log_ocid contains placeholder value. Please replace with actual log OCID.`);
      } else if (logOcid) {
        // Validate log exists only if not a placeholder
        try {
          await validateLogExists(logOcid, logGroupId, clients);
        } catch (error) {
          errors.push(`Container '${containerName}': ${error.message}`);
        }
      }
    }
    
    // Check for VaultReader sidecar (secret_ocid -> vault)
    if (envVars.secret_ocid) {
      const secretOcid = envVars.secret_ocid;
      // Check if secret OCID is a placeholder - must be replaced with actual value
      if (secretOcid && (secretOcid.includes('***') || secretOcid.includes('put here'))) {
        errors.push(`Container '${containerName}': secret_ocid contains placeholder value. Please replace with actual secret OCID.`);
      } else if (secretOcid) {
        // Validate secret and vault exist only if not a placeholder
        try {
          const vaultOcid = await getVaultOcidFromSecret(secretOcid, clients);
          await validateVaultExists(vaultOcid);
        } catch (error) {
          errors.push(`Container '${containerName}': ${error.message}`);
        }
      }
    }
  }
  
  return { errors, warnings };
}

// Container Instances - Validate Sidecar Configs (before create/update)
app.post('/api/oci/container-instances/validate', async (req, res) => {
  try {
    const requestConfig = getOCIRequestConfig(req);
    const clients = createOCIClients(requestConfig);
    const {
      containers,
      compartmentId,
      tenancyId,
      logGroupId
    } = req.body;

    if (!containers || containers.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'At least one container is required'
      });
    }

    if (!compartmentId) {
      return res.status(400).json({
        success: false,
        error: 'compartmentId is required'
      });
    }

    // Get tenancyId from config if not provided
    let tenancyIdToUse = tenancyId;
    if (!tenancyIdToUse) {
      const ociConfig = readOCIConfig(requestConfig.configPath, requestConfig.profile);
      tenancyIdToUse = ociConfig?.tenancy;
    }

    const validationResult = await validateSidecarConfigs(containers, compartmentId, tenancyIdToUse, logGroupId, clients);
    
    res.json({
      success: validationResult.errors.length === 0,
      errors: validationResult.errors,
      warnings: validationResult.warnings
    });
  } catch (error) {
    console.error('Error validating sidecar configs:', error);
    res.status(500).json({
      success: false,
      error: `Validation error: ${error.message}`,
      errors: [error.message],
      warnings: []
    });
  }
});

function createGatewayClient(config) {
  const sdk = require('oci-apigateway');
  const auth = { authenticationDetailsProvider: createOCIProviderWithRegion(config) };
  const gateway = new sdk.GatewayClient(auth), deployment = new sdk.DeploymentClient(auth);
  return Object.fromEntries([...['listGateways','createGateway','getGateway','updateGateway'].map(name => [name, gateway[name].bind(gateway)]),
    ...['listDeployments','createDeployment','getDeployment','updateDeployment'].map(name => [name, deployment[name].bind(deployment)])]);
}
const { DeploymentGateways, validateTemplate: validateGatewayTemplate } = require('./server/api-gateway/lifecycle');
const gatewayLifecycle = new DeploymentGateways({ getConfiguration: id => configStore.get(id), createContext: configuration => {
  const config = configuration.config;
  const auth = { configPath: config.ociConfigFile, profile: config.ociConfigProfile, region: config.region };
  const clients = createOCIClients(auth);
  return { gateway: createGatewayClient(auth), ci: clients.containerInstancesClient, network: clients.virtualNetworkClient,
    loadBalancerUrl: async settings => {
      const adapter = new OciAdapter(createOCIProviderWithRegion(auth), settings);
      const balancer = settings.loadBalancer.id ? await adapter.getBalancer(settings.loadBalancer.id) : await adapter.findBalancer();
      if (!balancer || balancer.lifecycleState !== 'ACTIVE') return false;
      if (balancer.compartmentId !== configuration.config.compartmentId || balancer.freeformTags?.ciComposeGroup !== settings.groupId) throw new Error('API Gateway load balancer ownership changed');
      const listener = Object.values(balancer.listeners || {}).find(l => l.defaultBackendSetName === settings.loadBalancer.backendSetName);
      const ip = balancer.ipAddresses?.find(a => a.ipAddress)?.ipAddress;
      if (!listener || !ip) return false;
      if (listener.protocol === 'UDP') throw new Error('API Gateway requires an HTTP-compatible load balancer listener');
      return `${listener.protocol === 'HTTPS' ? 'https' : 'http'}://${ip.includes(':') ? `[${ip}]` : ip}:${listener.port}`;
    } };
} });
async function finishGatewayResources(job) {
  if (job.kind === 'scaleDown') return;
  const configuration = configStore.get(job.configId);
  if (!configuration) throw new Error('Gateway configuration was removed during the operation');
  const existing = gatewayLifecycle.find(job.configId, job.sourceMasterId, job.plan.settings.groupId);
  if (!existing && (!job.apiGateway || ['delete','stop','restart','scaleDown'].includes(job.kind))) return;
  const instance = { id: job.replacementId || job.sourceMasterId, displayName: job.deploymentName,
    freeformTags: job.kind === 'detach' ? {} : { ciComposeGroup: job.plan.settings.groupId } };
  const action = job.kind === 'delete' ? 'delete' : job.kind === 'stop' ? 'stop' : job.kind === 'restart' ? 'restart' : 'apply';
  const record = gatewayLifecycle.enqueue({ configuration, instance, replacesInstanceId: job.sourceMasterId,
    settings: job.apiGateway, groupSettings: job.kind === 'detach' ? null : job.plan.settings, action });
  await gatewayLifecycle.wait(record);
}
function gatewayInstanceConfiguration(req, instance) {
  const linked = [...gatewayLifecycle.records.values()].find(r => r.instanceId === instance.id && !['deleted', 'retained'].includes(r.action));
  if (!linked && !req.query.configId) return null;
  const { configuration, compartmentId } = getConfigurationScope(req);
  if (instance.compartmentId !== compartmentId || linked && linked.configId !== configuration.id) throw new Error('Gateway deployment is outside the selected configuration');
  return configuration;
}
const { ReplacementJobs } = require('./server/replacement-jobs');
const replacementJobs = new ReplacementJobs({
  getConfiguration: id => configStore.get(id),
  createClient: configuration => createOCIClients({ configPath: configuration.config.ociConfigFile,
    profile: configuration.config.ociConfigProfile, region: configuration.config.region }).containerInstancesClient
});
app.get('/api/replacements', (req, res) => {
  try { res.json({ success: true, operations: replacementJobs.list(getConfigurationScope(req).configuration.id) }); }
  catch (error) { res.status(error.statusCode || 400).json({ success: false, error: error.message }); }
});
const rollingJobs = new RollingJobs({ afterDeployment: finishGatewayResources, createContext: async job => {
  const configuration = configStore.get(job.configId);
  if (!configuration || configuration.config.compartmentId !== job.plan.settings.compartmentId || configuration.config.region !== job.plan.settings.region) {
    throw new Error('The rolling update configuration was removed or its scope changed. Restore it before resuming.');
  }
  const provider = createOCIProviderWithRegion(job.requestConfig);
  const adapter = new OciAdapter(provider, job.plan.settings);
  return { adapter, client: adapter.ci };
} });
registerApiGatewayRoutes(app, { getScope: getConfigurationScope, createClients: createOCIClients,
  lifecycle: gatewayLifecycle,
  listSubnets: require('./server/utils/subnet-cli').listSubnets });
registerAutoscalingRoutes(app, { getScope: getConfigurationScope, getRequestConfig: getOCIRequestConfig, rollingJobs, gatewayLifecycle, runtimeCache: new RuntimeCache(),
  createProvider: createOCIProviderWithRegion, createClients: createOCIClients,
  saveDisabledConfiguration: async ({ configuration }) => {
    const projectResources = { ...configuration.projectResources };
    delete projectResources.autoscaling;
    const saved = configStore.update(configuration.id, { name: configuration.name, revision: configuration.revision,
      config: configuration.config, projectResources });
    if (!saved) throw new Error('Selected configuration no longer exists');
  } });

// Container Instances - Create Container Instance
app.post('/api/oci/container-instances', async (req, res) => {
  let createSummary;
  let redeployContext;
  let replacementSource;
  let gatewayConfiguration, gatewaySettings;

  try {
    const requestConfig = getOCIRequestConfig(req);
    if (req.body.replacesInstanceId && !req.query.configId) throw new Error('Standalone replacement requires selected configId');
    if (req.query.configId) {
      gatewayConfiguration = getConfigurationScope(req).configuration;
      if (gatewayConfiguration.projectResources?.removeApiGateway === true) gatewaySettings = null;
      if (gatewayConfiguration.config.compartmentId !== req.body.compartmentId) throw new Error('Deployment must match the selected configuration compartment');
      if (gatewayConfiguration.projectResources?.apiGateway || req.body.replacesInstanceId) {
        Object.assign(requestConfig, { region: gatewayConfiguration.config.region,
          configPath: gatewayConfiguration.config.ociConfigFile || requestConfig.configPath,
          profile: gatewayConfiguration.config.ociConfigProfile || requestConfig.profile });
      }
      if (req.body.replacesInstanceId || req.body.redeployMasterId) replacementJobs.assertIdle(gatewayConfiguration.id, req.body.replacesInstanceId || req.body.redeployMasterId);
      if (req.body.replacesInstanceId) {
        const { containerInstance: old } = await createOCIClients(requestConfig).containerInstancesClient.getContainerInstance({ containerInstanceId: req.body.replacesInstanceId });
        if (old.compartmentId !== req.body.compartmentId || old.displayName !== req.body.displayName || old.freeformTags?.ciComposeGroup) throw new Error('Invalid standalone replacement target');
        if (!require('./public/js/project-instances').matchesName(old, gatewayConfiguration.config.projectName)) throw new Error('Replacement is outside the selected configuration name');
        replacementSource = old;
        const pending = gatewayLifecycle.find(gatewayConfiguration.id, old.id);
        if (pending?.status === 'running') throw new Error('Wait for the existing API Gateway operation before replacing this deployment');
      }
    }
    if ((req.body.containers || []).some(autoscaling.isController) || req.body.freeformTags?.[autoscaling.GROUP_TAG]) {
      return res.status(400).json({ success: false, error: 'Autoscaling group metadata and controller containers are managed automatically; do not restore or clone them manually' });
    }
    if (req.body.redeployMasterId) {
      req.body.rollingUpdate = true;
      const { configuration, compartmentId } = getConfigurationScope(req);
      const region = configuration.config.region;
      if (compartmentId !== req.body.compartmentId || (requestConfig.region && requestConfig.region !== region)) {
        return res.status(403).json({ success: false, error: 'Master redeployment must use the selected configuration compartment and region' });
      }
      requestConfig.region = region;
      redeployContext = await loadMasterRedeploy(createOCIClients(requestConfig).containerInstancesClient, req.body.redeployMasterId, { compartmentId, region });
      replacementSource = redeployContext.master;
      redeployContext.stateMode = 'runtime';
      if (req.body.removeAutoscaling === true) {
        redeployContext.configuration = configuration;
        redeployContext.requestConfig = requestConfig;
      }
      if (req.body.removeAutoscaling === true && (configuration.projectResources?.autoscaling?.enabled || configuration.projectResources?.removeAutoscaling !== true)) {
        return res.status(409).json({ success: false, error: 'Remove the saved LB and Auto Scaling configuration before saving a standalone replacement' });
      }
      rollingJobs.assertIdle(String(req.query.configId), redeployContext.settings.groupId);
      if (req.body.rollingUpdate === true) {
        if (req.body.autoscalingBounds) {
          const saved = autoscaling.normalizeSettings(configuration.projectResources?.autoscaling, { compartmentId, region });
          const bounds = req.body.autoscalingBounds;
          if (!saved || ['minReplicas', 'maxReplicas', 'scaleOutEnabled'].some(key => bounds[key] !== saved[key]) || bounds.drainSeconds !== saved.rollingUpdate.drainSeconds) {
            return res.status(409).json({ success: false, error: 'Save and review the minimum, maximum and drain time in the LB and Auto Scaling configuration first' });
          }
          redeployContext.settings = { ...redeployContext.settings, minReplicas: saved.minReplicas, maxReplicas: saved.maxReplicas,
            scaleOutEnabled: saved.scaleOutEnabled, rollingUpdate: saved.rollingUpdate };
        }
        if (req.body.autoscalingPolicy) {
          const saved = autoscaling.normalizeSettings(configuration.projectResources?.autoscaling, { compartmentId, region });
          const policy = req.body.autoscalingPolicy;
          if (!saved || policy.cooldownSeconds !== saved.cooldownSeconds || !policy.signal ||
              Object.keys(policy.signal).length !== Object.keys(saved.signal).length ||
              Object.keys(saved.signal).some(key => policy.signal[key] !== saved.signal[key])) {
            return res.status(409).json({ success: false, error: 'Save and review the scaling signal, probe and cooldown settings in the LB and Auto Scaling configuration first' });
          }
          // Adopt only the reviewed scaling policy. Keep the existing LB, networking and readiness configuration.
          redeployContext.settings = { ...redeployContext.settings, signal: saved.signal, cooldownSeconds: saved.cooldownSeconds };
        }
      }
      req.body.autoscaling = req.body.removeAutoscaling === true ? undefined : redeployContext.settings;
    } else if (req.body.autoscaling?.enabled) {
      const { configuration, compartmentId } = getConfigurationScope(req);
      if (compartmentId !== req.body.compartmentId) return res.status(403).json({ success: false, error: 'Deployment compartment does not match the selected configuration' });
      if (req.body.autoscaling.loadBalancer?.id) return res.status(400).json({ success: false, error: 'The deployment manages its own load balancer; an external LB/NLB OCID is not supported' });
      const planned = autoscaling.normalizeSettings(req.body.autoscaling, { compartmentId, region: configuration.config.region, projectName: configuration.config.projectName || configuration.name });
      const saved = autoscaling.normalizeSettings(configuration.projectResources?.autoscaling, { compartmentId, region: configuration.config.region, projectName: configuration.config.projectName || configuration.name });
      if (JSON.stringify(planned) !== JSON.stringify(saved)) return res.status(409).json({ success: false, error: 'Save the reviewed autoscaling configuration before creating the master' });
      if (requestConfig.region && requestConfig.region !== planned.region) return res.status(400).json({ success: false, error: 'Autoscaling region must match the selected configuration' });
      requestConfig.region = planned.region;
      req.body.autoscaling = planned;
    }
    const clients = createOCIClients(requestConfig);
    const {
      identityClient,
      containerInstancesClient,
      virtualNetworkClient
    } = clients;
    
    const {
      displayName,
      compartmentId,
      shape,
      shapeConfig,
      subnetId,
      vnics,
      containers,
      volumes,
      containerRestartPolicy,
      ingressIps,
      freeformTags,
      logGroupId
    } = req.body;

    const requestedVnics = Array.isArray(vnics) ? vnics.filter(Boolean) : [];
    const requestedPrimaryVnic = requestedVnics.find((vnic) => String(vnic.purpose || '').toUpperCase() === 'PRIMARY') || requestedVnics[0];
    const primarySubnetId = subnetId || requestedPrimaryVnic?.subnetId;

    if (!displayName || !compartmentId || !shape || !primarySubnetId || !containers || containers.length === 0) {
      return res.status(400).json({ 
        success: false,
        error: 'Missing required fields: displayName, compartmentId, shape, subnetId, and at least one container are required' 
      });
    }

    const principalValues = await Promise.all(containers.map(async container => {
      const { isResourcePrincipalDisabled: disabled, displayName } = container;
      if (disabled !== undefined && typeof disabled !== 'boolean') {
        throw Object.assign(new Error(`isResourcePrincipalDisabled must be a boolean for container ${displayName}`), { statusCode: 400 });
      }
      if (disabled !== undefined || !replacementSource) return disabled;
      const source = replacementSource.containers?.find(item => item.displayName === displayName);
      const id = source?.containerId || source?.id;
      if (!id) {
        resourcePrincipals.assertReadable(replacementSource.freeformTags, [{ displayName }]);
        return undefined;
      }
      const { container: live } = await containerInstancesClient.getContainer({ containerId: id });
      if (live.displayName !== displayName) throw Object.assign(new Error('Source container changed during replacement'), { statusCode: 409 });
      resourcePrincipals.assertReadable(replacementSource.freeformTags, [live]);
      return live.isResourcePrincipalDisabled === true || Object.hasOwn(replacementSource.freeformTags || {}, resourcePrincipals.tag)
        ? live.isResourcePrincipalDisabled : undefined;
    }));

    // Get availability domain - required for container instances
    // Extract tenancy ID from config file
    const ociConfig = readOCIConfig(requestConfig.configPath, requestConfig.profile);
    const tenancyId = ociConfig?.tenancy || req.body.tenancyId;
    
    // Validate sidecar configurations (bucket, log, vault)
    try {
      const validationResult = await validateSidecarConfigs(containers, compartmentId, tenancyId, logGroupId, clients);
      if (validationResult.errors.length > 0) {
        return res.status(400).json({
          success: false,
          error: 'Sidecar configuration validation failed',
          details: validationResult.errors,
          warnings: validationResult.warnings
        });
      }
    } catch (validationError) {
      return res.status(500).json({
        success: false,
        error: `Sidecar validation error: ${validationError.message}`
      });
    }
    
    if (!tenancyId) {
      return res.status(400).json({
        success: false,
        error: 'Tenancy ID is required to get availability domain. Please ensure OCI config file is properly configured.'
      });
    }
    
    const listAvailabilityDomainsRequest = {
      compartmentId: tenancyId
    };
    const adResponse = await identityClient.listAvailabilityDomains(listAvailabilityDomainsRequest);
    if (!adResponse.items || adResponse.items.length === 0) {
      throw new Error('No availability domains found for tenancy');
    }
    // Use the first availability domain
    const availabilityDomain = adResponse.items[0].name;

    // Build containers array - ensure all fields are properly formatted
    const containerDetails = containers.map((container, idx) => {
      // Container resourceConfig uses vcpusLimit and memoryLimitInGBs (not vcpus and memoryInGBs)
      // Ensure values are valid numbers (not NaN, Infinity, etc.)
      let memoryLimitInGBs = parseFloat(container.resourceConfig?.memoryInGBs || container.resourceConfig?.memoryLimitInGBs) || 1;
      let vcpusLimit = parseFloat(container.resourceConfig?.vcpus || container.resourceConfig?.vcpusLimit) || 1;
      
      // Validate and ensure minimum values
      if (!isFinite(memoryLimitInGBs) || memoryLimitInGBs <= 0) memoryLimitInGBs = 1;
      if (!isFinite(vcpusLimit) || vcpusLimit <= 0) vcpusLimit = 1;
      
      const containerDetail = {
        displayName: container.displayName,
        imageUrl: container.imageUrl,
        isResourcePrincipalDisabled: principalValues[idx] === true,
        resourceConfig: {
          memoryLimitInGBs: memoryLimitInGBs,
          vcpusLimit: vcpusLimit
        }
      };

      // Only include environmentVariables if they exist and have values
      if (container.environmentVariables && typeof container.environmentVariables === 'object' && Object.keys(container.environmentVariables).length > 0) {
        containerDetail.environmentVariables = container.environmentVariables;
      }

      // Only include optional fields if they have values and are arrays
      if (container.arguments && Array.isArray(container.arguments) && container.arguments.length > 0) {
        containerDetail.arguments = container.arguments;
      }
      if (container.command && Array.isArray(container.command) && container.command.length > 0) {
        containerDetail.command = container.command;
      }
      if (container.volumeMounts && Array.isArray(container.volumeMounts) && container.volumeMounts.length > 0) {
        containerDetail.volumeMounts = container.volumeMounts;
      }
      
      // Add freeformTags to container if provided (e.g., port information)
      if (container.freeformTags && typeof container.freeformTags === 'object' && Object.keys(container.freeformTags).length > 0) {
        containerDetail.freeformTags = ContainerPortTags.normalize(container.freeformTags, containers);
      }

      return containerDetail;
    });

    // Use shapeConfig from request, or calculate from containers if not provided
    let shapeConfigToUse;
    if (shapeConfig && shapeConfig.memoryInGBs && shapeConfig.ocpus) {
      // Use provided shapeConfig
      shapeConfigToUse = {
        memoryInGBs: parseFloat(shapeConfig.memoryInGBs),
        ocpus: parseFloat(shapeConfig.ocpus)
      };
    } else {
      // Fallback: Calculate total resources needed from all containers
      let totalMemoryInGBs = 0;
      let totalVcpus = 0;
      containerDetails.forEach(container => {
        if (container.resourceConfig) {
          totalMemoryInGBs += container.resourceConfig.memoryLimitInGBs || 0;
          totalVcpus += container.resourceConfig.vcpusLimit || 0;
        }
      });
      
      // Ensure minimum values
      totalVcpus = Math.max(Math.ceil(totalVcpus), 1);
      totalMemoryInGBs = Math.max(Math.ceil(totalMemoryInGBs), Math.max(totalVcpus, 1));
      
      shapeConfigToUse = {
        memoryInGBs: totalMemoryInGBs,
        ocpus: totalVcpus
      };
    }
    
    // Validate that values are finite numbers
    if (!isFinite(shapeConfigToUse.ocpus) || !isFinite(shapeConfigToUse.memoryInGBs)) {
      throw new Error('Invalid resource values: ocpus and memoryInGBs must be valid numbers');
    }

    // Check if subnet is private (prohibits public IP assignment)
    let isPublicIpAssigned = true; // Default to true for public subnets
    try {
      const getSubnetRequest = {
        subnetId: primarySubnetId
      };
      const subnetResponse = await virtualNetworkClient.getSubnet(getSubnetRequest);
      const subnet = subnetResponse.subnet;
      
      // If prohibitPublicIpOnVnic is true, the subnet is private and we cannot assign a public IP
      if (subnet.prohibitPublicIpOnVnic === true) {
        isPublicIpAssigned = false;
      } else {
      }
    } catch (subnetError) {
      // Default to true if we can't check (backward compatibility)
      isPublicIpAssigned = true;
    }

    const hasExplicitPrimaryVnic = requestedVnics.some((vnic) => String(vnic.purpose || '').toUpperCase() === 'PRIMARY');
    const normalizedVnics = requestedVnics.length > 0
      ? requestedVnics.map((vnic, index) => {
          if (!vnic.subnetId) {
            throw new Error(`Invalid VNIC ${index + 1}: subnetId is required`);
          }

          const purpose = String(vnic.purpose || (index === 0 && !hasExplicitPrimaryVnic ? 'PRIMARY' : 'SECONDARY')).toUpperCase();
          if (!['PRIMARY', 'SECONDARY'].includes(purpose)) {
            throw new Error(`Invalid VNIC ${index + 1}: purpose must be PRIMARY or SECONDARY`);
          }

          const normalizedVnic = {
            subnetId: vnic.subnetId,
            isPublicIpAssigned: purpose === 'PRIMARY' ? isPublicIpAssigned : false
          };

          if (purpose) {
            normalizedVnic.purpose = purpose;
          }
          if (vnic.displayName) {
            normalizedVnic.displayName = vnic.displayName;
          }
          if (vnic.hostnameLabel) {
            normalizedVnic.hostnameLabel = vnic.hostnameLabel;
          }
          if (typeof vnic.skipSourceDestCheck === 'boolean') {
            normalizedVnic.skipSourceDestCheck = vnic.skipSourceDestCheck;
          }
          if (Array.isArray(vnic.nsgIds) && vnic.nsgIds.length > 0) {
            normalizedVnic.nsgIds = vnic.nsgIds;
          }
          if (vnic.privateIp) {
            normalizedVnic.privateIp = vnic.privateIp;
          }
          if (vnic.freeformTags && typeof vnic.freeformTags === 'object') {
            normalizedVnic.freeformTags = vnic.freeformTags;
          }
          if (vnic.definedTags && typeof vnic.definedTags === 'object') {
            normalizedVnic.definedTags = vnic.definedTags;
          }

          return normalizedVnic;
        })
      : [{
          subnetId: primarySubnetId,
          isPublicIpAssigned: isPublicIpAssigned
        }];

    // Build container instance configuration. FSS volumes use a raw REST fallback below
    // because the bundled SDK version predates OCI_FSS_FILE_SYSTEM volume models.
    let containerInstanceDetails = {
      displayName: displayName,
      compartmentId: compartmentId,
      availabilityDomain: availabilityDomain,
      shape: shape,
      shapeConfig: {
        ocpus: shapeConfigToUse.ocpus,
        memoryInGBs: shapeConfigToUse.memoryInGBs
      },
      containers: containerDetails,
      vnics: normalizedVnics,
      containerRestartPolicy: containerRestartPolicy || 'NEVER'
    };
    
    // Add freeformTags to container instance if provided
    const normalizedTags = freeformTags && typeof freeformTags === 'object' ? ContainerPortTags.normalize(freeformTags, containers) : undefined;
    const deploymentTags = resourcePrincipals.withTag(normalizedTags, containerDetails,
      principalValues.some(value => value !== undefined));
    if (Object.keys(deploymentTags).length > 0) containerInstanceDetails.freeformTags = deploymentTags;
    if (Object.hasOwn(deploymentTags, resourcePrincipals.tag)) for (const container of containerDetails) {
      container.freeformTags = { ...container.freeformTags, [resourcePrincipals.tag]: deploymentTags[resourcePrincipals.tag] };
      resourcePrincipals.validateTags({ ...deploymentTags, ...container.freeformTags });
    }

    // Add volumes if provided
    if (volumes && volumes.length > 0) {
      containerInstanceDetails.volumes = volumes.map((volume, index) => {
        const volumeName = volume.name || `volume-${index}`;
        if (volume.volumeType === 'OCI_FSS_FILE_SYSTEM') {
          if (!volume.mountTarget || !volume.mountTarget.id || !volume.export || !volume.export.id) {
            throw new Error(`Invalid FSS volume "${volumeName}": mountTarget.id and export.id are required`);
          }

          const fssVolume = {
            name: volumeName,
            volumeType: 'OCI_FSS_FILE_SYSTEM',
            mountTarget: volume.mountTarget,
            export: volume.export
          };

          if (volume.security) {
            fssVolume.security = volume.security;
          }
          if (volume.mountCommand) {
            fssVolume.mountCommand = volume.mountCommand;
          }
          if (volume.subnetId) {
            fssVolume.subnetId = volume.subnetId;
          }

          return fssVolume;
        }

        return {
          name: volumeName,
          volumeType: volume.volumeType || 'EMPTYDIR',
          backingStore: volume.backingStore || 'EPHEMERAL_STORAGE'
        };
      });
      
      // Validate volumeMounts - ensure volumeName references exist in volumes array
      // Frontend should already set volumeMounts correctly, but we validate here
      const volumeNames = volumes.map((v, idx) => v.name || `volume-${idx}`);
      containerDetails.forEach((container) => {
        if (container.volumeMounts && container.volumeMounts.length > 0) {
          // Just ensure volumeMounts structure is correct - volumeName should match a volume in the volumes array
          container.volumeMounts = container.volumeMounts.map((mount) => {
            // Validate that mountPath and volumeName are present
            if (!mount.mountPath || !mount.volumeName) {
              throw new Error(`Invalid volumeMount: mountPath and volumeName are required`);
            }
            // Check if volumeName exists in volumes (optional validation)
            if (!volumeNames.includes(mount.volumeName)) {
            }
            const normalizedMount = {
              mountPath: mount.mountPath,
              volumeName: mount.volumeName
            };
            if (mount.subPath) {
              normalizedMount.subPath = mount.subPath;
            }
            if (typeof mount.isReadOnly === 'boolean') {
              normalizedMount.isReadOnly = mount.isReadOnly;
            }
            return normalizedMount;
          });
        }
      });
    }

    // Note: ingressIps are assigned by OCI after creation, not during creation
    // Ports should be specified in the container configuration if needed
    // We skip ingressIps in the creation request

    if (gatewayConfiguration?.projectResources?.apiGateway) {
      if (!require('./public/js/project-instances').matchesName(containerInstanceDetails, gatewayConfiguration.config.projectName)) throw new Error('API Gateway deployment must match the selected configuration name');
      const replacesInstanceId = req.body.replacesInstanceId || req.body.redeployMasterId;
      const previousGateways = gatewayLifecycle.matching(gatewayConfiguration.id, replacesInstanceId || '', redeployContext?.settings.groupId);
      gatewaySettings = validateGatewayTemplate(gatewayConfiguration.projectResources.apiGateway, containerInstanceDetails, {
        replacesInstanceId, replacedInstanceIds: previousGateways.flatMap(r => r.replacedInstanceIds || []),
        loadBalancer: req.body.removeAutoscaling === true ? null : (req.body.autoscaling?.enabled ? req.body.autoscaling.loadBalancer : redeployContext?.settings.loadBalancer)
      });
      const available = await require('./server/utils/subnet-cli').listSubnets({ ...gatewayConfiguration.config, compartmentId });
      for (const template of [].concat(gatewaySettings)) {
        const subnet = available.find(s => s.id === template.subnetId);
        if (!subnet || template.endpointType === 'PUBLIC' && subnet.prohibitPublicIpOnVnic !== false) throw new Error('Select an available API Gateway subnet; public gateways require a public subnet');
      }
    }
    let redeployPlan;
    if (redeployContext && req.body.removeAutoscaling === true) {
      const { operationPlan } = require('./server/autoscaling/group-operations');
      const latest = getConfigurationScope(req).configuration;
      if (latest.revision !== redeployContext.configuration.revision || latest.projectResources?.autoscaling?.enabled || latest.projectResources?.removeAutoscaling !== true) {
        return res.status(409).json({ success: false, error: 'Configuration changed during review. Review the removal intent again before saving.' });
      }
      if (!containerInstanceDetails.containers.some(c => Number(ContainerPortTags.port(containerInstanceDetails.freeformTags, c.displayName)) === redeployContext.settings.loadBalancer.backendPort)) {
        return res.status(400).json({ success: false, error: 'Keep the existing backend port while removing auto-scaling so replacement readiness can be verified. Change the port afterward on the standalone deployment.' });
      }
      redeployContext.adapter = new OciAdapter(createOCIProviderWithRegion(requestConfig), redeployContext.settings);
      const summary = await operationPlan(redeployContext, 'delete');
      const job = rollingJobs.startOperation(redeployContext, 'detach', summary, containerInstanceDetails);
      return res.status(202).json({ success: true, job });
    } else if (redeployContext) {
      redeployPlan = prepareMasterRedeploy(redeployContext, containerInstanceDetails);
      containerInstanceDetails = redeployPlan.details;
    } else if (req.body.autoscaling?.enabled) {
      containerInstanceDetails = autoscaling.prepareMaster(containerInstanceDetails, req.body.autoscaling, { region: req.body.autoscaling.region, stateMode: 'runtime' });
    }

    const createContainerInstanceRequest = {
      createContainerInstanceDetails: containerInstanceDetails
    };

    const gatewayBusy = gatewayConfiguration && gatewayLifecycle.find(gatewayConfiguration.id, req.body.replacesInstanceId || req.body.redeployMasterId || '', containerInstanceDetails.freeformTags?.ciComposeGroup);
    if (gatewayBusy?.status === 'running') throw new Error('Wait for the pending API Gateway deployment before editing this CI');
    createSummary = summarizeCreateContainerInstanceDetails(containerInstanceDetails);

    if (redeployPlan && req.body.rollingUpdate === true) {
      const job = rollingJobs.start(redeployPlan, { configId: String(req.query.configId), requestConfig, apiGateway: gatewaySettings });
      return res.status(202).json({ success: true, job });
    }

    const response = hasOciFssVolumes(containerInstanceDetails.volumes)
        ? await createContainerInstanceRaw(requestConfig, containerInstancesClient, containerInstanceDetails)
        : await containerInstancesClient.createContainerInstance(createContainerInstanceRequest);

    let gatewayOperation;
    if (gatewayConfiguration) {
      const record = gatewayLifecycle.enqueue({ configuration: gatewayConfiguration, instance: response.containerInstance,
        settings: gatewaySettings, replacesInstanceId: req.body.replacesInstanceId || req.body.redeployMasterId,
        groupSettings: response.containerInstance.freeformTags?.ciComposeGroup ? { ...req.body.autoscaling, groupId: response.containerInstance.freeformTags.ciComposeGroup } : null });
      if (record) gatewayOperation = { id: record.id, ...(record.ids ? { ids: record.ids } : {}), status: record.status };
    }
    const replacementOperation = req.body.replacesInstanceId ? replacementJobs.start({
      configuration: gatewayConfiguration, sourceId: req.body.replacesInstanceId,
      replacement: response.containerInstance
    }) : null;
    res.status(replacementOperation ? 202 : 200).json({ success: true, data: response.containerInstance,
      ...(gatewayOperation ? { gatewayOperation } : {}), ...(replacementOperation ? { replacementOperation } : {}) });
  } catch (error) {
    console.error('Error creating container instance:', error);
    if (createSummary) {
      console.error('Failed container instance create payload summary:', JSON.stringify(createSummary, null, 2));
    }
    if (error.ociResponseBody) {
      console.error('OCI createContainerInstance response body:', JSON.stringify(error.ociResponseBody, null, 2));
    }

    const responseBody = {
      success: false,
      error: error.message
    };

    if (error.statusCode) responseBody.statusCode = error.statusCode;
    if (error.jobId) responseBody.jobId = error.jobId;
    if (error.opcRequestId) responseBody.opcRequestId = error.opcRequestId;
    if (error.ociCode) responseBody.ociCode = error.ociCode;
    if (error.ociMessage) responseBody.ociMessage = error.ociMessage;

    res.status(error.statusCode || 500).json(responseBody);
  }
});

// Container Instances - Get Container Instance Details
app.get('/api/oci/container-instances/:instanceId', async (req, res) => {
  try {
    const { containerInstancesClient } = createOCIClients(getOCIRequestConfig(req));
    const instanceId = req.params.instanceId;

    const getContainerInstanceRequest = {
      containerInstanceId: instanceId
    };

    const response = await containerInstancesClient.getContainerInstance(getContainerInstanceRequest);
    if (response.containerInstance.containers && response.containerInstance.containers.length > 0) {
    }
    res.json({
      success: true,
      data: response.containerInstance
    });
  } catch (error) {
    console.error('Error getting container instance details:', error);
    res.status(500).json({ error: error.message });
  }
});

// Container Instances - Delete Container Instance
app.delete('/api/oci/container-instances/:instanceId', async (req, res) => {
  try {
    const { containerInstancesClient } = createOCIClients(getOCIRequestConfig(req));
    const instanceId = req.params.instanceId;

    const existing = await containerInstancesClient.getContainerInstance({ containerInstanceId: instanceId });
    rollingJobs.assertIdle(null, existing.containerInstance.freeformTags?.[autoscaling.GROUP_TAG]);
    if (existing.containerInstance.freeformTags?.[autoscaling.GROUP_TAG]) {
      return res.status(409).json({ success: false, error: 'Managed group members cannot be deleted individually. Use Delete on the master to confirm deletion of the whole group.' });
    }

    const gatewayConfiguration = gatewayInstanceConfiguration(req, existing.containerInstance);
    if (gatewayConfiguration) await gatewayLifecycle.wait(gatewayLifecycle.enqueue({ configuration: gatewayConfiguration, instance: existing.containerInstance, action: 'delete' }));
    const deleteContainerInstanceRequest = {
      containerInstanceId: instanceId
    };

    const response = await containerInstancesClient.deleteContainerInstance(deleteContainerInstanceRequest);
    
    res.json({
      success: true,
      message: 'Container instance deletion initiated'
    });
  } catch (error) {
    console.error('Error deleting container instance:', error);
    res.status(500).json({ 
      success: false,
      error: error.message 
    });
  }
});

// Container Instances - Restart Container Instance
app.post('/api/oci/container-instances/:instanceId/restart', async (req, res) => {
  try {
    const { containerInstancesClient } = createOCIClients(getOCIRequestConfig(req));
    const instanceId = req.params.instanceId;
    const existing = await containerInstancesClient.getContainerInstance({ containerInstanceId: instanceId });
    rollingJobs.assertIdle(null, existing.containerInstance.freeformTags?.[autoscaling.GROUP_TAG]);

    if (existing.containerInstance.freeformTags?.[autoscaling.GROUP_TAG]) return res.status(409).json({ success: false, error: 'Managed group members cannot be stopped or restarted individually. Use Stop group or Restart group on the master.' });

    const gatewayConfiguration = gatewayInstanceConfiguration(req, existing.containerInstance);
    const pendingGateway = gatewayConfiguration && gatewayLifecycle.find(gatewayConfiguration.id, instanceId);
    if (pendingGateway?.status === 'running') await gatewayLifecycle.wait(pendingGateway);
    const restartContainerInstanceRequest = {
      containerInstanceId: instanceId
    };

    const response = await containerInstancesClient.restartContainerInstance(restartContainerInstanceRequest);
    if (gatewayConfiguration) gatewayLifecycle.enqueue({ configuration: gatewayConfiguration, instance: existing.containerInstance, action: 'restart' });
    
    res.json({
      success: true,
      message: 'Container instance restart initiated'
    });
  } catch (error) {
    console.error('Error restarting container instance:', error);
    res.status(500).json({ 
      success: false,
      error: error.message 
    });
  }
});

app.post('/api/oci/container-instances/:instanceId/stop', async (req, res) => {
  try {
    const { containerInstancesClient } = createOCIClients(getOCIRequestConfig(req));
    const instanceId = req.params.instanceId;
    const existing = await containerInstancesClient.getContainerInstance({ containerInstanceId: instanceId });
    rollingJobs.assertIdle(null, existing.containerInstance.freeformTags?.[autoscaling.GROUP_TAG]);

    if (existing.containerInstance.freeformTags?.[autoscaling.GROUP_TAG]) return res.status(409).json({ success: false, error: 'Managed group members cannot be stopped or restarted individually. Use Stop group or Restart group on the master.' });

    const gatewayConfiguration = gatewayInstanceConfiguration(req, existing.containerInstance);
    if (gatewayConfiguration) await gatewayLifecycle.wait(gatewayLifecycle.enqueue({ configuration: gatewayConfiguration, instance: existing.containerInstance, action: 'stop' }));
    const stopContainerInstanceRequest = {
      containerInstanceId: instanceId
    };

    const response = await containerInstancesClient.stopContainerInstance(stopContainerInstanceRequest);
    
    res.json({
      success: true,
      message: 'Container instance stop initiated'
    });
  } catch (error) {
    console.error('Error stopping container instance:', error);
    res.status(500).json({ 
      success: false,
      error: error.message 
    });
  }
});

// Container Instances - Get Container Details
app.get('/api/oci/containers/:containerId', async (req, res) => {
  try {
    const { containerInstancesClient } = createOCIClients(getOCIRequestConfig(req));
    const containerId = req.params.containerId;

    const getContainerRequest = {
      containerId: containerId
    };

    const response = await containerInstancesClient.getContainer(getContainerRequest);
    res.json({
      success: true,
      data: response.container
    });
  } catch (error) {
    console.error('Error getting container details:', error);
    res.status(500).json({ error: error.message });
  }
});

// Logging Service - Get Log Content by Log OCID
// Note: OCI Logging Management API doesn't have a direct method to retrieve log content
// We'll use the Unified Logging Search API via REST call
app.get('/api/oci/logging/logs/:logOcid', async (req, res) => {
  try {
    const { loggingManagementClient, logSearchClient } = createOCIClients(getOCIRequestConfig(req));
    const logOcid = req.params.logOcid;
    const tail = parseInt(req.query.tail) || 10; // Default to last 10 lines
    const logGroupIdFromQuery = req.query.logGroupId; // Optional: allow log group ID from query param
    
    // getLog requires logGroupId as a path parameter
    // Try to get log details if we have logGroupId from config
    // Otherwise, we'll skip getLog and search directly using the log OCID
    let log = null;
    let logGroupIdToUse = logGroupIdFromQuery;
    let compartmentId = null;
    
    if (logGroupIdToUse) {
      // We have logGroupId from config, so we can call getLog properly
      try {
        // getLog requires both logGroupId and logId as path parameters
        const getLogRequest = {
          logGroupId: logGroupIdToUse,
          logId: logOcid
        };
        const logResponse = await loggingManagementClient.getLog(getLogRequest);
        log = logResponse.log;
        if (log) {
          compartmentId = log.compartmentId;
          // Use logGroupId from log object if available (more reliable)
          if (log.logGroupId) {
            logGroupIdToUse = log.logGroupId;
          }
        }
      } catch (getLogError) {
        console.error('Error in getLog call:');
        console.error('Error message:', getLogError.message);
        console.error('Error code:', getLogError.code);
        console.error('Error stack:', getLogError.stack);
        // Continue without log object - we'll use searchLogs directly
      }
    }
    
    // If we don't have logGroupId yet, try to get it from the log object
    // (This would only work if getLog succeeded above)
    if (!logGroupIdToUse && log && log.logGroupId) {
      logGroupIdToUse = log.logGroupId;
    }
    
    // If we still don't have logGroupId, we can try searching without it
    // by using the log OCID directly in the search query
    if (!logGroupIdToUse) {
      // Try searching with just the log OCID - this might work if the search API
      // can resolve it, or we can search all logs and filter
      logGroupIdToUse = null; // Will search without log group ID
    }

    // Use LogSearchClient to retrieve log content
    // Initialize searchQuery early to avoid undefined errors
    let searchQuery = '';
    try {
      // Create search query for the specific log
      const timeStart = new Date(Date.now() - 24 * 60 * 60 * 1000); // Last 24 hours
      const timeEnd = new Date();
      
      // Compartment ID should already be set from log object if we got it
      // If not, we'll try searching without it
      
      // Build search query according to Oracle documentation:
      // Format: search "<compartment_OCID>/<log_group_OCID>/<log_OCID>" for specific log
      // Reference: https://docs.oracle.com/en-us/iaas/Content/Logging/Concepts/using_the_api_searchlogs.htm
      if (compartmentId && logGroupIdToUse && logOcid) {
        // Best case: Use the documented format for searching a specific log
        searchQuery = `search "${compartmentId}/${logGroupIdToUse}/${logOcid}" | sort by datetime desc`;
      } else if (compartmentId && logGroupIdToUse) {
        // Fallback: search log group and filter by log OCID
        searchQuery = `search "${compartmentId}/${logGroupIdToUse}" | sort by datetime desc`;
      } else if (logGroupIdToUse) {
        // Fallback: try with just log group ID
        searchQuery = `search "${logGroupIdToUse}" | sort by datetime desc`;
      } else if (compartmentId && logOcid) {
        // Try searching with compartment and log OCID (no log group)
        searchQuery = `search "${compartmentId}" | where oracle.logid = "${logOcid}" | sort by datetime desc`;
      } else if (logOcid) {
        // Last resort: try searching all logs and filter by log OCID
        searchQuery = `search * | where oracle.logid = "${logOcid}" | sort by datetime desc`;
      } else {
        throw new Error('Missing required information: need log OCID at minimum');
      }
      
      // SearchLogsDetails according to Oracle documentation
      // Reference: https://docs.oracle.com/en-us/iaas/Content/Logging/Concepts/using_the_api_searchlogs.htm
      const searchLogsDetails = {
        timeStart: timeStart,
        timeEnd: timeEnd,
        searchQuery: searchQuery,
        isReturnFieldInfo: false // Optional, as shown in docs
      };

      // SearchLogsRequest structure from documentation
      const searchLogsRequest = {
        searchLogsDetails: searchLogsDetails,
        limit: tail
        // page is optional, omitting it
      };
      
      const searchResponse = await logSearchClient.searchLogs(searchLogsRequest);
      
      // Extract log entries from response
      const logEntries = searchResponse.searchResponse?.results || [];
      let logContent = '';
      
      // If we searched for a specific log (with log OCID in query), all results should be from that log
      // Otherwise, filter entries to only include logs from the specific log OCID
      let entriesToProcess = logEntries;
      if (!searchQuery.includes(`/${logOcid}"`)) {
        // We searched the log group, so filter by log OCID
        entriesToProcess = logEntries.filter(entry => {
          const entryLogId = entry.data?.logContent?.oracle?.logid || 
                            entry.logContent?.oracle?.logid ||
                            entry.oracle?.logid;
          return entryLogId === logOcid;
        });
      }
      
      if (entriesToProcess.length > 0) {
        logContent = entriesToProcess.map(entry => {
          // Extract the actual log message/content
          const logData = entry.data?.logContent || entry.logContent || entry;
          
          // Try to get the message/data field (based on actual response structure)
          if (logData.data?.message) {
            return logData.data.message;
          } else if (logData.data?.data?.message) {
            return logData.data.data.message;
          } else if (logData.message) {
            return logData.message;
          } else if (typeof logData.data === 'string') {
            return logData.data;
          } else if (entry.data?.message) {
            return entry.data.message;
          } else if (entry.message) {
            return entry.message;
          } else if (entry.content) {
            return entry.content;
          } else {
            // Return formatted JSON for complex structures
            return JSON.stringify(logData, null, 2);
          }
        }).join('\n');
      } else {
        logContent = 'No log entries found for the specified time range.';
      }

      res.json({
        success: true,
        data: logContent || 'No log entries found'
      });
    } catch (searchError) {
      console.error('=== ERROR in searchLogs try block ===');
      console.error('Error name:', searchError.name);
      console.error('Error message:', searchError.message);
      console.error('Error code:', searchError.code);
      console.error('Error stack:', searchError.stack);
      console.error('Full error object:', JSON.stringify(searchError, Object.getOwnPropertyNames(searchError)));
      console.error('Context:');
      console.error('  - Log OCID:', logOcid);
      console.error('  - Log Group ID:', logGroupIdToUse);
      console.error('  - Compartment ID:', compartmentId);
      console.error('  - Search Query:', searchQuery);
      
      // Return error in the format the frontend expects
      res.status(500).json({
        success: false,
        error: searchError.message || 'Error retrieving log content',
        errorName: searchError.name,
        errorCode: searchError.code,
        details: {
          logOcid: logOcid,
          logGroupId: logGroupIdToUse,
          compartmentId: compartmentId,
          searchQuery: searchQuery
        }
      });
    }
  } catch (error) {
    console.error('=== ERROR in outer catch block (getLog or other) ===');
    console.error('Error name:', error.name);
    console.error('Error message:', error.message);
    console.error('Error code:', error.code);
    console.error('Error stack:', error.stack);
    console.error('Full error object:', JSON.stringify(error, Object.getOwnPropertyNames(error)));
    
    res.status(500).json({ 
      success: false,
      error: error.message || 'Unknown error',
      errorName: error.name,
      errorCode: error.code
    });
  }
});

// Logging Service - Test Search Logs by Log Group ID (for testing)
app.get('/api/oci/logging/test-search/:logGroupId', async (req, res) => {
  try {
    const { loggingManagementClient, logSearchClient } = createOCIClients(getOCIRequestConfig(req));
    const logGroupId = req.params.logGroupId;
    const tail = parseInt(req.query.tail) || 100; // Default to last 100 lines
    
    // Use LogSearchClient to retrieve log content
    try {
      // Create search query to get all logs from the log group
      const timeStart = new Date(Date.now() - 24 * 60 * 60 * 1000); // Last 24 hours
      const timeEnd = new Date();
      
      // First, get the log group to find the compartment ID
      const getLogGroupRequest = {
        logGroupId: logGroupId
      };
      
      let compartmentId = null;
      try {
        const logGroupResponse = await loggingManagementClient.getLogGroup(getLogGroupRequest);
        compartmentId = logGroupResponse.logGroup?.compartmentId;
      } catch (err) {
      }
      
      // Build search query - OCI GSL syntax
      // Format: search "<compartment_OCID>/<log_group_OCID>" for all logs in a log group
      // Or: search "<compartment_OCID>/<log_group_OCID>/<log_OCID>" for specific log
      // Use double quotes, not single quotes
      let searchQuery;
      if (compartmentId) {
        // Search all logs in the log group: search "<compartment>/<loggroup>"
        searchQuery = `search "${compartmentId}/${logGroupId}" | sort by datetime desc`;
      } else {
        // Fallback: try with just log group (may not work)
        searchQuery = `search "${logGroupId}" | sort by datetime desc`;
      }
      
      // SearchLogsDetails is a plain object
      const searchLogsDetails = {
        timeStart: timeStart,
        timeEnd: timeEnd,
        searchQuery: searchQuery
      };

      const searchLogsRequest = {
        searchLogsDetails: searchLogsDetails,
        limit: tail,
        page: undefined
      };

      const searchResponse = await logSearchClient.searchLogs(searchLogsRequest);
      
      // Extract log entries from response
      const logEntries = searchResponse.searchResponse?.results || [];
      let logContent = '';
      
      if (logEntries.length > 0) {
        logContent = logEntries.map((entry, index) => {
          return `Entry ${index + 1}:\n${JSON.stringify(entry, null, 2)}`;
        }).join('\n\n');
      } else {
        logContent = 'No log entries found for the specified time range.';
      }

      res.json({
        success: true,
        logGroupId: logGroupId,
        entryCount: logEntries.length,
        data: logContent,
        rawResponse: searchResponse
      });
    } catch (searchError) {
      console.error('Error searching logs:', searchError);
      res.status(500).json({
        success: false,
        error: searchError.message,
        stack: searchError.stack,
        logGroupId: logGroupId
      });
    }
  } catch (error) {
    console.error('Error in test search:', error);
    res.status(500).json({ 
      success: false,
      error: error.message,
      stack: error.stack
    });
  }
});

// Networking Service - List VCNs
app.get('/api/oci/networking/vcns', async (req, res) => {
  try {
    const { virtualNetworkClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    if (!compartmentId) {
      return res.status(400).json({ error: 'compartmentId is required' });
    }

    const listVcnsRequest = {
      compartmentId: compartmentId
    };

    const response = await virtualNetworkClient.listVcns(listVcnsRequest);
    res.json({
      success: true,
      data: response.items
    });
  } catch (error) {
    console.error('Error listing VCNs:', error);
    res.status(500).json({ error: error.message });
  }
});

// Networking Service - List Subnets
app.get('/api/oci/networking/subnets', async (req, res) => {
  try {
    const { virtualNetworkClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    const vcnId = req.query.vcnId;
    const subnetId = req.query.subnetId;
    
    // If subnetId is provided, get specific subnet details
    if (subnetId) {
      const getSubnetRequest = {
        subnetId: subnetId
      };
      const response = await virtualNetworkClient.getSubnet(getSubnetRequest);
      return res.json({
        success: true,
        data: response.subnet
      });
    }
    
    if (!compartmentId) {
      return res.status(400).json({ error: 'compartmentId is required' });
    }

    const listSubnetsRequest = {
      compartmentId: compartmentId,
      vcnId: vcnId
    };

    const response = await virtualNetworkClient.listSubnets(listSubnetsRequest);
    res.json({
      success: true,
      data: response.items
    });
  } catch (error) {
    console.error('Error listing subnets:', error);
    res.status(500).json({ error: error.message });
  }
});

// File Storage Service - List Mount Targets
app.get('/api/oci/filestorage/mount-targets', async (req, res) => {
  try {
    const requestConfig = getOCIRequestConfig(req);
    const { identityClient, fileStorageClient } = createOCIClients(requestConfig);
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    const requestedAvailabilityDomain = req.query.availabilityDomain;

    if (!compartmentId) {
      return res.status(400).json({ success: false, error: 'compartmentId is required' });
    }

    let availabilityDomains = requestedAvailabilityDomain ? [{ name: requestedAvailabilityDomain }] : [];
    if (availabilityDomains.length === 0) {
      const ociConfig = readOCIConfig(requestConfig.configPath, requestConfig.profile);
      const tenancyId = ociConfig?.tenancy || req.query.tenancyId;
      if (!tenancyId) {
        return res.status(400).json({
          success: false,
          error: 'tenancyId is required to list availability domains for mount targets'
        });
      }

      const adResponse = await identityClient.listAvailabilityDomains({ compartmentId: tenancyId });
      availabilityDomains = adResponse.items || [];
    }

    const mountTargets = [];
    for (const availabilityDomain of availabilityDomains) {
      const iterator = fileStorageClient.listMountTargetsRecordIterator({
        compartmentId,
        availabilityDomain: availabilityDomain.name,
        lifecycleState: 'ACTIVE',
        sortBy: 'DISPLAYNAME',
        sortOrder: 'ASC'
      });

      for await (const mountTarget of iterator) {
        mountTargets.push({
          id: mountTarget.id,
          displayName: mountTarget.displayName,
          availabilityDomain: mountTarget.availabilityDomain || availabilityDomain.name,
          compartmentId: mountTarget.compartmentId,
          exportSetId: mountTarget.exportSetId,
          subnetId: mountTarget.subnetId,
          lifecycleState: mountTarget.lifecycleState,
          privateIpIds: mountTarget.privateIpIds || []
        });
      }
    }

    mountTargets.sort((a, b) => {
      const nameCompare = (a.displayName || '').localeCompare(b.displayName || '');
      return nameCompare !== 0 ? nameCompare : (a.availabilityDomain || '').localeCompare(b.availabilityDomain || '');
    });

    res.json({
      success: true,
      data: mountTargets
    });
  } catch (error) {
    console.error('Error listing FSS mount targets:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// File Storage Service - List Exports
app.get('/api/oci/filestorage/exports', async (req, res) => {
  try {
    const { fileStorageClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    const mountTargetId = req.query.mountTargetId;
    let exportSetId = req.query.exportSetId;

    if (!exportSetId && mountTargetId) {
      const mountTargetResponse = await fileStorageClient.getMountTarget({ mountTargetId });
      exportSetId = mountTargetResponse.mountTarget?.exportSetId;
    }

    if (!exportSetId && !compartmentId) {
      return res.status(400).json({
        success: false,
        error: 'exportSetId, mountTargetId or compartmentId is required'
      });
    }

    const listExportsRequest = {
      lifecycleState: 'ACTIVE',
      sortBy: 'PATH',
      sortOrder: 'ASC'
    };
    if (exportSetId) {
      listExportsRequest.exportSetId = exportSetId;
    } else {
      listExportsRequest.compartmentId = compartmentId;
    }

    const exports = [];
    const iterator = fileStorageClient.listExportsRecordIterator(listExportsRequest);
    for await (const fssExport of iterator) {
      let exportOptions = [];
      try {
        const exportResponse = await fileStorageClient.getExport({ exportId: fssExport.id });
        exportOptions = exportResponse.export?.exportOptions || [];
      } catch (exportOptionsError) {
        console.warn(`Could not load export options for ${fssExport.id}:`, exportOptionsError.message || exportOptionsError);
      }

      exports.push({
        id: fssExport.id,
        path: fssExport.path,
        exportSetId: fssExport.exportSetId,
        fileSystemId: fssExport.fileSystemId,
        lifecycleState: fssExport.lifecycleState,
        exportOptions,
        hasUnprivilegedSourcePort: exportOptions.some((option) => option.requirePrivilegedSourcePort === false)
      });
    }

    res.json({
      success: true,
      data: exports
    });
  } catch (error) {
    console.error('Error listing FSS exports:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Networking Service - List Security Lists
app.get('/api/oci/networking/security-lists', async (req, res) => {
  try {
    const { virtualNetworkClient } = createOCIClients(getOCIRequestConfig(req));
    const compartmentId = process.env.OCI_COMPARTMENT_ID || req.query.compartmentId;
    const vcnId = req.query.vcnId;
    
    if (!compartmentId) {
      return res.status(400).json({ error: 'compartmentId is required' });
    }

    const listSecurityListsRequest = {
      compartmentId: compartmentId,
      vcnId: vcnId
    };

    const response = await virtualNetworkClient.listSecurityLists(listSecurityListsRequest);
    res.json({
      success: true,
      data: response.items
    });
  } catch (error) {
    console.error('Error listing security lists:', error);
    res.status(500).json({ error: error.message });
  }
});

// Networking Service - Get VCN Details
app.get('/api/oci/networking/vcns/:vcnId', async (req, res) => {
  try {
    const { virtualNetworkClient } = createOCIClients(getOCIRequestConfig(req));
    const vcnId = req.params.vcnId;
    
    const getVcnRequest = {
      vcnId: vcnId
    };

    const response = await virtualNetworkClient.getVcn(getVcnRequest);
    res.json({
      success: true,
      data: response.vcn
    });
  } catch (error) {
    console.error('Error getting VCN:', error);
    res.status(500).json({ error: error.message });
  }
});

// Networking Service - Get VNIC Details
app.get('/api/oci/networking/vnics/:vnicId', async (req, res) => {
  try {
    const { virtualNetworkClient } = createOCIClients(getOCIRequestConfig(req));
    const vnicId = req.params.vnicId;
    
    const getVnicRequest = {
      vnicId: vnicId
    };

    const response = await virtualNetworkClient.getVnic(getVnicRequest);
    // Return the full response structure including vnic property
    res.json({
      success: true,
      vnic: response.vnic,
      data: response.vnic // Also include as data for backward compatibility
    });
  } catch (error) {
    console.error('Error getting VNIC:', error);
    res.status(500).json({ error: error.message });
  }
});

// Resource Manager - Create Stack
app.post('/api/oci/resource-manager/stacks', async (req, res) => {
  try {
    let requestConfig = getOCIRequestConfig(req);
    const {
      displayName,
      description,
      compartmentId,
      terraformConfig,
      terraformFileName = 'main.tf',
      configurationRevision
    } = req.body;

    if (!displayName || !compartmentId || !terraformConfig) {
      return res.status(400).json({
        success: false,
        error: 'displayName, compartmentId, and terraformConfig are required'
      });
    }

    if (!['main.tf', 'main.tf.json'].includes(terraformFileName)) {
      return res.status(400).json({ success: false, error: 'Unsupported Terraform configuration filename' });
    }
    if (terraformFileName === 'main.tf.json') {
      const { configuration } = getConfigurationScope(req);
      if (compartmentId !== configuration.config.compartmentId) return res.status(403).json({ success: false, error: 'Export compartment must match the selected configuration' });
      if (!Number.isInteger(configurationRevision) || configurationRevision !== configuration.revision) return res.status(409).json({ success: false, error: 'Configuration changed. Review the export again.' });
      JSON.parse(terraformConfig);
      requestConfig = { ...requestConfig, region: configuration.config.region,
        ...(configuration.config.ociConfigPath ? { configPath: configuration.config.ociConfigPath } : {}),
        ...(configuration.config.ociConfigProfile ? { profile: configuration.config.ociConfigProfile } : {}) };
    }
    const { resourceManagerClient } = createOCIClients(requestConfig);

    const createStackDetails = {
      compartmentId: compartmentId,
      displayName: displayName,
      description: description || `Container Instance configuration for ${displayName}`,
      configSource: {
        configSourceType: 'ZIP_UPLOAD'
      },
      terraformVersion: '1.5.x',
      variables: {},
      freeformTags: {}
    };

    // Create a ZIP file with the Terraform configuration
    const { ZipArchive } = require('archiver');
    const stream = require('stream');
    
    // Create a readable stream for the ZIP
    const zipStream = new stream.PassThrough();
    const archive = new ZipArchive({ zlib: { level: 9 } });
    
    archive.on('error', (error) => {
      console.error('Error creating ZIP:', error);
      return res.status(500).json({
        success: false,
        error: 'Failed to create ZIP file: ' + error.message
      });
    });
    
    archive.pipe(zipStream);
    archive.append(terraformConfig, { name: terraformFileName });
    archive.finalize();

    // Convert stream to buffer
    const chunks = [];
    zipStream.on('data', (chunk) => chunks.push(chunk));
    zipStream.on('end', async () => {
      try {
        const zipBuffer = Buffer.concat(chunks);
        
        // Create stack with ZIP_UPLOAD config source
        const createStackRequest = {
          createStackDetails: {
            compartmentId: compartmentId,
            displayName: displayName,
            description: description || `Container Instance configuration for ${displayName}`,
            configSource: {
              configSourceType: 'ZIP_UPLOAD',
              zipFileBase64Encoded: zipBuffer.toString('base64')
            },
            terraformVersion: '1.5.x',
            variables: {},
            freeformTags: {}
          }
        };

        const response = await resourceManagerClient.createStack(createStackRequest);
        
        res.json({
          success: true,
          data: {
            id: response.stack.id,
            displayName: response.stack.displayName,
            lifecycleState: response.stack.lifecycleState,
            compartmentId: response.stack.compartmentId
          }
        });
      } catch (error) {
        console.error('Error creating Resource Manager stack:', error);
        res.status(500).json({
          success: false,
          error: error.message
        });
      }
    });
    
    zipStream.on('error', (error) => {
      console.error('Error in ZIP stream:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to create ZIP file: ' + error.message
      });
    });
  } catch (error) {
    console.error('Error in Resource Manager stack creation:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Docker Compose - Parse YAML to OCI payload
app.post('/api/docker-compose/parse', (req, res) => {
  try {
    const { yaml: yamlString, ociConfig } = req.body;

    if (!yamlString) {
      return res.status(400).json({
        success: false,
        error: 'YAML string is required'
      });
    }

    if (!ociConfig || !ociConfig.compartmentId || !ociConfig.subnetId) {
      return res.status(400).json({
        success: false,
        error: 'ociConfig with compartmentId and subnetId is required'
      });
    }

    // Parse YAML
    const composeObject = dockerComposeParser.parseDockerCompose(yamlString);

    // Validate structure
    const validation = dockerComposeParser.validateDockerCompose(composeObject);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        error: 'Invalid Docker Compose structure',
        errors: validation.errors
      });
    }

    // Convert to OCI payload
    const { payload, warnings } = dockerComposeParser.convertToOCIPayload(composeObject, ociConfig);

    res.json({
      success: true,
      payload: payload,
      warnings: warnings
    });
  } catch (error) {
    console.error('Error parsing Docker Compose:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Docker Compose - Export OCI instance to YAML
app.post('/api/docker-compose/export', async (req, res) => {
  try {
    const { instanceId, payload } = req.body;

    let ociPayload = payload;

    // If instanceId provided, fetch from OCI
    if (instanceId && !payload) {
      const { containerInstancesClient } = createOCIClients(getOCIRequestConfig(req));
      const getContainerInstanceRequest = {
        containerInstanceId: instanceId
      };

      const response = await containerInstancesClient.getContainerInstance(getContainerInstanceRequest);
      const instance = response.containerInstance;

      // Convert instance to payload format
      ociPayload = {
        displayName: instance.displayName,
        containers: await Promise.all((instance.containers || []).map(async reference => {
          const { container } = await containerInstancesClient.getContainer({ containerId: reference.containerId || reference.id });
          return container;
        })),
        volumes: instance.volumes || [],
        freeformTags: instance.freeformTags || {}
      };
    }

    if (!ociPayload) {
      return res.status(400).json({
        success: false,
        error: 'Either instanceId or payload is required'
      });
    }

    // Convert OCI payload to Docker Compose YAML
    const composeObject = {
      version: '3.8',
      services: {}
    };

    const containers = ociPayload.containers || [];
    const volumes = ociPayload.volumes || [];
    const freeformTags = ociPayload.freeformTags || {};
    const recordedPrincipals = resourcePrincipals.read(freeformTags);

    // Convert containers to services
    containers.forEach(container => {
      const serviceName = container.displayName || 'container';
      const service = {
        image: container.imageUrl
      };
      const disabled = resourcePrincipals.value(container, recordedPrincipals);
      if (disabled !== undefined) service[resourcePrincipals.composeField] = disabled;

      // Container name
      if (container.displayName) {
        service.container_name = container.displayName;
      }

      // Ports (from freeformTags)
      if (ContainerPortTags.port(freeformTags, container.displayName)) {
        const portNum = parseInt(ContainerPortTags.port(freeformTags, container.displayName));
        if (!isNaN(portNum)) {
          service.ports = [`${portNum}:${portNum}`];
        }
      }

      // Environment variables
      if (container.environmentVariables && Object.keys(container.environmentVariables).length > 0) {
        service.environment = Object.entries(container.environmentVariables).map(([key, value]) => `${key}=${value}`);
      }

      // Command
      if (container.command && Array.isArray(container.command) && container.command.length > 0) {
        service.command = container.command;
      }

      // Volumes (from volumeMounts)
      if (container.volumeMounts && container.volumeMounts.length > 0) {
        service.volumes = container.volumeMounts.map(mount => {
          const volume = volumes.find(v => v.name === mount.volumeName);
          if (volume) {
            return `${mount.volumeName}:${mount.mountPath}`;
          }
          return mount.mountPath;
        });
      }

      composeObject.services[serviceName] = service;
    });

    // Add volumes section
    if (volumes.length > 0) {
      composeObject.volumes = {};
      volumes.forEach(vol => {
        composeObject.volumes[vol.name] = {
          driver: 'local'
        };
      });
    }

    // Generate YAML
    const yamlString = yaml.dump(composeObject, { 
      indent: 2,
      lineWidth: -1,
      noRefs: true
    });

    const filename = `${ociPayload.displayName || 'container-instance'}-docker-compose.yaml`;

    res.json({
      success: true,
      yaml: yamlString,
      filename: filename
    });
  } catch (error) {
    console.error('Error exporting Docker Compose:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/autoscaling-php.html', (req, res) => res.sendFile(path.join(__dirname, 'labs', 'autoscaling-php.html')));
app.get('/autoscaling-nginx.html', (req, res) => res.redirect('/autoscaling-php.html'));
app.use('/lab-assets/autoscaling-php', express.static(path.join(__dirname, 'labs', 'autoscaling-php')));

// Serve labs HTML files
app.get('/labs.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'labs', 'labs.html'));
});

app.get('/nginx.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'labs', 'nginx.html'));
});

app.get('/26ai-ords.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'labs', '26ai-ords.html'));
});

app.get('/springboot-grafana.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'labs', 'springboot-grafana.html'));
});

app.get('/nodejs-postgresql-vault.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'labs', 'nodejs-postgresql-vault.html'));
});

// Serve labs images
app.use('/images', express.static(path.join(__dirname, 'labs', 'images')));

// Static files middleware - serve after all API routes
app.use(express.static(path.join(__dirname, 'public')));

// Serve the frontend for all other routes (excluding API routes)
app.get('*', (req, res) => {
  // Don't serve HTML for API routes - return 404 instead
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
});
