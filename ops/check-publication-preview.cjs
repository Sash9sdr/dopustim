const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const origin = new URL(process.argv[2] || '');
const stage = process.argv[3] || '';
assert.match(origin.href, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/);
assert.match(stage, /^(before|after)$/);
const widths = [320,360,374,375,376,390,414,430,567,568,569,719,720,721,767,768,769,834,1023,1024,1025,1280,1440,1920,2560,3840];
const height = width => width === 320 ? 568 : width <= 834 ? 844 : 900;
const targets = {
  home:'/', gifts:'/#gifts', news:'/newspaper', editions:'/newspaper#archive',
  books:'/books?volume=chamber-of-secrets', account:'/account', contacts:'/contacts', offer:'/oferta',
};
const testFolder=path.join('.local-data','responsive-audit','publication-dec14',stage);

(async()=>{
  const session=await fetch(new URL('/api/session',origin));
  assert.equal(session.status,200);
  assert.equal((await session.json()).demo,true);
  await fs.mkdir(testFolder,{recursive:true});
  const browser=await chromium.launch({channel:'chrome'});
  const prior = process.argv[4] === '--resume'
    ? JSON.parse(await fs.readFile(path.join(testFolder,'result.json'),'utf8'))
    : {results:[],errors:[],issues:[]};
  const {results,errors,issues}=prior;
  assert.equal(errors.length + issues.length,0,'Resolve previous problems before resuming.');
  const completed = new Set(Object.keys(targets).filter(key=>results.filter(row=>row.key===key).length===widths.length));
  try {
    const context=await browser.newContext({viewport:{width:1440,height:900},reducedMotion:'reduce',
      locale:'ru-RU',serviceWorkers:'block', deviceScaleFactor:1});
    await context.route('**/*',r=>new URL(r.request().url()).origin===origin.origin ? r.continue() : r.abort());
    const page=await context.newPage();
    page.setDefaultTimeout(75000); page.setDefaultNavigationTimeout(120000);
    let current='';
    page.on('pageerror',err=>errors.push({at:current,message:String(err)}));
    for (const [key,route] of Object.entries(targets)) {
      if (completed.has(key)) continue;
      current=key;
      for (let i=results.length-1;i>=0;i--) if(results[i].key===key) results.splice(i,1);
      await page.goto(new URL(route,origin).href,{waitUntil:'domcontentloaded'});
      await page.locator('h1:visible').first().waitFor();
      await page.evaluate(()=>document.fonts.ready);
      for (const width of widths) {
        await page.setViewportSize({width,height:height(width)});
        await page.evaluate((route)=>{
          const anchor=route.split('#')[1];
          if (anchor) document.getElementById(anchor)?.scrollIntoView({behavior:'instant'});
          else window.scrollTo({top:0,behavior:'instant'});
        },route);
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        const result=await page.evaluate(()=>{
          const root=document.documentElement;
          const h = [...document.querySelectorAll('h1')].find(x=>x.getClientRects().length);
          return {width:innerWidth,height:innerHeight,documentWidth:root.scrollWidth,
            title:document.title,heading:h?.textContent?.trim()||'',scrollY};
        });
        if (result.width!==width || result.documentWidth>width+1 || !result.heading || !result.title) issues.push({key,width,...result});
        results.push({key,...result});
        if ([390,1440].includes(width)) {
          await page.screenshot({path:path.join(testFolder,key+'-'+width+'.png'),animations:'disabled',timeout:65000});
        }
      }
      console.log(key,widths.length,'widths');
    }
    await context.close();
  } finally {
    await browser.close();
    await fs.writeFile(path.join(testFolder,'result.json'),JSON.stringify({results,issues,errors},null,2));
    console.log(JSON.stringify({checks:results.length,issues,errors}));
  }
  assert.deepEqual(errors,[]);
  assert.deepEqual(issues,[]);
})().catch(err=>{console.error(err);process.exitCode=1;});
