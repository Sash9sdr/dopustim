'use strict';
// Loopback demo only. Telegram is mocked at the admin API boundary.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {chromium,webkit}=require('playwright');
const useWebkit=process.argv.includes('--webkit');
const before=process.argv.includes('--before');
// Playwright injects a temporary stylesheet per screenshot in WebKit.
// Capture and lint in Chrome, then verify the same states under strict CSP in WebKit.
const capture=!useWebkit&&!process.argv.includes('--no-capture');
const dir='.local-data/responsive-audit/telegram'+(useWebkit?'/webkit':'');
const widths=[320,358,359,360,375,390,414,430,478,479,480,718,719,720,768,834,1022,1023,1024,1280,1440,1920,2560,3840];
(async()=>{
  await fs.mkdir(dir,{recursive:true});
  const data=await fs.mkdtemp(join(dir,'demo-'));
  const server=spawn(process.env.PYTHON||'.venv/bin/python',['-Bu','ops/fixture-payments.py',data],{stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    const origin=String(await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('fixture failed');})])).trim();
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await (await fetch(origin+'/api/session',{redirect:'error'})).json()).checkout,'local');
    browser=useWebkit?await webkit.launch({executablePath:process.env.WEBKIT}):await chromium.launch(process.env.CHROMIUM?{executablePath:process.env.CHROMIUM}:{channel:'chrome'});
    const ctx=await browser.newContext({viewport:{width:390,height:844}});
    const page=await ctx.newPage(), requests=[], errors=[], report=[];
    page.setDefaultTimeout(7500);
    page.on('pageerror',e=>errors.push(e.message));
    const bot='PrivateNotificationsDemoBot', link='https://t.me/'+bot+'?start=local_123-abc';
    let status={connected:false,pending:0,failed:false,bot:''}, error='', invalid=false, linting=false;
    const token='example-local-only-never-use-for-network';
    const lint=before||useWebkit?'':await fs.readFile(require.resolve('@yitec/renderlint/analyzer'),'utf8');
    page.on('console',m=>{if(!linting&&/Content Security Policy/i.test(m.text())) errors.push('CSP '+m.text().slice(0,170));});
    await ctx.route('**/*',async r=>{
      const url=new URL(r.request().url());
      if(url.origin!==origin){errors.push('external navigation');return r.abort();}
      if(url.pathname!=='/api/admin/telegram')return r.continue();
      assert.equal(r.request().method(),'POST');
      const body=r.request().postDataJSON();
      requests.push(body.action);
      if(body.action==='begin')assert.equal(body.token,token);
      else assert.deepEqual(Object.keys(body),['action']);
      if(error)return r.fulfill({status:400,json:{error}});
      if(body.action==='begin'){
        if(invalid)return r.fulfill({json:{bot,link:'https://t.me.example.test/'+bot+'?start=fake'}});
        status={...status,bot,link};
        return r.fulfill({json:{bot,link}});
      }
      if(body.action==='confirm')status={bot,connected:true,pending:0,failed:false};
      if(body.action==='disconnect')status={bot:'',connected:false,pending:0,failed:false};
      return r.fulfill({json:status});
    });
    const sel=id=>page.locator('#'+id), click=id=>sel(id).click();
    const open=()=>click('telegram-open');
    async function audit(state) {
      for(const width of widths) {
        const height=width===320?480:width===360?540:width<719?844:940;
        await page.setViewportSize({width,height});
        const issues=await page.evaluate(()=>{
          const errors=[], box=document.querySelector('dialog[open]');
          if(document.documentElement.scrollWidth>innerWidth+1)errors.push('overflow');
          if(box && (box.scrollWidth>box.clientWidth+1 || box.offsetHeight>innerHeight))errors.push('dialog');
          const nodes=(box||document.querySelector('#statistics .title-row')).querySelectorAll('button,a,input,h2,h3,p');
          for(const node of nodes) {
            const r=node.getBoundingClientRect();
            if(!r.width||!r.height)continue;
            if(r.left<0||r.right>innerWidth+1||!node.matches('input')&&node.scrollWidth>node.clientWidth+2)errors.push(node.id+' overflow');
            if(node.matches('button,input,.button')&&(r.width<43||r.height<43))errors.push(node.id+' target');
          }
          return errors;
        });
        report.push({state,width,height,issues});
        if(issues.length)console.log(state,width,issues);
        if(capture && [320,390,1440].includes(width)) {
          await page.screenshot({caret:'initial',path:join(dir,state+'-'+width+'x'+height+'.png')});
          if(lint){
            linting=true;
            if(!await page.evaluate(()=>!!window.__renderlint))await page.evaluate(lint);
            const result=await page.evaluate(()=>window.__renderlint.analyze({noScroll:true,restoreScroll:true}));
            assert.deepEqual(result.errors,[]);
            await fs.writeFile(join(dir,state+'-'+width+'.json'),JSON.stringify(result.issues));
            linting=false;
          }
        }
      }
      await page.setViewportSize({width:390,height:844});
      await fs.writeFile(join(dir,before?'before.json':'audit.json'),JSON.stringify(report));
      console.log(state, widths.length, 'widths');
    }
    await page.goto(origin+'/account/workspace');
    assert.equal(await sel('telegram-open').count(),0);
    await ctx.addCookies([{name:'dopustim_admin',value:'x'.repeat(43),url:origin}]);
    await page.reload();
    await page.locator('main:not([aria-busy]) #stats-products h3').first().waitFor();
    await audit(before?'before':'overview');
    if(before)return;
    assert.deepEqual(requests,[]);
    await check();
    assert.deepEqual(errors,[]);
    assert.deepEqual(report.filter(row=>row.issues.length),[]);
    console.log('Telegram UI OK',report.length,'checks');
    async function check(){
      const input=sel('telegram-token'), dialog=sel('telegram');
      const wait=async()=>page.locator('#telegram[open]:not([aria-busy])').waitFor();
      const send=async id=>{await click('telegram-'+id);await wait();};
      const setup=async()=>{await open();await wait();};
      const close=async()=>{await click('telegram-close');await dialog.waitFor({state:'hidden'});};
      const warning=async()=>{await sel('telegram-error').waitFor();assert.ok((await sel('telegram-error').textContent()).length>0);};
      error='telegram_disabled';
      await setup();await warning();
      assert.equal(await input.isVisible(),false);
      error='';await send('refresh');await input.waitFor();
      assert.equal(await input.getAttribute('type'),'password');
      assert.equal(await input.getAttribute('autocomplete'),'off');
      await audit('empty');
      await send('begin');await warning();
      assert.deepEqual(requests,['status','status']);
      await input.fill(token);
      assert.deepEqual(requests,['status','status']);
      await audit('filled');
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
      await page.waitForFunction(()=>!document.getElementById('telegram-token').value);
      await setup();
      for(error of ['telegram_token','telegram_webhook','telegram_busy','telegram_unavailable']){
        await input.fill(token);await send('begin');await warning();
        assert.equal(await input.inputValue(),'');
        if(error==='telegram_webhook')await audit('bad-token');
      }
      error='';invalid=true;
      await input.fill(token);await send('begin');await warning();
      assert.equal(await sel('telegram-link').getAttribute('href'),null);
      invalid=false;await close();await setup();
      const begin=async()=>{
        await input.fill(token);await send('begin');
        assert.equal(await input.inputValue(),'');
        assert.equal(await sel('telegram-link').getAttribute('href'),link);
        assert.equal(await sel('telegram-link').getAttribute('target'),'_blank');
        assert.ok(!await page.evaluate(t=>JSON.stringify([localStorage,sessionStorage,document.body.innerText]).includes(t),token));
      };
      await begin();
      await audit('pair');
      await page.reload();await sel('telegram-open').waitFor();await setup();
      assert.equal(await sel('telegram-link').getAttribute('href'),link);
      error='telegram_expired';await send('confirm');await warning();await input.waitFor();
      error='';await begin();
      error='telegram_wait';await send('confirm');await warning();await audit('wait');
      error='telegram_blocked';await send('confirm');await warning();
      error='';await send('confirm');await sel('telegram-active').waitFor();
      assert.equal(await sel('telegram-link').getAttribute('href'),null);
      assert.match(await dialog.innerText(),/\/orders/);
      await audit('active');
      status.failed=true;status.pending=3;
      await send('refresh');await warning();
      assert.match(await sel('telegram-queue').innerText(),/3/);
      await audit('queue');
      page.once('dialog',d=>d.dismiss());await send('stop');
      assert.equal(requests.includes('disconnect'),false);
      page.once('dialog',d=>d.accept());await send('stop');await input.waitFor();
      assert.equal(requests.filter(a=>a==='disconnect').length,1);
      await close();
      for(const height of [539,540,541]) {
        await page.setViewportSize({width:320,height});
        await setup();await input.fill(token);await send('begin');await sel('telegram-link').waitFor();
        await send('confirm');await sel('telegram-active').waitFor();
        page.once('dialog',d=>d.accept());await send('stop');await input.waitFor();await close();
      }
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.setViewportSize({width:320,height:480});
      await click('work-refresh');await page.locator('main:not([aria-busy])').waitFor();
      await setup();await begin();await send('confirm');await sel('telegram-active').waitFor();
      await close();
      await click('nav-books');await sel('book-queue').waitFor();
      await click('nav-stats');await sel('statistics').waitFor();
      await setup();await sel('telegram-active').waitFor();await close();
    }
  } finally {
    await browser?.close();
    if(server.exitCode===null){server.kill();await once(server,'exit');}
    await fs.rm(data,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
