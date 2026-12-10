import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { GlassButton } from './vendor/liquid-glass/glass-button';
import { GlassCard } from './vendor/liquid-glass/glass-card';
import {
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuTrigger,
} from './vendor/liquid-glass/glass-dropdown-menu';
import { GlassLayer } from './vendor/liquid-glass/glass-layer';

const primary = '.liquid-cta, .gift-primary, .account-primary';
const controls = [
  primary,
  '.brand-bar .account-entry, .landing-hero-cta, .shelf-back, .step-arrow, .shelf-example summary',
  '.catalog-account, .catalog-arrow, .catalog-read, .reading-bar .close, .reading-controls button',
  '.gift-workspace :is(button, summary, label.gift-pick, .gift-choices label)',
  '.gift-workspace a.gift-link:not([href="/privacy"]), .gift-bar .book-bar-tools a',
  '#account-dialog button',
  '#customer-account-root :is(button, .order-row, a.quiet-link[href="/"])',
].join(', ');
const groups = '.reading-controls, .gift-page-nav';
const panels = '.gift-option .gift-copy';
// Moving newspaper scenes and form rows use the CSS surface. Capturing them into
// a canvas during a turn can block input and briefly cover the selected label.
const enhancedButtons = '.home-hero .home-action, .home-steps .home-action, #open-questionnaire';
const tabs = '.catalog-tabs, .volumes-nav';
const routeItems = [
  ['Все подарки', '/#gifts'],
  ['Персональная газета', '/newspaper#archive'],
  ['Книга на заказ', '/books'],
  ['Личный кабинет', '/account'],
];
const buttonOptics = {
  borderColor: '#fff',
  borderAlpha: .88,
  borderWidth: 1.65,
  rim: 1.2,
  shadow: .55,
};

type TabGroup = {
  host: HTMLElement;
  options: HTMLButtonElement[];
  selected: number;
};

