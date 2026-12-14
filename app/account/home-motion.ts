const ribbonLayers = [
  { width: 3.35, color: '142, 25, 30', alpha: .045 },
  { width: 2.85, color: '153, 27, 24', alpha: .065 },
  { width: 2.38, color: '163, 34, 24', alpha: .11 },
  { width: 1.97, color: '180, 39, 23', alpha: .16 },
  { width: 1.56, color: '194, 56, 20', alpha: .23 },
  { width: 1.18, color: '218, 87, 30', alpha: .33 },
  { width: .84, color: '235, 113, 42', alpha: .43 },
  { width: .54, color: '249, 155, 74', alpha: .56 },
  { width: .29, color: '255, 207, 142', alpha: .58 },
  { width: .12, color: '255, 234, 195', alpha: .6 },
];

const unit = (value: number) => Math.max(0, Math.min(1, value));

function mountWave(canvas: HTMLCanvasElement, reduced: MediaQueryList) {
  const context = canvas.getContext('2d');
  if (!context) return;

  let visible = false;
  let frame = 0;
  let lastPaint = 0;
  let phase = .2;
  let scrollProgress = 0;
  let scrollTarget = 0;
  let scrollImpulse = 0;
  let lastScroll = scrollY;
  let palette: CanvasGradient[] = [];

  function readScroll() {
    const position = scrollY;
    scrollTarget = unit(position / Math.max(1, canvas.clientHeight));
    scrollImpulse = Math.max(-1, Math.min(1, (position - lastScroll) / 90));
    lastScroll = position;
  }

  function draw() {
    if (!context) return;
    const { width, height } = canvas;
    const weight = Math.min(height * .063, width * .085);
    context.clearRect(0, 0, width, height);
    context.lineCap = 'round';
    context.save();
    context.translate(width * .54, height * .37);
    context.rotate(scrollProgress * .73 + scrollImpulse * .16);
    context.translate(-width * .54, -height * .37);

    for (const [index, offset] of [-.23, .065, .38].entries()) {
      context.beginPath();
      const progress = phase + index * .39 + scrollProgress * 2.7;
      for (let point = 0; point <= 70; point++) {
        const x = point / 45 - .28;
        const y = offset + .55 * x ** 3 + .31 * x - scrollProgress * .11
          + (.12 + scrollProgress * .056) * Math.sin(x * 5 - progress)
          + .052 * Math.sin(x * 9 + progress * .65);
        if (point === 0) context.moveTo(x * width, y * height);
        else context.lineTo(x * width, y * height);
      }
      context.globalAlpha = [1, .93, .69][index];
      ribbonLayers.forEach((layer, layerIndex) => {
        context.lineWidth = weight * layer.width;
        context.strokeStyle = palette[layerIndex];
        context.stroke();
      });
    }
    context.restore();
  }

  function resize() {
    if (!context) return;
    // This layer is blurred in CSS. Rasterize just the soft colour bands at
    // half resolution, independent of screen density and capped on large screens.
    const scale = Math.min(.5, 640 / Math.max(1, canvas.clientWidth, canvas.clientHeight));
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * scale));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * scale));
    readScroll();
    if (!reduced.matches && !visible) scrollProgress = scrollTarget;
    palette = ribbonLayers.map(layer => {
      const gradient = context.createLinearGradient(0, 0, canvas.width, 0);
      for (const [stop, intensity] of [[0, .28], [.25, .48], [.63, .85], [1, 1]]) {
        gradient.addColorStop(stop, `rgba(${layer.color}, ${layer.alpha * intensity})`);
      }
      return gradient;
    });
    draw();
  }

  function animate(time: number) {
    if (!lastPaint || time - lastPaint >= 32) {
      phase += lastPaint ? Math.min(time - lastPaint, 70) / 1350 : 0;
      scrollProgress += (scrollTarget - scrollProgress) * .26;
      scrollImpulse *= .77;
      lastPaint = time;
      draw();
    }
    frame = requestAnimationFrame(animate);
  }

  function sync() {
    cancelAnimationFrame(frame);
    lastPaint = 0;
    if (visible && !reduced.matches) frame = requestAnimationFrame(animate);
    else {
      if (reduced.matches) {
        phase = .2;
        scrollProgress = 0;
        scrollImpulse = 0;
      }
      draw();
    }
  }

  resize();
  new ResizeObserver(resize).observe(canvas);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  }).observe(canvas);
  addEventListener('scroll', () => { if (!reduced.matches) readScroll(); }, { passive: true });
  reduced.addEventListener('change', sync);
}

