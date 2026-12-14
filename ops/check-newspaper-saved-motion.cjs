// Run from the repository root with PYTHON and Playwright configured.
// A synthetic saved issue goes through openSavedIssue and the real browser reader.
// No provider, production account, uploads or credentials are required.
'use strict';
const assert = require('node:assert/strict');
const { withDemo } = require('./check-guest-flow.cjs');

async function scenario(browser, origin) {
  const ctx = await browser.newContext({
    viewport:{width:390,height:844}, locale:'ru-RU', reducedMotion:'reduce', serviceWorkers:'block'
  });
  await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(150000);
    await page.goto(origin+'/newspaper#archive', {waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.giftStudio && window.mountNewspaper);
    await page.evaluate(() => {
      // A tiny, locally generated cover. Inspect the motion descriptor at the
      // renderer boundary even in plain mode, where playback is unavailable.
      const sheet = document.createElement('canvas');
      sheet.width=420; sheet.height=594;
      const pen=sheet.getContext('2d');
      pen.fillStyle='#fff'; pen.fillRect(0,0,420,594);
      pen.fillStyle='#e32723'; pen.fillRect(110,80,200,200);
      const jpeg=sheet.toDataURL('image/jpeg').split(',')[1];
      const frame={x:110,y:80,w:200,h:200};
      // Only a nonempty payload is needed here: reduced motion uses the plain
      // reader and never decodes video. No codec or hardware dependency.
      const mp4=btoa('local synthetic video placeholder');
      const cover={jpeg,alt:'Cover',text:'Test cover'};
      window.syntheticIssue={title:'Motion QA',pdf:btoa('%PDF-1.4'),pages:[cover,{...cover,alt:'Back'}],
        videos:[{page:0,frame,mp4,width:420,height:594}]};
      const mount=window.mountNewspaper;
      window.mountNewspaper=function(host,pages,...rest){
        if (host.id==='gift-page') {
          const motion=pages[0].motionVideo;
          window.motionResult={grayscale:motion?.grayscale, hasVideo:motion?.file?.size>0, frame:pages[0].livingFrame};
        }
        return mount.call(this,host,pages,...rest);
      };
    });
    const results={};
    for (const theme of ['christmas','soviet-new-year','hogwarts']) {
      assert.equal(await page.evaluate(theme=>{
        window.motionResult=null;
        return window.giftStudio.openSaved({...window.syntheticIssue,theme});
      },theme),true);
      await page.locator('#gift-read').click();
      await page.waitForFunction(()=>window.motionResult);
      const result=await page.evaluate(()=>window.motionResult);
      console.log(theme,JSON.stringify(result));
      assert.ok(result.hasVideo);
      assert.deepEqual(result.frame,{x:110,y:80,w:200,h:200});
      results[theme]=result.grayscale;
      await page.locator('#gift-close').click();
      await page.locator('#gift-read').waitFor();
      await page.locator('#gift-close').click();
      await page.locator('#gift-workspace').waitFor({state:'hidden'});
    }
    assert.deepEqual(results, {christmas:false,'soviet-new-year':false,hogwarts:false},
      'Saved video must use the same color mode as the PDF and freshly generated reader');
  } finally { await ctx.close(); }
}

withDemo(scenario).catch(error=>{console.error(error);process.exitCode=1;});
