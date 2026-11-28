/**
 * KeyPDF edge gate — Cloudflare Worker in front of the static editor host.
 *
 * Server-assisted licensing (the Adobe/Google model — the client-side keyMeta
 * check in keypdf-embed.js stays as UX, this is the enforcement):
 *
 *   GET /final.html?apikey=kp_pub_x      (the editor iframe the embed opens)
 *     → validate key against Firestore keyMeta (active + Referer domain).
 *       Valid: serve final.html with the bundle <script> rewritten to the
 *       gated URL below. Invalid: named-error page (still 200-shaped HTML so
 *       the customer page never looks broken — the embed overlay handles UX).
 *
 *   GET /gated/keypdf.bundle.js?key=kp_pub_x
 *     → validate key, then serve THIS CUSTOMER'S SIGNED COPY of the canonical
 *       packed bundle: Ed25519 banner + load-bearing XOR watermark (same
 *       scheme as src/build/watermark-sign.mjs, minus the stealth-in-blob
 *       layer which needs a re-deflate — that layer is added by the offline
 *       signer for strict-enterprise builds). Per-key result is edge-cached.
 *
 * Deploy: wrangler deploy; routes keypdf.net/final.html + keypdf.net/gated/*.
 * Secret: wrangler secret put WM_PRIVATE_KEY   (base64 of the PKCS8 DER of
 * src/build/keypdf-signing.key — `openssl pkey -in keypdf-signing.key
 * -outform DER | base64 -w0`). Never commit that value.
 *
 * Practices this encodes (per embed-SDK survey, 2026-07):
 *   - key is publishable; domain binding is the boundary (Adobe: mandatory,
 *     Google: recommended) — enforced here server-side via Referer
 *   - fail-open on OUR infrastructure errors, fail-closed only on a positive
 *     "revoked / wrong domain" verdict (Sentry/Intercom norm)
 *   - revocation latency bounded by cache TTLs: verdicts 5 min, per-key
 *     signed bundle 1 day (purge on deploy/revoke for instant effect)
 *   - named error codes (KeyPDFInvalidKeyError, KeyPDFDomainNotAllowedError,
 *     KeyPDFInactiveKeyError) surfaced in the served page's console
 */

const FIREBASE = {
  projectId: 'keypdf-enterprise',
  apiKey: 'AIzaSyAv0uEPhEh9KCew1398MfbOX9bAioouu2E', // public web key
};

const VERDICT_TTL = 300;      // seconds a key verdict may be cached
const BUNDLE_TTL = 86400;     // seconds a per-key signed bundle may be cached
const CANONICAL_BUNDLE = '/keypdf.bundle.js'; // path on the origin static host

// ── keystream — KEEP IN SYNC with src/build/watermark-common.mjs KEYSTREAM_SRC
// (same source text is inlined into emitted loaders; ES5, self-contained).
const KEYSTREAM_SRC =
  'function KS(k,n){var s=[2654435769,608135816,3084996962,1013904242],i,j,t;' +
  'for(i=0;i<k.length;i++){j=i&3;' +
  's[j]=(Math.imul(s[j]^k[i],2654435761)+((s[(j+1)&3]<<7|s[(j+1)&3]>>>25)>>>0))>>>0;}' +
  'var o=new Uint8Array(n),a=s[0],b=s[1],c=s[2],d=s[3];' +
  'for(i=0;i<n;i++){t=(b<<9|b>>>23)>>>0;c=(c^a)>>>0;d=(d^b)>>>0;' +
  'b=(b^c)>>>0;a=(a^d)>>>0;c=(c^t)>>>0;d=(d<<11|d>>>21)>>>0;o[i]=(a^b^c^d)&255;}' +
  'return o;}';
// eslint-disable-next-line no-new-func
const keystream = new Function('return ' + KEYSTREAM_SRC)();

// ── key validation (same semantics as keypdf-embed.js validateKey) ──────────

