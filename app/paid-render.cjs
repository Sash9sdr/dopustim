// The shop template is trusted. Customer values are passed as structured data only.
'use strict';
const {chromium} = require('playwright');
const path = require('node:path');

async function run(job) {
  const browser = await chromium.launch({executablePath:process.env.DOPUSTIM_CHROMIUM || undefined,
    chromiumSandbox:true, args:['--disable-background-networking']});
  try {
    if (!job) return true;
    const {html,...data} = job;
    const hook = '  window.giftStudio = {';
    if (!html.includes(hook)) throw Error('Missing print template');
    const template = html.replace(hook, `
  window.renderSale = async ({input,photos,edited,id,crossword}) => {
    theme = issueSlugs.indexOf(input.edition);
    draft = {subject:input.subject,occasionType:input.occasionType};
    steps = questionnaireSteps(draft);
    const pics = [];
    for (const {jpeg,question} of photos) {
      const original = new Blob([fromBase64(jpeg)],{type:'image/jpeg'});
      const bitmap = await createImageBitmap(original,{imageOrientation:'from-image'});
      const {width,height} = bitmap;
      bitmap.close();
      pics.push({width,height,original,question});
    }
    const issue = await renderIssue(edited.answers,pics,()=>{},edited.horoscope,crossword);
    issue.saveId = id;
    return exportIssue(issue,input.edition);
  };
` + hook);
    const page = await browser.newPage({serviceWorkers:'block',reducedMotion:'reduce'});
    const origin = 'http://127.0.0.1';
    await page.route('**/*',route=>{
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/newspaper') return route.fulfill({contentType:'text/html; charset=utf-8',body:template});
      if (url.pathname === '/api/session') return route.fulfill({json:{email:null,demo:false}});
      if (/^\/assets\/storefront\/[a-f0-9]{64}\.(?:js|woff2?|ttf|webp|jpg|jpeg|png|svg)$/.test(url.pathname)) {
        return route.fulfill({path:path.join(__dirname,url.pathname)});
      }
      return route.abort();
    });
    await page.goto(origin+'/newspaper');
    return await page.evaluate(data=>window.renderSale(data),data);
  } finally { await browser.close(); }
}

(async()=>{
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  process.stdout.write(JSON.stringify(await run(JSON.parse(Buffer.concat(chunks).toString()))));
})().catch(err=>{console.error(err.name,err.stack?.split('\n').slice(1,4).join('\n'));process.exitCode=1;});
