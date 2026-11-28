# KeyPDF API docs — production-readiness feedback

Result of integrating KeyPDF into a real Nextcloud instance
(https://keystock.keypdf.net) using **only** `/enterprise/docs.html` + an API
key. Ordered by how much each cost me while building.

## Blockers / real bugs the docs let me walk into

### 1. Half the documented methods don't exist in the CDN build  🔴
The **PDF operations** table and `applyConfig` are documented as callable
methods, but on `https://keypdf.net/embed/keypdf-embed.js` they throw
`TypeError: … is not a function`:

| Documented | Present on element |
|---|---|
| `merge, removePages, extractPages, reorderPages, encrypt, decrypt` | ❌ missing |
| `applyConfig` | ❌ missing |
| `ready, load, save, setTool, goToPage, getPageCount, getCurrentPage, getState, undo, redo, exportText, renderPage` | ✅ present |

An integrator who designs around `merge()`/`encrypt()` (both have worked
examples in the docs) hits a wall at runtime. Either ship them or mark them
“coming soon / not in the loader build,” the way `npm i @keypdf/sdk` and
`/embed/v1/` already are flagged.

### 2. `keypdf-saved` does **not** fire for programmatic `save()`  🔴
This is the single most important gap for any *storage* integration, because
“get the edited file back” is the whole job. The docs present two paths as if
interchangeable:

- Saving §Option A: `const blob = await kp.save();`
- Events: “`keypdf-saved` … Fires when a save completed (`blob` is the PDF).”

In reality `await kp.save()` **resolves with the Blob but emits no
`keypdf-saved`** — that event only fires for the *in-editor* Save button. My
first implementation listened only for the event and silently never saved.
Please state explicitly: *programmatic `save()` returns the Blob and does not
emit `keypdf-saved`; the event is for the built-in Save button.*

## Config keys that are silently ignored

### 3. `branding:false` / `brandName` do nothing  🟠
With `{"branding":false,"brandName":"Nextcloud"}` the “KeyPDF BETA” wordmark
still renders. Documented, not honored in the `final.html` build.

### 4. `download:false` vs `output.mode:"blob"` overlap  🟡
Two documented ways to say “don't download, give me the bytes.” Which wins if
they conflict? `download:false` worked (save() returned a Blob, no download),
but the precedence/relationship should be spelled out.

## Noise that looks like a failure but isn't

### 5. Console flooded with postMessage origin errors  🟠
Every session logs many:
`Failed to execute 'postMessage' on 'DOMWindow': The target origin provided
('https://keypdf.net') does not match the recipient window's origin
('https://keystock.keypdf.net').`
The editor works fine, but to an integrator this reads as “the embed is
broken.” Looks like the embed posts to the parent/self with the iframe's own
origin as `targetOrigin`. Fix it, or add a Troubleshooting row saying it's
benign.

## What the docs got right (kept me unblocked)

- **HTTPS-parent requirement** — accurate; stated up front with the exact
  failure mode. Saved time.
- **Host-page CSP** — the three-line `frame-src`/`script-src`/`connect-src`
  guidance was exactly right and merged cleanly into Nextcloud's strict CSP.
  This is the best part of the docs.
- **`load()` accepts bytes** — the key to avoiding CORS entirely: fetch the file
  yourself through your own session and pass a `Uint8Array`. Worked first try.
- **`download:false` → Blob**, **`save()` returns Blob**, **CSRF-safe own
  endpoint** security guidance — all correct and sufficient for the happy path.
- **API-key domain enforcement** — validated `keystock.keypdf.net` without a
  blocked overlay; `ready()` resolved. Behaved as documented.

## Missing topics a production integrator will want

- A canonical **“save back to my storage” recipe** (Blob → your authenticated
  `PUT`), not just the webhook variant. Option A is close but buried.
- A note on **CDN/asset caching** in host frameworks: static host-side glue is
  often served `immutable`; unrelated to KeyPDF but worth one line since embeds
  live inside frameworks (Nextcloud/Rails/Django) that do this.
- How to detect a **blocked key** programmatically — docs mention `keypdf-error`
  and that `ready()` rejects; a tiny try/catch example next to Troubleshooting
  would help.

**Bottom line:** the happy path (embed → load bytes → edit → `save()` → store)
is buildable straight from the docs, and the HTTPS/CSP/security guidance is
genuinely good. The two 🔴 items (missing methods, `keypdf-saved` semantics)
are what would burn a real integrator, because both sit directly on the
save-to-storage path the docs are meant to support.
