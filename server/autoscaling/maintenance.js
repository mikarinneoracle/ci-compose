'use strict';
const MAINTENANCE_TAG = 'ciComposeMaintenance';
const requested = jobId => `restart:${jobId}:requested`;
const paused = jobId => `restart:${jobId}:paused`;
function parseMaintenance(value) {
  const match = typeof value === 'string' && value.match(/^restart:([a-f0-9-]{36}):(requested|paused)$/);
  return match ? { jobId: match[1], phase: match[2] } : null;
}
module.exports = { MAINTENANCE_TAG, requested, paused, parseMaintenance };
