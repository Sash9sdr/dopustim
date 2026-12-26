// Real renderer, real local speech path if TEST_RU_* are set, disposable accounts only.
'use strict';
const fs=require('node:fs/promises');
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {spawn,execFileSync}=require('node:child_process');
const {once}=require('node:events');
const {createInterface}=require('node:readline');
const assert=require('node:assert/strict');
const pw=require('playwright');
const {requestMail,fillQuestionnaire}=require('./check-guest-flow.cjs');
const {checkMaterials}=require('./legal-test-helper.cjs');
const python=process.env.PYTHON || '.venv/bin/python';
const model=process.env.TEST_RU_MODEL, wav=process.env.TEST_RU_WAV;
const engine=process.argv[2]||'chromium';
assert.ok(['chromium','webkit'].includes(engine));
const output=resolve('.local-data/responsive-audit/studio/preview-'+engine);
const children=[];
async function launch(args){
  const child=spawn(python,['-Bu',...args],{stdio:['ignore','pipe','inherit']});
  children.push(child);
  const lines=createInterface({input:child.stdout});
  const ready=await Promise.race([once(lines,'line'),once(child,'exit').then(()=>{throw Error('Test server stopped');})]);
  return ready[0];
}
(async()=>{
  let browser;
  const data=await fs.mkdtemp(join(tmpdir(),'forms-test-'));
  const sock=join(data,'speech.sock');
  try{
    await fs.mkdir(output,{recursive:true});
    if(model && wav)assert.equal('Ready',await launch(['ops/voice/recognize.py','--socket',sock,'--model',model]));
    const origin=await launch(['ops/fixture-form-preview.py',data]);
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    console.log('Private rehearsal fixture ready');
    browser=await pw[engine].launch(engine==='chromium'?{executablePath:process.env.CHROMIUM}:{});
    const ctx=await browser.newContext({locale:'ru-RU',serviceWorkers:'block',viewport:{width:390,height:844},hasTouch:true,isMobile:true,deviceScaleFactor:1});
    const errors=[],posts=[];
    await ctx.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.origin!==origin){errors.push(u.origin);return route.abort();}
      if (route.request().method()==='POST')posts.push(u.pathname);
      return route.continue();
    });
    const p=await ctx.newPage();p.setDefaultTimeout(30000);p.setDefaultNavigationTimeout(90000);
    p.on('pageerror',err=>errors.push(err.message));
    const shot=async label=>p.screenshot({path:join(output,label+'.png')});
    const get=path=>p.goto(origin+path,{waitUntil:'domcontentloaded'});
    const api=async(path,data,expected)=>{
      const r=await ctx.request.fetch(origin+'/api/'+path,{method:data?'POST':'GET',headers:{Origin:origin},data});
      assert.equal(r.status(),expected,path+' '+r.status());return r.json();
    };
    console.log('Local browser ready');
    const session=await api('session',null,200);
    assert.ok(session.formPreview && !session.registration && !session.intake && !session.payments && !session.checkout);
    assert.equal(!!session.dictation,!!(model && wav));
    await api('login/request',{email:'unlisted@example.test'},200);
    assert.deepEqual(await fs.readdir(join(data,'demo-mail')),[]);
    await api('orders',{},403);await api('book-briefs',{},403);
    await api('payments',{},404);await api('admin/session',null,404);
    await get('/book?volume=chamber-of-secrets');
    await p.locator('#account-email').waitFor();
    await shot('signin');
    const mail=await requestMail(p,data,'preview@example.test');
    await p.locator('#account-code').fill(mail.code);
    await p.locator('#account-code-form button[type=submit]').tap();
    await p.locator('#account-agreement').waitFor();
    await p.waitForTimeout(300);
    await shot('terms');
    assert.equal(await p.locator('#account-autosave').isChecked(),false);
    await checkMaterials(p);
    await p.locator('#account-accept-terms').tap();
    await api('orders',{},403);await api('book-briefs',{},403);await api('payments',{},404);
    await api('text-edit',{},403);await api('photo-generations/dummy',{},403);
    await api('admin/newspapers',{},404);
    for(const book of [true,false]){
      const kind=book?'book':'gift';
      if(!book)await get('/newspaper#/issue/christmas/create');
      const root=p.locator('#'+kind+'-field');
      await root.waitFor();await p.waitForTimeout(360);
      await shot(kind+'-first');
      if(model && wav){
        for(let i=0;i<18;i++){
          if(await root.locator('.gift-voice').count() && await root.locator('textarea').count())break;
          const choice=root.locator('input[type=radio]').first();
          if(await choice.count())await choice.locator('..').tap();
          for(const input of await root.locator('input[type=text]:visible,textarea:visible').all()){
            await input.fill(await input.getAttribute('inputmode')==='numeric'?'22':'Нина');
          }
          await p.locator('#'+kind+'-next').tap();await p.waitForTimeout(380);
        }
        const field=root.locator('textarea').first(),mic=root.locator('.gift-voice-button').first();
        await field.fill('Однажды на даче.');
        const simulated=await p.evaluate(recording=>{
          // Keep the stub on the navigator. In WebKit, wrapper objects can be
          // recreated after a GC pass, including the native MediaDevices object.
          async function syntheticAudio(){
            const context=new AudioContext();
            window.rehearsalAudio=context;
            const dest=context.createMediaStreamDestination();
            const source=context.createBufferSource();
            await context.resume();
            source.buffer=await context.decodeAudioData(Uint8Array.from(atob(recording),c=>c.charCodeAt(0)).buffer);
            source.loop=true;
            source.connect(dest);source.start();
            return dest.stream;
          }
          Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:syntheticAudio},configurable:true});
          return navigator.mediaDevices.getUserMedia===syntheticAudio;
        },await fs.readFile(wav,'base64'));
        assert.equal(simulated,true);
        await mic.tap();
        try{
          await root.locator('.gift-voice[data-state=recording]').waitFor({timeout:11500});
        }catch(e){
          await shot(kind+'-mic-problem');
          console.error('Recorder diagnostics',await p.evaluate(()=>({
            status:document.querySelector('.gift-voice')?.innerText,
            trusted:isSecureContext,
            devices: !!navigator.mediaDevices,
            recorder:typeof MediaRecorder,
            offline:typeof OfflineAudioContext,
            context:window.rehearsalAudio?.state,
            hidden:document.hidden,
            formats:['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].map(m=>window.MediaRecorder?.isTypeSupported?.(m)),
          })), errors);
          throw e;
        }
        await p.waitForTimeout(2350);await shot(kind+'-record');
        const resp=Promise.race([p.waitForResponse(r=>r.url().endsWith('/api/voice/transcribe'),{timeout:55000}),root.locator('.gift-voice-status[data-error]').first().waitFor({timeout:56000}).then(async()=>{throw Error(await root.locator('.gift-voice-status[data-error]').first().innerText());})]);
        await mic.tap();
        const result=await resp;
        assert.equal(result.status(),200);
        await root.locator('.voice-undo:visible').first().waitFor();
        assert.match(await field.inputValue(),/бабуш|акварел|книг|летом|мор[ея]/i);
        await shot(kind+'-result');
        await root.locator('.voice-undo:visible').first().tap();
        assert.equal(await field.inputValue(),'Однажды на даче.');
      }else assert.equal(await root.locator('.gift-voice').count(),0);
      await fillQuestionnaire(p,book);
      const review=p.locator('#'+kind+'-review');
      if (book) await review.locator('#book-terms-detail summary').tap();
      assert.match(await review.innerText(),/заказ не будет создан/);
      const done=p.locator(book?'#book-save':'#gift-build');
      assert.match(await done.innerText(),/Завершить просмотр/);
      await p.waitForTimeout(360);await shot(kind+'-review');
      await done.tap();await p.waitForURL(origin+'/#gifts');
      console.log(engine,kind,'rehearsal complete');
    }
    assert.equal((await api('orders',null,200)).orders.length,0);
    assert.equal((await api('book-briefs',null,200)).briefs.length,0);
    assert.deepEqual(posts.filter(path=>!['/api/login/request','/api/login/verify','/api/legal','/api/voice/transcribe','/api/crossword'].includes(path)),[]);
    assert.deepEqual(errors,[]);
    execFileSync(python,['-B','-c',[
      'import sqlite3,sys','db=sqlite3.connect(sys.argv[1])',
      'for table in ("orders","book_briefs","book_sources","video_jobs"): assert not db.execute("SELECT COUNT(*) FROM "+table).fetchone()[0]',
      'assert db.execute("SELECT COUNT(*) FROM customers").fetchone()[0]==1',
      // Throttling counts both attempts. Only the allowlisted login can reserve mail.
      'assert db.execute("SELECT COUNT(*) FROM sends").fetchone()[0]==2',
      'assert db.execute("SELECT COUNT(*) FROM mail_budget").fetchone()[0]==1',
      'assert not db.execute("SELECT 1 FROM challenges WHERE email=?",("unlisted@example.test",)).fetchone()',
    ].join('\n'),join(data,'form-preview.sqlite3')]);
    assert.ok(!(await fs.readdir(data)).includes('outbound-attempt'));
    console.log('Private test passed, only one authorized account, no orders, external API, payments or emails');
  }finally{
    await browser?.close();
    for(const child of children.reverse()){
      if(child.exitCode===null && !child.signalCode){const stop=once(child,'exit');child.kill();await stop;}
    }
    await fs.rm(data,{recursive:true,force:true});
  }
})().catch(err=>{console.error(err);process.exitCode=1;});
