/// <reference types="vitest/config" />
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { configDefaults } from 'vitest/config';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Production startup optimizations:
 * 1. Inlines the entry stylesheet (~5 kB gzip) directly into dist/index.html so first paint is
 *    never blocked on an external CSS round-trip (zero blank-screen delay on cold loads too).
 * 2. Stamps dist/sw.js with a content-hashed PRECACHE_VERSION and PRECACHE_ASSETS manifest for
 *    instant Cache-First repeat launches (excluding Firebase and the 1.7 MB zxcvbn engine so
 *    guests don't download them; Firebase chunks are runtime-cached on first use for signed-in users).
 */
function instantStartupPlugin(): Plugin {
  let outDir = 'dist';
  let publicDir = 'public';
  let shouldWrite = true;
  let precacheAssets: string[] = [];
  let precacheVersion = 'dev';

  const isFirebaseOrStrengthChunk = (fileName: string, moduleIds: readonly string[]): boolean => {
    if (fileName.includes('strengthEngine')) return true;
    return moduleIds.some((id) => {
      const norm = id.replace(/\\/g, '/');
      return (
        norm.includes('/node_modules/@firebase/') ||
        norm.includes('/node_modules/firebase/') ||
        norm.includes('/node_modules/@zxcvbn-ts/') ||
        norm.includes('/src/lib/strengthEngine.ts')
      );
    });
  };

  return {
    name: 'dosely-instant-startup',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      publicDir = config.publicDir;
      shouldWrite = config.build.write !== false;
    },
    generateBundle(_options, bundle) {
      const htmlAsset = bundle['index.html'];
      if (htmlAsset && htmlAsset.type === 'asset' && typeof htmlAsset.source === 'string') {
        let html = htmlAsset.source;
        // Find and inline the entry CSS stylesheet(s) referenced in index.html.
        const linkRe = /<link\s+rel="stylesheet"[^>]*href="([^"]*assets\/index-[^"]+\.css)"[^>]*>\s*/g;
        const inlinedFiles: string[] = [];
        html = html.replace(linkRe, (full, href: string) => {
          const fileName = href.slice(href.indexOf('assets/'));
          const cssAsset = bundle[fileName];
          if (!cssAsset || cssAsset.type !== 'asset') return full;
          const cssText = typeof cssAsset.source === 'string' ? cssAsset.source : Buffer.from(cssAsset.source).toString('utf8');
          inlinedFiles.push(fileName);
          // Escape any accidental closing style tag inside CSS strings.
          const safeCss = cssText.replace(/<\/style/gi, '<\\/style');
          return `<style>${safeCss}</style>\n`;
        });
        htmlAsset.source = html;
        for (const f of inlinedFiles) delete bundle[f];
      }

      // Build the precache manifest for the service worker.
      const staticPublicAssets = ['manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png'];
      const assets = new Set<string>(['./', ...staticPublicAssets]);
      const hash = createHash('sha256');
      if (htmlAsset && htmlAsset.type === 'asset') {
        hash.update(typeof htmlAsset.source === 'string' ? htmlAsset.source : Buffer.from(htmlAsset.source));
      }
      // Hash static public files too so icon/manifest-only changes bump PRECACHE_VERSION.
      for (const pubFile of staticPublicAssets) {
        try {
          hash.update(pubFile);
          hash.update(readFileSync(resolve(publicDir, pubFile)));
        } catch {
          /* ignore if absent */
        }
      }

      for (const [fileName, item] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        if (!fileName.startsWith('assets/')) continue;
        if (item.type === 'chunk') {
          if (isFirebaseOrStrengthChunk(fileName, item.moduleIds)) continue;
          assets.add(fileName);
          hash.update(fileName);
          hash.update(item.code);
        } else if (item.type === 'asset' && fileName.endsWith('.css')) {
          assets.add(fileName);
          hash.update(fileName);
          hash.update(typeof item.source === 'string' ? item.source : Buffer.from(item.source));
        }
      }

      precacheAssets = [...assets];
      precacheVersion = hash.digest('hex').slice(0, 12);
    },
    closeBundle() {
      if (!shouldWrite) return;
      const templatePath = resolve(publicDir, 'sw.js');
      const swPath = resolve(outDir, 'sw.js');
      const src = readFileSync(templatePath, 'utf8');
      const versionMarker = "const PRECACHE_VERSION = 'dev';";
      const assetsMarker = 'const PRECACHE_ASSETS = [];';
      if (!src.includes(versionMarker) || !src.includes(assetsMarker)) {
        throw new Error('public/sw.js is missing PRECACHE_VERSION or PRECACHE_ASSETS markers');
      }
      const next = src
        .replace(versionMarker, `const PRECACHE_VERSION = '${precacheVersion}';`)
        .replace(assetsMarker, `const PRECACHE_ASSETS = ${JSON.stringify(precacheAssets)};`);
      writeFileSync(swPath, next, 'utf8');
    },
  };
}

export default defineConfig({
  plugins: [react(), instantStartupPlugin()],
  // Firebase/Firestore is a lazily loaded chunk (~580 kB, signed-in users only), and so is the passphrase
  // strength checker (zxcvbn and its dictionaries, ~1.7 MB, fetched only when a passphrase is chosen).
  build: { chunkSizeWarningLimit: 1800 },
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:8787' },
  },
  // worker/ (the Cloudflare reminder server) has its own package, runtime and tests.
  test: { exclude: [...configDefaults.exclude, 'worker/**'] },
});
