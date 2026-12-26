'use strict';
const assert=require('node:assert/strict');
const {join}=require('node:path');
const fs=require('node:fs/promises');
const {createHash}=require('node:crypto');
const {withDemo,requestMail,openQuestionnaire}=require('./check-guest-flow.cjs');
const {acceptTermsIfNeeded}=require('./legal-test-helper.cjs');
const {enrollAdmin}=require('./check-mail-flow.cjs');
const adminEmail='owner@example.test';
const folder='.local-data/responsive-audit/book-brief/age-and-appearance';
const hostile='<img src=x onerror="window.injection=1">';
const appearance='Веснушки, синие очки и коса. '+hostile;
const studentAppearance='Тёмные волосы, длинное пальто';
function verifyPortrait(text,teacher) {
  assert.equal(text.includes(appearance),teacher);
  assert.equal(text.includes(studentAppearance),!teacher);
  if (teacher) {
    assert.match(text,/Возраст/i);
    assert.ok(text.includes('37'));
  } else assert.doesNotMatch(text,/возраст|731/i);
}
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
  const hero=full?'Север':'Искра', surname=full?'Лис':'';
  const field=page.locator('#book-field');
  const next=page.locator('#book-next');
  const review=page.locator('#book-review');
  const role=full?'teacher':'student', recipient=full?'gift':'self';
  const relatives=['mother','father','sister','brother'];
  const choice=value=>field.locator('input[type=radio][value="'+value+'"]').locator('..').click();
  const offset=full?2:1;
  const draft=()=>page.evaluate(()=>JSON.parse(localStorage.getItem(window.giftDrafts.prefix+'book:chamber-of-secrets')).answers);
  const edit=name=>review.getByRole('button',{name:'Изменить: '+name,exact:true}).click();
  const advance=async (number)=>{
    const total=full && number>=5?13:12;
    assert.equal(await page.locator('#book-step').innerText(),'Вопрос '+number+' из '+total);
    await next.click();
  };
  const age=field.locator('#book-age');
  const portrait=field.locator('textarea#book-answer');
  if (!full) {
    // A previous-version draft may have reached review without ever selecting photos.
    await page.evaluate(hero=>{
      const key=window.giftDrafts.prefix+'book:chamber-of-secrets';
      const answers={recipient:'self',hero,age:'28',magic:'Свет',character:'Смелость',hobbies:'Книги'};
      localStorage.setItem(key,JSON.stringify({answers,view:'review',step:'dedication',id:'legacy'}));
    },hero);
    await page.reload();
    await field.waitFor();
    assert.equal(await review.isVisible(),false);
    assert.equal(await page.locator('#book-photo-reminder').isVisible(),false);
  }
  assert.equal(await page.locator('#book-heading').innerText(),'Как выглядит герой?');
  const photo=full ? await require('./check-photo-layout.cjs').illustration(page,380,660,false) : null;
  const attach=async ()=>{
    await field.locator('#book-source-files').setInputFiles(photo);
    await field.locator('#book-source-list li').waitFor();
    assert.ok(!(await page.evaluate(()=>JSON.stringify(localStorage))).includes(photo.name));
  };
  assert.equal(await field.locator('#book-source-files').count(),1);
  if (full) await attach();
  await advance(1);
  assert.equal(await portrait.getAttribute('maxlength'),'600');
  assert.notEqual(await next.innerText(),'Пропустить');
  for (const invalid of ['', '   ']) {
    await portrait.fill(invalid);
    if (await next.isEnabled()) await next.click();
    assert.ok(await portrait.isVisible());
  }
  await portrait.fill(full?appearance:studentAppearance);
  await advance(2);
  if (!full) assert.ok(await field.locator('input[value=self]').isChecked());
  await choice(recipient);
  await advance(3);
  assert.equal(await field.locator('[inputmode=numeric]').count(),0);
  assert.doesNotMatch(await field.innerText(),/возраст/i);
  if (!full) assert.equal(await field.locator('#book-answer').inputValue(),hero);
  await field.locator('#book-surname').fill(surname);
  await field.locator('#book-answer').fill('Я');
  if(await next.isEnabled()) {
    await next.click();
    assert.match(await page.locator('#book-error').innerText(),/имя/i);
  }
  await field.locator('#book-answer').fill(hero);
  await advance(4);
  assert.equal(await field.locator('input[type=radio]').count(),2);
  await choice(role);
  await advance(5);
  if (full) {
    assert.equal(await age.getAttribute('inputmode'),'numeric');
    assert.equal(await age.inputValue(),'');
    for (const invalid of ['', '0']) {
      await age.fill(invalid);
      if (await next.isEnabled()) await next.click();
      assert.ok(await age.isVisible());
    }
    await age.fill('37');
    await advance(6);
  } else {
    assert.equal(await age.count(),0);
    assert.equal(Object.hasOwn(await draft(),'age'),false);
  }
  await field.locator('#book-city').fill('Пермь');
  await field.locator('#book-country').fill('Россия');
  await advance(5+offset);
  const texts=['Любит решать загадки', full?'Я'.repeat(900):'Акварель','Любознательность','Торопится'];
  for (const [i,text] of texts.entries()) {
    const input=field.locator('textarea').first();
    if (!full && i<2) assert.equal(await input.inputValue(),['Смелость','Книги'][i]);
    await input.fill(text);
    if(i===1 && full){
      await page.locator('#book-back').click();
      await advance(6+offset);
      assert.equal(await input.inputValue(),text);
      await sweep(page,'interests');
    }
    await advance(i+6+offset);
  }
  assert.equal(await next.isDisabled(),true);
  if (full) {
    await field.locator('#book-mother').fill(hostile);
    await field.locator('#book-father-skip').check();
    await field.locator('#book-sister').fill('Вега');
    assert.equal(await next.isDisabled(),true);
    await field.locator('#book-brother-skip').check();
    assert.equal(await next.isEnabled(),true);
    await field.locator('#book-brother-skip').uncheck();
    assert.equal(await next.isDisabled(),true);
    await field.locator('#book-brother').fill('Сириус');
    await sweep(page,'family');
  } else {
    await field.locator('#book-family-skip').check();
    for(const key of relatives) assert.equal(await field.locator('#book-'+key+'-skip').isChecked(),true);
  }
  await advance(10+offset);
  const house=full?'Когтевран':'Пусть выберет автор';
  await choice(house);
  await advance(11+offset);
  await review.waitFor();
  assert.equal(await review.locator('#book-source-files').count(),0);
  if (full) {
    const editPhoto=page.getByRole('button',{name:'Изменить: Фотографии',exact:true});
    await editPhoto.click();
    assert.equal(await field.locator('#book-source-list li').count(),1);
    await next.click();
    await review.waitFor();
    // A refresh retains answers, but never silently loses selected source material.
    await page.reload();
    await field.locator('#book-source-files').waitFor({state:'attached'});
    assert.equal(await page.locator('#book-step').innerText(),'Вопрос 1 из 13');
    assert.ok(await page.locator('#book-photo-reminder').isVisible());
    assert.equal(await field.locator('#book-source-list li').count(),0);
    assert.equal(await review.isVisible(),false);
    await attach();
    await next.click();
    await review.waitFor();
    await edit('Внешность');
    assert.equal(await portrait.inputValue(),appearance);
    await next.click();
    await edit('Возраст');
    assert.equal(await age.inputValue(),'37');
    await next.click();
    await edit('Характер');
    await field.locator('textarea').first().fill('Смелый исследователь');
    await next.click();
    await review.waitFor();
    await sweep(page,'review');
  } else {
    // Change the role twice from review. A hidden age must never survive autosave.
    await edit('Роль');
    await choice('teacher');
    await next.click();
    assert.equal(await age.inputValue(),'');
    await age.fill('731');
    await next.click();
    await review.waitFor();
    assert.match(await review.innerText(),/731/);
    assert.equal((await draft()).age,'731');
    await edit('Роль');
    await choice('student');
    assert.equal(Object.hasOwn(await draft(),'age'),false);
    await next.click();
    await review.waitFor();
    await page.reload();
    await review.waitFor();
    assert.equal(Object.hasOwn(await draft(),'age'),false);
  }
  verifyPortrait(await review.innerText(),full);
  assert.equal(await review.locator('dd img[src=x]').count(),0);
  assert.equal(await page.evaluate(()=>window.injection),undefined);
  const [submitted]=await Promise.all([
    page.waitForRequest(req=>req.url()===origin+'/api/book-briefs' && req.method()==='POST'),
    page.locator('#book-save').click(),
  ]);
  const sent=submitted.postDataJSON().answers;
  assert.equal(sent.appearance,full?appearance:studentAppearance);
  assert.equal(Object.hasOwn(sent,'age'),full);
  if (full) assert.equal(sent.age,'37');
  await page.locator('#book-saved-title').waitFor();
  const id=new URL(page.url()).searchParams.get('order');
  assert.ok(id);
  const url=origin+'/api/book-briefs/'+id;
  const brief=await (await page.request.get(url)).json();
  const expected={appearance:full?appearance:studentAppearance,recipient,hero,surname,role,volume:'chamber-of-secrets',city:'Пермь',country:'Россия',house,
    character:full?'Смелый исследователь':texts[0],hobbies:texts[1],strength:texts[2],weakness:texts[3],
    mother:full?hostile:'',father:'',sister:full?'Вега':'',brother:full?'Сириус':''};
  if(full) expected.age='37';
  for (const key of relatives) expected[key+'Skip']=expected[key]?'':'yes';
  assert.deepEqual(brief.answers,expected);
  assert.equal(brief.hero,full?'Север Лис':hero);
  await page.reload();
  await page.locator('#book-saved-title').waitFor();
  const rendered=await page.locator('#book-saved-answers').innerText();
  assert.ok(rendered.includes(house) && rendered.includes('Пермь'));
  assert.equal(rendered.includes(hostile),full);
  verifyPortrait(rendered,full);
  assert.equal(await page.evaluate(()=>window.injection),undefined);
  return {page,email,id,url,hero,photo};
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
    assert.ok(text.includes(order===first?'Преподаватель':'Ученик'));
    assert.ok(text.includes('Не указывать'));
    assert.ok(text.includes('Торопится') && text.includes('Любознательность'));
    verifyPortrait(text,order===first);
    assert.equal(await admin.evaluate(()=>window.injection),undefined);
    const [download]=await Promise.all([admin.waitForEvent('download'),admin.locator('#export-brief').click()]);
    const exported=await fs.readFile(await download.path(),'utf8');
    for (const value of [order.id,'Тайная комната',order.hero,order===first?'Преподаватель':'Ученик',
                         'Россия','Пермь','Не указывать','Торопится','Любознательность']) {
      assert.ok(exported.includes(value),value);
    }
    assert.equal(exported.includes(hostile),order===first);
    verifyPortrait(exported,order===first);
    if (order===first) {
      const [copy]=await Promise.all([admin.waitForEvent('download'),
        admin.getByRole('button',{name:'Скачать '+order.photo.name}).click()]);
      assert.deepEqual(await fs.readFile(await copy.path()),order.photo.buffer);
    } else assert.ok(text.includes('Пропущено'));
    assert.equal(await answers.locator('img').count(),0);
    if(order===first) await sweep(admin,'admin');
  }
  console.log('Two isolated orders, appearance, conditional age and role changes, draft cleanup, admin export, explicit family omissions, photo re-selection, original download, autosave, editing, WebAuthn admin, escaped markup and '+widths.length+' widths OK');
},{adminEmail}).catch(e=>{console.error(e);process.exitCode=1;});
