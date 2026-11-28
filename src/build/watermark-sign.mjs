#!/usr/bin/env node
// KeyPDF licensed-copy signer: stamps a packed bundle (the fflate
// self-extracting loader produced by make-bundles.mjs packFile) with a
// per-customer Ed25519 signature that is (a) verifiable by anyone holding the
// public key, (b) load-bearing (removing/altering it breaks unpacking), and
// (c) duplicated as stealth chunks inside the compressed code so it survives
// banner/loader stripping.
//
//   node src/build/watermark-sign.mjs keygen
//   node src/build/watermark-sign.mjs stamp <packed-bundle.js> --key <kp_pub_...> [--out <file>]
//
// Keys live next to this script: keypdf-signing.key (PRIVATE — never ship,
// gitignored) and keypdf-signing.pub (public — publish freely; verifiers use it).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import {
  KEYSTREAM_SRC, keystream, makeStealthChunks, canonicalPayload,
} from './watermark-common.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const PRIV_PATH = join(HERE, 'keypdf-signing.key');
const PUB_PATH = join(HERE, 'keypdf-signing.pub');

const require = createRequire(import.meta.url);
const fflate = require(join(ROOT, 'fflate.js'));

const [, , cmd, ...rest] = process.argv;

if (cmd === 'keygen') {
  if (existsSync(PRIV_PATH)) {
    console.error('Refusing to overwrite existing ' + PRIV_PATH);
    process.exit(1);
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  writeFileSync(PRIV_PATH, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(PUB_PATH, publicKey.export({ type: 'spki', format: 'pem' }));
  console.log('Wrote ' + PRIV_PATH + ' (PRIVATE — keep out of every shipped package)');
  console.log('Wrote ' + PUB_PATH + ' (public — safe to publish for third-party verification)');
  process.exit(0);
}

if (cmd !== 'stamp') {
  console.error('usage: watermark-sign.mjs keygen | stamp <packed-bundle.js> --key <kp_pub_...> [--out <file>]');
  process.exit(1);
}

const inPath = rest.find((a) => !a.startsWith('--'));
const keyId = rest[rest.indexOf('--key') + 1];
const outPath = rest.includes('--out') ? rest[rest.indexOf('--out') + 1] : inPath.replace(/\.js$/, '.signed.js');
if (!inPath || !keyId || keyId.startsWith('--')) {
  console.error('usage: watermark-sign.mjs stamp <packed-bundle.js> --key <kp_pub_...> [--out <file>]');
  process.exit(1);
}

const privateKey = crypto.createPrivateKey(readFileSync(PRIV_PATH));
const loaderText = readFileSync(inPath, 'utf8');
const blobMatch = /var d="([A-Za-z0-9+/=]+)"/.exec(loaderText);
if (!blobMatch) { console.error('Input does not look like a packFile() loader (no var d="…")'); process.exit(1); }

// The signature pins the hash of the CANONICAL DEFLATED BLOB (not the inner
// code) — that's the build's identity, and the edge worker can compute the
// same hash without inflating anything.
const canonicalBlob = Buffer.from(blobMatch[1], 'base64');
const inner = fflate.unzlibSync(new Uint8Array(canonicalBlob));
const bundleHash = crypto.createHash('sha256').update(canonicalBlob).digest('hex');

const payloadJson = canonicalPayload({
  v: 1, keyId, bundleHash, issuedAt: new Date().toISOString(),
});
const payloadBytes = Buffer.from(payloadJson, 'utf8');
const sig = crypto.sign(null, payloadBytes, privateKey); // Ed25519, 64 bytes

// Stealth copies of payload+sig ride INSIDE the compressed blob, dressed as
// obfuscator string-array literals, so they survive loader/banner stripping.
// (Prototype appends at the tail; production would splice at random statement
// boundaries so truncation can't shed them.)
const chunks = makeStealthChunks(Buffer.concat([payloadBytes, sig]));
const mid = Math.ceil(chunks.length / 2);
const rnd = () => '_0x' + crypto.randomBytes(2).toString('hex');
const stealthTail =
  '\n;var ' + rnd() + '=[' + chunks.slice(0, mid).map((h) => '"' + h + '"').join(',') + '];' +
  'var ' + rnd() + '=[' + chunks.slice(mid).map((h) => '"' + h + '"').join(',') + '];';

const stampedInner = Buffer.concat([Buffer.from(inner), Buffer.from(stealthTail, 'utf8')]);
const deflated = fflate.zlibSync(new Uint8Array(stampedInner), { level: 9 });

// XOR the blob with a keystream derived from the signature: the sig becomes a
// hard dependency of unpacking, not a removable label.
const ks = keystream(sig, deflated.length);
const xored = Buffer.from(deflated.map((b, i) => b ^ ks[i]));

const banner =
  '/*! KeyPDF - licensed build. Unauthorized redistribution prohibited.\n' +
  ' * keyId=' + keyId + ' issued=' + JSON.parse(payloadJson).issuedAt + '\n' +
  ' * payload=' + payloadBytes.toString('base64') + '\n' +
  ' * sig=' + sig.toString('base64') + '\n' +
  ' * Verify with keypdf-signing.pub: node src/node/verify-leak.mjs <file> */\n';

const loader =
  banner +
  '(function(){var f=(typeof window!=="undefined"&&window.fflate)||(typeof self!=="undefined"&&self.fflate);' +
  'if(!f||!f.unzlibSync){throw new Error("fflate required before this bundle");}' +
  KEYSTREAM_SRC +
  'var W="' + sig.toString('base64') + '";' +
  'var wb=atob(W),w=new Uint8Array(wb.length),i;for(i=0;i<wb.length;i++)w[i]=wb.charCodeAt(i);' +
  'var d="' + xored.toString('base64') + '";' +
  'var b=atob(d),u=new Uint8Array(b.length);for(i=0;i<b.length;i++)u[i]=b.charCodeAt(i);' +
  'var k=KS(w,u.length);for(i=0;i<u.length;i++)u[i]^=k[i];' +
  'var s=new TextDecoder().decode(f.unzlibSync(u));(0,eval)(s);})();';

writeFileSync(outPath, loader);
console.log('signed ' + inPath.split('/').pop() + ' -> ' + outPath);
console.log('  keyId:      ' + keyId);
console.log('  bundleHash: ' + bundleHash);
console.log('  sig:        ' + sig.toString('base64'));
console.log('  size:       ' + (loaderText.length / 1024 | 0) + 'K -> ' + (loader.length / 1024 | 0) + 'K');
