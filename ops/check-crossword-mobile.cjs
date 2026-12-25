// Deliberately wide 3-word grid. No accounts or external services.
const assert=require('node:assert/strict');
const {withDemo}=require('./check-guest-flow.cjs');
const {execFileSync}=require('node:child_process');
const fs=require('node:fs/promises');
const folder='.local-data/responsive-audit/forecast-print';
const crossword=JSON.parse(execFileSync(process.env.PYTHON || '.venv/bin/python',['-B','-c',[
  'import sys,json,runpy',
  'sys.path.insert(0,"app")',
  'make=runpy.run_path("app/start-site.py")["make_crossword"]',
  'words=["электростанция","лиса","февраль"]',
  'print(json.dumps(make([dict(answer=x,clue=str(i+1)+" "+"Щ"*46) for i,x in enumerate(words)])))'
].join('\n')],{encoding:'utf8'}));
withDemo(async (browser,origin)=>{
  await fs.mkdir(folder,{recursive:true});
  for(const theme of ['christmas','hogwarts','soviet-new-year']) {
    const context=await browser.newContext({hasTouch:true,viewport:{width:320,height:480},reducedMotion:'reduce'});
    try {
      const p=await context.newPage();
      p.setDefaultTimeout(7500);
      const id='00000000-0000-4000-8000-000000000001';
      const jpeg=await p.evaluate(()=>{
        const canvas=document.createElement('canvas');
        canvas.width=300;canvas.height=424;
        return canvas.toDataURL('image/jpeg').split(',')[1];
      });
      const order={id,theme,title:'Демонстрация',pdf:'JVBERi0xLjQ=',crossword,
        pages:['Обложка','Кроссворд'].map(alt=>({alt,text:alt,jpeg}))};
      await context.route('**/*',r=>{
        const url=new URL(r.request().url());
        if(url.origin!==origin) return r.abort();
        if(url.pathname==='/api/session') return r.fulfill({json:{demo:true,email:'fiction@example.test'}});
        if(url.pathname==='/api/orders/'+id) return r.fulfill({json:order});
        return r.continue();
      });
      await p.goto(origin+'/newspaper?order='+id);
      await p.locator('#gift-read').click();
      const game=id=>p.locator('#gift-crossword-'+id);
      await game('play').tap();
      const box=game('dialog');
      const input=box.locator('input').last();
      await input.tap();
      for(const [width,height] of [[320,480],[320,270],[354,480],[355,480],[356,480],[390,310],[390,844],[759,690],[760,690],[761,640],[1440,990]]) {
        await p.setViewportSize({width,height});
        await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        await p.waitForFunction(([width,height])=>{
          const el=document.activeElement.getBoundingClientRect();
          const d=document.querySelector('#gift-crossword-dialog');
          return innerWidth===width&&innerHeight===height&&document.activeElement.tagName==='INPUT'
            &&el.bottom<=height+1&&el.top>=0&&d.getBoundingClientRect().bottom<=height+1;
        },[width,height]);
        const info=await box.evaluate(d=>{
          const el=document.activeElement.getBoundingClientRect();
          return {width:innerWidth,height:innerHeight,bottom:el.bottom,top:el.top,overflow:d.scrollWidth-d.clientWidth,
            scroll:d.querySelector('.cw-scroll').scrollWidth-d.querySelector('.cw-scroll').clientWidth};
        });
        assert.ok(info.overflow<2&&info.scroll<2&&info.top>=-1&&info.bottom<=height+1,JSON.stringify(info));
      }
      await p.setViewportSize({width:320,height:480});
      await game('list').locator('button').nth(1).click();
      await p.keyboard.insertText('электро');
      await game('close').click();
      await p.locator('#gift-close').click();
      await p.locator('#gift-read').click();
      await game('play').tap();
      assert.equal(await box.locator('input').evaluateAll(cells=>cells.map(c=>c.value).join('')),'ЭЛЕКТРО');
      await p.screenshot({path:folder+'/'+theme+'-narrow.png'});
      console.log(theme,'wide grid, viewport shrink, return through issue, OK');
    } finally {await context.close();}
  }
}).catch(e=>{console.error(e);process.exitCode=1;});
