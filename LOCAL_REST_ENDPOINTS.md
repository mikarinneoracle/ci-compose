# Local REST API endpoints

The application listens on `http://localhost:3000` by default; set the `PORT` environment variable to use another port. This document covers the local `/api/` routes in `server.js` and `server/autoscaling/routes.js`. It does not cover static UI or lab resources.

## Shared conventions

- OCI-backed routes accept `configPath`, `profile`, and `region` where applicable, either as query parameters or in the JSON request body. Defaults are `~/.oci/config`, `DEFAULT`, and the region in the configuration file.
- Many listing routes accept `compartmentId` as a query parameter. When set, `OCI_COMPARTMENT_ID` takes precedence. Similarly, `OCI_NAMESPACE` takes precedence over the `namespace` parameter of the buckets route.
- Responses are JSON. OCI routes generally return `success: true` with a `data` or service-specific field on success. Errors generally use a `4xx` or `5xx` status and an `error` field.
- `:name` in a path denotes a required URL path parameter.

## Basic and configuration routes

| Method | Route | Input | Purpose |
| --- | --- | --- | --- |
| GET | `/api/health` | – | Service health check. |
| GET | `/api/data` | – | Sample data and a timestamp. |
| POST | `/api/data` | JSON: `message` | Returns the received message and a timestamp. |
| GET | `/api/oci/config/profiles` | `configPath` | Reads the profiles from the OCI configuration file. |
| GET | `/api/oci/config/region` | `configPath`, `profile` | Returns the region for the selected profile. |
| GET | `/api/oci/config/namespace` | OCI connection settings | Retrieves the Object Storage namespace. |
| GET | `/api/oci/config/tenancy` | `configPath`, `profile` | Returns the tenancy OCID for the selected profile. |
| GET | `/api/configs` | – | Lists local shared configuration metadata. |
| POST | `/api/configs` | JSON: `name`, `config`, `projectResources` | Creates a local shared configuration. Returns `409` for an existing name. |
| GET | `/api/configs/:configId` | path: `configId` | Retrieves a local shared configuration. |
| PUT | `/api/configs/:configId` | path: `configId`; JSON: `revision`, `name`, `config`, `projectResources` | Updates a local shared configuration. Returns `409` on revision conflict. |
| DELETE | `/api/configs/:configId` | path: `configId`; `revision` | Deletes a local shared configuration. Returns `409` on revision conflict. |

### Shared configuration payload

`POST /api/configs` requires a non-empty `name`; `PUT /api/configs/:configId` also requires the latest integer `revision`. Both accept a `config` object and `projectResources` object. The latter has `ports`, `volumes`, and `fileStorages` arrays. Ports must be integers from 1 to 65535. Each FSS entry must include `mountPath`, `mountTargetId`, `exportId`, and `subnetId`.

`POST` returns `409` with `CONFIG_EXISTS` if the name already exists. `PUT` and `DELETE` return `409` with `CONFIG_CONFLICT` when their revision is stale; retrieve the configuration again before retrying.

## IAM and resource listing

