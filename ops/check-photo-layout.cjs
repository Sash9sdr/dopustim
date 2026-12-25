const {acceptTermsIfNeeded} = require('./legal-test-helper.cjs');
const assert = require('node:assert/strict');
const { mkdir, writeFile, mkdtemp } = require('node:fs/promises');
const { join } = require('node:path');
const { withDemo, requestMail } = require('./check-guest-flow.cjs');

const slugs = ['christmas', 'soviet-new-year', 'hogwarts'];
const suites = require('./photo-layout-cases.json');
const sizes = Object.assign({}, ...Object.values(suites));

// Example: node ops/check-photo-layout.cjs 2 slim,lines  (or: all full).
function selection(theme='all', suite='standard') {
  const themes = theme==='all' ? [0,1,2] : [slugs.includes(theme) ? slugs.indexOf(theme) : Number(theme)];
  const cases = suite==='full' ? Object.keys(sizes)
    : Object.hasOwn(suites,suite) ? Object.keys(suites[suite]) : suite.split(',');
  assert.ok(themes.every(n=>slugs[n]),'Choose all, a theme slug or 0, 1, 2');
  assert.ok(cases.every(k=>Object.hasOwn(sizes,k)),'Unknown case: '+suite);
  return {themes,cases:[...new Set(cases)]};
}

async function illustration(page, width, height, story) {
  const image = await page.evaluate(({width,height,story})=>{
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const pen = canvas.getContext('2d');
    pen.fillStyle = story ? '#44613f' : '#355774';
    pen.fillRect(0,0,width,height);
    const radius = Math.min(width,height)*.12;
    for (const x of width>height ? [radius,width-radius] : [radius]) {
      pen.fillStyle = '#c8ae8b';
      pen.beginPath();
      pen.arc(x,height*.38,radius,0,2*Math.PI);
      pen.fill();
      pen.fillStyle = '#937141';
      pen.fillRect(x-radius,height*.38+radius,radius*2,height*.43);
    }
    // Opposite corners must survive in both the print file and the online page.
    pen.fillStyle = story ? '#00ff00' : '#ff00ff';
    pen.fillRect(0,0,width*.12,height*.12);
    pen.fillStyle = story ? '#ff8800' : '#00ffff';
    pen.fillRect(width*.88,height*.88,width*.12,height*.12);
    return canvas.toDataURL('image/png').split(',')[1];
  },{width,height,story});
  return {name:'illustration.png',mimeType:'image/png',buffer:Buffer.from(image,'base64')};
}

