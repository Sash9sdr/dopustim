// Test the canonical public UI using an isolated database and loopback TLS/AUTH SMTP.
// No live website DNS, mail, payment, AI, secrets, or private browser profile.
'use strict';
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash, X509Certificate} = require('node:crypto');
const {once} = require('node:events');
const {mkdtemp, readdir, readFile, rm} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {createInterface} = require('node:readline');
const {chromium, expect} = require('playwright/test');
const {enrollAdmin, received} = require('./check-mail-flow.cjs');

const canonical = 'https://dopustim-story.ru';
const paperEmail = 'paper@example.test';
const bookEmail = 'reader@example.test';
const adminEmail = 'owner@example.test';
const flags = {demo:false, registration:true, requests:true};
const loginSubject = 'Вход в «Допустим,»';

async function api(page, path, body) {
  // The actual Chromium session, including its DNS override and session cookie.
  return page.evaluate(async ({path, body}) => {
    const response = await fetch(path, body === undefined ? {} : {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
    });
    return {status:response.status, data:await response.json(), cache:response.headers.get('Cache-Control')};
  }, {path, body});
}

const list = '/api/requests';
const adminList = '/api/admin/requests';
async function session(page, email) {
  assert.deepEqual(await api(page, '/api/session'), {status:200, data:{...flags, email}, cache:'no-store'});
  const cookies = await page.context().cookies();
  if (email) {
    assert.deepEqual(cookies.map(c => c.name), ['newspaper_session']);
    assert.ok(cookies[0].secure && cookies[0].httpOnly && cookies[0].sameSite === 'Lax');
  } else assert.deepEqual(cookies, []);
}

async function legalLinks(page) {
  for (const path of ['/privacy', '/cookies', '/terms']) {
    await expect(page.locator('.account-legal a[href="' + path + '"]')).toBeVisible();
  }
}

async function signIn(page, data, email, product) {
  const hint = product ? '/account?request=' + product : '/account';
  if (product) {
    await page.goto(canonical + '/#gifts');
    const card = page.locator('.gift-option', {has:page.locator('#' + product + '-action')});
    await expect(card).toHaveAttribute('href', hint);
    await expect(card.locator('.gift-price')).toBeVisible();
    await expect(card.locator('.gift-details')).toBeVisible();
    await expect(page.locator('#public-requests-note')).toContainText('бесплатно');
    const price = await card.locator('.gift-price').innerText();
    assert.match(price, /[1-9][\d\s]*₽/u);
    if (product === 'newspaper') {
      await expect(card).toContainText(/около 7\s+минут/);
      await expect(page.locator('#gifts')).not.toContainText(/24\s+час/);
    }
    for (const hash of ['terms', 'delivery', 'refunds']) {
      await expect(page.locator('.fulfillment a[href="/oferta#' + hash + '"]')).toBeVisible();
    }
    const catalog = await page.context().newPage();
    const book = product === 'book';
    await catalog.goto(canonical + (book ? '/books' : '/newspaper#archive'));
    await expect(catalog.locator(book ? '#shelf-request-note' : '#catalog-request-note')).toBeVisible();
    if (!book) {
      await expect(catalog.locator('#catalog-request-note')).toContainText(/около 7\s+минут/);
      await expect(catalog.locator('#storefront')).not.toContainText(/24\s+час/);
      await expect(catalog.locator('main .data-links a[href="/oferta#terms"]')).toBeVisible();
    }
    const amount = catalog.locator(book ? '#shelf-price' : '.catalog-price');
    await expect(amount).toBeVisible();
    await expect(amount).toHaveText(price);
    for (const url of ['/terms', '/contacts', '/oferta#delivery', '/oferta#refunds']) {
      await expect(catalog.locator('main .data-links a[href="' + url + '"]')).toBeVisible();
    }
    await catalog.close();
    await card.click();
    await page.waitForURL(canonical + hint);
  } else await page.goto(canonical + hint);
  await session(page, null);
  assert.equal((await api(page, list)).status, 401);
  assert.equal((await api(page, list, {product:'newspaper'})).status, 401);
  await legalLinks(page);
  await expect(page.locator('#account-intro')).toContainText('бесплатный кабинет');
  await page.locator('#customer-email').fill(email);
  await page.getByRole('button', {name:'Получить код', exact:true}).click();
  await page.locator('#customer-code').waitFor();
  await legalLinks(page);
  const letter = await received(data, email, loginSubject);
  assert.ok(Number.isFinite(Date.parse(letter.date)));
  assert.match(letter.id, /^<[^<>]+@dopustim-story\.ru>$/);
  const link = letter.text.split(/\s+/).find(word => word.startsWith(canonical + hint + '#/login/'));
  assert.ok(link, 'Sign-in email retains the canonical origin and chosen gift');
  if (product === 'book') {
    await page.goto(link);
    await legalLinks(page);
    await page.getByRole('button', {name:'Подтвердить вход', exact:true}).click();
  } else {
    const code = /Код для входа: ([0-9]{8})/.exec(letter.text);
    assert.ok(code);
    await page.locator('#customer-code').fill(code[1]);
    await page.getByRole('button', {name:'Войти', exact:true}).click();
  }
  await page.getByRole('heading', {name:'Мои заявки', exact:true}).waitFor();
  await session(page, email);
  await expect(page.locator('.orders-empty')).toHaveCount(0);
  const settings = page.locator('.account-settings summary');
  await settings.click();
  await expect(page.locator('a[href="/privacy#account-close"]')).toBeVisible();
  await expect(page.locator('.draft-settings a[href="/cookies"]')).toBeVisible();
  await settings.click();
  await expect(page.locator('a[href="/privacy#account-close"]')).toBeHidden();
  const choice = page.locator('.request-choice input:checked');
  await expect(page.locator('.request-choice')).toHaveCount(2);
  if (product) {
    await expect(choice).toHaveValue(product);
    const other = product === 'book' ? 'newspaper' : 'book';
    await page.locator('.request-choice input[value="' + other + '"]').check();
    await expect(choice).toHaveValue(other);
    await page.locator('.request-choice input[value="' + product + '"]').check();
    await expect(choice).toHaveValue(product);
  } else await expect(choice).toHaveCount(0);
}

