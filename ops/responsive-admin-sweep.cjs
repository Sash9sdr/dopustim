'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {join}=require('node:path');
const widths=[320,360,374,375,390,414,430,539,540,650,671,672,673,767,768,834,1024,1280,1440,1920,2560,3840];
const snapshots=new Set([320,390,672,673,1440,3840]);
class Sweep {
  constructor(stage){this.dir=join('.local-data','responsive-audit','admin',stage);this.rows=[];}
  async capture(page, name) {
    await fs.mkdir(this.dir,{recursive:true});
    const old=page.viewportSize();
    try{
      for(const width of widths){
        const height=width===320?568:width<=540?844:width<=1024?768:900;
        await page.setViewportSize({width,height});
        const data=await page.evaluate(()=>{
          const doc=document.documentElement;
          const bad=[];
          for (const el of document.querySelectorAll('main button, main input, main select, main table, main [role=button], header button')){
            const r=el.getBoundingClientRect();
            const style=getComputedStyle(el);
            if(!r.width||!r.height||style.visibility==='hidden')continue;
            if(r.left< -1 || r.right>innerWidth+1)bad.push((el.id||el.className||el.tagName)+': out');
            if(el.matches('button')&&el.scrollWidth>el.clientWidth+2)bad.push((el.id||el.className)+': clip');
          }
          return {view:innerWidth,doc:doc.scrollWidth,bad};
        });
        this.rows.push({name,width,height,...data});
        if(snapshots.has(width)||data.doc>width+1||data.bad.length){
          await page.evaluate(()=>window.scrollTo(0,0));
          await page.screenshot({path:join(this.dir,name+'-'+width+'x'+height+'.jpg'),type:'jpeg',quality:80,animations:'disabled'});
        }
      }
    }finally{if(old)await page.setViewportSize(old);}
  }
  async finish(){
    await fs.writeFile(join(this.dir,'results.json'),JSON.stringify(this.rows,null,2));
    const failed=this.rows.filter(x=>x.doc>x.width+1||x.bad.length);
    console.log('Admin responsive: '+this.rows.length+' states/widths, '+failed.length+' failures');
    if(failed.length)console.log(JSON.stringify(failed,null,2));
    assert.equal(failed.length,0);
  }
}
module.exports={Sweep};