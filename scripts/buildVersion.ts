/**
 * Publishes /version.json, naming the commit a build came from, so anyone can check what the live site is running.
 * Cloudflare Pages sets CF_PAGES_COMMIT_SHA; builds made elsewhere say "local".
 */
import type { Plugin } from 'vite';

export function buildVersion(): Plugin {
  return {
    name: 'build-version',
    apply: 'build',
    generateBundle() {
      const source = `${JSON.stringify({ commit: process.env.CF_PAGES_COMMIT_SHA || 'local' })}\n`;
      this.emitFile({ type: 'asset', fileName: 'version.json', source });
    },
  };
}
