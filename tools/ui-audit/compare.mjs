// Compare identical Renderlint runs. This deliberately does not declare raw warnings a failure.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path'; import { fileURLToPath } from 'node:url';
import { RULES } from '@yitec/renderlint';
import assert from 'node:assert/strict';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..','.local-data','responsive-audit','renderlint');
const [before,after,mode]=process.argv.slice(2);
for(const id of [before,after])if(!/^\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(id||'')) throw Error('Usage: compare.mjs <before timestamp> <after timestamp>');
async function rows(stamp) {
 const rows=new Map(), samples=new Set();
 const dir=join(root,stamp); await readFile(join(dir,'summary.json'),'utf8');
 for(const fn of (await readdir(dir)).filter(n=>/^\d+\.json$/.test(n))){
  const {route,rows:checks}=JSON.parse(await readFile(join(dir,fn),'utf8'));
  for(const {width,issues} of checks){samples.add(JSON.stringify([route,width]));
   for(const issue of issues){
    const key=JSON.stringify([route,issue.rule,issue.selector,issue.related||'']);
    const g=rows.get(key)||{route,rule:issue.rule,severity:issue.severity??RULES[issue.rule]?.severity??'warn',selector:issue.selector,related:issue.related,widths:new Set()};
    g.widths.add(width); rows.set(key,g);
   }
  }
 }
 return {rows,samples};
}
const a=await rows(before),b=await rows(after);
if(mode!=='--common')assert.deepEqual(a.samples,b.samples,'Run the same route/width matrix or use --common to label a partial comparison.');
const samples=new Set([...a.samples].filter(x=>b.samples.has(x))); assert.ok(samples.size,'No common route/width pairs.');
const result={before,after,samples:samples.size,beforeOnly:a.samples.size-samples.size,afterOnly:b.samples.size-samples.size,groups:[]};
for(const key of new Set([...a.rows.keys(),...b.rows.keys()])){
 const aa=a.rows.get(key), bb=b.rows.get(key), route=(aa||bb).route;
 const common=widths=>new Set([...(widths||[])].filter(w=>samples.has(JSON.stringify([route,w]))));
 const wa=common(aa?.widths), wb=common(bb?.widths); if(!wa.size&&!wb.size)continue;
 const {widths,...info} = aa||bb;
 result.groups.push({...info,before:wa.size,after:wb.size,resolved:[...wa].filter(w=>!wb.has(w)),added:[...wb].filter(w=>!wa.has(w))});
}
await writeFile(join(root,after,'comparison.json'),JSON.stringify(result,null,2));
console.log('Compared',result.samples,'route/width samples. Candidate changes saved to comparison.json; review the paired UI screenshots.');

