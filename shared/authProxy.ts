// Reverse proxy for Firebase Authentication's sign-in helper pages (/__/auth/*), run on Cloudflare
// Pages by functions/__/auth/[[path]].ts. This is Option 3 of Firebase's "Best practices for using
// signInWithRedirect" (https://firebase.google.com/docs/auth/web/redirect-best-practices): the
// browser only ever sees the app's own origin, which Safari requires for redirect sign-in in
// iPhone/iPad Home Screen apps, and the helpers are always the ones Google currently serves from
// <project>.firebaseapp.com (no stale copies to re-download).
//
// The forwarding must be transparent to the browser (Firebase: "this cannot be done via a 302
// Redirect"), so the upstream response is passed through as-is apart from hop-by-hop headers.
import firebaseConfig from '../src/firebase-config.json';

/** Where Firebase hosts this project's helpers, e.g. https://sign-in-for-med.firebaseapp.com. */
export const FIREBASE_AUTH_UPSTREAM = `https://${firebaseConfig.authDomain}`;

/** Only these paths are forwarded (the function's route guarantees it; checked again here). */
const PROXIED_PREFIX = '/__/auth/';

/** Firebase's helpers are fetched with GET and, for some providers, POSTed back to. */
const ALLOWED_METHODS = ['GET', 'HEAD', 'POST'];

/**
 * Request headers worth forwarding. Everything else (cookies, Cloudflare's cf-* and x-forwarded-*
 * headers, the app origin's Host) stays behind: the helpers need none of it.
 */
const FORWARDED_REQUEST_HEADERS = ['accept', 'accept-language', 'content-type', 'user-agent', 'if-none-match', 'if-modified-since'];

/** Hop-by-hop headers (RFC 9110 §7.6.1) never pass through a proxy. */
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'];

const plain = (status: number, text: string, extra: Record<string, string> = {}) =>
  new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra },
  });

/** Forwards one /__/auth/* request to Firebase and returns its response, unchanged in substance. */
export async function proxyFirebaseAuth(request: Request, upstream = FIREBASE_AUTH_UPSTREAM): Promise<Response> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(PROXIED_PREFIX)) return plain(404, 'Not found');
  if (!ALLOWED_METHODS.includes(request.method)) return plain(405, 'Method not allowed', { Allow: ALLOWED_METHODS.join(', ') });

  const target = new URL(url.pathname + url.search, upstream);
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  let res: Response;
  try {
    res = await fetch(target, {
      method: request.method,
      headers,
      // Sign-in form posts are small; buffering avoids streaming-body differences between runtimes.
      body: request.method === 'POST' ? await request.arrayBuffer() : undefined,
      // Pass any redirect back to the browser instead of following it here.
      redirect: 'manual',
    });
  } catch {
    return plain(502, 'Sign-in is temporarily unavailable. Please try again.');
  }

  const out = new Headers(res.headers);
  for (const name of HOP_BY_HOP) out.delete(name);
  // A redirect that points back into Firebase's helpers stays on this origin.
  const location = out.get('location');
  if (location) {
    try {
      const next = new URL(location, target);
      if (next.origin === new URL(upstream).origin && next.pathname.startsWith(PROXIED_PREFIX)) {
        out.set('location', next.pathname + next.search + next.hash);
      }
    } catch {
      /* unparseable Location: pass it through unchanged */
    }
  }
  if (!out.has('x-content-type-options')) out.set('X-Content-Type-Options', 'nosniff');

  const noBody = request.method === 'HEAD' || res.status === 204 || res.status === 304;
  return new Response(noBody ? null : res.body, { status: res.status, statusText: res.statusText, headers: out });
}
