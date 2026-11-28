/**
 * pattern.js - Tiling Pattern Support
 * Handles Type 1 (Tiling) patterns for fills and strokes
 */

window.__pdfPatternCache = window.__pdfPatternCache || new Map();

function extractPatternStreamBytes(raw) {
    if (!raw || typeof raw !== 'string') {
        return null;
    }
    const start = raw.indexOf('stream');
    if (start === -1) {
        return null;
    }
    let dataStart = start + 6;
    while (dataStart < raw.length && /\s/.test(raw[dataStart])) {
        dataStart++;
    }
    const end = raw.indexOf('endstream', dataStart);
    if (end === -1) {
        return null;
    }
    let dataEnd = end;
    while (dataEnd > dataStart && /\s/.test(raw[dataEnd - 1])) {
        dataEnd--;
    }
    const slice = raw.slice(dataStart, dataEnd);
    const bytes = new Uint8Array(slice.length);
    for (let i = 0; i < slice.length; i++) {
        bytes[i] = slice.charCodeAt(i) & 0xff;
    }
    return bytes;
}

function extractPatternNamedDict(raw, key) {
    if (!raw || typeof raw !== 'string') {
        return '';
    }
    const idx = raw.indexOf(`/${key}`);
    if (idx < 0) {
        return '';
    }
    const start = raw.indexOf('<<', idx);
    if (start < 0) {
        return '';
    }
    let depth = 0;
    for (let i = start; i < raw.length - 1; i++) {
        if (raw[i] === '<' && raw[i + 1] === '<') {
            depth++;
            i++;
        } else if (raw[i] === '>' && raw[i + 1] === '>') {
            depth--;
            if (depth === 0) {
                return raw.slice(start, i + 2);
            }
            i++;
        }
    }
    return '';
}

/**
 * CalGray to RGB conversion with gamma and white/black point
 */
function calGrayToRgb(gray, whitePoint, blackPoint, gamma) {
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    const toSrgb = (c) => c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

    // CalGray is defined in terms of calibrated XYZ. Convert to linear XYZ first,
    // then to display-referred sRGB.
    const A = Math.pow(clamp01(gray), Math.max(0.01, gamma || 1.0));
    const wp = (Array.isArray(whitePoint) && whitePoint.length >= 3) ? whitePoint : [0.9505, 1.0, 1.089];
    const X = wp[0] * A;
    const Y = wp[1] * A;
    const Z = wp[2] * A;

    // XYZ -> linear RGB (sRGB, D65)
    let r =  3.2406 * X - 1.5372 * Y - 0.4986 * Z;
    let g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
    let b =  0.0557 * X - 0.2040 * Y + 1.0570 * Z;
    r = clamp01(r);
    g = clamp01(g);
    b = clamp01(b);

    return [toSrgb(r), toSrgb(g), toSrgb(b)];
}

/**
 * CalRGB to RGB conversion with gamma, white/black point, and matrix
 */
function calRgbToRgb(A, B, C, whitePoint, blackPoint, gamma, matrix) {
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    const toSrgb = (c) => c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1/2.4) - 0.055;

    const AG = Math.pow(Math.max(0, Math.min(1, A)), gamma[0]);
    const BG = Math.pow(Math.max(0, Math.min(1, B)), gamma[1]);
    const CG = Math.pow(Math.max(0, Math.min(1, C)), gamma[2]);

    const X = matrix[0] * AG + matrix[3] * BG + matrix[6] * CG;
    const Y = matrix[1] * AG + matrix[4] * BG + matrix[7] * CG;
    const Z = matrix[2] * AG + matrix[5] * BG + matrix[8] * CG;

    let r =  3.2406 * X - 1.5372 * Y - 0.4986 * Z;
    let g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
    let b =  0.0557 * X - 0.2040 * Y + 1.0570 * Z;

    r = clamp01(r);
    g = clamp01(g);
    b = clamp01(b);
    return [toSrgb(r), toSrgb(g), toSrgb(b)];
}

/**
 * Lab to RGB conversion
 */
