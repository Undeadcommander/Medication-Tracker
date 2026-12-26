/**
 * Fails the production build when a script lists a file to preload that isn't in the build. The browser would get
 * a 404 for it, and the app takes that for an outdated page and reloads (see vite:preloadError in src/main.tsx).
 */
import type { Plugin } from 'vite';

type Bundle = Record<string, { type: 'chunk'; code: string } | { type: 'asset' }>;

/** Files named in the scripts' preload lists that the build doesn't have, as "script -> file". */
export function missingAssets(bundle: Bundle): string[] {
  const missing = new Set<string>();
  for (const [file, item] of Object.entries(bundle)) {
    if (item.type !== 'chunk') continue;
    for (const [, dep] of item.code.matchAll(/["'`](assets\/[\w./-]+\.(?:js|css))["'`]/g)) {
      if (!bundle[dep]) missing.add(`${file} -> ${dep}`);
    }
  }
  return [...missing];
}

export function noMissingAssets(): Plugin {
  return {
    name: 'no-missing-assets',
    apply: 'build',
    enforce: 'post',
    // Vite fills in the preload lists after the plugins' generateBundle.
    writeBundle(_options, bundle) {
      const missing = missingAssets(bundle as unknown as Bundle);
      if (missing.length) this.error(`Scripts preload files that aren't in the build:\n${missing.map((m) => `  ${m}`).join('\n')}`);
    },
  };
}
