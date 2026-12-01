# API Gateway as a CI deployment template

`projectResources.apiGateway` is configuration applied by **CI Create** or
**Edit → Save**, like load balancing. There is no separate gateway deployment
command, UI button or `/api/api-gateway/apply` route.

## Configure and preview

Load the selected configuration/revision and preserve all other resources.
GET `/api/api-gateway/options?configId=...` returns subnets, configured
`deploymentPorts`, and ACTIVE CI backend examples matching the same name/group
rules as the CI table. Use a configured port for `CURRENT_DEPLOYMENT`, or choose
an existing matching container as a fixed target. `deploymentLoadBalancer: true`
adds the optional `DEPLOYMENT_LB` listener target. Do not select another project's CI.

```json
{
  "displayName": "Application API",
  "subnetId": "<returned-subnet-id>",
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

An existing container selection includes `instanceId`, `containerName` and its
configured `port`. `CURRENT_DEPLOYMENT` follows the new CI on Edit → Save; a
selected original CI also follows its replacement. Other explicit CIs remain
fixed. For the optional owned LB/NLB listener use `instanceId: "DEPLOYMENT_LB"`
with `type: "HTTP_BACKEND"` and timeout, without a CI port. This requires LB
configuration. Only these routes use the LB; direct routes remain independent
of the LB backend port. Do not use Functions fields.

POST `/api/api-gateway/preview?configId=...` with `{ "settings": settings }`.
Before a CI exists, the preview shows a private-IP placeholder. Actual deployment
uses its first VNIC private IP and configured port, or the owned LB listener.
`/{path*}` becomes `/${request.path[path]}`. Timeout is 0–300 seconds; methods
support GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS or ANY alone; use 1–50 routes.

Save the exact settings with `PUT /api/configs/:configId` and the latest revision.
Explain that this updates the configuration only; apply through CI Create/Edit.
Explain PUBLIC/PRIVATE visibility, prefix, route/backend map and lack of gateway
authentication before any deployment mutation. HTTPS gateway ingress and access
to the backend/LB must already be allowed. Do not modify network rules or generic
IAM; shared management permissions can be reviewed in UI Policies Setup.

## Apply through CI lifecycle

- **Create:** POST the ordinary CI payload with selected `configId`. The server
  validates the Gateway template before CI creation, then persists an asynchronous
  operation. Gateway and route deployment are provisioned automatically after
  CI/LB readiness; there is no second apply step.
- **Standalone Edit → Save:** include `replacesInstanceId` for the original CI.
  The existing Gateway/endpoint is rebound to the new CI. HTTP 202 returns
  `replacementOperation`; server-side work waits for the replacement CI to be
  ACTIVE and deletes the original independently of Gateway provisioning. Do not poll resources as part of Save or send a second Delete.
  Report acceptance and let the main page show progress. Inspect scoped
  `GET /api/replacements?configId=...` when asked for status. A failed/inactive
  replacement CI retains the original; do not blindly create another replacement.
- **Managed master Edit → Save:** use the normal rolling job. Gateway changes
  finish within the same operation. Routes selecting the owned LB use its stable listener; direct routes follow the replacement CI.
- **Stop:** use standalone scoped Stop or the confirmed whole-group job. Gateway
  remains allocated with stock 503 responses. LB backends are drained. OCI
  Gateway/LB resources have no equivalent CI power-off; retained resources can
  still incur charges.
- **Restart:** use the corresponding CI/group restart. Saved template edits are
  not applied by power actions. Previously deployed HTTP routes and LB traffic
  are restored. Group replicas are never operated individually.
- **Delete:** use the existing confirmed CI/group deletion. LB/NLB, Gateway
  and API deployment resources remain allocated. Tell the user to delete them
  manually in OCI when no longer needed; do not automate their deletion. See
  [manual cleanup](../../../docs/MANUAL_NETWORK_CLEANUP.md).

Status is `GET /api/api-gateway?configId=...`, returning `deployments` with owner
ID, CI/group, status, message, endpoint and error. Persistent private checkpoints
under `.ci-compose/api-gateways/` resume pending work after server restart. Do not
edit/delete them to bypass an error. Bounded waits may report a failed operation;
inspect actual resources and correct the cause before CI Edit → Save. Do not
promise uninterrupted traffic from lifecycle state alone.

Removing the template takes effect on the next CI Edit → Save and detaches the
Gateway. Its OCI resources remain allocated for manual cleanup. Existing gateway subnet/visibility and route prefix are immutable
in this workflow; do not work around that by deleting unrelated resources.

REST removal requires explicit `projectResources.removeApiGateway: true` and no
`apiGateway` template, followed by CI Edit → Save. Omission alone preserves the
deployed gateway. Explicit removal detaches it without cloud deletion. Saving a new Gateway template clears removal intent.

## Multiple Gateway configurations

`projectResources.apiGateway` accepts a legacy single template or an array of
1–20 templates. Each array entry has a unique stable `id` (1–80 letters, digits,
underscores or hyphens). Preserve IDs on edits, including rename. Use `default`
for the original entry when converting a legacy single template to an array.
Preserve sibling templates when adding/editing/removing one. Each entry creates
its own Gateway/API deployment for the CI/group; removed entries are detached
on Edit → Save and their OCI resources remain for manual cleanup.

Gateway operations (`gatewayOperation.ids` or `gatewayOperation.id`) run
independently of replacement cleanup. The server deletes the original once the
replacement CI is ACTIVE, even if Gateway provisioning is pending or failed.
Clients do not perform this wait or deletion; `replacementOperation` tracks
that persisted server work. Stop/Restart/Delete
apply to all linked entries. The card only lists saved configurations with row
edit/remove controls and header + Add. It does not show operation messages;
failures are written to the CI Compose server log. The scoped REST status
endpoint remains available for diagnostics.
