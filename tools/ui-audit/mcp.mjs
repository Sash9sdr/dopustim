import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { loopback } from './lint-state.mjs';
const require = createRequire(import.meta.url);
const origin = loopback(process.env.DOPUSTIM_AUDIT_ORIGIN || 'http://127.0.0.1:19325');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = join(root, '.local-data', 'responsive-audit', 'mcp');
mkdirSync(output, {recursive:true});
// Fixed arguments: stdio only, no connection to an existing personal Chrome, no extension or remote endpoint.
const cli = join(dirname(require.resolve('@playwright/mcp/package.json')),'cli.js');
process.chdir(root);
process.argv = [process.execPath,cli,'--isolated','--headless','--browser','chrome','--allowed-origins',origin,'--output-dir',output];
require(cli);

