import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { crc32, inflateSync } from 'node:zlib';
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

  it("never turns the app's CSP off for a path (/__/auth/* is the Pages Function's, which sends Firebase's headers)", () => {
    for (const rule of parseRules(template)) {
      expect(rule.lines.some((l) => l.startsWith('! Content-Security-Policy')), rule.path).toBe(false);
    }
  });

  it('gives each path at most one Cache-Control rule', () => {
    const rules = parseRules(template);
    const matches = (pattern: string, path: string) =>
      new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(path);
    const paths = [
      '/',
      '/index.html',
      '/sw.js',
      '/manifest.webmanifest',
      '/assets/index-abc.js',
      '/splash/splash-1179x2556-dark.png',
      '/__/auth/handler',
      '/icons/icon.svg',
    ];
    for (const path of paths) {
      const setting = rules.filter((r) => matches(r.path, path) && r.lines.some((l) => l.startsWith('Cache-Control:')));
      expect(setting.length, path).toBeLessThanOrEqual(1);
    }
    const immutable = rules.find((r) => r.path === '/assets/*')!;
    expect(immutable.lines).toContain('Cache-Control: public, max-age=31536000, immutable');
    const splash = rules.find((r) => r.path === '/splash/*')!;
    expect(splash.lines).toContain('Cache-Control: public, max-age=604800');
    for (const path of ['/', '/index.html', '/sw.js', '/manifest.webmanifest']) {
      expect(rules.find((r) => r.path === path)!.lines, path).toContain('Cache-Control: no-cache');
    }
  });

  it('every apple-touch-startup-image in index.html matches public/splash 1:1 with exact PNG dimensions and themes', () => {
    const tags = [...indexHtml.matchAll(/<link\s+rel="apple-touch-startup-image"\s+href="([^"]+)"\s+media="([^"]+)"\s*\/>/g)];
    expect(tags.length).toBe(22);
    const referencedFiles = new Set<string>();
    const themesBySize = new Map<string, Set<string>>();
    for (const [, href, media] of tags) {
      const dw = Number(/device-width:\s*(\d+)px/.exec(media)?.[1]);
      const dh = Number(/device-height:\s*(\d+)px/.exec(media)?.[1]);
      const dpr = Number(/-webkit-device-pixel-ratio:\s*(\d+)/.exec(media)?.[1]);
      const scheme = /prefers-color-scheme:\s*(light|dark)/.exec(media)?.[1];
      expect(scheme).toBeTruthy();
      const expectedW = dw * dpr;
      const expectedH = dh * dpr;
      const expectedFile = `splash-${expectedW}x${expectedH}-${scheme}.png`;
      expect(href).toBe(`/splash/${expectedFile}`);
      referencedFiles.add(expectedFile);
      const sizeKey = `${expectedW}x${expectedH}`;
      if (!themesBySize.has(sizeKey)) themesBySize.set(sizeKey, new Set());
      themesBySize.get(sizeKey)!.add(scheme!);

      const filePath = resolve(root, 'public', 'splash', expectedFile);
      const buf = readFileSync(filePath);
      // Verify PNG signature, IHDR width/height/format, chunk CRCs, exact EOF at IEND, decodable IDAT, and light vs dark brightness.
      expect(buf.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      expect(buf.readUInt32BE(16)).toBe(expectedW);
      expect(buf.readUInt32BE(20)).toBe(expectedH);
      expect(buf[24], expectedFile).toBe(8); // 8-bit depth
      expect(buf[25], expectedFile).toBe(2); // 24-bit RGB
      expect(buf[28], expectedFile).toBe(0); // non-interlaced
      const idats: Buffer[] = [];
      let off = 8;
      let sawIend = false;
      while (off < buf.length) {
        const len = buf.readUInt32BE(off);
        const typeAndData = buf.subarray(off + 4, off + 8 + len);
        const type = typeAndData.subarray(0, 4).toString('ascii');
        const expectedCrc = buf.readUInt32BE(off + 8 + len);
        expect(crc32(typeAndData) >>> 0, `${expectedFile} ${type} CRC`).toBe(expectedCrc);
        if (type === 'IDAT') idats.push(buf.subarray(off + 8, off + 8 + len));
        off += 12 + len;
        if (type === 'IEND') {
          sawIend = true;
          expect(off, `${expectedFile} trailing bytes after IEND`).toBe(buf.length);
          break;
        }
      }
      expect(sawIend, expectedFile).toBe(true);
      const raw = inflateSync(Buffer.concat(idats));
      expect(raw.length, expectedFile).toBe(expectedH * (expectedW * 3 + 1));
      // Pixel (0, 0) is unfiltered regardless of PNG row filter type (a=b=c=0).
      const lum = (raw[1]! + raw[2]! + raw[3]!) / 3;
      if (scheme === 'light') expect(lum, expectedFile).toBeGreaterThan(180);
      else expect(lum, expectedFile).toBeLessThan(80);
    }
    for (const [size, schemes] of themesBySize) {
      expect([...schemes].sort(), size).toEqual(['dark', 'light']);
    }
    const diskFiles = readdirSync(resolve(root, 'public', 'splash')).sort();
    expect(diskFiles).toEqual([...referencedFiles].sort());
  });
});