function mountStepReveals(reduced: MediaQueryList) {
  const steps = [...document.querySelectorAll<HTMLElement>('.gift-step')].map(step => ({
    art: step.querySelector<HTMLElement>('.gift-step-art')!,
    copy: step.querySelector<HTMLElement>('.gift-step-copy')!,
  }));
  let frame = 0;

  function progress(element: HTMLElement, entry: number, exit: number, range: number) {
    const bounds = element.getBoundingClientRect();
    const center = (bounds.top + bounds.height / 2) / Math.max(1, innerHeight);
    const value = unit(Math.min((entry - center) / range, (center - exit) / range));
    return value * value * (3 - 2 * value);
  }

  function render() {
    frame = 0;
    const positions = steps.map(({ art, copy }) => ({
      art: reduced.matches ? 1 : progress(art, .96, .035, .27),
      copy: reduced.matches ? 1 : progress(copy, .87, .075, .23),
    }));
    steps.forEach(({ art, copy }, index) => {
      const artProgress = positions[index].art;
      art.style.setProperty('--art-reveal', String(artProgress));
      if (art.hasAttribute('data-edge-reveal') !== (artProgress > 0 && artProgress < .995)) {
        art.toggleAttribute('data-edge-reveal', artProgress > 0 && artProgress < .995);
      }
      const remaining = 1 - artProgress;
      art.style.setProperty('--art-inset', `calc(${remaining * 50}% - ${remaining * 7}px)`);
      copy.style.setProperty('--step-reveal', String(positions[index].copy));
    });
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(render);
  }

  addEventListener('scroll', () => { if (!reduced.matches) schedule(); }, { passive: true });
  addEventListener('resize', schedule);
  reduced.addEventListener('change', schedule);
  document.fonts?.ready.then(schedule);
  schedule();
}

function makeRippleMap() {
  const surface = document.createElement('canvas');
  const size = 128;
  surface.width = surface.height = size;
  const context = surface.getContext('2d');
  if (!context) return '';
  const field = context.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + .5) / size * 2 - 1;
      const dy = (y + .5) / size * 2 - 1;
      const radius = Math.max(.001, Math.hypot(dx, dy));
      const envelope = Math.max(0, 1 - radius) ** 1.45;
      const wave = Math.sin(radius * 19 - .85) * envelope * .70;
      const swirl = Math.sin(radius * 8 + .6) * envelope * .38;
      const pixel = (y * size + x) * 4;
      field.data[pixel] = 128 + 125 * (dx * wave - dy * swirl) / radius;
      field.data[pixel + 1] = 128 + 125 * (dy * wave + dx * swirl) / radius;
      field.data[pixel + 2] = 128;
      field.data[pixel + 3] = 255;
    }
  }
  context.putImageData(field, 0, 0);
  return surface.toDataURL();
}

function mountWater(reduced: MediaQueryList) {
  const arts = document.querySelectorAll<HTMLElement>('.gift-step-art');
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)');
  if (!arts.length || !finePointer.matches) return;

  const definitions = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  definitions.setAttribute('class', 'home-filter-defs');
  definitions.setAttribute('aria-hidden', 'true');
  definitions.innerHTML = `<filter id="home-gift-water" x="-14%" y="-14%" width="128%" height="128%" color-interpolation-filters="sRGB">
    <feFlood flood-color="#808080" result="neutral"/>
    <feImage preserveAspectRatio="none" result="ripples"/>
    <feMerge result="surface"><feMergeNode in="neutral"/><feMergeNode in="ripples"/></feMerge>
    <feDisplacementMap in="SourceGraphic" in2="surface" scale="0" xChannelSelector="R" yChannelSelector="G"/>
  </filter>`;
  document.body.append(definitions);
  const image = definitions.querySelector('feImage')!;
  const displacement = definitions.querySelector('feDisplacementMap')!;
  let active: HTMLElement | null = null;
  let hovering = false;
  let frame = 0;
  let intensity = 0;
  let size = 0;
  let x = 0, y = 0, targetX = 0, targetY = 0;

  function clear() {
    cancelAnimationFrame(frame);
    frame = 0;
    active?.style.removeProperty('filter');
    active = null;
    intensity = 0;
  }

  function animate(time: number) {
    if (!active) return;
    intensity += ((hovering ? 1 : 0) - intensity) * .14;
    if (!hovering && intensity < .012) {
      clear();
      return;
    }
    x += (targetX - x) * .23;
    y += (targetY - y) * .23;
    const diameter = size * (1 + .045 * Math.sin(time / 160));
    image.setAttribute('x', String(x - diameter / 2));
    image.setAttribute('y', String(y - diameter / 2));
    image.setAttribute('width', String(diameter));
    image.setAttribute('height', String(diameter));
    displacement.setAttribute('scale', String(size * .68 * intensity * (.9 + .1 * Math.sin(time / 180))));
    frame = requestAnimationFrame(animate);
  }

  for (const art of arts) {
    const media = art.querySelector<HTMLElement>('.gift-step-art-media')!;
    art.addEventListener('pointerenter', event => {
      if (event.pointerType === 'touch' || reduced.matches) return;
      if (!image.hasAttribute('href')) image.setAttribute('href', makeRippleMap());
      clear();
      const bounds = art.getBoundingClientRect();
      size = Math.min(bounds.width, bounds.height) * .78;
      x = targetX = event.clientX - bounds.left;
      y = targetY = event.clientY - bounds.top;
      active = media;
      hovering = true;
      media.style.filter = 'url(#home-gift-water)';
      frame = requestAnimationFrame(animate);
    });
    art.addEventListener('pointermove', event => {
      if (media !== active) return;
      const bounds = art.getBoundingClientRect();
      targetX = event.clientX - bounds.left;
      targetY = event.clientY - bounds.top;
    });
    art.addEventListener('pointerleave', () => {
      if (media === active) hovering = false;
    });
  }
  reduced.addEventListener('change', () => { if (reduced.matches) clear(); });
}

function mountHomeMotion() {
  const canvas = document.querySelector<HTMLCanvasElement>('.home-wave');
  if (!canvas) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  if ('ResizeObserver' in window && 'IntersectionObserver' in window) mountWave(canvas, reduced);
  mountStepReveals(reduced);
  mountWater(reduced);
}

mountHomeMotion();
