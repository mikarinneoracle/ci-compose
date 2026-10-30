# Master controller: load balancing and upward autoscaling

This feature runs a dedicated `CiComposeAutoscaler` container in the **master Container Instance**. The master also serves application traffic. Children contain the application and its ordinary sidecars, never the controller. OCI resources and tags are the source of truth; there is no Object Storage state dependency and the local CI Compose server is not required after deployment.

Two modes are available in the main page's **Load Balancing & Autoscaling** configuration card:

- **Load balancing only**: create a new OCI LB/NLB or use an existing one, register the master after readiness, and maintain the backend. No child creation, latency queries or scale-out actions.
- **Automatic scale-out**: the same load balancing plus a configurable minimum/maximum and response-time policy. One child is created at a time. No automatic scale-down or Container Instance deletion is implemented.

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
2. Open the main page's **Load Balancing & Autoscaling → Configure** box. Enable load balancing. Enter the application container name and its configured backend port. The name must match the container in the deployment; spaces are supported.
3. Choose OCI LB or NLB, and either an existing OCID/backend set or a new balancer name, listener, visibility and existing subnet OCIDs. Existing listeners/backend sets are reused without changing their configuration. Use a dedicated backend set for the group.
4. Enter the controller image `mikarinneoracle/ci-sidecar-autoscaler:0.1.0`. The single version tag contains amd64 and arm64 variants. The controller is injected automatically; do not add it from the ordinary sidecar gallery or copy it manually.
5. Configure an HTTP readiness endpoint, its port, expected status and timeout. For TCP/UDP applications this is a separate application readiness endpoint. HTTP probes require HTTP-accessible backends; externally terminated HTTPS is supported by reusing an existing LB HTTP listener with SSL configuration. New HTTPS listener/certificate creation and HTTPS-encrypted backend probes are not implemented.
6. Optionally enable automatic scale-out and select its signal and bounds. Counts include the master. With scale-out disabled the normalized bounds are 1/1.
7. Optionally enable automatic master-specific controller IAM setup. The selected local OCI profile performs IAM bootstrap after master creation; the controller itself has no IAM administration permissions. Review the full deployment summary and create the master.
8. Wait for IAM propagation, LB provisioning and readiness. Open master details for status, the LB OCID, pause/resume, manual Add replica, and controller IAM preview/setup. Main-page settings are a template for **new masters**; they do not silently change a running group's approved policy.

The master uses restart policy `ALWAYS` so the controller can recover after process exits. Budget 0.5 GB RAM and 0.25 vCPU for its limits within the selected instance shape. Resource limits do not create dedicated hardware reservations; leave application headroom. Children use the master's shape, AD/FD, networking and application/sidecar configuration, with newly allocated **private** VNIC addresses. Use immutable application image digests for reproducible replicas. Image pull credentials returned in masked form cannot be reconstructed: masters using explicit `imagePullSecrets` are not supported as replica templates.

Child names follow the project numbering (`nginx 1`, `nginx 2`, ...), checking all listed instances, including deleted instances. Membership is determined by group tags, never by display-name similarity. Ordinary edit/duplicate/restore paths refuse to copy managed group metadata or controllers. Roll out application/template changes as a new group. Automatic rolling updates and master failover are outside this version.

## Networking

Use public LB/NLB subnet(s) with private Container Instance subnets where possible. All LB/NLB and instance subnets must already exist in the selected compartment/region and have suitable connectivity; this feature does not create or modify VCNs, subnets, NSGs, security lists or gateways. Select subnet(s) appropriate for the LB service and region; NLB uses exactly one.

Permit client-to-listener traffic, LB-to-backend and health-check traffic, and controller-to-backend HTTP probes. Private replicas also need image registry and OCI API egress (appropriate NAT/service gateway paths). The master needs access to the Container Instances, VNIC, LB/NLB and optionally Monitoring APIs. Only the configured application endpoint is exposed through the LB; controller/ordinary sidecars have no listeners added automatically. A new NLB disables source/destination preservation and backend source preservation to avoid introducing transparent-mode routing requirements. Existing NLB routing/security configuration remains the operator's responsibility.

The current model maps **one application container/backend port per group** to one backend set. Multiple exposed ports elsewhere in CI Compose continue to work normally, but additional LB listeners/backend sets must be configured separately.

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

`lbMetrics` is available only with an HTTP OCI LB listener. It reads complete one-minute `oci_lbaas.responseTimeHttpHeader` and `httpRequests` buckets for the configured backend set. The response value is a **mean**, not p95. The latest measured mean is also exposed in the compact control metadata for the UI. A minute is evaluated only once, with a minimum request count. NLB uses `httpProbe` because HTTP latency is an application-layer measurement. An existing LB's dedicated listener/backend set must match the declared protocol.

Health checks decide where traffic may go. Slow representative responses decide whether to add capacity. A new child is not registered before its readiness check succeeds; scaling completes only after LB backend health becomes `OK`. Only one pending child is allowed, and creating, inactive, failed and deleting members count toward the maximum until deleted. Pausing prevents subsequent controller mutations; a request already submitted to OCI may still finish.

## OCI metadata, concurrency and recovery

Reserved free-form keys:

