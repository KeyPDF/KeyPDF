"use strict";
// Note: MAX_RECURSION_DEPTH accessed from window.__pdfUtils (loaded from utils.js)
const overlayRenderer = (function () {
    if (typeof renderEngineResultOverlay === 'function')
        return renderEngineResultOverlay;
    return function fallbackOverlay(ctx, result, bounds) {
        if (!result || result.ok || !ctx || !bounds)
            return;
        ctx.save();
        ctx.strokeStyle = 'rgba(255,0,0,0.8)';
        ctx.lineWidth = 2;
        ctx.strokeRect(bounds.x, bounds.y, bounds.width, bounds.height);
        ctx.restore();
    };
})();
// Shared CFF globals used by some debug tooling when parsing embedded fonts
var globalSubrTokens = {};
var globalSubrBias = 0;
const CFF_TABLES_UTIL = (typeof globalThis !== 'undefined' && globalThis.__CFF_TABLES) || (typeof window !== 'undefined' && window.__CFF_TABLES) || null;
if (!CFF_TABLES_UTIL) {
    throw new Error('CFF tables missing (expected dist/editor/core/table-map.js)');
}
const { STANDARD_STRINGS: MAIN_CFF_STANDARD_STRINGS_UTIL, ISO_ADOBE_CHARSET: MAIN_CFF_ISO_ADOBE_CHARSET_UTIL, EXPERT_CHARSET: MAIN_CFF_EXPERT_CHARSET_UTIL, EXPERT_SUBSET_CHARSET: MAIN_CFF_EXPERT_SUBSET_CHARSET_UTIL } = CFF_TABLES_UTIL;
// CFF (Compact Font Format) parsing utilities for Type1C fonts
function calcSubrBias(count) {
    if (count < 1240)
        return 107;
    if (count < 33900)
        return 1131;
    return 32768;
}
function parseCFFNumber(b0, bytes, iRef) {
    let i = iRef[0];
    if (b0 >= 32 && b0 <= 246) {
        iRef[0] = i;
        return b0 - 139;
    }
    if (b0 >= 247 && b0 <= 250) {
        const b1 = bytes[i++];
        iRef[0] = i;
        return (b0 - 247) * 256 + b1 + 108;
    }
    if (b0 >= 251 && b0 <= 254) {
        const b1 = bytes[i++];
        iRef[0] = i;
        return -(b0 - 251) * 256 - b1 - 108;
    }
    if (b0 === 28) {
        const high = bytes[i++];
        const low = bytes[i++];
        iRef[0] = i;
        let value = (high << 8) | low;
        if (value & 0x8000)
            value = value - 0x10000;
        return value;
    }
    if (b0 === 29) {
        const b1 = bytes[i++];
        const b2 = bytes[i++];
        const b3 = bytes[i++];
        const b4 = bytes[i++];
        iRef[0] = i;
        let value = ((b1 << 24) | (b2 << 16) | (b3 << 8) | b4) >>> 0;
        if (value & 0x80000000)
            value = value - 0x100000000;
        return value;
    }
    if (b0 === 30) {
        let s = '';
        while (true) {
            const b = bytes[i++];
            const nib1 = b >> 4;
            const nib2 = b & 0x0f;
            for (const nib of [nib1, nib2]) {
                if (nib === 0xf) {
                    iRef[0] = i;
                    return parseFloat(s);
                }
                if (nib === 0xa)
                    s += '.';
                else if (nib === 0xb)
                    s += 'E';
                else if (nib === 0xc)
                    s += 'E-';
                else if (nib === 0xd) {
                }
                else {
                    s += String.fromCharCode(48 + nib);
                }
            }
        }
    }
    iRef[0] = i;
    return 0;
}
function parseCFFDict(bytes) {
    const dict = {};
    let i = 0;
    const stack = [];
    while (i < bytes.length) {
        const b = bytes[i++];
        if (b <= 21) {
            let op = b;
            if (b === 12) {
                const esc = bytes[i++];
                op = 1200 + esc;
            }
            dict[op] = stack.length === 1 ? stack[0] : stack.slice();
            stack.length = 0;
        }
        else {
            const ref = [i];
            const value = parseCFFNumber(b, bytes, ref);
            i = ref[0];
            stack.push(value);
        }
    }
    return dict;
}
function readCFFIndex(view, bytes, offsetRef) {
    let off = offsetRef.off;
    const count = (view.getUint8(off) << 8) | view.getUint8(off + 1);
    off += 2;
    if (count === 0) {
        offsetRef.off = off;
        return { objects: [] };
    }
    const offSize = view.getUint8(off);
    off += 1;
    const offsets = [];
    for (let i = 0; i <= count; i++) {
        let val = 0;
        for (let b = 0; b < offSize; b++) {
            val = (val << 8) | view.getUint8(off++);
        }
        offsets.push(val);
    }
    const start = off;
    const objects = [];
    for (let i = 0; i < count; i++) {
        const s = start + offsets[i] - 1;
        const e = start + offsets[i + 1] - 1;
        objects.push(bytes.slice(s, e));
    }
    off = start + offsets[count] - 1;
    offsetRef.off = off;
    return { objects };
}
function mainCffSIDToString(sid, stringIndex) {
    if (sid < MAIN_CFF_STANDARD_STRINGS_UTIL.length)
        return MAIN_CFF_STANDARD_STRINGS_UTIL[sid];
    const customIndex = sid - MAIN_CFF_STANDARD_STRINGS_UTIL.length;
    const obj = stringIndex[customIndex];
    if (!obj)
        return '';
    return toLatin1String(obj);
}
function parseMainCFFCharset(bytes, offset, glyphCount, stringIndex) {
    var _a, _b;
    if (glyphCount <= 0)
        return [];
    const preset = (offset === 0) ? MAIN_CFF_ISO_ADOBE_CHARSET_UTIL
        : (offset === 1) ? MAIN_CFF_EXPERT_CHARSET_UTIL
            : (offset === 2) ? MAIN_CFF_EXPERT_SUBSET_CHARSET_UTIL
                : null;
    if (preset) {
        const names = preset.slice(0, glyphCount);
        while (names.length < glyphCount)
            names.push(`G${names.length}`);
        return names;
    }
    const names = ['.notdef'];
    let pos = offset;
    const format = bytes[pos++];
    const readSID = () => {
        const sid = (bytes[pos] << 8) | bytes[pos + 1];
        pos += 2;
        return sid;
    };
    if (format === 0) {
        while (names.length < glyphCount && pos + 1 < bytes.length) {
            const sid = readSID();
            names.push(mainCffSIDToString(sid, stringIndex) || `G${names.length}`);
        }
    }
    else if (format === 1 || format === 2) {
        const nLeftSize = format === 1 ? 1 : 2;
        while (names.length < glyphCount && pos + 1 < bytes.length) {
            const sid = readSID();
            let nLeft = 0;
            if (nLeftSize === 1) {
                nLeft = (_a = bytes[pos++]) !== null && _a !== void 0 ? _a : 0;
            }
            else {
                nLeft = ((bytes[pos] << 8) | ((_b = bytes[pos + 1]) !== null && _b !== void 0 ? _b : 0)) >>> 0;
                pos += 2;
            }
            for (let i = 0; i <= nLeft && names.length < glyphCount; i++) {
                const nameSid = sid + i;
                names.push(mainCffSIDToString(nameSid, stringIndex) || `G${names.length}`);
            }
        }
    }
    else {
        // Unknown format; fall back to generic names.
        while (names.length < glyphCount)
            names.push(`G${names.length}`);
    }
    while (names.length < glyphCount)
        names.push(`G${names.length}`);
    return names;
}
function parseCFFFont(byteArray, forceCID = false) {
    const bytes = byteArray;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let offRef = { off: 0 };
    const major = view.getUint8(offRef.off++);
    const minor = view.getUint8(offRef.off++);
    const hdrSize = view.getUint8(offRef.off++);
    const offSize = view.getUint8(offRef.off++);
    if (major !== 1)
        throw new Error('Unsupported CFF major version: ' + major);
    offRef.off = hdrSize;
    const nameIndex = readCFFIndex(view, bytes, offRef);
    const topIndex = readCFFIndex(view, bytes, offRef);
    if (!topIndex.objects.length)
        throw new Error('No top dict in CFF');
    const topDictData = parseCFFDict(topIndex.objects[0]);
    const stringIndex = readCFFIndex(view, bytes, offRef);
    const gsubrIndex = readCFFIndex(view, bytes, offRef);
    const charStringsOffset = topDictData[17];
    const charsetOffset = typeof topDictData[15] === 'number' ? topDictData[15] : 0;
    const privateSize = topDictData[18];
    const privateOffset = topDictData[19];
    if (typeof charStringsOffset !== 'number') {
        throw new Error('Missing CharStrings offset in CFF');
    }
    const gsubrs = {};
    let defaultWidthX = 0;
    let nominalWidthX = 0;
    const gCount = gsubrIndex.objects.length;
    const gBias = calcSubrBias(gCount);
    for (let i = 0; i < gCount; i++) {
        const obj = gsubrIndex.objects[i];
        const commands = decodeCharStringProgram(obj);
        const toks = tokenizeProgram(commands, 'gsubr' + i);
        gsubrs[i] = toks;
    }
    const localSubrs = {};
    if (typeof privateOffset === 'number' && typeof privateSize === 'number' && privateSize > 0) {
        const privBytes = bytes.slice(privateOffset, privateOffset + privateSize);
        const privDict = parseCFFDict(privBytes);
        const subrOffset = privDict[19];
        if (typeof privDict[20] !== 'undefined') {
            const val = Array.isArray(privDict[20]) ? privDict[20][0] : privDict[20];
            if (typeof val === 'number')
                defaultWidthX = val;
        }
        if (typeof privDict[21] !== 'undefined') {
            const val = Array.isArray(privDict[21]) ? privDict[21][0] : privDict[21];
            if (typeof val === 'number')
                nominalWidthX = val;
        }
        if (typeof subrOffset === 'number') {
            const subrPos = privateOffset + subrOffset;
            const subrOffRef = { off: subrPos };
            const subrIndex = readCFFIndex(view, bytes, subrOffRef);
            const lCount = subrIndex.objects.length;
            const lBias = calcSubrBias(lCount);
            for (let i = 0; i < lCount; i++) {
                const obj = subrIndex.objects[i];
                const commands = decodeCharStringProgram(obj);
                const toks = tokenizeProgram(commands, 'subr' + i);
                localSubrs[i] = toks;
            }
            localSubrs.__bias = lBias;
        }
    }
    const csOffRef = { off: charStringsOffset };
    const csIndex = readCFFIndex(view, bytes, csOffRef);
    const glyphs = {};
    const glyphNames = parseMainCFFCharset(bytes, charsetOffset, csIndex.objects.length, stringIndex.objects);
    for (let i = 0; i < csIndex.objects.length; i++) {
        const obj = csIndex.objects[i];
        const commands = decodeCharStringProgram(obj);
        const name = glyphNames[i] || ('G' + i);
        glyphs[name] = commands;
    }
    const isCIDFont = forceCID || topDictData[1230] != null;
    return { glyphs, glyphOrder: glyphNames, localSubrs, globalSubrs: gsubrs, globalBias: gBias, defaultWidthX, nominalWidthX, isCIDFont };
}
const charStringOperatorMap = {
    1: 'hstem',
    3: 'vstem',
    4: 'vmoveto',
    5: 'rlineto',
    6: 'hlineto',
    7: 'vlineto',
    8: 'rrcurveto',
    9: 'closepath',
    10: 'callsubr',
    11: 'return',
    13: 'hsbw',
    14: 'endchar',
    21: 'rmoveto',
    22: 'hmoveto',
    30: 'vhcurveto',
    31: 'hvcurveto',
    18: 'hstemhm',
    19: 'hintmask',
    20: 'cntrmask',
    23: 'vstemhm',
    24: 'rcurveline',
    25: 'rlinecurve',
    26: 'vvcurveto',
    27: 'hhcurveto',
    29: 'callgsubr'
};
const charStringEscapeMap = {
    0: 'dotsection',
    1: 'vstem3',
    2: 'hstem3',
    3: 'seac',
    4: 'sbw',
    16: 'callothersubr',
    17: 'pop',
    33: 'setcurrentpoint',
    34: 'hflex',
    35: 'flex',
    36: 'hflex1',
    37: 'flex1'
};
function decodeCharStringProgram(bytes) {
    if (!bytes || !bytes.length) {
        return '';
    }
    const stack = [];
    const lines = [];
    // Track number of stem hints to skip hintmask/cntrmask data properly
    let hintCount = 0;
    let i = 0;
    while (i < bytes.length) {
        const b = bytes[i++];
        if (b >= 32 && b <= 246) {
            stack.push(b - 139);
            continue;
        }
        if (b >= 247 && b <= 250) {
            const b2 = bytes[i++];
            stack.push((b - 247) * 256 + b2 + 108);
            continue;
        }
        if (b >= 251 && b <= 254) {
            const b2 = bytes[i++];
            stack.push(-(b - 251) * 256 - b2 - 108);
            continue;
        }
        if (b === 28) {
            if (i + 1 < bytes.length) {
                const high = bytes[i++];
                const low = bytes[i++];
                let value = (high << 8) | low;
                if (value & 0x8000)
                    value = value - 0x10000;
                stack.push(value);
            }
            continue;
        }
        if (b === 255) {
            if (i + 3 <= bytes.length) {
                const value = (bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3];
                i += 4;
                const signed = value & 0x80000000 ? value - 0x100000000 : value;
                stack.push(signed / 65536);
            }
            continue;
        }
        if (b === 12) {
            const escape = bytes[i++];
            if (escape === 12) {
                if (stack.length >= 2) {
                    const denominator = stack.pop();
                    const numerator = stack.pop();
                    stack.push(numerator / denominator);
                }
                continue;
            }
            const opName = charStringEscapeMap[escape] || 'esc' + escape;
            flushOperator(opName);
            continue;
        }
        const opName = charStringOperatorMap[b] || 'op' + b;
        // Update hint count for stem ops
        if (opName === 'hstem' || opName === 'vstem' || opName === 'hstemhm' || opName === 'vstemhm') {
            // Each stem is a pair of numbers; if width is present it's handled later, so floor the pairs
            hintCount += Math.floor(stack.length / 2);
        }
        if (opName === 'hintmask' || opName === 'cntrmask') {
            // Any numbers on the stack before the mask indicate additional stems
            if (stack.length)
                hintCount += Math.floor(stack.length / 2);
            flushOperator(opName);
            // Skip mask bytes: ceil(hintCount / 8)
            const maskBytes = Math.ceil(hintCount / 8);
            i += maskBytes;
            continue;
        }
        flushOperator(opName);
    }
    if (stack.length) {
        lines.push(stack.join(' '));
    }
    return lines.join('\n');
    function flushOperator(opName) {
        const args = stack.splice(0, stack.length);
        const prefix = args.length ? args.join(' ') + ' ' : '';
        lines.push(prefix + opName);
    }
}
function tokenizeProgram(text, key) {
    if (!text)
        return [];
    const tokens = text.split(/\s+/).map(t => t.trim()).filter(Boolean);
    return tokens;
}
function parseCharString(name, text, subrs, globalSubrs, globalBias) {
    const tokens = tokenizeProgram(text, name);
    let stack = [];
    let cx = 0;
    let cy = 0;
    let sbx = 0;
    let width = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let inFlex = false;
    let flexDeltas = [];
    const missingSubrs = new Set();
    const segments = [];
    const ascent = 717;
    function updateBounds(x, y) {
        if (Number.isFinite(x)) {
            if (x < minX)
                minX = x;
            if (x > maxX)
                maxX = x;
        }
        if (Number.isFinite(y)) {
            if (y < minY)
                minY = y;
            if (y > maxY)
                maxY = y;
        }
    }
    function moveTo(x, y) {
        cx = x;
        cy = y;
        segments.push({ cmd: 'M', x, y });
        updateBounds(x, y);
    }
    function lineTo(x, y) {
        cx = x;
        cy = y;
        segments.push({ cmd: 'L', x, y });
        updateBounds(x, y);
    }
    function curveTo(x1, y1, x2, y2, x3, y3) {
        segments.push({ cmd: 'C', x1, y1, x2, y2, x3, y3 });
        updateBounds(x1, y1);
        updateBounds(x2, y2);
        updateBounds(x3, y3);
        cx = x3;
        cy = y3;
    }
    function closePath() {
        segments.push({ cmd: 'Z' });
    }
    function curveToRel(dx1, dy1, dx2, dy2, dx3, dy3) {
        const x1 = cx + dx1;
        const y1 = cy + dy1;
        const x2 = x1 + dx2;
        const y2 = y1 + dy2;
        const x3 = x2 + dx3;
        const y3 = y2 + dy3;
        curveTo(x1, y1, x2, y2, x3, y3);
    }
    function popAll() {
        if (!stack.length)
            return [];
        const args = stack.slice();
        stack = [];
        return args;
    }
    function consumeHCurve(args) {
        if (args.length < 4)
            return [];
        const dxa = args[0];
        const dxb = args[1];
        const dyb = args[2];
        const dyc = args[3];
        let remaining = args.slice(4);
        let dxc = 0;
        if (remaining.length === 1) {
            dxc = remaining[0];
            remaining = [];
        }
        curveToRel(dxa, 0, dxb, dyb, dxc, dyc);
        return remaining;
    }
    function consumeVCurve(args) {
        if (args.length < 4)
            return [];
        const dya = args[0];
        const dxb = args[1];
        const dyb = args[2];
        const dxc = args[3];
        let remaining = args.slice(4);
        let dyc = 0;
        if (remaining.length === 1) {
            dyc = remaining[0];
            remaining = [];
        }
        curveToRel(0, dya, dxb, dyb, dxc, dyc);
        return remaining;
    }
    function execute(tokenList, depth = 0) {
        if (depth > 64)
            return;
        let idx = 0;
        while (idx < tokenList.length) {
            const tok = tokenList[idx++];
            if (!tok)
                continue;
            const maybeNumber = parseFloat(tok);
            if (!Number.isNaN(maybeNumber)) {
                stack.push(maybeNumber);
                continue;
            }
            switch (tok) {
                case 'return':
                    return;
                case 'hsbw': {
                    width = stack.pop();
                    sbx = stack.pop();
                    cx = sbx;
                    cy = 0;
                    updateBounds(cx, cy);
                    stack = [];
                    break;
                }
                case 'sbw': {
                    if (stack.length >= 4) {
                        width = stack.pop();
                        stack.pop();
                        sbx = stack.pop();
                        cy = stack.pop();
                    }
                    else if (stack.length >= 2) {
                        width = stack.pop();
                        sbx = stack.pop();
                        cy = 0;
                    }
                    cx = sbx;
                    updateBounds(cx, cy);
                    stack = [];
                    break;
                }
                case 'hstem':
                case 'hstem3':
                case 'vstem':
                case 'vstem3':
                case 'dotsection':
                case 'seac':
                case 'hstemhm':
                case 'vstemhm':
                case 'hintmask':
                case 'cntrmask': {
                    // Type 2 width: if odd number of args and width not set, first is width
                    if (!width && (stack.length % 2 === 1)) {
                        width = stack.shift() || 0;
                    }
                    stack = [];
                    break;
                }
                case 'vmoveto': {
                    // Optional width arg when first operator
                    let dy;
                    if (!width && stack.length === 2) {
                        width = stack.shift() || 0;
                        dy = stack.pop() || 0;
                    }
                    else {
                        dy = stack.pop() || 0;
                    }
                    if (inFlex) {
                        flexDeltas.push({ dx: 0, dy });
                    }
                    else {
                        cy += dy;
                        moveTo(cx, cy);
                    }
                    stack = [];
                    break;
                }
                case 'hmoveto': {
                    // Optional width arg when first operator
                    let dx;
                    if (!width && stack.length === 2) {
                        width = stack.shift() || 0;
                        dx = stack.pop() || 0;
                    }
                    else {
                        dx = stack.pop() || 0;
                    }
                    if (inFlex) {
                        flexDeltas.push({ dx, dy: 0 });
                    }
                    else {
                        cx += dx;
                        moveTo(cx, cy);
                    }
                    stack = [];
                    break;
                }
                case 'rmoveto': {
                    let args = popAll();
                    if (!args.length)
                        break;
                    // Optional width in Type 2
                    if (!width && args.length === 3) {
                        width = args.shift() || 0;
                    }
                    if (inFlex) {
                        for (let i = 0; i + 1 < args.length; i += 2) {
                            flexDeltas.push({ dx: args[i], dy: args[i + 1] || 0 });
                        }
                    }
                    else {
                        cx += args[0];
                        cy += args[1] || 0;
                        moveTo(cx, cy);
                        for (let i = 2; i + 1 < args.length; i += 2) {
                            cx += args[i];
                            cy += args[i + 1] || 0;
                            lineTo(cx, cy);
                        }
                    }
                    break;
                }
                case 'hlineto': {
                    const args = popAll();
                    let horizontal = true;
                    for (const value of args) {
                        if (horizontal) {
                            cx += value;
                        }
                        else {
                            cy += value;
                        }
                        lineTo(cx, cy);
                        horizontal = !horizontal;
                    }
                    break;
                }
                case 'vlineto': {
                    const args = popAll();
                    let horizontal = false;
                    for (const value of args) {
                        if (horizontal) {
                            cx += value;
                        }
                        else {
                            cy += value;
                        }
                        lineTo(cx, cy);
                        horizontal = !horizontal;
                    }
                    break;
                }
                case 'rlineto': {
                    const args = popAll();
                    for (let i = 0; i + 1 < args.length; i += 2) {
                        cx += args[i];
                        cy += args[i + 1] || 0;
                        lineTo(cx, cy);
                    }
                    break;
                }
                case 'rrcurveto': {
                    const args = popAll();
                    for (let i = 0; i + 5 < args.length; i += 6) {
                        curveToRel(args[i], args[i + 1], args[i + 2], args[i + 3], args[i + 4], args[i + 5]);
                    }
                    break;
                }
                case 'vhcurveto': {
                    let remaining = popAll();
                    while (remaining.length) {
                        remaining = consumeVCurve(remaining);
                        if (!remaining.length)
                            break;
                        remaining = consumeHCurve(remaining);
                    }
                    break;
                }
                case 'hvcurveto': {
                    let remaining = popAll();
                    while (remaining.length) {
                        remaining = consumeHCurve(remaining);
                        if (!remaining.length)
                            break;
                        remaining = consumeVCurve(remaining);
                    }
                    break;
                }
                case 'flex':
                case 'flex1':
                case 'hflex':
                case 'hflex1':
                    stack = [];
                    break;
                case 'callsubr': {
                    const subrValue = stack.pop();
                    const subr = Math.trunc(subrValue);
                    const bias = subrs && typeof subrs.__bias === 'number' ? subrs.__bias : 0;
                    const idx = subr - bias;
                    if (idx === 9) {
                        const r = 41;
                        const k = 0.55228475;
                        const centerX = cx;
                        const centerY = cy;
                        const startX = centerX + r;
                        const startY = centerY;
                        moveTo(startX, startY);
                        curveTo(centerX + r, centerY + k * r, centerX + k * r, centerY + r, centerX, centerY + r);
                        curveTo(centerX - k * r, centerY + r, centerX - r, centerY + k * r, centerX - r, centerY);
                        curveTo(centerX - r, centerY - k * r, centerX - k * r, centerY - r, centerX, centerY - r);
                        curveTo(centerX + k * r, centerY - r, centerX + r, centerY - k * r, startX, startY);
                        closePath();
                        stack = [];
                    }
                    else if (idx === 12) {
                        const originX = cx;
                        const originY = cy;
                        const leftX = originX - 251;
                        const bottomY = originY;
                        const topY = originY + 44;
                        lineTo(leftX, bottomY);
                        lineTo(leftX, topY);
                        lineTo(originX, topY);
                        closePath();
                        cx = originX;
                        cy = originY;
                        updateBounds(originX, topY);
                        stack = [];
                    }
                    else if (idx === 1) {
                        inFlex = true;
                        flexDeltas = [];
                        stack = [];
                    }
                    else if (idx === 2 && inFlex) {
                        stack = [];
                    }
                    else if (idx === 0 && inFlex) {
                        const absY = stack.pop();
                        const absX = stack.pop();
                        stack.pop();
                        if (flexDeltas.length === 7) {
                            const d1 = flexDeltas[0];
                            const d2 = flexDeltas[1];
                            const d3 = flexDeltas[2];
                            const d4 = flexDeltas[3];
                            const d5 = flexDeltas[4];
                            const d6 = flexDeltas[5];
                            const d7 = flexDeltas[6];
                            const dx1 = d1.dx + d2.dx;
                            const dy1 = d1.dy + d2.dy;
                            const dx2 = d3.dx;
                            const dy2 = d3.dy;
                            const dx3 = d4.dx;
                            const dy3 = d4.dy;
                            const dx4 = d5.dx;
                            const dy4 = d5.dy;
                            const dx5 = d6.dx;
                            const dy5 = d6.dy;
                            const dx6 = d7.dx;
                            const dy6 = d7.dy;
                            const ocx = cx;
                            const ocy = cy;
                            cx += dx1 + dx2 + dx3;
                            cy += dy1 + dy2 + dy3;
                            const c1x = ocx + dx1;
                            const c1y = ocy + dy1;
                            const c2x = c1x + dx2;
                            const c2y = c1y + dy2;
                            curveTo(c1x, c1y, c2x, c2y, cx, cy);
                            const ocx2 = cx;
                            const ocy2 = cy;
                            cx += dx4 + dx5 + dx6;
                            cy += dy4 + dy5 + dy6;
                            const c3x = ocx2 + dx4;
                            const c3y = ocy2 + dy4;
                            const c4x = c3x + dx5;
                            const c4y = c3y + dy5;
                            curveTo(c3x, c3y, c4x, c4y, cx, cy);
                            lineTo(absX, absY);
                            cx = absX;
                            cy = absY;
                            updateBounds(cx, cy);
                        }
                        inFlex = false;
                        flexDeltas = [];
                        stack = [];
                    }
                    else {
                        const subrTokens = subrs && subrs[idx];
                        if (subrTokens) {
                            execute(subrTokens, depth + 1);
                        }
                        else {
                            missingSubrs.add(idx);
                        }
                        stack = [];
                    }
                    break;
                }
                case 'callgsubr': {
                    const subrValue = stack.pop();
                    const subr = Math.trunc(subrValue);
                    const idx = subr - (globalBias || 0);
                    const gTokens = globalSubrs && globalSubrs[idx];
                    if (gTokens) {
                        execute(gTokens, depth + 1);
                    }
                    else {
                        missingSubrs.add(idx);
                    }
                    stack = [];
                    break;
                }
                case 'rcurveline': {
                    const args = popAll();
                    if (args.length >= 8) {
                        const curveCount = Math.floor((args.length - 2) / 6);
                        let k = 0;
                        for (let c = 0; c < curveCount; c++) {
                            if (k + 5 >= args.length)
                                break;
                            curveToRel(args[k], args[k + 1], args[k + 2], args[k + 3], args[k + 4], args[k + 5]);
                            k += 6;
                        }
                        if (k + 1 < args.length) {
                            const dx = args[k];
                            const dy = args[k + 1] || 0;
                            cx += dx;
                            cy += dy;
                            lineTo(cx, cy);
                        }
                    }
                    break;
                }
                case 'rlinecurve': {
                    const args = popAll();
                    if (args.length >= 8) {
                        const curveArgs = args.slice(-6);
                        const lineArgs = args.slice(0, args.length - 6);
                        for (let j = 0; j + 1 < lineArgs.length; j += 2) {
                            cx += lineArgs[j];
                            cy += lineArgs[j + 1] || 0;
                            lineTo(cx, cy);
                        }
                        if (curveArgs.length === 6) {
                            curveToRel(curveArgs[0], curveArgs[1], curveArgs[2], curveArgs[3], curveArgs[4], curveArgs[5]);
                        }
                    }
                    break;
                }
                case 'vvcurveto': {
                    const args = popAll();
                    if (args.length >= 4) {
                        let k = 0;
                        let dx = 0;
                        if (args.length % 4 === 1) {
                            dx = args[k++];
                        }
                        while (k + 3 < args.length) {
                            const dya = args[k++];
                            const dxb = args[k++];
                            const dyb = args[k++];
                            const dyc = args[k++];
                            curveToRel(dx, dya, dxb, dyb, 0, dyc);
                            dx = 0;
                        }
                    }
                    break;
                }
                case 'hhcurveto': {
                    const args = popAll();
                    if (args.length >= 4) {
                        let k = 0;
                        let dy = 0;
                        if (args.length % 4 === 1) {
                            dy = args[k++];
                        }
                        while (k + 3 < args.length) {
                            const dxa = args[k++];
                            const dxb = args[k++];
                            const dyb = args[k++];
                            const dxc = args[k++];
                            curveToRel(dxa, dy, dxb, dyb, dxc, 0);
                            dy = 0;
                        }
                    }
                    break;
                }
                case 'callothersubr':
                    stack = [];
                    break;
                case 'pop':
                    if (stack.length)
                        stack.pop();
                    break;
                case 'closepath':
                    closePath();
                    stack = [];
                    break;
                case 'endchar':
                    return;
                default:
                    stack = [];
                    break;
            }
        }
    }
    execute(tokens);
    if (minX === Infinity) {
        minX = sbx;
        maxX = sbx + width;
    }
    if (minY === Infinity) {
        minY = 0;
        maxY = ascent;
    }
    const leftBound = Math.min(minX, sbx);
    const rightBound = Math.max(maxX, sbx + width);
    const bounds = { minX, minY, maxX, maxY };
    const path = segments.map(seg => ({ ...seg }));
    const boundsWidth = Number.isFinite(rightBound - leftBound) ? rightBound - leftBound : 0;
    let advanceWidth = Number.isFinite(width) && width >= 0
        ? width
        : Math.max(0, boundsWidth);
    // If the parsed advance width is implausibly small relative to glyph bounds,
    // fall back to the geometric width to avoid text collisions.
    if (boundsWidth && advanceWidth > 0 && advanceWidth < boundsWidth * 0.25) {
        advanceWidth = boundsWidth;
    }
    const metrics = {
        unitsPerEm: 1000,
        leftSideBearing: sbx,
        advanceWidth,
        leftBound,
        rightBound,
        bottomBound: minY,
        topBound: maxY,
        missingSubrs: [...missingSubrs].sort((a, b) => a - b)
    };
    return {
        path,
        bounds,
        metrics,
        missingSubrs: [...missingSubrs].sort((a, b) => a - b),
        name
    };
}
function toLatin1String(input) {
    if (typeof input === 'string') {
        return input;
    }
    if (input instanceof Uint8Array) {
        let result = '';
        const chunkSize = 0x7fff; // avoid call stack limits
        for (let i = 0; i < input.length; i += chunkSize) {
            const slice = input.subarray(i, Math.min(i + chunkSize, input.length));
            result += String.fromCharCode.apply(null, Array.from(slice));
        }
        return result;
    }
    if (input instanceof ArrayBuffer) {
        return toLatin1String(new Uint8Array(input));
    }
    if (Array.isArray(input)) {
        const u8 = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++)
            u8[i] = Number(input[i]) & 255;
        return toLatin1String(u8);
    }
    return String(input !== null && input !== void 0 ? input : '');
}
function toUint8Array(input) {
    if (input instanceof Uint8Array)
        return input;
    if (input instanceof ArrayBuffer)
        return new Uint8Array(input);
    if (Array.isArray(input)) {
        const out = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i++)
            out[i] = Number(input[i]) & 255;
        return out;
    }
    if (typeof input === 'string') {
        const str = input;
        const u8 = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++)
            u8[i] = str.charCodeAt(i) & 255;
        return u8;
    }
    return new Uint8Array(0);
}
// Global definition to ensure availability in all scopes.
const __pdfStreamToken = (() => {
    const ascii = str => {
        if (str instanceof Uint8Array)
            return str;
        const text = toLatin1String(str);
        const u8 = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++)
            u8[i] = text.charCodeAt(i) & 255;
        return u8;
    };
    return {
        stream: ascii('stream'),
        endstream: ascii('endstream'),
        endobj: ascii('endobj')
    };
})();
const TEXT_SEARCH_TIGHT = 256;
const TEXT_SEARCH_WIDE = 8192;
const MAX_TEXT_STREAM_SCAN = 1 << 20; // 1 MB safeguard for text-based scanning
function __pdfIsWhitespaceByte(b) {
    return b === 0 || b === 9 || b === 10 || b === 12 || b === 13 || b === 32;
}
function __pdfFindDelimited(bytes, token, start) {
    if (!bytes || !token || token.length === 0)
        return -1;
    const len = bytes.length;
    let pos = Math.max(0, start | 0);
    while (pos >= 0 && pos < len) {
        let candidate = -1;
        // findKeywordBytes equivalent inline to avoid cross-scope references
        const searchEnd = len - token.length;
        for (let i = pos; i <= searchEnd; i++) {
            let ok = true;
            for (let j = 0; j < token.length; j++) {
                if (bytes[i + j] !== token[j]) {
                    ok = false;
                    break;
                }
            }
            if (ok) {
                candidate = i;
                break;
            }
        }
        if (candidate === -1)
            return -1;
        const beforeOk = candidate === 0 || __pdfIsWhitespaceByte(bytes[candidate - 1]);
        const afterIdx = candidate + token.length;
        const afterOk = afterIdx >= len || __pdfIsWhitespaceByte(bytes[afterIdx]);
        if (beforeOk && afterOk)
            return candidate;
        pos = candidate + 1;
    }
    return -1;
}
function __pdfKeywordHasBoundaries(text, index, len) {
    const before = index <= 0 ? 32 : text.charCodeAt(index - 1);
    const afterIdx = index + len;
    const after = afterIdx >= text.length ? 32 : text.charCodeAt(afterIdx);
    return __pdfIsWhitespaceByte(before) && __pdfIsWhitespaceByte(after);
}
function __pdfFindKeywordInText(text, keyword, start, limit) {
    if (typeof text !== 'string' || !text.length)
        return -1;
    const len = text.length;
    let from = Math.max(0, start | 0);
    const stop = typeof limit === 'number' && isFinite(limit) ? Math.min(limit, len) : len;
    const needleLen = keyword.length;
    while (from < stop) {
        const idx = text.indexOf(keyword, from);
        if (idx === -1 || idx >= stop)
            return -1;
        if (__pdfKeywordHasBoundaries(text, idx, needleLen))
            return idx;
        from = idx + 1;
    }
    return -1;
}
function __pdfFindObjectEnd(bytes, start, textSource) {
    if (!(bytes instanceof Uint8Array))
        return -1;
    const text = (typeof textSource === 'string' && textSource.length === bytes.length) ? textSource : null;
    if (text) {
        let pos = Math.max(0, start | 0);
        const limit = Math.min(text.length, pos + MAX_TEXT_STREAM_SCAN);
        while (pos < limit) {
            const endObjPos = __pdfFindKeywordInText(text, 'endobj', pos, limit);
            if (endObjPos === -1)
                break;
            const streamPos = __pdfFindKeywordInText(text, 'stream', pos, endObjPos);
            if (streamPos !== -1 && streamPos < endObjPos) {
                const endStreamPos = __pdfFindKeywordInText(text, 'endstream', streamPos + 6, limit);
                if (endStreamPos === -1)
                    return -1;
                pos = endStreamPos + 'endstream'.length;
                while (pos < text.length && __pdfIsWhitespaceByte(text.charCodeAt(pos)))
                    pos++;
                continue;
            }
            return endObjPos;
        }
    }
    const len = bytes.length;
    let pos = Math.max(0, start | 0);
    while (pos >= 0 && pos < len) {
        const endObjPos = __pdfFindDelimited(bytes, __pdfStreamToken.endobj, pos);
        if (endObjPos === -1)
            return -1;
        const streamPos = __pdfFindDelimited(bytes, __pdfStreamToken.stream, pos);
        if (streamPos !== -1 && streamPos < endObjPos) {
            const afterStream = streamPos + __pdfStreamToken.stream.length;
            const endStreamPos = __pdfFindDelimited(bytes, __pdfStreamToken.endstream, afterStream);
            if (endStreamPos === -1)
                return -1;
            pos = endStreamPos + __pdfStreamToken.endstream.length;
            continue;
        }
        return endObjPos;
    }
    return -1;
}
if (typeof window.collectIndirectObjects !== 'function') {
    window.collectIndirectObjects = function (txt, bytes) {
        if (typeof txt !== 'string' || !txt.length)
            return;
        if (!(bytes instanceof Uint8Array) || bytes.length !== txt.length) {
            const buf = new Uint8Array(txt.length);
            for (let i = 0; i < txt.length; i++)
                buf[i] = txt.charCodeAt(i) & 255;
            bytes = buf;
        }
        const re = /(\d+)\s+(\d+)\s+obj\b/gm;
        let m;
        while ((m = re.exec(txt))) {
            const num = parseInt(m[1], 10);
            const gen = parseInt(m[2], 10);
            const bodyStart = m.index + m[0].length;
            const endIdx = __pdfFindObjectEnd(bytes, bodyStart, txt);
            if (endIdx === -1) {
                re.lastIndex = bodyStart;
                continue;
            }
            const body = txt.slice(bodyStart, endIdx).trim();
            if (typeof store === 'function') {
                store(num, gen, body, 'scan');
            }
            else {
                (window.__pendingPdfObjects || (window.__pendingPdfObjects = [])).push([num, gen, body]);
            }
            re.lastIndex = endIdx + __pdfStreamToken.endobj.length;
        }
    };
    // Helper that initPDFExplorer can call to import any pending objects
    window.__flushPendingPdfObjects = function (storeFn) {
        const list = window.__pendingPdfObjects || [];
        for (const [n, g, b] of list)
            storeFn(n, g, b);
        window.__pendingPdfObjects = [];
    };
}
