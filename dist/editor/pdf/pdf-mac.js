/*
 * pdf-mac.js — ISO/TS 32004:2024 PDF MAC integrity engine for KeyPDF.
 *
 * Implements the "Standalone" (unsigned revision) MACLocation of ISO/TS 32004:
 *   - compute-and-embed a PDF MAC token on save (an RFC 5652 AuthenticatedData
 *     CMS token, content type id-ct-authData, encapsulating a DER-encoded
 *     PdfMacIntegrityInfo { version 0, dataDigest }); embedded in the trailer as
 *         /AuthCode << /MACLocation /Standalone /ByteRange [0 L1 S L2] /MAC <hex> >>
 *     with a /KDFSalt (32 bytes) on the Encrypt dict and an ISO_ 32004 developer
 *     extension in the catalog;
 *   - verify-on-open (Annex B): recompute dataDigest over the ByteRange, HKDF the
 *     file-encryption key into a KEK, AES-256 key-unwrap the MAC key, then verify
 *     the CMS mac == HMAC(macKey, DER(authAttrs SET)) and that messageDigest and
 *     dataDigest attributes are correct.
 *
 * Crypto chain (clause 6):
 *   IKM  = file encryption key (AESV3 V5/R6 file key).
 *   KEK  = HKDF(SHA-256, IKM, salt=KDFSalt(32B), info='PDFMAC', L=32).
 *   MACkey = random 256-bit (HMAC-SHA-256 key).
 *   wrappedKey = AES-256-KW(RFC 3394, no pad, OID 2.16.840.1.101.3.4.1.45)(KEK, MACkey).
 *   eContent = DER(PdfMacIntegrityInfo{version 0, dataDigest=SHA256(ByteRange)}).
 *   authAttrs = { contentType=id-ct-pdfMacIntegrityInfo,
 *                 messageDigest=SHA256(eContent),
 *                 CMSAlgorithmProtection(digest SHA-256, mac HMAC-SHA-256) }.
 *   mac = HMAC-SHA-256(MACkey, DER(SET OF authAttrs)).   [RFC 5652 §11.2 / 6211]
 *
 * AttachedToSig (signed-revision) MAC location is intentionally NOT implemented:
 * KeyPDF has no CMS digital-signature engine, so there is no signature to attach a
 * MAC to. Standalone is the common case and is implemented fully.
 *
 * Runs in the browser (WebCrypto crypto.subtle) and in Node (globalThis.crypto).
 * Falls back to a self-contained AES-256 key-wrap over the raw AES-ECB primitive
 * when the environment does not expose AES-KW directly.
 */
