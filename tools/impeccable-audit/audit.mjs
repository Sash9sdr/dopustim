import { spawnSync } from 'node:child_process';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here=dirname(fileURLToPath(import.meta.url)), root=resolve(here,'../..');
const value=process.argv[2]||'http://127.0.0.1:19325';
const origin=new URL(value);
if(origin.protocol!=='http:'||origin.hostname!=='127.0.0.1'||!origin.port||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash) throw Error('Use an isolated loopback demo origin.');
const r=await fetch(origin.origin+'/api/session',{redirect:'error',signal:AbortSignal.timeout(6000)});
if(!r.ok||!(await r.json()).demo) throw Error('Not a local demo.');
const out=join(root,'.local-data','impeccable-audit',new Date().toISOString().replaceAll(':','-'));
mkdirSync(out,{recursive:true});
const cli=join(here,'node_modules','impeccable','cli','bin','cli.js');
if(!existsSync(cli)) throw Error('Install the pinned dependencies first.');
const defaults=['/','/#gifts','/newspaper','/newspaper#archive','/books','/book?volume=philosophers-stone','/account','/postcard','/postcard/demo?theme=new-year','/postcard/demo?theme=owl','/postcard/demo?theme=birthday'];
const urls=(process.argv.length>3?process.argv.slice(3):defaults).map(x=>{
 if(!/^\/(?!\/)/.test(x)||new URL(x,origin).origin!==origin.origin) throw Error('Expected local relative targets.');
 return new URL(x,origin).href;
});
const stages=[['source',[],['app/newspaper-archive.html','app/postcard.html','app/account/index.css','app/account/storefront-glass.tsx','app/account/home-motion.ts'].filter(x=>existsSync(join(root,x)))],['desktop',['--viewport','1440x900'],urls],['phone',['--viewport','390x844'],urls]];
const totals=[];
for(const [name,flags,targets] of stages){
  const res=spawnSync(process.execPath,[cli,'detect','--json',...flags,...targets],{cwd:root,env:process.env,encoding:'utf8',timeout:330000,maxBuffer:16*1024*1024});
  writeFileSync(join(out,name+'.json'),res.stdout||'');
  writeFileSync(join(out,name+'.log'),(res.stderr||'')+(res.error?.message||''));
  let rows=null;
  try { const val=JSON.parse(res.stdout); if(Array.isArray(val)) rows=val; } catch {}
  const success=[0,2].includes(res.status)&&rows!==null;
  const counts=rows?.reduce((acc,x)=>(acc[x.antipattern]=(acc[x.antipattern]||0)+1,acc),{})||{};
  totals.push({name,success,exitCode:res.status,reports:rows?.length??null,counts,targets});
  console.log(name,success?'complete':'operational failure',rows?.length??'',counts);
}
writeFileSync(join(out,'run.json'),JSON.stringify(totals,null,2));
console.log(out);
if(totals.some(x=>!x.success)) process.exitCode=1;