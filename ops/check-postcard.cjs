// Independent browser regression for the local postcard demo. No outside traffic.
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const DEFAULT_ORIGIN = 'http://127.0.0.1:19278';
const ORIGIN = process.argv[2] || DEFAULT_ORIGIN;
assert.match(ORIGIN, /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/, 'Use the preview on this computer.');
const CHALLENGE = 'Как назывался наш зимний завтрак?';
const ANSWER = 'Ёжик в шубе';
const NOTE = 'Сюрприз, который останется между нами.';
const GIFT = 'https://example.com/certificate/postcard-e2e';
const THEMES = ['new-year', 'owl', 'birthday'];
const DEMO_ANSWERS = {'new-year':'ёлка', owl:'сова', birthday:'свечи'};
const errors = [];

async function profile(browser, width, reduced = true, treatGiftAsFixture = false) {
  const size = {width, height: width <= 400 ? (width === 320 ? 568 : 844) : 850};
  const ctx = await browser.newContext({viewport:size, isMobile:width <= 400, hasTouch:width <= 400,
    locale:'ru-RU', reducedMotion:reduced?'reduce':'no-preference', serviceWorkers:'block'});
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === ORIGIN) return route.continue();
    if (treatGiftAsFixture && url.href === GIFT) {
      return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!DOCTYPE html><title>Test certificate</title><h1>Test certificate</h1>'});
    }
    return route.abort();
  });
  ctx.on('page', p => {
    p.setDefaultTimeout(7500);
    p.on('pageerror', e => errors.push('Browser JS: '+ e.message));
  });
  return ctx;
}
async function overflow(page, where) {
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1), 'Horizontal overflow: '+where);
}
async function home(page, width) {
  await page.goto(ORIGIN, {waitUntil:'domcontentloaded'});
  const dir = page.locator('#gifts');
  const links = dir.locator('a.gift-option');
  assert.equal(await links.count(), 3, 'Exactly 3 catalogue cards');
  const collisions=await links.evaluateAll(cards=>cards.filter(a=>{
    const h=a.querySelector('h3'),range=document.createRange();range.selectNodeContents(h);
    const art=[...a.querySelectorAll('.gift-art img,.gift-art svg')].map(e=>e.getBoundingClientRect());
    return [...range.getClientRects()].some(t=>art.some(i=>
      Math.min(t.right,i.right)-Math.max(t.left,i.left)>1 && Math.min(t.bottom,i.bottom)-Math.max(t.top,i.top)>1));
  }).map(a=>a.pathname));
  assert.deepEqual(collisions,[],'Text collides with product art');
  const boxes = [];
  for (const href of ['/newspaper','/books','/postcard']) {
    const a=dir.locator('a[href="'+href+'"]');
    assert.equal(await a.count(),1,href);
    const box=await a.boundingBox();
    assert.ok(box && box.width>=44 && box.height>=44,'Product tap target: '+href);
    boxes.push(box);
  }
  for(let i=0;i<3;i++) for(let j=i+1;j<3;j++){
    const a=boxes[i],b=boxes[j];
    assert.ok(Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x)<2 || Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y)<2,'Overlapping catalogue cards');
  }
  if (width >= 1100) {
    assert.ok(Math.abs(boxes[0].y - boxes[1].y) < 4, 'Two aligned desktop products');
    assert.ok(boxes[2].y >= Math.max(...boxes.slice(0,2).map(b=>b.y+b.height)), 'Demo postcard below the products');
  }
  await overflow(page,'catalog '+width);
  const menu=page.locator('header summary');
  await menu.click();
  const nav=page.locator('header nav');
  for(const path of ['/#gifts','/newspaper','/books','/postcard','/account']) {
    assert(await nav.locator('a[href="'+path+'"]').isVisible(),'Menu item: '+path);
  }
  await menu.click();
  const a=dir.locator('a[href="/postcard"]');
  await a.scrollIntoViewIfNeeded();
  await a.focus();
  await a.press('Enter');
  await page.waitForURL(ORIGIN+'/postcard');
  await page.locator('#build-link').waitFor();
  await overflow(page,'builder landing '+width);
}

async function sendCard(browser) {
  const ctx=await profile(browser,1440);
  try{
    const p=await ctx.newPage();
    await home(p,1440);
    const radio=p.locator('#themes input[value="owl"]');
    await radio.check();
    await p.locator('#build-link').click();
    await p.locator('#editor').waitFor();
    await p.locator('#question').fill(CHALLENGE);
    await p.locator('#answer').fill(ANSWER);
    await p.locator('#gift-url').fill(GIFT);
    await p.locator('#message').fill(NOTE);
    await p.locator('#create').click();
    await p.locator('#share-path').waitFor();
    const url=new URL(await p.locator('#share-path').inputValue(), ORIGIN);
    assert.equal(url.origin,ORIGIN);
    assert.match(url.pathname,/^\/postcard\/[a-zA-Z0-9_-]+$/);
    assert(!url.search && !url.hash && !url.pathname.endsWith('/demo'));
    assert.equal(new URL(await p.locator('#view-card').getAttribute('href'),ORIGIN).href,url.href);
    // Exercise the control without changing the owner’s system clipboard.
    await p.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.__testClipboard=text;}}}));
    await p.locator('#copy').click();
    assert.equal(await p.evaluate(()=>window.__testClipboard),url.href, 'Copy uses the recipient link, not the gift URL');
    return url;
  } finally {await ctx.close();}
}

