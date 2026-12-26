// Isolated local demo only. Never uses the deployed site, SMTP, AI or payment services.
const assert = require('node:assert/strict');
const { withDemo, requestMail } = require('./check-guest-flow.cjs');
const widths = [320,360,374,375,376,390,414,430,489,490,491,567,568,569,619,620,621,719,720,721,758,759,760,767,768,769,834,1023,1024,1025,1280,1440,1920,2560,3840];

async function layout(page, name, selector) {
  const panel = page.locator(selector);
  await panel.waitFor();
  for (const width of widths) {
    await page.setViewportSize({width, height:width < 400 ? 568 : 890});
    const result = await panel.evaluate(element => {
      const area = element.getBoundingClientRect();
      return area.left > -1 && area.right <= innerWidth+1 && element.scrollWidth <= element.clientWidth+1;
    });
    assert.ok(result, name + ' overflow at ' + width);
    if ([320,390,1280].includes(width)) {
      await page.screenshot({path:'.local-data/responsive-audit/privacy/after/'+name+'-'+width+'.png'});
    }
  }
  await page.setViewportSize({width:390,height:700});
}

withDemo(async (browser, origin, data) => {
  const context = await browser.newContext({viewport:{width:390,height:700}, reducedMotion:'reduce'});
  const outside = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    outside.push(new URL(route.request().url()).hostname);
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', reason => errors.push(reason.message));
  page.setDefaultTimeout(7500);
  const local = () => page.evaluate(async () => ({
    keys:Object.keys(localStorage).filter(name=>name.startsWith('dopustim.drafts.v2:')),
    databases:(await indexedDB.databases()).filter(info=>info.name.startsWith('dopustim.drafts.v2:')).length
  }));
  const empty = {keys:[],databases:0};
  const signin = async email => {
    const mail = await requestMail(page, data, email);
    await page.locator('#account-code').fill(mail.code);
    await page.locator('#account-code-form button[type=submit]').click();
    await page.locator('#account-accept-terms').waitFor();
    assert.equal(await page.locator('#account-autosave').isChecked(), false);
  };
  const completeBookPortrait = async () => {
    await page.locator('#book-field #book-source-files').waitFor({state:'attached'});
    assert.equal(await page.locator('#book-next').innerText(),'Пропустить');
    await page.locator('#book-next').click();
    await page.locator('#book-field textarea#book-answer').fill('Короткие кудри, белый шарф');
    assert.notEqual(await page.locator('#book-next').innerText(),'Пропустить');
    await page.locator('#book-next').click();
    await page.locator('#book-field input[name=recipient]').first().waitFor();
  };
  const draftSetting = page.locator('#customer-autosave');
  const change = async on => {
    await draftSetting.setChecked(on);
    await page.waitForFunction(value=>!document.querySelector('#customer-autosave').disabled &&
      window.giftDrafts.enabled() === value,on);
    await page.locator('.draft-settings [role="status"]').waitFor();
  };
  try {
    await page.goto(origin);
    await layout(page,'footer','.store-legal');
    await page.goto(origin+'/account');
    await layout(page,'account-login','.account-shell');
    await page.goto(origin+'/book');
    await layout(page,'form-login','#account-dialog');
    assert.deepEqual(await context.cookies(),[]);
    assert.deepEqual(await local(),empty);
    await signin('first@example.test');
    assert.deepEqual((await context.cookies()).map(c=>c.name),['newspaper_session']);
    await layout(page,'terms','#account-dialog');
    await require('./legal-test-helper.cjs').checkMaterials(page);
    await page.locator('#account-accept-terms').click();
    await completeBookPortrait();
    await page.locator('#book-field input[type=radio]').first().locator('..').click();
    await page.locator('#book-next').click();
    await page.locator('#book-field #book-answer').first().fill('Вымышленный тест');
    assert.deepEqual(await local(),empty);
    await page.goto(origin+'/account');
    await page.locator('.account-settings summary').click();
    await draftSetting.waitFor();
    assert.equal(await draftSetting.isChecked(),false);
    await layout(page,'dashboard','.dashboard');
    await change(true);
    await page.goto(origin+'/newspaper#/issue/hogwarts/create');
    await page.locator('#gift-field input[type=radio]').first().locator('..').click();
    await page.waitForFunction(()=>Object.keys(localStorage).some(name=>name.includes(':paper:')));
    assert.equal((await local()).databases,1);
    const first = await local();
    const paper = first.keys.find(name=>name.includes(':paper:'));
    assert.ok(paper && !paper.includes('@'));
    // Revoke while an old questionnaire is open. It must not recreate its IndexedDB.
    const account = await context.newPage();
    await account.goto(origin+'/account');
    await account.locator('.account-settings summary').click();
    await account.locator('#customer-autosave').waitFor();
    assert.equal(await account.locator('#customer-autosave').isChecked(),true);
    await account.locator('#customer-autosave').uncheck();
    await account.locator('.draft-settings [role="status"]').waitFor();
    await account.close();
    await page.locator('#gift-next').click();
    await page.waitForFunction(async()=>!(await indexedDB.databases()).some(db=>db.name.startsWith('dopustim.drafts.v2:')));
    assert.deepEqual(await local(),empty);
    await page.goto(origin+'/account');
    await page.locator('.account-settings summary').click();
    await change(true);
    await page.goto(origin+'/book');
    await completeBookPortrait();
    await page.locator('#book-field input[type=radio]').first().locator('..').click();
    await page.waitForFunction(()=>Object.keys(localStorage).some(name=>name.includes(':book:')));
    const firstBook = (await local()).keys.find(name=>name.includes(':book:'));
    await context.clearCookies();
    await page.goto(origin+'/book');
    await signin('second@example.test');
    await page.locator('#account-autosave').check();
    await require('./legal-test-helper.cjs').checkMaterials(page);
    await page.locator('#account-accept-terms').click();
    await completeBookPortrait();
    assert.equal(await page.locator('#book-field input[type=radio]:checked').count(),0);
    await page.locator('#book-field input[type=radio]').last().locator('..').click();
    await page.waitForFunction(()=>Object.keys(localStorage).filter(name=>name.includes(':book:')).length===2);
    await page.goto(origin+'/account');
    await page.locator('.account-settings summary').click();
    await draftSetting.waitFor();
    await page.getByRole('button',{name:'Выйти'}).click();
    await page.locator('#customer-email').waitFor();
    assert.deepEqual(await context.cookies(),[]);
    const remaining = await local();
    assert.equal(remaining.keys.length,2);
    assert.ok(remaining.keys.includes(firstBook));
    await page.evaluate(()=>{
      const key = Object.keys(localStorage).find(name=>name.endsWith(':consent'));
      const marker = JSON.parse(localStorage.getItem(key));
      localStorage.setItem(key,JSON.stringify({...marker, expires:1}));
    });
    await page.reload();
    await page.locator('#customer-email').waitFor();
    assert.deepEqual(await local(),empty);
    assert.deepEqual(outside,[]);
    assert.deepEqual(errors,[]);
    console.log('Privacy: '+widths.length*5+' viewport checks, no trackers, opt-out, opt-in, withdrawal, cross-tab, isolation, logout and expiry passed.');
  } finally { await context.close(); }
}).catch(error=>{console.error(error);process.exitCode=1;});
