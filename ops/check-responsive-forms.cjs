// Real customer flows in an isolated demo with a disposable .test inbox. Never targets a public site.
'use strict';
const fs=require('node:fs/promises'), path=require('node:path');
const {acceptTermsIfNeeded} = require('./legal-test-helper.cjs');
const assert=require('node:assert/strict');
const {withDemo,requestMail,openQuestionnaire}=require('./check-guest-flow.cjs');
const phase=process.argv[2]||'audit';
if(!/^[a-z0-9_-]+$/i.test(phase)) throw Error('Invalid audit label');
const OUT=path.resolve('.local-data/responsive-audit/forms',phase);
const widths=[320,344,360,374,375,390,414,430,480,539,540,640,719,720,767,768,769,834,900,1023,1024,1100,1280,1440,1600,1920,2240,2560,3200,3840];
const height=w=>w<350?568:w<430?812:w<600?900:w<1024?1024:w<1280?768:w<1920?900:w<2560?1080:w<3200?1440:2160;
const {pathToFileURL}=require('node:url');const lintModule=import(pathToFileURL(path.resolve('tools/ui-audit/lint-state.mjs')));const rawLint=new Map();const selected=process.env.RESPONSIVE_STATES?new RegExp(process.env.RESPONSIVE_STATES):null;
const seen=[], shots=new Set(), issues=new Map();let total=0,lintRuns=0;
const fixtures={ email:'layout-audit-account-with-long-name@example.test', answer:'Александра Сергеевна — любит читать книги и путешествовать.' };
function safe(s){return s.replace(/[^\w-]/g,'-');}
async function inspect(page,state,selector,photo=false){
 if(selected&&!selected.test(state))return;
 await page.bringToFront();await page.waitForFunction(()=>!document.querySelector('.gift-question-outgoing'),{},{timeout:20000});
 await page.locator(selector).first().waitFor({state:'visible',timeout:12000});
 const cdp=await page.context().newCDPSession(page);const stateFlags=[];const issuesHere=new Set();let maxDocOverflow=0;
 for(const w of widths){
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:w,height:height(w),screenWidth:w,screenHeight:height(w),mobile:false,deviceScaleFactor:1,dontSetVisibleSize:true});total++;
  const r=await page.evaluate(({selector,w})=>{
   if(innerWidth!==w)throw Error('Viewport mismatch: '+innerWidth+' / '+w);
   const D=document.documentElement,W=innerWidth,scope=document.querySelector(selector);
   const id=e=>e.id?'#'+e.id:e.tagName.toLowerCase()+'.'+[...e.classList].slice(0,2).join('.');
   const box=e=>e.getBoundingClientRect();const visible=e=>{const closed=e.closest('details:not([open])');if(closed&&!closed.querySelector(':scope > summary')?.contains(e))return false;return e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&box(e).width>1&&box(e).height>1;};
   const controlQ='button,a[href],input:not([type=hidden]),textarea,select';
   const interactive=[...scope.querySelectorAll(controlQ)].filter(visible).filter(el=>!el.closest('[inert],[aria-hidden="true"]')).filter(el=>!el.matches('input[type=radio],input[type=file],input[type=checkbox]'));
   const flags=[],add=(kind,a,b='',d=0)=>{if(flags.length<40) flags.push({kind,a,b,d:Math.ceil(d)});};
   function xScroller(el){for(let q=el.parentElement;q&&q!==document.body;q=q.parentElement){let s=getComputedStyle(q);if(['scroll','auto'].includes(s.overflowX)&&q.scrollWidth>q.clientWidth+1&&q.clientWidth>0) return true;}return false;}
   for(const e of [...scope.querySelectorAll('h1,h2,h3,label,p,dt,dd,button,a[href],textarea,input,select')].filter(visible)){
    if(e.closest('[inert],[aria-hidden="true"]')||e.matches('input[type=radio],input[type=checkbox],input[type=file]')||getComputedStyle(e).position==='fixed'||xScroller(e))continue;
    const rect=box(e);if(rect.right>W+1.6||rect.left< -1.6)add('outside',id(e),'',Math.max(rect.right-W,-rect.left));
    if(!e.matches('button,a[href],h1,h2,h3,dd,label,p,dt'))continue;
    if(e.querySelector('input,textarea'))continue;
    // Direct text node range only: compare actual rendered glyph bounds, not decorative shadows/SVG.
    for(const n of e.childNodes){if(n.nodeType!==3||!n.textContent.trim())continue;const range=document.createRange();range.selectNodeContents(n);
     const rects=[...range.getClientRects()].filter(r=>r.width>0);
     if(rects.some(r=>r.right>W+2||r.left< -2))add('text-outside',id(e));
     if(e.matches('button,a[href]')&&rects.some(r=>r.right>rect.right+3||r.left<rect.left-3))add('button-text',id(e));
    }
   }
   // An off-screen field can share raw coordinates with a button *outside*
   // its scroller. Only disregard an intersection if the entire strip is
   // clipped, and a hit at its centre actually reaches the other control.
   function clippedOutside(el,other,top,bottom,hit) {
    if(!other.contains(hit))return false;
    for(let scroller=el.parentElement;scroller&&!scroller.contains(other);scroller=scroller.parentElement){
     if(scroller.scrollHeight<=scroller.clientHeight||!['auto','scroll'].includes(getComputedStyle(scroller).overflowY))continue;
     const start=box(scroller).top+scroller.clientTop;
     if(bottom<=start||top>=start+scroller.clientHeight)return true;
    }
    return false;
   }
   for(let i=0;i<interactive.length;i++)for(let j=i+1;j<interactive.length;j++){
    const a=interactive[i],b=interactive[j];if(a.contains(b)||b.contains(a)||xScroller(a)||xScroller(b))continue;
    const x=box(a),y=box(b);const iw=Math.min(x.right,y.right)-Math.max(x.left,y.left),ih=Math.min(x.bottom,y.bottom)-Math.max(x.top,y.top);
    if(iw>3&&ih>3&&iw*ih>0.22*Math.min(x.width*x.height,y.width*y.height)){
     const top=Math.max(x.top,y.top);
     const hit=document.elementFromPoint(Math.max(x.left,y.left)+iw/2,top+ih/2);
     if(!clippedOutside(a,b,top,top+ih,hit)&&!clippedOutside(b,a,top,top+ih,hit))add('control-overlap',id(a),id(b));
    }
   }
   const overflow=Math.max(0,D.scrollWidth-W);
   if(overflow>1)add('document-scroll','html','',overflow);
   return {flags,overflow};
  },{selector,w});
  maxDocOverflow=Math.max(maxDocOverflow,r.overflow);
  if([320,768,1440].includes(w)){
    const {lintState}=await lintModule;const raw=await lintState(page);lintRuns++;for(const row of raw){const key=[row.rule,row.selector,row.message].join('|');const data=rawLint.get(key)||{rule:row.rule,severity:row.severity,selector:row.selector,message:row.message,states:new Set(),widths:new Set()};data.states.add(state);data.widths.add(w);rawLint.set(key,data);}
  }
  for(const f of r.flags){const key=[f.kind,f.a,f.b].join('|');issuesHere.add(key);const group=issues.get(key)||{...f,examples:[],states:new Set(),widths:new Set()};group.states.add(state);group.widths.add(w);if(group.examples.length<8)group.examples.push({state,width:w,d:f.d});issues.set(key,group);}
  if(r.flags.length)stateFlags.push({w,flags:r.flags});
  const targets={ 'gift-step-02':[320,'#gift-field .gift-choices label:nth-of-type(3)','choice'], 'gift-review':[768,'#gift-review-answers > div:nth-of-type(9) dt','paper-label'], 'gift-reader':[320,'#gift-next-page','reader-controls']};const target=targets[state];
  if(target&&w===target[0]&&await page.locator(target[1]).count()){
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:w,height:height(w),mobile:false,deviceScaleFactor:1});await page.locator(target[1]).scrollIntoViewIfNeeded();const png=Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true})).data,'base64');await fs.writeFile(path.join(OUT,target[2]+'-'+w+'.png'),png);shots.add(target[2]+'-'+w+'.png');
  }
  const capture=(phase!=='final'&&photo&&[320,834,1440,3840].includes(w))||(r.flags.length&&[320,390,768,1024,1440].includes(w));
  if(capture&&shots.size<125){
   const file=state+'-'+w+'.png';
   await cdp.send('Emulation.setDeviceMetricsOverride',{width:w,height:height(w),screenWidth:w,screenHeight:height(w),mobile:false,deviceScaleFactor:1});const png=Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true})).data,'base64');assert.equal(png.readUInt32BE(16),w,'screenshot width');await fs.writeFile(path.join(OUT,file),png);shots.add(file);
  }
 }
 seen.push({state,widths:widths.length,maxDocOverflow,flags:stateFlags});console.log(state,issuesHere.size+' warnings');
 // Each user action starts at a predictable usable width.
 await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,mobile:false,deviceScaleFactor:1});await cdp.detach();await fs.writeFile(path.join(OUT,'progress.json'),JSON.stringify({states:seen.map(s=>s.state),flags:[...issues].map(([key,v])=>({key,states:[...v.states],widths:[...v.widths]}))},null,2));
}
async function run(browser,origin,data){
 assert.match(origin,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
 const ctx=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce',locale:'ru-RU',serviceWorkers:'block'});
 await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
 const p=await ctx.newPage();p.setDefaultTimeout(45000);
 try {
 await p.goto(origin+'/account',{waitUntil:'domcontentloaded',timeout:120000});await p.locator('#customer-email').waitFor();
 await inspect(p,'account-guest','#customer-account-root',true);
 const secondary='form-audit-very-long-mailbox-for-checking@example.test';
 await p.locator('#customer-email').fill(secondary);await p.locator('form button[type=submit]').click();await p.locator('#customer-code').waitFor();await inspect(p,'account-code','#customer-account-root',true);
 const emailFile=require('node:crypto').createHash('sha256').update(secondary).digest('hex')+'.json';const loginMail=JSON.parse(await fs.readFile(path.join(data,'demo-mail',emailFile),'utf8'));await p.goto(loginMail.link,{waitUntil:'domcontentloaded',timeout:120000});await p.locator('.account-form button[type=submit]').waitFor();await inspect(p,'account-confirm-link','#customer-account-root',true);
 await p.goto(origin+'/book?volume=chamber-of-secrets',{waitUntil:'domcontentloaded',timeout:120000});
 await inspect(p,'auth-email','#account-dialog',true);
 const mail=await requestMail(p,data,fixtures.email);
 await inspect(p,'auth-code','#account-dialog',true);
 await p.locator('#account-code').fill(mail.code);await p.locator('#account-code-form button[type=submit]').click();
 await acceptTermsIfNeeded(p, '#book-form', async button => { await inspect(p,'auth-terms','#account-dialog',true); });
 const account=await ctx.newPage();await account.goto(origin+'/account',{waitUntil:'domcontentloaded',timeout:120000});await account.getByRole('heading',{name:'Мои подарки',exact:true}).waitFor();await inspect(account,'account-empty','#customer-account-root',true);
 const variants=await ctx.newPage();
 for (const key of ['philosophers-stone','prisoner-of-azkaban','goblet-of-fire','order-of-the-phoenix','half-blood-prince','deathly-hallows']){
   await variants.goto(origin+'/book?volume='+key,{waitUntil:'domcontentloaded',timeout:120000});await variants.locator('#book-form').waitFor();await inspect(variants,'book-volume-'+key,'#book-workspace');
 }
 for(const slug of ['christmas','soviet-new-year']){
   await variants.goto(origin+'/newspaper#/issue/'+slug+'/create',{waitUntil:'domcontentloaded',timeout:120000});await variants.locator('#gift-form').waitFor();await inspect(variants,'gift-edition-'+slug,'#gift-workspace');
 }
 await variants.close();await p.bringToFront();
 for(const product of ['book','gift']){
  if(product==='gift'){await p.goto(origin+'/newspaper#/issue/hogwarts/create',{waitUntil:'domcontentloaded',timeout:120000});}
  const scope=product==='book'?'#book-workspace':'#gift-workspace';
  let photoAdded=false;const review=p.locator('#'+product+'-review');
  for(let i=0;i<25&&!await review.isVisible();i++){
   const field=p.locator('#'+product+'-field');await field.waitFor();
   await inspect(p,product+'-step-'+String(i+1).padStart(2,'0'),scope,i===0);
   if(product==='book'&&await field.locator('#book-source-files').count()) {
    await field.locator('#book-source-files').setInputFiles(await require('./check-photo-layout.cjs').illustration(p,360,240,false));
    await field.locator('#book-source-list li').waitFor();await inspect(p,'book-photo-attached',scope,true);
   }
   if(product==='gift'&&!photoAdded&&await field.locator('input[type=file]').count()){
    const encoded=await p.evaluate(()=>{const c=document.createElement('canvas');c.width=360;c.height=240;const g=c.getContext('2d');g.fillStyle='#efe6d5';g.fillRect(0,0,360,240);g.fillStyle='#711f37';g.beginPath();g.arc(180,120,58,0,Math.PI*2);g.fill();return c.toDataURL('image/jpeg',.72).split(',')[1];});
    await field.locator('input[type=file]').first().setInputFiles({name:'demo-card.jpg',mimeType:'image/jpeg',buffer:Buffer.from(encoded,'base64')});await field.locator('.gift-question-photo img').waitFor();await inspect(p,'gift-photo-attached',scope,true);photoAdded=true;
   }
   const choice=product==='book' && await field.getAttribute('data-question')==='role'
    ? field.locator('input[name=role][value=teacher]') : field.locator('input[type=radio]').first();
   if(await choice.count())await choice.locator('..').click();
   for(const input of await field.locator('input[type=text]:visible,textarea:visible').all()){
    await input.fill(await input.getAttribute('inputmode')==='numeric'?'28':fixtures.answer);
   }
   await p.locator('#'+product+'-next').click();await p.waitForTimeout(350);await p.waitForFunction(()=>!document.querySelector('.gift-question-outgoing'));
  }
  await review.waitFor();await inspect(p,product+'-review',scope,true);
  if(product==='book'){
   await require('./check-guest-flow.cjs').revealBookTerms(review);
   await inspect(p,'book-terms-expanded',scope,true);
   await review.locator('#book-terms-detail summary').click();
  }
  let releaseUpload;const uploading=product==='gift'?new Promise(ok=>releaseUpload=ok):null;
  if(uploading)await p.route('**/api/orders',async route=>{if(route.request().method()==='POST')await uploading;await route.continue();}, {times:1});
  await p.locator(product==='book'?'#book-save':'#gift-build').click();if(uploading){try{await p.locator('#gift-generation[open]').waitFor();await inspect(p,'gift-generation','#gift-generation',true);}finally{releaseUpload();}}
  await p.waitForURL(u=>u.searchParams.has('order'),{timeout:100000});await p.reload({waitUntil:'domcontentloaded',timeout:120000});
  await p.locator(product==='book'?'#book-saved-title':'#gift-result-title').waitFor();
  await inspect(p,product+'-result',scope,true);
  if(product==='gift'){
    await p.locator('#gift-print-guide summary').click();await inspect(p,'gift-print-instructions',scope,true);
    await p.locator('#gift-read').click();await p.locator('#gift-reader-title').waitFor();
    await inspect(p,'gift-reader',scope,true);
    if(await p.locator('#gift-next-page').isEnabled()){
      await p.locator('#gift-next-page').click();await inspect(p,'gift-reader-next',scope);
    }
  }
 }
 await account.reload({waitUntil:'domcontentloaded',timeout:120000});await account.locator('.orders-list a').first().waitFor();assert.equal(await account.locator('.orders-list a').count(),2);await inspect(account,'account-with-orders','#customer-account-root',true);
 }finally{await ctx.close();}
}
async function targeted(browser,origin,data){
 const ctx=await browser.newContext({viewport:{width:320,height:568},locale:'ru-RU',reducedMotion:'reduce'});const p=await ctx.newPage();p.setDefaultTimeout(45000);
 await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());const rows=[];
 const check=async(id,w,target,rule)=>{await p.setViewportSize({width:w,height:height(w)});await p.locator(target).scrollIntoViewIfNeeded();const {lintState}=await lintModule;
 const raw=await lintState(p);const relevant=raw.filter(x=>x.rule===rule&&(x.selector===target||x.selector.includes(target.replace(/^#/,''))));const rect=await p.locator(target).evaluate(e=>{const r=e.getBoundingClientRect(),par=e.parentElement.getBoundingClientRect(),next=e.nextElementSibling?.getBoundingClientRect();return {width:r.width,parentWidth:par.width,pastParent:r.right-par.right,nextLeft:next?.left};});
 await p.screenshot({path:path.join(OUT,id+'-'+w+'.png'),animations:'disabled'});rows.push({id,w,target,rule,relevant,rect});};
 try{await p.goto(origin+'/book?volume=chamber-of-secrets',{waitUntil:'domcontentloaded'});await p.locator('#account-email').waitFor();
 const mail=await requestMail(p,data,fixtures.email);await check('buttons',320,'#account-change','cramped-control');await p.locator('#account-code').fill(mail.code);await p.locator('#account-code-form button[type=submit]').click();await acceptTermsIfNeeded(p, '#book-form');
 await (require('./check-guest-flow.cjs').fillQuestionnaire)(p,true,async field=>{
  await field.locator('#book-source-files').setInputFiles(await require('./check-photo-layout.cjs').illustration(p,360,240,false));
  await check('attachment',320,'#book-source-files','content-overflow');
 });
 const label='#book-review-answers > div:nth-of-type(9) > dt';
 assert.equal(await p.locator(label).innerText(),'Увлечения');
 await check('answer-label',768,label,'text-overlap');
 await fs.writeFile(path.join(OUT,'focused.json'),JSON.stringify(rows,null,2));console.log('FOCUSED',JSON.stringify(rows.map(r=>({id:r.id,flags:r.relevant.length,rect:r.rect}))));
 if(phase.includes('after')&&rows.some(r=>r.relevant.length))throw Error('Targeted Renderlint findings remain');
 }finally{await ctx.close();}
}
(async()=>{await fs.mkdir(OUT,{recursive:true});let fatal=null;
 try {for(let attempt=0;;attempt++){try{await withDemo(phase.startsWith('focused-')?targeted:run);break;}catch(err){if(!String(err).includes('ERR_UNSAFE_PORT')||attempt>=2)throw err;}}}catch(e){fatal=String(e.stack||e);console.error(fatal);}
 const summary={fixture:'isolated .test data',widths,total,lintRuns,rawRenderlint:[...rawLint.values()].map(x=>({...x,states:[...x.states],widths:[...x.widths]})),stateCount:seen.length,screenshots:[...shots],issues:[...issues.values()].map(x=>({...x,states:[...x.states],widths:[...x.widths]})),states:seen,fatal};
 await fs.writeFile(path.join(OUT,'report.json'),JSON.stringify(summary,null,2));
 console.log(lintRuns,'Renderlint scans;',total,'geometry checks;',seen.length,'states;',shots.size,'screenshots;',issues.size,'distinct warnings');
 if(fatal||issues.size)process.exitCode=1;
})();