async function apply(page, product) {
  const form = page.locator('.request-form');
  assert.equal(await form.locator('textarea,input:not([type=checkbox],[type=radio])').count(), 0);
  assert.equal(await page.getByRole('button', {name:/оплатить/i}).count(), 0);
  const terms = page.locator('#request-terms');
  const submit = page.locator('#request-submit');
  await terms.waitFor();
  assert.equal(await terms.isChecked(), false);
  await expect(submit).toBeDisabled();
  assert.deepEqual(await api(page, list, {product}), {
    status:403, data:{error:'terms_required'}, cache:'no-store'
  });
  assert.equal((await api(page, list, {product, note:'Вымышленная тестовая заметка'})).status, 400);
  const [submitted] = await Promise.all([
    page.waitForResponse(response => response.url() === canonical + list && response.request().method() === 'POST'),
    (async () => { await terms.check(); await submit.click(); })()
  ]);
  assert.equal(submitted.status(), 200);
  assert.deepEqual(submitted.request().postDataJSON(), {product});
  await expect(page.locator('#request-note')).toHaveText('Заявка принята. Оплаты нет.');
  await expect(submit).toHaveCount(0);
  await expect(page.locator('#customer-requests-list li')).toHaveCount(1);
  const current = await api(page, list);
  assert.equal(current.status, 200);
  assert.equal(current.cache, 'no-store');
  assert.deepEqual(Object.keys(current.data), ['requests']);
  assert.equal(current.data.requests.length, 1);
  const record = current.data.requests[0];
  assert.deepEqual(Object.keys(record).sort(), ['created','product']);
  assert.equal(record.product, product);
  assert.ok(Number.isInteger(record.created));
  assert.deepEqual(await api(page, list, {product}), current, 'Retry must not renew or duplicate the request');
  await page.reload();
  await expect(page.locator('#customer-requests-list li')).toHaveCount(1);
  await expect(page.locator('#request-terms')).toHaveCount(0);
  await page.locator('.another-request').click();
  await expect(page.locator('.request-choice')).toHaveCount(1);
  await expect(page.locator('.request-choice input:checked')).not.toHaveValue(product);
  await expect(submit).toBeEnabled();
  await page.getByRole('button', {name:'Назад', exact:true}).click();
  await expect(submit).toHaveCount(0);
  return record;
}

