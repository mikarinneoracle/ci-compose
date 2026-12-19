# Master controller: load balancing and upward autoscaling

This feature runs a dedicated `CIComposeAutoscaler` container in the **master Container Instance**. The master also serves application traffic. Children contain the application and its ordinary sidecars, never the controller. OCI resources and tags are the source of truth; there is no Object Storage state dependency and the local CI Compose server is not required after deployment.

Two modes are available in the main page's **Auto-scaling** configuration card:

- **Load balancing only**: create the deployment’s own OCI LB/NLB, register the master after readiness, and maintain the backend. No child creation, latency queries or scale-out actions.
- **Automatic scale-out**: the same load balancing plus a configurable maximum and response-time policy. One child is created at a time. Scale-down is manual and explicitly confirmed; the runtime controller never deletes Container Instances.

```mermaid
flowchart LR
    Clients --> LB[OCI LB or NLB]
    LB --> Master[Master: app and ordinary sidecars]
    LB --> Child[Child: app and ordinary sidecars]
    Master --- Controller[Controller container in master]
    Controller -->|Query resources and tags| OCI[OCI APIs]
    Controller -->|Create child| Child
    Controller -->|Register private IP and port| LB
```

## Configuration and deployment

1. Save/select a shared configuration with the target region and compartment. Configure the application's port, volumes and optional FSS normally.
2. Open the main page's **LB and Auto Scaling → + Add** box. Select **Enable Load Balancing**. Automatic scale-out is enabled separately with **Enable automatic scale-out**. Select the backend port from the configuration’s ports; no application container name is required. The port must be assigned to a container in the deployment.
3. Choose OCI LB or NLB, its name, listener, visibility and one existing subnet. The backend set name is derived from the shared configuration name, converted to allowed characters and limited to 32 characters. The subnet list is fetched with OCI CLI using the selected shared configuration’s profile, region and compartment; the saved LB subnet or configuration default subnet is selected when available. OCI CLI must be installed on the server. The controller discovers its own balancer using `ciComposeGroup`, creates it if missing, and reconciles the group’s backend set, readiness policy and listener. New configurations cannot adopt an arbitrary existing LB/NLB OCID. Each new master deployment receives a new group UUID.
4. Enter the controller image `mikarinneoracle/ci-sidecar-autoscaler:2.0.3`. The single version tag contains amd64 and arm64 variants. The controller is injected automatically; do not add it from the ordinary sidecar gallery or copy it manually.
5. Configure an HTTP readiness endpoint, select its port from the configuration’s ports, expected status and timeout. For TCP/UDP applications this is a separate application readiness endpoint. HTTP probes require HTTP-accessible backends; HTTPS listener/certificate management and HTTPS-encrypted backend probes are not implemented.
6. Optionally enable automatic scale-out and select its signal and maximum replica count. Configure minimum and maximum instances, including the master. The controller creates the minimum immediately. With automatic scale-out disabled, the group starts at its minimum and does not grow based on load. Set minimum 2 or more for updates with a serving peer. Configure the rolling update drain time (default 30 seconds).
7. Configure the shared dynamic group and its policies through **Policies Setup** before deployment, then save the configuration. Deployment does not create master-specific IAM resources. For an existing deployment without a controller, open its details and use **Edit → Save**: review the notice and confirmation to create a replacement master with the controller, then delete the original instance. IP addresses may change and ephemeral data is lost. If replacement creation fails, the original is retained. This does not wait for LB readiness or IAM propagation before removing the original. For a new deployment, review the full deployment summary and create the master through **Create**. For an existing master, **Edit → Save** queues a server-side rolling update of the master and replicas. Each backend is drained and each replacement must become healthy before the next member is removed. Saved instance bounds, scale-out enablement, scaling signal/probe, cooldown and drain time apply only through this Save. A progress dialog follows the operation. The master is deleted before its replacement is created; healthy replicas serve during this interval. See [Rolling application updates](ROLLING_UPDATES.md) for fixed-size groups, resizing, availability requirements and failure recovery.
8. Wait for IAM propagation, LB provisioning and readiness. Open Load Balancer Details by clicking the LB row for live status, listener/readiness settings, shape, IP link and backend health. Scale down to minimum is located there; deployment details contain only CI/container information and the master's normal controls. **Delete** removes the master and replicas after target confirmation; LB/NLB and Gateway resources require manual cleanup in OCI. **Scale down to minimum** appears above the deployed minimum; there is no Actions popup. Remove the saved LB and Auto Scaling configuration, then master Edit → Save, to return to a standalone application. The right-side LB and Auto Scaling card reflects saved configuration (LB enabled and scale-out ON/OFF). A separate Load balancer panel below the deployment list uses the same row/table styling and state badges as the CI deployment list: State, Name, IP Address and Backends. Its status follows the LB/NLB lifecycle independently of backend health. It has no minimize button or scale-out badge. It appears only for deployed groups, retains clearly marked last-known data on temporary read failures, and clears on configuration changes. Main-page settings do not silently change running groups: instance bounds, scale-out enablement, scaling signal/probe, cooldown and drain time apply through master **Edit → Save**. Other existing group settings are retained.

