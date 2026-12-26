// Isolate the closed-view page on a random loopback port. No access to mail, accounts or orders.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {chromium}=require('playwright');

const setup=`
import os,runpy,sys,tempfile,threading
from pathlib import Path
os.environ.clear()
os.environ.update(NEWSPAPER_SMTP_FROM='test@example.test', NEWSPAPER_SMTP_HOST='localhost.invalid')
sys.path.insert(0,str(Path('app').resolve()))
a=runpy.run_path('app/start-site.py')
with tempfile.TemporaryDirectory() as d, a['SiteServer'](0,Path(d),a['PUBLIC_STOREFRONT_ORIGIN'],False) as site:
    assert site.storefront_access
    site.host_header='127.0.0.1:'+str(site.server_port)
    site.origin='http://'+site.host_header
    t=threading.Thread(target=site.serve_forever)
    t.start()
    try:
        print(site.origin,flush=True)
        sys.stdin.readline()
    finally:
        site.shutdown()
        t.join()
`;
(async()=>{
 const {WIDTHS,lintState,loopback}=await import('../tools/ui-audit/lint-state.mjs');
 const audit=join('.local-data','responsive-audit','studio','private-notice');
 await fs.mkdir(audit,{recursive:true});
 const python=spawn(process.env.PYTHON||'python3',['-B','-c',setup],{stdio:['pipe','pipe','inherit']});
 const done=once(python,'exit');
 let b;
 try{
  const origin=loopback(await Promise.race([once(python.stdout,'data').then(([s])=>s.toString().trim()),done.then(()=>{throw Error('Local server failed')})]));
  b=await chromium.launch(process.env.CHROMIUM?{executablePath:process.env.CHROMIUM}:{});
  const c=await b.newContext({locale:'ru-RU',serviceWorkers:'block'}), pg=await c.newPage(), issues=[], lint=[], unexpected=[];
  await c.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():(unexpected.push('request'),r.abort()));
  pg.on('pageerror',()=>unexpected.push('script'));
  const info=pg.locator('#privacy'), summary=info.locator('summary');
  await pg.goto(origin);
  assert.match(await pg.locator('#cookie-info').innerText(),/12 часов/);
  assert.equal(await info.evaluate(e=>e.open),false);
  for(const w of WIDTHS){
   const h=w<=360?480:w<640?844:920;
   await pg.setViewportSize({width:w,height:h});
   await pg.emulateMedia({reducedMotion:w%2?'reduce':'no-preference'});
   for(const visible of [false,true]){
    if(visible){await summary.focus();await pg.keyboard.press('Enter')}
    assert.equal(await info.evaluate(e=>e.open),visible);
    await pg.evaluate(()=>window.scrollTo(0,0));
    const out=await pg.evaluate(()=>{
      const a=[]; if(document.documentElement.scrollWidth>innerWidth+1)a.push('page overflow');
      for(const x of document.querySelectorAll('input:not([type=hidden]),label,h1,p,button,a,summary')){
        if(!x.getClientRects().length)continue;
        const r=x.getBoundingClientRect();
        if(r.left<0||r.right>innerWidth+1||r.top<0||x.clientWidth&&x.scrollWidth>x.clientWidth+1)a.push(x.localName);
        if(['BUTTON','INPUT','SUMMARY'].includes(x.tagName)&&r.height<43)a.push('hit area');
      }
      return a;
    });
    if(out.length)issues.push([w,visible,out]);
    if([320,390,1440].includes(w)){
      await pg.evaluate(()=>Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{}))));
      lint.push([w,visible,await lintState(pg)]);
      await pg.screenshot({path:join(audit,(visible?'open-':'gate-')+w+'.png'),fullPage:true});
    }
    if(visible)await summary.click();
   }
  }
  for(const h of [559,560,561]){
    await pg.setViewportSize({width:320,height:h});
    assert.ok(await pg.locator('button').evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight));
  }
  for(const slug of ['/privacy','/cookies']){
    await pg.goto(origin+slug);
    assert.ok(await info.evaluate(e=>e.open));
    assert.match(await info.innerText(),/__Host-dopustim_view/);
    await summary.click();
    assert.equal(await info.evaluate(e=>e.open),false);
  }
  await pg.locator('#view-code').fill('invalid-local');
  await pg.locator('button').click();
  await pg.getByRole('alert').waitFor();
  assert.ok(await info.evaluate(e=>e.open));
  assert.deepEqual(await c.cookies(),[]);
  assert.equal(await pg.evaluate(()=>localStorage.length+sessionStorage.length),0);
  await fs.writeFile(join(audit,'inspection.json'),JSON.stringify({issues,lint},null,2));
  assert.deepEqual(unexpected,[]);
  assert.deepEqual(issues,[]);
  console.log('Private notice',WIDTHS.length,'widths, open/closed, keyboard, login error, anonymous privacy & cookie access. Lint',lint.map(x=>x[2].length));
 }finally{
  python.stdin.end('\n');
  if(b)await b.close();
  await done;
 }
})().catch(err=>{console.error(err);process.exitCode=1;});
