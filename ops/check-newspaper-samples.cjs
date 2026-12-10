// Run from the repository root. Uses the same isolated Chrome demo as the guest-flow check.
const assert = require('node:assert/strict');
const { withDemo } = require('./check-guest-flow.cjs');

const samples = [
  ['christmas', 'Рождественская', [/семьи Вороновых/i, /второго обжига/i, /звезда по ошибке/i, /книгу рецептов/i]],
  ['soviet-new-year', 'Советский Новый год', [/семьи Мироновых/i, /гирлянда снова в строю/i, /министерство долек/i, /голоса на кассете/i]],
  ['hogwarts', 'Рождество в Хогвартсе', [/тайну медного ключа/i, /с одной лишней дверью/i, /сундук под лестницей/i, /ключ на красной ленте/i]],
];

withDemo(async (browser, origin) => {
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    const context = await browser.newContext({
      viewport: {width, height}, isMobile: width === 390, hasTouch: width === 390,
    });
    await context.route('**/*', route => {
      const url = route.request().url();
      return url.startsWith(origin + '/') || url.startsWith('data:') ? route.continue() : route.abort();
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      await page.goto(origin + '/newspaper#archive');
      const tabs = page.locator('.catalog-tabs [role="radio"]');
      const scene = page.locator('.catalog-panel:not([hidden])');
      for (const index of [1, 0, 2, 1, 2, 0]) {
        const tab = tabs.filter({ hasText: samples[index][1] });
        if (width === 390) await tab.tap();
        else await tab.click();
        assert.equal(await scene.count(), 1, 'Only the selected theme can be visible');
        assert.equal(await scene.getAttribute('data-edition'), String(index));
        await page.waitForFunction(value =>
          document.querySelector('.catalog-tabs [data-catalog-index="' + value + '"]').getAttribute('aria-checked') === 'true',
          index);
      }
      await scene.locator('.catalog-cover[data-cover-ready]').waitFor();
      for (const [index, [slug, name, expectedText]] of samples.entries()) {
        await page.getByRole('radio', {name, exact: true}).click();
        await page.getByRole('button', {name: 'Полистать пример'}).click();
        await page.waitForURL('**/newspaper#/issue/' + slug);
        await page.getByText('Пример выпуска', {exact: true}).waitFor();
        await page.waitForFunction(() => detailState === 'open' && sampleBook?.element.dataset.state === 'ready' &&
          !sampleBook.turning);
        const printedPages = await page.evaluate(index => ISSUE_ART[index].pages.map(page => page.text), index);
        assert.equal(printedPages.length, expectedText.length, name);
        for (const [index, expected] of expectedText.entries()) {
          assert.match(printedPages[index].replace(/\s+/gu, ' '), expected, name);
        }
        assert.ok(printedPages.every(text => text.includes('ПРИМЕР ВЫПУСКА')), name);
        const counter = page.locator('#sample-number');
        const next = page.getByRole('button', {name: 'Следующая страница'});
        const viewed = new Set(await page.evaluate(() => sampleBook.visiblePages));
        let turns = 0;
        while (await next.isEnabled()) {
          const before = await counter.textContent();
          await next.click();
          await page.waitForFunction(old => !sampleBook.turning &&
            document.querySelector('#sample-number').textContent !== old, before);
          for (const index of await page.evaluate(() => sampleBook.visiblePages)) viewed.add(index);
          assert.ok(++turns < printedPages.length, name);
        }
        assert.deepEqual([...viewed], printedPages.map((_, index) => index), name);
        assert.equal(await counter.textContent(), 'Стр. ' + printedPages.length + ' из ' + printedPages.length);
        assert.equal(await page.locator('#account-dialog').isVisible(), false);
        await page.getByRole('button', {name: 'В каталог'}).click();
        await page.waitForURL('**/newspaper#archive');
        console.log(width + ' px: ' + slug + ', ' + printedPages.length + ' pages available to guests');
      }
    } finally {
      await context.close();
    }
  }
}).catch(error => { console.error(error); process.exitCode = 1; });
