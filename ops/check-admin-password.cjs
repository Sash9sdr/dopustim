'use strict';
// A synthetic owner and two isolated sessions on the loopback demo. No live mail or credentials.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash, randomBytes} = require('node:crypto');
const {readFile} = require('node:fs/promises');
const {join} = require('node:path');
const {withDemo} = require('./check-guest-flow.cjs');
const {enrollAdmin} = require('./check-mail-flow.cjs');

const owner = 'owner@example.test';
const workspace = '/account/workspace';
const begin = '/api/admin/password/begin';
const finish = '/api/admin/password/finish';
const hash = text => createHash('sha256').update(text).digest('hex');
const random = () => randomBytes(16).toString('hex');
const wrongCode = code => (code.startsWith('0') ? '1' : '0') + code.slice(1);
let stage = 'starting demo';

function db(data, sql, parameters = []) {
  const script = [
    'import json,sqlite3,sys',
    'sql,parameters=json.load(sys.stdin)',
    'with sqlite3.connect(sys.argv[1]) as db:',
    '    print(json.dumps(db.execute(sql,parameters).fetchone()))'
  ].join('\n');
  return JSON.parse(execFileSync(process.env.PYTHON || '.venv/bin/python',
    ['-B','-c',script,join(data,'demo.sqlite3')],{input:JSON.stringify([sql,parameters])}));
}

async function mailbox(data, email) {
  const letter = JSON.parse(await readFile(join(data,'demo-mail',hash(email)+'.json'),'utf8'));
  assert.ok(/^\d{8}$/.test(letter.code));
  return letter.code;
}

async function signIn(page, origin, data, email) {
  await page.goto(origin+'/account');
  await page.locator('#customer-email').fill(email);
  await page.getByRole('button',{name:'Получить код',exact:true}).click();
  await page.locator('#customer-code').waitFor();
  await page.locator('#customer-code').fill(await mailbox(data,email));
  await page.getByRole('button',{name:'Войти',exact:true}).click();
  await page.getByRole('heading',{name:'Мои подарки',exact:true}).waitFor();
}

