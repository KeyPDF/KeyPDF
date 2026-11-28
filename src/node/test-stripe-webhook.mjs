#!/usr/bin/env node
// Local test for the billing webhook (embed/edge/stripe-webhook.js): runs the
// worker's handler in Node with real signature crypto (HMAC + a generated RSA
// service account) and a stub Firestore that records every admin write.
//
//   node src/node/test-stripe-webhook.mjs

import crypto, { webcrypto } from 'node:crypto';
import { handleWebhook } from '../../embed/edge/stripe-webhook.js';

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? '  ok  ' : '  FAIL') + ' ' + name + (cond ? '' : '  ' + (extra || '')));
  if (!cond) failures++;
}

// ── fixtures ────────────────────────────────────────────────────────────────
const NOW = 1789000000;
const WHSEC = 'whsec_testsecret';
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const env = {
  STRIPE_WEBHOOK_SECRET: WHSEC,
  FIREBASE_SA: JSON.stringify({
    client_email: 'svc@test.iam',
    token_uri: 'https://oauth2.test/token',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  }),
};

const calls = [];            // recorded Firestore PATCH/GET calls
const billingDocs = {};      // billing/{subId} store
let tokenRequests = 0;
const fetchImpl = async (url, opts = {}) => {
  if (url.startsWith('https://oauth2.test/token')) {
    tokenRequests++;
    return new Response(JSON.stringify({ access_token: 'tok123', expires_in: 3600 }), { status: 200 });
  }
  const m = /documents\/(.+?)(\?|$)/.exec(url);
  const path = decodeURIComponent(m[1]);
  if ((opts.method || 'GET') === 'PATCH') {
    const mask = [...url.matchAll(/updateMask\.fieldPaths=([^&]+)/g)].map((x) => x[1]);
    const body = JSON.parse(opts.body);
    calls.push({ path, mask, fields: body.fields, auth: opts.headers.Authorization });
    if (path.startsWith('billing/')) billingDocs[path] = body.fields;
    return new Response('{}', { status: 200 });
  }
  if (path.startsWith('billing/')) {
    if (!billingDocs[path]) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify({ fields: billingDocs[path] }), { status: 200 });
  }
  return new Response('{}', { status: 200 });
};
const deps = { fetchImpl, subtle: webcrypto.subtle, nowS: NOW };

function signedRequest(event, { t = NOW, badSig = false } = {}) {
  const payload = JSON.stringify(event);
  const sig = crypto.createHmac('sha256', WHSEC).update(t + '.' + payload).digest('hex');
  return new Request('https://keypdf.net/billing/stripe-webhook', {
    method: 'POST',
    headers: { 'stripe-signature': 't=' + t + ',v1=' + (badSig ? 'f'.repeat(64) : sig) },
    body: payload,
  });
}

// ── signature gate ──────────────────────────────────────────────────────────
console.log('signature gate:');
let r = await handleWebhook(signedRequest({ type: 'ping' }, { badSig: true }), env, deps);
check('wrong signature -> 400', r.status === 400);
r = await handleWebhook(signedRequest({ type: 'ping' }, { t: NOW - 600 }), env, deps);
check('stale timestamp (replay) -> 400', r.status === 400);
r = await handleWebhook(new Request('https://x/', { method: 'GET' }), env, deps);
check('GET -> 405', r.status === 405);
r = await handleWebhook(signedRequest({ type: 'invoice.paid' }), env, deps);
check('unknown event type -> 200, no Firestore writes', r.status === 200 && calls.length === 0);

// ── checkout completes → paid plan applied ──────────────────────────────────
console.log('checkout.session.completed:');
r = await handleWebhook(signedRequest({
  type: 'checkout.session.completed',
  data: { object: { client_reference_id: 'kp_pub_customer1', subscription: 'sub_123', customer: 'cus_9', metadata: { plan: 'business' } } },
}), env, deps);
const metaCall = calls.find((c) => c.path === 'keyMeta/kp_pub_customer1');
const apiCall = calls.find((c) => c.path === 'apiKeys/kp_pub_customer1');
check('-> 200', r.status === 200);
check('keyMeta gets plan=business + explicit features', metaCall
  && metaCall.fields.plan.stringValue === 'business'
  && metaCall.fields.features.arrayValue.values.length === 6
  && metaCall.mask.includes('plan') && metaCall.mask.includes('features'));
check('apiKeys mirrors plan', apiCall && apiCall.fields.plan.stringValue === 'business' && String(apiCall.mask) === 'plan');
check('billing/sub_123 remembers the key', billingDocs['billing/sub_123'] && billingDocs['billing/sub_123'].keyId.stringValue === 'kp_pub_customer1');
check('writes are admin-authenticated', calls.every((c) => c.auth === 'Bearer tok123'));

// ── lifecycle: grace, recovery, cancellation ────────────────────────────────
console.log('subscription lifecycle:');
calls.length = 0;
r = await handleWebhook(signedRequest({
  type: 'customer.subscription.updated', data: { object: { id: 'sub_123', status: 'past_due' } },
}), env, deps);
check('past_due -> grace no-op (no plan writes)', r.status === 200 && !calls.some((c) => c.path.startsWith('keyMeta')));

calls.length = 0;
r = await handleWebhook(signedRequest({
  type: 'customer.subscription.updated', data: { object: { id: 'sub_123', status: 'active' } },
}), env, deps);
let meta = calls.find((c) => c.path === 'keyMeta/kp_pub_customer1');
check('recovery (active) re-applies the paid plan from billing/', meta && meta.fields.plan.stringValue === 'business');

calls.length = 0;
r = await handleWebhook(signedRequest({
  type: 'customer.subscription.deleted', data: { object: { id: 'sub_123' } },
}), env, deps);
meta = calls.find((c) => c.path === 'keyMeta/kp_pub_customer1');
check('cancellation -> plan=free, features DELETED (masked, absent from fields)',
  meta && meta.fields.plan.stringValue === 'free' && !('features' in meta.fields) && meta.mask.includes('features'));
check('active flag never touched by billing', calls.every((c) => !c.mask.includes('active')));

calls.length = 0;
r = await handleWebhook(signedRequest({
  type: 'customer.subscription.deleted', data: { object: { id: 'sub_unknown' } },
}), env, deps);
check('unknown subscription -> 200 ignored, no plan writes', r.status === 200 && !calls.some((c) => c.path.startsWith('keyMeta')));

check('service-account token fetched once (cached)', tokenRequests === 1, 'got ' + tokenRequests);

console.log(failures ? '\n' + failures + ' FAILURE(S)' : '\nall tests passed');
process.exit(failures ? 1 : 0);
