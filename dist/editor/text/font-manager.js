// Font Manager - Font orchestration and text rendering
// Coordinates TTF, CFF, Type1 font parsing and rendering

(function() {
  // Access font parser classes from window
  const TTF = (typeof window !== 'undefined' && window.TTF) || class {};
  const CFFFont = (typeof window !== 'undefined' && window.CFFFont) || class {};
  const Type1Font = (typeof window !== 'undefined' && window.Type1Font) || class {};
  const guessGlyphNameFromChar = (typeof window !== 'undefined' && window.guessGlyphNameFromChar) || function() { return null; };
  const glyphNameToUnicode = (typeof window !== 'undefined' && window.glyphNameToUnicode) || function() { return null; };
  const STANDARD_ENCODING_NAMES = (typeof window !== 'undefined' && window.STANDARD_ENCODING_NAMES) || [];
  // WinAnsiEncoding character code to glyph name mapping (ISO 32000-2:2020 Annex D Table D.2)
  // Sparse array with only the non-ASCII codes that are commonly missing from TrueType cmap tables
  const WINANSI_ENCODING = [];
  WINANSI_ENCODING[128] = 'Euro';
  WINANSI_ENCODING[130] = 'quotesinglbase';
  WINANSI_ENCODING[131] = 'florin';
  WINANSI_ENCODING[132] = 'quotedblbase';
  WINANSI_ENCODING[133] = 'ellipsis';
  WINANSI_ENCODING[134] = 'dagger';
  WINANSI_ENCODING[135] = 'daggerdbl';
  WINANSI_ENCODING[136] = 'circumflex';
  WINANSI_ENCODING[137] = 'perthousand';
  WINANSI_ENCODING[138] = 'Scaron';
  WINANSI_ENCODING[139] = 'guilsinglleft';
  WINANSI_ENCODING[140] = 'OE';
  WINANSI_ENCODING[142] = 'Zcaron';
  WINANSI_ENCODING[145] = 'quoteleft';
  WINANSI_ENCODING[146] = 'quoteright';
  WINANSI_ENCODING[147] = 'quotedblleft';
  WINANSI_ENCODING[148] = 'quotedblright';
  WINANSI_ENCODING[149] = 'bullet';
  WINANSI_ENCODING[150] = 'endash';
  WINANSI_ENCODING[151] = 'emdash';
  WINANSI_ENCODING[152] = 'tilde';
  WINANSI_ENCODING[153] = 'trademark';
  WINANSI_ENCODING[154] = 'scaron';
  WINANSI_ENCODING[155] = 'guilsinglright';
  WINANSI_ENCODING[156] = 'oe';
  WINANSI_ENCODING[158] = 'zcaron';
  WINANSI_ENCODING[159] = 'Ydieresis';

  const ZAPF_DINGBATS_GLYPH_NAMES = [
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
    'space', 'a1', 'a2', 'a202', 'a3', 'a4', 'a5', 'a119', 'a118', 'a117', 'a11', 'a12', 'a13', 'a14', 'a15', 'a16',
    'a105', 'a17', 'a18', 'a19', 'a20', 'a21', 'a22', 'a23', 'a24', 'a25', 'a26', 'a27', 'a28', 'a6', 'a7', 'a8',
    'a9', 'a10', 'a29', 'a30', 'a31', 'a32', 'a33', 'a34', 'a35', 'a36', 'a37', 'a38', 'a39', 'a40', 'a41', 'a42',
    'a43', 'a44', 'a45', 'a46', 'a47', 'a48', 'a49', 'a50', 'a51', 'a52', 'a53', 'a54', 'a55', 'a56', 'a57', 'a58',
    'a59', 'a60', 'a61', 'a62', 'a63', 'a64', 'a65', 'a66', 'a67', 'a68', 'a69', 'a70', 'a71', 'a72', 'a73', 'a74',
    'a203', 'a75', 'a204', 'a76', 'a77', 'a78', 'a79', 'a81', 'a82', 'a83', 'a84', 'a97', 'a98', 'a99', 'a100', '',
    'a89', 'a90', 'a93', 'a94', 'a91', 'a92', 'a205', 'a85', 'a206', 'a86', 'a87', 'a88', 'a95', 'a96', '', '',
    '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
    '', '', '', 'a101', 'a102', 'a103', 'a104', 'a106', 'a107', 'a108', 'a112', 'a111', 'a110', 'a109', 'a120', 'a121', 'a122',
    'a123', 'a124', 'a125', 'a126', 'a127', 'a128', 'a129', 'a130', 'a131', 'a132', 'a133', 'a134', 'a135', 'a136', 'a137', 'a138',
    'a139', 'a140', 'a141', 'a142', 'a143', 'a144', 'a145', 'a146', 'a147', 'a148', 'a149', 'a150', 'a151', 'a152', 'a153', 'a154',
    'a155', 'a156', 'a157', 'a158', 'a159', 'a160', 'a161', 'a163', 'a164', 'a196', 'a165', 'a192', 'a166', 'a167', 'a168', 'a169',
    'a170', 'a171', 'a172', 'a173', 'a162', 'a174', 'a175', 'a176', 'a177', 'a178', 'a179', 'a193', 'a180', 'a199', 'a181', 'a200',
    'a182', '', 'a201', 'a183', 'a184', 'a197', 'a185', 'a194', 'a198', 'a186', 'a195', 'a187', 'a188', 'a189', 'a190', 'a191',
    ''
  ];

function decodePdfString(inner) {
    let out = '';
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch === '\\') {
            i++;
            if (i >= inner.length)
                break;
            const n = inner[i];
            if (/[0-7]/.test(n)) {
                let oct = n;
                if (/[0-7]/.test(inner[i + 1] || '')) {
                    i++;
                    oct += inner[i];
                    if (/[0-7]/.test(inner[i + 1] || '')) {
                        i++;
                        oct += inner[i];
                    }
                }
                out += String.fromCharCode(parseInt(oct, 8));
            }
            else if (n === 'n')
                out += '\n';
            else if (n === 'r')
                out += '\r';
            else if (n === 't')
                out += '\t';
            else if (n === 'b')
                out += '\b';
            else if (n === 'f')
                out += '\f';
            else if (n === '\r' || n === '\n') {
                // Line continuation in literal strings: backslash + EOL
                // does not emit a character.
                if (n === '\r' && inner[i + 1] === '\n')
                    i++;
            }
            else if (n === '(')
                out += '(';
            else if (n === ')')
                out += ')';
            else if (n === '\\')
                out += '\\';
            else
                out += n;
        }
        else {
            out += ch;
        }
    }
    return out;
}
function decodePdfNameToken(name) {
    if (typeof name !== 'string' || name.length === 0)
        return name;
    // PDF name objects may encode bytes as #xx (ISO 32000 lexical conventions).
    return name.replace(/#([0-9A-Fa-f]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}
function canonicalFontLookupName(name) {
    return String(name || '')
        .replace(/^[A-Z]{6}\+/, '')
        .replace(/^\//, '')
        .replace(/[^a-z0-9]+/gi, '')
        .toLowerCase();
}
function getPdfWasmApi() {
    const api = (typeof globalThis !== 'undefined' && globalThis.__pdfWasm)
        || (typeof window !== 'undefined' && window.__pdfWasm)
        || null;
    if (api && typeof api.isReady === 'function' && api.isReady()) {
        return api;
    }
    return null;
}
const fontMapBuildCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
const glyphVectorCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
const fontVectorCacheIds = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
const glyphVectorByCharId = typeof Map !== 'undefined' ? new Map() : null;
let nextFontVectorCacheId = 1;
let nextGlyphCharId = 1;

function getFontVectorCache(font) {
    if (!font || !glyphVectorCache)
        return null;
    let cache = glyphVectorCache.get(font);
    if (!cache) {
        cache = new Map();
        glyphVectorCache.set(font, cache);
    }
    return cache;
}
function getFontVectorCacheId(font) {
    if (!font || !fontVectorCacheIds)
        return 'font-0';
    let id = fontVectorCacheIds.get(font);
    if (!id) {
        id = `font-${nextFontVectorCacheId++}`;
        fontVectorCacheIds.set(font, id);
    }
    return id;
}
function buildTtfGlyphVectorCommands(contours) {
    const commands = [];
    for (const pts of contours || []) {
        if (!pts || !pts.length)
            continue;
        const n = pts.length;
        const get = (i) => pts[(i + n) % n];
        let s = pts.findIndex(p => p.on);
        let start;
        if (s === -1) {
            const p0 = pts[0];
            const p1 = pts[n - 1];
            start = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
            s = 0;
        }
        else {
            start = pts[s];
        }
        commands.push(['M', start.x, start.y]);
        let i = s + 1;
        while (i < s + 1 + n) {
            const curr = get(i);
            if (curr.on) {
                commands.push(['L', curr.x, curr.y]);
                i++;
            }
            else {
                const next = get(i + 1);
                if (next.on) {
                    commands.push(['Q', curr.x, curr.y, next.x, next.y]);
                    i += 2;
                }
                else {
                    const midx = (curr.x + next.x) / 2;
                    const midy = (curr.y + next.y) / 2;
                    commands.push(['Q', curr.x, curr.y, midx, midy]);
                    i += 1;
                }
            }
        }
        commands.push(['Z']);
    }
    return commands;
}
function buildType1GlyphVectorCommands(path) {
    const commands = [];
    for (const seg of path || []) {
        if (!seg || !seg.cmd)
            continue;
        if (seg.cmd === 'M') {
            commands.push(['M', seg.x || 0, seg.y || 0]);
        }
        else if (seg.cmd === 'L') {
            commands.push(['L', seg.x || 0, seg.y || 0]);
        }
        else if (seg.cmd === 'C') {
            commands.push(['C', seg.x1 || 0, seg.y1 || 0, seg.x2 || 0, seg.y2 || 0, seg.x3 || 0, seg.y3 || 0]);
        }
        else if (seg.cmd === 'Z') {
            commands.push(['Z']);
        }
    }
    return commands;
}
function buildPath2DFromGlyphCommands(commands) {
    if (typeof Path2D === 'undefined' || !Array.isArray(commands) || !commands.length)
        return null;
    const path = new Path2D();
    for (const cmd of commands) {
        if (!cmd || !cmd.length)
            continue;
        if (cmd[0] === 'M') {
            path.moveTo(cmd[1], cmd[2]);
        }
        else if (cmd[0] === 'L') {
            path.lineTo(cmd[1], cmd[2]);
        }
        else if (cmd[0] === 'Q') {
            path.quadraticCurveTo(cmd[1], cmd[2], cmd[3], cmd[4]);
        }
        else if (cmd[0] === 'C') {
            path.bezierCurveTo(cmd[1], cmd[2], cmd[3], cmd[4], cmd[5], cmd[6]);
        }
        else if (cmd[0] === 'Z') {
            path.closePath();
        }
    }
    return path;
}
function getOrCreateGlyphVectorDefinition(font, glyphKey, kind, sourcePath) {
    const cache = getFontVectorCache(font);
    if (!cache || !glyphKey)
        return null;
    let entry = cache.get(glyphKey);
    if (entry)
        return entry;
    const commands = kind === 'ttf'
        ? buildTtfGlyphVectorCommands(sourcePath)
        : buildType1GlyphVectorCommands(sourcePath);
    entry = {
        glyphKey,
        charId: `${getFontVectorCacheId(font)}-char-${nextGlyphCharId++}`,
        commands,
        path2d: buildPath2DFromGlyphCommands(commands),
        svgPathData: null
    };
    cache.set(glyphKey, entry);
    if (glyphVectorByCharId) {
        glyphVectorByCharId.set(entry.charId, entry);
    }
    return entry;
}
function glyphCommandsToSvgPathData(commands) {
    if (!Array.isArray(commands) || !commands.length)
        return '';
    const format = (value) => {
        const n = Number(value);
        if (!Number.isFinite(n))
            return '0';
        const rounded = Math.round(n * 1000) / 1000;
        return Number.isInteger(rounded) ? String(rounded) : String(rounded);
    };
    const parts = [];
    for (const cmd of commands) {
        if (!cmd || !cmd.length)
            continue;
        if (cmd[0] === 'M') {
            parts.push(`M${format(cmd[1])} ${format(cmd[2])}`);
        }
        else if (cmd[0] === 'L') {
            parts.push(`L${format(cmd[1])} ${format(cmd[2])}`);
        }
        else if (cmd[0] === 'Q') {
            parts.push(`Q${format(cmd[1])} ${format(cmd[2])} ${format(cmd[3])} ${format(cmd[4])}`);
        }
        else if (cmd[0] === 'C') {
            parts.push(`C${format(cmd[1])} ${format(cmd[2])} ${format(cmd[3])} ${format(cmd[4])} ${format(cmd[5])} ${format(cmd[6])}`);
        }
        else if (cmd[0] === 'Z') {
            parts.push('Z');
        }
    }
    return parts.join(' ');
}
function getGlyphVectorSvgDefinitionByCharId(charId) {
    if (!charId || !glyphVectorByCharId)
        return null;
    const entry = glyphVectorByCharId.get(charId) || null;
    if (!entry)
        return null;
    if (!entry.svgPathData) {
        entry.svgPathData = glyphCommandsToSvgPathData(entry.commands);
    }
    return {
        charId: entry.charId,
        glyphKey: entry.glyphKey,
        pathData: entry.svgPathData || ''
    };
}
function normalizeFontLookupName(name) {
    return String(name || '')
        .replace(/^\//, '')
        .replace(/\.\d+$/, '');
}
function addFontLookupAliases(storeFont, payload, names) {
    if (typeof storeFont !== 'function' || !payload)
        return;
    for (const rawName of names || []) {
        const normalized = normalizeFontLookupName(rawName);
        if (!normalized)
            continue;
        storeFont(normalized, payload);
        const withoutSubset = normalized.replace(/^[A-Z]{6}\+/, '');
        if (withoutSubset && withoutSubset !== normalized) {
            storeFont(withoutSubset, payload);
        }
    }
}
function lookupPdfWidthValue(source, code) {
    if (source == null || !Number.isFinite(code))
        return null;
    if (source instanceof Map) {
        return source.has(code) ? source.get(code) : null;
    }
    if (Array.isArray(source)) {
        return code >= 0 && code < source.length ? source[code] : null;
    }
    if (typeof source === 'object') {
        return Object.prototype.hasOwnProperty.call(source, code) ? source[code] : null;
    }
    return null;
}
function getPdfAdvanceWidthForCode(pdfFont, code, fontUnitsPerEm) {
    if (!pdfFont || !Number.isFinite(code))
        return null;
    const widthsSource = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths;
    const firstChar = Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.firstChar) ? Number(pdfFont.firstChar) : null;
    let rawWidth = null;
    if ((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) && Array.isArray(widthsSource) && widthsSource.length > 0) {
        for (let i = 0; i < widthsSource.length; i += 2) {
            const startCID = Number(widthsSource[i]);
            const widthArray = widthsSource[i + 1];
            if (!Number.isFinite(startCID) || !Array.isArray(widthArray))
                continue;
            const idx = code - startCID;
            if (idx >= 0 && idx < widthArray.length) {
                rawWidth = lookupPdfWidthValue(widthArray, idx);
                break;
            }
        }
    }
    else if (Array.isArray(widthsSource) && firstChar != null) {
        rawWidth = lookupPdfWidthValue(widthsSource, code - firstChar);
    }
    else if (widthsSource) {
        rawWidth = lookupPdfWidthValue(widthsSource, code);
    }
    if (rawWidth == null && Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.missingWidth)) {
        rawWidth = pdfFont.missingWidth;
    }
    const widthNum = Number(rawWidth);
    if (!Number.isFinite(widthNum))
        return null;
    const unitsPerEm = Math.max(1, Number(fontUnitsPerEm) || 1000);
    return (widthNum * unitsPerEm) / 1000;
}
function getPdfCodesForUnicodeChar(pdfFont, char) {
    if (!pdfFont || typeof char !== 'string' || !char.length)
        return [];
    const codes = [];
    const pushCode = (code) => {
        const n = Number(code);
        if (!Number.isFinite(n) || codes.includes(n))
            return;
        codes.push(n);
    };
    const toUnicodeMap = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.toUnicode) && pdfFont.toUnicode.map;
    if (toUnicodeMap && typeof toUnicodeMap === 'object') {
        for (const [code, mapped] of Object.entries(toUnicodeMap)) {
            if (mapped === char) {
                pushCode(code);
            }
        }
    }
    const encodingMap = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encodingMap;
    if (encodingMap && typeof encodingMap === 'object') {
        for (const [code, mapped] of Object.entries(encodingMap)) {
            if (mapped === char) {
                pushCode(code);
            }
        }
    }
    const differences = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.differences;
    if (differences && typeof differences === 'object') {
        for (const [code, glyphName] of Object.entries(differences)) {
            if (glyphNameToUnicode(glyphName) === char) {
                pushCode(code);
            }
        }
    }
    if (char.length === 1) {
        pushCode(char.codePointAt(0));
    }
    return codes;
}
function getPreferredAdvanceUnits(fontEntry, char, resolvedAdvance, resolvedUnitsPerEm) {
    var _a;
    const pdfFont = fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.pdf;
    const fontUnitsPerEm = Math.max(1, Number(resolvedUnitsPerEm) || Number((_a = fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.ttf) === null || _a === void 0 ? void 0 : _a.unitsPerEm) || Number(fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.type1?.unitsPerEm) || Number(fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.cff?.unitsPerEm) || 1000);
    const candidateCodes = getPdfCodesForUnicodeChar(pdfFont, char);
    for (const code of candidateCodes) {
        const pdfAdvance = getPdfAdvanceWidthForCode(pdfFont, code, fontUnitsPerEm);
        if (Number.isFinite(pdfAdvance) && pdfAdvance > 0) {
            return pdfAdvance;
        }
    }
    return Number.isFinite(resolvedAdvance) && resolvedAdvance > 0 ? resolvedAdvance : fontUnitsPerEm * (char === ' ' ? 0.25 : 0.6);
}
function buildUnicodeGlyphNameCandidates(char) {
    const candidates = [];
    const push = (name) => {
        if (!name || candidates.includes(name))
            return;
        candidates.push(name);
    };
    if (typeof char !== 'string' || !char.length)
        return candidates;
    const guessed = guessGlyphNameFromChar(char);
    push(guessed);
    if (char === ' ')
        push('space');
    if (char.length === 1) {
        const cp = char.codePointAt(0);
        if (Number.isFinite(cp)) {
            const hex = cp.toString(16).toUpperCase();
            const pad = cp <= 0xFFFF ? 4 : 6;
            push(`uni${hex.padStart(pad, '0')}`);
            push(`u${hex.padStart(pad, '0')}`);
        }
    }
    push(char);
    return candidates;
}
function getGlyphAdvanceUnits(glyph, font, fallbackEm = 0.6) {
    var _a;
    const units = (font === null || font === void 0 ? void 0 : font.unitsPerEm) || ((_a = glyph === null || glyph === void 0 ? void 0 : glyph.metrics) === null || _a === void 0 ? void 0 : _a.unitsPerEm) || 1000;
    const adv = (glyph === null || glyph === void 0 ? void 0 : glyph.metrics) && Number(glyph.metrics.advanceWidth) > 0
        ? Number(glyph.metrics.advanceWidth)
        : Number(glyph === null || glyph === void 0 ? void 0 : glyph.advanceWidth);
    if (Number.isFinite(adv) && adv > 0)
        return { unitsPerEm: units, advance: adv };
    return { unitsPerEm: units, advance: units * fallbackEm };
}
function ensureVectorCharIdFromGlyph(font, glyph, kind, glyphKey) {
    if (!glyph || !font)
        return null;
    if (kind === 'ttf') {
        const contours = glyph.contours;
        if (!contours)
            return null;
        const entry = getOrCreateGlyphVectorDefinition(font, glyphKey || `ttf:auto:${glyph.index || glyph.id || 'unknown'}`, 'ttf', contours);
        return (entry === null || entry === void 0 ? void 0 : entry.charId) || null;
    }
    const path = glyph.path;
    if (!Array.isArray(path))
        return null;
    const entry = getOrCreateGlyphVectorDefinition(font, glyphKey || `ps:auto:${glyph.name || 'unknown'}`, 'ps', path);
    return (entry === null || entry === void 0 ? void 0 : entry.charId) || null;
}
function resolveTtfGlyphForUnicode(fontEntry, char) {
    var _a;
    const font = fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.ttf;
    if (!font || typeof font.cmap !== 'function' || typeof char !== 'string' || !char.length)
        return null;
    const cp = char.codePointAt(0);
    if (!Number.isFinite(cp))
        return null;
    let gid = font.cmap(cp) || 0;
    if ((!gid || gid === 0) && cp >= 0 && cp <= 0xFF) {
        gid = font.cmap(0xF000 + cp) || 0;
    }
    if ((!gid || gid === 0) && typeof font.nameToGlyphIndex === 'function') {
        const guessed = guessGlyphNameFromChar(char);
        if (guessed) {
            gid = font.nameToGlyphIndex(guessed) || 0;
        }
    }
    if (!gid || gid <= 0 || gid >= font.numGlyphs)
        return null;
    const glyph = font.loadGlyph(gid);
    if (!glyph)
        return null;
    const metrics = getGlyphAdvanceUnits(glyph, font, char === ' ' ? 0.25 : 0.6);
    return {
        charId: ensureVectorCharIdFromGlyph(font, glyph, 'ttf', `ttf:${gid}`),
        advance: metrics.advance,
        unitsPerEm: metrics.unitsPerEm,
        glyphName: ((_a = glyph === null || glyph === void 0 ? void 0 : glyph.name) !== null && _a !== void 0 ? _a : '') || '',
        kind: 'ttf'
    };
}
function resolveType1GlyphForUnicode(fontEntry, char) {
    const font = fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.type1;
    if (!font || typeof font.loadGlyphByName !== 'function' || typeof char !== 'string' || !char.length)
        return null;
    const candidates = buildUnicodeGlyphNameCandidates(char);
    for (const name of candidates) {
        if (!name)
            continue;
        const glyph = font.loadGlyphByName(name);
        if (!glyph)
            continue;
        const metrics = getGlyphAdvanceUnits(glyph, font, char === ' ' ? 0.25 : 0.6);
        return {
            charId: ensureVectorCharIdFromGlyph(font, glyph, 'ps', `type1:${glyph.name || name}`),
            advance: metrics.advance,
            unitsPerEm: metrics.unitsPerEm,
            glyphName: glyph.name || name,
            kind: 'type1'
        };
    }
    return null;
}
function cffHasNamedGlyph(font, name) {
    if (!font || !name)
        return false;
    if (font.charStrings && typeof font.charStrings.has === 'function' && font.charStrings.has(name))
        return true;
    const lower = String(name).toLowerCase();
    if (font.charStrings && typeof font.charStrings.keys === 'function') {
        for (const key of font.charStrings.keys()) {
            if (String(key).toLowerCase() === lower)
                return true;
        }
    }
    return false;
}
function isUsableCffGlyph(font, glyph) {
    var _a;
    if (!glyph)
        return false;
    const glyphName = ((_a = glyph === null || glyph === void 0 ? void 0 : glyph.name) !== null && _a !== void 0 ? _a : '') || '';
    if (glyphName && glyphName !== '.notdef' && glyphName !== (font === null || font === void 0 ? void 0 : font.defaultGlyphName))
        return true;
    if (Number.isFinite(glyph === null || glyph === void 0 ? void 0 : glyph.index) && glyph.index > 0)
        return true;
    return false;
}
function resolveCffGlyphForUnicode(fontEntry, char) {
    var _a;
    const font = fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.cff;
    const pdfFont = (fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.pdf) || null;
    if (!font || typeof char !== 'string' || !char.length)
        return null;
    const candidateCodes = getPdfCodesForUnicodeChar(pdfFont, char);
    if (typeof font.loadGlyphByCode === 'function') {
        for (const code of candidateCodes) {
            const glyph = font.loadGlyphByCode(code, pdfFont);
            if (!isUsableCffGlyph(font, glyph))
                continue;
            const metrics = getGlyphAdvanceUnits(glyph, font, char === ' ' ? 0.25 : 0.6);
            return {
                charId: ensureVectorCharIdFromGlyph(font, glyph, 'ps', `cff:${glyph.name || code}`),
                advance: metrics.advance,
                unitsPerEm: metrics.unitsPerEm,
                glyphName: ((_a = glyph.name) !== null && _a !== void 0 ? _a : '') || String(code),
                kind: 'cff'
            };
        }
    }
    if (typeof font.loadGlyphByName !== 'function')
        return null;
    const candidates = buildUnicodeGlyphNameCandidates(char);
    for (const name of candidates) {
        if (!name || !cffHasNamedGlyph(font, name))
            continue;
        const glyph = font.loadGlyphByName(name);
        if (!isUsableCffGlyph(font, glyph))
            continue;
        const metrics = getGlyphAdvanceUnits(glyph, font, char === ' ' ? 0.25 : 0.6);
        return {
            charId: ensureVectorCharIdFromGlyph(font, glyph, 'ps', `cff:${glyph.name || name}`),
            advance: metrics.advance,
            unitsPerEm: metrics.unitsPerEm,
            glyphName: glyph.name || name,
            kind: 'cff'
        };
    }
    return null;
}
function buildRebuiltGlyphPlacements(fontCache, fontName, editedText, options = null) {
    if (!fontCache || typeof editedText !== 'string' || !editedText.length)
        return { glyphPlacements: [], totalAdvance: 0, resolvedFont: null };
    const normalizedName = normalizeFontLookupName(fontName);
    const fonts = buildFontMapFromCache(fontCache);
    const fontEntry = fonts[fontName] || fonts[normalizedName] || null;
    if (!fontEntry)
        return { glyphPlacements: [], totalAdvance: 0, resolvedFont: null };
    const baseMatrix = Array.isArray(options === null || options === void 0 ? void 0 : options.baseMatrix) && options.baseMatrix.length >= 6
        ? options.baseMatrix.slice(0, 6).map((value) => Number(value) || 0)
        : null;
    if (!baseMatrix)
        return { glyphPlacements: [], totalAdvance: 0, resolvedFont: normalizedName || null };
    const fontSize = Math.max(0.0001, Number(options === null || options === void 0 ? void 0 : options.fontSize) || 12);
    const color = typeof (options === null || options === void 0 ? void 0 : options.color) === 'string' && options.color ? options.color : '#000000';
    const charSpacing = Number(options === null || options === void 0 ? void 0 : options.charSpacing) || 0;
    const wordSpacing = Number(options === null || options === void 0 ? void 0 : options.wordSpacing) || 0;
    const advanceHints = Array.isArray(options === null || options === void 0 ? void 0 : options.advanceHints)
        ? options.advanceHints.map((value) => {
            const n = Number(value);
            return Number.isFinite(n) && n >= 0 ? n : null;
        })
        : null;
    const glyphPlacements = [];
    let cursor = 0;
    const editedChars = Array.from(editedText);
    for (let index = 0; index < editedChars.length; index++) {
        const char = editedChars[index];
        const advanceHint = advanceHints && index < advanceHints.length ? advanceHints[index] : null;
        const resolved = resolveTtfGlyphForUnicode(fontEntry, char)
            || resolveType1GlyphForUnicode(fontEntry, char)
            || resolveCffGlyphForUnicode(fontEntry, char);
        if (!resolved) {
            const fallbackAdvance = (Number.isFinite(advanceHint) && advanceHint > 0)
                ? advanceHint
                : fontSize * (char === ' ' ? 0.25 : 0.6) + charSpacing + (char === ' ' ? wordSpacing : 0);
            cursor += fallbackAdvance;
            continue;
        }
        if (resolved.charId) {
            const baselineX = Number(baseMatrix[0]) || 0;
            const baselineY = Number(baseMatrix[1]) || 0;
            const baselineLen = Math.hypot(baselineX, baselineY) || 1;
            glyphPlacements.push({
                charId: resolved.charId,
                matrix: [
                    baseMatrix[0],
                    baseMatrix[1],
                    baseMatrix[2],
                    baseMatrix[3],
                    baseMatrix[4] + (baselineX / baselineLen) * cursor,
                    baseMatrix[5] + (baselineY / baselineLen) * cursor
                ],
                color
            });
        }
        const preferredAdvance = getPreferredAdvanceUnits(fontEntry, char, resolved.advance, resolved.unitsPerEm);
        // When advanceHint is available (from original selection rect widths), it already
        // includes proportional spacing — don't add charSpacing/wordSpacing again.
        // Only add spacing when using font-metric-derived advances.
        const useHint = Number.isFinite(advanceHint) && advanceHint > 0;
        const glyphAdvance = useHint
            ? advanceHint
            : (preferredAdvance * fontSize) / Math.max(1, resolved.unitsPerEm);
        cursor += glyphAdvance + (useHint ? 0 : charSpacing + (char === ' ' ? wordSpacing : 0));
    }
    return {
        glyphPlacements,
        totalAdvance: cursor,
        resolvedFont: normalizedName || fontName || null
    };
}
function traceGlyphVectorDefinition(target, entry, matrix, charPos, scale) {
    if (!target || !entry || !Array.isArray(entry.commands) || !entry.commands.length)
        return false;
    const offset = normalizeGlyphOffset(charPos);
    const commands = entry.commands;
    for (const cmd of commands) {
        if (!cmd || !cmd.length)
            continue;
        if (cmd[0] === 'M') {
            const pt = transformPoint(offset.x + cmd[1] * scale, offset.y + cmd[2] * scale, matrix);
            target.moveTo(pt[0], pt[1]);
        }
        else if (cmd[0] === 'L') {
            const pt = transformPoint(offset.x + cmd[1] * scale, offset.y + cmd[2] * scale, matrix);
            target.lineTo(pt[0], pt[1]);
        }
        else if (cmd[0] === 'Q') {
            const ctrl = transformPoint(offset.x + cmd[1] * scale, offset.y + cmd[2] * scale, matrix);
            const end = transformPoint(offset.x + cmd[3] * scale, offset.y + cmd[4] * scale, matrix);
            target.quadraticCurveTo(ctrl[0], ctrl[1], end[0], end[1]);
        }
        else if (cmd[0] === 'C') {
            const c1 = transformPoint(offset.x + cmd[1] * scale, offset.y + cmd[2] * scale, matrix);
            const c2 = transformPoint(offset.x + cmd[3] * scale, offset.y + cmd[4] * scale, matrix);
            const end = transformPoint(offset.x + cmd[5] * scale, offset.y + cmd[6] * scale, matrix);
            target.bezierCurveTo(c1[0], c1[1], c2[0], c2[1], end[0], end[1]);
        }
        else if (cmd[0] === 'Z') {
            target.closePath();
        }
    }
    return true;
}
function createStampedGlyphPath(entry, matrix, charPos, scale) {
    if (!entry || !entry.path2d || typeof Path2D === 'undefined' || typeof DOMMatrix === 'undefined')
        return null;
    const offset = normalizeGlyphOffset(charPos);
    try {
        const stamped = new Path2D();
        stamped.addPath(entry.path2d, new DOMMatrix([
            matrix[0] * scale,
            matrix[1] * scale,
            matrix[2] * scale,
            matrix[3] * scale,
            matrix[0] * offset.x + matrix[2] * offset.y + matrix[4],
            matrix[1] * offset.x + matrix[3] * offset.y + matrix[5]
        ]));
        return stamped;
    }
    catch (_) {
        return null;
    }
}
// Paint the cached glyph definition directly.  Creating a second Path2D and a
// DOMMatrix for every glyph is avoidable: Canvas applies its current transform
// when a cached Path2D is filled or stroked.  This keeps one Path2D per glyph
// while preserving the exact CTM * glyph-placement transform ordering.
function paintCachedGlyphPath(ctx, entry, matrix, charPos, scale, paint, fillRule) {
    if (!ctx || !entry || !entry.path2d || !Array.isArray(matrix) || matrix.length < 6)
        return false;
    const offset = normalizeGlyphOffset(charPos);
    try {
        ctx.save();
        ctx.transform(
            matrix[0] * scale,
            matrix[1] * scale,
            matrix[2] * scale,
            matrix[3] * scale,
            matrix[0] * offset.x + matrix[2] * offset.y + matrix[4],
            matrix[1] * offset.x + matrix[3] * offset.y + matrix[5]
        );
        if (paint === 'stroke') {
            ctx.stroke(entry.path2d);
        }
        else {
            try {
                ctx.fill(entry.path2d, fillRule || 'nonzero');
            }
            catch (_) {
                ctx.fill(entry.path2d);
            }
        }
        ctx.restore();
        return true;
    }
    catch (_) {
        try { ctx.restore(); } catch (_restoreErr) { }
        return false;
    }
}
function normalizeGlyphOffset(charPos) {
    if (charPos && typeof charPos === 'object') {
        return {
            x: Number.isFinite(charPos.x) ? charPos.x : 0,
            y: Number.isFinite(charPos.y) ? charPos.y : 0
        };
    }
    return { x: Number.isFinite(charPos) ? charPos : 0, y: 0 };
}
function createGlyphPlacementMatrix(matrix, charPos, scale) {
    if (!Array.isArray(matrix) || matrix.length < 6 || !Number.isFinite(scale))
        return null;
    const offset = normalizeGlyphOffset(charPos);
    return [
        matrix[0] * scale,
        matrix[1] * scale,
        matrix[2] * scale,
        matrix[3] * scale,
        matrix[0] * offset.x + matrix[2] * offset.y + matrix[4],
        matrix[1] * offset.x + matrix[3] * offset.y + matrix[5]
    ];
}
function computeFontCacheSignature(fontCache) {
    if (!fontCache)
        return 'null';
    let entries;
    if (fontCache instanceof Map) {
        entries = Array.from(fontCache.entries());
    }
    else if (typeof fontCache === 'object') {
        entries = Object.entries(fontCache);
    }
    else {
        return typeof fontCache;
    }
    const parts = [];
    for (const [key, data] of entries) {
        const safeData = data && typeof data === 'object' ? data : null;
        const ttfBytes = safeData && safeData.ttfBytes instanceof Uint8Array ? safeData.ttfBytes : null;
        const cffBytes = safeData && safeData.cffBytes instanceof Uint8Array ? safeData.cffBytes : null;
        const type1Bytes = safeData && safeData.type1Bytes instanceof Uint8Array ? safeData.type1Bytes : null;
        parts.push([
            String(key || ''),
            String((safeData && (safeData.name || safeData.cssFamily)) || ''),
            String((safeData && safeData.type) || ''),
            String((safeData && safeData.fontFileType) || ''),
            Number(ttfBytes ? ttfBytes.length : (safeData && safeData.ttf ? String(safeData.ttf).length : 0)) || 0,
            Number(cffBytes ? cffBytes.length : (safeData && safeData.cff ? String(safeData.cff).length : 0)) || 0,
            Number(type1Bytes ? type1Bytes.length : (safeData && safeData.type1 ? String(safeData.type1).length : 0)) || 0,
            Number((safeData && safeData.bytesPerChar) || 0) || 0,
            Number((safeData && safeData.firstChar) || 0) || 0,
            Number((safeData && safeData.lastChar) || 0) || 0
        ].join('|'));
    }
    return parts.join('||');
}
function tokenize(input, rawBytes, withOffsets) {
    var _a;
    const hasRawBytes = rawBytes instanceof Uint8Array && rawBytes.length > 0;
    const wasm = getPdfWasmApi();
    // The WASM tokenizer does not report per-token byte offsets, so when the
    // caller needs offsets (content-stream token-splice editing) fall through to
    // the JS tokenizer, which tracks the cursor and can stamp start/end.
    const forceWasmTokenizer = typeof window !== 'undefined' && window.__PDF_WASM_TOKENIZER === true;
    if (!withOffsets && forceWasmTokenizer && wasm && typeof wasm.tokenizePdf === 'function') {
        try {
            const wasmInput = hasRawBytes
                ? rawBytes
                : latin1ToBytes(typeof input === 'string' ? input : String(input || ''));
            const wasmTokens = wasm.tokenizePdf(wasmInput, hasRawBytes);
            if (Array.isArray(wasmTokens))
                return wasmTokens;
        }
        catch (_err) { /* fall back to JS tokenizer */ }
    }
    // Preserve 1:1 byte mapping when raw bytes are available so inline image data
    // is not corrupted by string decoding.
    const src = hasRawBytes
        ? bytesToLatin1(rawBytes)
        : (typeof input === 'string' ? input : String(input || ''));
    const byteView = hasRawBytes ? rawBytes : null;
    const tokens = [];
    let i = 0;
    const startPos = i; // Track starting position for DoS protection
    // Byte-offset stamping (opt-in via withOffsets): tokStart is set to the
    // cursor at the start of each token; pushTok records [start, end) into `src`
    // so a token's source text is exactly src.slice(start, end). end defaults to
    // the current cursor, overridable for branches that advance the cursor after
    // pushing (arrays, inline images).
    let tokStart = 0;
    const pushTok = (tok, endOverride) => {
        if (withOffsets) {
            tok.start = tokStart;
            tok.end = (endOverride != null ? endOverride : i);
        }
        tokens.push(tok);
        return tok;
    };
    const isWhiteByte = (b) => b === 0x20 || b === 0x0d || b === 0x0a || b === 0x09 || b === 0x0c;
    const readBalancedArray = (startIdx) => {
        let depth = 0;
        let bodyStart = -1;
        let pos = startIdx;
        while (pos < src.length) {
            const c = src[pos];
            if (c === '%') {
                pos++;
                while (pos < src.length && src[pos] !== '\n' && src[pos] !== '\r')
                    pos++;
                continue;
            }
            if (c === '(') {
                let strDepth = 1;
                pos++;
                while (pos < src.length && strDepth > 0) {
                    const strCh = src[pos];
                    if (strCh === '\\') {
                        pos += 2;
                        continue;
                    }
                    if (strCh === '(')
                        strDepth++;
                    else if (strCh === ')')
                        strDepth--;
                    pos++;
                }
                continue;
            }
            if (c === '<' && src[pos + 1] === '<') {
                let dictDepth = 1;
                pos += 2;
                while (pos < src.length && dictDepth > 0) {
                    const dictCh = src[pos];
                    if (dictCh === '%') {
                        pos++;
                        while (pos < src.length && src[pos] !== '\n' && src[pos] !== '\r')
                            pos++;
                        continue;
                    }
                    if (dictCh === '(') {
                        let strDepth = 1;
                        pos++;
                        while (pos < src.length && strDepth > 0) {
                            const strCh = src[pos];
                            if (strCh === '\\') {
                                pos += 2;
                                continue;
                            }
                            if (strCh === '(')
                                strDepth++;
                            else if (strCh === ')')
                                strDepth--;
                            pos++;
                        }
                        continue;
                    }
                    if (dictCh === '<' && src[pos + 1] === '<') {
                        dictDepth++;
                        pos += 2;
                        continue;
                    }
                    if (dictCh === '>' && src[pos + 1] === '>') {
                        dictDepth--;
                        pos += 2;
                        continue;
                    }
                    if (dictCh === '<') {
                        pos++;
                        while (pos < src.length && src[pos] !== '>')
                            pos++;
                        if (pos < src.length)
                            pos++;
                        continue;
                    }
                    pos++;
                }
                continue;
            }
            if (c === '<') {
                pos++;
                while (pos < src.length && src[pos] !== '>')
                    pos++;
                if (pos < src.length)
                    pos++;
                continue;
            }
            if (c === '[') {
                depth++;
                if (depth === 1)
                    bodyStart = pos + 1;
                pos++;
                continue;
            }
            if (c === ']') {
                depth--;
                if (depth === 0 && bodyStart !== -1) {
                    return {
                        body: src.slice(bodyStart, pos),
                        nextIndex: pos + 1
                    };
                }
                pos++;
                continue;
            }
            pos++;
        }
        return null;
    };
    while (i < src.length) {
        const ch = src[i];
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        tokStart = i; // first byte of the token about to be read
        // Inline image fast-path when raw bytes are present: capture the binary payload
        // and emit BI/INLINE/EI tokens so processCommands can render it.
        const inlineStart = i;
        if (byteView && src.substr(i, 2) === 'BI') {
            const idPos = src.indexOf('ID', i + 2);
            if (idPos !== -1) {
                const dictStr = src.slice(i + 2, idPos).trim();
                let dataStart = idPos + 2;
                if (dataStart < src.length && /\s/.test(src[dataStart]))
                    dataStart++;
                let endIdx = -1;
                for (let j = dataStart; j + 2 < byteView.length; j++) {
                    if (!isWhiteByte(byteView[j]))
                        continue;
                    if (byteView[j + 1] === 0x45 && byteView[j + 2] === 0x49 && (j + 3 >= byteView.length || isWhiteByte(byteView[j + 3]))) {
                        endIdx = j;
                        break;
                    }
                }
                if (endIdx !== -1) {
                    const bin = byteView.slice(dataStart, endIdx);
                    pushTok({ op: 'BI', args: [dictStr] }, endIdx + 3);
                    pushTok({ op: 'INLINE', args: [bin] }, endIdx + 3);
                    pushTok({ op: 'EI', args: [] }, endIdx + 3);
                    i = endIdx + 3; // skip whitespace + 'EI'
                    continue;
                }
            }
            // Fallback to normal tokenization if inline parsing fails
            i = inlineStart;
        }
        // Fix: Add length limit to prevent regex DoS on malicious comments
        if (ch === '%') {
            const commentStart = i;
            const maxCommentLen = (typeof window !== 'undefined' && ((_a = window.__pdfUtils) === null || _a === void 0 ? void 0 : _a.MAX_COMMENT_LENGTH)) || 10000;
            while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
                i++;
                // Protect against extremely long comments
                if (i - commentStart > maxCommentLen) {
                    console.warn('[tokenize] Extremely long comment detected, truncating');
                    break;
                }
            }
            continue;
        }
        if (ch === '(') {
            let raw = '';
            let depth = 1;
            i++;
            while (i < src.length && depth > 0) {
                const c = src[i];
                if (c === '\\') {
                    raw += '\\';
                    if (i + 1 < src.length) {
                        raw += src[i + 1];
                        i += 2;
                    }
                    else {
                        i++;
                    }
                    continue;
                }
                if (c === '(') {
                    depth++;
                    raw += '(';
                    i++;
                    continue;
                }
                if (c === ')') {
                    depth--;
                    if (depth > 0)
                        raw += ')';
                    i++;
                    continue;
                }
                raw += c;
                i++;
            }
            pushTok({ type: 'string', value: decodePdfString(raw) });
            continue;
        }
        if (ch === '<' && src[i + 1] === '<') {
            // Dictionary <<...>>
            let depth = 1;
            let dictContent = '';
            i += 2; // Skip <<
            while (i < src.length && depth > 0) {
                if (src[i] === '<' && src[i + 1] === '<') {
                    depth++;
                    dictContent += '<<';
                    i += 2;
                    continue;
                }
                if (src[i] === '>' && src[i + 1] === '>') {
                    depth--;
                    if (depth > 0) {
                        dictContent += '>>';
                        i += 2;
                    } else {
                        i += 2; // Skip closing >>
                    }
                    continue;
                }
                dictContent += src[i];
                i++;
            }
            // Parse dictionary content into key-value pairs
            const dictTokens = tokenize(dictContent);
            const dict = {};
            for (let j = 0; j < dictTokens.length - 1; j++) {
                if (dictTokens[j].type === 'name') {
                    const key = decodePdfNameToken(dictTokens[j].value);
                    const nextToken = dictTokens[j + 1];
                    if (nextToken.type === 'hexstring') {
                        // Convert hex string bytes to hex string for ActualText
                        const hexBytes = nextToken.bytes;
                        let hexStr = '<';
                        for (let b = 0; b < hexBytes.length; b++) {
                            hexStr += hexBytes[b].toString(16).padStart(2, '0');
                        }
                        hexStr += '>';
                        dict[key] = hexStr;
                    } else if (nextToken.type === 'string') {
                        dict[key] = nextToken.value;
                    } else if (nextToken.type === 'number') {
                        dict[key] = nextToken.value;
                    } else if (nextToken.type === 'name') {
                        dict[key] = decodePdfNameToken(nextToken.value);
                    } else if (nextToken.type === 'array') {
                        dict[key] = nextToken.value;
                    }
                    j++; // Skip the value token
                }
            }
            pushTok({ type: 'dictionary', value: dict });
            continue;
        }
        if (ch === '<' && src[i + 1] !== '<') {
            let hex = '';
            i++;
            while (i < src.length && src[i] !== '>') {
                if (!/\s/.test(src[i]))
                    hex += src[i];
                i++;
            }
            if (src[i] === '>')
                i++;
            if (hex.length % 2 === 1)
                hex += '0';
            const bytes = new Uint8Array(hex.length / 2);
            for (let k = 0; k < hex.length; k += 2) {
                bytes[k / 2] = parseInt(hex.slice(k, k + 2), 16) & 0xFF;
            }
            pushTok({ type: 'hexstring', bytes });
            continue;
        }
        if (ch === '[') {
            const parsed = readBalancedArray(i);
            if (!parsed) {
                i++;
                continue;
            }
            pushTok({ type: 'array', value: tokenize(parsed.body.trim()) }, parsed.nextIndex);
            i = parsed.nextIndex;
            continue;
        }
        // Handle name tokens starting with /
        if (ch === '/') {
            let name = '/';
            i++;
            while (i < src.length && !/\s/.test(src[i]) && !"()<>[]".includes(src[i])) {
                name += src[i];
                i++;
            }
            pushTok({ type: 'name', value: decodePdfNameToken(name) });
            continue;
        }
        let token = '';
        while (i < src.length && !/\s/.test(src[i]) && !"()<>[]/".includes(src[i])) {
            token += src[i];
            i++;
        }
        if (!token) {
            i++;
            continue;
        }
        if (token[0] === '/')
            pushTok({ type: 'name', value: decodePdfNameToken(token) });
        else if (!isNaN(token))
            pushTok({ type: 'number', value: parseFloat(token) });
        else
            pushTok({ type: 'operator', value: token });
    }
    return tokens;
}
function bytesFromToken(tok) {
    if (!tok)
        return new Uint8Array(0);
    if (tok.type === 'hexstring' && tok.bytes instanceof Uint8Array)
        return tok.bytes;
    if (tok.type === 'string') {
        const s = tok.value || '';
        const u8 = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++)
            u8[i] = s.charCodeAt(i) & 0xFF;
        return u8;
    }
    return new Uint8Array(0);
}
// Build a GID -> Unicode reverse map from an embedded font's own cmap (TrueType)
// or glyph names (CFF). The viewer renders composite/Identity-H fonts correctly
// because it draws glyph outlines indexed by code; edit mode instead needs real
// Unicode, which a missing/partial ToUnicode CMap cannot provide. Recovering it
// from the embedded font's own tables -- the same data the viewer draws from --
// keeps edit-mode text matching what is shown on screen.
function buildGidToUnicodeFromEmbeddedFont(ttf, cff) {
    const reverse = new Map();
    // TrueType: invert the chosen Unicode cmap subtable (codepoint -> gid).
    if (ttf && !ttf.isCFF && typeof ttf.cmap === 'function' && !ttf.isSymbolicFont) {
        const plat = ttf.cmapPlatform;
        const enc = ttf.cmapEncoding;
        const isUnicodeCmap = plat === 0 || (plat === 3 && (enc === 1 || enc === 10));
        if (isUnicodeCmap) {
            const numGlyphs = Number.isFinite(ttf.numGlyphs) ? ttf.numGlyphs : 0xFFFF;
            for (let cp = 0x20; cp <= 0xFFFF; cp++) {
                // Skip the Private Use Area -- those code points are not real text.
                if (cp >= 0xE000 && cp <= 0xF8FF)
                    continue;
                const gid = ttf.cmap(cp);
                if (!Number.isFinite(gid) || gid <= 0 || gid >= numGlyphs)
                    continue;
                if (!reverse.has(gid))
                    reverse.set(gid, String.fromCodePoint(cp));
                if (numGlyphs > 1 && reverse.size >= numGlyphs - 1)
                    break;
            }
        }
    }
    // CFF: non-CID CFFs name glyphs after the Adobe Glyph List, so the name maps
    // back to Unicode. (CID-keyed CFFs name glyphs "cidNNNN" and are skipped.)
    if (!reverse.size && cff && Array.isArray(cff.glyphOrder)) {
        const charset = cff.glyphOrder;
        for (let gid = 0; gid < charset.length; gid++) {
            const name = charset[gid];
            if (!name || /^cid\d+$/i.test(name))
                continue;
            const u = glyphNameToUnicode(name, charset);
            if (u && !reverse.has(gid))
                reverse.set(gid, u);
        }
    }
    return reverse.size ? reverse : null;
}
// For a composite (Type0) font, precompute a CID -> Unicode fallback map so that
// edit-mode decoding can recover characters the ToUnicode CMap omits. Stored on
// the PDF font object as __cidToUnicode and consumed by decodeWithPdfFont. Mirrors
// the CID -> GID resolution used by glyphIdFromCid so the recovered text matches
// the glyphs the viewer draws.
function attachCompositeCidToUnicode(payload) {
    const pdfFont = payload && payload.pdf;
    if (!pdfFont || !pdfFont.isComposite || pdfFont.__cidToUnicode !== undefined)
        return;
    pdfFont.__cidToUnicode = null;
    // UTF16/UCS2 CMaps already encode Unicode directly -- leave those to the
    // existing direct decode path rather than treating codes as CIDs.
    const encoding = String(pdfFont.encoding || '');
    if (/UTF16|UTF-16|UCS2|UCS-2|UniJIS-UTF16/i.test(encoding))
        return;
    const gidToUnicode = buildGidToUnicodeFromEmbeddedFont(payload.ttf, payload.cff);
    if (!gidToUnicode) {
        // Bare CID-keyed CFF (FontFile3) has no cmap table to reverse and this
        // font shipped no usable /ToUnicode. If the CIDSystemInfo names a known
        // Adobe registry (Japan1/GB1/CNS1/Korea1/KR), the CIDs ARE registry CIDs
        // -- recover Unicode from the vendored Adobe *-UCS2 tables. Without this,
        // Japanese/Chinese/Korean InDesign PDFs decoded to garbage in edit mode.
        if (typeof window !== 'undefined' && typeof window.__adobeCidUcs2Lookup === 'function') {
            const registryMap = window.__adobeCidUcs2Lookup(pdfFont.cidOrdering);
            if (registryMap && registryMap.size) {
                pdfFont.__cidToUnicode = registryMap;
            }
        }
        return;
    }
    const cidToUnicode = new Map();
    const map = pdfFont.cidToGidMap;
    if (map && typeof map.length === 'number') {
        // Explicit CIDToGIDMap: cid -> gid -> unicode.
        for (let cid = 0; cid < map.length; cid++) {
            const gid = map[cid];
            const u = gidToUnicode.get(gid);
            if (u != null && !cidToUnicode.has(cid))
                cidToUnicode.set(cid, u);
        }
    }
    else {
        // Identity CIDToGIDMap (Identity-H): CID == GID.
        for (const [gid, u] of gidToUnicode)
            cidToUnicode.set(gid, u);
    }
    pdfFont.__cidToUnicode = cidToUnicode.size ? cidToUnicode : null;
}
function decodeWithPdfFont(bytes, font) {
    if (!bytes || !bytes.length)
        return '';
    if (font === null || font === void 0 ? void 0 : font.toUnicode) {
        const map = font.toUnicode.map || font.toUnicode;
        const encoding = (font === null || font === void 0 ? void 0 : font.encoding) || '';
        const isSimpleFont = !(font === null || font === void 0 ? void 0 : font.isComposite);
        const isSingleByteEncoding = /WinAnsi|MacRoman|MacExpert|Standard/i.test(encoding);
        const bpc = (isSimpleFont && isSingleByteEncoding)
            ? 1
            : (font.toUnicode.bytesPerChar || 1);
        // Composite (Type0) fonts use a fixed-width codespace. A missing/garbled
        // ToUnicode CMap can report bytesPerChar=1, which would split 2-byte CIDs
        // and desync the whole string -- pin the step to the real CID width.
        const compositeWidth = (font.isComposite) ? Math.max(1, bytesPerCharForFont(font)) : 0;
        const stepBpc = compositeWidth || bpc;
        let out = '';
        for (let i = 0; i < bytes.length;) {
            let matched = false;
            const maxWidth = Math.max(1, Math.min(stepBpc, bytes.length - i));
            for (let width = maxWidth; width >= 1; width--) {
                let code = 0;
                for (let k = 0; k < width; k++) {
                    code = (code << 8) | (bytes[i + k] || 0);
                }
                if (Object.prototype.hasOwnProperty.call(map, code)) {
                    const mapped = map[code];
                    out += mapped != null ? mapped : '';
                    i += width;
                    matched = true;
                    break;
                }
            }
            if (matched)
                continue;
            // Code missing from ToUnicode. For composite fonts consume a whole
            // CID (so the rest of the string stays aligned) and recover from the
            // embedded-font reverse map when possible; otherwise emit nothing
            // rather than a bogus single-byte character.
            if (font.isComposite) {
                const width = Math.max(1, Math.min(stepBpc, bytes.length - i));
                let code = 0;
                for (let k = 0; k < width; k++)
                    code = (code << 8) | (bytes[i + k] || 0);
                const recovered = font.__cidToUnicode ? font.__cidToUnicode.get(code) : null;
                if (recovered != null)
                    out += recovered;
                i += width;
                continue;
            }
            const single = bytes[i] || 0;
            out += String.fromCharCode(single);
            i += 1;
        }
        return out;
    }
    if (font === null || font === void 0 ? void 0 : font.encodingMap) {
        let out = '';
        const map = font.encodingMap;
        const encoding = (font === null || font === void 0 ? void 0 : font.encoding) || '';
        const differences = (font === null || font === void 0 ? void 0 : font.differences) || ((font === null || font === void 0 ? void 0 : font.pdf) && font.pdf.differences);
        const cffCharset = (font.cff && Array.isArray(font.cff.glyphOrder)) ? font.cff.glyphOrder : null;
        // Use MacRomanEncoding for ligatures if StandardEncoding/WinAnsiEncoding is specified
        // Many PDFs expect MacRoman ligatures even when StandardEncoding is declared
        const useMacRomanLigatures = /StandardEncoding|WinAnsiEncoding/i.test(encoding);

        for (let i = 0; i < bytes.length; i++) {
            const byte = bytes[i];
            // Prioritize MacRomanEncoding for known ligature positions (222=fi, 223=fl)
            if (useMacRomanLigatures && MAC_ROMAN_ENCODING[byte] && (byte === 222 || byte === 223)) {
                out += MAC_ROMAN_ENCODING[byte];
            } else if (map[byte] && map[byte] !== '') {
                // Only use encodingMap if it has a non-empty value
                out += map[byte];
            } else if (differences && differences[byte] && cffCharset) {
                // Fallback: if encodingMap failed or is empty, try using CFF charset for generic glyph names
                const glyphName = differences[byte];
                const char = glyphNameToUnicode(glyphName, cffCharset);
                if (char) {
                    out += char;
                } else if (MAC_ROMAN_ENCODING[byte]) {
                    out += MAC_ROMAN_ENCODING[byte];
                } else {
                    out += String.fromCharCode(byte);
                }
            } else if (MAC_ROMAN_ENCODING[byte]) {
                out += MAC_ROMAN_ENCODING[byte];
            } else {
                out += String.fromCharCode(byte);
            }
        }
        return out;
    }
    // Composite font fallback: decode 2-byte big-endian codes as Unicode only
    // for explicit Unicode CMaps. Identity-H maps to CIDs, not Unicode chars.
    const enc = (font === null || font === void 0 ? void 0 : font.encoding) || '';
    const utf16CMap = /UTF16|UTF-16|UCS2|UCS-2/i.test(enc) || /UniJIS-UTF16/i.test(enc);
    if ((font === null || font === void 0 ? void 0 : font.isComposite) && utf16CMap && bytes.length >= 2) {
        let out = '';
        for (let i = 0; i + 1 < bytes.length; i += 2) {
            const code = (bytes[i] << 8) | bytes[i + 1];
            out += String.fromCharCode(code);
        }
        return out;
    }
    // Composite (Type0) font with no ToUnicode CMap (e.g. Identity-H subsets):
    // codes are CIDs, not Unicode. Recover text from the embedded font's own
    // cmap/glyph names -- the same tables the viewer draws glyphs from -- so
    // edit-mode text matches what is rendered. Decoding per-byte here would
    // produce garbage, so skip codes that cannot be recovered.
    if ((font === null || font === void 0 ? void 0 : font.isComposite) && (font === null || font === void 0 ? void 0 : font.__cidToUnicode)) {
        const cidMap = font.__cidToUnicode;
        const bpc = Math.max(1, bytesPerCharForFont(font) || 2);
        let out = '';
        for (let i = 0; i < bytes.length; i += bpc) {
            let code = 0;
            const width = Math.min(bpc, bytes.length - i);
            for (let k = 0; k < width; k++)
                code = (code << 8) | (bytes[i + k] || 0);
            const u = cidMap.get(code);
            if (u != null)
                out += u;
        }
        return out;
    }
    // Check for differences in font.pdf (new structure) or font directly (legacy)
    const differences = (font === null || font === void 0 ? void 0 : font.differences) || ((font === null || font === void 0 ? void 0 : font.pdf) && font.pdf.differences);
    if (differences) {
        let out = '';
        const cffCharset = (font.cff && Array.isArray(font.cff.glyphOrder)) ? font.cff.glyphOrder : null;
        console.log(`[decodeWithPdfFont] Using differences, has CFF: ${!!font.cff}, charset length: ${cffCharset ? cffCharset.length : 'null'}`);
        if (cffCharset) console.log('[decodeWithPdfFont] Charset sample:', cffCharset.slice(0, 10));
        for (let i = 0; i < bytes.length; i++) {
            const name = differences[bytes[i]];
            out += glyphNameToUnicode(name, cffCharset) || '';
        }
        return out;
    }
    // Fallback: Try MacRomanEncoding for special characters/ligatures
    // Many PDFs use MacRomanEncoding for built-in fonts without explicit encoding
    let fallback = '';
    for (let i = 0; i < bytes.length; i++) {
        const byte = bytes[i];
        // Use MacRomanEncoding if available for this byte
        if (MAC_ROMAN_ENCODING[byte]) {
            fallback += MAC_ROMAN_ENCODING[byte];
        } else {
            fallback += String.fromCharCode(byte);
        }
    }
    return fallback;
}
function bytesPerCharForFont(pdfFont) {
    var _a, _b;
    const toUnicodeBpc = (_a = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.toUnicode) === null || _a === void 0 ? void 0 : _a.bytesPerChar;
    if ((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) && /Identity-H/i.test(pdfFont.encoding || '')) {
        if (Number.isFinite(toUnicodeBpc) && toUnicodeBpc > 1)
            return toUnicodeBpc;
        return 2;
    }
    // For simple fonts with standard single-byte encodings (WinAnsi, MacRoman, etc.),
    // always use 1 byte per character even if ToUnicode CMap suggests 2 bytes
    const encoding = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || '';
    const isSingleByteEncoding = /WinAnsi|MacRoman|MacExpert|Standard/i.test(encoding);
    const isSimpleFont = !(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite);
    if (isSimpleFont && isSingleByteEncoding) {
        return 1;
    }
    if (Number.isFinite(toUnicodeBpc) && toUnicodeBpc > 0)
        return toUnicodeBpc;
    const explicit = (_b = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.bytesPerChar) !== null && _b !== void 0 ? _b : pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.cidBytes;
    if (Number.isFinite(explicit) && explicit > 0)
        return explicit;
    return (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) ? 2 : 1;
}
/**
 * Map CID (Character ID) to GID (Glyph ID) for composite fonts
 * Per PDF spec section 9.7.4 and 9.7.5
 *
 * For CIDFontType2 (TrueType-based CIDFonts):
 * 1. If CIDToGIDMap exists, use it to map CID→GID
 * 2. Otherwise, use Identity mapping (CID = GID) if within glyph range
 * 3. Fall back to TrueType cmap table for unmapped CIDs
 */
