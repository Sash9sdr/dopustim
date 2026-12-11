import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: [fileURLToPath(new URL('./storefront-glass.tsx', import.meta.url))],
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

// Keep the checked-in browser bundle content-addressed and cacheable across pages.
const assetDir = new URL('../assets/storefront/', import.meta.url);
const js = ('/*! bilalgursen/liquid-glass, bd3f621. ' + license.trim() + '\n*/\n' + script.trim() + '\n').replace(/\r\n/g, '\n');
const name = createHash('sha256').update(js).digest('hex') + '.js';
mkdirSync(assetDir, { recursive: true });
writeFileSync(new URL(name, assetDir), js);
const generated = [
  '<!-- storefront-glass-bundle:start -->',
  '<script defer src="/assets/storefront/' + name + '"></script>',
  '<!-- storefront-glass-bundle:end -->',
].join('\n');

const next = source.replace(slot, () => generated);
if (next !== source) writeFileSync(html, next);
