/*
 * KeyPDF embeddable web component.
 *
 * Usage on any website:
 *   <script type="module" src="https://keypdf.net/embed/keypdf-embed.js"></script>
 *   <keypdf-editor
 *       api-key="kp_pub_xxx"
 *       primary-color="#2f6fe4"
 *       features="edit,annotate,redact"
 *       hide-branding
 *       style="width:100%;height:800px"></keypdf-editor>
 *
 * It mounts the KeyPDF editor in a sandboxed iframe, applies customization,
 * and — when the user saves a PDF — emits a `keypdf-saved` DOM event AND
 * records the save against your API key (Firestore, project keypdf-enterprise).
 *
 * Events (listen on the element):
 *   keypdf-ready              editor booted, methods are callable
 *   keypdf-saved   detail: { name, size, ts, blob, url }  (blob = saved PDF)
 *   keypdf-loaded
 *
 * Methods (build your own UI, drive the editor):
 *   await el.ready()               resolves once the editor can take commands
 *   await el.save()   -> Blob      export current PDF as a Blob (no download)
 *   await el.load(fileOrBytesOrUrl)  load a PDF into the editor
 *   await el.setTool(name)         switch tool category (edit/annotate/redact/…)
 *   await el.goToPage(n)           jump to a page
 *   await el.getPageCount() -> n
 *
 * Attributes:
 *   api-key        your KeyPDF key (identifies whose saves to count)
 *   src            override the editor URL (default https://keypdf.net/final.html)
 *   primary-color  hex accent for buttons/highlights
 *   features       comma list to SHOW (edit,annotate,redact,forms,pages,protect);
 *                  omit to show all
 *   hide-branding  present = hide the KeyPDF wordmark/status bar
 *   no-download    present = Save hands the host a Blob instead of downloading
 */
