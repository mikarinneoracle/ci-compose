'use strict';
const common = require('oci-common');
const ci = require('oci-containerinstances');
const core = require('oci-core');
const lb = require('oci-loadbalancer');
const nlb = require('oci-networkloadbalancer');
const monitoring = require('oci-monitoring');
const { GROUP_TAG, ROLE_TAG, ENDPOINT_TAG, loadBalancerDetails } = require('./model');

async function paginate(call, field) {
  const result = []; let page;
  do {
    const response = await call(page);
    result.push(...(field(response) || []));
    page = response.opcNextPage;
  } while (page);
  return result;
}
async function probe(ip, port, path, timeoutMs, expectedStatus = 200) {
  const start = performance.now();
  try {
    // Redirects are not followed: a successful health response must come from this backend.
    const response = await fetch(`http://${ip.includes(':') ? `[${ip}]` : ip}:${port}${path}`, {
      signal: AbortSignal.timeout(timeoutMs), redirect: 'manual'
    });
    if (response.body) await response.body.cancel();
    return { ok: response.status === expectedStatus, ms: performance.now() - start };
  } catch (_) { return { ok: false, ms: performance.now() - start }; }
}
class OciAdapter {
  constructor(provider, settings, clients = {}) {
    this.settings = settings; this.provider = provider;
    const auth = { authenticationDetailsProvider: provider };
    this.ci = clients.ci || new ci.ContainerInstanceClient(auth);
    this.network = clients.network || new core.VirtualNetworkClient(auth);
    this.balancer = clients.balancer || (settings.loadBalancer.type === 'nlb' ? new nlb.NetworkLoadBalancerClient(auth) : new lb.LoadBalancerClient(auth));
    this.monitoring = clients.monitoring || (settings.signal.source === 'lbMetrics' ? new monitoring.MonitoringClient(auth) : null);
    for (const client of [this.ci, this.network, this.balancer, this.monitoring].filter(Boolean)) {
      client.regionId = common.Region.getRegionIdFromShortCode(settings.region);
    }
  }
  async getTaggedInstance(id) {
    const response = await this.ci.getContainerInstance({ containerInstanceId: id });
    return { instance: response.containerInstance, etag: response.etag };
  }
  async updateTags(id, freeformTags, etag) {
    return this.ci.updateContainerInstance({ containerInstanceId: id, ifMatch: etag,
      updateContainerInstanceDetails: { freeformTags } });
  }
  async listInstances() {
    return paginate(page => this.ci.listContainerInstances({ compartmentId: this.settings.compartmentId, limit: 100, page }), r => r.containerInstanceCollection.items);
  }
  // Raw CI transport preserves FSS fields not represented by the bundled SDK's models.
  async rawInstance(method, path, details, token) {
    const request = await common.composeRequest({ baseEndpoint: this.ci.endpoint, defaultHeaders: {}, path, method,
      bodyContent: details ? JSON.stringify(details) : undefined, pathParams: {}, queryParams: {},
      headerParams: { ...(details ? { 'Content-Type': 'application/json' } : {}), ...(token ? { 'opc-retry-token': token } : {}) } });
    await new common.DefaultRequestSigner(this.provider).signHttpRequest({ method: request.method,
      headers: request.headers, uri: request.uri, body: request.body }, false);
    const response = await fetch(request.uri, { method, headers: request.headers, body: request.body || undefined,
      signal: AbortSignal.timeout(45000) });
    if (!response.ok) {
      const error = new Error(`Container Instance ${method} failed: HTTP ${response.status}`);
      error.statusCode = response.status; throw error;
    }
    return response.json();
  }
  async getInstance(id) {
    return this.rawInstance('GET', `/containerInstances/${encodeURIComponent(id)}`);
  }
  async containers(instance) {
    return Promise.all(instance.containers.map(async c => (await this.ci.getContainer({ containerId: c.containerId || c.id })).container));
  }
  async createChild(details, token) {
    if (details.volumes?.some(v => v.volumeType === 'OCI_FSS_FILE_SYSTEM')) return this.rawInstance('POST', '/containerInstances', details, token);
    return (await this.ci.createContainerInstance({ createContainerInstanceDetails: details, opcRetryToken: token })).containerInstance;
  }
  async privateIp(instance) {
    const vnic = instance.vnics?.find(v => v.purpose === 'PRIMARY') || instance.vnics?.[0];
    if (!vnic) return null;
    const response = await this.network.getVnic({ vnicId: vnic.vnicId || vnic.id });
    return response.vnic.privateIp;
  }
  async findBalancer() {
    const network = this.settings.loadBalancer.type === 'nlb';
    const balancers = await paginate(page => network
      ? this.balancer.listNetworkLoadBalancers({ compartmentId: this.settings.compartmentId, page })
      : this.balancer.listLoadBalancers({ compartmentId: this.settings.compartmentId, page }),
    r => network ? r.networkLoadBalancerCollection.items : r.items);
    const matches = balancers.filter(b => b.freeformTags?.[GROUP_TAG] === this.settings.groupId && !['DELETED', 'DELETING', 'FAILED'].includes(b.lifecycleState));
    if (matches.length > 1) throw new Error('Multiple load balancers belong to this group; manual reconciliation required');
    return matches[0];
  }
  async createBalancer(token) {
    for (const subnetId of this.settings.loadBalancer.create.subnetIds) {
      const { subnet } = await this.network.getSubnet({ subnetId });
      if (subnet.compartmentId !== this.settings.compartmentId) throw new Error('LB subnet is outside the selected compartment');
    }
    const details = loadBalancerDetails(this.settings);
    if (this.settings.loadBalancer.type === 'nlb') {
      const response = await this.balancer.createNetworkLoadBalancer({ createNetworkLoadBalancerDetails: details, opcRetryToken: token });
      return response.networkLoadBalancer?.id || null;
    }
    const response = await this.balancer.createLoadBalancer({ createLoadBalancerDetails: details, opcRetryToken: token });
    return response.loadBalancer?.id || null; // LB create returns a work request; discover by immutable group tag on the next tick.
  }
  async getBalancer(id) {
    const response = this.settings.loadBalancer.type === 'nlb'
      ? await this.balancer.getNetworkLoadBalancer({ networkLoadBalancerId: id })
      : await this.balancer.getLoadBalancer({ loadBalancerId: id });
    return response.networkLoadBalancer || response.loadBalancer;
  }
  validateBalancer(balancer) {
    const config = this.settings.loadBalancer;
    const listeners = Object.values(balancer.listeners || {});
    if (!listeners.some(listener => listener.defaultBackendSetName === config.backendSetName && listener.protocol === config.protocol)) {
      throw new Error('LB listener/backend set does not match the configured application protocol');
    }
  }
  async backendStatus(id, ip) {
    const config = this.settings.loadBalancer;
    const address = { backendSetName: config.backendSetName,
      ...(config.type === 'nlb' ? { networkLoadBalancerId: id } : { loadBalancerId: id }) };
    const { backendSet } = await this.balancer.getBackendSet(address);
    const backend = backendSet.backends?.find(b => b.ipAddress === ip && b.port === config.backendPort);
    if (!backend) return 'NOT_REGISTERED';
    const { backendHealth } = await this.balancer.getBackendHealth({ ...address, backendName: backend.name || `${ip}:${config.backendPort}` });
    return backendHealth?.status || 'UNKNOWN';
  }
  async claimEndpoint(instanceId, ip) {
    const { instance, etag } = await this.getTaggedInstance(instanceId);
    if (instance.freeformTags?.[GROUP_TAG] !== this.settings.groupId) throw new Error('Endpoint ownership group does not match');
    if (instance.freeformTags[ENDPOINT_TAG] === ip) return true;
    const tags = { ...instance.freeformTags, [ENDPOINT_TAG]: ip };
    if (Object.keys(tags).length > 10) throw new Error('Endpoint ownership tag exceeds tag limit');
    await this.updateTags(instanceId, tags, etag);
    return false; // Wait until the metadata is visible before registering this address.
  }
  async deregister(id, ip) {
    const config = this.settings.loadBalancer;
    const address = { backendSetName: config.backendSetName,
      ...(config.type === 'nlb' ? { networkLoadBalancerId: id } : { loadBalancerId: id }) };
    const { backendSet } = await this.balancer.getBackendSet(address);
    const backend = backendSet.backends?.find(b => b.ipAddress === ip && b.port === config.backendPort);
    if (!backend) return;
    try { await this.balancer.deleteBackend({ ...address, backendName: backend.name || `${ip}:${config.backendPort}` }); }
    catch (error) { if (error.statusCode !== 404) throw error; }
  }
  async register(id, ip) {
    const config = this.settings.loadBalancer;
    const address = { backendSetName: config.backendSetName,
      ...(config.type === 'nlb' ? { networkLoadBalancerId: id } : { loadBalancerId: id }) };
    const response = await this.balancer.getBackendSet(address);
    const set = response.backendSet;
    if (!set) throw new Error('Configured backend set was not found');
    const health = set.healthChecker;
    const expected = this.settings.health;
    if (health && (health.protocol !== 'HTTP' || health.urlPath !== expected.path ||
      (health.port || config.backendPort) !== expected.port || (health.returnCode || 200) !== expected.status)) {
      throw new Error('Existing LB health policy does not match the approved HTTP readiness configuration');
    }
    const backend = set.backends?.find(b => b.ipAddress === ip && b.port === config.backendPort);
    if (!backend) {
      try {
        await this.balancer.createBackend({ ...address, createBackendDetails: {
          ipAddress: ip, port: config.backendPort, weight: 1,
          ...(config.type === 'nlb' ? { name: `${ip}:${config.backendPort}` } : {})
        } });
      } catch (error) { if (error.statusCode !== 409) throw error; }
      return false; // Work request and health checks complete asynchronously.
    }
    const responseHealth = await this.balancer.getBackendHealth({ ...address, backendName: backend.name || `${ip}:${config.backendPort}` });
    return responseHealth.backendHealth?.status === 'OK';
  }
  probe(ip, path, health = false) {
    const { health: readiness, signal, loadBalancer } = this.settings;
    return probe(ip, health ? readiness.port : loadBalancer.backendPort, path,
      health ? readiness.timeoutMs : signal.timeoutMs, health ? readiness.status : 200);
  }
  async metrics(id, now) {
    const set = this.settings.loadBalancer.backendSetName;
    const filters = `{resourceId="${id}",backendSetName="${set}",lbComponent="backendSet"}`;
    const query = async (metric, aggregate) => {
      const response = await this.monitoring.summarizeMetricsData({ compartmentId: this.settings.compartmentId,
        summarizeMetricsDataDetails: { namespace: 'oci_lbaas', query: `${metric}[1m]${filters}.grouping().${aggregate}()`,
          startTime: new Date(now - 180000), endTime: new Date(now) } });
      return response.items.flatMap(item => item.aggregatedDatapoints || []);
    };
    const [latency, requests] = await Promise.all([query('responseTimeHttpHeader', 'mean'), query('httpRequests', 'sum')]);
    const points = latency.filter(p => Number.isFinite(p.value) && +new Date(p.timestamp) < Math.floor(now / 60000) * 60000).sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    for (const point of points) {
      const timestamp = +new Date(point.timestamp);
      const count = requests.find(p => +new Date(p.timestamp) === timestamp)?.value;
      if (now - timestamp <= 120000 && Number.isFinite(count)) return { id: timestamp, ms: point.value, requests: count };
    }
    return null;
  }
}
module.exports = { OciAdapter, probe, paginate };
