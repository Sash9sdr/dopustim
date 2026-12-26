'use strict';
// A local-only sales desk. No SMTP, public DNS or payment provider.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {once}=require('node:events');
const {spawn,execFileSync}=require('node:child_process');
const {chromium}=require('playwright');
const stage=process.env.DESK_STAGE || 'after';
assert.match(stage,/^[\w-]+$/);
const baseline=stage==='before';
const out=join('.local-data','responsive-audit','admin','desk-'+stage);
const python=process.env.PYTHON || '.venv/bin/python';
const bookID='acb1f782-94a7-477b-9000-000000000022';
const issueID='32fdec03-0638-411e-9f4b-667901dca2f7';
const seed=String.raw`
import json,sqlite3,sys,time,uuid
now=int(time.time())
db=sqlite3.connect(sys.argv[1])
photos=[dict(question='name',format='jpg',content=sys.stdin.read())]
def customer(name):
    email=name+"@example.test"
    db.execute("INSERT OR IGNORE INTO customers VALUES(?,?)",(email,now-30*86400))
    return email
def payment(email, identifier, product, age, state, payload=None):
    db.execute("""INSERT INTO sales(id,email,shop,mode,product,amount,vat,subject,offer,fingerprint,
        created,paid,state,first_check,payload,due,provider_id)
        VALUES(?,?,'demo','local',?,?,1,'service','local','test',?,?,?,'succeeded',?,NULL,?)""",
        (identifier,email,product,1290 if product=='newspaper' else 4900,now-age-120,now-age,state,payload,'yk-'+identifier))
def paper(identifier,name,age,edition):
    payload=dict(input=dict(edition=edition,subject='group',
        answers=dict(name='Истории нашей семьи',people='Марина\nИван',occasion='Новый год',
                     wish='Пусть каждый день начинается с тёплого письма. <b>Тест</b>',hobbies='Марина — акварель\nИван — керамика',
                     memory='В июне ездили на велосипедах к озеру. '+'В тёплый вечер было особенно тихо. '*10),
        summarySlots={'hobbies':[0,1]}),photos=photos,pairs=[dict(clue='Город у моря',answer='Сочи')])
    payment(customer(name),identifier,'newspaper',age,'processing',json.dumps(payload))
paper(sys.argv[2],'lesnaya',18*3600,'christmas')
paper(str(uuid.uuid4()),'lighthouse',92000,'hogwarts')
paper(str(uuid.uuid4()),'studio',600,'soviet-new-year')
for i,name in enumerate(('Анна Ветрова','Семён Альтов','Лиза','Яков','Лера','Денис','Елена')):
    age=(i+1)*10400
    identifier=sys.argv[3] if i==0 else str(uuid.uuid4())
    email=customer(('pencils','july','north','paper','forest','sunday','quiet')[i])
    payment(email,identifier,'book',age,'processing')
    db.execute("INSERT INTO book_briefs VALUES (?,?,?,?,?)",(email,identifier,name,now-age,json.dumps(dict(
          hero=name,recipient='gift',age='12',character='Добрая, наблюдательная, любит читать перед сном.',
          hobbies='Играет на гитаре, увлекается рисованием.',dedication='Длинный текст <script>test</script> '+'А'*420))))
    if i%2: db.execute("INSERT INTO book_fulfillment VALUES(?,?,?,?,?,?,?)",(email,identifier,'in_progress',1,now-age,'',None))
for i in range(19):
    identifier=str(uuid.uuid4())
    email=customer('archive'+str(i))
    db.execute("INSERT INTO orders VALUES(?,?,?,?,?,?)",(email,identifier,'Выпуск '+str(i),'christmas',now-i*6000,
               json.dumps(dict(pdf='JVBERi0=',pages=[dict(jpeg=photos[0]['content'],alt='Фото',text='Зимняя почта')]))))
db.commit()
db.close()
`;
(async()=>{
  const {loopback,lintState,REQUIRED_WIDTHS}=await import('../tools/ui-audit/lint-state.mjs');
  const data=await fs.mkdtemp(join(tmpdir(),'dopustim-desk-'));
  const server=spawn(python,['-Bu','ops/fixture-payments.py',data],{stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    await fs.mkdir(out,{recursive:true});
    const origin=String(await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('fixture failed');})])).trim();
    assert.equal((await (await fetch(loopback(origin)+'/api/session',{redirect:'error'})).json()).checkout,'local');
    browser=await chromium.launch(process.env.CHROMIUM ? {executablePath:process.env.CHROMIUM} : {channel:'chrome'});
    const ctx=await browser.newContext({viewport:{width:1440,height:940},reducedMotion:'no-preference'});
    const errors=[];
    const localOnly=route=>{
      if(new URL(route.request().url()).origin===origin) return route.continue();
      errors.push('Request outside loopback');
      return route.abort();
    };
    await ctx.route('**/*',localOnly);
    const page=await ctx.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    let linting=false, noted=false;
    page.on('console',m=>{
      if(!/Content Security Policy/i.test(m.text())) return;
      if(linting) {
        if(!noted)console.log('Renderlint inline-style probe blocked by admin CSP');
        noted=true;
      } else errors.push('Content Security Policy error');
    });
    page.setDefaultTimeout(20000);
    const photo=await page.evaluate(()=>{
      const c=document.createElement('canvas');
      c.width=640; c.height=430;
      const x=c.getContext('2d');
      x.fillStyle='#ffdfb4'; x.fillRect(0,0,640,430);
      x.fillStyle='#bc5452'; x.beginPath(); x.arc(450,125,72,0,Math.PI*2); x.fill();
      x.fillStyle='#465847'; x.beginPath(); x.moveTo(0,350); x.lineTo(225,143); x.lineTo(640,350);
      x.lineTo(640,430); x.lineTo(0,430); x.fill();
      return c.toDataURL('image/jpeg').split(',')[1];
    });
    execFileSync(python,['-c',seed,join(data,'demo.sqlite3'),issueID,bookID],{input:photo});
    const api=async(kind,payload={},expected=200,from=origin)=>{
      const r=await ctx.request.post(origin+'/api/admin/'+kind,{data:payload,headers:{Origin:from}});
      assert.equal(r.status(),expected,kind+' status '+r.status());
      assert.equal(r.headers()['cache-control'],'no-store');
      return r.json();
    };
    const sel=s=>page.locator(s);
    const report=[];
    async function capture(name) {
      const widths=new Set([...REQUIRED_WIDTHS,359,361,479,480,481,639,640,641,719,720,721,767,769,899,900,901,959,960,961,1023,1025,1199,1200,1201]);
      for(const width of widths) {
        const height=width===320 ? 480 : width<=430 ? 844 : 940;
        await page.setViewportSize({width,height});
        await page.evaluate(()=>{window.scrollTo(0,0);document.getElementById('main').scrollTop=0;});
        const issues=await page.evaluate(()=>{
          const errors=[];
          if(document.documentElement.scrollWidth>innerWidth+1) errors.push('document');
          for(const el of document.querySelectorAll('button,a,input,select,summary,[role=button]')){
            const r=el.getBoundingClientRect();
            if (r.width===0||r.height===0||el.classList.contains('skip')||getComputedStyle(el).visibility==='hidden')continue;
            if(r.left< -2||r.right>innerWidth+2||el.matches('button')&&el.scrollWidth>el.clientWidth+3)
              errors.push((el.id||el.className||el.tagName)+' out');
            if (el.matches('button,input,summary')&&(r.width<43||r.height<43)) errors.push((el.id||el.className||el.tagName)+' small');
          }
          return errors;
        });
        if([320,390,768,1024,1440,3840].includes(width)){
          await page.waitForTimeout(140);
          await page.screenshot({timeout:40000,path:join(out,name+'-'+width+'x'+height+'.png')});
          linting=true;
          const lint=await lintState(page);
          linting=false;
          await fs.writeFile(join(out,name+'-'+width+'.json'),JSON.stringify(lint));
        }
        report.push({name,width,height,issues});
        if(!baseline && issues.length)console.warn(name,width,issues);
      }
      await page.setViewportSize({width:390,height:844});
      await fs.writeFile(join(out,'audit.json'),JSON.stringify(report));
      console.log('captured',name);
    }
    async function printed(name,text) {
      await page.emulateMedia({media:'print'});
      const pdf=await page.pdf({format:'A4',path:join(out,name+'.pdf')});
      const extracted=execFileSync(python,['-c',[
        'from io import BytesIO','from pypdf import PdfReader','import sys',
        'print(" ".join(page.extract_text() for page in PdfReader(BytesIO(sys.stdin.buffer.read())).pages))'
      ].join('\n')],{input:pdf,encoding:'utf8'}).replace(/\s+/gu,' ');
      assert(extracted.includes(text),name+' missing answer in print');
      assert(!/Выдать в кабинете|Скачать анкету|Выйти|Опубликовать и отправить/.test(extracted));
      await page.emulateMedia({media:'screen'});
    }
    await page.goto(origin+'/account/workspace');
    await api('work',{},404);
    await ctx.addCookies([{name:'dopustim_admin',value:'x'.repeat(43),url:origin}]);
    await page.reload();
    await sel('main:not([aria-busy]) #stats-products h3').first().waitFor();
    await capture('summary');
    if(!baseline){
      const orders=await api('work',{});
      assert.equal(orders.counts.active,10);
      assert.equal(orders.counts.all,29);
      assert.equal(orders.items[0].overdue,true);
      assert.deepEqual((await api('work',{query:'ACB1F7',filter:'all'})).items.map(r=>r.id),[bookID]);
      assert.equal((await api('work',{query:'ВЕТРОВА',filter:'all'})).items[0].id,bookID);
      assert.equal((await api('work',{query:'%_',filter:'all'})).items.length,0);
      const first=await api('work',{filter:'done',product:'newspaper'});
      assert.equal(first.more,true);
      assert.equal(first.items.length,12);
      const next=await api('work',{filter:'done',product:'newspaper',page:1});
      assert.equal(next.more,false);
      assert.equal(next.items.length,7);
      assert.equal(new Set([...first.items,...next.items].map(r=>r.id)).size,19);
      assert.equal(orders.items.some(item=>'payload' in item||'answers' in item||'photos' in item),false);
      await api('work',{query:'a'.repeat(255)},400);
      await api('work',{page:true},400);
      await api('work',{filter:'bad'},400);
      await api('work',{product:'bad'},400);
      await api('work',{},403,'https://other.example.test');
      await api('payments',{query:['bad']},400);
      await api('payments',{state:'impossible'},400);
      assert.equal((await api('payments',{state:'processing'})).payments.length,10);
      assert.deepEqual((await api('payments',{state:'delivered'})).payments,[]);
      assert.equal((await api('work',{filter:'urgent'})).items.length,3);
      assert.equal((await api('payments',{query:'YK-'+issueID})).payments[0].id,issueID);
      await sel('#work-query').fill('лесная');
      await sel('#work-query').press('Enter');
      await sel('#work-empty').waitFor();
      await capture('no-results');
      await sel('#work-query').fill('ACB1F7');
      await sel('#work-query').press('Enter');
      await sel('#work-list .row').filter({hasText:'Анна Ветрова'}).click();
      await sel('#book-id').filter({hasText:bookID}).waitFor();
      await sel('#back-customer').click();
      await sel('#work-query').waitFor();
      assert.equal(await sel('#work-query').inputValue(),'ACB1F7');
      await sel('#work-clear').click();
      await sel('#work-list .row').filter({hasText:'lesnaya'}).click();
      await sel('#paper-photos img').first().waitFor();
      await sel('#paper-back').click();
      await sel('#work-query').waitFor();
    }
    await sel('#nav-papers').click();
    await sel('#paper-list button').first().waitFor();
    await capture('papers');
    await sel('#paper-list button').filter({hasText:'lesnaya'}).click();
    await sel('#paper-photos img').evaluate(i=>i.decode());
    assert.match(await sel('#paper-detail').innerText(),/<b>Тест<\/b>/);
    await capture('newspaper');
    if(!baseline){
      await printed('newspaper','Город у моря');
      await sel('#paper-detail [data-jump="paper-gallery"]').click();
      await sel('#paper-detail [data-jump="paper-publish"]').click();
      await sel('#paper-back').click();
      await sel('#paper-done').click();
      await sel('#paper-list button').filter({hasText:'Выпуск 0'}).click();
      await sel('#page-image').waitFor();
      await sel('#back-customer').click();
      await sel('#paper-next').click();
      await sel('#paper-number').filter({hasText:'2'}).waitFor();
    }
    await sel('#nav-books').click();
    await sel('#book-queue-list .row').first().waitFor();
    await capture('books');
    await sel('#book-queue-list .row').filter({hasText:'Анна Ветрова'}).click();
    await sel('#book-id').filter({hasText:bookID}).waitFor();
    await capture('book');
    if(!baseline){
      await printed('book','Добрая, наблюдательная');
      await sel('#book-gift-url').fill('https://example.test/gift');
      const stay=page.waitForEvent('dialog').then(d=>d.dismiss());
      await Promise.all([stay,sel('#nav-clients').click()]);
      assert.equal(await sel('#book-gift-url').inputValue(),'https://example.test/gift');
      const discard=page.waitForEvent('dialog').then(d=>d.accept());
      await Promise.all([discard,sel('#book-payment').click()]);
      await sel('#sales-query').waitFor();
      assert.equal(await sel('#sales-query').inputValue(),bookID);
      assert.equal(await sel('#sales-list article').count(),1);
      await sel('#sales-list button').filter({hasText:'Открыть книгу'}).click();
      await sel('#book-id').filter({hasText:bookID}).waitFor();
      assert.equal(await sel('#book-gift-url').inputValue(),'');
      await sel('#back-customer').click();
      await sel('#sales-clear').click();
      await page.waitForFunction(()=>document.querySelectorAll('#sales-list article').length===10);
    }
    await sel('#nav-stats').click();
    await sel('main:not([aria-busy]) #statistics').waitFor();
    await sel('#sales summary').click();
    await sel('#sales-list button').first().waitFor();
    await capture('payments');
    if (!baseline){
      await sel('#sales-query').fill('lesnaya');
      await sel('#sales-query').press('Enter');
      await page.waitForFunction(()=>document.querySelectorAll('#sales-list article').length===1);
      await sel('#sales-list article').getByRole('button',{name:'Материалы газеты'}).click();
      await sel('#paper-heading').waitFor();
      await sel('#paper-back').click();
      await sel('#sales-query').waitFor();
      assert.equal(await sel('#sales-query').inputValue(),'lesnaya');
      await page.emulateMedia({reducedMotion:'reduce'});
      await sel('#nav-stats').click();
      await sel('#work-query').waitFor();
      await sel('#nav-payments').click();
      await sel('#sales-query').waitFor();
      assert.equal(await sel('#nav-payments').evaluate(el=>getComputedStyle(el).transitionDuration),'0s');
      await sel('#nav-clients').click();
      await sel('#query').fill(issueID);
      await sel('#query').press('Enter');
      await sel('#customers button').filter({hasText:'lesnaya'}).click();
      await sel('#customer-papers button').click();
      await sel('#paper-heading').waitFor();
      await sel('#paper-back').click();
      await sel('#customer-title').filter({hasText:'lesnaya'}).waitFor();
      const handheld=await browser.newContext({isMobile:true,hasTouch:true,
        viewport:{width:320,height:480},storageState:await ctx.storageState()});
      await handheld.route('**/*',localOnly);
      const phone=await handheld.newPage();
      phone.setDefaultTimeout(20000);
      phone.on('pageerror',err=>errors.push(err.message));
      await phone.goto(origin+'/account/workspace');
      await phone.locator('main:not([aria-busy]) #stats-products h3').first().waitFor();
      for(const size of [{width:320,height:480},{width:390,height:844}]) {
        await phone.setViewportSize(size);
        await phone.locator('#nav-stats').tap();
        await phone.locator('main:not([aria-busy]) #work-query').fill('pencils@');
        await phone.locator('#work-search [type=submit]').tap();
        await phone.locator('#work-list .row').filter({hasText:'pencils'}).tap();
        await phone.locator('#book-id').filter({hasText:bookID}).waitFor();
        await phone.locator('#book-jumps [data-jump="book-update"]').tap();
        await phone.locator('#book-stage').tap();
        await phone.locator('#nav-papers').tap();
        await phone.locator('#paper-list .row').filter({hasText:'lesnaya'}).tap();
        await phone.locator('#paper-detail [data-jump="paper-puzzle"]').tap();
        await phone.locator('#paper-puzzle').waitFor();
        await phone.screenshot({timeout:40000,path:join(out,'touch-'+size.width+'x'+size.height+'.png')});
        assert(await phone.evaluate(()=>document.documentElement.scrollWidth===innerWidth));
        await phone.getByRole('button',{name:'Платёж',exact:true}).tap();
        await phone.locator('#sales-query').waitFor();
        assert.equal(await phone.locator('#sales-query').inputValue(),issueID);
        assert.equal(await phone.locator('#sales-list article').count(),1);
      }
      await handheld.close();
    }
    assert.deepEqual(errors,[]);
    assert(!((await fs.readdir(data)).includes('outbound-attempt')));
    const failures=report.filter(row=>row.issues.length);
    console.log(report.length,'checks',failures.length,'layout warnings');
    if(!baseline)assert.deepEqual(failures,[]);
  } finally {
    await browser?.close();
    if(server.exitCode===null){server.kill();await once(server,'exit');}
    await fs.rm(data,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
