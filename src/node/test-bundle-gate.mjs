#!/usr/bin/env node
// Local test for the edge gate (embed/edge/bundle-gate.js): runs the worker's
// handleRequest in Node with a stubbed origin + stubbed Firestore, then checks
// the signed output with the same verifier a third party would use.
//
//   node src/node/test-bundle-gate.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { handleRequest } from '../../embed/edge/bundle-gate.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const require = createRequire(import.meta.url);
const fflate = require(join(ROOT, 'fflate.js'));

let failures = 0;
function check(name, cond) {
  console.log((cond ? '  ok  ' : '  FAIL') + ' ' + name);
  if (!cond) failures++;
}

// ── fixtures ────────────────────────────────────────────────────────────────

const innerCode = 'globalThis.__WM_TEST = 40+2;';
const canonicalB64 = Buffer.from(
  fflate.zlibSync(new Uint8Array(Buffer.from(innerCode)), { level: 9 }),
).toString('base64');
const packedBundle =
  '(function(){var f=(typeof window!=="undefined"&&window.fflate)||(typeof self!=="undefined"&&self.fflate);' +
  'if(!f||!f.unzlibSync){throw new Error("fflate required before this bundle");}' +
  'var d="' + canonicalB64 + '";var b=atob(d),u=new Uint8Array(b.length);' +
  'for(var i=0;i<b.length;i++)u[i]=b.charCodeAt(i);' +
  'var s=new TextDecoder().decode(f.unzlibSync(u));(0,eval)(s);})();';
const finalHtml = '<!doctype html><body><script src="./keypdf.bundle.js?v=b2"></script></body>';

// WM_PRIVATE_KEY secret = base64 of the PKCS8 DER (what wrangler secret holds)
const pem = readFileSync(join(ROOT, 'src/build/keypdf-signing.key'), 'utf8');
const pkcs8B64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
const env = { WM_PRIVATE_KEY: pkcs8B64 };

const KEYS = {
  kp_pub_valid_domain_locked00: { fields: { active: { booleanValue: true }, domains: { arrayValue: { values: [{ stringValue: 'acme.com' }] } } } },
  kp_pub_valid_unrestricted000: { fields: { active: { booleanValue: true }, domains: { arrayValue: { values: [] } } } },
  kp_pub_deactivated0000000000: { fields: { active: { booleanValue: false } } },
};

let firestoreDown = false;
const fetchImpl = async (url) => {
  if (firestoreDown) throw new Error('network down');
  const key = decodeURIComponent(/keyMeta\/([^?]+)/.exec(url)[1]);
  if (!KEYS[key]) return new Response('{}', { status: 404 });
  return new Response(JSON.stringify(KEYS[key]), { status: 200 });
};
const fetchOrigin = async (req) => {
  const path = new URL(req.url).pathname;
  if (path === '/final.html') return new Response(finalHtml, { headers: { 'Content-Type': 'text/html' } });
  if (path === '/keypdf.bundle.js') return new Response(packedBundle);
  return new Response('not found', { status: 404 });
};
const deps = { fetchOrigin, fetchImpl, cache: null, waitUntil: null, subtle: webcrypto.subtle };

const go = (url, referer) => handleRequest(
  new Request(url, { headers: referer ? { Referer: referer } : {} }), env, deps,
);

// ── final.html gate ─────────────────────────────────────────────────────────

console.log('final.html gate:');
let r = await go('https://keypdf.net/final.html?apikey=kp_pub_valid_domain_locked00', 'https://app.acme.com/files');
let body = await r.text();
check('valid key + allowed domain -> 200 with gated bundle URL',
  r.status === 200 && body.includes('/gated/keypdf.bundle.js?key=kp_pub_valid_domain_locked00&v=b2'));

r = await go('https://keypdf.net/final.html?apikey=kp_pub_valid_domain_locked00', 'https://evil.example.com/');
check('valid key + wrong domain -> 403 KeyPDFDomainNotAllowedError',
  r.status === 403 && r.headers.get('X-KeyPDF-Error') === 'KeyPDFDomainNotAllowedError');

r = await go('https://keypdf.net/final.html?apikey=kp_pub_unknown0000000000000000', 'https://app.acme.com/');
check('unknown key -> 403 KeyPDFInvalidKeyError',
  r.status === 403 && r.headers.get('X-KeyPDF-Error') === 'KeyPDFInvalidKeyError');

r = await go('https://keypdf.net/final.html?apikey=kp_pub_deactivated0000000000', 'https://app.acme.com/');
check('deactivated key -> 403 KeyPDFInactiveKeyError',
  r.status === 403 && r.headers.get('X-KeyPDF-Error') === 'KeyPDFInactiveKeyError');

r = await go('https://keypdf.net/final.html?apikey=kp_pub_valid_domain_locked00', 'http://localhost:8000/dev.html');
check('localhost referer bypasses domain check', r.status === 200);

firestoreDown = true;
r = await go('https://keypdf.net/final.html?apikey=kp_pub_valid_domain_locked00', 'https://anything.example/');
check('Firestore outage -> fail-open 200', r.status === 200);
firestoreDown = false;

r = await go('https://keypdf.net/final.html', 'https://app.acme.com/');
check('no key -> passthrough untouched', r.status === 200 && (await r.text()) === finalHtml);

// ── gated signed bundle ─────────────────────────────────────────────────────

console.log('gated bundle:');
r = await go('https://keypdf.net/gated/keypdf.bundle.js?key=kp_pub_valid_unrestricted000');
const signed = await r.text();
check('valid key -> 200 signed loader with banner + var W', r.status === 200 && signed.includes('keyId=kp_pub_valid_unrestricted000') && /var W="/.test(signed));

writeFileSync('/tmp/edge-signed.js', signed);
const verdict = execFileSync('node', [join(ROOT, 'src/node/verify-leak.mjs'), '/tmp/edge-signed.js'], { encoding: 'utf8' });
check('verify-leak.mjs attributes the edge-signed copy', verdict.includes('VALID') && verdict.includes('kp_pub_valid_unrestricted000'));

globalThis.self = { fflate };
(0, eval)(signed);
check('edge-signed bundle executes (__WM_TEST === 42)', globalThis.__WM_TEST === 42);

// bundleHash parity with the offline signer (both hash the canonical deflated blob)
writeFileSync('/tmp/tiny.canonical.js', packedBundle);
const offline = execFileSync('node', [join(ROOT, 'src/build/watermark-sign.mjs'), 'stamp', '/tmp/tiny.canonical.js', '--key', 'kp_pub_x', '--out', '/tmp/tiny.offline.js'], { encoding: 'utf8' });
const offlineHash = /bundleHash: ([0-9a-f]{64})/.exec(offline)[1];
const edgeHash = /"bundleHash":"([0-9a-f]{64})"/.exec(Buffer.from(/payload=([A-Za-z0-9+/=]+)/.exec(signed)[1], 'base64').toString())[1];
check('edge and offline signer agree on bundleHash', offlineHash === edgeHash);

r = await go('https://keypdf.net/gated/keypdf.bundle.js?key=kp_pub_deactivated0000000000');
check('deactivated key -> 403 on gated bundle', r.status === 403);

console.log(failures ? '\n' + failures + ' FAILURE(S)' : '\nall tests passed');
process.exit(failures ? 1 : 0);