function labToRgb(L, a, b, whitePoint, blackPoint, range) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const clamp01 = (v) => clamp(v, 0, 1);
    const toSrgb = (c) => c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1/2.4) - 0.055;
    const wp = (Array.isArray(whitePoint) && whitePoint.length >= 3) ? whitePoint : [0.9505, 1.0, 1.089];
    const rg = (Array.isArray(range) && range.length >= 4) ? range : [-100, 100, -100, 100];

    // PDF Lab components are already in Lab domain:
    // L* in [0,100], a* and b* in /Range.
    const Lstar = clamp(L, 0, 100);
    const astar = clamp(a, rg[0], rg[1]);
    const bstar = clamp(b, rg[2], rg[3]);

    const fy = (Lstar + 16) / 116;
    const fx = fy + (astar / 500);
    const fz = fy - (bstar / 200);

    const delta = 6/29;
    const xyzF = (t) => t > delta ? Math.pow(t, 3) : 3 * delta * delta * (t - 4/29);

    const X = wp[0] * xyzF(fx);
    const Y = wp[1] * xyzF(fy);
    const Z = wp[2] * xyzF(fz);

    let r =  3.2406 * X - 1.5372 * Y - 0.4986 * Z;
    let g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
    let b2 =  0.0557 * X - 0.2040 * Y + 1.0570 * Z;

    r = clamp01(r);
    g = clamp01(g);
    b2 = clamp01(b2);
    return [toSrgb(r), toSrgb(g), toSrgb(b2)];
}

/**
 * Render PDF pattern content stream using the main rendering pipeline.
 * This replaces the naive tokenizer with full operator support including
 * text, images, inline images, nested patterns, clipping, etc.
 * @param {string} streamContent - PDF content stream
 * @param {CanvasRenderingContext2D} ctx - Canvas context to render into
 * @param {HTMLCanvasElement} canvas - The pattern canvas
 * @param {Object} fonts - Font objects for text rendering
 * @param {Object} resourceHelper - Resource helper for the pattern's resources
 * @param {Object} initialState - Optional initial graphics state
 * @returns {Promise<void>}
 */
async function renderPatternContentFull(streamContent, ctx, canvas, fonts, resourceHelper, initialState) {
    if (typeof window === 'undefined' || typeof window.tokenize !== 'function' || typeof window.processCommands !== 'function') {
        // Fallback: use legacy naive renderer
        renderPatternContentLegacy(streamContent, ctx);
        return;
    }
    try {
        const tokens = window.tokenize(streamContent);
        await window.processCommands(tokens, ctx, canvas, fonts || {}, resourceHelper, null, initialState || null, streamContent);
        if (!patternCanvasHasCoverage(ctx, canvas)) {
            renderPatternContentLegacy(streamContent, ctx);
        }
    } catch (err) {
        console.warn('[pattern.js] Full pipeline render failed, falling back to legacy:', err);
        renderPatternContentLegacy(streamContent, ctx);
    }
}

function patternCanvasHasCoverage(ctx, canvas) {
    if (!ctx || !canvas || !(canvas.width > 0) || !(canvas.height > 0)) {
        return false;
    }
    try {
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const data = image && image.data;
        if (!data) {
            return false;
        }
        for (let i = 3; i < data.length; i += 4) {
            if (data[i] !== 0) {
                return true;
            }
        }
    } catch (_) {
        return true;
    }
    return false;
}

/**
 * Legacy naive pattern renderer (fallback when main pipeline unavailable)
 */
