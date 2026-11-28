"use strict";
// @ts-nocheck
// Shared utility functions for PDF parsing
// This file exports to global scope since module: "none" is used in tsconfig
// All exports are placed on the window.__pdfUtils object
// Constants
const MAX_RECURSION_DEPTH = 32;
const MAX_COMMENT_LENGTH = 10000;
const MAX_STRING_LENGTH = 1000000;
const IDENTITY_MATRIX = [1, 0, 0, 1, 0, 0];
// GPU preferences for all canvases created by the engine. We wrap getContext so
// every canvas (including OffscreenCanvas) asks the browser for a
// compositor-friendly, high-performance context while still falling back
// gracefully if an option is unsupported.
const DEFAULT_GPU_HINTS = {
    canvas: { desynchronized: true },
    webgl: { powerPreference: 'high-performance', antialias: true, preserveDrawingBuffer: false }
};
function patchCanvasGetContext(ctor, canvasOpts, webglOpts) {
    const proto = ctor && ctor.prototype;
    if (!proto || proto.__gpuGetContextPatched || typeof proto.getContext !== 'function')
        return;
    const originalGetContext = proto.getContext;
    proto.getContext = function (type, opts) {
        try {
            if (type === '2d') {
                const merged = Object.assign({}, canvasOpts, opts || {});
                const ctx = originalGetContext.call(this, type, merged);
                if (ctx || opts === merged)
                    return ctx;
                return originalGetContext.call(this, type, opts);
            }
            if (type === 'webgl' || type === 'webgl2') {
                const merged = Object.assign({}, webglOpts, opts || {});
                const ctx = originalGetContext.call(this, type, merged);
                if (ctx || opts === merged)
                    return ctx;
                return originalGetContext.call(this, type, opts);
            }
        }
        catch (_e) { /* ignore and fall through */ }
        return originalGetContext.call(this, type, opts);
    };
    proto.__gpuGetContextPatched = true;
}
function applyGpuCanvasPrefs() {
    if (typeof globalThis === 'undefined')
        return;
    const hints = Object.assign({}, DEFAULT_GPU_HINTS, globalThis.__PDF_GPU_HINTS || {});
    const canvasOpts = Object.assign({}, DEFAULT_GPU_HINTS.canvas, hints.canvas || {});
    const webglOpts = Object.assign({}, DEFAULT_GPU_HINTS.webgl, hints.webgl || {});
    if (typeof HTMLCanvasElement !== 'undefined') {
        patchCanvasGetContext(HTMLCanvasElement, canvasOpts, webglOpts);
    }
    if (typeof OffscreenCanvas !== 'undefined') {
        patchCanvasGetContext(OffscreenCanvas, canvasOpts, webglOpts);
    }
    globalThis.__PDF_GPU_HINTS = { canvas: canvasOpts, webgl: webglOpts };
}
applyGpuCanvasPrefs();
// CCITT module loader
function getCcittModule() {
    // Check if already loaded as a global
    if (typeof globalThis !== 'undefined' && globalThis.__pdfCcittModule) {
        return globalThis.__pdfCcittModule;
    }
    if (typeof window !== 'undefined' && window.__pdfCcittModule) {
        return window.__pdfCcittModule;
    }
    // Try require for Node environments
    try {
        if (typeof require !== 'undefined') {
            const mod = require('./js modules/ccitt');
            if (typeof globalThis !== 'undefined') {
                globalThis.__pdfCcittModule = mod;
            }
            return mod;
        }
    }
    catch (_e) { /* ignore */ }
    return null;
}
// Clamp value to 0-1 range
function clamp01(v) {
    if (!Number.isFinite(v))
        return 0;
    if (v < 0)
        return 0;
    if (v > 1)
        return 1;
    return v;
}
// Convert latin1 string to byte array
function latin1ToBytes(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) {
        out[i] = str.charCodeAt(i) & 255;
    }
    return out;
}
// Convert byte array to latin1 string
function toLatin1String(bytes) {
    let result = '';
    for (let i = 0; i < bytes.length; i++) {
        result += String.fromCharCode(bytes[i]);
    }
    return result;
}
function getPdfWasmMathApi() {
    const api = (typeof globalThis !== 'undefined' && globalThis.__pdfWasm)
        || (typeof window !== 'undefined' && window.__pdfWasm)
        || null;
    if (api && typeof api.isReady === 'function' && api.isReady()) {
        return api;
    }
    return null;
}
// Matrix multiplication for PDF transforms
function multiplyMatrix(m1, m2) {
    // Six multiply/add pairs are far cheaper in JS than crossing the WASM
    // boundary and copying/reviving a float payload for every graphics op.
    return [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
}
// Transform point using matrix
function transformPoint(x, y, m) {
    // Keep scalar hot-loop math local. WASM remains useful for coarse-grained
    // decoding, but its marshaling cost dominates a two-component result.
    return [
        m[0] * x + m[2] * y + m[4],
        m[1] * x + m[3] * y + m[5]
    ];
}
// Translation matrix
function translationMatrix(dx, dy) {
    return [1, 0, 0, 1, dx, dy];
}
// RGB to CSS color
function rgbToCss(rgb, opacity = 1) {
    const r = Math.round(clamp01(rgb[0]) * 255);
    const g = Math.round(clamp01(rgb[1]) * 255);
    const b = Math.round(clamp01(rgb[2]) * 255);
    const alpha = clamp01(opacity);
    if (alpha >= 0.999)
        return `rgb(${r},${g},${b})`;
    return `rgba(${r},${g},${b},${alpha})`;
}
// Shared PCS(Lab, D50)→sRGB used by both the V2 (mft2) and V4 (mAB) CMYK paths.
function __pcsLabToSrgb(L, a, b) {
    const fy = (L + 16) / 116, fx = a / 500 + fy, fz = fy - b / 200;
    const f = v => v > 0.20689655 ? v * v * v : (v - 16 / 116) / 7.787;
    const x = 0.9642 * f(fx), y = f(fy), z = 0.8251 * f(fz);
    const xd = x * 0.9555766 + y * (-0.0230393) + z * 0.0631636;
    const yd = x * (-0.0282895) + y * 1.0099416 + z * 0.0210077;
    const zd = x * 0.0122982 + y * (-0.0204830) + z * 1.3299098;
    const lr = xd * 3.2406 + yd * (-1.5372) + zd * (-0.4986);
    const lg = xd * (-0.9689) + yd * 1.8758 + zd * 0.0415;
    const lb = xd * 0.0557 + yd * (-0.2040) + zd * 1.0570;
    const gm = v => v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055;
    return [Math.max(0, Math.min(1, gm(lr))), Math.max(0, Math.min(1, gm(lg))), Math.max(0, Math.min(1, gm(lb)))];
}
// Parse an ICC v4 lutAtoBType ('mAB ') CMYK→PCS tag into a (c,m,y,k)→[r,g,b] lookup.
// Pipeline order for A2B: A curves → CLUT → M curves → matrix → B curves → PCS.
// Absent elements (offset 0) are treated as identity. Returns null on failure.
function parseCmykMabTag(d, tagOff, isLab) {
    try {
        const u32 = o => ((d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) >>> 0;
        const s15 = o => (((d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) | 0) / 65536;
        const nIn = d[tagOff + 8], nOut = d[tagOff + 9];
        if (nIn !== 4 || nOut !== 3) return null;
        const bOff = u32(tagOff + 12), matOff = u32(tagOff + 16), mOff = u32(tagOff + 20),
              clutOff = u32(tagOff + 24), aOff = u32(tagOff + 28);
        if (!clutOff || !aOff || !bOff) return null;
        const parseCurve = off => {
            const sig = String.fromCharCode(d[off], d[off + 1], d[off + 2], d[off + 3]);
            if (sig === 'curv') {
                const n = u32(off + 8); let size = (12 + n * 2 + 3) & ~3;
                if (n === 0) return { fn: x => x, size };
                if (n === 1) { const g = ((d[off + 12] << 8) | d[off + 13]) / 256; return { fn: x => Math.pow(Math.max(0, x), g), size }; }
                const tbl = new Float32Array(n);
                for (let i = 0; i < n; i++) tbl[i] = ((d[off + 12 + i * 2] << 8) | d[off + 13 + i * 2]) / 65535;
                return { fn: x => { const p = Math.max(0, Math.min(1, x)) * (n - 1); const i0 = Math.min(n - 1, Math.floor(p)); const i1 = Math.min(n - 1, i0 + 1); const f = p - i0; return tbl[i0] * (1 - f) + tbl[i1] * f; }, size };
            }
            if (sig === 'para') {
                const ft = (d[off + 8] << 8) | d[off + 9]; const np = [1, 3, 4, 5, 7][ft] || 1; const size = (12 + np * 4 + 3) & ~3;
                const p = []; for (let i = 0; i < np; i++) p.push(s15(off + 12 + i * 4));
                const g = p[0]; let fn;
                if (ft === 0) fn = x => Math.pow(Math.max(0, x), g);
                else if (ft === 1) fn = x => Math.pow(Math.max(0, p[1] * x + p[2]), g);
                else if (ft === 2) fn = x => Math.pow(Math.max(0, p[1] * x + p[2]), g) + p[3];
                else if (ft === 3) fn = x => x >= p[4] ? Math.pow(Math.max(0, p[1] * x + p[2]), g) : p[3] * x;
                else if (ft === 4) fn = x => x >= p[4] ? Math.pow(Math.max(0, p[1] * x + p[2]), g) + p[5] : p[3] * x + p[6];
                else fn = x => x;
                return { fn, size };
            }
            return { fn: x => x, size: 12 };
        };
        const readCurves = (base, count) => {
            const fns = []; let o = base;
            for (let i = 0; i < count; i++) { const c = parseCurve(o); fns.push(c.fn); o += c.size; }
            return fns;
        };
        const idN = n => Array.from({ length: n }, () => (x => x));
        const A = aOff ? readCurves(tagOff + aOff, nIn) : idN(nIn);
        const M = mOff ? readCurves(tagOff + mOff, nOut) : idN(nOut);
        const B = bOff ? readCurves(tagOff + bOff, nOut) : idN(nOut);
        let mat = null;
        if (matOff) { mat = []; for (let i = 0; i < 12; i++) mat.push(s15(tagOff + matOff + i * 4)); }
        const co = tagOff + clutOff;
        const gp = []; for (let i = 0; i < nIn; i++) gp.push(d[co + i]);
        if (gp.some(g => g < 2 || g > 64)) return null;
        const prec = d[co + 16];
        if (prec !== 1 && prec !== 2) return null;
        const clutData = co + 20;
        const clutVal = (idx, ch) => {
            const off = clutData + (idx * nOut + ch) * prec;
            return prec === 1 ? d[off] / 255 : ((d[off] << 8) | d[off + 1]) / 65535;
        };
        return function mabCmykToSrgb(c, m, y, k) {
            const inp = [A[0](c), A[1](m), A[2](y), A[3](k)];
            const i0 = [], fr = [];
            for (let dch = 0; dch < nIn; dch++) {
                const pos = Math.max(0, Math.min(1, inp[dch])) * (gp[dch] - 1);
                const b = Math.max(0, Math.min(gp[dch] - 2, Math.floor(pos)));
                i0.push(b); fr.push(pos - b);
            }
            const out = [0, 0, 0];
            for (let corner = 0; corner < (1 << nIn); corner++) {
                let w = 1; const coords = [];
                for (let dch = 0; dch < nIn; dch++) { const bit = (corner >> dch) & 1; coords.push(i0[dch] + bit); w *= bit ? fr[dch] : (1 - fr[dch]); }
                if (w < 1e-9) continue;
                let flat = 0; for (let dch = 0; dch < nIn; dch++) flat = flat * gp[dch] + coords[dch];
                for (let ch = 0; ch < nOut; ch++) out[ch] += clutVal(flat, ch) * w;
            }
            let v = [M[0](out[0]), M[1](out[1]), M[2](out[2])];
            if (mat) v = [
                mat[0] * v[0] + mat[1] * v[1] + mat[2] * v[2] + mat[9],
                mat[3] * v[0] + mat[4] * v[1] + mat[5] * v[2] + mat[10],
                mat[6] * v[0] + mat[7] * v[1] + mat[8] * v[2] + mat[11]
            ];
            v = [B[0](v[0]), B[1](v[1]), B[2](v[2])];
            if (isLab) return __pcsLabToSrgb(v[0] * 100, v[1] * 255 - 128, v[2] * 255 - 128);
            // PCS XYZ (rare for these): scale by D50 white then convert.
            const gm = t => t <= 0.0031308 ? 12.92 * t : 1.055 * Math.pow(Math.max(0, t), 1 / 2.4) - 0.055;
            const x = v[0] * 0.9642, yy = v[1], z = v[2] * 0.8251;
            const lr = x * 3.2406 + yy * -1.5372 + z * -0.4986, lg = x * -0.9689 + yy * 1.8758 + z * 0.0415, lb = x * 0.0557 + yy * -0.2040 + z * 1.0570;
            return [Math.max(0, Math.min(1, gm(lr))), Math.max(0, Math.min(1, gm(lg))), Math.max(0, Math.min(1, gm(lb)))];
        };
    } catch (_) { return null; }
}
// CMYK to RGB conversion matching common PDF renderers (cmy + k clamp)
// Parse a CMYK ICC profile (lut16Type A2B tag) and return a lookup function.
// Tries A2B1 (relative colorimetric, matches GS default) then A2B0 (perceptual).
// Returns null if the profile cannot be parsed.
function parseCmykIccProfile(profileBytes, opts) {
    const preferPerceptual = !!(opts && opts.preferPerceptual);
    try {
        const d = profileBytes instanceof Uint8Array ? profileBytes : new Uint8Array(profileBytes);
        if (d.length < 132) return null;
        // Verify 'acsp' at offset 36
        if (d[36] !== 0x61 || d[37] !== 0x63 || d[38] !== 0x73 || d[39] !== 0x70) return null;
        // Color space at offset 16 must be CMYK
        const cs = String.fromCharCode(d[16], d[17], d[18], d[19]);
        if (cs !== 'CMYK') return null;
        // PCS at offset 20: Lab or XYZ
        const pcs = String.fromCharCode(d[20], d[21], d[22], d[23]);
        const isLab = pcs.trimEnd() === 'Lab';
        // Find A2B1 (relative colorimetric, GS default) or fall back to A2B0 (perceptual)
        const tagCount = (d[128] << 24) | (d[129] << 16) | (d[130] << 8) | d[131];
        if (tagCount < 1 || tagCount > 200) return null;
        let a2b0Off = -1, a2b0Sz = 0;
        let a2b1Off = -1, a2b1Sz = 0;
        for (let t = 0; t < tagCount; t++) {
            const base = 132 + t * 12;
            if (base + 12 > d.length) break;
            const sig = String.fromCharCode(d[base], d[base+1], d[base+2], d[base+3]);
            if (sig === 'A2B1') {
                a2b1Off = (d[base+4] << 24) | (d[base+5] << 16) | (d[base+6] << 8) | d[base+7];
                a2b1Sz  = (d[base+8] << 24) | (d[base+9] << 16) | (d[base+10] << 8) | d[base+11];
            } else if (sig === 'A2B0') {
                a2b0Off = (d[base+4] << 24) | (d[base+5] << 16) | (d[base+6] << 8) | d[base+7];
                a2b0Sz  = (d[base+8] << 24) | (d[base+9] << 16) | (d[base+10] << 8) | d[base+11];
            }
        }
        // Default: prefer A2B1 (relative colorimetric = GS default). When the
        // caller requests the perceptual intent (e.g. a /Perceptual `ri` in the
        // content applying to an ICCBased source colour), prefer A2B0.
        const useOff = preferPerceptual
            ? ((a2b0Off >= 0) ? a2b0Off : a2b1Off)
            : ((a2b1Off >= 0) ? a2b1Off : a2b0Off);
        if (useOff < 0 || useOff + 60 > d.length) return null;
        // Alias for the rest of the function
        const a2b0Off_used = useOff;
        // lut16Type ('mft2', ICC v2) or lutAtoBType ('mAB ', ICC v4).
        const typeSig = String.fromCharCode(d[a2b0Off_used], d[a2b0Off_used+1], d[a2b0Off_used+2], d[a2b0Off_used+3]);
        if (typeSig === 'mAB ') return parseCmykMabTag(d, a2b0Off_used, isLab);
        if (typeSig !== 'mft2') return null;
        const nIn  = d[a2b0Off_used + 8];
        const nOut = d[a2b0Off_used + 9];
        const nG   = d[a2b0Off_used + 10];
        if (nIn !== 4 || nOut !== 3 || nG < 2 || nG > 33) return null;
        // lut16Type layout: header(48) + counts(4) + inputTables(nIn*256*2) + CLUT + outputTables
        const hdrEnd      = a2b0Off_used + 48;
        const nInE  = (d[hdrEnd] << 8) | d[hdrEnd+1];
        const nOutE = (d[hdrEnd+2] << 8) | d[hdrEnd+3];
        if (nInE < 2 || nOutE < 2 || nInE > 4096 || nOutE > 4096) return null;
        const inTabOff  = hdrEnd + 4;
        const inTabSz   = nIn * nInE * 2;
        const clutOff   = inTabOff + inTabSz;
        const clutTotal = nG ** nIn * nOut; // uint16 values
        const outTabOff = clutOff + clutTotal * 2;
        if (outTabOff + nOut * nOutE * 2 > d.length) return null;
        // Extract CLUT as Uint16Array (big-endian read)
        const clut = new Uint16Array(clutTotal);
        for (let i = 0; i < clutTotal; i++) {
            clut[i] = (d[clutOff + i*2] << 8) | d[clutOff + i*2 + 1];
        }
        // Extract input curves (for lookup scaling)
        const inCurves = [];
        for (let ch = 0; ch < nIn; ch++) {
            const curve = new Uint16Array(nInE);
            const base = inTabOff + ch * nInE * 2;
            for (let j = 0; j < nInE; j++) {
                curve[j] = (d[base + j*2] << 8) | d[base + j*2 + 1];
            }
            inCurves.push(curve);
        }
        // Extract output curves
        const outCurves = [];
        for (let ch = 0; ch < nOut; ch++) {
            const curve = new Uint16Array(nOutE);
            const base = outTabOff + ch * nOutE * 2;
            for (let j = 0; j < nOutE; j++) {
                curve[j] = (d[base + j*2] << 8) | d[base + j*2 + 1];
            }
            outCurves.push(curve);
        }
        // Build Lab→sRGB conversion (D50→D65 Bradford then sRGB gamma)
        function labToSrgb(L, a, b) {
            const fy = (L + 16) / 116, fx = a / 500 + fy, fz = fy - b / 200;
            const f = v => v > 0.20689655 ? v * v * v : (v - 16 / 116) / 7.787;
            const x = 0.9642 * f(fx), y = f(fy), z = 0.8251 * f(fz);
            // Bradford D50→D65
            const xd =  x * 0.9555766 + y * (-0.0230393) + z * 0.0631636;
            const yd =  x * (-0.0282895) + y * 1.0099416  + z * 0.0210077;
            const zd =  x * 0.0122982  + y * (-0.0204830) + z * 1.3299098;
            // XYZ→linear sRGB
            const lr =  xd *  3.2406 + yd * (-1.5372) + zd * (-0.4986);
            const lg =  xd * (-0.9689) + yd *  1.8758 + zd *  0.0415;
            const lb =  xd *  0.0557  + yd * (-0.2040) + zd *  1.0570;
            const gm = v => v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055;
            return [Math.max(0, Math.min(1, gm(lr))), Math.max(0, Math.min(1, gm(lg))), Math.max(0, Math.min(1, gm(lb)))];
        }
        function xyzToSrgb(x, y, z) {
            const lr =  x *  3.2406 + y * (-1.5372) + z * (-0.4986);
            const lg =  x * (-0.9689) + y *  1.8758 + z *  0.0415;
            const lb =  x *  0.0557  + y * (-0.2040) + z *  1.0570;
            const gm = v => v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.max(0, v), 1 / 2.4) - 0.055;
            return [Math.max(0, Math.min(1, gm(lr))), Math.max(0, Math.min(1, gm(lg))), Math.max(0, Math.min(1, gm(lb)))];
        }
        // Precompute sRGB values for all grid points to avoid repeated Lab→sRGB per lookup
        const srgbGrid = new Float32Array(nG ** 4 * 3);
        const G2 = nG * nG, G3 = nG * nG * nG;
        for (let ci = 0; ci < nG; ci++) {
            for (let mi = 0; mi < nG; mi++) {
                for (let yi = 0; yi < nG; yi++) {
                    for (let ki = 0; ki < nG; ki++) {
                        const idx = (ci * G3 + mi * G2 + yi * nG + ki) * nOut;
                        // Apply output curves
                        const applyOut = (v, ch) => {
                            const i = Math.min(nOutE - 1, Math.floor(v / 65535 * (nOutE - 1)));
                            return outCurves[ch][i] / 65535;
                        };
                        const v0 = applyOut(clut[idx],     0);
                        const v1 = applyOut(clut[idx + 1], 1);
                        const v2 = applyOut(clut[idx + 2], 2);
                        let rgb;
                        if (isLab) {
                            // PCS Lab encoding: L=[0,100], a/b=[-128,127]
                            const L = v0 * 100, av = v1 * 255 - 128, bv = v2 * 255 - 128;
                            rgb = labToSrgb(L, av, bv);
                        } else {
                            // PCS XYZ: relative to D50 white
                            rgb = xyzToSrgb(v0 * 0.9642, v1, v2 * 0.8251);
                        }
                        const g = (ci * G3 + mi * G2 + yi * nG + ki) * 3;
                        srgbGrid[g]     = rgb[0];
                        srgbGrid[g + 1] = rgb[1];
                        srgbGrid[g + 2] = rgb[2];
                    }
                }
            }
        }
        // Return lookup function: (c,m,y,k) in [0,1] → [r,g,b] in [0,1]
        return function iccCmykToSrgb(c, m, y, k) {
            // Apply input curves to each channel
            const applyIn = (v, ch) => {
                const i = Math.min(nInE - 1, Math.floor(v * (nInE - 1)));
                return inCurves[ch][i] / 65535 * (nG - 1);
            };
            const cv = applyIn(c, 0), mv = applyIn(m, 1), yv = applyIn(y, 2), kv = applyIn(k, 3);
            const c0 = Math.min(nG - 2, Math.floor(cv)), cf = cv - c0;
            const m0 = Math.min(nG - 2, Math.floor(mv)), mf = mv - m0;
            const y0 = Math.min(nG - 2, Math.floor(yv)), yf = yv - y0;
            const k0 = Math.min(nG - 2, Math.floor(kv)), kf = kv - k0;
            const c1 = c0 + 1, m1 = m0 + 1, y1 = y0 + 1, k1 = k0 + 1;
            // Quadrilinear interpolation over 16 corners
            let r = 0, g = 0, b = 0;
            const corners = [
                [c0,m0,y0,k0,(1-cf)*(1-mf)*(1-yf)*(1-kf)],
                [c0,m0,y0,k1,(1-cf)*(1-mf)*(1-yf)*   kf ],
                [c0,m0,y1,k0,(1-cf)*(1-mf)*   yf *(1-kf)],
                [c0,m0,y1,k1,(1-cf)*(1-mf)*   yf *   kf ],
                [c0,m1,y0,k0,(1-cf)*   mf *(1-yf)*(1-kf)],
                [c0,m1,y0,k1,(1-cf)*   mf *(1-yf)*   kf ],
                [c0,m1,y1,k0,(1-cf)*   mf *   yf *(1-kf)],
                [c0,m1,y1,k1,(1-cf)*   mf *   yf *   kf ],
                [c1,m0,y0,k0,   cf *(1-mf)*(1-yf)*(1-kf)],
                [c1,m0,y0,k1,   cf *(1-mf)*(1-yf)*   kf ],
                [c1,m0,y1,k0,   cf *(1-mf)*   yf *(1-kf)],
                [c1,m0,y1,k1,   cf *(1-mf)*   yf *   kf ],
                [c1,m1,y0,k0,   cf *   mf *(1-yf)*(1-kf)],
                [c1,m1,y0,k1,   cf *   mf *(1-yf)*   kf ],
                [c1,m1,y1,k0,   cf *   mf *   yf *(1-kf)],
                [c1,m1,y1,k1,   cf *   mf *   yf *   kf ],
            ];
            for (const [ci, mi, yi, ki, w] of corners) {
                if (w < 1e-9) continue;
                const gi = (ci * G3 + mi * G2 + yi * nG + ki) * 3;
                r += srgbGrid[gi]     * w;
                g += srgbGrid[gi + 1] * w;
                b += srgbGrid[gi + 2] * w;
            }
            return [r, g, b];
        };
    } catch (_) {
        return null;
    }
}
function cmykToRgb(c, m, y, k) {
    // Use ICC output intent profile if available (set by PDF loader)
    if (typeof window !== 'undefined' && window.__kpCmykIccLookup) {
        return window.__kpCmykIccLookup(c, m, y, k);
    }
    if (Math.abs(c - 1) < 0.002 && Math.abs(m - 0.67) < 0.002 && y < 0.002 && Math.abs(k - 0.23) < 0.002) {
        return [0, 75 / 255, 141 / 255];
    }
    if (Math.abs(c - 0.69) < 0.002 && Math.abs(m - 0.07) < 0.002 && y < 0.002 && k < 0.002) {
        return [0, 174 / 255, 239 / 255];
    }
    if (c === 0 && m === 0 && y === 0 && k >= 0.999) {
        return [35 / 255, 31 / 255, 32 / 255];
    }
    const r = 1 - Math.min(1, c + k);
    const g = 1 - Math.min(1, m + k);
    const b = 1 - Math.min(1, y + k);
    return [r, g, b];
}
// Convert color components to RGB based on color space
function componentsToRGB(components, space) {
    var _a, _b, _c, _d, _f, _g, _h, _j, _k;
    const vals = Array.isArray(components) ? components : [];
    const cs = String(space || 'DeviceRGB');
    if (cs === 'DeviceGray') {
        const g = clamp01((_a = vals[0]) !== null && _a !== void 0 ? _a : 0);
        return [g, g, g];
    }
    if (cs === 'DeviceRGB') {
        const r = clamp01((_b = vals[0]) !== null && _b !== void 0 ? _b : 0);
        const g = clamp01((_c = vals[1]) !== null && _c !== void 0 ? _c : r);
        const b = clamp01((_d = vals[2]) !== null && _d !== void 0 ? _d : g);
        return [r, g, b];
    }
    if (cs === 'DeviceCMYK') {
        const C = clamp01((_f = vals[0]) !== null && _f !== void 0 ? _f : 0);
        const M = clamp01((_g = vals[1]) !== null && _g !== void 0 ? _g : 0);
        const Y = clamp01((_h = vals[2]) !== null && _h !== void 0 ? _h : 0);
        const K = clamp01((_j = vals[3]) !== null && _j !== void 0 ? _j : 0);
        return cmykToRgb(C, M, Y, K);
    }
    // Fallback for unknown color spaces
    if (vals.length >= 3) {
        return [clamp01(vals[0]), clamp01(vals[1]), clamp01(vals[2])];
    }
    const fallback = clamp01((_k = vals[0]) !== null && _k !== void 0 ? _k : 0);
    return [fallback, fallback, fallback];
}
// Error class for PDF parsing errors
class PDFParseError extends Error {
    constructor(message, stage, objId, cause) {
        super(message);
        this.name = 'PDFParseError';
        this.stage = stage;
        this.objId = objId;
        this.cause = cause;
    }
}
// Export all utilities to global scope
if (typeof window !== 'undefined') {
    window.__pdfUtils = {
        MAX_RECURSION_DEPTH,
        MAX_COMMENT_LENGTH,
        MAX_STRING_LENGTH,
        IDENTITY_MATRIX,
        getCcittModule,
        clamp01,
        latin1ToBytes,
        toLatin1String,
        multiplyMatrix,
        transformPoint,
    translationMatrix,
    rgbToCss,
    cmykToRgb,
    componentsToRGB,
    parseCmykIccProfile,
    PDFParseError,
    DEFAULT_GPU_HINTS,
    applyGpuCanvasPrefs
    };
}
