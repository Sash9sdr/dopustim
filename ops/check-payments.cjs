'use strict';
const fs = require('node:fs/promises');
const {join,resolve} = require('node:path');
const {tmpdir} = require('node:os');
const {once} = require('node:events');
const {spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {bookAppearance,requestMail,openQuestionnaire,fillQuestionnaire,revealBookTerms} = require('./check-guest-flow.cjs');
const style = process.env.PAYMENT_STYLE;
if (style) assert.ok(['christmas','soviet-new-year','hogwarts'].includes(style));
const mailFailure = process.env.TEST_NEWSPAPER_MAIL;
const publish = process.env.TEST_PAPER_PUBLISH==='1';
const simulated = process.argv.includes('--simulate-sales');
const out = resolve('.local-data/responsive-audit/payments',simulated?'sales-preview':'after');
const wait = ms=>new Promise(done=>setTimeout(done,ms));
async function audit(page,selector,name) {
  if (!process.env.PAYMENT_AUDIT || process.env.PAYMENT_AUDIT!=='1' && process.env.PAYMENT_AUDIT!==name) return;
  const {WIDTHS,lintState} = await import('../tools/ui-audit/lint-state.mjs');
  await fs.mkdir(out,{recursive:true});
  const scope=page.locator(selector);
  await scope.waitFor();
  const cdp=await page.context().newCDPSession(page);
  const sizes=new Set([...WIDTHS,479,481,549,550,551,565,566,567,599,601,679,682,639,640,641,719,721,959,961]);
  for (const width of sizes) {
    const height=width===320?568:width<600?844:1024;
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height,screenWidth:width,screenHeight:height,mobile:false,deviceScaleFactor:1});
    if (name==='paper-reader') {
      await page.waitForFunction(w=>innerWidth===w && document.querySelector('#host > div')?.offsetWidth<=w,width);
      await page.waitForTimeout(440);
    }
    if ([320,390,768,1440,3840].includes(width)) {
      await scope.evaluate(e=>(e.querySelector('.checkout-note,.sale-mail')||e).scrollIntoView({block:'center',behavior:'instant'}));
    }
    const issues=await scope.evaluate(e=>{
      const errors=[];
      if(document.documentElement.scrollWidth>innerWidth+1) errors.push('overflow');
      const controls=[...e.querySelectorAll('button,a,p,h2,span,strong,summary,small')].filter(el=>el.offsetWidth);
      for(const el of controls){
        // The flipbook exposes a clipped 1px transcript solely for screen readers.
        const transcript=el.closest('#host figure')?.parentElement;
        if (transcript?.offsetWidth===1 && getComputedStyle(transcript).clip==='rect(0px, 0px, 0px, 0px)') continue;
        const r=el.getBoundingClientRect();
        if(r.left < -2||r.right>innerWidth+2||el.scrollWidth>el.clientWidth+3 && el.clientWidth) errors.push(el.outerHTML.slice(0,80));
      }
      return errors;
    });
    assert.deepEqual(issues,[],name+' '+width+' '+JSON.stringify(issues));
    if([320,390,768,1440,3840].includes(width)){
      const png=Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true})).data,'base64');
      assert.equal(png.readUInt32BE(16),width);
      assert.equal(png.readUInt32BE(20),height);
      await fs.writeFile(join(out,name+'-'+width+'x'+height+'.png'),png);
      const lint=await lintState(page);
      await fs.writeFile(join(out,name+'-'+width+'.json'),JSON.stringify(lint));
    }
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await cdp.detach();
  await page.setViewportSize({width:390,height:844});
  console.log('audit',name);
}
async function run(browser,origin,data,book){
  const ctx=await browser.newContext({viewport:{width:390,height:844},reducedMotion:book?'no-preference':'reduce'});
  const page=await ctx.newPage();
  const errors=[];
  page.on('pageerror',err=>{errors.push(err.message);console.error(err.message);});
  page.setDefaultTimeout(15500);
  const email=(book?'book':'paper')+'@example.test';
  const selector=book?'#book':'#gift';
  let sent;
  await ctx.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin===origin){
      if(url.pathname==='/api/payments' && route.request().method()==='POST') sent=route.request().postDataJSON();
      return route.continue();
    }
    if(url.origin==='https://yoomoney.ru') return route.fulfill({contentType:'text/html',body:'<p>Local payment</p>'});
    errors.push('Unexpected request outside the local checkout');
    return route.abort();
  });
  const api=async (path,body,status=200,headers={Origin:origin})=>{
    const r=await ctx.request.fetch(origin+'/api/'+path,{method:body?'POST':'GET',headers,data:body});
    if(r.status()!==status) throw Error(path+' '+r.status()+' '+(await r.text()).slice(0,120));
    return r.json();
  };
  if (style && !book) await page.goto(origin+'/newspaper#/issue/'+style+'/create');
  else await openQuestionnaire(page,origin,book);
  const letter=await requestMail(page,data,email);
  await page.locator('#account-code').fill(letter.code);
  await page.locator('#account-code-form button[type=submit]').click();
  await require('./legal-test-helper.cjs').checkMaterials(page);
  if (simulated) {
    assert.match(await page.locator('[data-account-panel=terms]').innerText(),/разрешения участников/);
    assert.match(await page.locator('[data-account-panel=terms]').innerText(),/страницы откроются по ссылке без пароля/);
    const policy = await ctx.request.get(origin+'/oferta');
    assert.doesNotMatch(await policy.text(),/Проект оферты|продажи пока не открыты/i);
    assert.match(await policy.text(),/100% стоимости/);
    for (const path of ['text-edit','voice/transcribe','photo-generations/dummy']) await api(path,{},403);
  }
  await page.locator('#account-accept-terms').click();
  await page.locator(selector+'-form').waitFor();
  const originals=[];
  let uploads=0;
  await fillQuestionnaire(page,book,book ? async field=>{
    const file=await require('./check-photo-layout.cjs').illustration(page,540,720,false);
    originals.push(file.buffer);
    await field.locator('#book-source-files').setInputFiles(file);
    await field.locator('#book-source-list li').waitFor();
    uploads++;
  } : style ? async field=>{
    if (uploads>=2) return;
    const {illustration}=require('./check-photo-layout.cjs');
    const file=uploads ? await illustration(page,1700,440,true) : await illustration(page,810,1440,false);
    originals.push(file.buffer);
    await field.locator('input[type=file]').setInputFiles(file);
    await field.locator('.gift-question-photo img').waitFor();
    uploads++;
  } : undefined, 'teacher');
  if(book) assert.equal(uploads,1);
  else if(style) assert.equal(uploads,2);
  if(!book && simulated){
    const puzzle=page.locator('#gift-crossword-summary');
    assert.match(await puzzle.innerText(),/Пропущено/);
    await puzzle.getByRole('button',{name:'Изменить: Кроссворд'}).click();
    await page.locator('#gift-crossword-toggle').check();
    for(const [i,answer] of ['Ёлка','Снег','Ангел'].entries()) {
      await page.locator('.cw-clue').nth(i).fill('Вопрос '+(i+1));
      await page.locator('.cw-answer').nth(i).fill(answer);
    }
    await page.locator('#gift-next').click();
    await puzzle.waitFor();
    assert.match(await puzzle.innerText(),/Ёлка/);
  }
  const button=page.locator(book?'#book-save':'#gift-build');
  assert.match(await button.innerText(),simulated?/Перейти к оплате/:/Тестовая оплата/);
  if (book) await revealBookTerms(page.locator('#book-review'));
  if (simulated) {
    const terms = await page.locator(selector+'-review .checkout-note').innerText();
    assert.match(terms,/сохранит анкету и файлы, даже если вы не завершите платёж/);
    assert.doesNotMatch(terms,/нейросет|Polza\.ai/i);
    if (book) assert.match(terms,/Вход и пароль не нужны/);
  }
  await audit(page,selector+'-review',book?'book-review':'gift-review');
  if (book) await page.locator('#book-terms-detail summary').click();
  await button.click();
  await page.waitForURL('https://yoomoney.ru/**').catch(async err=>{
    console.error(await page.locator(selector+'-review').innerText().then(s=>s.slice(-300)));throw err;
  });
  const pid=new URL(page.url()).pathname.slice(1);
  const {id}=sent;
  assert.equal(sent.declaration.length,2);
  assert.equal((await api('payments',{...sent,declaration:null},409)).error,'legal_version');
  assert.equal((await api('payments',{...sent,declaration:['old',sent.declaration[1]]},409)).error,'legal_version');
  assert.equal((await api('payments',{...sent,declaration:[sent.declaration[0],'old']},409)).error,'legal_version');
  if (book) {
    assert.equal(sent.data.answers.role,'teacher');
    assert.equal(sent.data.answers.age,'37');
    assert.equal(sent.data.answers.appearance,bookAppearance);
    for (const changes of [{age:undefined},{age:''},{age:'0'},{age:'3.5'},{age:'1000'},{age:37},
                           {role:'student'},{role:'student',age:''},
                           {appearance:undefined},{appearance:'   '},{appearance:'я'.repeat(601)},
                           {role:''},{city:''},{mother:''},{sisterSkip:'yes'}]) {
      const bad={...sent,data:{...sent.data,answers:{...sent.data.answers,...changes}}};
      assert.equal((await api('payments',bad,400)).error,'book_answers');
    }
  }
  const same=await api('payments',sent);
  assert.equal(same.redirect,page.url());
  const offer=await ctx.request.get(origin+'/api/payments/offer/'+id);
  assert.equal(offer.status(),200);
  assert.equal(require('node:crypto').createHash('sha256').update(await offer.body()).digest('hex'),sent.offer);
  const anonymous=await fetch(origin+'/api/payments/offer/'+id);
  assert.equal(anonymous.status,401);
  assert.equal(same.amount,book?4980:1290);
  await api('payments',{...sent,amount:1},400);
  await api('payments',{...sent,owner:'stranger@example.test'},409);
  await api('payments',{...sent,offer:'old'},409);
  await api('payments',sent,403,{Origin:'https://example.test'});
  await api('orders',{},403);
  await api('book-briefs',{},403);
  await api('admin/payments',{},404);
  const notify=()=>api('payments/notifications',{event:'payment.succeeded',object:{id:pid,paid:true}},200,{});
  await notify(); await wait(350);
  const sale=async()=> (await api('payments')).payments.find(p=>p.id===id);
  assert.equal((await sale()).state,'pending');
  await page.goto(origin+'/account?payment='+id);
  await page.getByText('Продолжить оплату',{exact:false}).waitFor();
  await audit(page,'.payments',book?'book-pending':'gift-pending');
  await fs.writeFile(join(data,'payok-'+pid),'');
  await Promise.all([notify(),notify()]);
  async function until(fn){
    for(let i=0;i<100;i++){if(await fn(await sale()))return;await wait(300);}
    throw Error('timeout '+JSON.stringify(await sale()));
  }
  await until(p=>p.state==='processing');
  assert.equal((await sale()).first_check,'succeeded');
  const destination = join(data,id+'.zip');
  const python = process.env.PYTHON || '.venv/bin/python';
  const {execFileSync} = require('node:child_process');
  execFileSync(python,['-B','ops/export-order-declaration.py',join(data,'demo.sqlite3'),sent.product,id,destination]);
  execFileSync(python,['-B','-c',[
    'import sys,zipfile,hashlib',
    'z=zipfile.ZipFile(sys.argv[1])',
    'assert len(z.namelist()) == 8',
    'assert hashlib.sha256(z.read("oferta.html.txt")).hexdigest()==sys.argv[2]',
    'assert hashlib.sha256(z.read("terms.html.txt")).hexdigest()==sys.argv[3]',
    'assert hashlib.sha256(z.read("consent.html.txt")).hexdigest()==sys.argv[4]',
    'assert "не подтверждена" not in z.read("Подтверждения.txt").decode()',
    'assert all(b"example.test" not in z.read(f) for f in z.namelist())',
  ].join('\n'),destination,sent.offer,...sent.declaration]);
  if(book) await page.locator('.orders-list a').first().waitFor();
  if(!book) {
    await notify();
    assert.equal((await api('orders')).orders.length,0);
    await api('orders/'+id,undefined,404);
    assert.equal((await sale()).close_check,null);
    assert.equal((await sale()).delivered,null);
    assert.equal((await sale()).mail,undefined);
    assert(!(await fs.readdir(data)).some(f=>f.startsWith('newspaper-delivery-')||f.startsWith('close-')));
    for (const endpoint of ['newspapers','newspaper/brief','newspaper/source','newspaper/publish','newspaper/revoke','newspaper/resend']) {
      await api('admin/'+endpoint,{id,position:0},404);
    }
    await page.reload();
    await page.getByText('Спасибо! В течение 24 часов',{exact:false}).waitFor();
    await page.getByText('газета у редактора',{exact:false}).waitFor();
    assert.equal(await page.locator('.open-newspaper').count(),0);
    const deadline=new Date(((await sale()).paid+86400)*1000).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'});
    assert.ok((await page.locator('.payments').innerText()).includes(deadline));
    await audit(page,'.payments','gift-processing');
  }
  await ctx.addCookies([{name:'dopustim_admin',value:'x'.repeat(43),url:origin}]);
  if(!book) {
    const briefPath='admin/newspaper/brief';
    const queue=await api('admin/newspapers',{query:id});
    assert.equal(queue.items.length,1);
    assert.equal(queue.items[0].email,email);
    await api(briefPath,{id},403,{Origin:'https://example.test'});
    await api(briefPath,{id:require('node:crypto').randomUUID()},404);
    await api('admin/newspaper/source',{id,position:-1},404);
    const brief=await api(briefPath,{id});
    assert.deepEqual(brief.input,sent.data.input);
    assert.deepEqual(brief.pairs,sent.data.pairs||[]);
    assert.equal(Object.hasOwn(brief.input.answers,'crossword'),false);
    if(simulated) assert.equal(brief.pairs[0].answer,'Ёлка');
    assert.equal(brief.photos.length,originals.length);
    await page.goto(origin+'/account/workspace');
    await page.locator('#stats-newspapers h3').waitFor();
    await page.locator('#nav-papers').click();
    await page.locator('#paper-query').fill('nobody@example.test');
    await page.locator('#paper-search button').first().click();
    await page.locator('#paper-empty').waitFor();
    await page.locator('#paper-reset').click();
    await page.locator('#paper-list button').first().waitFor();
    await audit(page,'#paper-queue','paper-queue');
    await page.locator('#paper-list button').first().click();
    await page.locator('#paper-heading').waitFor();
    for(const [i,raw] of originals.entries()){
      const card=page.locator('#paper-photos figure').nth(i);
      await card.getByText('Скачать оригинал').waitFor();
      assert.equal(brief.photos[i].question,sent.data.photos[i].question);
      await card.locator('img').evaluate(img=>img.decode());
      const [copy]=await Promise.all([page.waitForEvent('download'),card.locator('button').click()]);
      assert.deepEqual(await fs.readFile(await copy.path()),raw);
    }
    const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#paper-detail').getByText('Скачать анкету',{exact:false}).click()]);
    const txt=await fs.readFile(await download.path(),'utf8');
    for (const value of Object.values(brief.input.answers)) assert.ok(txt.includes(value));
    for (const pair of brief.pairs) assert.ok(txt.includes(pair.clue)&&txt.includes(pair.answer));
    if(process.env.PAYMENT_AUDIT) {
      for(const width of [1440,390]) {
        await page.setViewportSize({width,height:844});
        await page.evaluate(()=>window.scrollTo(0,0));
        await page.waitForFunction(w=>window.innerWidth===w && document.documentElement.scrollWidth===w,width);
        const snapshot=await page.screenshot({path:join(out,'paper-full-'+width+'.png'),fullPage:true});
        assert.equal(snapshot.readUInt32BE(16),width);
      }
    }
    await audit(page,'#paper-detail','paper-detail');
    if (publish) {
      const fixture=await ctx.newPage();
      await fixture.setContent('<style>@page{size:A4;margin:0}section{break-before:page;height:90vh;padding:1cm;font:42px Georgia;color:#372416;background:#f9f1dc}</style>'+
        [1,2,3,4].map(n=>'<section>Подарочная газета · '+n+'<hr>Зимние истории</section>').join(''));
      const pdf=await fixture.pdf({preferCSSPageSize:true,printBackground:true});
      await fixture.close();
      const upload=page.locator('#paper-pdf');
      await upload.setInputFiles({name:'invalid.pdf',mimeType:'application/pdf',buffer:Buffer.from('x')});
      await page.getByText('Не удалось открыть PDF',{exact:false}).waitFor();
      await upload.setInputFiles({name:'newspaper.pdf',mimeType:'application/pdf',buffer:pdf});
      const send=page.locator('#paper-send');
      await send.waitFor();
      await page.locator('#paper-preview button').last().click();
      await page.getByText('2 / 4',{exact:true}).waitFor();
      await audit(page,'#paper-publish','paper-publish');
      page.once('dialog',d=>d.dismiss());
      await send.click();
      assert.equal((await sale()).state,'processing');
      await api('admin/newspaper/publish',{id,confirm:true,pdf:'invalid',pages:[]},400);
      await api('admin/newspaper/publish',{id,confirm:true,email:'other@example.test'},400);
      page.once('dialog',d=>d.accept());
      const response=page.waitForResponse(r=>r.url().endsWith('/api/admin/newspaper/publish'));
      await send.click();
      const result=await response;
      assert.equal(result.status(),200,await result.text());
      const posted=result.request().postDataJSON();
      await api('admin/newspaper/publish',posted,404);
      await page.getByText('Газета выдана').waitFor();
      await until(p=>p.close_check==='succeeded');
      const issue=await api('orders/'+id);
      assert.equal(issue.pdf,pdf.toString('base64'));
      assert.equal(issue.pages.length,4);
      const gift=(await sale()).gift;
      assert.ok(gift.startsWith(origin+'/gift#'));
      const token=new URL(gift).hash.slice(1);
      const guest=await browser.newContext({viewport:{width:390,height:844}});
      const visitor=await guest.newPage();
      visitor.on('pageerror',err=>errors.push(err.message));
      await guest.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
      const pageResponse=visitor.waitForResponse(r=>r.url().endsWith('/api/gift'));
      await visitor.goto(gift);
      const guestIssue=await (await pageResponse).json();
      assert.deepEqual(Object.keys(guestIssue),['pages']);
      assert.deepEqual(guestIssue.pages,issue.pages.map(({jpeg,alt})=>({jpeg,alt})));
      assert.notEqual((await guest.request.get(origin+'/api/orders/'+id)).status(),200);
      await api('gift',{token:id},404);
      await api('gift',{token:token.slice(0,-1)+(token.endsWith('f')?'0':'f')},404);
      await visitor.locator('#forward:enabled').waitFor({timeout:8000});
      await visitor.waitForTimeout(650);
      const number=await visitor.locator('#number').innerText();
      await visitor.locator('#forward').click();
      await visitor.waitForFunction(old=>document.getElementById('number').innerText!==old,number,{timeout:5000});
      await visitor.locator('#zoom').click();
      await visitor.locator('#pages img').first().waitFor();
      await visitor.locator('#zoom').click();
      await visitor.waitForTimeout(650);
      await audit(visitor,'main','paper-reader');
      await guest.close();
      if(!mailFailure){
        execFileSync(python,['-c',[
          'from email import policy, message_from_binary_file',
          'import sys, hashlib',
          'msg=message_from_binary_file(open(sys.argv[1],"rb"),policy=policy.default)',
          'files=list(msg.iter_attachments())',
          'assert len(files)==1 and hashlib.sha256(files[0].get_payload(decode=True)).hexdigest()==sys.argv[2]',
          'assert sys.argv[3] in msg.get_body(("plain",)).get_content() and sys.argv[3] in msg.get_body(("html",)).get_content()',
          'assert msg["To"]==sys.argv[4]'
        ].join('\n'),join(data,'newspaper-delivery-'+id+'.eml'),require('node:crypto').createHash('sha256').update(pdf).digest('hex'),gift,email]);
      }
      console.log('verified guest reader and publish',style,mailFailure||'including PDF attachment');
      await page.goto(origin+'/account');
      const share=page.locator('.account-share');
      await share.locator('a').waitFor();
      assert.equal(await share.locator('a').getAttribute('href'),gift);
      // Do not touch the system clipboard or depend on platform permissions.
      await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
        writeText:async text=>{window.savedGiftText=text;}
      }}));
      await share.locator('button').click();
      await share.getByText('Скопировано',{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>window.savedGiftText),gift);
      await page.evaluate(()=>{navigator.clipboard.writeText=async()=>{throw new Error('denied');};});
      await share.locator('button').click();
      await share.locator('input[readonly]').waitFor();
      assert.equal(await share.locator('input').inputValue(),gift);
      assert.equal(await share.locator('input').evaluate(input=>input.selectionEnd-input.selectionStart),gift.length);
    } else await page.locator('#paper-back').click();
    if (mailFailure && !publish) {
      // Only the offline fixture seeds a historical delivery for retry regression.
      await fs.writeFile(join(data,'legacy-'+id),'');
      await until(p=>p.close_check==='succeeded');
      await page.goto(origin+'/account');
    }
  }
  if(book){
    const brief=await api('book-briefs/'+id);
    for(const key of ['volume','appearance','recipient','surname','hero','role','age','country','city','character','hobbies',
                       'strength','weakness','mother','father','sister','brother','house']){
      assert.ok(brief.answers[key],key);
      assert.equal(brief.answers[key],sent.data.answers[key],key);
    }
    assert.equal(brief.answers.city,'Пермь');
    assert.equal(brief.answers.mother,'София');
    const order=await api('admin/brief',{email,id});
    assert.equal(order.hero,'Александра Котова');
    assert.equal(order.files.length,1);
    assert.equal(order.files[0].mime,'image/png');
    const source=await ctx.request.post(origin+'/api/admin/book/source',{headers:{Origin:origin},data:{email,id,position:0}});
    assert.equal(source.status(),200);
    assert.deepEqual(await source.body(),originals[0]);
    await api('admin/book/source',{email,id,position:1},404);
    await api('admin/book/update',{email,id,status:'ready',version:0,pdf:Buffer.from('%PDF-1.4 test').toString('base64')},400);
    const manual={email,id,status:'ready',version:0,gift_url:'https://gift.example.test/book',pdf:Buffer.from('%PDF-1.4 test').toString('base64')};
    await api('admin/book/update',manual,simulated?400:200);
    if(simulated){
      const editor=await ctx.newPage();
      await editor.setContent('<h1>Подарочная книга</h1><p>Проверка локальной выдачи</p>');
      const pdf=await editor.pdf({format:'A5'});
      await editor.goto(origin+'/account/workspace');
      await editor.locator('#work-list .row').filter({hasText:email}).click();
      await editor.locator('#book-id').filter({hasText:id}).waitFor();
      const answers=await editor.locator('#answers').innerText();
      for(const value of ['Александра','Котова','Пермь','София','Ирина']) assert.ok(answers.includes(value),value);
      assert.match(answers,/Возраст/);
      assert.ok(answers.includes('37') && answers.includes(bookAppearance));
      await editor.locator('#book-ready-file').setInputFiles({name:'gift.pdf',mimeType:'application/pdf',buffer:pdf});
      await editor.locator('#publish-book').click();
      await editor.locator('main[aria-busy]').waitFor({state:'hidden'});
      assert(await editor.locator('#open-book-gift').isVisible(),await editor.locator('#book-update-status').innerText());
      assert.equal(new URL((await api('book-briefs/'+id)).gift_url).origin,origin);
      await editor.close();
    }
    await until(p=>p.close_check==='succeeded');
  }
  if(book || mailFailure || publish) {
    await notify();
    await page.reload();
    await page.getByText('Чек полного расчёта оформлен').waitFor();
    await audit(page,'.payments',book?'book-ready':'gift-ready');
    if (!book) {
      const link=page.locator('.payments a[href="/newspaper?order='+id+'"]');
      await link.waitFor();
      if (mailFailure==='failed') await page.getByText('Письмо не отправилось.',{exact:false}).waitFor();
      if (mailFailure==='uncertain') await page.getByText('Письмо может задержаться.',{exact:false}).waitFor();
      if (mailFailure || publish) {
        await link.click();
        await page.waitForURL(origin+'/newspaper?order='+id);
        const [copy]=await Promise.all([page.waitForEvent('download'),page.locator('#gift-download').click()]);
        assert.equal(await fs.readFile(await copy.path(),'base64'),(await api('orders/'+id)).pdf);
      }
    }
  }
  await page.goto(origin+'/account/workspace');
  await page.locator('#sales summary').click();
  await page.locator('#sales-list button').first().waitFor();
  await audit(page,'#sales','admin-'+(book?'book':'gift'));
  if (!book && mailFailure) {
    const attempts=async()=> (await fs.readFile(join(data,'attempts-'+id),'utf8')).trim().split('\n').length;
    const endpoint='admin/newspaper/resend';
    const expected=mailFailure==='temporary'?'sent':mailFailure==='uncertain'?'uncertain':'failed';
    await until(p=>p.mail?.state===expected);
    await page.locator('#sales-refresh').click();
    const status=page.locator('#sales-list .sale-mail');
    await status.getByText(({sent:'Почтовый сервер принял письмо',failed:'Письмо не отправлено',
      uncertain:'Отправку не удалось подтвердить'})[expected]).waitFor();
    const mail=(await api('admin/payments',{})).payments[0].mail;
    const initial=mailFailure==='temporary'?2:mailFailure==='exhausted'?3:1;
    assert.equal(await attempts(),initial);
    assert.deepEqual((await sale()).mail,{state:expected});
    const body={id,state:mail.state,updated:mail.updated,confirm:true};
    await api(endpoint,{...body,email:'other@example.test'},400);
    await api(endpoint,body,403,{Origin:'https://example.test'});
    await api(endpoint,{...body,confirm:false},400);
    page.once('dialog',d=>d.dismiss());
    await status.getByRole('button',{name:'Отправить письмо ещё раз'}).click();
    assert.equal(await attempts(),initial);
    page.once('dialog',d=>d.accept());
    await status.getByRole('button',{name:'Отправить письмо ещё раз'}).click();
    await status.getByText('Чтобы отправить ещё раз',{exact:false}).waitFor();
    await api(endpoint,body,409);
    await notify();
    assert.equal((await sale()).mail.state,'sent');
    assert.equal(await attempts(),initial+1);
    assert.equal((await api('orders')).orders.length,1);
    assert.equal((await api('payments')).payments.length,1);
    assert.equal((await sale()).state,'delivered');
    const sentMail=await fs.readFile(join(data,'newspaper-delivery-'+id+'.eml'),'utf8');
    assert.ok(sentMail.includes('To: '+email));
    console.log('mail',mailFailure,'attempts before manual resend:',initial,'one saved order, one sale, authenticated resend OK');
  }
  if(publish && !book){
    const token=new URL((await sale()).gift).hash.slice(1);
    page.once('dialog',d=>d.accept());
    await page.getByRole('button',{name:'Отключить подарочную ссылку'}).click();
    await page.getByRole('button',{name:'Отключить подарочную ссылку'}).waitFor({state:'hidden'});
    await api('gift',{token},404);
    assert.ok((await api('orders/'+id)).pdf);
    const before=(await sale()).expires;
    const linkButton=page.getByRole('button',{name:'Выпустить новую ссылку'});
    if (process.env.TEST_GIFT_ROTATE==='1') {
      await linkButton.waitFor();
      page.once('dialog',d=>d.accept());
      await linkButton.click();
      await linkButton.waitFor({state:'hidden'});
      const after=await sale(), nextToken=new URL(after.gift).hash.slice(1);
      assert.notEqual(nextToken,token);
      assert.equal(after.expires,before);
      await api('gift',{token},404);
      assert.ok((await api('gift',{token:nextToken})).pages.length);
      await api('admin/newspaper/replace-link',{id,version:0,confirm:true},409);
      console.log('Rotated gift: old token blocked, new pages accessible, lifetime preserved');
    }
  }
  // Check customer access without the admin cookie, including direct saved URLs.
  const buyer=await browser.newContext({storageState:{
    cookies:(await ctx.cookies(origin)).filter(c=>c.name==='newspaper_session'),origins:[]
  }});
  const customer=async(path,status=200,token)=>{
    const url=origin+'/api/'+path;
    const response=token ? await buyer.request.post(url,{headers:{Origin:origin},data:{token}})
                         : await buyer.request.get(url);
    assert.equal(response.status(),status,path);
    return response;
  };
  const collection=book?'book-briefs':'orders', detail=collection+'/'+id;
  const listed=async()=> (await (await customer(collection)).json())[book?'briefs':'orders'].some(o=>o.id===id);
  const giftPath=book?'book-gift':'gift';
  let giftToken;
  if(book || publish || mailFailure){
    assert.ok(await listed());
    const result=await (await customer(detail)).json();
    if(book){
      assert.equal(result.has_pdf,true);
      assert.ok((await (await customer(detail+'/pdf')).body()).subarray(0,5).equals(Buffer.from('%PDF-')));
    }else assert.ok(result.pdf);
    const gift=book?result.gift_url:(await sale()).gift;
    if(gift && new URL(gift).origin===origin){
      giftToken=new URL(gift).hash.slice(1);
      assert.ok(giftToken);
      await customer(giftPath,200,giftToken);
    }
  }
  await api('admin/refund',{id,confirm:id,amount:1},409);
  page.once('dialog',d=>d.accept());
  await page.locator('#sales-list article').filter({hasText:id}).getByRole('button',{name:/Вернуть/}).click();
  await until(p=>p.state==='refunded'&&p.refund_check==='succeeded');
  await api('admin/refund',{id,confirm:id,amount:same.amount},409);
  assert.equal(await listed(),false);
  await customer(detail,404);
  if(book) await customer(detail+'/pdf',404);
  if(giftToken) await customer(giftPath,404,giftToken);
  const history=(await (await customer('payments')).json()).payments.find(p=>p.id===id);
  assert.equal(history.state,'refunded');
  assert.equal(history.refund_check,'succeeded');
  assert.equal(history.gift,undefined);
  assert.equal((await api('admin/payments',{query:id})).payments[0].state,'refunded');
  await buyer.close();
  console.log('Refund verified:',book?'book':'newspaper','customer access closed, payment history retained');
  if(!book){
    assert.equal((await api('admin/newspapers',{})).items.length,0);
    await api('admin/newspaper/brief',{id},404);
  }
  if (!book && !mailFailure) {
    // No issue created for an unpaid order. Check that participant slots and original spellings survive.
    const extra={...sent,id:require('node:crypto').randomUUID(),data:{input:{
      subject:'group',occasionType:'new-year',edition:'christmas',summarySlots:{hobbies:[1]},
      answers:{occasion:'Новый год',people:'Анна\nАнна',name:'Вымышленная семья',hobbies:'Анна — акварель',
               wish:'<img src=x onerror=alert(1)>',sender:'Редакция'}},photos:[]}};
    await api('payments',{...extra,data:{...extra.data,photos:[{format:'png',content:'JVBERg==',question:'name'}]}},400);
    if(sent.data.pairs) await api('payments',{...extra,data:{...sent.data,pairs:[...sent.data.pairs].reverse()}},400);
    const queued=await api('payments',extra);
    const nextPid=new URL(queued.redirect).pathname.slice(1);
    await api('admin/newspaper/brief',{id:extra.id},404);
    await fs.writeFile(join(data,'payok-'+nextPid),'');
    await api('payments/notifications',{event:'payment.succeeded',object:{id:nextPid}},200,{});
    await until(async()=> (await api('payments')).payments.find(p=>p.id===extra.id)?.state==='processing');
    const second=await api('admin/newspaper/brief',{id:extra.id});
    assert.deepEqual(second.input,extra.data.input);
    assert.deepEqual(second.photos,[]);
    assert.deepEqual(second.pairs,[]);
    await page.locator('#nav-papers').click();
    await page.locator('#paper-list button').filter({hasText:extra.id}).click();
    await page.getByText('Анна — акварель',{exact:true}).waitFor();
    assert.equal(await page.locator('#paper-photos img').count(),0);
    assert.ok((await page.locator('#paper-detail').innerText()).includes(extra.data.input.answers.wish));
  }
  const cancel=await api('payments',{...sent,id:require('node:crypto').randomUUID()});
  const canceledId=new URL(cancel.redirect).pathname.slice(1);
  await fs.writeFile(join(data,'cancel-'+canceledId),'');
  await api('payments/notifications',{event:'payment.canceled',object:{id:canceledId}},200,{});
  await until(async()=> (await api('payments')).payments.find(p=>p.id===cancel.id)?.state==='canceled');
  assert.ok(!(await fs.readdir(data)).includes('outbound-attempt'));
  assert.deepEqual(errors,[]);
  console.log('passed',book?'book':'newspaper');
  await ctx.close();
}
(async()=>{
  const data=await fs.mkdtemp(join(tmpdir(),'dopustim-pay-'));
  const server=spawn(process.env.PYTHON||'.venv/bin/python',['-Bu','ops/fixture-payments.py',data,...(simulated?['--simulate-sales']:[])],
    {stdio:['ignore','pipe','inherit'],env:{...process.env,DOPUSTIM_CHROMIUM:process.env.CHROMIUM||''}});
  let browser;
  try{
    const origin=String(await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('fixture failed');})])).trim();
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await (await fetch(origin+'/api/session')).json()).checkout,simulated?'live':'local');
    browser=await chromium.launch(process.env.CHROMIUM?{executablePath:process.env.CHROMIUM}:{channel:'chrome'});
    for(const book of style && style!=="hogwarts"?[false]:[false,true]) await run(browser,origin,data,book);
  }finally{
    await browser?.close();
    if(server.exitCode===null){server.kill();await once(server,'exit');}
    await fs.rm(data,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
