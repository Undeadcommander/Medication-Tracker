/**
 * Fails the production build when the startup download grows past a limit, so size creeps back only on purpose.
 * Counted, gzipped: index.html, the scripts it loads and everything they import statically, and its stylesheets.
 * Chunks loaded later with import() don't count. (Cloudflare serves Brotli, so visitors download a little less.)
 */
import { gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

/** The parts of a Rolldown output bundle this reads. */
type BundleItem =
  | { type: 'chunk'; code: string; isEntry: boolean; imports: string[] }
  | { type: 'asset'; source: string | Uint8Array };
export type Bundle = Record<string, BundleItem>;

/** The startup files with their gzipped size in bytes, largest first. */
export function startupFiles(bundle: Bundle): Array<{ file: string; gzip: number }> {
  const files = new Set<string>();
  const add = (file: string) => {
    const item = bundle[file];
    if (!item || files.has(file)) return;
    files.add(file);
    if (item.type === 'chunk') item.imports.forEach(add);
  };
  const text = (item: BundleItem) =>
    item.type === 'chunk' ? item.code : typeof item.source === 'string' ? item.source : Buffer.from(item.source).toString('utf8');
  add('index.html');
  const html = bundle['index.html'];
  if (html) for (const [, file] of text(html).matchAll(/<link\b[^>]*\bhref="[^"]*?(assets\/[^"]+\.css)"/g)) add(file);
  for (const [file, item] of Object.entries(bundle)) if (item.type === 'chunk' && item.isEntry) add(file);
  return [...files]
    .map((file) => ({ file, gzip: gzipSync(text(bundle[file])).length }))
    .sort((a, b) => b.gzip - a.gzip);
}

const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} kB`;

/** Throws when the startup files add up to more than `limitKb` (gzipped, 1 kB = 1000 bytes); otherwise returns a summary. */
export function checkStartupSize(bundle: Bundle, limitKb: number): string {
  const files = startupFiles(bundle);
  if (!files.some(({ file }) => file.endsWith('.js'))) throw new Error('Startup size check: no entry script in the build.');
  const total = files.reduce((sum, { gzip }) => sum + gzip, 0);
  if (total <= limitKb * 1000) return `Startup download: ${kb(total)} gzipped (limit ${limitKb} kB)`;
  throw new Error(
    [
      `Startup download is ${kb(total)} gzipped, over the ${limitKb} kB limit:`,
      ...files.map(({ file, gzip }) => `  ${kb(gzip).padStart(9)}  ${file}`),
      'Load new code with import() if the first screen does not need it, or raise the limit in vite.config.ts on purpose.',
    ].join('\n'),
  );
}

export function startupSizeLimit(limitKb: number): Plugin {
  return {
    name: 'startup-size-limit',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      this.info(checkStartupSize(bundle as unknown as Bundle, limitKb));
    },
  };
}
