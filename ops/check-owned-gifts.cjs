'use strict';
// A single isolated, paid book. No public DNS, real mail or provider.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join,resolve}=require('node:path');
const {once}=require('node:events');
const {spawn,execFileSync}=require('node:child_process');
const {chromium}=require('playwright');
const {requestMail,openQuestionnaire,fillQuestionnaire}=require('./check-guest-flow.cjs');
const {checkMaterials}=require('./legal-test-helper.cjs');
const before=process.argv.includes('--before');
const audit=process.argv.includes('--audit')||before;
const python=process.env.PYTHON || '.venv/bin/python';
const out=resolve('.local-data/responsive-audit/owned-gifts',before?'before':'after');

(async()=>{
  const {loopback,lintState,REQUIRED_WIDTHS}=await import('../tools/ui-audit/lint-state.mjs');
  await fs.mkdir(out,{recursive:true});
  const data=await fs.mkdtemp(join(out,'run-'));
  const server=spawn(python,['-Bu','ops/fixture-payments.py',data,'--simulate-sales'],{stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const origin=loopback(String(await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('fixture failed');})])).trim());
    assert.equal((await (await fetch(origin+'/api/session')).json()).checkout,'live');
    browser=await chromium.launch(process.env.CHROMIUM ? {executablePath:process.env.CHROMIUM} : {channel:'chrome'});
    const errors=[], email='reader@example.test';
    let id, linting=false;
    const context=async(options={})=>{
      const c=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce',...options});
      c.setDefaultTimeout(18000);
      c.on('page',p=>{
        p.on('pageerror',err=>errors.push(err.message));
        p.on('console',msg=>{if(!linting && msg.type()==='error' && /Content Security Policy/i.test(msg.text()))errors.push('CSP');});
      });
      await c.route('**/*',route=>{
        const url=new URL(route.request().url());
        if(url.origin===origin){
          if(url.pathname==='/api/payments' && route.request().method()==='POST')id=route.request().postDataJSON().id;
          return route.continue();
        }
        if(url.origin==='https://yoomoney.ru' && c===customer) return route.fulfill({contentType:'text/html',body:'<p>Local payment</p>'});
        errors.push('Request outside loopback');
        return route.abort();
      });
      return c;
    };
    const customer=await context(), operator=await context(), visitor=await context({reducedMotion:'no-preference',hasTouch:true});
    const post=async(c,route,body,expected=200,from=origin)=>{
      const r=await c.request.post(origin+'/api/'+route,{data:body,headers:{Origin:from}});
      assert.equal(r.status(),expected,route+' returned '+r.status());
      assert.equal(r.headers()['cache-control'],'no-store');
      return r;
    };
    const buyer=await customer.newPage();
    await openQuestionnaire(buyer,origin,true);
    const mail=await requestMail(buyer,data,email);
    await buyer.locator('#account-code').fill(mail.code);
    await buyer.locator('#account-code-form button[type=submit]').click();
    await checkMaterials(buyer);
    await buyer.locator('#account-accept-terms').click();
    await buyer.locator('#book-form').waitFor();
    await fillQuestionnaire(buyer,true);
    await buyer.locator('#book-save').click();
    await buyer.waitForURL('https://yoomoney.ru/**');
    const pid=new URL(buyer.url()).pathname.slice(1);
    const notify=()=>post(customer,'payments/notifications',{event:'payment.succeeded',object:{id:pid,paid:true}});
    await fs.writeFile(join(data,'payok-'+pid),'');
    await Promise.all([notify(),notify()]);
    const sale=async()=> (await (await customer.request.get(origin+'/api/payments')).json()).payments[0];
    const waitFor=async fn=>{
      for(let i=0;i<100;i++){ if(await fn())return; await new Promise(resolve=>setTimeout(resolve,150)); }
      throw Error('Timed out waiting for fixture');
    };
    await waitFor(async()=> (await sale()).state==='processing');
    assert.equal((await sale()).first_check,'succeeded');
    const book={id,email};
    await post(visitor,'admin/brief',book,404);
    await operator.addCookies([{name:'dopustim_admin',value:'x'.repeat(43),url:origin}]);
    const admin=await operator.newPage();
    await admin.goto(origin+'/account/workspace');
    await admin.locator('#work-list .row').filter({hasText:email}).click();
    await admin.locator('#book-id').filter({hasText:id}).waitFor();
    await admin.locator('#book-jumps [data-jump="book-update"]').click();
    const report=[];
    async function capture(page,state,selector){
      if(!audit)return;
      const widths=new Set([...REQUIRED_WIDTHS,358,359,478,479,480,718,719,720,721,766,767,769,1022,1023]);
      const sizes=[...widths].map(w=>[w,w===320 ? 480 : w<=430 ? 844 : 940]);
      for(const height of [539,540,541])sizes.push([720,height]);
      for(const [width,height] of sizes) {
        await page.setViewportSize({width,height});
        if(page===admin)await page.locator('#book-update').evaluate(e=>e.scrollIntoView({block:'start',behavior:'instant'}));
        if(state==='book-reader')await page.waitForFunction(w=>!document.querySelector('#stage').hasAttribute('aria-busy')&&
          document.querySelectorAll('#stage img').length===(w<768?1:2),width);
        await page.waitForTimeout(90);
        const issues=await page.locator(selector).evaluate(node=>{
          const errors=[];
          if(document.documentElement.scrollWidth>innerWidth+1) errors.push('document');
          for(const el of node.querySelectorAll('button,a,input,select,summary,[role=button],p,label')){
            const r=el.getBoundingClientRect();
            if (r.width===0||r.height===0||getComputedStyle(el).visibility==='hidden')continue;
            if(r.left< -2||r.right>innerWidth+2||el.matches('button,p')&&el.scrollWidth>el.clientWidth+3)
              errors.push((el.id||el.className||el.tagName)+' out');
            if (el.matches('button,input:not([type=checkbox]),select')&&(r.width<43||r.height<43)) errors.push((el.id||el.className||el.tagName)+' small');
          }
          return errors;
        });
        if([320,390,768,1024,1440,3840].includes(width)){
          await page.screenshot({path:join(out,state+'-'+width+'x'+height+'.png')});
          linting=true;
          const lint=await lintState(page);
          linting=false;
          await fs.writeFile(join(out,state+'-'+width+'.json'),JSON.stringify(lint));
        }
        report.push({state,width,height,issues});
        if(issues.length)console.warn(state,width,issues);
      }
      await page.setViewportSize({width:390,height:844});
      if(state==='book-reader')await page.waitForFunction(()=>document.querySelectorAll('#stage img').length===1);
      await fs.writeFile(join(out,'audit.json'),JSON.stringify(report));
      console.log('captured',state);
    }
    const print=await operator.newPage();
    async function sample(title,count) {
      await print.setContent('<!DOCTYPE html><html lang="ru"><meta charset="utf-8"><style>'+
        '@page{size:145mm 210mm;margin:0}body,h1,p{margin:0}article{padding:18mm;box-sizing:border-box;height:210mm;page-break-after:always;font:13pt/1.53 Georgia,serif;color:#3e3022;background:#fffaf0}article:last-child{page-break-after:auto}h1{font:normal 23pt Georgia;margin-bottom:12mm}p{margin-top:5mm}section{font:small-caps 10pt Georgia;letter-spacing:1mm;margin-bottom:12mm}</style>'+
        Array.from({length:count},(_,i)=>'<article><section>ЗИМНЯЯ ПОЧТА · '+(i+1)+'</section><h1>'+title+'</h1>'+
          '<p>Под старой елью Лиза нашла конверт. Внутри была карта леса, нарисованная синими чернилами. Тропинка на карте начиналась у крыльца и терялась там, где кончался лист.</p>'.repeat(3)+'</article>').join('')+'</html>');
      return print.pdf({printBackground:true,preferCSSPageSize:true});
    }
    const pdf=await sample('Письмо из леса',6);
    const select=buffer=>admin.locator('#book-ready-file').setInputFiles({name:'История.pdf',mimeType:'application/pdf',buffer});
    await capture(admin,'book-empty','#book-update');
    await select(pdf);
    await capture(admin,'book-selected','#book-update');
    if(before){ assert.deepEqual(errors,[]); return; }
    const update='admin/book/update', change='admin/book/gift';
    const adminRecord=async()=> (await post(operator,'admin/brief',book)).json();
    const owner=async()=> (await customer.request.get(origin+'/api/book-briefs/'+id)).json();
    const unavailable=async token=>post(visitor,'book-gift',{token},404);
    const getBook=async(token,expected=200)=> (await post(visitor,'book-gift',{token},expected)).json();
    const getPage=(token,page,revision,expected)=>post(visitor,'book-gift',{token,revision,page},expected);
    const issue=async(button='#publish-book')=>{
      const response=admin.waitForResponse(r=>r.url()===origin+'/api/admin/book/update',{timeout:150000});
      await admin.locator(button).click();
      let reply;
      try{reply=await response;}
      catch(error){console.error('Book publication stopped:',await admin.locator('#book-update-status').innerText());throw error;}
      assert.equal(reply.status(),200,'book upload');
      const record=await adminRecord();
      await admin.locator('#open-book-gift').waitFor();
      await admin.locator('main[aria-busy]').waitFor({state:'hidden'});
      return record;
    };
    assert(!await admin.locator('#book-gift-url').isVisible());
    const manual={...book,status:'ready',gift_url:'https://example.test/reader',version:0,pdf:pdf.toString('base64')};
    await post(operator,update,manual,400);
    await post(operator,update,{...manual,gift_url:origin+'/book-gift#bad'},400);
    await post(visitor,update,manual,404);
    await post(operator,update,manual,403,'https://outside.example.test');
    assert.equal((await adminRecord()).version,0);
    const binary=async body=>{
      const response=await operator.request.post(origin+'/api/admin/book/update',{headers:{Origin:origin,'Content-Type':'application/octet-stream'},data:body});
      assert.equal(response.status(),400);
    };
    await binary(Buffer.from([0,0,0,10,1]));
    const header=Buffer.from(JSON.stringify({...book,status:'ready',version:0,original:pdf.length,sizes:[8]}));
    const length=Buffer.alloc(4);length.writeUInt32BE(header.length);
    await binary(Buffer.concat([length,header,pdf,Buffer.from('not-jpeg')]));
    await select(Buffer.from('Not a PDF'));
    await admin.locator('#publish-book').click();
    await admin.locator('#book-update-status').filter({hasText:'Не удалось открыть PDF'}).waitFor();
    assert.equal((await adminRecord()).version,0);
    await capture(admin,'book-error','#book-update');
    await select(pdf);
    await admin.locator('#book-save-changes').click();
    await admin.locator('#book-update-status').filter({hasText:'Изменения сохранены'}).waitFor();
    assert.equal((await adminRecord()).has_pdf,1);
    assert.equal((await owner()).has_pdf,false);
    assert.equal((await owner()).gift_url,'');
    assert.equal((await sale()).state,'processing');
    const first=await issue();
    assert.equal(first.status,'ready');
    assert.equal(first.reader_pages,6);
    await waitFor(async()=> (await sale()).close_check==='succeeded');
    const beforeChanges=await sale();
    const url=new URL(first.gift_url),token=url.hash.slice(1);
    assert.equal(url.origin,origin);
    assert.equal(url.pathname,'/book-gift');
    assert.match(token,/^[a-zA-Z0-9_-]{43}$/);
    assert.equal((await owner()).gift_url,url.href);
    const pdfPath=origin+'/api/book-briefs/'+id+'/pdf';
    assert.deepEqual(await (await customer.request.get(pdfPath)).body(),pdf);
    assert.equal((await visitor.request.get(pdfPath)).status(),401);
    await capture(admin,'book-published','#book-update');
    await admin.locator('#send-book').click();
    await admin.locator('#book-mail-status').filter({hasText:'Письмо отправлено'}).waitFor();
    assert.equal((await adminRecord()).status,'sent');
    await post(visitor,change,{...book,action:'renew',version:2,confirm:true},404);
    await post(operator,change,{...book,action:'renew',version:first.version,confirm:true},409);
    await post(operator,change,{...book,action:'renew',version:first.version+1,confirm:false},400);
    await post(visitor,'book-gift',{token},403,'https://outside.example.test');
    await unavailable('');
    await unavailable('x'.repeat(43));
    const meta=await getBook(token);
    assert.deepEqual(meta,{count:6,revision:1});
    await getPage(token,0,1,400);
    await getPage(token,true,1,400);
    await getPage(token,7,1,400);
    await getPage(token,1,2,409);
    const image=await getPage(token,1,1);
    assert.equal(image.headers()['content-type'],'image/jpeg');
    assert.equal((await image.body()).readUInt16BE(0),0xffd8);
    await buyer.goto(origin+'/book?order='+id);
    await buyer.locator('#book-customer-pdf').waitFor();
    assert.equal(await buyer.locator('a[href*="/book-gift#"]').getAttribute('href'),url.href);
    const reader=await visitor.newPage();
    const ready=async page=>reader.waitForFunction(page=>document.querySelector('#jump')?.value===String(page)&&
      !document.querySelector('#stage')?.hasAttribute('aria-busy')&&document.querySelector('#stage img')?.naturalWidth>0,page);
    const visit=await reader.goto(url.href);
    assert.equal(visit.headers()['cache-control'],'no-store');
    assert.equal(visit.headers()['referrer-policy'],'no-referrer');
    await ready(1);
    await reader.locator('#next').tap();
    await ready(2);
    console.log('Issued book, mail, reader, navigation OK');
    if(process.env.BOOK_WEBKIT === '1') {
      const webkit = await require('playwright').webkit.launch();
      try {
        const mobile = await webkit.newPage({isMobile:true,hasTouch:true,locale:'ru-RU',viewport:{width:390,height:844}});
        mobile.setDefaultTimeout(18000);
        mobile.on('pageerror',err=>errors.push(err.message));
        await mobile.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():(errors.push('External request'),r.abort()));
        await mobile.goto(url.href);
        const shown=async n=>mobile.waitForFunction(p=>document.querySelector('#jump')?.value===String(p)&&
          !document.querySelector('#stage')?.hasAttribute('aria-busy')&&document.querySelector('#stage img')?.naturalWidth>0,n);
        await shown(1);
        await mobile.locator('#next').tap();await shown(2);
        await mobile.screenshot({path:join(out,'book-webkit-390x844.png')});
        await mobile.setViewportSize({width:320,height:480});
        await mobile.locator('#zoom').tap();await shown(2);
        assert(await mobile.locator('#stage').evaluate(e=>e.scrollWidth>e.clientWidth));
        await mobile.locator('#zoom').tap();await shown(2);
        await mobile.locator('#prev').tap();await shown(1);
        await mobile.screenshot({path:join(out,'book-webkit-320x480.png')});
        assert.equal(await mobile.evaluate(()=>document.documentElement.scrollWidth),320);
        console.log('WebKit: mobile guest link, zoom and turn at 320 and 390');
      } finally {await webkit.close();}
    }
    await capture(reader,'book-reader','main');

    await ready(2);
    assert.equal(await reader.locator('#stage img').count(),1);
    const touch=await visitor.newCDPSession(reader);
    const swipe=(type,x)=>touch.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x,y:385}]});
    await swipe('touchStart',310);await swipe('touchMove',90);await swipe('touchEnd',90);
    await ready(3);
    await reader.keyboard.press('ArrowLeft');await ready(2);
    await reader.keyboard.press('ArrowRight');await ready(3);
    await reader.locator('#zoom').tap();await ready(3);
    assert(await reader.locator('#stage').evaluate(e=>e.scrollWidth>e.clientWidth));
    await reader.locator('#zoom').tap();await ready(3);
    await reader.locator('#jump').fill('6');
    await reader.locator('#jump').press('Enter');await ready(6);
    assert(await reader.locator('#next').isDisabled());
    await reader.setViewportSize({width:1440,height:940});
    await reader.locator('#prev').click();await ready(4);
    assert.equal(await reader.locator('#stage img').count(),2);
    await reader.emulateMedia({reducedMotion:'reduce'});
    await reader.locator('#prev').click();await ready(2);
    assert.equal(await reader.evaluate(()=>document.getAnimations().length),0);
    const phone=await context({isMobile:true,hasTouch:true,viewport:{width:320,height:480}});
    const mini=await phone.newPage();
    await mini.goto(url.href);
    await mini.locator('#next').tap();
    await mini.locator('#stage img[alt^="Страница 2 "]').waitFor();
    assert.equal(await mini.evaluate(()=>document.documentElement.scrollWidth),320);
    await phone.close();
    const sql=(statement,params=[])=>JSON.parse(execFileSync(python,['-B','-c',[
      'import sqlite3,sys,json',
      'db=sqlite3.connect(sys.argv[1])',
      'with db: rows=db.execute(sys.argv[2],json.loads(sys.argv[3])).fetchall()',
      'print(json.dumps(rows))',
    ].join('\n'),join(data,'demo.sqlite3'),statement,JSON.stringify(params)],{encoding:'utf8'}));
    const deadline=()=>sql("SELECT placed,notified,expires FROM result_windows WHERE product='book' AND id=?",[id])[0];
    const expiry=deadline();
    assert(expiry[1] && expiry[2]>expiry[1]);
    const pages=process.argv.includes('--long') ? 300 : 7;
    async function illustrated(title,count){
      // Unique printed text, page numbers and a different raster header on
      // every page. All artwork is generated locally by an empty browser tab.
      await print.evaluate(({title,count})=>{
        const art=document.createElement('canvas'),ctx=art.getContext('2d');
        art.width=960;art.height=180;
        const frame=ctx.createImageData(art.width,art.height);
        let seed=213;
        for(let i=0;i<count;i++){
          for(let offset=0;offset<frame.data.length;offset+=4){
            seed=(seed*1664525+1013904223)>>>0;
            const x=offset/4%art.width,y=offset/(art.width*4);
            const shade=20*Math.sin(x/110+i/12)+22*Math.cos(y/61+i*.12)+(seed/4294967296-.5)*96;
            frame.data.set([112+shade,157+shade,158+shade,255],offset);
          }
          ctx.putImageData(frame,0,0);
          ctx.fillStyle='#efe4b6';ctx.beginPath();ctx.arc(103+(i%21)*25,88,45,0,Math.PI*2);ctx.fill();
          ctx.fillStyle='#4b6367';ctx.fillRect(0,148,960,32);
          const article=document.createElement('article');
          article.innerHTML='<section>ЗИМНЯЯ ПОЧТА · '+(i+1)+'</section><h1>'+title+'</h1>'+
            '<img style="width:100%" src="'+art.toDataURL('image/jpeg',.91)+'">'+
            '<p>На карте Лиза увидела дом под номером '+(i+1)+'. Ещё вчера на этом месте был чистый лист. Кто же ночью сумел нарисовать все эти окна?</p>'+
            '<p>Первым она заметила дом на углу. В его саду тянулись вверх липы. Каждая ветка держала совсем маленькую ладошку, а на ней сидел снегирь.</p>';
          if(i===0)document.body.replaceChildren();
          document.body.append(article);
        }
      },{title,count});
      const pdf=await print.pdf({printBackground:true,preferCSSPageSize:true});
      console.log('Illustrated PDF, bytes:',pdf.length);
      assert(pdf.length>=19*1024*1024 && pdf.length<=32*1024*1024);
      return pdf;
    }
    const updated=await (process.argv.includes('--long')?illustrated:sample)('Исправленное письмо',pages);
    await select(updated);
    admin.once('dialog',d=>d.accept());
    const revised=await issue('#book-save-changes');
    assert.equal(revised.gift_url,url.href);
    assert.equal(revised.reader_pages,pages);
    assert.equal(revised.status,'sent');
    await notify();
    assert.deepEqual(await getBook(token),{count:pages,revision:2});
    await getPage(token,1,1,409);
    const jpeg=await getPage(token,pages,2,200);
    assert((await jpeg.body()).length>3000);
    assert.deepEqual(await (await customer.request.get(pdfPath)).body(),updated);
    assert.deepEqual(expiry,deadline());
    await reader.locator('#next').click();
    await reader.locator('#status').filter({hasText:'Книга обновлена'}).waitFor();
    await reader.locator('#retry').click();
    await ready(2);
    await reader.keyboard.press('End');
    await ready(pages-pages%2);
    const pageStats=sql('SELECT count(*),sum(length(jpeg)),max(length(jpeg)) FROM book_gift_pages WHERE id=?',[id])[0];
    console.log('Replaced without restarting term',pageStats);
    // A replacement may not bypass rendering and leave out-of-date guest images.
    const save={...book,status:'sent',version:revised.version};
    await post(operator,update,{...save,pdf:pdf.toString('base64')},400);
    await post(operator,update,{...save,gift_url:'https://example.test/unmanaged'},400);
    const apply=async(button,action)=>{
      admin.once('dialog',d=>d.accept());
      const [res]=await Promise.all([
        admin.waitForResponse(r=>r.url()===origin+'/api/admin/book/gift'),
        admin.locator(button).click()
      ]);
      assert.equal(res.status(),200,action);
      await admin.locator('main[aria-busy]').waitFor({state:'hidden'});
      return res.json();
    };
    const rotated=await apply('#renew-book-gift','rotate');
    assert.notEqual(rotated.gift_url,url.href);
    const next=new URL(rotated.gift_url).hash.slice(1);
    await unavailable(token);await getPage(token,1,2,404);
    assert.equal((await getBook(next)).count,pages);
    await reader.reload();
    await reader.locator('#status').filter({hasText:'Ссылка отключена'}).waitFor();
    await capture(reader,'book-inactive','main');
    const off=await apply('#revoke-book-gift','revoke');
    assert.equal(off.gift_url,'');
    assert.equal((await owner()).gift_url,'');
    await unavailable(next);await getPage(next,1,2,404);
    assert.equal((await customer.request.get(pdfPath)).status(),200);
    await capture(admin,'book-revoked','#book-update');
    const renewed=await apply('#renew-book-gift','renew');
    assert.notEqual(renewed.gift_url,url.href);assert.notEqual(renewed.gift_url,rotated.gift_url);
    const newest=new URL(renewed.gift_url).hash.slice(1);
    assert.equal((await getBook(newest)).count,pages);
    assert.equal((await owner()).gift_url,renewed.gift_url);
    assert.deepEqual(expiry,deadline());
    assert.equal((await sale()).delivered,beforeChanges.delivered);
    assert.equal((await sale()).close_check,'succeeded');
    assert.equal((await fs.readdir(data)).filter(n=>n.startsWith('close-')).length,1);
    assert.equal((await fs.readdir(data)).filter(n=>n.startsWith('pay-')).length,1);
    assert.equal((await fs.readdir(data)).filter(n=>n.endsWith('.eml')).length,1);
    sql("UPDATE sales SET refund_started=1 WHERE id=?",[id]);
    await unavailable(newest);await getPage(newest,1,2,404);
    assert.equal((await customer.request.get(pdfPath)).status(),404);
    assert.equal((await customer.request.get(origin+'/api/book-briefs/'+id)).status(),404);
    const list=await (await customer.request.get(origin+'/api/book-briefs')).json();
    assert.equal(list.briefs.some(b=>b.id===id),false);
    await post(operator,change,{...book,action:'renew',version:renewed.version,confirm:true},409);
    sql("UPDATE sales SET refund_started=NULL WHERE id=?",[id]);
    sql("UPDATE result_windows SET expires=1 WHERE product='book' AND id=?",[id]);
    await unavailable(newest);await getPage(newest,1,2,404);
    assert.equal((await customer.request.get(pdfPath)).status(),404);
    await post(operator,'admin/book/pdf',book,404);
    console.log('Checked stale image rejection, link rotation, revoke, reissue, payment replay, refund and expiry.');
    assert.deepEqual(errors,[]);
    assert.deepEqual(report.filter(row=>row.issues.length),[]);
    assert(!(await fs.readdir(data)).includes('outbound-attempt'));
    console.log('Owned book gift checks passed.');
  }finally{
    await browser?.close();
    if(server.exitCode===null){server.kill();await once(server,'exit');}
    await fs.rm(data,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
