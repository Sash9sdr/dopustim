// Playwright interaction and layout checks for the three catalog surfaces.
// node ops/check-studio-shop.cjs http://127.0.0.1:19357 after
'use strict';
const fs=require('node:fs/promises');
const {join,resolve}=require('node:path');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const origin=process.argv[2],phase=process.argv[3] || 'after';
assert.match(phase,/^[a-z0-9-]+$/);
const dir=resolve(__dirname,'../.local-data/responsive-audit/shop',phase);
const picks=process.env.SHOP_WIDTHS?.split(',').map(Number);
const selected=process.env.SHOP_STATES?new RegExp(process.env.SHOP_STATES):null;
const screenshots=new Set([320,390,768,1440]);
const selectedHeights=w=>process.env.SHOP_LANDSCAPE ? (w<=568?320:w<=740?375:390) : w===320?480:w<=360?640:w<=430?844:w<700?880:w<=900?1024:w<1280?768:w<1600?900:w<2240?1080:w<3200?1440:2160;
const states=[],errors=[];
async function check(browser,tools,closed,motion) {
  const name=[closed?'closed':'demo',motion?'motion':'reduce'].join('-');
  const ctx=await browser.newContext({
    locale:'ru-RU',serviceWorkers:'block',reducedMotion:motion?'no-preference':'reduce',
    viewport:{width:390,height:844},hasTouch:true,isMobile:!!process.env.SHOP_MOBILE
  });
  // Exercise the closed-sale HTML branch in the isolated demo, without modifying a running storefront.
  await ctx.route('**/*',async r=>{
    if(new URL(r.request().url()).origin!==origin) {errors.push('nonlocal request');return r.abort();}
    if(closed && r.request().resourceType()==='document') {
      const response=await r.fetch(),html=await response.text();
      return r.fulfill({response,body:html.replace('<html lang="ru">','<html lang="ru" data-showcase>')});
    }
    await r.continue();
  });
  const page=await ctx.newPage();
  page.setDefaultTimeout(38000);
  page.on('pageerror',e=>errors.push(String(e)));
  const widths=picks||[...new Set([...tools.REQUIRED_WIDTHS,...[360,374,430,540,619,620,710,759,760,767,799,800,899,959,960].flatMap(w=>[w-1,w,w+1])])].sort((a,b)=>a-b);
  const size=(width,height)=>page.setViewportSize({width,height});
  async function visit(path,width=390,height=844) {
    await size(width,height);
    await page.goto(origin+path,{waitUntil:'domcontentloaded'});
    await page.evaluate(()=>document.fonts.ready);
    if(motion)await page.waitForTimeout(600);
  }
  async function inspect(state,anchor,selector,scanWidths) {
    if(selected && !selected.test(state))return;
    const label=name+'-'+state;
    for(const width of (scanWidths||widths)){
      const height=selectedHeights(width);
      await size(width,height);
      await page.evaluate(async ref=>{
        if(ref)document.querySelector(ref)?.scrollIntoView({block:'start',behavior:'instant'});
        else window.scrollTo({top:0,behavior:'instant'});
        await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      },anchor);
      const issues=await page.evaluate(selector=>{
        const found=[],visible=[];
        if(document.documentElement.scrollWidth>innerWidth+1)found.push('body-overflow');
        for(const e of document.querySelectorAll(selector)){
          const rect=e.getBoundingClientRect();
          if(!e.checkVisibility({opacityProperty:true,visibilityProperty:true})||rect.width<=1||rect.height<=1)continue;
          const name=e.id||e.className||e.tagName;
          if(rect.left< -2||rect.right>innerWidth+2||e.clientWidth && e.scrollWidth>e.clientWidth+3)found.push(['overflow',name]);
          if(e.matches('button,a,summary,select')){
            if(rect.width<43.95||rect.height<43.95)found.push(['target',name,Math.round(rect.width),Math.round(rect.height)]);
            for(const [other,r] of visible)if(!other.contains(e)&&Math.min(r.right,rect.right)-Math.max(r.left,rect.left)>2 &&
                Math.min(r.bottom,rect.bottom)-Math.max(r.top,rect.top)>2)found.push(['overlap',name,other.id||other.className]);
            visible.push([e,rect]);
          }
        }
        const active=document.querySelector('#archive .catalog-panel:not([hidden]) .catalog-cover');
        if(active && selector.includes('.catalog-cover')){
          const rect=active.getBoundingClientRect();
          const stage=document.querySelector('#catalog-stage').getBoundingClientRect();
          if(rect.top<stage.top-2||rect.bottom>stage.bottom+2)found.push('cover-clipped');
        }
        return !visible.length?[...found,'missing controls']:found;
      },selector);
      const capture=screenshots.has(width)||picks?.includes(width)||issues.length;
      if(capture && !process.env.SHOP_NO_SHOTS){
        await page.waitForTimeout(motion?380:100);
        await page.screenshot({path:join(dir,label+'-'+width+'x'+height+'.png')});
      }
      const lint=capture && !motion && !process.env.SHOP_NO_LINT?await tools.lintState(page):undefined;
      states.push({label,width,height,issues,lint});
    }
    console.log(label,'widths',states.filter(x=>x.label===label).length,'warnings',states.filter(x=>x.label===label&&x.issues.length).length);
  }
  const compact=picks||[320,390,768,1440];
  const short=picks||[320,390,768,1440];
  const subset=closed||motion?compact:undefined;
  const stateMatches=re=>!selected||re.split(' ').some(label=>selected.test(label));
  if(stateMatches('home menu gifts steps footer paper-sample book-sample')){
    await visit('/');
    await inspect('home','header.brand-bar','.brand-bar a,.home-menu summary,.home-hero h1,.hero-copy p,.home-action',subset);
    const menu=page.locator('.home-menu summary');
    await menu.click();
    await inspect('menu','header.brand-bar','.home-menu summary,.home-menu nav a',subset);
    await page.keyboard.press('Escape');
    assert(await menu.evaluate(el=>document.activeElement===el&&!el.parentElement.open));
    await page.locator('.home-action').click();
    await page.waitForURL(origin+'/#gifts');
    await inspect('gifts','#gifts','#gifts h2,#gifts h3,#gifts p,#gifts .gift-option,#gifts .gift-preview,.gift-price,.gift-action',subset);
    if(closed)await page.locator('#showcase-note').waitFor();
    await inspect('steps','#how-it-works','#how-it-works h2,#how-it-works h3,#how-it-works p,.store-legal a',subset);
    await inspect('footer','.fulfillment','.fulfillment p,.fulfillment a,.store-legal a',subset);
    for(const kind of ['newspaper','book']){
      const opener=page.locator('.gift-preview[data-sample='+kind+']');
      await opener.click();
      await page.locator('.sample-view[open][data-mode='+kind+']').waitFor();
      if(kind==='newspaper') {
        if(motion)await page.locator('#sample-sheet[data-reading]').waitFor();
        await page.locator('#sample-next').click();
        await page.waitForFunction(()=>document.querySelector('#sample-count').textContent.startsWith('2'));
      }
      await inspect(kind==='newspaper'?'paper-sample':'book-sample',null,'.sample-view a,.sample-view button,.sample-view select,.sample-view h2',short);
      await page.locator('#sample-close').click();
      await page.locator('.sample-view[open]').waitFor({state:'hidden'});
      assert(await opener.evaluate(el=>el===document.activeElement));
    }
  }
  if(stateMatches('shelf selection spread')){
    await visit('/books');
    await inspect('shelf',null,'.shelf-header a,.shelf-intro h1,.shelf-intro p,#selected-title,#shelf-plot,.selection a,.selection button,.volume-marker',subset);
    await page.locator('#next-volume').click();
    await page.waitForURL(/volume=chamber-of-secrets/);
    await page.locator('#previous-volume').click();
    await page.waitForURL(/volume=philosophers-stone/);
    await page.locator('.volume-marker').nth(5).click();
    await page.waitForURL(/volume=half-blood-prince/);
    await inspect('selection','.selection','.selection button,.selection a,#selected-title,#shelf-plot,.shelf-price,.shelf-imprint dd,.volume-marker,#fragment summary,main .data-links a',subset);
    if(closed) {
      assert.equal(await page.locator('#open-questionnaire').getAttribute('href'),'#fragment');
      await page.locator('#open-questionnaire').click();
    } else await page.locator('#fragment summary').click();
    await page.locator('#fragment[open]').waitFor();
    await inspect('spread','#fragment','#fragment summary,#fragment .example-spread',short);
  }
  if(stateMatches('paper catalog issue')){
    await visit('/newspaper');
    await page.locator('.landing-papers[data-ready]').waitFor();
    await inspect('paper',null,'.landing-hero h1,.landing-hero p,.landing-hero a',subset);
    await page.locator('a[href="#archive"]').first().click();
    await page.locator('#archive').evaluate(el=>el.scrollIntoView({behavior:'instant'}));
    for(const [i,slug] of ['christmas','soviet-new-year','hogwarts'].entries()){
      const tab=page.locator('[data-catalog-index="'+i+'"]');
      await tab.click();
      await page.locator('.catalog-panel[data-edition="'+i+'"]:not([hidden]) .catalog-cover[data-cover-ready]').waitFor();
      if(motion)await page.waitForFunction(()=>!catalogGlide);
      await inspect('catalog-'+slug,'#archive','.catalog-header a,.catalog-tabs button,.catalog-controls button,.catalog-price,.catalog-guide h2,.catalog-cover',i===0?subset:compact);
    }
    if(closed)assert(!await page.locator('.catalog-create').isVisible());
    await page.locator('.catalog-read').click();
    await page.waitForFunction(()=>detailState==='open'&&sampleBook?.element.dataset.state==='ready'&&!sampleBook.turning);
    await inspect('issue-cover',null,'#issue-preview a,#issue-preview button,#detail-title,.reading-note,.reading-controls output',compact);
    await page.locator('#sample-next').click();
    await page.waitForFunction(()=>!sampleBook.turning && sampleBook.visiblePages[0]===1);
    await inspect('issue',null,'#issue-preview a,#issue-preview button,#detail-title,.reading-note,.reading-controls output',subset);
    if(closed)assert.equal(await page.locator('.detail .gift-start:visible').count(),0);
    await page.locator('.detail .close').click();
    await page.waitForURL(origin+'/newspaper#archive');
  }
  await ctx.close();
}
(async()=>{
  const tools=await import('../tools/ui-audit/lint-state.mjs');
  await tools.assertDemo(origin);
  await fs.mkdir(dir,{recursive:true});
  const browser=await chromium.launch(process.env.CHROMIUM?{executablePath:process.env.CHROMIUM}:{channel:'chrome'});
  try {
    if(!process.env.SHOP_MOTION_ONLY)await check(browser,tools,false,false);
    if(!process.env.SHOP_QUICK) {
      if(!process.env.SHOP_MOTION_ONLY)await check(browser,tools,true,false);
      await check(browser,tools,false,true);
    }
  } finally {
    await browser.close();
    await fs.writeFile(join(dir,'audit.json'),JSON.stringify({states,errors},null,2));
  }
  assert.deepEqual(errors,[]);
  if(states.some(x=>x.issues.length))process.exitCode=1;
})().catch(err=>{console.error(err);process.exitCode=1;});