New deployments use process-local controller state and immutable master tags. Polling and state changes do not write Container Instance metadata. CI Compose persists UI snapshots in `.ci-compose/runtime.json` and rolling jobs separately. Master Edit → Save drains/deletes/recreates the master once, with no stop, pause, retire or release-tag update. A static revision/startup condition coordinates the new controller with the updated members. See [current rolling-update design and compatibility](ROLLING_UPDATES.md).

Legacy deployments without `stateMode: runtime` retain the older tag-state implementation until their next replacement. The legacy CAS tests and historical release notes below describe that compatibility path, not the current version-2 update engine.

`LB_CREATE` means the controller is about to request LB creation, after its operation token has been durably saved. Without a discovered LB OCID, the UI says the LB has not yet been created or discovered, rather than claiming it is creating. The last error code and scheduled retry are logged immediately and become visible in the UI after a subsequent successful metadata write. While metadata writes themselves are failing, consult the controller log for the latest error; the UI can only show the last persisted state.

The master uses restart policy `ALWAYS` so the controller can recover after process exits. Budget 0.5 GB RAM and 0.25 vCPU for its limits within the selected instance shape. Resource limits do not create dedicated hardware reservations; leave application headroom. Children use the master's shape, AD/FD, networking and application/sidecar configuration, with newly allocated **private** VNIC addresses. Use immutable application image digests for reproducible replicas. Image pull credentials returned in masked form cannot be reconstructed: masters using explicit `imagePullSecrets` are not supported as replica templates.

Child names use the complete master deployment name (`nginx 1 auto-scaled 1`, `nginx 1 auto-scaled 2`, ...), checking all listed instances, including deleted instances. Membership is determined by group tags, never by display-name similarity. Replicas show a notice directing application edits and scale-down to the master instead of individual management buttons. Master Edit → Save uses a dedicated replacement path; ordinary duplicate/restore paths refuse to copy managed group metadata or controllers. Master Edit → Save performs a rolling update; automatic master failover remains outside this version.

## Group Stop and rolling Restart

Runtime-mode masters expose **Stop group** and **Restart group**. Both require selected-scope preview, confirmation and an unchanged plan token. Individual managed-member power endpoints are rejected. Standalone gateway deployments use their scoped CI lifecycle operations.

For an all-ACTIVE group with an ACTIVE owned LB/NLB, Restart is a rolling restart. The server writes `ciComposeMaintenance=restart:<jobId>:requested` on the LB; the updated controller acknowledges `:paused` only after its previous reconciliation tick has finished. While that marker exists, the controller performs no reconciliation or scale-out. The marker also pauses a newly restarted controller. These are operation-level writes, not a renewable lease; no master metadata is updated.

The server drains the master and then each replica one at a time, waits the configured drain interval, performs checkpointed stop/start, clears the drain flag and waits for readiness/backend health before continuing. A healthy serving peer is required before taking a member out of a multi-instance group; a single-member group has an interruption. IDs, deployed environment/image references, LB IP and listener are retained. Refreshing a mutable tag may fetch new image contents; changing the tag/digest or environment requires Edit → Save. OCI stop/restart loses ephemeral storage. After final health checks the maintenance tag is cleared, scaling measurements reset and cooldown restarts. Failure preserves the pause; Resume adopts already accepted power actions rather than repeating completed cycles.

Existing groups first need master Edit → Save with the `2.0.2` controller that includes maintenance acknowledgement (introduced in `0.1.1`). Without acknowledgement no member is drained/stopped. A failed rolling-restart preflight can be cancelled before any drain/power step: only its own maintenance marker is cleared, and the group lock is released. A foreign maintenance owner, changed resource ownership or missing ETag fails closed. LB/NLB maintenance updates use the service-specific version ETag; drain/undrain preserve other backend attributes.

