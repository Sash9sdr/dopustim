// Local synthetic-data audit. Usage: node ops/check-responsive-postcard.cjs http://127.0.0.1:19278 before|after
'use strict';
const fs = require('node:fs/promises'), path=require('node:path'), assert=require('node:assert/strict');
const {createRequire}=require('node:module');
const { chromium }=createRequire(path.resolve(__dirname,'../tools/ui-audit/package.json'))('playwright');
const {pathToFileURL}=require('node:url');
const origin=process.argv[2]||'http://127.0.0.1:19278', phase=process.argv[3]||'after';
assert.match(origin,/^http:\/\/127\.0\.0\.1:[\d]{1,5}$/);assert.match(phase,/^[a-z0-9-]+$/);
const directory=path.resolve(__dirname,'../.local-data/responsive-audit/postcard',phase);
const widths=[320,340,359,360,361,375,390,414,430,480,600,679,680,681,720,768,819,820,821,834,900,1024,1100,1280,1440,1499,1500,1501,1680,1920,2240,2560,3200,3840];
const height=w=>w<=360?640:w<=430?844:w<680?800:w<1024?1024:w<1280?768:w<1680?900:w<2240?1080:w<3200?1440:2160;
const previews=[320,681,1440]; const rows=[],images=[],runtime=[],stateFailures=[],lint=[];
let lintState,baselineImages,cdp;
async function snapshot(name){const {data}=await cdp.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false,fromSurface:true});await fs.writeFile(path.join(directory,name),Buffer.from(data,'base64'));}
const lintOnly=process.argv.includes('--lint-only');
function inspect(){
 const seen=new Set(),problems=[];
 const issue=(type,sel,details='')=>{let key=type+':'+sel+':'+details;if(!seen.has(key)){seen.add(key);problems.push({type,sel,details});}};
 const name=e=>e.id?'#'+e.id:e.tagName.toLowerCase()+(e.classList.length?'.'+[...e.classList].slice(0,2).join('.'):'');
 const visible=e=>e.checkVisibility({opacityProperty:true,visibilityProperty:true}) && e.getClientRects().length && !e.closest('[hidden],svg');
 const viewport=document.documentElement.clientWidth;
 const bounds=e=>e.getBoundingClientRect();
 const selectors='header,main,footer,article,section,h1,h2,h3,p,aside,label,legend,button,a[href],summary,textarea,input:not([type=hidden]),nav,fieldset,.scene,.form-head,.editor-grid,.fields,.reply,.success,dd,dt,table';
 if(document.documentElement.scrollWidth>viewport+1) issue('document-overflow','html',String(document.documentElement.scrollWidth-viewport));
 for(const e of document.querySelectorAll(selectors)){
  if(!visible(e)||e.matches('.skip,input[type=radio]'))continue;
  const r=bounds(e);if(r.width<2||r.height<2)continue;
  if(r.right>viewport+1.5||r.left< -1.5)issue('offscreen-x',name(e),[Math.round(r.left),Math.round(r.right)].join('/'));
  if(e.matches('button,a,summary,label,input:not([type=radio]),textarea,legend') && e.clientWidth>0 && !e.matches('input,textarea') && e.scrollWidth>e.clientWidth+3 && getComputedStyle(e).display!=='inline') issue('control-content-width',name(e),String(e.scrollWidth-e.clientWidth));
  // Horizontal line fragments, not aggregate bounding boxes of multiline text.
  if(e.matches('h1,h2,h3,p,legend,summary,label a,a[href],button,dt,dd,li')){
   for(const n of e.childNodes){
    if(n.nodeType!==3||!n.textContent.trim())continue;let range=new Range();range.selectNodeContents(n);
    for(const z of range.getClientRects()){
     if(!z.width||!z.height)continue;
     if(z.right>viewport+2||z.left< -2)issue('text-offscreen-x',name(e));
     if(z.right>r.right+4||z.left<r.left-4)issue('text-outside-box',name(e),String(Math.ceil(Math.max(z.right-r.right,r.left-z.left))));
    }
   }
  }
 }
 for(const container of document.querySelectorAll('.acts,.choice-row,.answerline,.mast .inner,.foot .inner,.fields,.spread,.editor-grid')){
  let list=[...container.children].filter(x=>visible(x)&&bounds(x).width>2);
  for(let i=0;i<list.length;i++)for(let j=i+1;j<list.length;j++){let a=bounds(list[i]),b=bounds(list[j]);if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>2&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>2)issue('siblings-overlap',name(list[i])+' / '+name(list[j]));}
 }
 for(const e of document.querySelectorAll('.legal-table')){if(visible(e)&&e.scrollWidth>e.clientWidth+1)issue('table-needs-horizontal-pan','.legal-table',String(e.scrollWidth-e.clientWidth)+'px');}
 const io=document.querySelector('#reply');if(io&&visible(io)&&io.getBoundingClientRect().width<110)issue('answer-too-narrow','#reply',Math.round(io.getBoundingClientRect().width)+'px');
 for(const e of document.querySelectorAll('.btn,.under,.choice-row label,.catalog,.brand,#check,#copy,#view-card')){if(!visible(e)||!bounds(e).width)continue;if(bounds(e).height<43.5)issue('target-under-44',name(e),Math.round(bounds(e).height)+'px');}
 return {problems,scrollWidth:document.documentElement.scrollWidth,clientWidth:viewport,height:document.documentElement.scrollHeight};
}
async function scan(page,state,focus='body'){
 await page.evaluate(()=>document.fonts.ready);
 const tableState=state==='legal-oferta'||state==='legal-privacy';
 const stateWidths=tableState?[...new Set([...widths,619,620,621])].sort((a,b)=>a-b):widths;
 let i=0; for(const w of (lintOnly?(tableState?[320,600,834,1440]:[320,834,1440]):stateWidths)){await page.setViewportSize({width:w,height:height(w)});const result=await page.evaluate(inspect);rows.push({state,width:w,...result});
  if([320,834,1440].includes(w)||(tableState&&w===600)){
   const issues=await lintState(page);lint.push({state,width:w,issues});
  }
  const key=state+'-'+w+'.png';
  if(!lintOnly&&(previews.includes(w)||baselineImages.has(key)||result.problems.length&&i<6)){
   if(focus==='body')await page.evaluate(()=>window.scrollTo(0,0));else await page.locator(focus).first().evaluate(e=>e.scrollIntoView({block:'center',behavior:'instant'}));
   const filename=state+'-'+w+'.png';await snapshot(filename);images.push(filename);if(result.problems.length)i++;
  }
 }
 await page.setViewportSize({width:390,height:844});
}
async function main(){
 await fs.mkdir(directory,{recursive:true});
 const tools=await import(pathToFileURL(path.resolve(__dirname,'../tools/ui-audit/lint-state.mjs')).href);
 await tools.assertDemo(origin);lintState=tools.lintState;
 baselineImages=new Set(await fs.readdir(path.resolve(directory,'../before')).catch(()=>[]));
 const b=await chromium.launch({channel:'chrome',args:['--disable-gpu','--disable-background-timer-throttling','--disable-renderer-backgrounding']});
 try{
  const c=await b.newContext({locale:'ru-RU',reducedMotion:'reduce',viewport:{width:390,height:844},deviceScaleFactor:1});
  await c.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  const p=await c.newPage(); cdp=await c.newCDPSession(p);p.setDefaultTimeout(45000);p.on('pageerror',e=>runtime.push(String(e)));
  const visit=async(route,ready)=>{await p.setViewportSize({width:390,height:844});await p.goto(origin+route,{waitUntil:'domcontentloaded'});if(ready)await p.locator(ready).waitFor();await p.evaluate(()=>document.fonts.ready);};
  const go=async(label,fn)=>{console.log('Checking '+label);try{await fn();}catch(e){stateFailures.push({label,error:String(e)});console.error(label,String(e));}};
  await go('builder',async()=>{
   await visit('/postcard','#build-link');for(const t of ['new-year','owl','birthday']){await p.locator('[name=theme][value="'+t+'"]').check();await scan(p,'builder-'+t);}
   await p.locator('#build-link').click();await scan(p,'create-form','#create-form');
   await p.locator('#question').fill('Какое слово мы загадали?');await p.locator('#answer').fill('Чай');await p.locator('#gift-url').fill('not-a-gift-url');
   await p.locator('#create').click();assert.ok(await p.locator('#gift-url').evaluate(e=>!e.validity.valid));await scan(p,'create-form-invalid','#gift-url');
   await p.locator('#gift-url').fill('https://example.com/demo-certificate');await p.locator('#message').fill('Личное поздравление.');await p.locator('#create').click();await p.locator('#share-path').waitFor();
   await scan(p,'created-link','#share');});
  for(const [t,answer] of Object.entries({'new-year':'ёлка',owl:'сова',birthday:'свечи'})){
   await go('recipient '+t,async()=>{
    await visit('/postcard/demo?theme='+t,'#open-envelope');await scan(p,'closed-'+t,'#closed');await p.locator('#open-envelope').click();await p.locator('#reply').waitFor();
    await scan(p,'riddle-'+t,'#reply');await p.locator('#reply').fill('Не подходит');await p.locator('#check').click();await p.waitForFunction(()=>document.querySelector('#reply').getAttribute('aria-invalid')==='true');
    await scan(p,'incorrect-'+t,'#reply-status');await p.locator('#hint summary').click();await scan(p,'hint-'+t,'#hint');await p.locator('#reply').fill(answer);await p.locator('#check').click();await p.locator('#gift').waitFor();await scan(p,'unlocked-'+t,'#reward');
   });
  }
  await go('custom long entry',async()=>{
   const q='Мастерская'.repeat(28), note='Поздравляю'.repeat(52);
   const r=await c.request.post(origin+'/api/postcards',{headers:{Origin:origin},data:{theme:'owl',question:q,answer:'луна',message:note,gift_url:'https://example.com/demo'}});assert.equal(r.status(),201);const {path:rp}=await r.json();await visit(rp,'#open-envelope');await p.locator('#open-envelope').click();await scan(p,'long-custom-riddle','#prompt');
  });
  await go('certificate',async()=>{await visit('/postcard/sample-gift','article');await scan(p,'certificate');});
  await go('expired',async()=>{await visit('/postcard/'+'a'.repeat(32),'#load-error');await scan(p,'expired');});
  for(const q of ['oferta','privacy','consent','contacts'])await go(q,async()=>{await visit('/'+q,'h1');await scan(p,'legal-'+q);if(['privacy','oferta'].includes(q)&&!lintOnly){await p.setViewportSize({width:320,height:640});const table=p.locator('.legal-table').first();await table.evaluate(e=>e.scrollIntoView({block:'start'}));const name='table-detail-'+q+'-320.png';await snapshot(name);images.push(name);}});
  await c.close();
 }finally{await b.close();}
 const summary={phase,widths,states:[...new Set(rows.map(r=>r.state))],evaluations:rows.length,flagged:rows.filter(r=>r.problems.length).length,flagTypes:[...new Set(rows.flatMap(r=>r.problems.map(q=>q.type)))],runtime,stateFailures,images:images.length};
 await fs.writeFile(path.join(directory,'renderlint.json'),JSON.stringify(lint,null,2));
 if(lintOnly){console.log('Native Renderlint states x widths:',lint.length,'state failures:',JSON.stringify(stateFailures));if(stateFailures.length)process.exitCode=1;return;}
 await fs.writeFile(path.join(directory,'results.json'),JSON.stringify({summary,rows,images},null,2));console.log(JSON.stringify(summary));if(summary.flagged||runtime.length||stateFailures.length)process.exitCode=1;
}
main().catch(e=>{console.error(e);process.exitCode=1});
