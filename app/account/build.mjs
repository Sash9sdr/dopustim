import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const temp = mkdtempSync(join(tmpdir(), 'dopustim-account-'));
try {
  const stylesheet = join(temp, 'index.css');
  const tailwind = new URL('./node_modules/@tailwindcss/cli/dist/index.mjs', import.meta.url);
  execFileSync(process.execPath, [fileURLToPath(tailwind), '-i', 'index.css', '-o', stylesheet, '--minify'], { stdio: 'inherit' });
  const bundle = await build({
    entryPoints: ['App.tsx'],
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['es2022', 'safari16'],
    jsx: 'automatic',
    legalComments: 'inline',
    write: false,
  });
  const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const scene = readFileSync(new URL('./great-hall.webp', import.meta.url)).toString('base64');
  const candle = readFileSync(new URL('./floating-candle.webp', import.meta.url)).toString('base64');
  const html = new URL('../newspaper-archive.html', import.meta.url);
  // Ship the shared tokens inside the existing HTML release bundle.
  const motion = readFileSync(new URL('./motion.css', import.meta.url), 'utf8').trim();
  const template = [
    '<template id="storefront-motion"><style id="storefront-motion">' + motion + '</style></template>',
    '<template id="customer-account-template">',
    '<!-- Built from app/account/App.tsx and index.css with pnpm build. -->',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="theme-color" content="#fbf9f6">',
    '<meta name="robots" content="noindex, nofollow">',
    '<title>Личный кабинет — Допустим,</title>',
    '<style>' + readFileSync(stylesheet, 'utf8').trim() + '</style>',
    '<!-- storefront-motion -->',
    '<!-- customer-account-body -->',
    '<div id="customer-account-root" data-logo="ACCOUNT_LOGO" data-scene="data:image/webp;base64,' + scene +
      '" data-candle="data:image/webp;base64,' + candle + '"></div>',
    '<noscript><p>Для входа в личный кабинет включите JavaScript. <a href="/#gifts">Все подарки</a></p></noscript>',
    '<script>' + script.trim() + '</script>',
    '</template>',
  ].join('\n');
  const current = readFileSync(html, 'utf8');
  const previous = /(?:<template id="storefront-motion">[\s\S]*?<\/template>\s*)?<template id="customer-account-template">[\s\S]*?<\/template>/;
  const withTemplate = previous.test(current)
    ? current.replace(previous, () => template)
    : current.replace(/<template id="gift-picker-template">/, () => template + '\n<template id="gift-picker-template">');
  if (current !== withTemplate) writeFileSync(html, withTemplate);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
