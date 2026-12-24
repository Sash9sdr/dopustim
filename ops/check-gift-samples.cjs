// Run against the loopback storefront demo. All samples and forms are read-only here.
'use strict';
const {acceptTermsIfNeeded} = require('./legal-test-helper.cjs');
const assert = require('node:assert/strict');
const { withDemo, requestMail } = require('./check-guest-flow.cjs');

async function dimensions(page, kind) {
  const issues = await page.locator('.sample-view').evaluate(view => {
    const problems = [];
    if (view.scrollWidth > view.clientWidth + 1) problems.push('dialog overflow');
    for (const control of view.querySelectorAll('button, select, a')) {
      const r = control.getBoundingClientRect();
      if (!r.width) continue;
      if (r.left < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1 || r.top < -1 ||
          r.height < 44 || r.width < 44) problems.push(control.id);
    }
    const book = view.querySelector('#sample-book');
    if (!book.hidden && book.scrollWidth > book.clientWidth + 1) problems.push('book overflow');
    return problems;
  });
  assert.deepEqual(issues, [], kind + ' at ' + page.viewportSize().width);
}

async function run(browser, origin, data) {
  const errors = [];
  const page = await browser.newPage({reducedMotion:'reduce', hasTouch:true, locale:'ru-RU'});
  page.setDefaultTimeout(15000);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  page.on('pageerror', err => errors.push(err.message));
  const el = id => page.locator('#sample-' + id);
  const preview = kind => page.locator('.gift-preview[data-sample="' + kind + '"]');
  const currentPage = () => el('image').evaluate(async img => { await img.decode(); return img.src; });
  const home = async () => {
    await page.goto(origin + '/#gifts');
    await page.evaluate(() => document.fonts.ready);
  };
  await page.goto(origin);
  assert.deepEqual(await page.locator('.hero-actions a').allTextContents().then(labels => labels.map(s => s.trim())), ['Выбрать подарок']);
  assert.equal(await page.locator('.hero-actions a').getAttribute('href'), '#gifts');
  const link = page.locator('.top-links [data-sample]');
  await link.click();
  await page.locator('.sample-view[open][data-mode="newspaper"]').waitFor();
  assert.equal(page.url(), origin + '/', 'Open the sample without leaving the homepage');
  await page.keyboard.press('Escape');
  assert(await link.evaluate(a => document.activeElement === a));
  await home();
  const widths = [320,360,374,375,376,390,414,430,758,759,760,761,768,834,958,959,960,961,1024,1280,1440,1920,2560,3840];
  for (const kind of ['newspaper','book']) {
    await preview(kind).click();
    for (const width of widths) {
      await page.setViewportSize({width,height:width===320 ? 568 : width<=430 ? 844 : width===758 ? 390 : 900});
      await dimensions(page,kind);
    }
    await page.keyboard.press('Escape');
    assert(await preview(kind).evaluate(a => document.activeElement === a));
    console.log(kind, widths.length, 'widths, focus restored');
  }
  await page.setViewportSize({width:390,height:844});
  const seen = new Set();
  for (const style of ['christmas','soviet-new-year','hogwarts']) {
    await home();
    await preview('newspaper').click();
    await el('style').selectOption(style);
    assert(await el('prev').isDisabled());
    for (let i=1;i<=4;i++) {
      if (i>1) await el('next').click();
      seen.add(await currentPage());
      assert.equal(await el('count').innerText(),i+' из 4');
    }
    assert(await el('next').isDisabled());
    await page.keyboard.press('ArrowLeft');
    assert.equal(await el('count').innerText(),'3 из 4');
    await el('zoom').click();
    assert(await el('sheet').evaluate(e => e.scrollWidth > e.clientWidth));
    await el('zoom').click();
    await el('order').click();
    await page.waitForURL(origin + '/newspaper#/issue/' + style + '/create');
    if (style === 'christmas') {
      await page.locator('#account-email').waitFor();
      assert.equal(await page.locator('#gift-form').isVisible(), false);
      const letter = await requestMail(page, data, 'sample@example.test');
      await page.locator('#account-code').fill(letter.code);
      await page.locator('#account-code-form button[type=submit]').click();
    }
    await acceptTermsIfNeeded(page, '#gift-form');
    assert.equal(await page.locator('#gift-workspace').getAttribute('data-theme'), String(['christmas','soviet-new-year','hogwarts'].indexOf(style)));
    console.log(style, '4 pages, arrows, zoom, selected form');
  }
  assert.equal(seen.size,12);
  await home();
  await preview('newspaper').tap();
  const cdp = await page.context().newCDPSession(page);
  const touch = (type,x) => cdp.send('Input.dispatchTouchEvent',{type,touchPoints:x ? [{x,y:420}] : []});
  await touch('touchStart',280);
  for (let x=260;x>50;x-=20) await touch('touchMove',x);
  await touch('touchEnd');
  await page.waitForFunction(()=>document.querySelector('#sample-count').textContent==='2 из 4');
  await el('close').tap();
  await preview('book').tap();
  const excerpt = await page.locator('.example-spread').textContent();
  await el('order').tap();
  await page.waitForURL(origin + '/books');
  assert.equal(await page.locator('.example-spread').textContent(),excerpt);
  await page.locator('#open-questionnaire').waitFor();
  assert.deepEqual(errors,[]);
  console.log('Swipe, return, matching book excerpt and selection passed');
}

withDemo(run).catch(err => {console.error(err); process.exitCode = 1;});
