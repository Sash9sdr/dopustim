// A ruled satin strip. Each knot gives a centre in 3D and the roll in degrees.
// The loops cross at different depths. The near face is painted last.
type Knot = [number, number, number, number];
type Strip = { x:number; y:number; z:number; u:number; v:number; light:number };

function project(knots: Knot[], width: number, focus: number): Strip[] {
  const centre: Knot[] = [];
  for (let i=0; i<knots.length-1; i++) {
    const a=knots[i-1] || knots[i], b=knots[i], c=knots[i+1], d=knots[i+2] || c;
    // Cubic Hermite interpolation keeps position and roll continuous through the curl.
    const dist=(u:Knot,v:Knot)=>Math.hypot(u[0]-v[0],u[1]-v[1],u[2]-v[2]);
    const gap=dist(b,c);
    // Keep sparsely spaced knots from pulling a tight loop into a point.
    const left=Math.min(.5,gap/(dist(a,b)+gap)), right=Math.min(.5,gap/(dist(c,d)+gap));
    const count=Math.max(16,Math.ceil(Math.abs(c[3]-b[3])/3),Math.min(42,Math.ceil(gap/9)));
    for (let j=0;j<count;j++) {
      const t=j/count, t2=t*t, t3=t2*t;
      centre.push(b.map((n,k) => n+(3*t2-2*t3)*(c[k]-n)
          +left*(t3-2*t2+t)*(c[k]-a[k])+right*(t3-t2)*(d[k]-n)) as Knot);
    }
  }
  centre.push(knots[knots.length-1]);
  return centre.map(([x,y,z,angle],i)=>{
    const a=centre[i-1] || centre[i], b=centre[i+1] || centre[i];
    const dx=b[0]-a[0], dy=b[1]-a[1], dz=b[2]-a[2];
    const planar=Math.hypot(dx,dy)||1, length=Math.hypot(planar,dz);
    const tx=dx/planar, ty=dy/planar, tilt=dz/length;
    const roll=angle*Math.PI/180, cos=Math.cos(roll), sin=Math.sin(roll);
    const r=width*.5*focus/(focus-z);
    const u=(-ty*cos-tx*tilt*sin)*r, v=(tx*cos-ty*tilt*sin)*r;
    const facing=planar/length*cos;
    const highlight=Math.pow(Math.abs(.88*facing+.45*sin+.13*tilt),14);
    return {x,y,z,u,v,light:.13+.50*Math.abs(facing)+.10*sin+.50*highlight+(facing<0?-.11:0)};
  });
}

function satin(ctx:CanvasRenderingContext2D, knots:Knot[], width:number, focus:number) {
  const mesh=project(knots,width,focus);
  const patches=mesh.slice(1).map((b,i)=>({a:mesh[i],b,depth:b.z+mesh[i].z}));
  patches.sort((a,b)=>a.depth-b.depth);
  for (const {a,b} of patches) {
    const x=(a.x+b.x)*.5, y=(a.y+b.y)*.5, u=(a.u+b.u)*.5, v=(a.v+b.v)*.5;
    const k=(a.light+b.light)*.5;
    const tone=(n:number)=> {
      const t=k*n, shine=Math.max(0,t-.65);
      return 'rgb('+Math.round(92+166*t)+','+Math.round(5+36*t+141*shine)+','+Math.round(18+18*t+103*shine)+')';
    };
    const gradient=ctx.createLinearGradient(x-u,y-v,x+u,y+v);
    gradient.addColorStop(0,tone(1.64));
    gradient.addColorStop(.052,tone(.82));
    gradient.addColorStop(.29,tone(1.13));
    gradient.addColorStop(.76,tone(.96));
    gradient.addColorStop(.95,tone(.76));
    gradient.addColorStop(1,tone(1.53));
    // A subpixel overlap prevents pinholes along shared antialiased edges.
    const pad=Math.min(.48,1/Math.max(1,Math.hypot(b.x-a.x,b.y-a.y)));
    const px=(b.x-a.x)*pad,py=(b.y-a.y)*pad;
    ctx.fillStyle=gradient;
    ctx.beginPath();
    ctx.moveTo(a.x-a.u-px,a.y-a.v-py);
    ctx.lineTo(a.x+a.u-px,a.y+a.v-py);
    ctx.lineTo(b.x+b.u+px,b.y+b.v+py);
    ctx.lineTo(b.x-b.u+px,b.y-b.v+py);
    ctx.closePath();
    ctx.fill();
  }
}

function wrapGift(ctx:CanvasRenderingContext2D,w:number,h:number,t:number,bookWidth:number,offset:number,compact:boolean) {
  const scale=bookWidth/600, end=(w-offset)/scale+100;
  ctx.translate(offset,h*.1);
  ctx.scale(scale,scale);
  const cx=compact?350+42*t:-39-25*t;
  const cy=compact?562-10*t:411+49*t;
  const r=compact?46+t*16:65+33*t;
  const angle=60*t;
  const curve:Knot[] = compact ? [
    [end,64,0,85],[605,141+48*t,23,26+angle],[280,212,-40,-20],[10,288-50*t,-43,32-angle],
    [-101,428,-17,117],[-14,537,0,171+angle],[105,583-16*t,13,214],
    [cx,cy,-42,128+angle],[cx+r,cy-r*.73,-15,63+angle],[cx-4,cy-r*1.04,12,26],
    [cx-r,cy-r*.32,26,-32],[cx,cy,45,-64+angle],[491,cy+17,21,-4+angle],
    [600,427-72*t,-6,77+angle],[end,386+26*t,-20,164]
  ] : [
    [end,58,0,-12],[669,153+85*t,38,34+angle],[475,219,-17,109],[151,265+25*t,-37,182],
    [cx,cy,-48,205+angle],[cx-r,cy+r*.80,-13,143+angle],[cx-r*1.57,cy+r*.18,5,81],
    [cx-r*.98,cy-r*.45,30,30-angle*.35],[cx,cy,57,-12-angle],
    [96,526+27*t,5,73-angle],[255,540,0,135],[496,435,30,217],
    [656,359-61*t,-28,154-angle],[end,422,0,110]
  ];
  satin(ctx,curve,compact?24:22,580);
}

