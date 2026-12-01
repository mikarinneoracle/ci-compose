# Manual LB/NLB and API Gateway cleanup

CI Compose Delete removes Container Instances (the master and replicas for a
managed group). It retains load balancers, network load balancers, API Gateways
and API deployments. Removing their saved configuration and using Edit → Save
also retains these cloud resources. They can continue to incur charges.

Stop retains these resources as well: Gateway routes return 503 and group LB
backends are drained. Restart restores the deployed routing configuration.
Create and Edit → Save continue to create/update configured Gateway HTTP routes.

After CI deletion or removal of the corresponding saved settings:

1. In the OCI Console, select the deployment's region and compartment. Identify
   the exact resources by name, OCID and ownership tags: `ciComposeGroup` for
   LB/NLB, and `ciComposeConfiguration` / `ciComposeDeployment` for API Gateway
   and API deployments. Confirm no running deployment still needs them.
2. For a Gateway, wait until provisioning or another operation has finished.
   Delete its API deployments first, then delete the Gateway. If other API
   deployments use that Gateway, retain it until their owners no longer need it.
3. Delete the corresponding LB or NLB manually after confirming that no active
   application or Gateway route uses its listener.
4. Verify the resources have been deleted. Keep shared networking, IAM, logs,
   FSS and other persistent storage unless you intend to remove those separately.

A failed Edit → Save can leave both the old and replacement CI running. Inspect
both before retrying or deleting either; confirm the replacement and its routes
work before deleting the original. Do not retry Save just to close the dialog,
as that can create another replacement. Replacement cleanup waits only for the
new CI to be ACTIVE. Pending or failed Gateway provisioning does not retain the
old CI; Gateway issues must be resolved separately.
