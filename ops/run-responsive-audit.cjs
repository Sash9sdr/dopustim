/* Run the local responsive suites against a running demo; forms/admin start their own fixtures.
 * Usage: node ops/run-responsive-audit.cjs http://127.0.0.1:19278 after [checks...]
 */
'use strict';
const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { resolve, dirname } = require('node:path');
const root = resolve(__dirname, '..');
const [origin, stage, ...checks] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:[\d]{1,5}$/.test(origin ?? '') || !/^[a-z0-9-]+$/.test(stage ?? '')) {
  console.error('Usage: node ops/run-responsive-audit.cjs http://127.0.0.1:PORT before|after [catalog forms postcard admin renderlint mcp]');
  process.exit(2);
}
const dependencies = resolve(root, 'tools/ui-audit/node_modules');
const env = { ...process.env, RESPONSIVE_STAGE: stage };
const separator = require('node:path').delimiter;
if (existsSync(dependencies)) env.NODE_PATH = [dependencies, env.NODE_PATH].filter(Boolean).join(separator);
if (!env.PYTHON && process.platform === 'win32') {
  const internal = resolve(dirname(process.execPath), '../../python/python.exe');
  if (existsSync(internal)) env.PYTHON = internal;
}
if (!env.PYTHONPATH) {
  const adjacent = resolve(root, '../dopustim-passkey-python');
  if (existsSync(adjacent)) env.PYTHONPATH = adjacent;
}
const entries = {
  catalog: ['ops/check-responsive-catalog.cjs', origin, stage],
  forms: ['ops/check-responsive-forms.cjs', stage],
  postcard: ['ops/check-responsive-postcard.cjs', origin, stage],
  admin: ['ops/check-admin.cjs'],
  renderlint: ['tools/ui-audit/scan.mjs', origin],
  mcp: ['tools/ui-audit/mcp-smoke.mjs', origin],
};
const selected = checks.length ? checks : Object.keys(entries);
for (const name of selected) if (!entries[name]) throw Error('Unknown suite: ' + name);
const failed = [];
for (const name of selected) {
  console.log('\n=== ' + name + ' ===');
  const result = spawnSync(process.execPath, entries[name], { env, cwd: root, stdio: 'inherit' });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) failed.push(name);
}
if (failed.length) { console.error('Review or rerun: ' + failed.join(', ')); process.exitCode = 1; }