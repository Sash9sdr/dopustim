// Private creative mode, only the SMTP transport and media provider are fixtures.
'use strict';
const assert = require('node:assert/strict');
const {writeFile} = require('node:fs/promises');
const {join} = require('node:path');
const {withDemo,requestMail,fillQuestionnaire} = require('./check-guest-flow.cjs');
const {illustration} = require('./check-photo-layout.cjs');
const {acceptTermsIfNeeded} = require('./legal-test-helper.cjs');

withDemo(async (browser,origin,data)=>{
  const p = await browser.newPage({viewport:{width:390,height:844},locale:'ru-RU',reducedMotion:'reduce'});
  const errors = [];
  let videos = 0, downloads = 0, local = false;
  p.setDefaultTimeout(18000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('response',async r=>{
    const url = new URL(r.url());
    if (url.pathname === '/api/text-edit') local = (await r.json()).local;
    if (url.pathname.startsWith('/api/photo-generations/') && r.ok()) {
      if (r.request().method()==='POST') videos++;
      if (url.pathname.endsWith('/video')) downloads++;
    }
    if (url.pathname.startsWith('/api/payments')) errors.push('checkout');
  });
  await p.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  await p.goto(origin+'/newspaper#/issue/christmas/create');
  assert.equal((await (await p.request.get(origin+'/api/session')).json()).creativePreview,true);
  const clip = await p.evaluate(async()=>{
    const canvas = document.createElement('canvas');
    canvas.width=canvas.height=120;
    const pen = canvas.getContext('2d');
    const stream = canvas.captureStream(12);
    const rec = new MediaRecorder(stream,{mimeType:'video/mp4'});
    const chunks = [];
    rec.ondataavailable = e=>chunks.push(e.data);
    const done = new Promise(resolve=>rec.onstop=resolve);
    rec.start();
    for(let i=0;i<6;i++) {
      pen.fillStyle=i%2?'#654':'#eed';
      pen.fillRect(0,0,120,120);
      await new Promise(resolve=>setTimeout(resolve,95));
    }
    rec.stop();
    await done;
    stream.getTracks().forEach(t=>t.stop());
    return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
  });
  await writeFile(join(data,'test.mp4'),Buffer.from(clip));
  const mail = await requestMail(p,data,'creative@example.test');
  await p.locator('#account-code').fill(mail.code);
  await p.locator('#account-code-form button[type=submit]').click();
  await acceptTermsIfNeeded(p,'#gift-form');
  let uploaded = false;
  await fillQuestionnaire(p,false,async field=>{
    if (uploaded) return;
    await field.locator('input[type=file]').setInputFiles(await illustration(p,900,740,true));
    await field.locator('.gift-question-photo img').waitFor();
    uploaded = true;
  });
  assert(uploaded);
  assert.match(await p.locator('#gift-edit-mode').innerText(),/Polza.ai/);
  await p.locator('#gift-build').click();
  await p.waitForURL(u=>u.searchParams.has('order'),{timeout:75000});
  assert.equal(local,true);
  assert.equal(videos,1,'local text must not suppress the authorized preview video');
  assert.equal(downloads,1);
  const id = new URL(p.url()).searchParams.get('order');
  const order = await (await p.request.get(origin+'/api/orders/'+id)).json();
  assert.equal(Buffer.from(order.pdf,'base64').subarray(0,5).toString(),'%PDF-');
  assert(order.pages.length>=4);
  assert.deepEqual(Buffer.from(order.videos[0].mp4,'base64'),Buffer.from(clip));
  await p.reload();
  await p.locator('#gift-read').click();
  await p.locator('#gift-reader-title').waitFor();
  assert.equal(videos,1);
  assert.deepEqual(errors,[]);
  console.log('Private login, local copy, animated photo, PDF and saved reader OK. No checkout.');
},{creativeFixture:true}).catch(e=>{console.error(e);process.exitCode=1;});
