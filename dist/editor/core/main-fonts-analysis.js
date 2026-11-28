window.__pdfAttachMainFontsAnalysis = function __pdfAttachMainFontsAnalysis(ctx) {
    return (function () {
        with (ctx) {
    function cssEscape(a) { return a.replace(/(['"\\\]])/g, '\\$1'); }
    function base64FromLatin1(input) {
        const s = toLatin1String(input);
        // Fallback kept for compatibility; prefer Blob URL path below.
        try {
            return btoa(s);
        }
        catch (e) {
            // Some environments throw InvalidCharacterError even for Latin1; convert safely.
            let out = '', i = 0, len = s.length, c1, c2, c3;
            while (i < len) {
                c1 = s.charCodeAt(i++) & 0xff;
                if (i === len) {
                    out += btoa(String.fromCharCode(c1));
                    break;
                }
                c2 = s.charCodeAt(i++) & 0xff;
                if (i === len) {
                    out += btoa(String.fromCharCode(c1, c2));
                    break;
                }
                c3 = s.charCodeAt(i++) & 0xff;
                out += btoa(String.fromCharCode(c1, c2, c3));
            }
            return out;
        }
    }
    function latin1ToUint8(input) {
        if (input instanceof Uint8Array)
            return input;
        if (input instanceof ArrayBuffer)
            return new Uint8Array(input);
        const s = toLatin1String(input);
        const u8 = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++)
            u8[i] = s.charCodeAt(i) & 0xFF;
        return u8;
    }
	    function readSfntU32(bytes, offset) {
	        return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
	    }
	    function readSfntU16(bytes, offset) {
	        return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
	    }
	    function findSfntTable(bytes, tag) {
	        if (!(bytes instanceof Uint8Array) || bytes.length < 12)
	            return null;
	        const sig = readSfntU32(bytes, 0);
	        if (sig !== 0x00010000 && sig !== 0x4F54544F && sig !== 0x74727565)
	            return null;
	        const numTables = ((bytes[4] << 8) | bytes[5]) >>> 0;
	        if (12 + numTables * 16 > bytes.length)
	            return null;
	        for (let i = 0; i < numTables; i++) {
	            const off = 12 + i * 16;
	            const cur = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
	            if (cur === tag) {
	                const offset = readSfntU32(bytes, off + 8);
	                const length = readSfntU32(bytes, off + 12);
	                if (offset > bytes.length || length > bytes.length - offset)
	                    return { invalid: true, offset, length };
	                return { offset, length };
	            }
	        }
	        return null;
	    }
	    function sfntHasTable(bytes, tag) {
	        const table = findSfntTable(bytes, tag);
	        if (!table)
	            return table;
	        return !table.invalid;
	    }
	    function validateSfntCmapTable(bytes) {
	        const table = findSfntTable(bytes, 'cmap');
	        if (!table)
	            return { ok: false, reason: 'missing required cmap table' };
	        if (table.invalid || table.length < 4)
	            return { ok: false, reason: 'invalid cmap table bounds' };
	        const start = table.offset;
	        const end = start + table.length;
	        const version = readSfntU16(bytes, start);
	        const count = readSfntU16(bytes, start + 2);
	        if (version !== 0)
	            return { ok: false, reason: 'invalid cmap version' };
	        if (!count || start + 4 + count * 8 > end)
	            return { ok: false, reason: 'invalid cmap encoding records' };
	        for (let i = 0; i < count; i++) {
	            const rec = start + 4 + i * 8;
	            const subOffset = readSfntU32(bytes, rec + 4);
	            if (subOffset > table.length - 2)
	                return { ok: false, reason: 'invalid cmap subtable offset' };
	            const sub = start + subOffset;
	            if (sub + 2 > end)
	                return { ok: false, reason: 'invalid cmap subtable bounds' };
	            const format = readSfntU16(bytes, sub);
	            if (format === 4 || format === 6) {
	                if (sub + 4 > end)
	                    return { ok: false, reason: 'invalid cmap subtable length' };
	                const len = readSfntU16(bytes, sub + 2);
	                if (len < 4 || sub + len > end)
	                    return { ok: false, reason: 'invalid cmap subtable length' };
	            }
	            else if (format === 0) {
	                if (sub + 262 > end)
	                    return { ok: false, reason: 'invalid cmap format 0 length' };
	            }
	            else if (format === 12 || format === 13) {
	                if (sub + 16 > end)
	                    return { ok: false, reason: 'invalid cmap format 12/13 length' };
	                const len = readSfntU32(bytes, sub + 4);
	                if (len < 16 || sub + len > end)
	                    return { ok: false, reason: 'invalid cmap format 12/13 length' };
	            }
	        }
	        return { ok: true };
	    }
    function parseToUnicodeCMap(cmapText) {
        // Determine bytes-per-char from codespace ranges (default 1)
        let bytesPerChar = 1;
        const csr = /begincodespacerange([\s\S]*?)endcodespacerange/gm;
        let m;
        while ((m = csr.exec(cmapText))) {
            const body = m[1];
            const lines = body.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g) || [];
            for (const ln of lines) {
                const mm = ln.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/);
                if (!mm)
                    continue;
                bytesPerChar = Math.max(bytesPerChar, Math.ceil(mm[1].length / 2));
            }
        }
        const map = Object.create(null);
        function hexToCode(hex) { return parseInt(hex, 16); }
        function hexToUnicodeString(hex) {
            var _a;
            // interpret as big-endian UTF-16 code units
            const bytes = ((_a = hex.match(/../g)) === null || _a === void 0 ? void 0 : _a.map(h => parseInt(h, 16))) || [];
            let s = '';
            for (let i = 0; i < bytes.length; i += 2) {
                const u = ((bytes[i] << 8) | (bytes[i + 1] || 0)) >>> 0;
                if (u)
                    s += String.fromCharCode(u);
            }
            return s;
        }
        // bfchar: explicit mappings. Scan with a global regex rather than
        // splitting on newlines — some generators emit every entry on one line.
        const bfchar = /beginbfchar([\s\S]*?)endbfchar/gm;
        while ((m = bfchar.exec(cmapText))) {
            const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
            let pm;
            while ((pm = pairRe.exec(m[1]))) {
                map[hexToCode(pm[1])] = hexToUnicodeString(pm[2]);
            }
        }
        // bfrange: ranges or explicit lists
        const bfrange = /beginbfrange([\s\S]*?)endbfrange/gm;
        while ((m = bfrange.exec(cmapText))) {
            const entryRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g;
            let em;
            while ((em = entryRe.exec(m[1]))) {
                const s = hexToCode(em[1]), e = hexToCode(em[2]);
                if (em[3] != null) {
                    // form: <start> <end> <dstStart>
                    const dst0Hex = em[3];
                    // sequential mapping only when dst0 looks like one UTF-16 unit
                    if (dst0Hex.length === 4) {
                        const dst0 = hexToCode(dst0Hex);
                        for (let c = s; c <= e; c++)
                            map[c] = String.fromCharCode(dst0 + (c - s));
                    }
                    else {
                        // fallback: treat like bfchar for start only
                        map[s] = hexToUnicodeString(dst0Hex);
                    }
                }
                else {
                    // form: <start> <end> [ <d1> <d2> ... ]
                    const list = (em[4] || '').match(/<([0-9A-Fa-f]+)>/g) || [];
                    for (let i = 0; i < list.length && s + i <= e; i++) {
                        const h = list[i].slice(1, -1);
                        map[s + i] = hexToUnicodeString(h);
                    }
                }
            }
        }
        return { map, bytesPerChar };
    }
    function parseCIDCMap(cmapText) {
        let bytesPerChar = 1;
        const csr = /begincodespacerange([\s\S]*?)endcodespacerange/gm;
        let m;
        while ((m = csr.exec(cmapText))) {
            const body = m[1];
            const lines = body.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g) || [];
            for (const ln of lines) {
                const mm = ln.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/);
                if (!mm)
                    continue;
                bytesPerChar = Math.max(bytesPerChar, Math.ceil(mm[1].length / 2));
            }
        }
        const map = new Map();
        function hexToCode(hex) { return parseInt(hex, 16); }
        const cidchar = /begincidchar([\s\S]*?)endcidchar/gm;
        while ((m = cidchar.exec(cmapText))) {
            const lines = m[1].split(/\r?\n/);
            for (const ln of lines) {
                let mm = ln.match(/<([0-9A-Fa-f]+)>\s+(\d+)/);
                if (mm) {
                    const src = hexToCode(mm[1]);
                    const cid = parseInt(mm[2], 10);
                    if (Number.isFinite(src) && Number.isFinite(cid))
                        map.set(src, cid);
                    continue;
                }
                mm = ln.match(/<([0-9A-Fa-f]+)>\s+<([0-9A-Fa-f]+)>/);
                if (mm) {
                    const src = hexToCode(mm[1]);
                    const cid = hexToCode(mm[2]);
                    if (Number.isFinite(src) && Number.isFinite(cid))
                        map.set(src, cid);
                }
            }
        }
        const cidrange = /begincidrange([\s\S]*?)endcidrange/gm;
        while ((m = cidrange.exec(cmapText))) {
            const lines = m[1].split(/\r?\n/);
            for (const ln of lines) {
                let mm = ln.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s+(\d+)/);
                if (mm) {
                    const start = hexToCode(mm[1]);
                    const end = hexToCode(mm[2]);
                    const cidStart = parseInt(mm[3], 10);
                    if (Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(cidStart)) {
                        for (let c = start; c <= end; c++) {
                            map.set(c, cidStart + (c - start));
                        }
                    }
                    continue;
                }
                mm = ln.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s+<([0-9A-Fa-f]+)>/);
                if (mm) {
                    const start = hexToCode(mm[1]);
                    const end = hexToCode(mm[2]);
                    const cidStart = hexToCode(mm[3]);
                    if (Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(cidStart)) {
                        for (let c = start; c <= end; c++) {
                            map.set(c, cidStart + (c - start));
                        }
                    }
                }
            }
        }
        return { map, bytesPerChar };
    }
    const installedFonts = new Set();
    // Fonts discovered during display rendering are queued here and installed later when edit mode activates.
    const _pendingFontInstalls = new Map(); // key -> {cssFamily, bytes, style, weight, cmapPairs}
    async function installEmbeddedFontCss(fontFamily, ttfBytes, style = 'normal', weight = '400', opts = {}) {
        if (!fontFamily || !ttfBytes)
            return;
        console.log(`[FontInstall] installEmbeddedFontCss called: family="${fontFamily}" style=${style} weight=${weight} bytesLen=${ttfBytes instanceof Uint8Array ? ttfBytes.length : (typeof ttfBytes === 'string' ? ttfBytes.length : '?')} cmapPairs=${opts.cmapPairs ? opts.cmapPairs.length : 'null'}`);

        // Convert ttfBytes to Uint8Array if needed
        let bytes;
        if (ttfBytes instanceof Uint8Array) {
            bytes = ttfBytes;
        } else if (typeof ttfBytes === 'string') {
            // Convert latin1 string to Uint8Array
            bytes = latin1ToUint8(ttfBytes);
        } else {
            debugInfo.push(`[FontCache] Invalid font bytes for ${fontFamily}`);
            return;
        }

        if (!bytes || bytes.length === 0) {
            debugInfo.push(`[FontCache] Empty font bytes for ${fontFamily}`);
            return;
        }

        const primary = String(fontFamily || '').trim();
        if (!primary)
            return;
        const normalized = primary.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
        const families = new Set([primary]);
        if (normalized && normalized !== primary)
            families.add(normalized);

        // Use browser FontFace API to install the font
        if (typeof FontFace === 'function' && document.fonts) {
            const fontBytes = bytes instanceof Uint8Array ? bytes : latin1ToUint8(bytes);
            const directBuffer = fontBytes.buffer.slice(fontBytes.byteOffset, fontBytes.byteOffset + fontBytes.byteLength);
            const directOk = (() => {
                const cmapStatus = validateSfntCmapTable(fontBytes);
                if (!cmapStatus.ok) return false;
                if (sfntHasTable(fontBytes, 'OS/2') === false) return false;
                return true;
            })();
            // KeyFont conversion is expensive — run it at most once per font, not once per family name.
            let _keyfontConverted = null;
            const getKeyfontConverted = async (firstFamily) => {
                if (_keyfontConverted !== null) return _keyfontConverted;
                if (typeof window.keyfontConvertFontBytes !== 'function') return (_keyfontConverted = false);
                console.log(`[FontCache] Calling KeyFont with ${fontBytes.length} bytes...`);
                try {
                    const result = await window.keyfontConvertFontBytes(fontBytes, {
                        targetFormat: 'otf', inputFormat: 'ttf',
                        fileName: `${firstFamily}.ttf`, cmapPairs: opts.cmapPairs || null
                    });
                    console.log(`[FontCache] KeyFont conversion completed - hasBytes:`, !!(result && result.bytes), 'length:', result && result.bytes ? result.bytes.length : 0);
                    _keyfontConverted = (result && result.bytes) ? result : false;
                } catch (e) {
                    console.error(`[FontCache] KeyFont conversion error:`, e);
                    _keyfontConverted = false;
                }
                return _keyfontConverted;
            };
            for (const family of families) {
                const key = `${family}|${style}|${weight}`;
                if (installedFonts.has(key))
                    continue;

                try {
                    let installed = false;
                    if (directOk) {
                        try {
                            const fontFace = new FontFace(family, directBuffer, { style, weight });
                            await fontFace.load();
                            document.fonts.add(fontFace);
                            installedFonts.add(key);
                            const msg = `[FontCache] ✓ Installed browser font ${family} (${style}/${weight}, ${fontBytes.length} bytes)`;
                            debugInfo.push(msg);
                            console.log(msg);
                            installed = true;
                        } catch (_directErr) {
                            // Pre-checks passed but browser rejected the font (misaligned tables etc.)
                            // Fall through to KeyFont conversion below.
                        }
                    }
                    if (!installed) {
                        // Either directOk was false (known bad) or direct load failed.
                        // Only attempt KeyFont conversion when caller explicitly opts in (edit mode).
                        if (opts.allowKeyFont) {
                            const converted = await getKeyfontConverted(family);
                            if (converted && converted.bytes) {
                                const buf = converted.bytes.buffer.slice(converted.bytes.byteOffset, converted.bytes.byteOffset + converted.bytes.byteLength);
                                const fontFace = new FontFace(family, buf, { style, weight });
                                await fontFace.load();
                                document.fonts.add(fontFace);
                                installedFonts.add(key);
                                const msg = `[FontCache] ✓ Installed browser font ${family} (${converted.bytes.length} bytes, KeyFont)`;
                                debugInfo.push(msg);
                                console.log(msg);
                            } else {
                                throw new Error('KeyFont unavailable or produced no bytes');
                            }
                        } else {
                            throw new Error('Direct install failed; KeyFont not allowed outside edit mode');
                        }
                    }
                } catch (err) {
                    const msg = `[FontCache] ✗ Failed to install font ${family}: ${err.message}`;
                    debugInfo.push(msg);
                    console.error(msg);
                }
            }
        } else {
            debugInfo.push(`[FontCache] FontFace API not available for ${primary}`);
        }
    }
    function parseEncodingDifferences(dictStr) {
        const diffIdx = dictStr.indexOf('/Differences');
        if (diffIdx === -1)
            return null;
        const start = dictStr.indexOf('[', diffIdx);
        if (start === -1)
            return null;
        let depth = 0;
        let end = -1;
        for (let i = start; i < dictStr.length; i++) {
            const ch = dictStr[i];
            if (ch === '[')
                depth++;
            else if (ch === ']') {
                depth--;
                if (depth === 0) {
                    end = i;
                    break;
                }
            }
        }
        if (end === -1)
            return null;
        const body = dictStr.slice(start + 1, end);
        const diffs = {};
        let currentCode = 0;
        const tokenRe = /(\/[^\s\[\]]+)|(-?\d+)/g;
        let match;
        while ((match = tokenRe.exec(body))) {
            if (match[1]) {
                diffs[currentCode++] = match[1].slice(1);
            }
            else if (match[2]) {
                const value = parseInt(match[2], 10);
                if (Number.isFinite(value))
                    currentCode = value;
            }
        }
        return Object.keys(diffs).length ? diffs : null;
    }
    function parseEncodingDict(dictStr) {
        if (!dictStr)
            return {};
        // PDF name objects are delimited by '/', so whitespace is optional in
        // normalized dictionaries such as /BaseEncoding/MacRomanEncoding.
        const baseMatch = dictStr.match(/\/BaseEncoding\s*\/([A-Za-z0-9]+)/);
        const differences = parseEncodingDifferences(dictStr);
        return {
            baseEncoding: baseMatch ? baseMatch[1] : undefined,
            differences
        };
    }
    function parseNumericArray(body) {
        if (!body)
            return [];
        // Support all PDF number forms, including leading-dot decimals like ".001"
        // used in Type3 FontMatrix entries.
        const matches = String(body).match(/-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
        if (!matches)
            return [];
        return matches
            .map((value) => parseFloat(value))
            .filter((num) => Number.isFinite(num));
    }
    async function extractSimpleFontMetrics(fontDictStr, descDictStr) {
        const result = { firstChar: null, lastChar: null, widths: null, missingWidth: null };
        if (!fontDictStr)
            return result;
        const fcMatch = fontDictStr.match(/\/FirstChar\s+(-?\d+)/);
        if (fcMatch) {
            const val = parseInt(fcMatch[1], 10);
            if (Number.isFinite(val))
                result.firstChar = val;
        }
        const lcMatch = fontDictStr.match(/\/LastChar\s+(-?\d+)/);
        if (lcMatch) {
            const val = parseInt(lcMatch[1], 10);
            if (Number.isFinite(val))
                result.lastChar = val;
        }
        const widths = new Map();
        const inlineMatch = fontDictStr.match(/\/Widths\s*\[([\s\S]*?)\]/);
        let widthValues = inlineMatch ? parseNumericArray(inlineMatch[1]) : [];
        if (!widthValues.length) {
            const refMatch = fontDictStr.match(/\/Widths\s+(\d+)\s+(\d+)\s+R/);
            if (refMatch) {
                const num = parseInt(refMatch[1], 10);
                const gen = parseInt(refMatch[2], 10);
                if (Number.isFinite(num)) {
                    const refObj = await getObjectByKey(`${num} ${Number.isFinite(gen) ? gen : 0}`);
                    const raw = (refObj === null || refObj === void 0 ? void 0 : refObj.dict) || (refObj === null || refObj === void 0 ? void 0 : refObj.raw) || '';
                    const arrMatch = raw.match(/\[([\s\S]*?)\]/);
                    if (arrMatch)
                        widthValues = parseNumericArray(arrMatch[1]);
                }
            }
        }
        if (widthValues.length && result.firstChar != null) {
            for (let i = 0; i < widthValues.length; i++) {
                const code = result.firstChar + i;
                const width = widthValues[i];
                if (Number.isFinite(width))
                    widths.set(code, width);
            }
            if (widths.size)
                result.widths = widths;
        }
        const missingMatch = descDictStr && descDictStr.match(/\/MissingWidth\s+(-?\d+(?:\.\d+)?)/);
        if (missingMatch) {
            const val = parseFloat(missingMatch[1]);
            if (Number.isFinite(val))
                result.missingWidth = val;
        }
        return result;
    }
    // Return the full balanced "<< ... >>" substring at/after fromIdx (delimiters
    // included, nested dicts respected), or null.
    function extractDictSpan(src, fromIdx) {
        if (typeof src !== 'string') return null;
        const open = src.indexOf('<<', Math.max(0, fromIdx | 0));
        if (open === -1) return null;
        let depth = 0;
        for (let i = open; i < src.length - 1; i++) {
            if (src[i] === '<' && src[i + 1] === '<') { depth++; i++; continue; }
            if (src[i] === '>' && src[i + 1] === '>') { depth--; i++; if (depth === 0) return src.slice(open, i + 1); }
        }
        return null;
    }
    function extractBracketBody(src, openIdx) {
        let depth = 0;
        let start = -1;
        for (let i = openIdx; i < src.length; i++) {
            const ch = src[i];
            if (ch === '[') {
                if (depth === 0)
                    start = i + 1;
                depth++;
                continue;
            }
            if (ch === ']') {
                depth--;
                if (depth === 0 && start !== -1) {
                    return src.slice(start, i);
                }
            }
        }
        return null;
    }
    async function fetchDescendantFontDicts(fontBody) {
        const bodies = [];
        if (typeof fontBody !== 'string' || !fontBody.includes('/DescendantFonts'))
            return bodies;
        const descIdx = fontBody.indexOf('/DescendantFonts');
        if (descIdx === -1)
            return bodies;

        let arrayBody = null;
        const arrayStart = fontBody.indexOf('[', descIdx);
        if (arrayStart !== -1) {
            arrayBody = extractBracketBody(fontBody, arrayStart);
        }
        else {
            const refMatch = fontBody.slice(descIdx).match(/\/DescendantFonts\s+(\d+)\s+(\d+)\s+R/);
            if (refMatch) {
                const objNum = parseInt(refMatch[1], 10);
                const objGen = parseInt(refMatch[2], 10);
                if (Number.isFinite(objNum)) {
                    const refObj = await getObjectByKey(`${objNum} ${Number.isFinite(objGen) ? objGen : 0}`);
                    if (refObj) {
                        const raw = (refObj.dict || refObj.raw || '');
                        const refArrayStart = raw.indexOf('[');
                        if (refArrayStart !== -1) {
                            arrayBody = extractBracketBody(raw, refArrayStart);
                        }
                        else if (/^\s*\[.*\]\s*$/.test(raw)) {
                            arrayBody = raw.replace(/^\s*\[|\]\s*$/g, '');
                        }
                    }
                }
            }
        }

        if (!arrayBody)
            return bodies;
        // Inline descendant font dict(s): /DescendantFonts [ << ... >> ]. Matching
        // "N 0 R" against an inline body would wrongly capture the descendant's OWN
        // inner refs (Ordering/FontFile2/W/…) instead of the descendant, discarding
        // the real dict — and with it the embedded font program. Pull the inline
        // dict(s) out directly.
        if (arrayBody.includes('<<')) {
            let cursor = arrayBody.indexOf('<<');
            while (cursor !== -1) {
                const span = extractDictSpan(arrayBody, cursor);
                if (!span) break;
                bodies.push(span);
                cursor = arrayBody.indexOf('<<', cursor + span.length);
            }
            if (bodies.length) return bodies;
        }
        const refs = arrayBody.match(/(\d+)\s+(\d+)\s+R/g) || [];
        for (const ref of refs) {
            const parts = ref.trim().split(/\s+/);
            const num = parseInt(parts[0] || '', 10);
            const gen = parseInt(parts[1] || '', 10);
            if (!Number.isFinite(num) || num < 0)
                continue;
            const obj = await getObjectByKey(`${num} ${Number.isFinite(gen) ? gen : 0}`);
            if ((obj === null || obj === void 0 ? void 0 : obj.dict) || (obj === null || obj === void 0 ? void 0 : obj.raw)) {
                bodies.push(obj.dict || obj.raw || '');
            }
        }
        return bodies;
    }
    async function extractCidToGidMap(fontBodies) {
        if (!Array.isArray(fontBodies) || fontBodies.length === 0) {
            return { map: null, isIdentity: true };
        }
        for (const body of fontBodies) {
            if (!body)
                continue;
            const identityMatch = body.match(/\/CIDToGIDMap\s+\/([^\s]+)/);
            if (identityMatch) {
                if (/Identity/i.test(identityMatch[1] || '')) {
                    return { map: null, isIdentity: true };
                }
            }
            const refMatch = body.match(/\/CIDToGIDMap\s+(\d+)\s+(\d+)\s+R/);
            if (refMatch) {
                const objNum = +refMatch[1];
                const objGen = +refMatch[2];
                const mapObj = await getObjectByKey(`${objNum} ${objGen}`);
                if (!mapObj)
                    continue;
                if (!mapObj.processed) {
                    await extractAndDecodeStream(mapObj, fileBytes, fileTextRaw);
                    mapObj.processed = true;
                }
                let bytes = null;
                if (mapObj._decodedBytes instanceof Uint8Array) {
                    bytes = mapObj._decodedBytes;
                }
                else if (typeof mapObj.decoded === 'string') {
                    bytes = latin1ToUint8(mapObj.decoded);
                }
                if (!(bytes === null || bytes === void 0 ? void 0 : bytes.length) || bytes.length < 2)
                    continue;
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const count = Math.floor(bytes.length / 2);
                const map = new Uint16Array(count);
                for (let i = 0; i < count; i++) {
                    map[i] = view.getUint16(i * 2, false);
                }
                return { map, isIdentity: false };
            }
        }
        return { map: null, isIdentity: true };
    }
    function isCFFLike(bytes) {
        if (typeof window !== 'undefined' && typeof window.isCFFLike === 'function' && window.isCFFLike !== isCFFLike) {
            return window.isCFFLike(bytes);
        }
        if (typeof globalThis !== 'undefined' && typeof globalThis.isCFFLike === 'function' && globalThis.isCFFLike !== isCFFLike) {
            return globalThis.isCFFLike(bytes);
        }
        return bytes instanceof Uint8Array && bytes.length >= 2 && bytes[0] === 0x01 && bytes[1] === 0x00;
    }
    function detectOpenTypeOutlineKind(bytes) {
        if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
            return null;
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const sfntVersion = view.getUint32(0, false);
        const tag = String.fromCharCode((sfntVersion >> 24) & 255, (sfntVersion >> 16) & 255, (sfntVersion >> 8) & 255, sfntVersion & 255);
        const isSfnt = sfntVersion === 0x00010000 || tag === 'OTTO' || tag === 'true' || tag === 'typ1';
        if (!isSfnt)
            return null;
        const numTables = view.getUint16(4, false);
        let hasCFF = false;
        let hasGlyf = false;
        for (let i = 0; i < numTables; i++) {
            const off = 12 + i * 16;
            if (off + 16 > bytes.length)
                break;
            const t = view.getUint32(off, false);
            const tStr = String.fromCharCode((t >> 24) & 255, (t >> 16) & 255, (t >> 8) & 255, t & 255);
            if (tStr === 'CFF ' || tStr === 'CFF2')
                hasCFF = true;
            if (tStr === 'glyf')
                hasGlyf = true;
        }
        if (hasCFF)
            return 'otf-cff';
        if (hasGlyf)
            return 'ttf';
        return 'ttf';
    }
    function extractCFFTableFromOpenTypeBytes(bytes) {
        if (typeof window !== 'undefined' && typeof window.extractCFFTableFromOpenTypeBytes === 'function' && window.extractCFFTableFromOpenTypeBytes !== extractCFFTableFromOpenTypeBytes) {
            return window.extractCFFTableFromOpenTypeBytes(bytes);
        }
        if (typeof globalThis !== 'undefined' && typeof globalThis.extractCFFTableFromOpenTypeBytes === 'function' && globalThis.extractCFFTableFromOpenTypeBytes !== extractCFFTableFromOpenTypeBytes) {
            return globalThis.extractCFFTableFromOpenTypeBytes(bytes);
        }
        if (!(bytes instanceof Uint8Array) || bytes.length < 24)
            return null;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const numTables = view.getUint16(4, false);
        for (let i = 0; i < numTables; i++) {
            const off = 12 + i * 16;
            if (off + 16 > bytes.length)
                break;
            const tag = view.getUint32(off, false);
            const tagStr = String.fromCharCode((tag >> 24) & 255, (tag >> 16) & 255, (tag >> 8) & 255, tag & 255);
            if (tagStr === 'CFF ' || tagStr === 'CFF2') {
                const tableOffset = view.getUint32(off + 8, false);
                const tableLength = view.getUint32(off + 12, false);
                if (tableOffset + tableLength <= bytes.length) {
                    return bytes.slice(tableOffset, tableOffset + tableLength);
                }
            }
        }
        return null;
    }
    const __pdfMainTables = ((typeof globalThis !== 'undefined' && globalThis.__PDF_MAIN_TABLES) ||
        (typeof window !== 'undefined' && window.__PDF_MAIN_TABLES) || null);
    if (!__pdfMainTables) {
        throw new Error('Main tables missing (expected dist/editor/core/table-map.js)');
    }
    const { STANDARD_ADOBE_FONT_PATHS, ZAPF_DINGBATS_MAP, TYPE1_CHAR_NAME_MAP } = __pdfMainTables;
    const STANDARD_ENCODING_NAMES = (typeof window !== 'undefined' && window.STANDARD_ENCODING_NAMES) || [];
    const SYMBOL_BUILTIN_MAP = (() => {
        const map = [];
        Object.assign(map, {
            0x20: ' ',
            0x41: 'Α', 0x42: 'Β', 0x43: 'Χ', 0x44: 'Δ', 0x45: 'Ε', 0x46: 'Φ', 0x47: 'Γ',
            0x48: 'Η', 0x49: 'Ι', 0x4A: 'ϑ', 0x4B: 'Κ', 0x4C: 'Λ', 0x4D: 'Μ', 0x4E: 'Ν',
            0x4F: 'Ο', 0x50: 'Π', 0x51: 'Θ', 0x52: 'Ρ', 0x53: 'Σ', 0x54: 'Τ', 0x55: 'Υ',
            0x56: 'ς', 0x57: 'Ω', 0x58: 'Ξ', 0x59: 'Ψ', 0x5A: 'Ζ',
            0x61: 'α', 0x62: 'β', 0x63: 'χ', 0x64: 'δ', 0x65: 'ε', 0x66: 'φ', 0x67: 'γ',
            0x68: 'η', 0x69: 'ι', 0x6A: 'ϕ', 0x6B: 'κ', 0x6C: 'λ', 0x6D: 'μ', 0x6E: 'ν',
            0x6F: 'ο', 0x70: 'π', 0x71: 'θ', 0x72: 'ρ', 0x73: 'σ', 0x74: 'τ', 0x75: 'υ',
            0x76: 'ϖ', 0x77: 'ω', 0x78: 'ξ', 0x79: 'ψ', 0x7A: 'ζ'
        });
        return map;
    })();
    // MacExpertEncoding (ISO 32000-2:2020 Annex D Table D.4). Two views:
    //  - MACEXPERT_GLYPH_NAMES: code -> glyph NAME (Asmall, zerooldstyle, ...) sourced
    //    from window.MACEXPERT_ENCODING (font-manager.js). The render path resolves
    //    these expert glyph names directly against the font's own charstrings.
    //  - MACEXPERT_TO_UNICODE: code -> Unicode for the codes with an unambiguous
    //    Unicode equivalent (old-style/superior/inferior figures, fractions, ff/fi/fl
    //    ligatures, punctuation) so text extraction is sensible. Small-caps have no
    //    Unicode small-cap letters, so those are left to name-based glyph lookup.
    const MACEXPERT_GLYPH_NAMES = (typeof window !== 'undefined' && window.MACEXPERT_ENCODING) || [];
    const MACEXPERT_TO_UNICODE = {32:0x20,33:0x21,36:0x24,37:0x24,44:0x2c,45:0x2d,46:0x2e,47:0x2044,48:0x30,49:0x31,50:0x32,51:0x33,52:0x34,53:0x35,54:0x36,55:0x37,56:0x38,57:0x39,58:0x3a,59:0x3b,71:0xbc,72:0xbd,73:0xbe,78:0x2153,79:0x2154,86:0xfb00,87:0xfb01,88:0xfb02,89:0xfb03,90:0xfb04,124:0x31,161:0x2078,162:0x2084,163:0x2083,164:0x2086,165:0x2088,166:0x2087,170:0x2082,176:0x2085,187:0x2089,188:0x2080,193:0x2081,208:0x2012,218:0xb9,219:0xb2,220:0xb3,221:0x2074,222:0x2075,223:0x2076,224:0x2077,225:0x2079,226:0x2070};
    // Bump cache to ensure updated metric-compatible standard fonts (Nimbus Roman etc.) are picked up
    const STANDARD_FONT_CACHE_NAME = 'pdf-standard-fonts-v2';
    const standardFontPromises = new Map();
    let standardFontCachePromise = null;
    let standardFontPrefetchPromise = null;
    function normalizeFontBaseName(name) {
        return String(name || '').replace(/^[A-Z]{6}\+/, '');
    }
    function resolveStandardAdobeAlias(name) {
        const normalized = normalizeFontBaseName(name);
        if (STANDARD_ADOBE_FONT_PATHS[normalized])
            return normalized;
        if (/^NimbusRomNo9L-Regu$/i.test(normalized))
            return 'Times-Roman';
        if (/^NimbusRomNo9L-Medi$/i.test(normalized))
            return 'Times-Bold';
        if (/^NimbusRomNo9L-ReguItal$/i.test(normalized) || /^NimbusRomNo9L-Regu-Slant/i.test(normalized))
            return 'Times-Italic';
        if (/^NimbusRomNo9L-MediItal$/i.test(normalized))
            return 'Times-BoldItalic';
        return STANDARD_ADOBE_FONT_PATHS[normalized] ? normalized : null;
    }
    function getBundledBaseFontMapping(name) {
        const normalized = normalizeFontBaseName(name);
        if (/^(CMR|CMSY|CMMI|CMTT)\d+$/i.test(normalized))
            return normalized;
        if (/zapfdingbats|dingbats/i.test(normalized))
            return 'Levibats';
        if (/symbol/i.test(normalized))
            return 'LeviSymbol';
        if (/courier|mono|typewriter/i.test(normalized))
            return 'CourierPrime';
        if (/times|roman|serif/i.test(normalized))
            return 'Tinos';
        if (/arial|helvetica|sans/i.test(normalized))
            return 'Arimo';
        return null;
    }
    async function ensureStandardFontCache() {
        if (typeof caches === 'undefined')
            return null;
        if (!standardFontCachePromise) {
            standardFontCachePromise = caches.open(STANDARD_FONT_CACHE_NAME).catch(err => {
                debugInfo.push(`[FontCache] Cache storage unavailable: ${err && err.message ? err.message : err}`);
                return null;
            });
        }
        return standardFontCachePromise;
    }
    async function readStandardFontFromCache(fontPath) {
        const cache = await ensureStandardFontCache();
        if (!cache)
            return null;
        try {
            const cached = await cache.match(fontPath);
            if (cached) {
                const buf = await cached.arrayBuffer();
                return new Uint8Array(buf);
            }
        }
        catch (err) {
            debugInfo.push(`[FontCache] Cache read failed for ${fontPath}: ${err && err.message ? err.message : err}`);
        }
        return null;
    }
    async function loadStandardAdobeFont(baseName) {
        const normalized = normalizeFontBaseName(baseName);
        const fontPath = STANDARD_ADOBE_FONT_PATHS[normalized];
        if (!fontPath)
            return null;
        if (!standardFontPromises.has(normalized)) {
            const loader = (async () => {
                const cached = await readStandardFontFromCache(fontPath);
                if (cached instanceof Uint8Array && cached.length) {
                    return cached;
                }
                if (typeof fetch !== 'function') {
                    debugInfo.push(`[FontCache] fetch API unavailable; cannot load standard font ${normalized}.`);
                    return null;
                }
                try {
                    const resp = await fetch(fontPath);
                    if (!resp.ok) {
                        throw new Error(`HTTP ${resp.status}`);
                    }
                    const cache = await ensureStandardFontCache();
                    if (cache) {
                        try {
                            await cache.put(fontPath, resp.clone());
                        }
                        catch (err) {
                            debugInfo.push(`[FontCache] Failed to cache ${normalized}: ${err && err.message ? err.message : err}`);
                        }
                    }
                    const buf = await resp.arrayBuffer();
                    return new Uint8Array(buf);
                }
                catch (err) {
                    debugInfo.push(`[FontCache] Failed to load standard font ${normalized}: ${err && err.message ? err.message : err}`);
                    return null;
                }
            })();
            standardFontPromises.set(normalized, loader);
        }
        const bytes = await standardFontPromises.get(normalized);
        return bytes ? bytes.slice() : null;
    }
    async function prefetchStandardFonts() {
        if (standardFontPrefetchPromise)
            return standardFontPrefetchPromise;
        const fontNames = Object.keys(STANDARD_ADOBE_FONT_PATHS);
        standardFontPrefetchPromise = (async () => {
            let ok = 0;
            await Promise.all(fontNames.map(async (name) => {
                const bytes = await loadStandardAdobeFont(name);
                if (bytes instanceof Uint8Array && bytes.length)
                    ok++;
            }));
            if (ok) {
                debugInfo.push(`[FontCache] Prefetched ${ok}/${fontNames.length} standard fonts for offline use.`);
            }
            else {
                debugInfo.push('[FontCache] Prefetch skipped: no standard fonts were cached.');
            }
        })().catch(err => debugInfo.push(`[FontCache] Prefetch error: ${err && err.message ? err.message : err}`));
        return standardFontPrefetchPromise;
    }
    function collectReferencedFontKeys(content) {
        const keys = new Set();
        if (typeof content !== 'string' || !content.length) {
            return keys;
        }
        const fontOpRe = /\/([A-Za-z0-9_.+\-]+)\s+[-+]?(?:\d+\.?\d*|\.\d+)\s+Tf\b/g;
        let match;
        while ((match = fontOpRe.exec(content))) {
            if (match[1]) {
                keys.add(match[1]);
            }
        }
        return keys;
    }
    function extractNamedPdfResourceValue(dictText, resourceName) {
        const text = String(dictText || '');
        const idx = text.search(new RegExp(`/${resourceName}\\b`));
        if (idx < 0)
            return '';
        let pos = idx + resourceName.length + 1;
        while (pos < text.length && /\s/.test(text[pos]))
            pos++;
        if (text.startsWith('<<', pos)) {
            return extractTopLevelDict(text.slice(pos));
        }
        if (text[pos] === '[') {
            const body = extractBracketBody(text, pos);
            return body != null ? `[${body}]` : '';
        }
        const ref = text.slice(pos).match(/^(\d+)\s+(\d+)\s+R\b/);
        if (ref)
            return ref[0];
        return '';
    }
    // --- Replace your cacheFontsFromResources with this ---
    async function cacheFontsFromResources(resourcesDict, pageKey, fontFilter = null) {
        var _j, _k, _l, _m;
        const fontFilterSet = fontFilter instanceof Set && fontFilter.size ? fontFilter : null;
        // Track CFF global subroutines (needed across fonts sharing the same file)
        let globalSubrTokens = {};
        let globalSubrBias = 0;
        // Normalize input to the balanced Resources dictionary body ("<< ... >>")
        let resBody = resourcesDict || '';
        // If /Resources is an indirect reference (common for Form XObjects), load it first
        const resRef = resBody.match(/\/Resources\s+(\d+)\s+(\d+)\s+R/);
        if (resRef && !/\/Resources\s*<</.test(resBody)) {
            const rKey = `${resRef[1]} ${resRef[2]}`;
            const resObj = await getObjectByKey(rKey);
            if (resObj) {
                resBody = resObj.dict || resObj.raw || resBody;
                debugInfo.push(`[FontCache] /Resources is indirect -> using dict of ${rKey}: ${resBody}`);
            }
        }
        if (/\/Resources\b/.test(resBody)) {
            // Find the first '<<' after '/Resources' and extract a balanced dict
            const idx = resBody.indexOf('<<', resBody.indexOf('/Resources'));
            if (idx !== -1)
                resBody = extractTopLevelDict(resBody.slice(idx));
        }
        if (!resBody.trim().startsWith('<<')) {
            // It might be an indirect reference or other form; keep as-is for logging
        }
        debugInfo.push(`[FontCache] Raw /Resources dictionary for page ${pageKey}: ${resBody}`);
        // Accept: <<.../Font ...>>, <...R>, [ ... R ], OR plain " /Font 4 0 R ".
        // Use balanced dictionary extraction for inline /Font dictionaries;
        // a regex stops at the first nested ">>" and drops later fonts.
        const fontValue = extractNamedPdfResourceValue(resBody, 'Font');
        if (!fontValue) {
            debugInfo.push(`[FontCache] No /Font dictionary found in /Resources for page ${pageKey}`);
            return new Map(fontCache);
        }
        let fontContainer = fontValue || '';
        // If /Font is an indirect ref, load its dict
        const refOnly = fontContainer.trim().match(/^(\d+)\s+(\d+)\s+R$/);
        if (refOnly) {
            const objNum = +refOnly[1], genNum = +refOnly[2];
            const fontDictObj = await getObjectByKey(`${objNum} ${genNum}`);
            if (!fontDictObj) {
                debugInfo.push(`[FontCache] /Font ref ${objNum} ${genNum} not found for page ${pageKey}`);
                return new Map(fontCache);
            }
            fontContainer = fontDictObj.dict || '';
            debugInfo.push(`[FontCache] /Font is indirect -> using dict of ${objNum} ${genNum}: ${fontContainer}`);
        }
        // Entries can be inline dict OR <…R> OR plain "4 0 R"
        const entryRe = /\/([A-Za-z0-9_\.\-\+]+)\s*(?:(<<[\s\S]*?>>)|(\d+)\s+(\d+)\s+R)/g;
        let m, found = 0;
        while ((m = entryRe.exec(fontContainer))) {
            const fontKey = m[1];
            if (fontFilterSet && !fontFilterSet.has(fontKey)) {
                continue;
            }
            const inlineBody = m[2];
            const refNum = m[3] ? +m[3] : null;
            const refGen = m[4] ? +m[4] : null;
            let fontBody = '';
            if (inlineBody) {
                fontBody = inlineBody;
            }
            else if (refNum !== null) {
                const fObj = await getObjectByKey(`${refNum} ${refGen}`);
                if (!fObj) {
                    debugInfo.push(`[FontCache] Font object ${refNum} ${refGen} not found for ${fontKey} in page ${pageKey}`);
                    continue;
                }
                // Some complex dictionaries (notably Type3 with nested dicts) can be
                // truncated in the parsed `dict` view; prefer fuller raw text when present.
                const dictText = (fObj === null || fObj === void 0 ? void 0 : fObj.dict) || '';
                const rawText = (fObj === null || fObj === void 0 ? void 0 : fObj.raw) || '';
                fontBody = (rawText && rawText.length > dictText.length) ? rawText : (dictText || rawText || '');
            }
            else {
                continue;
            }
            found++;
            const fontRefKey = refNum !== null ? `${refNum} ${refGen}` : null;
            if (fontRefKey && fontEntryByRef.has(fontRefKey)) {
                fontCache.set(fontKey, fontEntryByRef.get(fontRefKey));
                continue;
            }
            const subtype = (fontBody.match(/\/Subtype\s*\/(\w+)/) || [])[1] || 'Unknown';
            const isComposite = subtype === 'Type0';
            const descendantFontDicts = subtype === 'Type0' ? await fetchDescendantFontDicts(fontBody) : [];
            // For CIDFonts, search descendants first (they have the authoritative /W array)
            const fontBodiesToSearch = [...descendantFontDicts, fontBody];
            // CIDSystemInfo /Ordering (e.g. Japan1/GB1/CNS1/Korea1/KR): lets the
            // decoder fall back to Adobe's registry CID->Unicode tables when the
            // font ships no /ToUnicode and no reversible cmap (bare CID CFF).
            let cidOrdering = null;
            if (isComposite) {
                for (const body of fontBodiesToSearch) {
                    if (typeof body !== 'string') continue;
                    let csiBody = null;
                    const inline = body.match(/\/CIDSystemInfo\s*<<([\s\S]*?)>>/);
                    if (inline) csiBody = inline[1];
                    else {
                        const ref = body.match(/\/CIDSystemInfo\s+(\d+)\s+(\d+)\s+R/);
                        if (ref) {
                            try {
                                const csiObj = await getObjectByKey(`${parseInt(ref[1], 10)} ${parseInt(ref[2], 10)}`);
                                csiBody = (csiObj && (csiObj.dict || csiObj.raw)) || null;
                            } catch (_) { csiBody = null; }
                        }
                    }
                    const om = csiBody && String(csiBody).match(/\/Ordering\s*\(([^)]+)\)/);
                    if (om) { cidOrdering = om[1]; break; }
                }
            }
            const baseName = (fontBody.match(/\/BaseFont\s*\/([^\s/>]+)/) || [])[1] || fontKey;
            const normalizedBaseName = normalizeFontBaseName(baseName);
            let encoding = 'StandardEncoding';
            let encodingDifferences = null;
            let cidMap = null;
            let cidMapBytes = null;
            const encodingInlineDict = fontBody.match(/\/Encoding\s+(<<[\s\S]*?>>)/);
            const encodingRefMatch = encodingInlineDict ? null : fontBody.match(/\/Encoding\s+(\d+)\s+(\d+)\s+R/);
            const encodingNameMatch = (!encodingInlineDict && !encodingRefMatch) ? fontBody.match(/\/Encoding\s*\/([^\s/>]+)/) : null;
            if (encodingInlineDict) {
                if (isComposite) {
                    const cmapName = encodingInlineDict[1].match(/\/CMapName\s*\/([^\s]+)/);
                    if (cmapName)
                        encoding = cmapName[1];
                }
                else {
                    const parsedEnc = parseEncodingDict(encodingInlineDict[1]);
                    if (parsedEnc.baseEncoding)
                        encoding = parsedEnc.baseEncoding;
                    if (parsedEnc.differences)
                        encodingDifferences = parsedEnc.differences;
                }
            }
            else if (encodingRefMatch) {
                const encObj = await getObjectByKey(`${+encodingRefMatch[1]} ${+encodingRefMatch[2]}`);
                const encDict = (encObj === null || encObj === void 0 ? void 0 : encObj.dict) || (encObj === null || encObj === void 0 ? void 0 : encObj.raw) || '';
                if (isComposite) {
                    if (encObj && !encObj.processed) {
                        await extractAndDecodeStream(encObj, fileBytes, fileTextRaw);
                        encObj.processed = true;
                    }
                    if (encObj === null || encObj === void 0 ? void 0 : encObj.decoded) {
                        const parsed = parseCIDCMap(encObj.decoded);
                        cidMap = parsed.map;
                        cidMapBytes = parsed.bytesPerChar;
                        if (cidMap && cidMap.size > 0) {
                            const sampleEntries = Array.from(cidMap.entries()).slice(0, 5).map(([k, v]) => `${k}→${v}`).join(', ');
                            console.log(`[FontCache] Parsed CID map: ${cidMap.size} mappings, samples=[${sampleEntries}]`);
                        }
                    }
                    const cmapName = encDict.match(/\/CMapName\s*\/([^\s]+)/);
                    if (cmapName)
                        encoding = cmapName[1];
                }
                else if (encDict) {
                    const parsedEnc = parseEncodingDict(encDict);
                    if (parsedEnc.baseEncoding)
                        encoding = parsedEnc.baseEncoding;
                    if (parsedEnc.differences)
                        encodingDifferences = parsedEnc.differences;
                }
            }
            else if (encodingNameMatch) {
                encoding = encodingNameMatch[1];
                if (isComposite && /Identity-H/i.test(encoding)) {
                    cidMapBytes = 2;
                }
            }
            // Merged PDFs commonly contain the exact same embedded subset font
            // under many renumbered object refs, and sharing one parsed entry
            // across them is a real win. BUT six-letter subset tags are only
            // unique WITHIN a source file: merging many PDFs routinely yields
            // DIFFERENT subsets that happen to share a tag (two unrelated
            // "ABCDEF+Arial" programs). Keying reuse on name+subtype+encoding
            // alone then serves one page another page's glyph-incomplete program,
            // so its text silently vanishes — yet renders fine once that page is
            // extracted into its own document (no collision there). Fingerprint
            // the actual embedded FontFile bytes so only byte-identical programs
            // are ever shared; different programs can never collide.
            // __KP_FONT_FP_DEDUPE=false restores the legacy name-only key (kill
            // switch / A-B testing). Default on.
            const fpDedupe = typeof window === 'undefined' || window.__KP_FONT_FP_DEDUPE !== false;
            let embeddedFp = '';
            if (fpDedupe && /^[A-Z]{6}\+/.test(baseName)) {
                try {
                    let dRef = null;
                    for (const body of fontBodiesToSearch) {
                        const dm = String(body || '').match(/\/FontDescriptor\s+(\d+)\s+(\d+)\s+R/);
                        if (dm) { dRef = dm; break; }
                    }
                    if (dRef) {
                        const dObj = await getObjectByKey(`${+dRef[1]} ${+dRef[2]}`);
                        const ffm = ((dObj && (dObj.dict || dObj.raw)) || '')
                            .match(/\/FontFile[123]?\s+(\d+)\s+(\d+)\s+R/);
                        if (ffm) {
                            const ffObj = await getObjectByKey(`${+ffm[1]} ${+ffm[2]}`);
                            // Stream length fields live in the dict and are always
                            // present; a hash over the raw (still-encoded) stream
                            // payload adds content sensitivity when it is available.
                            const ffDict = (ffObj && ffObj.dict) || '';
                            const L = (re) => (ffDict.match(re) || [])[1] || '';
                            const lens = [L(/\/Length\s+(\d+)/), L(/\/Length1\s+(\d+)/),
                                L(/\/Length2\s+(\d+)/), L(/\/Length3\s+(\d+)/)].join(',');
                            const rawStr = (ffObj && (ffObj.raw || ffObj.dict)) || '';
                            const sIdx = rawStr.indexOf('stream');
                            const eIdx = rawStr.lastIndexOf('endstream');
                            const payload = (sIdx >= 0 && eIdx > sIdx) ? rawStr.slice(sIdx + 6, eIdx) : '';
                            let h = 5381 >>> 0;
                            const n = payload.length;
                            const step = n > 8192 ? Math.floor(n / 4096) : 1;
                            for (let bi = 0; bi < n; bi += step) {
                                h = (((h << 5) + h) ^ payload.charCodeAt(bi)) >>> 0;
                            }
                            embeddedFp = `${lens}|${n}#${h.toString(36)}`;
                        }
                    }
                } catch (_) { embeddedFp = ''; }
            }
            // Only fonts with a resolvable embedded-program fingerprint are eligible
            // for cross-ref reuse. A non-embedded or unreadable subset gets an empty
            // signature (no sharing) rather than risk a false match. With the kill
            // switch off, fall back to the legacy (unsafe) name-only key.
            const fontSignature = embeddedFp
                ? `@subset:${subtype}|${baseName}|${encoding}|${embeddedFp}`
                : ((!fpDedupe && /^[A-Z]{6}\+/.test(baseName))
                    ? `@subset:${subtype}|${baseName}|${encoding}`
                    : '');
            const thumbnailFontSignature = `@thumb:${subtype}|${normalizedBaseName}|${encoding}`;
            const thumbnailApproxFontMode = typeof window !== 'undefined' &&
                window.__pdfThumbnailApproxFonts === true;
            if (thumbnailApproxFontMode &&
                fontEntryByRef.has(thumbnailFontSignature)) {
                fontCache.set(fontKey, fontEntryByRef.get(thumbnailFontSignature));
                continue;
            }
            if (fontSignature && fontEntryByRef.has(fontSignature)) {
                const sharedEntry = fontEntryByRef.get(fontSignature);
                fontCache.set(fontKey, sharedEntry);
                if (fontRefKey) fontEntryByRef.set(fontRefKey, sharedEntry);
                continue;
            }
            // Install embedded font face so glyph shapes render correctly
            const cssFamily = normalizedBaseName; // strip subset prefix
            let cidToGidMap = null;
            let cidMapIsIdentity = isComposite;
            if (isComposite) {
                try {
                    const cidInfo = await extractCidToGidMap(fontBodiesToSearch);
                    cidToGidMap = cidInfo.map;
                    cidMapIsIdentity = cidInfo.isIdentity || (!cidInfo.map && cidMapIsIdentity);
                }
                catch (err) {
                    debugInfo.push(`[FontCache] Failed to parse CIDToGIDMap for ${fontKey}: ${err && err.message ? err.message : err}`);
                }
            }
            let compositeBytes = isComposite ? 2 : 1;
            if (cidMapBytes) {
                compositeBytes = Math.max(compositeBytes, cidMapBytes);
            }
            // Grab FontDescriptor + embedded FontFile if any
            let ttfLatin1 = null;
            let ttfBytes = null;
            let type1Latin1 = null;
            let type1Bytes = null;
            let cffLatin1 = null;
            let cffBytes = null;
            let fontFileType = null;
            // The FontDescriptor may be an indirect ref OR inlined directly in the
            // (often inline) descendant font. Merged PDFs routinely inline both;
            // matching only "/FontDescriptor N 0 R" then missed the embedded
            // /FontFile* entirely and forced a substitute ("no usable font
            // program" → blank/missing text). Resolve to the descriptor dict TEXT
            // either way.
            // __KP_INLINE_TYPE0=false restores the legacy indirect-only handling
            // (kill switch / A-B testing). Default on.
            const inlineType0 = typeof window === 'undefined' || window.__KP_INLINE_TYPE0 !== false;
            let descRef = null;
            let descDictStr = '';
            for (const body of fontBodiesToSearch) {
                const matchDesc = body.match(/\/FontDescriptor\s+(\d+)\s+(\d+)\s+R/);
                if (matchDesc) { descRef = matchDesc; break; }
                const inlineDesc = inlineType0 ? body.match(/\/FontDescriptor\s*<</) : null;
                if (inlineDesc) {
                    const span = extractDictSpan(body, inlineDesc.index);
                    if (span) { descDictStr = span; break; }
                }
            }
            if (descRef) {
                const descObj = await getObjectByKey(`${+descRef[1]} ${+descRef[2]}`);
                descDictStr = descObj ? (descObj.dict || descObj.raw || '') : '';
            }
            if (descDictStr) {
                {
                    const ffRef = descDictStr.match(/\/(FontFile[123]?)\s+(\d+)\s+(\d+)\s+R/);
                    if (ffRef && !thumbnailApproxFontMode) {
                        const ffType = ffRef[1];
                        const ffNum = +ffRef[2];
                        const ffGen = +ffRef[3];
                        const fileObj = await getObjectByKey(`${ffNum} ${ffGen}`);
                        if (fileObj && !fileObj.processed) {
                            await extractAndDecodeStream(fileObj, fileBytes, fileTextRaw);
                            fileObj.processed = true;
                        }
                        if (ffType === 'FontFile2') {
                            let rawBytes = null;
                            if ((fileObj === null || fileObj === void 0 ? void 0 : fileObj._decodedBytes) instanceof Uint8Array) {
                                rawBytes = fileObj._decodedBytes.slice();
                            }
                            else if (fileObj === null || fileObj === void 0 ? void 0 : fileObj.decoded) {
                                rawBytes = latin1ToUint8(fileObj.decoded);
                            }
                            const otKind = detectOpenTypeOutlineKind(rawBytes);
                            if (otKind === 'otf-cff') {
                                // Some malformed PDFs declare /FontFile2 but embed an
                                // OpenType/CFF sfnt. Treat it as CFF for outline
                                // rendering; /FontFile2 alone is not authoritative.
                                if (!ttfBytes && rawBytes) {
                                    ttfBytes = rawBytes.slice();
                                }
                                const table = extractCFFTableFromOpenTypeBytes(rawBytes);
                                if (table instanceof Uint8Array && table.length) {
                                    cffBytes = table;
                                    try {
                                        cffLatin1 = new TextDecoder('latin1').decode(cffBytes);
                                    }
                                    catch (_) {
                                        cffLatin1 = toLatin1String(cffBytes);
                                    }
                                    debugInfo.push(`[FontCache] Embedded OpenType/CFF font extracted from FontFile2 for ${fontKey}, sfnt=${rawBytes.byteLength} bytes, CFF=${cffBytes.byteLength} bytes`);
                                }
                            }
                            else if (rawBytes instanceof Uint8Array && rawBytes.length) {
                                ttfBytes = rawBytes.slice();
                                try {
                                    ttfLatin1 = new TextDecoder('latin1').decode(ttfBytes);
                                }
                                catch (_) {
                                    ttfLatin1 = toLatin1String(ttfBytes);
                                }
                                debugInfo.push(`[FontCache] Embedded TrueType font extracted for ${fontKey}, ${ttfBytes.byteLength} bytes`);
                            }
                        }
                        else if (ffType === 'FontFile') {
                            if ((fileObj === null || fileObj === void 0 ? void 0 : fileObj._decodedBytes) instanceof Uint8Array) {
                                type1Bytes = fileObj._decodedBytes.slice();
                                try {
                                    type1Latin1 = new TextDecoder('latin1').decode(type1Bytes);
                                }
                                catch (_) {
                                    type1Latin1 = toLatin1String(type1Bytes);
                                }
                                debugInfo.push(`[FontCache] Embedded Type1 font extracted for ${fontKey}, ${type1Bytes.byteLength} bytes`);
                            }
                            else if (fileObj === null || fileObj === void 0 ? void 0 : fileObj.decoded) {
                                type1Latin1 = fileObj.decoded;
                                type1Bytes = latin1ToUint8(type1Latin1);
                                debugInfo.push(`[FontCache] Embedded Type1 font (string) captured for ${fontKey}, ${type1Latin1.length} chars`);
                            }
                        }
                        else if (ffType === 'FontFile3') {
                            let rawBytes = null;
                            if ((fileObj === null || fileObj === void 0 ? void 0 : fileObj._decodedBytes) instanceof Uint8Array) {
                                rawBytes = fileObj._decodedBytes;
                            }
                            else if (fileObj === null || fileObj === void 0 ? void 0 : fileObj.decoded) {
                                rawBytes = latin1ToUint8(fileObj.decoded);
                            }
                            const otKind = detectOpenTypeOutlineKind(rawBytes);
                            if (otKind === 'ttf') {
                                ttfBytes = rawBytes ? rawBytes.slice() : null;
                                ttfLatin1 = fileObj === null || fileObj === void 0 ? void 0 : fileObj.decoded;
                                if (!ttfLatin1 && ttfBytes) {
                                    try {
                                        ttfLatin1 = new TextDecoder('latin1').decode(ttfBytes);
                                    }
                                    catch (_) {
                                        ttfLatin1 = toLatin1String(ttfBytes);
                                    }
                                }
                                if (ttfBytes) {
                                    debugInfo.push(`[FontCache] Embedded OpenType (TrueType outlines) extracted for ${fontKey}, ${ttfBytes.byteLength} bytes`);
                                }
                            }
                            else {
                                if (otKind === 'otf-cff' && rawBytes) {
                                    if (!ttfBytes) {
                                        ttfBytes = rawBytes.slice();
                                    }
                                    const table = extractCFFTableFromOpenTypeBytes(rawBytes);
                                    if (table instanceof Uint8Array && table.length) {
                                        cffBytes = table;
                                    }
                                }
                                if (!cffBytes && rawBytes && (otKind === 'otf-cff' || isCFFLike(rawBytes))) {
                                    cffBytes = rawBytes.slice();
                                }
                                if (!cffBytes && rawBytes && !otKind) {
                                    cffBytes = rawBytes.slice();
                                }
                                if (!cffLatin1 && (fileObj === null || fileObj === void 0 ? void 0 : fileObj.decoded)) {
                                    cffLatin1 = fileObj.decoded;
                                }
                                if (!cffBytes && cffLatin1) {
                                    cffBytes = latin1ToUint8(cffLatin1);
                                }
                                if (cffBytes instanceof Uint8Array) {
                                    if (otKind === 'otf-cff') {
                                        debugInfo.push(`[FontCache] Extracted CFF table from OpenType FontFile3 for ${fontKey}, ${cffBytes.byteLength} bytes`);
                                    }
                                    try {
                                        // Force CID mode for Type0/composite fonts during initial parse
                                        // For Type0 composite fonts, force CID parsing so widths map correctly.
                                        const shouldForceCID = isComposite;
                                        const parsed = parseCFFFont(cffBytes, shouldForceCID);
                                        globalSubrTokens = parsed.globalSubrs || {};
                                        globalSubrBias = parsed.globalBias || 0;
                                        debugInfo.push(`[FontCache] Embedded CFF font extracted for ${fontKey}, ${cffBytes.byteLength} bytes, ${Object.keys(parsed.glyphs).length} glyphs, forceCID=${shouldForceCID}, isCIDFont=${parsed.isCIDFont}`);
                                    }
                                    catch (cffErr) {
                                        debugInfo.push(`[FontCache] Failed to parse CFF font for ${fontKey}: ${cffErr.message}`);
                                    }
                                }
                                else if (cffLatin1) {
                                    try {
                                        const parsed = parseCFFFont(cffBytes || latin1ToUint8(cffLatin1));
                                        globalSubrTokens = parsed.globalSubrs || {};
                                        globalSubrBias = parsed.globalBias || 0;
                                        debugInfo.push(`[FontCache] Embedded CFF font (string) captured for ${fontKey}, ${cffLatin1.length} chars, ${Object.keys(parsed.glyphs).length} glyphs`);
                                    }
                                    catch (cffErr) {
                                        debugInfo.push(`[FontCache] Failed to parse CFF font (string) for ${fontKey}: ${cffErr.message}`);
                                    }
                                }
                            }
                        }
                        else {
                            debugInfo.push(`[FontCache] Skipping non-TTF/Type1/CFF font data (${ffType}) for ${fontKey}`);
                        }
                        fontFileType = ffType;
                    }
                }
            }
            let simpleMetrics = null;
            let cidMetrics = null;
            if (!isComposite) {
                try {
                    simpleMetrics = await extractSimpleFontMetrics(fontBody, descDictStr);
                }
                catch (err) {
                    debugInfo.push(`[FontCache] Failed to parse widths for ${fontKey}: ${err && err.message ? err.message : err}`);
                }
            }
            else {
                // For composite (CIDFont) fonts, parse /W and /DW from DescendantFonts
                try {
                    const fontApi = (typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
                    if (fontApi && typeof fontApi.extractCIDFontMetrics === 'function') {
                        cidMetrics = await fontApi.extractCIDFontMetrics(fontBodiesToSearch, getObjectByKey);
                    }
                }
                catch (err) {
                    debugInfo.push(`[FontCache] Failed to parse CID widths for ${fontKey}: ${err && err.message ? err.message : err}`);
                }
            }
            // --- Vertical writing mode (ISO 32000-2 §9.2.4 / §9.4.4 / §9.7.4.3) ---
            // WMode 1 = vertical. Detected from the Type0 /Encoding CMap:
            //   * predefined name ending in "-V" (e.g. Identity-V, UniJIS-UCS2-V)
            //   * an embedded CMap stream declaring /WMode 1
            // When vertical, glyphs advance DOWN the page and each glyph is
            // offset by a position vector. Default vertical metrics are
            // DW2 = [880 -1000] (position-vector y = 880, w1y = -1000) per spec;
            // per-CID overrides come from the CIDFont's /W2 array.
            let verticalWriting = false;
            let vMetrics = null;
            if (isComposite) {
                if (/(^|[^A-Za-z0-9])(Identity-V)\b/i.test(encoding) || /-V\b/.test(String(encoding || ''))) {
                    verticalWriting = true;
                }
                // Embedded CMap stream may set /WMode explicitly.
                if (encodingRefMatch) {
                    try {
                        const encObj2 = await getObjectByKey(`${+encodingRefMatch[1]} ${+encodingRefMatch[2]}`);
                        const encDecoded = (encObj2 && (encObj2.decoded || encObj2.dict || encObj2.raw)) || '';
                        const wmM = String(encDecoded).match(/\/WMode\s+(\d+)/);
                        if (wmM) verticalWriting = parseInt(wmM[1], 10) === 1;
                    } catch (_) { /* keep name-based detection */ }
                }
                if (verticalWriting) {
                    // Parse /DW2 (default) and /W2 (per-CID) from the descendant CIDFont.
                    let dw2 = [880, -1000];
                    const w2Map = new Map();
                    const descBody = (descendantFontDicts && descendantFontDicts.length) ? descendantFontDicts.join('\n') : fontBody;
                    const dw2M = descBody.match(/\/DW2\s*\[\s*(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s*\]/);
                    if (dw2M) dw2 = [parseFloat(dw2M[1]), parseFloat(dw2M[2])];
                    // /W2 [ c [ w1y v1x v1y w1y v1x v1y ... ] ]  OR  [ cFirst cLast w1y v1x v1y ]
                    const w2ArrM = descBody.match(/\/W2\s*\[([\s\S]*?)\]\s*(?:\/|>>|$)/);
                    if (w2ArrM) {
                        try {
                            const toks = w2ArrM[1].trim().split(/[\s\[\]]+/).filter(s => s.length).map(Number);
                            let p = 0;
                            // Re-scan preserving bracket structure for the grouped form.
                            const raw = w2ArrM[1];
                            const groupRe = /(\d+)\s*\[([^\]]*)\]|(\d+)\s+(\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)\s+(-?\d*\.?\d+)/g;
                            let gm;
                            while ((gm = groupRe.exec(raw))) {
                                if (gm[2] != null) {
                                    const cFirst = parseInt(gm[1], 10);
                                    const nums = gm[2].trim().split(/\s+/).map(Number).filter(n => !isNaN(n));
                                    for (let t = 0; t + 2 < nums.length + 1; t += 3) {
                                        const cid = cFirst + (t / 3);
                                        w2Map.set(cid, [nums[t], nums[t + 1], nums[t + 2]]);
                                    }
                                } else if (gm[3] != null) {
                                    const a = parseInt(gm[3], 10), b = parseInt(gm[4], 10);
                                    const trip = [parseFloat(gm[5]), parseFloat(gm[6]), parseFloat(gm[7])];
                                    for (let cid = a; cid <= b; cid++) w2Map.set(cid, trip.slice());
                                }
                            }
                        } catch (_) { /* best-effort */ }
                    }
                    vMetrics = { dw2, w2: w2Map };
                }
            }
            // Parse ToUnicode CMap if present
            let toUnicode = null;
            const toUniRef = fontBody.match(/\/ToUnicode\s+(\d+)\s+(\d+)\s+R/);
            if (toUniRef) {
                const toObj = await getObjectByKey(`${+toUniRef[1]} ${+toUniRef[2]}`);
                if (toObj && !toObj.processed) {
                    await extractAndDecodeStream(toObj, fileBytes, fileTextRaw);
                    toObj.processed = true;
                }
                if (toObj === null || toObj === void 0 ? void 0 : toObj.decoded) {
                    toUnicode = parseToUnicodeCMap(toObj.decoded);
                    if ((toUnicode === null || toUnicode === void 0 ? void 0 : toUnicode.bytesPerChar) && Number.isFinite(toUnicode.bytesPerChar)) {
                        compositeBytes = Math.max(compositeBytes, toUnicode.bytesPerChar);
                    }
                }
            }
            // Determine style/weight from name + descriptor
            function deriveStyleWeight(name, descStr) {
                const n = String(name || '').toLowerCase();
                const italicM = descStr && descStr.match(/\/ItalicAngle\s+(-?\d+(?:\.\d+)?)/);
                const italicAngle = italicM ? parseFloat(italicM[1]) : 0;
                const style = (italicAngle && italicAngle !== 0) || /italic|oblique/.test(n) ? 'italic' : 'normal';

                // First try to get weight from font descriptor
                let weight = '400';
                if (descStr) {
                    // Check /FontWeight field (100-900)
                    const fontWeightM = descStr.match(/\/FontWeight\s+(\d+)/);
                    if (fontWeightM) {
                        const fw = parseInt(fontWeightM[1], 10);
                        if (fw >= 100 && fw <= 900) {
                            weight = String(Math.round(fw / 100) * 100);
                        }
                    }
                    // Fallback: check /StemV (vertical stem width correlates with weight)
                    // Typical values: Thin<50, Light~50-80, Regular~80-120, Bold>120
                    else {
                        const stemVM = descStr.match(/\/StemV\s+(-?\d+(?:\.\d+)?)/);
                        if (stemVM) {
                            const stemV = parseFloat(stemVM[1]);
                            if (stemV > 0) {
                                if (stemV < 50) weight = '100';
                                else if (stemV < 70) weight = '200';
                                else if (stemV < 85) weight = '300';
                                else if (stemV < 110) weight = '400';
                                else if (stemV < 125) weight = '500';
                                else if (stemV < 140) weight = '600';
                                else if (stemV < 160) weight = '700';
                                else if (stemV < 180) weight = '800';
                                else weight = '900';
                            }
                        }
                    }
                }

                // If still default, try font name heuristics
                if (weight === '400') {
                    if (/thin|ultra\s*light|ultralight|extra\s*light/.test(n))
                        weight = '200';
                    else if (/light/.test(n))
                        weight = '300';
                    else if (/medium/.test(n))
                        weight = '500';
                    else if (/(semi|demi)[- ]?bold/.test(n))
                        weight = '600';
                    else if (/bold/.test(n))
                        weight = '700';
                    else if (/(extra|ultra)[- ]?bold|heavy|black/.test(n))
                        weight = '800';
                }

                return { style, weight };
            }
            let usedStandardFallback = false;
            const standardAlias = resolveStandardAdobeAlias(baseName);
            if (!thumbnailApproxFontMode &&
                !ttfBytes && !ttfLatin1 && !cffBytes && !cffLatin1 &&
                (type1Bytes || type1Latin1) && standardAlias) {
                const substituteBytes = await loadStandardAdobeFont(standardAlias);
                if (substituteBytes instanceof Uint8Array && substituteBytes.length) {
                    ttfBytes = substituteBytes;
                    fontFileType = 'FontFile2';
                    if (/^(CMR|CMSY|CMMI|CMTT)\d+$/i.test(standardAlias) ||
                        /^NimbusRomNo9L-(Regu|Medi|ReguItal|MediItal|Regu-Slant)/i.test(standardAlias)) {
                        usedStandardFallback = true;
                    }
                    debugInfo.push(`[FontCache] Using bundled ${standardAlias} outline substitute for embedded Type1 ${fontKey}`);
                }
            }
            if (!thumbnailApproxFontMode &&
                !ttfBytes && !ttfLatin1 &&
                !type1Bytes && !type1Latin1 &&
                !cffBytes && !cffLatin1) {
                const normalizedBase = normalizeFontBaseName(baseName);
                const fallbackName = standardAlias
                    ? standardAlias
                    : /^(arial|helvetica)$/i.test(normalizedBase) || /\bsans\b/i.test(normalizedBase)
                        ? 'Helvetica'
                        : /times|roman|serif/i.test(normalizedBase)
                            ? 'Times-Roman'
                            : /courier|mono|typewriter/i.test(normalizedBase)
                                ? 'Courier'
                                : /dingbats/i.test(normalizedBase)
                                    ? 'ZapfDingbats'
                                    : /symbol/i.test(normalizedBase)
                                        ? 'Symbol'
                                    : null;
                // Name says nothing (e.g. non-embedded "Bembo"): the descriptor's
                // /Flags serif bit (PDF 9.8.2) decides serif vs sans, the italic
                // bit / ItalicAngle the slant.
                let flagFallback = null;
                if (!fallbackName && descDictStr) {
                    const fl = Number((descDictStr.match(/\/Flags\s+(\d+)/) || [])[1]) || 0;
                    const ia = Number((descDictStr.match(/\/ItalicAngle\s+(-?[\d.]+)/) || [])[1]) || 0;
                    if (fl & 2) {
                        const it = (fl & 64) || Math.abs(ia) > 0.5 || /italic|oblique/i.test(normalizedBase);
                        const bd = /bold|black|heavy|semibold|demi/i.test(normalizedBase) || (fl & 262144);
                        flagFallback = bd && it ? 'Times-BoldItalic' : bd ? 'Times-Bold' : it ? 'Times-Italic' : 'Times-Roman';
                    }
                }
                const fallbackBytes = (fallbackName || flagFallback) ? await loadStandardAdobeFont(fallbackName || flagFallback) : null;
                if (fallbackBytes) {
                    usedStandardFallback = true;
                    let isType1 = false;
                    if (fallbackBytes.length >= 10) {
                        const head = String.fromCharCode.apply(null, Array.from(fallbackBytes.slice(0, 10)));
                        if (head.includes('%!PS-Adobe')) {
                            isType1 = true;
                        }
                    }
                    if (isType1) {
                        type1Bytes = fallbackBytes;
                        fontFileType = 'FontFile';
                    }
                    else {
                        ttfBytes = fallbackBytes;
                        fontFileType = 'FontFile2';
                    }
                    debugInfo.push(`[FontCache] Using builtin ${fallbackName || normalizedBaseName} fallback for ${fontKey}`);
                }
            }
            const sw = deriveStyleWeight(cssFamily, descDictStr);
            const hasEmbeddedProgram = !!((ttfBytes && ttfBytes.length) || ttfLatin1 ||
                (type1Bytes && type1Bytes.length) || type1Latin1 ||
                (cffBytes && cffBytes.length) || cffLatin1);
	            const bundledMap = hasEmbeddedProgram && !usedStandardFallback
	                ? getBundledBaseFontMapping(normalizedBaseName)
	                : null;
	            if (hasEmbeddedProgram && !usedStandardFallback) {
	                // Only log when there IS a bundled mapping (useful info)
	                // Skip logging "has no map" for custom fonts (normal behavior)
	                if (bundledMap) {
                    const mappingMsg = `[FontCache] Embedded font ${fontKey} (${normalizedBaseName}) maps to bundled base ${bundledMap}`;
                    debugInfo.push(mappingMsg);
                    if (typeof console !== 'undefined' && typeof console.info === 'function') {
                        console.info(mappingMsg);
                    }
                }
            }
            // Build a basic encoding map for simple fonts; apply Differences overrides when present.
            function buildEncodingMapFromEncoding(encName, differences, baseFontName) {
                const map = new Array(256).fill('');
                const base = String(baseFontName || '');
                const fallbackEncoding = /zapfdingbats/i.test(base)
                    ? 'ZapfDingbats'
                    : /symbol/i.test(base)
                        ? 'Symbol'
                        : '';
                const nm = String(encName || fallbackEncoding || '');
                let label = null;
                if (/MacRomanEncoding/i.test(nm))
                    label = 'macintosh';
                else if (/WinAnsiEncoding/i.test(nm))
                    label = 'windows-1252';
                const isStandard = /StandardEncoding/i.test(nm);
                const isMacExpert = /MacExpertEncoding/i.test(nm);
                const fontNameForEncoding = `${nm} ${baseName || ''}`;
                const isZapfDingbats = /ZapfDingbatsEncoding|ZapfDingbats/i.test(fontNameForEncoding);
                const isSymbol = /SymbolEncoding|Symbol/i.test(fontNameForEncoding);
                if (label) {
                    try {
                        const dec = new TextDecoder(label);
                        const bytes = new Uint8Array(256);
                        for (let i = 0; i < 256; i++)
                            bytes[i] = i;
                        const s = dec.decode(bytes);
                        for (let i = 0; i < 256; i++)
                            map[i] = s[i] || '';
                    }
                    catch (_) {
                        for (let i = 0; i < 256; i++)
                            map[i] = String.fromCharCode(i);
                    }
                }
                else if (isZapfDingbats) {
                    for (let i = 0; i < 256; i++)
                        map[i] = ZAPF_DINGBATS_MAP[i] || '';
                }
                else if (isSymbol) {
                    for (let i = 0; i < 256; i++)
                        map[i] = SYMBOL_BUILTIN_MAP[i] || '';
                }
                else if (isStandard && typeof STANDARD_ENCODING_NAMES !== 'undefined') {
                    for (let i = 0; i < 256; i++) {
                        const name = STANDARD_ENCODING_NAMES[i];
                        map[i] = name && name !== '.notdef' ? (glyphNameToUnicode(name) || '') : '';
                    }
                }
                else if (isMacExpert) {
                    // Table D.4: resolve each expert glyph name to Unicode where an
                    // unambiguous equivalent exists (figures/fractions/ligatures), else
                    // fall back to AGL on the glyph name. Small-caps stay empty here and
                    // are drawn via the name-based charstring lookup (differences below).
                    for (let i = 0; i < 256; i++) {
                        const name = MACEXPERT_GLYPH_NAMES[i];
                        let uni = '';
                        if (Object.prototype.hasOwnProperty.call(MACEXPERT_TO_UNICODE, i))
                            uni = String.fromCodePoint(MACEXPERT_TO_UNICODE[i]);
                        else if (name)
                            uni = glyphNameToUnicode(name) || '';
                        map[i] = uni;
                    }
                }
                else {
                    for (let i = 0; i < 256; i++)
                        map[i] = String.fromCharCode(i);
                }
                if (differences) {
                    for (const [key, name] of Object.entries(differences)) {
                        const code = parseInt(key, 10);
                        if (!Number.isFinite(code) || code < 0 || code > 255)
                            continue;
                        const uni = glyphNameToUnicode(name) || '';
                        // Don't clobber an already-resolved base-encoding Unicode with an
                        // empty result (e.g. MacExpert figure names like 'zerooldstyle'
                        // that AGL can't resolve but MACEXPERT_TO_UNICODE already mapped).
                        if (uni || !map[code])
                            map[code] = uni;
                    }
                }
                // No MacRoman patch here: rely on TextDecoder('macintosh') output.
                return map;
            }
            // MacExpertEncoding names (Asmall, zerooldstyle, parenleftsuperior, ...) are
            // font-specific and don't round-trip through Unicode, so the render path
            // resolves them by name against the font's own charstrings. Synthesise a
            // /Differences-style code->name map from Table D.4 when /MacExpertEncoding is
            // selected and the PDF supplied no explicit /Differences, so glyphNameForCode
            // finds the expert glyphs directly. Explicit /Differences always win.
            if (!isComposite && !encodingDifferences && /MacExpertEncoding/i.test(String(encoding || '')) && MACEXPERT_GLYPH_NAMES.length) {
                const synth = {};
                for (let i = 0; i < 256; i++) {
                    const nm = MACEXPERT_GLYPH_NAMES[i];
                    if (nm)
                        synth[i] = nm;
                }
                if (Object.keys(synth).length)
                    encodingDifferences = synth;
            }
            const encodingMap = isComposite ? null : buildEncodingMapFromEncoding(encoding, encodingDifferences, baseName);
            function getSfntNumGlyphs(fontBytes) {
                if (!(fontBytes instanceof Uint8Array) || fontBytes.length < 12)
                    return 0;
                const sig = readSfntU32(fontBytes, 0);
                if (sig !== 0x00010000 && sig !== 0x4F54544F && sig !== 0x74727565)
                    return 0;
                const numTables = ((fontBytes[4] << 8) | fontBytes[5]) >>> 0;
                if (12 + numTables * 16 > fontBytes.length)
                    return 0;
                for (let i = 0; i < numTables; i++) {
                    const off = 12 + i * 16;
                    const tag = String.fromCharCode(fontBytes[off], fontBytes[off + 1], fontBytes[off + 2], fontBytes[off + 3]);
                    if (tag !== 'maxp')
                        continue;
                    const tableOff = readSfntU32(fontBytes, off + 8);
                    if (tableOff + 6 <= fontBytes.length)
                        return ((fontBytes[tableOff + 4] << 8) | fontBytes[tableOff + 5]) >>> 0;
                }
                return 0;
            }
            function buildBrowserCmapPairs(fontBytes, encMap, unicodeMap, metrics) {
                if (!fontBytes)
                    return null;
                const numGlyphs = getSfntNumGlyphs(fontBytes);
                if (!numGlyphs)
                    return null;
                if (isComposite) {
                    // CID font: derive Unicode→GID pairs from ToUnicode + CIDToGIDMap
                    const tuMap = unicodeMap && unicodeMap.map;
                    if (!tuMap)
                        return null;
                    const pairs = [];
                    const seen = new Set();
                    for (const cidStr of Object.keys(tuMap)) {
                        const uniStr = tuMap[cidStr];
                        if (typeof uniStr !== 'string' || !uniStr)
                            continue;
                        const cid = Number(cidStr);
                        if (!Number.isFinite(cid) || cid < 0)
                            continue;
                        if (Array.from(uniStr).length !== 1)
                            continue; // ligature mapping — not a 1:1 cmap pair
                        const cp = uniStr.codePointAt(0);
                        if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10FFFF)
                            continue;
                        let gid = cid;
                        if (cidToGidMap instanceof Uint16Array) {
                            if (cid >= cidToGidMap.length)
                                continue;
                            gid = cidToGidMap[cid];
                        }
                        if (gid <= 0 || gid >= numGlyphs)
                            continue;
                        const key = `${cp}:${gid}`;
                        if (!seen.has(key)) {
                            seen.add(key);
                            pairs.push({ cp, gid });
                        }
                    }
                    return pairs.length ? pairs : null;
                }
                const widthsSource = metrics && metrics.widths;
                const firstChar = metrics && Number.isFinite(metrics.firstChar) ? metrics.firstChar : null;
                const hasWidthForCode = (code) => {
                    if (!widthsSource)
                        return false;
                    if (widthsSource instanceof Map)
                        return widthsSource.has(code) && Number(widthsSource.get(code)) > 0;
                    if (typeof widthsSource === 'object')
                        return (code in widthsSource) && Number(widthsSource[code]) > 0;
                    return false;
                };
                const gidForCode = (code) => {
                    if (firstChar !== null && hasWidthForCode(code)) {
                        let gid = 1;
                        for (let c = firstChar; c < code; c++) {
                            if (hasWidthForCode(c))
                                gid++;
                        }
                        return gid;
                    }
                    return code;
                };
                const pairs = [];
                const seen = new Set();
                const toUnicodeMap = unicodeMap && unicodeMap.map;
                for (let code = 0; code < 256; code++) {
                    const mapped = (toUnicodeMap && toUnicodeMap[code]) || (encMap && encMap[code]) || '';
                    if (typeof mapped !== 'string' || !mapped)
                        continue;
                    if (Array.from(mapped).length !== 1)
                        continue; // ligature mapping — not a 1:1 cmap pair
                    const cp = mapped.codePointAt(0);
                    const gid = gidForCode(code);
                    if (!Number.isInteger(cp) || !Number.isInteger(gid) || gid <= 0 || gid >= numGlyphs)
                        continue;
                    const key = `${cp}:${gid}`;
                    if (!seen.has(key)) {
                        seen.add(key);
                        pairs.push({ cp, gid });
                    }
                }
                return pairs.length ? pairs : null;
            }
	            const fontInstallBytes = ttfBytes instanceof Uint8Array ? ttfBytes : (ttfLatin1 ? latin1ToUint8(ttfLatin1) : null);
	            // Some producers (notably Skia/Chrome, "Skia/PDF") emit an INCOMPLETE
	            // /ToUnicode for subset Identity-H TrueType fonts: common glyphs like
	            // 'f' and 'v' have no entry, so decoding falls back to the raw glyph
	            // id and renders garbage ("first" -> "}401rst", "received" ->
	            // "receivd"). Fill the gaps from the embedded font's own (3,1) cmap
	            // (reverse unicode->gid). Identity-H + identity CIDToGIDMap means the
	            // content-stream code == CID == GID, so the cmap's gid keys line up
	            // with the ToUnicode codes. Only MISSING entries are added; correct
	            // existing mappings are never overwritten. Done before fontCmapPairs
	            // so the rendered glyph cmap picks up the filled entries too.
	            try {
	                if (isComposite) console.info(`[ToUniFillDBG] ${fontKey} isComposite=${isComposite} enc=${JSON.stringify(encoding)} cidMapIsIdentity=${cidMapIsIdentity} bytes=${fontInstallBytes&&fontInstallBytes.length} TTF=${typeof window!=='undefined'&&typeof window.TTF}`);
	                if (isComposite && /Identity-H/i.test(encoding || '') && cidMapIsIdentity &&
	                    fontInstallBytes && fontInstallBytes.length &&
	                    typeof window !== 'undefined' && typeof window.TTF === 'function') {
	                    const _ttf = new window.TTF(fontInstallBytes);
	                    if (typeof _ttf.cmap === 'function') {
	                        if (!toUnicode || typeof toUnicode !== 'object') toUnicode = { map: {}, bytesPerChar: 2 };
	                        if (!toUnicode.map || typeof toUnicode.map !== 'object') toUnicode.map = {};
	                        const _m = toUnicode.map;
	                        let _added = 0;
	                        for (let cp = 0x20; cp <= 0xFFFF; cp++) {
	                            if (cp >= 0xD800 && cp <= 0xDFFF) continue; // surrogates
	                            const gid = _ttf.cmap(cp) || 0;
	                            if (!gid) continue;
	                            if (_m[gid] == null || _m[gid] === '') { _m[gid] = String.fromCodePoint(cp); _added++; }
	                        }
	                        if (_added) debugInfo.push(`[FontCache] Filled ${_added} missing ToUnicode entries for ${fontKey} from embedded cmap`);
	                    }
	                }
	            } catch (e) { /* non-fatal: keep original ToUnicode */ }
	            // Computed once: Unicode→GID pairs used by both the CSS @font-face
	            // installer and the jsPDF saver (saved on the font-cache entry so
	            // the saver can patch the TTF cmap at save time).
	            const fontCmapPairs = fontInstallBytes
	                ? buildBrowserCmapPairs(fontInstallBytes, encodingMap, toUnicode, simpleMetrics)
	                : null;
	            if (fontInstallBytes) {
	                const fontInstallOptions = {
	                    cmapPairs: fontCmapPairs,
	                    allowKeyFont: true
	                };
	                const installKey = fontRefKey || `${cssFamily}|${sw.style}|${sw.weight}`;
	                if (window.__PDF_EDIT_MODE_ENABLED) {
	                    // Already in edit mode — install immediately
	                    await installEmbeddedFontCss(cssFamily, fontInstallBytes, sw.style, sw.weight, fontInstallOptions);
	                } else {
	                    // Display mode — queue for when edit mode activates
	                    if (!_pendingFontInstalls.has(installKey)) {
	                        _pendingFontInstalls.set(installKey, { cssFamily, bytes: fontInstallBytes, style: sw.style, weight: sw.weight, cmapPairs: fontInstallOptions.cmapPairs, pageKey });
	                    }
	                }
	            }
            let type3Data = null;
            if (subtype === 'Type3') {
                const fmMatch = fontBody.match(/\/FontMatrix\s*\[([\s\S]*?)\]/);
                const fmVals = fmMatch ? parseNumericArray(fmMatch[1]) : [];
                const fontMatrix = fmVals.length >= 6 ? fmVals.slice(0, 6) : [0.001, 0, 0, 0.001, 0, 0];
                const bbMatch = fontBody.match(/\/FontBBox\s*\[([\s\S]*?)\]/);
                const bbVals = bbMatch ? parseNumericArray(bbMatch[1]) : [];
                const fontBBox = bbVals.length >= 4 ? bbVals.slice(0, 4) : null;
                let charProcsDict = null;
                const cpInline = fontBody.match(/\/CharProcs\s*(<<[\s\S]*?>>)/);
                const cpRef = cpInline ? null : fontBody.match(/\/CharProcs\s*(\d+)\s+(\d+)\s+R/);
                if (cpInline) {
                    charProcsDict = cpInline[1];
                }
                else if (cpRef) {
                    const cpObj = await getObjectByKey(`${+cpRef[1]} ${+cpRef[2]}`);
                    charProcsDict = (cpObj === null || cpObj === void 0 ? void 0 : cpObj.dict) || (cpObj === null || cpObj === void 0 ? void 0 : cpObj.raw) || '';
                }
                const charProcs = {};
                if (charProcsDict) {
                    // Collect all CharProc references first
                    const procRe = /\/([A-Za-z0-9_\.\-\+]+)\s+(\d+)\s+(\d+)\s+R/g;
                    const procRefs = [];
                    let pm;
                    while ((pm = procRe.exec(charProcsDict))) {
                        const procName = pm[1];
                        const procNum = +pm[2];
                        const procGen = +pm[3];
                        if (Number.isFinite(procNum)) {
                            procRefs.push({ procName, procNum, procGen });
                        }
                    }
                    // Process all CharProcs in parallel (PERFORMANCE FIX)
                    const procResults = await Promise.all(
                        procRefs.map(async ({ procName, procNum, procGen }) => {
                            const procObj = await getObjectByKey(`${procNum} ${Number.isFinite(procGen) ? procGen : 0}`);
                            if (!procObj)
                                return null;
                            if (!procObj.processed) {
                                await extractAndDecodeStream(procObj, fileBytes, fileTextRaw);
                                procObj.processed = true;
                            }
                            const procSource = procObj.decoded || procObj.raw || '';
                            return procSource ? { procName, procSource } : null;
                        })
                    );
                    // Collect results
                    for (const result of procResults) {
                        if (result && result.procSource) {
                            charProcs[result.procName] = result.procSource;
                        }
                    }
                }
                if (Object.keys(charProcs).length) {
                    // Type3 glyph execution (ISO 32000-2 §9.6.5) needs the
                    // code->glyphname map (from /Encoding /Differences, the ONLY
                    // way Type3 glyph names are assigned) plus the /Widths array
                    // (glyph-space widths, transformed by FontMatrix at render
                    // time). Carry them on the type3 record so the operator engine
                    // can resolve and advance each glyph without re-parsing the
                    // font dict.
                    type3Data = {
                        fontMatrix,
                        fontBBox,
                        charProcs,
                        encoding: encodingDifferences || null,
                        widths: (simpleMetrics && simpleMetrics.widths) || null,
                        firstChar: (simpleMetrics && Number.isFinite(simpleMetrics.firstChar)) ? simpleMetrics.firstChar : null,
                        missingWidth: (simpleMetrics && Number.isFinite(simpleMetrics.missingWidth)) ? simpleMetrics.missingWidth : null
                    };
                }
            }
            // Predefined non-Identity CJK CMap -> Unicode recovery (ISO 32000-2
            // §9.7.5.2 / §9.10.2 step 3). When a Type0 font uses a PREDEFINED CMap
            // by NAME (e.g. /Encoding /GBK-EUC-H, /90ms-RKSJ-H) with NO /ToUnicode
            // and NO embedded CMap stream (cidMap), extraction otherwise had no way
            // to map the multi-byte codes -> Unicode. Chain the bundled Adobe
            // predefined CMap (code -> CID; adobe-predefined-cmaps.js) with the
            // registry CID -> Unicode tables (adobe-cid-ucs2.js) keyed by the CMap's
            // ordering. UCS2/UTF16 CMaps are excluded here (their code IS Unicode,
            // decoded directly). Only kicks in when nothing better exists.
            let predefinedCidToUnicode = null;
            if (isComposite && encoding && !cidMap &&
                !/Identity[-_]?[HV]|UCS2|UCS-2|UTF16|UTF-16/i.test(String(encoding)) &&
                typeof window !== 'undefined' &&
                typeof window.__predefinedCMapLookup === 'function' &&
                typeof window.__adobeCidUcs2Lookup === 'function') {
                try {
                    const _hasToUni = toUnicode && toUnicode.map &&
                        Object.keys(toUnicode.map).length > 0;
                    if (!_hasToUni) {
                        const _cmap = window.__predefinedCMapLookup(encoding);
                        if (_cmap) {
                            // The registry ordering: prefer the CMap's own ordering,
                            // fall back to the font's /CIDSystemInfo /Ordering.
                            const _ord = _cmap.ordering || cidOrdering;
                            const _reg = _ord ? window.__adobeCidUcs2Lookup(_ord) : null;
                            if (_reg && _reg.size) {
                                predefinedCidToUnicode = {
                                    // Decode a full byte array (a shown string) to Unicode.
                                    decode(bytes) {
                                        let out = '';
                                        let i = 0;
                                        while (i < bytes.length) {
                                            const hit = _cmap.next(bytes, i);
                                            if (hit) {
                                                const u = _reg.get(hit.cid);
                                                if (u != null) out += u;
                                                i += hit.len;
                                            } else {
                                                // Unknown code: consume one byte, emit nothing.
                                                i += 1;
                                            }
                                        }
                                        return out;
                                    }
                                };
                            }
                        }
                    }
                } catch (_) { /* best-effort predefined-CMap recovery */ }
            }
            const _fontEntry = {
                type: subtype,
                name: baseName,
                cssFamily,
                encoding,
                differences: encodingDifferences,
                ttf: ttfLatin1,
                ttfBytes,
                type1: type1Latin1,
                type1Bytes,
                cff: cffLatin1,
                cffBytes,
                extension: (ttfBytes || ttfLatin1) ? 'ttf' : ((cffBytes || cffLatin1) ? 'cff' : ((type1Bytes || type1Latin1) ? 'pfa' : null)),
                fontFileType,
                standardFallback: usedStandardFallback,
                // ToUnicode mapping for text decoding; renderer will prefer this
                toUnicode,
                encodingMap,
                type3: type3Data,
                cssStyle: sw.style,
                cssWeight: sw.weight,
                isComposite,
                vertical: verticalWriting,
                verticalMetrics: vMetrics,
                bytesPerChar: Math.max(1, compositeBytes || 1),
                cidToGidMap,
                cidOrdering,
                predefinedCidToUnicode,
                cidMapIsIdentity: !!cidMapIsIdentity,
                cidMap,
                cidBytes: cidMapBytes,
                widths: (cidMetrics === null || cidMetrics === void 0 ? void 0 : cidMetrics.widths) || (simpleMetrics === null || simpleMetrics === void 0 ? void 0 : simpleMetrics.widths) || null,
                missingWidth: (_j = (cidMetrics === null || cidMetrics === void 0 ? void 0 : cidMetrics.defaultWidth)) !== null && _j !== void 0 ? _j : ((_k = (simpleMetrics === null || simpleMetrics === void 0 ? void 0 : simpleMetrics.missingWidth)) !== null && _k !== void 0 ? _k : null),
                firstChar: (_l = (simpleMetrics === null || simpleMetrics === void 0 ? void 0 : simpleMetrics.firstChar)) !== null && _l !== void 0 ? _l : null,
                lastChar: (_m = (simpleMetrics === null || simpleMetrics === void 0 ? void 0 : simpleMetrics.lastChar)) !== null && _m !== void 0 ? _m : null,
                cmapPairs: fontCmapPairs
            };
            fontCache.set(fontKey, _fontEntry);
            if (fontRefKey && !thumbnailApproxFontMode) fontEntryByRef.set(fontRefKey, _fontEntry);
            if (fontSignature && !thumbnailApproxFontMode) fontEntryByRef.set(fontSignature, _fontEntry);
            if (!fontEntryByRef.has(thumbnailFontSignature))
                fontEntryByRef.set(thumbnailFontSignature, _fontEntry);
            // Log width data for debugging
            const finalWidths = (cidMetrics === null || cidMetrics === void 0 ? void 0 : cidMetrics.widths) || (simpleMetrics === null || simpleMetrics === void 0 ? void 0 : simpleMetrics.widths) || null;
            const widthCount = finalWidths ? (finalWidths instanceof Map ? finalWidths.size : Object.keys(finalWidths).length) : 0;
            if (widthCount > 0 || (cidMetrics === null || cidMetrics === void 0 ? void 0 : cidMetrics.defaultWidth) != null) {
                debugInfo.push(`[FontCache] ${fontKey} has ${widthCount} explicit widths, DW=${(cidMetrics === null || cidMetrics === void 0 ? void 0 : cidMetrics.defaultWidth) || (simpleMetrics === null || simpleMetrics === void 0 ? void 0 : simpleMetrics.missingWidth) || 'none'}`);
            }
        }
        if (!found) {
            debugInfo.push(`[FontCache] /Font dict parsed but no entries found for page ${pageKey}`);
        }
        else {
            debugInfo.push(`[FontCache] Parsed ${found} font entries for page ${pageKey}`);
        }
        return new Map(fontCache);
    }
    async function cacheFontsForPageContent(pageObj, pageKey, contentText) {
        const referencedFontKeys = collectReferencedFontKeys(contentText);
        // /Resources is an INHERITABLE page-tree attribute (ISO 32000 §7.7.3.4):
        // a /Page with no /Resources of its own inherits the nearest ancestor
        // /Pages node's /Resources. Walk the /Parent chain until one is found.
        // Without this, producers that hang the shared /Font dict on the /Pages
        // node (e.g. dompdf) rendered every page with no fonts → blank text,
        // even though edit mode (which already resolves inheritance) showed it.
        const resolveInheritedResourceValue = async (startDictText) => {
            let dictText = startDictText;
            let guard = 0;
            while (dictText && guard++ < 32) {
                const rv = extractNamedPdfResourceValue(dictText, 'Resources');
                if (rv) return rv;
                const pm = dictText.match(/\/Parent\s+(\d+)\s+(\d+)\s+R/);
                if (!pm) return null;
                const pObj = await getObjectByKey(`${pm[1]} ${pm[2]}`);
                if (!pObj) return null;
                dictText = pObj.dict || pObj.raw || '';
            }
            return null;
        };
        const applyCache = async (fontFilter) => {
            const dictText = pageObj.dict || '';
            const rawText = pageObj.raw || '';
            const pageDictText = rawText.length > dictText.length ? rawText : dictText;
            const resourceValue = await resolveInheritedResourceValue(pageDictText);
            const resM = resourceValue
                ? resourceValue.match(/^(?:(\d+)\s+(\d+)\s+R|(<<[\s\S]*>>))$/)
                : null;
            if (resM) {
                if (resM[1] && resM[2]) {
                    const rKey = `${resM[1]} ${resM[2]}`;
                    const rObj = await getObjectByKey(rKey);
                    if (rObj) {
                        await cacheFontsFromResources(rObj.dict || '', pageKey, fontFilter);
                    }
                }
                else if (resM[3]) {
                    await cacheFontsFromResources(resM[3], pageKey, fontFilter);
                }
            }
            if (fontCache.size === 0) {
                await cacheFontsFromResources(pageObj.dict || pageObj.raw || '', pageKey, fontFilter);
            }
        };
        try {
            const fontFilter = referencedFontKeys.size ? referencedFontKeys : null;
            await applyCache(fontFilter);
            if (fontFilter && Array.from(fontFilter).some(fontKey => !fontCache.has(fontKey))) {
                await applyCache(null);
            }
        }
        catch (e) {
            debugInfo.push(`[FontCache] Preload error for page ${pageKey}: ${e && e.message}`);
        }
        return referencedFontKeys;
    }
    function getPdfAnalyzerWorkerUrl() {
        if (typeof window !== 'undefined' && typeof window.__PDF_ANALYZER_WORKER_URL === 'string' && window.__PDF_ANALYZER_WORKER_URL.trim()) {
            return window.__PDF_ANALYZER_WORKER_URL.trim();
        }
        const base = (typeof document !== 'undefined' && document.baseURI)
            ? document.baseURI
            : ((typeof location !== 'undefined' && location.href) ? location.href : './');
        const ffOff = typeof window !== 'undefined' && window.__KP_FASTFLATE === false;
        return new URL('dist/editor/core/pdf-analyzer-worker.js' + (ffOff ? '?ff=0' : ''), base).toString();
    }
    function rejectAllAnalyzerWorkerRequests(reason) {
        for (const pending of analyzerWorkerPending.values()) {
            clearTimeout(pending.timeoutId);
            pending.reject(reason);
        }
        analyzerWorkerPending.clear();
    }
    function ensurePdfAnalyzerWorker() {
        if (pdfAnalyzerWorker) {
            return pdfAnalyzerWorker;
        }
        if (typeof Worker === 'undefined') {
            return null;
        }
        try {
            pdfAnalyzerWorker = new Worker(getPdfAnalyzerWorkerUrl());
        }
        catch (err) {
            console.warn('[AnalyzerWorker] Failed to create worker:', err);
            pdfAnalyzerWorker = null;
            return null;
        }
        pdfAnalyzerWorker.onmessage = (event) => {
            const data = event && event.data ? event.data : {};
            const id = data.id;
            if (!id || !analyzerWorkerPending.has(id)) {
                return;
            }
            const pending = analyzerWorkerPending.get(id);
            analyzerWorkerPending.delete(id);
            clearTimeout(pending.timeoutId);
            if (data.ok) {
                pending.resolve({ ok: true, payload: data.payload || null });
            }
            else {
                pending.reject(new Error(data && data.error ? data.error : 'Analyzer worker request failed'));
            }
        };
        pdfAnalyzerWorker.onerror = (err) => {
            const reason = new Error(`[AnalyzerWorker] ${err && err.message ? err.message : 'worker crashed'}`);
            rejectAllAnalyzerWorkerRequests(reason);
            try {
                pdfAnalyzerWorker.terminate();
            }
            catch (_a) { }
            pdfAnalyzerWorker = null;
        };
        return pdfAnalyzerWorker;
    }
    async function runAdvancedAnalyzerInWorker(bytes, extraOptions = null) {
        const worker = ensurePdfAnalyzerWorker();
        if (!worker)
            return null;
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        const options = Object.assign({
            includeLogs: shouldCollectVerboseAnalyzerLogs(),
            includeObjects: shouldHydrateAnalyzerObjects(),
            includeXrefEntries: true
        }, extraOptions || {});
        const id = `an-${Date.now()}-${pdfAnalyzerWorkerRequestSeq++}`;
        const timeoutSetting = (typeof window !== 'undefined') ? Number(window.__PDF_ANALYZER_WORKER_TIMEOUT_MS) : NaN;
        const timeoutMs = Number.isFinite(timeoutSetting) && timeoutSetting > 0 ? timeoutSetting : 120000;
        return await new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                analyzerWorkerPending.delete(id);
                reject(new Error(`Analyzer worker timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            analyzerWorkerPending.set(id, { resolve, reject, timeoutId });
            worker.postMessage({ id, type: 'analyze', bytes: u8, options });
        });
    }
    function getAdvancedAnalyzerInstance() {
        const ctor = typeof window !== 'undefined' ? window.AdvancedPDFAnalyzer : null;
        if (typeof ctor !== 'function')
            return null;
        if (!advancedAnalyzer) {
            try {
                advancedAnalyzer = new ctor();
            }
            catch (err) {
                console.warn('[Analyzer] Failed to instantiate AdvancedPDFAnalyzer:', err);
                advancedAnalyzer = null;
            }
        }
        return advancedAnalyzer;
    }
    function extractBodyFromOffsets(analyzerObj, txt) {
        // If this object was extracted from an ObjStm, use its rawContent directly
        if (analyzerObj && analyzerObj.inStream && analyzerObj.rawContent) {
            if (shouldCollectVerboseAnalyzerLogs()) {
                console.log(`[extractBodyFromOffsets] Object ${analyzerObj.number} is from ObjStm, using rawContent:`, analyzerObj.rawContent.substring(0, 100));
            }
            return analyzerObj.rawContent;
        }
        if (!analyzerObj || !Number.isFinite(analyzerObj.offset) || !Number.isFinite(analyzerObj.length)) {
            try {
                return analyzerObj && analyzerObj.contentDict ? JSON.stringify(analyzerObj.contentDict) : '';
            }
            catch (_) {
                return '';
            }
        }
        const start = Math.max(0, analyzerObj.offset | 0);
        const end = Math.min(txt.length, start + (analyzerObj.length | 0));
        if (start >= end)
            return '';
        const slice = txt.substring(start, end);
        const headerMatch = slice.match(/^\s*\d+\s+\d+\s+obj\b/);
        const bodyStart = headerMatch ? headerMatch[0].length : 0;
        const endIdx = slice.lastIndexOf('endobj');
        const content = endIdx !== -1 ? slice.substring(bodyStart, endIdx) : slice.substring(bodyStart);
        return content.trim();
    }
    function countDuplicateObjectHeaders(txt) {
        if (typeof txt !== 'string' || !txt.length)
            return 0;
        const seen = new Set();
        let duplicates = 0;
        const re = /(\d+)\s+(\d+)\s+obj\b/g;
        let match;
        while ((match = re.exec(txt))) {
            const key = `${match[1]} ${match[2]}`;
            if (seen.has(key))
                duplicates++;
            else
                seen.add(key);
        }
        return duplicates;
    }
    function hydrateFromAnalyzerPayload(payload, txt) {
        var _a, _b, _c, _d;
        const objectRows = payload && Array.isArray(payload.objects) ? payload.objects : null;
        const objectGeneration = new Map();
        objects.clear();
        if (objectRows && objectRows.length) {
            for (const row of objectRows) {
                if (!row || typeof row.number !== 'number')
                    continue;
                const gen = Number.isFinite(row.generation) ? row.generation : 0;
                objectGeneration.set(row.number, gen);
                const body = extractBodyFromOffsets(row, txt);
                store(row.number, gen, body, 'analyzer', Number.isFinite(row.offset) ? row.offset : -1);
                const stored = objects.get(`${row.number} ${gen}`);
                if (stored && row.streamData instanceof Uint8Array) {
                    stored._decodedBytes = row.streamData;
                    stored.decoded = LATIN1_DECODER.decode(row.streamData);
                    stored.streamInfo = `[AnalyzerWorker] Prefetched stream (${row.streamData.length} bytes)`;
                }
            }
        }
        xrefEntries.clear();
        const xrefRows = payload && Array.isArray(payload.xrefEntries) ? payload.xrefEntries : [];
        if (shouldCollectVerboseAnalyzerLogs()) {
            console.log(`[AnalyzerWorker] Received ${xrefRows.length} xref entries`);
        }
        let sampleCount = 0;
        for (const row of xrefRows) {
            if (!Array.isArray(row) || row.length < 2)
                continue;
            const objNum = Number(row[0]);
            const entry = row[1];
            if (!Number.isFinite(objNum) || !entry)
                continue;
            if (shouldCollectVerboseAnalyzerLogs() && sampleCount < 10) {
                console.log(`[AnalyzerWorker XRef] ${objNum}: inStream=${entry.inStream}, inUse=${entry.inUse}, offset=${entry.offset}, gen=${entry.generation}, streamObj=${entry.streamObjNum}, streamIdx=${entry.streamIndex}`);
                sampleCount++;
            }
            if (entry.inStream) {
                xrefEntries.set(objNum, { type: 'compressed', objStm: entry.streamObjNum || 0, index: entry.streamIndex || 0 });
            }
            else if (entry.inUse) {
                xrefEntries.set(objNum, { type: 'in-use', offset: entry.offset || 0, gen: entry.generation || 0 });
            }
            else {
                xrefEntries.set(objNum, { type: 'free', nextFree: entry.offset || 0, gen: entry.generation || 0 });
            }
        }
        const rootNum = (payload && Number.isFinite(payload.rootNum)) ? payload.rootNum : -1;
        if (Number.isFinite(rootNum) && rootNum > 0) {
            const gen = (_b = (_a = xrefEntries.get(rootNum)) === null || _a === void 0 ? void 0 : _a.gen) !== null && _b !== void 0 ? _b : 0;
            rootKey = `${rootNum} ${gen}`;
        }
        else {
            const fallbackRoot = txt.match(/\/Root\s+(\d+)\s+(\d+)\s+R/);
            rootKey = fallbackRoot ? `${fallbackRoot[1]} ${fallbackRoot[2]}` : '';
        }
        pages.length = 0;
        const analysis = (payload && payload.analysis) || null;
        const pageObjs = Array.isArray(analysis === null || analysis === void 0 ? void 0 : analysis.pageStructure) ? analysis.pageStructure : [];
        for (const pageObjNum of pageObjs) {
            if (!Number.isFinite(pageObjNum))
                continue;
            const gen = (_d = (_c = objectGeneration.get(pageObjNum)) !== null && _c !== void 0 ? _c : (xrefEntries.get(pageObjNum) || {}).gen) !== null && _d !== void 0 ? _d : 0;
            pages.push({ num: pageObjNum, gen });
        }
        pagesTrustedByAnalyzer = pageObjs.length > 0;
        dedupePagesInPlace();
        return !!rootKey || xrefEntries.size > 0 || pages.length > 0 || !!(objectRows && objectRows.length);
    }
    function hydrateFromAnalyzer(analyzer, txt) {
        var _a, _b;
        const objMap = analyzer && typeof analyzer.getObjects === 'function' ? analyzer.getObjects() : null;
        if (!(objMap instanceof Map) || objMap.size === 0)
            return false;
        objects.clear();
        for (const obj of objMap.values()) {
            if (!obj || typeof obj.number !== 'number')
                continue;
            const gen = Number.isFinite(obj.generation) ? obj.generation : 0;
            const body = extractBodyFromOffsets(obj, txt);
            store(obj.number, gen, body, 'analyzer', obj.offset);
            const stored = objects.get(`${obj.number} ${gen}`);
            if (stored && obj.hasStreamData && obj.streamData instanceof Uint8Array) {
                stored._decodedBytes = obj.streamData;
                stored.decoded = LATIN1_DECODER.decode(obj.streamData);
                stored.streamInfo = `[Analyzer] Prefetched stream (${obj.streamData.length} bytes)`;
            }
        }
        xrefEntries.clear();
        const rawXref = typeof analyzer.getConsolidatedXrefMap === 'function' ? analyzer.getConsolidatedXrefMap() : null;
        if (shouldCollectVerboseAnalyzerLogs()) {
            console.log(`[Analyzer] getConsolidatedXrefMap returned ${rawXref ? rawXref.size : 0} entries`);
        }
        if (rawXref instanceof Map) {
            let sampleCount = 0;
            for (const [objNum, entry] of rawXref.entries()) {
                if (!entry || typeof objNum !== 'number')
                    continue;
                // Log first 10 entries for debugging
                if (shouldCollectVerboseAnalyzerLogs() && sampleCount < 10) {
                    console.log(`[Analyzer XRef] ${objNum}: inStream=${entry.inStream}, inUse=${entry.inUse}, offset=${entry.offset}, gen=${entry.generation}, streamObj=${entry.streamObjNum}, streamIdx=${entry.streamIndex}`);
                    sampleCount++;
                }
                if (entry.inStream) {
                    xrefEntries.set(objNum, { type: 'compressed', objStm: entry.streamObjNum || 0, index: entry.streamIndex || 0 });
                }
                else if (entry.inUse) {
                    xrefEntries.set(objNum, { type: 'in-use', offset: entry.offset || 0, gen: entry.generation || 0 });
                }
                else {
                    xrefEntries.set(objNum, { type: 'free', nextFree: entry.offset || 0, gen: entry.generation || 0 });
                }
            }
        }
        const rootNum = typeof analyzer.findRootObjectNum === 'function' ? analyzer.findRootObjectNum(txt) : -1;
        if (Number.isFinite(rootNum) && rootNum > 0) {
            const gen = (_b = (_a = xrefEntries.get(rootNum)) === null || _a === void 0 ? void 0 : _a.gen) !== null && _b !== void 0 ? _b : 0;
            rootKey = `${rootNum} ${gen}`;
        }
        else {
            const fallbackRoot = txt.match(/\/Root\s+(\d+)\s+(\d+)\s+R/);
            rootKey = fallbackRoot ? `${fallbackRoot[1]} ${fallbackRoot[2]}` : '';
        }
        pages.length = 0;
        const analysis = typeof analyzer.getAnalysisResults === 'function' ? analyzer.getAnalysisResults() : null;
        const pageObjs = Array.isArray(analysis === null || analysis === void 0 ? void 0 : analysis.pageStructure) ? analysis.pageStructure : [];
        for (const pageObjNum of pageObjs) {
            if (!Number.isFinite(pageObjNum))
                continue;
            const pageObj = objMap.get(pageObjNum);
            pages.push({ num: pageObjNum, gen: (pageObj === null || pageObj === void 0 ? void 0 : pageObj.generation) || 0 });
        }
        pagesTrustedByAnalyzer = pageObjs.length > 0;
        dedupePagesInPlace();
        return true;
    }
    async function tryAdvancedAnalyzer(txt, bytes) {
        const allowMainThreadFallback = typeof window !== 'undefined' && window.__PDF_ALLOW_MAIN_THREAD_ANALYZER_FALLBACK__ === true;
        const needDuplicateScan = allowMainThreadFallback || shouldCollectVerboseAnalyzerLogs();
        const duplicateHeaders = needDuplicateScan ? countDuplicateObjectHeaders(txt) : 0;
        if (duplicateHeaders > 0) {
            debugInfo.push(`[Analyzer] Duplicate object headers detected (${duplicateHeaders}); preferring worker-based analyzer.`);
        }
        try {
            const workerResult = await runAdvancedAnalyzerInWorker(bytes);
            if (workerResult && workerResult.ok && workerResult.payload) {
                const workerLogs = Array.isArray(workerResult.payload.logs) ? workerResult.payload.logs : [];
                if (workerLogs.length > 0 && shouldCollectVerboseAnalyzerLogs()) {
                    const cap = Math.min(workerLogs.length, 200);
                    console.log(`[AnalyzerWorker] Internal logs (${workerLogs.length} entries, showing ${cap}):`);
                    for (let i = 0; i < cap; i++) {
                        console.log(`  ${workerLogs[i]}`);
                    }
                }
                const ok = hydrateFromAnalyzerPayload(workerResult.payload, txt);
                if (ok) {
                    debugInfo.push('[Analyzer] Parsed PDF via worker-backed AdvancedPDFAnalyzer.');
                    return true;
                }
            }
            debugInfo.push('[AnalyzerWorker] Returned no usable parse payload.');
        }
        catch (err) {
            console.warn('[AnalyzerWorker] Failed; considering fallback parser path.', err);
            debugInfo.push(`[AnalyzerWorker] Failed: ${err && err.message ? err.message : err}`);
        }
        if (!allowMainThreadFallback) {
            debugInfo.push('[Analyzer] Main-thread analyzer fallback disabled; continuing with legacy parser.');
            return false;
        }
        if (duplicateHeaders > 0) {
            debugInfo.push('[Analyzer] Skipping main-thread AdvancedPDFAnalyzer fallback due to duplicate object headers.');
            return false;
        }
        const instance = getAdvancedAnalyzerInstance();
        if (!instance)
            return false;
        try {
            instance.resetAnalysisState();
            await instance.analyzePDF(bytes);
            if (instance.logs && instance.logs.length > 0) {
                if (shouldCollectVerboseAnalyzerLogs()) {
                    const cap = Math.min(instance.logs.length, 200);
                    console.log(`[Analyzer] Internal logs (${instance.logs.length} entries, showing ${cap}):`);
                    for (let i = 0; i < cap; i++) {
                        console.log(`  ${instance.logs[i]}`);
                    }
                }
            }
            const ok = hydrateFromAnalyzer(instance, txt);
            if (ok) {
                debugInfo.push('[Analyzer] Parsed PDF via AdvancedPDFAnalyzer fallback.');
                return true;
            }
        }
        catch (err) {
            console.warn('[Analyzer] Advanced parser failed; falling back to legacy parser.', err);
            debugInfo.push(`[Analyzer] Failed: ${err && err.message ? err.message : err}`);
        }
        return false;
    }
    function parseLinearizationInt(dictBody, key) {
        const match = String(dictBody || '').match(new RegExp(`/${key}\\s+(\\d+)`));
        return match ? parseInt(match[1], 10) : null;
    }
    function parseLinearizationArray(dictBody, key) {
        const match = String(dictBody || '').match(new RegExp(`/${key}\\s*\\[([^\\]]+)\\]`));
        if (!match)
            return [];
        return match[1].trim().split(/\s+/).map(value => parseInt(value, 10)).filter(value => Number.isFinite(value));
    }
    function inspectLinearizationDictionary(txt, fileSize) {
        const info = {
            isLinearized: false,
            objectNumber: null,
            generation: null,
            fileLength: null,
            hintPairs: [],
            firstPageObject: null,
            endOfFirstPage: null,
            pageCount: null,
            mainXRefOffset: null,
            firstPageNumber: 0,
            issues: []
        };
        const head = String(txt || '').slice(0, 1024);
        const match = head.match(/(\d+)\s+(\d+)\s+obj\s*<<([\s\S]*?\/Linearized\s+[0-9.]+[\s\S]*?)>>/);
        if (!match)
            return info;
        const dictBody = match[3];
        info.isLinearized = true;
        info.objectNumber = parseInt(match[1], 10);
        info.generation = parseInt(match[2], 10);
        info.fileLength = parseLinearizationInt(dictBody, 'L');
        info.hintPairs = parseLinearizationArray(dictBody, 'H');
        info.firstPageObject = parseLinearizationInt(dictBody, 'O');
        info.endOfFirstPage = parseLinearizationInt(dictBody, 'E');
        info.pageCount = parseLinearizationInt(dictBody, 'N');
        info.mainXRefOffset = parseLinearizationInt(dictBody, 'T');
        info.firstPageNumber = parseLinearizationInt(dictBody, 'P') || 0;
        if (info.fileLength !== fileSize) {
            info.issues.push(`/L mismatch: declared ${info.fileLength == null ? 'missing' : info.fileLength}, actual ${fileSize}`);
        }
        if (!(info.hintPairs.length === 2 || info.hintPairs.length === 4)) {
            info.issues.push(`/H must contain 2 or 4 integers`);
        }
        if (!Number.isFinite(info.firstPageObject) || info.firstPageObject <= 0) {
            info.issues.push(`/O missing or invalid`);
        }
        if (!Number.isFinite(info.endOfFirstPage) || info.endOfFirstPage <= 0) {
            info.issues.push(`/E missing or invalid`);
        }
        if (!Number.isFinite(info.pageCount) || info.pageCount <= 0) {
            info.issues.push(`/N missing or invalid`);
        }
        if (!Number.isFinite(info.mainXRefOffset) || info.mainXRefOffset < 0) {
            info.issues.push(`/T missing or invalid`);
        }
        return info;
    }
    function collectXrefOffsets(txt) {
        const seen = new Set();
        const offsets = [];
        const re = /startxref\s*(\d+)/g;
        let m;
        while ((m = re.exec(txt))) {
            const off = parseInt(m[1], 10);
            if (Number.isFinite(off) && off >= 0 && off < txt.length && !seen.has(off)) {
                seen.add(off);
                offsets.push(off);
            }
        }
        const linearization = inspectLinearizationDictionary(txt, txt.length);
        if (linearization.isLinearized && Number.isFinite(linearization.mainXRefOffset) && linearization.mainXRefOffset >= 0 && linearization.mainXRefOffset < txt.length && !seen.has(linearization.mainXRefOffset)) {
            seen.add(linearization.mainXRefOffset);
            offsets.push(linearization.mainXRefOffset);
        }
        return offsets.sort((a, b) => b - a);
    }
    function skipWhitespace(txt, pos) {
        let i = pos;
        while (i < txt.length) {
            const ch = txt.charCodeAt(i);
            if (ch === 9 || ch === 10 || ch === 12 || ch === 13 || ch === 32) {
                i++;
                continue;
            }
            break;
        }
        return i;
    }
    function sliceXrefSection(txt, offset) {
        const start = skipWhitespace(txt, offset);
        const next = txt.indexOf('startxref', start + 4);
        return next !== -1 ? txt.substring(start, next) : txt.substring(start);
    }
    async function parseXrefStreamAt(offset, txt, bytes, preferRoot) {
        const start = skipWhitespace(txt, offset);
        const objMatch = txt.substring(start, start + 80).match(/^(\d+)\s+(\d+)\s+obj/);
        if (!objMatch)
            return { prev: 0 };
        const key = `${objMatch[1]} ${objMatch[2]}`;
        let obj = objects.get(key);
        if (!obj)
            obj = parseObjectAtOffset(start, parseInt(objMatch[1], 10), parseInt(objMatch[2], 10));
        if (!obj || !/\/Type\s*\/XRef\b/.test(obj.dict || ''))
            return { prev: 0 };
        if (!obj.decoded) {
            await extractAndDecodeStream(obj, bytes, txt);
            obj.processed = true;
        }
        parseXrefStream(obj);
        if (preferRoot && !rootKey) {
            const mRoot = obj.dict.match(/\/Root\s+(\d+)\s+(\d+)\s+R/);
            if (mRoot)
                rootKey = `${mRoot[1]} ${mRoot[2]}`;
        }
        const prevMatch = obj.dict.match(/\/Prev\s+(\d+)/);
        return { prev: prevMatch ? parseInt(prevMatch[1], 10) || 0 : 0 };
    }
    function parseTraditionalXrefAt(offset, txt, preferRoot) {
        const section = sliceXrefSection(txt, offset);
        parseTraditionalXref(section);
        const trailerMatch = section.match(/trailer[\s\r\n]*<<([\s\S]*?)>>/);
        if (preferRoot && !rootKey && trailerMatch) {
            const rootMatch = trailerMatch[1].match(/\/Root\s+(\d+)\s+(\d+)\s+R/);
            if (rootMatch)
                rootKey = `${rootMatch[1]} ${rootMatch[2]}`;
        }
        const prevMatch = trailerMatch && trailerMatch[1].match(/\/Prev\s+(\d+)/);
        // Hybrid-reference files (ISO 32000-2 §7.5.8.4): the classic table's trailer
        // may carry /XRefStm <offset> pointing at a cross-reference STREAM that holds
        // the compressed (Type-2) entries the classic table can't express. Surface it
        // so the caller also parses that stream and merges its entries.
        const xrefStmMatch = trailerMatch && trailerMatch[1].match(/\/XRefStm\s+(\d+)/);
        return {
            prev: prevMatch ? parseInt(prevMatch[1], 10) || 0 : 0,
            xrefStm: xrefStmMatch ? parseInt(xrefStmMatch[1], 10) || 0 : 0
        };
    }
    async function legacyDiscoverRootAndXrefs(txt, bytes) {
        rootKey = '';
        const candidateOffsets = collectXrefOffsets(txt);
        const visitedOffsets = new Set();
        const queue = candidateOffsets.slice();
        if (!queue.length) {
            const legacyIdx = txt.indexOf('xref');
            if (legacyIdx !== -1)
                queue.push(legacyIdx);
        }
        while (queue.length) {
            const offset = queue.shift();
            if (!Number.isFinite(offset) || offset < 0 || offset >= txt.length)
                continue;
            if (visitedOffsets.has(offset))
                continue;
            visitedOffsets.add(offset);
            const snippetStart = skipWhitespace(txt, offset);
            const snippet = txt.substring(snippetStart, snippetStart + 4);
            let prev = 0;
            if (snippet.startsWith('xref')) {
                const res = parseTraditionalXrefAt(offset, txt, !rootKey);
                prev = res.prev;
                debugInfo.push(`[XRef] Parsed traditional xref at offset ${offset}`);
                // Hybrid-reference: merge the /XRefStm cross-reference stream (its
                // Type-2 compressed entries). The classic table was parsed first so
                // its entries take precedence for shared object numbers (§7.5.8.4).
                if (res.xrefStm > 0 && !visitedOffsets.has(res.xrefStm)) {
                    visitedOffsets.add(res.xrefStm);
                    try {
                        await parseXrefStreamAt(res.xrefStm, txt, bytes, false);
                        debugInfo.push(`[XRef] Merged hybrid /XRefStm at offset ${res.xrefStm}`);
                    }
                    catch (e) {
                        debugInfo.push(`[XRef] Hybrid /XRefStm parse at ${res.xrefStm} failed: ${e && e.message ? e.message : e}`);
                    }
                }
            }
            else {
                const res = await parseXrefStreamAt(offset, txt, bytes, !rootKey);
                prev = res.prev;
                debugInfo.push(`[XRef] Parsed xref stream at offset ${offset}`);
            }
            if (prev > 0 && !visitedOffsets.has(prev)) {
                debugInfo.push(`[XRef] Queued /Prev offset ${prev}`);
                queue.push(prev);
            }
        }
        if (!rootKey) {
            const tr = /trailer[\s\r\n]*<<([\s\S]*?)>>/g;
            let m, lastTrailer = '';
            while ((m = tr.exec(txt)))
                lastTrailer = m[1];
            if (lastTrailer) {
                const m2 = lastTrailer.match(/\/Root\s+(\d+)\s+(\d+)\s+R/);
                if (m2)
                    rootKey = `${m2[1]} ${m2[2]}`;
            }
        }
        if (rootKey) {
            const [num, gen] = rootKey.split(' ').map(Number);
            await loadObject(num, gen);
        }
    }
    function qpdfJsonValueToPdfSyntax(value) {
        if (value == null)
            return 'null';
        if (Array.isArray(value))
            return `[ ${value.map(qpdfJsonValueToPdfSyntax).join(' ')} ]`;
        if (typeof value === 'number' || typeof value === 'boolean')
            return String(value);
        if (typeof value === 'string') {
            if (/^\/[^\s<>\[\]{}()]+$/.test(value) || /^\d+\s+\d+\s+R$/.test(value))
                return value;
            return `(${String(value).replace(/([\\()])/g, '\\$1')})`;
        }
        if (typeof value === 'object') {
            const parts = [];
            for (const [key, child] of Object.entries(value)) {
                const pdfKey = String(key).startsWith('/') ? key : `/${key}`;
                parts.push(`${pdfKey} ${qpdfJsonValueToPdfSyntax(child)}`);
            }
            return `<< ${parts.join(' ')} >>`;
        }
        return 'null';
    }
    function qpdfObjectBody(row) {
        if (!row)
            return '';
        if (Object.prototype.hasOwnProperty.call(row, 'value'))
            return qpdfJsonValueToPdfSyntax(row.value);
        if (row.stream) {
            const dict = row.stream.dict || {};
            return `${qpdfJsonValueToPdfSyntax(dict)}\nstream\nendstream`;
        }
        return '';
    }
    function qpdfRefKey(ref) {
        const match = typeof ref === 'string' ? ref.match(/^(\d+)\s+(\d+)\s+R$/) : null;
        return match ? `${match[1]} ${match[2]}` : '';
    }
    function qpdfObjectEntry(objectsSection, key) {
        return objectsSection && key ? objectsSection[`obj:${key} R`] : null;
    }
    function collectQpdfPages(objectsSection, pageTreeKey, visited, out) {
        if (!pageTreeKey || visited.has(pageTreeKey))
            return;
        visited.add(pageTreeKey);
        const row = qpdfObjectEntry(objectsSection, pageTreeKey);
        const value = row && row.value;
        if (!value || typeof value !== 'object')
            return;
        if (value['/Type'] === '/Page') {
            const parts = pageTreeKey.split(/\s+/).map(Number);
            if (Number.isFinite(parts[0]))
                out.push({ num: parts[0], gen: Number.isFinite(parts[1]) ? parts[1] : 0 });
            return;
        }
        const kids = Array.isArray(value['/Kids']) ? value['/Kids'] : [];
        for (const kid of kids) {
            collectQpdfPages(objectsSection, qpdfRefKey(kid), visited, out);
        }
    }
    function hydrateFromQpdfStructureJson(payload) {
        const qpdfArray = payload && Array.isArray(payload.qpdf) ? payload.qpdf : null;
        const objectsSection = qpdfArray && qpdfArray[1];
        if (!objectsSection || typeof objectsSection !== 'object')
            return false;
        for (const [key, row] of Object.entries(objectsSection)) {
            const match = key.match(/^obj:(\d+)\s+(\d+)\s+R$/);
            if (!match)
                continue;
            // qpdf JSON intentionally omits stream bytes. Do not cache these
            // placeholder stream objects, or /Contents, font, and image streams
            // may resolve to empty data instead of being loaded from file bytes.
            if (row && row.stream)
                continue;
            const num = parseInt(match[1], 10);
            const gen = parseInt(match[2], 10) || 0;
            const body = qpdfObjectBody(row);
            if (body)
                store(num, gen, body, 'analyzer', -1);
        }
        const trailer = objectsSection.trailer && objectsSection.trailer.value;
        const qpdfRootKey = qpdfRefKey(trailer && trailer['/Root']);
        if (qpdfRootKey)
            rootKey = qpdfRootKey;
        pages.length = 0;
        const orderedPages = payload && payload.keypdf && Array.isArray(payload.keypdf.pageOrder)
            ? payload.keypdf.pageOrder
            : [];
        const pageBoxes = payload && payload.keypdf && payload.keypdf.pageBoxes instanceof Float64Array
            ? payload.keypdf.pageBoxes
            : null;
        const pageRotations = payload && payload.keypdf && payload.keypdf.pageRotations instanceof Int16Array
            ? payload.keypdf.pageRotations
            : null;
        for (let pageIndex = 0; pageIndex < orderedPages.length; pageIndex++) {
            const item = orderedPages[pageIndex];
            if (!Array.isArray(item) || item.length < 1)
                continue;
            const num = Number(item[0]);
            const gen = Number.isFinite(Number(item[1])) ? Number(item[1]) : 0;
            if (Number.isFinite(num) && num > 0) {
                const boxOffset = pageIndex * 4;
                const box = pageBoxes && boxOffset + 3 < pageBoxes.length
                    ? Array.from(pageBoxes.subarray(boxOffset, boxOffset + 4))
                    : null;
                pages.push({
                    num,
                    gen,
                    box,
                    rotate: pageRotations && pageIndex < pageRotations.length
                        ? Number(pageRotations[pageIndex]) || 0
                        : 0
                });
            }
        }
        if (pages.length) {
            debugInfo.push(`[QPDF] Using qpdf_get_page_n order for ${pages.length} pages.`);
        }
        else {
            const rootRow = qpdfObjectEntry(objectsSection, rootKey);
            const pagesKey = qpdfRefKey(rootRow && rootRow.value && rootRow.value['/Pages']);
            collectQpdfPages(objectsSection, pagesKey, new Set(), pages);
        }
        if (!pages.length) {
            for (const [key, row] of Object.entries(objectsSection)) {
                const match = key.match(/^obj:(\d+)\s+(\d+)\s+R$/);
                if (match && row && row.value && row.value['/Type'] === '/Page')
                    pages.push({ num: parseInt(match[1], 10), gen: parseInt(match[2], 10) || 0 });
            }
        }
        pagesTrustedByAnalyzer = pages.length > 0;
        dedupePagesInPlace();
        return !!rootKey || pages.length > 0;
    }
    function hydrateFromQpdfPageOrder(payload) {
        const orderedPages = payload && payload.keypdf && Array.isArray(payload.keypdf.pageOrder)
            ? payload.keypdf.pageOrder
            : [];
        const root = payload && payload.keypdf && Array.isArray(payload.keypdf.root)
            ? payload.keypdf.root
            : null;
        if (root && Number.isFinite(Number(root[0]))) {
            rootKey = `${Number(root[0])} ${Number.isFinite(Number(root[1])) ? Number(root[1]) : 0}`;
        }
        const compactTypes = payload && payload.keypdf && payload.keypdf.xrefTypes instanceof Uint8Array
            ? payload.keypdf.xrefTypes
            : null;
        const compactA = payload && payload.keypdf && payload.keypdf.xrefA instanceof Int32Array
            ? payload.keypdf.xrefA
            : null;
        const compactB = payload && payload.keypdf && payload.keypdf.xrefB instanceof Int32Array
            ? payload.keypdf.xrefB
            : null;
        if (compactTypes && compactA && compactB && typeof xrefEntries.installCompact === 'function') {
            if (typeof window !== 'undefined' && window.__pdfOpenProfile) {
                window.__pdfOpenProfile.compactXrefEntries = Number(payload.keypdf.xrefCount) || 0;
                window.__pdfOpenProfile.compactXrefSlots = compactTypes.length;
                window.__pdfOpenProfile.workerProfile = payload.keypdf.profile || null;
            }
            xrefEntries.clear();
            xrefEntries.installCompact(compactTypes, compactA, compactB, payload.keypdf.xrefCount);
        }
        if (!orderedPages.length)
            return false;
        pages.length = 0;
        for (const item of orderedPages) {
            if (!Array.isArray(item) || item.length < 1)
                continue;
            const num = Number(item[0]);
            const gen = Number.isFinite(Number(item[1])) ? Number(item[1]) : 0;
            if (Number.isFinite(num) && num > 0)
                pages.push({ num, gen });
        }
        pagesTrustedByAnalyzer = pages.length > 0;
        dedupePagesInPlace();
        if (pages.length) {
            debugInfo.push(`[QPDF] Using compact qpdf_get_page_n order for ${pages.length} pages.`);
        }
        return pages.length > 0 && xrefEntries.size > 0;
    }
    async function tryQpdfPageOrder(bytes) {
        const api = (typeof window !== 'undefined' && window.__qpdfStructure) ||
            (typeof globalThis !== 'undefined' && globalThis.__qpdfStructure) ||
            null;
        if (!api || typeof api.parsePageOrder !== 'function')
            return false;
        try {
            const payload = await api.parsePageOrder(bytes);
            const ok = hydrateFromQpdfPageOrder(payload);
            if (ok) {
                if (typeof window !== 'undefined')
                    window.__pdfPageTreeSource = 'qpdf';
                debugInfo.push(`[QPDF] Parsed page order via compact qpdf WASM path (${pages.length} pages).`);
            }
            return ok;
        }
        catch (err) {
            debugInfo.push(`[QPDF] compact page order parse failed: ${err && err.message ? err.message : err}`);
            return false;
        }
    }
    async function tryQpdfStructure(bytes) {
        const api = (typeof window !== 'undefined' && window.__qpdfStructure) ||
            (typeof globalThis !== 'undefined' && globalThis.__qpdfStructure) ||
            null;
        if (!api || typeof api.parseStructure !== 'function')
            return false;
        try {
            const payload = await api.parseStructure(bytes);
            const ok = hydrateFromQpdfStructureJson(payload);
            if (ok) {
                if (typeof window !== 'undefined')
                    window.__pdfPageTreeSource = 'qpdf';
                debugInfo.push(`[QPDF] Parsed catalog/page tree via qpdf WASM (${pages.length} pages).`);
            }
            return ok;
        }
        catch (err) {
            debugInfo.push(`[QPDF] qpdf WASM structure parse failed: ${err && err.message ? err.message : err}`);
            return false;
        }
    }
    async function installPendingFontsForEditing(options = {}) {
        const targetPageKey = typeof options === 'string'
            ? options
            : (options && typeof options.pageKey === 'string' ? options.pageKey : '');
        let count = 0;
        const installedKeys = [];
        for (const [installKey, info] of _pendingFontInstalls) {
            if (targetPageKey && info && info.pageKey && info.pageKey !== targetPageKey) {
                continue;
            }
            try {
                await installEmbeddedFontCss(info.cssFamily, info.bytes, info.style, info.weight, { cmapPairs: info.cmapPairs, allowKeyFont: true });
                count++;
                installedKeys.push(installKey);
            } catch (_) {}
        }
        for (const installKey of installedKeys) {
            _pendingFontInstalls.delete(installKey);
        }
        if (!targetPageKey && count > 0) {
            _pendingFontInstalls.clear();
        }
        if (count > 0) console.log(`[FontCache] Installed ${count} pending fonts for editing${targetPageKey ? ` on page ${targetPageKey}` : ''}`);
    }
    if (typeof window !== 'undefined') {
        window.cacheFontsFromResources = cacheFontsFromResources;
        window.__pdfInstallFontsForEditing = installPendingFontsForEditing;
        window.__diagFonts = function() {
            console.group('[FontDiag] document.fonts contents');
            let count = 0;
            for (const f of document.fonts) {
                console.log(`  ${f.family} | style=${f.style} weight=${f.weight} | status=${f.status}`);
                count++;
            }
            console.log(`Total: ${count} fonts`);
            console.log('keyfontConvertFontBytes available:', typeof window.keyfontConvertFontBytes === 'function');
            console.groupEnd();
        };
    }
    async function discoverRootAndXrefs(txt, bytes) {
        if (typeof window !== 'undefined')
            window.__pdfPageTreeSource = '';
        const openProfile = (typeof window !== 'undefined')
            ? (window.__pdfOpenProfile = window.__pdfOpenProfile || {})
            : null;
        const timed = async (name, task) => {
            const started = performance.now();
            try {
                return await task();
            }
            finally {
                if (openProfile)
                    openProfile[name] = (openProfile[name] || 0) + performance.now() - started;
            }
        };
        const savedRootKey = rootKey;
        const usedFastPageOrder = await timed('pageOrderMs', () => tryQpdfPageOrder(bytes));
        if (usedFastPageOrder)
            return;
        // For large files (>8MB) where we don't have the full file as text, try the
        // worker analyzer first using only a head+tail probe (~68KB). This avoids the
        // expensive full-file TextDecoder decode (e.g. ~200ms for a 200MB PDF) when
        // the worker can parse the xref/page structure directly from bytes.
        const needsFullDecode = typeof txt !== 'string' || txt.length !== bytes.length;
        if (needsFullDecode && bytes.length > 8 * 1024 * 1024) {
            const dec = new TextDecoder('latin1');
            const probeTxt = dec.decode(bytes.subarray(0, Math.min(bytes.length, 4096)))
                + '\n' + dec.decode(bytes.subarray(Math.max(0, bytes.length - 65536)));
            const usedWorkerEarly = await timed('advancedAnalyzerMs', () => tryAdvancedAnalyzer(probeTxt, bytes));
            if (usedWorkerEarly) {
                debugInfo.push('[Parser] Worker analyzer succeeded with probe text; skipped full-file decode.');
                return;
            }
        }
        // Compatibility fallback only: the fast native byte parser needs no
        // whole-file string. Build it lazily only for malformed/unsupported xref
        // structures that require the legacy scanner.
        if (needsFullDecode) {
            txt = new TextDecoder('latin1').decode(bytes);
            fileText = txt;
            if (typeof window !== 'undefined') window.__pdfFileText = txt;
        }
        try {
            await timed('legacyXrefMs', () => legacyDiscoverRootAndXrefs(txt, bytes));
        }
        catch (err) {
            rootKey = savedRootKey || rootKey;
            debugInfo.push(`[XRef] Legacy xref offset discovery failed: ${err && err.message ? err.message : err}`);
        }
        const usedQpdf = await timed('structureMs', () => tryQpdfStructure(bytes));
        if (usedQpdf)
            return;
        // For large files where we already tried the worker early (above), skip the
        // retry — the worker operates on bytes, so a second call would produce the
        // same result. For small files or files that had the full text, try normally.
        const workerAlreadyTried = needsFullDecode && bytes.length > 8 * 1024 * 1024;
        // Headless first-page export only needs a valid root/xref map; it can
        // walk the page tree lazily below. Avoid parsing the entire document a
        // second time in the analyzer worker after legacy xref discovery has
        // already succeeded. The render API retries the analyzer if page-tree
        // collection subsequently produces no pages.
        const useReadyXref = typeof window !== 'undefined'
            && window.__PDF_RENDER_USE_READY_XREF === true
            && xrefEntries.size > 0 && !!rootKey;
        const usedAdvanced = (workerAlreadyTried || useReadyXref)
            ? (xrefEntries.size > 0)
            : await timed('advancedAnalyzerMs', () => tryAdvancedAnalyzer(txt, bytes));
        if (!usedAdvanced && xrefEntries.size === 0) {
            const allowLegacyMainThreadParse = typeof window !== 'undefined' && window.__PDF_ALLOW_MAIN_THREAD_LEGACY_PARSE__ === true;
            if (allowLegacyMainThreadParse) {
                await legacyDiscoverRootAndXrefs(txt, bytes);
            }
            else {
                debugInfo.push('[Parser] Worker parser unavailable/failed; legacy main-thread parser disabled.');
                return;
            }
        }
    }
            return { cssEscape, base64FromLatin1, latin1ToUint8, parseToUnicodeCMap, parseCIDCMap, installEmbeddedFontCss, parseEncodingDifferences, parseEncodingDict, parseNumericArray, extractSimpleFontMetrics, extractBracketBody, fetchDescendantFontDicts, extractCidToGidMap, isCFFLike, detectOpenTypeOutlineKind, extractCFFTableFromOpenTypeBytes, normalizeFontBaseName, resolveStandardAdobeAlias, getBundledBaseFontMapping, ensureStandardFontCache, readStandardFontFromCache, loadStandardAdobeFont, prefetchStandardFonts, collectReferencedFontKeys, cacheFontsFromResources, cacheFontsForPageContent, getPdfAnalyzerWorkerUrl, rejectAllAnalyzerWorkerRequests, ensurePdfAnalyzerWorker, runAdvancedAnalyzerInWorker, getAdvancedAnalyzerInstance, extractBodyFromOffsets, countDuplicateObjectHeaders, hydrateFromAnalyzerPayload, hydrateFromAnalyzer, tryAdvancedAnalyzer, parseLinearizationInt, parseLinearizationArray, inspectLinearizationDictionary, collectXrefOffsets, skipWhitespace, sliceXrefSection, parseXrefStreamAt, parseTraditionalXrefAt, legacyDiscoverRootAndXrefs, hydrateFromQpdfStructureJson, hydrateFromQpdfPageOrder, tryQpdfPageOrder, tryQpdfStructure, discoverRootAndXrefs };
        }
    }).call(ctx);
};
