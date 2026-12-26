(() => {
  const view = document.querySelector('.sample-view');
  // Normal links lead to the full examples when native dialogs aren't available.
  if (!view.showModal) return;
  const get = id => document.getElementById('sample-' + id);
  const issues = JSON.parse(get('issues').textContent);
  const style = get('style'), sheet = get('sheet'), image = get('image');
  const prev = get('prev'), next = get('next'), zoom = get('zoom');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const host = get('reader'), facing = get('facing');
  const engineURL = document.currentScript.dataset.reader;
  const pages = () => issues[style.selectedIndex].pages;
  let index = 0, touchStart = null, reader, version = 0;

  function stopReader() {
    version++;
    touchStart = null;
    reader?.dispose();
    reader = null;
    host.replaceChildren();
    host.hidden = true;
    delete host.dataset.side;
    delete host.dataset.placed;
    delete sheet.dataset.reading;
    sheet.tabIndex = 0;
  }

  // Keep the printable image available for zoom and as a fallback while the
  // same reader used by a delivered newspaper loads on the first opening.
  async function openIssue(number) {
    stopReader();
    showPage(number);
    if (reduce.matches) return;
    const token = version;
    try {
      await import(engineURL);
      if (token !== version || !view.open || sheet.hidden) return;
      host.hidden = sheet.classList.contains('zoomed');
      // The factory wires its own arrows and counter. Keep the dialog controls
      // independent so they also work before loading, during zoom and on errors.
      const control = () => document.createElement('button');
      const book = reader = window.mountNewspaper(host, pages(), style.selectedOptions[0].text,
        control(), control(), document.createElement('span'));
      if (book.plain) return stopReader();
      book.canvas.style.transition = 'none';
      const fallback = () => {
        if (reader !== book) return;
        stopReader();
        showPage(index);
      };
      book.addEventListener('error', fallback);
      book.canvas.addEventListener('webglcontextlost', fallback);
      const sync = () => {
        if (reader !== book || book.element.dataset.state !== 'ready') return;
        const visible = book.visiblePages;
        const active = document.activeElement;
        sheet.dataset.reading = '';
        sheet.tabIndex = -1;
        host.dataset.side = book.layout !== 'spread' ? '' :
          visible[0] === 0 ? 'front' : visible.includes(pages().length - 1) ? 'back' : '';
        setPosition(visible);
        showStill(sheet.classList.contains('zoomed') ? visible : [index]);
        if (!host.hasAttribute('data-placed')) requestAnimationFrame(() => {
          if (reader === book) host.dataset.placed = '';
        });
        if (active === sheet) book.element.focus({preventScroll:true});
      };
      book.addEventListener('pagechange', sync);
      book.addEventListener('ready', sync);
      book.goTo(index);
      sync();
    } catch {
      if (token === version) stopReader();
    }
  }


  function magnify(active, point) {
    // When tapping a column, keep that part of the printed page in view.
    if (active && image.hidden) return;
    if (reader) {
      host.hidden = active;
      showStill(active ? reader.visiblePages : [index]);
    }
    let x = 0, y = 0;
    if (active && point && image.naturalWidth) {
      const rect = image.getBoundingClientRect();
      const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
      x = .5 + (point.clientX - rect.x - rect.width / 2) / (image.naturalWidth * scale);
      y = .5 + (point.clientY - rect.y - rect.height / 2) / (image.naturalHeight * scale);
    }
    sheet.classList.toggle('zoomed', active);
    zoom.setAttribute('aria-pressed', String(active));
    zoom.title = active ? 'Уместить полосу' : 'Увеличить полосу';
    zoom.setAttribute('aria-label', zoom.title);
    sheet.scrollTo(x * image.clientWidth - sheet.clientWidth / 2, y * image.clientHeight - sheet.clientHeight / 2);
  }
  function setPosition(visible) {
    index = visible[0];
    const focused = document.activeElement;
    prev.disabled = index === 0;
    next.disabled = visible.includes(pages().length - 1);
    if (focused === next && next.disabled) prev.focus({preventScroll:true});
    if (focused === prev && prev.disabled) next.focus({preventScroll:true});
    get('count').textContent = visible.map(i => i + 1).join('–') + ' из ' + pages().length;
    get('transcript').textContent = visible.map(i => pages()[i].text).join(' ');
    get('order').href = showcase ? '/newspaper#archive' : '/newspaper#/issue/' + style.value + '/create';
  }

  function showStill(visible) {
    for (const [i, img] of [image, facing].entries()) {
      const page = pages()[visible[i]];
      img.hidden = !page;
      if (!page) continue;
      img.alt = page.alt;
      if (img.getAttribute('src') !== page.src) img.src = page.src;
    }
  }

  function showPage(number) {
    if (!pages()[number]) return;
    magnify(false);
    setPosition([number]);
    get('error').hidden = true;
    showStill([number]);
  }

  function move(step) {
    magnify(false);
    if (reader && sheet.hasAttribute('data-reading')) {
      if (step > 0) reader.next();
      else reader.prev();
    } else {
      showPage(index + step);
      reader?.goTo(index);
    }
  }

  facing.onclick = () => magnify(false);
  facing.onerror = image.onerror = event => {
    if (event.target.hidden || !view.open || sheet.hidden) return;
    if (event.target === facing) index++;
    stopReader();
    magnify(false);
    facing.hidden = image.hidden = true;
    get('error').hidden = false;
  };
  get('error').querySelector('button').onclick = () => {
    image.removeAttribute('src');
    openIssue(index);
  };
  const showcase = document.documentElement.hasAttribute('data-showcase');
  if (showcase) {
    document.getElementById('showcase-note').hidden = false;
    document.getElementById('newspaper-action').firstChild.textContent = 'Смотреть газеты';
    document.getElementById('book-action').firstChild.textContent = 'Смотреть книги';
  }

  function updateSampleOffer(mode) {
    const newspaper = mode === 'newspaper';
    get('cost').hidden = newspaper;
    get('order').textContent = newspaper ? (showcase ? 'Все газеты' : 'Заказать газету') : (showcase ? 'Все книги' : 'Выбрать книгу');
    if (!newspaper) get('order').href = '/books';
  }

  function openSample(mode, trigger) {
    const rect = trigger.getBoundingClientRect();
    const x = (rect.left + rect.width / 2) / innerWidth * 100;
    const y = (rect.top + rect.height / 2) / innerHeight * 100;
    view.style.setProperty('--sample-origin', Math.max(0, Math.min(100,x)) + '% ' + Math.max(0, Math.min(100,y)) + '%');
    const newspaper = mode === 'newspaper';
    view.dataset.mode = mode;
    get('title').textContent = newspaper ? 'Пример газеты' : 'Глава первая · 6 страниц';
    for (const element of [sheet, style, zoom, get('count').parentElement]) element.hidden = !newspaper;
    get('book').hidden = newspaper;
    updateSampleOffer(mode);
    view.showModal();
    if (newspaper) openIssue(index);
    get('book').scrollTop = 0;
  }
  for (const link of document.querySelectorAll('a[data-sample]')) {
    link.addEventListener('click', event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button) return;
      event.preventDefault();
      // If the menu collapses, return focus to its visible control when the reader closes.
      link.closest('.home-menu')?.querySelector('summary').focus({preventScroll:true});
      openSample(link.dataset.sample, link);
    });
  }
  get('close').onclick = () => view.close();
  view.addEventListener('close', () => {
    if (view.open) return;
    stopReader();
  });
  reduce.addEventListener('change', () => {
    if (view.open && !sheet.hidden) openIssue(index);
  });
  view.addEventListener('click', event => {
    if (event.target !== view) return;
    const r = view.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) view.close();
  });
  style.onchange = () => openIssue(0);
  prev.onclick = () => move(-1);
  next.onclick = () => move(1);
  image.onclick = event => magnify(!sheet.classList.contains('zoomed'), event);
  zoom.onclick = () => magnify(!sheet.classList.contains('zoomed'));
  view.addEventListener('keydown', event => {
    if (event.defaultPrevented || host.contains(event.target) || sheet.hidden || event.target === style || sheet.classList.contains('zoomed') || event.altKey || event.metaKey || event.ctrlKey) return;
    if (!['ArrowLeft','ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const step = event.key === 'ArrowRight' ? 1 : -1;
    move(step);
  });
  // A touch can begin over either side of the curled sheet. Keep the start
  // coordinates and the reader's committed page, not the animated position.
  const currentPage = () => reader?.page ?? index;
  sheet.addEventListener('touchstart', event => {
    touchStart = null;
    if (sheet.classList.contains('zoomed') || event.touches.length !== 1 ||
        reader?.layout === 'spread') return;
    const touch = event.touches[0];
    touchStart = {id:touch.identifier, x:touch.clientX, y:touch.clientY, page:currentPage(), version};
    // Match the catalogue's edge gesture handling in Safari.
    if (event.cancelable && (touch.clientX <= 24 || touch.clientX >= innerWidth - 24)) {
      event.preventDefault();
    }
  }, {passive:false});
  sheet.addEventListener('touchmove', event => {
    if (!touchStart || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (touch.identifier !== touchStart.id) return;
    const x = Math.abs(touch.clientX - touchStart.x);
    const y = Math.abs(touch.clientY - touchStart.y);
    if (!touchStart.horizontal && y >= 12 && y > x * 1.25) {
      touchStart = null;
      return;
    }
    if (x >= 12 && x > y * 1.25) touchStart.horizontal = true;
    if (touchStart.horizontal && event.cancelable) event.preventDefault();
  }, {passive:false});
  sheet.addEventListener('touchcancel', () => { touchStart = null; });
  sheet.addEventListener('touchend', event => {
    const start = touchStart;
    touchStart = null;
    if (!start || event.touches.length) return;
    const end = Array.from(event.changedTouches).find(touch => touch.identifier === start.id);
    if (!end) return;
    const dx = end.clientX - start.x, dy = end.clientY - start.y;
    if (Math.abs(dx) < 32 || Math.abs(dx) <= 1.25 * Math.abs(dy)) return;
    if (event.cancelable) event.preventDefault();
    // A rejected drag also animates (the sheet springs back). After pointerup,
    // only a change of page means the engine has already handled the swipe.
    requestAnimationFrame(() => {
      if (version !== start.version || !view.open || sheet.hidden ||
          sheet.classList.contains('zoomed') || reader?.layout === 'spread' ||
          currentPage() !== start.page) return;
      move(dx < 0 ? 1 : -1);
    });
  }, {passive:false});
})();