Stop group stops the controller first, then all replicas, and drains their owned LB backends. Gateway routes, when configured, return 503. Gateway/LB resources remain allocated. Restart of a stopped/mixed-state group, or without an ACTIVE LB, retains the coordinated power path (replicas first, master last). Persisted power jobs retain their fences and remain resumable; stopped-backend drain checkpoints are idempotent. All operations require runtime-mode groups; legacy groups upgrade through Edit → Save. Tests exercise scope, pause acknowledgement, healthy peers, drain/power ordering, lost responses and restart recovery; selected-scope OCI acceptance of rolling restart is pending.

## Resource Manager export and standalone-only Duplicate

**Save in Resource Manager** is in the **Load Balancer Details** footer beside Scale down, and is also available on stable runtime-mode masters, including LB-only masters. Busy or stale groups disable the LB-modal button. It generates an independent copy from the live master application/sidecars/mounts and saved configuration's LB/scaling settings. A new group ID and revision are generated by Terraform, not copied from the source. The initial instance count is the saved minimum, including the master; extra runtime replicas are not snapshotted. The controller is injected once on the master, with a reference to the new Terraform-created LB. Baseline replicas and the listener exist before the master/controller starts. All replicas include sidecars except the controller.

Terraform manages the baseline instances, LB/NLB, backend set and listener. Backend membership is provider-computed and managed by the controller. Additional autoscaled replicas remain outside Terraform state. Do not alternate CI Compose replacement/deletion and Terraform Apply on the same exported copy: Terraform can recreate missing baseline resources. Apply is not a rolling update. For complete cleanup, use CI Compose group Delete first, then manually remove retained LB/NLB and Gateway resources (or use Terraform destroy for resources Terraform owns); Terraform destroy alone does not remove controller-created extra replicas. Existing subnets, NSGs, logs, IAM and FSS are referenced, not created or deleted. No SSL/TLS or network security-rule changes are introduced.

The export creates only a Resource Manager stack containing `main.tf.json`; it never invokes Plan/Apply or adopts the source resources. Application environment variables are included; protect stack/state access. Scoped preview rejects busy/legacy/unstable masters, missing saved LB definitions and masked image-pull credentials. The UI checks the selected configuration/revision and asks for confirmation before creating the stack. Local regression suite: 207 passed. Generated LB, NLB and existing-FSS configurations passed `terraform validate` with OCI provider 9.8.0. Cloud Plan/Apply acceptance remains pending.

Duplicate is only available for standalone deployments. Replicas and retired masters cannot export independently. Standalone export remains available.

## Recovering when the initial LB/NLB was never created

Symptoms: the master is ACTIVE and contains `CIComposeAutoscaler`, but the Load balancer row stays Pending with no IP. Controller logs report an LB creation failure, for example `Private subnet ... is not allowed in a public loadbalancer`. A subsequent master **Edit → Save** may stop with `An active owned LB/NLB is required before editing the group`.

The saved configuration and deployed controller settings are separate. Correcting the subnet in the configuration card does not change the existing controller's environment. Normal rolling updates retain the group's existing LB settings and require an active owned LB. **Cancel update** releases the stopped operation; it does not apply the corrected configuration or remove the controller.

Recover through a standalone deployment:

1. Open the Load balancer row. If the update stopped during read-only preflight, select **Cancel update** and confirm. The button is available only before any resource changes. If a new Save attempt has stopped again, cancel that latest attempt too. For an operation that already changed resources, use its error-specific recovery and **Resume update** instead.
2. Note the intended LB settings, then remove the saved configuration using the trash button on **LB and Auto Scaling**. The card shows **Configuration removed. Apply with master Edit → Save.** Keep the configuration removed until step 3 completes.
3. Open the master and select **Edit → Save**. This creates an ACTIVE standalone replacement with the application containers and sidecars, then removes the old master/controller and any replicas. An absent LB is skipped. Wait until the operation completes and the standalone deployment is ACTIVE.
4. Select **+ Add** on **LB and Auto Scaling** and recreate the corrected settings. For a public LB/NLB, select a **Public** subnet; a private LB/NLB may use a private subnet. Save the configuration.
5. Open the standalone deployment and select **Edit → Next**, review the summary including the automatically added controller, and **Save**. Wait for the new master, balancer IP and healthy backends.

