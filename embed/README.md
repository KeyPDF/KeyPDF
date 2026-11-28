# KeyPDF embed — `<keypdf-editor>`

Drop a full PDF editor onto any website with one tag. The canvas is always
present; the two sidebars (tools, page thumbnails) are optional and themeable.
When a user saves a PDF, a save is counted against your API key and a
`keypdf-saved` DOM event fires.

## Quick start

```html
<script type="module" src="https://keypdf.net/embed/keypdf-embed.js"></script>

<keypdf-editor
    api-key="kp_pub_xxx"
    primary-color="#2f6fe4"
    features="edit,annotate,redact,pages"
    corner-radius="10"
    icon-color="#2f6fe4"
    style="width:100%;height:800px"></keypdf-editor>

<script>
  document.querySelector('keypdf-editor')
    .addEventListener('keypdf-saved', e => console.log('saved', e.detail));
</script>
```

## Attributes (the layout builder)

| Attribute        | Example                    | Effect |
|------------------|----------------------------|--------|
| `api-key`        | `kp_pub_xxx`              | your **publishable** key — safe in HTML (domain-locked in the dashboard, Stripe `pk_`-style); older `kp_live_` keys work unchanged |
| `features`       | `edit,annotate,redact,forms,pages,protect` | which tools appear in the tool sidebar (omit = all) |
| `no-tools`       | (present)                 | hide the tool sidebar entirely |
| `no-thumbnails`  | (present)                 | hide the page-thumbnail sidebar |
| `primary-color`  | `#2f6fe4`                 | accent for buttons/highlights |
| `icon-color`     | `#2f6fe4`                 | icon color on the rails |
| `corner-radius`  | `10`                      | corner radius (px) for tiles/buttons/panels |
| `hide-branding`  | (present)                 | hide the KeyPDF wordmark + status bar |
| `src`            | `https://keypdf.net/final.html` | override the editor URL |

## Events

- `keypdf-saved` — `detail: { name, size, ts }`, fired on every successful save.
- `keypdf-loaded` — the editor finished mounting.
- `keypdf-error` — `detail: { reason, code, message, degraded? }`, license
  validation failed. `code` is stable (`KeyPDFInvalidKeyError`,
  `KeyPDFDomainNotAllowedError`, `KeyPDFInactiveKeyError`,
  `KeyPDFMissingKeyError`). A lapsed key degrades instead of blocking: the
  editor keeps working under a "license inactive" watermark and
  `detail.degraded` is `true`; unknown key / wrong domain show a blocked
  overlay instead of the editor.

## Save-count tracking (Firebase project `keypdf-enterprise`)

Each save increments `usage/{apiKey}.saves` in Firestore. Two postures:

1. **MVP (client-direct, default):** the embed writes the increment straight to
   Firestore. **You must publish the rules in `firestore.rules`** (Firebase
   console → Firestore → Rules → paste → Publish) — they let the browser only
   push the counter up and nothing else. Good enough to stop casual tampering.

2. **Hardened (recommended for billing):** set a metering endpoint and the
   embed posts there instead of Firestore, so counts can't be spoofed and keys
   can be domain-scoped:
   ```js
   window.KEYPDF_METER_URL = 'https://meter.keypdf.net/save';
   ```
   (a Cloudflare Worker / Cloud Function that validates the key + origin and
   writes with admin privilege). Then flip the `usage` write rule to
   `if false`.

## Deploy notes

- `keypdf-embed.js` and this folder ship at `https://keypdf.net/embed/`.
- The editor (`/final.html`) is served with `frame-ancestors 'self' https:` so
  any HTTPS site can embed it (the marketing landing stays `frame-ancestors
  'none'`). Per-key domain allowlisting is enforced by the metering layer.
- If your host page has a strict CSP, allow `https://firestore.googleapis.com`
  (or your metering host) in its `connect-src`, and `https://keypdf.net` in its
  `frame-src`.