function tieSections(ctx:CanvasRenderingContext2D,w:number,h:number,t:number) {
  const r=Math.min(w*.135,h*.56), x=w*.67+(t-.5)*r*1.75, y=h*(.53-.10*t);
  const tilt=t*100;
  const curve:Knot[]=[
    [-w*.12,h*.10,0,105],[w*.06,h*(.34+.16*t),0,35-tilt],[w*.22,h*.71,7,-122],
    [w*.42,h*(.31+.14*t),-5,-190+tilt*.62],[x,y,-23,-150+tilt*.3],
    [x+r*.62,y-r*.46,-8,-83+tilt*.46],[x+r*.17,y-r*.68,2,-15+tilt*.22],
    [x-r*.37,y-r*.27,14,32],[x,y,25,48-tilt*.8],
    [Math.max(x+r,w*.89),h*(.76-.08*t),9,118-tilt*.4],[w*1.12,h*.17,-15,193]
  ];
  satin(ctx,curve,Math.min(18,Math.max(9,w*.014)),600);
}

// Match the scroll position exactly, including on back navigation. Do no work at rest.
function mountHomeMotion() {
  const intro=document.querySelector<HTMLElement>('.home-intro');
  const signature=intro?.querySelector<HTMLElement>('.signature');
  const steps=document.querySelector<HTMLElement>('.home-steps');
  if (!intro || !signature || !steps) return;
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const mobile=matchMedia('(max-width:799px)');
  const pieces=[...steps.querySelectorAll<HTMLElement>('.gift-step-art, .gift-step-copy')];
  const silks=[...document.querySelectorAll<HTMLCanvasElement>('.satin')].map(canvas=>({
    canvas, ctx:canvas.getContext('2d'), w:0, h:0, start:0, end:1, scale:1, offset:0, previous:-1
  }));
  let frame=0, bookWidth=0, distance=1;
  let starts:number[]=[],last:number[]=[];
  const clamp=(n:number)=>Math.min(1,Math.max(0,n));
  function paint() {
    frame=0;
    const y=Math.max(0,scrollY);
    for(const strip of silks) {
      const {canvas,ctx,w,h,scale,start,end,offset}=strip;
      if (!ctx || !w || !h) continue;
      const t=reduced.matches ? .24 : clamp((y-start)/(end-start));
      if (t===strip.previous) continue;
      strip.previous=t;
      ctx.setTransform(scale,0,0,scale,0,0);
      ctx.clearRect(0,0,w,h);
      if (canvas.classList.contains('gift-ribbon')) wrapGift(ctx,w,h,t,bookWidth,offset,mobile.matches);
      else tieSections(ctx,w,h,t);
      canvas.classList.add('painted');
    }
    if (reduced.matches) return;
    pieces.forEach((element,index)=>{
      const t=clamp((y-starts[index])/distance);
      if (t===last[index]) return;
      element.style.setProperty('--reveal',(t*t*(3-2*t)).toFixed(5));
      last[index]=t;
    });
  }
  function schedule() {
    if (!frame) frame=requestAnimationFrame(paint);
  }
  function measure() {
    const y=scrollY, book=signature!.getBoundingClientRect();
    bookWidth=book.width;
    const bounds=silks.map(({canvas})=>canvas.getBoundingClientRect());
    distance=Math.min(225,innerHeight*.24);
    starts=pieces.map(el=>el.getBoundingClientRect().top+y-innerHeight);
    silks.forEach((strip,i)=>{
      const {width:w,height:h,left,top}=bounds[i];
      const first=strip.canvas.classList.contains('gift-ribbon');
      const scale=Math.min(2,devicePixelRatio,3200/Math.max(1,w));
      Object.assign(strip,{w,h,scale,offset:book.left-left,start:first?0:top+y-innerHeight,
        end:Math.max(1,top+y+h),previous:-1});
      if (strip.canvas.width!==Math.round(w*scale)) strip.canvas.width=Math.round(w*scale);
      if (strip.canvas.height!==Math.round(h*scale)) strip.canvas.height=Math.round(h*scale);
    });
    schedule();
  }
  function sync() {
    if (reduced.matches) {
      removeEventListener('scroll',schedule);
      last=[];
      pieces.forEach(el=>el.style.removeProperty('--reveal'));
    } else addEventListener('scroll',schedule,{passive:true});
    measure();
  }
  if ('ResizeObserver' in window) {
    const observer=new ResizeObserver(measure);
    observer.observe(intro);
    observer.observe(steps);
    silks.forEach(({canvas})=>observer.observe(canvas));
  }
  addEventListener('resize',measure);
  addEventListener('pageshow',measure);
  document.fonts.ready.then(measure);
  reduced.addEventListener('change',sync);
  sync();
}
mountHomeMotion();
