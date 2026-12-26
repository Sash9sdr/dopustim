// Run from the repository root with Playwright, Chromium and the project Python available.
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { mkdtemp, readdir, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const assert = require('node:assert/strict');

async function requestMail(page, data, email) {
  await page.locator('#account-email').fill(email);
  await page.locator('#account-email-form button[type=submit]').click();
  await page.locator('#account-code').waitFor();
  const letters = await readdir(join(data,'demo-mail'));
  let message;
  for (const file of letters) {
    const letter = JSON.parse(await readFile(join(data,'demo-mail',file),'utf8'));
    if (letter.email === email) message = letter;
  }
  assert.ok(message);
  return message;
}

async function openQuestionnaire(page, origin, book) {
  await page.goto(origin);
  await page.locator('.home-action').first().click();
  await page.locator(book ? 'a[href="/books"]:visible' : 'a.gift-option[href="/newspaper"]:visible').last().click();
  if (book) {
    await page.locator('[data-key="chamber-of-secrets"]').click();
    await page.locator('#shelf-plot').waitFor();
    assert.equal(await page.locator('#account-dialog').isVisible(),false);
  }
  else {
    await page.waitForURL(origin + '/newspaper');
    assert.equal(await page.evaluate(() => scrollY), 0, 'Open the newspaper intro before the style picker');
    await page.locator('#archive').evaluate(archive => archive.scrollIntoView({behavior:'instant'}));
    await page.locator('[data-catalog-index="2"]').click();
    await page.locator('.catalog-read').click();
    await page.locator('#sample-book').waitFor();
    assert.equal(await page.locator('#account-dialog').isVisible(),false);
    await page.locator('#issue-preview .close').click();
  }
  await page.locator(book ? '#open-questionnaire' : '.catalog-create').click();
}

async function revealBookTerms(review) {
  const panel = review.locator('#book-terms-detail');
  assert.equal(await panel.evaluate(el => el.open), false);
  assert.equal(await review.locator('#book-source-files').count(), 0);
  assert.equal(await review.locator('#book-save').isVisible(), true);
  assert.match((await review.innerText()).replace(/\s/g,''), /4980₽/);
  const links = panel.locator('a[href="/oferta#refunds"]');
  assert.equal(await links.isVisible(), false);
  await panel.locator('summary').click();
  assert.equal(await links.isVisible(), true);
}

const bookAppearance = 'Кудрявые волосы, зелёный шарф';
async function fillQuestionnaire(page, book, addPhoto, role = 'student') {
  const bookValues = {
    'book-age':'37', 'book-answer':'Александра', 'book-surname':'Котова', 'book-city':'Пермь', 'book-country':'Россия',
    'book-mother':'София', 'book-father':'Никита', 'book-sister':'Ирина', 'book-brother':'Лев',
  };
  const product = book ? 'book' : 'gift';
  const review = page.locator('#' + product + '-review');
  for (let step = 0; step < 25 && !await review.isVisible(); step++) {
    const field = page.locator('#' + product + '-field');
    await field.waitFor();
    const question = book && await field.getAttribute('data-question');
    const choice = question === 'role' ? field.locator('input[name=role][value="'+role+'"]') : field.locator('input[type=radio]').first();
    if (await choice.count()) await choice.locator('..').click();
    for (const input of await field.locator('input[type=text]:visible, textarea:visible').all()) {
      const value = book && await input.evaluate(el => el.tagName === 'INPUT') ? bookValues[await input.getAttribute('id')] : '';
      await input.fill(question === 'appearance' ? bookAppearance : value || 'Александра любит старые карты');
    }
    if (addPhoto && await field.locator('input[type=file]').count()) await addPhoto(field);
    await page.locator('#' + product + '-next').click();
    await page.waitForTimeout(160);
  }
  await review.waitFor();
}

async function scenario(browser, origin, data, book) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const product = book ? 'book' : 'gift';
  const email = product + '@example.test';
  try {
    await openQuestionnaire(page, origin, book);
    const review = page.locator('#' + product + '-review');
    const entry = page.url();
    await page.locator('#account-email').waitFor();
    assert.equal(await page.locator('#'+product+'-form').isVisible(),false);
    await page.reload();
    await page.locator('#account-email').waitFor();
    assert.equal(await page.locator('#'+product+'-form').isVisible(),false);
    const message = await requestMail(page, data, email);
    if (book) {
      await page.locator('#account-code').fill(message.code);
      await page.locator('#account-code-form button[type=submit]').click();
    } else {
      await page.goto(message.link);
      await page.locator('#account-confirm-link').click();
    }
    const choice = page.locator('#account-autosave');
    await choice.waitFor();
    assert.equal(await choice.isChecked(),false);
    await choice.check();
    await page.waitForFunction(()=>window.giftDrafts.enabled());
    await require('./legal-test-helper.cjs').checkMaterials(page);
    await page.locator('#account-accept-terms').click();
    await page.locator('#'+product+'-form').waitFor();
    assert.ok(page.url().includes(book ? 'chamber-of-secrets' : '/hogwarts/create'));
    await page.goto(entry);
    await page.locator('#'+product+'-form').waitFor();
    assert.equal(await page.locator('#account-dialog').isVisible(),false);
    await fillQuestionnaire(page, book);
    const reviewTerms = review.locator('.checkout-note');
    if (book) await revealBookTerms(review);
    const copy = await reviewTerms.innerText();
    assert.match(copy.replace(/\s/g,''),book ? /4980₽/ : /1290₽/);
    assert.ok(copy.includes('noreply@dopustim-story.ru') && copy.includes('оплату не принимаем'));
    assert.equal(await reviewTerms.locator('input[type=checkbox],a[href="/consent"]').count(),0);
    assert.ok(copy.includes('365 дней') && copy.includes('Один раунд правок') && copy.includes('7 дней'));
    assert.ok(copy.includes(book ? '5 календарных дней' : '24 часов'));
    for (const path of ['/oferta','/oferta#refunds','/privacy','/contacts'])
      assert.equal(await reviewTerms.locator('a[href="'+path+'"]').count(),1);
    if (book) {
      await review.locator('#book-terms-detail summary').press('Enter');
      assert.equal(await review.locator('#book-terms-detail').evaluate(el => el.open), false);
      const answers = await page.locator('#book-review-answers').innerText();
      assert.match(answers,/Александра/);
      assert.match(answers,/Котова/);
      assert.match(answers,/Пермь/);
      assert.ok(answers.includes(bookAppearance));
      assert.doesNotMatch(answers,/Возраст/);
      await context.clearCookies();
      await page.reload();
      await page.locator('#account-email').waitFor();
      assert.equal(await review.isVisible(),false);
      // Requests to the same mailbox have a 30-second cooldown in the demo too.
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,(message.sent+31)*1000-Date.now())));
      const renewed = await requestMail(page,data,email);
      await page.goto(renewed.link);
      await page.locator('#account-confirm-link').click();
      await require('./legal-test-helper.cjs').checkMaterials(page);
      await page.locator('#account-accept-terms').click();
      await review.waitFor();
      assert.equal(await page.locator('#book-review-answers').innerText(),answers);
      await page.locator('#book-save').click();
    }
    else {
      let dropped = false;
      await page.route('**/api/orders', async route => {
        if (dropped || route.request().method() !== 'POST') return route.continue();
        dropped = true;
        const response = await route.fetch();
        assert.ok(response.ok());
        await route.abort();
      });
      // Rendering the PDF can take longer than the UI timeout. Start the
      // feedback check only after the simulated connection loss.
      await Promise.all([
        page.waitForEvent('requestfailed',{predicate:req=>req.url()===origin+'/api/orders' && req.method()==='POST',timeout:90000}),
        page.locator('#gift-build').click(),
      ]);
      assert.ok(dropped);
      await page.getByText(/Сохранение не подтверждено/).waitFor();
      await page.reload();
      await page.locator('#gift-build').click();
    }
    await page.waitForURL(url => url.searchParams.has('order'), {timeout:90000});
    const order = new URL(page.url()).searchParams.get('order');
    await page.locator(book ? '#book-saved-title' : '#gift-result-title').waitFor();
    assert.match(await page.locator(book ? '#book-saved-hint' : '#gift-text-edit-note').innerText(),/Заказ не оформлен/);
    await page.reload();
    const result = page.locator(book ? '#book-saved-title' : '#gift-result-title');
    await result.waitFor();
    if (book) {
      assert.equal(await page.locator('#book-customer-pdf').isVisible(),false);
      assert.match(await page.locator('#book-order-status').innerText(),/Тестовая анкета/);
    } else {
      const pdf = await page.locator('#gift-download').evaluate(async a => (await (await fetch(a.href)).blob()).slice(0,5).text());
      assert.equal(pdf,'%PDF-');
      await page.locator('#gift-read').click();
      await page.locator('#gift-reader-title').waitFor();
    }
    if (!book) await page.locator('#gift-close').click();
    await page.locator(book ? '#book-saved-back' : '#gift-account-link').click();
    const rows = page.locator('.orders-list a');
    await rows.first().waitFor();
    assert.equal(await rows.count(),1);
    assert.ok((await rows.first().getAttribute('href')).includes(order));
    await page.setViewportSize({width:320,height:800});
    const allGifts = page.getByRole('link', {name:'Все подарки',exact:true});
    const giftsLabelFits = await allGifts.evaluate(link => {
      const area = link.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(link);
      const label = text.getBoundingClientRect();
      return area.height >= 44 && text.getClientRects().length === 1 &&
        label.left >= area.left && label.right <= area.right &&
        area.right <= innerWidth && document.documentElement.scrollWidth === innerWidth;
    });
    assert.ok(giftsLabelFits, 'The account link fits on a 320 px viewport');
    await page.setViewportSize({width:390,height:844});
    await rows.first().click();
    await result.waitFor();
    console.log(product+' passed: guest, login, save, reload, account and reopen');
  } finally { await context.close(); }
}

