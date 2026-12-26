// Test the canonical public UI using an isolated database and loopback TLS/AUTH SMTP.
// No live website DNS, mail, payment, AI, secrets, or private browser profile.
'use strict';
const assert = require('node:assert/strict');
const {execFileSync, spawn} = require('node:child_process');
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
const flags = {demo:false, registration:true};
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
  const owner = email === adminEmail ? {adminEntry:'/account/workspace'} : {};
  assert.deepEqual(await api(page, '/api/session'), {status:200, data:{...flags, email, ...owner}, cache:'no-store'});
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
    await expect(card).toHaveAttribute('href', product === 'book' ? '/books' : '/newspaper');
    await expect(page.locator('a[href*="?request="]')).toHaveCount(0);
    await expect(page.locator('#gifts')).not.toContainText(/заявк/i);
    await expect(card.locator('.gift-price')).toBeVisible();
    await expect(card.locator('.gift-details')).toBeVisible();
    await expect(page.locator('#showcase-note')).toContainText('Продажи пока закрыты');
    const price = await card.locator('.gift-price').innerText();
    assert.match(price, /[1-9][\d\s]*₽/u);
    if (product === 'newspaper') {
      await expect(card).toContainText(/в течение 24\s+часов/);
      await expect(page.locator('#gifts')).not.toContainText(/около 7\s+минут/);
    }
    for (const hash of ['terms', 'delivery', 'refunds']) {
      await expect(page.locator('.fulfillment a[href="/oferta#' + hash + '"]')).toBeVisible();
    }
    const catalog = page;
    const book = product === 'book';
    await card.click();
    await catalog.waitForURL(canonical + (book ? '/books' : '/newspaper'));
    await expect(catalog.locator(book ? '#shelf-availability' : '#catalog-availability')).toBeVisible();
    if (!book) {
      await expect(catalog.locator('#catalog-availability')).toContainText(/в течение 24\s+часов/);
      await expect(catalog.locator('#storefront')).not.toContainText(/около 7\s+минут/);
      await expect(catalog.locator('main .data-links a[href="/oferta#terms"]')).toBeVisible();
    }
    const amount = catalog.locator(book ? '#shelf-price' : '.catalog-price');
    await expect(amount).toBeVisible();
    await expect(amount).toHaveText(price);
    for (const url of ['/terms', '/contacts', '/oferta#delivery', '/oferta#refunds']) {
      await expect(catalog.locator('main .data-links a[href="' + url + '"]')).toBeVisible();
    }
    if (book) {
      await expect(catalog.locator('#open-questionnaire')).toHaveAttribute('href', '#fragment');
      await catalog.locator('#open-questionnaire').click();
      await catalog.locator('#fragment[open]').waitFor();
      await catalog.goto(canonical + '/book?volume=philosophers-stone');
      await catalog.waitForURL(canonical + '/books?volume=philosophers-stone');
    } else {
      await expect(catalog.locator('.catalog-create')).toBeHidden();
      await catalog.locator('.catalog-read').click();
      await catalog.locator('#issue-preview').waitFor();
      await expect(catalog.locator('.gift-start:visible')).toHaveCount(0);
      await catalog.goto(canonical + '/newspaper#/issue/hogwarts/create');
      await catalog.waitForURL(canonical + '/newspaper#/issue/hogwarts');
      await expect(catalog.locator('#issue-preview')).toBeVisible();
      await expect(catalog.locator('#gift-workspace')).toBeHidden();
    }
  }
  // Old application links must behave like ordinary sign-in links.
  await page.goto(canonical + hint);
  await expect(page.locator('.account-request-purpose')).toHaveCount(0);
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
  const link = letter.text.split(/\s+/).find(word => word.startsWith(canonical + '/account#/login/'));
  assert.ok(link, 'Sign-in email points to the account without an application');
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
  await page.getByRole('heading', {name:'Мои подарки', exact:true}).waitFor();
  await session(page, email);
  await expect(page.locator('.orders-empty')).toBeVisible();
  const settings = page.locator('.account-settings summary');
  await settings.click();
  await expect(page.locator('a[href="/privacy#account-close"]')).toBeVisible();
  await expect(page.locator('.draft-settings a[href="/cookies"]')).toBeVisible();
  await settings.click();
  await expect(page.locator('a[href="/privacy#account-close"]')).toBeHidden();
  await expect(page.locator('.request-form, .request-choice, #request-submit')).toHaveCount(0);
  await expect(page.locator('.dashboard')).not.toContainText(/оставить заявку/i);
  for (const product of ['newspaper', 'book']) {
    assert.deepEqual(await api(page, list, {product}), {
      status:403, data:{error:'requests_closed'}, cache:'no-store'
    });
  }
  assert.deepEqual((await api(page, list)).data, {requests:[]});
}

function seedPrevious(data, email, product) {
  // Seed the isolated fixture directly. There is no longer an API for creating these.
  const created = Math.floor(Date.now()/1000);
  execFileSync(process.env.PYTHON || '.venv/bin/python', ['-c', [
    'import sqlite3, sys',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    db.execute("INSERT INTO product_requests VALUES (?,?,?)", sys.argv[2:])',
  ].join('\n'), join(data, 'site.sqlite3'), email, product, String(created)]);
  return {product, created};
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
    const paper = seedPrevious(data, paperEmail, 'newspaper');
    await signIn(reader, data, bookEmail, 'book');
    assert.deepEqual((await api(reader,list)).data, {requests:[]});
    const book = seedPrevious(data, bookEmail, 'book');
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

    await news.locator('.account-settings summary').click();
    const cancel = news.getByRole('button', {name:/отменить прежнюю заявку на газету/i});
    news.once('dialog', dialog => dialog.dismiss());
    await cancel.click();
    assert.deepEqual((await api(news,list)).data, {requests:[paper]});
    news.once('dialog', dialog => dialog.accept());
    await cancel.click();
    await expect(cancel).toHaveCount(0);
    await expect(news.locator('.account-settings [role=status]')).toHaveText('Заявка отменена.');
    assert.deepEqual((await api(news,list)).data, {requests:[]});
    assert.deepEqual((await api(reader,list)).data, {requests:[book]});
    assert.deepEqual((await api(admin,adminList,{page:0})).data.requests, [{email:bookEmail,...book}]);
    assert.deepEqual(outside, []);
    assert.equal((await readdir(join(data,'smtp'))).filter(name=>name.endsWith('.eml')).length, 3,
      'Browsing and withdrawing old applications must not send email');
    console.log('Canonical public browser journey: 3 logins via local TLS/AUTH SMTP (code and link), showcase, requests blocked, old links, WebAuthn admin list and legacy cancellation; payment/AI/full questionnaires closed');
  } finally {
    await browser?.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await stopped;
    await rm(data, {recursive:true,force:true});
  }
}

run().catch(error=>{console.error(error);process.exitCode=1;});
