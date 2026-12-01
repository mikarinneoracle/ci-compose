---
name: ci-compose-rest
description: Manage CI Compose deployments through its local REST API, with selected-configuration OCI access for Container Instances, sidecars, logs, API Gateway HTTP routes, and master-controlled LB/NLB autoscaling.
---

# CI Compose REST

Resolve script and documentation paths relative to this canonical skill/check-out, not the caller's project directory. When used from a separate project, retain access to the CI Compose checkout and identify its path; the repository-discovery loader alone is not a portable skill bundle.

Use this skill only against the locally running CI Compose server. Read `../../LOCAL_REST_ENDPOINTS.md` before selecting an endpoint.

## Scope boundary — enforce this

The CI Compose REST API is the skill's exclusive OCI access path. Never invoke the OCI CLI directly. The skill may use only these CI Compose REST-backed resources:

- Object Storage buckets and objects in the selected configuration's compartment.
- Existing File Storage Service mount targets and exports in that compartment, when needed by a deployment.
- Read-only logs in the selected configuration's `logGroupId`.
- Read-only Autonomous Database, Vault, and Vault Secret names plus OCIDs in that compartment, only to configure the `AdbWallet` and `VaultReader` sidecars.
- Read-only VCN and subnet discovery through CI Compose REST only.
- Deployment-owned API Gateway creation, HTTP route updates through CI Create/Edit/Stop/Restart/Delete in the selected configuration. Dedicated `/api/api-gateway` routes provide status, options and preview only. LB/NLB, Gateway and API deployment deletion is manual in OCI; do not automate that cleanup.
- Master-based LB/NLB automation and upward autoscaling via the selected configuration and the dedicated routes documented in `docs/AUTOSCALING.md`.
- Creation of a generated Resource Manager export stack in that selected compartment after explicit confirmation; no Resource Manager jobs, Apply, stack deletion or arbitrary Resource Manager administration.
- Generated controller IAM preview/setup only through the dedicated master policy routes, with explicit authorization to create that master-specific dynamic group and policy. Arbitrary IAM operations remain outside this skill.

Do not use any OCI CLI command or a CI Compose endpoint for any other OCI service. In particular, do not access or change Compute, IAM beyond the generated master-controller policy setup, Resource Manager beyond the generated export-stack flow below, Functions, Kubernetes, Database resources beyond the allowed name/OCID listing, or Vault and Secret resources beyond the allowed name/OCID listing. Never retrieve Secret contents. Networking may be listed only through the REST endpoints below, and networking resources must never be changed. Do not create, alter, or delete FSS infrastructure; use existing mount targets and exports only.

When a request is outside this boundary, do not call an OCI command or API. Reply: `Blocked: CI Compose skills are restricted to Container Instance deployments, Object Storage, existing FSS, logs, sidecar-only ADB/Vault/Secret name and OCID discovery, configuration-owned API Gateway HTTP routes, and read-only VCN/subnet discovery in the selected configuration scope.`

## Establish the selected scope

1. Confirm the local server with `GET /api/health`.
2. Load the selected shared configuration with `GET /api/configs` and `GET /api/configs/:configId`.
3. Resolve the tenancy with `GET /api/oci/config/tenancy`, then discover available targets only with `GET /api/oci/compartments?tenancyId=<tenancyId>`. This lists active, accessible compartments recursively.
4. Require the user to select one returned compartment. Use only that configuration's `compartmentId` for Object Storage, FSS, and Container Instance requests. For log reads, require the configuration's `logGroupId`; do not read another log group.

If the user selects a different returned compartment, update the shared configuration with `PUT /api/configs/:configId` and its latest revision before making scoped calls. Use the resulting `configId` for every scoped discovery endpoint and the configuration's compartment for the deployment. Never infer a compartment or log group from a similar name. Do not reveal OCI private keys, config contents, or other secrets.

Dedicated group and API Gateway endpoints resolve credentials and region from `configId`. Generic OCI endpoints may require the selected configuration's `region`, `profile` and `configPath` as documented in `LOCAL_REST_ENDPOINTS.md`; do not assume `configId` alone selects those values. Do not fall back silently to another profile, region or compartment.