function glyphIdFromCid(code, pdfFont, font) {
    if (!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) || typeof code !== 'number' || code < 0)
        return null;
    const map = pdfFont.cidToGidMap;
    let treatIdentity = pdfFont.cidMapIsIdentity !== false;
    const encoding = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || '';

    // Per PDF spec 9.6.5.4: For Unicode-based CMaps (non-Identity-H),
    // map character codes through the TrueType cmap table
    const hasUnicodeEncoding = /UTF16/i.test(encoding) || /^Uni[A-Z]/i.test(encoding);
    if (hasUnicodeEncoding && !/Identity-H/i.test(encoding) && font && typeof font.cmap === 'function') {
        const gidFromCmap = font.cmap(code);
        if (Number.isFinite(gidFromCmap) && gidFromCmap > 0) {
            return gidFromCmap;
        }
        treatIdentity = false;
    }
    const identityValue = () => {
        if (!treatIdentity) {
            // When treatIdentity is false but we have a TrueType font with cmap, try using it
            if (font && typeof font.cmap === 'function') {
                const gid = font.cmap(code);
                if (Number.isFinite(gid) && gid > 0 && gid < font.numGlyphs) {
                    return gid;
                }
            }
            return null;
        }
        // For Identity mapping: if CID is within glyph range, use it directly.
        // Otherwise, return null to allow cmap fallback for subsetted TrueType CID fonts.
        if (font && Number.isFinite(font.numGlyphs) && code >= font.numGlyphs) {
            // Try cmap fallback for TrueType CID fonts (CIDFontType2).
            // Many subsetted CID fonts have CIDs beyond numGlyphs that need cmap lookup.
            if (font.cmap && typeof font.cmap === 'function') {
                const gid = font.cmap(code);
                if (gid && gid > 0 && gid < font.numGlyphs)
                    return gid;
            }
            return null;
        }
        return code;
    };
    if (map instanceof Uint16Array) {
        if (code < map.length) {
            return map[code];
        }
        // Check fallback map if primary map doesn't cover this CID
        const fallbackMap = pdfFont.cidToGidMapFallback;
        if (fallbackMap instanceof Uint16Array && code < fallbackMap.length) {
            const gid = fallbackMap[code];
            if (typeof gid === 'number' && gid >= 0) {
                return gid;
            }
        }
        return identityValue();
    }
    if (map && typeof map.length === 'number') {
        if (code < map.length) {
            const val = map[code];
            if (typeof val === 'number' && val >= 0)
                return val;
        }
        // Check fallback map
        const fallbackMap = pdfFont.cidToGidMapFallback;
        if (fallbackMap && typeof fallbackMap.length === 'number' && code < fallbackMap.length) {
            const val = fallbackMap[code];
            if (typeof val === 'number' && val >= 0)
                return val;
        }
        return identityValue();
    }
    if (!map)
        return identityValue();
    return null;
}
function renderStringToken(token, ctx, fontEntry, matrix, startPos, fontSize, color, charSpacing = 0, wordSpacing = 0, textCollector, actualText = null, fontName = null, renderOptions = null) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l;
    const bytes = bytesFromToken(token);
    if (!bytes.length)
        return startPos;
    const pdfFont = (fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.pdf) || {};
    const bytesPerChar = Math.max(1, bytesPerCharForFont(pdfFont));
    const charSpace = Number.isFinite(charSpacing) ? charSpacing : 0;
    const wordSpace = Number.isFinite(wordSpacing) ? wordSpacing : 0;
    const renderMode = Number.isFinite(renderOptions === null || renderOptions === void 0 ? void 0 : renderOptions.textRenderMode) ? (renderOptions.textRenderMode | 0) : 0;
    const runOrdinal = renderOptions && renderOptions.runState && Number.isFinite(renderOptions.runState.ordinal)
        ? renderOptions.runState.ordinal++
        : null;
    const includeCurrentRun = !(renderOptions && renderOptions.onlyRunIds && Number.isFinite(runOrdinal))
        || renderOptions.onlyRunIds.has(runOrdinal);
    const suppressCurrentRun = !includeCurrentRun
        || !!(renderOptions && renderOptions.omitRunIds && Number.isFinite(runOrdinal) && renderOptions.omitRunIds.has(runOrdinal));
    const paintMode = renderMode & 3;
    const shouldFillText = paintMode === 0 || paintMode === 2;
    const shouldStrokeText = paintMode === 1 || paintMode === 2;
    const shouldPaintText = paintMode !== 3 && !suppressCurrentRun;
    // Clipping text-render modes (4–7) contribute the glyph OUTLINES to the
    // clip path even when the text itself paints nothing (mode 7 = invisible +
    // clip). Without drawing the glyphs in that case the clip stayed empty, so
    // a subsequent image drawn "through" the text (e.g. Photoshop lyric layers
    // clipped to the letter shapes) painted as a solid block. Draw the glyphs
    // whenever we paint OR need to build the clip; the glyph routines already
    // skip the fill for mode 3/7 and only add to clipPath.
    const shouldClipText = renderMode >= 4 && renderMode <= 7
        && !!(renderOptions && renderOptions.clipPath) && !suppressCurrentRun;
    const shouldDrawGlyph = shouldPaintText || shouldClipText;
    const singleByte = bytesPerChar === 1;
    const encodingMap = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encodingMap) || null;
    const toUnicodeMap = ((_a = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.toUnicode) === null || _a === void 0 ? void 0 : _a.map) || null;
    const isComposite = !!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite);
    if (typeof window !== 'undefined') {
        window.__pdfFontMetaDebug = window.__pdfFontMetaDebug || {};
        const metaKey = `${fontName || 'unknown'}|${(pdfFont && (pdfFont.baseFont || pdfFont.name)) || ''}`;
        if (!window.__pdfFontMetaDebug[metaKey]) {
            window.__pdfFontMetaDebug[metaKey] = 1;
            try {
                debugLog('Font meta', {
                    font: fontName || null,
                    baseFont: (pdfFont && (pdfFont.baseFont || pdfFont.name)) || null,
                    isComposite,
                    encoding: (pdfFont && pdfFont.encoding) || null,
                    bytesPerChar,
                    toUnicodeBpc: (pdfFont && pdfFont.toUnicode && pdfFont.toUnicode.bytesPerChar) || null,
                    toUnicodeSample: (pdfFont && pdfFont.toUnicode && pdfFont.toUnicode.map)
                        ? Object.entries(pdfFont.toUnicode.map).slice(0, 8)
                        : null,
                    hasCidToGid: !!(pdfFont && pdfFont.cidToGidMap),
                    cidToGidLen: (pdfFont && pdfFont.cidToGidMap && typeof pdfFont.cidToGidMap.length === 'number') ? pdfFont.cidToGidMap.length : null
                });
            }
            catch (_) { /* ignore */ }
        }
    }
    const mapCidForCode = (code) => {
        var _a;
        if (!isComposite)
            return code;
        const map = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.cidMap;
        if (!map)
            return code;
        if (typeof Map !== 'undefined' && map instanceof Map) {
            const val = map.get(code);
            return Number.isFinite(val) ? val : code;
        }
        if (Array.isArray(map) || typeof map.length === 'number') {
            const val = map[code];
            return Number.isFinite(val) ? val : code;
        }
        if (typeof map === 'object') {
            const val = (_a = map[code]) !== null && _a !== void 0 ? _a : null;
            return Number.isFinite(val) ? val : code;
        }
        return code;
    };
    const pushGlyphPlacement = (list, charId, glyphMatrix, glyphColor) => {
        if (!Array.isArray(list) || !charId || !Array.isArray(glyphMatrix) || glyphMatrix.length < 6)
            return;
        list.push({
            charId,
            matrix: glyphMatrix.slice(0, 6),
            color: glyphColor || color || '#000000'
        });
    };
    if (textRenderDebug && !pdfFont.__debugTextBytesLogged) {
        pdfFont.__debugTextBytesLogged = true;
        const toUnicodeBpc = (_a = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.toUnicode) === null || _a === void 0 ? void 0 : _a.bytesPerChar;
        const sampleLen = Math.min(16, bytes.length);
        const hexSample = Array.from(bytes.slice(0, sampleLen))
            .map(b => b.toString(16).padStart(2, '0'))
            .join(' ');
        debugLog('Text bytes sample', {
            baseFont: (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.baseFont) || (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.name),
            encoding: pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding,
            isComposite,
            bytesPerChar,
            toUnicodeBpc,
            tokenType: token === null || token === void 0 ? void 0 : token.type,
            bytesLength: bytes.length,
            hexSample,
        });
    }
    const isSpaceCode = (code) => {
        if (code === 32 || code === 0xA0)
            return true;
        const encChar = encodingMap && encodingMap[code];
        if (typeof encChar === 'string' && encChar.length > 0) {
            const cp = encChar.codePointAt(0);
            if (cp === 32 || cp === 0xA0)
                return true;
        }
        const mapped = toUnicodeMap && toUnicodeMap[code];
        if (typeof mapped === 'string' && mapped.length > 0) {
            const cp = mapped.codePointAt(0);
            if (cp === 32 || cp === 0xA0)
                return true;
        } else if (typeof mapped === 'number' && (mapped === 32 || mapped === 0xA0)) {
            return true;
        }
        return false;
    };
    const decodedCharCode = (code) => {
        const fromToUnicode = toUnicodeMap && toUnicodeMap[code];
        if (typeof fromToUnicode === 'string' && fromToUnicode.length) {
            return fromToUnicode.codePointAt(0);
        }
        const encChar = encodingMap && encodingMap[code];
        if (typeof encChar === 'string' && encChar.length) {
            return encChar.codePointAt(0);
        }
        return null;
    };
    const spacingForCode = (code) => {
        // Tc/Tw are specified directly in text space units; apply them before the text matrix
        // Per PDF spec ISO 32000-2:2020 section 9.4.4, word spacing applies to space character (code 32)
        // for both simple and composite fonts. Original logic incorrectly excluded composite fonts.
        let spacing = charSpace;
        if (isSpaceCode(code))
            spacing += wordSpace;
        return spacing;
    };
    const drawMissingGlyphFallback = (code, charPos) => {
        if (!shouldPaintText)
            return false;
        let cp = decodedCharCode(code);
        if (cp == null && singleByte && code >= 0x20 && code <= 0x7E) {
            cp = code;
        }
        if (cp == null || cp < 0x20 || cp === 0x7F)
            return false;
        const ch = String.fromCodePoint(cp);
        const normalizeFontName = (name) => String(name || '')
            .replace(/^[A-Z]{6}\+/, '')
            .replace(/[#,]/g, ' ')
            .replace(/[-_]/g, ' ')
            .trim();
        const mapFallbackFamily = (name) => {
            const n = String(name || '');
            if (/zapfdingbats|dingbats/i.test(n))
                return 'Levibats';
            if (/symbol/i.test(n))
                return 'LeviSymbol';
            if (/courier|mono|typewriter/i.test(n))
                return 'CourierPrime';
            if (/times|roman|serif/i.test(n))
                return 'Tinos';
            if (/myriad|arial|helvetica|sans/i.test(n))
                return 'Arimo';
            return n || 'sans-serif';
        };
        const formatFamily = (name) => {
            const clean = String(name || '').trim();
            if (!clean)
                return clean;
            const safe = clean.replace(/\"/g, '');
            return /[\s,]/.test(safe) ? `"${safe}"` : safe;
        };
        const familyRaw = normalizeFontName(pdfFont.baseFont || pdfFont.name || fontName || 'sans-serif');
        const familyMapped = mapFallbackFamily(familyRaw);
        const isItalic = /italic|oblique/i.test(familyRaw) || /italic|oblique/i.test(pdfFont.cssStyle || '');
        const isBold = /bold|semibold|demibold|black|heavy/i.test(familyRaw) || /bold|600|700|800|900/i.test(String(pdfFont.cssWeight || ''));
        const style = isItalic ? 'italic ' : '';
        const weight = isBold ? 'bold ' : '';
        const primaryFamily = formatFamily(familyMapped);
        const secondaryFamily = formatFamily(familyRaw);
        const matrixDet = (matrix[0] * matrix[3]) - (matrix[1] * matrix[2]);
        const needsLocalUnflip = !(matrixDet < 0);
        const adjusted = needsLocalUnflip ? multiplyMatrix(matrix, [1, 0, 0, -1, 0, 0]) : matrix.slice();
        const fallbackCssColor = Array.isArray(color)
            ? (() => {
                const scale = color.some(v => Number.isFinite(v) && v > 1) ? 1 : 255;
                const r = Math.max(0, Math.min(255, Math.round((Number(color[0]) || 0) * scale)));
                const g = Math.max(0, Math.min(255, Math.round((Number(color[1]) || 0) * scale)));
                const b = Math.max(0, Math.min(255, Math.round((Number(color[2]) || 0) * scale)));
                return `rgb(${r},${g},${b})`;
            })()
            : (color || '#000000');
        ctx.save();
        ctx.transform(adjusted[0], adjusted[1], adjusted[2], adjusted[3], adjusted[4], adjusted[5]);
        ctx.font = `${style}${weight}${Math.max(1, fontSize)}px ${primaryFamily}, ${secondaryFamily}, sans-serif`;
        ctx.textBaseline = 'alphabetic';
        if (shouldFillText) {
            ctx.fillStyle = fallbackCssColor;
            ctx.fillText(ch, charPos, 0);
        }
        if (shouldStrokeText) {
            ctx.strokeStyle = fallbackCssColor;
            ctx.strokeText(ch, charPos, 0);
        }
        ctx.restore();
        return true;
    };
    const lookupWidthValue = (source, code) => {
        if (!source)
            return null;
        if (typeof Map !== 'undefined' && source instanceof Map) {
            if (source.has(code)) {
                const val = source.get(code);
                return Number.isFinite(val) ? val : null;
            }
            return null;
        }
        if (Array.isArray(source)) {
            const val = source[code];
            return Number.isFinite(val) ? val : null;
        }
        if (typeof source === 'object') {
            const val = source[code];
            return Number.isFinite(val) ? val : null;
        }
        return null;
    };
    /**
     * Get advance width for a character code from PDF font metrics
     * Per PDF spec sections 9.2.4, 9.6 (simple fonts), and 9.7 (composite fonts)
     *
     * For simple fonts: Widths array indexed by (code - FirstChar)
     * For composite fonts (Type 0): W array with ranges [c1 [w1 w2...] c2 [w3...]]
     *                               DW (default width) used if not in W array
     */
    const getPdfAdvanceWidth = (code, fontUnitsPerEm) => {
        const simpleWidthTable = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.__simpleWidthTable;
        if (simpleWidthTable instanceof Float64Array && code >= 0 && code < simpleWidthTable.length) {
            const tableValue = simpleWidthTable[code];
            if (Number.isFinite(tableValue))
                return tableValue;
        }
        const widthsSource = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths;
        const firstChar = Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.firstChar) ? pdfFont.firstChar : null;
        const isCompositeFont = !!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite);

        // Convert from glyph units (1000 units/em by default) to font units
        const convert = (raw) => {
            if (!Number.isFinite(raw))
                return null;
            const units = fontUnitsPerEm && fontUnitsPerEm > 0 ? fontUnitsPerEm : 1000;
            return (raw * units) / 1000;
        };

        let rawWidth = null;

        // Handle composite font W array format per PDF spec section 9.7.4
        // W array: [c1 [w1 w2 ...] c2 [w3 w4 ...] ...]
        // where c1, c2 are starting CIDs and following arrays are consecutive widths
        if (isCompositeFont && Array.isArray(widthsSource) && widthsSource.length > 0) {
            for (let i = 0; i < widthsSource.length; i += 2) {
                const startCID = widthsSource[i];
                const widthArray = widthsSource[i + 1];

                if (!Number.isFinite(startCID) || !Array.isArray(widthArray)) {
                    continue;
                }

                // Check if code falls within this range
                if (code >= startCID && code < startCID + widthArray.length) {
                    const width = widthArray[code - startCID];
                    if (Number.isFinite(width)) {
                        rawWidth = width;
                        break;
                    }
                }
            }

            // Use DW (default width) if not found in W array
            if (rawWidth == null && Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.defaultWidth)) {
                rawWidth = pdfFont.defaultWidth;
            }
        }
        // Handle simple font Widths array (indexed by code - FirstChar)
        else if (Array.isArray(widthsSource) && firstChar != null) {
            rawWidth = lookupWidthValue(widthsSource, code - firstChar);
        }
        // Fallback: direct lookup
        else if (widthsSource) {
            rawWidth = lookupWidthValue(widthsSource, code);
        }

        // Use MissingWidth as final fallback per PDF spec Table 121
        if (rawWidth == null && Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.missingWidth)) {
            rawWidth = pdfFont.missingWidth;
        }

        return convert(rawWidth);
    };
    // Use ActualText if available (for emojis), otherwise decode from font
    const selectionText = textCollector ? (actualText || decodeWithPdfFont(bytes, pdfFont)) : '';
    const fontSources = (fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry._fontSources) || null;
    const hasEmbeddedFont = !!(fontSources && (fontSources.ttf || fontSources.type1 || fontSources.cff));
    const standardFallbackFont = !!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.standardFallback);
    const standardFallbackName = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.baseFont) || (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.name) || '';
    const canUseZapfType1Fallback = standardFallbackFont && /zapfdingbats|dingbats/i.test(standardFallbackName) && !!(fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.type1);
    const canUseStandardFallbackOutline = standardFallbackFont && !!(fontSources && (fontSources.ttf || fontSources.cff));
    // For bundled Base-14 fallback fonts, prefer canvas text rendering. The
    // parsed outline paths can drift badly for some legacy Type1/CFF inputs.
    // If the bundled substitute parsed as sfnt/CFF, keep that outline path;
    // otherwise the diagnostic incorrectly claims no usable program exists.
    const forceCanvasFallback = (!hasEmbeddedFont || (standardFallbackFont && !canUseStandardFallbackOutline)) && !canUseZapfType1Fallback;
    // For standard Base-14 fallbacks backed by bundled OpenType/CFF data,
    // prefer the parsed TTF/CFF path over forcing legacy Type1 drawing.
    const preferEmbeddedType1 = !!(!forceCanvasFallback &&
        !((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.standardFallback)) &&
        (fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.type1));
    const cachedTtf = (fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.ttf);
    const cachedCff = (fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.cff);
    // OpenType/CFF fonts are sfnt containers with a CFF table, not TrueType
    // glyf/loca outlines. Route them through the CFF parser when available.
    const activeTtf = forceCanvasFallback || preferEmbeddedType1 || (cachedTtf && cachedTtf.isCFF && cachedCff) ? null : cachedTtf;
    const activeType1 = forceCanvasFallback ? null : (fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.type1);
    const activeCff = forceCanvasFallback ? null : cachedCff;

    const normalizeDisplayFontName = (raw) => String(raw || '')
        .replace(/^\//, '')
        .replace(/^[A-Z]{6}\+/, '')
        .trim();
    const _fontDisplayName = normalizeDisplayFontName((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.baseFont) || (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.name) || fontName || '');

    // Compute font ascent/descent ratios for text selection layer positioning.
    // The ascent ratio (ascent / unitsPerEm) tells us how far above the baseline
    // the text extends, enabling precise vertical alignment of selection spans.
    let _ascentRatio = 0.8; // safe default for Latin fonts
    let _descentRatio = 0.2;
    if (activeTtf && activeTtf.ascender && activeTtf.unitsPerEm) {
        _ascentRatio = Math.abs(activeTtf.ascender) / activeTtf.unitsPerEm;
        if (Number.isFinite(activeTtf.descender)) {
            _descentRatio = Math.abs(activeTtf.descender) / activeTtf.unitsPerEm;
        }
    } else if (activeType1 && activeType1.fontBBox && activeType1.unitsPerEm) {
        _ascentRatio = Math.abs(activeType1.fontBBox[3]) / activeType1.unitsPerEm;
        if (activeType1.fontBBox.length > 1) {
            _descentRatio = Math.abs(activeType1.fontBBox[1]) / activeType1.unitsPerEm;
        }
    } else if (activeCff && fontEntry && fontEntry.ttf && fontEntry.ttf.ascender && fontEntry.ttf.unitsPerEm) {
        _ascentRatio = Math.abs(fontEntry.ttf.ascender) / fontEntry.ttf.unitsPerEm;
        if (Number.isFinite(fontEntry.ttf.descender)) {
            _descentRatio = Math.abs(fontEntry.ttf.descender) / fontEntry.ttf.unitsPerEm;
        }
    }
    _ascentRatio = Math.max(0.5, Math.min(1.0, _ascentRatio)); // clamp to sane range
    _descentRatio = Math.max(0.05, Math.min(0.6, _descentRatio));

    const parseColorForType3State = (inputColor) => {
        const fallback = { fillRGB: [0, 0, 0], fillOpacity: 1 };
        if (inputColor == null)
            return fallback;
        if (inputColor === 'transparent') {
            return { fillRGB: [0, 0, 0], fillOpacity: 0 };
        }
        if (Array.isArray(inputColor)) {
            const scale = inputColor.some(v => Number.isFinite(v) && v > 1) ? 255 : 1;
            const r = clamp01((Number(inputColor[0]) || 0) / scale);
            const g = clamp01((Number(inputColor[1]) || 0) / scale);
            const b = clamp01((Number(inputColor[2]) || 0) / scale);
            return { fillRGB: [r, g, b], fillOpacity: 1 };
        }
        if (typeof inputColor === 'string') {
            const s = inputColor.trim();
            const rgba = s.match(/^rgba?\s*\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
            if (rgba) {
                return {
                    fillRGB: [
                        clamp01((parseFloat(rgba[1]) || 0) / 255),
                        clamp01((parseFloat(rgba[2]) || 0) / 255),
                        clamp01((parseFloat(rgba[3]) || 0) / 255)
                    ],
                    fillOpacity: clamp01(rgba[4] != null ? parseFloat(rgba[4]) : 1)
                };
            }
            const hex = s.match(/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/);
            if (hex) {
                const h = hex[1];
                if (h.length === 3) {
                    const r = parseInt(h[0] + h[0], 16) / 255;
                    const g = parseInt(h[1] + h[1], 16) / 255;
                    const b = parseInt(h[2] + h[2], 16) / 255;
                    return { fillRGB: [clamp01(r), clamp01(g), clamp01(b)], fillOpacity: 1 };
                }
                if (h.length === 6 || h.length === 8) {
                    const r = parseInt(h.slice(0, 2), 16) / 255;
                    const g = parseInt(h.slice(2, 4), 16) / 255;
                    const b = parseInt(h.slice(4, 6), 16) / 255;
                    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
                    return { fillRGB: [clamp01(r), clamp01(g), clamp01(b)], fillOpacity: clamp01(a) };
                }
            }
        }
        return fallback;
    };
    // Handle Type 3 fonts (user-defined glyph fonts with CharProcs)
    if (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.type3) {
        console.log('[Type3] Rendering Type 3 font:', pdfFont.name || pdfFont.baseFont);
        const type3 = pdfFont.type3;
        const fontMatrix = type3.fontMatrix || [0.001, 0, 0, 0.001, 0, 0];
        const charProcs = type3.charProcs || {};
        console.log('[Type3] CharProcs available:', Object.keys(charProcs).length, 'glyphs');
        const bpc = bytesPerChar;

        let idx = 0;
        let charPos = startPos;

        const parseType3Content = (content) => {
            if (!content || typeof content !== 'string')
                return [];
            // Prefer the shared tokenizer if available; fall back to the local one.
            if (typeof window !== 'undefined' && typeof window.tokenize === 'function')
                return window.tokenize(content);
            if (typeof tokenize === 'function')
                return tokenize(content);
            return [];
        };
        while (idx < bytes.length) {
            let code = 0;
            for (let k = 0; k < bpc; k++) {
                code = (code << 8) | (bytes[idx + k] || 0);
            }
            idx += bpc;

            // Get glyph name from encoding differences
            let glyphName = null;
            if (pdfFont.differences && pdfFont.differences[code]) {
                glyphName = pdfFont.differences[code];
            }

            // Get CharProc content stream for this glyph
            const charProc = glyphName ? charProcs[glyphName] : null;

            // Extract width from d0 or d1 operator in CharProc (if available)
            // d0: wx wy d0  OR  d1: wx wy llx lly urx ury d1
            let glyphWidth = null;

        if (charProc && typeof charProc === 'string') {
            // Extract width from the CharProc's d0 or d1 operator
            const d1Match = charProc.match(/(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+d1/);
            if (d1Match) {
                glyphWidth = parseFloat(d1Match[1]);
            } else {
                const d0Match = charProc.match(/(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+(-?\d*\.?\d+(?:[eE][+-]?\d+)?)\s+d0/);
                if (d0Match) {
                    glyphWidth = parseFloat(d0Match[1]);
                }
            }

            if (!shouldPaintText) {
                // Base-layer edit-mode renders must keep text off the original canvas.
                // Width extraction above is still needed so text layout advances normally.
                let advanceWidth = glyphWidth;
                if (advanceWidth == null) {
                    advanceWidth = getPdfAdvanceWidth(code, 1000);
                }
                if (advanceWidth == null && Number.isFinite(type3.defaultWidth)) {
                    advanceWidth = type3.defaultWidth;
                }
                if (advanceWidth == null) {
                    advanceWidth = 600;
                }
                const scale = fontSize || 1;
                const glyphWidthInTextSpace = advanceWidth * fontMatrix[0] * scale;
                const isSpace = isSpaceCode(code);
                const spacing = charSpace + (isSpace ? wordSpace : 0);
                const charStartPos = charPos;
                charPos += glyphWidthInTextSpace + spacing;
                if (textCollector && selectionText) {
                    const t3Map = pdfFont && pdfFont.toUnicode && pdfFont.toUnicode.map;
                    const charText = (t3Map && t3Map[code] != null)
                        ? String(t3Map[code])
                        : (selectionText[idx / bpc - 1] || '');
                    if (charText) {
                        textCollector.push({
                            text: charText,
                            matrix: matrix.slice(),
                            start: charStartPos,
                            end: charPos,
                            sourceRunId: runOrdinal,
                            fontSize: fontSize,
                            font: fontName,
                            fontDisplayName: _fontDisplayName,
                            ascentRatio: _ascentRatio,
                            descentRatio: _descentRatio,
                            endVisible: charPos,
                            color: color,
                            charSpacing: charSpacing,
                            wordSpacing: wordSpacing,
                            charId: `type3:${glyphName || code}`
                        });
                    }
                }
                continue;
            }

            // Parse and execute the glyph's content stream
            ctx.save();

            // Apply font matrix transformation scaled by font size
                const fm = fontMatrix;
                const scale = fontSize || 1;
                const glyphMatrix = [
                    fm[0] * scale, fm[1] * scale,
                    fm[2] * scale, fm[3] * scale,
                    fm[4] * scale, fm[5] * scale
                ];

                // Apply transformation: global matrix * glyph matrix * position offset.
                // Preserve any existing page transform (scale, crop offsets) on the context.
                const base = (typeof ctx.getTransform === 'function') ? ctx.getTransform() : null;
                const baseMatrix = (base && Number.isFinite(base.a))
                    ? [base.a, base.b, base.c, base.d, base.e, base.f]
                    : null;

                const finalMatrix = multiplyMatrix(matrix, glyphMatrix);
                const tx = finalMatrix[4] + charPos * matrix[0];
                const ty = finalMatrix[5] + charPos * matrix[1];
                const glyphTransform = [finalMatrix[0], finalMatrix[1], finalMatrix[2], finalMatrix[3], tx, ty];
                const composed = baseMatrix ? multiplyMatrix(baseMatrix, glyphTransform) : glyphTransform;

                ctx.setTransform(composed[0], composed[1], composed[2], composed[3], composed[4], composed[5]);

                const inlineMatch = charProc.match(/BI\\s*([\\s\\S]*?)\\s+ID\\s([\\s\\S]*?)EI/);
                let renderedInline = false;
                if (inlineMatch) {
                    const dictStr = inlineMatch[1] || '';
                    const rawDataStr = inlineMatch[2] || '';
                    const parseInlineDictNumber = (name) => {
                        const regex = new RegExp('/' + name + '\\\\s+(-?\\\\d*\\\\.?\\\\d+(?:[eE][+-]?\\\\d+)?)');
                        const m = dictStr.match(regex);
                        return m ? parseFloat(m[1]) : null;
                    };
                    const decodeArrMatch = dictStr.match(new RegExp('\\\\/(?:D|Decode)\\\\s*\\\\[([^\\\\]]+)\\\\]'));
                    const decodeArr = decodeArrMatch ? decodeArrMatch[1].trim().split(/\\s+/).map(n => parseFloat(n)) : null;
                    const inlineInfo = {
                        W: parseInlineDictNumber('W') || parseInlineDictNumber('Width'),
                        H: parseInlineDictNumber('H') || parseInlineDictNumber('Height'),
                        BPC: parseInlineDictNumber('BPC') || parseInlineDictNumber('BitsPerComponent') || 1,
                        decode: decodeArr && decodeArr.length >= 2 ? decodeArr : [0, 1],
                        isMask: new RegExp('\\\\/(?:IM|ImageMask)\\\\s+true', 'i').test(dictStr)
                    };
                    if (inlineInfo.W && inlineInfo.H && inlineInfo.BPC === 1 && rawDataStr.length) {
                        const dataBytes = new Uint8Array(rawDataStr.length);
                        for (let i = 0; i < rawDataStr.length; i++)
                            dataBytes[i] = rawDataStr.charCodeAt(i) & 0xFF;
                        const bytesPerRow = Math.ceil(inlineInfo.W / 8);
                        const canvasData = ctx.createImageData(inlineInfo.W, inlineInfo.H);
                        const px = canvasData.data;
                        const decodeOn = (inlineInfo.decode.length > 1 && inlineInfo.decode[1] != null) ? inlineInfo.decode[1] : 1;
                        const decodeOff = (inlineInfo.decode.length > 0 && inlineInfo.decode[0] != null) ? inlineInfo.decode[0] : 0;
                        const colorToRgb = (c) => {
                            if (Array.isArray(c) && c.length >= 3) {
                                const scale = c.some(v => v > 1) ? 1 : 255;
                                return [
                                    Math.round((c[0] != null ? c[0] : 0) * scale),
                                    Math.round((c[1] != null ? c[1] : 0) * scale),
                                    Math.round((c[2] != null ? c[2] : 0) * scale),
                                    255
                                ];
                            }
                            if (typeof c === 'string') {
                                const m = c.match(/rgba?\\s*\\((\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d\\.]+))?\\)/i);
                                if (m) {
                                    return [
                                        parseInt(m[1], 10),
                                        parseInt(m[2], 10),
                                        parseInt(m[3], 10),
                                        Math.round((m[4] != null ? parseFloat(m[4]) : 1) * 255)
                                    ];
                                }
                            }
                            return [0, 0, 0, 255];
                        };
                        const rgba = colorToRgb(color);
                        for (let y = 0; y < inlineInfo.H; y++) {
                            for (let x = 0; x < inlineInfo.W; x++) {
                                const byte = dataBytes[y * bytesPerRow + (x >> 3)];
                                const bit = 7 - (x & 7);
                                const sample = (byte >> bit) & 1;
                                const decoded = sample ? decodeOn : decodeOff;
                                if (decoded <= 0)
                                    continue;
                                const idx = (y * inlineInfo.W + x) * 4;
                                px[idx] = rgba[0];
                                px[idx + 1] = rgba[1];
                                px[idx + 2] = rgba[2];
                                px[idx + 3] = Math.round(rgba[3] * decoded);
                            }
                        }
                        const tmpCanvas = document.createElement('canvas');
                        tmpCanvas.width = inlineInfo.W;
                        tmpCanvas.height = inlineInfo.H;
                        tmpCanvas.getContext('2d').putImageData(canvasData, 0, 0);
                        const cmMatch = charProc.match(/(-?\\d*\\.?\\d+(?:[eE][+-]?\\d+)?)\\s+(-?\\d*\\.?\\d+(?:[eE][+-]?\\d+)?)\\s+(-?\\d*\\.?\\d+(?:[eE][+-]?\\d+)?)\\s+(-?\\d*\\.?\\d+(?:[eE][+-]?\\d+)?)\\s+(-?\\d*\\.?\\d+(?:[eE][+-]?\\d+)?)\\s+(-?\\d*\\.?\\d+(?:[eE][+-]?\\d+)?)\\s+cm/);
                        if (cmMatch) {
                            const mVals = cmMatch.slice(1).map(v => parseFloat(v));
                            if (mVals.every(n => Number.isFinite(n))) {
                                ctx.transform(mVals[0], mVals[1], mVals[2], mVals[3], mVals[4], mVals[5]);
                            }
                        }
                        ctx.drawImage(tmpCanvas, 0, 0);
                        renderedInline = true;
                    }
                }
                if (!renderedInline) {
                    // Image-based Type 3 glyph (e.g., Google Docs color emoji that does
                    // `cm /Xg### Do` referencing an XObject in the font's own Resources):
                    // we can't rasterize Form/Image XObjects synchronously inside this
                    // sync render path, so fall back to drawing the mapped Unicode via
                    // the browser's color emoji font.
                    const usesXObject = /(^|\s)\/[A-Za-z0-9_.+\-]+\s+Do\b/.test(charProc);
                    const t3UnicodeMap = pdfFont && pdfFont.toUnicode && pdfFont.toUnicode.map;
                    const t3UnicodeChar = usesXObject && t3UnicodeMap ? t3UnicodeMap[code] : null;
                    if (t3UnicodeChar) {
                        // Override the fontMatrix-scaled transform with one in text-space
                        // (matching the canvas-text fallback path) so fillText sizes natively.
                        const matrixDet = (matrix[0] * matrix[3]) - (matrix[1] * matrix[2]);
                        const needsLocalUnflip = !(matrixDet < 0);
                        const unflipY = [1, 0, 0, -1, 0, 0];
                        const adjusted = needsLocalUnflip ? multiplyMatrix(matrix, unflipY) : matrix.slice();
                        const composedFill = baseMatrix ? multiplyMatrix(baseMatrix, adjusted) : adjusted;
                        ctx.setTransform(composedFill[0], composedFill[1], composedFill[2], composedFill[3], composedFill[4], composedFill[5]);
                        const colorState = parseColorForType3State(color);
                        const r = Math.round(colorState.fillRGB[0] * 255);
                        const g = Math.round(colorState.fillRGB[1] * 255);
                        const b = Math.round(colorState.fillRGB[2] * 255);
                        ctx.fillStyle = `rgba(${r},${g},${b},${colorState.fillOpacity})`;
                        ctx.font = `${Math.max(1, fontSize)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji","Twemoji Mozilla",sans-serif`;
                        ctx.textBaseline = 'alphabetic';
                        try { ctx.fillText(t3UnicodeChar, charPos, 0); } catch (_) { }
                        renderedInline = true;
                    }
                }
                if (!renderedInline) {
                    // Parse and execute the CharProc content stream
                    try {
                        const tokens = parseType3Content(charProc);
                        const vectorState = (typeof createVectorState === 'function') ? createVectorState() : null;

                        // Execute the glyph drawing commands with an initial paint state.
                        const colorState = parseColorForType3State(color);
                        processCommands(
                            tokens,
                            ctx,
                            null, // no target canvas provided
                            {},   // empty font map; Type3 glyphs can be self-contained
                            null, // no paint resources
                            null, // no text collector for nested content
                            {
                                fillRGB: colorState.fillRGB,
                                strokeRGB: colorState.fillRGB,
                                fillOpacity: colorState.fillOpacity,
                                strokeOpacity: colorState.fillOpacity
                            },
                            charProc
                        );
                    } catch (err) {
                        console.warn(`[Type3] Failed to render glyph ${glyphName}:`, err.message);
                    }
                }

                ctx.restore();
            }

            // Use the width from d0/d1 operator, fallback to Widths array
            let advanceWidth = glyphWidth;
            if (advanceWidth == null) {
                advanceWidth = getPdfAdvanceWidth(code, 1000);
            }
            if (advanceWidth == null && Number.isFinite(type3.defaultWidth)) {
                advanceWidth = type3.defaultWidth;
            }
            if (advanceWidth == null) {
                // For undefined glyphs (e.g., space with no CharProc), use reasonable default
                // Space characters typically have smaller width than regular glyphs
                advanceWidth = 600;
            }

            // For Type3 fonts, convert glyph width to text space, then add spacing
            // Similar to regular fonts: charPos accumulates in text space
            // advanceWidth is in glyph space, transform via FontMatrix * fontSize
            const scale = fontSize || 1;
            const glyphWidthInTextSpace = advanceWidth * fontMatrix[0] * scale;
            const isSpace = isSpaceCode(code);
            const spacing = charSpace + (isSpace ? wordSpace : 0);
            const charStartPos = charPos;
            charPos += glyphWidthInTextSpace + spacing;

            // Add to text collector for selection
            if (textCollector && selectionText) {
                // Prefer the per-code ToUnicode mapping so multi-codepoint glyphs
                // (e.g., emoji like 👍 = U+1F44D, surrogate pair) stay intact.
                // selectionText[i] would slice into a high surrogate.
                const t3Map = pdfFont && pdfFont.toUnicode && pdfFont.toUnicode.map;
                const charText = (t3Map && t3Map[code] != null)
                    ? String(t3Map[code])
                    : (selectionText[idx / bpc - 1] || '');
                if (charText) {
                    textCollector.push({
                        text: charText,
                        matrix: matrix.slice(),
                        start: charStartPos,
                        end: charPos,
                        sourceRunId: runOrdinal,
                        fontSize: fontSize,
                        font: fontName,
                        fontDisplayName: _fontDisplayName,
                        ascentRatio: _ascentRatio,
                        descentRatio: _descentRatio,
                        endVisible: charPos,
                        color: color,
                        charSpacing: charSpacing,
                        wordSpacing: wordSpacing,
                        charId: `type3:${glyphName || code}`
                    });
                }
            }
        }

        return charPos;
    }

    const baseFontName = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.baseFont) || (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.name) || '';
    const allowStandardFallbackTtf = /zapfdingbats|dingbats|symbol/i.test(baseFontName) || canUseStandardFallbackOutline;
    if (activeTtf && (!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.standardFallback) || allowStandardFallbackTtf || !!activeTtf.isCFF)) {
        const font = activeTtf;
        const bpc = bytesPerChar;
        const useUnicodeCmap = !!((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) &&
            /UTF16/i.test((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || '') &&
            !/Identity-H/i.test((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || ''));
        const isVerticalWriting = !!((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) &&
            /Identity-V/i.test((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || ''));
        const fontName = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.baseFont) || (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.name) || '';
        const isSubsetted = /^[A-Z]{6}\+/.test(fontName);
        let idx = 0;
        let charPos = startPos;
        let endVisible = startPos;
        const runCharIds = [];
        const runGlyphPlacements = [];
        while (idx < bytes.length) {
            let code = 0;
            for (let k = 0; k < bpc; k++) {
                code = (code << 8) | ((_b = bytes[idx + k]) !== null && _b !== void 0 ? _b : 0);
            }
            idx += bpc;
            const decodedCp = decodedCharCode(code);
            // Some PDFs emit control codes (e.g., 0x00 or 0x7F) as spacing markers.
            // Skip drawing these but still advance using PDF width + word spacing.
            // For composite fonts, only check decoded Unicode (decodedCp), not raw CID (code),
            // since CIDs can be any value including < 0x20 (e.g., digit CIDs 19-26 in Identity-H fonts).
            const isCompositeFont = !!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite);
            // Subset simple fonts frequently encode visible glyphs on low byte codes
            // (e.g., 0x01..0x1F). If we have decoded Unicode, classify control-ness
            // from decoded codepoint instead of raw source byte.
            const hasDecodedCp = Number.isFinite(decodedCp);
            const isControlLike = hasDecodedCp
                ? (decodedCp < 0x20 || decodedCp === 0x7F)
                : (!isCompositeFont && (code < 0x20 || code === 0x7F));
            if (isControlLike) {
                const pdfAdv = getPdfAdvanceWidth(code, font.unitsPerEm);
                const advFallback = Number.isFinite(pdfAdv) && pdfAdv > 0 ? pdfAdv : font.unitsPerEm * 0.25;
                const spacing = charSpace + wordSpace;
                charPos += (advFallback * fontSize) / font.unitsPerEm + spacing;

                continue;
            }
            let gid = glyphIdFromCid(code, pdfFont, font);
            let unicodeChar = null;
            if ((_c = pdfFont.toUnicode) === null || _c === void 0 ? void 0 : _c.map) {
                unicodeChar = pdfFont.toUnicode.map[code] || null;
            }
            if (!unicodeChar && pdfFont.differences && typeof pdfFont.differences[code] === 'string') {
                unicodeChar = glyphNameToUnicode(pdfFont.differences[code]) || null;
            }
            if (!unicodeChar && pdfFont.encodingMap) {
                unicodeChar = pdfFont.encodingMap[code] || null;
            }
            if (!unicodeChar && isComposite) {
                const enc = pdfFont.encoding || '';
                if (!/Identity-[HV]/i.test(enc) && (/UTF16|UTF-16|UCS2|UCS-2/i.test(enc) || /UniJIS-UTF16/i.test(enc))) {
                    unicodeChar = String.fromCharCode(code);
                }
            }
            // Composite subset fonts often expose Identity-H CIDs that are not stable
            // glyph IDs. When ToUnicode/encoding yields a Unicode scalar, prefer the
            // font cmap-derived GID over identity CID mapping to avoid garbled text.
            if (isComposite && !/Identity-[HV]/i.test((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || '') && typeof unicodeChar === 'string' && unicodeChar.length === 1 && font && typeof font.cmap === 'function') {
                const cp = unicodeChar.codePointAt(0);
                if (Number.isFinite(cp)) {
                    const mappedGid = font.cmap(cp) || 0;
                    if (mappedGid > 0 && mappedGid < font.numGlyphs) {
                        gid = mappedGid;
                    }
                }
            }
            // CASE 1: Handle ToUnicode maps that return glyph names like "gid1", "gid2"
            if ((!gid || gid === 0) && typeof unicodeChar === 'string') {
                const gidMatch = unicodeChar.match(/^gid(\d+)$/i);
                if (gidMatch) {
                    const extractedGid = parseInt(gidMatch[1], 10);
                    if (extractedGid >= 0 && extractedGid < font.numGlyphs) {
                        gid = extractedGid;
                    }
                }
            }
            // CASE 1b: ZapfDingbats fallback fonts map by glyph name (a1..a191) instead of Unicode.
            if ((!gid || gid === 0) && (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.standardFallback)) {
                const fontBase = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.baseFont) || (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.name) || '';
                if (/zapfdingbats|dingbats/i.test(fontBase)) {
                    if (typeof font.cmapFormat0 === 'function') {
                        const cmapGid = font.cmapFormat0(code);
                        if (Number.isFinite(cmapGid) && cmapGid > 0)
                            gid = cmapGid;
                    }
                    if (!gid || gid === 0) {
                        const glyphName = ZAPF_DINGBATS_GLYPH_NAMES[code] || '';
                        if (glyphName && typeof font.nameToGlyphIndex === 'function') {
                            const nameGid = font.nameToGlyphIndex(glyphName);
                            if (Number.isFinite(nameGid) && nameGid > 0)
                                gid = nameGid;
                        }
                    }
                }
            }
            // CASE 2: Standard cmap lookup (normal fonts and subsetted fonts with proper encoding)
            if (!gid || gid === 0) {
                let cp = null;
                const hasNamedSimpleEncoding = !!(!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) &&
                    /WinAnsi|MacRoman|MacExpert|Standard/i.test((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || ''));
                const isSimpleSubset = isSubsetted && !(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite);
                if (isSimpleSubset) {
                    // Subset simple TrueType fonts carry a custom byte-code -> glyph cmap
                    // (often a (1,0) Mac identity table). Map the RAW code here; mapping
                    // the Unicode value would hit an unrelated glyph — e.g. a space whose
                    // real code is 7 would resolve via Unicode 32 to whatever sits at
                    // gid 32. A defaulted /Encoding (StandardEncoding/WinAnsi) must NOT
                    // divert subset lookups to the Unicode path.
                    cp = code;
                }
                else if (typeof unicodeChar === 'string' && unicodeChar.length === 1 && (!isSubsetted || hasNamedSimpleEncoding)) {
                    cp = unicodeChar.codePointAt(0);
                }
                if (cp == null)
                    cp = code;
                gid = font.cmap(cp) || 0;
                // Windows Symbol cmaps (platform 3, encoding 0) often require a 0xF000 remap.
                if ((!gid || gid === 0) && code >= 0 && code <= 0xFF) {
                    gid = font.cmap(0xF000 + code) || 0;
                }
                // Subset fonts whose embedded cmap is a real Unicode table (not a custom
                // code map) still need the Unicode value when the raw code misses.
                if ((!gid || gid === 0) && isSimpleSubset && typeof unicodeChar === 'string' && unicodeChar.length === 1) {
                    const u = unicodeChar.codePointAt(0);
                    if (u != null)
                        gid = font.cmap(u) || 0;
                }
            }
            // CASE 3: Retry with ToUnicode if cmap lookup failed
            if ((!gid || gid === 0) && ((_d = pdfFont.toUnicode) === null || _d === void 0 ? void 0 : _d.map) && typeof unicodeChar === 'string' && unicodeChar.length === 1) {
                const cp = unicodeChar.codePointAt(0);
                if (cp != null)
                    gid = font.cmap(cp) || gid;
            }
            // CASE 3.25: Simple subset TrueType fonts can use low byte codes
            // directly in their embedded cmap. Try that before deriving an
            // ordinal from /Widths, since /FirstChar may include code 0 while
            // glyph 0 is .notdef.
            if ((!gid || gid === 0) && !(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) && isSubsetted && code < 256 && typeof font.cmap === 'function') {
                const rawCodeGid = font.cmap(code) || 0;
                if (rawCodeGid > 0 && rawCodeGid < font.numGlyphs) {
                    gid = rawCodeGid;
                }
            }
            // CASE 3.5: Subsetted TrueType fonts with incomplete cmap tables.
            // Reconstruct code->gid from PDF /Widths ordering (ordinal by non-zero widths).
            // This is required for PDFs where text uses simple byte codes (e.g. 33..47)
            // but embedded cmap doesn't expose those codes directly.
            if ((!gid || gid === 0) && !(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) && isSubsetted) {
                const widthsSource = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths;
                const firstChar = Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.firstChar) ? pdfFont.firstChar : null;
                const hasWidthForCode = (charCode) => {
                    if (!widthsSource)
                        return false;
                    if (Array.isArray(widthsSource) && firstChar !== null) {
                        const idx = charCode - firstChar;
                        return idx >= 0 && idx < widthsSource.length && Number(widthsSource[idx]) > 0;
                    }
                    if (widthsSource instanceof Map) {
                        return widthsSource.has(charCode) && Number(widthsSource.get(charCode)) > 0;
                    }
                    if (typeof widthsSource === 'object') {
                        return (charCode in widthsSource) && Number(widthsSource[charCode]) > 0;
                    }
                    return false;
                };
                if (firstChar !== null && hasWidthForCode(code)) {
                    let glyphIndex = 1; // glyph 0 is .notdef
                    for (let c = firstChar; c < code; c++) {
                        if (hasWidthForCode(c))
                            glyphIndex++;
                    }
                    if (glyphIndex > 0 && glyphIndex < font.numGlyphs) {
                        gid = glyphIndex;
                    }
                }
            }
            // CASE 4: Subsetted fonts with hex encoding - direct code→glyph mapping
            // This is a fallback for subsetted fonts where cmap lookup failed.
            // Typical for PDFs using hex strings like [<01><02><03>]TJ with low character codes.
            if ((!gid || gid === 0) && !(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) && isSubsetted && code < 256) {
                if (code >= 0 && code < font.numGlyphs) {
                    gid = code;
                }
            }
            if (!gid || gid >= font.numGlyphs) {
                const ligatureText = typeof unicodeChar === 'string' ? LIGATURE_TO_TEXT[unicodeChar] : null;
                if (ligatureText) {
                    let ligaturePos = charPos;
                    let ligatureOk = true;
                    for (const ch of ligatureText) {
                        const cp = ch.codePointAt(0);
                        let ligGid = font.cmap(cp) || 0;
                        if ((!ligGid || ligGid === 0) && cp >= 0 && cp <= 0xFF) {
                            ligGid = font.cmap(0xF000 + cp) || ligGid;
                        }
                        if (!ligGid || ligGid >= font.numGlyphs) {
                            ligatureOk = false;
                            break;
                        }
                        const ligGlyph = font.loadGlyph(ligGid);
                        if (!ligGlyph) {
                            ligatureOk = false;
                            break;
                        }
                        if (shouldDrawGlyph) {
                            const ligCharId = drawGlyphContours(ctx, ligGlyph, font, matrix, ligaturePos, fontSize, color, renderOptions, `ttf:${ligGid}`);
                            if (ligCharId) {
                                runCharIds.push(ligCharId);
                                pushGlyphPlacement(runGlyphPlacements, ligCharId, createGlyphPlacementMatrix(matrix, ligaturePos, fontSize / (font.unitsPerEm || 1000)), color);
                            }
                        }
                        const ligAdvFromMetrics = ligGlyph.metrics ? ligGlyph.metrics.advanceWidth : ligGlyph.advanceWidth;
                        let ligAdv = ligAdvFromMetrics && ligAdvFromMetrics > 0 ? ligAdvFromMetrics : font.unitsPerEm * 0.6;
                        ligaturePos += (ligAdv * fontSize) / font.unitsPerEm;
                    }
                    if (ligatureOk) {
                        const spacing = spacingForCode(code);
                        charPos = ligaturePos + spacing;
                        endVisible = charPos;
        
                        continue;
                    }
                }
                debugLog('Missing glyph for code', { code, unicode: unicodeChar, composite: !!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) });
                // Preserve spacing even if the glyph can't be resolved.
                // Use PDF width if explicitly defined, otherwise use default
                let adv = font.unitsPerEm * 0.6;

                // Check if PDF has explicit width for this character
                const widthsSource = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths;
                const firstChar = Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.firstChar) ? pdfFont.firstChar : null;
                let hasExplicitPdfWidth = false;

                // Honor /Widths for substituted base-14 fonts too (see note below).
                const usePdfWidths = true;
                if (!useUnicodeCmap && usePdfWidths && widthsSource) {
                    if (Array.isArray(widthsSource) && firstChar != null) {
                        const idx = code - firstChar;
                        hasExplicitPdfWidth = idx >= 0 && idx < widthsSource.length && widthsSource[idx] != null;
                    } else if (widthsSource instanceof Map) {
                        hasExplicitPdfWidth = widthsSource.has(code);
                    }
                }

                if (!useUnicodeCmap && usePdfWidths) {
                    const pdfAdv = getPdfAdvanceWidth(code, font.unitsPerEm);
                    const useDefaultForCid = !!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) && Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.missingWidth);
                    if ((hasExplicitPdfWidth || useDefaultForCid) && Number.isFinite(pdfAdv) && pdfAdv > 0) {
                        adv = pdfAdv;
                    }
                }

            const spacing = spacingForCode(code);
            charPos += (adv * fontSize) / font.unitsPerEm + spacing;
            if (!isSpaceCode(code)) endVisible = charPos;

            continue;
        }
            const glyph = font.loadGlyph(gid);
            if (!glyph) {
                // If the glyph is missing but this is a space, still advance so words stay separated.
                if (isSpaceCode(code)) {
                    const pdfAdv = getPdfAdvanceWidth(code, font.unitsPerEm);
                    const advFallback = Number.isFinite(pdfAdv) && pdfAdv > 0 ? pdfAdv : font.unitsPerEm * 0.25;
                    const spacing = spacingForCode(code);
                    charPos += (advFallback * fontSize) / font.unitsPerEm + spacing;
                }

                continue;
            }
            const glyphAdv = glyph.metrics ? glyph.metrics.advanceWidth : glyph.advanceWidth;
            let adv = glyphAdv && glyphAdv > 0 ? glyphAdv : font.unitsPerEm * 0.6;
            // Per PDF spec 9.2.4, the glyph displacement for a simple font is taken
            // from /Widths whenever present — even for non-embedded (base-14
            // substituted) fonts. The substitute outline's own advance differs from
            // the original, so honoring /Widths keeps subsequent glyphs positioned
            // where the producer intended. (Matches the Type1/CFF/canvas branches.)
            const usePdfWidths = true;
            const widthsSource = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths;
            const firstChar = Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.firstChar) ? pdfFont.firstChar : null;
            let hasExplicitPdfWidth = false;

            if (!useUnicodeCmap && usePdfWidths && widthsSource) {
                if (Array.isArray(widthsSource) && firstChar != null) {
                    const idx = code - firstChar;
                    hasExplicitPdfWidth = idx >= 0 && idx < widthsSource.length && widthsSource[idx] != null;
                } else if (widthsSource instanceof Map) {
                    hasExplicitPdfWidth = widthsSource.has(code);
                } else if (typeof widthsSource === 'object') {
                    hasExplicitPdfWidth = code in widthsSource && widthsSource[code] != null;
                }
            }

            if (!useUnicodeCmap && usePdfWidths) {
                const pdfAdv = getPdfAdvanceWidth(code, font.unitsPerEm);
                const isCompositeForWidth = !!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite);
                const useDefaultForCid = isCompositeForWidth && Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.missingWidth);
                if ((isCompositeForWidth || hasExplicitPdfWidth || useDefaultForCid) && Number.isFinite(pdfAdv) && pdfAdv > 0) {
                    adv = pdfAdv;
                }
            }

            if (adv === 0 || !Number.isFinite(adv)) {
                adv = glyphAdv && glyphAdv > 0 ? glyphAdv : font.unitsPerEm * 0.6;
            }

            // Draw directly from parsed TTF/CFF glyph contours (no OpenType.js dependency)
            if (shouldDrawGlyph) {
                const drawOffset = isVerticalWriting ? { x: -fontSize / 3, y: charPos - fontSize * 0.875 } : charPos;
                const charId = drawGlyphContours(ctx, glyph, font, matrix, drawOffset, fontSize, color, renderOptions, `ttf:${gid}`);
                if (charId) {
                    runCharIds.push(charId);
                    pushGlyphPlacement(runGlyphPlacements, charId, createGlyphPlacementMatrix(matrix, drawOffset, fontSize / (font.unitsPerEm || 1000)), color);
                }
            }
            const isControlLikeLate = hasDecodedCp
                ? (decodedCp < 0x20 || decodedCp === 0x7F)
                : (!isCompositeFont && (code < 0x20 || code === 0x7F));
            if (isControlLikeLate) {
                const spacing = charSpace + wordSpace;
                charPos += (adv * fontSize) / font.unitsPerEm + spacing;

                continue;
            }

            const spacing = spacingForCode(code);
            if (isVerticalWriting) {
                charPos -= fontSize + spacing;
            }
            else {
                charPos += (adv * fontSize) / font.unitsPerEm + spacing;
            }
            if (!isSpaceCode(code)) endVisible = charPos;

        }
        if (textCollector && selectionText && !suppressCurrentRun) {
            // Tc/Tw are in text-space units (same coordinate space as charPos advances),
            // so store them directly without scaling by fontSize.
            textCollector.push({ text: selectionText, matrix: matrix.slice(), start: startPos, end: charPos, sourceRunId: runOrdinal, fontSize, font: fontName, fontDisplayName: _fontDisplayName, ascentRatio: _ascentRatio, descentRatio: _descentRatio, endVisible, color: color, charSpacing: charSpacing, wordSpacing: wordSpacing, charIds: runCharIds.slice(), glyphPlacements: runGlyphPlacements.slice() });
        }
        return charPos;
    }
    if (activeType1) {
        const font = activeType1;
        const bpc = bytesPerChar;
        let idx = 0;
        let charPos = startPos;
        let endVisible = startPos;
        const runCharIds = [];
        const runGlyphPlacements = [];

        while (idx < bytes.length) {

            let code = 0;
            for (let k = 0; k < bpc; k++) {
                code = (code << 8) | ((_f = bytes[idx + k]) !== null && _f !== void 0 ? _f : 0);
            }
            idx += bpc;
            const decodedCp = decodedCharCode(code);
            const hasNamedSimpleCffGlyph = !isComposite && !!(
                (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.differences) && pdfFont.differences[code] ||
                (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encodingMap) && pdfFont.encodingMap[code]
            );
            const isControlLike = hasNamedSimpleCffGlyph
                ? false
                : (decodedCp != null
                    ? (decodedCp < 0x20 || decodedCp === 0x7F)
                    : (code < 0x20 || code === 0x7F));
            if (isControlLike) {
                const pdfAdv = getPdfAdvanceWidth(code, font.unitsPerEm);
                const advFallback = Number.isFinite(pdfAdv) && pdfAdv > 0 ? pdfAdv : font.unitsPerEm * 0.25;
                const spacing = charSpace + wordSpace;
                charPos += (advFallback * fontSize) / font.unitsPerEm + spacing;

                continue;
            }
            const glyph = font.loadGlyphByCode(code, pdfFont);
            const glyphAdvWidth = (_g = glyph === null || glyph === void 0 ? void 0 : glyph.metrics) === null || _g === void 0 ? void 0 : _g.advanceWidth;

            // PRIORITY: Try to get PDF width first (most accurate for layout)
            const widthsSource = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths;
            const firstChar = Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.firstChar) ? pdfFont.firstChar : null;
            let hasExplicitPdfWidth = false;

            if (widthsSource) {
                if (Array.isArray(widthsSource) && firstChar != null) {
                    const idx = code - firstChar;
                    hasExplicitPdfWidth = idx >= 0 && idx < widthsSource.length && widthsSource[idx] != null;
                } else if (widthsSource instanceof Map) {
                    hasExplicitPdfWidth = widthsSource.has(code);
                } else if (typeof widthsSource === 'object') {
                    hasExplicitPdfWidth = code in widthsSource && widthsSource[code] != null;
                }
            }

            let adv;
            if (hasExplicitPdfWidth) {
                // Use explicit PDF width (highest priority)
                adv = getPdfAdvanceWidth(code, font.unitsPerEm);
            } else if (Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.missingWidth) && (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.missingWidth) > 0) {
                // Use MissingWidth from font descriptor (second priority)
                adv = (pdfFont.missingWidth * font.unitsPerEm) / 1000;
            } else if ((_h = glyphAdvWidth) !== null && _h !== void 0 && _h > 0) {
                // Use CharString width (third priority)
                adv = glyphAdvWidth;
            } else {
                // Last resort: use default width
                adv = font.unitsPerEm * 0.6;
            }

            // Final safety check
            if (!Number.isFinite(adv) || adv <= 0) {
                adv = font.unitsPerEm * 0.6;
            }

            const controlOnly = decodedCp != null
                ? (decodedCp < 0x20 || decodedCp === 0x7F)
                : (code < 0x20 || code === 0x7F);
            if (glyph && !controlOnly && shouldPaintText && Array.isArray(glyph.path) && glyph.path.length) {
                const charId = drawType1Glyph(ctx, glyph, font, matrix, charPos, fontSize, color, renderOptions, `type1:${code}`);
                if (charId) {
                    runCharIds.push(charId);
                    pushGlyphPlacement(runGlyphPlacements, charId, createGlyphPlacementMatrix(matrix, charPos, fontSize / (font.unitsPerEm || 1000)), color);
                }
            }
            else if (glyph && !controlOnly && shouldPaintText) {
                drawMissingGlyphFallback(code, charPos);
            }
            else if (!glyph) {
                debugLog('Missing Type1 glyph for code', { code });
                if (isSpaceCode(code)) {
                    const pdfAdv = getPdfAdvanceWidth(code, font.unitsPerEm);
                    const advFallback = Number.isFinite(pdfAdv) && pdfAdv > 0 ? pdfAdv : font.unitsPerEm * 0.25;
                    const spacing = spacingForCode(code);
                    charPos += (advFallback * fontSize) / font.unitsPerEm + spacing;
                }
                else {
                    drawMissingGlyphFallback(code, charPos);
                }
            }
            if (controlOnly) {
                const spacing = charSpace + wordSpace;
                charPos += (adv * fontSize) / font.unitsPerEm + spacing;

                continue;
            }
            const spacing = spacingForCode(code);
            charPos += (adv * fontSize) / font.unitsPerEm + spacing;
            if (!isSpaceCode(code)) endVisible = charPos;

        }
        if (textCollector && selectionText && !suppressCurrentRun) {
            // Tc/Tw are in text-space units (same coordinate space as charPos advances),
            // so store them directly without scaling by fontSize.
            textCollector.push({ text: selectionText, matrix: matrix.slice(), start: startPos, end: charPos, sourceRunId: runOrdinal, fontSize, font: fontName, fontDisplayName: _fontDisplayName, ascentRatio: _ascentRatio, descentRatio: _descentRatio, endVisible, color: color, charSpacing: charSpacing, wordSpacing: wordSpacing, charIds: runCharIds.slice(), glyphPlacements: runGlyphPlacements.slice() });
        }
        return charPos;
    }
    if (activeCff) {
        const font = activeCff;
        const bpc = bytesPerChar;
        const useUnicodeCmap = !!((fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.ttf) &&
            typeof fontEntry.ttf.cmap === 'function' &&
            (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) &&
            /UTF16/i.test((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || ''));
        const toUnicodeMap = (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.toUnicode) && pdfFont.toUnicode.map;
        const useToUnicodeForCff = !!(toUnicodeMap &&
            !font.isCIDFont &&
            (!(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) ||
                /Identity-H/i.test((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.encoding) || '')));
        let idx = 0;
        let charPos = startPos;
        let endVisible = startPos;
        const runCharIds = [];
        const runGlyphPlacements = [];

        if (textRenderDebug && font.__debugCffGlyphsLogged == null)
            font.__debugCffGlyphsLogged = 0;
        if (textRenderDebug && !font.__debugLoggedWidths) {
            font.__debugLoggedWidths = true;
            const widthsSource = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths;
            const widthsKind = widthsSource instanceof Map
                ? `map(${widthsSource.size})`
                : Array.isArray(widthsSource)
                    ? `array(${widthsSource.length})`
                    : typeof widthsSource;
            debugLog('CFF font widths source', {
                baseFont: (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.baseFont) || (pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.name),
                widthsKind,
                missingWidth: pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.missingWidth,
                unitsPerEm: font.unitsPerEm,
                defaultWidthX: font.defaultWidthX,
                nominalWidthX: font.nominalWidthX,
            });
        }
        while (idx < bytes.length) {

            let code = 0;
            for (let k = 0; k < bpc; k++) {
                code = (code << 8) | ((_j = bytes[idx + k]) !== null && _j !== void 0 ? _j : 0);
            }
            idx += bpc;
            const decodedCp = decodedCharCode(code);
            const isControlLike = decodedCp != null
                ? (decodedCp < 0x20 || decodedCp === 0x7F)
                : (code < 0x20 || code === 0x7F);
            if (isControlLike) {
                const pdfAdv = getPdfAdvanceWidth(code, font.unitsPerEm);
                const advFallback = Number.isFinite(pdfAdv) && pdfAdv > 0 ? pdfAdv : font.unitsPerEm * 0.25;
                const spacing = charSpace + wordSpace;
                charPos += (advFallback * fontSize) / font.unitsPerEm + spacing;

                continue;
            }
            const cid = mapCidForCode(code);
            let glyph = null;
            let usedUnicodeMap = false;

            if (useUnicodeCmap) {
                const unicodeGid = fontEntry.ttf.cmap(code);
                if (Number.isFinite(unicodeGid) && unicodeGid > 0) {
                    glyph = font.loadGlyphByIndex(unicodeGid);
                    usedUnicodeMap = !!glyph;
                }
            }
            if (!glyph && useToUnicodeForCff) {
                const uniText = toUnicodeMap[code];
                if (typeof uniText === 'string' && uniText.length) {
                    const candidates = [];
                    if (uniText.length === 1) {
                        const guessed = guessGlyphNameFromChar(uniText);
                        if (guessed)
                            candidates.push(guessed);
                        const cp = uniText.codePointAt(0);
                        if (cp != null) {
                            const hex = cp.toString(16).toUpperCase();
                            const pad = cp <= 0xFFFF ? 4 : 6;
                            candidates.push(`uni${hex.padStart(pad, '0')}`);
                            candidates.push(`u${hex.padStart(pad, '0')}`);
                        }
                    }
                    else if (uniText.length <= 4) {
                        candidates.push(uniText);
                    }
                    for (const name of candidates) {
                        if (font.charStrings && font.charStrings.has(name)) {
                            const byName = font.loadGlyphByName(name);
                            if (byName) {
                                glyph = byName;
                                usedUnicodeMap = true;
                                break;
                            }
                        }
                    }
                }
            }
            if (!glyph) {
                glyph = font.loadGlyphByCode(code, pdfFont);
                if (typeof window !== 'undefined' && window.PDF_TEXT_DEBUG && (font.__debugGlyphLoad || 0) < 10) {
                    font.__debugGlyphLoad = (font.__debugGlyphLoad || 0) + 1;
                    console.log(`[Glyph Load] loadGlyphByCode(${code}) => ${glyph ? glyph.name : 'null'}, isCIDFont=${font.isCIDFont}, glyphCount=${font.glyphCount}`);
                }
            }
            // Fallback: some CID CFF fonts effectively map CID->GID directly.
            if (!glyph && Number.isFinite(code) && code >= 0 && code < font.glyphCount) {
                glyph = font.loadGlyphByIndex(code);
                if (typeof window !== 'undefined' && window.PDF_TEXT_DEBUG && glyph && (font.__debugGlyphLoad || 0) <= 10) {
                    console.log(`[Glyph Load] Fallback loadGlyphByIndex(${code}) => ${glyph.name}`);
                }
            }
            if (!glyph && cid !== code) {
                glyph = font.loadGlyphByCode(cid, pdfFont);
            }
            if (!glyph && Number.isFinite(cid) && cid >= 0 && cid < font.glyphCount) {
                glyph = font.loadGlyphByIndex(cid);
            }
            const glyphAdvWidth2 = (_k = glyph === null || glyph === void 0 ? void 0 : glyph.metrics) === null || _k === void 0 ? void 0 : _k.advanceWidth;
            let adv = (_l = glyphAdvWidth2) !== null && _l !== void 0 && _l > 0 ? _l : font.unitsPerEm * 0.6;

            // Check if PDF has explicit width for this text code. Simple fonts
            // index /Widths by character code; composite fonts index by CID.
            const widthsSource = pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths;
            const firstChar = Number.isFinite(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.firstChar) ? pdfFont.firstChar : null;
            const widthCode = isComposite ? cid : code;
            let hasExplicitPdfWidth = false;

            if (widthsSource) {
                if (Array.isArray(widthsSource) && firstChar != null) {
                    const idx = widthCode - firstChar;
                    hasExplicitPdfWidth = idx >= 0 && idx < widthsSource.length && widthsSource[idx] != null;
                } else if (widthsSource instanceof Map) {
                    hasExplicitPdfWidth = widthsSource.has(widthCode);
                } else if (typeof widthsSource === 'object') {
                    // Handle plain JavaScript objects (CID fonts often use this)
                    hasExplicitPdfWidth = widthCode in widthsSource && widthsSource[widthCode] != null;
                }
            }

            const pdfAdv = getPdfAdvanceWidth(widthCode, font.unitsPerEm);
            if (textRenderDebug) {
                const rawWidth = lookupWidthValue(pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.widths, widthCode);
                const tooWide = Number.isFinite(adv) && adv > font.unitsPerEm * 1.5;
                const pdfTooWide = Number.isFinite(pdfAdv) && pdfAdv > font.unitsPerEm * 1.5;
                if ((font.__debugCffGlyphsLogged || 0) < 20) {
                    font.__debugCffGlyphsLogged++;
                    debugLog('CFF glyph advance', {
                        code,
                        cid,
                        widthCode,
                        usedUnicodeMap,
                        rawWidth,
                        pdfAdv,
                        adv,
                        unitsPerEm: font.unitsPerEm,
                        fontSize,
                        bytesPerChar: bpc,
                        charSpacing: charSpace,
                        wordSpacing: wordSpace,
                        isComposite,
                    });
                }
                if (tooWide || pdfTooWide) {
                    debugLog('CFF suspicious advance', {
                        code,
                        cid,
                        rawWidth,
                        pdfAdv,
                        adv,
                        unitsPerEm: font.unitsPerEm,
                        isComposite,
                    });
                }
            }
            // Only use PDF width if explicitly defined for this CID AND it's non-zero
            // If PDF width is 0, keep using the glyph's calculated width (from bounding box)
            if (hasExplicitPdfWidth && Number.isFinite(pdfAdv) && pdfAdv > 0)
                adv = pdfAdv;
            // If we still have zero width (PDF specified 0), use glyph advance or fallback
            if (adv === 0 || !Number.isFinite(adv)) {
                adv = glyphAdvWidth2 && glyphAdvWidth2 > 0 ? glyphAdvWidth2 : font.unitsPerEm * 0.6;
            }
            if (glyph && shouldPaintText && Array.isArray(glyph.path) && glyph.path.length) {
                const charId = drawType1Glyph(ctx, glyph, font, matrix, charPos, fontSize, color, renderOptions, `cff:${cid}`);
                if (charId) {
                    runCharIds.push(charId);
                    pushGlyphPlacement(runGlyphPlacements, charId, createGlyphPlacementMatrix(matrix, charPos, fontSize / (font.unitsPerEm || 1000)), color);
                }
            }
            else if (glyph && shouldPaintText) {
                drawMissingGlyphFallback(code, charPos);
            }
            else {
                debugLog('Missing CFF glyph for code', { code, cid });
            }
            const spacing = spacingForCode(code);
            if (!glyph && isSpaceCode(code)) {
                // Preserve separation even if the CFF space glyph is missing
                const advFallback = Number.isFinite(pdfAdv) && pdfAdv > 0 ? pdfAdv : font.unitsPerEm * 0.25;
                charPos += (advFallback * fontSize) / font.unitsPerEm + spacing;

                continue;
            }
            charPos += (adv * fontSize) / font.unitsPerEm + spacing;
            if (!isSpaceCode(code)) endVisible = charPos;

        }
        if (textCollector && selectionText && !suppressCurrentRun) {
            // Tc/Tw are in text-space units (same coordinate space as charPos advances),
            // so store them directly without scaling by fontSize.
            textCollector.push({ text: selectionText, matrix: matrix.slice(), start: startPos, end: charPos, sourceRunId: runOrdinal, fontSize, font: fontName, fontDisplayName: _fontDisplayName, ascentRatio: _ascentRatio, descentRatio: _descentRatio, endVisible, color: color, charSpacing: charSpacing, wordSpacing: wordSpacing, charIds: runCharIds.slice(), glyphPlacements: runGlyphPlacements.slice() });
        }
        return charPos;
    }
    // Fallback: render using canvas text for non-embedded fonts (no FontFile parsed)
    if (fontEntry === null || fontEntry === void 0 ? void 0 : fontEntry.pdf) {
        const disableFallback = typeof window !== 'undefined' && !!window.__pdfDisableFontFallback;
        const disableTTF = typeof window !== 'undefined' && !!window.__pdfDisableTTF;
        const disableType1 = typeof window !== 'undefined' && !!window.__pdfDisableType1;
        const disableCFF = typeof window !== 'undefined' && !!window.__pdfDisableCFF;
        if (hasEmbeddedFont && (disableFallback ||
            (disableTTF && (fontSources === null || fontSources === void 0 ? void 0 : fontSources.ttf)) ||
            (disableType1 && (fontSources === null || fontSources === void 0 ? void 0 : fontSources.type1)) ||
            (disableCFF && (fontSources === null || fontSources === void 0 ? void 0 : fontSources.cff)))) {
            return startPos;
        }
        const pdfFont = fontEntry.pdf;
        const text = selectionText || decodeWithPdfFont(bytes, pdfFont);
        if (!text)
            return startPos;
        const normalizeFontName = (name) => {
            const raw = String(name || '');
            return raw
                .replace(/^[A-Z]{6}\+/, '')
                .replace(/[#,]/g, ' ')
                .replace(/[-_]/g, ' ')
                .trim();
        };
        const mapFallbackFamily = (name) => {
            const n = String(name || '');
            if (/^NimbusRomNo9L-Regu$/i.test(n))
                return 'NimbusRomNo9L-Regu';
            if (/^NimbusRomNo9L-Medi$/i.test(n))
                return 'NimbusRomNo9L-Medi';
            if (/^NimbusRomNo9L-ReguItal$/i.test(n))
                return 'NimbusRomNo9L-ReguItal';
            if (/^NimbusRomNo9L-Regu-Slant/i.test(n))
                return 'NimbusRomNo9L-Regu-Slant_167';
            if (/^NimbusRomNo9L-MediItal$/i.test(n))
                return 'NimbusRomNo9L-MediItal';
            if (/zapfdingbats|dingbats/i.test(n))
                return 'Levibats';
            if (/symbol/i.test(n))
                return 'LeviSymbol';
            if (/courier|mono|typewriter/i.test(n))
                return 'CourierPrime';
            if (/times|roman|serif/i.test(n))
                return 'Tinos';
            if (/arial|helvetica|sans/i.test(n))
                return 'Arimo';
            return n || 'sans-serif';
        };
        const familyRaw = normalizeFontName(pdfFont.baseFont || pdfFont.name || 'sans-serif');
        const isItalic = /italic|oblique/i.test(familyRaw) || /italic|oblique/i.test(pdfFont.cssStyle || '');
        const isBold = /bold/i.test(familyRaw) || /bold/i.test(pdfFont.cssWeight || '');
        const style = isItalic ? 'italic ' : '';
        const weight = isBold ? 'bold ' : '';
        const familyMapped = mapFallbackFamily(familyRaw);
        const preferBaseFamily = !!(pdfFont && pdfFont.standardFallback);
        // Layer 1 replacement: no embedded/parseable font program for this run,
        // so the canvas renders with a bundled substitute family. Dedupe per font
        // name so a long document doesn't spam the console per run.
        if (typeof window !== 'undefined') {
            const logged = window.__fontReplaceLogged || (window.__fontReplaceLogged = new Set());
            const key = `${familyRaw}=>${familyMapped}`;
            if (!logged.has(key)) {
                logged.add(key);
                console.warn(`[FontReplace] VIEW/RENDER: "${familyRaw}" has no embedded/usable font program — substituting bundled family "${familyMapped}".`, {
                    baseFont: (pdfFont && (pdfFont.baseFont || pdfFont.name)) || null,
                    standardFallback: preferBaseFamily,
                    reason: 'font not embedded, unparseable, or rendering disabled via debug flag'
                });
            }
        }
        const formatFamily = (name) => {
            const clean = String(name || '').trim();
            if (!clean)
                return clean;
            const safe = clean.replace(/\"/g, '');
            return /[\s,]/.test(safe) ? `"${safe}"` : safe;
        };
        const primaryFamily = formatFamily(preferBaseFamily ? familyMapped : familyRaw);
        const secondaryFamily = formatFamily(preferBaseFamily ? familyRaw : familyMapped);
        const fontSpec = `${style}${weight}${Math.max(1, fontSize)}px ${primaryFamily}, ${secondaryFamily}, sans-serif`;
        const bpc = bytesPerChar;
        const enc = pdfFont.encoding || '';
        const useUnicodeCmap = !!((pdfFont === null || pdfFont === void 0 ? void 0 : pdfFont.isComposite) &&
            /UTF16|UTF-16|UCS2|UCS-2/i.test(enc) &&
            !/Identity-H/i.test(enc));
        let idx = 0;
        let charPos = startPos;
        let endVisible = startPos;

        const unitsPerEm = 1000;
        // Canvas text runs usually need a local Y unflip because the page base transform
        // already flips the Y axis. Form XObjects can contribute their own flip, though,
        // so only apply the extra unflip when the text matrix itself is non-mirrored.
        const matrixDet = (matrix[0] * matrix[3]) - (matrix[1] * matrix[2]);
        const needsLocalUnflip = !(matrixDet < 0);
        const unflipY = [1, 0, 0, -1, 0, 0];
        const adjusted = needsLocalUnflip ? multiplyMatrix(matrix, unflipY) : matrix.slice();
        // Effective scale along the text X-axis so we can convert measured pixel
        // widths back into text-space units when PDF widths are unavailable.
        const scaleX = Math.max(1e-6, Math.hypot(adjusted[0], adjusted[1]));
        ctx.save();

        // EXTENSIVE DEBUG: Log matrix transformation details
        const textPreview = text.substring(0, 20);
        debugLog('[FONT-DEBUG] Rendering text string', {
            text: textPreview,
            inputMatrix: matrix.slice(),
            needsLocalUnflip,
            unflipY: needsLocalUnflip ? [1, 0, 0, -1, 0, 0] : null,
            adjustedMatrix: adjusted.slice(),
            fontSize: fontSize,
            startPos: startPos
        });

        ctx.transform(adjusted[0], adjusted[1], adjusted[2], adjusted[3], adjusted[4], adjusted[5]);

        // DEBUG: Log canvas transform after applying
        if (typeof ctx.getTransform === 'function') {
            const ctm = ctx.getTransform();
            debugLog('[FONT-DEBUG] Canvas CTM after transform', {
                a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d, e: ctm.e, f: ctm.f
            });
        }

        const fallbackCssColor = Array.isArray(color)
            ? (() => {
                const scale = color.some(v => Number.isFinite(v) && v > 1) ? 1 : 255;
                const r = Math.max(0, Math.min(255, Math.round((Number(color[0]) || 0) * scale)));
                const g = Math.max(0, Math.min(255, Math.round((Number(color[1]) || 0) * scale)));
                const b = Math.max(0, Math.min(255, Math.round((Number(color[2]) || 0) * scale)));
                return `rgb(${r},${g},${b})`;
            })()
            : (color || '#000000');
        if (shouldFillText) {
            ctx.fillStyle = fallbackCssColor;
        }
        if (shouldStrokeText) {
            ctx.strokeStyle = fallbackCssColor;
        }
        ctx.font = fontSpec;
        ctx.textBaseline = 'alphabetic';
        while (idx < bytes.length) {
            let code = 0;
            for (let k = 0; k < bpc; k++)
                code = (code << 8) | (bytes[idx + k] || 0);
            const ch = text[idx / bpc] || '';
            idx += bpc;
            const pdfAdv = useUnicodeCmap ? null : getPdfAdvanceWidth(code, unitsPerEm);
            const measured = ch ? ctx.measureText(ch).width : 0;
            // measured is already in CSS pixels for the current font (CTM does not affect measureText).
            // Use it directly as the text-space advance; the canvas transform will scale it when drawing.
            const measuredTextSpace = measured;
            let advPx = pdfAdv != null ? (pdfAdv * fontSize) / unitsPerEm : (measuredTextSpace || (fontSize * 0.6));
            const spacing = spacingForCode(code);
            advPx += spacing;

            // EXTENSIVE DEBUG: Log each character position
            if (ch && idx <= bpc * 3) { // Only log first 3 chars to avoid spam
                debugLog('[FONT-DEBUG] Drawing character', {
                    char: ch,
                    charPos: charPos,
                    advPx: advPx,
                    code: code,
                    pdfAdv: pdfAdv,
                    measured: measured
                });
            }

            if (ch && shouldPaintText) {
                if (shouldFillText) {
                    ctx.fillText(ch, charPos, 0);
                }
                if (shouldStrokeText) {
                    ctx.strokeText(ch, charPos, 0);
                }
            }
            charPos += advPx;
            if (!isSpaceCode(code)) endVisible = charPos;
        }
        ctx.restore();
        if (textCollector && selectionText && !suppressCurrentRun) {
            // Tc/Tw are in text-space units (same coordinate space as charPos advances),
            // so store them directly without scaling by fontSize.
            textCollector.push({ text: selectionText, matrix: matrix.slice(), start: startPos, end: charPos, sourceRunId: runOrdinal, fontSize, font: fontName, fontDisplayName: _fontDisplayName, ascentRatio: _ascentRatio, descentRatio: _descentRatio, endVisible, color: color, charSpacing: charSpacing, wordSpacing: wordSpacing });
        }
        return charPos;
    }
    return startPos;
}
function drawGlyphContours(ctx, glyph, font, matrix, charPos, fontSize, color, renderOptions = null, glyphKey = null) {
    const contours = glyph === null || glyph === void 0 ? void 0 : glyph.contours;
    if (!contours || contours.length === 0)
        return;
    const renderMode = Number.isFinite(renderOptions === null || renderOptions === void 0 ? void 0 : renderOptions.textRenderMode) ? (renderOptions.textRenderMode | 0) : 0;
    const paintMode = renderMode & 3;
    const shouldClip = renderMode >= 4 && renderMode <= 7 && !!(renderOptions === null || renderOptions === void 0 ? void 0 : renderOptions.clipPath);
    const shouldFill = paintMode === 0 || paintMode === 2;
    const shouldStroke = paintMode === 1 || paintMode === 2;
    const shouldPaint = paintMode !== 3;
    const units = (font === null || font === void 0 ? void 0 : font.unitsPerEm) || 1000;
    const scale = fontSize / units;
    const glyphVector = getOrCreateGlyphVectorDefinition(font, glyphKey || `ttf:auto:${glyph === null || glyph === void 0 ? void 0 : glyph.index || glyph === null || glyph === void 0 ? void 0 : glyph.id || 'unknown'}`, 'ttf', contours);
    const charId = glyphVector ? glyphVector.charId : null;
    // A transformed/stamped path is only required when accumulating a text
    // clipping path. Normal painting uses the cached glyph Path2D directly.
    const stampedPath = shouldClip ? createStampedGlyphPath(glyphVector, matrix, charPos, scale) : null;
    const strokeOutline = () => {
        if (!shouldStroke || !shouldPaint)
            return;
        const resolveStrokePx = () => {
            if (typeof window !== 'undefined' && Number.isFinite(window.PDF_TEXT_STROKE_PX)) {
                return Number(window.PDF_TEXT_STROKE_PX);
            }
            if (typeof process !== 'undefined' && process?.env && process.env.PDF_TEXT_STROKE_PX) {
                const parsed = Number(process.env.PDF_TEXT_STROKE_PX);
                if (Number.isFinite(parsed))
                    return parsed;
            }
        };
        const targetPx = resolveStrokePx();
        if (!targetPx || !Number.isFinite(targetPx) || targetPx <= 0)
            return;
        const sx = Math.max(1e-6, Math.hypot(matrix[0], matrix[1]));
        const sy = Math.max(1e-6, Math.hypot(matrix[2], matrix[3]));
        const mScale = Math.max(sx, sy);
        ctx.lineWidth = targetPx / mScale;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = color || '#000000';
        try {
            ctx.stroke();
        }
        catch (_) { /* ignore stroke errors */ }
    };
    const traceContours = (target) => traceGlyphVectorDefinition(target, glyphVector, matrix, charPos, scale);
    if (shouldPaint) {
        let filledFromCache = false;
        if (shouldFill && glyphVector && glyphVector.path2d) {
            ctx.fillStyle = color || '#000000';
            filledFromCache = paintCachedGlyphPath(ctx, glyphVector, matrix, charPos, scale, 'fill', 'nonzero');
        }
        if (!filledFromCache || shouldStroke) {
            ctx.beginPath();
            traceContours(ctx);
            if (shouldFill && !filledFromCache) {
                ctx.fillStyle = color || '#000000';
                try {
                    ctx.fill('nonzero');
                }
                catch (_) {
                    ctx.fill();
                }
            }
            if (shouldStroke) {
                strokeOutline();
            }
        }
    }
    if (shouldClip) {
        if (stampedPath && typeof renderOptions.clipPath.addPath === 'function') {
            renderOptions.clipPath.addPath(stampedPath);
        }
        else {
            traceContours(renderOptions.clipPath);
        }
        renderOptions.clipUsed = true;
    }
    return charId;
}

function drawType1Glyph(ctx, glyph, font, matrix, charPos, fontSize, color, renderOptions = null, glyphKey = null) {
    var _a;
    const path = glyph === null || glyph === void 0 ? void 0 : glyph.path;
    if (!Array.isArray(path) || !path.length)
        return;
    const renderMode = Number.isFinite(renderOptions === null || renderOptions === void 0 ? void 0 : renderOptions.textRenderMode) ? (renderOptions.textRenderMode | 0) : 0;
    const paintMode = renderMode & 3;
    const shouldClip = renderMode >= 4 && renderMode <= 7 && !!(renderOptions === null || renderOptions === void 0 ? void 0 : renderOptions.clipPath);
    const shouldFill = paintMode === 0 || paintMode === 2;
    const shouldStroke = paintMode === 1 || paintMode === 2;
    const shouldPaint = paintMode !== 3;
    const units = (font === null || font === void 0 ? void 0 : font.unitsPerEm) || ((_a = glyph === null || glyph === void 0 ? void 0 : glyph.metrics) === null || _a === void 0 ? void 0 : _a.unitsPerEm) || 1000;
    const scale = fontSize / units;
    const glyphVector = getOrCreateGlyphVectorDefinition(font, glyphKey || `ps:auto:${glyph === null || glyph === void 0 ? void 0 : glyph.name || 'unknown'}`, 'ps', path);
    const charId = glyphVector ? glyphVector.charId : null;
    // Keep stamping for clipping only; normal fill reuses the glyph's cached
    // Path2D under a temporary canvas transform.
    const stampedPath = shouldClip ? createStampedGlyphPath(glyphVector, matrix, charPos, scale) : null;
    const traceType1Path = (target) => traceGlyphVectorDefinition(target, glyphVector, matrix, charPos, scale);
    if (shouldPaint) {
        let filledFromCache = false;
        if (shouldFill && glyphVector && glyphVector.path2d) {
            ctx.fillStyle = color || '#000000';
            filledFromCache = paintCachedGlyphPath(ctx, glyphVector, matrix, charPos, scale, 'fill', 'nonzero');
        }
        if (shouldFill && !filledFromCache) {
            ctx.beginPath();
            traceType1Path(ctx);
            ctx.fillStyle = color || '#000000';
            try {
                ctx.fill('nonzero');
            }
            catch (_) {
                ctx.fill();
            }
        }
    }
    const resolveStrokePx = () => {
        if (typeof window !== 'undefined' && Number.isFinite(window.PDF_TEXT_STROKE_PX)) {
            return Number(window.PDF_TEXT_STROKE_PX);
        }
        if (typeof process !== 'undefined' && process?.env && process.env.PDF_TEXT_STROKE_PX) {
            const parsed = Number(process.env.PDF_TEXT_STROKE_PX);
            if (Number.isFinite(parsed))
                return parsed;
        }
    };
    const targetPx = resolveStrokePx();
    if (shouldPaint && shouldStroke && targetPx && targetPx > 0) {
        const sx = Math.max(1e-6, Math.hypot(matrix[0], matrix[1]));
        const sy = Math.max(1e-6, Math.hypot(matrix[2], matrix[3]));
        const mScale = Math.max(sx, sy);
        if (stampedPath) {
            ctx.beginPath();
            traceType1Path(ctx);
        }
        ctx.lineWidth = targetPx / mScale;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.strokeStyle = color || '#000000';
        try {
            ctx.stroke();
        }
        catch (_) {
            ctx.stroke();
        }
    }
    if (shouldClip) {
        if (stampedPath && typeof renderOptions.clipPath.addPath === 'function') {
            renderOptions.clipPath.addPath(stampedPath);
        }
        else {
            traceType1Path(renderOptions.clipPath);
        }
        renderOptions.clipUsed = true;
    }
    return charId;
}
function latin1ToBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++)
        out[i] = str.charCodeAt(i) & 255;
    return out;
}
function bytesToLatin1(bytes) {
    if (!(bytes instanceof Uint8Array))
        return '';
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
        out += String.fromCharCode(bytes[i]);
    }
    return out;
}
function normalizeType1Bytes(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 6)
        return bytes;
    if (bytes[0] !== 0x80 || bytes[1] < 1 || bytes[1] > 3)
        return bytes;
    let offset = 0;
    const chunks = [];
    let foundEnd = false;
    while (offset + 6 <= bytes.length && bytes[offset] === 0x80) {
        const type = bytes[offset + 1];
        const length = (bytes[offset + 2] |
            (bytes[offset + 3] << 8) |
            (bytes[offset + 4] << 16) |
            (bytes[offset + 5] << 24)) >>> 0;
        offset += 6;
        if (!length || offset + length > bytes.length) {
            return bytes;
        }
        chunks.push(bytes.slice(offset, offset + length));
        offset += length;
        if (type === 3) {
            foundEnd = true;
            break;
        }
    }
    if (!chunks.length || !foundEnd)
        return bytes;
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const chunk of chunks) {
        merged.set(chunk, pos);
        pos += chunk.length;
    }
    return merged;
}
function looksLikeDecryptedEexec(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length)
        return false;
    const sample = Math.min(bytes.length, 256);
    if (!sample)
        return false;
    let printable = 0;
    let preview = '';
    for (let i = 0; i < sample; i++) {
        const code = bytes[i];
        if (code === 9 || code === 10 || code === 13 || (code >= 32 && code <= 126)) {
            printable++;
            if (preview.length < 160)
                preview += String.fromCharCode(code);
        }
    }
    if (printable / sample < 0.8)
        return false;
    return /\/Private|\/Subrs|dup\s+\d+\s+/.test(preview);
}
function extractCFFTableFromOpenType(ttf) {
    if (!ttf || !ttf.tables)
        return null;
    const entry = ttf.tables['CFF '] || ttf.tables['CFF'];
    if (!entry)
        return null;
    const offset = Math.trunc(entry.offset);
    const length = Math.trunc(entry.length);
    if (!(length > 0) || offset < 0)
        return null;
    if (offset + length > ttf.buf.byteLength)
        return null;
    try {
        const view = new Uint8Array(ttf.buf, offset, length);
        return view.slice();
    }
    catch (_) {
        try {
            const raw = new Uint8Array(ttf.buf);
            return raw.subarray(offset, offset + length).slice();
        }
        catch (_) {
            return null;
        }
    }
}
function extractFontBytes(fontData) {
    if (!fontData)
        return null;
    if (fontData.ttfBytes instanceof Uint8Array)
        return fontData.ttfBytes;
    if (typeof fontData.ttf === 'string')
        return latin1ToBytes(fontData.ttf);
    return null;
}
function extractType1Bytes(fontData) {
    if (!fontData)
        return null;
    if (fontData.type1Bytes instanceof Uint8Array)
        return fontData.type1Bytes;
    if (typeof fontData.type1 === 'string')
        return latin1ToBytes(fontData.type1);
    return null;
}
function extractCFFBytes(fontData) {
    if (!fontData)
        return null;
    if (fontData.cffBytes instanceof Uint8Array)
        return fontData.cffBytes;
    if (typeof fontData.cff === 'string')
        return latin1ToBytes(fontData.cff);
    return null;
}
function maybeBuildRustSimpleWidthTable(fontData) {
    if (!fontData || fontData.isComposite || fontData.__simpleWidthTable instanceof Float64Array)
        return;
    if (!Array.isArray(fontData.widths) || !fontData.widths.length)
        return;
    const wasm = getPdfWasmApi();
    if (!wasm || typeof wasm.buildSimpleWidthTable !== 'function')
        return;
    try {
        const firstChar = Number.isFinite(fontData.firstChar) ? fontData.firstChar : 0;
        const missingWidth = Number.isFinite(fontData.missingWidth) ? fontData.missingWidth : 0;
        const defaultWidth = Number.isFinite(fontData.defaultWidth) ? fontData.defaultWidth : 0;
        fontData.__simpleWidthTable = wasm.buildSimpleWidthTable(fontData.widths, firstChar, missingWidth, defaultWidth);
    }
    catch (_err) { /* keep JS width lookup */ }
}
function buildFontMapFromCache(fontCache) {
    const fonts = {};
    if (!fontCache)
        return fonts;
    const cacheable = fontMapBuildCache && fontCache && typeof fontCache === 'object';
    const signature = cacheable ? computeFontCacheSignature(fontCache) : '';
    if (cacheable && fontMapBuildCache.has(fontCache)) {
        const cached = fontMapBuildCache.get(fontCache);
        if (cached && cached.signature === signature && cached.fonts) {
            return cached.fonts;
        }
    }
    const disableTTF = typeof window !== 'undefined' && !!window.__pdfDisableTTF;
    const disableType1 = typeof window !== 'undefined' && !!window.__pdfDisableType1;
    const disableCFF = typeof window !== 'undefined' && !!window.__pdfDisableCFF;
    debugLog('Building font map from cache', { type: typeof fontCache, size: fontCache instanceof Map ? fontCache.size : Object.keys(fontCache || {}).length });
    let entries;
    if (fontCache instanceof Map)
        entries = fontCache.entries();
    else if (typeof fontCache === 'object')
        entries = Object.entries(fontCache);
    else
        return fonts;
    const storeFont = (label, payload) => {
        if (!label)
            return;
        fonts[label] = payload;
    };
    for (const [key, data] of entries) {
        let payload = null;
        let ttf = null;
        let ttfIsCff = false;
        const bytes = extractFontBytes(data);
        if (!disableTTF && bytes instanceof Uint8Array && bytes.length) {
            try {
                const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                ttf = new TTF(buf);
                ttf.parse();
                ttfIsCff = !!ttf.isCFF;
                payload = { pdf: data, ttf };
                debugLog(ttf.isCFF ? 'Loaded CFF font from cache' : 'Loaded TTF font from cache', { key, unitsPerEm: ttf.unitsPerEm, glyphs: ttf.numGlyphs, isCFF: ttf.isCFF });
            }
            catch (err) {
                console.warn(`[renderPage] Failed to parse TrueType font ${key}:`, err);
                console.warn(`[renderPage] TrueType font ${key} error details:`, err?.message || String(err), err?.stack);
            }
        }
        const type1Source = extractType1Bytes(data);
        if (!disableType1 && type1Source instanceof Uint8Array && type1Source.length) {
            try {
                const type1Bytes = type1Source.slice();
                const type1 = new Type1Font(type1Bytes);
                type1.parse();
                if (payload)
                    payload.type1 = type1;
                else
                    payload = { pdf: data, type1 };
                debugLog('Loaded Type1 font from cache', { key, unitsPerEm: type1.unitsPerEm, glyphs: type1.numGlyphs });
            }
            catch (err) {
                console.warn(`[renderPage] Failed to parse Type1 font ${key}:`, err);
            }
        }
        let cffSource = extractCFFBytes(data);
        if ((!cffSource || !cffSource.length) && ttfIsCff && ttf && !disableCFF) {
            const derived = extractCFFTableFromOpenType(ttf);
            if (derived && derived.length) {
                cffSource = derived;
            }
        }
        if (!disableCFF && cffSource instanceof Uint8Array && cffSource.length) {
            try {
                const cffBytes = cffSource.slice();
                const cff = new CFFFont(cffBytes);
                // Force CID mode only when the PDF does not provide an external
                // CIDToGIDMap. Some malformed PDFs wrap a non-CID CFF table in a
                // Type0/CID font dictionary; in that case the PDF map is the
                // authoritative CID -> glyph index relation.
                const hasExternalCidMap = !!(data && data.cidToGidMap && typeof data.cidToGidMap.length === 'number');
                const shouldForceCID = !!(data && data.isComposite && !hasExternalCidMap);
                if (typeof window !== 'undefined' && window.PDF_TEXT_DEBUG && (CFFFont.__debugForceCIDCount || 0) < 3) {
                    CFFFont.__debugForceCIDCount = (CFFFont.__debugForceCIDCount || 0) + 1;
                    console.log(`[CFF ForceCID] key=${key}, isComposite=${data?.isComposite}, shouldForceCID=${shouldForceCID}`);
                }
                cff.forceCID = shouldForceCID;
                cff.parse();
                // For OpenType/CFF (sfnt-wrapped CFF), the wrapping sfnt's hmtx
                // table is the authoritative advance-width source. The CFF
                // charstring width heuristic misreads widths when the width
                // operand precedes a callsubr, so hand hmtx to the CFF parser.
                if (ttfIsCff && ttf && Array.isArray(ttf.hmtx) && ttf.hmtx.length && typeof cff.setSfntAdvances === 'function') {
                    cff.setSfntAdvances(ttf.hmtx, ttf.unitsPerEm);
                }
                if (payload)
                    payload.cff = cff;
                else
                    payload = { pdf: data, cff };
                debugLog('Loaded CFF font from cache', { key, unitsPerEm: cff.unitsPerEm, glyphs: cff.charStrings.size });
            }
            catch (err) {
                console.warn(`[renderPage] Failed to parse CFF font ${key}:`, err);
            }
        }
        const fontSources = {
            ttf: bytes instanceof Uint8Array && bytes.length > 0,
            type1: type1Source instanceof Uint8Array && type1Source.length > 0,
            cff: (cffSource instanceof Uint8Array && cffSource.length > 0) || ttfIsCff
        };
        if (!payload) {
            // Fallback: create a minimal entry so non-embedded fonts (no FontFile)
            // still get mapped for width/encoding lookups.
            const hasMetrics = !!(data && (data.widths || data.missingWidth || data.encodingMap || data.toUnicode));
            if (hasMetrics)
                payload = { pdf: data };
            else
                continue;
        }
        maybeBuildRustSimpleWidthTable(payload.pdf);
        payload._fontSources = fontSources;
        attachCompositeCidToUnicode(payload);
        const sanitized = key.replace(/^\//, '').replace(/\.\d+$/, '');
        storeFont(key, payload);
        if (!fonts[sanitized])
            storeFont(sanitized, payload);
        addFontLookupAliases(storeFont, payload, [
            data === null || data === void 0 ? void 0 : data.name,
            data === null || data === void 0 ? void 0 : data.baseFont
        ]);
    }
    if (cacheable)
        fontMapBuildCache.set(fontCache, { signature, fonts });
    return fonts;
}

  // Expose to window
  if (typeof window !== 'undefined') {
    window.tokenize = tokenize;
    // Per-page profiling shim (renderspeed benchmark): when __kpPageProf is
    // active, account glyph-painting time into its '7d1 text glyphs' bucket.
    // operator-manager captures this reference at ITS load (after this script),
    // so the shim is what the paint loop calls. No-op cost when profiling is off.
    window.renderStringToken = function profiledRenderStringToken() {
      const p = window.__kpPageProf;
      if (!p) return renderStringToken.apply(this, arguments);
      const t0 = performance.now();
      const r = renderStringToken.apply(this, arguments);
      p['7d1 text glyphs'] = (p['7d1 text glyphs'] || 0) + (performance.now() - t0);
      return r;
    };
    window.buildFontMapFromCache = buildFontMapFromCache;
    window.drawGlyphContours = drawGlyphContours;
    window.drawType1Glyph = drawType1Glyph;
    window.getGlyphVectorSvgDefinitionByCharId = getGlyphVectorSvgDefinitionByCharId;
    window.buildRebuiltGlyphPlacements = buildRebuiltGlyphPlacements;
    window.extractFontBytes = extractFontBytes;
    window.extractType1Bytes = extractType1Bytes;
    window.extractCFFBytes = extractCFFBytes;
    window.latin1ToBytes = latin1ToBytes;
    window.bytesToLatin1 = bytesToLatin1;
    window.decodePdfString = decodePdfString;
    window.bytesFromToken = bytesFromToken;
    window.decodeWithPdfFont = decodeWithPdfFont;
    window.bytesPerCharForFont = bytesPerCharForFont;

    // Font Manager API for editing UI
    window.fontManager = {
      getFontData: function(fontName) {
        const perPage = (window.__pdfFontCachesByPage instanceof Map) ? window.__pdfFontCachesByPage : null;
        if (!window.fontCache && !perPage) return null;

        const caches = [];
        if (window.fontCache) caches.push(window.fontCache);
        if (perPage) {
          for (const c of perPage.values()) {
            if (c && c !== window.fontCache) caches.push(c);
          }
        }

        const _get = (cache, k) => cache instanceof Map ? cache.get(k) : (typeof cache === 'object' ? cache[k] : undefined);
        const _entries = (cache) => cache instanceof Map ? Array.from(cache.entries()) : Object.entries(cache);

        let entry = null;
        for (const cache of caches) {
          // 1. Exact match
          entry = _get(cache, fontName);

          // 2. Without subset prefix (ABCDEF+FontName → FontName)
          if (!entry) {
            const stripped = String(fontName).replace(/^[A-Z]{6}\+/, '');
            if (stripped !== fontName) entry = _get(cache, stripped);
          }

          // 3. Without leading slash
          if (!entry && fontName.startsWith('/')) entry = _get(cache, fontName.slice(1));

          // 4. Scan by canonicalized entry name/baseFont so style separators like
          //    "CenturySchoolbook-Bold" and "CenturySchoolbook Bold" resolve to
          //    the same cached PDF font entry.
          if (!entry) {
            const needle = canonicalFontLookupName(fontName);
            for (const [, e] of _entries(cache)) {
              if (!e) continue;
              const eName = canonicalFontLookupName(e.name || e.baseFont || '');
              if (eName && eName === needle) { entry = e; break; }
            }
          }

          if (entry) break;
        }

        if (!entry) return null;

        // Return font bytes and type
        const bytes = extractFontBytes(entry) || extractType1Bytes(entry) || extractCFFBytes(entry);
        if (!bytes) return null;

        let type = 'truetype';
        if (extractType1Bytes(entry)) type = 'type1';
        else if (extractCFFBytes(entry)) type = 'cff';

        return {
          bytes: bytes,
          type: type,
          name: entry.name || entry.baseFont || fontName,
          baseFont: entry.baseFont || entry.name || fontName,
          widths: entry.widths || null,
          firstChar: Number.isFinite(Number(entry.firstChar)) ? Number(entry.firstChar) : null,
          missingWidth: Number.isFinite(Number(entry.missingWidth)) ? Number(entry.missingWidth) : null,
          encoding: entry.encoding || null,
          differences: entry.differences || null
        };
      },

      registerFontData: function(fontName, data, type) {
        // For uploaded fonts, store in cache
        if (!window.fontCache) {
          window.fontCache = new Map();
        }

        const cache = window.fontCache;
        const entry = {
          name: fontName,
          baseFont: fontName
        };

        if (type === 'truetype' || type === 'ttf') {
          entry.ttfBytes = data;
        } else if (type === 'type1') {
          entry.type1Bytes = data;
        } else if (type === 'cff') {
          entry.cffBytes = data;
        }

        if (cache instanceof Map) {
          cache.set(fontName, entry);
        } else {
          cache[fontName] = entry;
        }
      }
    };
    window.glyphIdFromCid = glyphIdFromCid;
    window.normalizeType1Bytes = normalizeType1Bytes;
    window.extractCFFTableFromOpenType = extractCFFTableFromOpenType;
  }
})();
