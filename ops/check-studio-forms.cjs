// Mobile composition, error recovery and editing in a disposable, offline .test browser.
'use strict';
const fs = require('node:fs/promises');
const {join} = require('node:path');
const assert = require('node:assert/strict');
const {withDemo,requestMail} = require('./check-guest-flow.cjs');
const {acceptTermsIfNeeded} = require('./legal-test-helper.cjs');

const name = process.argv[2] || 'after';
assert.match(name,/^[a-z0-9-]+$/);
const output = join('.local-data/responsive-audit/studio/forms',name);
const quick = !!process.env.STUDIO_QUICK;
const baseline = name.startsWith('before');
const audit = import('../tools/ui-audit/lint-state.mjs');
const checks = [], issues = [], warnings = [], failures = [];
const height = width => width===320 ? 480 : width<700 ? 844 : width<=834 ? 1024 : width<=1024 ? 768 : width<=1440 ? 900 : 1080;
const WAIT = 12000;
const calm = page => page.waitForFunction(()=>!document.querySelector('.gift-question-outgoing'));
const shot = async (p,key) => p.screenshot({path:join(output,key+'.png')});

async function inspect(p,product,state,focus) {
  const {WIDTHS,lintState} = await audit;
  const widths=quick?[320,390,768,1440]:[...new Set([...WIDTHS,319,321,358,478,479,481,519,520,521,541,599,601,679,682,639,640,641,719,721,767,769,899,900,901,959,961])].sort((a,b)=>a-b);
  const scope=p.locator('#'+product+'-workspace');
  await calm(p);
  const review=await p.locator('#'+product+'-review').isVisible();
  const cdp=await p.context().newCDPSession(p);
  let resized=false;
  try {
    for(const width of widths) {
      const h=height(width);
      const capture=[320,390,1440].includes(width);
      await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:h,mobile:false,deviceScaleFactor:1,dontSetVisibleSize:!capture});
      resized=true;
      if(capture) {
        if(focus) await p.locator(focus).first().evaluate(n=>n.scrollIntoView({block:'center',behavior:'instant'}));
        else await scope.evaluate(node=>{node.scrollTop=0; node.querySelectorAll('.gift-question-stage,.story-body').forEach(e=>e.scrollTop=0);});
        await p.waitForTimeout(70);
      }
      const result=await scope.evaluate((root,{product,review,capture,width})=>{
        const area=el=>el.getBoundingClientRect();
        const errors=[];
        const labels=[];
        const W=innerWidth;
        if(W!==width) errors.push('viewport mismatch');
        if(document.documentElement.scrollWidth>W+1 || root.scrollWidth>root.clientWidth+1) errors.push('screen overflow');
        const nodes=root.querySelectorAll('h1,h2,input,textarea,a,label,button,summary,dt,dd,legend,p,.gift-actions,.gift-answer-tools,.gift-question-stage');
        for(const el of nodes){
          const rect=area(el);
          if(rect.width<=1 || rect.height<=1 || el.closest('[hidden],[inert]') || getComputedStyle(el).visibility==='hidden')continue;
          if(rect.left< -2 || rect.right>W+2 || !el.matches('input,textarea') && el.scrollWidth>el.clientWidth+3 && el.clientWidth) errors.push('bounds '+(el.id || el.className || el.nodeName));
          if(el.matches('button,a,summary') && rect.height<43.8 && !el.closest('.checkout-note p')) labels.push(el.id||el.className);
        }
        if(!review && width<=767){
          const body=root.querySelector('.story-body');
          const actions=root.querySelector('#'+product+'-form .gift-actions');
          if(body && area(body).bottom > area(actions).top + 1)errors.push('navigation covers form');
          for(const button of actions.querySelectorAll('button:not([hidden])')){
            const r=area(button);
            if(r.bottom>innerHeight+1 || r.y<0 || !button.disabled && !button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) errors.push('unreachable '+button.id);
          }
        }
        return {errors:[...new Set(errors)],labels:[...new Set(labels)]};
      },{product,review,capture,width});
      checks.push({product,state,width,h});
      if(result.errors.length)issues.push({product,state,width,errors:result.errors});
      if(result.labels.length)warnings.push({product,state,width,labels:result.labels});
      if(capture){
        const png=Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true})).data,'base64');
        assert.equal(png.readUInt32BE(16),width);
        assert.equal(png.readUInt32BE(20),h);
        await fs.writeFile(join(output,product+'-'+state+'-'+width+'x'+h+'.png'),png);
        const flags=await lintState(p);
        if(flags.length)warnings.push({product,state,width,renderlint:flags});
      }
    }
  } finally {
    if(resized) await cdp.send('Emulation.clearDeviceMetricsOverride');
    await cdp.detach();
    await p.setViewportSize({width:390,height:844});
  }
  console.log(product,state,checks.length,'checks',issues.length,'layout errors');
}

