// Run with TEST_RU_WAV pointing at a short synthetic Russian WAV. No real microphone.
'use strict';
const fs=require('node:fs/promises');
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {createInterface}=require('node:readline');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {requestMail}=require('./check-guest-flow.cjs');
const {acceptTermsIfNeeded}=require('./legal-test-helper.cjs');
const report=resolve('.local-data/responsive-audit/studio/voice');
const python=process.env.PYTHON || '.venv/bin/python';
const model=process.env.TEST_RU_MODEL, wav=process.env.TEST_RU_WAV;
assert.ok(wav && model,'Supply a synthetic TEST_RU_WAV and TEST_RU_MODEL');
const children=[];
async function launch(args,env={}) {
  const proc=spawn(python,['-Bu',...args],{env:{...process.env,...env},stdio:['ignore','pipe','inherit']});
  children.push(proc);
  const lines=createInterface({input:proc.stdout});
  const ready=await Promise.race([once(lines,'line'),once(proc,'exit').then(([code])=>{throw Error('Local fixture exited '+code);})]);
  return ready[0];
}
(async()=>{
  const data=await fs.mkdtemp(join(tmpdir(),'ru-'));
  const sock=join(data,'speech.sock');
  let browser;
  try {
    await fs.mkdir(report,{recursive:true});
    const ready=await launch(['ops/voice/recognize.py','--socket',sock,'--model',model]);
    assert.equal(ready,'Ready');
    const origin=await launch(['ops/fixture-payments.py',data,'--simulate-sales'],{DOPUSTIM_DICTATION_SOCKET:sock});
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    const errors=[];
    browser=await chromium.launch({executablePath:process.env.CHROMIUM,args:[
      '--use-fake-device-for-media-stream','--use-file-for-fake-audio-capture='+resolve(wav),
      '--autoplay-policy=no-user-gesture-required']});
    const ctx=await browser.newContext({viewport:{width:390,height:844},locale:'ru-RU',serviceWorkers:'block',permissions:['microphone']});
    await ctx.route('**/*',route=>{
      const u=new URL(route.request().url());
      if (u.origin===origin) return route.continue();
      errors.push(u.origin);return route.abort();
    });
    let requests=0;
    ctx.on('request',req=>{if(req.url()===origin+'/api/voice/transcribe')requests++;});
    const page=await ctx.newPage();page.setDefaultTimeout(18000);
    page.on('pageerror',err=>errors.push(err.message));
    page.on('console',msg=>{if(msg.type()==='error')console.log(msg.text().slice(0,122));});
    async function shot(name){
      await page.screenshot({path:join(report,name+'.png')});
    }
    const test=async(status,body=Buffer.alloc(10),type='audio/wav',src=origin)=>{
      const r=await ctx.request.post(origin+'/api/voice/transcribe',{data:body,headers:{'Origin':src,'Content-Type':type}});
      assert.equal(r.status(),status,'unexpected status '+r.status()+' '+(await r.text()).slice(0,120));
    };
    for(const url of ['/','/account','/privacy','/gift','/admin','/account/workspace']){
      const r=await ctx.request.get(origin+url);
      assert.match(r.headers()['permissions-policy'],/microphone=\(\)/);
    }
    await test(401);
    const addr='vocals@example.test';
    for (const book of [true,false]){
      const kind=book?'book':'gift';
      const response=await page.goto(origin+(book?'/book?volume=chamber-of-secrets':'/newspaper#/issue/christmas/create'));
      assert.match(response.headers()['permissions-policy'],/microphone=\(self\)/);
      if(book){
        const msg=await requestMail(page,data,addr);
        await page.locator('#account-code').fill(msg.code);
        await page.locator('#account-code-form button[type=submit]').click();
      }
      await acceptTermsIfNeeded(page,'#'+kind+'-form',async()=>{
        await test(403);
        await page.locator('#account-voice-info').waitFor();
        await shot('permissions');
        assert.equal(await page.locator('#account-autosave').isChecked(),false);
      });
      if(book){
        await test(403,Buffer.alloc(10),'audio/wav','https://other.example.test');
        await test(415,Buffer.alloc(10),'text/plain');
        await test(400);
        await test(413,Buffer.alloc(90*32000+45));
        const silent=Buffer.alloc(32044);
        silent.write('RIFF');silent.writeUInt32LE(32036,4);silent.write('WAVEfmt ',8);
        silent.writeUInt32LE(16,16);silent.writeUInt16LE(1,20);silent.writeUInt16LE(1,22);
        silent.writeUInt32LE(16000,24);silent.writeUInt32LE(32000,28);silent.writeUInt16LE(2,32);
        silent.writeUInt16LE(16,34);silent.write('data',36);silent.writeUInt32LE(32000,40);
        await test(422,silent);
      }
      const root=page.locator('#'+kind+'-field');
      const control=root.locator('.gift-voice').first();
      for(let i=0;i<15;i++){
        await root.waitFor();
        if(await control.count() && await root.locator('textarea').count())break;
        const choice=root.locator('input[type=radio]').first();
        if(await choice.count())await choice.locator('..').click();
        for(const input of await root.locator('input[type=text]:visible,textarea:visible').all()){
          await input.fill(await input.getAttribute('inputmode')==='numeric'?'22':'Нина');
        }
        await page.locator('#'+kind+'-next').click();
        await page.waitForTimeout(330);
      }
      await control.waitFor();
      const input=root.locator('textarea:visible,input[type=text]:visible').first();
      const mic=control.locator('.gift-voice-button');
      const waitFor=async state=>{
        try {await control.locator('xpath=self::*[@data-state="'+state+'"]').waitFor({timeout:8000});}
        catch(e){throw Error(kind+' state '+state+': '+await control.innerText()+' '+errors.join('; '));}
      };
      await input.fill('Она помнит наш сад.');
      await shot(kind+'-idle');
      const prev=requests;
      await mic.click();await waitFor('recording');
      await control.locator('.voice-cancel').click();await waitFor('idle');
      assert.equal(await input.inputValue(),'Она помнит наш сад.');
      assert.equal(requests,prev);
      await mic.click();await waitFor('recording');
      await page.waitForTimeout(600);
      await shot(kind+'-recording');
      for(const width of [320,360,375,390,414,430,768,834,1024,1280,1440,1920,2560,3840,390]){
        await page.setViewportSize({width,height:width===320?480:844});
        assert.ok(await control.evaluate(c=>{
          const r=c.getBoundingClientRect();
          return r.width>=140&&r.right<=innerWidth+1&&r.left>=0&&document.documentElement.scrollWidth<=innerWidth+1
            &&[...c.querySelectorAll('button:not([hidden])')].every(b=>b.offsetWidth>=44&&b.offsetHeight>=44);
        }),kind+' '+width+' '+await control.evaluate(c=>JSON.stringify([c,...c.querySelectorAll('button:not([hidden])')].map(b=>[b.className,b.offsetWidth,b.offsetHeight,b.getBoundingClientRect().left]))));
      }
      await page.waitForTimeout(4700);
      const result=page.waitForResponse(r=>r.url().endsWith('/api/voice/transcribe'),{timeout:44000});
      await mic.click();
      const recorded=await result;
      assert.equal(recorded.status(),200,await recorded.text());
      await waitFor('idle');
      const value=await input.inputValue();
      assert.match(value,/^Она помнит наш сад\. /);
      assert.match(value,/бабуш|акварел|книг|летом|мор[ея]/i);
      console.log(kind,'speech decoded',value.length,'characters, automatic insertion verified');
      assert.equal(requests,prev+1);
      await shot(kind+'-text');
      await control.locator('.voice-undo').click();
      assert.equal(await input.inputValue(),'Она помнит наш сад.');
      await mic.click();await waitFor('recording');
      await page.keyboard.press('Escape');
      await waitFor('idle');
      assert.equal(requests,prev+1);
      assert.equal(await input.inputValue(),'Она помнит наш сад.');
      if(book){
        await ctx.grantPermissions([],{origin});
        await mic.click();await control.locator('[data-error]').waitFor();
        await shot('denied');
        await ctx.grantPermissions(['microphone'],{origin});
      }
    }
    assert.deepEqual(errors,[]);
    const files=await fs.readdir(data);
    assert.ok(!files.includes('outbound-attempt')&&!files.some(name=>/\.(wav|ogg|mp4|webm)$/i.test(name)));
    console.log('Both questionnaires OK. No external traffic or audio attachments.');
  }finally{
    await browser?.close();
    for(const p of children.reverse()){
      if(p.exitCode===null && !p.signalCode){const stop=once(p,'exit');p.kill();await stop;}
    }
    await fs.rm(data,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