function renderPatternContentLegacy(streamContent, ctx) {
    const tokens = streamContent.trim().split(/\s+/);
    const operatorTokens = new Set([
        'cs', 'CS', 'sc', 'SC', 'scn', 'SCN',
        'g', 'G', 'rg', 'RG', 'k', 'K',
        'm', 'l', 'c', 'h', 're',
        'S', 's', 'f', 'F', 'f*', 'B', 'B*', 'n',
        'w', 'J', 'j', 'M', 'q', 'Q', 'cm'
    ]);
    const operandStack = [];
    const stateStack = [];
    let fillColorSpace = 'DeviceRGB';
    let strokeColorSpace = 'DeviceRGB';
    let fillColor = 'rgb(0,0,0)';
    let strokeColor = 'rgb(0,0,0)';
    let lineWidth = 1;
    let lineCap = 'butt';
    let lineJoin = 'miter';
    let miterLimit = 10;
    const toRGB = (r, g, b) => {
        const R = Math.round(Math.max(0, Math.min(1, r)) * 255);
        const G = Math.round(Math.max(0, Math.min(1, g)) * 255);
        const B = Math.round(Math.max(0, Math.min(1, b)) * 255);
        return `rgb(${R},${G},${B})`;
    };
    const cmykToRGB = (c, m, y, k) => {
        const r = 1 - Math.min(1, c * (1 - k) + k);
        const g = 1 - Math.min(1, m * (1 - k) + k);
        const b = 1 - Math.min(1, y * (1 - k) + k);
        return toRGB(r, g, b);
    };
    const applyGraphicsState = () => {
        ctx.lineWidth = lineWidth;
        ctx.lineCap = lineCap;
        ctx.lineJoin = lineJoin;
        ctx.miterLimit = miterLimit;
        ctx.fillStyle = fillColor;
        ctx.strokeStyle = strokeColor;
    };
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token && token.startsWith('/')) {
            operandStack.push(token);
            continue;
        }
        if (isNaN(parseFloat(token)) && operatorTokens.has(token)) {
            const op = token;
            if (op === 'cs' && operandStack.length >= 1) {
                const name = String(operandStack.pop()).replace(/^\//, '');
                fillColorSpace = name || fillColorSpace;
            }
            else if (op === 'CS' && operandStack.length >= 1) {
                const name = String(operandStack.pop()).replace(/^\//, '');
                strokeColorSpace = name || strokeColorSpace;
            }
            else if (op === 'g' && operandStack.length >= 1) { const gray = parseFloat(operandStack.pop()); fillColor = toRGB(gray, gray, gray); applyGraphicsState(); }
            else if (op === 'G' && operandStack.length >= 1) { const gray = parseFloat(operandStack.pop()); strokeColor = toRGB(gray, gray, gray); applyGraphicsState(); }
            else if (op === 'rg' && operandStack.length >= 3) { const b = parseFloat(operandStack.pop()); const g = parseFloat(operandStack.pop()); const r = parseFloat(operandStack.pop()); fillColor = toRGB(r, g, b); applyGraphicsState(); }
            else if (op === 'RG' && operandStack.length >= 3) { const b = parseFloat(operandStack.pop()); const g = parseFloat(operandStack.pop()); const r = parseFloat(operandStack.pop()); strokeColor = toRGB(r, g, b); applyGraphicsState(); }
            else if (op === 'k' && operandStack.length >= 4) { const k = parseFloat(operandStack.pop()); const y = parseFloat(operandStack.pop()); const m = parseFloat(operandStack.pop()); const c = parseFloat(operandStack.pop()); fillColor = cmykToRGB(c, m, y, k); applyGraphicsState(); }
            else if (op === 'K' && operandStack.length >= 4) { const k = parseFloat(operandStack.pop()); const y = parseFloat(operandStack.pop()); const m = parseFloat(operandStack.pop()); const c = parseFloat(operandStack.pop()); strokeColor = cmykToRGB(c, m, y, k); applyGraphicsState(); }
            else if ((op === 'sc' || op === 'scn') && operandStack.length >= 1) {
                if (fillColorSpace === 'DeviceGray' && operandStack.length >= 1) {
                    const gray = parseFloat(operandStack.pop());
                    fillColor = toRGB(gray, gray, gray);
                    applyGraphicsState();
                } else if (fillColorSpace === 'DeviceCMYK' && operandStack.length >= 4) {
                    const k = parseFloat(operandStack.pop());
                    const y = parseFloat(operandStack.pop());
                    const m = parseFloat(operandStack.pop());
                    const c = parseFloat(operandStack.pop());
                    fillColor = cmykToRGB(c, m, y, k);
                    applyGraphicsState();
                } else if (operandStack.length >= 3) {
                    const b = parseFloat(operandStack.pop());
                    const g = parseFloat(operandStack.pop());
                    const r = parseFloat(operandStack.pop());
                    fillColor = toRGB(r, g, b);
                    applyGraphicsState();
                }
            }
            else if ((op === 'SC' || op === 'SCN') && operandStack.length >= 1) {
                if (strokeColorSpace === 'DeviceGray' && operandStack.length >= 1) {
                    const gray = parseFloat(operandStack.pop());
                    strokeColor = toRGB(gray, gray, gray);
                    applyGraphicsState();
                } else if (strokeColorSpace === 'DeviceCMYK' && operandStack.length >= 4) {
                    const k = parseFloat(operandStack.pop());
                    const y = parseFloat(operandStack.pop());
                    const m = parseFloat(operandStack.pop());
                    const c = parseFloat(operandStack.pop());
                    strokeColor = cmykToRGB(c, m, y, k);
                    applyGraphicsState();
                } else if (operandStack.length >= 3) {
                    const b = parseFloat(operandStack.pop());
                    const g = parseFloat(operandStack.pop());
                    const r = parseFloat(operandStack.pop());
                    strokeColor = toRGB(r, g, b);
                    applyGraphicsState();
                }
            }
            else if (op === 'm' && operandStack.length >= 2) { const y = parseFloat(operandStack.pop()); const x = parseFloat(operandStack.pop()); ctx.beginPath(); ctx.moveTo(x, y); }
            else if (op === 'l' && operandStack.length >= 2) { const y = parseFloat(operandStack.pop()); const x = parseFloat(operandStack.pop()); ctx.lineTo(x, y); }
            else if (op === 'c' && operandStack.length >= 6) { const y3 = parseFloat(operandStack.pop()); const x3 = parseFloat(operandStack.pop()); const y2 = parseFloat(operandStack.pop()); const x2 = parseFloat(operandStack.pop()); const y1 = parseFloat(operandStack.pop()); const x1 = parseFloat(operandStack.pop()); ctx.bezierCurveTo(x1, y1, x2, y2, x3, y3); }
            else if (op === 'h') { ctx.closePath(); }
            else if (op === 're' && operandStack.length >= 4) { const h = parseFloat(operandStack.pop()); const w = parseFloat(operandStack.pop()); const y = parseFloat(operandStack.pop()); const x = parseFloat(operandStack.pop()); ctx.rect(x, y, w, h); }
            else if (op === 'S') { applyGraphicsState(); ctx.stroke(); ctx.beginPath(); }
            else if (op === 's') { ctx.closePath(); applyGraphicsState(); ctx.stroke(); ctx.beginPath(); }
            else if (op === 'f' || op === 'F') { applyGraphicsState(); ctx.fill('nonzero'); ctx.beginPath(); }
            else if (op === 'f*') { applyGraphicsState(); ctx.fill('evenodd'); ctx.beginPath(); }
            else if (op === 'B') { applyGraphicsState(); ctx.fill('nonzero'); ctx.stroke(); ctx.beginPath(); }
            else if (op === 'B*') { applyGraphicsState(); ctx.fill('evenodd'); ctx.stroke(); ctx.beginPath(); }
            else if (op === 'n') { ctx.beginPath(); }
            else if (op === 'w' && operandStack.length >= 1) { lineWidth = Math.max(0, parseFloat(operandStack.pop())); applyGraphicsState(); }
            else if (op === 'J' && operandStack.length >= 1) { const cap = parseInt(operandStack.pop()); lineCap = cap === 0 ? 'butt' : cap === 1 ? 'round' : 'square'; applyGraphicsState(); }
            else if (op === 'j' && operandStack.length >= 1) { const join = parseInt(operandStack.pop()); lineJoin = join === 0 ? 'miter' : join === 1 ? 'round' : 'bevel'; applyGraphicsState(); }
            else if (op === 'M' && operandStack.length >= 1) { miterLimit = Math.max(1, parseFloat(operandStack.pop())); applyGraphicsState(); }
            else if (op === 'q') { stateStack.push({ fillColorSpace, strokeColorSpace, fillColor, strokeColor, lineWidth, lineCap, lineJoin, miterLimit }); ctx.save(); }
            else if (op === 'Q') { if (stateStack.length > 0) { const state = stateStack.pop(); fillColorSpace = state.fillColorSpace; strokeColorSpace = state.strokeColorSpace; fillColor = state.fillColor; strokeColor = state.strokeColor; lineWidth = state.lineWidth; lineCap = state.lineCap; lineJoin = state.lineJoin; miterLimit = state.miterLimit; applyGraphicsState(); } ctx.restore(); }
            else if (op === 'cm' && operandStack.length >= 6) { const f = parseFloat(operandStack.pop()); const e = parseFloat(operandStack.pop()); const d = parseFloat(operandStack.pop()); const c = parseFloat(operandStack.pop()); const b = parseFloat(operandStack.pop()); const a = parseFloat(operandStack.pop()); ctx.transform(a, b, c, d, e, f); }
            operandStack.length = 0;
        } else {
            operandStack.push(token);
        }
    }
}

