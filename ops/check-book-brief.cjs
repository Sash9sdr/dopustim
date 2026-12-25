'use strict';
const assert=require('node:assert/strict');
const {join}=require('node:path');
const fs=require('node:fs/promises');
const {createHash}=require('node:crypto');
const {withDemo,requestMail,openQuestionnaire}=require('./check-guest-flow.cjs');
const {acceptTermsIfNeeded}=require('./legal-test-helper.cjs');
const {enrollAdmin}=require('./check-mail-flow.cjs');
const adminEmail='owner@example.test';
const folder='.local-data/responsive-audit/book-brief';
const hostile='<img src=x onerror="window.injection=1">';
const widths=[320,360,375,390,414,430,479,480,481,599,600,601,679,680,681,719,720,721,768,834,959,960,961,1024,1280,1440,1920,2560,3840];
async function sweep(page,name) {
  for (const width of widths) {
    await page.setViewportSize({width,height:width===320?480:width<600?844:1024});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),name+' '+width);
    if([320,390,1440].includes(width)) await page.screenshot({path:join(folder,name+'-'+width+'.png')});
  }
  await page.setViewportSize({width:390,height:844});
}
async function submit(browser,origin,data,full) {
  const page=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});
  page.setDefaultTimeout(9000);
  await page.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  await openQuestionnaire(page,origin,true);
  const email=(full?'full':'minimal')+'@example.test';
  const mail=await requestMail(page,data,email);
  await page.goto(mail.link);
  await page.locator('#account-confirm-link').click();
  await acceptTermsIfNeeded(page,'#book-form',()=>page.locator('#account-autosave').check());
  const hero=full?'Север Лис':'Искра';
  const field=page.locator('#book-field');
  const next=page.locator('#book-next');
  const review=page.locator('#book-review');
  for(let n=0;n<22&&!await review.isVisible();n++) {
    await field.waitFor();
    const topic=await page.locator('#book-topic').innerText();
    if(topic==='Получатель') await field.locator('input[value=gift]').locator('..').click();
    else if(topic==='Имя героя') {
      await next.click();
      assert.match(await page.locator('#book-error').innerText(),/имя/);
      await field.locator('input').first().fill(hero);
      if(full) await field.locator('input').last().fill('28');
    } else if(topic==='Характер') {
      await field.locator('textarea').first().fill('Любит решать загадки');
    } else if(full) {
      if(await field.locator('input[type=radio]').count()) await field.locator('input').first().locator('..').click();
      else await field.locator('textarea,input').first().fill('Ответ '+topic);
    } else assert.match(await page.locator('#book-hint').innerText(),/Можно пропустить/);
    if(full) {
      for(const detail of await field.locator('textarea[name]').all()) {
        const name=await detail.getAttribute('name');
        await detail.fill(name==='parents'?hostile:name==='likes'?'Я'.repeat(600):'Ответ '+name);
      }
      if(topic==='Увлечения') {
        await page.locator('#book-back').click();
        await next.click();
        await page.reload();
        await field.locator('[name=likes]').waitFor();
        assert.equal((await field.locator('[name=likes]').inputValue()).length,600);
        await sweep(page,'interests');
      }
    }
    await next.click();
  }
  await review.waitFor();
  if (full) {
    await page.locator('button[aria-label="Изменить: Характер"]').click();
    await field.locator('textarea').first().fill('Смелый исследователь');
    await next.click();
    await review.waitFor();
    await sweep(page,'review');
  }
  assert.equal(await review.locator('dd img').count(),0);
  await page.locator('#book-save').click();
  await page.locator('#book-saved-title').waitFor();
  const id=new URL(page.url()).searchParams.get('order');
  assert.ok(id);
  const url=origin+'/api/book-briefs/'+id;
  const brief=await (await page.request.get(url)).json();
  assert.equal(brief.answers.hero,hero);
  assert.equal(brief.answers.volume,'chamber-of-secrets');
  assert.equal(brief.answers.parents,full?hostile:'');
  assert.equal(brief.answers.character,full?'Смелый исследователь':'Любит решать загадки');
  for(const key of ['appearance','hobbies','likes','dislikes','habits','motivation','fears','siblings','adventure'])
    assert.equal(Boolean(brief.answers[key]),full,key);
  return {page,email,id,url,hero};
}
withDemo(async (browser,origin,data)=>{
  await fs.mkdir(folder,{recursive:true});
  const first=await submit(browser,origin,data,true);
  const second=await submit(browser,origin,data,false);
  assert.notEqual(first.id,second.id);
  for (const [own,other] of [[first,second],[second,first]]) {
    assert.equal((await own.page.request.get(other.url)).status(),404);
    assert.equal((await own.page.request.post(origin+'/api/admin/books',{headers:{Origin:origin},data:{}})).status(),404);
  }
  const admin=await browser.newPage({reducedMotion:'reduce'});
  admin.setDefaultTimeout(9000);
  await admin.goto(origin+'/account');
  await admin.locator('#customer-email').fill(adminEmail);
  await admin.getByRole('button',{name:'Получить код',exact:true}).click();
  await admin.locator('#customer-code').waitFor();
  const hash=createHash('sha256').update(adminEmail).digest('hex');
  const {code}=JSON.parse(await fs.readFile(join(data,'demo-mail',hash+'.json'),'utf8'));
  await admin.locator('#customer-code').fill(code);
  await admin.getByRole('button',{name:'Войти',exact:true}).click();
  await admin.getByRole('heading',{name:'Мои подарки',exact:true}).waitFor();
  await enrollAdmin(admin,origin,data,'demo.sqlite3');
  for(const order of [first,second]) {
    await admin.locator(order===first?'#nav-books':'#back-customer').click();
    await admin.locator('#book-queue').waitFor();
    await admin.locator('#book-queue-list tr').filter({has:admin.locator('td[title="'+order.id+'"]')})
      .getByRole('button').click();
    await admin.locator('#book-id').filter({hasText:order.id}).waitFor();
    const answers=admin.locator('#answers');
    const text=await answers.innerText();
    assert.ok(text.includes(order.hero) && text.includes('Тайная комната'));
    assert.equal(text.includes(hostile),order===first);
    assert.equal(text.includes('Смелый исследователь'),order===first);
    if(order===second) assert.ok(text.includes('Пропущено'));
    assert.equal(await answers.locator('img').count(),0);
    if(order===first) await sweep(admin,'admin');
  }
  console.log('Two isolated orders, editing, long answers, optional fields, autosave, WebAuthn admin, escaped markup and '+widths.length+' widths OK');
},{adminEmail}).catch(e=>{console.error(e);process.exitCode=1;});