| Method | Route | Input | Purpose |
| --- | --- | --- | --- |
| GET | `/api/oci/compartments` | `tenancyId` (required) | Lists active, accessible compartments recursively. |
| GET | `/api/oci/compartments/:compartmentId` | path: `compartmentId` | Retrieves compartment details. |
| GET | `/api/oci/identity/active-domain` | OCI connection settings | Returns the first active IAM domain in the tenancy root. |
| POST | `/api/oci/identity/dynamic-group` | JSON: `name`, `matchingRule` (required), `description` | Creates a dynamic group or updates one with the same name. |
| POST | `/api/oci/identity/policies` | JSON: `compartmentId`, non-empty `policies` array | Creates or updates the fixed-name `ci-compose` policy in the compartment. |
| GET | `/api/oci/availability-domains` | `compartmentId` | Lists availability domains. Required unless supplied through the environment. |
| GET | `/api/oci/instances` | `compartmentId` | Lists Compute instances. |
| GET | `/api/oci/object-storage/namespaces` | OCI connection settings | Retrieves the Object Storage namespace. |
| GET | `/api/oci/object-storage/buckets` | `namespace`, `compartmentId` | Lists Object Storage buckets. |
| GET | `/api/oci/object-storage/objects` | `configId`, `namespace`, `bucketName` | Lists object metadata in a bucket that belongs to the selected configuration's compartment. |
| GET | `/api/oci/logging/log-groups` | `compartmentId` | Lists Logging log groups. |
| GET | `/api/oci/logging/logs` | `configId` | Lists active log names and OCIDs only in the selected configuration's `logGroupId`. |
| GET | `/api/oci/database/autonomous-databases` | `configId` | Lists available Autonomous Database names and OCIDs in the selected configuration's compartment. |
| GET | `/api/oci/key-management/vaults` | `configId` | Lists active Vault names and OCIDs in the selected configuration's compartment. |
| GET | `/api/oci/key-management/secrets` | `configId`, `vaultId` | Lists active secret names and OCIDs for the selected Vault in the selected configuration's compartment. Secret values are never returned. |

## Container Instances

| Method | Route | Input | Purpose |
| --- | --- | --- | --- |
| GET | `/api/oci/container-instances` | `compartmentId` | Lists Container Instances from newest to oldest. |
| GET | `/api/oci/container-instances/:instanceId` | path: `instanceId` | Retrieves complete Container Instance details. |
| POST | `/api/oci/container-instances/validate` | JSON: `containers`, `compartmentId` (required); `tenancyId`, `logGroupId` | Validates sidecar configuration before creation. |
| POST | `/api/oci/container-instances` | JSON: `displayName`, `compartmentId`, `shape`, `subnetId` or a primary member of `vnics[]`, and `containers[]` (required); optional `shapeConfig`, `volumes`, `containerRestartPolicy`, `freeformTags`, `logGroupId`, `tenancyId` | Creates a Container Instance. `shapeConfig` is calculated from the containers when omitted. An FSS volume with `volumeType: "OCI_FSS_FILE_SYSTEM"` requires `mountTarget.id` and `export.id`. |
| DELETE | `/api/oci/container-instances/:instanceId` | path: `instanceId` | Initiates Container Instance deletion. |
| POST | `/api/oci/container-instances/:instanceId/restart` | path: `instanceId` | Initiates a restart. |
| POST | `/api/oci/container-instances/:instanceId/stop` | path: `instanceId` | Initiates a stop. |
| GET | `/api/oci/containers/:containerId` | path: `containerId` | Retrieves a single container's details. |

Each `containers[]` item supports `displayName`, `imageUrl`, `resourceConfig` (`vcpus`/`vcpusLimit`, `memoryInGBs`/`memoryLimitInGBs`), `environmentVariables`, `arguments`, `command`, `volumeMounts`, and `freeformTags`. The create route normalizes resource limits to OCI's `vcpusLimit` and `memoryLimitInGBs` fields.

Container port tags use `encodeURIComponent(displayName).replace(/\./g, '%2E')` as the key and the port number as a string value (for example, `"Super%20Jet": "8080"`). Display names remain unchanged. The create route also normalizes legacy port keys containing spaces, periods or non-ASCII characters on both the instance and its containers. Port readers support encoded keys and legacy display-name keys.

## Logging, networking, and FSS

