// Real delivered-reader integration on the loopback storefront, no accounts or orders.
'use strict';
const assert = require('node:assert/strict');
const { withDemo } = require('./check-guest-flow.cjs');

withDemo(async (browser, origin) => {
  const page = await browser.newPage({locale:'ru-RU', hasTouch:true, reducedMotion:'no-preference'});
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let scriptLoads = 0, blockEngine = false;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === engine) {
      scriptLoads++;
      if (blockEngine) return route.abort();
    }
    return route.continue();
  });
  const html = await (await page.request.get(origin + '/')).text();
  const engine = html.match(/data-reader="([^"]+)"/)[1];
  assert((await (await page.request.get(origin+'/newspaper')).text()).includes('src="'+engine+'"'));
  // Observe the actual engine, including its in-progress frames, without replacing rendering.
  await page.addInitScript(() => {
    let mount;
    Object.defineProperty(window,'mountNewspaper',{
      get: () => mount,
      set: fn => { mount = (...args) => window.testReader = fn(...args); }
    });
  });
  const el = key => page.locator('#sample-'+key);
  const ready = () => page.waitForFunction(()=>document.querySelector('#sample-sheet[data-reading]') &&
    window.testReader?.element.isConnected && window.testReader.element.dataset.state === 'ready' &&
    !window.testReader.turning);
  const count = text => page.waitForFunction(t=>document.querySelector('#sample-count').textContent===t,text);
  const turn = async (action, text) => {
    await action();
    await page.waitForFunction(()=>window.testReader.turning);
    await ready();
    assert.equal(await el('count').innerText(),text);
  };
  const open = page.locator('.gift-preview[data-sample=newspaper]');
  const session = await page.context().newCDPSession(page);
  async function swipe(from = 335, to = 35) {
    const touch = (type,x)=>session.send('Input.dispatchTouchEvent',{
      type, touchPoints:x == null ? [] : [{x,y:415}]
    });
    await touch('touchStart',from);
    for (let i=1;i<=8;i++) await touch('touchMove',Math.round(from+(to-from)*i/8));
    await touch('touchEnd');
  }
  for(const mobile of [false,true]) {
    const width = mobile ? 390 : 1440;
    await page.setViewportSize({width,height:mobile?844:900});
    await page.goto(origin+'/');
    if (!mobile) {
      assert.equal(scriptLoads,0,'reader should not load on the landing page');
      await page.locator('.top-links [data-sample=newspaper]').click();
    } else {
      await page.locator('.home-menu summary').tap();
      await page.locator('.home-menu [data-sample=newspaper]').tap();
    }
    await ready();
    if (process.env.LINT_SPREAD) {
      const {lintState} = await import('../tools/ui-audit/lint-state.mjs');
      const issues = await lintState(page);
      console.log(width,'Renderlint',issues.map(i=>[i.rule,i.selector]));
    }
    for (const style of ['christmas','soviet-new-year','hogwarts']) {
      if (await el('style').inputValue()!==style) await el('style').selectOption(style);
      await ready();
      assert.equal(await el('count').innerText(),'1 из 4');
      assert.equal(await el('reader').locator('canvas').count(),1);
      const inner = mobile?'2 из 4':'2–3 из 4';
      await turn(mobile ? swipe : ()=>el('next').click(),inner);
      if (mobile) {
        // A rightward swipe in the body of the page must work outside the spine.
        await turn(()=>swipe(110,280),'1 из 4');
        assert(await el('prev').isDisabled());
        await turn(()=>swipe(250,160),inner);
      }
      await el('zoom').click();
      await el('image').evaluate(n=>n.decode());
      if (!mobile) {
        await el('facing').evaluate(n=>n.decode());
        assert(await el('facing').isVisible());
      }
      assert(await el('sheet').evaluate(n=>n.scrollHeight>n.clientHeight));
      await el('zoom').click();
      await ready();
      if (mobile) await turn(()=>page.keyboard.press('ArrowRight'),'3 из 4');
      await turn(()=>page.keyboard.press('ArrowRight'),'4 из 4');
      assert(await el('next').isDisabled());
      await turn(()=>el('prev').click(),mobile?'3 из 4':inner);
      if (mobile) {
        await turn(()=>swipe(140,268),'2 из 4');
        await turn(()=>swipe(20,315),'1 из 4');
      }
      console.log(width,style,'cover, forward, zoom, keyboard, back');
    }
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!document.querySelector('[data-leafthrough]'));
  }
  await page.goto(origin+'/#gifts');
  await open.click();
  await ready();
  await el('next').click();
  await el('style').selectOption('hogwarts');
  await ready();
  await count('1 из 4');
  await page.emulateMedia({reducedMotion:'reduce'});
  await el('image').waitFor();
  assert.equal(await el('reader').locator('canvas').count(),0);
  await el('next').click();
  await count('2 из 4');
  await swipe(116,268);
  await count('1 из 4');
  await swipe();
  await count('2 из 4');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await ready();
  await count('2 из 4');
  await el('close').click();
  blockEngine = true;
  await page.reload();
  await open.click();
  await el('image').evaluate(n=>n.decode());
  await el('next').click();
  await count('2 из 4');
  await swipe(105,265);
  await count('1 из 4');
  assert(await el('image').isVisible());
  assert.deepEqual(errors,[]);
  console.log('Lazy loading, cleanup, switch during turn, motion preferences, offline engine fallback OK');
}).catch(e=>{ console.error(e); process.exitCode = 1; });