When preparing configuration settings, read `/api/oci/config/region` with the selected CLI file/profile and use that explicit region. The UI Region dropdown is populated from this entry and cannot be edited manually. If missing, ask the user to add `region=<region-id>` to that existing CLI profile and Refresh; do not invent a default region. Refresh region before regional subnet/log discovery.

## Networking discovery

Use CI Compose REST, never OCI CLI, to choose or verify deployment networking in the selected compartment:

- `GET /api/oci/networking/vcns?compartmentId=<compartmentId>` lists VCNs.
- `GET /api/oci/networking/vcns/:vcnId` retrieves one VCN.
- `GET /api/oci/networking/subnets?compartmentId=<compartmentId>&vcnId=<vcnId>` lists a VCN's subnets.
- `GET /api/oci/networking/subnets?compartmentId=<compartmentId>&subnetId=<subnetId>` retrieves one subnet.

Use the selected or configured subnet in the deployment payload. These calls are discovery-only: do not create, modify, or delete VCNs, subnets, route tables, network gateways, security lists, or NSGs. The separate API Gateway service is allowed only through its dedicated configuration-scoped workflow below.

## Shared configurations

Use `GET /api/configs` to list shared UI/API configurations, then `GET /api/configs/:configId` to retrieve one. Create a configuration with `POST /api/configs`; update it with `PUT /api/configs/:configId` and the `revision` returned by GET. The shared configuration contains no OCI secrets.

Treat `projectResources` in the selected configuration as the UI's shared deployment definition. When Codex creates or changes a deployment, update `projectName` and the matching `projectResources.ports`, `projectResources.volumes`, and `projectResources.fileStorages` in the same configuration. This is mandatory, not a best-effort UI enhancement. For an FSS definition, include at least `name`, `mountPath`, `mountTargetId`, `exportId`, `subnetId`, and `isEncryptedInTransit`. Preserve every other project resource, including `autoscaling`, `removeAutoscaling`, `apiGateway` and `removeApiGateway`, when updating a configuration. This keeps the UI cards consistent with REST-created resources.

For create and update, use this shape:

```json
{
  "name": "my-ci",
  "revision": 1,
  "config": { "projectName": "my-ci", "compartmentId": "ocid1.compartment..." },
  "projectResources": { "ports": [], "volumes": [], "fileStorages": [] }
}
```

`revision` is required only for `PUT`. A `409 CONFIG_CONFLICT` means another UI or skill update won; fetch the configuration again, merge intentionally, and ask before retrying. Do not overwrite a `409 CONFIG_EXISTS` configuration without confirmation.

## Container Instance deployment tags

For every new or replacement deployment, build `freeformTags` exactly as the CI Compose UI does. Attach the same complete tag set to the Container Instance and every container:

- `architecture`: the selected architecture; preserve the existing value on replacement, otherwise use the selected deployment architecture.
- `composeImport`: preserve this tag only when the source deployment was imported from Docker Compose.
- `volumes`: when non-empty, a comma-separated list of `volumeName:mountPath` entries.
- `fileSystems`: when non-empty, a comma-separated list of `fileSystemName:mountPath` entries.
- One tag per exposed container port: key is `encodeURIComponent(displayName).replace(/\./g, '%2E')`, value is its port number as a string. Use the shared `public/js/container-port-tags.js` helper when possible. For example, `Super Jet` uses `Super%20Jet`. Keep the actual `displayName` unchanged; OCI tag keys cannot contain spaces or periods. Read encoded keys first, with the original display name as a fallback for legacy tags.

Build a fresh tag set for a replacement so stale volume, FSS, or container-port tags are removed. Preserve only supported existing tags (`architecture` and, when applicable, `composeImport`).

## Match CI Compose UI behavior

For operations that CI Compose UI supports, use the same data model, discovery order, payload construction, validation, and post-action verification as the UI. This skill's scope boundary and explicit-confirmation requirements remain mandatory.

