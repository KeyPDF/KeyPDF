/**
 * KeyPDF billing webhook — Cloudflare Worker.
 *
 * The missing server in the serverless stack: Stripe calls this on checkout /
 * subscription lifecycle events, and this worker is the ONLY writer allowed to
 * grant paid plans (the Firestore rules force browser writes to plan:'free' —
 * see enterprise/firestore.rules BILLING INVARIANT). It authenticates to
 * Firestore as a service account, bypassing the rules.
 *
 * Flow:
 *   dashboard "Upgrade" → Stripe Payment Link with ?client_reference_id=<keyId>
 *     (put {"plan":"pro"} in the Payment Link's metadata so the plan travels
 *     with the checkout; defaults to "pro" when absent)
 *   → checkout.session.completed        → set plan (+features) on the key,
 *                                         remember subscription→key in billing/
 *   → customer.subscription.updated     → status canceled/unpaid → back to free
 *                                         (past_due is a GRACE no-op — Stripe
 *                                         retries; Stripe's own rotate-with-
 *                                         grace norm), active/trialing →
 *                                         (re)apply the paid plan
 *   → customer.subscription.deleted     → back to free
 *
 * Downgrade = plan:'free' + DELETE the features field (embed's PLAN_FEATURES
 * map governs free). We never touch `active` from billing — that stays the
 * manual kill switch (abuse), and a lapsed-but-active key degrades via the
 * embed watermark, never breaks.
 *
 * Deploy (separate worker from bundle-gate):
 *   wrangler.toml: name=keypdf-stripe-webhook, main=stripe-webhook.js,
 *                  route keypdf.net/billing/stripe-webhook
 *   wrangler secret put STRIPE_WEBHOOK_SECRET   (whsec_… from the Stripe
 *                                                webhook endpoint config)
 *   wrangler secret put FIREBASE_SA             (the service-account JSON,
 *                                                verbatim, from Firebase
 *                                                console → Project settings →
 *                                                Service accounts)
 * Point the Stripe webhook endpoint at the route with events:
 *   checkout.session.completed, customer.subscription.updated,
 *   customer.subscription.deleted
 */

const PROJECT_ID = 'keypdf-enterprise';
const FIRESTORE = 'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID + '/databases/(default)/documents';
const SIG_TOLERANCE_S = 300; // reject events signed >5 min ago (replay window)

// What each paid plan entitles. Written as an explicit `features` array on
// keyMeta so paid keys are governed by server data, not the embed's client-side
// PLAN_FEATURES map (which only governs free/legacy keys and can tighten later
// without touching paid customers). KEEP THE NAMES IN SYNC with ALL_FEATURES
// in embed/keypdf-embed.js.
const PLAN_FEATURES = {
  pro: ['edit', 'annotate', 'redact', 'forms', 'pages', 'protect'],
  business: ['edit', 'annotate', 'redact', 'forms', 'pages', 'protect'],
};

const enc = new TextEncoder();

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pemToDer(pem) {
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}
function hexOf(bytes) {
  return [...new Uint8Array(bytes)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ── Stripe signature verification (stripe-signature: t=…,v1=…) ─────────────
export async function verifyStripeSignature(payload, sigHeader, secret, subtle, nowS) {
  const parts = Object.create(null);
  for (const kv of String(sigHeader || '').split(',')) {
    const i = kv.indexOf('=');
    if (i > 0) (parts[kv.slice(0, i).trim()] ||= []).push(kv.slice(i + 1).trim());
  }
  const t = parts.t && parts.t[0];
  if (!t || !parts.v1 || Math.abs(nowS - Number(t)) > SIG_TOLERANCE_S) return false;
  const key = await subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = hexOf(await subtle.sign('HMAC', key, enc.encode(t + '.' + payload)));
  return parts.v1.some((v) => v === expected); // Stripe may send multiple v1s during secret rolls
}

// ── Google OAuth2 service-account token (JWT bearer grant) ──────────────────
let tokenCache = { token: null, exp: 0 };
export async function getAccessToken(saJson, subtle, fetchImpl, nowS) {
  if (tokenCache.token && nowS < tokenCache.exp - 60) return tokenCache.token;
  const sa = typeof saJson === 'string' ? JSON.parse(saJson) : saJson;
  const header = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = b64url(enc.encode(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: sa.token_uri,
    iat: nowS,
    exp: nowS + 3600,
  })));
  const signingKey = await subtle.importKey('pkcs8', pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await subtle.sign('RSASSA-PKCS1-v1_5', signingKey, enc.encode(header + '.' + claims)));
  const jwt = header + '.' + claims + '.' + b64url(sig);
  const res = await fetchImpl(sa.token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + jwt,
  });
  if (!res.ok) throw new Error('token exchange failed: ' + res.status);
  const j = await res.json();
  tokenCache = { token: j.access_token, exp: nowS + (j.expires_in || 3600) };
  return tokenCache.token;
}

