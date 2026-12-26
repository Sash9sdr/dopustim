const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { chromium } = require('playwright');

const origin = new URL(process.argv[2] || '');
assert.match(origin.href, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/$/);
const stage = process.argv[3] || 'after';
assert.match(stage, /^(before|after)$/);
const widths = [320,360,374,375,376,390,414,430,567,568,569,619,620,621,719,720,721,767,768,769,834,1023,1024,1025,1280,1440,1920,2560,3840];
const previous = {
  '/oferta': /оферта/iu, '/privacy': /персональных данных/iu,
  '/consent': /согласия/iu, '/contacts': /контакты/iu,
};
const docs = stage === 'before' ? previous : {
  ...previous, '/terms': /сайт|соглашение/iu, '/cookies': /cookie/iu,
  '/account-consent': /согласие|автосохранение/iu,
};
const shots = '.local-data/responsive-audit/legal-dec16/' + stage;

(async () => {
  const session = await fetch(new URL('/api/session', origin));
  assert.equal((await session.json()).demo, true);
  await fs.mkdir(shots, {recursive:true});
  const browser = await chromium.launch(process.env.CHROMIUM ? {executablePath:process.env.CHROMIUM} : {});
  try {
    const context = await browser.newContext({locale:'ru-RU', reducedMotion:'reduce'});
    const external = [];
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin.origin) return route.continue();
      external.push(new URL(route.request().url()).hostname);
      return route.abort();
    });
    const page = await context.newPage();
    const seen = new Set();
    for (const [path, title] of Object.entries(docs)) {
      const response = await page.goto(new URL(path, origin).href, {waitUntil:'domcontentloaded'});
      assert.equal(response.status(), 200, path);
      assert.match(await page.locator('h1:visible').innerText(), title, path);
      assert.equal((await response.headersArray()).some(h => h.name.toLowerCase() === 'set-cookie'), false, path);
      const menu=page.locator('.legal-header details');
      const toggle=menu.locator('summary');
      if(await toggle.count()) {
        assert.equal(await menu.evaluate(d=>d.open),false);
        if(stage==='after') {
          await page.setViewportSize({width:390,height:844});
          await page.screenshot({path:shots+'/'+path.slice(1)+'-reading.png'});
        }
        await toggle.focus();
        await page.keyboard.press('Enter');
        assert.equal(await menu.evaluate(d=>d.open),true);
      }
      for (const width of widths) {
        await page.setViewportSize({width,height:width < 400 ? 568 : 900});
        const d = await page.evaluate(() => {
          const nav = document.querySelector('.legal-nav').getBoundingClientRect();
          return {width:document.documentElement.clientWidth, scroll:document.documentElement.scrollWidth,
            navWidth:nav.width, pageActive:document.querySelector('.legal-nav a[aria-current="page"]')?.getAttribute('href')};
        });
        assert.ok(d.scroll <= d.width + 1, path + ' overflow @ ' + width);
        assert.ok(d.navWidth > 0);
        if (stage === 'after' && (path === '/oferta' || path === '/privacy')) {
          const table = page.locator('.legal-table');
          assert.ok(await table.evaluate(el => el.scrollWidth <= el.clientWidth + 1), path + ' table @ ' + width);
          if (path === '/oferta') {
            const prices = table.locator('tbody td:nth-child(2)');
            assert.equal(await prices.count(), 2);
            const singleLine = await prices.evaluateAll(cells => cells.every(cell => {
              // The mobile column label may occupy its own line above the amount.
              const amount = document.createRange();
              amount.selectNodeContents(cell.lastChild);
              const lines = new Set([...amount.getClientRects()].map(r => Math.round(r.y)));
              return lines.size === 1 && cell.scrollWidth <= cell.clientWidth + 1;
            }));
            assert.ok(singleLine, 'Price must fit on one line @ ' + width);
          }
        }
        if (stage==='after' || path !== '/account-consent') assert.equal(d.pageActive, path);
        if ([320,390,1440].includes(width)) {
          await page.screenshot({path:shots + '/' + path.slice(1) + '-' + width + '.png'});
        }
        seen.add(path + ':' + width);
      }
    }
    await page.setViewportSize({width:320,height:568});
    await page.goto(new URL('/oferta',origin).href);
    await page.getByRole('link',{name:'Отказ и возврат',exact:true}).click();
    assert.equal(new URL(page.url()).hash,'#refunds');
    if(await page.locator('.legal-header summary').count())await page.locator('.legal-header summary').click();
    await page.locator('.legal-nav a[href="/privacy"]').click();
    await page.waitForURL(new URL('/privacy',origin).href);
    if (stage === 'after') {
      await page.locator('.legal-header summary').click();
      await page.locator('.legal-nav a[href="/cookies"]').click();
      await page.waitForURL(new URL('/cookies',origin).href);
      await page.getByRole('link',{name:'автосохранение',exact:true}).click();
      await page.waitForURL(new URL('/account-consent',origin).href);
      assert.match(await page.locator('main').innerText(), /30 суток/u);
    }
    assert.deepEqual(external, [], 'public documents must not connect to trackers or third-party hosts');
    console.log(`Verified ${seen.size} document/viewport combinations and mobile navigation (${stage})`);
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
