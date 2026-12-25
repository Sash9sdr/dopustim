// Stress the actual print renderer and saved-order API without real records or AI.
// Run from the repository root with the same dependencies as check-photo-layout.cjs.
'use strict';
const {acceptTermsByApi} = require('./legal-test-helper.cjs');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { join } = require('node:path');
const { withDemo } = require('./check-guest-flow.cjs');
const output = '.local-data/responsive-audit/newspaper-capacity';
const styles = ['christmas','soviet-new-year','hogwarts'];

// This function runs only in an isolated demo page, inside the questionnaire closure.
// It supplies synthetic items at the upper bounds; rendering/export code is unchanged.
async function capacityFixture(index,owner) {
  theme=index;
  draft={subject:'group',occasionType:'custom'};
  steps=questionnaireSteps(draft);
  const names=Array.from({length:10},(_,i)=>'Имя'+i+' '+'Ш'.repeat(55));
  const answers={name:'Щ'.repeat(64),occasion:'Ш'.repeat(60),sender:'Ш'.repeat(65),intro:'Ш'.repeat(1200)};
  for (const item of steps.filter(s=>s.article)) {
    answers[item.key]=item.list ? names.join('\n')
      : item.summary ? names.map(name=>name+' — '+'Ж'.repeat(120)).join('\n')
      : 'Ж'.repeat(item.max);
  }
  const photos=[];
  for (const question of ['name','memory','sayings','wish','habits','future']) {
    const canvas=document.createElement('canvas');
    const width=canvas.width=question==='name'?1440:1910;
    const height=canvas.height=question==='name'?900:1270;
    const g=canvas.getContext('2d');
    g.fillStyle='hsl('+(photos.length*38)+' 45% 45%)';
    g.fillRect(0,0,width,height);
    const original=await new Promise(resolve=>canvas.toBlob(resolve));
    photos.push({question,width,height,original});
  }
  const horoscope={title:'Прогноз на полгода',entries:names.map(name=>({name,text:'Ш'.repeat(230)}))};
  const rows=['ёлка','снег','ангел','лес','река','весна','море','замок','звезда','кино']
    .map((answer,i)=>({answer,clue:String(i)+'Ш'.repeat(47)}));
  const puzzle=await fetch('/api/crossword',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({rows})});
  if (!puzzle.ok) throw Error('Crossword '+puzzle.status);
  const {grid}=await puzzle.json();
  const issue=await renderIssue(answers,photos,()=>{},horoscope,grid);
  const order=await exportIssue(issue,issueSlugs[index]);
  const response=await fetch('/api/orders',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({...order,owner})});
  if (!response.ok) throw Error(order.pages.length+' pages, POST /api/orders: '+response.status);
  const saved=await (await fetch('/api/orders/'+order.id)).json();
  if(saved.crossword?.length!==10) throw Error('Missing grid');
  const text=saved.pages.map(p=>p.text).join(' ');
  return {count:saved.pages.length,theme:saved.theme,pdf:saved.pdf,same:saved.pdf===order.pdf,
    missing:Object.keys(answers).filter(key=>!text.includes(answers[key])),
    forecasts:saved.pages.filter(p=>p.text.includes(horoscope.title)).map(p=>p.text).join(' ')};
}

withDemo(async (browser,origin,data)=>{
  await fs.mkdir(output,{recursive:true});
  const ctx=await browser.newContext({reducedMotion:'reduce',serviceWorkers:'block'});
  try {
    await ctx.route('**/*',async r=>{
      const url=new URL(r.request().url());
      if (url.origin!==origin) return r.abort();
      if (url.pathname!=='/newspaper') return r.continue();
      const response=await r.fetch();
      const source=await response.text();
      const marker='function makePages(';
      assert.ok(source.includes(marker));
      // Trust exactly the local instrumentation in this isolated demo response.
      const body=source.replace(marker,()=> 'window.runFixture='+capacityFixture.toString()+'; '+marker);
      const script=[...body.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m=>m[1].includes('window.runFixture='))[1];
      const hash=require('node:crypto').createHash('sha256').update(script.replace(/\r\n?/g,'\n')).digest('base64');
      const headers=response.headers();
      headers['content-security-policy']=headers['content-security-policy'].replace("script-src 'self'",
        "script-src 'self' 'sha256-"+hash+"'");
      await r.fulfill({response,headers,body});
    });
    const page=await ctx.newPage();
    await page.goto(origin+'/newspaper#archive');
    const owner='capacity@example.test';
    const login=(action,body)=>page.evaluate(async ({action,body})=>{
      const r=await fetch('/api/login/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
      return r.json();
    },{action,body});
    const {challenge}=await login('request',{email:owner,returnTo:'newspaper',edition:'christmas'});
    assert.ok(challenge);
    const mail=join(data,'demo-mail');
    const {code}=JSON.parse(await fs.readFile(join(mail,(await fs.readdir(mail))[0]),'utf8'));
    assert.equal((await login('verify',{challenge,code})).email,owner);
    await acceptTermsByApi(page);
    const themes=process.argv.slice(2);
    for (const theme of themes.length?themes:styles) {
      const index=styles.indexOf(theme);
      assert.ok(index>=0);
      const result=await page.evaluate(({index,owner})=>window.runFixture(index,owner),{index,owner});
      assert.equal(result.theme,theme);
      assert.ok(result.same && result.count>0 && result.count<=24 && result.count%2===0);
      assert.deepEqual(result.missing,[]);
      for(let i=0;i<10;i++) assert.ok(result.forecasts.includes('Имя'+i+' '+'Ш'.repeat(55)));
      assert.equal(result.forecasts.split('Ш'.repeat(230)).length-1,10);
      const path=join(output,theme+'.pdf');
      await fs.writeFile(path,Buffer.from(result.pdf,'base64'));
      execFileSync(process.env.PYTHON || '.venv/bin/python',['-B','-c',[
        'from pypdf import PdfReader','import sys','p=PdfReader(sys.argv[1]).pages',
        'assert len(p)==int(sys.argv[2])',
        'assert all(abs(float(pg.mediabox.width)-595.28)<.1 and abs(float(pg.mediabox.height)-841.89)<.1 for pg in p)',
        'ratios=[]',
        'for pg in p:',
        ' for args,op in pg.get_contents().operations:',
        '  if op!=b"Do": continue',
        '  obj=pg["/Resources"]["/XObject"][args[0]]',
        '  if obj.get("/Subtype")=="/Image": ratios.append(obj["/Width"]/obj["/Height"])',
        'assert sum(abs(r-1910/1270)<.005 for r in ratios)==5,ratios',
        'assert any(abs(r-1440/900)<.005 for r in ratios),ratios',
        'text="".join(pg.extract_text() for pg in p)',
        'assert text.count(chr(1046))>=17700 and text.count(chr(1064))>=6900'
      ].join('\n'),path,String(result.count)]);
      console.log(theme,result.count,'A4 pages, 6 photos, full stories and 10 forecasts, saved and reopened');
    }
  } finally { await ctx.close(); }
}).catch(error=>{console.error(error);process.exitCode=1;});
