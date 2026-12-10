import { readFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [new URL('./storefront-glass.tsx', import.meta.url).pathname],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022', 'safari16'],
  jsx: 'automatic',
  legalComments: 'inline',
  write: false,
});
const license = readFileSync(new URL('./vendor/liquid-glass/LICENSE', import.meta.url), 'utf8');
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const html = new URL('../newspaper-archive.html', import.meta.url);
const source = readFileSync(html, 'utf8');
const slot = /<!-- storefront-glass-bundle:start -->[\s\S]*?<!-- storefront-glass-bundle:end -->/;
if (!slot.test(source)) throw new Error('Missing storefront glass bundle slot');

const generated = [
  '<!-- storefront-glass-bundle:start -->',
  '<script>',
  '/*! bilalgursen/liquid-glass, bd3f621. ' + license.trim() + '\n*/',
  script.trim(),
  '</script>',
  '<!-- storefront-glass-bundle:end -->',
].join('\n');

const next = source.replace(slot, () => generated);
if (next !== source) writeFileSync(html, next);