For a new deployment, derive the display name from the selected configuration's `projectName`; do not invent a different base name. First list Container Instances in the selected compartment, including deleted instances. Match names case-insensitively against `^<projectName>\s*(<number>)$`, select one greater than the highest matched number, and use `<projectName> <nextNumber>`. Use `1` when no numbered deployment exists. For example, after `nginx 1` and `nginx 2`, create `nginx 3`.

For an update, retain the existing deployment display name. Inspect `ciComposeGroup` and `ciComposeRole` first: standalone instances use the create-first replacement workflow below; managed masters use the server rolling job. Replicas cannot be edited independently.

Example calls from the repository root:

```powershell
# Health check
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\skills\ci-compose-rest\scripts\invoke-ci-compose-api.ps1 -Path /api/health

# List OCI CLI profiles
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\skills\ci-compose-rest\scripts\invoke-ci-compose-api.ps1 -Path /api/oci/config/profiles

# List Container Instances in a compartment
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\skills\ci-compose-rest\scripts\invoke-ci-compose-api.ps1 -Path /api/oci/container-instances -Query 'compartmentId=ocid1.compartment...&profile=DEFAULT'
```

```bash
# macOS/Linux: health check
./skills/ci-compose-rest/scripts/invoke-ci-compose-api.sh --path /api/health

# macOS/Linux: list shared configurations
./skills/ci-compose-rest/scripts/invoke-ci-compose-api.sh --path /api/configs

# macOS/Linux: update a configuration from a JSON file
./skills/ci-compose-rest/scripts/invoke-ci-compose-api.sh \
  --method PUT --path /api/configs/<configId> --body-file /path/to/config.json
```

For PowerShell use `-Query 'key=value&other=value'`, `-QueryJson`, `-BodyJson`, `-BodyFile`, and `-BaseUrl`. For Bash use `--query`, `--body-json`, `--body-file`, and `--base-url`. Use a non-default base URL only when CI Compose was launched with a non-default `PORT`.

## Create and update deployments

First identify whether the target is standalone, a managed master, or a replica from its actual tags. Do not infer roles from display names. The standalone replacement instructions in this section apply only to standalone instances. For managed masters, follow **Managed master updates** below; never manually delete the original or clone managed tags/controller containers.

There is no in-place deployment update. Match CI Compose UI behavior:

- **Create:** complete the input preflight below, validate the complete payload, show the target compartment, Container Instance name, resources, FSS mounts, and tags, then obtain explicit confirmation before `POST /api/oci/container-instances`.
- **Update:** first retrieve the existing Container Instance. Build, validate, and show the complete replacement payload and its tags. For standalone replacements include `replacesInstanceId` identifying the original, so the server preserves and rebinds its Gateway. Include selected `configId` on Create/Edit and lifecycle calls. Explain that the replacement is created first with the same display name while the original remains running. Obtain explicit confirmation before making changes. Then fetch the selected configuration's latest revision and persist the exact replacement `projectResources` with `PUT /api/configs/:configId` **before** `POST /api/oci/container-instances`, so the UI reflects the planned replacement before the OCI deployment changes. If this configuration save conflicts or otherwise fails, stop and leave the original untouched. If the create request fails after the configuration save, leave the original untouched and report that the UI reflects the intended replacement while the current deployment remains in place. HTTP 202 with `replacementOperation` means the server owns completion: it waits only for the replacement CI to be ACTIVE, then deletes the original. Gateway provisioning is independent and must not block that deletion. Return after acceptance; do not wait for resource readiness or send a second Delete. The main-page CI list shows progress. For a requested status check, use `GET /api/replacements?configId=...`. Browser closure/refresh does not interrupt the persisted operation. A failed/inactive replacement CI retains the original; report server-log diagnostics without blindly creating another replacement.

For a standalone delete request, always ask an explicit `Are you sure you want to delete <instance name>?` confirmation before calling `DELETE /api/oci/container-instances/:instanceId`.

Standalone Restart/Stop does not apply edited deployment settings. Managed Restart may refresh images at the existing references through the rolling path described below; configuration and environment changes require master Edit → Save. Managed deletion uses the confirmed group job, never the standalone replacement/delete sequence.

