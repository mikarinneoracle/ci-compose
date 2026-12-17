# Codex PHP acceptance: CI Compose 2.0 BETA

Status: on 2026-11-04, the user reported that the PHP lab worked without issues through the updated Codex skill. Detailed per-check evidence was not captured in this session; this report does not independently certify every scenario below.

For repeat runs, use a separate Codex project/session with a new saved CI Compose configuration and deployment group. Do not reuse or alter an existing PHP test group.

## Setup

1. Make the repository's current `ci-compose-rest` skill available in the separate project. The `.agents/skills` entry point is a repository-relative loader, so do not copy just that file. Use the canonical skill with access to this checkout's referenced docs/scripts, and state the checkout path in the new session. Avoid an older personal copy shadowing the updated skill.
2. Start the local CI Compose server. Select and verify the new configuration's name/ID, region, OCI profile, compartment and log group through REST. Agree the deployment name, subnet choices and cost/resource limits before cloud creation. Keep private deployment and public LB subnets distinct. Networking/security-rule configuration belongs to the user.
3. Use the [PHP lab](../labs/autoscaling-php.html) and [Compose example](../labs/autoscaling-php/compose.yaml). Application image: `mikarinneoracle/ci-compose-autoscaling-php:0.1.0`; controller: `mikarinneoracle/ci-sidecar-autoscaler:0.1.1`, added automatically. Both image tags support amd64 and arm64; choose one CI shape/architecture for this run. `APP_WORKERS` and `IDLE_MS` configure the PHP app, not the controller.
4. Select an existing log in the configured log group for LogWriter. Review its shared-volume path and all required sidecar inputs. Confirm existing shared dynamic-group policies through Policies Setup; do not create per-master IAM resources automatically.

## Agent task

Ask Codex to use `$ci-compose-rest` to deploy the PHP lab into that explicitly selected new configuration. Review the complete payload, controller injection, LB mapping, min/max bounds and permitted automatic scale-out before authorizing creation. Use only the local REST API for OCI operations.

Start with minimum 2, maximum 4 and automatic scale-out OFF. Save the project resources in the shared configuration so UI and API show the same definition. Confirm the agent uses current HTTP/JSON contracts and handles validation errors without silently changing the requested settings.

## Checks

- **Initial creation:** correct group/role tags; one controller on the master; all app containers, sidecars and volume mounts on replicas except the controller. All expected members ACTIVE and LB backends healthy. Send HTTP traffic through the LB and record the responding instance IPs.
- **Rolling update:** make a reviewed app setting change through master Edit → Save's REST equivalent. The agent must queue one job with `redeployMasterId`, observe it to completion and avoid manual source deletion. Verify the intended setting, matching application/sidecar templates and healthy final group. Record request failures during continuous traffic separately from backend health.
- **Rolling restart:** with all members/LB ACTIVE and the compatible controller deployed, preview and confirm `restartMode: rolling`. Verify scaling pauses, members restart sequentially, IDs stay the same, the owned maintenance marker clears and all backends recover. Image-version refresh requires an explicit version marker in the app response; unchanged tag names or ACTIVE states do not prove changed image contents.
- **Automatic scale-out:** save/review the lab's `/work` probe, threshold/windows/cooldown and enable scale-out through a rolling update. Run the lab load test against the new LB only. Observe controller events and a newly healthy replica; verify all sidecars. Record achieved size and load rather than assuming maximum 4 must be reached.
- **Scale down:** stop load, preview and confirm scale down to the deployed minimum. Verify only surplus children are removed, with master/LB retained. Persistent overload may cause later scale-out again.
- **Stop/recovery:** confirm Stop targets the entire group and retains the LB. Preview Restart of the stopped group and verify `restartMode: power`, then healthy recovery. This case intentionally interrupts service.
- **Guards/recovery:** replicas refuse independent lifecycle changes; managed Duplicate and independent replica export remain blocked. If an operation fails, inspect its job, use Resume or server-authorized Cancel, and verify another update cannot bypass an owning job. Do not manufacture cloud failures or clear tags/checkpoints manually.
- **Resource Manager export:** through the master, preview and confirm an independent-copy stack. Verify the archive contains `main.tf.json` with a fresh group/revision, configured minimum, master/controller, sidecars, LB/backend set/listener and no source IDs/IPs. Stack creation must not start a Plan/Apply job. Review the Terraform/controller ownership notes before separately authorizing any Plan/Apply acceptance run.
- **Optional cleanup:** only on explicit approval, preview and delete this test group. Verify its master, children and LB are removed while external logs/storage/IAM and the original PHP group remain intact.

## Resource principal isolation and image-only rollout

1. In a separate two-member group, enable **Disable OCI resource principal access** on PHP. Leave access enabled for VaultReader and LogWriter so they can use the instance's existing IAM policies. Confirm that OCI reports `isResourcePrincipalDisabled: true` for PHP and `false` for the sidecars and master controller. Check `ciComposeResourcePrincipals` on both instances against their individual application and sidecar settings.
2. Verify in the PHP process that OCI's resource principal credential environment is absent without printing credential values. Check that the application's `/ready` endpoint confirms MySQL and Valkey, then send a request and find the corresponding application entry in the configured OCI log. Healthy LB backends alone do not prove that LogWriter delivered the log.
3. Use the [image-only API](../LOCAL_REST_ENDPOINTS.md#image-only-rolling-updates-from-ci) while sending requests with one cookie jar. Verify the same group and LB, both healthy replacement backends, the target digest, and the same resource principal settings and tags. Record the session counter across a backend change.
4. Import a legacy Compose service with the resource principal extension omitted and confirm that the create request keeps access enabled and omits the resource principal tag.

## Record the result

Record configuration ID, tested commit, architecture, image references/digests when available, job IDs, min/max and signal settings, observed size/health, HTTP success/error counts and any unresolved errors. Exclude credentials and application secrets. Mark each check passed, failed or not run; local tests alone do not count as agent/cloud acceptance.


## 2.0.2 Gateway and security acceptance

Use the versioned `2.0.2` controller/gallery images and the patched Node version
from `.nvmrc`. Local CVE scans and synthetic image tests do not establish OCI
acceptance. When Gateway coverage is authorized for the selected configuration:

- Save a Gateway HTTP template and verify there is no separate deploy step.
- Create a CI/group and inspect its automatic Gateway operation to ACTIVE.
- Edit → Save; confirm the endpoint is preserved and routes use the new CI or
  stable owned LB. For standalone replacement, verify the original is removed once the new CI is
  ACTIVE, even while Gateway provisioning is pending or failed.
- Stop: verify CIs are INACTIVE, LB backends drained and Gateway returns 503.
- Restart: verify active/healthy backends and restored Gateway HTTP routes.
- Delete: verify the CI/group instances disappear, while LB/NLB and Gateway/API
  deployment resources remain for manual cleanup in OCI. Other deployments and
  persistent storage must remain untouched.

Report lifecycle and actual traffic evidence separately. Never broaden networking
or IAM implicitly to make acceptance pass.
