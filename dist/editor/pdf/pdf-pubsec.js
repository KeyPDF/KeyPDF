/*
 * pdf-pubsec.js — Public-key (certificate) security handler for KeyPDF.
 *
 * Implements ISO 32000-2 §7.6.5 "Public-key security handlers":
 *   /Encrypt << /Filter /Adobe.PubSec /SubFilter /adbe.pkcs7.s5 (or s4/s3)
 *               /V .. /R .. /Recipients [ <cms> ... ]
 *               /CF << /DefaultCryptFilter << /CFM /AESV3 /Recipients [...] >> >>
 *               /StmF /StrF ... >>
 *
 * Each /Recipients entry is a DER PKCS#7 / CMS EnvelopedData whose enveloped
 * content is (20-byte random seed || 4 permission bytes). The content-encryption
 * key (CEK) is RSA-wrapped to each recipient certificate. The recipient decrypts
 * the CMS with their PRIVATE KEY to recover the seed; the PDF file-encryption key
 * is then:
 *
 *     fileKey = HASH( seed || <all bytes of every recipient CMS blob>
 *                          || (if EncryptMetadata==false) 0xffffffff )
 *
 * where HASH is SHA-1 for /V<5 (older algorithms) and SHA-256 for AESV3 (V5).
 * The result is truncated to the crypt-filter key length. Streams/strings then
 * decrypt with the CF's method (V2 RC4 / AESV2 / AESV3) using the EXISTING
 * per-object decryption path (window.__pdfDecrypt), identical to the standard
 * security handler once the file key is known.
 *
 * A browser viewer has NO OS certificate store, so the recipient private key
 * MUST be supplied by the caller:
 *     window.__pdfSetRecipientKey(pkcs8Bytes, passphrase)   // PKCS#8 DER/PEM
 * If no key is supplied, setup degrades cleanly to a clear
 * "certificate-encrypted; recipient key required" status — NEVER silent garbage.
 *
 * Runs in the browser (WebCrypto crypto.subtle) and in Node (globalThis.crypto
 * WebCrypto, available since Node 16). No OpenSSL/native deps required at run time.
 */
