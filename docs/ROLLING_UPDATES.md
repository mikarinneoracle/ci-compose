# Rolling application updates

## CI Compose 2.0.0: immutable master metadata (engine version 2)

Master **Edit → Save** drains and deletes the old master, waits for deletion, and creates one replacement with the same deployment name and group UUID. There is no automatic stop request, pause tag, retired-role update, endpoint tag or final release-tag write. All master and container tags are supplied in the CREATE request and remain unchanged by the new controller and update engine.

Application and controller environment variables remain immutable. Changing them, or applying new instance bounds, still requires this deployment replacement. CI Compose does not change environment variables in place.

New master tags contain group/role identifiers, a deployment revision, a create-operation token and a compact `ciComposeConfig` settings summary. Replicas carry group/role/revision/operation identifiers and all master application containers/sidecars, including controller-log LogWriter; only the controller is omitted. Sidecar settings and volumes/mounts are preserved. These tags identify resources; they do not store a heartbeat, a lease, live health, operation phases or transient errors. Main-page settings can be recovered from a master's immutable summary when the selected local configuration has no saved auto-scaling template. The complete non-secret controller configuration can be read from its deployment specification when opening Edit.

## User workflow

When enabling LB/auto-scaling on an existing standalone deployment for the first time, its Edit button flow uses **Next > → Container Instance Summary → Save**. The validated summary shows the edited application/sidecar containers, automatically injected controller image/resources and LB/readiness/bounds settings. **Back** returns to the unchanged editor; no deployment mutation occurs before summary Save. Existing group edits, removal of autoscaling and ordinary standalone edits retain the direct Save flow.

1. Save the LB and Auto Scaling configuration. This changes the local template only.
2. Open the **master**, choose **Edit**, change the application, then **Save**.
3. Review the confirmation. Save applies the saved minimum, maximum, scale-out setting, scaling signal/probe, cooldown and drain time. Other existing LB/network/readiness settings are retained.
4. Follow the compact clickable progress label beside the State badge in the **Load balancer** row while the main deployment list refreshes. Clicking the progress label opens the **Load Balancer Details** modal with an operation section containing progress, events, errors and Resume. Closing that modal or reloading the page does not stop the server job. There is no separate rolling-update popup.

Before draining the master, CI Compose reads its VNICs from OCI and checkpoints the NSG associations, source/destination check and public IP assignment setting for interfaces that retain their role and subnet. Replacement replicas inherit the new master’s NSGs and keep private addressing. IP addresses and DNS names can change during replacement.

| Configuration/change | Result |
| --- | --- |
| Minimum 2, maximum 2, scale-out OFF | Fixed two-instance service with a serving peer for replacement. |
| Minimum 2, maximum 5, scale-out ON | Starts with two instances; load may add replicas up to five. |
| Raise minimum, then Edit → Save | Adds missing instances as part of the update. |
| Lower minimum with scale-out OFF, then Edit → Save | Drains/deletes surplus replicas to reach the fixed size. |
| Lower minimum with scale-out ON, then Edit → Save | Retains existing capacity, subject to the maximum. |
| Change configuration without Edit → Save | Running group is unchanged. |

All counts include the master. New deployments create the minimum without waiting for load. Replica rows are associated with the project using group tags, including during the gap between deleting and recreating the master.

## Update sequence

1. Validate scope, ownership, member states and LB readiness; persist the full plan locally before mutations.
2. If increasing a single-instance group to at least two, create a healthy peer from the old template first. It is updated to the new template later.
3. Drain the old master backend, wait the grace period, deregister the backend, **delete** the old master and wait for deletion. Create its replacement with a durable retry token. A failed create leaves healthy replicas serving; Resume uses the same stored plan. The deleted master is not retained for automatic rollback.
4. Register the new master and wait for LB readiness health OK.
5. For each replica, check another healthy backend, drain/wait/deregister, delete and wait, then recreate from the new master template. Wait for its backend health before proceeding. Remove surplus replicas and create additional required members as planned.
6. Verify the final membership and health. Complete the local job; no OCI master-update call is made.

