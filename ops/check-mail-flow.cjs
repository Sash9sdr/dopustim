// Check the two storefront paths with real MIME messages captured by local TLS SMTP.
// --client: private allowlist; --registration: registration without intake.
// Both use the unmodified non-demo server and loopback TLS + SMTP AUTH, never a provider.
const {acceptTermsIfNeeded} = require('./legal-test-helper.cjs');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash, randomBytes, X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, readFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { chromium } = require('playwright');
const { openQuestionnaire, fillQuestionnaire } = require('./check-guest-flow.cjs');

const python = process.env.PYTHON || '.venv/bin/python';
const mode = process.argv[2] || '';
assert.ok(['', '--client', '--registration'].includes(mode));
const client = mode === '--client';
const paperEmail = 'paper@example.test';
const bookEmail = 'reader@example.test';
const adminEmail = 'owner@example.test';
const bookGift = 'https://gift.example.test/book';

async function mailbox(data, email) {
  const inbox = join(data, 'smtp');
  const paths = (await readdir(inbox)).filter(name => name.startsWith(email + '-') && name.endsWith('.eml'));
  const parsed = execFileSync(python, ['-B', '-c', [
    'from email import policy',
    'from email.parser import BytesParser',
    'from pathlib import Path',
    'import base64, json, sys',
    'letters = []',
    'for path in sys.argv[1:]:',
    '    message = BytesParser(policy=policy.default).parsebytes(Path(path).read_bytes())',
    '    letters.append({"from": message["From"].addresses[0].addr_spec,',
    '        "date": message.get("Date"), "id": message.get("Message-ID"),',
    '        "to": message["To"].addresses[0].addr_spec, "subject": str(message["Subject"]),',
    '        "text": message.get_body(preferencelist=("plain",)).get_content(),',
    '        "attachments": [{"mime": part.get_content_type(), "name": part.get_filename(),',
    '             "base64": base64.b64encode(part.get_payload(decode=True)).decode()}',
    '             for part in message.iter_attachments()]})',
    'print(json.dumps(letters))'
  ].join('\n'), ...paths.map(name => join(inbox, name))], {maxBuffer: 32 * 1024 * 1024});
  return JSON.parse(parsed);
}

async function received(data, email, subject) {
  const until = Date.now() + 10000;
  let letters;
  do {
    letters = (await mailbox(data, email)).filter(letter => letter.subject === subject);
    if (letters.length) break;
    await new Promise(resolve => setTimeout(resolve, 120));
  } while (Date.now() < until);
  assert.equal(letters.length, 1, email + ' · ' + subject);
  assert.equal(letters[0].from, 'orders@example.test');
  assert.equal(letters[0].to, email);
  assert.deepEqual(letters[0].attachments, []);
  if (mode) {
    assert.ok(Number.isFinite(Date.parse(letters[0].date)));
    assert.match(letters[0].id, /^<[^<>]+@localhost>$/);
  }
  return letters[0];
}

async function mailCode(data, email) {
  const letter = await received(data, email, 'Вход в «Допустим,»');
  const code = /Код для входа: ([0-9]{8})/.exec(letter.text);
  assert.ok(code, 'Expected an eight-digit sign-in code in the SMTP message');
  return code[1];
}

async function checkSession(page, origin, email) {
  const state = await (await page.request.get(origin + '/api/session')).json();
  assert.deepEqual(state, {email, demo:false, registration:true, ...(client ? {intake:true} : {}),
    ...(email === adminEmail ? {adminEntry:'/account/workspace'} : {})});
  const cookies = await page.context().cookies();
  assert.deepEqual(cookies.map(c => c.name), ['newspaper_session']);
  assert.ok(cookies[0].secure && cookies[0].httpOnly && cookies[0].sameSite === 'Lax');
}

