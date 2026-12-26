// Follow the native scroll position. Measure the untransformed containers, then
// animate only their children so a change of direction retraces the same path.
function mountHomeMotion() {
  const intro = document.querySelector<HTMLElement>('.home-intro');
  const ribbon = intro?.querySelector<SVGSVGElement>('.gift-ribbon');
  const steps = document.querySelector<HTMLElement>('.home-steps');
  if (!intro || !ribbon || !steps) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const pieces = [...steps.querySelectorAll<HTMLElement>('.gift-step-art, .gift-step-copy')];
  let frame = 0;
  let ribbonEnd = 1;
  let starts: number[] = [];
  let distance = 1;
  let last: number[] = [];

  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  function paint() {
    frame = 0;
    const y = Math.max(0, scrollY);
    const travel = clamp(y / ribbonEnd);
    if (travel !== last[0]) {
      ribbon!.style.setProperty('--travel', travel.toFixed(5));
      last[0] = travel;
    }
    pieces.forEach((element, index) => {
      const t = clamp((y - starts[index]) / distance);
      if (t === last[index + 1]) return;
      // Finish the reveal early, leaving stationary, fully opaque copy to read.
      element.style.setProperty('--reveal', (t * t * (3 - 2 * t)).toFixed(5));
      last[index + 1] = t;
    });
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(paint);
  }
  function measure() {
    if (reduced.matches) return;
    const y = scrollY;
    ribbonEnd = Math.max(1, (intro!.getBoundingClientRect().bottom + y) * .78);
    distance = Math.min(225, innerHeight * .24);
    starts = pieces.map(el => el.getBoundingClientRect().top + y - innerHeight);
    schedule();
  }
  function sync() {
    if (reduced.matches) {
      removeEventListener('scroll', schedule);
      cancelAnimationFrame(frame);
      frame = 0;
      last = [];
      ribbon!.style.removeProperty('--travel');
      pieces.forEach(el => el.style.removeProperty('--reveal'));
    } else {
      addEventListener('scroll', schedule, {passive: true});
      measure();
    }
  }
  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver(measure);
    observer.observe(intro);
    observer.observe(steps);
  }
  addEventListener('resize', measure);
  addEventListener('pageshow', measure);
  document.fonts.ready.then(measure);
  reduced.addEventListener('change', sync);
  sync();
}
mountHomeMotion();