async function withDemo(run, {adminEmail = '', newspaperProviderFixture = false, creativeFixture = false} = {}) {
  const data = await mkdtemp(join(tmpdir(),'dopustim-guest-'));
  const host = adminEmail ? 'localhost' : '127.0.0.1';
  const server = spawn(process.env.PYTHON || '.venv/bin/python',newspaperProviderFixture || creativeFixture
    ? ['-Bu','ops/fixture-newspaper-provider.py',data,creativeFixture?'creative':'text'] : ['-Bu','-c',[
    'import runpy,sys,pathlib','sys.path.insert(0,"app")',
    'app=runpy.run_path("app/start-site.py")',
    'host=sys.argv[2]',
    'server=app["SiteServer"](0,pathlib.Path(sys.argv[1]),"http://"+host,True)',
    'server.host_header=host+":"+str(server.server_port)',
    'server.origin="http://"+server.host_header',
    'if server.admin_keys: server.admin_keys.origin=server.origin',
    'print(server.origin,flush=True)','server.serve_forever()'].join('\n'),data,host],
    {env:{...process.env,NEWSPAPER_ADMIN_EMAIL:adminEmail,NEWSPAPER_CLAMD_SOCKET:'',POLZA_API_KEY:''},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const origin = String(await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('Demo failed to start')})])).trim();
    browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE} : {channel:'chrome'});
    await run(browser,origin,data);
  } finally {
    await browser?.close();
    if (server.exitCode === null && server.signalCode === null) { const stopped = once(server,'exit'); server.kill(); await stopped; }
    await rm(data,{recursive:true,force:true});
  }
}
module.exports = { bookAppearance, withDemo, requestMail, openQuestionnaire, fillQuestionnaire, revealBookTerms };
if (require.main === module) withDemo(async (browser,origin,data)=>{
  await scenario(browser,origin,data,true);
  await scenario(browser,origin,data,false);
}).catch(error=>{console.error(error);process.exitCode=1});