async function customerOrder(page, origin, data, email, book) {
  await openQuestionnaire(page, origin, book);
  if (client) assert.deepEqual(await page.context().cookies(), []);
  await page.locator('#account-email').fill(email);
  await page.locator('#account-email-form button[type=submit]').click();
  await page.locator('#account-code').waitFor();
  if (client && !book) {
    const letter = await received(data, email, 'Вход в «Допустим,»');
    const link = letter.text.split(/\s+/).find(word => word.startsWith(origin + '/newspaper') && word.includes('#/login/'));
    assert.ok(link);
    await page.goto(link);
    await page.locator('#account-confirm-link').click();
  } else {
    await page.locator('#account-code').fill(await mailCode(data, email));
    await page.locator('#account-code-form button[type=submit]').click();
  }
  if (client) {
    await page.locator('#account-accept-terms').waitFor();
    assert.equal(await page.locator('#account-autosave').isChecked(),false);
    await checkSession(page, origin, email);
  }
  await acceptTermsIfNeeded(page, book ? '#book-form' : '#gift-form');
  await fillQuestionnaire(page, book);
  if (client) {
    assert.doesNotMatch(await page.locator('body').innerText(),/тестов|демо[- ]?режим|предпросмотр без заказа/i);
    assert.equal((await page.locator(book ? '#book-save' : '#gift-build').textContent()).trim(),
      book ? 'Отправить анкету' : 'Собрать газету');
    assert.equal(await page.getByRole('button', {name:/оплатить/i}).count(), 0);
  }
  const route = book ? '/api/book-briefs' : '/api/orders';
  const saved = page.waitForResponse(response =>
    response.url() === origin + route && response.request().method() === 'POST');
  await page.locator(book ? '#book-save' : '#gift-build').click();
  const response = await saved;
  assert.equal(response.status(), 200);
  const {id} = await response.json();
  await page.waitForURL(url => url.searchParams.get('order') === id);
  return {id, payload: response.request().postDataJSON()};
}

async function openAccount(page, origin, data, email) {
  await page.goto(origin + '/account');
  if (mode) {
    await page.getByText(client ? /Вход по приглашению/ : /При первом входе создадим бесплатный кабинет/).waitFor();
    assert.deepEqual(await page.context().cookies(), []);
  }
  await page.locator('#customer-email').fill(email);
  await page.getByRole('button', {name: 'Получить код', exact: true}).click();
  await page.locator('#customer-code').waitFor();
  await page.locator('#customer-code').fill(await mailCode(data, email));
  await page.getByRole('button', {name: 'Войти', exact: true}).click();
  await page.getByRole('heading', {name: 'Мои подарки', exact: true}).waitFor();
  if (mode) await checkSession(page, origin, email);
}

async function enrollAdmin(admin, origin, data, database = 'site.sqlite3') {
  const setup = randomBytes(16).toString('hex');
  const digest = createHash('sha256').update(setup).digest('hex');
  execFileSync(python, ['-B', '-c', [
    'import sqlite3, sys, time',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    db.execute("INSERT INTO settings VALUES (?, ?)",',
    '               ("admin_setup", sys.argv[2] + ":" + str(int(time.time()) + 600)))'
  ].join('\n'), join(data, database), digest]);

  const entry = admin.getByRole('link',{name:'Управление заказами',exact:true});
  await entry.waitFor();
  assert.equal(await entry.getAttribute('href'), '/account/workspace');
  await entry.click();
  await admin.waitForURL(origin + '/account/workspace');
  const cdp = await admin.context().newCDPSession(admin);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {options: {
    protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true
  }});
  await admin.locator('#setup-code').fill(setup);
  await admin.locator('#create-passkey').click();
  await admin.getByRole('heading', {name: 'Сводка по заказам'}).waitFor();
}

