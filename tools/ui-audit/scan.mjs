import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path'; import { fileURLToPath } from 'node:url';
import { lintState, WIDTHS, loopback, assertDemo } from './lint-state.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const origin=loopback(process.argv[2] || 'http://127.0.0.1:19325');
await assertDemo(origin);
const supplied=process.argv.slice(3);
const routes=supplied.length?supplied:['/','/books','/newspaper','/book?volume=philosophers-stone','/account','/postcard','/postcard/demo?theme=owl','/postcard/sample-gift','/oferta','/privacy','/consent','/contacts'];
for(const route of routes) if(!/^\/(?!\/)/.test(route)||new URL(route, origin).origin!==origin)throw Error('Use local relative paths.');
const widths=process.env.AUDIT_WIDTHS?process.env.AUDIT_WIDTHS.split(',').map(Number):WIDTHS;
if(widths.some(w=>!Number.isInteger(w)||w<320||w>3840))throw Error('Width must be 320–3840.');
const stamp=new Date().toISOString().replaceAll(':','-').replaceAll('.','-');
const out=join(root,'.local-data','responsive-audit','renderlint',stamp);
await mkdir(out,{recursive:true});
const browser=await chromium.launch({channel:'chrome',headless:true});
const counts={};
try{
 const ctx=await browser.newContext({locale:'ru-RU',serviceWorkers:'block',reducedMotion:'reduce'});
 await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
 for(let ri=0;ri<routes.length;ri++){
   const route=routes[ri], page=await ctx.newPage(), rows=[];
   try {
    const response=await page.goto(new URL(route,origin).href,{waitUntil:'domcontentloaded'});
    if(!response?.ok())throw Error(route+' HTTP '+response?.status());
    await page.evaluate(()=>document.fonts.ready);
    for(const width of widths){
      const height=width<=430?844:width<=1024?900:width<=1920?1080:1440;
      await page.setViewportSize({width,height});
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const issues=await lintState(page);
      for(const i of issues)counts[i.rule]=(counts[i.rule]||0)+1;
      rows.push({width,height,issues:issues.map(i=>({rule:i.rule,severity:i.severity,selector:i.selector,message:i.message,related:i.related?.selector,rect:i.rect}))});
    }
    await writeFile(join(out,String(ri).padStart(2,'0')+'.json'),JSON.stringify({route,rows},null,2));
    console.log(route,rows.length+' widths;',rows.reduce((n,r)=>n+r.issues.length,0)+' native findings.');
   }finally{await page.close();}
 }
 await writeFile(join(out,'summary.json'),JSON.stringify({scanner:'@yitec/renderlint@0.2.0 / native DOM',widths,routes,counts},null,2));
 console.log('Output:',out,'\nReport mode (candidates for human triage; NOT a pass/fail verdict).');
}finally{await browser.close();}

