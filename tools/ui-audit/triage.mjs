import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path'; import { fileURLToPath } from 'node:url';
import { RULES } from '@yitec/renderlint';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..','.local-data','responsive-audit','renderlint');
const stamp=process.argv[2]||((await readdir(root)).filter(x=>/^\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(x) && existsSync(join(root,x,'summary.json'))).sort().at(-1));
if(!stamp||!/^\d{4}-\d{2}-\d{2}T[\d-]+Z$/.test(stamp))throw Error('Provide the timestamp folder from scan.mjs.');
const dir=join(root,stamp), counts={}, groups=new Map();
if(!existsSync(join(dir,'summary.json')))throw Error('Incomplete scan (no summary.json).');
for(const name of (await readdir(dir)).filter(n=>/^\d+\.json$/.test(n))){
 const d=JSON.parse(await readFile(join(dir,name),'utf8'));
 for(const r of d.rows)for(const issue of r.issues){
  const k=[d.route,issue.rule,issue.selector,issue.related||''].join(' | ');
  const severity=issue.severity??RULES[issue.rule]?.severity??'warn';
  if(!groups.has(k))groups.set(k,{route:d.route,rule:issue.rule,severity,selector:issue.selector,related:issue.related,message:issue.message,widths:[]});
  const g=groups.get(k); if(!g.widths.includes(r.width))g.widths.push(r.width); counts[issue.rule]=(counts[issue.rule]||0)+1;
 }
}
const ranked=[...groups.values()].sort((a,b)=>(b.severity==='error')-(a.severity==='error') || b.widths.length-a.widths.length);
await writeFile(join(dir,'triage.json'),JSON.stringify({counts,groups:ranked},null,2));
console.log('Grouped',ranked.length,'distinct route/rule/element pairs;',ranked.filter(x=>x.severity==='error').length,'default error-level candidates. See',relative(process.cwd(),join(dir,'triage.json')));