function domainMatch(hostname, domains) {
  if (!Array.isArray(domains) || domains.length === 0) return true; // unrestricted
  hostname = String(hostname || '').toLowerCase();
  return domains.some((d) => {
    d = String(d || '').toLowerCase().replace(/^\*\./, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return d && (hostname === d || hostname.endsWith('.' + d));
  });
}

function isDevHost(hostname) {
  return hostname === 'localhost' || /^127\./.test(hostname) || hostname === '[::1]';
}

// Returns { ok, code } — fail-open ({ok:true, code:'fail-open'}) on any
// infrastructure error; fail-closed only on a positive negative verdict.
export async function validateKey(key, refererHost, fetchImpl) {
  if (!key) return { ok: false, code: 'KeyPDFInvalidKeyError' };
  if (isDevHost(refererHost)) return { ok: true, code: 'dev' };
  try {
    const url = 'https://firestore.googleapis.com/v1/projects/' + FIREBASE.projectId +
      '/databases/(default)/documents/keyMeta/' + encodeURIComponent(key) + '?key=' + FIREBASE.apiKey;
    const res = await (fetchImpl || fetch)(url, { cf: { cacheTtl: VERDICT_TTL, cacheEverything: true } });
    if (res.status === 404) return { ok: false, code: 'KeyPDFInvalidKeyError' };
    if (!res.ok) return { ok: true, code: 'fail-open' };
    const f = ((await res.json()) || {}).fields || {};
    if (f.active && f.active.booleanValue === false) return { ok: false, code: 'KeyPDFInactiveKeyError' };
    let domains = [];
    try { domains = (f.domains.arrayValue.values || []).map((v) => v.stringValue); } catch (_) {}
    if (refererHost && !domainMatch(refererHost, domains)) return { ok: false, code: 'KeyPDFDomainNotAllowedError' };
    return { ok: true, code: 'valid' };
  } catch (_) {
    return { ok: true, code: 'fail-open' };
  }
}

// ── per-key bundle signing (edge tier of watermark-sign.mjs) ────────────────

const b64 = {
  encode: (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  },
  decode: (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0)),
};

export async function signPackedBundle(packedText, keyId, privateKeyPkcs8B64, subtle) {
  const m = /var d="([A-Za-z0-9+/=]+)"/.exec(packedText);
  if (!m) throw new Error('canonical bundle is not a packFile() loader');
  const blob = b64.decode(m[1]);

  const hashBytes = new Uint8Array(await subtle.digest('SHA-256', blob));
  const bundleHash = [...hashBytes].map((x) => x.toString(16).padStart(2, '0')).join('');
  // Canonical payload — field order matches watermark-sign.mjs canonicalPayload.
  const payloadJson = JSON.stringify({ v: 1, keyId, bundleHash, issuedAt: new Date().toISOString() });
  const payloadBytes = new TextEncoder().encode(payloadJson);

  const privateKey = await subtle.importKey('pkcs8', b64.decode(privateKeyPkcs8B64), { name: 'Ed25519' }, false, ['sign']);
  const sig = new Uint8Array(await subtle.sign({ name: 'Ed25519' }, privateKey, payloadBytes));

  const ks = keystream(sig, blob.length);
  const xored = new Uint8Array(blob.length);
  for (let i = 0; i < blob.length; i++) xored[i] = blob[i] ^ ks[i];

  const sigB64 = b64.encode(sig);
  return (
    '/*! KeyPDF - licensed build. Unauthorized redistribution prohibited.\n' +
    ' * keyId=' + keyId + ' issued=' + JSON.parse(payloadJson).issuedAt + '\n' +
    ' * payload=' + b64.encode(payloadBytes) + '\n' +
    ' * sig=' + sigB64 + '\n' +
    ' * Verify with keypdf-signing.pub: node src/node/verify-leak.mjs <file> */\n' +
    '(function(){var f=(typeof window!=="undefined"&&window.fflate)||(typeof self!=="undefined"&&self.fflate);' +
    'if(!f||!f.unzlibSync){throw new Error("fflate required before this bundle");}' +
    KEYSTREAM_SRC +
    'var W="' + sigB64 + '";' +
    'var wb=atob(W),w=new Uint8Array(wb.length),i;for(i=0;i<wb.length;i++)w[i]=wb.charCodeAt(i);' +
    'var d="' + b64.encode(xored) + '";' +
    'var b=atob(d),u=new Uint8Array(b.length);for(i=0;i<b.length;i++)u[i]=b.charCodeAt(i);' +
    'var k=KS(w,u.length);for(i=0;i<u.length;i++)u[i]^=k[i];' +
    'var s=new TextDecoder().decode(f.unzlibSync(u));(0,eval)(s);})();'
  );
}

