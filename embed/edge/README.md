# KeyPDF edge gate (Cloudflare Worker)

Server-assisted licensing in front of the static editor host (`keypdf.net`).
The client-side keyMeta check in `keypdf-embed.js` stays as UX; this worker is
the enforcement — and it stamps every served bundle with the customer's
Ed25519 watermark (same scheme as `src/build/watermark-sign.mjs`, banner +
load-bearing XOR tier; the stealth-in-blob tier stays an offline batch step).

## What it does

| Route | Behaviour |
|---|---|
| `GET /final.html?apikey=…` | Validates key against Firestore `keyMeta` (active + **Referer domain** — this request comes from the customer page, the one hop where their domain is visible). Valid → serves `final.html` with the bundle `<script>` rewritten to the gated URL. Invalid → named-error page (`X-KeyPDF-Error` header + console error). No `apikey` at all → untouched passthrough (keypdf.net itself, dev pages). |
| `GET /gated/keypdf.bundle.js?key=…` | Validates key (active), then serves **this customer's signed copy** of the canonical packed bundle: Ed25519 banner + signature-derived XOR keystream. Edge-cached per key for 1 day. |
| anything else | Passthrough to the static host. |

Fail-open on infrastructure errors (Firestore unreachable → serve normally);
fail-closed only on a positive "unknown / deactivated / wrong domain" verdict.
Revocation latency: key verdicts cache 5 min, signed bundles 1 day — purge the
zone (or the one URL) on revoke for instant effect.

## Deploy

1. `wrangler.toml`:

   ```toml
   name = "keypdf-bundle-gate"
   main = "bundle-gate.js"
   compatibility_date = "2026-07-01"
   routes = [
     { pattern = "keypdf.net/final.html", zone_name = "keypdf.net" },
     { pattern = "keypdf.net/gated/*",    zone_name = "keypdf.net" },
   ]
   ```

2. The signing secret (base64 of the PKCS8 DER of the private key — the PEM
   body of `src/build/keypdf-signing.key` with header/footer/newlines removed):

   ```sh
   openssl pkey -in src/build/keypdf-signing.key -outform DER | base64 -w0 | wrangler secret put WM_PRIVATE_KEY
   ```

3. `wrangler deploy`

`CANONICAL_BUNDLE` in `bundle-gate.js` must match where the packed bundle
lives on the static host (`/keypdf.bundle.js` in the for-host layout).

## Test locally

```sh
node src/node/test-bundle-gate.mjs
```

Runs the worker's `handleRequest` in Node with a stubbed origin + Firestore:
domain allow/deny, unknown/deactivated keys, fail-open, localhost bypass, and
verifies the signed output with `src/node/verify-leak.mjs` (attribution) plus
actually executes it (load-bearing watermark intact).

## Billing webhook (`stripe-webhook.js`)

The only writer allowed to grant paid plans (browser writes are pinned to
`plan:'free'` by the Firestore rules). Separate worker, own route.

1. `wrangler.toml`:

   ```toml
   name = "keypdf-stripe-webhook"
   main = "stripe-webhook.js"
   compatibility_date = "2026-07-01"
   routes = [{ pattern = "keypdf.net/billing/stripe-webhook", zone_name = "keypdf.net" }]
   ```

2. Secrets:

   ```sh
   wrangler secret put STRIPE_WEBHOOK_SECRET   # whsec_… from the Stripe webhook endpoint
   wrangler secret put FIREBASE_SA             # paste the service-account JSON verbatim
   #   (Firebase console → Project settings → Service accounts → Generate new private key)
   ```

3. Stripe dashboard → Webhooks → add endpoint
   `https://keypdf.net/billing/stripe-webhook` with events
   `checkout.session.completed`, `customer.subscription.updated`,
   `customer.subscription.deleted`.

4. Create one subscription **Payment Link per plan**; set `{"plan":"pro"}` (or
   `"business"`) in the link's metadata. The dashboard's Upgrade button opens
   `https://buy.stripe.com/<link>?client_reference_id=<keyId>` — that's how the
   payment lands on the right key.

Lifecycle encoded: checkout → plan + explicit `features` on `keyMeta` (+
`billing/{subId}` remembers the key); `past_due` → grace no-op (Stripe
retries); recovery → paid plan re-applied; cancel/unpaid → `plan:'free'`,
`features` deleted. Billing never touches `active` — that stays the manual
kill switch, and a lapsed key degrades (embed watermark), never breaks.

Test locally: `node src/node/test-stripe-webhook.mjs` (real HMAC + RSA
signature crypto, stub Firestore; 15 cases).

## Cost note

The per-key signing path XORs the ~2.7 MB blob in a tight loop (~10–20 ms
CPU) — fine on the paid Workers plan, borderline on free-tier CPU limits.
Each customer pays it once a day (then edge cache hits).