async function issue(browser,origin,data,output,theme,kind,dimensions) {
  const context = await browser.newContext({reducedMotion:'reduce'});
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
  try {
    const page = await context.newPage();
    page.on('console', message => { if (message.type()==='error') console.error(message.text()); });
    // The guest-flow suite already tests the animated catalogue. Enter the
    // same questionnaire directly so transitions cannot race the selected style.
    page.setDefaultTimeout(60000);
    await page.goto(origin+'/newspaper#/issue/'+slugs[theme]+'/create',{waitUntil:'domcontentloaded'});
    const edge = ['short','long'].includes(kind);
    const crowd = kind==='crowd';
    const mail = await requestMail(page,data,kind+theme+'@example.test');
    await page.locator('#account-code').fill(mail.code);
    await page.locator('#account-code-form button[type=submit]').click();
    await acceptTermsIfNeeded(page, '#gift-form');
    const review = page.locator('#gift-review');
    const field = page.locator('#gift-field');
    for (let step=0;step<25 && !await review.isVisible();step++) {
      await field.waitFor();
      const heading = await page.locator('#gift-heading').innerText();
      const choices = field.locator('input[type=radio]');
      const choice = choices.nth((kind==='group' || crowd) && step===0 ? 1 : 0);
      if (await choices.count()) await choice.locator('..').click();
      if (crowd && step===1) await field.locator('input[value=custom]').locator('..').click();
      if (crowd && await field.locator('.gift-people').count()) {
        for (let i=1;i<10;i++) await field.locator('.gift-people + button').click();
      }
      const cover = heading.includes('зовут героя') || heading.includes('героев на обложке');
      const story = ['portrait','panorama','long'].includes(kind) && heading.includes('историей');
      const fields = await field.locator('input[type=text]:visible, textarea:visible').all();
      for (const [index,input] of fields.entries()) {
        if (story && kind==='panorama') continue;
        const optional = /Пропустить/.test(await page.locator('#gift-next').innerText());
        if (kind==='short' && optional) continue;
        let answer = 'Каждую зиму мы всей семьёй украшаем ёлку и рассказываем истории.';
        if (crowd) {
          // Unbroken 64-character cover, full 60-character custom occasion and
          // roster, distinct 120-character summaries, 65-character signature.
          const limit = Number(await input.getAttribute('maxlength'));
          const id = 'Герой'+(index+1)+'Тема'+step;
          if (cover) answer = 'Ш'.repeat(limit);
          else if (limit<=120) answer = (id+' Перезвон семейных часов по воскресеньям. '.repeat(3)).slice(0,limit-1)+'Я';
          else answer = id+' '+answer;
        }
        else if (kind==='lines' && !cover && !heading.includes('От кого')) answer = 'Хорошо!\n'.repeat(62).trim();
        else if (heading.includes('От кого') && edge) answer = 'Маша, Алексей и семья Соколовых';
        else if (cover) answer = edge
          ? 'Александра Константиновна Рождественская-Соколова-Воронцова'
          : 'Александра Константиновна Рождественская-Соколова';
        else if (kind==='short' && !heading.includes('От кого')) answer = 'Зажгли свечи.';
        else if (story || kind==='long' && !heading.includes('От кого')) {
          const max = Number(await input.getAttribute('maxlength')) || 1800;
          const paragraph = 'Вместе мы нашли старую карту и отправились в лес за ёлкой. ';
          const end = ' Конец истории '+step+'.';
          answer = paragraph.repeat(kind==='long' ? Math.ceil(max/paragraph.length) : 43).slice(0,max-end.length)+end;
        }
        await input.fill(answer);
      }
      if ((cover && dimensions) || story) {
        const [w,h] = story ? [1700,440] : dimensions;
        await field.locator('input[type=file]').setInputFiles(await illustration(page,w,h,story));
        await field.locator('.gift-question-photo img').waitFor();
      }
      await page.locator('#gift-next').click();
      await page.waitForFunction(()=>!document.querySelector('.gift-question-outgoing'));
    }
    await review.waitFor();
    const failVideo = kind==='group';
    let failures = 0;
    if (failVideo) {
      await page.route('**/api/text-edit', async route=>{
        const response = await route.fetch();
        const edited = await response.json();
        assert.equal(edited.demo,true);
        await route.fulfill({json:{...edited,demo:false}});
      });
      await page.route('**/api/photo-generations/**', route=>{
        failures++;
        return route.fulfill({status:503,json:{error:'generation_offline'}});
      });
    }
    const edited = page.waitForResponse(r=>r.url()===origin+'/api/text-edit' && r.request().method()==='POST');
    await page.locator('#gift-build').click();
    const response = await edited;
    assert.equal(response.status(),200,theme+'-'+kind+': text edit');
    const {answers,horoscope} = await response.json();
    assert.ok(answers && horoscope?.entries?.length,theme+'-'+kind+': missing edited text or forecast');
    if (crowd) assert.equal(horoscope.entries.length,10);
    await Promise.race([
      page.waitForURL(url=>url.searchParams.has('order'),{timeout:90000}),
      page.locator('#gift-generation[data-error]').waitFor({timeout:90000}).then(async ()=>{
        throw Error(await page.locator('#gift-generation-status').innerText());
      })
    ]);
    const order = await (await context.request.get(origin+'/api/orders/'+new URL(page.url()).searchParams.get('order'))).json();
    assert.equal(order.theme,slugs[theme]);
    if (failVideo) { assert.equal(failures,1); assert.match(await page.locator('#gift-text-edit-note').innerText(),/Анимация недоступна/); }
    kind = order.theme+'-'+kind;
    await writeFile(join(output,kind+'.json'),JSON.stringify({
      answers,horoscope,reader:order.pages.map(p=>p.text)
    }));
    await writeFile(join(output,kind+'.pdf'),Buffer.from(order.pdf,'base64'));
    for (const [n,p] of order.pages.entries()) {
      await writeFile(join(output,kind+'-'+(n+1)+'.jpg'),Buffer.from(p.jpeg,'base64'));
    }
    console.log(kind,order.pages.length,'pages');
  } finally { await context.close(); }
}

module.exports = {illustration};
if (require.main === module) {
const {themes,cases} = selection(...process.argv.slice(2));
withDemo(async (browser,origin,data)=>{
  await mkdir('.local-data/responsive-audit',{recursive:true});
  const output = await mkdtemp('.local-data/responsive-audit/photo-layout-');
  console.log(output);
  for (const theme of themes) for (const kind of cases) {
    await issue(browser,origin,data,output,theme,kind,sizes[kind]);
  }
}).catch(error=>{console.error(error);process.exitCode=1;});
}
