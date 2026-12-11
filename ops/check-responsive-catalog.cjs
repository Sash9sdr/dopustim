// Real layout/interaction census for the three public catalog surfaces; loopback only.
// node ops/check-responsive-catalog.cjs http://127.0.0.1:19278 before|after
'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),{chromium}=require('playwright');
const origin=process.argv[2]||'http://127.0.0.1:19278',phase=process.argv[3]||'after';
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)||!/^[a-z0-9-]+$/.test(phase))throw Error('Local demo + simple report name required');
const dir=path.resolve(__dirname,'../.local-data/responsive-audit/catalog',phase);
const widths=[320,344,360,374,375,390,410,414,430,480,539,540,600,710,711,767,768,820,834,899,900,1024,1150,1280,1440,1600,1920,2240,2560,3200,3840];
const heights=w=>w<=360?640:w<=430?844:w<=539?896:w<768?768:w<=834?1024:w<1280?768:w<1600?900:w<2240?1080:w<3200?1440:2160;
const selected=new Set((process.env.CATALOG_WIDTHS||'').split(',').map(Number).filter(Boolean));
const runs=selected.size?widths.filter(w=>selected.has(w)):widths,results=[],errors=[];
const screens=new Set([320,768,1440]);
const snapStates=new Set(['home-hero','home-gifts','home-menu','news-hero','news-0','reader-christmas','book-0','book-example']);
let lint;
async function layout(page,scope,items,groups){
  return page.evaluate(({scope,items,groups})=>{
    const wrap=document.querySelector(scope), issues=[], width=document.documentElement.clientWidth;
    const visible=e=>e&&e.checkVisibility({opacityProperty:true,visibilityProperty:true})&&e.getBoundingClientRect().width>1&&e.getBoundingClientRect().height>1;
    const label=e=>(e.id||e.classList.value||e.tagName).slice(0,86);
    const add=(code,e,amount)=>issues.push([code,label(e),Math.round(amount)]);
    if(document.documentElement.scrollWidth>width+1)add('document-horizontal-overflow',document.documentElement,document.documentElement.scrollWidth-width);
    if(!wrap||!visible(wrap)){issues.push(['missing-surface',scope,1]);return issues;}
    for(const el of wrap.querySelectorAll(items)){
      if(!visible(el))continue;const r=el.getBoundingClientRect(),cs=getComputedStyle(el);
      if(r.right>width+2||r.left<-2)add('outside-horizontal-viewport',el,Math.max(r.right-width,-r.left));
      // Determine whether text is actually cropped by a clipping ancestor, not just multiline.
      const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n;
      while((n=walker.nextNode())){
        if(!n.textContent.trim()||!visible(n.parentElement)||n.parentElement.closest('svg,[aria-hidden="true"]'))continue;
        const range=document.createRange();range.selectNodeContents(n);
        for(const t of range.getClientRects()){
          if(t.width<1||t.height<1)continue;
          if(t.left<-2||t.right>width+2){add('text-outside-viewport',el,Math.max(-t.left,t.right-width));break;}
          for(let a=n.parentElement;a&&a!==document.body;a=a.parentElement){
            const s=getComputedStyle(a), box=a.getBoundingClientRect();
            if(/hidden|clip/.test(s.overflowX)&&!a.classList.contains('glass-cta-fallback')&&(t.left<box.left-3||t.right>box.right+3)){add('text-clipped-x',el,Math.max(box.left-t.left,t.right-box.right));break;}
            // A range includes unpainted font leading. Test actual glyph ink rather than an animation mask's line box.
            const font=getComputedStyle(n.parentElement);
            const cc=window.__auditInk||(window.__auditInk=document.createElement('canvas').getContext('2d'));cc.font=font.fontWeight+' '+font.fontSize+' '+font.fontFamily;
            const m=cc.measureText(n.textContent.trim()),scale=t.height/Math.max(1,m.fontBoundingBoxAscent+m.fontBoundingBoxDescent),base=t.top+m.fontBoundingBoxAscent*scale;
            if(/hidden|clip/.test(s.overflowY)&&(base-m.actualBoundingBoxAscent*scale<box.top-3||base+m.actualBoundingBoxDescent*scale>box.bottom+3)){add('text-clipped-y',el,Math.max(box.top-t.top,t.bottom-box.bottom));break;}
          }
        }
      }
    }
    for(const g of groups){
      const elems=[...wrap.querySelectorAll(g)].filter(visible);
      for(let i=0;i<elems.length;i++)for(let j=i+1;j<elems.length;j++){
        const a=elems[i],b=elems[j];if(a.contains(b)||b.contains(a))continue;
        const r=a.getBoundingClientRect(),t=b.getBoundingClientRect();
        const dx=Math.min(r.right,t.right)-Math.max(r.left,t.left),dy=Math.min(r.bottom,t.bottom)-Math.max(r.top,t.top);
        if(dx>2&&dy>2)issues.push(['overlap',label(a)+' / '+label(b),Math.round(Math.min(dx,dy))]);
      }
    }
    if(scope==='#gifts') for(const card of wrap.querySelectorAll('.gift-option')){
      const h=card.querySelector('h3'),range=document.createRange();range.selectNodeContents(h);
      const arts=[...card.querySelectorAll('.gift-art img,.gift-art svg')].filter(visible).map(x=>x.getBoundingClientRect());
      for(const r of range.getClientRects())if(arts.some(t=>Math.min(r.right,t.right)-Math.max(r.left,t.left)>2&&Math.min(r.bottom,t.bottom)-Math.max(r.top,t.top)>2))add('title-art-collision',h,1);
    }
    return [...new Map(issues.map(it=>[it.slice(0,2).join('|'),it])).values()];
  },{scope,items,groups});
}
async function scan(page,state,scope,items,groups=[], opts={}){
 if(process.env.CATALOG_STATES && !new RegExp(process.env.CATALOG_STATES).test(state))return;
 const sizes=runs;
 for(const w of sizes){
   let h=heights(w);
   await page.setViewportSize({width:w,height:h});
   await page.evaluate(sel=>{const e=document.querySelector(sel); if(e)e.scrollIntoView({block:'start',behavior:'instant'});},opts.anchor||scope);
   await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   const issues=await layout(page,scope,items,groups);
   const raw=process.env.CATALOG_RENDERLINT!=='0'&&[320,834,1440].includes(w)?await lint(page):undefined;
   results.push({state,width:w,height:h,issues,renderlint:raw});
   if((screens.has(w)&&snapStates.has(state)||opts.extra?.includes(w)||issues.length&&[320,539,711,834,1024,3840].includes(w))&&!process.env.CATALOG_NO_SHOTS){
     await page.screenshot({path:path.join(dir,state+'-'+w+'.jpg'),type:'jpeg',quality:67,timeout:85000});
   }
 }
 console.log(state,results.filter(x=>x.state===state&&x.issues.length).length,'flagged widths');
 await fs.writeFile(path.join(dir,'results.json'),JSON.stringify({widths:runs,results,errors},null,2));
}
(async()=>{
 await fs.mkdir(dir,{recursive:true}); const helper=await import(require('node:url').pathToFileURL(path.resolve(__dirname,'../tools/ui-audit/lint-state.mjs')));lint=helper.lintState;await helper.assertDemo(origin);
 if(process.env.CATALOG_STATES){try{const old=JSON.parse(await fs.readFile(path.join(dir,'results.json'),'utf8'));results.push(...old.results.filter(x=>!new RegExp(process.env.CATALOG_STATES).test(x.state)));}catch{}}
 const b=await chromium.launch({channel:'chrome'});const c=await b.newContext({deviceScaleFactor:1,reducedMotion:'reduce',locale:'ru-RU',serviceWorkers:'block'});
 await c.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
 const p=await c.newPage();p.setDefaultTimeout(45000);p.setDefaultNavigationTimeout(90000);p.on('pageerror',e=>errors.push(String(e)));
 const go=async url=>{await p.setViewportSize({width:1280,height:800});await p.goto(origin+url,{waitUntil:'domcontentloaded'});await p.evaluate(()=>document.fonts.ready);};
 try{
 const segment=q=>!process.env.CATALOG_STATES||new RegExp(process.env.CATALOG_STATES).test(q);
 if(segment('home-hero')||segment('home-steps')||segment('home-gifts')||segment('home-menu')){
 await go('/');
 await scan(p,'home-hero','.home-intro','h1,.home-action, .hero-copy p',[],{anchor:'header.brand-bar',extra:[3840]});
 await scan(p,'home-steps','#how-it-works','h2,h3,p',[],{extra:[320,1440]});
 await scan(p,'home-gifts','#gifts','h2,h3,p,.gift-action,.gift-price',['.gift-option'],{extra:[390,900,1024,3840]});
 await go('/');let menu=p.locator('header summary:visible').first();await menu.click();
 await scan(p,'home-menu','header details[open]','summary,nav a',['nav a']);
 }
 if(segment('news-hero')||[0,1,2].some(i=>segment('news-'+i))){
 await go('/newspaper');
 await scan(p,'news-hero','#top','h1,h2,p,a,button',[],{extra:[3840]});
 for(let i=0;i<3;i++){
  await p.setViewportSize({width:1280,height:800});const btn=p.locator('.catalog-tabs [data-catalog-index="'+i+'"]');await btn.click();
  await p.locator('.catalog-panel[data-edition="'+i+'"]:not([hidden])').waitFor();
  await scan(p,'news-'+i,'#archive','.catalog-tabs button,.catalog-guide-heading h2,.catalog-read,.catalog-panel:not([hidden]) h2,.catalog-panel:not([hidden]) p,.catalog-tools a,.catalog-price',['.catalog-tabs button','.catalog-header>.wordmark,.catalog-header>.catalog-guide,.catalog-header>.catalog-tools'],{extra:i===2?[320,1440,3840]:[]});
 }
 }
 for(const slug of ['christmas','soviet-new-year','hogwarts']){
   if(!segment('reader-'+slug))continue;
   await go('/newspaper#/issue/'+slug);await p.waitForFunction(()=>typeof sampleBook!=='undefined'&&sampleBook?.element.dataset.state==='ready');
   await scan(p,'reader-'+slug,'#issue-preview','#detail-title,.reading-note,.reading-controls button,.reading-controls output,.gift-start,.back-link',['.reading-controls button,.reading-controls output','.reading-footer>.reading-controls,.reading-footer>.gift-start','.reading-bar>.close,.reading-bar>.reading-brand'],{extra:slug==='hogwarts'?[390,3840]:[]});
   try{
   await p.setViewportSize({width:390,height:844});await p.reload({waitUntil:'domcontentloaded'});await p.waitForFunction(()=>sampleBook?.element.dataset.state==='ready'&&detailState==='open'&&!sampleBook.turning,null,{timeout:85000});const seen=new Set(await p.evaluate(()=>sampleBook.visiblePages));
   for(let j=0;j<4&&await p.locator('#sample-next').isEnabled();j++){
      const last=await p.locator('#sample-number').textContent();await p.locator('#sample-next').click();await p.waitForFunction(old=>!sampleBook.turning&&document.querySelector('#sample-number').textContent!==old,last,{timeout:85000});
      (await p.evaluate(()=>sampleBook.visiblePages)).forEach(n=>seen.add(n));
   }
   if(seen.size!==4)errors.push('Reader '+slug+': only '+seen.size+' pages reached');
   }catch(e){errors.push('Reader navigation '+slug+': '+e.message);}

 }
 if(segment('book-example')||[0,1,2,3,4,5,6].some(i=>segment('book-'+i))){
 await go('/books');const keys=await p.locator('.spines button[data-key]').evaluateAll(list=>list.map(x=>x.dataset.key));
 for(const [i,key] of keys.entries()){
   await p.setViewportSize({width:390,height:844});await p.locator('.volume-marker').nth(i).press('Enter');await p.waitForFunction(k=>document.querySelector('#open-questionnaire').href.endsWith(k),key);
   await scan(p,'book-'+i,'main','h1,.shelf-intro-copy,#selected-title,#shelf-plot,#shelf-includes,#shelf-price,#open-questionnaire,.volume-marker',['#shelf-price,#open-questionnaire','.volume-marker'],{anchor:'#book-shelf',extra:i===6?[320,1440,3840]:[]});
 }
 await p.locator('details.shelf-example summary').click();await scan(p,'book-example','.shelf-example','summary,p,h3',[],{extra:[3840]});
 }
 }finally{await b.close();await fs.writeFile(path.join(dir,'results.json'),JSON.stringify({widths:runs,results,errors},null,2));}
 if(errors.length||results.some(r=>r.issues.length))process.exitCode=1;
})().catch(err=>{console.error(err);process.exitCode=1;});
