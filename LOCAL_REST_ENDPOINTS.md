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
| GET | `/api/oci/config/region` | `configPath`, `profile` | Returns the explicit `region` entry in the selected CLI profile. Missing/unreadable entries return 404 with instructions; no SDK, environment or saved-UI fallback. The configuration form loads this into a non-editable dropdown with Refresh. |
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
| POST | `/api/oci/container-instances` | JSON: `displayName`, `compartmentId`, `shape`, `subnetId` or a primary member of `vnics[]`, and `containers[]` (required); optional `shapeConfig`, `volumes`, `containerRestartPolicy`, `freeformTags`, `logGroupId`, `tenancyId` | Creates a Container Instance. `shapeConfig` is calculated from the containers when omitted. An FSS volume with `volumeType: "OCI_FSS_FILE_SYSTEM"` requires `mountTarget.id` and `export.id`. Optional `redeployMasterId` requires `configId` and queues a durable rolling update of master and replicas, returning 202 with `job`. It preserves the group and LB, drains/deletes/recreates each member and waits for replacement backend health. The master receives no stop or metadata-update requests; UI/job state is stored locally. Optional `autoscalingBounds` must match saved min/max/scale-out/drain settings. See [rolling update API and recovery](docs/ROLLING_UPDATES.md). |
| DELETE | `/api/oci/container-instances/:instanceId` | path: `instanceId` | Initiates Container Instance deletion. |
| POST | `/api/oci/container-instances/:instanceId/restart` | path: `instanceId` | Initiates a restart. |
| POST | `/api/oci/container-instances/:instanceId/stop` | path: `instanceId` | Initiates a stop. |
| GET | `/api/oci/containers/:containerId` | path: `containerId` | Retrieves a single container's details. |

Each `containers[]` item supports `displayName`, `imageUrl`, `resourceConfig` (`vcpus`/`vcpusLimit`, `memoryInGBs`/`memoryLimitInGBs`), `environmentVariables`, `arguments`, `command`, `volumeMounts`, and the optional boolean `isResourcePrincipalDisabled`. The create route normalizes resource limits to OCI's `vcpusLimit` and `memoryLimitInGBs` fields. Supply `freeformTags` at the instance level. CI Compose sends the complete deployment tag map to OCI for every container, including the resource principal metadata when present.

