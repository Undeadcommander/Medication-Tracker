import { afterEach, describe, expect, it, vi } from 'vitest';
import { FIREBASE_AUTH_UPSTREAM, proxyFirebaseAuth } from './authProxy';

const APP = 'https://dosely.example';

function mockUpstream(response: Response | Error) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('proxyFirebaseAuth', () => {
  it("targets the project's firebaseapp.com helpers", () => {
    expect(FIREBASE_AUTH_UPSTREAM).toBe('https://sign-in-for-med.firebaseapp.com');
  });

  it('forwards path and query to Firebase and passes the page back unchanged', async () => {
    const fetchMock = mockUpstream(
      new Response('<html>handler</html>', { status: 200, headers: { 'Content-Type': 'text/html', 'Cache-Control': 'private, max-age=0' } }),
    );
    const res = await proxyFirebaseAuth(
      new Request(`${APP}/__/auth/handler?apiKey=k&authType=signInViaRedirect`, {
        headers: { Accept: 'text/html', Cookie: 'secret=1', 'CF-Connecting-IP': '1.2.3.4', 'User-Agent': 'UA' },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('<html>handler</html>');
    expect(res.headers.get('content-type')).toBe('text/html');
    expect(res.headers.get('cache-control')).toBe('private, max-age=0');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const [target, init] = fetchMock.mock.calls[0]!;
    expect(String(target)).toBe(`${FIREBASE_AUTH_UPSTREAM}/__/auth/handler?apiKey=k&authType=signInViaRedirect`);
    expect(init?.redirect).toBe('manual');
    const sent = new Headers(init?.headers);
    expect(sent.get('accept')).toBe('text/html');
    expect(sent.get('user-agent')).toBe('UA');
    // Nothing of this origin's cookies or Cloudflare's client headers leaks upstream.
    expect(sent.has('cookie')).toBe(false);
    expect(sent.has('cf-connecting-ip')).toBe(false);
  });

  it('forwards a POST body (form_post providers)', async () => {
    const fetchMock = mockUpstream(new Response('ok'));
    await proxyFirebaseAuth(
      new Request(`${APP}/__/auth/handler`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'state=abc&code=xyz',
      }),
    );
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.method).toBe('POST');
    expect(new TextDecoder().decode(init?.body as ArrayBuffer)).toBe('state=abc&code=xyz');
    expect(new Headers(init?.headers).get('content-type')).toBe('application/x-www-form-urlencoded');
  });

  it('keeps redirects into the helpers on this origin and leaves others alone', async () => {
    mockUpstream(new Response(null, { status: 302, headers: { Location: `${FIREBASE_AUTH_UPSTREAM}/__/auth/handler?x=1` } }));
    const inside = await proxyFirebaseAuth(new Request(`${APP}/__/auth/handler`));
    expect(inside.status).toBe(302);
    expect(inside.headers.get('location')).toBe('/__/auth/handler?x=1');

    mockUpstream(new Response(null, { status: 302, headers: { Location: 'https://accounts.google.com/o/oauth2/auth?x=1' } }));
    const outside = await proxyFirebaseAuth(new Request(`${APP}/__/auth/handler`));
    expect(outside.headers.get('location')).toBe('https://accounts.google.com/o/oauth2/auth?x=1');

    mockUpstream(new Response(null, { status: 302, headers: { Location: 'http://[bad' } }));
    const malformed = await proxyFirebaseAuth(new Request(`${APP}/__/auth/handler`));
    expect(malformed.status).toBe(302);
    expect(malformed.headers.get('location')).toBe('http://[bad');
  });

  it("doesn't overwrite Firebase's own nosniff header or add a body to HEAD", async () => {
    mockUpstream(new Response('body', { headers: { 'X-Content-Type-Options': 'nosniff' } }));
    const res = await proxyFirebaseAuth(new Request(`${APP}/__/auth/iframe.js`, { method: 'HEAD' }));
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.body).toBeNull();
  });

  it('refuses other paths and methods without contacting Firebase', async () => {
    const fetchMock = mockUpstream(new Response('nope'));
    expect((await proxyFirebaseAuth(new Request(`${APP}/__/firebase/init.json`))).status).toBe(404);
    const put = await proxyFirebaseAuth(new Request(`${APP}/__/auth/handler`, { method: 'PUT', body: 'x' }));
    expect(put.status).toBe(405);
    expect(put.headers.get('allow')).toBe('GET, HEAD, POST');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 502 (never cached) when Firebase is unreachable', async () => {
    mockUpstream(new TypeError('network down'));
    const res = await proxyFirebaseAuth(new Request(`${APP}/__/auth/handler`));
    expect(res.status).toBe(502);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