// ── Firestore admin writes (REST + Bearer, bypasses security rules) ─────────
async function fsPatch(path, fields, maskPaths, token, fetchImpl) {
  const mask = maskPaths.map((p) => 'updateMask.fieldPaths=' + encodeURIComponent(p)).join('&');
  const res = await fetchImpl(FIRESTORE + '/' + path + '?' + mask, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error('firestore PATCH ' + path + ' failed: ' + res.status);
}
async function fsGet(path, token, fetchImpl) {
  const res = await fetchImpl(FIRESTORE + '/' + path, { headers: { Authorization: 'Bearer ' + token } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('firestore GET ' + path + ' failed: ' + res.status);
  return res.json();
}
const sv = (s) => ({ stringValue: String(s) });

// Apply a plan to a key. Paid → plan + explicit features. Free → plan:'free'
// and DELETE features (in the mask, absent from fields), returning governance
// to the embed's map.
export async function applyPlan(keyId, plan, token, fetchImpl) {
  if (!keyId) return;
  const feats = PLAN_FEATURES[plan];
  const metaFields = { plan: sv(plan) };
  if (feats) metaFields.features = { arrayValue: { values: feats.map(sv) } };
  await fsPatch('keyMeta/' + encodeURIComponent(keyId), metaFields, ['plan', 'features'], token, fetchImpl);
  await fsPatch('apiKeys/' + encodeURIComponent(keyId), { plan: sv(plan) }, ['plan'], token, fetchImpl);
}

// ── webhook handling ────────────────────────────────────────────────────────
export async function handleWebhook(request, env, deps) {
  const { fetchImpl, subtle } = deps;
  const nowS = deps.nowS !== undefined ? deps.nowS : Math.floor(Date.now() / 1000);
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });

  const payload = await request.text();
  const okSig = await verifyStripeSignature(
    payload, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET, subtle, nowS,
  );
  if (!okSig) return new Response('bad signature', { status: 400 });

  const event = JSON.parse(payload);
  const obj = (event.data && event.data.object) || {};
  const type = event.type || '';

  // Resolve everything lazily — unknown event types must return 200 without
  // touching Firestore (Stripe sends whatever the endpoint is subscribed to).
  const token = async () => getAccessToken(env.FIREBASE_SA, subtle, fetchImpl, nowS);

  if (type === 'checkout.session.completed') {
    const keyId = obj.client_reference_id;
    const plan = (obj.metadata && obj.metadata.plan) || 'pro';
    if (!keyId) return new Response('no client_reference_id — ignored', { status: 200 });
    const t = await token();
    if (obj.subscription) {
      // Remember subscription→key so later lifecycle events can find the key.
      await fsPatch('billing/' + encodeURIComponent(obj.subscription),
        { keyId: sv(keyId), plan: sv(plan), customer: sv(obj.customer || '') },
        ['keyId', 'plan', 'customer'], t, fetchImpl);
    }
    await applyPlan(keyId, plan, t, fetchImpl);
    return new Response(JSON.stringify({ received: true, applied: plan }), { status: 200 });
  }

  if (type === 'customer.subscription.updated' || type === 'customer.subscription.deleted') {
    const t = await token();
    const bill = await fsGet('billing/' + encodeURIComponent(obj.id), t, fetchImpl);
    const keyId = bill && bill.fields && bill.fields.keyId && bill.fields.keyId.stringValue;
    if (!keyId) return new Response('unknown subscription — ignored', { status: 200 });
    const paidPlan = (bill.fields.plan && bill.fields.plan.stringValue) || 'pro';

    const status = type === 'customer.subscription.deleted' ? 'canceled' : obj.status;
    if (status === 'canceled' || status === 'unpaid') {
      await applyPlan(keyId, 'free', t, fetchImpl);
      return new Response(JSON.stringify({ received: true, applied: 'free' }), { status: 200 });
    }
    if (status === 'active' || status === 'trialing') {
      await applyPlan(keyId, paidPlan, t, fetchImpl); // re-apply (recovery after past_due, plan unchanged)
      return new Response(JSON.stringify({ received: true, applied: paidPlan }), { status: 200 });
    }
    return new Response(JSON.stringify({ received: true, graced: status }), { status: 200 }); // past_due etc.
  }

  return new Response(JSON.stringify({ received: true, ignored: type }), { status: 200 });
}

export default {
  async fetch(request, env) {
    return handleWebhook(request, env, { fetchImpl: fetch, subtle: crypto.subtle });
  },
};