Set `isResourcePrincipalDisabled: true` to deny that container access to the Container Instance resource principal. Set `false` to allow it, subject to the instance's OCI IAM permissions. Omission on a legacy create keeps access enabled. During replacement, omitting the field for an existing named container preserves its observed OCI setting. CI Compose derives `ciComposeResourcePrincipals` from the create payload, preserves other tags and validates OCI's tag limits before submitting it. The tag describes application containers and sidecars. The managed controller always has access enabled. The OCI container field enforces access. [OCI Container Instance container settings](https://docs.oracle.com/en-us/iaas/tools/terraform-provider-oci/latest/docs/r/container_instances_container_instance.html)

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
| POST | `/api/oci/resource-manager/stacks` | JSON: `displayName`, `compartmentId`, `terraformConfig` (required); `description`, `terraformFileName` (`main.tf` or `main.tf.json`), `configurationRevision` (required for JSON export) | Packages the configuration and creates only an OCI Resource Manager stack; never runs Plan/Apply. JSON exports require matching selected `configId`/compartment and use its credentials/region. |

Use `x-oci-resource-principal-disabled: true` or `false` on each Docker Compose service to retain its container setting across import and export. Files that omit the extension keep their legacy behavior.

## Other local HTTP routes

The following are UI or static-file routes, not REST API endpoints: `/labs.html`, `/nginx.html`, `/26ai-ords.html`, `/springboot-grafana.html`, `/nodejs-postgresql-vault.html`, `/images/*`, and files served from `public/` (for example, `/` and `/sidecars.json`). An unknown `/api/*` path returns a JSON `404` error.

## Load balancing and autoscaling

The shared `projectResources.autoscaling` field holds the approved configuration for a new master. It is optional, defaults off, and is validated when saving a configuration. See [AUTOSCALING.md](docs/AUTOSCALING.md) for its complete schema and behavior. `enabled: true, scaleOutEnabled: false` enables LB/NLB automation with one master and no child creation. No Object Storage state is used.

| Method | Route | Input / behavior |
| --- | --- | --- |
| GET | `/api/autoscaling/subnets` | `configId`; lists available subnet names, OCIDs and CIDRs via OCI CLI using the saved configuration profile, region and compartment. |
| POST | `/api/autoscaling/validate` | `configId` query; body `autoscaling`. Local validation only. |
| POST | `/api/oci/container-instances` | With `autoscaling.enabled`, requires `configId` and settings matching saved `projectResources.autoscaling`. Injects the master-only controller. The retired `automatePolicies` flag is ignored; IAM is configured through Policies Setup. |
| GET | `/api/oci/container-instances/:instanceId/autoscaling` | `configId`; reconstruct master/group status, members and LB identity from OCI. |
| POST | `/api/oci/container-instances/:instanceId/autoscaling` | `configId`; body `action`: `pause`, `resume`, `scaleOut`, `scaleDown`, or `disable`. `scaleDown` requires `confirm: true` and the previewed `targetInstanceId`. `disable` requires `confirm: true`, `mode: "balancer"` or `"group"`, and the current `planToken`. Destructive actions use the selected local profile and verify group ownership. |
| GET | `/api/oci/container-instances/:instanceId/autoscaling/scale-down-plan` | `configId`; preview the single child selected for scale-down. No mutations. |
| GET | `/api/oci/container-instances/:instanceId/autoscaling/disable-plan` | `configId`; preview the master, balancer and replicas and a fingerprint for the disable confirmation. Application secrets are not returned. |
| GET | `/api/oci/container-instances/:instanceId/autoscaling/policies` | `configId`; preview generated exact-master matching rule and controller policies. Optional `audit=true` checks existence and contents of only that master's generated dynamic group and policy, without writes. |
| POST | `/api/oci/container-instances/:instanceId/autoscaling/policies` | `configId`; body `confirm: true`. Create/reuse matching controller IAM objects using the selected caller profile in its tenancy home region. Unrelated/conflicting IAM objects are not overwritten. |

All OCI-backed group operations validate master compartment and region against the selected configuration. Ordinary manual clone/restore payloads cannot contain managed group tags or a controller container. Individual group-member Delete is rejected, including the retired `preserveAutoscalingChildren` bypass. Generic stop/restart reject all managed members, including masters. Use confirmed group Stop/Restart on the master. Use the confirmed group-operation routes below; master tags remain immutable.

The new lab is served at `/autoscaling-php.html`; its public example assets are under `/lab-assets/autoscaling-php/`.

### Group power operations

Use `GET /api/oci/container-instances/:instanceId/autoscaling/operation-plan?configId=...&kind=stop` or `kind=restart` on the master to preview all members. POST the same master's `/autoscaling/operations?configId=...` with `{kind:"stop"|"restart", confirm:true, planToken}` to queue a local resumable job. All members must initially be ACTIVE or INACTIVE, in the selected compartment/group; runtime-mode groups are required. Generic individual power endpoints reject managed members.

Stop halts the controller first, then replicas, without LB/backend writes. For all-ACTIVE members and an ACTIVE owned LB/NLB, the preview returns `restartMode: "rolling"`: the controller acknowledges a persistent LB maintenance marker, then members are drained, stopped/started, undrained and checked healthy one at a time. The marker clears after completion. New controller `0.1.1` maintenance support is required; a failure before any drain/restart is cancellable and clears only the owned pause. Stopped/mixed-state groups or groups without an ACTIVE LB use `restartMode: "power"`, retaining controller-first stop and replicas-first/master-last start. Instance IDs and tags remain unchanged. Failures use the normal selected-scope progress and Resume endpoints. Real OCI acceptance is pending; local tests cover ordering, scope, lost-response recovery and unchanged LB configuration.

### Rolling update progress

All routes require the selected `configId`. Status contains no application templates or credentials.

| Method | Route | Purpose |
| --- | --- | --- |
| POST | `/api/autoscaling/groups/:groupId/rollouts` | Roll out a single application image by digest on an existing managed group. Accepts `container` and `digest`. |
| GET | `/api/autoscaling/rolling-updates` | Recent progress summaries for the selected configuration. |
| GET | `/api/autoscaling/rolling-updates/:jobId` | Current phase, completion count, bounded events, failure message and non-secret group/LB view metadata for the LB modal, including during master replacement. |
| POST | `/api/autoscaling/rolling-updates/:jobId/resume` | Resume the stored plan of a failed update. |
| POST | `/api/autoscaling/rolling-updates/:jobId/cancel` | Cancel a failed operation only when `canCancel` is true. Preflight cancellation releases the local job; failed pre-drain rolling restart may also clear its owned LB maintenance marker. Never assume no OCI writes. Uses selected `configId`. |
| POST | `/api/autoscaling/rolling-updates/:jobId/archive` | Archive a failed rolling update after read-only OCI checks confirm that its Container Instances and LB/NLB are gone. The local checkpoint and failure details remain available by job ID. |

Runtime status snapshots are stored in `.ci-compose/runtime.json` and marked `stale` when returned after a temporary OCI outage. `GET /api/oci/container-instances/:instanceId/autoscaling/configuration?configId=...` returns the non-secret deployment settings for UI recovery. Runtime groups reject legacy pause/resume and disable workflows in favor of the 2.0 group controls.

### Image-only rolling updates from CI

Send `POST /api/autoscaling/groups/:groupId/rollouts?configId=…` with `{"container":"php","digest":"sha256:<64 hex characters>"}`. Use the persistent `groupId` reported by `GET /api/oci/container-instances/:instanceId/autoscaling`, including when the master instance OCID changes. The server resolves the active master and checks the selected project's deployment name, backend set, region and compartment. It reads the image repository from OCI and replaces the selected container's image reference with `repository@sha256:…`. The controller image is reserved.

- **202 Accepted** returns `jobId`, a relative `statusUrl` and the job summary. The same group, container and digest return the existing job while it runs, even during the master replacement gap.
- **200 OK** with `status: "already_deployed"` means the current members already use the requested image and all backends are healthy.
- **409 Conflict** means that another operation owns the group or a rollout prerequisite failed. Review a failed job before using its existing **Resume** or **Cancel update** controls. **404** indicates the specified active group was unavailable in the selected configuration.

An image change requires a runtime controller with rolling maintenance support, stable group members and at least two healthy backends. For an older controller, apply the current controller through master **Edit → Save** first. CI Compose checkpoints each member's create payload and retry token, pauses controller reconciliation through the existing LB maintenance protocol and replaces members one at a time. The rollout keeps the member count and existing LB/NLB, copies each member's subnet and NSGs, and preserves per-container mounts (including `isReadOnly`), environment and resource limits. It copies each member's live OCI resource principal settings and rebuilds the matching tag. It verifies both before registering a replacement with the LB. OCI allocates the replacement IP addresses. Completion requires the same LB/NLB to report healthy backends for every replacement and OCI to report the target digest on each selected container. If replacement fails after a drain starts, maintenance remains in effect for the job to resume. Master **Edit → Save** continues to use the same rolling engine.

Run the following Bash step from GitHub Actions or Bitbucket Pipelines after publishing the image. Set `CI_COMPOSE_URL`, `CONFIG_ID`, `GROUP_ID` and `IMAGE_DIGEST` in the CI environment. Use the URL of the trusted CI Compose service or the local service when the runner hosts it.

```bash
set -euo pipefail
base=${CI_COMPOSE_URL%/}
payload=$(jq -nc --arg container php --arg digest "$IMAGE_DIGEST" '{container:$container,digest:$digest}')
if ! response=$(curl --fail-with-body --silent --show-error --max-time 120 \
  -H 'Content-Type: application/json' --data "$payload" \
  "$base/api/autoscaling/groups/$GROUP_ID/rollouts?configId=$CONFIG_ID"); then
  printf '%s\n' "$response" >&2
  exit 1
fi
jq -e '.status == "already_deployed"' <<<"$response" >/dev/null && exit 0
status_url=$(jq -er '.statusUrl' <<<"$response")
jq -r '.jobId' <<<"$response"

for ((attempt=0; attempt<360; attempt++)); do
  job=$(curl -fsS --max-time 15 "$base$status_url")
  case $(jq -er '.job.status' <<<"$job") in
    complete) exit 0 ;;
    failed|cancelled|archived) jq -r '.job.error // .job.message' <<<"$job" >&2; exit 1 ;;
  esac
  sleep 5
done
printf 'Polling timed out. The job can still be checked at %s\n' "$status_url" >&2
exit 1
```

For GitHub Actions, place the CI Compose configuration-store JSON (`schemaVersion`, `configs` and the original configuration IDs) in an Environment secret such as `CI_COMPOSE_CONFIG_STORE`. Expose it as an environment variable from the deployment job or step and provision it as `.ci-compose/configs.json` on the CI Compose host before starting the service. Supply OCI authentication separately as the OCI SDK config file, profile and private key on that host. `ociConfigFile` and `ociConfigProfile` in the shared configuration refer to those credentials without embedding them. Use a protected network or authenticated proxy for remote API access. [GitHub Actions environment secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets)

For a runner hosting CI Compose, select the deployment Environment with `jobs.<job_id>.environment` and initialize the configuration store after mounting persistent state.

```yaml
- name: Import CI Compose configuration
  shell: bash
  env:
    CI_COMPOSE_CONFIG_STORE: ${{ secrets.CI_COMPOSE_CONFIG_STORE }}
  run: |
    umask 077
    mkdir -p .ci-compose
    if [ ! -f .ci-compose/configs.json ]; then
      jq -e 'select(.schemaVersion == 1 and (.configs | type == "array"))' \
        <<<"$CI_COMPOSE_CONFIG_STORE" > .ci-compose/configs.json.tmp
      mv .ci-compose/configs.json.tmp .ci-compose/configs.json
    fi
```

Keep `.ci-compose/` on private durable storage for a single CI Compose server. The `.ci-compose/rolling-updates/` checkpoints can contain application environment variables and contain the original retry tokens. Preserve this directory, the configuration IDs and the OCI identity across restarts. A GitHub-hosted runner starts each job with a fresh filesystem. If CI Compose runs on it, restore or mount the same private durable state before the service starts and keep it available throughout the rollout. A long-lived CI Compose service with persistent storage also allows the CI job to end without stopping the server-side update. [GitHub-hosted runner behavior](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job#choosing-github-hosted-runners)

### CI Compose 2.0 group controls

| Method | Endpoint | Contract |
| --- | --- | --- |
| GET | `/api/oci/container-instances/:instanceId/autoscaling/operation-plan` | `configId`, `kind=delete` or `kind=scaleDown`; read-only target list and fingerprint. |
| POST | `/api/oci/container-instances/:instanceId/autoscaling/operations` | `configId`; `{kind, confirm:true, planToken}`; returns 202 job. Delete removes master and all children; LB/NLB and Gateway resources require manual cleanup in OCI. Scale down drains/deletes excess replicas to the deployed minimum. |

Master Edit → Save with `removeAutoscaling:true` requires a saved `projectResources.removeAutoscaling:true` intent and no enabled autoscaling template. It queues a standalone replacement, health check and old-group deletion. Missing settings alone do not imply removal. These jobs share the scoped progress/Resume endpoints above and survive deletion of the original master. Saved templates and external persistent storage are retained by whole-group Delete. Legacy single-child and disable routes above are compatibility APIs, absent from the UI.

Operation progress is presented inside Load Balancer Details. A compact phase label beside the LB State badge identifies the operation; clicking the row opens the modal; the label hides when the job completes. The job endpoints remain available after the source master is deleted; UI progress does not require a live controller endpoint. Closing the LB modal does not cancel the job.

### Managed-group Terraform export

`GET /api/oci/container-instances/:masterId/autoscaling/terraform-export?configId=...` is read-only and returns `terraformConfig`, `terraformFileName`, `summary` and `configurationRevision`. It combines the live master application/sidecars with saved LB/scaling settings into an independent-copy Terraform JSON definition. It rejects non-master, busy, legacy or unstable sources. Responses are `no-store` because application environment values are included. Terraform owns the baseline/minimum and LB resources; the controller owns backend registration and extra runtime replicas. See `docs/AUTOSCALING.md` for lifecycle limits.

### OCI API Gateway

Gateway settings are a CI deployment template, like LB settings. Save them as
`projectResources.apiGateway` through the configuration API, preserving other
resources. **CI Create** or **Edit → Save** provisions/updates the gateways and
routes automatically. No separate apply/deploy endpoint exists.

`apiGateway` accepts a legacy single object or an array of 1–20 templates. Array
entries require unique stable `id` strings (letters, digits, `_`, `-`, max 80
characters). Preserve IDs when editing; use `default` when migrating the legacy
single entry. Each template owns a separate Gateway/API deployment per CI/group.
The card provides header **+ Add** and row pencil/trash controls; operation
messages are omitted from the card and failures are written to the server log.

- `GET /api/api-gateway?configId=...`: `deployments` status entries with owner ID,
  CI/group, status, message, endpoint and error.
- `GET /api/api-gateway/options?configId=...`: subnets, configured `deploymentPorts`
  and ACTIVE CI backend examples matching the selected configuration name/groups.
- `POST /api/api-gateway/preview?configId=...`: `{ "settings": { ... } }`; validate
  and preview HTTP route JSON without cloud mutations. Current-deployment targets
  use a private-IP placeholder until the CI is created.

```json
{
  "displayName": "Application API",
  "subnetId": "ocid1.subnet.oc1...",
  "endpointType": "PUBLIC",
  "pathPrefix": "/api",
  "routes": [{
    "path": "/{path*}",
    "methods": ["GET", "POST", "OPTIONS"],
    "backend": {
      "type": "HTTP_BACKEND",
      "instanceId": "CURRENT_DEPLOYMENT",
      "port": 8080,
      "readTimeoutInSeconds": 30
    }
  }]
}
```

An existing matching backend may supply `instanceId`, `containerName` and `port`
as template metadata. Create/Edit rebinds routes to the new deployment. With LB,
routes must use its backend port and target its stable listener. Otherwise the
backend URL uses the first VNIC private IP and container port. Wildcard paths
resolve to OCI context variables. Gateway routes have no gateway authentication.

All relevant CI Create/Edit/Stop/Restart/Delete calls must include selected
`configId`. Standalone replacements also include `replacesInstanceId`. The create
response is HTTP 202 with `replacementOperation` after acceptance. The server
waits for the replacement CI to become ACTIVE, then deletes the original with a
fresh ETag. Gateway work runs independently; pending/failed Gateway provisioning
does not retain the old CI. A failed/inactive replacement CI retains the original.
The client must not wait for resources or send a second Delete. The main-page CI
list, requested with selected `configId`, includes `replacementOperation` for
both affected CIs while running/failed. `GET /api/replacements?configId=...`
returns local scoped operation summaries without OCI calls. Replacement work is
persisted under `.ci-compose/replacements/` and resumes after server restart;
closing or refreshing the browser does not interrupt it. Managed rolling jobs
already include Gateway completion and old-member deletion.
The server persists asynchronous operations in `.ci-compose/api-gateways/` and
uses exact deployment/configuration ownership tags and ETags for updates.

Stop retains Gateway/LB resources: Gateway routes return 503 and LB backends are
drained. Restart restores deployed routes/traffic. Delete removes CI/group
instances and retains LB/NLB, Gateway and API deployments. Delete retained
resources manually in OCI; they can incur charges. See
[manual cleanup](docs/MANUAL_NETWORK_CLEANUP.md). Removing the saved template applies on the next CI Edit
→ Save. Existing gateway subnet/visibility and API path prefix cannot be changed
here. There is no arbitrary Gateway adoption/deletion API.

Policies Setup includes `manage api-gateway-family` alongside existing networking
and Container Instance permissions. The server principal needs the same relevant
permissions. Allow gateway HTTPS ingress and gateway-to-backend/LB traffic in
existing network rules. See the [complete skill workflow](skills/ci-compose-rest/references/api-gateway.md).

REST removal requires explicit `projectResources.removeApiGateway: true` and no
`apiGateway` template, followed by CI Edit → Save. This detaches the gateway
without deleting its OCI resources. Omission alone preserves the deployed gateway. Saving a new Gateway template clears removal intent.