async function giveBook(admin, origin, data, order, pdf) {
  await openAccount(admin, origin, data, adminEmail);
  await enrollAdmin(admin, origin, data, client ? 'client.sqlite3' : 'site.sqlite3');
  await admin.locator('#nav-books').click();
  await admin.locator('#book-queue-list tr').filter({has: admin.locator('td[title="' + order + '"]')})
    .getByRole('button', {name: new RegExp(bookEmail)}).click();
  await admin.locator('#book-id').filter({hasText: order}).waitFor();

  const updates = response => response.url() === origin + '/api/admin/book/update';
  await admin.locator('#book-ready-file').setInputFiles({name: 'Готовая книга.pdf', mimeType: 'application/pdf', buffer: pdf});
  const [published] = await Promise.all([admin.waitForResponse(updates), admin.locator('#publish-book').click()]);
  const publication = await published.json();
  assert.equal(published.status(), 200, publication.error);
  assert.equal(publication.status, 'ready');
  assert.equal(publication.has_pdf, 1);
  assert.equal(publication.reader_pages, 1);
  const localLink = new URL(publication.gift_url);
  assert.equal(localLink.origin,origin);
  assert.equal(localLink.pathname,'/book-gift');
  assert.match(localLink.hash,/^#[a-zA-Z0-9_-]{43}$/);
  await admin.locator('#open-book-gift').waitFor();
  assert.equal(await admin.locator('#book-gift-url').isVisible(),false);
  assert.equal(await admin.locator('#open-book-gift').getAttribute('href'),publication.gift_url);
  assert.deepEqual((await mailbox(data, bookEmail)).map(mail => mail.subject), ['Вход в «Допустим,»']);
  await admin.locator('#send-book').click();
  await admin.getByText(/^Письмо отправлено /).waitFor();
}

async function downloadFromLetter(page, letter, url, button, pdf) {
  const link = letter.text.split(/\s+/).find(word => word === url);
  assert.ok(link, 'Expected the order link in the received message');
  assert.ok(!letter.text.includes(bookGift) && !letter.text.includes("/book-gift#"));
  assert.deepEqual(letter.text.match(/https?:\/\/[^\s]+/g), [url]);
  await page.goto(link);
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator(button).click()]);
  assert.match(file.suggestedFilename(), /\.pdf$/i);
  assert.deepEqual(await readFile(await file.path()), pdf);
}

async function verifyOwnerMail(admin, data) {
  // Exercise the non-demo mail transport and secure cookie in the loopback TLS fixture.
  const setup = randomBytes(16).toString('hex');
  const password = randomBytes(24).toString('base64url');
  execFileSync(python, ['-B','-c', [
    'import sqlite3,sys,time',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    db.execute("INSERT INTO settings VALUES (?,?)", ("admin_password_setup",sys.argv[2]+":"+str(int(time.time())+600)))'
  ].join('\n'),join(data,'client.sqlite3'),createHash('sha256').update(setup).digest('hex')]);
  await admin.locator('#logout').click();
  await admin.locator('#password-setup-code').fill(setup);
  await admin.locator('#admin-password').fill(password);
  await admin.locator('#password-repeat').fill(password);
  await admin.locator('#password-next').click();
  await admin.locator('#password-code').waitFor();
  const letter = await received(data,adminEmail,'Код для управления заказами «Допустим,»');
  const code = /управление заказами: ([0-9]{8})/.exec(letter.text)?.[1];
  assert.ok(code && letter.text.includes('5 минут') && !letter.text.includes('http'));
  assert.ok(!letter.text.includes(password) && !letter.text.includes(setup));
  await admin.locator('#password-code').fill(code);
  await admin.locator('#password-verify').click();
  await admin.locator('#nav-books').waitFor();
  const cookie = (await admin.context().cookies()).find(item=>item.name==='__Host-dopustim_admin');
  assert.ok(cookie?.httpOnly && cookie.secure && cookie.sameSite==='Strict');
  console.log('Owner password and separate one-time code over loopback TLS SMTP, secure session OK');
}