(function () {
  'use strict';

  var DEFAULT_SRC = 'https://keypdf.net/final.html';
  // Save counter is recorded via the KeyPDF metering endpoint. Client-direct
  // Firestore is the MVP; set window.KEYPDF_METER_URL to a Worker/Function to
  // harden (server-validated, un-spoofable) without touching host pages.
  var FIREBASE = {
    apiKey: 'AIzaSyAv0uEPhEh9KCew1398MfbOX9bAioouu2E',
    projectId: 'keypdf-enterprise'
  };

  function attrBool(el, name) {
    return el.hasAttribute(name) && el.getAttribute(name) !== 'false';
  }

  // ── License check (Adobe-style) ──
  // The API key is validated against the public keyMeta/{key} record BEFORE
  // the editor is allowed to render: unknown/inactive key or a host outside
  // the key's allowed domains → the element shows a blocked overlay instead of
  // the editor. Local development and KeyPDF's own pages are always allowed
  // (no key needed), and a network failure fails OPEN — an outage on our side
  // must never take down a customer's page.
  function domainMatch(hostname, domains) {
    if (!Array.isArray(domains) || domains.length === 0) return true; // unrestricted key
    hostname = String(hostname || '').toLowerCase();
    return domains.some(function (d) {
      d = String(d || '').toLowerCase().trim().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/^\*\./, '');
      if (!d) return false;
      return hostname === d || hostname.endsWith('.' + d);
    });
  }
  // Exposed for tests.
  if (typeof window !== 'undefined') window.__kpDomainMatch = domainMatch;

  function isBypassedHost() {
    if (typeof window !== 'undefined' && window.KEYPDF_FORCE_VALIDATE === true) return false;
    var h = location.hostname.toLowerCase();
    return h === 'localhost' || h === '' || h === '[::1]' ||
      /^127\./.test(h) || /^0\.0\.0\.0$/.test(h) ||
      h === 'keypdf.net' || h.endsWith('.keypdf.net') ||
      location.protocol === 'file:';
  }

  // Resolves {ok:true} or {ok:false, reason}. Fail-open: network error or a
  // ── Plan-based feature entitlements ──
  // Server-driven (Apryse/Nutrient-style feature tiering, self-serve keys):
  // keyMeta.features (an admin-set array, never client-writable per the
  // Firestore rules) wins outright; otherwise the key's `plan` maps through
  // PLAN_FEATURES. A missing plan (legacy key) or an unknown plan name grants
  // everything — entitlements only ever narrow when the server says so, and
  // every fail-open path (outage, timeout, bypassed dev host) stays unlimited.
  var ALL_FEATURES = ['edit', 'annotate', 'redact', 'forms', 'pages', 'protect'];
  var PLAN_FEATURES = {
    // 'free' currently grants everything (introductory). When pricing
    // launches, tighten here — e.g. free: ['annotate','pages'] — and existing
    // embeds pick it up on next load, no redeploy of customer pages needed.
    free: null, pro: null, business: null // null = all features
  };
  function planEntitlements(f) {
    try {
      var feats = (f.features.arrayValue.values || []).map(function (v) { return v.stringValue; });
      if (feats.length) return feats;
    } catch (_) {}
    var plan = (f.plan && f.plan.stringValue) || '';
    var mapped = Object.prototype.hasOwnProperty.call(PLAN_FEATURES, plan) ? PLAN_FEATURES[plan] : null;
    return mapped || null;                                 // null = unrestricted
  }
  if (typeof window !== 'undefined') window.__kpPlanEntitlements = planEntitlements;

  // slow response (3s) resolves ok so a Firestore blip can't blank the editor.
  function validateKey(apiKey) {
    if (isBypassedHost()) return Promise.resolve({ ok: true });
    if (!apiKey) return Promise.resolve({ ok: false, reason: 'missing-key' });
    var url = 'https://firestore.googleapis.com/v1/projects/' + FIREBASE.projectId +
      '/databases/(default)/documents/keyMeta/' + encodeURIComponent(apiKey) + '?key=' + FIREBASE.apiKey;
    var timeout = new Promise(function (res) { setTimeout(function () { res({ ok: true, timeout: true }); }, 3000); });
    var check = fetch(url, { credentials: 'omit' }).then(function (r) {
      if (r.status === 404) return { ok: false, reason: 'unknown-key' };
      if (!r.ok) return { ok: true };                     // server hiccup → fail open
      return r.json().then(function (docJson) {
        var f = (docJson && docJson.fields) || {};
        var active = !(f.active && f.active.booleanValue === false);
        if (!active) return { ok: false, reason: 'inactive-key' };
        var domains = [];
        try { domains = (f.domains.arrayValue.values || []).map(function (v) { return v.stringValue; }); } catch (_) {}
        if (!domainMatch(location.hostname, domains)) return { ok: false, reason: 'domain-not-allowed' };
        return { ok: true, entitlements: planEntitlements(f) };
      });
    }).catch(function () { return { ok: true }; });        // network error → fail open
    return Promise.race([check, timeout]);
  }

  var BLOCK_MESSAGES = {
    'missing-key': 'An API key is required to embed KeyPDF on this site.',
    'unknown-key': 'This KeyPDF API key is not recognized.',
    'inactive-key': 'This KeyPDF API key has been deactivated.',
    'domain-not-allowed': 'This KeyPDF API key is not allowed on ' + (typeof location !== 'undefined' ? location.hostname : 'this domain') + '.'
  };
  // Stable, named error codes (Google Maps RefererNotAllowedMapError-style) —
  // the same taxonomy the edge gate emits, so console + keypdf-error output is
  // greppable and documentable per code.
  var ERROR_CODES = {
    'missing-key': 'KeyPDFMissingKeyError',
    'unknown-key': 'KeyPDFInvalidKeyError',
    'inactive-key': 'KeyPDFInactiveKeyError',
    'domain-not-allowed': 'KeyPDFDomainNotAllowedError'
  };

  // ── Config JSON ──
  // A <keypdf-editor> can be driven entirely by one JSON object via the
  // `config` attribute — either inline JSON or a URL to a .json file. This is
  // what the visual builder emits. Schema (all fields optional):
  //   {
  //     "apiKey": "kp_pub_…",
  //     "theme":   { "primaryColor":"#2f6fe4", "iconColor":"#344054", "cornerRadius":10 },
  //     "features":["edit","annotate","redact","forms","pages","protect"],
  //     "layout":  { "tools":true, "thumbnails":true },
  //     "branding": true,      // false hides the KeyPDF wordmark
  //     "download": true,      // false = Save hands the host a Blob (no download)
  //
  //     // What happens to the edited PDF on Save — the integration. With
  //     // "output" set, KeyPDF delivers the bytes for you (no host JS needed):
  //     "output": {
  //       "mode": "webhook",                 // "download" | "blob" | "webhook"
  //       "url":  "https://api.yoursite.com/pdf/123",   // your backend or a presigned URL
  //       "method": "PUT",                   // default POST (use PUT to overwrite a file)
  //       "as": "binary",                    // "binary" | "multipart" | "base64-json"
  //       "field": "file",                   // multipart form-field name
  //       "filename": "contract.pdf",
  //       "headers": { "Authorization": "Bearer …" }   // sent to YOUR endpoint (presigned URLs need no secret)
  //     }
  //     // The webhook's JSON response is surfaced on the `keypdf-delivered`
  //     // event — return e.g. { "url": "https://…/share/abc" } to get a share link.
  //   }
  function setParam(url, k, v) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  function applyConfig(url, cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    var theme = cfg.theme || {};
    if (theme.primaryColor || cfg.primaryColor) setParam(url, 'accent', String(theme.primaryColor || cfg.primaryColor).replace('#', ''));
    if (theme.iconColor) setParam(url, 'iconcolor', String(theme.iconColor).replace('#', ''));
    if (theme.cornerRadius !== undefined && theme.cornerRadius !== null) setParam(url, 'radius', parseInt(theme.cornerRadius, 10) || 0);
    // Set the features param whenever it's an array — including an empty one
    // (explicit "show no tools"). setParam would drop the empty string, so set
    // it directly here.
    if (Array.isArray(cfg.features)) url.searchParams.set('features', cfg.features.join(','));
    var layout = cfg.layout || {};
    if (layout.tools === false) setParam(url, 'tools', '0');
    if (layout.thumbnails === false) setParam(url, 'thumbnails', '0');
    if (cfg.branding === false) setParam(url, 'branding', '0');
    // White-label: replace the KeyPDF wordmark with the host's product name.
    if (typeof cfg.brandName === 'string' && cfg.brandName) setParam(url, 'brandname', cfg.brandName.slice(0, 40));
    if (cfg.download === false) setParam(url, 'nodownload', '1');
    // A webhook destination implies "don't trigger a browser download" — we
    // deliver the bytes to the endpoint instead.
    if (cfg.output && cfg.output.mode === 'webhook') setParam(url, 'nodownload', '1');
    // Capability locks: the host controls the document, so user-facing file
    // capabilities can be switched off. permissions: { open, saveAs, print,
    // save, exportFormats:["pdf","txt","md","image"] }.
    var perms = cfg.permissions || {};
    if (perms.open === false) setParam(url, 'open', '0');
    if (perms.saveAs === false) setParam(url, 'saveas', '0');
    if (perms.print === false) setParam(url, 'print', '0');
    if (perms.save === false) setParam(url, 'save', '0');
    if (Array.isArray(perms.exportFormats)) url.searchParams.set('formats', perms.exportFormats.join(','));
    // Restrict which file kinds users may OPEN (pdf, docx, epub, image, md,
    // txt, html, canvas). Programmatic load() is unaffected.
    if (Array.isArray(perms.importFormats)) url.searchParams.set('importformats', perms.importFormats.join(','));
  }
  // Resolve the `config` attribute to an object (inline JSON or fetched URL).
  function resolveConfig(el) {
    var raw = el.getAttribute('config');
    if (!raw) return Promise.resolve({});
    raw = raw.trim();
    if (raw.charAt(0) === '{') { try { return Promise.resolve(JSON.parse(raw)); } catch (e) { return Promise.resolve({}); } }
    return fetch(raw, { credentials: 'omit' }).then(function (r) { return r.ok ? r.json() : {}; }).catch(function () { return {}; });
  }

  // A save that isn't counted is a billing hole, so metering failures are
  // surfaced (console.warn) rather than swallowed — see warnMeter usage below.
  function warnMeter(msg) { try { console.warn('[KeyPDF] ' + msg); } catch (_) {} }

  // Record one save against an API key. Prefers a metering endpoint (secure);
  // falls back to a direct Firestore REST increment (rules must allow it).
  function recordSave(apiKey, detail) {
    if (!apiKey) return;
    var meterUrl = (typeof window !== 'undefined' && window.KEYPDF_METER_URL) || '';
    if (meterUrl) {
      try {
        fetch(meterUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiKey: apiKey, event: 'save', name: detail && detail.name, origin: location.origin })
        }).then(function (r) { if (!r.ok) warnMeter('save NOT recorded — meter endpoint returned ' + r.status); })
          .catch(function (e) { warnMeter('save NOT recorded — meter endpoint unreachable: ' + (e && e.message || 'network')); });
      } catch (_) {}
      return;
    }
    // Firestore REST: commit an increment transform on usage/{apiKey}. Works with
    // a rule that permits this specific write unauthenticated.
    try {
      var base = 'https://firestore.googleapis.com/v1/projects/' + FIREBASE.projectId +
        '/databases/(default)/documents:commit?key=' + FIREBASE.apiKey;
      var doc = 'projects/' + FIREBASE.projectId + '/databases/(default)/documents/usage/' + encodeURIComponent(apiKey);
      // ONE atomic commit per save: bump saves by exactly 1, stamp lastSaveAt,
      // and bump today's `daily` bucket. The security rule requires
      // saves == prev + 1 and at most one new daily bucket per write, so this
      // must be a single write (a separate daily-only write would be rejected).
      var now = new Date();
      var pad = function (n) { return (n < 10 ? '0' : '') + n; };
      var dayKey = 'd' + now.getUTCFullYear() + pad(now.getUTCMonth() + 1) + pad(now.getUTCDate());
      fetch(base, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ writes: [{ transform: { document: doc, fieldTransforms: [
          { fieldPath: 'saves', increment: { integerValue: '1' } },
          { fieldPath: 'lastSaveAt', setToServerValue: 'REQUEST_TIME' },
          { fieldPath: 'daily.' + dayKey, increment: { integerValue: '1' } }
        ] } }] })
      }).then(function (r) {
        if (!r.ok) warnMeter('save NOT recorded — Firestore ' + r.status +
          (r.status === 403 ? ' PERMISSION_DENIED: publish enterprise/firestore.rules so usage/{key} allows the save counter.' : '.') +
          ' For billing-grade metering set window.KEYPDF_METER_URL to a server endpoint.');
      }).catch(function (e) {
        warnMeter('save NOT recorded — metering request failed (' + (e && e.message || 'blocked/offline') +
          '). An ad-blocker or the host CSP may be filtering firestore.googleapis.com.');
      });
    } catch (_) { /* best-effort */ }
  }

  var KeyPDFEditor = (typeof HTMLElement === 'function') ? class extends HTMLElement {
    constructor() {
      super();
      // Initialize state HERE, not in _mountFrame: mounting is async (config
      // may be fetched from a URL), and callers like KeyPDF.load() invoke
      // ready() immediately after appending the element — before the mount.
      this._ready = false;
      this._blocked = null;
      this._pending = {};        // id -> {resolve,reject}
      this._seq = 0;
      this._readyWaiters = [];
      this._state = {};          // latest snapshot from the editor
    }

    connectedCallback() {
      if (this._mounted) return;
      this._mounted = true;
      this.style.display = this.style.display || 'block';
      var self = this;
      // Resolve config JSON first (may be an async URL fetch), then mount.
      resolveConfig(this).then(function (cfg) { self._mountFrame(cfg || {}); });
    }

    // License failure → replace the editor with a blocked overlay (Adobe-style).
    _block(reason) {
      this._blocked = reason;
      if (this._frame) { try { this._frame.remove(); } catch (_) {} this._frame = null; }
      var msg = BLOCK_MESSAGES[reason] || 'KeyPDF could not verify this embed.';
      var ov = document.createElement('div');
      ov.className = 'keypdf-blocked';
      ov.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;' +
        'width:100%;height:100%;min-height:220px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;' +
        'font:14px/1.5 system-ui,sans-serif;color:#334155;text-align:center;padding:24px;box-sizing:border-box;';
      ov.innerHTML = '<strong style="font-size:15px">KeyPDF embed blocked</strong>' +
        '<span>' + msg + '</span>' +
        '<a href="https://enterprise.keypdf.net/dashboard.html" target="_blank" rel="noopener" ' +
        'style="color:#2f6fe4;text-decoration:none;font-size:13px">Get / manage API keys →</a>';
      this.appendChild(ov);
      var code = ERROR_CODES[reason] || 'KeyPDFEmbedError';
      try { console.error('[KeyPDF] ' + code + ': ' + msg); } catch (_) {}
      this.dispatchEvent(new CustomEvent('keypdf-error', { detail: { reason: reason, code: code, message: msg }, bubbles: true }));
      // Fail any ready() waiters so KeyPDF.load() rejects cleanly.
      var w = this._readyWaiters || []; this._readyWaiters = [];
      w.forEach(function (fn) { if (fn && fn.reject) fn.reject(new Error('KeyPDF blocked: ' + reason)); });
    }

    // Deactivated (lapsed) key → degrade, don't break (the Google Maps
    // "for development purposes only" pattern): the editor keeps working so
    // the customer's site never looks broken in front of THEIR users, but a
    // diagonal watermark makes the lapsed license unmistakable, and
    // keypdf-error still fires so the integration can react.
    _degrade(reason) {
      if (this._degraded) return;
      this._degraded = reason;
      var msg = BLOCK_MESSAGES[reason] || 'KeyPDF license issue.';
      var code = ERROR_CODES[reason] || 'KeyPDFEmbedError';
      if (getComputedStyle(this).position === 'static') this.style.position = 'relative';
      var wm = document.createElement('div');
      wm.className = 'keypdf-license-watermark';
      var tile = '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="180">' +
        '<text transform="rotate(-24 210 90)" x="210" y="96" text-anchor="middle" ' +
        'font-family="system-ui,sans-serif" font-size="20" fill="rgba(71,85,105,0.30)">' +
        'KeyPDF — license inactive</text></svg>';
      wm.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:2147483646;' +
        'background-image:url(\'data:image/svg+xml;utf8,' + encodeURIComponent(tile) + '\');background-repeat:repeat;';
      this.appendChild(wm);
      try { console.error('[KeyPDF] ' + code + ': ' + msg + ' Renew at https://enterprise.keypdf.net/dashboard.html'); } catch (_) {}
      this.dispatchEvent(new CustomEvent('keypdf-error', { detail: { reason: reason, code: code, message: msg, degraded: true }, bubbles: true }));
    }

    // Plan gating: narrow the editor to the features the key's plan entitles.
    // "Requested" is what the integrator asked for (features attr/config;
    // absent = everything). Only ever narrows — if the plan covers everything
    // requested this is a no-op, so validation stays non-blocking and only
    // keys on a capped plan pay one iframe reload.
    _applyEntitlements(allowed) {
      if (!this._frame || !this._frameUrl || !allowed || !allowed.length) return;
      var requested = (this._frameUrl.searchParams.get('features') || ALL_FEATURES.join(','))
        .split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      var granted = requested.filter(function (f) { return allowed.indexOf(f) !== -1; });
      if (granted.length === requested.length) return;
      this._frameUrl.searchParams.set('features', granted.join(','));
      this._frame.src = this._frameUrl.toString();
      try {
        console.info('[KeyPDF] KeyPDFPlanRestriction: this key\'s plan enables "' + granted.join(', ') +
          '" (page requested "' + requested.join(', ') + '"). Upgrade at https://enterprise.keypdf.net/dashboard.html');
      } catch (_) {}
      this.dispatchEvent(new CustomEvent('keypdf-restricted', {
        detail: { code: 'KeyPDFPlanRestriction', allowed: granted, requested: requested }, bubbles: true
      }));
    }

    _mountFrame(cfg) {
      this._cfg = cfg;
      // Config JSON is the base; individual attributes below override it.
      var apiKey = this.getAttribute('api-key') || cfg.apiKey || cfg.apikey || '';
      // License check runs in PARALLEL with mounting (like Adobe validates
      // after first render) — the editor appears instantly and is torn down
      // only if validation fails.
      var self0 = this;
      validateKey(apiKey).then(function (v) {
        if (!self0.isConnected || self0._blocked) return;
        if (v.ok) {
          if (v.entitlements) self0._applyEntitlements(v.entitlements);
          return;
        }
        // Lapsed license degrades (watermark, editor keeps working); a wrong
        // domain or unknown key hard-blocks (Adobe-style).
        if (v.reason === 'inactive-key') self0._degrade(v.reason);
        else self0._block(v.reason);
      });
      var src = this.getAttribute('src') || cfg.src || DEFAULT_SRC;
      var url = new URL(src, location.href);
      url.searchParams.set('embed', '1');
      applyConfig(url, cfg);
      if (apiKey) url.searchParams.set('apikey', apiKey);
      var color = this.getAttribute('primary-color') || this.getAttribute('accent');
      if (color) url.searchParams.set('accent', color.replace('#', ''));
      var features = this.getAttribute('features');
      if (features) url.searchParams.set('features', features);
      if (attrBool(this, 'hide-branding')) url.searchParams.set('branding', '0');
      // Builder mode: Save hands the host a Blob instead of a browser download.
      if (attrBool(this, 'no-download')) url.searchParams.set('nodownload', '1');
      // Layout builder: sidebars are optional, corners + icon color themeable.
      if (this.getAttribute('thumbnails') === 'false' || this.hasAttribute('no-thumbnails')) url.searchParams.set('thumbnails', '0');
      if (this.getAttribute('tools') === 'false' || this.hasAttribute('no-tools')) url.searchParams.set('tools', '0');
      var radius = this.getAttribute('corner-radius');
      if (radius) url.searchParams.set('radius', String(parseInt(radius, 10) || 0));
      var iconColor = this.getAttribute('icon-color');
      if (iconColor) url.searchParams.set('iconcolor', iconColor.replace('#', ''));

      var frame = document.createElement('iframe');
      frame.src = url.toString();
      this._frameUrl = url;               // kept for plan-entitlement narrowing
      frame.setAttribute('allow', 'clipboard-write; fullscreen');
      // Sandbox keeps the embed isolated but allows the app to run + download.
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-downloads allow-forms allow-modals allow-popups');
      frame.style.cssText = 'width:100%;height:100%;min-height:inherit;border:0;display:block;';
      this._frame = frame;
      this.appendChild(frame);

      var self = this;
      this._apiKey = apiKey;
      // (waiter/state fields are initialized in the constructor — do NOT reset
      // them here, ready() calls may already be queued.)
      this._onMsg = function (e) {
        var d = e.data;
        if (!d || d.source !== 'keypdf' || e.source !== frame.contentWindow) return;
        if (d.type === 'keypdf-ready') {
          if (!self._ready) {
            self._ready = true;
            self.dispatchEvent(new CustomEvent('keypdf-ready', { bubbles: true }));
            var w = self._readyWaiters; self._readyWaiters = [];
            w.forEach(function (fn) { (fn && fn.resolve ? fn.resolve : fn)(); });
          }
        } else if (d.type === 'keypdf-state') {
          var prev = self._state || {};
          self._state = d.state || {};
          // Fine-grained events so widgets can react to exactly what changed.
          self.dispatchEvent(new CustomEvent('keypdf-state', { detail: self._state, bubbles: true }));
          if (prev.page !== self._state.page || prev.pageCount !== self._state.pageCount)
            self.dispatchEvent(new CustomEvent('keypdf-page', { detail: { page: self._state.page, pageCount: self._state.pageCount }, bubbles: true }));
          if (prev.hasDoc !== self._state.hasDoc && self._state.hasDoc)
            self.dispatchEvent(new CustomEvent('keypdf-doc', { detail: self._state, bubbles: true }));
        } else if (d.type === 'keypdf-result') {
          var p = self._pending[d.id];
          if (!p) return;
          delete self._pending[d.id];
          if (d.ok) p.resolve(d);
          else p.reject(new Error(d.error || 'keypdf command failed'));
        } else if (d.type === 'keypdf-saved') {
          recordSave(apiKey, d.detail);
          var detail = d.detail || {};
          var blob = null;
          if (d.bytes) {
            blob = new Blob([d.bytes], { type: 'application/pdf' });
            detail = Object.assign({}, detail, { blob: blob, url: URL.createObjectURL(blob) });
          }
          self.dispatchEvent(new CustomEvent('keypdf-saved', { detail: detail, bubbles: true }));
          // Deliver the edited PDF to the configured destination (webhook →
          // your backend / presigned URL / cloud storage). No host code needed.
          if (blob) self._deliver(blob, detail);
        } else if (d.type === 'keypdf-loaded') {
          self.dispatchEvent(new CustomEvent('keypdf-loaded', { bubbles: true }));
        }
      };
      window.addEventListener('message', this._onMsg);
    }

    // Deliver an edited PDF to the destination configured in `output`. This is
    // the "what happens on save" integration: PUT/POST the bytes to your
    // backend or a presigned storage URL, then surface the endpoint's JSON
    // response (e.g. a share link) on the `keypdf-delivered` event.
    _deliver(blob, detail) {
      var out = (this._cfg && this._cfg.output) || null;
      if (!out || out.mode !== 'webhook' || !out.url) return;
      var self = this;
      var filename = out.filename || (detail && detail.name) || 'edited.pdf';
      var method = (out.method || 'POST').toUpperCase();
      var as = out.as || 'binary';
      var headers = Object.assign({}, out.headers || {});
      var body;
      if (as === 'multipart') {
        body = new FormData();
        body.append(out.field || 'file', blob, filename);
        // Let the browser set the multipart boundary Content-Type.
      } else if (as === 'base64-json') {
        headers['Content-Type'] = headers['Content-Type'] || 'application/json';
        // Read the blob as base64 then send; wrap the whole thing in a promise.
        var reader = new FileReader();
        var done = new Promise(function (res) { reader.onload = function () { res(String(reader.result).split(',')[1] || ''); }; });
        reader.readAsDataURL(blob);
        return done.then(function (b64) {
          return self._sendDelivery(out.url, method, headers, JSON.stringify({ filename: filename, contentType: 'application/pdf', data: b64 }), filename);
        });
      } else { // binary
        headers['Content-Type'] = headers['Content-Type'] || 'application/pdf';
        body = blob;
      }
      return this._sendDelivery(out.url, method, headers, body, filename);
    }
    _sendDelivery(url, method, headers, body, filename) {
      var self = this;
      self.dispatchEvent(new CustomEvent('keypdf-delivering', { detail: { url: url, filename: filename }, bubbles: true }));
      return fetch(url, { method: method, headers: headers, body: body }).then(function (r) {
        var ct = r.headers.get('content-type') || '';
        var parse = ct.indexOf('application/json') !== -1 ? r.json().catch(function () { return null; }) : r.text().catch(function () { return null; });
        return parse.then(function (resp) {
          var payload = { ok: r.ok, status: r.status, response: resp, filename: filename, url: url };
          self.dispatchEvent(new CustomEvent('keypdf-delivered', { detail: payload, bubbles: true }));
          return payload;
        });
      }).catch(function (e) {
        var payload = { ok: false, status: 0, error: (e && e.message) || String(e), filename: filename, url: url };
        self.dispatchEvent(new CustomEvent('keypdf-delivered', { detail: payload, bubbles: true }));
        return payload;
      });
    }

    // ── Host-driven command API ──────────────────────────────────────────
    // Resolves once the editor has booted and can accept commands; rejects if
    // the embed was blocked by the license check.
    ready() {
      var self = this;
      if (this._blocked) return Promise.reject(new Error('KeyPDF blocked: ' + this._blocked));
      if (this._ready) return Promise.resolve();
      return new Promise(function (resolve, reject) { self._readyWaiters.push({ resolve: resolve, reject: reject }); });
    }

    _send(cmd, args, transfer) {
      var self = this;
      return this.ready().then(function () {
        var id = 'c' + (++self._seq);
        var msg = Object.assign({ source: 'keypdf-host', id: id, cmd: cmd }, args || {});
        return new Promise(function (resolve, reject) {
          self._pending[id] = { resolve: resolve, reject: reject };
          self._frame.contentWindow.postMessage(msg, '*', transfer || []);
          setTimeout(function () {
            if (self._pending[id]) { delete self._pending[id]; reject(new Error('keypdf ' + cmd + ' timed out')); }
          }, 60000);
        });
      });
    }

    // Export the current PDF (edits + annotations + forms) as a Blob — no
    // download. A programmatic save is still a save: it is metered and delivered
    // to the configured `output` destination, exactly like the in-app Save
    // button (which travels the keypdf-saved message path instead).
    save(opts) {
      var self = this;
      return this._send('save', { name: (opts && opts.name) || undefined }).then(function (r) {
        var bytes = r.bytes || new ArrayBuffer(0);
        var blob = new Blob([bytes], { type: 'application/pdf' });
        blob.name = r.name;
        var detail = { name: r.name, size: blob.size, ts: Date.now(), blob: blob, url: URL.createObjectURL(blob) };
        try { recordSave(self._apiKey, detail); } catch (_) {}
        // A programmatic save() emits keypdf-saved too, so host code can use ONE
        // path (the event) whether the user clicks the in-editor Save button or
        // the host calls save(). The in-editor button path (keypdf-saved message)
        // and this path are mutually exclusive per save, so the event fires once.
        self.dispatchEvent(new CustomEvent('keypdf-saved', { detail: detail, bubbles: true }));
        try { self._deliver(blob, detail); } catch (_) {}
        return blob;
      });
    }

    // Load a PDF. Accepts a Blob/File, ArrayBuffer, Uint8Array, or URL string.
    async load(input, name) {
      var buf, fname = name;
      if (typeof input === 'string') {
        var resp = await fetch(input);
        buf = await resp.arrayBuffer();
        if (!fname) { try { fname = new URL(input, location.href).pathname.split('/').pop(); } catch (_) {} }
      } else if (input instanceof Blob) {
        buf = await input.arrayBuffer();
        if (!fname && input.name) fname = input.name;
      } else if (input instanceof ArrayBuffer) {
        buf = input;
      } else if (input && input.buffer instanceof ArrayBuffer) {
        buf = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
      } else {
        throw new Error('load: expected URL string, Blob/File, ArrayBuffer or Uint8Array');
      }
      return this._send('load', { bytes: buf, name: fname || 'document.pdf' }, [buf]);
    }

    // Live-update theme / layout / features WITHOUT reloading the iframe. Pass
    // the same config shape as the `config` attribute (theme/features/layout/
    // branding). The visual builder calls this on every control change.
    applyConfig(cfg) { this._cfg = Object.assign({}, this._cfg, cfg); return this._send('applyConfig', { config: cfg || {} }); }
    // ── Headless PDF operations (KeyPDF's API, direct) ──────────────────
    // Each runs on the current document, updates the live preview where it
    // makes sense, and resolves with { pageCount?/text?/... , bytes? }.
    _op(name, args, transfer) { return this._send('op', { name: name, args: args || {} }, transfer); }
    // Delete pages. spec: "1-3,5,8-" or [1,2,5].
    removePages(spec) { return this._op('removePages', { pages: spec }); }
    // Keep ONLY these pages (extract a range). spec like removePages.
    extractPages(spec) { return this._op('extractPages', { pages: spec }); }
    // Reorder to the given 1-based page order, e.g. [3,1,2].
    reorderPages(order) { return this._op('reorderPages', { order: order }); }
    // Merge another PDF (File/Blob/ArrayBuffer/Uint8Array). before=true prepends.
    async merge(input, opts) {
      var buf;
      if (input instanceof Blob) buf = await input.arrayBuffer();
      else if (input instanceof ArrayBuffer) buf = input;
      else if (input && input.buffer instanceof ArrayBuffer) buf = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
      else throw new Error('merge: expected File/Blob/ArrayBuffer/Uint8Array');
      return this._op('merge', { bytes: buf, before: !!(opts && opts.before) }, [buf]);
    }
    // Encrypt → returns a Blob (viewer stays on the working copy).
    encrypt(userPassword, ownerPassword) {
      return this._op('encrypt', { userPassword: userPassword || '', ownerPassword: ownerPassword || '' })
        .then(function (r) { return new Blob([r.bytes || new ArrayBuffer(0)], { type: 'application/pdf' }); });
    }
    // Decrypt the current document with a password (updates the preview).
    decrypt(password) { return this._op('decrypt', { password: password || '' }); }
    setTool(name) { return this._send('setTool', { tool: name }); }
    goToPage(n) { return this._send('goToPage', { page: Number(n) || 1 }); }
    getPageCount() { return this._send('getPageCount').then(function (r) { return r.count || 0; }); }
    undo() { return this._send('undo').then(function (r) { return r.state; }); }
    redo() { return this._send('redo').then(function (r) { return r.state; }); }
    // Extract the document's text (paragraph-aware). Returns a string.
    exportText(opts) { return this._send('exportText', { opts: opts || {} }).then(function (r) { return r.text || ''; }); }
    // Render a page to an image. Returns { dataUrl, width, height } — handy for
    // custom thumbnail rails or previews. scale 1 ≈ 72dpi, 2 ≈ 144dpi.
    renderPage(page, opts) {
      opts = opts || {};
      return this._send('renderPage', { page: Number(page) || 1, scale: opts.scale || 1, mime: opts.mime, quality: opts.quality });
    }
    // Latest cached editor state (updated live via keypdf-state events):
    // { ready, hasDoc, page, pageCount, editMode, tool, dirty, canUndo, canRedo }
    get state() { return this._state || {}; }
    // Force a fresh snapshot from the editor (normally you just read .state).
    getState() { return this._send('getState').then(function (r) { return r.state; }); }
    getCurrentPage() { return (this._state && this._state.page) || 1; }

    disconnectedCallback() {
      if (this._onMsg) window.removeEventListener('message', this._onMsg);
    }
  } : null;

  if (KeyPDFEditor && typeof customElements !== 'undefined' && !customElements.get('keypdf-editor')) {
    customElements.define('keypdf-editor', KeyPDFEditor);
  }
})();