(function () {
    'use strict';

    var g = (typeof window !== 'undefined') ? window
          : (typeof globalThis !== 'undefined') ? globalThis : this;

    // ---- subtle crypto handle (browser window.crypto OR Node globalThis.crypto) ----
    function subtle() {
        var c = (typeof crypto !== 'undefined' && crypto) ||
                (g && g.crypto) || null;
        return (c && c.subtle) ? c.subtle : null;
    }

    // =====================================================================
    // Minimal DER parser (sufficient for CMS EnvelopedData + PKCS#8)
    // =====================================================================
    // Returns a tree of { cls, constructed, tag, headerLen, len, valueStart,
    //                     valueEnd, bytes(view over value), children? }.
    function derParse(buf, start, end) {
        if (start === undefined) start = 0;
        if (end === undefined) end = buf.length;
        var nodes = [];
        var p = start;
        while (p < end) {
            var b0 = buf[p];
            var cls = (b0 & 0xc0) >> 6;          // 0 universal,1 app,2 context,3 private
            var constructed = (b0 & 0x20) !== 0;
            var tag = b0 & 0x1f;
            var hp = p + 1;
            if (tag === 0x1f) {                   // high-tag-number form
                tag = 0;
                do { tag = (tag << 7) | (buf[hp] & 0x7f); } while (buf[hp++] & 0x80);
            }
            var lb = buf[hp++];
            var len;
            if (lb < 0x80) {
                len = lb;
            } else if (lb === 0x80) {
                // indefinite length — scan for EOC (00 00). Rare in CMS/DER; handle it.
                var q = hp, depth = 1;
                while (q < end && depth > 0) {
                    // naive: rely on nested TLV walk
                    var sub = derParse(buf, q, end);
                    // Not robustly supported; treat rest as value.
                    break;
                }
                len = end - hp; // fallback: consume to end
            } else {
                var n = lb & 0x7f;
                len = 0;
                for (var i = 0; i < n; i++) len = (len * 256) + buf[hp++];
            }
            var valueStart = hp;
            var valueEnd = hp + len;
            if (valueEnd > end) valueEnd = end;
            var node = {
                cls: cls,
                constructed: constructed,
                tag: tag,
                headerStart: p,
                valueStart: valueStart,
                valueEnd: valueEnd,
                len: valueEnd - valueStart,
                bytes: buf.subarray(valueStart, valueEnd),
                full: buf.subarray(p, valueEnd)
            };
            if (constructed) {
                node.children = derParse(buf, valueStart, valueEnd);
            }
            nodes.push(node);
            p = valueEnd;
        }
        return nodes;
    }

    // OID decode from raw content bytes -> dotted string
    function oidToString(bytes) {
        if (!bytes || !bytes.length) return '';
        var out = [];
        var first = bytes[0];
        out.push(Math.floor(first / 40));
        out.push(first % 40);
        var val = 0;
        for (var i = 1; i < bytes.length; i++) {
            val = (val << 7) | (bytes[i] & 0x7f);
            if (!(bytes[i] & 0x80)) { out.push(val); val = 0; }
        }
        return out.join('.');
    }

    var OID = {
        data:            '1.2.840.113549.1.7.1',   // pkcs7-data
        envelopedData:   '1.2.840.113549.1.7.3',   // pkcs7-envelopedData
        rsaEncryption:   '1.2.840.113549.1.1.1',   // rsaEncryption (PKCS#1 v1.5)
        rsaesOaep:       '1.2.840.113549.1.1.7',   // RSAES-OAEP
        aes128cbc:       '2.16.840.1.101.3.4.1.2',
        aes192cbc:       '2.16.840.1.101.3.4.1.22',
        aes256cbc:       '2.16.840.1.101.3.4.1.42',
        rc4:             '1.2.840.113549.3.4',
        des3cbc:         '1.2.840.113549.3.7'
    };

    // Find first descendant node whose universal tag === wanted (depth-first).
    function firstOfTag(node, wantTag) {
        if (!node.children) return null;
        for (var i = 0; i < node.children.length; i++) {
            if (node.children[i].tag === wantTag && node.children[i].cls === 0)
                return node.children[i];
        }
        return null;
    }

    // Walk to collect the algorithm OID + params from an AlgorithmIdentifier SEQUENCE.
    function readAlgId(seqNode) {
        if (!seqNode || !seqNode.children) return null;
        var oidNode = seqNode.children[0];
        var oid = oidToString(oidNode.bytes);
        var params = seqNode.children[1] || null;
        return { oid: oid, params: params };
    }

    // =====================================================================
    // CMS EnvelopedData parse.
    // ContentInfo ::= SEQUENCE { contentType OID (envelopedData),
    //                            [0] EXPLICIT EnvelopedData }
    // EnvelopedData ::= SEQUENCE { version, [originatorInfo], recipientInfos SET,
    //                              encryptedContentInfo, [unprotectedAttrs] }
    // RecipientInfo (ktri) ::= SEQUENCE { version,
    //                            rid (issuerAndSerial SEQ | [0] SKI),
    //                            keyEncryptionAlgorithm, encryptedKey OCTET STRING }
    // EncryptedContentInfo ::= SEQUENCE { contentType OID,
    //                            contentEncryptionAlgorithm,
    //                            [0] IMPLICIT encryptedContent OCTET STRING }
    // =====================================================================
    function parseCMS(der) {
        var top = derParse(der);
        if (!top.length || !top[0].children) throw new Error('CMS: not a SEQUENCE');
        var contentInfo = top[0];
        var ctType = oidToString(contentInfo.children[0].bytes);
        if (ctType !== OID.envelopedData)
            throw new Error('CMS: contentType is ' + ctType + ', expected envelopedData');
        // [0] EXPLICIT -> its single child is the EnvelopedData SEQUENCE
        var explicit = contentInfo.children[1];
        var env = (explicit.children && explicit.children[0]) ? explicit.children[0] : explicit;
        if (!env.children) throw new Error('CMS: EnvelopedData not constructed');

        // Walk EnvelopedData children: version INTEGER, [optional originatorInfo [0]],
        // recipientInfos SET (tag 0x11), encryptedContentInfo SEQUENCE.
        var recipientInfos = null, eci = null;
        for (var i = 0; i < env.children.length; i++) {
            var c = env.children[i];
            if (c.cls === 0 && c.tag === 0x11 && !recipientInfos) recipientInfos = c;      // SET
            else if (c.cls === 0 && c.tag === 0x10 && recipientInfos && !eci) eci = c;     // SEQUENCE (ECI)
        }
        if (!recipientInfos) throw new Error('CMS: recipientInfos SET not found');
        if (!eci) throw new Error('CMS: encryptedContentInfo not found');

        // --- recipients (ktri only; ori/kari/kekri/pwri not supported) ---
        var recipients = [];
        for (var r = 0; r < recipientInfos.children.length; r++) {
            var ri = recipientInfos.children[r];
            if (!ri.children) continue;
            // ktri: version, rid, keyEncAlg SEQ, encryptedKey OCTET STRING
            var rid = ri.children[1];
            var keyEncAlg = readAlgId(ri.children[2]);
            var encKeyNode = ri.children[3];
            var encryptedKey = encKeyNode ? encKeyNode.bytes : new Uint8Array(0);
            var ridKind = null, serial = null, issuer = null, ski = null;
            if (rid.cls === 2 && rid.tag === 0) {
                ridKind = 'ski';
                ski = rid.bytes;
            } else if (rid.tag === 0x10) {
                ridKind = 'issuerAndSerial';
                issuer = rid.children[0] ? rid.children[0].full : null;
                var serNode = rid.children[1];
                serial = serNode ? serNode.bytes : null;
            }
            recipients.push({
                ridKind: ridKind, serial: serial, issuer: issuer, ski: ski,
                keyEncAlg: keyEncAlg, encryptedKey: encryptedKey
            });
        }

        // --- encrypted content info ---
        var ecContentType = oidToString(eci.children[0].bytes);
        var contentAlg = readAlgId(eci.children[1]);
        // [0] IMPLICIT encryptedContent
        var encContent = null;
        for (var k = 2; k < eci.children.length; k++) {
            var cn = eci.children[k];
            if (cn.cls === 2 && cn.tag === 0) {
                // may be primitive (single OCTET STRING content) or constructed (chunked)
                if (cn.constructed && cn.children) {
                    var total = 0, j;
                    for (j = 0; j < cn.children.length; j++) total += cn.children[j].len;
                    encContent = new Uint8Array(total);
                    var off = 0;
                    for (j = 0; j < cn.children.length; j++) {
                        encContent.set(cn.children[j].bytes, off);
                        off += cn.children[j].len;
                    }
                } else {
                    encContent = cn.bytes;
                }
                break;
            }
        }
        // content-encryption algorithm parameters: for AES-CBC the params is an
        // OCTET STRING holding the 16-byte IV.
        var iv = null;
        if (contentAlg && contentAlg.params && contentAlg.params.bytes)
            iv = contentAlg.params.bytes;

        return {
            recipients: recipients,
            contentAlg: contentAlg,
            contentType: ecContentType,
            iv: iv,
            encContent: encContent
        };
    }

    // =====================================================================
    // Recipient private key handling.
    // =====================================================================
    var _recipientKey = null;     // { cryptoKey, spkiHint?, serialHint? } — imported CryptoKey
    var _recipientKeyRaw = null;  // { pkcs8: Uint8Array }  (imported lazily per padding)

    function pemToDer(input) {
        if (input instanceof Uint8Array) return input;
        if (typeof input === 'string') {
            var m = input.replace(/-----BEGIN [^-]+-----/g, '')
                         .replace(/-----END [^-]+-----/g, '')
                         .replace(/\s+/g, '');
            var bin = (typeof atob === 'function')
                ? atob(m)
                : Buffer.from(m, 'base64').toString('binary');
            var out = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
            return out;
        }
        throw new Error('Unsupported key material type');
    }

    /**
     * Supply the recipient PKCS#8 private key (DER Uint8Array or PEM string).
     * PKCS#12 (.pfx) is not unwrapped here (would need a full PKCS#12 parser);
     * callers should extract the PKCS#8 key from their .p12 first. If a passphrase
     * is needed it must already be applied (unencrypted PKCS#8 expected).
     * Returns true if the key was accepted (stored), false otherwise.
     */
    function setRecipientKey(keyMaterial, passphrase) {
        try {
            var der = pemToDer(keyMaterial);
            _recipientKeyRaw = { pkcs8: der, passphrase: passphrase || null };
            _recipientKey = null;
            if (g) g.__pdfPubSecKeyPresent = true;
            return true;
        } catch (e) {
            _recipientKeyRaw = null;
            _recipientKey = null;
            if (g) g.__pdfPubSecKeyPresent = false;
            return false;
        }
    }
    function clearRecipientKey() {
        _recipientKey = null; _recipientKeyRaw = null;
        if (g) g.__pdfPubSecKeyPresent = false;
    }
    function hasRecipientKey() { return !!_recipientKeyRaw; }

    async function importPrivateKey(padScheme) {
        if (!_recipientKeyRaw) throw new Error('no recipient key');
        var s = subtle();
        if (!s) throw new Error('WebCrypto subtle unavailable');
        var algo = (padScheme === 'oaep')
            ? { name: 'RSA-OAEP', hash: 'SHA-1' }
            : { name: 'RSA-OAEP', hash: 'SHA-1' }; // placeholder; PKCS1 handled below
        // WebCrypto cannot do RSAES-PKCS1-v1_5 decryption. For that path we fall
        // back to Node's crypto (privateDecrypt). Only OAEP is importable here.
        return await s.importKey('pkcs8', _recipientKeyRaw.pkcs8.buffer.slice(
            _recipientKeyRaw.pkcs8.byteOffset,
            _recipientKeyRaw.pkcs8.byteOffset + _recipientKeyRaw.pkcs8.byteLength),
            algo, false, ['decrypt']);
    }

    // Unwrap the RSA-encrypted CEK. Adobe.PubSec classically uses
    // RSAES-PKCS1-v1_5 (rsaEncryption OID). WebCrypto only supports OAEP for
    // decryption, so PKCS1 unwrap uses Node crypto when available.
    async function unwrapCEK(recipient) {
        var oid = recipient.keyEncAlg ? recipient.keyEncAlg.oid : OID.rsaEncryption;
        var enc = recipient.encryptedKey;
        // Node path (supports PKCS1 v1.5 and OAEP) ------------------------------
        var isNode = (typeof process !== 'undefined' && process.versions && process.versions.node);
        if (isNode) {
            var nodeCrypto = require('crypto');
            var keyObj = nodeCrypto.createPrivateKey({
                key: Buffer.from(_recipientKeyRaw.pkcs8),
                format: 'der', type: 'pkcs8'
            });
            var padding = (oid === OID.rsaesOaep)
                ? nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING
                : nodeCrypto.constants.RSA_PKCS1_PADDING;
            var dec = nodeCrypto.privateDecrypt(
                { key: keyObj, padding: padding },
                Buffer.from(enc));
            return new Uint8Array(dec);
        }
        // Browser path (WebCrypto: OAEP only) -----------------------------------
        if (oid === OID.rsaesOaep) {
            var key = await importPrivateKey('oaep');
            var buf = await subtle().decrypt({ name: 'RSA-OAEP' }, key,
                enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength));
            return new Uint8Array(buf);
        }
        throw new Error('RSAES-PKCS1-v1_5 unwrap requires Node crypto (WebCrypto ' +
                        'supports only RSA-OAEP). Re-issue recipients with OAEP for ' +
                        'in-browser decryption.');
    }

    // Decrypt the CMS enveloped content with the recovered CEK.
    async function decryptContent(parsed, cek) {
        var oid = parsed.contentAlg ? parsed.contentAlg.oid : '';
        var enc = parsed.encContent;
        var iv = parsed.iv;
        if (oid === OID.aes128cbc || oid === OID.aes192cbc || oid === OID.aes256cbc) {
            var s = subtle();
            if (s && iv && iv.length === 16) {
                var key = await s.importKey('raw',
                    cek.buffer.slice(cek.byteOffset, cek.byteOffset + cek.byteLength),
                    { name: 'AES-CBC' }, false, ['decrypt']);
                var pbuf = await s.decrypt({ name: 'AES-CBC', iv: iv }, key,
                    enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength));
                var plain = new Uint8Array(pbuf);
                return plain; // WebCrypto strips PKCS7 padding
            }
            // Node fallback
            var nodeCrypto = require('crypto');
            var algName = (oid === OID.aes256cbc) ? 'aes-256-cbc'
                        : (oid === OID.aes192cbc) ? 'aes-192-cbc' : 'aes-128-cbc';
            var d = nodeCrypto.createDecipheriv(algName, Buffer.from(cek), Buffer.from(iv));
            return new Uint8Array(Buffer.concat([d.update(Buffer.from(enc)), d.final()]));
        }
        if (oid === OID.rc4) {
            return rc4(cek, enc);
        }
        throw new Error('Unsupported CMS content-encryption algorithm OID ' + oid);
    }

    // Local RC4 (mirrors the standard-handler one) for RC4-enveloped CMS content.
    function rc4(key, data) {
        var S = new Uint8Array(256), i, j = 0, t;
        for (i = 0; i < 256; i++) S[i] = i;
        for (i = 0; i < 256; i++) {
            j = (j + S[i] + key[i % key.length]) & 255;
            t = S[i]; S[i] = S[j]; S[j] = t;
        }
        var out = new Uint8Array(data.length);
        i = 0; j = 0;
        for (var n = 0; n < data.length; n++) {
            i = (i + 1) & 255; j = (j + S[i]) & 255;
            t = S[i]; S[i] = S[j]; S[j] = t;
            out[n] = data[n] ^ S[(S[i] + S[j]) & 255];
        }
        return out;
    }

    // =====================================================================
    // Recipient list extraction from the PDF /Encrypt dictionary text.
    // Recipients may be top-level (/Recipients [ <..> <..> ]) or per-crypt-filter
    // (/CF << /DefaultCryptFilter << /Recipients [ ... ] >> >>). Entries are PDF
    // strings — literal (...) or hex <...>. We accept both.
    // =====================================================================
    function pdfStringsToByteArrays(arrayBody) {
        // arrayBody is the text between the [ ] of a /Recipients array.
        var out = [];
        var i = 0, n = arrayBody.length;
        while (i < n) {
            var ch = arrayBody[i];
            if (ch === '<') {
                var end = arrayBody.indexOf('>', i);
                if (end < 0) break;
                var hex = arrayBody.slice(i + 1, end).replace(/[^0-9A-Fa-f]/g, '');
                if (hex.length % 2) hex += '0';
                var b = new Uint8Array(hex.length / 2);
                for (var h = 0; h < hex.length; h += 2) b[h / 2] = parseInt(hex.substr(h, 2), 16) & 255;
                out.push(b);
                i = end + 1;
            } else if (ch === '(') {
                // balanced-paren literal string with escapes
                var depth = 1, j = i + 1, bytes = [];
                while (j < n && depth > 0) {
                    var c = arrayBody[j];
                    if (c === '\\') {
                        var nx = arrayBody[j + 1];
                        if (/[0-7]/.test(nx)) {
                            var oct = nx; j += 2;
                            if (/[0-7]/.test(arrayBody[j])) { oct += arrayBody[j]; j++; }
                            if (/[0-7]/.test(arrayBody[j])) { oct += arrayBody[j]; j++; }
                            bytes.push(parseInt(oct, 8) & 255);
                            continue;
                        }
                        var map = { n: 10, r: 13, t: 9, b: 8, f: 12 };
                        bytes.push(map[nx] !== undefined ? map[nx] : nx.charCodeAt(0) & 255);
                        j += 2; continue;
                    }
                    if (c === '(') { depth++; bytes.push(40); j++; continue; }
                    if (c === ')') { depth--; if (depth === 0) { j++; break; } bytes.push(41); j++; continue; }
                    bytes.push(c.charCodeAt(0) & 255); j++;
                }
                out.push(new Uint8Array(bytes));
                i = j;
            } else {
                i++;
            }
        }
        return out;
    }

    function extractRecipients(dict) {
        // Prefer a /Recipients directly inside a crypt filter (V5), else top-level.
        var arr = null;
        var cfMatch = dict.match(/\/CF\s*<<([\s\S]*?)>>\s*(?:\/StmF|\/StrF|>>)/);
        // simple: find first /Recipients [ ... ] anywhere (balanced bracket scan)
        var idx = dict.indexOf('/Recipients');
        if (idx < 0) return [];
        var lb = dict.indexOf('[', idx);
        if (lb < 0) return [];
        var depth = 0, i = lb;
        for (; i < dict.length; i++) {
            if (dict[i] === '[') depth++;
            else if (dict[i] === ']') { depth--; if (depth === 0) break; }
        }
        var body = dict.slice(lb + 1, i);
        return pdfStringsToByteArrays(body);
    }

    // =====================================================================
    // Key derivation (§7.6.5.2 / Adobe.PubSec Algorithm).
    //   digestInput = seed(20) || concat(all recipient CMS blobs)
    //                          || (EncryptMetadata==false ? 0xffffffff : nothing)
    //   fileKey = HASH(digestInput) truncated to keyLen bytes
    //   HASH = SHA-256 for AESV3 (V5); SHA-1 otherwise.
    // =====================================================================
    async function sha(algo, data) {
        var s = subtle();
        if (s) {
            var buf = await s.digest(algo, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
            return new Uint8Array(buf);
        }
        // Node fallback (should not hit — Node exposes globalThis.crypto.subtle)
        var nodeCrypto = require('crypto');
        var nm = algo === 'SHA-256' ? 'sha256' : 'sha1';
        return new Uint8Array(nodeCrypto.createHash(nm).update(Buffer.from(data)).digest());
    }

    function concatBytes(arrays) {
        var total = 0, i;
        for (i = 0; i < arrays.length; i++) total += arrays[i].length;
        var out = new Uint8Array(total), off = 0;
        for (i = 0; i < arrays.length; i++) { out.set(arrays[i], off); off += arrays[i].length; }
        return out;
    }

    async function deriveFileKey(seed, allRecipientBlobs, useSHA256, keyLen, encryptMetadata) {
        var parts = [seed];
        for (var i = 0; i < allRecipientBlobs.length; i++) parts.push(allRecipientBlobs[i]);
        if (encryptMetadata === false) parts.push(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
        var digestInput = concatBytes(parts);
        var digest = await sha(useSHA256 ? 'SHA-256' : 'SHA-1', digestInput);
        return digest.subarray(0, keyLen);
    }

    // =====================================================================
    // Top-level setup. Given the /Encrypt dict text + trailer file text, parse
    // pubsec params, unwrap the seed with the supplied recipient key, derive the
    // file key, and return a decrypt context compatible with window.__pdfDecrypt.
    //
    // Returns: { ok:true, decrypt:{enabled,R,V,key,keyLen,cf}, status } on success,
    //          { ok:false, needKey:true|false, status } on clean degrade.
    // =====================================================================
    async function setup(dict) {
        var V = +((dict.match(/\/V\s+(\d+)/) || [])[1] || 0);
        var R = +((dict.match(/\/R\s+(\d+)/) || [])[1] || 0);
        var subFilter = (dict.match(/\/SubFilter\s*\/([A-Za-z0-9_.]+)/) || [])[1] || '';
        var Lbits = +((dict.match(/\/Length\s+(\d+)/) || [])[1] || 0);
        var encryptMetadata = !/\/EncryptMetadata\s+false\b/i.test(dict);

        // Crypt-filter method (CFM) for streams/strings.
        var cfm = 'V2';
        var cfBlock = dict.match(/\/CF\s*<<([\s\S]*?>>)\s*>>/);
        var cfmMatch = dict.match(/\/CFM\s*\/([A-Za-z0-9]+)/);
        if (cfmMatch) cfm = cfmMatch[1];
        else if (V >= 5) cfm = 'AESV3';
        else if (V >= 4) cfm = 'AESV2';

        // Key length: AESV3 -> 32 bytes; else from /Length (bits) or crypt-filter.
        var keyLen;
        if (cfm === 'AESV3') keyLen = 32;
        else if (cfm === 'AESV2') keyLen = 16;
        else {
            var cfLen = +((cfBlock && cfBlock[1].match(/\/Length\s+(\d+)/) || [])[1] || 0);
            var bits = cfLen ? (cfLen > 40 ? cfLen : cfLen * 8) : (Lbits || 128);
            keyLen = Math.max(5, Math.min(16, Math.floor(bits / 8)));
        }
        var useSHA256 = (cfm === 'AESV3'); // V5 uses SHA-256; older V<5 use SHA-1

        var recipientBlobs = extractRecipients(dict);
        var status = { ok: false, message: '', filter: 'Adobe.PubSec', V: V, R: R,
                       subFilter: subFilter, cfm: cfm };

        if (!recipientBlobs.length) {
            status.message = 'PDF is certificate-encrypted (/Adobe.PubSec) but no /Recipients list was found.';
            return { ok: false, needKey: false, status: status };
        }
        if (!hasRecipientKey()) {
            status.message = 'PDF is certificate-encrypted (/Adobe.PubSec); a recipient private key is required. ' +
                             'Supply it via window.__pdfSetRecipientKey(pkcs8, passphrase).';
            status.needKey = true;
            return { ok: false, needKey: true, status: status };
        }

        // Try each recipient blob; for each, try each RecipientInfo we can match/unwrap.
        var lastErr = null;
        for (var bi = 0; bi < recipientBlobs.length; bi++) {
            var blob = recipientBlobs[bi];
            var parsed;
            try { parsed = parseCMS(blob); }
            catch (e) { lastErr = e; continue; }
            for (var ri = 0; ri < parsed.recipients.length; ri++) {
                try {
                    var cek = await unwrapCEK(parsed.recipients[ri]);
                    var content = await decryptContent(parsed, cek);
                    // content = 20-byte seed || 4 permission bytes (24 bytes total).
                    if (!content || content.length < 20) { lastErr = new Error('short envelope content'); continue; }
                    var seed = content.subarray(0, 20);
                    var fileKey = await deriveFileKey(seed, recipientBlobs, useSHA256, keyLen, encryptMetadata);
                    status.ok = true;
                    status.message = 'PDF decrypted with public-key security handler (/Adobe.PubSec, ' + cfm + ').';
                    return {
                        ok: true,
                        decrypt: { enabled: true, R: R, V: V, key: fileKey, keyLen: keyLen,
                                   cf: { stmCFM: cfm, strCFM: cfm, keyBits: keyLen * 8 }, pubsec: true },
                        status: status,
                        _debug: { recipientIndex: bi, riIndex: ri, seedLen: seed.length }
                    };
                } catch (e) {
                    lastErr = e;
                    // wrong recipient / wrong key -> try next; do NOT surface garbage.
                }
            }
        }
        status.message = 'PDF is certificate-encrypted, but the supplied recipient key did not match / could not ' +
                         'unwrap any recipient' + (lastErr ? (' (' + lastErr.message + ')') : '') + '.';
        status.needKey = true;
        return { ok: false, needKey: true, status: status };
    }

    var api = {
        setRecipientKey: setRecipientKey,
        clearRecipientKey: clearRecipientKey,
        hasRecipientKey: hasRecipientKey,
        setup: setup,
        // exposed for unit tests / harnesses:
        _derParse: derParse,
        _oidToString: oidToString,
        _parseCMS: parseCMS,
        _extractRecipients: extractRecipients,
        _deriveFileKey: deriveFileKey,
        _unwrapCEK: unwrapCEK,
        _decryptContent: decryptContent,
        OID: OID
    };

    if (g) {
        g.__pdfPubSec = api;
        g.__pdfSetRecipientKey = setRecipientKey;
        g.__pdfClearRecipientKey = clearRecipientKey;
    }
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
