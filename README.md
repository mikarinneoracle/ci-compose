<div align="center">
  <img src="Boost-your-OCI-container-workflow-100.png" alt="CI Compose — OCI container workflows" width="100%">
</div>

# CI Compose 2.0.2

CI Compose is a comprehensive management tool designed for Oracle Cloud Infrastructure (OCI) Container Instances. It provides an intuitive interface for creating, configuring, and managing container instances with support for multiple containers, sidecars, volumes, OCI File Storage Service (FSS) file systems, and networking configurations.

> **CI Compose 2.0.2:** This stable release adds OCI API Gateway routing and security updates to the load balancing, deployment groups, automatic scale-out and rolling updates introduced in 2.0. The previous published 1.0 code is preserved on the [`1.0.0` branch](https://github.com/mikarinneoracle/ci-compose/tree/1.0.0).

## Latest updates

- **Sidecars 2.0.3 released.** All five images run as a non-root user. This release adds secret refresh, log delivery retries, safer object downloads and tighter wallet permissions. [What's new in sidecars 2.0.3](sidecars/README.md)
- **Sidecar source code now available.** Review, adapt and build OsReader, VaultReader, LogWriter and AdbWallet from the [reference implementations](sidecars/). [Build and test locally](sidecars/README.md#build-and-test-locally)
- **Container-level OCI resource principal access.** Turn on **Disable OCI resource principal access** in an application container's editor while leaving it off for sidecars that use OCI services. The setting round-trips through Compose YAML, and the `ciComposeResourcePrincipals` deployment tag records the selected settings. Image-only updates preserve each member's live OCI settings. [Container Instances REST fields](LOCAL_REST_ENDPOINTS.md#container-instances)
- **Image-only rolling update API.** GitHub Actions and Bitbucket Pipelines can roll out one application image by SHA-256 digest and poll the existing rolling update job. CI Compose preserves each member's mounts and VNIC settings and verifies the digest and backend health on the same load balancer. [API and CI example](LOCAL_REST_ENDPOINTS.md#image-only-rolling-updates-from-ci)
- **Wait cursor for dialogs.** Deployment details, Load Balancer Details and other dialogs that fetch data show a wait cursor while opening.
- **Archive failed rolling updates.** Open **Update stopped** and select **Archive failed update**. CI Compose verifies that the group's Container Instances and LB/NLB are gone, removes the row and keeps the job diagnostics. [Rolling update recovery](docs/ROLLING_UPDATES.md#recovery-before-the-first-resource-change-2026-11-03)
- **Preserve Container Instance NSGs during rolling updates.** CI Compose reads the master's VNICs from OCI before draining it and carries their NSG associations into the replacement for interfaces that retain their role and subnet. Replacement replicas inherit the new master's NSGs. [Rolling update workflow](docs/ROLLING_UPDATES.md#user-workflow)
- **Manage LB/NLB NSGs in OCI.** Attach existing NSGs to the provisioned load balancer through the OCI Console or CLI. [Networking guide](docs/AUTOSCALING.md#networking)
- **OCI API Gateway card.** Minimize the card from its header. Each saved template shows its newest available deployment link, and each route can select a Container Instance or the deployment's LB/NLB listener. [OCI API Gateway](#oci-api-gateway)
- **Gateway continuity during deployment edits.** Enabling load balancing on an existing deployment keeps its API Gateway, API deployment and endpoint. CI Compose removes the previous Container Instance once the replacement is active, while the Gateway update proceeds independently. [OCI API Gateway](#oci-api-gateway)
- **PHP autoscaling lab.** The lab has separate readiness and liveness endpoints, and its image supports a read-only root filesystem with writable `/tmp`. [PHP lab](labs/autoscaling-php/README.md)

## Features

- Create and manage OCI Container Instances
- Automate OCI LB/NLB setup with optional master-controlled upward autoscaling
- Configure deployment-owned OCI API Gateway HTTP routes, applied with CI Create or Edit → Save
- Configure containers with custom images, sidecars, resource limits, and environment variables
- Manage sidecars from the Sidecar Gallery (stock and custom sidecars)
- Configure networking with port mappings and subnet selection. Subnet security lists are not modified automatically and must be updated manually as required.
- Manage volumes and volume mounts shared between containers for data exchange
- Mount OCI File Storage Service (FSS) exports into Container Instances as shared file systems
- View container logs (using OCI Logging sidecar) and instance details
- Edit, restart, stop, and delete container instances
- Duplicate standalone container instances with the same configuration (name is automatically incremented); Duplicate is only available for standalone deployments
- Restore deleted container instances with the same configuration (volumes and subnet are recreated from current configuration)
- Export standalone deployments or independent managed-group copies to OCI Resource Manager (Terraform); export creates a stack without running Plan or Apply
- Import Docker Compose YAML files to quickly set up Container Instances
- CI/CD integration: Export to OCI Resource Manager for automated deployments using OCI CLI
- Use the repository-scoped Codex Skills workflow for selected-configuration REST operations that stay visible in the UI

> **No Lock-in:** Everything created with CI Compose is a standard OCI Container Instance. You can stop using CI Compose at any time and continue managing your container instances directly through the OCI Console, CLI, or any other OCI-compatible tool. There is no vendor lock-in or proprietary format.

> **Sidecars 2.0.3** are available on Docker Hub for AMD64 and ARM64. [Verification results and image digests](sidecars/README.md#verification)

## Release references

`main` contains the current code. Git tag `2.0.2` identifies this stable release,
and tag `latest` points to the same commit. The previous remote main is preserved
unchanged as branch and tag [`2.0.0`](https://github.com/mikarinneoracle/ci-compose/tree/2.0.0).
That backup is a source snapshot; its original internal version metadata is kept.
Sidecar Docker tags are versioned separately as `:2.0.3`; their old and `latest`
Docker tags are not overwritten by this release.

## OCI API Gateway

The **OCI API Gateway** card is a saved deployment template, like **LB and Auto
Scaling**. Saving it does not deploy cloud resources, and there is no separate
deploy button. Define the subnet/visibility, prefix and HTTP routes, save, then
use **CI Create** or **Edit → Save** to create/update the gateway and routes.
The card and Create summary explain this apply step.

Select **This deployment / configured port** to configure a gateway before a CI
exists and follow its new private IP on Edit → Save. An active matching container
can be selected as a fixed target; if that CI itself is replaced, its routes
follow the replacement. Existing backend choices use the CI table's
configuration-name/group filter. **This deployment / load balancer listener** is
an additional choice when LB/NLB is configured. Each route keeps its own target:
enabling LB does not change direct CI routes or require the LB backend port.
Only routes selecting the LB listener wait for it and use its stable endpoint.
JSON import/preview supports `HTTP_BACKEND`; use `instanceId: "DEPLOYMENT_LB"`
for the deployment listener (no CI port is required). No Functions ID is used.

Each deployment/group owns its own gateway and API deployment. Standalone Edit,
including enabling LB on an existing CI, preserves the Gateway and API deployment
identifiers and endpoint. It deletes the original CI once the replacement is ACTIVE. Gateway provisioning proceeds independently and never blocks this
cleanup, including when Gateway provisioning fails. Managed Edit completes Gateway work in
the normal rolling job. The Gateway card lists saved configurations: use
**+ Add** in its header and each row’s pencil/trash icons to edit/remove settings.
Multiple Gateways can be configured. Each row shows only its newest available deployed API link, using the first
route (or deployment endpoint when route parameters need values). Links appear
automatically once available. Operation messages are not shown on the
card; failures are written to the CI Compose server log. Edit → Save closes the
editor after the server accepts the replacement; Gateway cutover and original-CI
deletion run on the server. No browser tab needs to remain open. The main-page
CI row shows replacement creation/removal and independent Gateway progress.
Private local checkpoints preserve work across server restarts.

**Stop** retains the gateway/LB, returns 503 from gateway routes and drains LB
backends. **Restart** restores deployed routes and LB traffic. **Delete** removes the CI/group and retains LB/NLB, API Gateway and its API
deployment. Delete these manually in OCI when no longer needed; retained
resources can incur charges. Removing saved Gateway settings detaches the
Gateway on the next CI Edit → Save and also retains its cloud resources.
See [manual cleanup](docs/MANUAL_NETWORK_CLEANUP.md).

Configure API Gateway management permissions in **Policies Setup**. Gateway
HTTPS ingress and access to backend/LB ports must already be allowed; CI Compose
does not change security rules. Routes are created without gateway authentication.
Existing gateway subnet/visibility and route prefix are immutable here. See the
[REST contract](LOCAL_REST_ENDPOINTS.md#oci-api-gateway) and
[Codex workflow](skills/ci-compose-rest/references/api-gateway.md).

## LB and Auto Scaling

The **LB and Auto Scaling** configuration card defines an OCI Load Balancer (LB) or Network Load Balancer (NLB), backend port, readiness check and minimum/maximum instance counts. Counts include the master. Automatic scale-out is optional: with it OFF, the controller maintains the configured minimum without adding instances in response to load.

The [`mikarinneoracle/ci-sidecar-autoscaler:2.0.3`](https://hub.docker.com/r/mikarinneoracle/ci-sidecar-autoscaler) controller is added automatically to the master. One image tag supports x86/amd64 and ARM/arm64. Replicas receive every application container and sidecar, including LogWriter, with the same environment and volume mounts; only the controller is excluded. Each deployment group creates its own LB/NLB and identifies its resources using a shared group tag. Adopting an arbitrary existing balancer is not supported.

### Configure and apply

1. Define the application containers, ports, volumes and optional FSS mounts. Configure resource-principal permissions through **Policies Setup**, including the controller's Container Instance and LB/NLB permissions. Deployment does not create a separate dynamic group or policy for each master.
2. Select **LB and Auto Scaling → + Add** and select **Enable Load Balancing**. Choose a balancer type, listener, backend port, readiness settings and subnet. A public balancer requires a public subnet; application instances may use a private subnet. Public/private subnet compatibility is checked when saving.
3. Set minimum/maximum instances and, if required, enable automatic scale-out. For the PHP lab, use an own HTTP probe on `/work`, a 350 ms threshold, two consecutive one-minute windows and a 60-second cooldown. Keep readiness on `/ready`.
4. Save the configuration. **Saving the card changes the template only.** Create a new deployment, or apply it to an existing standalone deployment using **Edit → Next → review summary → Save**. The summary shows the automatically added controller.
5. For an existing managed master, **Edit → Save** starts a rolling update. Saved instance bounds, automatic scale-out, scaling signal/probe, cooldown and drain time are applied to the replacement controller. Existing LB/network/listener and backend readiness settings are retained.
6. Click a row in the separate **Load balancer** panel to inspect live LB state, IP link, backend health and rolling-update progress. The configuration card shows saved settings; the LB panel shows deployed state.

### How scaling works

For the own HTTP probe signal, the controller probes each healthy backend directly about every ten seconds. It averages response times across the configured time window. The threshold must be exceeded for the configured number of consecutive windows before one replica is added. The controller waits for readiness and LB health, then observes the cooldown before evaluating another scale-out. The alternative **LB metrics** signal is available for an HTTP OCI LB. Unhealthy members stop load-driven scaling so a fault does not cause unlimited replica creation.

The maximum is a ceiling, not a target. If adding one replica brings measured latency below the threshold, the group stays at that size. There is **no automatic scale-down**. In **Load Balancer Details**, **Scale down to minimum** drains and removes excess replicas while retaining the master and LB/NLB. It appears only when the group exceeds its deployed minimum.

### Managed-group Resource Manager export

**Save in Resource Manager** in the group’s **Load Balancer Details** footer (also available on the managed master) exports an independent copy: the running master's application containers, sidecars and mounts, plus the selected configuration's saved LB/NLB and scaling settings. Terraform creates a new group ID, revision, master, minimum instances (including master), LB/NLB, backend set and listener. Runtime replicas above the minimum and source group IDs/IPs are not copied. Existing networking, NSGs, logs, FSS and shared IAM are reused. Application environment variables are included, so protect the stack configuration and state.

Export creates the **stack only**; it does not run Plan or Apply or change the source group. Review the stack before applying it. Terraform owns the baseline instances and LB resources; the controller registers backends and creates extra autoscaled replicas outside Terraform state. Do not mix CI Compose rolling/deletion operations with subsequent Terraform Apply on that copy: deleted/replaced Terraform resources will appear as drift. Terraform Apply does not implement CI Compose rolling updates. Before destroying the stack, delete the exported group through CI Compose to remove controller-created replicas too, then destroy/refresh the stack. Terraform alone cannot remove replicas outside its state.

**Duplicate** is only available for standalone deployments. Replicas and replaced masters cannot export independently. Standalone export is unchanged. Local Terraform validation covers LB, NLB and existing FSS definitions; a Resource Manager Plan/Apply acceptance run is still required.

### Rolling restart for image refresh

For a running, healthy LB-backed group, the master's **Restart group** performs a **rolling restart**. Use it to refresh application and sidecar images published under the same configured image references, while keeping the existing Container Instances and balancer. Changing an image URL/digest, environment variable or saved group settings still requires **Edit → Save**.

1. CI Compose sets an operation-specific maintenance tag on the existing LB/NLB. The controller acknowledges that its current tick is finished and pauses reconciliation and scaling; the pause survives the controller's own restart. No master tag or environment is changed.
2. The master, then each replica, is drained from new traffic, given the configured drain interval, stopped and started. Existing healthy peers keep serving. The drain flag is cleared and readiness/LB health must recover before the next member is touched.
3. After all members are healthy, CI Compose clears the maintenance marker. Automatic scaling resumes with a fresh measurement window and cooldown.

The LB/NLB resource, IP, listener, Container Instance IDs and deployed configuration remain. Backend drain flags and the temporary maintenance tag change during the operation. At least one healthy peer must remain before restarting a member of a multi-instance group. A single-instance group has an interruption; drain time limits and application behavior can still affect long-lived connections. [OCI stop/restart discards ephemeral storage](https://docs.oracle.com/en-us/iaas/Content/container-instances/restarting-a-container-instance.htm); use external persistent storage for data that must survive.

**Upgrade first:** rolling restart requires the updated `mikarinneoracle/ci-sidecar-autoscaler:2.0.3` controller with maintenance acknowledgement. Apply it once through master **Edit → Save** before using this feature on an existing group. An older controller cannot acknowledge the pause, so no member is restarted; cancel that preflight, upgrade, then retry. Pause failures before any drain/restart can be cancelled; later failures retain the pause and use **Resume update**. Completed member cycles are not repeated after lost responses or a server restart.

**Stop group** continues to stop the controller first and then every replica, leaving the LB/NLB allocated with drained backends; deployed Gateway routes return 503. **Restart group** on an already stopped/mixed-state group (or without an ACTIVE LB) uses the coordinated start/restart path: replicas first, master last. It undrains the restarted backends and restores Gateway HTTP routes. That recovery path is not advertised as uninterrupted rolling image refresh. Replica individual lifecycle controls remain unavailable. All operations preview the group and require confirmation; progress is in the LB modal. Controller image compatibility, new image contents and availability must be verified in the target OCI environment; local regression coverage is not cloud acceptance.

The [PHP lab](labs/autoscaling-php.html) includes a rolling-restart acceptance procedure with light traffic, backend-health checks and version verification.

### Rolling updates, removal and recovery

- **Master Edit → Save** drains, deletes and recreates the master once, then handles replicas one at a time. Each required replacement must pass backend health checks before the update continues. At least one healthy peer is required to keep serving while a member is replaced; a one-instance group has an interruption. IP addresses may change and ephemeral data is lost.
- **Delete on the master** previews and confirms deletion of the master/controller and replicas. LB/NLB, API Gateway and API deployments remain for manual cleanup in OCI. External persistent storage and IAM resources are retained. Replica lifecycle actions are managed through the master.
- **Return to standalone:** remove the saved LB and Auto Scaling configuration, then apply **master Edit → Save**. An ACTIVE standalone replacement is created before the old group is removed; when an LB exists it is also used to verify replacement readiness.
- **Failed initial LB creation:** if a rolling update stops before any resource changes, use **Cancel update**, remove the saved LB configuration, and apply **Edit → Save** to return to standalone. Wait for completion before re-adding corrected settings and enabling the controller again. Merely correcting the saved subnet does not update the old controller. Follow the [step-by-step recovery procedure](docs/AUTOSCALING.md#recovering-when-the-initial-lbnlb-was-never-created).
- **Interrupted updates:** local checkpoints survive browser reloads and CI Compose server restarts. Resume a failed operation after fixing its cause. Cancellation is available only for failed read-only preflight; it does not undo an operation that already changed resources.

Static OCI tags identify the group, role, deployment revision and compact configuration. Runtime health and operation progress are not continuously written to master tags. Controller runtime state lives in memory and is reconstructed from resources; the UI cache and resumable job checkpoints are stored locally under `.ci-compose/`. Keep this directory when restarting or upgrading CI Compose, and do not run overlapping operations against the same group. The master-only controller is not a highly available control plane: losing it stops further automatic scaling, while existing resources remain.

> **Network configuration is the user's responsibility.** CI Compose does not change security lists, NSG rules, routes or port access. Configure client-to-Gateway/LB, Gateway-to-LB/backend and LB-to-backend connectivity separately. Use immutable image digests or keep image tags unchanged while automatic scale-out is enabled: a newly created replica can otherwise pull a different image from retained instances. Enabling automatic scale-out asks for acknowledgement of this risk.

- [Architecture, settings, IAM and image build/publish instructions](docs/AUTOSCALING.md)
- [Rolling updates and deployment-group lifecycle](docs/ROLLING_UPDATES.md)
- [Apache/PHP auto-scaling lab](labs/autoscaling-php.html), also served at `/autoscaling-php.html`
- [Importable Apache/PHP Compose example](labs/autoscaling-php/compose.yaml) — public multi-architecture test image `mikarinneoracle/ci-compose-autoscaling-php:0.1.0`

## Benefits of using sidecars

> **Demo and test use only.** The bundled Sidecar Gallery images (OsReader, VaultReader, LogWriter and AdbWallet) and the CIComposeAutoscaler image are provided for demos, labs and evaluation. Do not deploy these images in production. See the [sidecar release notes](sidecars/README.md).
>
> For production, build and maintain sidecar images for your workload. Review their code and dependencies, grant only the OCI permissions they need, and test how they handle secrets, shared volumes and service failures. Scan images before release and keep their dependencies patched.

- **Faster changes without full redeploys**
Update configs, certs, or tooling by rebuilding only the sidecar container.
- **Clear separation of concerns**
Application logic stays isolated from configuration, observability, and automation.
- **Shared volumes for dynamic configuration**
Sidecars can update files that the main container consumes instantly.
- **Improved security and least privilege**
Application containers run without OCI credentials; sidecars handle OCI API access.
- **Observability without code changes**
Add or modify logging, metrics, and debugging tools independently of the app.
- **CI/CD-friendly lifecycle management**
Sidecars can reload supported configuration files independently. Container image or environment changes use deployment replacement; managed groups use the rolling update workflow.
- **Polyglot tooling support**
Use any runtime or tooling in sidecars without impacting the application image.
- **Kubernetes-style patterns, simplified**
Gain multi-container and sidecar benefits without managing Kubernetes clusters.

## What's New in 2.0.2

- **OCI API Gateway:** deployment-owned gateway creation with CI Create/Edit, HTTP backend route
  editor, JSON preview/import and lifecycle status. Backend deployments use the
  same project-name/group filter as the CI table.
- **Security updates:** patched Node runtime and dependency lockfiles for the app,
  controller and gallery sidecar build sources. Runtime images omit npm/yarn and
  refresh Alpine packages. Image publication/deployment is a separate release step.
- **Codex support:** dedicated selected-configuration API Gateway REST workflow.

## What's New in 2.0.0-beta.1

- **LB/NLB deployment groups:** master-only controller, backend registration, minimum/maximum instance counts and optional response-time-based scale-out.
- **Rolling application updates:** master and replicas are replaced in sequence, with drain time, health checks, progress in the LB modal and resumable local checkpoints.
- **Complete replica templates:** every application container and sidecar is copied to replicas; the controller remains exclusive to the master.
- **Separate configuration and live status:** the right-side card edits the template; the LB table and modal show deployed state, backend health, IP links and operation progress.
- **Group lifecycle controls:** confirmed whole-group Delete, explicit Scale down to minimum and a return-to-standalone flow through configuration removal and Edit → Save.
- **Safer recovery:** public-subnet validation, failed-preflight cancellation, stale-status indication and documented recovery when initial LB creation fails.
- **Scaling policy propagation:** master Edit → Save applies reviewed probe/signal, threshold/window and cooldown settings as well as instance bounds and drain time.
- **Apache/PHP lab:** multi-architecture public images, queue-based load testing, per-backend IP identity and application/controller logs through LogWriter.

**Beta validation:** local regression tests cover configuration validation, controller behavior, rolling updates, recovery and group operations. A hands-on OCI LB/PHP acceptance run has demonstrated initial LB/backend creation, rolling updates, replica sidecar retention, automatic scale-out from two to three instances with all three backends healthy, and group deletion. This does not establish production readiness or equivalent cloud acceptance for every NLB, architecture and failure scenario. Maximum-four scale-out has not yet been demonstrated in that run. A subsequent three-member OCI rolling restart completed successfully; a scoped live read confirmed all members ACTIVE, all backends healthy and the operation released. Application-image version changes and uninterrupted HTTP traffic during that restart were not independently verified.

The app version is **2.0.2**. The controller and four gallery sidecars use the **2.0.3** multi-platform release. The unrelated PHP lab application remains **0.1.0**. The [`1.0.0` branch](https://github.com/mikarinneoracle/ci-compose/tree/1.0.0) preserves the remote main revision from before this beta publication. See [rolling update documentation](docs/ROLLING_UPDATES.md) before operating managed groups.

## Earlier changes in 1.0.0

Version 1.0.0 builds on 0.1.2 with project-backed configuration, safer configuration management, and a tested Codex workflow:

- **File-backed shared configurations**: Configurations and their ports, volumes, and File Storage definitions are stored in `.ci-compose/configs.json`, so the UI and local REST API share one project definition.
- **Reliable configuration selection**: The active configuration remains selected after a browser reload. Creating a new configuration now resets every form field, including the default log group, so values do not leak from another configuration.
- **Confirmed configuration deletion**: The Configuration dialog has a **-** button for deleting the selected saved configuration. Deletion requires a confirmation and uses a revision check to prevent deleting a configuration changed elsewhere.
- **Scoped REST discovery for sidecars**: The local REST API now provides selected-configuration discovery for Object Storage objects, FSS, logs, Autonomous Databases, Vaults, and Vault Secret metadata. Secret values are never returned.
- **CI Compose Codex skill**: The repository includes a discoverable Codex skill that uses the local REST API exclusively, enforces the selected configuration scope, and keeps skill-created changes visible in the UI.
- **Deployment workflow alignment**: Skill-driven deployment creation follows CI Compose naming, tags, ports, volumes, and FSS definitions. Updates persist the replacement definition to the shared configuration before creating the OCI replacement, so the UI shows the planned change first; the original is removed automatically after the replacement create request succeeds.

## Earlier UI Changes (Version 0.1.2)

Version 0.1.2 adds native OCI File Storage Service (FSS) support to Container Instance workflows:

- **File Systems table**: The main page now includes a dedicated **File Systems** card next to Ports and Volumes for defining FSS-backed mounts.
- **FSS-backed Container Instance volumes**: Create and details workflows can include OCI File Storage exports as `OCI_FSS_FILE_SYSTEM` volumes and mount them into every container at the configured mount path.
- **FSS selectors and validation**: The File System modal loads mount targets, exports, and subnets from the configured OCI compartment and region, and validates FSS export options required by Container Instances.
- **Export path display**: FSS summaries and details show the export path (for example `/var`) instead of exposing long OCIDs as the primary display value.
- **Container Instance list filtering**: The main Container Instances card now filters by configured CI name using display names only, so tags or mount paths containing the same text do not cause unrelated instances to appear.
- **NGINX lab with FSS option**: The NGINX lab now shows both Object Storage and OCI File Storage paths, so web content can optionally come from an FSS export instead of the Object Storage sidecar.

Version 0.1.1 introduced a modern dark theme with a teal/cyan color palette, replacing the previous light theme. This update provides:

- **Dark Mode Interface**: A sleek dark slate background (#0f172a) that reduces eye strain, especially during extended use
- **Teal/Cyan Accent Colors**: Primary teal (#14b8a6) and cyan (#06b6d4) accents throughout the interface for a modern, professional appearance
- **Enhanced Readability**: Improved contrast ratios and carefully selected text colors ensure optimal readability in all lighting conditions
- **Consistent Styling**: All UI components including tables, modals, buttons, and forms have been updated to match the new dark theme
- **Terminal-Style Logs**: Container logs are displayed with a black background and white text, providing a familiar terminal-like experience
- **Container Instance Duplication**: Added a "Duplicate" button in the Container Instance details modal that allows you to quickly create a new instance with the same configuration. The instance name is automatically incremented (e.g., "pets 2" → "pets 3")
- **Policies moved to dedicated menu**: Dynamic group and policies setup has been moved from the Configuration modal to a dedicated **Policies Setup** menu item. Use **Policies Setup** in the navigation to configure OCI dynamic groups and policies for sidecars.
- **Sidecars with your own IAM credentials**: Sidecars can now be built and run using your own IAM credentials (e.g. OCI CLI config) instead of the default resource principal setting. See the **Policies Setup** modal, section "Running sidecars with your own IAM credentials", for instructions.

The new color scheme maintains excellent accessibility while providing a contemporary developer-focused aesthetic that aligns with modern development tools and IDEs.

**To load and run the latest version**, ensure you have the latest code by running `git pull origin main` before starting the application with `npm run dev` or `npm run prod`.

## Custom Sidecars

If you want to add a custom sidecar to this project, please contact [@mikarinneoracle](https://github.com/mikarinneoracle).

## License

This software is licensed under the Universal Permissive License (UPL), Version 1.0.

The Universal Permissive License (UPL) is a permissive open source license that allows you to use, modify, and distribute the software with minimal restrictions.

## Contact

For questions, support, or inquiries, please contact:

**Mika Rinne**  
[@mikarinneoracle](https://github.com/mikarinneoracle)

## Getting Started

### Getting Started with Codex Skills

This repository includes a repo-scoped Codex skill for operating CI Compose
through its local REST API. A user who clones the repository does **not** need
to copy the skill into a personal Codex folder: Codex discovers skills from
`.agents/skills` when it is started in the repository (or one of its
subdirectories).

After cloning, install and start CI Compose normally, then start a new Codex
session in the cloned repository:

```bash
git clone https://github.com/mikarinneoracle/ci-compose.git
cd ci-compose
npm install
npm run dev
```

Open the same folder in the Codex IDE extension, or run Codex from that folder.
The `ci-compose-rest` skill is then available. Invoke it explicitly with
`$ci-compose-rest` (or `/skills` in Codex CLI or the IDE extension), or let
Codex select it when the request matches its description.

Create a new saved configuration in the CI Compose **Configuration** dialog
before using the skill for deployment work. Enter the required configuration
values and save it normally. Alternatively, ask the skill to create a shared
configuration, then use the UI to finish or refine its settings. Once a saved
configuration is selected, you can continue using the skill for supported
operations. Changes made through the skill are persisted to the same project
configuration and are visible in the CI Compose UI.

The repository entry point at
`.agents/skills/ci-compose-rest/SKILL.md` loads the canonical instructions in
`skills/ci-compose-rest/SKILL.md`. This keeps the complete workflow and its
OCI access restrictions versioned with the project. The skill requires the
local CI Compose server to be running and uses only its REST API; it never
calls the OCI CLI directly. It is restricted to the selected CI Compose
configuration and its permitted Container Instance, Object Storage, existing
FSS, log, ADB/Vault/Secret metadata discovery, and read-only network
operations.

When the clone is updated with `git pull`, Codex detects changes to local
skills automatically. If an updated skill does not appear in an already open
session, restart Codex. To use the skill outside this repository, install or
symlink the canonical skill into a user-level Codex skill location instead.

For the 2.0 managed-group workflow, the skill distinguishes standalone replacement
from server-managed rolling updates, group Stop/Restart and scale down. On
2026-11-04, the user reported that the PHP lab worked without issues through the
updated skill. See the [acceptance checklist and evidence scope](docs/CODEX_PHP_ACCEPTANCE.md)
for repeat runs; individual scenarios were not independently recorded in this session.

### Prerequisites

Before you begin, ensure you have:

- **Node.js 22.23.5 or later in the 22.x LTS line** (or Node 24.22.3+ / 26.13.1+ LTS). Use `nvm install && nvm use` with the included `.nvmrc`. Node 20 and older are unsupported.
- **Oracle Cloud Infrastructure (OCI) CLI** properly configured with valid credentials

### Installation

1. **Clone the repository:**
   ```bash
   git clone https://github.com/mikarinneoracle/ci-compose.git
   cd ci-compose
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Start the application:**
   ```bash
   npm run dev
   ```
   
   For production use:
   ```bash
   npm run prod
   ```
   
   The application will start on `http://localhost:3000` by default.

### Runtime security updates

The 2026-12-01 update targets Node 22.23.5, including the fixes in the
[November 2026 Node.js security release](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases/).
The application and controller lockfiles include updated OCI SDK, Express and
YAML dependencies. Archiver 8 uses `ZipArchive`; scoped `minimatch` overrides
for nodemon and readdir-glob remove the remaining vulnerable matcher versions.
Keep both overrides until the upstream packages require a patched matcher.

Use the Node version from `.nvmrc` before `npm ci` and restarting the server.
This repository update does not replace an already installed system Node binary. Gallery and controller images use the unified `2.0.3` tag for both architectures; saved deployments retain their explicit old image references until reviewed and updated.
Rebuild and deploy the autoscaler and Node lab images to apply their pinned base
image updates; running containers and previously published images are unchanged.
Run `npm audit` here and `npm --prefix server/autoscaling audit` to check both
independent dependency trees.

### Configuration

Once the application is running, access the Configuration menu to set up your environment:

1. **CI Name:** Enter a name for your container instance deployments and respective settings. This name will be used as a prefix for all container instances you create and will help organize your deployments.

2. **Compartment:** Select the OCI compartment where you want to create and manage your container instances.

3. **Default Subnet:** Choose the default subnet for your container instances. This subnet is preselected during instance creation but can be overridden on a per-instance basis if required.

   When using a private subnet for container instance creation, access must be provided through an OCI API Gateway or Load Balancer, with the corresponding security rules configured manually. Using a private subnet is generally recommended as a best practice for improved security.

4. **Default Log Group (Optional):** Select a default log group if you want to view container logs through the web interface using the OCI Logging sidecar. This configuration is optional.

5. **Additional Settings:** Configure other settings such as:
   - OCI Config File Path (default: `~/.oci/config`)
   - OCI Config Profile (default: `DEFAULT`)
   - Region (dropdown loaded from the selected OCI CLI profile; required)
   - Auto-Reload Time (in seconds, 0 to disable)

For **Dynamic Group & Policies Setup for Sidecars**, use the **Policies Setup** menu (see [Policies Setup](#policies-setup) below).

The selected existing OCI CLI profile must contain an explicit `region` entry.
For example, add or update this line inside its section, retaining the profile's
other credentials/settings:

```ini
[DEFAULT]
region=us-phoenix-1
```

Choose the matching **OCI Config File Path** and **OCI Config Profile**, then click
**Refresh** beside Region. Region cannot be typed manually; the dropdown contains
the region from that profile. Use a separate valid CLI profile for another region.
If the entry is missing or cannot be read, configuration Save is blocked until
Refresh succeeds. The region is loaded before refreshing compartments, subnets
and log groups; select a subnet in that region.

After completing the configuration, you can start creating and managing container instances through the web interface.

### Policies Setup

Use **Policies Setup** in the navigation to configure OCI dynamic groups and policies for sidecars.

**Dynamic Group & Policies Setup for Sidecars:** CI Compose can use an OCI Dynamic Group and policies to enable resource principal authentication for container instances. After selecting a compartment in the Policies Setup modal, the application will generate:

- **Dynamic Group Rule:** A rule that matches all container instances in the selected compartment. The dynamic group is named "ci-compose" and uses your active domain from the root compartment.
- **Policies:** Required policies for the dynamic group to manage resources in the selected compartment. These include permissions for Object Storage, Logging, Vault/Secrets, Networking, Compute, Resource Manager, Container Instances, Autonomous Database, API Gateway, and the LB/NLB and metrics access needed by the controller. Logging uses `use log-content` to allow sidecars to read log content and write entries to existing logs; it does not grant permission to create logs or log groups.

Click the "Create/Update Dynamic Group" and "Create/Update Policies" buttons to apply these configurations. The dynamic group is created in the root compartment, while policies are created in the selected compartment. These policies are required when sidecars run as resource principal to access OCI services.

**FSS note:** OCI File Storage Service mounts are configured directly in the Container Instance create request, not through sidecars. The OCI principal used to run CI Compose and create the Container Instance must have permission to use the referenced FSS resources, for example `Allow group <group-name> to use file-family in tenancy` when the Container Instance and FSS resources are in the same tenancy. This is separate from the sidecar dynamic group policies generated by the Policies Setup page.

**Using your own IAM credentials:** Instead of resource principal, you can use your own IAM credentials by rebuilding sidecars with your OCI CLI setup. See the **Policies Setup** modal, section "Running sidecars with your own IAM credentials", for step-by-step instructions.

## Requirements

- Node.js (use the patched LTS version in `.nvmrc`, also for the bundled load generator)
- OCI CLI available on the CI Compose server for the LB subnet selector
- Access to an OCI tenancy with the appropriate permissions to use Container Instances, Networking, Logging, Vault, Object Storage, and File Storage services, where applicable
- OCI SDK credentials configured (via `~/.oci/config` or environment variables)

## Docker Compose Import

CI Compose supports importing Docker Compose YAML files to quickly set up OCI Container Instances. This feature allows you to:

- Import standard Docker Compose configurations
- Convert Docker Compose services to OCI Container Instances
- Support for `image`, `command`, `entrypoint`, `environment`, `ports`, `volumes`, and `depends_on`
- Automatic merging of volumes and ports with existing configurations

To use this feature:
1. Click the "Import Compose" button in the Container Instances section
2. Paste your Docker Compose YAML or upload a file
3. Configure OCI-specific settings (compartment, subnet, architecture)
4. Review and create the Container Instance

For more details and examples, see the [Labs](labs/README.md) section.

## CI/CD Integration

You can export a standalone Container Instance or an independent managed-group copy to OCI Resource Manager (Terraform). For managed groups, export through the master and review the ownership limits above. The stack does not import existing resources.

### Exporting to OCI Resource Manager

1. **Create or configure your Container Instance** using the CI Compose UI or by importing a Docker Compose file
2. **Export to Resource Manager**: 
   - Open the Container Instance details modal
   - Click **Save in Resource Manager** (on the master for managed groups)
   - An OCI Resource Manager Stack is created; no Plan or Apply job is started
   - The stack can be executed using the OCI Cloud Console UI or via CLI/pipeline (see examples below)

### Using in CI/CD Pipelines

After exporting a Container Instance configuration to OCI Resource Manager from the CI Compose UI, you can use the exported stack in your CI/CD pipeline. The stack ID is provided when you export from the UI.

#### Example: Apply Stack using OCI CLI

```bash
# Use the stack ID that was created when exporting from CI Compose UI
# The stack ID is displayed after exporting in the CI Compose UI

# Apply the stack (create/update resources)
oci resource-manager job create-apply-job \
  --stack-id <stack-ocid-from-ui-export> \
  --execution-plan-strategy AUTO_APPROVED

# Or use plan and apply separately
oci resource-manager job create-plan-job \
  --stack-id <stack-ocid-from-ui-export>

oci resource-manager job create-apply-job \
  --stack-id <stack-ocid-from-ui-export> \
  --execution-plan-strategy APPROVED \
  --plan-job-id <plan-job-ocid>
```

#### Example: GitHub Actions Workflow

```yaml
name: Deploy Container Instance

on:
  push:
    branches: [ main ]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      
      - name: Configure OCI CLI
        uses: oracle-actions/configure-oci-cli@v1
        with:
          config-file-content: ${{ secrets.OCI_CONFIG }}
          private-key-content: ${{ secrets.OCI_PRIVATE_KEY }}
          passphrase: ${{ secrets.OCI_PASSPHRASE }}
          fingerprint: ${{ secrets.OCI_FINGERPRINT }}
          tenancy-id: ${{ secrets.OCI_TENANCY_ID }}
          user-id: ${{ secrets.OCI_USER_ID }}
          region: ${{ secrets.OCI_REGION }}
      
      - name: Apply Stack
        run: |
          # Use the stack ID that was created when exporting from CI Compose UI
          # Store the stack ID as a GitHub secret: OCI_STACK_ID
          oci resource-manager job create-apply-job \
            --stack-id ${{ secrets.OCI_STACK_ID }} \
            --execution-plan-strategy AUTO_APPROVED
      
      # Alternative: Use plan and apply separately for more control
      # - name: Plan Stack
      #   run: |
      #     PLAN_JOB_ID=$(oci resource-manager job create-plan-job \
      #       --stack-id ${{ secrets.OCI_STACK_ID }} \
      #       --query 'data.id' --raw-output)
      #     echo "PLAN_JOB_ID=$PLAN_JOB_ID" >> $GITHUB_ENV
      #     # Wait for plan to complete and review
      # 
      # - name: Apply Stack
      #   run: |
      #     oci resource-manager job create-apply-job \
      #       --stack-id ${{ secrets.OCI_STACK_ID }} \
      #       --execution-plan-strategy APPROVED \
      #       --plan-job-id ${{ env.PLAN_JOB_ID }}
```

#### Container Rebuilds Without Stack Changes

For scenarios where you only need to rebuild containers (e.g., after updating container images due to a code change) without making changes to the infrastructure stack (networking, volumes, resource limits, etc.), you can simply restart the container instance using the OCI CLI. This approach is faster than a full stack apply and preserves the existing IP address.

**When to use restart instead of stack apply:**
- Container image updates (e.g., after updating container images due to a code change)
- Application code changes that don't require infrastructure modifications
- Configuration changes managed through sidecars (e.g., Vault sidecar for secrets, Object Storage sidecar for Prometheus/Grafana configurations, ADB Wallet sidecar for Autonomous Database wallet management) - sidecars will reload their configuration during restart
- Quick container refresh without infrastructure changes

**Example: Restart Container Instance using OCI CLI**

```bash
# Restart a container instance by its OCID
oci container-instances container-instance restart \
  --container-instance-id <container-instance-ocid>

# Example with a specific container instance OCID
oci container-instances container-instance restart \
  --container-instance-id ocid1.containerinstance.oc1.iad.unique-id
```

**Example: Restart in CI/CD Pipeline**

```yaml
- name: Restart Container Instance
  run: |
    # Restart the container instance after image updates
    oci container-instances container-instance restart \
      --container-instance-id ${{ secrets.OCI_CONTAINER_INSTANCE_ID }}
```

> **Note:** The restart command will pull the latest image versions and restart all containers in the instance, including sidecars. This means sidecars (such as Vault for secrets management, ADB Wallet for Autonomous Database wallet management) will reload their configuration, making configuration changes convenient without requiring a full stack apply. Additionally, sidecars like Object Storage can be configured to periodically reload configurations (e.g., for Prometheus and Grafana), enabling configuration updates without even needing container restarts. For infrastructure changes (networking, volumes, resource limits, etc.), you should use the full stack apply process described above.

### Benefits

- **Version Control**: Track Container Instance configurations in Git
- **Automated Deployments**: Integrate with CI/CD pipelines
- **Infrastructure as Code**: Manage OCI resources declaratively
- **Reproducibility**: Deploy the same configuration across environments

## Labs

For experimental features and labs, see [Labs](labs/README.md).

The NGINX lab has been updated for 0.1.2 with an optional OCI File Storage path alongside the original Object Storage flow, including FSS setup steps and screenshots.

Master **Edit → Save** supports [rolling application updates](docs/ROLLING_UPDATES.md), with minimum instance counts, backend draining and a progress dialog. Saving the LB and Auto Scaling configuration alone never changes an existing deployment.