function upgradeTabs(host: HTMLElement): TabGroup {
  const options = [...host.querySelectorAll('button')];
  host.setAttribute('role', 'radiogroup');
  for (const option of options) option.setAttribute('role', 'radio');
  host.addEventListener('keydown', event => {
    const focused = options.indexOf(event.target as HTMLButtonElement);
    if (focused < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    let target: number;
    switch (event.key) {
      case 'ArrowLeft': target = focused + options.length - 1; break;
      case 'ArrowRight': target = focused + 1; break;
      case 'Home': target = 0; break;
      case 'End': target = options.length - 1; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    const option = options[target % options.length];
    option.focus();
    option.click();
  });
  return { host, options, selected: -2 };
}

function syncTabs(tab: TabGroup) {
  const selected = tab.options.findIndex(option => option.getAttribute('aria-current') === 'true');
  if (selected === tab.selected) return;
  tab.selected = selected;
  for (const [index, option] of tab.options.entries()) {
    const current = index === selected;
    option.setAttribute('aria-checked', String(current));
    option.tabIndex = current || selected === -1 && index === 0 ? 0 : -1;
  }
}

function HeaderMenu({ solid }: { solid: boolean }) {
  if (solid) {
    return (
      <details className="client-menu-fallback" onKeyDown={event => {
        if (event.key !== 'Escape' || !event.currentTarget.open) return;
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }}>
        <summary>Меню</summary>
        <nav aria-label="Меню сайта">
          {routeItems.map(([label, href]) => <a key={href} href={href}>{label}</a>)}
        </nav>
      </details>
    );
  }

  return (
    <>
      <GlassButton material="clear" tint={0} pull={false} asChild>
        <a className="client-header-link" href="/account">Личный кабинет</a>
      </GlassButton>
      <GlassDropdownMenu>
        <GlassDropdownMenuTrigger className="client-menu-trigger">
          Меню
          <svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
            <path d="m5 8 5 5 5-5" />
          </svg>
        </GlassDropdownMenuTrigger>
        <GlassDropdownMenuContent align="end" className="client-menu-content">
          {routeItems.map(([label, href]) => (
            <GlassDropdownMenuItem className="client-menu-item" key={href} onSelect={() => location.assign(href)}>
              {label}
            </GlassDropdownMenuItem>
          ))}
        </GlassDropdownMenuContent>
      </GlassDropdownMenu>
    </>
  );
}

function mountStorefrontGlass() {
  const solid = matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active)');
  const root = createRoot(document.createElement('div'));
  const tabGroups = [...document.querySelectorAll<HTMLElement>(tabs)].map(upgradeTabs);
  const header = document.querySelector<HTMLElement>('[data-client-menu]');
  const ids = new WeakMap<HTMLElement, string>();
  for (const group of tabGroups) syncTabs(group);
  let serial = 0;
  let scheduled = false;
  let lastSolid: boolean | undefined;
  let previousLayers: HTMLElement[] = [];
  let observed = new Set<HTMLElement>();
  const visible = new Set<HTMLElement>();
  const canEnhance = typeof IntersectionObserver !== 'undefined' && typeof ResizeObserver !== 'undefined';
  const compact = matchMedia('(max-width: 700px)');
  const visibility = canEnhance ? new IntersectionObserver(entries => {
    for (const entry of entries) {
      const host = entry.target as HTMLElement;
      if (entry.isIntersecting) visible.add(host);
      else visible.delete(host);
    }
    schedule();
  }) : undefined;

  function update() {
    scheduled = false;
    for (const button of document.querySelectorAll<HTMLElement>(controls)) {
      button.dataset.clientGlass = button.matches(primary) ? 'primary' : 'button';
      if (!button.hasAttribute('data-glass-host')) button.dataset.glassHost = '';
    }
    for (const group of document.querySelectorAll<HTMLElement>(groups)) {
      group.dataset.clientGlass = 'group';
      if (!group.hasAttribute('data-glass-host')) group.dataset.glassHost = '';
    }

    const enabled = canEnhance && !solid.matches;
    const targets = enabled
      ? [...document.querySelectorAll<HTMLElement>(compact.matches ? enhancedButtons : enhancedButtons + ', ' + panels)]
      : [];
    const next = new Set(targets);
    for (const host of observed) {
      if (next.has(host)) continue;
      visibility?.unobserve(host);
      visible.delete(host);
    }
    for (const host of next) if (!observed.has(host)) visibility?.observe(host);
    observed = next;
    const active = targets.filter(host => visible.has(host));
    if (lastSolid === !enabled && active.length === previousLayers.length &&
        active.every((host, index) => host === previousLayers[index])) return;
    lastSolid = !enabled;
    previousLayers = active;

    const layers = active.map(host => {
      if (!ids.has(host)) ids.set(host, String(++serial));
      const layer = host.matches(panels)
        ? <GlassCard material="clear" tint={0.19} blur={5} className="client-gift-card-glass" aria-hidden="true" />
        : <GlassLayer
            material="clear"
            tint={0}
            blur={1.8}
            optics={buttonOptics}
            backdrop={host.matches('#open-questionnaire') ? '.selection' : '.home-hero, .home-steps'}
            except="[data-client-glass]"
            pull={false}
          />;
      return createPortal(layer, host, ids.get(host)!);
    });
    root.render([
      header && createPortal(<HeaderMenu solid={!enabled} />, header, 'main-navigation'),
      ...layers,
    ]);
  }

  function schedule() {
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(update);
    }
  }

  solid.addEventListener('change', schedule);
  compact.addEventListener('change', schedule);
  const selector = [controls, groups, panels].join(', ');
  const relevant = (node: Node) => node instanceof Element && (node.matches(selector) || !!node.querySelector(selector));
  const observer = new MutationObserver(mutations => {
    const changed = mutations.filter(mutation => mutation.type === 'attributes');
    for (const group of tabGroups) {
      if (changed.some(mutation => group.host.contains(mutation.target))) syncTabs(group);
    }
    if (mutations.some(mutation => mutation.type === 'childList' &&
      [...mutation.addedNodes, ...mutation.removedNodes].some(relevant))) schedule();
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current'] });
  update();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountStorefrontGlass, { once: true });
} else {
  mountStorefrontGlass();
}
