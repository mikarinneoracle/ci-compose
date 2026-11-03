'use strict';
const fs = require('node:fs');
const path = require('node:path');

function createLogger(file, { output = console, maxBytes = 5 * 1024 * 1024 } = {}) {
  let fileWarning = false;
  function warn() {
    if (!fileWarning) output.error('Controller file logging unavailable; stdout logging continues.');
    fileWarning = true;
  }
  if (file) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.closeSync(fs.openSync(file, 'a', 0o644)); }
    catch (_) { warn(); }
  }
  function write(level, message) {
    let entry = message;
    if (typeof message === 'string') {
      try { entry = JSON.parse(message); } catch (_) { entry = { message }; }
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) entry = { message: String(message) };
    const line = JSON.stringify({ ...entry, timestamp: new Date().toISOString(), level }) + '\n';
    output[level](line.trimEnd());
    if (!file) return;
    try {
      if (fs.statSync(file).size + Buffer.byteLength(line) > maxBytes) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, line, { mode: 0o644 });
    } catch (_) { warn(); }
  }
  return { info: message => write('info', message), error: message => write('error', message) };
}
module.exports = { createLogger };
