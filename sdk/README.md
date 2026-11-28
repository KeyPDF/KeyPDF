# @keypdf/sdk

Embeddable client-side PDF editor. View, **edit existing text**, annotate, redact, fill forms, and process PDFs (merge / remove pages / encrypt) — entirely in the browser. Files never touch KeyPDF's servers.

Full documentation: **https://enterprise.keypdf.net/docs.html** · Get an API key: **https://enterprise.keypdf.net/dashboard.html**

## Install

```bash
npm i @keypdf/sdk
```

or straight from the CDN — no install:

```html
<script type="module" src="https://keypdf.net/embed/keypdf-embed.js"></script>
<keypdf-editor api-key="kp_live_…" style="width:100%;height:800px"></keypdf-editor>
```

> **Requirements:** the embedding page must be HTTPS (or `http://localhost` in dev).
> If your app sends a CSP, allow `frame-src`/`script-src https://keypdf.net` and
> `connect-src https://firestore.googleapis.com`. Details:
> [docs → Host-page CSP](https://enterprise.keypdf.net/docs.html#csp).

## Usage (programmatic)

```js
import { KeyPDF } from '@keypdf/sdk';

const editor = await KeyPDF.load('#container', {
  apiKey: 'kp_live_…',
  document: '/files/contract.pdf',
  features: ['edit', 'annotate', 'redact'],
  permissions: { open: false },              // your app decides what's open
  output: {                                  // deliver saves to your backend
    mode: 'webhook',
    url: 'https://api.yourapp.com/pdf/123',
    method: 'PUT'
  }
});

await editor.removePages('2-3');
const blob = await editor.save();
```

## Usage (React)

```jsx
import { KeyPDFEditor } from '@keypdf/sdk/react';

<KeyPDFEditor
  apiKey="kp_live_…"
  config={{ features: ['edit', 'annotate'] }}
  onSaved={({ blob }) => upload(blob)}
  style={{ height: '80vh' }}
/>
```

## UI widgets (optional)

```js
import '@keypdf/sdk/widgets';   // <keypdf-open>, <keypdf-save>, <keypdf-toolbar>, <keypdf-pagination>, <keypdf-undo>, <keypdf-redo>
```

## License & keys

An API key (free, from the [dashboard](https://enterprise.keypdf.net/dashboard.html)) is required on production domains and can be locked to your domains. `localhost` always works without a key. TypeScript definitions included.
