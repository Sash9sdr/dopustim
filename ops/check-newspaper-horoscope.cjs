// Exercise synthetic newspapers through questionnaire, account, PDF export and saved reader.
// HOROSCOPE_PROVIDER_FIXTURE=1 uses the real non-demo HTTP route with a local synthetic provider;
// it fails if the application silently substitutes fallback copy. No /api/text-edit interception.
'use strict';
const {acceptTermsIfNeeded} = require('./legal-test-helper.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { withDemo, requestMail } = require('./check-guest-flow.cjs');
const providerFixture = process.env.HOROSCOPE_PROVIDER_FIXTURE === '1';
const puzzles = process.env.CROSSWORD_TEST === '1';
const baseline = process.env.HOROSCOPE_BASELINE === '1';
const output = path.resolve('.local-data/responsive-audit/horoscope',puzzles?'launch-25':providerFixture?'provider-e2e':'integration-half-year');
const widths = providerFixture ? [320,390,1440] : [320,344,360,374,375,390,414,430,480,539,540,640,719,720,767,768,769,834,900,1023,1024,1100,1280,1440,1600,1920,2240,2560,3200,3840];
const names = ['Анна','Борис','Вера'];
const interests = ['любит читать книги, часто не берёт трубку с первого раза','собирает модели трамваев','рисует акварелью'];
const themes = process.argv.slice(2);
const chosen = themes.length ? themes : ['christmas','soviet-new-year','hogwarts'];
const height = width => width < 375 ? 668 : width < 768 ? 844 : width < 1280 ? 900 : width < 2560 ? 1024 : 1440;
const clean = value => value.replace(/\s+/gu,' ').trim();
const link = (origin,theme) => origin+'/newspaper#/issue/'+theme+'/create';

async function stepThrough(p) {
  const review = p.locator('#gift-review');
  for (let n=0; n<25 && !await review.isVisible(); n++) {
    const field=p.locator('#gift-field');
    await field.waitFor();
    await p.waitForFunction(()=>!document.querySelector('.gift-question-outgoing'));
    if (puzzles && await p.locator('#gift-crossword-toggle').isVisible()) return;
    const choice=field.locator('input[type=radio][value=group],input[type=radio][value=new-year]');
    if (await choice.count()) {
      await choice.locator('..').click();
    } else if (await field.locator('.gift-people').count()) {
      for (let i=0;i<names.length;i++) {
        if(i) await field.locator('.gift-people + button').click();
        await field.locator('.gift-people input').nth(i).fill(names[i]);
      }
    } else if (await field.locator('.gift-summary').count()) {
      if(n===5) for(let i=0;i<interests.length;i++) await field.locator('.gift-summary input').nth(i).fill(interests[i]);
    } else if (n===2) {
      await field.locator('input[type=text]').first().fill('Редакция добрых историй');
    } else if (n===4) {
      await field.locator('textarea').first().fill('Анна обычно не отвечает на телефон с первого раза. Мимо зашёл Егор, но он не участник выпуска.');
    } else if(n===14) {
      await field.locator('textarea').first().fill('Пусть будет больше поводов встретиться!');
    } else if(n===15) {
      await field.locator('input[type=text]').first().fill('Друзья');
    }
    await p.locator('#gift-next').click();
  }
  await review.waitFor();
}

async function scenario(browser,origin,data,theme) {
  const ctx=await browser.newContext({hasTouch:puzzles,viewport:{width:390,height:844},reducedMotion:'reduce',locale:'ru-RU',serviceWorkers:'block'});
  await ctx.route('**/*', r=>new URL(r.request().url()).origin===origin ? r.continue() : r.abort());
  if (baseline) await ctx.route('**/api/text-edit', async route=>{
    const response=await route.fetch(); const json=await response.json(); delete json.horoscope;
    await route.fulfill({response,json});
  });
  const p=await ctx.newPage(); p.setDefaultTimeout(25000);
  const errors=[]; p.on('pageerror',e=>errors.push(String(e)));
  const email=theme+'-horoscope@example.test';
  try {
    await p.goto(link(origin,theme),{waitUntil:'domcontentloaded'});
    await p.locator('#account-email').waitFor();
    const mail=await requestMail(p,data,email);
    await p.goto(mail.link);
    await p.locator('#account-confirm-link').click();
    await acceptTermsIfNeeded(p, '#gift-form', puzzles ? ()=>p.locator('#account-autosave').check() : undefined);
    await stepThrough(p);
    if(puzzles) {
      await p.locator('#gift-crossword-toggle').check();
      await p.locator('#gift-crossword-skip').check();
      assert.ok(await p.locator('#gift-crossword-edit').isHidden());
      await p.locator('#gift-crossword-toggle').check();
      await p.locator('#gift-crossword-add').click();
      await p.locator('.cw-row button').last().click();
      await p.locator('#gift-crossword-test').click();
      await p.getByText('Проверьте ответы.',{exact:false}).waitFor();
      const pairs=[['Зимнее дерево','Ёл-ка'],['Белый покров','с не г'],['Небесный вестник','Ангел'],
        ['Много деревьев','лес'],['Течёт между берегами','река'],['После зимы','весна'],
        ['Солёный водоём','море'],['Крепость рыцаря','замок'],['Светит в небе','звезда'],['Фильмы на экране','кино']];
      for(const [i,[q,a]] of pairs.entries()) {
        if(i>=3) await p.locator('#gift-crossword-add').click();
        await p.locator('.cw-clue').nth(i).fill(q);
        await p.locator('.cw-answer').nth(i).fill(a);
      }
      await p.locator('#gift-crossword-test').click();
      await p.getByText('Сетка готова.',{exact:false}).waitFor();
      await p.reload();
      await p.locator('#gift-crossword-edit').waitFor();
      assert.equal(await p.locator('.cw-answer').first().inputValue(),'Ёл-ка');
      assert.equal(await p.locator('.cw-clue').last().inputValue(),pairs.at(-1)[0]);
      await p.locator('#gift-next').click();
      await p.locator('#gift-review').waitFor();
      assert.ok((await p.locator('#gift-crossword-summary').innerText()).includes(pairs.at(-1)[0]));
      for(const width of widths) {
        await p.setViewportSize({width,height:height(width)});
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
        if([390,1440].includes(width)) await p.screenshot({path:path.join(output,theme+'-review-'+width+'.png'),fullPage:true});
      }
      await p.setViewportSize({width:390,height:844});
    }
    const edited=p.waitForResponse(r=>r.url()===origin+'/api/text-edit' && r.request().method()==='POST');
    await p.locator('#gift-build').click();
    const editResponse=await edited;
    assert.equal(editResponse.status(),200);
    const edition=await editResponse.json();
    if (providerFixture) assert.ok(!edition.demo); else assert.equal(edition.demo,true);
    const section=edition.horoscope;
    if (baseline && providerFixture) throw new Error('Choose baseline OR provider fixture, never both');
    if(baseline) assert.equal(section,undefined);
    else {
      assert.ok(section?.title);
      assert.deepEqual(section.entries.map(e=>e.name),names);
      assert.equal(new Set(section.entries.map(e=>e.text)).size,names.length);
      assert.ok(!section.entries.some(e=>e.text.includes('Егор')));
      if (providerFixture) {
        assert.match(edition.answers.memory,/глиняные колокольчики/);
        assert.deepEqual(section.entries.map(e=>e.id),['p1','p2','p3']);
        assert.match(section.entries[0].text,/повод для перезвона/);
        assert.match(section.entries[1].text,/Любопытная стрелка/);
        assert.match(section.entries[2].text,/краски оживят/);
      } else assert.match(section.entries[0].text,/вест/);
      assert.ok(!section.entries.some(e=>/трубку|первого раза|в этом выпуске|завтра|ближайший вечер/iu.test(e.text)));
    }
    await p.waitForURL(u=>u.searchParams.has('order'),{timeout:100000});
    const order=new URL(p.url()).searchParams.get('order');
    const savedResponse=await ctx.request.get(origin+'/api/orders/'+encodeURIComponent(order));
    assert.equal(savedResponse.status(),200);
    const saved=await savedResponse.json();
    if(puzzles) {
      assert.equal(saved.crossword.length,10);
      const crossword=saved.pages.find(pg=>pg.alt==='Кроссворд');
      assert.ok(crossword);
      for(const pair of saved.crossword) {
        assert.ok(clean(crossword.text).includes(pair.clue));
        assert.ok(!crossword.text.includes(pair.answer));
      }
    }
    const end=saved.pages.at(-1);
    if (providerFixture) {
      const body=clean(saved.pages.slice(0,-1).map(pg=>pg.text).join(' '));
      assert.match(body,/глиняные колокольчики/);
      assert.match(body,/старые компасы/);
      assert.ok(!body.includes('Егор пришёл позже'),'pre-edit anecdote was printed');
    }
    if(!baseline) {
      assert.ok(clean(end.text).includes(section.title), end.text);
      assert.match(end.text,/НА БЛИЖАЙШИЕ ПОЛГОДА/iu);
    }
    for(const entry of section?.entries??[]) {
      assert.ok(clean(end.text).includes(entry.name),end.text);
      assert.ok(clean(end.text).includes(clean(entry.text)),end.text);
    }
    if(!baseline) assert.ok(!end.text.includes('Егор'));
    const pdf=Buffer.from(saved.pdf,'base64');
    assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
    const pdfPath=path.join(output,theme+(baseline?'-before':'')+'.pdf');
    await fs.writeFile(pdfPath,pdf);
    const pdfData=JSON.parse(execFileSync(process.env.PYTHON,['-B','-c',
      'from pypdf import PdfReader; import json,sys; p=PdfReader(sys.argv[1]).pages; print(json.dumps({"count":len(p), "last":p[-1].extract_text()}))',
      pdfPath],{encoding:'utf8'}));
    assert.equal(pdfData.count,saved.pages.length);
    const printable=clean(pdfData.last);
    for(const entry of section?.entries??[]) {
      assert.ok(printable.includes(entry.name),printable);
      if (providerFixture) assert.ok(printable.includes(clean(entry.text)),printable);
    }
    await p.reload({waitUntil:'domcontentloaded'});
    await p.locator("#gift-read").waitFor();
    const letter=await p.locator('#gift-print-letter').inputValue();
    assert.ok(letter.includes('А4') && letter.includes(String(saved.pages.length)));
    const guide=await p.locator('#gift-guide-download').evaluate(async a=>(await fetch(a.href)).text());
    assert.ok(guide.includes(letter));
    await p.locator('#gift-read').click();
    if(puzzles) {
      assert.match(section.entries[0].text,/книгу/);
      assert.match(section.entries[1].text,/трамва/);
      assert.match(section.entries[2].text,/акварель/);
      await p.locator('#gift-crossword-play').click();
      const box=p.locator('#gift-crossword-dialog');
      await box.waitFor();
      await p.locator('#gift-crossword-zoom').click();
      await p.locator('#gift-crossword-zoom').click();
      const junction=box.locator('.cw-square input[aria-label*="→"][aria-label*="↓"]').first();
      await junction.tap();
      const direction=await p.locator('#gift-crossword-current').innerText();
      await p.locator('#gift-crossword-direction').click();
      assert.notEqual(await p.locator('#gift-crossword-current').innerText(),direction);
      await p.keyboard.press('ArrowRight');
      await p.locator('#gift-crossword-list button').first().click();
      await p.keyboard.insertText('ё');
      assert.equal(await box.locator('input').evaluateAll(inputs=>inputs.map(e=>e.value).join('')),'Е');
      await p.keyboard.press('Backspace');
      await p.locator('#gift-crossword-check').click();
      await p.locator('#gift-crossword-solve').click();
      await p.locator('#gift-crossword-yes').click();
      await p.locator('#gift-crossword-check').click();
      assert.equal(await p.locator('#gift-crossword-note').textContent(),'Все слова разгаданы!');
      await p.locator('#gift-crossword-clear').click();
      await p.locator('#gift-crossword-close').click();
      await p.locator('#gift-crossword-play').click();
      assert.ok(await box.locator('input').evaluateAll(inputs=>inputs.every(e=>!e.value)));
      for(const width of [320,360,375,390,414,430,768,834,1024,1280,1440,1920,2560,3840]) {
        await p.setViewportSize({width,height:width===320?480:height(width)});
        assert.ok(await box.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
        assert.ok(await box.locator('.cw-scroll').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
        if([320,390,1440].includes(width)){
          await box.evaluate(el=>el.scrollTop=0);
          await p.screenshot({path:path.join(output,theme+'-play-'+width+'.png')});
        }
      }
      await p.setViewportSize({width:390,height:844});
      const game=id=>p.locator('#gift-crossword-'+id);
      await game('list').locator('button').first().click();
      const first=await game('current').textContent();
      const pageBefore=await p.locator('#gift-page-number').innerText();
      await p.keyboard.press('Tab');
      assert.notEqual(await game('current').textContent(),first);
      await p.keyboard.press('Shift+Tab');
      assert.equal(await game('current').textContent(),first);
      await p.keyboard.press('Enter');
      assert.notEqual(await game('current').textContent(),first);
      await game('prev').click();
      await p.keyboard.insertText('ъ');
      await game('check').click();
      assert.equal(await box.locator('.wrong').count(),1);
      await game('clear').click();
      await game('no').click();
      await p.keyboard.press('Escape');
      await box.waitFor({state:'hidden'});
      assert.equal(await p.locator('#gift-page-number').innerText(),pageBefore);
      assert.equal(await p.evaluate(()=>document.activeElement.id),'gift-crossword-play');
      await game('play').click();
      assert.equal(await box.locator('input').evaluateAll(inputs=>inputs.map(e=>e.value).join('')),'Ъ');
      await game('clear').click();
      await game('yes').click();
      const sorted=[...saved.crossword].sort((a,b)=>a.y-b.y||a.x-b.x||a.down-b.down);
      await p.emulateMedia({reducedMotion:'no-preference'});
      for(const [i,row] of sorted.entries()) {
        await game('list').locator('button').nth(i).click();
        await game('current').click();
        const key=row.y*16+row.x;
        const cells=new Set(saved.crossword.flatMap(w=>Array.from(w.answer,(_,n)=>w.y*16+w.x+n*(w.down?16:1))));
        const index=[...cells].sort((a,b)=>a-b).indexOf(key);
        const initial=box.locator('input').nth(index);
        await initial.focus();
        await initial.selectText();
        await p.keyboard.insertText(row.answer);
      }
      assert.equal(await game('note').textContent(),'Все слова разгаданы!');
      assert.ok(await box.evaluate(e=>e.hasAttribute('data-won')));
      await p.waitForTimeout(1150);
      await p.screenshot({path:path.join(output,theme+'-won-390.png')});
      await game('clear').click();
      await game('yes').click();
      await game('close').click();
      await box.waitFor({state:'hidden'});
      await p.emulateMedia({reducedMotion:'reduce'});
      await game('play').click();
      assert.equal(await box.locator('input').evaluateAll(els=>els.every(e=>!e.value)),true);
      assert.equal(await box.evaluate(el=>el.getAnimations({subtree:true}).length),0);
      await game('close').click();
    }
    let enteredFromPage=false;
    const next=p.locator('#gift-next-page');
    for(let i=0; i<saved.pages.length && await next.isEnabled(); i++) {
      const marker=await p.locator('#gift-page-number').innerText();
      await next.click();
      await p.waitForFunction(old=>document.querySelector('#gift-page-number').textContent!==old,marker);
      if(puzzles && await p.locator('#gift-crossword-here').isVisible()) {
        await p.waitForTimeout(750);
        await p.screenshot({path:path.join(output,theme+'-entry.png')});
        const before=await p.locator('#gift-page-number').textContent();
        await p.locator('#gift-crossword-here').click();
        await p.locator('#gift-crossword-close').click();
        assert.equal(await p.locator('#gift-page-number').textContent(),before);
        enteredFromPage=true;
      }
    }
    if(puzzles) assert.ok(enteredFromPage);
    assert.ok(await next.isDisabled());
    assert.match(await p.locator('#gift-page-number').innerText(),new RegExp(String(saved.pages.length)));
    if (!baseline) await p.waitForFunction(title => document.querySelector('#gift-page').textContent.includes(title),section.title);
    const shotDir=path.join(output,theme);
    await p.waitForTimeout(1800);
    await fs.mkdir(shotDir,{recursive:true});
    const cdp=await p.context().newCDPSession(p);
    for(const width of baseline?[320,390,768,1440]:widths) {
      await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:height(width),screenWidth:width,screenHeight:height(width),mobile:false,deviceScaleFactor:1});
      await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const result=await p.evaluate(()=>{
        const img=[...document.querySelectorAll('#gift-page img, #gift-page canvas')].find(e=>e.getBoundingClientRect().width>10);
        const geom=el=>el.getBoundingClientRect();
        const controls=['#gift-previous-page','#gift-page-number','#gift-next-page'].map(s=>geom(document.querySelector(s)));
        return {width:innerWidth, scroll:document.documentElement.scrollWidth,
          image:img? {left:geom(img).left,right:geom(img).right,alt:img.alt}:null,
          overlap:controls.some((r,i)=>i>0&&r.left<controls[i-1].right-1)};
      });
      assert.equal(result.width,width);
      assert.ok(result.scroll<=width+1,JSON.stringify(result));
      assert.ok(result.image && result.image.left>=-1 && result.image.right<=width+1,JSON.stringify(result));
      assert.ok(!result.overlap,JSON.stringify(result));
      if([320,390,768,1440].includes(width)) {
        await p.locator('#gift-page').scrollIntoViewIfNeeded();
        await p.waitForTimeout(400);
        const png=Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true})).data,'base64');
        assert.equal(png.readUInt32BE(16),width);
        await fs.writeFile(path.join(shotDir,'reader-'+(baseline?'before':'after')+'-'+width+'.png'),png);
      }
    }
    const lintResults={};
    const {lintState}=await import('../tools/ui-audit/lint-state.mjs');
    for(const width of baseline?[]:[320,1440]) {
      await cdp.send('Emulation.setDeviceMetricsOverride',{width,height:height(width),mobile:false,deviceScaleFactor:1});
      lintResults[width]=await lintState(p);
    }
    await cdp.detach();
    if(!baseline) await fs.writeFile(path.join(shotDir,'result.json'),JSON.stringify({entries:section.entries,title:section.title,checks:widths.length,pages:saved.pages.length,widths,lintResults,errors},null,2));
    assert.deepEqual(errors,[]);
    console.log(theme+': '+names.length+' participants, '+saved.pages.length+' PDF/reader pages, '+(baseline?4:widths.length)+' viewport checks');
    return section?.title;
  } finally {await ctx.close();}
}

withDemo(async (browser,origin,data)=>{
  await fs.mkdir(output,{recursive:true});
  const titles=[];
  for(const theme of chosen) titles.push(await scenario(browser,origin,data,theme));
  if(!baseline) assert.equal(new Set(titles).size,chosen.length);
},{newspaperProviderFixture:providerFixture}).catch(error=>{console.error(error);process.exitCode=1;});