// ── request handling ────────────────────────────────────────────────────────

function refererHostOf(request) {
  try { return new URL(request.headers.get('Referer') || '').hostname; } catch (_) { return ''; }
}

function blockedPage(code) {
  // Named error in the iframe console (rule: errors are first-class API); the
  // embed's own overlay is what end users see, so keep this page minimal.
  const msg = {
    KeyPDFInvalidKeyError: 'Unknown API key.',
    KeyPDFInactiveKeyError: 'This key has been deactivated. Renew at enterprise.keypdf.net.',
    KeyPDFDomainNotAllowedError: 'This domain is not on the key\'s allowed list.',
  }[code] || 'Blocked.';
  return new Response(
    '<!doctype html><meta charset="utf-8"><title>KeyPDF</title>' +
    '<body style="font:14px system-ui;color:#667;display:grid;place-items:center;height:100vh;margin:0">' +
    '<div style="text-align:center"><b>KeyPDF: ' + code + '</b><br>' + msg +
    '</div><script>console.error("' + code + ': ' + msg + '")</script></body>',
    { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-KeyPDF-Error': code } },
  );
}

export async function handleRequest(request, env, deps) {
  const { fetchOrigin, cache } = deps; // injected for testability
  const url = new URL(request.url);

  if (url.pathname === '/final.html') {
    const key = url.searchParams.get('apikey') || '';
    // Referer here is the CUSTOMER page embedding the iframe — the one place
    // the customer's domain is visible to us. No key at all = the free/manual
    // flow (keypdf.net itself, dev pages): pass through untouched.
    if (!key) return fetchOrigin(request);
    const v = await validateKey(key, refererHostOf(request), deps.fetchImpl);
    if (!v.ok) return blockedPage(v.code);
    const page = await (await fetchOrigin(request)).text();
    const gated = page.replace(/(["'])\.?\/?(keypdf\.bundle\.js)\?v=/, '$1/gated/$2?key=' + encodeURIComponent(key) + '&v=');
    return new Response(gated, {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, max-age=' + VERDICT_TTL },
    });
  }

  if (url.pathname === '/gated/keypdf.bundle.js') {
    const key = url.searchParams.get('key') || '';
    // Referer of this request is our own final.html, so only key validity is
    // checked here — the domain check already happened one hop up.
    const v = await validateKey(key, '', deps.fetchImpl);
    if (!v.ok) return blockedPage(v.code);

    if (cache) { const hit = await cache.match(request); if (hit) return hit; }
    const packed = await (await fetchOrigin(new Request(url.origin + CANONICAL_BUNDLE))).text();
    const signed = await signPackedBundle(packed, key, env.WM_PRIVATE_KEY, deps.subtle || crypto.subtle);
    const res = new Response(signed, {
      headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=' + BUNDLE_TTL },
    });
    if (cache && deps.waitUntil) deps.waitUntil(cache.put(request, res.clone()));
    return res;
  }

  return fetchOrigin(request);
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, {
      fetchOrigin: (req) => fetch(req),
      fetchImpl: fetch,
      cache: typeof caches !== 'undefined' ? caches.default : null,
      waitUntil: ctx ? ctx.waitUntil.bind(ctx) : null,
      subtle: crypto.subtle,
    });
  },
};
