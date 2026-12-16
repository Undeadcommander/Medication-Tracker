// Builds dist/_headers (Cloudflare Pages response headers) from the public/_headers template.
// The Content-Security-Policy allows index.html's inline boot scripts by their SHA-256 hashes, which
// change whenever those scripts do, so they are computed from the built index.html on every build
// instead of being pasted in by hand. See vite.config.ts (dosely-instant-startup) and public/_headers.
import { createHash } from 'node:crypto';

/** Cloudflare Pages ignores header lines longer than this (https://developers.cloudflare.com/pages/platform/limits/). */
export const MAX_HEADER_LINE = 2000;

const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
const EXECUTABLE_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module']);

/** CSP source expressions ('sha256-…') for every inline script the browser would run in `html`. */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const [, attrs = '', body = ''] of html.matchAll(SCRIPT_RE)) {
    if (/\bsrc\s*=/i.test(attrs)) continue;
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase() ?? '';
    if (!EXECUTABLE_TYPES.has(type) || body.trim() === '') continue;
    // Browsers hash the script as the HTML parser leaves it, with CRLF/CR line breaks turned into LF
    // (a Windows checkout has CRLF files).
    const text = body.replace(/\r\n?/g, '\n');
    hashes.push(`'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`);
  }
  return [...new Set(hashes)];
}

/**
 * The origin the app calls the reminder server on (VITE_API_BASE), for connect-src. Empty when it is
 * this site itself ('self' already covers it) or reminders are off ("none").
 */
export function apiOrigin(apiBase: string | undefined): string {
  const value = (apiBase ?? '').trim();
  if (!value || value === 'none' || !/^https?:\/\//i.test(value)) return '';
  return new URL(value).origin;
}

export interface HeaderInputs {
  /** The built index.html. */
  html: string;
  /** VITE_API_BASE as the build saw it. */
  apiBase: string | undefined;
  /** Firebase authDomain (src/firebase-config.json), e.g. "sign-in-for-med.firebaseapp.com". */
  firebaseAuthDomain: string;
}

/** Fills public/_headers' {{placeholders}}; throws if one is left or a line gets too long. */
export function renderHeaders(template: string, { html, apiBase, firebaseAuthDomain }: HeaderInputs): string {
  const scriptHashes = inlineScriptHashes(html);
  if (scriptHashes.length === 0) throw new Error('index.html has no inline scripts to hash: is this the built file?');
  const values: Record<string, string> = {
    INLINE_SCRIPT_HASHES: scriptHashes.join(' '),
    API_ORIGIN: apiOrigin(apiBase),
    FIREBASE_AUTH_ORIGIN: `https://${firebaseAuthDomain}`,
  };
  // Comment lines are left as written. (An empty value leaves a double space, which CSP ignores.)
  const out = template
    .split('\n')
    .map((line) => {
      if (line.trimStart().startsWith('#')) return line;
      const filled = line.replace(/\{\{([A-Z_]+)\}\}/g, (match, key: string) => (key in values ? values[key]! : match));
      const leftover = /\{\{[^}]*\}\}/.exec(filled);
      if (leftover) throw new Error(`public/_headers: unknown placeholder ${leftover[0]}`);
      return filled;
    })
    .join('\n');
  const long = out.split(/\r?\n/).find((line) => line.length > MAX_HEADER_LINE);
  if (long) throw new Error(`public/_headers: a line is ${long.length} characters, over Cloudflare's ${MAX_HEADER_LINE}: ${long.slice(0, 80)}…`);
  return out;
}
