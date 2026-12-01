# API Gateway as a CI deployment template

`projectResources.apiGateway` is configuration applied by **CI Create** or
**Edit → Save**, like load balancing. There is no separate gateway deployment
command, UI button or `/api/api-gateway/apply` route.

## Configure and preview

Load the selected configuration/revision and preserve all other resources.
GET `/api/api-gateway/options?configId=...` returns subnets, configured
`deploymentPorts`, and ACTIVE CI backend examples matching the same name/group
rules as the CI table. Use a configured port for `CURRENT_DEPLOYMENT`, or choose
an existing matching container as a template. Do not select another project's CI.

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

An existing container template may include `instanceId`, `containerName` and its
configured `port`. These are selection metadata; Create/Edit rebinds them to the
new CI's corresponding container. Do not use Functions fields. The route must
match an exposed port/container in the actual CI create payload. With LB enabled,
all routes must target its configured backend port so the stable LB listener can
serve the group through rolling updates and scale-out.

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
  The existing Gateway/endpoint is rebound to the new CI. When `gatewayOperation`
  is returned, GET `/api/api-gateway?configId=...` until that operation is complete
  before deleting the original through the scoped CI endpoint. Retain the
  original on a failed/pending cutover; do not blindly create another replacement.
- **Managed master Edit → Save:** use the normal rolling job. Gateway changes
  finish within the same operation. The owned LB provides a stable route target.
- **Stop:** use standalone scoped Stop or the confirmed whole-group job. Gateway
  remains allocated with stock 503 responses. LB backends are drained. OCI
  Gateway/LB resources have no equivalent CI power-off; retained resources can
  still incur charges.
- **Restart:** use the corresponding CI/group restart. Saved template edits are
  not applied by power actions. Previously deployed HTTP routes and LB traffic
  are restored. Group replicas are never operated individually.
- **Delete:** use the existing confirmed CI/group deletion. Only Gateway/API
  deployment resources tagged for that exact deployment and configuration are
  removed; the API deployment is deleted before its Gateway. Other deployments'
  endpoints and external storage remain untouched.

Status is `GET /api/api-gateway?configId=...`, returning `deployments` with owner
ID, CI/group, status, message, endpoint and error. Persistent private checkpoints
under `.ci-compose/api-gateways/` resume pending work after server restart. Do not
edit/delete them to bypass an error. Bounded waits may report a failed operation;
inspect actual resources and correct the cause before CI Edit → Save. Do not
promise uninterrupted traffic from lifecycle state alone.

Removing the template takes effect on the next CI Edit → Save and removes the
owned gateway. Existing gateway subnet/visibility and route prefix are immutable
in this workflow; do not work around that by deleting unrelated resources.

REST removal requires explicit `projectResources.removeApiGateway: true` and no
`apiGateway` template, followed by CI Edit → Save. Omission alone preserves the
deployed gateway. Saving a new Gateway template clears removal intent.
