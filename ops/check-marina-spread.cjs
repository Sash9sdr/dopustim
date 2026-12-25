// Read the same chapter in the homepage reader and on the volume shelf.
'use strict';
const assert = require('node:assert/strict');
const { withDemo } = require('./check-guest-flow.cjs');

const widths = [320,360,375,390,414,430,758,759,760,761,768,798,799,800,801,832,833,834,835,836,837,1024,1280,1366,1440,1920,2560,3840];
const heights = {320:480,758:390,759:390,760:390,834:1112,1024:768,1280:720,1366:768,1920:1080,2560:1440,3840:2160};

async function read(page, home) {
  const book = page.locator('.example-spread');
  await book.waitFor();
  await book.locator('img').evaluate(img => img.decode());
  assert.equal(await book.locator('h3').innerText(), 'Девочка, которая не знала о совах');
  assert.equal(await book.locator('.opening').count(), 3);
  assert.deepEqual(await book.locator('.folio').allTextContents(), ['6','7','8','9','10','11']);
  assert.equal(await book.locator('.letter p').count(), 9);
  assert.match(await book.locator('.prose p').last().innerText(), /кистью\.$/);
  for (const width of widths) {
    const height = heights[width] || (width < 758 ? 844 : 900);
    await page.setViewportSize({width,height});
    const issues = await book.evaluate(async (book, home) => {
      const area = book.parentElement;
      const issues = [];
      const rect = n => n.getBoundingClientRect();
      if (home) area.scrollTop = 0;
      else area.scrollIntoView({block:'start',behavior:'instant'});
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (!(await document.fonts.load('17px "Marina Serif"', 'Марина')).length) issues.push('Cyrillic font');
      for (const n of [document.documentElement,area,book,...book.querySelectorAll('p,h3,.leaf,.running-title')]) {
        if (n.scrollWidth > n.clientWidth + 1) issues.push('overflow ' + n.tagName + '.' + n.className);
      }
      let bottom = rect(book).top;
      for (const spread of book.querySelectorAll('.opening')) {
        const [a,b] = [...spread.querySelectorAll('.leaf')].map(rect);
        if (a.top < bottom - 1 || (innerWidth <= 768 ? b.top < a.bottom - 1 :
            innerWidth >= 840 && b.left < a.right - 1)) issues.push('page layout');
        bottom = b.bottom;
      }
      for (const leaf of book.querySelectorAll('.leaf')) {
        const prose = leaf.querySelector('.prose');
        if (parseFloat(getComputedStyle(prose).fontSize) < 16 || rect(prose).bottom > rect(leaf.querySelector('.folio')).top)
          issues.push('prose and folio');
      }
      if (home) {
        const [close,order] = ['#sample-close','#sample-order'].map(id => rect(document.querySelector(id)));
        for (const r of [close,order]) {
          if (r.left < 0 || r.right > innerWidth || r.top < 0 || r.bottom > innerHeight || r.height < 44)
            issues.push('unreachable control');
        }
        if (order.top < close.bottom && order.right > close.left) issues.push('overlap');
        if (innerWidth >= 1024 && rect(book.querySelector('.opening')).bottom > rect(area).bottom + 1)
          issues.push('first spread clipped');
        area.scrollTop = area.scrollHeight;
        if (rect(book).bottom > rect(area).bottom + 1) issues.push('inaccessible ending');
        area.scrollTop = 0;
      } else {
        const last = book.querySelector('.opening:last-child .leaf:last-child .folio');
        last.scrollIntoView({block:'end',behavior:'instant'});
        if (rect(last).bottom > innerHeight + 1) issues.push('inaccessible ending');
        area.scrollIntoView({block:'start',behavior:'instant'});
      }
      return issues;
    },home);
    assert.deepEqual(issues, [], (home?'home':'shelf')+' '+width+'x'+height);
    if (process.env.LINT_SPREAD && [390,1440].includes(width)) {
      const {lintState} = await import('../tools/ui-audit/lint-state.mjs');
      const findings = await lintState(page);
      console.log('Renderlint', home, width, findings.length, JSON.stringify(findings.filter(i=>/sample|spread|leaf|shelf-example|prose|chapter/.test(JSON.stringify(i)))));
    }
  }
  console.log(home?'Dialog':'Shelf', widths.length, 'sizes passed');
  return book.textContent();
}

withDemo(async (browser, origin) => {
  const errors = [];
  const page = await browser.newPage({locale:'ru-RU',hasTouch:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(7500);
  page.on('pageerror', e => errors.push(e.message));
  // Mirror the public read-only marker on the isolated demo.
  await page.route('**/*',async r => {
    if (new URL(r.request().url()).origin !== origin) return r.abort();
    if (r.request().resourceType() !== 'document') return r.continue();
    const response = await r.fetch();
    const body = (await response.text()).replace('<html lang="ru">','<html lang="ru" data-showcase>');
    return r.fulfill({response,body});
  });
  await page.goto(origin+'/#gifts');
  const open = page.locator('a.gift-preview[data-sample=book]');
  await open.click();
  const chapter = await read(page,true);
  await page.keyboard.press('Escape');
  assert(await open.evaluate(n=>n===document.activeElement));
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.locator('a.gift-preview[data-sample=newspaper]').tap();
  await page.locator('#sample-image').evaluate(n=>n.decode());
  assert(await page.locator('.example-spread').isHidden());
  await page.locator('#sample-next').tap();
  await page.locator('#sample-close').tap();
  await open.tap();
  await page.locator('#sample-book').evaluate(n=>n.scrollTop=n.scrollHeight);
  await page.locator('#sample-close').tap();
  await open.tap();
  assert.equal(await page.locator('#sample-book').evaluate(n=>n.scrollTop),0);
  await page.locator('#sample-order').tap();
  await page.waitForURL(origin+'/books');
  await page.locator('#open-questionnaire').tap();
  const summary = page.locator('#fragment summary');
  await page.locator('#fragment[open]').waitFor();
  await summary.tap();
  assert(await page.locator('.example-spread').isHidden());
  await summary.tap();
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await read(page,false),chapter);
  await page.setViewportSize({width:320,height:480});
  await page.goto(origin+'/');
  await page.goto(origin+'/books#fragment');
  await page.locator('#fragment[open] h3').waitFor();
  await page.evaluate(()=>document.fonts.ready);
  const title = await page.locator('#fragment h3').boundingBox();
  assert(title.y >= 0 && title.y + title.height <= 480, 'direct link should show chapter heading');
  assert.deepEqual(errors,[]);
  console.log('Book, newspaper, focus, touch, return, direct link passed');
}).catch(e=>{console.error(e);process.exitCode=1;});
