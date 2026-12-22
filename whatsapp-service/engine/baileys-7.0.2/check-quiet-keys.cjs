// Baileys 7.0.2 brings libsignal 6, which no longer prints session objects (and their keys) to the
// log, so ../patch-quiet-keys.cjs is not needed. This fails the build if that ever comes back.
const fs = require('fs');
const files = ['/evolution/node_modules/libsignal/src/session_record.js', '/evolution/node_modules/libsignal/src/queue_job.js'];
const bad = /console\.(log|info|warn|error)\([^)]*\b(session|record|entry|this)\b\s*\)/;
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  const hit = lines.findIndex(l => bad.test(l));
  if (hit !== -1) { console.error(`quiet-keys check: ${f}:${hit + 1} logs an object again: ${lines[hit].trim()}`); process.exit(1); }
}
const v = JSON.parse(fs.readFileSync('/evolution/node_modules/libsignal/package.json', 'utf8')).version;
if (!/^6\./.test(v)) { console.error('quiet-keys check: expected libsignal 6.x, found ' + v); process.exit(1); }
console.log('libsignal ' + v + ' logs no keys');