async function run() {
  const data = await mkdtemp(join(tmpdir(), 'dopustim-requests-'));
  const child = spawn(process.env.PYTHON || '.venv/bin/python',
    ['-Bu','ops/smtp-fixture.py',data,'--applications'], {stdio:['ignore','pipe','inherit']});
  const stopped = once(child, 'exit');
  let browser;
  try {
    const lines = createInterface({input:child.stdout});
    const [line] = await Promise.race([once(lines,'line'), stopped.then(() => { throw Error('Fixture stopped'); })]);
    lines.close();
    const {origin,port} = JSON.parse(line);
    assert.equal(origin, canonical);
    assert.ok(Number.isInteger(port) && port > 1024 && port < 65536);
    const cert = new X509Certificate(await readFile(join(data,'smtp-cert.pem')));
    const hash = createHash('sha256').update(cert.publicKey.export({type:'spki',format:'der'})).digest('base64');
    const launch = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE} : {channel:'chrome'};
    browser = await chromium.launch({...launch, args:[
      '--proxy-server=direct://',
      '--host-resolver-rules=MAP dopustim-story.ru 127.0.0.1:' + port + ', MAP * ~NOTFOUND',
      '--ignore-certificate-errors-spki-list=' + hash,
    ]});
    const outside = [];
    async function tab(width, height) {
      const context = await browser.newContext({viewport:{width,height}, reducedMotion:'reduce', serviceWorkers:'block'});
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === canonical) return route.continue();
        if (url.protocol === 'http:' || url.protocol === 'https:') outside.push(url.hostname);
        return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      return page;
    }
    const news = await tab(390, 844);
    const reader = await tab(320, 568);
    const admin = await tab(1280, 900);

    await signIn(news, data, paperEmail, 'newspaper');
    const paper = await apply(news, 'newspaper');
    await signIn(reader, data, bookEmail, 'book');
    assert.deepEqual((await api(reader,list)).data, {requests:[]});
    const book = await apply(reader, 'book');
    assert.deepEqual((await api(news,list)).data, {requests:[paper]});
    for (const endpoint of ['/api/orders','/api/book-briefs','/api/text-edit','/api/voice/transcribe',
      '/api/photo-generations/11111111111111111111111111111111']) {
      assert.deepEqual(await api(news, endpoint, {}), {status:403, data:{error:'intake_closed'}, cache:'no-store'});
    }
    assert.equal((await api(news,'/api/payment',{})).status, 404);
    assert.equal((await api(news,adminList,{page:0})).status, 404);
    assert.equal((await api(news,'/demo-mail')).status, 404);

    await signIn(admin, data, adminEmail);
    assert.equal((await api(admin, adminList, {page:0})).status, 404, 'Verified email alone is not an admin session');
    await enrollAdmin(admin, canonical, data);
    await admin.locator('#nav-requests').click();
    await expect(admin.locator('#request-queue-list')).toContainText(paperEmail);
    await expect(admin.locator('#request-queue-list')).toContainText(bookEmail);
    const adminPage = await api(admin, adminList, {page:0});
    assert.equal(adminPage.status, 200);
    assert.equal(adminPage.cache, 'no-store');
    assert.equal(adminPage.data.hasMore, false);
    assert.equal(adminPage.data.page, 0);
    assert.deepEqual(adminPage.data.requests.sort((a,b) => a.email.localeCompare(b.email)),
      [{email:paperEmail,...paper},{email:bookEmail,...book}]);

    // A second application needs its own explicit submission.
    await news.locator('.another-request').click();
    await expect(news.locator('.request-choice input:checked')).toHaveValue('book');
    await news.locator('#request-submit').click();
    await expect(news.locator('#customer-requests-list li')).toHaveCount(2);
    await expect(news.locator('.another-request, .request-form')).toHaveCount(0);
    news.once('dialog', dialog => dialog.accept());
    await news.getByRole('button', {name:/отменить заявку.*книга/i}).click();
    await expect(news.locator('#customer-requests-list li')).toHaveCount(1);
    assert.deepEqual((await api(news,list)).data, {requests:[paper]});

    news.once('dialog', dialog => dialog.dismiss());
    await news.getByRole('button', {name:/отменить заявку/i}).click();
    await expect(news.locator('#customer-requests-list li')).toHaveCount(1);
    news.once('dialog', dialog => dialog.accept());
    await news.getByRole('button', {name:/отменить заявку/i}).click();
    await expect(news.locator('#request-note')).toHaveText('Заявка отменена.');
    assert.deepEqual((await api(news,list)).data, {requests:[]});
    assert.deepEqual((await api(reader,list)).data, {requests:[book]});
    assert.deepEqual((await api(admin,adminList,{page:0})).data.requests, [{email:bookEmail,...book}]);
    assert.deepEqual(outside, []);
    assert.equal((await readdir(join(data,'smtp'))).filter(name=>name.endsWith('.eml')).length, 3,
      'Created or withdrawn applications must not send email');
    console.log('Canonical public browser journey: 3 logins via local TLS/AUTH SMTP (code and link), terms, newspaper and book requests, duplicate and ownership checks, WebAuthn admin list and cancel; payment/AI/full questionnaires closed');
  } finally {
    await browser?.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await stopped;
    await rm(data, {recursive:true,force:true});
  }
}

run().catch(error=>{console.error(error);process.exitCode=1;});
