'use strict';
const fs = require('node:fs');
const path = require('node:path');
class RuntimeCache {
  constructor(file = path.join(__dirname, '../../.ci-compose/runtime.json')) { this.file = file; }
  read() {
    if (!fs.existsSync(this.file)) return { version: 1, snapshots: {} };
    const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (value.version !== 1 || !value.snapshots) throw new Error('Invalid local runtime cache');
    return value;
  }
  getOperation(configId, instanceId) { return this.read().operations?.[`${configId}:${instanceId}`] || null; }
  putOperation(configId, instanceId, data) {
    const value = this.read(); value.operations ||= {};
    value.operations[`${configId}:${instanceId}`] = data;
    this.write(value);
  }
  write(value) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(temporary, this.file);
  }
  get(configId, instanceId, scope) {
    const saved = this.read().snapshots[`${configId}:${instanceId}`];
    if (!saved || scope && (saved._scope?.region !== scope.region || saved._scope?.compartmentId !== scope.compartmentId)) return null;
    const { _scope, ...status } = saved; return status;
  }
  put(configId, instanceId, status, scope) {
    const value = this.read();
    value.snapshots[`${configId}:${instanceId}`] = { ...status, observedAt: Date.now(), ...(scope ? { _scope: scope } : {}) };
    const entries = Object.entries(value.snapshots).sort((a,b) => b[1].observedAt-a[1].observedAt).slice(0,200);
    value.snapshots = Object.fromEntries(entries);
    this.write(value);
    return this.get(configId, instanceId, scope);
  }
}
module.exports = { RuntimeCache };

const { RuntimeState } = require('./runtime-state');
class LocalRuntimeState extends RuntimeState {
  constructor(adapter, settings, cache, configId) {
    super(adapter, settings); this.cache = cache; this.configId = configId;
  }
  async read() {
    const fresh = !this.runtime;
    const snapshot = await super.read();
    if (fresh && this.cache) {
      const saved = this.cache.getOperation(this.configId, snapshot.instance.id);
      if (saved) Object.assign(snapshot.data, saved);
    }
    return snapshot;
  }
  async save(snapshot, options) {
    await super.save(snapshot, options);
    if (this.cache) {
      const data = snapshot.data;
      this.cache.putOperation(this.configId, snapshot.instance.id, Object.fromEntries(
        ['desired','paused','disabled','lastScaleAt','status','pending','scaleDownOperation','disableOperation'].filter(key => data[key] !== undefined).map(key => [key,data[key]])));
    }
    return snapshot;
  }
}
module.exports.LocalRuntimeState = LocalRuntimeState;