| Method | Route | Input | Purpose |
| --- | --- | --- | --- |
| GET | `/api/oci/logging/logs/:logOcid` | path: `logOcid`; optional `tail` (default 10), `logGroupId` | Retrieves log content from the last 24 hours through Unified Logging Search. |
| GET | `/api/oci/logging/test-search/:logGroupId` | path: `logGroupId`; optional `tail` (default 100) | Retrieves log entries from the last 24 hours from a log group, for testing. |
| GET | `/api/oci/networking/vcns` | `compartmentId` | Lists VCNs. |
| GET | `/api/oci/networking/vcns/:vcnId` | path: `vcnId` | Retrieves VCN details. |
| GET | `/api/oci/networking/subnets` | `compartmentId`; optional `vcnId`, `subnetId` | Lists subnets; `subnetId` retrieves one subnet. |
| GET | `/api/oci/networking/vnics/:vnicId` | path: `vnicId` | Retrieves VNIC details. |
| GET | `/api/oci/networking/security-lists` | `compartmentId`; optional `vcnId` | Lists security lists. |
| GET | `/api/oci/filestorage/mount-targets` | `compartmentId`; optional `availabilityDomain`, `tenancyId` | Lists active FSS mount targets. Without an availability domain parameter, a tenancy OCID is needed to list availability domains. |
| GET | `/api/oci/filestorage/exports` | one of `exportSetId`, `mountTargetId`, or `compartmentId` | Lists active FSS exports and their export options. |

## Docker Compose and Resource Manager

| Method | Route | Input | Purpose |
| --- | --- | --- | --- |
| POST | `/api/docker-compose/parse` | JSON: `yaml`, `ociConfig.compartmentId`, and `ociConfig.subnetId` | Parses and validates Docker Compose YAML, then converts it to an OCI Container Instance payload. |
| POST | `/api/docker-compose/export` | JSON: either `instanceId` or `payload` | Converts an OCI Container Instance payload to Docker Compose YAML. When `payload` is omitted, `instanceId` is fetched from OCI first. |
| POST | `/api/oci/resource-manager/stacks` | JSON: `displayName`, `compartmentId`, `terraformConfig` (required); `description` | Packages the Terraform configuration as `main.tf` and creates an OCI Resource Manager stack. |

## Other local HTTP routes

The following are UI or static-file routes, not REST API endpoints: `/labs.html`, `/nginx.html`, `/26ai-ords.html`, `/springboot-grafana.html`, `/nodejs-postgresql-vault.html`, `/images/*`, and files served from `public/` (for example, `/` and `/sidecars.json`). An unknown `/api/*` path returns a JSON `404` error.

## Load balancing and autoscaling

The shared `projectResources.autoscaling` field holds the approved configuration for a new master. It is optional, defaults off, and is validated when saving a configuration. See [AUTOSCALING.md](docs/AUTOSCALING.md) for its complete schema and behavior. `enabled: true, scaleOutEnabled: false` enables LB/NLB automation with one master and no child creation. No Object Storage state is used.

| Method | Route | Input / behavior |
| --- | --- | --- |
| POST | `/api/autoscaling/validate` | `configId` query; body `autoscaling`. Local validation only. |
| POST | `/api/oci/container-instances` | With `autoscaling.enabled`, requires `configId` and settings matching saved `projectResources.autoscaling`. Injects the master-only controller. Optional `automatePolicies` bootstraps exact-master IAM after creation; failures return warnings without hiding the created master. |
| GET | `/api/oci/container-instances/:instanceId/autoscaling` | `configId`; reconstruct master/group status, members and LB identity from OCI. |
| POST | `/api/oci/container-instances/:instanceId/autoscaling` | `configId`; body `action`: `pause`, `resume`, or `scaleOut`. Conditional master-tag update; scaleOut is bounded and unavailable in LB-only mode. |
| GET | `/api/oci/container-instances/:instanceId/autoscaling/policies` | `configId`; preview generated exact-master matching rule and controller policies. |
| POST | `/api/oci/container-instances/:instanceId/autoscaling/policies` | `configId`; body `confirm: true`. Create/reuse matching controller IAM objects using the selected caller profile in its tenancy home region. Unrelated/conflicting IAM objects are not overwritten. |

All OCI-backed group operations validate master compartment and region against the selected configuration. Ordinary manual clone/restore payloads cannot contain managed group tags or a controller container. Deleting a master additionally requires `preserveAutoscalingChildren=true`; children, LB/NLB and IAM remain. Controller metadata updates use the SDK's ETag/If-Match support and do not replace the deployment.

The new lab is served at `/autoscaling-nginx.html`; its public example assets are under `/lab-assets/autoscaling-nginx/`.
