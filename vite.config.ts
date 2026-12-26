/// <reference types="vitest/config" />
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { configDefaults } from 'vitest/config';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
// Explicit extension and import attributes keep this config loadable by Vite's native config loader.
import { renderHeaders } from './scripts/cloudflareHeaders.ts';
import { buildVersion } from './scripts/buildVersion.ts';
import { noMissingAssets } from './scripts/missingAssets.ts';
import { startupSizeLimit } from './scripts/startupSize.ts';
import firebaseConfig from './src/firebase-config.json' with { type: 'json' };

// Cloudflare Pages builds expose the commit as CF_PAGES_COMMIT_SHA; the sign-in screen shows it as
// "Build <sha>" (src/lib/auth.ts). An explicit VITE_BUILD_ID wins.
if (!process.env.VITE_BUILD_ID && process.env.CF_PAGES_COMMIT_SHA) process.env.VITE_BUILD_ID = process.env.CF_PAGES_COMMIT_SHA;

/**
 * Production startup optimizations:
 * 1. Inlines the entry stylesheet (~5 kB gzip) directly into dist/index.html so first paint is
 *    never blocked on an external CSS round-trip (zero blank-screen delay on cold loads too).
 * 2. Stamps dist/sw.js with a content-hashed PRECACHE_VERSION and PRECACHE_ASSETS manifest for
 *    instant Cache-First repeat launches (excluding Firebase and the 1.7 MB zxcvbn engine so
 *    guests don't download them; Firebase chunks are runtime-cached on first use for signed-in users).
 * 3. Writes dist/_headers (Cloudflare Pages security and cache headers) from public/_headers, with
 *    the Content-Security-Policy hashes of the built index.html's inline scripts.
 */
function instantStartupPlugin(): Plugin {
  let outDir = 'dist';
  let publicDir = 'public';
  let written = false;
  let apiBase: string | undefined;
  let firebaseAuthDomain = firebaseConfig.authDomain;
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
      apiBase = config.env.VITE_API_BASE;
      // Same override rule as src/lib/auth.ts, so a build with another Firebase project can frame its sign-in iframe.
      firebaseAuthDomain = String(config.env.VITE_FIREBASE_AUTH_DOMAIN ?? '').trim() || firebaseConfig.authDomain;
    },
    generateBundle(_options, bundle) {
      const htmlAsset = bundle['index.html'];
      if (htmlAsset && htmlAsset.type === 'asset' && typeof htmlAsset.source === 'string') {
        // Strip developer HTML comments so production index.html doesn't ship them.
        let html = htmlAsset.source.replace(/<!--[\s\S]*?-->\s*/g, '');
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
        // Lazy chunks that share code with the entry list its stylesheet to preload. It's inlined and
        // gone: the 404 would make the app reload itself (e.g. on the first tap on Google sign-in).
        for (const item of Object.values(bundle)) {
          if (item.type === 'chunk') for (const f of inlinedFiles) item.viteMetadata?.importedCss.delete(f);
        }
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
    buildStart() {
      written = false;
    },
    writeBundle() {
      written = true;
    },
    closeBundle() {
      // Also runs after a failed build, where a missing dist/index.html would hide the real error.
      if (!written) return;
      const templatePath = resolve(publicDir, 'sw.js');
      const swPath = resolve(outDir, 'sw.js');
      const src = readFileSync(templatePath, 'utf8');
      const versionMarker = "const PRECACHE_VERSION = 'dev';";
      const assetsMarker = 'const PRECACHE_ASSETS = [];';
      if (!src.includes(versionMarker) || !src.includes(assetsMarker)) {
        throw new Error('public/sw.js is missing PRECACHE_VERSION or PRECACHE_ASSETS markers');
      }
      const headers = renderHeaders(readFileSync(resolve(publicDir, '_headers'), 'utf8'), {
        html: readFileSync(resolve(outDir, 'index.html'), 'utf8'),
        apiBase,
        firebaseAuthDomain,
      });
      writeFileSync(resolve(outDir, '_headers'), headers, 'utf8');

      // The service worker replays the cached page with the headers it was stored with (CSP included),
      // so a headers-only change must also bump the cache version, or devices keep the old policy.
      const version = createHash('sha256').update(precacheVersion).update('\0').update(headers).digest('hex').slice(0, 12);
      const next = src
        .replace(versionMarker, `const PRECACHE_VERSION = '${version}';`)
        .replace(assetsMarker, `const PRECACHE_ASSETS = ${JSON.stringify(precacheAssets)};`);
      writeFileSync(swPath, next, 'utf8');
    },
  };
}

export default defineConfig({
  plugins: [react(), instantStartupPlugin(), buildVersion(), startupSizeLimit(112), noMissingAssets()],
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