async function main() {
  const data = await mkdtemp(join(tmpdir(), 'dopustim-smtp-'));
  const app = spawn(python, ['-Bu', 'ops/smtp-fixture.py', data, mode], {stdio: ['ignore', 'pipe', 'inherit']});
  const stopped = once(app, 'exit');
  let browser;
  try {
    const lines = createInterface({input: app.stdout});
    const [message] = await Promise.race([once(lines, 'line'), stopped.then(() => { throw Error('SMTP fixture exited'); })]);
    lines.close();
    const {origin} = JSON.parse(message);
    if (mode) assert.match(origin, /^https:\/\/localhost:\d+$/);
    const launch = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? {executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE} : {channel: 'chrome'};
    if (mode) {
      const cert = new X509Certificate(await readFile(join(data, 'smtp-cert.pem')));
      const spki = cert.publicKey.export({type:'spki',format:'der'});
      launch.args = ['--ignore-certificate-errors-spki-list=' + createHash('sha256').update(spki).digest('base64')];
    }
    browser = await chromium.launch(launch);
    const external = [];
    async function page(viewport) {
      // Playwright's APIRequestContext also uses the temporary, self-signed HTTPS endpoint.
      const context = await browser.newContext({viewport, reducedMotion: 'reduce', ignoreHTTPSErrors: !!mode});
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        if (url.protocol === 'http:' || url.protocol === 'https:') external.push(url.hostname);
        return route.abort();
      });
      const tab = await context.newPage();
      tab.setDefaultTimeout(20000);
      return tab;
    }
    const paper = await page({width: 390, height: 844});
    if (mode === '--registration') {
      await openAccount(paper, origin, data, paperEmail);
      await paper.getByRole('link',{name:'Все подарки',exact:true}).waitFor();
      assert.doesNotMatch(await paper.locator('body').innerText(),/тестов|демо[- ]?режим/i);
      assert.equal((await paper.request.post(origin + '/api/orders', {
        headers: {Origin: origin}, data:{}
      })).status(),403);
      assert.deepEqual(external, []);
      console.log('Registration-only (local TLS + SMTP AUTH): code sign-in to dashboard, secure cookie, no intake');
      return;
    }
    const reader = await page({width: 390, height: 844});
    const admin = await page({width: 1200, height: 825});

    const paperOrder = await customerOrder(paper, origin, data, paperEmail, false);
    const paperUrl = origin + '/newspaper?order=' + paperOrder.id;
    const paperLetter = await received(data, paperEmail, 'Ваша подарочная газета готова');
    const paperPdf = Buffer.from(paperOrder.payload.pdf, 'base64');
    assert.equal(paperPdf.subarray(0, 5).toString(), '%PDF-');

    const duplicate = await paper.request.post(origin + '/api/orders', {
      headers: {Origin: origin}, data: paperOrder.payload
    });
    assert.equal(duplicate.status(), 200);
    assert.deepEqual(await duplicate.json(), {id: paperOrder.id});
    await received(data, paperEmail, 'Ваша подарочная газета готова');
    await downloadFromLetter(paper, paperLetter, paperUrl, '#gift-download', paperPdf);
    console.log('Newspaper: SMTP sign-in, automatic ready email, order link and no attachments and matching authenticated PDF');

    const bookOrder = await customerOrder(reader, origin, data, bookEmail, true);
    assert.equal(await reader.locator('#book-customer-pdf').isVisible(), false);
    const fixture = await admin.context().newPage();
    await fixture.setContent('<h1>Синтетическая подарочная книга</h1>');
    const bookPdf = await fixture.pdf({format: 'A4'});
    await fixture.close();
    await giveBook(admin, origin, data, bookOrder.id, bookPdf);
    if (client) await verifyOwnerMail(admin, data);
    const bookLetter = await received(data, bookEmail, 'Ваша подарочная книга готова');
    await downloadFromLetter(reader, bookLetter, origin + '/book?order=' + bookOrder.id, '#book-customer-pdf',
      bookPdf);
    assert.equal((await paper.request.get(origin + '/api/book-briefs/' + bookOrder.id + '/pdf')).status(), 404);
    assert.equal((await reader.request.get(origin + '/api/orders/' + paperOrder.id)).status(), 404);
    assert.deepEqual(external, []);
    console.log('Book: SMTP sign-in, manual admin publication/passwordless WebAuthn, ready email, order link and matching PDF');
  } finally {
    await browser?.close();
    if (app.exitCode === null && app.signalCode === null) app.kill();
    await stopped;
    await rm(data, {recursive: true, force: true});
  }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = {received, enrollAdmin};
