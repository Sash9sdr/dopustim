'use strict';
const fs = require('node:fs/promises');
const {join,resolve} = require('node:path');
const {tmpdir} = require('node:os');
const {once} = require('node:events');
const {spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const {requestMail,openQuestionnaire,fillQuestionnaire} = require('./check-guest-flow.cjs');
const style = process.env.PAYMENT_STYLE;
if (style) assert.ok(['christmas','soviet-new-year','hogwarts'].includes(style));
const mailFailure = process.env.TEST_NEWSPAPER_MAIL;
const simulated = process.argv.includes('--simulate-sales');
const out = resolve('.local-data/responsive-audit/payments',simulated?'sales-preview':'after');
const wait = ms=>new Promise(done=>setTimeout(done,ms));
async function audit(page,selector,name) {
  if (!process.env.PAYMENT_AUDIT) return;
  const {WIDTHS,lintState} = await import('../tools/ui-audit/lint-state.mjs');
  await fs.mkdir(out,{recursive:true});
  const scope=page.locator(selector);
  await scope.waitFor();
  const cdp=await page.context().newCDPSession(page);
  for (const width of new Set([...WIDTHS,479,481,599,601,679,682,639,640,641,719,721,959,961])) {
    const height=width===320?568:width<600?844:1024;
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height,screenWidth:width,screenHeight:height,mobile:false,deviceScaleFactor:1});
    if ([320,390,768,1440,3840].includes(width)) {
      await scope.evaluate(e=>(e.querySelector('.checkout-note')||e).scrollIntoView({block:'center',behavior:'instant'}));
    }
    const issues=await scope.evaluate(e=>{
      const errors=[];
      if(document.documentElement.scrollWidth>innerWidth+1) errors.push('overflow');
      const controls=[...e.querySelectorAll('button,a,p,h2,span,strong,summary,small')].filter(el=>el.offsetWidth);
      for(const el of controls){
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
    const policy = await ctx.request.get(origin+'/oferta');
    assert.doesNotMatch(await policy.text(),/Проект оферты|продажи пока не открыты/i);
    assert.match(await policy.text(),/100% стоимости/);
    for (const path of ['text-edit','voice/transcribe','photo-generations/dummy']) await api(path,{},403);
  }
  await page.locator('#account-accept-terms').click();
  await page.locator(selector+'-form').waitFor();
  let uploads=0;
  await fillQuestionnaire(page,book,style && !book ? async field=>{
    if (uploads>=2) return;
    const {illustration}=require('./check-photo-layout.cjs');
    const file=uploads ? await illustration(page,1700,440,true) : await illustration(page,810,1440,false);
    await field.locator('input[type=file]').setInputFiles(file);
    await field.locator('.gift-question-photo img').waitFor();
    uploads++;
  } : undefined);
  if(style && !book) assert.equal(uploads,2);
  if(!book && simulated){
    await page.locator('#gift-crossword-toggle').check();
    for(const [i,answer] of ['Ёлка','Снег','Ангел'].entries()) {
      await page.locator('.cw-clue').nth(i).fill('Вопрос '+(i+1));
      await page.locator('.cw-answer').nth(i).fill(answer);
    }
  }
  const button=page.locator(book?'#book-save':'#gift-build');
  assert.match(await button.innerText(),simulated?/Перейти к оплате/:/Тестовая оплата/);
  if (simulated) {
    const terms = await page.locator(selector+'-review .checkout-note').innerText();
    assert.match(terms,/сохранит анкету и файлы, даже если вы не завершите платёж/);
    assert.doesNotMatch(terms,/нейросет|Polza\.ai/i);
    if (book) assert.match(terms,/Вход и пароль не нужны/);
  }
  await audit(page,selector+'-review',book?'book-review':'gift-review');
  if (book) await page.locator('#book-source-files').setInputFiles({
    name:'sample.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4\n%%EOF')
  });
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
  const same=await api('payments',sent);
  assert.equal(same.redirect,page.url());
  const offer=await ctx.request.get(origin+'/api/payments/offer/'+id);
  assert.equal(offer.status(),200);
  assert.equal(require('node:crypto').createHash('sha256').update(await offer.body()).digest('hex'),sent.offer);
  const anonymous=await fetch(origin+'/api/payments/offer/'+id);
  assert.equal(anonymous.status,401);
  assert.equal(same.amount,book?5780:1290);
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
  await until(p=>book?p.state==='processing':p.close_check==='succeeded');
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
  await page.locator('.orders-list a').first().waitFor();
  if(!book) {
    if (!mailFailure) await fs.access(join(data,'newspaper-delivery-'+id+'.eml'));
    await api('admin/newspaper/resend',{id,confirm:true},404);
    const order=await api('orders/'+id);
    if(simulated) assert.equal(order.crossword.length,3);
    if(style && simulated) {
      assert.equal(order.theme,style);
      assert.equal(sent.data.photos.length,2);
      const puzzle=order.pages.find(pg=>pg.alt==='Кроссворд');
      assert.ok(puzzle);
      await notify();
      const reader=await ctx.newPage();
      await reader.goto(origin+'/newspaper?order='+id);
      const [download]=await Promise.all([reader.waitForEvent('download'),reader.locator('#gift-download').click()]);
      await fs.mkdir(out,{recursive:true});
      const pdf=join(out,style+'.pdf');
      await download.saveAs(pdf);
      assert.equal(await fs.readFile(pdf,'base64'),order.pdf);
      const text=execFileSync(python,['-B','-c',
        'import sys,pypdf; print(pypdf.PdfReader(sys.argv[1]).pages[int(sys.argv[2])].extract_text())',
        pdf,String(order.pages.indexOf(puzzle))],{encoding:'utf8'}).replace(/\s/g,'').toLowerCase().replaceAll('ё','е');
      for(const row of order.crossword) {
        assert.ok(text.includes(row.clue.replace(/\s/g,'').toLowerCase()));
        assert.ok(!text.includes(row.answer.toLowerCase().replaceAll('ё','е')));
      }
      assert.equal((await api('orders/'+id)).pdf,order.pdf);
      await reader.locator('#gift-read').click();
      await reader.locator('#gift-crossword-play').click();
      await reader.locator('#gift-crossword-dialog').waitFor();
      await reader.locator('#gift-crossword-close').click();
      await reader.close();
    }
    assert.ok(JSON.stringify(order).includes('JVBER'));
  }
  await ctx.addCookies([{name:'dopustim_admin',value:'x'.repeat(43),url:origin}]);
  if(book){
    const brief=await api('book-briefs/'+id);
    for(const field of ['volume','character','hobbies','parents','siblings','likes','motivation']){
      assert.ok(brief.answers[field]);
      assert.equal(brief.answers[field],sent.data.answers[field]);
    }
    await api('admin/book/update',{email,id,status:'ready',version:0,pdf:Buffer.from('%PDF-1.4 test').toString('base64')},400);
    await api('admin/book/update',{email,id,status:'ready',version:0,gift_url:'https://gift.example.test/book',pdf:Buffer.from('%PDF-1.4 test').toString('base64')});
    await until(p=>p.close_check==='succeeded');
  }
  await notify();
  await page.reload();
  await page.getByText('Чек полного расчёта оформлен').waitFor();
  await audit(page,'.payments',book?'book-ready':'gift-ready');
  if (!book) {
    const link=page.locator('.payments a[href="/newspaper?order='+id+'"]');
    await link.waitFor();
    if (mailFailure==='failed') await page.getByText('Письмо не отправилось.',{exact:false}).waitFor();
    if (mailFailure==='uncertain') await page.getByText('Письмо может задержаться.',{exact:false}).waitFor();
    if (mailFailure) {
      await link.click();
      await page.waitForURL(origin+'/newspaper?order='+id);
      const [copy]=await Promise.all([page.waitForEvent('download'),page.locator('#gift-download').click()]);
      assert.equal(await fs.readFile(await copy.path(),'base64'),(await api('orders/'+id)).pdf);
    }
  }
  await page.goto(origin+'/admin');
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
    await status.getByRole('button').click();
    assert.equal(await attempts(),initial);
    page.once('dialog',d=>d.accept());
    await status.getByRole('button').click();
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
  await api('admin/refund',{id,confirm:id,amount:1},409);
  page.once('dialog',d=>d.accept());
  await page.locator('#sales-list').getByRole('button',{name:/Вернуть/}).click();
  await until(p=>p.state==='refunded'&&p.refund_check==='succeeded');
  await api('admin/refund',{id,confirm:id,amount:same.amount},409);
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