withDemo(async (browser, origin, data) => {
  assert.match(origin,/^http:\/\/localhost:\d+$/);
  const contexts = [];
  let unexpected = 0;
  async function tab() {
    const context = await browser.newContext({
      viewport:{width:390,height:844}, locale:'ru-RU', serviceWorkers:'block', reducedMotion:'reduce'
    });
    contexts.push(context);
    await context.route('**/*',route=>{
      if (new URL(route.request().url()).origin === origin) return route.continue();
      unexpected++;
      return route.abort();
    });
    const page = await context.newPage();
    page.on('pageerror',()=>unexpected++);
    page.setDefaultTimeout(15000);
    return page;
  }
  async function post(page,path,body,status,source=origin) {
    const r = await page.request.post(origin+path,{data:body,headers:{Origin:source},maxRedirects:0});
    assert.equal(r.status(),status,path);
    assert.equal(r.headers()['cache-control'],'no-store');
    return r.json();
  }
  const accessDenied = page => post(page,'/api/admin/statistics',{},404);
  const entry = page => page.getByRole('link',{name:'Управление заказами',exact:true});
  const setup = random();
  const password = 'Книга ' + random();
  const issue = seconds => db(data,'INSERT OR REPLACE INTO settings VALUES (?,?)',
    ['admin_password_setup',hash(setup)+':'+(Math.floor(Date.now()/1000)+seconds)]);
  const pending = () => Boolean(db(data,"SELECT 1 FROM settings WHERE name='admin_password_setup'"));
  // Separate, independent sign-in scenarios should not wait out the send cooldown.
  const nextWindow = () => db(data,"UPDATE sends SET sent=sent-3600 WHERE ip=''");
  try {
    const page = await tab(), reader = await tab(), second = await tab();
    const mode = value => page.locator('main[data-password="'+value+'"]').waitFor();
    const dashboard = () => page.getByRole('heading',{name:'Сводка по заказам',exact:true}).waitFor();
    async function submit(button, url, expected) {
      const [response] = await Promise.all([
        page.waitForResponse(origin+url),
        page.locator(button).click()
      ]);
      assert.equal(response.status(),expected,url);
      return response.json();
    }
    async function denied(user) {
      assert.equal((await user.request.get(origin+workspace)).status(),404);
      await post(user,begin,{password,setup},404);
      await post(user,finish,{},404);
      await accessDenied(user);
    }
    stage = 'anonymous and ordinary customers';
    await denied(reader);
    await signIn(reader,origin,data,'reader@example.test');
    assert.equal(await entry(reader).count(),0);
    await denied(reader);

    stage = 'owner account and original passkey';
    await signIn(page,origin,data,owner);
    await entry(page).click();
    await mode('off');
    await accessDenied(page);
    await page.goto(origin+'/account');
    await enrollAdmin(page,origin,data,'demo.sqlite3');
    await dashboard();
    await page.locator('#logout').click();
    await page.locator('#use-passkey').waitFor();
    await mode('off');
    await accessDenied(page);

    stage = 'setup authorization and password validation';
    issue(-1);
    await post(page,begin,{password,setup},403);
    issue(600);
    await post(page,begin,{password,setup:random()},403);
    for(const invalid of ['','x'.repeat(14),'x'.repeat(129)]) {
      await post(page,begin,{password:invalid,setup},400);
    }
    await post(page,begin,{password,setup},403,'https://other.example.test');
    await denied(reader);
    assert.ok(pending());

    stage = 'first password setup';
    await page.goto(origin+'/account');
    await entry(page).click();
    await mode('setup');
    await page.locator('#password-setup-code').fill(setup);
    await page.locator('#admin-password').fill(password);
    await page.locator('#password-repeat').fill(random());
    await page.locator('#password-next').click();
    await page.locator('#password-repeat[aria-invalid=true]').waitFor();
    await page.locator('#password-repeat').fill(password);
    const started = await submit('#password-next',begin,200);
    assert.deepEqual(Object.keys(started),['flow']);
    await page.locator('#password-code').waitFor();
    assert.ok(await page.evaluate(()=>['admin-password','password-repeat','password-setup-code']
      .every(id=>!document.getElementById(id).value)));
    const code = await mailbox(data,owner);
    assert.ok(pending());
    await accessDenied(page);

    stage = 'code binding and incorrect code';
    const other = randomBytes(32).toString('base64url');
    db(data,'INSERT INTO sessions VALUES (?,?,?)',[hash(other),owner,Math.floor(Date.now()/1000)+600]);
    await second.context().addCookies([{name:'newspaper_session',value:other,url:origin}]);
    assert.equal((await (await second.request.get(origin+'/api/session')).json()).adminEntry,workspace);
    const proof = {flow:started.flow,code};
    await post(second,finish,proof,400);
    await accessDenied(second);
    await page.locator('#password-code').fill(wrongCode(code));
    await submit('#password-verify',finish,400);
    await page.locator('#login-status:not(:empty)').waitFor();
    await accessDenied(page);
    assert.ok(pending());

    stage = 'confirm password and verify one-time setup';
    await page.locator('#password-code').fill(code);
    await page.locator('#password-verify').click();
    await dashboard();
    assert.ok(!pending());
    await page.locator('#logout').click();
    await mode('login');
    await post(page,finish,proof,400);
    await accessDenied(page);
    await denied(reader);

    stage = 'password login from account';
    nextWindow();
    await post(page,begin,{password:random()},403);
    await page.goto(origin+'/account');
    await entry(page).click();
    await mode('login');
    assert.ok(await page.locator('#password-setup-code').isHidden());
    await page.locator('#admin-password').fill(password);
    await submit('#password-next',begin,200);
    await page.locator('#password-code').waitFor();
    await accessDenied(page);
    await page.locator('#password-code').fill(await mailbox(data,owner));
    await page.locator('#password-verify').click();
    await dashboard();

    stage = 'passkey still works, account logout revokes admin session';
    await page.locator('#logout').click();
    await mode('login');
    await page.locator('#use-passkey').click();
    await dashboard();
    await post(page,'/api/logout',{},200);
    await denied(page);

    stage = 'expiry, mail cooldown and attempt limits';
    async function challenge() {
      nextWindow();
      const {flow} = await post(second,begin,{password},200);
      return {flow,code:await mailbox(data,owner)};
    }
    const expired = await challenge();
    db(data,'UPDATE admin_password_codes SET expires=0 WHERE email=?',[owner]);
    await post(second,finish,expired,400);
    const valid = await challenge();
    await post(second,begin,{password},429);
    for(let i=0;i<5;i++){
      await post(second,finish,{...valid,code:wrongCode(valid.code)},400);
    }
    await post(second,finish,valid,400);
    await accessDenied(second);
    nextWindow();
    for(let i=0;i<10;i++) await post(second,begin,{password:random()},403);
    await post(second,begin,{password},429);
    await accessDenied(second);
    assert.equal(unexpected,0);
    console.log('Owner password and email, one-time setup, session binding, passkey, sign-outs, access boundaries, expiry and rate limits OK');
  } finally {
    await Promise.all(contexts.map(context=>context.close()));
  }
},{adminEmail:owner}).catch(error=>{
  // Playwright traces may include form values. Never log the exception or request bodies.
  const line = /check-admin-password\.cjs:(\d+):/.exec(error.stack||'')?.[1];
  console.error('Password check failed at %s (line %s, %s)',stage,line || '?',error.name);
  process.exitCode = 1;
});