The new controller reads an immutable startup condition from its environment: the new revision and expected initial member count. It does not reconcile or scale until the expected revision has appeared, old-revision live members are gone and the remaining backends are healthy. It then continues normal autonomous operation without a release write. After final health verification, the server records the completed group revision once on the owned LB/NLB using ETag/If-Match. This never updates the master. On restart the controller can recognize that revision and use the configured minimum rather than the original startup count, allowing manual scale-down without relying on deleted-resource retention or ephemeral container storage. Stable polling does not write this LB tag. This relies on the single-writer contract: do not modify group resources directly in OCI during an active update. API mutation guards prevent overlapping CI Compose actions.

A new runtime controller also yields when its own LB backend is draining. Bootstrap/manual and automatic creation use deterministic per-revision/replica-slot tokens, avoiding fresh retry tokens after process restarts. Changed payloads with an already used token fail safely rather than creating a duplicate.

## Persistence and UI recovery

- `.ci-compose/configs.json`: saved user configuration, separate from observed runtime state.
- `.ci-compose/runtime.json`: per-configuration/per-instance status snapshots and local manual-operation recovery state. A reload fetches live state again; a temporary OCI outage may return the last snapshot with an explicit stale marker. Cached results are not reused across a changed region or compartment.
- `.ci-compose/rolling-updates/`: versioned job checkpoints. Accepted create bodies and retry tokens survive UI/server restarts. Checkpoints precede destructive steps. Failed jobs require explicit **Resume**; running version-2 jobs resume on server startup.
- Controller memory: observations, sample windows, transient errors and automatic-scaling progress. The controller does not depend on the local UI/server remaining available. OCI resources and immutable identifiers are used to reconstruct membership after restart. Detailed controller errors remain in controller logs; server status reflects OCI observations and local job state, not a remote process-memory dump.

Files are ignored by Git, written atomically with private permissions, and must remain available across server restarts. Incomplete jobs retain application templates (which can include environment variables) for deterministic retries; status responses exclude them. Templates are erased after completion. Run one CI Compose server per state directory.

Version-1 completed job history remains readable. Unfinished version-1 jobs are not automatically executed by the new engine: they require reconciliation before a new update. The old engine's pause/retire/release procedure is not used for version-2 jobs.

## Actions and compatibility

Newly created/replaced masters declare `stateMode: runtime`. Previously deployed controller specifications without this mode retain their legacy behavior until replaced through Edit → Save. Updating the public image alone does not rewrite existing deployment settings. No cloud deployment is changed merely by installing this code.

The details view has no Actions popup, Add replica or Dismantle button. The approved controls are:

- **Delete** on the master previews the master, replicas and owned LB/NLB, then requires English confirmation. It deletes the controller/master first, waits for deletion, rediscovers and deletes all owned replicas (including late controller creations), and retains the LB/NLB and Gateway resources for manual deletion in OCI. It creates no replacement. Saved project templates and external persistent storage remain. Generic individual Delete requests reject all group members, even with the retired `preserveAutoscalingChildren` parameter.
- **Scale down to minimum (N)** is in the dedicated **Load Balancer Details** modal, opened through the main-page LB row. It appears only above the deployed minimum; transitional/busy/stale or legacy groups cannot start it. Confirmation previews the highest-numbered excess children. The job checks healthy retained capacity, drains each selected child for the configured grace period, deletes it while its backend is draining, waits for deletion and removes the backend. The master and LB remain. The controller starts cooldown when it observes a shrinking group. Automatic scaling may subsequently add capacity if load persists. No new master is created. Apply Edit → Save first to upgrade legacy groups.
- **Remove LB and Auto Scaling configuration → master Edit → Save** is the way back to a standalone application. Removal persists `projectResources.removeAutoscaling: true`; absence of a template alone does not imply removal, so an empty local template can safely recover a running group's settings. Save creates a controller-free standalone replacement, checks LB readiness, then deletes the old master and replicas. LB/NLB remains allocated for manual cleanup in OCI. It preserves external persistent storage. Enabling the configuration again clears the removal intent. A failed replacement leaves the original group intact.
- Replica rows direct application edits to the master and excess-capacity removal to Load Balancer Details. UI controls and the generic restart/stop/delete API refuse individual replica management.

