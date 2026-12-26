'use strict';
// Loopback fixture only. Start from an already paid, issued order with both receipts.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {once}=require('node:events');
const {spawn,execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const {chromium}=require('playwright');
const python=process.env.PYTHON || '.venv/bin/python';
const id='c128cbfa-318c-49ee-b798-bef957102102', email='editorial@example.test';
const baseline=process.argv.includes('--before');
const out=join('.local-data','responsive-audit','paper-corrections',baseline?'before':'after');
// Keep the capacity test tiny. Fill a synthetic account to its order and
// byte limits, then replace existing files at and above both thresholds.
const storage=String.raw`
import sys,sqlite3,runpy,types,pathlib
from unittest.mock import patch
sys.path.insert(0,"app")
app=runpy.run_path("app/start-site.py")
reserve=app['Handler'].reserve_order_space
config=reserve.__globals__
config.update(CUSTOMER_ORDER_LIMIT=2,CUSTOMER_STORAGE_LIMIT=14,FREE_STORAGE_RESERVE=20)
handler=types.SimpleNamespace(server=types.SimpleNamespace(database=pathlib.Path('demo.sqlite3')))
db=sqlite3.connect(':memory:')
db.executescript(app['SCHEMA'])
db.execute("INSERT INTO customers VALUES('a',1)")
db.execute("INSERT INTO orders VALUES('a','paper','T','christmas',2,'12345')")
db.execute("INSERT INTO book_briefs VALUES('a','book','T',2,'{}')")
db.execute("INSERT INTO book_fulfillment VALUES('a','book','ready',1,3,'',?)",(b"1234",))
db.execute("CREATE TABLE IF NOT EXISTS book_gift_pages(email TEXT,id TEXT,position INTEGER,jpeg BLOB)")
db.execute("INSERT INTO book_gift_pages VALUES('a','book',0,?)",(b"123",))
def check(size,code=None,**kwargs):
    try:
        reserve(handler,db,'a',size,**kwargs)
    except app['RequestError'] as error:
        assert error.code==code,(error.code,code)
    else:
        assert code is None,code
check(1,'order_limit')
check(5,replacing="paper")
check(6,'order_storage_limit',replacing="paper")
check(7,book_pdf_for="book")
check(8,'order_storage_limit',book_pdf_for="book")
with patch.object(config['shutil'],'disk_usage',return_value=types.SimpleNamespace(free=29)):
    check(5,'order_storage_full',replacing="paper")
    check(7,'order_storage_full',book_pdf_for="book")
`;
const seed=String.raw`
import sys,sqlite3,time,json,runpy
sys.path.insert(0,"app")
app=runpy.run_path("app/start-site.py")
db=sqlite3.connect(sys.argv[1])
id,email=sys.argv[2:4]
stamp=int(time.time())
content=json.load(sys.stdin)
content['crossword']=app['make_crossword']([dict(answer=x,clue='Вопрос '+str(i)) for i,x in enumerate(('Ёлка','Снег','Ангел'))])
with db:
    db.execute("INSERT INTO customers VALUES(?,?)",(email,stamp-10000))
    db.execute("INSERT INTO sessions VALUES(?,?,?)",(app['digest']('y'*43),email,stamp+600))
    db.execute("""INSERT INTO sales(id,email,shop,mode,product,amount,vat,subject,offer,fingerprint,
        created,paid,delivered,state,first_check,close_check,close_id,due,provider_id)
        VALUES(?,?,'demo','local','newspaper',1290,1,'service','local','test',?,?,?,'delivered',
        'succeeded','succeeded','closed-once',NULL,'paid-once')""",(id,email,stamp-9600,stamp-9050,stamp-500))
    db.execute("INSERT INTO orders VALUES(?,?,?,?,?,?)",(email,id,'Зимние истории','christmas',stamp-500,json.dumps(content)))
    db.execute("INSERT INTO newspaper_gifts(email,id,expires) VALUES (?,?,?)",(email,id,stamp+12000))
    db.execute("INSERT INTO newspaper_mail_delivery(email,id,state,updated) VALUES (?,?,'sent',?)",(email,id,stamp-500))
`;
(async()=>{
  const {loopback,lintState,REQUIRED_WIDTHS}=await import('../tools/ui-audit/lint-state.mjs');
  await fs.mkdir(out,{recursive:true});
  const data=await fs.mkdtemp(join(out,'sales-'));
  const server=spawn(python,['-Bu','ops/fixture-payments.py',data],{
    stdio:['ignore','pipe','inherit'],env:{...process.env,TEST_NEWSPAPER_MAIL:'failed'}});
  let browser;
  try {
    const origin=loopback(String(await Promise.race([once(server.stdout,'data'),
      once(server,'exit').then(()=>{throw Error('fixture failed');})])).trim());
    assert.equal((await (await fetch(origin+'/api/session',{redirect:'error'})).json()).checkout,'local');
    browser=await chromium.launch(process.env.CHROMIUM ? {executablePath:process.env.CHROMIUM} : {channel:'chrome'});
    const ctx=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'no-preference'});
    const errors=[];
    await ctx.route('**/*',route=>{
      if(new URL(route.request().url()).origin===origin) return route.continue();
      errors.push('Request outside loopback');
      return route.abort();
    });
    const page=await ctx.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(10000);
    const photo=await page.evaluate(()=>{
      const c=document.createElement('canvas');
      c.width=640; c.height=906;
      const x=c.getContext('2d');
      x.fillStyle='#f8f2df'; x.fillRect(0,0,640,906);
      x.fillStyle='#465847'; x.font='bold 54px Georgia'; x.fillText('Зимние истории',55,120);
      x.fillRect(50,150,540,3); x.font='24px Georgia'; x.fillText('Декабрь · Выпуск 1',55,202);
      x.fillStyle='#bc5452'; x.beginPath(); x.arc(450,455,72,0,Math.PI*2); x.fill();
      x.fillStyle='#465847'; x.beginPath(); x.moveTo(50,750); x.lineTo(225,343); x.lineTo(590,750); x.fill();
      return c.toDataURL('image/jpeg').split(',')[1];
    });
    const db=join(data,'demo.sqlite3');
    execFileSync(python,['-B','-c',seed,db,id,email],{input:JSON.stringify({
      pages:[{alt:'Зимние истории',jpeg:photo,text:'Выпуск 1'}],pdf:Buffer.from('%PDF-1.4\n%%EOF').toString('base64')})});
    const api=async(path,payload,status=200,client=ctx.request,from=origin)=>{
      const r=await client.fetch(origin+'/api/'+path,{method:payload?'POST':'GET',headers:{Origin:from},data:payload});
      assert.equal(r.status(),status,path+' returned '+r.status()+(r.ok()?'':' '+(await r.text()).slice(0,140)));
      assert.equal(r.headers()['cache-control'],'no-store');
      return r.json();
    };
    const sel=s=>page.locator(s);
    const report=[];
    async function capture(name,focus) {
      const widths=new Set([...REQUIRED_WIDTHS,358,359,478,479,480,718,719,720,1022,1023]);
      for(const width of widths) {
        const height=width===320 ? 480 : width<=430 ? 844 : 940;
        await page.setViewportSize({width,height});
        await page.evaluate(f=>{
          if(f)document.querySelector(f).scrollIntoView({block:'center',behavior:'instant'});
          else {window.scrollTo(0,0);document.getElementById('main').scrollTop=0;}
        },focus);
        const issues=await page.evaluate(()=>{
          const errors=[];
          if(document.documentElement.scrollWidth>innerWidth+1) errors.push('document');
          for(const el of document.querySelectorAll('#record button,#record input,#record label,#record summary,#record select,#record img')){
            const r=el.getBoundingClientRect();
            if (!r.width||!r.height||getComputedStyle(el).visibility==='hidden')continue;
            if(r.left< -2||r.right>innerWidth+2||el.matches('button')&&el.scrollWidth>el.clientWidth+3)
              errors.push((el.id||el.className||el.tagName)+' out');
            if (el.matches('button,input,summary,select')&&(r.width<43||r.height<43)) errors.push((el.id||el.className||el.tagName)+' small');
          }
          return errors;
        });
        if([320,390,720,1440].includes(width)){
          await page.waitForTimeout(140);
          await page.screenshot({path:join(out,name+'-'+width+'x'+height+'.png')});
          const lint=await lintState(page);
          await fs.writeFile(join(out,name+'-'+width+'.json'),JSON.stringify(lint));
        }
        report.push({name,width,height,issues});
        assert.deepEqual(issues,[],name+' '+width+' '+JSON.stringify(issues));
      }
      await page.setViewportSize({width:390,height:844});
      await fs.writeFile(join(out,'audit.json'),JSON.stringify(report));
      console.log('captured',name);
    }
    await ctx.addCookies([{name:'newspaper_session',value:'y'.repeat(43),url:origin}]);
    const endpoint='admin/newspaper/correct';
    await api(endpoint,{id},404);
    await ctx.addCookies([{name:'dopustim_admin',value:'x'.repeat(43),url:origin}]);
    async function openRecord(){
      await page.goto(origin+'/account/workspace');
      await sel('main:not([aria-busy]) #stats-products h3').first().waitFor();
      await sel('#nav-papers').click();
      await sel('main:not([aria-busy]) #paper-done').click();
      await sel('main:not([aria-busy]) #paper-list .entry').first().click();
      await sel('main:not([aria-busy]) #download').waitFor();
    }
    await openRecord();
    await capture('issued');
    if(baseline)return;
    execFileSync(python,['-B','-c',storage]);
    const snapshot=()=>JSON.parse(execFileSync(python,['-B','-c',[
      'import sqlite3,sys,json','db=sqlite3.connect(sys.argv[1])',
      'print(json.dumps([db.execute("SELECT * FROM sales").fetchall(),',
      'db.execute("SELECT email,id,expires FROM newspaper_gifts").fetchall(),',
      'db.execute("SELECT email,id,title,theme,created FROM orders").fetchall()]))'
    ].join('\n'),db],{encoding:'utf8'}));
    const original=snapshot();
    const sale=async()=> (await api('admin/payments',{query:id})).payments[0];
    const gift=(await sale()).gift;
    const token=new URL(gift).hash.slice(1);
    const before=await api('orders/'+id);
    const buyer=await ctx.newPage();
    buyer.on('pageerror',err=>errors.push(err.message));
    async function buyerDownload(expected){
      await buyer.goto(origin+'/account');
      await buyer.locator('.payments a[href="/newspaper?order='+id+'"]').first().click();
      await buyer.waitForURL(origin+'/newspaper?order='+id);
      const [copy]=await Promise.all([buyer.waitForEvent('download'),buyer.locator('#gift-download').click()]);
      assert.equal(await fs.readFile(await copy.path(),'base64'),expected);
    }
    await buyerDownload(before.pdf);
    const state=async()=> (await api('admin/order',{email,id,page:0})).correction;
    const pdfFile=async version=>{
      const fixture=await ctx.newPage();
      await fixture.setContent('<style>@page{size:A4;margin:0}section{break-before:page;height:80vh;padding:1cm;font:42px Georgia;color:#295040;background:#f9f1dc}</style>'+
        [1,2].map(n=>'<section>Зимние истории · '+n+'<hr>Выпуск '+version+'</section>').join(''));
      const buffer=await fixture.pdf({preferCSSPageSize:true,printBackground:true});
      await fixture.close();
      return {name:'newspaper-'+version+'.pdf',mimeType:'application/pdf',buffer};
    };
    const checkMail=async(pdf,active)=>{
      execFileSync(python,['-B','-c',[
        'from email import policy, message_from_binary_file','import sys, hashlib',
        'msg=message_from_binary_file(open(sys.argv[1],"rb"),policy=policy.default)',
        'files=list(msg.iter_attachments())',
        'assert len(files)==1 and hashlib.sha256(files[0].get_payload(decode=True)).hexdigest()==sys.argv[2]',
        'assert msg["To"]==sys.argv[3] and "Исправленная версия" in msg["Subject"]',
        'for fmt in ("plain","html"):',
        '    body=msg.get_body((fmt,)).get_content()',
        '    assert (sys.argv[4] in body) if sys.argv[5]=="true" else ("/gift#" not in body)',
      ].join('\n'),join(data,'newspaper-delivery-'+id+'.eml'),createHash('sha256').update(pdf.buffer).digest('hex'),
      email,gift,String(active)]);
    };
    const edit=sel('#paper-correct'), kind=sel('#paper-correction-kind'), upload=sel('#paper-pdf'), send=sel('#paper-send');
    const updated=await pdfFile(2);
    assert.deepEqual(await state(),{revision:0,creative_used_at:0,revised_at:0,gift:true});
    await edit.click();
    await capture('edit','#paper-publish');
    await edit.click();
    assert.equal(await sel('#issued-pages').isVisible(),true);
    await page.emulateMedia({reducedMotion:'reduce'});
    await edit.click();
    await upload.setInputFiles({...updated,buffer:Buffer.from('x')});
    await page.getByText('Не удалось открыть PDF',{exact:false}).waitFor();
    assert.equal(await send.isVisible(),false);
    await upload.setInputFiles(updated);
    await send.waitFor();
    assert.equal(await send.isDisabled(),true);
    await kind.selectOption('creative');
    await sel('#paper-preview button').last().click();
    await page.getByText('2 / 2',{exact:true}).waitFor();
    await capture('preview','#paper-preview');
    page.once('dialog',d=>d.dismiss());
    await send.click();
    assert.deepEqual(await api('orders/'+id),before);
    let posts=0;
    page.on('request',req=>{if(req.url().endsWith('/'+endpoint))posts++;});
    page.once('dialog',d=>d.accept());
    const sent=page.waitForResponse(r=>r.url().endsWith('/'+endpoint));
    await send.evaluate(button=>{button.click();button.click();});
    const response=await sent;
    assert.equal(response.status(),200,await response.text());
    assert.equal((await response.json()).state,'failed');
    const posted=response.request().postDataJSON();
    await page.getByText('Исправления опубликованы').waitFor();
    await page.getByText('Письмо не отправлено. Повторите',{exact:false}).waitFor();
    await capture('mail-failed','#paper-publish');
    assert.equal(posts,1);
    assert.equal((await state()).revision,1);
    assert.ok((await state()).creative_used_at);
    assert.deepEqual(snapshot(),original);
    assert.equal((await sale()).gift,gift);
    const after=await api('orders/'+id);
    assert.equal(after.pdf,updated.buffer.toString('base64'));
    await buyerDownload(after.pdf);
    await buyer.close();
    assert.equal(after.pages.length,2);
    assert.deepEqual(after.crossword,before.crossword);
    const guest=await browser.newContext();
    await guest.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const recipient=await guest.newPage();
    recipient.on('pageerror',err=>errors.push(err.message));
    const opened=recipient.waitForResponse(r=>r.url().endsWith('/api/gift'));
    await recipient.goto(gift);
    const offered=await api('gift',{token},200,guest.request);
    assert.deepEqual(offered,{pages:after.pages.map(({jpeg,alt})=>({jpeg,alt}))});
    assert.deepEqual(await (await opened).json(),offered);
    await recipient.locator('#forward:enabled').waitFor();
    await recipient.locator('#forward').click();
    await api('orders/'+id,undefined,401,guest.request);
    await api(endpoint,posted,404,guest.request);
    await api(endpoint,posted,403,ctx.request,'https://example.test');
    assert.equal((await api(endpoint,posted,409)).error,'correction_stale');
    assert.equal((await api(endpoint,{...posted,revision:1},409)).error,'creative_used');
    const duplicate={...posted,kind:'error',revision:1};
    assert.equal((await api(endpoint,duplicate,409)).error,'correction_identical');
    for(const bad of [{confirm:false},{email:'other@example.test'},{revision:true},{kind:'other'},
      {gift:0},{pdf:'unreadable'},{pdf:before.pdf,pages:[]}])await api(endpoint,{...duplicate,...bad},400);
    const current=(await sale()).mail;
    await api('admin/newspaper/resend',{id,state:current.state,updated:current.updated,confirm:true},409);
    await page.getByText('Открыть платёж',{exact:true}).click();
    await page.getByText('Исправленный выпуск · версия 2').waitFor();
    page.once('dialog',d=>d.accept());
    await page.getByText('Отправить письмо ещё раз',{exact:true}).click();
    await page.getByText('Почтовый сервер принял письмо',{exact:true}).waitFor();
    await checkMail(updated,true);
    await page.getByText('Открыть выпуск',{exact:true}).click();
    await sel('main:not([aria-busy]) #download').waitFor();
    const download=page.waitForEvent('download');
    await sel('#download').click();
    assert.deepEqual(await fs.readFile(await (await download).path()),updated.buffer);
    await sel('#next-page').click();
    await page.getByText('2 из 2',{exact:true}).waitFor();
    await edit.click();
    assert.equal(await kind.locator('option').count(),1);
    assert.equal(await kind.inputValue(),'error');
    const final=await pdfFile(3);
    await upload.setInputFiles(final);
    await send.waitFor();
    await api('admin/newspaper/revoke',{id,confirm:true});
    await api('gift',{token},404,guest.request);
    const disabled=recipient.waitForResponse(r=>r.url().endsWith('/api/gift'));
    await recipient.reload();
    assert.equal((await disabled).status(),404);
    page.once('dialog',d=>d.accept());
    await send.click();
    await page.getByText('Выпуск или ссылка изменились.',{exact:false}).waitFor();
    assert.ok(await send.isDisabled());
    page.once('dialog',d=>d.accept());
    await page.getByText('Обновить выпуск',{exact:true}).click();
    await sel('main:not([aria-busy]) #issued-pages').waitFor();
    await edit.click();
    await page.getByText('Подарочная ссылка отключена.',{exact:false}).waitFor();
    await upload.setInputFiles(final);
    await send.waitFor();
    page.once('dialog',d=>d.accept());
    await send.click();
    await page.getByText('Исправления опубликованы').waitFor();
    await checkMail(final,false);
    assert.equal((await state()).revision,2);
    assert.equal((await api('orders/'+id)).pdf,final.buffer.toString('base64'));
    await api('gift',{token},404,guest.request);
    await guest.close();
    assert.equal((await sale()).gift,undefined);
    assert.deepEqual(snapshot(),original);
    await sel('#paper-publish').getByText('Открыть выпуск').click();
    await page.getByText('Версия 3 от',{exact:false}).waitFor();
    const change=sql=>execFileSync(python,['-B','-c',
      'import sys,sqlite3\ndb=sqlite3.connect(sys.argv[1])\nwith db: db.execute(sys.argv[2])',db,sql]);
    const next={...posted,revision:2,kind:'error',gift:false};
    change("UPDATE sales SET state='refund_pending',refund_started=1");
    assert.equal((await api(endpoint,next,409)).error,'correction_unavailable');
    change("UPDATE sales SET state='delivered',refund_started=NULL");
    const simultaneous=await Promise.all([0,1].map(()=>ctx.request.post(origin+'/api/'+endpoint,
      {headers:{Origin:origin},data:next})));
    assert.deepEqual(simultaneous.map(r=>r.status()).sort(),[200,409]);
    assert.equal((await state()).revision,3);
    await checkMail(updated,false);
    assert.deepEqual(snapshot(),original);
    change("UPDATE newspaper_gifts SET expires=1");
    assert.equal((await api(endpoint,next,409)).error,'correction_unavailable');
    await api('admin/order',{email,id,page:0},404);
    await api('admin/pdf',{email,id},404);
    await api('orders/'+id,undefined,404);
    assert.equal((await sale()).expired,true);
    assert.equal((await fs.readFile(join(data,'attempts-'+id),'utf8')).trim().split('\n').length,4);
    assert.ok(!(await fs.readdir(data)).some(f=>/^(outbound-attempt|pay-|close-|refund-)/.test(f)));
    assert.deepEqual(errors,[]);
    console.log('Verified revision, delivery failure, retry, revoked gift, version conflicts, expiry and unchanged receipts');
  }finally{
    await browser?.close();
    if(server.exitCode===null && !server.signalCode) {server.kill();
    await once(server,'exit');}
    await fs.rm(data,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
