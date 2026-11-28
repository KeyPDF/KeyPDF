# KeyPDF ↔ Nextcloud integration

A Nextcloud app that opens a PDF from a user's files in the embedded **KeyPDF**
editor, lets them edit it, and saves the result straight back to the same file
in Nextcloud.

Built **only** from the public API docs at `/enterprise/docs.html` and the API
a real dashboard-issued API key — no access to KeyPDF source. The goal
was to see whether those docs are enough to ship a real storage integration.

Live test instance: **https://keystock.keypdf.net** (admin / KeyPDFdemo2026).

---

## What it does

1. **Files list → “Edit with KeyPDF”** — a file action registered on PDFs
   (`js/file-action.js`). It appears in a PDF row's `⋯` menu and opens the editor
   page for that file.
2. **Editor page** (`/apps/keypdf/edit?file=…`, `EditorController`) — renders a
   full-page `<keypdf-editor>` (CDN loader) with a **Save to Nextcloud** button.
3. **Load** — `editor.js` fetches the PDF bytes from Nextcloud through the app's
   own authenticated endpoint (`GET /apps/keypdf/file`) and calls
   `kp.load(bytes, name)`. Nothing is fetched cross-origin.
4. **Save** — `await kp.save()` returns the edited PDF Blob, which is `PUT` back
   to `PUT /apps/keypdf/file` (CSRF-protected) and written over the original
   node via `File::putContent()`.

## Architecture notes

- **Same-origin by design.** The editor page is served by Nextcloud itself, so
  reading/writing the file uses the logged-in session cookie + `requesttoken`.
  This sidesteps the docs' CORS caveat on `load(url)` — we never hand KeyPDF a
  URL, we hand it bytes, and we own the save endpoint.
- **CSP** is set per-page in `EditorController` exactly as the docs' *Host-page
  CSP* section requires: `frame-src`/`script-src https://keypdf.net` +
  `connect-src https://firestore.googleapis.com`. Nextcloud merges these into
  its strict default policy.
- **No build step.** Plain PHP + vanilla JS; works on Nextcloud 27.

## Run it

```bash
cd nextcloud-keypdf
docker compose up -d
# first boot only — the container installs Nextcloud (SQLite) from the env vars
```

If `occ` reports *“Cannot write into apps directory”* on first boot, the
bind-mounted `custom_apps` was created as root — fix and install:

```bash
docker exec keypdf-nextcloud chown www-data:www-data /var/www/html/custom_apps
docker exec -u www-data keypdf-nextcloud php occ maintenance:install \
  --database=sqlite --admin-user=admin --admin-pass=KeyPDFdemo2026
docker exec -u www-data keypdf-nextcloud php occ app:enable keypdf
```

`keystock.keypdf.net` is fronted by a Cloudflare Tunnel → `localhost:2002`.

### Deploying app changes behind the CDN

Nextcloud serves app JS/CSS as `immutable, max-age≈6mo` keyed on a global
cache-buster that **only changes when the app version changes**. Behind
Cloudflare that means editing a `.js` file does nothing until you bump the
version:

```bash
# edit files, then:
sed -i 's#<version>1.0.1</version>#<version>1.0.2</version>#' app/keypdf/appinfo/info.xml
docker exec -u www-data keypdf-nextcloud php occ app:disable keypdf
docker exec -u www-data keypdf-nextcloud php occ app:enable  keypdf
```

## Tests

`tests/*.mjs` are Puppeteer scripts that log in and drive the real site:
- `kp-browser-test.mjs` — boot, load, `save()` return, save-back round-trip.
- `kp-persist-test.mjs` — open → save → reopen consistency.
- `kp-methods-probe.mjs` — which documented methods the embed actually exposes.

Verified end-to-end on https://keystock.keypdf.net: editor boots, PDF renders,
**Save to Nextcloud** writes the edited bytes back (on-disk mtime changes, bytes
round-trip), CSRF is enforced (PUT without token → 412).
