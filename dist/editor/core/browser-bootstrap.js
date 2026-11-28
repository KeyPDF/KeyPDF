// ── Hosted-asset resolver ─────────────────────────────────────────────────
// Local-first with hosted fallbacks, so the SAME build runs from the dev tree
// and from the static host:
//  * ./basettffonts/*  -> if the local file is missing (hosted build), serve it
//    from basefonts.zip (fetched once, unzipped in-memory with fflate).
//  * ./fonts-main/<lic>/<family>/<file> -> if missing locally, fetch from the
//    R2 font API (https://font-api.keypdf.net/<family>/<file>).
(function () {
  if (typeof window === 'undefined' || !window.fetch || window.__keypdfAssetResolver) return;
  window.__keypdfAssetResolver = true;
  var origFetch = window.fetch.bind(window);
  var FONT_API = 'https://font-api.keypdf.net/';
  var zipPromise = null;
  function ensureZip() {
    if (zipPromise) return zipPromise;
    zipPromise = (async function () {
      for (var i = 0; i < 200 && !(window.fflate && window.fflate.unzipSync); i++) {
        await new Promise(function (r) { setTimeout(r, 50); });
      }
      if (!(window.fflate && window.fflate.unzipSync)) throw new Error('fflate unavailable');
      var resp = await origFetch('./basefonts.zip');
      if (!resp.ok) throw new Error('basefonts.zip missing');
      var buf = new Uint8Array(await resp.arrayBuffer());
      return window.fflate.unzipSync(buf);
    })();
    return zipPromise;
  }
  function fromZip(rel) {
    return ensureZip().then(function (files) {
      var data = files[rel] || files['basettffonts/' + rel];
      if (!data) throw new Error('not in basefonts.zip: ' + rel);
      return new Response(data, { status: 200, headers: { 'Content-Type': 'font/ttf' } });
    });
  }
  window.fetch = function (input, init) {
    var url = '';
    try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (_) {}
    var base = url.match(/(?:^|\/)basettffonts\/(.+)$/);
    if (base) {
      // The preload fires ~40 font fetches CONCURRENTLY, so a simple flag set
      // on first miss still paints 40 red 404s in the network tab. Instead the
      // FIRST request doubles as a shared probe; every other request awaits it
      // and, if local fonts are missing (hosted build), goes straight to the
      // zip — exactly ONE local 404 total.
      // Hosted builds set window.__KEYPDF_HOSTED (injected by the bundler)
      // so even the single probe request is skipped — zero font 404s.
      if (window.__KEYPDF_HOSTED === true) return fromZip(base[1]);
      if (!window.__keypdfBaseFontProbe) {
        var probeReq = origFetch(input, init).then(
          function (r) { window.__keypdfBaseFontsLocal = r.ok; return r; },
          function () { window.__keypdfBaseFontsLocal = false; return null; }
        );
        window.__keypdfBaseFontProbe = probeReq.then(function () {});
        return probeReq.then(function (r) { return (r && r.ok) ? r : fromZip(base[1]); });
      }
      return window.__keypdfBaseFontProbe.then(function () {
        if (!window.__keypdfBaseFontsLocal) return fromZip(base[1]);
        return origFetch(input, init).then(
          function (r) { return r.ok ? r : fromZip(base[1]); },
          function () { return fromZip(base[1]); }
        );
      });
    }
    var cat = url.match(/(?:^|\/)fonts-main\/[^\/]+\/(.+)$/);
    if (cat) {
      var r2 = FONT_API + cat[1].split('/').map(encodeURIComponent).join('/');
      // Hosted builds have no local fonts-main at all — go straight to R2.
      if (window.__KEYPDF_HOSTED === true) return origFetch(r2, init);
      return origFetch(input, init).then(
        function (r) { return r.ok ? r : origFetch(r2, init); },
        function () { return origFetch(r2, init); }
      );
    }
    return origFetch(input, init);
  };
})();

  // Main PDF Viewer - Console logs enabled

  // Disable the legacy text heuristic table detector. Table-cell highlighting
  // now uses the graphics-only ruled-table recognizer.
  window.__PDF_DISABLE_TABLE_DETECTION = true;

  window.__PDF_PRELOAD_BASE_FONTS__ = async function preloadPdfBaseFonts() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || typeof FontFace !== 'function' || !document.fonts) {
      return false;
    }
    const specs = [
      { family: 'Arimo', path: './basettffonts/sans/Arimo-Regular.ttf', weight: '400', style: 'normal' },
      { family: 'Arimo', path: './basettffonts/sans/Arimo-Bold.ttf', weight: '700', style: 'normal' },
      { family: 'Arimo', path: './basettffonts/sans/Arimo-Italic.ttf', weight: '400', style: 'italic' },
      { family: 'Arimo', path: './basettffonts/sans/Arimo-BoldItalic.ttf', weight: '700', style: 'italic' },
      { family: 'Tinos', path: './basettffonts/serif/Tinos-Regular.ttf', weight: '400', style: 'normal' },
      { family: 'Tinos', path: './basettffonts/serif/Tinos-Bold.ttf', weight: '700', style: 'normal' },
      { family: 'Tinos', path: './basettffonts/serif/Tinos-Italic.ttf', weight: '400', style: 'italic' },
      { family: 'Tinos', path: './basettffonts/serif/Tinos-BoldItalic.ttf', weight: '700', style: 'italic' },
      { family: 'NimbusRomNo9L-Regu', path: './basettffonts/serif/NimbusRomNo9L-Reg.otf', weight: '400', style: 'normal' },
      { family: 'NimbusRomNo9L-Medi', path: './basettffonts/serif/NimbusRomNo9L-Med.otf', weight: '700', style: 'normal' },
      { family: 'NimbusRomNo9L-ReguItal', path: './basettffonts/serif/NimbusRomNo9L-RegIta.otf', weight: '400', style: 'italic' },
      { family: 'NimbusRomNo9L-Regu-Slant_167', path: './basettffonts/serif/NimbusRomNo9L-RegIta.otf', weight: '400', style: 'italic' },
      { family: 'NimbusRomNo9L-MediItal', path: './basettffonts/serif/NimbusRomNo9L-MedIta.otf', weight: '700', style: 'italic' },
      { family: 'CourierPrime', path: './basettffonts/mono/CourierPrime-Regular.ttf', weight: '400', style: 'normal' },
      { family: 'CourierPrime', path: './basettffonts/mono/CourierPrime-Bold.ttf', weight: '700', style: 'normal' },
      { family: 'CourierPrime', path: './basettffonts/mono/CourierPrime-Italic.ttf', weight: '400', style: 'italic' },
      { family: 'CourierPrime', path: './basettffonts/mono/CourierPrime-BoldItalic.ttf', weight: '700', style: 'italic' },
      { family: 'Liberation Sans',  path: './basettffonts/LiberationSans/LiberationSans-Regular.ttf',  weight: '400', style: 'normal' },
      { family: 'Liberation Sans',  path: './basettffonts/LiberationSans/LiberationSans-Bold.ttf',     weight: '700', style: 'normal' },
      { family: 'Liberation Sans',  path: './basettffonts/LiberationSans/LiberationSans-Italic.ttf',   weight: '400', style: 'italic' },
      { family: 'Liberation Sans',  path: './basettffonts/LiberationSans/LiberationSans-BoldItalic.ttf', weight: '700', style: 'italic' },
      { family: 'Liberation Serif', path: './basettffonts/LiberationSans/LiberationSerif-Regular.ttf', weight: '400', style: 'normal' },
      { family: 'Liberation Serif', path: './basettffonts/LiberationSans/LiberationSerif-Bold.ttf',    weight: '700', style: 'normal' },
      { family: 'Liberation Serif', path: './basettffonts/LiberationSans/LiberationSerif-Italic.ttf',  weight: '400', style: 'italic' },
      { family: 'Liberation Serif', path: './basettffonts/LiberationSans/LiberationSerif-BoldItalic.ttf', weight: '700', style: 'italic' },
      { family: 'Liberation Mono',  path: './basettffonts/LiberationSans/LiberationMono-Regular.ttf',  weight: '400', style: 'normal' },
      { family: 'Liberation Mono',  path: './basettffonts/LiberationSans/LiberationMono-Bold.ttf',     weight: '700', style: 'normal' },
      { family: 'Liberation Mono',  path: './basettffonts/LiberationSans/LiberationMono-Italic.ttf',   weight: '400', style: 'italic' },
      { family: 'Liberation Mono',  path: './basettffonts/LiberationSans/LiberationMono-BoldItalic.ttf', weight: '700', style: 'italic' },
      { family: 'LeviSymbol', path: './basettffonts/symbol/LeviSymbol-Regular.ttf', weight: '400', style: 'normal' },
      { family: 'CMR6', path: './basettffonts/tex/CMR6.otf', weight: '400', style: 'normal' },
      { family: 'CMR8', path: './basettffonts/tex/CMR8.otf', weight: '400', style: 'normal' },
      { family: 'CMR9', path: './basettffonts/tex/CMR9.otf', weight: '400', style: 'normal' },
      { family: 'CMSY6', path: './basettffonts/tex/CMSY6.otf', weight: '400', style: 'italic' },
      { family: 'CMSY7', path: './basettffonts/tex/CMSY7.otf', weight: '400', style: 'italic' },
      { family: 'CMSY8', path: './basettffonts/tex/CMSY8.otf', weight: '400', style: 'italic' },
      { family: 'CMSY9', path: './basettffonts/tex/CMSY9.otf', weight: '400', style: 'italic' },
      { family: 'CMMI6', path: './basettffonts/tex/CMMI6.otf', weight: '400', style: 'italic' },
      { family: 'CMMI9', path: './basettffonts/tex/CMMI9.otf', weight: '400', style: 'italic' },
      { family: 'CMTT9', path: './basettffonts/tex/CMTT9.otf', weight: '400', style: 'normal' }
    ];
    const seen = new Set();
    await Promise.all(specs.map(async (spec) => {
      const key = `${spec.family}|${spec.weight}|${spec.style}`;
      if (seen.has(key)) return;
      seen.add(key);
      const resp = await fetch(spec.path);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} for ${spec.path}`);
      }
      const bytes = await resp.arrayBuffer();
      const fontFace = new FontFace(spec.family, bytes, {
        weight: spec.weight,
        style: spec.style
      });
      await fontFace.load();
      document.fonts.add(fontFace);
    }));
    return true;
  };
  window.__PDF_BASE_FONT_LOAD_PROMISE__ = null;

  // Base-font preload: fetch + unzip basefonts.zip (~4MB) once, so base faces
  // are registered before a document needs them. This is a BACKGROUND preload —
  // nothing on the parse/render critical path awaits it (loadPdfFile only
  // attaches a .catch). So we start it only AFTER the window load event and on
  // idle, to keep its 4MB off the critical boot download (the app bundle + wasm
  // that make the editor interactive). On a slow link the old DOMContentLoaded
  // kick made this 4MB compete with the bundle, delaying interactivity by
  // ~minutes over a tunnel. If a PDF is opened before the idle kick fires,
  // __kpEnsureBaseFonts() (called from loadPdfFile) starts it on demand.
  (function kickBaseFontPreload() {
    var start = function () {
      try {
        if (!window.__PDF_BASE_FONT_LOAD_PROMISE__) {
          window.__PDF_BASE_FONT_LOAD_PROMISE__ = window.__PDF_PRELOAD_BASE_FONTS__()
            .catch(function (err) {
              try { console.warn('[fonts] base font preload failed:', err && err.message); } catch (_) {}
              return false;
            });
        }
      } catch (_) {}
      return window.__PDF_BASE_FONT_LOAD_PROMISE__;
    };
    // Expose an on-demand trigger so opening a PDF before idle still preloads.
    window.__kpEnsureBaseFonts = start;
    // Do not automatically expand every bundled face. The native renderer loads
    // the exact standard font a page references, while edit mode can explicitly
    // call __kpEnsureBaseFonts when it needs the complete archive.
  })();

  // Hint the engine to prefer GPU-accelerated contexts before any scripts run.
  window.__PDF_GPU_HINTS = window.__PDF_GPU_HINTS || {
    canvas: { desynchronized: true },
    webgl: { powerPreference: 'high-performance', antialias: true, preserveDrawingBuffer: false }
  };

  // Suppress browser extension errors (runtime.lastError from extensions)
  window.addEventListener('error', function(e) {
    if (e.message && (e.message.includes('runtime.lastError') || e.message.includes('Could not establish connection'))) {
      e.preventDefault();
      e.stopPropagation();
      return true;
    }
  }, true);

  // Additional suppression for Chrome extension console errors
  const originalError = console.error;
  const originalLog = console.log;

  function shouldSuppressConsoleMessage(msg) {
    return msg.includes('runtime.lastError') ||
      msg.includes('Could not establish connection');
  }

  console.error = function(...args) {
    const msg = args.join(' ');
    if (shouldSuppressConsoleMessage(msg)) {
      return; // Suppress
    }
    originalError.apply(console, args);
  };

  // Filter excessive [pdf-debug] logs while keeping important viewer diagnostics
  console.log = function(...args) {
    const msg = args.join(' ');
    // Suppress verbose PDF rendering debug logs
    if (shouldSuppressConsoleMessage(msg) ||
        msg.includes('[pdf-debug]') ||
        msg.includes('[ROTATION]') ||
        msg.includes('[TD-DEBUG]') ||
        msg.includes('[TM-DEBUG]') ||
        msg.includes('[RENDER-DEBUG]') ||
        msg.includes('[DEBUG] Tj') ||
        msg.includes('[DEBUG] Tm')) {
      return; // Suppress
    }
    if (msg.includes('Perf]') ||
        msg.includes('Error') ||
        msg.includes('Warning')) {
      originalLog.apply(console, args);
      return;
    }
    // Default: show the log
    originalLog.apply(console, args);
  };
