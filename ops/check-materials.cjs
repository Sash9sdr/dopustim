'use strict';
const assert = require('node:assert/strict');
const {withDemo, requestMail} = require('./check-guest-flow.cjs');

withDemo(async (browser, origin, data) => {
  for (const book of [true, false]) {
    const context = await browser.newContext({viewport:{width:320,height:480}, reducedMotion:'reduce'});
    try {
      const submissions = [], errors = [];
      const page = await context.newPage();
      page.setDefaultTimeout(12000);
      page.on('pageerror', e => errors.push(e.message));
      let failOnce = true;
      await context.route('**/*', route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/api/legal' && request.method() === 'POST') {
          submissions.push(request.postDataJSON());
          if (failOnce) {
            failOnce = false;
            return route.fulfill({status:409, json:{error:'legal_version'}});
          }
        }
        return route.continue();
      });
      await page.goto(origin + (book ? '/book' : '/newspaper#/issue/hogwarts/create'));
      const mail = await requestMail(page, data, (book ? 'book' : 'paper')+'@example.test');
      await page.fill('#account-code', mail.code);
      await page.click('#account-code-form button[type=submit]');
      const accept = page.locator('#account-accept-terms');
      const agreement = page.locator('#account-agreement'), rights = page.locator('#account-materials');
      const first = page.locator(book ? '#book-form' : '#gift-form');
      await accept.waitFor();
      for (const box of [agreement, rights, page.locator('#account-autosave')]) assert.equal(await box.isChecked(), false);
      const helper = page.locator('#account-rights-help summary');
      await helper.focus();
      await page.keyboard.press('Enter');
      const [support] = await Promise.all([context.waitForEvent('page'),
        page.locator('#account-rights-help a').click()]);
      await support.waitForURL(origin+'/contacts#rights');
      assert.match(await support.locator('#rights').innerText(), /материалы/);
      await support.close();
      await helper.click();
      assert.equal(await rights.isChecked(), false);
      for (const path of ['/terms', '/consent#materials', '/account-consent']) {
        const link = page.locator('[data-account-panel=terms] a[href="'+path+'"]');
        const [tab] = await Promise.all([context.waitForEvent('page'), link.click()]);
        await tab.waitForURL(origin+path);
        const text = await tab.locator('main').innerText();
        if (path !== '/account-consent') {
          const label = await (path === '/terms' ? agreement : rights).locator('..').innerText();
          assert.ok(text.includes(label.trim()));
        }
        await tab.close();
      }
      assert.equal(await agreement.isChecked(), false);
      await accept.click();
      await page.locator('#account-choice-error').waitFor();
      assert.equal(await page.evaluate(()=>document.activeElement.id), 'account-agreement');
      await page.keyboard.press('Space');
      await accept.click();
      assert.equal(await page.evaluate(()=>document.activeElement.id), 'account-materials');
      await rights.check();
      await agreement.uncheck();
      await accept.click();
      assert.equal(await first.isVisible(), false);
      assert.equal(submissions.length, 0);
      await agreement.check();
      await accept.click();
      await page.locator('#account-status').getByText(/Документ изменился/).waitFor();
      assert.equal(await first.isVisible(), false);
      await page.reload();
      await accept.waitFor();
      assert.equal(await rights.isChecked(), false);
      await agreement.check();
      await rights.check();
      await accept.click();
      await first.waitFor();
      assert.equal(submissions.length, 2);
      assert.ok(submissions.every(x=>x.action==='materials' && x.confirmRights && x.acceptTerms));
      assert.equal(await page.evaluate(()=>localStorage.length), 0);
      assert.deepEqual(errors, []);
      console.log(book ? 'book' : 'paper', 'passed unselected choices, document text, keyboard, stale version and no storage');
    } finally { await context.close(); }
  }
}).catch(e=>{ console.error(e); process.exitCode = 1; });