| Tag | Resource / purpose |
| --- | --- |
| `ciComposeGroup` | Master, children and created LB/NLB: immutable group UUID |
| `ciComposeRole` | Container Instance: `master` or `child` |
| `ciComposeControl` | Master: compact versioned target, pause flag, cooldown timestamp, lease and status |
| `ciComposePending` | Master: pending CI/LB operation token, start time, child number and template fingerprint |
| `ciComposeOperation` | Child: idempotent create token, used to recover lost API responses |
| `ciComposeEndpoint` | Master/child: last registered private IP; proves ownership for deleted-member backend cleanup |

Five free-form tag slots are reserved on the master (group, role, control, pending, endpoint); each value stays within 256 characters. The existing architecture/volume/FSS/port tags are preserved within OCI's ten-tag total. The create preflight rejects insufficient tag budget. Children get the group, role and operation token, then their endpoint tag, and have no master control/pending tags.

Controller updates to master metadata use OCI `UpdateContainerInstance` with the latest **ETag / If-Match**. Tag-only updates are separate from application deployment replacement. A short renewable lease and conditional revisions prevent overlapping controllers or a stale UI command from silently winning. After an asynchronous metadata update the controller waits until its fenced revision is visible before acting. A new process can take over after the previous lease expires (up to two minutes). No OCI CLI binary is needed; the SDK invokes the same OCI APIs.

The controller discovers all members and the created LB/NLB using paginated OCI queries. A create token is saved **before** sending a create request. The same token and template fingerprint are reused after an ambiguous failure. If the child already exists, its tag proves the operation completed. A changed template or an unresolved operation past the startup deadline blocks further creation for operator reconciliation, rather than minting new tokens. The persisted metadata contains no application environment variables or wallet passwords.

IP addresses, lifecycle states, backend membership and health are fetched from OCI. Measurement windows and the recent event buffer live in controller memory and reset after restart. Existing replicas remain in place. Endpoint tags let the controller remove backend entries for explicitly deleted group members while those deleted resources remain discoverable; unrelated entries are preserved. If resources/tags are removed outside CI Compose or OCI no longer lists an old deleted resource, inspect stale backends manually.

If the master is stopped or lost, its controller stops. The LB and children keep serving healthy traffic. This design provides a single controller, not automatic master failover. The group can be paused independently, and master deletion requires explicit acknowledgement that children and the balancer remain running.

## Controller IAM automation

Automatic setup uses a unique `ci-compose-autoscaler-<group UUID>` dynamic group whose matching rule selects the **exact master Container Instance OCID**, not every Container Instance in the compartment. IAM writes use the tenancy's discovered home region. The policy is created in the selected compartment and uses the dynamic group's OCID, avoiding identity-domain name assumptions.

Granted controller permissions cover:

- Listing/reading Container Instances, inspecting containers, and updating instance metadata.
- With scale-out enabled: creating Container Instances/containers and reading the master application template.
- Reading existing networking and using VNICs/subnets/NSGs only when creating instances or a balancer.
- Reading/updating the selected LB service's resources, with create permission only when the configuration creates a new LB/NLB.
- Reading `oci_lbaas` metrics only when native LB metrics and scale-out are enabled.

No IAM, Object Storage, Vault/Secret-content, database, Compute VM, Container Instance deletion or whole-LB deletion rights are granted to the controller by this automation. Application sidecars still need their own existing permissions. The generated controller policy is compartment-scoped on targets; application checks constrain it to the approved group/backend set. Other containers inside the master share the instance's identity boundary—sidecar separation is not independent per-container IAM isolation.

Existing broad policies can independently grant children additional rights. This setup does not revoke or tighten unrelated policies. Existing same-name IAM objects are reused only if their ownership metadata, matching rule and statements match exactly; conflicts fail without overwriting them. If IAM bootstrap fails after master creation, the API returns the successful master and a warning. Retry from **Configure controller IAM** in master details after resolving privileges/propagation, rather than recreating the master.

## Example saved configuration

Save this under `projectResources.autoscaling` alongside the existing ports, volumes and fileStorages. Region and compartment are derived from the selected shared configuration during validation. Replace the subnet OCID and use an application with a configured `nginx:8080` port mapping.

```json
{
  "enabled": true,
  "scaleOutEnabled": true,
  "automatePolicies": true,
  "controllerImage": "mikarinneoracle/ci-sidecar-autoscaler:0.1.0",
  "minReplicas": 1,
  "maxReplicas": 3,
  "cooldownSeconds": 300,
  "loadBalancer": {
    "type": "lb",
    "containerName": "nginx",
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
./scripts/publish-autoscaler.sh 0.1.0
# Verify that the registry manifest contains both platforms:
docker buildx imagetools inspect mikarinneoracle/ci-sidecar-autoscaler:0.1.0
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

See [the NGINX lab](../labs/autoscaling-nginx.html) and its [Compose example](../labs/autoscaling-nginx/compose.yaml). Unit/integration tests use fake OCI adapters, actual SDK serializers and local HTTP servers; they do not demonstrate real tenancy capacity, IAM propagation or a successful OCI deployment. Those require a scoped cloud acceptance run.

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
