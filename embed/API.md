# KeyPDF embed API

Embed the KeyPDF editor on any site, build your own UI, and drive it — or run
headless PDF operations — through a small, stable API.

```html
<script type="module" src="https://keypdf.net/embed/keypdf-embed.js"></script>
<keypdf-editor api-key="kp_pub_…" style="width:100%;height:800px"></keypdf-editor>
```

Or via npm (`@keypdf/sdk`, TypeScript definitions included — if the registry
404s, the package isn't published yet; use the CDN, the API is identical):

```js
import { KeyPDF } from '@keypdf/sdk';
const editor = await KeyPDF.load('#container', { apiKey: 'kp_pub_…', document: '/files/report.pdf' });
```

React: `import { KeyPDFEditor } from '@keypdf/sdk/react'`.

**Requirements (read first):**
- The embedding page must be **HTTPS** (or `http://localhost`/`127.0.0.1` in dev).
  Other plain-http parents can't frame the editor — production integrations
  require an HTTPS page. The editor is served exclusively from keypdf.net
  (self-hosting is not offered).
- If your app sends a CSP, allow: `frame-src https://keypdf.net`,
  `script-src https://keypdf.net`, `connect-src https://firestore.googleapis.com`
  (license check + save metering run in YOUR page), plus your webhook origin if
  you use one. Nothing else — wasm/workers run inside the iframe.

**Key enforcement:** on production domains the key is validated before rendering.
An unknown key or non-allowed domain → blocked overlay + `keypdf-error`. A
**deactivated (lapsed) key degrades instead of breaking**: the editor keeps
working under a diagonal "license inactive" watermark (your site never looks
broken to your users) and `keypdf-error` fires with `detail.degraded: true`.
Every state carries a stable `detail.code` and logs the same code to the console:

| `detail.code` | Meaning | Behaviour |
|---|---|---|
| `KeyPDFMissingKeyError` | No key on a production domain. | Blocked overlay. |
| `KeyPDFInvalidKeyError` | Key not recognized. | Blocked overlay. |
| `KeyPDFDomainNotAllowedError` | Host not on the key's allowed-domains list. | Blocked overlay. |
| `KeyPDFInactiveKeyError` | Key deactivated / license lapsed. | Editor works, watermarked. |

`localhost`/`127.*`/`file:` always work without a key; if the license service is
unreachable, validation fails open. Versioning: the unversioned `/embed/` path
always works; pin `/embed/v1/` once it's deployed (404 = not yet).

Two ways to build a UI:

1. **Visual builder** — [enterprise.keypdf.net/builder.html](https://enterprise.keypdf.net/builder.html): drag blocks into bars, wire actions, copy the JSON/snippet. No code.
2. **By hand** — the config JSON, widgets, and methods documented below.

---

## 1. Configuration

Everything is driven by one JSON object, passed via the `config` attribute
(inline JSON **or** a URL to a `.json` file):

```html
<keypdf-editor config='{"theme":{"primaryColor":"#e0245e"},"features":["edit","annotate"]}'></keypdf-editor>
<!-- or -->
<keypdf-editor config="https://yoursite.com/keypdf-config.json"></keypdf-editor>
```

### Schema

| Field | Type | Meaning |
|-------|------|---------|
| `apiKey` | string | Your KeyPDF key (identifies whose saves to count). |
| `theme.primaryColor` | hex | Accent color for buttons/highlights. |
| `theme.iconColor` | hex | Icon stroke/fill on the rails. |
| `theme.cornerRadius` | number | Corner radius (px) for tiles/buttons. |
| `features` | string[] | Which built-in tool categories show: `edit, annotate, redact, forms, pages, protect`. Omit = all. `[]` = none (pure viewer). |
| `layout.tools` | bool | `false` hides the built-in tool sidebar. |
| `layout.thumbnails` | bool | `false` hides the thumbnail rail. |
| `branding` | bool | `false` hides the KeyPDF wordmark. |
| `download` | bool | `false` = Save hands you a Blob instead of downloading. |
| `output` | object | **Where the PDF goes on save** — see below. |

Individual HTML attributes (`api-key`, `primary-color`, `features`, `no-tools`,
`no-thumbnails`, `hide-branding`, `no-download`, `corner-radius`, `icon-color`)
override the config.

### Live updates

Change the look at runtime without reloading the iframe:

```js
editor.applyConfig({ theme:{ primaryColor:'#16a34a' }, features:['edit'] });
```

---

## 2. Where the PDF goes on save (`output`)

The integration piece: with `output` set, KeyPDF delivers the edited PDF for
you — no host code.

```json
{
  "output": {
    "mode": "webhook",
    "url": "https://api.yoursite.com/pdf/123",
    "method": "PUT",
    "as": "binary",
    "field": "file",
    "filename": "contract.pdf",
    "headers": { "Authorization": "Bearer …" }
  }
}
```

| Field | Meaning |
|-------|---------|
| `mode` | `download` (default), `blob` (host handles it), or `webhook`. |
| `url` | Your endpoint or a **presigned storage URL**. |
| `method` | `POST` (default) or `PUT` (overwrite a file). |
| `as` | `binary` (raw bytes), `multipart` (form field), or `base64-json`. |
| `field` | Form-field name for `multipart`. |
| `headers` | Sent to your endpoint. **No long-lived secrets** — use your backend or a short-lived presigned URL. |

On save, the PDF is `PUT`/`POST`ed to `url`. Your endpoint's JSON reply is
surfaced on the `keypdf-delivered` event — return e.g. `{"url":"https://…/share/abc"}`
to get a share link. Use it to **overwrite cloud storage, create a share link,
or re-upload** anywhere.

---

## 3. Methods

All return Promises and wait for the editor to be ready.

```js
const kp = document.querySelector('keypdf-editor');
await kp.ready();
```

### Document & UI
| Method | Returns | Notes |
|--------|---------|-------|
| `ready()` | — | Resolves when the editor can take commands. |
| `load(input, name?)` | — | `input` = File / Blob / ArrayBuffer / Uint8Array / URL. Non-PDF (**.docx, .md, .epub, .txt, .html…**) is auto-converted to PDF. |
| `save({name?})` | `Blob` | Export the edited PDF (edits + annotations + forms). Metered + delivered to `output`. |
| `applyConfig(cfg)` | — | Live theme/layout/feature update (no reload). |
| `setTool(name)` | — | Switch tool category (`edit`, `annotate`, `redact`, `forms`, `pages`, `protect`). |
| `goToPage(n)` | — | Jump to a page. |
| `getPageCount()` | number | |
| `getCurrentPage()` | number | From cached state. |
| `getState()` | object | Fresh snapshot (see events). |
| `undo()` / `redo()` | — | |
| `exportText(opts?)` | string | Document text (paragraph-aware). |
| `renderPage(page,{scale,mime})` | `{dataUrl,width,height}` | Render a page to an image. |
| `.state` | object | Live-cached `{ready,hasDoc,page,pageCount,editMode,tool,dirty,canUndo,canRedo}`. |

### Operations (KeyPDF's PDF API, direct)
| Method | Returns | Notes |
|--------|---------|-------|
| `removePages(spec)` | `{pageCount, bytes}` | Delete pages. `spec` = `"1-3,5,8-"` or `[1,2,5]`. |
| `extractPages(spec)` | `{pageCount, bytes}` | Keep only these pages. |
| `reorderPages(order)` | `{pageCount, bytes}` | 1-based order, e.g. `[3,1,2]`. |
| `merge(input,{before?})` | `{pageCount, bytes}` | Append (or prepend) another PDF. `input` = File/Blob/ArrayBuffer/Uint8Array. |
| `encrypt(userPw, ownerPw?)` | `Blob` | Password-protect (returns bytes; viewer stays on the working copy). |
| `decrypt(password)` | `{pageCount, bytes}` | Decrypt the current document. |

Page-editing operations update the live preview and also return the new `bytes`.

```js
await kp.load('/contracts/nda.pdf');
await kp.removePages('2-3');          // drop pages 2 and 3
await kp.merge(coverPageFile, {before:true});
const signed = await kp.encrypt('s3cret');   // Blob
```

---

## 4. Events

Listen on the `<keypdf-editor>` element:

| Event | `detail` | Fires when |
|-------|----------|-----------|
| `keypdf-ready` | — | Editor booted, methods callable. |
| `keypdf-state` | full state | Any of page/tool/editMode/dirty/undo-redo changes. |
| `keypdf-page` | `{page,pageCount}` | Page or page-count changes. |
| `keypdf-doc` | state | A document finishes loading. |
| `keypdf-saved` | `{name,size,ts,blob,url}` | A save completes (the Blob is the PDF). |
| `keypdf-delivering` | `{url,filename}` | A webhook delivery starts. |
| `keypdf-delivered` | `{ok,status,response,url}` | A webhook delivery finishes (`response` = your endpoint's reply). |
| `keypdf-error` | `{reason,code,message,degraded?}` | License validation fails (`code` per the table in Key enforcement; `degraded:true` = watermarked but working). |
| `keypdf-restricted` | `{code,allowed,requested}` | The key's plan enables fewer features than the page requested (`KeyPDFPlanRestriction`) — the editor loaded with `allowed`. Never blocks. |

---

## 5. Widgets — declarative UI

Drop-in elements that auto-wire to an editor via `for="<id>"`. Load
`keypdf-widgets.js` alongside the loader.

```html
<script type="module" src="https://keypdf.net/embed/keypdf-embed.js"></script>
<script type="module" src="https://keypdf.net/embed/keypdf-widgets.js"></script>

<div class="bar">
  <keypdf-open for="ed">Open PDF</keypdf-open>
  <keypdf-toolbar for="ed" tools="edit,annotate,redact"></keypdf-toolbar>
  <span style="flex:1"></span>
  <keypdf-undo for="ed"></keypdf-undo>
  <keypdf-redo for="ed"></keypdf-redo>
  <keypdf-save for="ed" download>Save</keypdf-save>
</div>
<keypdf-editor id="ed" no-tools no-thumbnails hide-branding style="width:100%;height:80vh"></keypdf-editor>
<keypdf-pagination for="ed"></keypdf-pagination>
```

| Widget | Purpose |
|--------|---------|
| `<keypdf-open>` | File picker → `load()`. Emits `keypdf-opened`. |
| `<keypdf-save>` | `save()` → `keypdf-blob` (+ `download` attribute to also download). |
| `<keypdf-toolbar tools="…">` | Tool buttons; active reflects state. |
| `<keypdf-pagination>` | `‹  [page] / N  ›`, reflects state. |
| `<keypdf-undo>` / `<keypdf-redo>` | Enabled from history state. |

Theme with CSS vars on any ancestor: `--kp-accent`, `--kp-fg`, `--kp-bg`,
`--kp-border`, `--kp-radius`, `--kp-hover`.

---

## 6. Save metering

Every save (in-app button or `save()` method) increments a per-key counter in
your KeyPDF dashboard. Client-direct counting is spoofable; for billing set
`window.KEYPDF_METER_URL` to a server endpoint that validates and records.

---

## 7. Notes & limits

- The editor runs in a sandboxed iframe for CSS/JS isolation; the API talks to
  it over `postMessage` — you never touch the iframe directly.
- `redact` and `ocr` are available as interactive tools (`setTool('redact')`),
  not headless operations.
- Encrypted PDFs can't be re-previewed without the password — `encrypt()`
  returns bytes for you to store/deliver; the on-screen copy stays decrypted.