Before any deployment containing `OCI_FSS_FILE_SYSTEM`, use only the allowed FSS discovery routes to confirm the selected export is active and read-write, the mount target is active, and the payload contains matching mount target, export, subnet, and `volumeMounts` values. If these checks cannot be completed within the allowed scope, stop and report the missing information.

### New deployment input preflight

Ports are optional, but an omitted port must be an explicit decision. When no port is supplied, retrieve the selected subnet with `GET /api/oci/networking/subnets?compartmentId=<compartmentId>&subnetId=<subnetId>`. Ask whether the deployment needs an exposed port unless the subnet is explicitly confirmed private by the user or its response has `prohibitPublicIpOnVnic: true`. The user may then leave ports empty; do not infer a port.

Inspect every selected sidecar and require its non-placeholder inputs before payload validation. Stop and list the missing values instead of creating a partial deployment:

- `OsReader`: `os_bucket`.
- `VaultReader`: `secret_ocid`.
- `LogWriter`: `log_ocid`, `log_file`, and `log_header`.
- `AdbWallet`: `adb_ocid` and `wallet_password`.

The sidecar defaults `data_path`, `reload_delay`, `wallet_path`, and `secrets_file` may be retained unless the user requests a change. Never accept placeholder text such as `***put here ...***` as a value.

## Sidecar discovery and required inputs

For `AdbWallet`, use `GET /api/oci/database/autonomous-databases?configId=<configId>` to show each database `displayName` and OCID. Use the selected database OCID as `adb_ocid`; do not retrieve or create a wallet. The user must provide the `wallet_password`; retain the default `wallet_path` unless they request another path.

For `VaultReader`, use `GET /api/oci/key-management/vaults?configId=<configId>` to show each vault `displayName` and OCID. After the user selects a vault, use `GET /api/oci/key-management/secrets?configId=<configId>&vaultId=<vaultId>` to show its active `secretName` values and OCIDs. Use the selected Secret OCID as `secret_ocid`. This endpoint returns metadata only: never retrieve, display, or otherwise handle Secret contents. Retain the default `secrets_file` path unless the user requests another path.

For `OsReader`, select a bucket in the selected compartment with the REST bucket endpoint and list its files with `GET /api/oci/object-storage/objects?configId=<configId>&namespace=<namespace>&bucketName=<bucketName>`; set `os_bucket` only after this check. Keep `data_path` and `reload_delay` at their UI defaults unless the user requests changes. For `LogWriter`, discover the available log names and OCIDs with `GET /api/oci/logging/logs?configId=<configId>` and require the user to select one. The route is limited to the selected configuration's `logGroupId`. Use the selected OCID as `log_ocid`, then set `log_file` and `log_header`.

## Object Storage, FSS, and logs

For Object Storage, operate only on buckets and objects in the selected compartment through REST; discover the namespace and existing bucket first. For FSS, use only existing mount targets and exports in the selected compartment through REST. For logs, use `GET /api/oci/logging/logs/:logOcid` or `GET /api/oci/logging/test-search/:logGroupId` only when the requested group matches the selected configuration's `logGroupId`.

Use `scripts/invoke-ci-compose-api.ps1` on Windows or `scripts/invoke-ci-compose-api.sh` on macOS/Linux for local REST calls. Report OCI status codes and errors concisely.

## API Gateway HTTP backends

Read [the API Gateway workflow](references/api-gateway.md) when configuring HTTP
routes or operating a CI with a gateway. `projectResources.apiGateway` is a saved
template, like LB settings. There is no separate deploy/apply endpoint or button.
Use dedicated `/api/api-gateway`, `/options` and `/preview` reads/preview with
`configId`; actual resource changes happen through CI Create or Edit → Save and
the existing confirmed lifecycle operations. Preserve other project resources.
Backend templates must match the selected configuration name/groups, or select
`CURRENT_DEPLOYMENT` with a configured port. The server binds routes to the new
CI (or the stable owned LB when load balancing is enabled).

