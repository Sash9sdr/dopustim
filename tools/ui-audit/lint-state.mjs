import { RULES } from '@yitec/renderlint';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const bundle = readFileSync(require.resolve('@yitec/renderlint/analyzer'), 'utf8');

export const REQUIRED_WIDTHS = [320,360,375,390,414,430,768,834,1024,1280,1440,1920,2560,3840];
export const WIDTHS = [...new Set([...REQUIRED_WIDTHS,340,359,361,374,376,389,391,413,415,429,431,480,539,540,600,680,681,719,720,721,767,769,800,833,835,899,900,901,959,960,1023,1025,1152,1279,1281,1366,1439,1441,1600,1919,1921,2240,2559,2561,2880,3200,3839])].sort((a,b)=>a-b);

export function loopback(input) {
  const u = new URL(input);
  if(u.protocol!=='http:' || u.hostname!=='127.0.0.1' || !u.port || u.username || u.password)
    throw Error('Expected http://127.0.0.1:PORT (isolated demo only).');
  return u.origin;
}
export async function assertDemo(origin) {
  const r = await fetch(loopback(origin)+'/api/session',{signal:AbortSignal.timeout(6000), redirect:'error'});
  if (!r.ok || (await r.json()).demo !== true) throw Error('Not a local demo; audit refused.');
}
// Native Renderlint DOM rules, on the state and viewport chosen by the test.
// No reinjected style/animation profile, no screenshot upload, no secrets saved by this function.
export async function lintState(page) {
  loopback(page.url());
  if (!await page.evaluate(()=>typeof window.__renderlint?.analyze === "function")) await page.evaluate(bundle);
  const result = await page.evaluate(()=>window.__renderlint.analyze({noScroll:true,restoreScroll:true}));
  if(result.errors.length) throw Error('Renderlint analyzer: '+result.errors.join('; '));
  return result.issues.map(i=>({...i,severity:i.severity??RULES[i.rule]?.severity??'warn'}));
}

