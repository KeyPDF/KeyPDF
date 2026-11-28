// Build for-host: keypdf.bundle.js (ALL first-party app code incl. ocr-engine),
// keyfont.bundle.js, third-party libs untouched, first-party unbundleables
// (ES-module decoders, wasm glue) minified in place, debug/ excluded,
// comments stripped from HTML (incl. inline scripts/styles).
import { readFileSync, writeFileSync, rmSync, cpSync, existsSync, renameSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildSeoPages, TOOL_PAGES } from './make-seo-pages.mjs';

const THIRD_PARTY = [/(^|\/)fflate\.js$/, /images\/jpeg-js\.js/, /images\/jbig2\.js/, /images\/openjpeg\.js/];
const KEEP_SEPARATE_FIRSTPARTY = [
  /images\/decoder-modules\.js/,   // ES module entry (import graph)
  /wasm\/pdf-wasm\.js/,            // wasm glue locates .wasm next to itself
  /qpdf\//,                        // qpdf wasm glue, same reason
];
const KEYFONT = /keyfont\//;

const html = readFileSync('final.html', 'utf8');
const tagRe = /<script src="\.\/([^"?]+)(\?v=[^"]*)?"><\/script>/g;
let m; const tags = [];
while ((m = tagRe.exec(html))) tags.push({ full: m[0], path: m[1] });

const appFiles = [], keyfontFiles = [];
for (const t of tags) {
  if (THIRD_PARTY.some(re => re.test(t.path))) { t.cls = 'third'; continue; }
  if (KEEP_SEPARATE_FIRSTPARTY.some(re => re.test(t.path))) { t.cls = 'sep'; continue; }
  if (KEYFONT.test(t.path)) { t.cls = 'keyfont'; keyfontFiles.push(t.path); continue; }
  if (/^dist\//.test(t.path)) { t.cls = 'app'; appFiles.push(t.path); continue; }
  t.cls = 'third';
}
console.log('app:', appFiles.length, 'keyfont:', keyfontFiles.length,
  'first-party separate:', tags.filter(t=>t.cls==='sep').length,
  'third-party:', tags.filter(t=>t.cls==='third').length);

const concat = files => files.map(p => `;\n` + readFileSync(p, 'utf8')).join('\n;\n');
writeFileSync('/tmp/keypdf.bundle.js', concat(appFiles));
writeFileSync('/tmp/keyfont.bundle.js', concat(keyfontFiles));
const DROP_LOGS = `--compress passes=1,pure_funcs=['console.log','console.info','console.debug']`;
execSync(`npx terser /tmp/keypdf.bundle.js ${DROP_LOGS} --mangle -o /tmp/keypdf.bundle.min.js`);
execSync(`npx terser /tmp/keyfont.bundle.js ${DROP_LOGS} --mangle -o /tmp/keyfont.bundle.min.js`);

// html rewrite
let out = html;
const bundled = tags.filter(t => t.cls === 'app' || t.cls === 'keyfont');
const last = bundled[bundled.length - 1];
for (const t of bundled) {
  out = out.replace(t.full, t === last
    ? '<script src="./keyfont.bundle.js?v=b2"></script>\n    <script src="./keypdf.bundle.js?v=b2"></script>'
    : '');
}
// mark as hosted build (resolver skips the local-font probe -> zero 404s)
out = out.replace('<head>', '<head>\n<script>window.__KEYPDF_HOSTED=true;</script>');
// strip HTML comments
out = out.replace(/<!--[\s\S]*?-->/g, '');
// minify inline <style> blocks: strip comments + collapse whitespace, drop
// spaces around CSS punctuation, and trim the last semicolon in each rule.
// IMPORTANT: only match a <style> at the start of a line (real style elements
// live at column 0 here), and never one whose captured span contains a <script>
// or a nested <style>. A bare "<style>" mentioned inside a JS comment/string
// would otherwise make this regex swallow the JS up to the next real </style>,
// and the CSS comment-strip below then eats any "/*" inside JS string literals
// (e.g. 'image/*'), silently corrupting the bundled editor.
out = out.replace(/(^|\n)<style>([\s\S]*?)<\/style>/g, (mm, pre, css) => {
  if (/<script|<style/i.test(css)) return mm;   // regex over-matched non-CSS → leave untouched
  const min = css
    .replace(/\/\*[\s\S]*?\*\//g, '')       // comments
    .replace(/\s+/g, ' ')                    // collapse whitespace/newlines
    .replace(/\s*([{};])\s*/g, '$1')         // trim around block/rule punctuation
    .replace(/;}/g, '}')                     // drop trailing semicolons
    .trim();
  return pre + '<style>' + min + '</style>';
});
// minify inline scripts
out = out.replace(/<script>([\s\S]*?)<\/script>/g, (mm, js) => {
  if (!js.trim()) return mm;
  writeFileSync('/tmp/inline.js', js);
  try { execSync('npx terser /tmp/inline.js --compress passes=1 --mangle -o /tmp/inline.min.js'); }
  catch { return mm; }
  return '<script>' + readFileSync('/tmp/inline.min.js', 'utf8') + '</script>';
});
writeFileSync('/tmp/index.bundled.html', out);

// assemble for-host
// for-host/keyfont is a SEPARATE project (own .git — the converter mini-site)
// maintained in place; carry it across the wipe and back into the new output.
const keyfontSiteStash = '.keyfont-site-stash';
// Carry keyfont across the wipe. NEVER destroy the only copy: only refresh the
// stash from a live for-host/keyfont. If a previous build was interrupted after
// stashing but before restoring, for-host/keyfont is absent and the stash holds
// the only copy — leave it untouched so it gets restored below.
if (existsSync('for-host/keyfont')) {
  rmSync(keyfontSiteStash, { recursive: true, force: true });
  renameSync('for-host/keyfont', keyfontSiteStash);
}
rmSync('for-host', { recursive: true, force: true });
cpSync('dist', 'for-host/dist', { recursive: true });
for (const f of ['fflate.js','fonts-catalog.json','font-previews.json','font-previews.webp','LICENSE.txt','terms-of-service.html','privacy.html','basefonts.zip','drime-demo.html','favicon.ico','logo.png','apple-touch-icon.png','icon-192.png','manifest.webmanifest'])
  cpSync(f, 'for-host/' + f);
cpSync('assets', 'for-host/assets', { recursive: true });
// edge/ is SERVER code (Cloudflare Workers: bundle gate + Stripe webhook) —
// deployed via wrangler, never shipped to the public static host.
cpSync('embed', 'for-host/embed', { recursive: true, filter: (src) => !/embed[\\/]edge([\\/]|$)/.test(src) });
cpSync('drime-demo.html', 'for-host/drime-demo.html');
// Build stamp: lets anyone (and any phone) verify WHICH build is running —
// visible in devtools console and as <html data-kp-build>. Diagnosing "no
// toolbar on my device" repeatedly came down to a stale service-worker shell.
const buildStamp = new Date().toISOString().replace(/[:.]/g, '-');
out = out.replace('<html lang="en">', `<html lang="en" data-kp-build="${buildStamp}">`);
// hosted-only: link the per-tool SEO pages from the landing footer (internal
// links for crawl discovery; the pages only exist in the for-host output)
out = out.replace('<div class="sp-footer">',
  `<div class="sp-footer" style="flex-wrap:wrap">` +
  `<span style="flex-basis:100%;margin-bottom:6px">PDF tools: ` +
  TOOL_PAGES.map(t => `<a href="${t.slug}">${t.name}</a>`).join(' · ') +
  `</span>`);
out = out.replace('</head>', `<script>console.log('[KeyPDF] build ${buildStamp}');</script></head>`);
writeFileSync('for-host/index.html', out);
// Same shell under /final.html too: the keystock staging deploy serves that
// path directly, so a bundle without it leaves a stale final.html live.
writeFileSync('for-host/final.html', out);

// Cloudflare Pages (and several compatible static hosts) reads `_headers` from
// the deployed root. Hash every legitimate inline script in the FINAL HTML so
// CSP can reject injected inline code without requiring `unsafe-inline`.
// `unsafe-eval` remains narrowly necessary for Acrobat-compatible JavaScript
// embedded in PDF forms; WebAssembly gets its own explicit permission.
const inlineScriptHashes = [...out.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1])
  .filter((source) => source.trim())
  .map((source) => `'sha256-${createHash('sha256').update(source, 'utf8').digest('base64')}'`);
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' https://cloud.umami.is ${inlineScriptHashes.join(' ')}`,
  "script-src-attr 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob: https://font-api.keypdf.net",
  // firestore: the embed loader's license check + save metering (they run in
  // the page that hosts <keypdf-editor>, so keypdf.net's own demo/builder
  // pages need it in THEIR connect-src; integrators need it in theirs).
  "connect-src 'self' blob: https://font-api.keypdf.net https://cloud.umami.is https://gateway.umami.is https://firestore.googleapis.com",
  "worker-src 'self' blob:",
  "frame-src 'self' blob:",
  "media-src 'self' data: blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  // The editor is an embeddable product (<keypdf-editor>), so any HTTPS site
  // must be able to iframe it. Cloudflare _headers sends per-path CSP as an
  // ADDITIONAL header (browsers enforce the intersection), so a per-path
  // override can't loosen a global 'none' — it has to be permissive globally.
  // Marketing pages carry no sensitive actions, so the clickjacking exposure
  // is negligible; per-key domain scoping is enforced by the metering layer.
  // http://localhost / 127.0.0.1 parents are allowed so integrators can iframe
  // the CDN editor from a plain-http dev server (a real Nextcloud-integration
  // attempt died on exactly this — the parent was http://localhost:2003).
  "frame-ancestors 'self' https: http://localhost:* http://127.0.0.1:*",
  'upgrade-insecure-requests'
].join('; ');
writeFileSync('for-host/_headers', `/*
  Content-Security-Policy: ${contentSecurityPolicy}
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Content-Type-Options: nosniff
  X-XSS-Protection: 1; mode=block
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), browsing-topics=()
  Cross-Origin-Opener-Policy: same-origin-allow-popups
  Cross-Origin-Resource-Policy: cross-origin
  ! Server

/
  Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate
  Pragma: no-cache
  Expires: 0

/index.html
  Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate
  Pragma: no-cache
  Expires: 0

/final.html
  Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate
  Pragma: no-cache
  Expires: 0

/embed/*
  Access-Control-Allow-Origin: *
`);
cpSync('/tmp/keypdf.bundle.min.js', 'for-host/keypdf.bundle.js');
cpSync('/tmp/keyfont.bundle.min.js', 'for-host/keyfont.bundle.js');
// prune bundled sources + ALL debug code from the host copy
for (const p of [...appFiles, ...keyfontFiles]) rmSync('for-host/' + p, { force: true });
rmSync('for-host/dist/editor/debug', { recursive: true, force: true });
// minify remaining FIRST-PARTY js in for-host/dist (vendor + third-party untouched)
const list = execSync('find for-host/dist -name "*.js" ! -path "*vendor*"').toString().trim().split('\n').filter(Boolean);
let minified = 0;
for (const f of list) {
  if (THIRD_PARTY.some(re => re.test(f))) continue;
  const isModule = /decoder-modules|images\/ccitt\.js/.test(f) ? '--module' : '';
  try { execSync(`npx terser "${f}" ${isModule} ${DROP_LOGS} --mangle -o "${f}.m" && mv "${f}.m" "${f}"`); minified++; }
  catch (e) { console.log('skip (kept readable):', f); try { rmSync(f + '.m', {force:true}); } catch {} }
}
// minify the host-facing embed SDK (keypdf-embed.js, keypdf-widgets.js) — it's
// shipped mangled like the rest of the app, not readable.
// The *.html demos in embed/ stay as-is (they're docs/examples).
const embedJs = execSync('find for-host/embed -name "*.js"').toString().trim().split('\n').filter(Boolean);
for (const f of embedJs) {
  try { execSync(`npx terser "${f}" ${DROP_LOGS} --mangle --compress passes=2 -o "${f}.m" && mv "${f}.m" "${f}"`); minified++; }
  catch (e) { console.log('skip embed (kept readable):', f); try { rmSync(f + '.m', {force:true}); } catch {} }
}
// ── SDK productization ──
// 1. Versioned CDN path: /embed/v1/* lets breaking changes ship later as /v2/
//    while the unversioned /embed/* stays the moving alias.
mkdirSync('for-host/embed/v1', { recursive: true });
for (const f of ['keypdf-embed.js', 'keypdf-widgets.js'])
  cpSync('for-host/embed/' + f, 'for-host/embed/v1/' + f);
// 2. npm package dist (@keypdf/sdk): ship the SAME minified loader/widgets as
//    module files, plus the programmatic entry (KeyPDF.load), the React
//    wrapper, and TypeScript definitions. `npm publish` from sdk/ when ready.
if (existsSync('sdk/src')) {
  mkdirSync('sdk/dist', { recursive: true });
  cpSync('for-host/embed/keypdf-embed.js', 'sdk/dist/keypdf-embed.js');
  cpSync('for-host/embed/keypdf-widgets.js', 'sdk/dist/widgets.js');
  cpSync('sdk/src/index.d.ts', 'sdk/dist/index.d.ts');
  for (const f of ['index.js', 'react.js']) {
    try { execSync(`npx terser sdk/src/${f} --module --mangle --compress passes=2 --comments false -o sdk/dist/${f}`); }
    catch (e) { cpSync('sdk/src/' + f, 'sdk/dist/' + f); console.log('sdk: shipped readable', f); }
  }
  console.log('sdk: dist built (@keypdf/sdk) + /embed/v1/');
}
// prune files/dirs the hosted shell never references (pdf-analyzer-worker.js
// is loaded as a Worker URL and MUST stay)
for (const f of ['dist/editor/core/main-render-ext.js','dist/editor/core/main-utils.js',
                 'dist/editor/images/jpeg-decoder.js','dist/editor/images/decode-worker.js',
                 'dist/editor/ui/side-tabs.js'])
  rmSync('for-host/' + f, { force: true });
for (const d of ['dist/pdftodocx','dist/keyfont','dist/basettffonts'])
  rmSync('for-host/' + d, { recursive: true, force: true });
// sweep empty dirs
execSync('find for-host -type d -empty -delete');
// restore the keyfont mini-site AFTER the empty-dir sweep (it must not touch
// .git internals) and before the zip so the bundle always ships it
if (existsSync(keyfontSiteStash)) renameSync(keyfontSiteStash, 'for-host/keyfont');
// Guarantee the converter mini-site always ships. If nothing was carried over
// (fresh checkout, or a lost stash), reconstruct it from the canonical in-repo
// copy — excluding its .git — so the bundle can never silently drop it.
if (!existsSync('for-host/keyfont/index.html')) {
  const canonical = ['enterprise-test/keyfont', 'src/keyfont']
    .find(d => existsSync(d + '/index.html'));
  if (canonical) {
    cpSync(canonical, 'for-host/keyfont', {
      recursive: true,
      filter: (s) => !s.split(/[\\/]/).includes('.git'),
    });
    console.log(`keyfont: reconstructed from ${canonical} (no prior for-host/keyfont to carry over)`);
  } else {
    console.warn('WARNING: for-host/keyfont missing and no canonical source (enterprise-test/keyfont, src/keyfont) found');
  }
}

// ── PWA service worker: precache the boot-critical app shell (html + all app
// JS/WASM + catalogs + icons) so the installed app launches with no network.
// Media (fonts, previews, demo pdf, assets) is runtime-cached on first use.
// The precache list is generated from the FINAL for-host contents.
const swCode = ['./', './index.html', './final.html', 'manifest.webmanifest', 'icon-192.png',
  'logo.png', 'favicon.ico', 'apple-touch-icon.png', 'keypdf.bundle.js',
  'keyfont.bundle.js', 'fflate.js', 'fonts-catalog.json', 'font-previews.json'];
const distBoot = execSync('cd for-host && find dist \\( -name "*.js" -o -name "*.wasm" \\) ! -path "*vendor*basettf*"')
  .toString().trim().split('\n').filter(Boolean);
const precache = [...new Set([...swCode, ...distBoot])].filter(p => existsSync('for-host/' + p.replace(/^\.\//, '')) || p === './');
const swTemplate = readFileSync('service-worker.js', 'utf8');
const swOut = swTemplate
  .replace('__CACHE_VERSION__', 'v' + Date.now())
  .replace('/* __PRECACHE_LIST__ */', ',\n  ' + precache.filter(p => p !== './' && p !== './index.html').map(p => JSON.stringify(p)).join(',\n  '));
writeFileSync('for-host/service-worker.js', swOut);
console.log('service worker: precached', precache.length, 'shell files');

// Deploy notes live OUTSIDE the served bundle (repo root), not in for-host.
writeFileSync('for-host-DEPLOY.txt', `KeyPDF beta - hosting package
=============================

Upload the CONTENTS of this folder (or extract for-host.zip) to the web root.
Everything is static; no server-side code. Serve index.html.

Security headers
----------------
- Keep the generated _headers file at the web root. Cloudflare Pages reads it
  automatically and applies CSP, HSTS, clickjacking, MIME-sniffing, privacy,
  permissions, cross-origin isolation, and HTML no-store policies.
- If deploying to a different static host, translate _headers into that host's
  response-header configuration. HTML should remain no-store; versioned static
  assets may be cached normally.

Fonts
-----
- 51 base fonts ship in basefonts.zip and are unpacked in the browser at page
  launch. No setup needed.
- The ~1900 catalog fonts are fetched from the R2 bucket behind
  https://font-api.keypdf.net/<family>/<file>. The bucket MUST send CORS
  headers or browsers refuse the fonts. In Cloudflare: R2 -> bucket ->
  Settings -> CORS policy:

  [
    {
      "AllowedOrigins": ["https://keypdf.net"],
      "AllowedMethods": ["GET", "HEAD"],
      "AllowedHeaders": ["*"],
      "MaxAgeSeconds": 86400
    }
  ]

  Add "https://www.keypdf.net" / "http://localhost:2003" to AllowedOrigins if
  the site is served from those origins too (matching is exact, no slash).

Rebuild
-------
npm run build:host   (from the repo root; regenerates for-host/ + for-host.zip)
`);
// per-tool SEO landing pages (edit-pdf, redact-pdf, ...) — generated from
// src/build/make-seo-pages.mjs into the host root, served as clean /<slug> URLs
const seoSlugs = buildSeoPages('for-host', buildStamp);
// sitemap + robots for search engines (regenerated each build with today's date)
const today = new Date().toISOString().slice(0, 10);
writeFileSync('for-host/sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://keypdf.net/</loc>
    <lastmod>${today}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
${seoSlugs.map(s => `  <url>
    <loc>https://keypdf.net/${s}</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
  </url>`).join('\n')}
  <url>
    <loc>https://keypdf.net/terms-of-service.html</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.3</priority>
  </url>
  <url>
    <loc>https://keypdf.net/privacy.html</loc>
    <lastmod>${today}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.3</priority>
  </url>
</urlset>
`);
// No Disallow lines: Googlebot RENDERS the page, so blocking /dist/ scripts
// made it see a broken app (Search Console: "8/15 resources couldn't be
// loaded"). Raw .js files don't get indexed as results anyway.
writeFileSync('for-host/robots.txt', `User-agent: *
Allow: /

Sitemap: https://keypdf.net/sitemap.xml
`);
console.log('assembled: bundles + minified', minified, 'separate first-party files; debug/ removed');
execSync('rm -f for-host.zip && cd for-host && zip -rq ../for-host.zip . -x "keyfont/.git/*" "keyfont/.git"');
console.log('for-host/ + for-host.zip ready');

// ── Separate enterprise console package (dashboard / docs / builder). Ships as
// its OWN deploy (enterprise.keypdf.net or a second Pages project) with a
// Firebase-friendly CSP — kept OUT of for-host so the editor's strict, hashed
// CSP stays under Cloudflare's 2000-char/_headers-line limit.
if (existsSync('enterprise')) {
  rmSync('for-enterprise', { recursive: true, force: true });
  cpSync('enterprise', 'for-enterprise', { recursive: true, filter: (src) => !/\.(rules|md)$/i.test(src) });
  const entHashes = [...new Set(['dashboard.html', 'docs.html', 'builder.html', 'index.html', 'pricing.html',
    'keypdf-vs-apryse.html', 'keypdf-vs-nutrient.html', 'pdf-sdk-alternatives.html']
    .filter((f) => existsSync('for-enterprise/' + f))
    .flatMap((f) => [...readFileSync('for-enterprise/' + f, 'utf8').matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
      .map((m) => m[1]).filter((s) => s.trim())
      .map((s) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`)))];
  const entCsp = [
    "default-src 'self'",
    `script-src 'self' https://www.gstatic.com https://apis.google.com https://cloud.umami.is ${entHashes.join(' ')}`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.googleusercontent.com",
    "font-src 'self' data:",
    "connect-src 'self' https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firebaseinstallations.googleapis.com https://cloud.umami.is https://gateway.umami.is",
    "frame-src 'self' https://keypdf-enterprise.firebaseapp.com https://accounts.google.com https://apis.google.com",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' https://accounts.google.com",
    "frame-ancestors 'self'",
    'upgrade-insecure-requests'
  ].join('; ');
  writeFileSync('for-enterprise/_headers', `/*
  Content-Security-Policy: ${entCsp}
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Cross-Origin-Opener-Policy: same-origin-allow-popups
  Cache-Control: no-store
  ! Server
`);
  execSync('rm -f for-enterprise.zip && cd for-enterprise && zip -rq ../for-enterprise.zip .');
  console.log('for-enterprise/ + for-enterprise.zip ready (deploy separately, e.g. enterprise.keypdf.net)');
}