async function start(browser,origin,data,product,small=false){
  const ctx=await browser.newContext({locale:'ru-RU',serviceWorkers:'block',reducedMotion:small?'no-preference':'reduce',
    viewport:small?{width:320,height:480}:{width:390,height:844},isMobile:small,hasTouch:small});
  const p=await ctx.newPage();
  p.setDefaultTimeout(WAIT);
  p.on('pageerror',e=>failures.push(e.message));
  await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin ? r.continue() : (failures.push('unexpected non-loopback request'),r.abort()));
  await p.goto(origin+(product==='book'?'/book?volume=chamber-of-secrets':'/newspaper#/issue/hogwarts/create'));
  const mail=await requestMail(p,data,product+(small?'-mobile':'')+'@example.test');
  await p.locator('#account-code').fill(mail.code);
  await p.locator('#account-code-form button[type=submit]').click();
  await acceptTermsIfNeeded(p,'#'+product+'-form',()=>p.locator('#account-autosave').check());
  await p.evaluate(()=>document.fonts.ready);
  await p.waitForTimeout(small?850:240);
  return p;
}

async function samplePhoto(p){
  const jpg=await p.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=820; canvas.height=620;
    const g=canvas.getContext('2d');
    g.fillStyle='#efe4d5'; g.fillRect(0,0,820,620);
    g.fillStyle='#793348'; g.beginPath(); g.arc(410,310,148,0,Math.PI*2); g.fill();
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  return {name:'обложка.jpg',mimeType:'image/jpeg',buffer:Buffer.from(jpg,'base64')};
}

