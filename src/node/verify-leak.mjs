#!/usr/bin/env node
// Leak attribution: given a suspected copy of a KeyPDF bundle (the shipped
// loader, or the unpacked inner code someone re-hosted), find and verify the
// embedded Ed25519 watermark and report which customer's copy it was.
//
//   node src/node/verify-leak.mjs <suspect-file.js>
//
// Needs only the PUBLIC key (src/build/keypdf-signing.pub), so third parties
// (courts, DMCA agents, hosts) can run the same check.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import {
  keystream, extractStealthBlobs, splitBlob, parseLoader,
} from '../build/watermark-common.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const require = createRequire(import.meta.url);
const fflate = require(join(ROOT, 'fflate.js'));

const file = process.argv[2];
if (!file) { console.error('usage: verify-leak.mjs <suspect-file.js>'); process.exit(1); }

const publicKey = crypto.createPublicKey(readFileSync(join(ROOT, 'src/build/keypdf-signing.pub')));
const text = readFileSync(file, 'utf8');

function verify(payloadBytes, sig, via) {
  const ok = crypto.verify(null, payloadBytes, publicKey, sig);
  if (!ok) return false;
  const p = JSON.parse(payloadBytes.toString('utf8'));
  console.log('VALID KeyPDF watermark (via ' + via + ')');
  console.log('  keyId:      ' + p.keyId);
  console.log('  issuedAt:   ' + p.issuedAt);
  console.log('  bundleHash: ' + p.bundleHash);
  return true;
}

const candidates = []; // { payload, sig, via }

// 1. Banner: payload=… sig=… lines survive in un-laundered copies.
const bp = /payload=([A-Za-z0-9+/=]+)/.exec(text);
const bs = /\bsig=([A-Za-z0-9+/=]+)/.exec(text);
if (bp && bs) {
  candidates.push({ payload: Buffer.from(bp[1], 'base64'), sig: Buffer.from(bs[1], 'base64'), via: 'banner' });
}

// 2. Stealth chunks in the visible text (present when the thief re-hosted the
//    unpacked inner code).
for (const blob of extractStealthBlobs(text)) {
  const parts = splitBlob(blob);
  if (parts) candidates.push({ payload: Buffer.from(parts.payload), sig: Buffer.from(parts.sig), via: 'stealth chunks' });
}

// 3. If this is a shipped loader, unpack the blob (signed loaders need the
//    embedded sig for the XOR layer) and scan the inner code too.
const loader = parseLoader(text);
if (loader) {
  try {
    let bytes = new Uint8Array(Buffer.from(loader.blobB64, 'base64'));
    if (loader.sigB64) {
      const sig = Buffer.from(loader.sigB64, 'base64');
      const ks = keystream(sig, bytes.length);
      bytes = bytes.map((b, i) => b ^ ks[i]);
    }
    const inner = Buffer.from(fflate.unzlibSync(bytes)).toString('utf8');
    for (const blob of extractStealthBlobs(inner)) {
      const parts = splitBlob(blob);
      if (parts) candidates.push({ payload: Buffer.from(parts.payload), sig: Buffer.from(parts.sig), via: 'stealth chunks (inside packed blob)' });
    }
  } catch {
    console.log('note: file looks like a packed loader but the blob did not unpack (tampered sig?)');
  }
}

let found = false;
const seen = new Set();
for (const c of candidates) {
  const id = c.sig.toString('base64');
  if (seen.has(id)) continue;
  seen.add(id);
  try { if (verify(c.payload, c.sig, c.via)) found = true; } catch { /* malformed candidate */ }
}

if (!found) {
  console.log('No valid KeyPDF watermark found in ' + file);
  process.exit(2);
}