async function receiveOwn(browser, url) {
  const ctx=await profile(browser,390,false,true);
  try{
    const p=await ctx.newPage();
    const earlyApi=[];
    const earlyDocs=[];
    let beforeAnswer=true;
    p.on('response', r=>{
      if(!beforeAnswer || !(r.request().resourceType()==='document' || new URL(r.url()).pathname.startsWith('/api/postcards/'))) return;
      earlyDocs.push(r.text().then(x=>earlyApi.push(x)).catch(()=>{}));
    });
    const rr=await p.goto(url.href,{waitUntil:'domcontentloaded'});
    assert.equal(rr.status(),200);
    await p.locator('#open-envelope').waitFor();
    assert(!(await p.locator('#reply').isVisible()),'Question input hidden until envelope is open');
    assert(!(await p.locator('#gift').isVisible()),'No gift before opening');
    assert(!(await p.locator('#hint').isVisible()),'No sample answer hint for real cards');
    await p.locator('#open-envelope').press('Enter');
    await p.locator('#reply').waitFor();
    assert((await p.locator('body').innerText()).includes(CHALLENGE), 'Custom riddle shown');
    await p.locator('#reply').fill('Неправильно');
    const [wrong]=await Promise.all([p.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/unlock')),p.locator('#check').click()]);
    assert.equal(wrong.status(),422);
    assert(!(await p.locator('#gift').isVisible()),'Wrong answer must not show a gift button');
    await Promise.all(earlyDocs);
    assert(earlyApi.length>=2,'Checked recipient HTML and JSON responses');
    assert(!earlyApi.some(x=>x.includes(GIFT) || x.includes(ANSWER)),'Answer/gift disclosed before unlock');
    await overflow(p,'opened mobile envelope');
    beforeAnswer=false;
    await p.locator('#reply').fill('  ежик  в  ШУБЕ  ');
    const [ok]=await Promise.all([p.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/unlock')),p.locator('#reply').press('Enter')]);
    assert.equal(ok.status(),200);
    const gift=p.locator('#gift');
    await gift.waitFor();
    assert.equal(await gift.getAttribute('href'),GIFT);
    const popup=(await gift.getAttribute('target'))==='_blank' ? ctx.waitForEvent('page') : Promise.resolve(p);
    await gift.click();
    const giftPage=await popup;
    await giftPage.waitForURL(GIFT);
    assert.equal(await giftPage.title(),'Test certificate','Gift link actually navigates (intercepted test destination)');
    await p.goto(url.href);
    await p.locator('#open-envelope').waitFor();
    assert(!(await p.locator('#gift').isVisible()),'Refresh must not disclose a closed gift');
  } finally {await ctx.close();}
}

async function testDemos(browser) {
  for(const [index,theme] of THEMES.entries()){
    const width =[320,390,1366][index], ctx=await profile(browser,width,index!==1);
    try{
      const p=await ctx.newPage();
      await home(p,width);
      await p.locator('#themes input[value="'+theme+'"]').check();
      const demo=p.locator('#demo-link');
      const path=new URL(await demo.getAttribute('href'),ORIGIN);
      assert.equal(path.searchParams.get('theme'),theme);
      assert.equal(path.pathname,'/postcard/demo');
      await demo.click();
      const recipient=await (async()=>{
        for (const q of ctx.pages()) if(q.url().includes('/postcard/demo')) return q;
        const q=ctx.pages().at(-1);await q.waitForURL(x=>x.pathname==='/postcard/demo');return q;
      })();
      await recipient.locator('#open-envelope').waitFor();
      await recipient.evaluate(()=>{window.__postcardMotions=[];document.addEventListener('animationstart',e=>window.__postcardMotions.push(e.animationName));});
      await recipient.locator('#open-envelope').click();
      await recipient.locator('#reply').waitFor();
      await overflow(recipient,theme+' '+width);
      const moving=index===1;
      assert(await recipient.locator('.scene.is-opening').count(),'Scene entered opening state');
      if(moving) await recipient.waitForFunction(()=>window.__postcardMotions.includes('flight') && window.__postcardMotions.includes('delivery'));
      else assert.ok(await recipient.locator('.scene.is-opening').evaluate(scene=>{
        // Some browsers emit animationstart for the intentional ~zero-duration final frame.
        return [scene,...scene.querySelectorAll('*')].every(el=>{
          const style=getComputedStyle(el);
          return style.animationName==='none' || style.animationDuration.split(',').every(t=>parseFloat(t)<=0.001);
        });
      }),'Reduced motion must snap to final pose');

      const hint=recipient.locator('#hint');
      assert(await hint.isVisible(),'Hint on public sample');
      if(await hint.evaluate(h=>h.matches('details') && !h.open)) await hint.locator('summary').click();
      const answer=DEMO_ANSWERS[theme];
      assert.ok(answer && (await hint.innerText()).toLocaleLowerCase('ru').includes(answer.toLocaleLowerCase('ru')), 'Hint matches sample: '+theme);
      await recipient.locator('#reply').fill(answer);
      await recipient.locator('#check').click();
      const gift=recipient.locator('#gift');
      await gift.waitFor();
      const href=await gift.getAttribute('href');
      const dest=new URL(href,ORIGIN);
      assert.equal(dest.pathname,'/postcard/sample-gift');
      const popup=(await gift.getAttribute('target'))==='_blank' ? ctx.waitForEvent('page') : Promise.resolve(recipient);
      await gift.click();
      const landed=await popup;
      await landed.waitForURL(dest.href);
      assert.match(await landed.locator('body').innerText(),/сертификат/i,'Sample gift opens a real local certificate');

      console.log('PASS '+theme+' sample; viewport '+width);
    } finally {await ctx.close();}
  }
}
(async()=>{
  const b=await chromium.launch({channel:'chrome'});
  try{
    const link=await sendCard(b);
    await receiveOwn(b,link);
    console.log('PASS third catalogue product -> sender builder -> independent recipient -> wrong answer stays locked -> correct answer opens certificate');
    await testDemos(b);
    assert.deepEqual(errors,[]);
  } finally {await b.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});

