# KeyPDF Enterprise — security review & patches

Focus: can anyone steal API keys, take over accounts, or forge/inflate usage?
Reviewed the Firestore rules, the embed metering path, the dashboard, and the
Nextcloud app. Findings and the patches applied:

## Fixed

### 1. Privilege escalation — self-assigned plan 🔴  (`enterprise/firestore.rules`)
The `apiKeys` create rule was `hasAll(['owner','plan','createdAt'])` with no
constraint on `plan`, and `update` let the owner change any field. A signed-in
user could create/update **their own** key with `plan: 'enterprise'` and grant
themselves a paid tier / bypass usage limits.
**Patch:** create forces `plan == 'free'`; update makes `owner`, `plan`,
`createdAt` immutable. A paid plan can now only be set server-side (Admin SDK).

### 2. Billing / usage inflation + doc-bloat DoS 🔴  (`*/firestore.rules` + `embed/keypdf-embed.js`)
The anonymous `usage/{key}` write only required `saves > previous`. Anyone who
knew a key (it ships in the page) could, in **one** unauthenticated request, set
`saves` to millions — inflating the victim's bill and tripping their plan cap —
and stuff the `daily` map with thousands of keys to bloat the doc past 1 MB
(breaking metering).
**Patch:** a write may bump `saves` by **exactly one** (`saves == prev + 1`,
create must be `saves == 1`) and add **at most one** `daily` bucket per write
(`daily.size() <= prev + 1`). One save = one +1 write. The embed now sends a
single atomic commit (saves +1, lastSaveAt, daily +1) to match.
Residual: client metering is still replayable request-by-request (one +1 each) —
for billing-grade counts route saves through a server endpoint
(`window.KEYPDF_METER_URL`) and set the `usage` write rule to `if false`.

### 3. Weak API-key generation 🟠  (`enterprise/firebase-init.js`)
`generateApiKey` **dropped** `+` and `/` from the base64 instead of mapping them,
occasionally yielding keys shorter than 24 chars and shaving entropy.
**Patch:** proper base64url (`+`→`-`, `/`→`_`); 18 CSPRNG bytes → a full 24-char,
144-bit key.

### 4. Defense-in-depth XSS 🟡  (`enterprise/dashboard.html`)
Avatar initials derived from the user-controlled app name were inserted via
`innerHTML`. All other user data was already escaped; initials now are too.

## Reviewed — no change needed
- **Cross-account reads:** `apiKeys`/`usage` reads require `owner == uid`; list
  queries are owner-filtered; `keyMeta` has `list: if false`. No enumeration, no
  cross-tenant leak. `keyMeta get` is public by design (license check) and holds
  only `domains`/`active` (non-secret).
- **Dashboard CSRF:** Firestore uses bearer tokens, not cookies — not CSRF-able.
- **Nextcloud app:** file read/write is scoped to `getUserFolder(uid)->get(path)`
  (path normalized, can't escape the user's home); PUT is CSRF-protected
  (`requesttoken`); GET is same-user, session-scoped, and not readable
  cross-origin. Template output uses Nextcloud's escaping `p()`.
- **Public identifiers:** the Firebase web `apiKey` and the KeyPDF `kp_pub_…`
  publishable key (legacy keys: `kp_live_…`) are public by design; security is
  enforced by rules + the key's **Allowed domains** (lock each key to its host
  in the dashboard).

## ⚠️ Deploy together
Fixes #1 and #2 change the rules AND the embed. Publish
`enterprise/firestore.rules` and deploy the new `for-host/` **at the same time** —
the new embed's single combined write needs the new rules (and vice-versa). If
only one ships, saves stop recording (403) until the other catches up.