Stop retains front doors, drains LB backends and makes Gateway routes return 503.
Restart restores routes/traffic. Delete removes CI/group instances and retains
LB/NLB, Gateway and API deployments for manual cleanup in OCI. Never delete/adopt arbitrary
API Gateway resources or call generic gateway/IAM/network administration APIs.
A configuration save or CI create response is not proof of ACTIVE gateway routes;
report the selected-scope operation status and errors.

## Master controller and load balancing

The current UI uses the shared dynamic group policies in **Policies Setup**, including LB/NLB rights without master-specific WHERE conditions. Deployment does not create per-master IAM resources; the retired `automatePolicies` flag is ignored. Dedicated controller-IAM REST endpoints below are legacy administration paths only, not the normal deployment workflow.

Read `../../docs/AUTOSCALING.md` before operating this feature. `projectResources.autoscaling` is the shared template. Save it with the latest revision before creating a master; include `configId` and the exact reviewed `autoscaling` settings in the create request. Load balancing can be enabled with `scaleOutEnabled: false` for a one-master LB/NLB deployment. Preserve the normal project ports/volumes/FSS model.

Before creation, show the automatically injected controller image, new group-owned LB/NLB and listener/backend mapping, readiness path, replica bounds, signal/threshold/cooldown. Do not offer arbitrary existing-LB adoption. Verify that a public LB uses a public subnet through scoped REST discovery; never open ports or modify network rules. When automatic scale-out is enabled, explain that mutable image tags can produce newer replicas than existing members; prefer immutable version tags/digests for consistent application versions. Obtain explicit confirmation covering those automated actions. The approved runtime controller may create children within those bounds without per-child chat confirmation. This does not authorize the agent to create arbitrary resources, change networking or broaden IAM.

Use dedicated REST routes for live status, deployment configuration and confirmed group operations. Do not use legacy pause/resume, Add replica, single-child scale-down or disable endpoints for runtime groups. Children contain every application container and sidecar from the master, including LogWriter, except the controller. Let the server build these templates; do not manually copy group/controller tags or containers. Runtime state is discovered from OCI resources and reserved tags, not Object Storage.

### Managed master updates

Read `../../docs/ROLLING_UPDATES.md`. Fetch the scoped master `/autoscaling/configuration` and live status before building a replacement. Save reviewed `projectResources` with the latest revision, then POST `/api/oci/container-instances?configId=...` with the application/sidecar payload and `redeployMasterId`. Omit managed tags and the controller; the server injects them. To apply saved bounds/drain settings, include matching `autoscalingBounds: {minReplicas,maxReplicas,scaleOutEnabled,drainSeconds}`; for saved measurement/cooldown changes include matching `autoscalingPolicy: {signal,cooldownSeconds}`. Existing LB/network/listener/readiness settings are retained. Merely changing the saved card does not change a running group.

The response queues a job (202); it does not mean the deployment is ready. The server drains/deletes/recreates the master once and processes replicas sequentially with health checks. Follow the returned job through the selected-scope progress endpoints; never issue a separate DELETE, stop or master-tag write. Explain ephemeral-data loss, possible IP changes and interruption when no healthy serving peer is available. Do not promise uninterrupted traffic from lifecycle/health checks alone.

Duplicate is only supported for standalone deployments; do not offer it for managed groups. Resource Manager export is available through a stable runtime master; replicas and retired masters cannot export independently. Standalone export is unchanged.

For managed export, GET the scoped master `/autoscaling/terraform-export` and review its summary, selected configuration revision and ownership notes. It exports the live master application/sidecars plus saved LB/scaling settings, creating an independent Terraform baseline at the configured minimum; it does not adopt source resources. With explicit export authorization and the configuration unchanged, POST `/api/oci/resource-manager/stacks?configId=...` using the returned `terraformConfig`, `terraformFileName` and `configurationRevision`, selected compartment, display name and description. This creates the stack only: never call Plan/Apply or job endpoints. Explain that extra controller-created replicas are outside Terraform state, CI Compose replacements cause Terraform drift, and complete cleanup requires group Delete before Terraform destroy. The artifact includes application environment values; do not print those values in chat.

