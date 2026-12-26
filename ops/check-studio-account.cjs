// Real browser, loopback only. No account, payment or SMTP credentials.
'use strict';
const {withDemo,requestMail}=require('./check-guest-flow.cjs');
const {acceptTermsIfNeeded}=require('./legal-test-helper.cjs');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const phase=process.argv[2]||'after';
assert.match(phase,/^[a-z0-9-]+$/);
const dir=join('.local-data','responsive-audit','studio',phase);
const email='very-long-email-to-check-on-a-small-iphone@example.test';
const sizes=[320,390,768,1440];
withDemo(async(browser,origin,data)=>{
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  await fs.mkdir(dir,{recursive:true});
  const {WIDTHS,lintState}=await import('../tools/ui-audit/lint-state.mjs');
  const widths=process.env.MATRIX?[...new Set([...WIDTHS,479,481,599,601,639,640,641,719,721,799,801,879,880,881,899,900,901,959,961])]:sizes;
  const ctx=await browser.newContext({locale:'ru-RU',viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const errors=[];
  await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():(errors.push('external request'),r.abort()));
  ctx.on('page',p=>p.on('pageerror',err=>errors.push(err.message)));
  const p=await ctx.newPage();p.setDefaultTimeout(38000);p.setDefaultNavigationTimeout(100000);
  const cdp=await ctx.newCDPSession(p);
  const rows=[];
  const resize=(width,height=width===320?480:width<600?844:width===768?1024:960)=>cdp.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1,screenWidth:width,screenHeight:height});
  async function snapshot(name,scope,short=false){
    await p.locator(scope).first().waitFor();
    await p.evaluate(()=>document.fonts.ready);
    for(const w of short?sizes:widths){
      await resize(w);
      await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const issues=await p.evaluate(scope=>{
        const area=document.querySelector(scope), violations=[];
        if(document.documentElement.scrollWidth>innerWidth+1) violations.push('horizontal scroll');
        const controls=[...area.querySelectorAll('button, input, textarea, a[href], summary, label, h1, h2, p')].filter(e=>e.getClientRects().length&&!e.closest('[inert]'));
        for(const node of controls){
          const box=node.getBoundingClientRect();
          if(box.left< -2||box.right>innerWidth+2||node.scrollWidth>node.clientWidth+3 && node.clientWidth&&!node.matches('input,textarea')) violations.push((node.id||node.className||node.localName)+' outside');
        }
        return violations;
      },scope);
      const capture=sizes.includes(w);
      const lint=capture?await lintState(p):[];
      rows.push({name,w,issues,lint});
      if(capture){
        const shot=Buffer.from((await cdp.send('Page.captureScreenshot',{format:'png'})).data,'base64');
        assert.equal(shot.readUInt32BE(16),w);
        await fs.writeFile(join(dir,name+'-'+w+'.png'),shot);
      }
    }
    await resize(390);
    await fs.writeFile(join(dir,'audit.json'),JSON.stringify(rows));
    console.log(name,rows.filter(r=>r.name===name&&r.issues.length).length,'warnings');
  }
  await p.goto(origin+'/account',{waitUntil:'domcontentloaded'});await p.locator('#customer-email').waitFor();
  await snapshot('login','.account-shell');
  await p.locator('#customer-email').fill(email);
  await p.locator('form button[type=submit]').click();await p.locator('#customer-code').waitFor();
  const mail=JSON.parse(await fs.readFile(join(data,'demo-mail',createHash('sha256').update(email).digest('hex')+'.json'),'utf8'));
  await snapshot('code','.account-shell');
  await p.locator('#customer-code').fill(mail.code);await p.locator('form button[type=submit]').click();
  await p.locator('.orders-empty').waitFor();
  await snapshot('profile','.dashboard');
  await p.locator('.account-settings summary').click();await p.locator('#customer-autosave').waitFor();
  await snapshot('settings','.dashboard');
  await p.getByRole('button',{name:'Выйти',exact:true}).click();
  await p.locator('#customer-email').waitFor();
  await p.goto(origin+'/book?volume=chamber-of-secrets',{waitUntil:'domcontentloaded'});
  await snapshot('sheet-login','#account-dialog');
  const confirm=await requestMail(p,data,'editorial@example.test');
  await snapshot('sheet-code','#account-dialog');
  await p.locator('#account-code').fill(confirm.code);
  await p.locator('#account-code-form button[type=submit]').click();
  await acceptTermsIfNeeded(p,'#book-form',async()=>{
    await snapshot('permissions','#account-dialog');
    await p.locator('#account-rights-help summary').click();
    await snapshot('permissions-more','#account-dialog',true);
  });
  await snapshot('book-field','#book-workspace',true);
  assert.deepEqual(errors,[]);
  console.log('checks',rows.length,'flags',rows.filter(r=>r.issues.length).length);
  await ctx.close();
}).catch(e=>{console.error(e);process.exitCode=1;});