async function flow(browser,origin,data,product){
  const p=await start(browser,origin,data,product);
  const book=product==='book';
  const get=key=>p.locator('#'+product+'-'+key);
  const field=get('field');
  const next=async()=>{await get('next').click();await calm(p)};
  const pick=async val=>field.locator('input[value="'+val+'"]').locator('..').click();
  const look=(key,focus)=>inspect(p,product,key,focus);
  const fill=async value=>field.locator('textarea,input[type=text]').first().fill(value);
  const portrait='Рыжие кудри, зелёные глаза и круглые очки в тонкой оправе.';
  let added=false;
  try{
    if(book && !baseline){
      await get('source-files').waitFor({state:'attached'});
      assert.match(await get('step').innerText(),/Вопрос 1 из /);
      await look('photos');
      await next(); // Photos are optional, including on the gift path.
      assert.equal(await get('step').innerText(),'Вопрос 2 из 12');
      assert.equal(await get('topic').innerText(),'Внешность');
      assert.equal(await get('answer').getAttribute('maxlength'),'600');
      assert.doesNotMatch(await get('next').innerText(),/Пропустить/);
      await look('appearance-empty');
      for(const value of ['','   ']){
        await get('answer').fill(value);
        if(await get('next').isEnabled()){
          await next();
          await get('error').waitFor();
        }
        assert.equal(await get('topic').innerText(),'Внешность');
      }
      await look('appearance-required','#book-error');
      await get('answer').fill('Ш'.repeat(601));
      assert.equal((await get('answer').inputValue()).length,600);
      await look('appearance-long');
      await get('answer').fill(portrait);
      await look('appearance');
      await next();
    }
    await look('start');
    await next();
    await get('error').waitFor();
    await look('required');
    await pick(book?'gift':'group');
    await look('picked');
    await next();
    if(book && !baseline){
      await get('surname').fill('Лесная');
      await get('answer').fill('Мирослава');
      assert.doesNotMatch(await get('question').innerText(),/возраст/i);
      await look('hero');
      await next();
      assert.equal(await field.locator('input[name=role]').count(),2);
      await pick('teacher');
      await look('role');
      await next();
      assert.equal(await get('step').innerText(),'Вопрос 6 из 13');
      const age=get('age');
      assert.equal(await get('topic').innerText(),'Возраст');
      assert.equal(await age.getAttribute('inputmode'),'numeric');
      await look('teacher-age-empty');
      await age.fill('0');
      if(await get('next').isEnabled()){
        await next();
        await get('error').waitFor();
      }
      assert.ok(await age.isVisible());
      await look('teacher-age-invalid','#book-error');
      await age.fill('37');
      await look('teacher-age');
      await next();
      assert.equal(await get('step').innerText(),'Вопрос 7 из 13');
      await get('city').fill('Киров');
      await get('country').fill('Россия');
      await look('location');
      await next();
      await fill('Собирает самые интересные истории в тетрадь.');
    } else if(book){
      await fill('Мирослава');
      await look('hero');
      await field.locator('input').last().fill('999');
      await next();
      assert.match(await get('error').innerText(),/возраст/);
      await look('age');
      await field.locator('input').last().fill('12');
      await next();
      await fill('Ко дню рождения');
      await next();
      await fill('Собирает самые интересные истории в тетрадь.');
    } else {
      await pick('custom');
      await field.locator('#gift-custom-occasion').fill('День нашей семьи');
      await look('occasion');
      await next();
      await fill('Семья Соколовых');
      const photo=await samplePhoto(p);
      await field.locator('input[type=file]').setInputFiles(photo);
      await field.locator('img').waitFor();
      await look('attached','.gift-question-photo img');
      await field.getByText('Убрать фото').click();
      await field.locator('img').waitFor({state:'detached'});
      await field.locator('input[type=file]').setInputFiles(photo);
      await field.locator('img').waitFor();
      await next();
      await fill('Валерия');
      const add=field.locator('.gift-people + button');
      for(const name of ['Саша','Саша','Арина']) {
        await add.click();
        await field.locator('.gift-people input').last().fill(name);
      }
      await field.locator('.gift-people button').last().click();
      await look('group');
      await next();
      await fill('Зимним вечером мы заблудились в лесу и увидели северное сияние.');
    }
    await look('story');
    await next();
    const previous=await get('topic').innerText();
    await get('back').click();
    await calm(p);
    assert.ok((await field.locator('textarea').first().inputValue()).length>10);
    await next();
    assert.equal(await get('topic').innerText(),previous);
    if(book && !baseline){
      await fill('Рисует карты вымышленных городов.');
      await look('hobbies');
    }else if(book){
      await field.locator('textarea[name=likes]').fill('Ш'.repeat(600));
      await look('extras','textarea[name=likes]');
    }else{
      const names=field.locator('.gift-summary input');
      assert.equal(await names.count(),3);
      await names.nth(1).fill('Изучает созвездия');
      await names.nth(2).fill('Играет на гитаре');
      await look('summary');
    }
    await p.reload();
    await get('form').waitFor();
    await p.waitForTimeout(220);
    assert.equal(await get('topic').innerText(),previous);
    if(book && !baseline){
      assert.equal(await field.locator('textarea').inputValue(),'Рисует карты вымышленных городов.');
      await next();
      await fill('Помогает запутавшимся путникам найти дорогу.');
      await look('strength');
      await next();
      await fill('Порой так увлекается рисунком, что забывает о времени.');
      await look('weakness');
      await next();
      assert.ok(await get('next').isDisabled());
      await look('family-empty');
      await get('family-skip').check();
      for(const key of ['mother','father','sister','brother']) assert.ok(await get(key+'-skip').isChecked());
      assert.ok(await get('next').isEnabled());
      await look('family-skip');
      await get('family-skip').uncheck();
      await get('mother').fill('Лада');
      await get('father-skip').check();
      await get('sister').fill('Мира');
      await get('brother').fill('  ');
      assert.ok(await get('next').isDisabled());
      await get('brother-skip').check();
      assert.ok(await get('next').isEnabled());
      await look('family','#book-brother-skip');
      await next();
      await pick('Пусть выберет автор');
      await look('house');
      await get('back').click();
      await calm(p);
      assert.equal(await get('mother').inputValue(),'Лада');
      assert.ok(await get('brother-skip').isChecked());
      await next();
      assert.ok(await field.locator('input:checked').count());
      await next();
    }
    for(let i=0;i<25&&!await get('review').isVisible();i++){
      const label=await get('next').innerText();
      if(await field.locator('input[type=radio]').count())await field.locator('label').first().click();
      else if(!label.includes('Пропустить') && !await field.locator('textarea,input[type=text]').first().inputValue()){
        await fill('С теплом от всей семьи');
      }
      await next();
    }
    await get('review').waitFor();
    await look('review');
    assert.doesNotMatch(await get('review').innerText(),/нейросет|Polza\.ai|генераци[яию]|мгновенн/iu);
    if(!baseline){
      for(const jump of await get('review').locator('[data-story-jump]').all()){
        await jump.press('Enter');
        const target = await jump.getAttribute('data-story-jump');
        assert.equal(await get('review').locator(target).evaluate(el=>el===document.activeElement && el.getBoundingClientRect().top<innerHeight),true,target);
      }
    }
    const editKey=book?'Имя героя':'Обложка';
    if(book && !baseline){
      const rows=get('review-answers');
      const summary=await rows.innerText();
      for(const answer of ['Мирослава','Лесная','Киров','Россия','Лада','Мира','Пусть выберет автор',portrait,'37'])assert.ok(summary.includes(answer),answer);
      assert.match(summary,/преподаватель/iu);
      assert.match(summary,/возраст/iu);
      const editRole=()=>rows.getByRole('button',{name:'Изменить: Роль',exact:true}).click();
      await editRole();
      await pick('student');
      await next();
      await get('review').waitFor();
      assert.doesNotMatch(await rows.innerText(),/возраст|37|преподаватель/iu);
      assert.ok((await rows.innerText()).includes(portrait));
      assert.ok(await p.evaluate(()=>{
        const key=window.giftDrafts.prefix+'book:chamber-of-secrets';
        const draft=JSON.parse(localStorage.getItem(key));
        return draft.answers.role==='student' && !Object.hasOwn(draft.answers,'age');
      }));
      await look('student-review');
      await editRole();
      await pick('teacher');
      await next();
      assert.equal(await get('age').inputValue(),'');
      await get('age').fill('42');
      await next();
      await get('review').waitFor();
      assert.match(await rows.innerText(),/42/);
      await rows.getByRole('button',{name:'Изменить: Внешность',exact:true}).click();
      await calm(p);
      assert.equal(await get('answer').inputValue(),portrait);
      await get('answer').fill('Круглые очки и коса.');
      await next();
      await get('review').waitFor();
      assert.match(await rows.innerText(),/Круглые очки и коса/);
      assert.ok(!(await rows.innerText()).includes(portrait));
      await look('teacher-review');
      assert.equal(await get('review').locator('input[type=file]').count(),0);
      await get('review-answers').getByRole('button',{name:'Изменить: '+editKey,exact:true}).click();
      await calm(p);
      await get('answer').fill('Марина');
    }else{
      await get('review-answers').getByRole('button',{name:'Изменить: '+editKey,exact:true}).click();
      await calm(p);
      await fill('Марина');
    }
    await next();
    await get('review').waitFor();
    assert.ok((await get('review-answers').innerText()).includes('Марина'));
    if(book){
      if(!baseline){
        await get('review-answers').getByRole('button',{name:/Изменить:.*фото/iu}).click();
        await calm(p);
      }
      const file=await samplePhoto(p);
      await get('source-files').setInputFiles([file,{...file,name:'Ж'.repeat(80)+'.jpg'}]);
      await look('files','#book-source-files');
      if(!baseline){
        await get('source-list').locator('button').last().click();
        assert.equal(await get('source-files').evaluate(el=>el.files.length),1);
        await get('source-files').setInputFiles({...file,name:'<img onerror=alert()>.jpg',buffer:Buffer.alloc(0)});
        await get('source-status').waitFor();
        assert.ok(await get('next').isDisabled());
        assert.equal(await get('source-list').locator('img[onerror]').count(),0);
        await get('source-list').locator('button').last().click();
        assert.equal(await get('source-status').textContent(),'');
        assert.equal(await get('source-files').evaluate(el=>el.files.length),1);
        await next();
        await get('review').waitFor();
        await get('review-back').click();
        await calm(p);
        await next();
        await get('review').waitFor();
        await get('review-answers').getByRole('button',{name:/Изменить:.*фото/iu}).click();
        await calm(p);
        assert.equal(await get('source-files').evaluate(el=>el.files.length),1);
        await next();
        await get('review').waitFor();
        assert.ok(!await p.evaluate(()=>Object.values(localStorage).some(value=>value.includes('обложка.jpg'))));
        await p.reload();
        await get('photo-reminder').waitFor();
        assert.equal(await get('source-files').evaluate(el=>el.files.length),0);
        await look('photo-reminder','#book-photo-reminder');
        await get('source-files').setInputFiles(file);
        await next();
        await get('review').waitFor();
        assert.match(await get('review-answers').innerText(),/Лада/);
        assert.match(await get('review-answers').innerText(),/Круглые очки и коса/);
        assert.match(await get('review-answers').innerText(),/42/);
        added=true;
      }
    }else{
      const summary=get('crossword-summary');
      const edit=()=>summary.getByRole('button',{name:'Изменить: Кроссворд'}).click();
      if(!baseline){
        assert.match(await summary.innerText(),/Пропущено/);
        await edit();
        await get('crossword-skip').waitFor();
        assert.equal(await get('crossword-skip').isChecked(),true);
        assert.equal(await get('step').innerText(),'Вопрос 15 из 15');
        await look('crossword-choice');
        await get('back').click();
        assert.equal(await get('topic').innerText(),'Подпись');
        await next();
      }
      await get('crossword-toggle').check();
      if(!baseline){
        await next();
        await get('crossword-status').filter({hasText:'Проверьте ответы'}).waitFor();
        assert.equal(await p.evaluate(()=>document.activeElement.id),'gift-crossword-status');
        await look('crossword-error','#gift-crossword-status');
      }
      for(const [i,answer] of ['Ёлка','Снег','Ангел'].entries()){
        await p.locator('.cw-clue').nth(i).fill('Вопрос '+(i+1));
        await p.locator('.cw-answer').nth(i).fill(answer);
      }
      await get('crossword-add').click();
      await p.locator('.cw-row button').last().click();
      await get('crossword-test').click();
      await get('crossword-status').filter({hasText:'Сетка готова'}).waitFor();
      await look('puzzle','#gift-crossword-rows');
      if(!baseline){
        await get('crossword-skip').check();
        await next();
        await summary.waitFor();
        assert.match(await summary.innerText(),/Пропущено/);
        await edit();
        await get('crossword-toggle').check();
        assert.equal(await p.locator('.cw-answer').first().inputValue(),'Ёлка');
        await next();
        await summary.waitFor();
        assert.match(await summary.innerText(),/Вопрос 3 — Ангел/);
        // Before the dedicated step, an unchecked review draft stopped on the signature.
        // Old drafts could also contain enabled but unplaceable word lists.
        await p.evaluate(()=>{
          const key=window.giftDrafts.prefix+'paper:hogwarts';
          const old=JSON.parse(localStorage.getItem(key));
          old.step--;
          old.pairs.forEach((pair,i)=>{pair.answer=['ёжик','дом','сыр'][i];});
          localStorage.setItem(key,JSON.stringify(old));
        });
        await p.reload();
        await summary.waitFor();
        assert.match(await summary.innerText(),/ёжик/);
        await get('build').click();
        await get('crossword-status').filter({hasText:'Все слова не поместились'}).waitFor();
        assert.equal(await p.evaluate(()=>document.activeElement.id),'gift-crossword-status');
        const clues=p.locator('.cw-clue'), answers=p.locator('.cw-answer');
        assert.equal(await clues.count(),3);
        await clues.first().press('Enter');
        assert.ok(await answers.first().evaluate(input=>document.activeElement===input));
        for(const [i,answer] of ['Ёлка','Снег','Ангел'].entries()) await answers.nth(i).fill(answer);
        await next();
        await summary.waitFor();
        assert.match(await summary.innerText(),/Вопрос 1 — Ёлка/);
        await look('crossword-summary','#gift-crossword-summary');
      }
    }
    await look('checkout','#'+product+'-order-price');
    if(book && !baseline){
      const disclosure=get('terms-detail');
      const toggle=disclosure.locator('summary');
      assert.equal(await disclosure.evaluate(el=>el.open),false);
      const offer=disclosure.locator('a[href="/oferta"]');
      assert.equal(await offer.isVisible(),false);
      await toggle.press('Enter');
      await offer.waitFor();
      await look('terms','#book-terms-detail');
      await toggle.click();
      assert.ok(!await offer.isVisible());
      assert.ok(await get('save').isEnabled());
    }
    if(added) console.log('book file removal verified');
  } finally {await p.context().close();}
}
async function physical(browser,origin,data,product){
  const p=await start(browser,origin,data,product,true);
  try{
    const id=key=>p.locator('#'+product+'-'+key);
    const modern=product==='book' && !baseline;
    if(modern){
      await id('source-files').waitFor({state:'attached'});
      await id('next').tap();
      await calm(p);
      assert.ok(await id('answer').isVisible());
      assert.doesNotMatch(await id('next').innerText(),/Пропустить/);
      await id('answer').fill('Смуглый, в очках.');
      await id('next').tap();
      await calm(p);
    }
    await id('field').locator('label').first().tap();
    await id('next').tap();
    await p.waitForTimeout(80);
    await id('back').tap();
    await calm(p);
    await p.waitForTimeout(350);
    assert.ok(await id('field').locator('input').first().isChecked());
    await id('next').tap();
    await calm(p);
    if(product==='gift'){
      await id('field').locator('label').first().tap();
      await id('next').tap();
      await calm(p);
    }
    const activeInput=modern?id('answer'):id('field').locator('input[type=text]').first();
    await activeInput.fill('Марина');
    await p.setViewportSize({width:320,height:337});
    await p.waitForTimeout(300);
    await shot(p,product+'-short-320x337');
    if(!baseline){
      assert.ok(await activeInput.evaluate(el=>{
        const r=el.getBoundingClientRect(), footer=el.closest('form').querySelector('.gift-actions');
        return r.top >= 0 && r.bottom <= footer.getBoundingClientRect().top + 1 && document.elementFromPoint(r.left + r.width/2,r.top + r.height/2) === el;
      }),'focused input above the mobile navigation');
    }
    const advance=async()=>{await id('next').tap();await calm(p)};
    await advance();
    await p.setViewportSize({width:390,height:844});
    await p.waitForTimeout(350);
    if(modern){
      await id('field').locator('[value=student]').locator('..').tap();
      await advance();
      assert.equal(await id('step').innerText(),'Вопрос 6 из 12');
      assert.equal(await id('age').count(),0);
      await id('city').fill('Пермь');
      await id('country').fill('Россия');
      await advance();
    }
    await id('field').locator('textarea').first().fill('Первые слова истории.');
    await shot(p,product+'-touch-390x844');
    if(modern){
      for(const value of ['Марки','Смелость','Забывчивость']){
        await advance();
        await id('field').locator('textarea').fill(value);
      }
      await advance();
      await p.setViewportSize({width:320,height:480});
      await p.waitForTimeout(300);
      const input=id('brother');
      await input.tap();
      await p.keyboard.insertText('Лев');
      assert.equal(await input.inputValue(),'Лев');
      assert.ok(await input.evaluate(el=>{
        const r=el.getBoundingClientRect();
        return el===document.activeElement && document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===el;
      }),'family field in the scrolling area remains tappable');
      await id('family-skip').tap();
      await advance();
      await id('field').locator('input[value="Гриффиндор"]').locator('..').tap();
      await advance();
      await id('review').waitFor();
      assert.doesNotMatch(await id('review-answers').innerText(),/возраст/iu);
      assert.match(await id('review-answers').innerText(),/Смуглый, в очках/);
      await id('terms-detail').locator('summary').tap();
      await id('terms-detail').locator('a[href="/oferta"]').waitFor();
    }
  } finally {await p.context().close();}
}
(async()=>{
  await fs.mkdir(output,{recursive:true});
  try {
    await withDemo(async(browser,origin,data)=>{
      assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
      for(const key of ['book','gift']) {
        await flow(browser,origin,data,key);
        await physical(browser,origin,data,key);
      }
    });
    assert.deepEqual(failures,[]);
    if(!baseline)assert.equal(issues.length,0);
  } finally {
    await fs.writeFile(join(output,'report.json'),JSON.stringify({checks,issues,warnings,failures},null,2));
    console.log(checks.length,'geometry checks,',issues.length,'layout errors,',warnings.length,'diagnostics');
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
