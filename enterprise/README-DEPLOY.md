# KeyPDF Enterprise — deploy to enterprise.keypdf.net

A standalone static app (Firebase Auth + Firestore, no bundler). Separate from
the editor so its auth/dashboard concerns don't touch the static editor host.

## Contents
- `index.html`       — marketing / presentation landing
- `dashboard.html`   — sign in, generate API keys, see save counts
- `firebase-init.js` — Firebase config + SDK exports (project keypdf-enterprise)
- `firestore.rules`  — security rules (PUBLISH these)

## One-time Firebase console setup
1. **Auth → Sign-in method:** enable **Email/Password** and **Google**.
2. **Auth → Settings → Authorized domains:** add `enterprise.keypdf.net`
   (and `localhost` for local testing).
3. **Firestore → Rules:** paste `firestore.rules` → **Publish**.

## Deploy (Cloudflare Pages, its own project)
1. Create a new Cloudflare Pages project (or a `/enterprise` folder in a
   dedicated repo). Upload the contents of this folder.
2. **Custom domain:** add `enterprise.keypdf.net` to the Pages project; add the
   CNAME in Cloudflare DNS. (Keeps it off the static editor host.)
3. No build step — it's plain HTML + module scripts loaded from the Firebase CDN.

## How the pieces connect
- `dashboard.html` writes `apiKeys/{key}` = `{ owner: uid, domains, plan, createdAt }`.
- The `<keypdf-editor>` embed on a customer site increments `usage/{apiKey}.saves`.
- The dashboard reads `usage/{apiKey}` for keys the signed-in user owns.

## Hardening (when counts drive billing)
Client-direct increments are spoofable. Add a metering endpoint
(Cloudflare Worker / Cloud Function) that validates the key + Origin and writes
with admin rights, point the embed at it via `window.KEYPDF_METER_URL`, and set
the `usage` write rule to `if false`.