Controller IAM preview is read-only. Before the policy POST, show the returned exact-master rule and statements and obtain explicit confirmation; send `confirm: true`. Automatic per-master IAM setup during creation is retired; do not request or assume it. Do not call the generic IAM routes or OCI CLI. Existing conflicting policies/groups must not be overwritten. Network creation/modification and FSS infrastructure creation remain outside this skill. Whole-group deletion is permitted only through the dedicated selected-scope group-operation route after explicit confirmation of the previewed group targets.

Master Delete in CI Compose 2.0 removes the master and replicas; LB/NLB and Gateway resources remain for manual cleanup in OCI. Preview with `GET /api/oci/container-instances/:masterId/autoscaling/operation-plan?configId=...&kind=delete`, show the master, children and LB/NLB, obtain explicit confirmation, then POST `/autoscaling/operations` with `{kind:"delete", confirm:true, planToken}`. Do not use generic Delete or the retired preserve-children query parameter. Scale down uses the same preview/confirmed-job flow with `kind:"scaleDown"`, targeting the deployed minimum. Both return resumable scoped jobs; do not manually delete child resources as implicit cleanup. IAM and external persistent storage are retained.

To remove autoscaling while retaining the application, persist the reviewed configuration without autoscaling and with `projectResources.removeAutoscaling:true`, then use master Edit → Save with `removeAutoscaling:true` after confirming replacement and group removal. The server validates scope and saved intent and performs the readiness/checkpoint workflow. Absence of an autoscaling template alone does not authorize removal. New enabled templates clear that intent.

Runtime groups use immutable master tags and controller memory. UI snapshots and operation recovery live under `.ci-compose/`, outside shared configuration revisions. The server stamps a completed group revision once on the LB/NLB; it never updates master tags to release an operation. Apply configuration changes through master Edit → Save. There is no Actions or Dismantle UI. Observe explicit authorization before any OCI mutation.


### Group Stop and Restart

Preview `/api/oci/container-instances/:masterId/autoscaling/operation-plan?configId=...&kind=stop|restart`. Show the returned targets and restart mode, obtain confirmation for that plan, then POST `/autoscaling/operations?configId=...` with `{kind,confirm:true,planToken}`. A changed plan requires a fresh review; do not blindly resubmit a 409. Generic individual Stop/Restart/Delete are prohibited for all managed members.

- **Stop:** controller first, then all replicas. LB/NLB and Gateway remain allocated; LB backends are drained and Gateway routes return 503. Service is stopped.
- **Restart, `restartMode: rolling`:** all members and the owned LB are ACTIVE. The `2.0.2` controller includes the required maintenance support and must be applied through Edit → Save before this restart workflow. The controller acknowledges an operation marker on the LB; scaling pauses, members drain/restart/pass health checks one at a time, then scaling resumes. IDs/configuration are retained; temporary LB maintenance/drain changes are expected. Image references stay the same but mutable-tag contents may refresh. Ephemeral data is lost. Do not use this to apply edited environment/configuration values.
- **Restart, `restartMode: power`:** stopped/mixed-state groups or no ACTIVE LB. Controller-first stop, replicas-first/master-last start. Explain service interruption; this is not a rolling image-refresh guarantee.

### Progress and recovery

Every progress request requires the selected `configId`. GET `/api/autoscaling/rolling-updates/:jobId` until terminal status, reporting phase/error and final scoped membership/backend health. Use the returned job even while the old master is absent. A server/UI restart does not cancel the job; preserve `.ci-compose/` checkpoints. Never edit checkpoint files or clear maintenance tags manually.

On failure, inspect the job and actual resources before suggesting Resume. After correction and authorization, POST the same job's `/resume`. Cancel is available only when the server reports `canCancel`; POST `/cancel` only when requested. It may clear that job's owned LB pause marker for a failed pre-drain restart. Do not assume cancellation is read-only or allowed after resource changes. A 409 indicating another job owns the group must be resolved through that job, not bypassed by another create/update.

For the separate-project PHP acceptance run, use [the agent checklist](../../docs/CODEX_PHP_ACCEPTANCE.md). That cloud test is separate from local regression checks and requires explicit selected-scope deployment authorization.
