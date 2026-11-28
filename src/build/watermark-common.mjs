// Shared pieces of the KeyPDF licensed-copy watermark scheme.
//
// Scheme overview (see also verify-leak.mjs / watermark-sign.mjs):
//   payload  = canonical JSON { v, keyId, bundleHash, issuedAt }
//   sig      = Ed25519(privateKey, payload)                     (64 bytes)
//   blob     = zlib(innerCode + stealth chunks of payload+sig)
//   shipped  = loader( sig-in-clear, base64( XOR(blob, keystream(sig)) ) )
//
// The signature is load-bearing: the loader derives the XOR keystream from the
// signature bytes it carries, so deleting or altering the signature makes the
// zlib blob undecodable and the bundle dead. The stealth chunks live INSIDE
// the compressed blob, so they survive a thief unpacking and re-hosting the
// inner code with the banner/loader stripped.

// Deterministic keystream (xoshiro-style). NOT for confidentiality — the key
// (the signature) ships in the clear next to the blob. Its only job is to make
// the signature bytes a hard dependency of unpacking. The exact same source
// text is inlined into the browser loader, so keep it ES5 and self-contained.
export const KEYSTREAM_SRC =
  'function KS(k,n){var s=[2654435769,608135816,3084996962,1013904242],i,j,t;' +
  'for(i=0;i<k.length;i++){j=i&3;' +
  's[j]=(Math.imul(s[j]^k[i],2654435761)+((s[(j+1)&3]<<7|s[(j+1)&3]>>>25)>>>0))>>>0;}' +
  'var o=new Uint8Array(n),a=s[0],b=s[1],c=s[2],d=s[3];' +
  'for(i=0;i<n;i++){t=(b<<9|b>>>23)>>>0;c=(c^a)>>>0;d=(d^b)>>>0;' +
  'b=(b^c)>>>0;a=(a^d)>>>0;c=(c^t)>>>0;d=(d<<11|d>>>21)>>>0;o[i]=(a^b^c^d)&255;}' +
  'return o;}';

// eslint-disable-next-line no-new-func
export const keystream = new Function('return ' + KEYSTREAM_SRC)();

// Stealth chunk format: [0xA7, 0xC3, index, total, ...data] hex-encoded into
// strings shaped like javascript-obfuscator string-array literals. A fixed
// magic is findable by a determined thief too — the point of these chunks is
// surviving *casual* laundering (banner strip, loader strip, re-host of the
// unpacked code). Production hardening would add a per-build offset DB.
export const CHUNK_MAGIC = [0xa7, 0xc3];
export const CHUNK_DATA_BYTES = 24;

export function makeStealthChunks(blobBytes) {
  const total = Math.ceil(blobBytes.length / CHUNK_DATA_BYTES);
  if (total > 255) throw new Error('watermark blob too large for chunk format');
  const hexStrings = [];
  for (let i = 0; i < total; i++) {
    const data = blobBytes.subarray(i * CHUNK_DATA_BYTES, (i + 1) * CHUNK_DATA_BYTES);
    const chunk = Buffer.concat([Buffer.from([...CHUNK_MAGIC, i, total]), Buffer.from(data)]);
    hexStrings.push(chunk.toString('hex'));
  }
  return hexStrings;
}

// Scan arbitrary JS text for stealth chunks and reassemble candidate blobs.
// Returns an array of Buffers (usually 0 or 1) — one per fully recovered blob.
export function extractStealthBlobs(text) {
  const magicHex = Buffer.from(CHUNK_MAGIC).toString('hex');
  const re = new RegExp('["\'](' + magicHex + '[0-9a-f]{4,})["\']', 'g');
  const groups = new Map(); // total -> Map(index -> data)
  let m;
  while ((m = re.exec(text))) {
    const bytes = Buffer.from(m[1], 'hex');
    const idx = bytes[2], total = bytes[3];
    if (!total || idx >= total) continue;
    if (!groups.has(total)) groups.set(total, new Map());
    groups.get(total).set(idx, bytes.subarray(4));
  }
  const blobs = [];
  for (const [total, parts] of groups) {
    if (parts.size !== total) continue;
    const ordered = [];
    for (let i = 0; i < total; i++) ordered.push(parts.get(i));
    blobs.push(Buffer.concat(ordered));
  }
  return blobs;
}

// Split a recovered blob back into { payloadJsonBytes, sig }.
export function splitBlob(blob) {
  if (blob.length <= 64) return null;
  return { payload: blob.subarray(0, blob.length - 64), sig: blob.subarray(blob.length - 64) };
}

// Canonical payload serialization — key order is fixed so signatures are
// reproducible from the recovered fields.
export function canonicalPayload({ v, keyId, bundleHash, issuedAt }) {
  return JSON.stringify({ v, keyId, bundleHash, issuedAt });
}

// Parse a shipped loader (both the original packFile() shape and the signed
// shape) — returns { sigB64, blobB64 } with sigB64 null for unsigned loaders.
export function parseLoader(text) {
  const blob = /var d="([A-Za-z0-9+/=]+)"/.exec(text);
  if (!blob) return null;
  const sig = /var W="([A-Za-z0-9+/=]+)"/.exec(text);
  return { sigB64: sig ? sig[1] : null, blobB64: blob[1] };
}
