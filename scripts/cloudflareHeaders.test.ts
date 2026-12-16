import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { apiOrigin, inlineScriptHashes, MAX_HEADER_LINE, renderHeaders } from './cloudflareHeaders';

const root = resolve(__dirname, '..');
const template = readFileSync(resolve(root, 'public/_headers'), 'utf8');
const indexHtml = readFileSync(resolve(root, 'index.html'), 'utf8');
const sha = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;

/** public/_headers as { path: [header lines] }, in file order. */
function parseRules(text: string): Array<{ path: string; lines: string[] }> {
  const rules: Array<{ path: string; lines: string[] }> = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue;
    if (/^\s/.test(raw)) rules.at(-1)!.lines.push(raw.trim());
    else rules.push({ path: raw.trim(), lines: [] });
  }
  return rules;
}

const render = (apiBase = 'https://push.example.workers.dev/api') =>
  renderHeaders(template, { html: indexHtml, apiBase, firebaseAuthDomain: 'sign-in-for-med.firebaseapp.com' });

describe('inlineScriptHashes', () => {
  it('hashes inline scripts only, exactly as written', () => {
    const html = `<script>a()</script><script type="module" src="/x.js"></script><script type="application/json">{}</script><script type="module">b()</script><script> </script>`;
    expect(inlineScriptHashes(html)).toEqual([sha('a()'), sha('b()')]);
  });

  it('hashes line breaks as the browser sees them (CRLF and CR become LF)', () => {
    expect(inlineScriptHashes('<script>a()\r\nb()\rc()</script>')).toEqual([sha('a()\nb()\nc()')]);
  });

  it("finds both of index.html's boot scripts", () => {
    expect(inlineScriptHashes(indexHtml)).toHaveLength(2);
  });
});

describe('apiOrigin', () => {
  it('is the origin of an absolute VITE_API_BASE, else empty', () => {
    expect(apiOrigin('https://dosely-push.dosely-push-worker.workers.dev/api')).toBe('https://dosely-push.dosely-push-worker.workers.dev');
    expect(apiOrigin(undefined)).toBe('');
    expect(apiOrigin('none')).toBe('');
    expect(apiOrigin('/api')).toBe('');
  });
});

describe('public/_headers', () => {
  it('renders with every placeholder filled and every line within Cloudflare limits', () => {
    const out = render();
    for (const line of out.split(/\r?\n/)) if (!line.startsWith('#')) expect(line).not.toMatch(/\{\{/);
    for (const line of out.split(/\r?\n/)) expect(line.length).toBeLessThanOrEqual(MAX_HEADER_LINE);
    const csp = parseRules(out)[0]!.lines.find((l) => l.startsWith('Content-Security-Policy:'))!;
    for (const h of inlineScriptHashes(indexHtml)) expect(csp).toContain(h);
    expect(csp).toContain('connect-src \'self\' https://push.example.workers.dev ');
    expect(csp).toContain("frame-src 'self' https://sign-in-for-med.firebaseapp.com;");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
  });

  it('fails the build on an unknown placeholder', () => {
    expect(() =>
      renderHeaders(`${template}\n/x\n  X-Test: {{NOPE}}\n`, { html: indexHtml, apiBase: '', firebaseAuthDomain: 'a.firebaseapp.com' }),
    ).toThrow(/\{\{NOPE\}\}/);
  });

  it('starts with the site-wide security headers', () => {
    const [first] = parseRules(template);
    expect(first!.path).toBe('/*');
    expect(first!.lines.map((l) => l.split(':')[0])).toEqual(['Content-Security-Policy', 'X-Content-Type-Options', 'Referrer-Policy']);
  });

  it("turns the app's CSP off for the fallback sign-in helpers (they must be framable and run inline code)", () => {
    const auth = parseRules(template).find((r) => r.path === '/__/auth/*')!;
    expect(auth.lines).toContain('! Content-Security-Policy');
    expect(auth.lines.some((l) => l.startsWith('Content-Security-Policy:'))).toBe(false);
  });

  it('gives each path at most one Cache-Control rule', () => {
    const rules = parseRules(template);
    const matches = (pattern: string, path: string) =>
      new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(path);
    const paths = ['/', '/index.html', '/sw.js', '/manifest.webmanifest', '/assets/index-abc.js', '/__/auth/handler', '/icons/icon.svg'];
    for (const path of paths) {
      const setting = rules.filter((r) => matches(r.path, path) && r.lines.some((l) => l.startsWith('Cache-Control:')));
      expect(setting.length, path).toBeLessThanOrEqual(1);
    }
    const immutable = rules.find((r) => r.path === '/assets/*')!;
    expect(immutable.lines).toContain('Cache-Control: public, max-age=31536000, immutable');
    for (const path of ['/', '/index.html', '/sw.js', '/manifest.webmanifest']) {
      expect(rules.find((r) => r.path === path)!.lines, path).toContain('Cache-Control: no-cache');
    }
  });
});