(function () {
    'use strict';

    var g = (typeof window !== 'undefined') ? window
          : (typeof globalThis !== 'undefined') ? globalThis : this;

    function cryptoObj() {
        return (typeof crypto !== 'undefined' && crypto) || (g && g.crypto) || null;
    }
    function subtle() { var c = cryptoObj(); return (c && c.subtle) ? c.subtle : null; }
    function isNode() { return (typeof process !== 'undefined' && process.versions && process.versions.node); }

    // =====================================================================
    // Byte helpers
    // =====================================================================
    function u8(x) { return x instanceof Uint8Array ? x : new Uint8Array(x); }
    function ab(v) { return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength); }
    function concat(arrays) {
        var total = 0, i;
        for (i = 0; i < arrays.length; i++) total += arrays[i].length;
        var out = new Uint8Array(total), off = 0;
        for (i = 0; i < arrays.length; i++) { out.set(arrays[i], off); off += arrays[i].length; }
        return out;
    }
    function eq(a, b) { if (!a || !b || a.length !== b.length) return false; var d = 0; for (var i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; }
    function toHex(bytes) { var s = ''; for (var i = 0; i < bytes.length; i++) s += ('0' + bytes[i].toString(16)).slice(-2); return s; }
    function fromHex(hex) {
        hex = String(hex).replace(/[^0-9A-Fa-f]/g, '');
        if (hex.length % 2) hex += '0';
        var out = new Uint8Array(hex.length / 2);
        for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16) & 0xff;
        return out;
    }
    function utf8(s) {
        if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(String(s));
        var a = []; s = unescape(encodeURIComponent(String(s)));
        for (var i = 0; i < s.length; i++) a.push(s.charCodeAt(i) & 0xff);
        return new Uint8Array(a);
    }

    // =====================================================================
    // Minimal DER encoder (definite length only — sufficient for CMS)
    // =====================================================================
    function derLen(n) {
        if (n < 0x80) return new Uint8Array([n]);
        var bytes = [];
        while (n > 0) { bytes.unshift(n & 0xff); n = Math.floor(n / 256); }
        return new Uint8Array([0x80 | bytes.length].concat(bytes));
    }
    function tlv(tag, content) {
        content = u8(content);
        return concat([new Uint8Array([tag]), derLen(content.length), content]);
    }
    function derInt(n) {
        // small non-negative integers only (versions, etc.)
        if (n === 0) return tlv(0x02, new Uint8Array([0]));
        var bytes = [];
        while (n > 0) { bytes.unshift(n & 0xff); n = Math.floor(n / 256); }
        if (bytes[0] & 0x80) bytes.unshift(0);  // keep positive
        return tlv(0x02, new Uint8Array(bytes));
    }
    function derOctet(bytes) { return tlv(0x04, bytes); }
    function derNull() { return new Uint8Array([0x05, 0x00]); }
    function derSeq() { return tlv(0x30, concat(Array.prototype.slice.call(arguments))); }
    function derSet() { return tlv(0x31, concat(Array.prototype.slice.call(arguments))); }
    // context-specific constructed [n]
    function derCtx(n, constructed, content) {
        var tag = (constructed ? 0xa0 : 0x80) | (n & 0x1f);
        return tlv(tag, content);
    }
    // OID from dotted string -> DER (tag 06)
    function derOid(dotted) {
        var parts = dotted.split('.').map(Number);
        var first = parts[0] * 40 + parts[1];
        var body = [first];
        for (var i = 2; i < parts.length; i++) {
            var v = parts[i], stack = [v & 0x7f];
            v = Math.floor(v / 128);
            while (v > 0) { stack.unshift((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
            body = body.concat(stack);
        }
        return tlv(0x06, new Uint8Array(body));
    }
    function algId(oid, params) {
        // params: undefined => absent; null => NULL; else raw DER bytes
        var inner = derOid(oid);
        if (params === null) inner = concat([inner, derNull()]);
        else if (params) inner = concat([inner, u8(params)]);
        return tlv(0x30, inner);
    }

    // =====================================================================
    // Minimal DER parser (returns TLV tree) — for verify-on-open
    // =====================================================================
    function derParse(buf, start, end) {
        if (start === undefined) start = 0;
        if (end === undefined) end = buf.length;
        var nodes = [], p = start;
        while (p < end) {
            var b0 = buf[p];
            var cls = (b0 & 0xc0) >> 6;
            var constructed = (b0 & 0x20) !== 0;
            var tag = b0 & 0x1f;
            var hp = p + 1;
            if (tag === 0x1f) { tag = 0; do { tag = (tag << 7) | (buf[hp] & 0x7f); } while (buf[hp++] & 0x80); }
            var lb = buf[hp++], len;
            if (lb < 0x80) len = lb;
            else { var n = lb & 0x7f; len = 0; for (var i = 0; i < n; i++) len = (len * 256) + buf[hp++]; }
            var vs = hp, ve = hp + len; if (ve > end) ve = end;
            var node = { cls: cls, constructed: constructed, tag: tag, headerStart: p,
                         valueStart: vs, valueEnd: ve, len: ve - vs,
                         bytes: buf.subarray(vs, ve), full: buf.subarray(p, ve) };
            if (constructed) node.children = derParse(buf, vs, ve);
            nodes.push(node);
            p = ve;
        }
        return nodes;
    }
    function oidToString(bytes) {
        if (!bytes || !bytes.length) return '';
        var out = [], first = bytes[0];
        out.push(Math.floor(first / 40)); out.push(first % 40);
        var val = 0;
        for (var i = 1; i < bytes.length; i++) { val = (val * 128) + (bytes[i] & 0x7f); if (!(bytes[i] & 0x80)) { out.push(val); val = 0; } }
        return out.join('.');
    }

    // =====================================================================
    // OIDs (clause 6 + RFC 5652 / 3394 / 8933)
    // =====================================================================
    var OID = {
        ctAuthData:            '1.2.840.113549.1.9.16.1.2',   // id-ct-authData (RFC 5652 §9.1)
        ctPdfMacIntegrityInfo: '1.0.32004.1.0',               // id-ct-pdfMacIntegrityInfo (§6.2)
        kdfPdfMacWrap:         '1.0.32004.1.1',               // pdfMacWrapKdf (§6.4)
        attrPdfMacData:        '1.0.32004.1.2',               // id-attr-pdfMacData (§6.5.2)
        aes256wrap:            '2.16.840.1.101.3.4.1.45',     // AES-256-KW, no pad (RFC 3394)
        sha256:                '2.16.840.1.101.3.4.2.1',      // id-sha256
        hmacSHA256:            '1.2.840.113549.2.9',          // id-hmacWithSHA256 (RFC 4231)
        contentType:           '1.2.840.113549.1.9.3',        // id-contentType
        messageDigest:         '1.2.840.113549.1.9.4',        // id-messageDigest
        cmsAlgProtection:      '1.2.840.113549.1.9.52'        // id-aa-CMSAlgorithmProtection (RFC 6211)
    };

    // =====================================================================
    // Primitive crypto (browser WebCrypto or Node crypto)
    // =====================================================================
    async function sha256(data) {
        var s = subtle();
        if (s) return new Uint8Array(await s.digest('SHA-256', ab(u8(data))));
        var nc = require('crypto');
        return new Uint8Array(nc.createHash('sha256').update(Buffer.from(u8(data))).digest());
    }
    async function hmacSha256(key, data) {
        var s = subtle();
        if (s) {
            var k = await s.importKey('raw', ab(u8(key)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
            return new Uint8Array(await s.sign('HMAC', k, ab(u8(data))));
        }
        var nc = require('crypto');
        return new Uint8Array(nc.createHmac('sha256', Buffer.from(u8(key))).update(Buffer.from(u8(data))).digest());
    }
    // HKDF-SHA-256 per RFC 5869 (extract + expand). L=32 here.
    async function hkdf(ikm, salt, info, L) {
        var s = subtle();
        if (s) {
            var base = await s.importKey('raw', ab(u8(ikm)), 'HKDF', false, ['deriveBits']);
            var bits = await s.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: u8(salt), info: u8(info) }, base, L * 8);
            return new Uint8Array(bits);
        }
        // Manual RFC 5869 via HMAC
        var prk = await hmacSha256(salt && salt.length ? salt : new Uint8Array(32), ikm);
        var out = new Uint8Array(L), t = new Uint8Array(0), off = 0, counter = 1;
        while (off < L) {
            t = await hmacSha256(prk, concat([t, u8(info), new Uint8Array([counter])]));
            var take = Math.min(t.length, L - off);
            out.set(t.subarray(0, take), off); off += take; counter++;
        }
        return out;
    }

    // ---- AES-256 Key Wrap (RFC 3394, no padding) ----
    // We implement the RFC 3394 wrap/unwrap over a single-block AES-ECB primitive so
    // it works identically in browser and Node regardless of AES-KW support.
    async function aesEcbEncryptBlock(key, block16) {
        // AES-ECB one block == AES-CBC with zero IV, first 16 bytes of ciphertext.
        var s = subtle();
        if (s) {
            var k = await s.importKey('raw', ab(u8(key)), { name: 'AES-CBC' }, false, ['encrypt']);
            var ct = new Uint8Array(await s.encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, k, ab(u8(block16))));
            return ct.subarray(0, 16);
        }
        var nc = require('crypto');
        var c = nc.createCipheriv('aes-256-ecb', Buffer.from(u8(key)), null); c.setAutoPadding(false);
        return new Uint8Array(Buffer.concat([c.update(Buffer.from(u8(block16))), c.final()])).subarray(0, 16);
    }
    async function aesEcbDecryptBlock(key, block16) {
        var s = subtle();
        if (s) {
            // WebCrypto AES-CBC decrypt strips PKCS7; feed 2 blocks so the pad block
            // is the second, decrypt the first via manual: use encrypt of zero-block trick is not possible.
            // Fall through to Node when subtle can't do raw ECB decrypt.
            if (isNode()) { /* prefer node below */ }
        }
        var nc = require('crypto');
        var d = nc.createDecipheriv('aes-256-ecb', Buffer.from(u8(key)), null); d.setAutoPadding(false);
        return new Uint8Array(Buffer.concat([d.update(Buffer.from(u8(block16))), d.final()])).subarray(0, 16);
    }

    // Pure-JS AES-256 block cipher (used for ECB decrypt in the browser, where
    // WebCrypto exposes no raw single-block ECB decrypt). Encrypt path prefers
    // WebCrypto; this is the portable fallback for both directions.
    var AESBlock = (function () {
        var sbox = new Uint8Array(256), inv = new Uint8Array(256);
        (function () {
            var p = 1, q = 1;
            do {
                p = p ^ (p << 1) ^ (p & 0x80 ? 0x11b : 0); p &= 0xff;
                q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09; q &= 0xff;
                var x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4)) ^ 0x63;
                x &= 0xff; sbox[p] = x; inv[x] = p;
            } while (p !== 1);
            sbox[0] = 0x63; inv[0x63] = 0;
        })();
        function xtime(a) { return ((a << 1) ^ (a & 0x80 ? 0x11b : 0)) & 0xff; }
        function mul(a, b) { var r = 0; for (var i = 0; i < 8; i++) { if (b & 1) r ^= a; var hi = a & 0x80; a = (a << 1) & 0xff; if (hi) a ^= 0x1b; b >>= 1; } return r & 0xff; }
        function expandKey(key) {
            var Nk = key.length / 4, Nr = Nk + 6, w = new Array(4 * (Nr + 1));
            for (var i = 0; i < Nk; i++) w[i] = [key[4 * i], key[4 * i + 1], key[4 * i + 2], key[4 * i + 3]];
            var rcon = 1;
            for (i = Nk; i < 4 * (Nr + 1); i++) {
                var t = w[i - 1].slice();
                if (i % Nk === 0) { t = [t[1], t[2], t[3], t[0]].map(function (b) { return sbox[b]; }); t[0] ^= rcon; rcon = xtime(rcon); }
                else if (Nk > 6 && i % Nk === 4) { t = t.map(function (b) { return sbox[b]; }); }
                w[i] = [0, 1, 2, 3].map(function (k) { return w[i - Nk][k] ^ t[k]; });
            }
            return { w: w, Nr: Nr };
        }
        function encBlock(block, ks) {
            var Nr = ks.Nr, w = ks.w, s = [[], [], [], []], i, c, r;
            for (i = 0; i < 16; i++) s[i % 4][(i / 4) | 0] = block[i];
            function addRK(round) { for (c = 0; c < 4; c++) for (r = 0; r < 4; r++) s[r][c] ^= w[round * 4 + c][r]; }
            addRK(0);
            for (var round = 1; round < Nr; round++) {
                for (i = 0; i < 4; i++) for (c = 0; c < 4; c++) s[i][c] = sbox[s[i][c]];
                for (r = 1; r < 4; r++) { var row = [s[r][0], s[r][1], s[r][2], s[r][3]]; for (c = 0; c < 4; c++) s[r][c] = row[(c + r) % 4]; }
                for (c = 0; c < 4; c++) {
                    var a0 = s[0][c], a1 = s[1][c], a2 = s[2][c], a3 = s[3][c];
                    s[0][c] = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
                    s[1][c] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
                    s[2][c] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
                    s[3][c] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
                }
                addRK(round);
            }
            for (i = 0; i < 4; i++) for (c = 0; c < 4; c++) s[i][c] = sbox[s[i][c]];
            for (r = 1; r < 4; r++) { var row2 = [s[r][0], s[r][1], s[r][2], s[r][3]]; for (c = 0; c < 4; c++) s[r][c] = row2[(c + r) % 4]; }
            addRK(Nr);
            var out = new Uint8Array(16); for (i = 0; i < 16; i++) out[i] = s[i % 4][(i / 4) | 0];
            return out;
        }
        function decBlock(block, ks) {
            var Nr = ks.Nr, w = ks.w, s = [[], [], [], []], i, c, r, cc, round;
            for (i = 0; i < 16; i++) s[i % 4][(i / 4) | 0] = block[i];
            function addRK(round) { for (c = 0; c < 4; c++) for (r = 0; r < 4; r++) s[r][c] ^= w[round * 4 + c][r]; }
            addRK(Nr);
            for (round = Nr - 1; round >= 1; round--) {
                for (r = 1; r < 4; r++) { var row = [s[r][0], s[r][1], s[r][2], s[r][3]]; for (c = 0; c < 4; c++) s[r][c] = row[(c - r + 4) % 4]; }
                for (i = 0; i < 4; i++) for (cc = 0; cc < 4; cc++) s[i][cc] = inv[s[i][cc]];
                addRK(round);
                for (cc = 0; cc < 4; cc++) {
                    var a0 = s[0][cc], a1 = s[1][cc], a2 = s[2][cc], a3 = s[3][cc];
                    s[0][cc] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
                    s[1][cc] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
                    s[2][cc] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
                    s[3][cc] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
                }
            }
            for (r = 1; r < 4; r++) { var row2 = [s[r][0], s[r][1], s[r][2], s[r][3]]; for (c = 0; c < 4; c++) s[r][c] = row2[(c - r + 4) % 4]; }
            for (i = 0; i < 4; i++) for (cc = 0; cc < 4; cc++) s[i][cc] = inv[s[i][cc]];
            addRK(0);
            var out = new Uint8Array(16); for (i = 0; i < 16; i++) out[i] = s[i % 4][(i / 4) | 0];
            return out;
        }
        return { expandKey: expandKey, encBlock: encBlock, decBlock: decBlock };
    })();

    // RFC 3394 AES Key Wrap (no padding). Wrapped output = (n+1)*8 bytes.
    async function aesKeyWrap(kek, keyData) {
        keyData = u8(keyData);
        if (keyData.length % 8 !== 0 || keyData.length < 16) throw new Error('AES-KW: key length must be a multiple of 8 and >= 16');
        var ks = AESBlock.expandKey(u8(kek));
        var n = keyData.length / 8;
        var R = []; for (var i = 0; i < n; i++) R.push(keyData.subarray(i * 8, i * 8 + 8).slice());
        var A = new Uint8Array([0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6]);
        var block = new Uint8Array(16);
        for (var j = 0; j <= 5; j++) {
            for (i = 1; i <= n; i++) {
                block.set(A, 0); block.set(R[i - 1], 8);
                var B = AESBlock.encBlock(block, ks);
                A = B.subarray(0, 8).slice();
                var t = n * j + i;
                // XOR t into A (big-endian, 64-bit t; t small so low bytes suffice)
                A[7] ^= t & 0xff; A[6] ^= (t >>> 8) & 0xff; A[5] ^= (t >>> 16) & 0xff; A[4] ^= (t >>> 24) & 0xff;
                R[i - 1] = B.subarray(8, 16).slice();
            }
        }
        var out = new Uint8Array((n + 1) * 8);
        out.set(A, 0);
        for (i = 0; i < n; i++) out.set(R[i], (i + 1) * 8);
        return out;
    }
    async function aesKeyUnwrap(kek, wrapped) {
        wrapped = u8(wrapped);
        if (wrapped.length % 8 !== 0 || wrapped.length < 24) throw new Error('AES-KW: wrapped length invalid');
        var ks = AESBlock.expandKey(u8(kek));
        var n = wrapped.length / 8 - 1;
        var A = wrapped.subarray(0, 8).slice();
        var R = []; for (var i = 0; i < n; i++) R.push(wrapped.subarray((i + 1) * 8, (i + 2) * 8).slice());
        var block = new Uint8Array(16);
        for (var j = 5; j >= 0; j--) {
            for (i = n; i >= 1; i--) {
                var t = n * j + i;
                var Axt = A.slice();
                Axt[7] ^= t & 0xff; Axt[6] ^= (t >>> 8) & 0xff; Axt[5] ^= (t >>> 16) & 0xff; Axt[4] ^= (t >>> 24) & 0xff;
                block.set(Axt, 0); block.set(R[i - 1], 8);
                var B = AESBlock.decBlock(block, ks);
                A = B.subarray(0, 8).slice();
                R[i - 1] = B.subarray(8, 16).slice();
            }
        }
        var iv = new Uint8Array([0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6]);
        if (!eq(A, iv)) throw new Error('AES-KW: integrity check failed (bad KEK or corrupted key)');
        var out = new Uint8Array(n * 8);
        for (i = 0; i < n; i++) out.set(R[i], i * 8);
        return out;
    }

    function randomBytes(n) {
        var c = cryptoObj();
        var u = new Uint8Array(n);
        if (c && c.getRandomValues) c.getRandomValues(u);
        else if (isNode()) u.set(require('crypto').randomBytes(n));
        else throw new Error('no CSPRNG');
        return u;
    }

    // =====================================================================
    // KEK derivation (§6.4 pdfMacWrapKdf)
    // =====================================================================
    async function deriveKEK(fileKey, kdfSalt) {
        if (!kdfSalt || kdfSalt.length !== 32) throw new Error('KDFSalt must be exactly 32 bytes');
        return await hkdf(fileKey, kdfSalt, utf8('PDFMAC'), 32);
    }

    // =====================================================================
    // eContent: DER(PdfMacIntegrityInfo { version 0, dataDigest })   (§6.2)
    // =====================================================================
    function encodePdfMacIntegrityInfo(dataDigest) {
        return derSeq(derInt(0), derOctet(dataDigest));
    }

    // authAttrs (§6.3.6): three attributes. The value hashed for the MAC is the DER
    // encoding of the attributes as an explicit SET OF Attribute (RFC 5652 §11.2).
    function encodeAttribute(oid, valueSet /* Uint8Array: the SET content already DER'd */) {
        return derSeq(derOid(oid), valueSet);
    }
    function cmsAlgorithmProtection() {
        // SEQUENCE { digestAlgorithm AlgorithmIdentifier, [1] macAlgorithm AlgorithmIdentifier }
        // per RFC 6211: CMSAlgorithmProtection ::= SEQUENCE {
        //   digestAlgorithm DigestAlgorithmIdentifier,
        //   signatureAlgorithm [1] SignatureAlgorithmIdentifier OPTIONAL,
        //   macAlgorithm [2] MessageAuthenticationCodeAlgorithm OPTIONAL }
        var digestAlg = algId(OID.sha256, null);             // SHA-256 (NULL params)
        var macAlgInner = derOid(OID.hmacSHA256);            // hmac alg id, params absent
        var macAlg = derCtx(2, true, macAlgInner);           // [2] macAlgorithm
        return derSeq(digestAlg, macAlg);
    }
    function buildAuthAttrs(eContentDER, dataDigest /*=SHA256(eContent)*/) {
        // messageDigest attr value = SHA256(eContent value octets)  (§6.3.6.3)
        var contentTypeAttr = encodeAttribute(OID.contentType, derSet(derOid(OID.ctPdfMacIntegrityInfo)));
        var messageDigestAttr = encodeAttribute(OID.messageDigest, derSet(derOctet(dataDigest)));
        var algProtAttr = encodeAttribute(OID.cmsAlgProtection, derSet(cmsAlgorithmProtection()));
        // DER SET OF Attribute — DER requires sorting SET OF by encoding; we sort the
        // three encoded attributes lexicographically for strict DER.
        var attrs = [contentTypeAttr, messageDigestAttr, algProtAttr];
        attrs.sort(function (a, b) {
            var n = Math.min(a.length, b.length);
            for (var i = 0; i < n; i++) { if (a[i] !== b[i]) return a[i] - b[i]; }
            return a.length - b.length;
        });
        return derSet.apply(null, attrs);   // 0x31 SET — this is what gets HMAC'd
    }

    // Full AuthenticatedData ContentInfo (§6.3)
    function buildAuthenticatedData(wrappedMacKey, eContentDER, authAttrsSET, macValue) {
        // RecipientInfo: PasswordRecipientInfo ([3] IMPLICIT)  (RFC 5652 §6.2.4)
        //   pwri ::= SEQUENCE { version(0), [0] keyDerivationAlgorithm OPTIONAL,
        //                       keyEncryptionAlgorithm, encryptedKey OCTET STRING }
        var kdfAlg = derCtx(0, true, derOid(OID.kdfPdfMacWrap));   // [0] keyDerivationAlgorithm (no params)
        var kekAlg = algId(OID.aes256wrap);                        // AES-256-KW (params absent)
        var pwriSeq = derSeq(derInt(0), kdfAlg, kekAlg, derOctet(wrappedMacKey));
        // RecipientInfo choice PasswordRecipientInfo is [3] IMPLICIT — re-tag the
        // SEQUENCE (0x30) content under context-constructed tag 0xa3.
        var pwri = retagImplicit(pwriSeq, 0xa3);
        var recipientInfos = derSet(pwri);                         // SET OF RecipientInfo

        var digestAlgorithms = derSet(algId(OID.sha256, null));    // SET OF DigestAlgorithmIdentifier
        // encapContentInfo: SEQUENCE { eContentType OID, [0] EXPLICIT eContent OCTET STRING }
        var encapContentInfo = derSeq(derOid(OID.ctPdfMacIntegrityInfo),
                                      derCtx(0, true, derOctet(eContentDER)));
        // authAttrs is [1] IMPLICIT SET  (we have authAttrsSET as 0x31; re-tag to 0xa1)
        var authAttrsImplicit = retagImplicit(authAttrsSET, 0xa1);
        var macAlgorithm = algId(OID.hmacSHA256);                  // MAC algorithm id
        // AuthenticatedData ::= SEQUENCE { version(0), recipientInfos, macAlgorithm,
        //   [1] digestAlgorithm OPTIONAL, encapContentInfo, [2] authAttrs OPTIONAL,
        //   mac, [3] unauthAttrs OPTIONAL }
        var digestAlgCtx = retagImplicit(digestAlgorithms, 0xa1); // [1] digestAlgorithm (implicit)
        var authAttrsCtx = retagImplicit(authAttrsSET, 0xa2);     // [2] authAttrs (implicit SET)
        var authData = derSeq(
            derInt(0),
            recipientInfos,
            macAlgorithm,
            digestAlgCtx,
            encapContentInfo,
            authAttrsCtx,
            derOctet(macValue)
        );
        // ContentInfo ::= SEQUENCE { contentType id-ct-authData, [0] EXPLICIT AuthenticatedData }
        return derSeq(derOid(OID.ctAuthData), derCtx(0, true, authData));
    }
    // Take a DER TLV (any tag) and return the same content under a new tag byte.
    function retagImplicit(tlvBytes, newTag) {
        // parse length of tlvBytes header to find content start
        var lb = tlvBytes[1], hlen, len;
        if (lb < 0x80) { hlen = 2; len = lb; }
        else { var n = lb & 0x7f; hlen = 2 + n; len = 0; for (var i = 0; i < n; i++) len = len * 256 + tlvBytes[2 + i]; }
        var content = tlvBytes.subarray(hlen, hlen + len);
        return tlv(newTag, content);
    }

    // =====================================================================
    // COMPUTE: produce a Standalone PDF MAC token (DER bytes)
    //   opts: { fileKey:Uint8Array(32), kdfSalt:Uint8Array(32),
    //           dataDigest:Uint8Array(32) OR byteRangeBytes:Uint8Array,
    //           macKey?:Uint8Array(32) (for deterministic testing) }
    //   returns { token:Uint8Array, macKey, wrappedKey, kek, dataDigest, eContent, authAttrs, mac }
    // =====================================================================
    async function computeToken(opts) {
        var fileKey = u8(opts.fileKey);
        var kdfSalt = u8(opts.kdfSalt);
        var dataDigest = opts.dataDigest ? u8(opts.dataDigest)
                       : await sha256(u8(opts.byteRangeBytes));
        var kek = await deriveKEK(fileKey, kdfSalt);
        var macKey = opts.macKey ? u8(opts.macKey) : randomBytes(32);
        var wrappedKey = await aesKeyWrap(kek, macKey);
        var eContent = encodePdfMacIntegrityInfo(dataDigest);
        var messageDigest = await sha256(eContent);
        var authAttrs = buildAuthAttrs(eContent, messageDigest);   // 0x31 SET
        var mac = await hmacSha256(macKey, authAttrs);
        var token = buildAuthenticatedData(wrappedKey, eContent, authAttrs, mac);
        return { token: token, macKey: macKey, wrappedKey: wrappedKey, kek: kek,
                 dataDigest: dataDigest, eContent: eContent, authAttrs: authAttrs, mac: mac };
    }

    // Fixed token length for a given digest length (so /MAC space can be pre-allocated).
    // Compute it once at load with a dummy key.
    var _tokenByteLen = null;
    async function tokenByteLength() {
        if (_tokenByteLen != null) return _tokenByteLen;
        var r = await computeToken({
            fileKey: new Uint8Array(32), kdfSalt: new Uint8Array(32),
            dataDigest: new Uint8Array(32), macKey: new Uint8Array(32)
        });
        _tokenByteLen = r.token.length;
        return _tokenByteLen;
    }

    // =====================================================================
    // VERIFY a parsed Standalone AuthenticatedData token (Annex B)
    //   tokenDER: Uint8Array (DER ContentInfo)
    //   fileKey:  Uint8Array (32) — the AESV3 file key
    //   kdfSalt:  Uint8Array (32)
    //   recomputedDataDigest: Uint8Array (SHA256 over the ByteRange bytes)
    //   returns { verified:bool, reason:string, dataDigestMatch, messageDigestMatch, macMatch }
    // =====================================================================
    async function verifyToken(tokenDER, fileKey, kdfSalt, recomputedDataDigest) {
        var res = { verified: false, reason: '', dataDigestMatch: false, messageDigestMatch: false, macMatch: false };
        try {
            var parsed = parseToken(tokenDER);
        } catch (e) {
            res.reason = 'token parse error: ' + (e && e.message); return res;
        }
        // 1. unwrap the MAC key
        var macKey;
        try {
            var kek = await deriveKEK(u8(fileKey), u8(kdfSalt));
            macKey = await aesKeyUnwrap(kek, parsed.wrappedKey);
        } catch (e) {
            res.reason = 'MAC key unwrap failed: ' + (e && e.message); return res;
        }
        // 2. verify mac == HMAC(macKey, DER(authAttrs SET))
        var recomputedMac = await hmacSha256(macKey, parsed.authAttrsSET);
        res.macMatch = eq(recomputedMac, parsed.mac);
        if (!res.macMatch) { res.reason = 'CMS MAC mismatch (authenticated attributes altered or wrong key)'; return res; }
        // 3. messageDigest attr == SHA256(eContent)
        var eDigest = await sha256(parsed.eContent);
        res.messageDigestMatch = eq(eDigest, parsed.messageDigestAttr);
        if (!res.messageDigestMatch) { res.reason = 'messageDigest attribute mismatch (eContent altered)'; return res; }
        // 4. dataDigest in eContent == recomputed digest over the ByteRange
        res.dataDigestMatch = eq(parsed.dataDigest, u8(recomputedDataDigest));
        if (!res.dataDigestMatch) { res.reason = 'dataDigest mismatch — document bytes changed (TAMPERED)'; return res; }
        res.verified = true; res.reason = 'INTACT — document integrity verified';
        return res;
    }

    // Parse a Standalone AuthenticatedData token into the fields verify needs.
    function parseToken(tokenDER) {
        tokenDER = u8(tokenDER);
        var top = derParse(tokenDER);
        if (!top.length || !top[0].children) throw new Error('not a ContentInfo SEQUENCE');
        var ci = top[0];
        var ct = oidToString(ci.children[0].bytes);
        if (ct !== OID.ctAuthData) throw new Error('contentType is ' + ct + ', expected id-ct-authData');
        var explicit = ci.children[1];                 // [0] EXPLICIT
        var ad = explicit.children[0];                 // AuthenticatedData SEQUENCE
        if (!ad || !ad.children) throw new Error('AuthenticatedData missing');
        var kids = ad.children;
        // version, recipientInfos SET, macAlgorithm SEQ, [1] digestAlgs?, encapContentInfo SEQ,
        // [2] authAttrs?, mac OCTET STRING, [3] unauthAttrs?
        var recipientInfos = null, encap = null, authAttrsCtx = null, macOctet = null;
        for (var i = 1; i < kids.length; i++) {
            var c = kids[i];
            if (c.cls === 0 && c.tag === 0x11 && !recipientInfos) { recipientInfos = c; continue; }   // SET
            if (c.cls === 2 && c.tag === 2 && !authAttrsCtx) { authAttrsCtx = c; continue; }          // [2] authAttrs
            if (c.cls === 0 && c.tag === 0x10) { encap = c; continue; }                               // ECI SEQUENCE (last SEQ)
            if (c.cls === 0 && c.tag === 0x04 && !macOctet) { macOctet = c; continue; }               // mac OCTET STRING
        }
        if (!recipientInfos) throw new Error('recipientInfos not found');
        if (!authAttrsCtx) throw new Error('authAttrs not found');
        if (!encap) throw new Error('encapContentInfo not found');
        if (!macOctet) throw new Error('mac not found');

        // --- PasswordRecipientInfo [3]: version, [0] kdfAlg, kekAlg, encryptedKey ---
        var pwri = recipientInfos.children[0];
        if (!pwri || !pwri.children) throw new Error('recipientInfo not constructed');
        var wrappedKey = null;
        for (var r = pwri.children.length - 1; r >= 0; r--) {
            if (pwri.children[r].cls === 0 && pwri.children[r].tag === 0x04) { wrappedKey = pwri.children[r].bytes; break; }
        }
        if (!wrappedKey) throw new Error('encryptedKey (wrapped MAC key) not found');

        // --- encapContentInfo: eContentType OID, [0] EXPLICIT eContent OCTET STRING ---
        var eContent = null;
        for (var k = 0; k < encap.children.length; k++) {
            var en = encap.children[k];
            if (en.cls === 2 && en.tag === 0 && en.children && en.children[0]) { eContent = en.children[0].bytes; break; }
        }
        if (!eContent) throw new Error('eContent not found');

        // --- authAttrs [2] IMPLICIT SET: re-render as an explicit SET (0x31) for HMAC ---
        var authAttrsSET = concat([new Uint8Array([0x31]), authAttrsCtx.full.subarray(1)]);
        // pull messageDigest attr value + dataDigest from eContent
        var messageDigestAttr = extractAttr(authAttrsCtx, OID.messageDigest);
        if (!messageDigestAttr) throw new Error('messageDigest attribute missing');
        var eNodes = derParse(eContent);
        var seq = eNodes[0];
        if (!seq || !seq.children || seq.children.length < 2) throw new Error('PdfMacIntegrityInfo malformed');
        var dataDigest = seq.children[1].bytes;   // version, dataDigest

        return {
            wrappedKey: wrappedKey, eContent: eContent, authAttrsSET: authAttrsSET,
            messageDigestAttr: messageDigestAttr, dataDigest: dataDigest, mac: macOctet.bytes
        };
    }
    function extractAttr(attrsCtxNode, wantOid) {
        // attrsCtxNode.children are Attribute SEQUENCEs
        var kids = attrsCtxNode.children || [];
        for (var i = 0; i < kids.length; i++) {
            var a = kids[i];
            if (!a.children || a.children.length < 2) continue;
            if (oidToString(a.children[0].bytes) === wantOid) {
                var set = a.children[1];  // SET OF AttributeValue
                if (set.children && set.children[0]) return set.children[0].bytes;
            }
        }
        return null;
    }

    // =====================================================================
    // ByteRange helpers
    // =====================================================================
    // Concatenate the two covered spans [0,L1) and [S, S+L2) of a file.
    function byteRangeBytes(fileBytes, br) {
        var a = fileBytes.subarray(br[0], br[0] + br[1]);
        var b = fileBytes.subarray(br[2], br[2] + br[3]);
        return concat([a, b]);
    }

    var api = {
        // top-level
        computeToken: computeToken,
        verifyToken: verifyToken,
        parseToken: parseToken,
        tokenByteLength: tokenByteLength,
        deriveKEK: deriveKEK,
        byteRangeBytes: byteRangeBytes,
        // primitives (for cross-checks / harnesses)
        hkdf: hkdf, sha256: sha256, hmacSha256: hmacSha256,
        aesKeyWrap: aesKeyWrap, aesKeyUnwrap: aesKeyUnwrap,
        randomBytes: randomBytes,
        // DER helpers
        _der: { tlv: tlv, derInt: derInt, derOctet: derOctet, derSeq: derSeq, derSet: derSet,
                derOid: derOid, algId: algId, derParse: derParse, oidToString: oidToString,
                encodePdfMacIntegrityInfo: encodePdfMacIntegrityInfo, buildAuthAttrs: buildAuthAttrs },
        OID: OID,
        _bytes: { toHex: toHex, fromHex: fromHex, concat: concat, eq: eq, utf8: utf8 }
    };

    if (g) g.__pdfMac = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