/**
 * Parse and render a tiling pattern into a CanvasPattern
 * @param {Object} patternDict - Pattern dictionary from PDF
 * @param {Object} pageData - Page data with objects, resources, etc.
 * @param {Array} globalTransform - Current transformation matrix
 * @param {CanvasRenderingContext2D} ctx - Canvas context
 * @returns {Object} - { style: CanvasPattern } or null
 */
window.__pdfBuildTilingPattern = async function(patternDict, pageData, globalTransform, ctx) {
    try {
        // Extract pattern properties
        const patternTypeTok = patternDict.get('PatternType');
        const patternType = patternTypeTok && typeof patternTypeTok === 'object' && 'value' in patternTypeTok
            ? patternTypeTok.value
            : Number(patternTypeTok);
        if (patternType !== 1) {
            // Not a tiling pattern (Type 2 is shading pattern, handled elsewhere)
            return null;
        }

        // PaintType: 1 = colored, 2 = uncolored
        const paintTypeTok = patternDict.get('PaintType');
        const paintType = paintTypeTok ? paintTypeTok.value : 1;

        // TilingType: 1 = constant spacing, 2 = no distortion, 3 = faster tiling
        const tilingTypeTok = patternDict.get('TilingType');
        const tilingType = tilingTypeTok ? tilingTypeTok.value : 1;

        // BBox - pattern cell bounding box [x0 y0 x1 y1]
        const bboxTok = patternDict.get('BBox');
        let bbox = [0, 0, 1, 1];
        if (bboxTok && bboxTok.type === 'array') {
            const arr = bboxTok.value || [];
            if (arr.length >= 4) {
                bbox = [
                    arr[0]?.value || 0,
                    arr[1]?.value || 0,
                    arr[2]?.value || 1,
                    arr[3]?.value || 1
                ];
            }
        } else if (bboxTok && typeof bboxTok.value === 'string') {
            const match = bboxTok.value.match(/\[\s*([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s*\]/);
            if (match) {
                bbox = [parseFloat(match[1]), parseFloat(match[2]), parseFloat(match[3]), parseFloat(match[4])];
            }
        }

        // XStep and YStep - spacing between pattern cells
        const xstepTok = patternDict.get('XStep');
        const ystepTok = patternDict.get('YStep');
        const xstep = xstepTok ? (xstepTok.value || bbox[2] - bbox[0]) : (bbox[2] - bbox[0]);
        const ystep = ystepTok ? (ystepTok.value || bbox[3] - bbox[1]) : (bbox[3] - bbox[1]);

        // Matrix - pattern transformation matrix
        const matrixTok = patternDict.get('Matrix');
        let matrix = [1, 0, 0, 1, 0, 0];
        if (matrixTok && matrixTok.type === 'array') {
            const arr = matrixTok.value || [];
            if (arr.length >= 6) {
                matrix = arr.map(t => t?.value || 0).slice(0, 6);
            }
        } else if (matrixTok && typeof matrixTok.value === 'string') {
            const match = matrixTok.value.match(/\[\s*([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s*\]/);
            if (match) {
                matrix = [
                    parseFloat(match[1]), parseFloat(match[2]), parseFloat(match[3]),
                    parseFloat(match[4]), parseFloat(match[5]), parseFloat(match[6])
                ];
            }
        }

        // Get the pattern content stream
        const resourcesTok = patternDict.get('Resources');
        let resourcesStr = '';
        if (resourcesTok && resourcesTok.type === 'dict') {
            resourcesStr = resourcesTok.value || '';
        }

        // Create a canvas for one tiling step. In PDF, repetition frequency is
        // controlled by XStep/YStep (not necessarily BBox size).
        const width = Math.abs(bbox[2] - bbox[0]);
        const height = Math.abs(bbox[3] - bbox[1]);
        const tileWidth = Math.max(1e-6, Math.abs(xstep) || width || 1);
        const tileHeight = Math.max(1e-6, Math.abs(ystep) || height || 1);
        const useNoRepeat = tileWidth > Math.max(1, width) * 4 || tileHeight > Math.max(1, height) * 4;
        const rasterWidth = useNoRepeat ? Math.max(1e-6, width || 1) : tileWidth;
        const rasterHeight = useNoRepeat ? Math.max(1e-6, height || 1) : tileHeight;

        // Rasterize the tile at a manageable resolution. Very large XStep/YStep
        // values are legal in PDF but can create enormous canvas tiles if we
        // map the repeat period 1:1 into pixels.
        const maxTilePixels = 4096;
        const scale = Math.max(1e-4, Math.min(
            2,
            maxTilePixels / Math.max(1, rasterWidth),
            maxTilePixels / Math.max(1, rasterHeight)
        ));
        const patternCanvas = document.createElement('canvas');
        patternCanvas.width = Math.max(1, Math.ceil(rasterWidth * scale));
        patternCanvas.height = Math.max(1, Math.ceil(rasterHeight * scale));
        const patternCtx = patternCanvas.getContext('2d');

        // Apply scale and translate to account for bbox offset
        patternCtx.scale(scale, scale);
        patternCtx.translate(-bbox[0], -bbox[1]);

        // Get the pattern stream content
        let streamContent = '';

        // Try to get stream bytes
        if (patternDict.has('__streamBytes')) {
            const streamBytes = patternDict.get('__streamBytes');
            if (streamBytes) {
                try {
                    const decoder = new TextDecoder('utf-8');
                    streamContent = decoder.decode(streamBytes);
                } catch (err) {
                    console.warn('[pattern.js] Failed to decode stream bytes:', err);
                }
            }
        }

        if (!streamContent) {
            const ref = patternDict.get('__ref');
            if (ref && typeof window.getObjectByKey === 'function') {
                try {
                    let obj = window.getObjectByKey(ref);
                    if (obj && typeof obj.then === 'function') {
                        obj = await obj;
                    }
                    if (obj) {
                        if (obj._decodedBytes instanceof Uint8Array) {
                            streamContent = new TextDecoder('utf-8').decode(obj._decodedBytes);
                        } else if (typeof obj.decoded === 'string') {
                            streamContent = obj.decoded;
                        } else if (typeof obj.stream === 'string') {
                            streamContent = obj.stream;
                        } else if (obj._fileStreamBytes instanceof Uint8Array) {
                            streamContent = new TextDecoder('utf-8').decode(obj._fileStreamBytes);
                        } else if (typeof obj.raw === 'string') {
                            const rawBytes = extractPatternStreamBytes(obj.raw);
                            if (rawBytes && rawBytes.length) {
                                streamContent = new TextDecoder('utf-8').decode(rawBytes);
                            }
                        }
                    }
                } catch (_) { }
            }
        }
        if (!streamContent && pageData && pageData.objects && typeof pageData.objects.values === 'function') {
            const bboxKey = bbox.join(',');
            for (const obj of pageData.objects.values()) {
                if (!obj) {
                    continue;
                }
                const dictText = (obj.dict || obj.raw || '');
                if (typeof dictText !== 'string' || dictText.indexOf('/PatternType') === -1) {
                    continue;
                }
                if (!/\/PatternType\s+1\b/.test(dictText)) {
                    continue;
                }
                const xMatch = dictText.match(/\/XStep\s+(-?\d+(?:\.\d+)?)/);
                const yMatch = dictText.match(/\/YStep\s+(-?\d+(?:\.\d+)?)/);
                const bboxMatch = dictText.match(/\/BBox\s*\[\s*([^\]]+)\]/);
                const objBBox = bboxMatch ? bboxMatch[1].trim().split(/\s+/).map(Number).slice(0, 4).join(',') : '';
                if ((xMatch ? Number(xMatch[1]) : null) !== xstep || (yMatch ? Number(yMatch[1]) : null) !== ystep || objBBox !== bboxKey) {
                    continue;
                }
                if (obj._decodedBytes instanceof Uint8Array) {
                    streamContent = new TextDecoder('utf-8').decode(obj._decodedBytes);
                } else if (typeof obj.decoded === 'string') {
                    streamContent = obj.decoded;
                } else if (typeof obj.stream === 'string') {
                    streamContent = obj.stream;
                } else if (obj._fileStreamBytes instanceof Uint8Array) {
                    streamContent = new TextDecoder('utf-8').decode(obj._fileStreamBytes);
                } else if (typeof obj.raw === 'string') {
                    const rawBytes = extractPatternStreamBytes(obj.raw);
                    if (rawBytes && rawBytes.length) {
                        streamContent = new TextDecoder('utf-8').decode(rawBytes);
                    }
                }
                if (streamContent) {
                    break;
                }
            }
        }
        if (!streamContent && pageData && pageData.fileBytes instanceof Uint8Array) {
            try {
                const pdfText = new TextDecoder('latin1').decode(pageData.fileBytes);
                let searchPos = 0;
                const bboxNeedle = `/BBox [${bbox[0]} ${bbox[1]} ${bbox[2]} ${bbox[3]}]`;
                while (searchPos >= 0 && searchPos < pdfText.length) {
                    const idx = pdfText.indexOf('/PatternType 1', searchPos);
                    if (idx < 0) {
                        break;
                    }
                    const slice = pdfText.slice(idx, Math.min(pdfText.length, idx + 4096));
                    const compact = slice.replace(/\s+/g, ' ');
                    if (compact.includes(`/XStep ${xstep}`) &&
                        compact.includes(`/YStep ${ystep}`) &&
                        compact.includes(bboxNeedle.replace(/\s+/g, ' '))) {
                        const streamIdx = slice.indexOf('stream');
                        const endIdx = slice.indexOf('endstream', streamIdx + 6);
                        if (streamIdx >= 0 && endIdx > streamIdx) {
                            let dataStart = streamIdx + 6;
                            while (dataStart < slice.length && /\s/.test(slice[dataStart])) {
                                dataStart++;
                            }
                            let dataEnd = endIdx;
                            while (dataEnd > dataStart && /\s/.test(slice[dataEnd - 1])) {
                                dataEnd--;
                            }
                            streamContent = slice.slice(dataStart, dataEnd);
                            break;
                        }
                    }
                    searchPos = idx + 12;
                }
            } catch (_) { }
        }

        // Fallback: try to get stream as string
        if (!streamContent) {
            const streamTok = patternDict.get('__stream');
            if (streamTok && typeof streamTok === 'string') {
                streamContent = streamTok;
            } else if (streamTok && streamTok.value && typeof streamTok.value === 'string') {
                streamContent = streamTok.value;
            }
        }
        try {
            window.__pdfAppendDebug && window.__pdfAppendDebug(`[pattern] tile=${tileWidth}x${tileHeight} raster=${rasterWidth}x${rasterHeight} repeat=${useNoRepeat ? 'no-repeat' : 'repeat'} scale=${scale} stream=${streamContent.length}`);
        } catch (_) { }

        console.log('[pattern.js] Pattern stream content length:', streamContent.length);

        // Render pattern content using full pipeline when available
        if (streamContent) {
            try {
                console.log('[pattern.js] Rendering pattern content:', streamContent.substring(0, 100));

                // Build resource helper from pattern's own /Resources dict
                let patternResourceHelper = null;
                let patternFonts = {};
                if (pageData && typeof window !== 'undefined') {
                    const resTok = patternDict.get('Resources');
                    let resStr = '';
                    if (resTok && resTok.type === 'dict') {
                        resStr = typeof resTok.value === 'string' ? resTok.value : '';
                    } else if (resTok && resTok.type === 'ref') {
                        const refKey = resTok.value;
                        if (pageData.objects) {
                            const resObj = pageData.objects[refKey] || pageData.objects.get?.(refKey);
                            if (resObj) {
                                resStr = resObj.dict || resObj.raw || '';
                            }
                        }
                    }
                    if (!resStr && typeof patternDict.get('__dictString') === 'string') {
                        resStr = extractPatternNamedDict(patternDict.get('__dictString'), 'Resources');
                    }
                    if (resStr && typeof window.preparePageImageResources === 'function') {
                        try {
                            patternResourceHelper = await window.preparePageImageResources(Object.assign({}, pageData, {
                                pageDict: resStr,
                                resources: resStr,
                                resourceStack: [resStr]
                            }), patternCtx);
                        } catch (_) { }
                    }
                    if (typeof window.__pdfBuildPatternFonts === 'function') {
                        patternFonts = window.__pdfBuildPatternFonts(resStr, pageData) || {};
                    }
                }

                // Use full pipeline with tokenizer + processCommands
                await renderPatternContentFull(streamContent, patternCtx, patternCanvas, patternFonts, patternResourceHelper, null);
            } catch (err) {
                console.warn('[pattern.js] Failed to render pattern content:', err);
            }
        }

        // Create the pattern from the canvas
        const canvasPattern = ctx.createPattern(patternCanvas, useNoRepeat ? 'no-repeat' : 'repeat');
        if (!canvasPattern) {
            return null;
        }

        // Apply the pattern matrix. The tile is rasterized at `scale` for quality,
        // so compensate with an inverse scale in the pattern transform.
        try {
            const [a, b, c, d, e, f] = matrix;
            const domMatrix = new DOMMatrix([a, b, c, d, e, f]).scale(1 / scale, 1 / scale);
            canvasPattern.setTransform(domMatrix);
        } catch (err) {
            console.warn('[pattern.js] Failed to apply pattern transform:', err);
        }

        return {
            style: canvasPattern,
            paintType,
            tileCanvas: patternCanvas,
            tileMatrix: [matrix[0] / scale, matrix[1] / scale, matrix[2] / scale, matrix[3] / scale, matrix[4], matrix[5]]
        };

    } catch (err) {
        console.error('[pattern.js] Error building tiling pattern:', err);
        return null;
    }
};

/**
 * Enhanced pattern lookup that handles both tiling and shading patterns
 * @param {string} name - Pattern name
 * @param {Object} pageData - Page data
 * @param {Array} resourceStack - Resource stack
 * @param {Array} globalTransform - Current transformation matrix
 * @param {CanvasRenderingContext2D} ctx - Canvas context
 * @param {Function} lookupPatternOrig - Original lookupPattern function (for shading patterns)
 * @returns {Object} - { style: CanvasPattern|CanvasGradient } or null
 */
window.__pdfLookupPatternEnhanced = async function(name, pageData, resourceStack, globalTransform, ctx, lookupPatternOrig) {
    try {
        // Check cache first
        const cacheKey = `${name}`;
        if (window.__pdfPatternCache.has(cacheKey)) {
            return window.__pdfPatternCache.get(cacheKey);
        }

        // Try to resolve the pattern from resources
        const helper = typeof window.__pdfCreateDictHelper === 'function'
            ? window.__pdfCreateDictHelper(pageData.objects)
            : null;

        if (!helper) {
            // Fall back to original lookup (for shading patterns)
            return lookupPatternOrig ? lookupPatternOrig(name, globalTransform) : null;
        }

        // Resolve pattern from resource stack
        let patDictStr = '';
        let patDict = null;
        let patternObj = null;
        const resolveObj = async (ref) => {
            let obj = null;
            if (typeof window.getObjectByKey === 'function') {
                obj = window.getObjectByKey(ref);
            } else if (typeof window.__pdfGetObjectByKey === 'function') {
                obj = window.__pdfGetObjectByKey(ref, pageData);
            }
            if (obj && typeof obj.then === 'function') {
                obj = await obj;
            }
            return obj;
        };

        // Try each resource dict in the stack
        for (let i = resourceStack.length - 1; i >= 0; i--) {
            const resStr = resourceStack[i];
            if (!resStr) continue;

            const resDict = helper.parseDictString(resStr);
            if (!resDict) continue;

            const patternsTok = resDict.get('Pattern');
            if (!patternsTok) continue;

            let patternsDict = null;
            if (patternsTok.type === 'dict') {
                patternsDict = helper.parseDictString(patternsTok.value || '');
            } else if (patternsTok.type === 'ref') {
                // Resolve indirect reference
                const ref = patternsTok.value;
                const obj = await resolveObj(ref);
                if (obj && obj.dict) {
                    patternsDict = helper.parseDictString(obj.dict);
                }
            }

            if (patternsDict) {
                const patTok = patternsDict.get(name);
                if (patTok) {
                    if (patTok.type === 'dict') {
                        patDictStr = patTok.value || '';
                        patDict = helper.parseDictString(patDictStr);
                        if (patDict) {
                            patDict.set('__dictString', patDictStr);
                        }
                    } else if (patTok.type === 'ref') {
                        // Resolve indirect pattern reference
                        const ref = patTok.value;
                        const obj = await resolveObj(ref);
                        if (obj && obj.dict) {
                            patternObj = obj;
                            patDictStr = obj.dict;
                            patDict = helper.parseDictString(patDictStr);
                            if (patDict) {
                                patDict.set('__ref', ref);
                                patDict.set('__dictString', patDictStr);
                            }
                        }
                    }
                    break;
                }
            }
        }

        if (!patDict) {
            // Fall back to original lookup (for shading patterns)
            return lookupPatternOrig ? lookupPatternOrig(name, globalTransform) : null;
        }

        // Check pattern type
        const patternTypeTok = patDict.get('PatternType');
        const patternType = patternTypeTok && typeof patternTypeTok === 'object' && 'value' in patternTypeTok
            ? patternTypeTok.value
            : Number(patternTypeTok || 1);

        let result = null;
        if (patternType === 1) {
            // Tiling pattern - use our new handler
            if (patternObj) {
                if (patternObj._decodedBytes instanceof Uint8Array) {
                    patDict.set('__streamBytes', patternObj._decodedBytes);
                } else if (typeof patternObj.decoded === 'string') {
                    patDict.set('__stream', patternObj.decoded);
                } else if (typeof patternObj.stream === 'string') {
                    patDict.set('__stream', patternObj.stream);
                } else if (patternObj._fileStreamBytes instanceof Uint8Array) {
                    patDict.set('__streamBytes', patternObj._fileStreamBytes);
                } else if (typeof patternObj.raw === 'string') {
                    const rawBytes = extractPatternStreamBytes(patternObj.raw);
                    if (rawBytes && rawBytes.length) {
                        patDict.set('__streamBytes', rawBytes);
                    }
                }
            }
            if (!patDict.has('__streamBytes') && !patDict.has('__stream') && typeof patDictStr === 'string') {
                const rawBytes = extractPatternStreamBytes(patDictStr);
                if (rawBytes && rawBytes.length) {
                    patDict.set('__streamBytes', rawBytes);
                }
            }
            result = await window.__pdfBuildTilingPattern(patDict, pageData, globalTransform, ctx);
        } else if (patternType === 2) {
            // Shading pattern - fall back to original implementation
            result = lookupPatternOrig ? await lookupPatternOrig(name, globalTransform) : null;
        }

        // Cache the result
        if (result) {
            window.__pdfPatternCache.set(cacheKey, result);
        }

        return result;

    } catch (err) {
        console.error('[pattern.js] Error in pattern lookup:', err);
        return null;
    }
};
window.__pdfLookupPattern = window.__pdfLookupPatternEnhanced;

// Expose calibration functions globally for use by images.js
if (typeof window !== 'undefined') {
    window.__pdfCalGrayToRgb = calGrayToRgb;
    window.__pdfCalRgbToRgb = calRgbToRgb;
    window.__pdfLabToRgb = labToRgb;
}

console.log('[pattern.js] Tiling pattern support loaded');
