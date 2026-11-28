# KeyPDF API/docs fixes from the Nextcloud integration test

Integrating KeyPDF into a real Nextcloud surfaced gaps that made the enterprise
API *not* production-ready as-shipped. Below is what was wrong and what changed
in the KeyPDF product source to fix it.

## Root cause of most findings: the live CDN was stale

`https://keypdf.net/embed/keypdf-embed.js` was **5.8 KB**; the repo source is
**29 KB**. The live build predated the PDF-operation methods, `applyConfig`, and
the `brandName`/branding params — so integrators calling documented methods got
`TypeError: … is not a function`, and `branding:false` did nothing.

**Fix:** rebuilt the deployable bundle (`npm run build:host` → `for-host/`).
After redeploying `for-host/` to keypdf.net, `merge`, `removePages`,
`extractPages`, `reorderPages`, `encrypt`, `decrypt`, `applyConfig`, and
branding/`brandName` all work (verified locally, cross-origin — `merge()` takes
a 1-page PDF to 2 pages; `.brand` hidden + replaced with the host's name).

## Code fixes (source, not just redeploy)

### 1. `save()` now emits `keypdf-saved` — `embed/keypdf-embed.js`
Programmatic `save()` used to resolve with the Blob but fire **no** event, while
the in-editor Save button fired `keypdf-saved`. Storage integrations that
listened only for the event silently never saved. `save()` now dispatches
`keypdf-saved` (detail.blob/url) too, so host code can use one path for both.

### 2. postMessage origin spam — `final.html`
In a cross-origin embed the same-origin "handoff" loop pinged
`parent.postMessage(msg, location.origin)` every 200 ms, flooding the console
with *"target origin ('https://keypdf.net') does not match the recipient
window's origin"*. The handoff is now skipped in embed mode (embeds use the
`keypdf-host` protocol instead). Verified: **0** postMessage errors after the fix
(was ~12+/session).

### 3. Docs clarified — `enterprise/docs.html`
The Saving section now states plainly that **every** save — in-editor button or
`save()` — fires `keypdf-saved` with `detail.blob`, and shows the event as the
recommended single path for storage integrations.

### 4. Build corrupted the deployed editor — `src/build/make-bundles.mjs` 🔴🔴
**Symptom:** after redeploying keypdf.net, PDFs from Nextcloud never loaded — the
editor iframe never fired `keypdf-ready`, so `kp.load()` had nothing to render.
Cause was **not** the docs or the embed: the host build produced a
`for-host/final.html` with a **JavaScript syntax error** ("Unexpected end of
input"), so the editor's embed-mode init never ran.

Root cause: the inline-`<style>` minifier used `/<style>([\s\S]*?)<\/style>/g`.
A JS **comment** in `final.html` mentions `<style>` in prose
(`// …our <style> is injected at boot…`). The regex matched that bare `<style>`
and captured ~2700 lines up to the next real `</style>` — swallowing the embed
init JS — then the CSS comment-strip ate the `/*` inside the string
`'image/*'`, truncating the script. Deployed result: a broken editor that can't
be embedded anywhere.

**Fix:** the style minifier now only matches a `<style>` at the start of a line
(real style elements) and bails if the captured span contains `<script`/`<style`
(over-match guard). Rebuilt `for-host/final.html`: **0** broken inline scripts,
embed boots, `keypdf-ready` fires, `kp.load()` renders — verified cross-origin
end-to-end (`ready: OK`, `pageCount: 1`).

### 5. Service worker broke the embed iframe — `service-worker.js` 🔴🔴
**Symptom (real browser console):**
`Failed to load 'https://keypdf.net/final.html?embed=1…'. A ServiceWorker passed
a redirected Response to FetchEvent.respondWith() while RedirectMode is not
'follow'.`

keypdf.net now 307-redirects `/final.html` → `/final` (clean-URLs). The PWA
service worker's cache-first fetch handler returned that **redirected** response
to the embed iframe — but an iframe navigation uses redirect mode `manual`, so a
redirected Response is illegal and the browser **refuses to load the frame**
(the editor never even starts). This blocks embedding on ANY host, not just
Nextcloud.

**Fix:** the SW now passes every served response through `safeResponse()`, which
rebuilds any `res.redirected` response into a clean, non-redirected one before
returning it (cache hit, network, and offline-shell paths). Embeds load through
the clean-URL redirect again. After deploying, an already-registered old SW
updates itself (skipWaiting + cache-version bump) — users may need one reload.

## Files changed
- `embed/keypdf-embed.js` — `save()` dispatches `keypdf-saved`
- `final.html` — gate the same-origin handoff so cross-origin embeds don't spam
- `enterprise/docs.html` — `keypdf-saved` fires for programmatic saves too
- `src/build/make-bundles.mjs` — style minifier no longer corrupts inline JS (see #4)
- `service-worker.js` — never return a redirected Response to a navigation (see #5)
- `for-host/` — rebuilt (contains all of the above, minified) → **deploy this to keypdf.net**

## Deploy checklist for keypdf.net
1. Deploy `for-host/` (or `for-host.zip`) — brings the live embed + editor up to date.
2. Deploy `enterprise/` (docs/dashboard/builder) if served separately.
3. Ensure the API key's **Allowed domains** includes the embedding host
   (`keystock.keypdf.net` here).

Until step 1 ships, the Nextcloud app still works because its Save button uses
`save()`'s returned Blob directly (independent of the event).