All three flows use selected-scope, private, resumable local job checkpoints and the operation section in the LB modal. Cancel only performs a read-only preview. A changed preview fingerprint rejects destructive submissions. Closing/reloading the UI does not cancel a submitted job; failed jobs require explicit Resume. Delete operations remain resumable after the master has gone. Legacy administration endpoints remain for compatibility, but the UI no longer calls their pause/resume/single-child/disable commands.

## Availability limits

An LB's configured HTTP readiness health check is authoritative; the server needs no direct connection to private app IPs. A single-instance group kept at minimum one necessarily has an interruption. With peers, a failure stops the sequence and leaves later replicas unchanged. There is no automatic rollback after master deletion.

Drain time defaults to 30 seconds (5–3600 configurable). It is a grace period, not proof that every connection has finished. Long requests, sticky sessions and TCP/UDP flows can outlive it. Applications must support concurrent versions and suitable shared/session storage; ephemeral data is lost on recreation.

Out-of-band resource edits and overlapping operators are not coordinated by a remote lease. Directly deleting a member outside CI Compose can require manual backend cleanup if its old IP is no longer recoverable. Networking and port/security-rule configuration remain the user's responsibility.

References: [OCI LB drain](https://docs.oracle.com/en-us/iaas/Content/Balance/Tasks/update_backend_server.htm), [OCI NLB drain](https://docs.oracle.com/en-us/iaas/Content/NetworkLoadBalancer/BackendServers/update-backend-server.htm).

## REST

- `POST /api/oci/container-instances?configId=...` with `redeployMasterId` validates the payload and queues a version-2 rolling job, returning 202 and a safe summary.
- Optional `autoscalingBounds` must match saved `minReplicas`, `maxReplicas`, `scaleOutEnabled`, `drainSeconds`.
- Optional `autoscalingPolicy: { signal, cooldownSeconds }` must match the saved scaling policy; it applies through the replacement controller without changing the existing LB/network/readiness settings.
- `GET /api/autoscaling/rolling-updates?configId=...`: recent safe summaries.
- `GET /api/autoscaling/rolling-updates/:jobId?configId=...`: progress/error.
- `POST /api/autoscaling/rolling-updates/:jobId/resume?configId=...`: resume a failed version-2 plan.
- `GET /api/oci/container-instances/:instanceId/autoscaling?configId=...`: live observed status, with explicitly marked cached fallback.
- `GET /api/oci/container-instances/:instanceId/autoscaling/configuration?configId=...`: non-secret deployment configuration for UI recovery.
- `GET /api/oci/container-instances/:instanceId/autoscaling/operation-plan?configId=...&kind=delete|scaleDown`: read-only confirmed-target preview and fingerprint.
- `POST /api/oci/container-instances/:instanceId/autoscaling/operations?configId=...`: `{kind: "delete"|"scaleDown", confirm: true, planToken}` queues a group job (202).
- Master replacement with `removeAutoscaling: true` requires the saved removal intent and no enabled saved autoscaling template; it queues the standalone transition.

## OCI security-default compatibility

Replica templates strip GET-only empty `seLinuxOptions`/`seccompProfile` defaults while preserving supported UID/GID, non-root/readonly flags and capabilities. Non-empty unsupported settings are rejected. For the exact known definitive SELinux whitelist 404, Resume checks for an existing result before repairing the stored body/token. Ambiguous failures retain the original pair.

This design requires the updated amd64/arm64 controller image under `mikarinneoracle/ci-sidecar-autoscaler:0.1.1`. Local/mock tests do not prove traffic continuity in OCI; repeat the fixed-two-instance lab acceptance run after applying the new deployment model.

## Earlier verification, 2026-11-03 (before the 2.0 lifecycle changes)

- Full local suite: 122 passed. Runtime/update fixtures reject metadata writes; update tests assert one old-master deletion and one replacement creation, including lost-response recovery.
- Published Docker Hub multi-platform index: `sha256:10c5f947cf3d798b983e490c84ec8aef5640b88910634f62e765ca9e2e78c374` under `mikarinneoracle/ci-sidecar-autoscaler:0.1.1`.
- Published-image runtime and security tests: 7 passed on amd64 and 7 on arm64, pulled by index digest, container networking disabled.
- No existing OCI group was mutated during implementation. The new version-2 sequence still needs the selected lab's OCI acceptance test.

## CI Compose 2.0.0 verification, 2026-11-03

- Full suite: 138 passed. Additional targeted UI and create-route checks passed after final validation refinements. Coverage includes confirmed whole-group deletion, individual-member API guards, minimum scale-down, post-drain health loss, lost-delete-response recovery, late child discovery, standalone readiness failure and persisted removal intent.
- Application package, lockfile root package and About notice use `2.0.0`; the controller remains `0.1.1`.
- Updated Docker Hub multi-platform index: `sha256:1fb37fdca7052846b66853958f676516be2329c2dd4787306570e7f202403689` under `mikarinneoracle/ci-sidecar-autoscaler:0.1.1`.
- Published-image runtime, group-operation and security tests passed: 15 on amd64 and 15 on arm64, with container networking disabled.
- No OCI deployments were changed by this implementation. Upgrade legacy deployments through Edit → Save; deployed runtime controllers also need the updated image for restart recovery below their original rollout count. Repeat the selected lab acceptance run for the new lifecycle operations.

## Separate LB details view

The deployment details modal has two CI information columns and no LB/auto-scaling status panel. Clicking the LB table row preloads status and deployment settings, then opens an independent LB modal containing lifecycle status, IP link, listener/backend settings, readiness, shape and the backend health table. Its lifecycle badge follows the LB/NLB, independently of backend health. Scale down to minimum is in this modal; whole-group Delete remains on the master. LB status refreshes every 10 seconds while open, stops on close, discards stale results after selection/scope changes and marks cached observations during outages. A submitted scale-down displays its resumable operation progress in the same LB modal. The same section also presents rolling application updates, deletion and standalone transitions.

A compact phase label beside ACTIVE in the Load balancer row indicates the operation (Health check, Draining, Creating, etc.); clicking the row opens full progress. It replaces the large notice, separate progress button and dismiss/reopen footer. Running work uses blue; a stopped update uses orange; the label hides on completion. Active or failed jobs keep that panel accessible even during the delete/create master gap. Scoped job summaries expose only deployment/group identifiers and non-secret LB/readiness settings (never application templates) so the LB modal can display operation progress while controller-based live reads are unavailable. As replacement IDs appear, the modal switches live reads to the new master. Closing the LB modal stops its detail polling; job monitoring and deployment-list updates continue. Configuration changes discard stale UI results and do not render another scope's progress.

## LB revision finalization fix, 2026-11-03

The generated OCI LB client returns `GetLoadBalancerResponse.eTag`, while NLB returns `GetNetworkLoadBalancerResponse.etag`. Revision sealing uses the service-specific property and passes it through `ifMatch`; a missing version still fails closed. Tag-capacity and missing-version errors are now distinct. A regression test confirms Resume after a failed final revision write completes the existing healthy group without further member creation/deletion. Full local suite: 148 passed. This finalization error does not mean the completed application replacements failed; the server job remains resumable.

## Replica sidecar retention, 2026-11-03

Replicas and controller-free standalone replacements retain every user container and sidecar, including LogWriter targeting the controller log path. Only the controller is excluded; existing log destinations, environment variables, resource settings and mounts are preserved. Existing instances are updated only through the normal master Edit → Save workflow.

Published `mikarinneoracle/ci-sidecar-autoscaler:0.1.1` multi-platform index: `sha256:57fd7655b40ed0f906e2144ededec6793e97d3eb9cad505ff67e00460b3ff23d`. Full local suite: 148 passed; published-image runtime/logging/security tests: 13 passed on amd64 and 13 on arm64. User subsequently confirmed LogWriter present in newly created replicas; older replicas can retain the prior layout until replaced.

## Deferred: scale replicas only (decision 2026-11-03)

Keep the current behavior: master **Edit → Save** applies saved minimum/maximum and scaling settings through a full rolling update. **Scale down to minimum** remains the separate action for removing excess replicas. Do not introduce a lightweight bounds-only path or make the controller read mutable scaling limits from tags in this release.

Future proposal: a distinct **Scale replicas only** operation could update approved min/max bounds once in master configuration tags, with the controller reading those bounds instead of its immutable environment. It would resize the group without replacing retained instances; Save would continue to explicitly update the whole group. This proposal is documented only, not implemented.

Prerequisite: define and implement immutable image references (digest pinning) for the group's application containers and sidecars, preserving platform compatibility. Mutable tags can give new replicas a newer image than the existing master/replicas; the same risk already exists in automatic scale-out. A future design must also specify exact min/max and automatic-scaling semantics, healthy drain/delete behavior, ownership/concurrency guards against rolling updates and deletion, restart recovery, and a clear preview of affected replicas. Revisit the lightweight operation after image-version consistency is addressed.

## Automatic scale-out acknowledgement and completed progress, 2026-11-03

Keep full-group Edit → Save as the application/configuration update path. When the user checks **Enable automatic scale-out**, the form asks for English confirmation: newly created replicas pull the configured images, and republishing mutable tags can create version differences between the master, existing replicas and new replicas. Users must keep tags unchanged while automatic scaling is enabled or use immutable digests, and remain responsible for image-version consistency. Cancel returns the checkbox to OFF. Loading an already saved enabled form and switching scale-out OFF do not trigger this confirmation. This acknowledgement does not deploy anything; saving and applying still follow the existing workflow.

Completed operation progress stays visible while its LB modal remains open. After closing, normal LB reopening shows only live LB/backend details; completed job history is retained on the server but is not automatically attached to the modal. Running/failed jobs remain discoverable after closing/reopening, with Resume available for failures.

## Recovery before the first resource change, 2026-11-03

A failed rolling update exposes **Cancel update** only when the version-2 checkpoint proves that read-only preflight has not completed and no bootstrap, replacement or completed step exists. Cancellation is selected-configuration scoped, persists as a terminal `cancelled` checkpoint, and releases the group for a new reviewed operation. It never changes OCI resources. Running operations, group deletion/detachment, and failures after preflight cannot be cancelled; use Resume for those operations.

After the group's Container Instances and LB/NLB have been deleted in OCI, open **Update stopped** and select **Archive failed update**. CI Compose verifies deletion in the selected OCI scope using read-only requests, saves the job as `archived` with its original diagnostics, and immediately removes the stopped entry from the LB list.

If initial LB creation failed (for example a public LB using a private subnet), a rolling update can fail its active-LB preflight without changing any resources. Cancel that attempt, remove the saved LB/auto-scaling configuration, and use master **Edit → Save**. The existing detach workflow creates an ACTIVE standalone replacement first, then removes the controller/master and replicas; when no LB exists it skips backend registration and LB deletion. Configuration removal is shown as pending application on the configuration card. This recovery does not require creating an LB first. No deployment is changed just by cancelling or editing the configuration card.

Wait for the standalone replacement/removal operation to complete before adding the corrected LB configuration again. Correcting the saved subnet and immediately saving the existing master is insufficient: its deployed controller still has the old subnet, and normal rolling updates retain the group's LB settings. Re-enable through the standalone deployment's **Edit → Next → Save** summary. Follow the complete [initial LB creation recovery procedure](AUTOSCALING.md#recovering-when-the-initial-lbnlb-was-never-created), including the interruption and ephemeral-data notes.

## Applying scaling probe settings, 2026-11-03

Master Edit → Save also applies the reviewed saved scaling `signal` (source, probe path, latency threshold, window size/count, minimum requests and probe timeout) and `cooldownSeconds` to the replacement controller. The UI sends `autoscalingPolicy: { signal, cooldownSeconds }`; the server rejects a request that differs from the selected saved configuration before queuing any work. Existing LB identity/networking/listener and backend readiness settings remain unchanged. An omitted policy retains the deployed policy for older API clients. No running controller environment or master tags are updated in place.

For the PHP lab, save automatic scale-out ON, probe `/work`, threshold 350 ms, two 60-second windows and cooldown 60 seconds; apply through master Edit → Save and wait for rolling completion/healthy backends before starting `load.js` with concurrency 8. Readiness stays `/ready`. Changing the configuration card alone does not apply these values.

## 2.0 beta publication, 2026-11-03

Application package/lockfile and About notice use `2.0.0-beta.1`; the controller remains `0.1.1` and the PHP lab image `0.1.0`. The README describes current group lifecycle, shared IAM, immutable master metadata, scaling-policy propagation and failed-initial-LB recovery. The pre-beta remote main (`fbd78b97b895e47217b2f4635e68ae7484232a41`, package version `1.0.0`) is preserved as branch `1.0.0` before main is advanced. Local release regression suite: 161 passed. User acceptance demonstrated automatic scale-out from two to three healthy PHP backends; this beta label does not imply broader production or NLB acceptance.

## Group power jobs, 2026-11-03

The version-2 checkpoint engine also handles `stop` and `restart` kinds. They preview all members and require confirmation plus a matching plan token. Stop freezes the controller first, then stops all discovered replicas. Restart freezes it, cycles replicas through INACTIVE → ACTIVE one at a time and checks existing LB backend health, then starts the master last. CI Compose 2.0.2 adds owned-backend drain on Stop and undrain during power recovery. No register/deregister, instance recreation or master metadata write occurs. Gateway completion is included in the operation; Stop uses 503 routes, Restart restores HTTP, and Delete retains the Gateway and API deployment for manual cleanup in OCI. Saved template changes are not applied by a power operation. Standalone gateway controls follow the same scoped front-door lifecycle; managed generic power calls are rejected in favor of group operations.

Each accepted power transition is recovered from its current OCI state after an ambiguous response. A persisted start-request fence prevents a successfully started child from being stopped again on Resume; the master's start fence prevents freezing it twice after a lost final-start response. Late children are appended to the private plan only after ownership validation while the controller is stopped. Failure leaves later steps untouched and remains resumable. Group restart uses existing LB health if present, otherwise ACTIVE instance state; legacy groups must upgrade through Edit → Save. Local tests cover these cases; no OCI power operation was executed during implementation, and cloud acceptance remains pending.

## Rolling restart with scaling halted, 2026-11-03

Supersedes the active, healthy LB-backed Restart group behavior above. A new restart plan includes `restartMode: rolling` only for all-ACTIVE members and an ACTIVE owned balancer. It retains CI IDs, image references and ENV, while refreshing the running images one member at a time. The server requests a one-operation LB maintenance tag and waits for the controller to acknowledge quiescence before any drain/stop. That pause is checked on every runtime reconciliation, survives controller restart and is not released on failure. No master metadata is written.

Master first, then replicas: verify a healthy peer, drain, wait the drain interval, stop/start, undrain and wait for health. Final health precedes clearing the maintenance marker and restarting controller cooldown. Recovery uses durable per-member flags; accepted stop/start/undrain and maintenance-release responses can be lost without causing another completed restart cycle. Pre-drain failure can be cancelled to clear the owned pause, including an old controller that cannot acknowledge it. After draining starts, use Resume. A stopped/mixed-state group or absent/inactive LB retains coordinated power recovery; old stored jobs retain their original semantics.

The updated controller is published under the existing authorized `0.1.1` tag. Existing groups must apply it once with Edit → Save before rolling restart. Cloud acceptance and actual image-refresh/availability behavior remain to be verified with the PHP lab; local mocks do not establish those outcomes.

Published controller `0.1.1` rolling-restart index: `sha256:3e7a7c4234782d096c3fb9025798ee478ccb55369225b7af8aad9a2f4b7a554d` (amd64 and arm64). Local suite: 192 passed. Published-image runtime, maintenance-acknowledgement, logging and security checks: 14 passed on amd64 and 14 on arm64, with container network disabled and no OCI mutations. The PHP lab and README now document controlled rolling image refresh, pre-upgrade requirements and the loss of ephemeral storage.

## First OCI rolling-restart acceptance and list-refresh repair — 2026-11-03

The selected PHP group's first active rolling restart reached `complete` with 3/3 steps. A subsequent scoped REST read confirmed all three members ACTIVE, all three backend health values OK and no active group operation. This verifies the observed pause/drain/stop/start/health/release path; it does not establish application-image version changes or uninterrupted HTTP service under load. The previous Edit → Save controller upgrade also completed successfully.

The deployment list could retain UPDATING after completion because its lifecycle cache was updated before asynchronous VNIC/table rendering finished. A newer poll could discard that render, while the next identical ACTIVE response was skipped as already seen. Same-scope background loads now join an in-flight load, and the lifecycle cache is committed only after the table actually renders. Discarded renders are retried; configuration changes still invalidate old results immediately. Explicit refresh repaints even with unchanged states. Four regression cases cover slow overlapping polls, discarded renders, scope changes and forced refresh. Final local suite: 197 passed.

Operation launch now tracks progress in the background; only an explicit LB-row click opens the LB modal. Confirmation and info text is shortened while retaining targets and material effects.


## 2.0.2 unified sidecars and Gateway completion

Use the reviewed `2.0.2` controller and gallery sidecar references for new groups.
Existing groups retain their saved references until an explicit Edit → Save.
The Gateway template is applied by CI Create/Edit, not a separate deploy action.
Standalone replacement deletes the original once the new CI is ACTIVE,
independently of pending or failed Gateway work;
managed updates finish Gateway changes inside the same resumable rolling job.
With LB configured, the Gateway targets the stable owned listener. Group Stop
drains backend traffic and returns Gateway 503; recovery restores both. Group
Delete retains LB/NLB and API deployment/Gateway resources for manual cleanup
in OCI. Explicit `removeApiGateway` intent detaches the gateway on the next
Edit → Save; its cloud resources remain. Merely omitting a template preserves
the deployed endpoint. See [manual cleanup](MANUAL_NETWORK_CLEANUP.md).

The standalone Edit → Save editor closes when replacement creation is accepted,
matching queued managed-group updates. CI replacement and old-CI deletion
run in a persisted server operation under `.ci-compose/replacements/`.
Gateway work runs independently under `.ci-compose/api-gateways/`. The save
handler returns on acceptance and the browser can be closed or refreshed.
The main-page CI row shows replacement creation/removal and independent
Gateway progress. `GET /api/replacements?configId=...` returns scoped operation
summaries. Gateway provisioning never gates original-CI deletion. Gateway
failures appear independently on the main-page replacement CI row. A failed or
inactive replacement CI retains the original without reopening the editor.
Gateway failures are written to the server log; no operation messages appear on the saved Gateway configuration card.