Do not skip the configuration removal and standalone Save in steps 2–3. Re-adding the configuration before that Save starts another ordinary rolling update and can hit the same missing-LB check. Replacement IPs may change and ephemeral data is lost; this recovery does not promise uninterrupted service. Do not manually edit group tags or delete individual replicas.

See [rolling-update recovery](ROLLING_UPDATES.md#recovery-before-the-first-resource-change-2026-11-03) for cancellation/checkpoint safeguards. Whole-group **Delete** remains the separate option when the application is also to be removed, after reviewing and confirming its targets.

## Manual scale-down and group deletion (CI Compose 2.0.0)

See [Rolling updates and group lifecycle](ROLLING_UPDATES.md) for the full flow, confirmation targets, checkpoint recovery and upgrade requirements. Delete removes the master and replicas. LB/NLB and API Gateway resources are retained for manual deletion in OCI. Scale down removes all excess children to the **deployed** minimum while retaining the master and LB. Removing the saved settings followed by master Edit → Save creates a standalone application and removes the old master/replicas; the LB/NLB remains allocated for manual cleanup. A local removal-intent flag distinguishes an intentional removal from an empty template. There are no Actions or Dismantle UI controls.

These operations use the selected local profile's existing permissions, validate compartment/group ownership and use resumable local files. They never update the master tags. Cancellation does not mutate OCI. Changing only a saved template does not change the running group. There is no automatic scale-down; load can trigger scale-out again after a manual reduction.

## Networking

Use public LB/NLB subnet(s) with private Container Instance subnets where possible. All LB/NLB and instance subnets must already exist in the selected compartment/region and have suitable connectivity; this feature does not create or modify VCNs, subnets, NSGs, security lists or gateways. The configuration form selects exactly one subnet for either LB or NLB. Select a subnet appropriate for the LB service and region.

The operator manages NSG associations in OCI. Once the CI Compose load balancer is `ACTIVE`, attach existing NSGs from its VCN in the OCI Console under **Network security groups → Edit**, or use `oci lb nsg update` for an LB or `oci nlb network-load-balancer update-network-security-groups` for an NLB. The CLI update takes the full list of NSGs to associate, including any you want to keep. Subnet security lists and the attached NSGs contribute to the effective security rules. [OCI security rules](https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm) · [LB CLI reference](https://docs.oracle.com/en-us/iaas/tools/oci-cli/latest/oci_cli_docs/cmdref/lb/nsg/update.html) · [NLB CLI reference](https://docs.oracle.com/en-us/iaas/tools/oci-cli/latest/oci_cli_docs/cmdref/nlb/network-load-balancer/update-network-security-groups.html)

Permit client-to-listener traffic, LB-to-backend and health-check traffic, and controller-to-backend HTTP probes. Private replicas also need image registry and OCI API egress (appropriate NAT/service gateway paths). The master needs access to the Container Instances, VNIC, LB/NLB and optionally Monitoring APIs. Only the configured application endpoint is exposed through the LB; controller/ordinary sidecars have no listeners added automatically. A new NLB disables source/destination preservation and backend source preservation to avoid introducing transparent-mode routing requirements. Existing NLB routing/security configuration remains the operator's responsibility.

The current model maps **one backend port per group** to one backend set. Multiple exposed ports elsewhere in CI Compose continue to work normally, but additional LB listeners/backend sets must be configured separately.

## Response-time policy

Default policy when automatic scale-out is enabled:

| Setting | Default |
| --- | --- |
| Minimum/maximum including master | 1 / 4 |
| Source | `httpProbe` |
| Mean response-time threshold | 500 ms |
| Measurement window | 60 seconds |
| Consecutive breached windows | 3 |
| Cooldown after a child is serving | 300 seconds |
| LB-metric minimum requests/window | 60 |
| Child/LB startup timeout | 600 seconds |
| Probe timeout | 5000 ms |
| Readiness timeout | 3000 ms |

`httpProbe` issues a side-effect-free HTTP GET to the configured path on each serving backend about every ten seconds and measures response-header time. Redirects are not followed. A window needs adequate samples. Probe failures, gaps after an outage, unhealthy members and missing/stale metrics reset the sustained-overload decision rather than causing unbounded scaling. Select a representative application path; an inexpensive `/ready` endpoint may remain fast while application work is overloaded.

`lbMetrics` is available only with an HTTP OCI LB listener. It reads complete one-minute `oci_lbaas.responseTimeHttpHeader` and `httpRequests` buckets for the configured backend set. The response value is a **mean**, not p95. The controller logs measured results; sample history remains in controller memory. A minute is evaluated only once, with a minimum request count. NLB uses `httpProbe` because HTTP latency is an application-layer measurement. An existing LB's dedicated listener/backend set must match the declared protocol.

Health checks decide where traffic may go. Slow representative responses decide whether to add capacity. A new child is not registered before its readiness check succeeds; scaling completes only after LB backend health becomes `OK`. Only one pending child is allowed, and creating, inactive, failed and deleting members count toward the maximum until deleted. Pausing prevents subsequent controller mutations; a request already submitted to OCI may still finish.

## OCI metadata, concurrency and recovery

Newly created/replaced masters use runtime mode. Immutable master tags contain `ciComposeGroup`, `ciComposeRole`, `ciComposeRevision`, `ciComposeOperation` and the compact `ciComposeConfig` settings summary. Children carry identity/revision/operation tags. All are supplied during CREATE; the new controller does not update master or child tags.

The LB/NLB has the group UUID and, after a rolling update finishes, a completed group revision. This revision is written once by the server with ETag/If-Match and allows controller restart after manual scale-down. It is not a heartbeat, lease or per-poll state write.

Controller sample windows and transient state live in memory. Stable per-revision creation tokens and OCI discovery recover accepted resources. UI snapshots and operation checkpoints live under `.ci-compose/`; do not remove that directory during an active operation. Empty local templates can recover settings from immutable master tags and the controller specification. One controller/operator workflow is expected per group; no remote distributed lease is used. Old deployed specifications without runtime mode retain legacy control/pending/endpoint metadata behavior until master Edit → Save replaces them. Updating the image or restarting alone does not rewrite that specification.

If the master is stopped or lost outside these flows, its controller stops; existing LB and children can keep serving. Automatic master failover is outside this version. Direct OCI edits/deletions can require manual backend reconciliation. The Delete UI instead removes the complete group through the resumable workflow.

## Shared controller and sidecar IAM

The main-menu **Policies Setup** dialog uses one shared dynamic group and one common policy list for sidecars and the controller. Use an existing dynamic group that matches the Container Instances in the selected compartment. There is no separate Auto-scaling policies section, master selector, user-group OCID form or automatic per-master IAM setup during deployment. The retired `automatePolicies` flag is ignored, including when old saved configurations still contain `true`.

The shared list retains its existing CI, networking, logging and application-sidecar permissions, and adds:

```text
Allow dynamic-group <existing-group> to {LOAD_BALANCER_INSPECT, LOAD_BALANCER_READ, LOAD_BALANCER_CREATE, LOAD_BALANCER_UPDATE} in compartment <compartment>
Allow dynamic-group <existing-group> to {NETWORK_LOAD_BALANCER_INSPECT, NETWORK_LOAD_BALANCER_READ, NETWORK_LOAD_BALANCER_CREATE, NETWORK_LOAD_BALANCER_UPDATE} in compartment <compartment>
Allow dynamic-group <existing-group> to read metrics in compartment <compartment>
```

These statements have no WHERE condition and apply to every matching group member, including replicas. They do not add whole-LB/NLB deletion rights. Existing broad policies can independently grant further permissions. The controller does not modify security lists or NSG rules. Resource principal identity is shared by containers inside the same Container Instance.

The selected OCI user profile remains responsible for initial deployment and user-requested actions such as restart, manual scale-down and group deletion. Its user permissions are separate from resource-principal dynamic-group policies; add the necessary user-group permissions through normal tenancy IAM administration. Deployment no longer needs dynamic-group or policy administration permissions.

Legacy dedicated controller policy REST endpoints remain for compatibility and explicit administration, but the normal UI does not call them. No existing IAM resources are changed or removed by this UI simplification.

## Example saved configuration

Save this under `projectResources.autoscaling` alongside the existing ports, volumes and fileStorages. Region and compartment are derived from the selected shared configuration during validation. Replace the subnet OCID and use an application with a configured `nginx:8080` port mapping.

```json
{
  "enabled": true,
  "scaleOutEnabled": true,
  "automatePolicies": false,
  "controllerImage": "mikarinneoracle/ci-sidecar-autoscaler:2.0.3",
  "minReplicas": 1,
  "maxReplicas": 3,
  "cooldownSeconds": 300,
  "loadBalancer": {
    "type": "lb",
    "backendPort": 8080,
    "backendSetName": "app",
    "create": {
      "displayName": "nginx LB",
      "subnetIds": ["ocid1.subnet.oc1.example"],
      "isPrivate": false,
      "listenerPort": 80,
      "protocol": "HTTP",
      "minBandwidthMbps": 10,
      "maxBandwidthMbps": 100
    }
  },
  "health": { "path": "/ready", "port": 8080, "status": 200 },
  "signal": {
    "source": "httpProbe",
    "path": "/work",
    "thresholdMs": 150,
    "consecutiveWindows": 3
  }
}
```

Set `scaleOutEnabled` to `false` for LB-only mode. To reuse a balancer, replace `create` with `id` and set `protocol` (`HTTP`, `TCP`, or `UDP` for NLB). New NLB requires one subnet and a TCP/UDP listener. No secrets, controller runtime status or group IDs belong in this shared template.

## Build and publish

The controller source lives in `server/autoscaling/` within this Git repository. Dockerfile-specific ignore rules send only required source and package files to the builder; local OCI configuration, saved project data and secrets are excluded.

```bash
npm ci
npm test
# The controller has its own minimal, version-locked SDK package set.
# Requires Docker Hub authentication as an account allowed to push to mikarinneoracle:
./scripts/publish-sidecars.sh 2.0.3 --local
# Verify that the registry manifest contains both platforms:
docker buildx imagetools inspect mikarinneoracle/ci-sidecar-autoscaler:2.0.3
```

The publish script builds `linux/amd64,linux/arm64` with `Dockerfile.autoscaler` and pushes only the versioned Docker Hub tag. It does not overwrite the existing sidecar images or publish `latest`. Deployment injects `CI_COMPOSE_AUTOSCALING` with non-secret settings; OCI supplies Resource Principal authentication. No host OCI keys are embedded in the image.

## REST contract

All OCI-backed group routes require `configId` selecting a shared configuration and use the normal OCI profile/configPath/region parameters. The target instance must be the group's master in that configuration's compartment/region. Saving a configuration only changes the local template; it does not change cloud resources.

- `POST /api/autoscaling/validate?configId=...`: validate/normalize `{ "autoscaling": ... }` without cloud mutation.
- `POST /api/oci/container-instances?configId=...`: normal deployment payload plus `autoscaling`. The reviewed settings must match the saved `projectResources.autoscaling`; the API injects the controller and group metadata.
- `GET /api/oci/container-instances/:instanceId/autoscaling?configId=...`: reconstruct group status from OCI and tags.
- `POST` to the same group route: `{ "action": "pause" | "resume" | "scaleOut" }`. `scaleOut` increments the bounded target; it does not bypass the controller or enable a load-balancing-only group.
- `GET .../:instanceId/autoscaling/policies?configId=...`: master-specific policy preview.
- `POST` to the policy route with `{ "confirm": true }`: idempotent controller IAM setup using the caller's profile, never the controller's credentials.
- Master deletion uses the existing DELETE route with `preserveAutoscalingChildren=true` acknowledgement. This deliberately does not delete children, shared infrastructure or IAM resources.

See [the PHP lab](../labs/autoscaling-php.html) and its [Compose example](../labs/autoscaling-php/compose.yaml). Unit/integration tests use fake OCI adapters, actual SDK serializers and local HTTP servers; they do not demonstrate real tenancy capacity, IAM propagation or a successful OCI deployment. Those require a scoped cloud acceptance run.

## Oracle references

- [Container Instance IAM permissions](https://docs.oracle.com/en-us/iaas/Content/container-instances/permissions/policy-reference.htm)
- [LB metrics and their 60-second frequency](https://docs.oracle.com/en-us/iaas/Content/Balance/Reference/loadbalancermetrics.htm)
- [Load Balancer permissions](https://docs.oracle.com/en-us/iaas/Content/Identity/policyreference/lbpolicyreference.htm)
- [Network Load Balancer permissions](https://docs.oracle.com/en-us/iaas/Content/Identity/policyreference/nlbpolicyreference.htm)
- [Oracle's Container Instances autoscaling reference architecture](https://docs.oracle.com/en/solutions/autoscale-oracle-container-instances/)

## Validation and initial image release — 2026-10-30

- `npm test`: 35 passing tests, including real REST create-handler tests with fake OCI clients, tag CAS/lease races, lost create responses/restart recovery, bounded scale-out, load-balancing-only mode and master-specific IAM conflict handling.
- Browser QA against an isolated mock API: main-page configuration card, save/reopen/reload, LB-only mode and NLB scale-out selection; no browser console errors. User configurations and OCI were not changed by this test.
- Runtime smoke tests passed in both linux/amd64 and linux/arm64 controller containers. Required SDKs load, endpoint region selection and master/child payloads work, and local OCI/project configuration is absent from the image.
- Lab NGINX configuration passed `nginx -t`; the Node worker's `/ready` and CPU-bound `/work` endpoints passed in network-isolated containers.
- Published Docker Hub image: `mikarinneoracle/ci-sidecar-autoscaler:0.1.0`.
- Registry index digest: `sha256:e790c98f9866f960359d856b4cbe252ec93e610f877aabaf9fc2545ca5c4d107`. Both linux/amd64 and linux/arm64 platform manifests were verified after push.

A real OCI end-to-end deployment, IAM propagation and load-triggered cloud scale-out have **not** been validated in this run. Use the lab with an explicitly selected configuration for cloud acceptance testing before relying on this feature operationally.

## Apache/PHP load test

The standalone [PHP lab](../labs/autoscaling-php.html) uses one Apache/PHP application container per instance: `mikarinneoracle/ci-compose-autoscaling-php:0.1.0` (amd64 and arm64). `/work` queues requests behind configurable work slots and an `IDLE_MS` delay; `/ready` is served statically by Apache. See the [Finnish instructions](../labs/autoscaling-php/README.md), [importable YAML](../labs/autoscaling-php/compose.yaml) and [security check](../labs/autoscaling-php/SECURITY-CHECK.md). The Node image below records the earlier test-image release; the current lab deploys Apache/PHP.

## Image release — 2026-11-02

- Controller published to Docker Hub: `mikarinneoracle/ci-sidecar-autoscaler:2.0.2`. Index digest: `sha256:6db5ae97740b2675aebe33db7d27d5cc2820dbc30b1acdcd9dda64652df187ab`.
- Node load-test image published to FRA OCIR: `fra.ocir.io/fr2nn44e4hr7/ci-compose-autoscaling-test:0.1.0`. Index digest: `sha256:c75dde0c06873da1d6e9ee87b10ecbffccc1571e67a3e9a979769077189ccf54`.
- Both registry indexes contain linux/amd64 and linux/arm64 images; runtime smoke tests passed on both architectures.
- `npm test`: 54 passing tests. No OCI Container Instance, LB/NLB, networking rule or IAM resource was created or modified for this image release. Cloud deployment and load-triggered scale-out remain the next acceptance-test step.

## Controller file logs with LogWriter

The prepared-container tag `0.1.1` can mirror structured stdout events to `/var/log/ci-compose/autoscaler.log`. Add a LogWriter through the architecture-aware Sidecar Gallery, configure that exact `log_file`, an existing `log_ocid` and a non-empty `log_header`, and mount a shared EMPTYDIR volume covering the path. CI Compose mounts the same volume into the controller automatically. Ordinary deployments and other application log readers retain their existing behavior. All application containers and user sidecars, including a LogWriter configured for the controller log path, are retained in replicas and controller-free standalone replacements. Only CIComposeAutoscaler (including its legacy name) is omitted. Sidecar images, environment variables, log destinations, resource limits and mounts are preserved; replica tags/network identities are generated separately. Apply master Edit → Save to replace existing replicas that were created without the LogWriter.

With this reader enabled, generated exact-master IAM includes `use log-content` in the selected compartment. It does not grant log/log-group creation or deletion. All containers in a Container Instance share its principal identity. The collector still needs network access to OCI Logging in its configured region.

Events include `SCALE_REQUESTED`, `CHILD_CREATED`, `SCALE_COMPLETE`, `STARTUP_TIMEOUT`, `CONTROLLER_STARTED` and `RECONCILE_ERROR`. Error events omit SDK error payloads. Files rotate at 5 MB with one backup; stdout is retained if file writing fails. The existing LogWriter follows new lines, so events written before it attaches may not be ingested. File tailing/rotation can be tested locally with `node scripts/test-autoscaler-logwriter.js`; actual OCI ingestion remains a cloud acceptance check.

Initial controller logging release 2026-11-02 (the temporary `0.1.2` tag has since been removed):
index `sha256:9a5c51c92f6746424487c3bc94d67d1aef0f91fcc98fe5d33b01ee105674ca3d`.
Both amd64 and arm64 packaged loggers passed a network-isolated smoke test.
The published ARM LogWriter image’s actual tail library received scaling events
across a file rotation in a local integration test. `npm test`: 62 passing tests.
Actual delivery to the selected OCI log has not been exercised by these tests.

On 2026-11-02, the prepared-container tag `mikarinneoracle/ci-sidecar-autoscaler:0.1.1` was initially updated to the same logging-enabled index `sha256:9a5c51c92f6746424487c3bc94d67d1aef0f91fcc98fe5d33b01ee105674ca3d`.

The current `0.1.1` index is `sha256:11f1dc3f68b9c66bf268c8603ffda5545666904029ae110faa0d5e30520a8039`, with heartbeat/lease renewal removed. Both architecture images passed all nine metadata tests, including a simulated 24-hour period with zero writes and one-time cleanup of legacy owner/expiry fields. End-to-end controller tests also verified that stable LB-only operation and changing scale-out measurements do not write tags, and that ambiguous operations resume immediately after restart. The obsolete Docker Hub `0.1.2` tag was deleted; lab/default references remain `0.1.1`.

## Controller rolling-restart maintenance release — 2026-11-03

`mikarinneoracle/ci-sidecar-autoscaler:0.1.1` now resolves to multi-platform index `sha256:3e7a7c4234782d096c3fb9025798ee478ccb55369225b7af8aad9a2f4b7a554d`. Apply once through master Edit → Save before using active-group rolling restart. The controller acknowledges `ciComposeMaintenance` on the owned LB/NLB and pauses all reconciliation/scale-out until that operation marker is cleared; the pause survives controller restart. No heartbeat or master metadata updates are added. Local regression suite: 192 passed; published-image runtime/logging/security tests including maintenance acknowledgement: 14 per architecture, amd64 and arm64. OCI rolling-restart/image-refresh acceptance remains pending.

### First live rolling-restart observation — 2026-11-03

After the controller upgrade, the selected three-member PHP group completed its rolling restart. A fresh scoped status read showed all three members ACTIVE, three OK backends and no active rolling operation. This is an observed successful lifecycle test, not verification of changed application image contents or uninterrupted traffic. The main-list refresh race that could leave an old UPDATING badge visible was repaired with overlapping-load and cache-commit regression coverage. Current local suite: 197 passed.


## Sidecars 2.0.3

The controller and gallery default to 2.0.3 for new configurations. Check volume ownership and update saved image references explicitly. [Release notes and image digests](../sidecars/README.md)

## Security and unified sidecar release 2.0.2 — 2026-12-01

The controller and four gallery sidecars target the unified `2.0.2` multi-platform
tag, published for AMD64 and ARM64 and verified directly from the registry. Builds use Node 22.23.5, refreshed Alpine packages and OCI SDK 2.148.0.
Runtime images omit npm/yarn/corepack; dependency installation stays in the build
stage. AdbWallet uses adm-zip 0.6.1 and retains its target-database-region fix.
Read the [security evidence and release status](SECURITY_2.0.2.md).

Review existing saved image references: they are preserved, not silently migrated.
Choose `mikarinneoracle/ci-sidecar-autoscaler:2.0.2` and reviewed `2.0.2` gallery
sidecars, then master Edit → Save for an existing group. Power Restart refreshes
contents at existing image references; it does not change `0.1.1` to `2.0.2`.
The PHP lab application keeps its independent version. Historical digests/test
observations above describe older releases and are not 2.0.2 cloud acceptance.

## CI Compose 2.0.2 Gateway lifecycle integration

The Gateway card lists templates applied with CI Create or Edit → Save, alongside
LB configuration. Header **+ Add** adds a template; row pencil/trash icons edit
or remove it. Multiple templates are supported, each owning a separate
Gateway/API deployment per CI/group. Operation messages are omitted from the
card; failures are written to the CI Compose server log.
With LB enabled, its listener is the stable HTTP target; routes must use the LB
backend port. Rolling completion includes Gateway updates; Stop drains backends
and suspends Gateway routes (503), Restart restores traffic, and Delete removes
only group-owned CI instances. LB/NLB, Gateway and API deployment resources
remain for [manual cleanup](MANUAL_NETWORK_CLEANUP.md). Standalone replacement requests include
`replacesInstanceId`. The server deletes the original when the replacement CI
is ACTIVE; Gateway provisioning proceeds independently and does not block cleanup.
See [Gateway operations](../skills/ci-compose-rest/references/api-gateway.md).
