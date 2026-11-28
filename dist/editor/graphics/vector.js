"use strict";
// @ts-nocheck
const VECTOR_SUBSYSTEM = "vector";
const VECTOR_ENGINE_TRACE = (typeof globalThis !== 'undefined' && globalThis.__PDF_ENGINE_TRACE__) ||
    (typeof window !== 'undefined' && window.__PDF_ENGINE_TRACE__) ||
    (function () {
        const trace = {
            events: [],
            add(r) { this.events.push(r); },
            byPage(pageIndex) { return this.events.filter(ev => ev.pageIndex === pageIndex); },
            byObject(objId) { return this.events.filter(ev => ev.objId === objId); },
            bySubsystem(sub) { return this.events.filter(ev => ev.subsystem === sub); }
        };
        if (typeof globalThis !== 'undefined')
            globalThis.__PDF_ENGINE_TRACE__ = trace;
        return trace;
    })();
function pushVectorResult(result) {
    try {
        if (VECTOR_ENGINE_TRACE && typeof VECTOR_ENGINE_TRACE.add === 'function') {
            VECTOR_ENGINE_TRACE.add(result);
        }
    }
    catch (_) { /* ignore trace push errors */ }
    return result;
}
function multiplyAffine(m1, m2) {
    if (!m1 || !m2)
        return m1 || m2 || null;
    return [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
}
function invertAffine(m) {
    if (!m || m.length < 6)
        return null;
    const [a, b, c, d, e, f] = m;
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12)
        return null;
    const invDet = 1 / det;
    return [
        d * invDet,
        -b * invDet,
        -c * invDet,
        a * invDet,
        (c * f - d * e) * invDet,
        (b * e - a * f) * invDet
    ];
}
function applyAffinePoint(pt, m) {
    if (!m || m.length < 6)
        return pt;
    return [
        m[0] * pt[0] + m[2] * pt[1] + m[4],
        m[1] * pt[0] + m[3] * pt[1] + m[5]
    ];
}
function rasterizeShadingCanvas(spec, width, height, pageMatrix, graphicsTransform) {
    if (typeof document === 'undefined' || !spec || !(width > 0) || !(height > 0))
        return null;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, width);
    canvas.height = Math.max(1, height);
    const ctx = canvas.getContext('2d');
    if (!ctx)
        return null;
    const patternMatrix = Array.isArray(spec.matrix) && spec.matrix.length === 6
        ? spec.matrix
        : [1, 0, 0, 1, 0, 0];
    const currentGraphics = Array.isArray(graphicsTransform) && graphicsTransform.length === 6
        ? graphicsTransform
        : [1, 0, 0, 1, 0, 0];
    const patternToDevice = multiplyAffine(pageMatrix, multiplyAffine(currentGraphics, patternMatrix));
    const deviceToPattern = invertAffine(patternToDevice);
    if (!deviceToPattern)
        return null;
    const extend = Array.isArray(spec.extend) && spec.extend.length >= 2
        ? [!!spec.extend[0], !!spec.extend[1]]
        : [false, false];
    const stops = (Array.isArray(spec.stops) && spec.stops.length ? spec.stops : [
        { offset: 0, rgb: spec.rgb0 || [0, 0, 0] },
        { offset: 1, rgb: spec.rgb1 || [0, 0, 0] }
    ]).map((s) => ({
        offset: Math.max(0, Math.min(1, Number(s && s.offset) || 0)),
        rgb: Array.isArray(s && s.rgb) ? s.rgb.slice(0, 3) : [0, 0, 0]
    })).sort((a, b) => a.offset - b.offset);
    const sampleRgbAt = (t) => {
        const tt = Math.max(0, Math.min(1, t));
        if (!stops.length)
            return spec.rgb0 || [0, 0, 0];
        if (tt <= stops[0].offset)
            return stops[0].rgb;
        for (let i = 1; i < stops.length; i++) {
            const prev = stops[i - 1];
            const next = stops[i];
            if (tt <= next.offset || i === stops.length - 1) {
                const span = next.offset - prev.offset;
                const u = span > 1e-9 ? (tt - prev.offset) / span : 0;
                return [
                    (prev.rgb[0] || 0) + ((next.rgb[0] || 0) - (prev.rgb[0] || 0)) * u,
                    (prev.rgb[1] || 0) + ((next.rgb[1] || 0) - (prev.rgb[1] || 0)) * u,
                    (prev.rgb[2] || 0) + ((next.rgb[2] || 0) - (prev.rgb[2] || 0)) * u
                ];
            }
        }
        return stops[stops.length - 1].rgb;
    };
    const image = ctx.createImageData(canvas.width, canvas.height);
    const buf = image.data;
    const coords = Array.isArray(spec.coords) ? spec.coords : [];
    if (spec.kind === 'radial') {
        const x0 = coords[0] || 0;
        const y0 = coords[1] || 0;
        const r0 = coords[2] || 0;
        const x1 = coords[3] || 0;
        const y1 = coords[4] || 0;
        const r1 = coords[5] || 0;
        const dx = x1 - x0;
        const dy = y1 - y0;
        const dr = r1 - r0;
        const A = dx * dx + dy * dy - dr * dr;
        for (let y = 0; y < canvas.height; y++) {
            for (let x = 0; x < canvas.width; x++) {
                const pt = applyAffinePoint([x + 0.5, y + 0.5], deviceToPattern);
                const mx = pt[0] - x0;
                const my = pt[1] - y0;
                const B = -2 * (mx * dx + my * dy + r0 * dr);
                const C = mx * mx + my * my - r0 * r0;
                let roots = [];
                if (Math.abs(A) < 1e-12) {
                    if (Math.abs(B) > 1e-12)
                        roots.push(-C / B);
                } else {
                    const disc = B * B - 4 * A * C;
                    if (disc >= 0) {
                        const sdisc = Math.sqrt(disc);
                        roots.push((-B - sdisc) / (2 * A));
                        roots.push((-B + sdisc) / (2 * A));
                    }
                }
                roots = roots.filter((v) => Number.isFinite(v));
                if (!roots.length)
                    continue;
                const inRange = roots.filter((v) => v >= 0 && v <= 1);
                let t = inRange.length
                    ? Math.max(...inRange)
                    : roots.reduce((best, v) => (best == null || Math.abs(v - 0.5) < Math.abs(best - 0.5)) ? v : best, null);
                if (t == null)
                    continue;
                if ((t < 0 && !extend[0]) || (t > 1 && !extend[1]))
                    continue;
                if (t < 0)
                    t = 0;
                else if (t > 1)
                    t = 1;
                const rgb = sampleRgbAt(t);
                const off = (y * canvas.width + x) * 4;
                buf[off] = Math.round(Math.max(0, Math.min(1, rgb[0] || 0)) * 255);
                buf[off + 1] = Math.round(Math.max(0, Math.min(1, rgb[1] || 0)) * 255);
                buf[off + 2] = Math.round(Math.max(0, Math.min(1, rgb[2] || 0)) * 255);
                buf[off + 3] = 255;
            }
        }
    } else {
        const x0 = coords[0] || 0;
        const y0 = coords[1] || 0;
        const x1 = coords[2] || 0;
        const y1 = coords[3] || 0;
        const vx = x1 - x0;
        const vy = y1 - y0;
        const denom = vx * vx + vy * vy;
        for (let y = 0; y < canvas.height; y++) {
            for (let x = 0; x < canvas.width; x++) {
                const pt = applyAffinePoint([x + 0.5, y + 0.5], deviceToPattern);
                let t = denom > 1e-12 ? (((pt[0] - x0) * vx + (pt[1] - y0) * vy) / denom) : 0;
                if ((t < 0 && !extend[0]) || (t > 1 && !extend[1]))
                    continue;
                if (t < 0)
                    t = 0;
                else if (t > 1)
                    t = 1;
                const rgb = sampleRgbAt(t);
                const off = (y * canvas.width + x) * 4;
                buf[off] = Math.round(Math.max(0, Math.min(1, rgb[0] || 0)) * 255);
                buf[off + 1] = Math.round(Math.max(0, Math.min(1, rgb[1] || 0)) * 255);
                buf[off + 2] = Math.round(Math.max(0, Math.min(1, rgb[2] || 0)) * 255);
                buf[off + 3] = 255;
            }
        }
    }
    ctx.putImageData(image, 0, 0);
    return canvas;
}
class VectorRenderer {
    constructor(ctx) {
        this.ctx = ctx;
        if (ctx && typeof ctx.getTransform === 'function' && !ctx.__pdfBaseTransform) {
            const t = ctx.getTransform();
            ctx.__pdfBaseTransform = [t.a, t.b, t.c, t.d, t.e, t.f];
        }
        this.path = [];
        this.cachedPath2D = null;
        this.pendingClipRule = null;
        this.fillColor = '#ffffffff';
        this.strokeColor = '#ffffffff';
        this.fillStyle = '#ffffffff';
        this.strokeStyle = '#ffffffff';
        this.fillPattern = null;
        this.strokePattern = null;
        this.graphicsTransform = [1, 0, 0, 1, 0, 0];
        this.fillOpacity = 1;
        this.strokeOpacity = 1;
        this.lineWidth = 1;
        this.lineCap = 'butt';
        this.lineJoin = 'miter';
        this.miterLimit = 10;
        this.dash = [];
        this.dashPhase = 0;
        this.flatness = 1;
        this.overprint = false; // stroke overprint (OP)
        this.overprintFill = false; // fill overprint (op)
        this.opm = 0; // overprint mode (OPM)
        this.fillColorSpace = 'DeviceRGB'; // current fill color space
        this.strokeColorSpace = 'DeviceRGB'; // current stroke color space
        this.blendMode = null; // PDF blend mode name (e.g., 'Multiply', 'Screen')
        this.fillCMYK = null; // [C,M,Y,K] when in CMYK space
        this.strokeCMYK = null; // [C,M,Y,K] when in CMYK space
        this.currentX = 0;
        this.currentY = 0;
        this.subpathStartX = 0;
        this.subpathStartY = 0;
        this.hasCurrentPoint = false;
    }
    snapshot() {
        return {
            fillColor: this.fillColor,
            strokeColor: this.strokeColor,
            fillStyle: this.fillStyle,
            strokeStyle: this.strokeStyle,
            fillPattern: this.fillPattern,
            strokePattern: this.strokePattern,
            graphicsTransform: this.graphicsTransform ? this.graphicsTransform.slice() : null,
            fillOpacity: this.fillOpacity,
            strokeOpacity: this.strokeOpacity,
            blendMode: this.blendMode,
            lineWidth: this.lineWidth,
            lineCap: this.lineCap,
            lineJoin: this.lineJoin,
            miterLimit: this.miterLimit,
            dash: this.dash.slice(),
            dashPhase: this.dashPhase,
            flatness: this.flatness,
            pendingClipRule: this.pendingClipRule,
            overprint: this.overprint,
            overprintFill: this.overprintFill,
            opm: this.opm,
            fillColorSpace: this.fillColorSpace,
            strokeColorSpace: this.strokeColorSpace,
            fillCMYK: this.fillCMYK ? this.fillCMYK.slice() : null,
            strokeCMYK: this.strokeCMYK ? this.strokeCMYK.slice() : null
        };
    }
    restore(snapshot) {
        if (!snapshot)
            return;
        this.fillColor = snapshot.fillColor;
        this.strokeColor = snapshot.strokeColor;
        this.fillStyle = snapshot.fillStyle;
        this.strokeStyle = snapshot.strokeStyle;
        this.fillPattern = snapshot.fillPattern || null;
        this.strokePattern = snapshot.strokePattern || null;
        this.graphicsTransform = snapshot.graphicsTransform ? snapshot.graphicsTransform.slice() : [1, 0, 0, 1, 0, 0];
        this.fillOpacity = snapshot.fillOpacity;
        this.strokeOpacity = snapshot.strokeOpacity;
        this.blendMode = snapshot.blendMode;
        this.lineWidth = snapshot.lineWidth;
        this.lineCap = snapshot.lineCap;
        this.lineJoin = snapshot.lineJoin;
        this.miterLimit = snapshot.miterLimit;
        this.dash = snapshot.dash.slice();
        this.dashPhase = snapshot.dashPhase;
        this.flatness = Number.isFinite(snapshot.flatness) && snapshot.flatness > 0 ? snapshot.flatness : 1;
        this.pendingClipRule = snapshot.pendingClipRule;
        this.overprint = typeof snapshot.overprint === 'boolean' ? snapshot.overprint : false;
        this.overprintFill = typeof snapshot.overprintFill === 'boolean' ? snapshot.overprintFill : false;
        this.opm = Number.isFinite(snapshot.opm) ? snapshot.opm : 0;
        this.fillColorSpace = snapshot.fillColorSpace || 'DeviceRGB';
        this.strokeColorSpace = snapshot.strokeColorSpace || 'DeviceRGB';
        this.fillCMYK = snapshot.fillCMYK ? snapshot.fillCMYK.slice() : null;
        this.strokeCMYK = snapshot.strokeCMYK ? snapshot.strokeCMYK.slice() : null;
    }
    setFillColor(color) {
        const c = color || '#ffffffff';
        this.fillColor = c;
        this.fillStyle = c;
        this.fillPattern = null;
    }
    setStrokeColor(color) {
        const c = color || '#ffffffff';
        this.strokeColor = c;
        this.strokeStyle = c;
        this.strokePattern = null;
    }
    // New: pattern/gradient support
    setFillPattern(pattern) {
        if (!pattern)
            return;
        this.fillPattern = pattern;
        if (pattern && typeof pattern === 'object' && pattern.style) {
            const style = pattern.style;
            const transform = pattern.transform;
            const fallback = pattern.color;
            if (style && typeof style === 'object' && 'setTransform' in style && typeof style.setTransform === 'function' && transform) {
                try {
                    style.setTransform(transform);
                }
                catch (_) { }
            }
            this.fillStyle = style;
            if (typeof fallback === 'string')
                this.fillColor = fallback;
            return;
        }
        this.fillStyle = pattern;
    }
    setStrokePattern(pattern) {
        if (!pattern)
            return;
        this.strokePattern = pattern;
        if (pattern && typeof pattern === 'object' && pattern.style) {
            const style = pattern.style;
            const transform = pattern.transform;
            const fallback = pattern.color;
            if (style && typeof style === 'object' && 'setTransform' in style && typeof style.setTransform === 'function' && transform) {
                try {
                    style.setTransform(transform);
                }
                catch (_) { }
            }
            this.strokeStyle = style;
            if (typeof fallback === 'string')
                this.strokeColor = fallback;
            return;
        }
        this.strokeStyle = pattern;
    }
    setGraphicsTransform(matrix) {
        this.graphicsTransform = (Array.isArray(matrix) && matrix.length === 6)
            ? matrix.slice()
            : [1, 0, 0, 1, 0, 0];
    }
    setFillOpacity(value) {
        this.fillOpacity = this.clamp(value);
    }
    setStrokeOpacity(value) {
        this.strokeOpacity = this.clamp(value);
    }
    setBlendMode(mode) {
        this.blendMode = mode;
    }
    setLineWidth(width) {
        const w = Number.isFinite(width) ? Math.abs(width) : 1;
        this.lineWidth = w > 0 ? w : 0.25;
    }
    setLineCap(cap) {
        this.lineCap = cap || 'butt';
    }
    setLineJoin(join) {
        this.lineJoin = join || 'miter';
    }
    setMiterLimit(limit) {
        const ml = Number.isFinite(limit) ? Math.max(1, limit) : 10;
        this.miterLimit = ml;
    }
    setDash(pattern, phase) {
        let cleaned = Array.isArray(pattern)
            ? pattern.map(v => (Number.isFinite(v) ? Math.abs(v) : 0))
            : [];
        // A zero entry is meaningful: `[0 gap] setdash` with a round/square line
        // cap draws DOTS (a zero-length dash rendered through the cap), the
        // standard PostScript/PDF idiom for dotted lines. Only collapse to a
        // solid line when EVERY entry is zero (all-zero = no dash per spec).
        if (!cleaned.length || cleaned.every(v => v === 0)) cleaned = [];
        this.dash = cleaned;
        this.dashPhase = Number.isFinite(phase) ? phase : 0;
    }
    setOverprint(stroke, fill, opm) {
        if (typeof stroke === 'boolean') this.overprint = stroke;
        if (typeof fill === 'boolean') this.overprintFill = fill;
        if (Number.isFinite(opm)) this.opm = opm;
    }
    setFillColorSpace(cs, cmykComps) {
        this.fillColorSpace = cs || 'DeviceRGB';
        this.fillCMYK = (cs === 'DeviceCMYK' && Array.isArray(cmykComps)) ? cmykComps.slice() : null;
        // Default the blend-space capture CMYK to genuine DeviceCMYK; the operator
        // manager overrides it for ICCBased-CMYK scn (4-component) fills.
        this.fillCmykCapture = this.fillCMYK ? this.fillCMYK.slice() : null;
    }
    setStrokeColorSpace(cs, cmykComps) {
        this.strokeColorSpace = cs || 'DeviceRGB';
        this.strokeCMYK = (cs === 'DeviceCMYK' && Array.isArray(cmykComps)) ? cmykComps.slice() : null;
        this.strokeCmykCapture = this.strokeCMYK ? this.strokeCMYK.slice() : null;
    }
    // Overprint compositing for CMYK: source ink accumulates on backdrop ink.
    // §11.7.4.4: OPM=1 (PS model) zero source channels preserve backdrop;
    // OPM=0 (PDF native) zero source channels knock out backdrop to 0.
    // Non-zero channels always accumulate (ink-additive model, capped at 1.0).
    _overprintComposite(isFill) {
        const op = isFill ? this.overprintFill : this.overprint;
        const cs = isFill ? this.fillColorSpace : this.strokeColorSpace;
        const cmyk = isFill ? this.fillCMYK : this.strokeCMYK;
        return !!(op && cs === 'DeviceCMYK' && cmyk);
    }
    // Compute the device-pixel bounding box the current path covers, clamped to
    // the canvas and padded by `pad` device px (for stroke width / anti-aliasing).
    // Overprint compositing only touches pixels the source shape covers, so the
    // getImageData/putImageData round-trip below can be limited to this rect
    // instead of the whole canvas — the per-fill full-canvas readback dominated
    // overprint-heavy CMYK vector pages (hundreds of full-canvas getImageData).
    _overprintDeviceRect(ctx, pad) {
        try {
            if (typeof window !== 'undefined' && window.__KP_OP_BBOX === false) return null;
            const b = this._getPathBounds();
            if (!b) return null;
            const t = ctx.getTransform();
            const xs = [b.x, b.x + b.width], ys = [b.y, b.y + b.height];
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (const x of xs) for (const y of ys) {
                const dx = t.a * x + t.c * y + t.e;
                const dy = t.b * x + t.d * y + t.f;
                if (dx < minX) minX = dx; if (dx > maxX) maxX = dx;
                if (dy < minY) minY = dy; if (dy > maxY) maxY = dy;
            }
            if (!isFinite(minX)) return null;
            const W = ctx.canvas.width, H = ctx.canvas.height;
            const p = Math.max(0, pad || 0);
            const bx = Math.max(0, Math.floor(minX - p));
            const by = Math.max(0, Math.floor(minY - p));
            const bw = Math.min(W, Math.ceil(maxX + p)) - bx;
            const bh = Math.min(H, Math.ceil(maxY + p)) - by;
            if (bw <= 0 || bh <= 0) return null;
            return { bx, by, bw, bh };
        } catch (_) { return null; }
    }
    _doOverprintPixels(w, h, tmpCtx, cmyk, ctx, rect) {
        const sc = cmyk[0], sm = cmyk[1], sy = cmyk[2], sk = cmyk[3];
        const opm = this.opm;
        // Region to composite: the path's device bbox when known, else full canvas.
        const rx = rect ? rect.bx : 0, ry = rect ? rect.by : 0;
        const rw = rect ? rect.bw : w, rh = rect ? rect.bh : h;
        // Colour-manage the result CMYK through the output-intent ICC (same as the
        // non-overprint fill path) so overprinted DeviceCMYK doesn't fall back to the
        // naive conversion (e.g. an overprinting cyan box came out bright cyan instead
        // of the profile's blue). Memoised — a solid fill hits one distinct result.
        // Prefer the gs-matching DeviceCMYK LUT (same conversion the fill path uses) so
        // an overprinted result colour is consistent with non-overprinted fills; fall
        // back to the OutputIntent ICC lookup only if the LUT isn't present.
        const gsFn = (typeof window !== 'undefined' && typeof window.__kpGsCmykToRgb === 'function' && window.__KP_GS_CMYK !== false)
            ? window.__kpGsCmykToRgb : null;
        const iccFn = gsFn || ((typeof window !== 'undefined' && typeof window.__kpCmykIccLookup === 'function')
            ? window.__kpCmykIccLookup : null);
        const iccCache = iccFn ? new Map() : null;
        const cmykToRgbOP = (rc, rm, ry, rk) => {
            if (iccFn) {
                const key = ((Math.round(rc * 63) << 18) | (Math.round(rm * 63) << 12) | (Math.round(ry * 63) << 6) | Math.round(rk * 63)) >>> 0;
                let v = iccCache.get(key);
                if (!v) { v = iccFn(rc, rm, ry, rk); iccCache.set(key, v); }
                return v;
            }
            return [(1 - rc) * (1 - rk), (1 - rm) * (1 - rk), (1 - ry) * (1 - rk)];
        };
        try {
            const srcData = tmpCtx.getImageData(rx, ry, rw, rh);
            const dstData = ctx.getImageData(rx, ry, rw, rh);
            const src = srcData.data, dst = dstData.data;
            for (let i = 0; i < src.length; i += 4) {
                const sa = src[i + 3] / 255;
                if (sa < 0.004) continue;
                // Convert backdrop RGB → approximate CMYK
                const br = dst[i] / 255, bg = dst[i+1] / 255, bb = dst[i+2] / 255;
                const bk = 1 - Math.max(br, bg, bb);
                let bc, bm, by;
                if (bk >= 0.999) {
                    bc = bm = by = 0;
                } else {
                    const s = 1 - bk;
                    bc = Math.max(0, (1 - br - bk) / s);
                    bm = Math.max(0, (1 - bg - bk) / s);
                    by = Math.max(0, (1 - bb - bk) / s);
                }
                // Ink-additive overprint: non-zero source adds to backdrop (cap 1).
                // OPM=1: zero source → preserve backdrop channel.
                // OPM=0: zero source → fade out backdrop (knockout).
                let rc, rm, ry, rk;
                if (opm === 1) {
                    rc = sc > 0 ? Math.min(1, bc + sc * sa) : bc;
                    rm = sm > 0 ? Math.min(1, bm + sm * sa) : bm;
                    ry = sy > 0 ? Math.min(1, by + sy * sa) : by;
                    rk = sk > 0 ? Math.min(1, bk + sk * sa) : bk;
                } else {
                    rc = sc > 0 ? Math.min(1, bc + sc * sa) : bc * (1 - sa);
                    rm = sm > 0 ? Math.min(1, bm + sm * sa) : bm * (1 - sa);
                    ry = sy > 0 ? Math.min(1, by + sy * sa) : by * (1 - sa);
                    rk = sk > 0 ? Math.min(1, bk + sk * sa) : bk * (1 - sa);
                }
                const opr = cmykToRgbOP(rc, rm, ry, rk);
                dst[i]   = Math.round(Math.max(0, Math.min(1, opr[0])) * 255);
                dst[i+1] = Math.round(Math.max(0, Math.min(1, opr[1])) * 255);
                dst[i+2] = Math.round(Math.max(0, Math.min(1, opr[2])) * 255);
                dst[i+3] = Math.round(Math.min(255, dst[i+3] + src[i+3] * (1 - dst[i+3] / 255)));
            }
            ctx.putImageData(dstData, rx, ry);
            return true;
        } catch (_) { return false; }
    }
    _doOverprintFill(rule) {
        const ctx = this.ctx;
        const canvas = ctx.canvas;
        if (!canvas) return false;
        const w = canvas.width, h = canvas.height;
        if (w === 0 || h === 0) return false;
        // Skip pixel-level work for very large canvases (performance guard)
        if (w * h > 4000000) return false;
        const tmp = document.createElement('canvas');
        tmp.width = w; tmp.height = h;
        const tmpCtx = tmp.getContext('2d', { alpha: true });
        if (!tmpCtx) return false;
        const t = ctx.getTransform();
        tmpCtx.setTransform(t);
        tmpCtx.beginPath();
        for (const seg of this.path) {
            if (seg.type === 'move') tmpCtx.moveTo(seg.x, seg.y);
            else if (seg.type === 'line') tmpCtx.lineTo(seg.x, seg.y);
            else if (seg.type === 'curve') tmpCtx.bezierCurveTo(seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3);
            else if (seg.type === 'close') tmpCtx.closePath();
        }
        // Draw with black to get a clean alpha mask (avoid fillStyle color corruption)
        tmpCtx.globalAlpha = this.fillOpacity;
        tmpCtx.fillStyle = '#000000';
        tmpCtx.fill(rule);
        // Pad 2 device px for anti-aliased fill edges.
        const rect = this._overprintDeviceRect(ctx, 2);
        return this._doOverprintPixels(w, h, tmpCtx, this.fillCMYK, ctx, rect);
    }
    _doOverprintStroke() {
        const ctx = this.ctx;
        const canvas = ctx.canvas;
        if (!canvas) return false;
        const w = canvas.width, h = canvas.height;
        if (w === 0 || h === 0 || w * h > 4000000) return false;
        const tmp = document.createElement('canvas');
        tmp.width = w; tmp.height = h;
        const tmpCtx = tmp.getContext('2d', { alpha: true });
        if (!tmpCtx) return false;
        const t = ctx.getTransform();
        tmpCtx.setTransform(t);
        tmpCtx.beginPath();
        for (const seg of this.path) {
            if (seg.type === 'move') tmpCtx.moveTo(seg.x, seg.y);
            else if (seg.type === 'line') tmpCtx.lineTo(seg.x, seg.y);
            else if (seg.type === 'curve') tmpCtx.bezierCurveTo(seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3);
            else if (seg.type === 'close') tmpCtx.closePath();
        }
        tmpCtx.globalAlpha = this.strokeOpacity;
        tmpCtx.strokeStyle = '#000000';
        tmpCtx.lineWidth = this.lineWidth;
        tmpCtx.lineCap = this.lineCap;
        tmpCtx.lineJoin = this.lineJoin;
        tmpCtx.miterLimit = this.miterLimit;
        tmpCtx.setLineDash(this.dash);
        tmpCtx.lineDashOffset = this.dashPhase;
        tmpCtx.stroke();
        // Pad by half the device-space stroke width (+2px AA) so the stroke
        // envelope is fully covered by the composited rect.
        const tt = ctx.getTransform();
        const scale = Math.sqrt(Math.abs(tt.a * tt.d - tt.b * tt.c)) || 1;
        const rect = this._overprintDeviceRect(ctx, (this.lineWidth * scale) / 2 + 2);
        return this._doOverprintPixels(w, h, tmpCtx, this.strokeCMYK, ctx, rect);
    }
    setFlatness(value) {
        // PDF flatness: smaller values mean tighter curve approximation.
        // Keep a practical range to avoid pathological recursion or degenerate output.
        if (!Number.isFinite(value) || value <= 0) {
            this.flatness = 1;
            return;
        }
        this.flatness = Math.min(100, Math.max(0.1, value));
    }
    markClip(rule) {
        this.pendingClipRule = rule;
    }
    moveTo(x, y) {
        this.path.push({ type: 'move', x, y });
        this.cachedPath2D = null;
        this.currentX = x;
        this.currentY = y;
        this.subpathStartX = x;
        this.subpathStartY = y;
        this.hasCurrentPoint = true;
    }
    lineTo(x, y) {
        this.path.push({ type: 'line', x, y });
        this.cachedPath2D = null;
        this.currentX = x;
        this.currentY = y;
        this.hasCurrentPoint = true;
    }
    curveTo(x1, y1, x2, y2, x3, y3) {
        this.path.push({ type: 'curve', x1, y1, x2, y2, x3, y3 });
        this.cachedPath2D = null;
        this.currentX = x3;
        this.currentY = y3;
        this.hasCurrentPoint = true;
    }
    curveToV(x2, y2, x3, y3) {
        // v operator: initial control point is the current point.
        const currentX = this.hasCurrentPoint ? this.currentX : 0;
        const currentY = this.hasCurrentPoint ? this.currentY : 0;
        this.path.push({ type: 'curve', x1: currentX, y1: currentY, x2, y2, x3, y3 });
        this.cachedPath2D = null;
        this.currentX = x3;
        this.currentY = y3;
        this.hasCurrentPoint = true;
    }
    curveToY(x1, y1, x3, y3) {
        // y operator: final control point equals final point (replicated)
        this.path.push({ type: 'curve', x1, y1, x2: x3, y2: y3, x3, y3 });
        this.cachedPath2D = null;
        this.currentX = x3;
        this.currentY = y3;
        this.hasCurrentPoint = true;
    }
    closePath() {
        this.path.push({ type: 'close' });
        this.cachedPath2D = null;
        if (this.hasCurrentPoint) {
            this.currentX = this.subpathStartX;
            this.currentY = this.subpathStartY;
        }
    }
    rect(points) {
        if (!Array.isArray(points) || points.length < 4)
            return;
        this.moveTo(points[0][0], points[0][1]);
        for (let i = 1; i < points.length; i++) {
            this.lineTo(points[i][0], points[i][1]);
        }
        this.closePath();
    }
    fill(rule) {
        if (!this.path.length)
            return;
        this.applyPendingClip();
        // Overprint compositing for CMYK
        if (this._overprintComposite(true)) {
            if (this._doOverprintFill(rule)) {
                this.clearPath();
                return;
            }
        }
        // Check if custom PDF blend mode is needed
        const needsCustomBlend = this.blendMode && this.blendMode !== 'Normal' &&
                                  typeof window !== 'undefined' && window.__pdfBlendModes;
        const meshFill = this.fillPattern && this.fillPattern.meshPatternCanvas;
        if (meshFill) {
            this.drawPath((path2d) => {
                this.ctx.save();
                try {
                    const pattern = this.ctx.createPattern(meshFill, 'no-repeat');
                    if (!pattern) {
                        return;
                    }
                    const t = Array.isArray(this.fillPattern.meshPatternTransform) &&
                        this.fillPattern.meshPatternTransform.length === 6
                        ? this.fillPattern.meshPatternTransform
                        : [1, 0, 0, 1, 0, 0];
                    this.ctx.globalAlpha = this.fillOpacity;
                    this.ctx.setTransform(t[0], t[1], t[2], t[3], t[4], t[5]);
                    this.ctx.fillStyle = pattern;
                    if (path2d) {
                        this.ctx.fill(path2d, rule);
                    }
                    else {
                        this.ctx.fill(rule);
                    }
                } finally {
                    this.ctx.restore();
                }
            });
            this.clearPath();
            return;
        }
        const shadingFill = this.fillPattern && this.fillPattern.shadingCanvas;
        if (shadingFill) {
            this.drawPath((path2d) => {
                this.ctx.save();
                try {
                    this.ctx.globalAlpha = this.fillOpacity;
                    if (path2d) {
                        this.ctx.clip(path2d, rule);
                    }
                    else {
                        this.ctx.clip(rule);
                    }
                    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
                    this.ctx.drawImage(this.fillPattern.shadingCanvas, 0, 0);
                } finally {
                    this.ctx.restore();
                }
            });
            this.clearPath();
            return;
        }
        if (needsCustomBlend) {
            // Render to offscreen canvas then composite with custom PDF blend
            // Get current transform and compute bounding box in device space
            const t = this.ctx.getTransform();
            const corners = [];
            for (const seg of this.path) {
                if (seg.type === 'move' || seg.type === 'line') {
                    const dx = t.a * seg.x + t.c * seg.y + t.e;
                    const dy = t.b * seg.x + t.d * seg.y + t.f;
                    corners.push([dx, dy]);
                } else if (seg.type === 'curve') {
                    const dx1 = t.a * seg.x1 + t.c * seg.y1 + t.e;
                    const dy1 = t.b * seg.x1 + t.d * seg.y1 + t.f;
                    const dx3 = t.a * seg.x3 + t.c * seg.y3 + t.e;
                    const dy3 = t.b * seg.x3 + t.d * seg.y3 + t.f;
                    corners.push([dx1, dy1], [dx3, dy3]);
                }
            }
            if (!corners.length) {
                this.clearPath();
                return;
            }
            const xs = corners.map(p => p[0]);
            const ys = corners.map(p => p[1]);
            const minX = Math.floor(Math.min(...xs));
            const minY = Math.floor(Math.min(...ys));
            const maxX = Math.ceil(Math.max(...xs));
            const maxY = Math.ceil(Math.max(...ys));
            const bw = maxX - minX;
            const bh = maxY - minY;

            const tempCanvas = document.createElement('canvas');
            tempCanvas.width = Math.max(1, bw);
            tempCanvas.height = Math.max(1, bh);
            const tempCtx = tempCanvas.getContext('2d');
            const path2d = this._getPath2D();

            // Apply transform relative to bounding box
            tempCtx.translate(-minX, -minY);
            tempCtx.transform(t.a, t.b, t.c, t.d, t.e, t.f);

            tempCtx.globalAlpha = this.fillOpacity;
            tempCtx.fillStyle = this.fillStyle;
            if (path2d) {
                tempCtx.fill(path2d, rule);
            }
            else {
                tempCtx.beginPath();
                for (const seg of this.path) {
                    if (seg.type === 'move')
                        tempCtx.moveTo(seg.x, seg.y);
                    else if (seg.type === 'line')
                        tempCtx.lineTo(seg.x, seg.y);
                    else if (seg.type === 'curve')
                        tempCtx.bezierCurveTo(seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3);
                    else if (seg.type === 'close')
                        tempCtx.closePath();
                }
                tempCtx.fill(rule);
            }
            window.__pdfBlendModes.applyPdfBlend(this.ctx, tempCanvas, minX, minY, bw, bh, this.blendMode);
        } else {
            this.drawPath((path2d) => {
                const prevAlpha = this.ctx.globalAlpha;
                this.ctx.globalAlpha = this.fillOpacity;
                this.ctx.fillStyle = this.fillStyle;
                try {
                    if (path2d) {
                        this.ctx.fill(path2d, rule);
                    }
                    else {
                        this.ctx.fill(rule);
                    }
                }
                finally {
                    this.ctx.globalAlpha = prevAlpha;
                }
            });
        }
        this._captureCmykFill(rule);
        this.clearPath();
    }
    // Naive DeviceRGB→CMYK (used only when a non-CMYK fill lands in a DeviceCMYK
    // transparency group and we still need approximate CMYK components).
    _cssToCmyk(css) {
        if (typeof css !== 'string') return null;
        const m = css.match(/rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
        if (!m) return null;
        const r = +m[1] / 255, g = +m[2] / 255, b = +m[3] / 255;
        const k = 1 - Math.max(r, g, b);
        if (k >= 1 - 1e-6) return [0, 0, 0, 1];
        const s = 1 - k;
        return [(1 - r - k) / s, (1 - g - k) / s, (1 - b - k) / s, k];
    }
    // Maintain a per-context CMYK backing buffer recording the ACTUAL device CMYK
    // of each fill, so a DeviceCMYK transparency group can later composite separable
    // blend modes on true CMYK components (not RGB-recovered). Only active on pages
    // whose page group blends in DeviceCMYK (window.__kpPageBlendCS), so all other
    // rendering is completely unaffected.
    _captureCmykFill(rule) {
        try {
            const ctx = this.ctx;
            if (!ctx || typeof window === 'undefined' || window.__kpPageBlendCS !== 'DeviceCMYK') return;
            const canvas = ctx.canvas;
            if (!canvas) return;
            const w = canvas.width, h = canvas.height;
            if (!(w > 0 && h > 0) || w * h > 6000000) return;
            let buf = ctx.__kpCmyk;
            if (!buf || buf.w !== w || buf.h !== h) {
                const n = w * h;
                // dx0..dy1 = dirty rect of captured coverage, so downstream merge/composite
                // only touch painted pixels (not the whole canvas) — critical for pages with
                // many transparency groups.
                buf = { w, h, c: new Float32Array(n), m: new Float32Array(n), y: new Float32Array(n), k: new Float32Array(n), a: new Float32Array(n), dx0: Infinity, dy0: Infinity, dx1: -1, dy1: -1 };
                ctx.__kpCmyk = buf;
            }
            // Capture DeviceCMYK OR ICCBased-CMYK fills (4-component; their values
            // map numerically into the DeviceCMYK blend space). Other spaces (RGB,
            // gray) stay uncaptured, so their groups fall back to the RGB composite.
            const cmyk = Array.isArray(this.fillCmykCapture) ? this.fillCmykCapture
                : ((this.fillColorSpace === 'DeviceCMYK' && Array.isArray(this.fillCMYK)) ? this.fillCMYK : null);
            if (!cmyk) return;
            const t = ctx.getTransform();
            // PERFORMANCE: only rasterise + read back the fill's DEVICE bounding box, not
            // the whole page. A full-canvas getImageData + full-page merge PER FILL made
            // complex CMYK-blend pages take minutes. Compute the transformed path bounds.
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            const acc = (x, y) => { const dx = t.a * x + t.c * y + t.e, dy = t.b * x + t.d * y + t.f; if (dx < minX) minX = dx; if (dx > maxX) maxX = dx; if (dy < minY) minY = dy; if (dy > maxY) maxY = dy; };
            for (const seg of this.path) {
                if (seg.type === 'move' || seg.type === 'line') acc(seg.x, seg.y);
                else if (seg.type === 'curve') { acc(seg.x1, seg.y1); acc(seg.x2, seg.y2); acc(seg.x3, seg.y3); }
            }
            if (!(maxX > minX) || !(maxY > minY)) return;
            const bx0 = Math.max(0, Math.floor(minX) - 1), by0 = Math.max(0, Math.floor(minY) - 1);
            const bx1 = Math.min(w, Math.ceil(maxX) + 1), by1 = Math.min(h, Math.ceil(maxY) + 1);
            const bw = bx1 - bx0, bh = by1 - by0;
            if (bw <= 0 || bh <= 0) return;
            if (bx0 < buf.dx0) buf.dx0 = bx0; if (by0 < buf.dy0) buf.dy0 = by0;
            if (bx1 > buf.dx1) buf.dx1 = bx1; if (by1 > buf.dy1) buf.dy1 = by1;
            // Reuse one temp canvas across fills (allocating a full-page canvas per fill is
            // itself expensive). Clear only the bbox region before painting.
            let tmp = buf.__tmp;
            if (!tmp || tmp.width !== w || tmp.height !== h) { tmp = document.createElement('canvas'); tmp.width = w; tmp.height = h; buf.__tmp = tmp; buf.__tctx = tmp.getContext('2d', { willReadFrequently: true }); }
            const tctx = buf.__tctx;
            if (!tctx) return;
            tctx.setTransform(1, 0, 0, 1, 0, 0);
            tctx.clearRect(bx0, by0, bw, bh);
            tctx.setTransform(t.a, t.b, t.c, t.d, t.e, t.f);
            tctx.globalAlpha = this.fillOpacity;
            tctx.fillStyle = '#000';
            const path2d = this._getPath2D && this._getPath2D();
            if (path2d) {
                tctx.fill(path2d, rule);
            } else {
                tctx.beginPath();
                for (const seg of this.path) {
                    if (seg.type === 'move') tctx.moveTo(seg.x, seg.y);
                    else if (seg.type === 'line') tctx.lineTo(seg.x, seg.y);
                    else if (seg.type === 'curve') tctx.bezierCurveTo(seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3);
                    else if (seg.type === 'close') tctx.closePath();
                }
                tctx.fill(rule);
            }
            let cov;
            try { cov = tctx.getImageData(bx0, by0, bw, bh).data; } catch (_) { return; }
            const sc = cmyk[0], sm = cmyk[1], sy = cmyk[2], sk = cmyk[3];
            const bc = buf.c, bm = buf.m, by = buf.y, bk = buf.k, ba = buf.a;
            for (let yy = 0; yy < bh; yy++) {
                const bufRow = (by0 + yy) * w + bx0;
                const covRow = yy * bw * 4 + 3;
                for (let xx = 0; xx < bw; xx++) {
                    const a = cov[covRow + xx * 4] / 255;
                    if (a <= 0) continue;
                    const i = bufRow + xx;
                    const pa = ba[i];
                    const na = a + pa * (1 - a);
                    if (na <= 1e-6) continue;
                    const inv = 1 / na, wB = pa * (1 - a);
                    bc[i] = (sc * a + bc[i] * wB) * inv;
                    bm[i] = (sm * a + bm[i] * wB) * inv;
                    by[i] = (sy * a + by[i] * wB) * inv;
                    bk[i] = (sk * a + bk[i] * wB) * inv;
                    ba[i] = na;
                }
            }
        } catch (_) { /* capture is best-effort */ }
    }
    stroke() {
        if (!this.path.length)
            return;
        this.applyPendingClip();
        if (this._overprintComposite(false)) {
            if (this._doOverprintStroke()) { this.clearPath(); return; }
        }
        const gt = this.graphicsTransform || [1, 0, 0, 1, 0, 0];
        const gtDet = Math.abs(gt[0] * gt[3] - gt[1] * gt[2]);
        const gtSx = Math.hypot(gt[0], gt[1]);
        const gtSy = Math.hypot(gt[2], gt[3]);
        const gtNonUniform = gtSx > 0 && gtSy > 0 && Math.abs(gtSx - gtSy) / Math.max(gtSx, gtSy) > 0.01;
        const extraStrokeScale = gtNonUniform && gtDet > 1e-10 ? Math.sqrt(gtDet) : (gtSx || gtSy || 1);
        const shadingStroke = this.strokePattern && this.strokePattern.shadingCanvas;
        if (shadingStroke) {
            const canvas = this.ctx.canvas;
            const tempCanvas = document.createElement('canvas');
            tempCanvas.width = Math.max(1, canvas ? canvas.width : 1);
            tempCanvas.height = Math.max(1, canvas ? canvas.height : 1);
            const tempCtx = tempCanvas.getContext('2d');
            if (tempCtx) {
                const t = this.ctx.getTransform();
                const shadingCanvas = this.strokePattern.shadingCanvas;
                tempCtx.setTransform(t);
                tempCtx.lineCap = this.lineCap;
                tempCtx.lineJoin = this.lineJoin;
                tempCtx.miterLimit = this.miterLimit;
                tempCtx.lineWidth = this.lineWidth * extraStrokeScale;
                tempCtx.setLineDash(this.dash.map(d => d * extraStrokeScale));
                tempCtx.lineDashOffset = this.dashPhase * extraStrokeScale;
                tempCtx.strokeStyle = '#ffffff';
                const path2d = this._getPath2D();
                if (path2d) {
                    tempCtx.stroke(path2d);
                }
                else {
                    tempCtx.beginPath();
                    for (const seg of this.path) {
                        if (seg.type === 'move')
                            tempCtx.moveTo(seg.x, seg.y);
                        else if (seg.type === 'line')
                            tempCtx.lineTo(seg.x, seg.y);
                        else if (seg.type === 'curve')
                            tempCtx.bezierCurveTo(seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3);
                        else if (seg.type === 'close')
                            tempCtx.closePath();
                    }
                    tempCtx.stroke();
                }
                tempCtx.setTransform(1, 0, 0, 1, 0, 0);
                tempCtx.globalCompositeOperation = 'source-in';
                tempCtx.drawImage(shadingCanvas, 0, 0);
                tempCtx.globalCompositeOperation = 'source-over';
                this.ctx.save();
                try {
                    this.ctx.globalAlpha = this.strokeOpacity;
                    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
                    this.ctx.drawImage(tempCanvas, 0, 0);
                } finally {
                    this.ctx.restore();
                }
                this.clearPath();
                return;
            }
        }
        this.drawPath((path2d) => {
            const prevAlpha = this.ctx.globalAlpha;
            this.ctx.strokeStyle = this.strokeStyle;
            this.ctx.lineCap = this.lineCap;
            this.ctx.lineJoin = this.lineJoin;
            this.ctx.miterLimit = this.miterLimit;

            // Handle non-uniform CTM for stroke metrics (§8.4.3.2)
            const t = this.ctx.getTransform();
            const det = Math.abs(t.a * t.d - t.b * t.c);
            const sx = Math.hypot(t.a, t.b);
            const sy = Math.hypot(t.c, t.d);
            const isNonUniform = sx > 0 && sy > 0 && Math.abs(sx - sy) / Math.max(sx, sy) > 0.01;

            if (isNonUniform && det > 1e-10) {
                // Non-uniform CTM: adjust lineWidth by average scale and reset transform
                const avgScale = Math.sqrt(det);
                this.ctx.lineWidth = this.lineWidth * avgScale * extraStrokeScale;
                // Also adjust dash pattern
                const adjustedDash = this.dash.map(d => d * avgScale * extraStrokeScale);
                this.ctx.setLineDash(adjustedDash);
                this.ctx.lineDashOffset = this.dashPhase * avgScale * extraStrokeScale;
                // Save transform, reset, stroke, restore
                this.ctx.save();
                this.ctx.resetTransform();
                try {
                    this.ctx.globalAlpha = this.strokeOpacity;
                    this._tracePathOnContext(this.ctx);
                    this.ctx.stroke();
                } finally {
                    this.ctx.restore();
                    this.ctx.globalAlpha = prevAlpha;
                }
            } else {
                // Uniform CTM or degenerate: standard stroke
                this.ctx.lineWidth = this.lineWidth * extraStrokeScale;
                this.ctx.setLineDash(this.dash.map(d => d * extraStrokeScale));
                this.ctx.lineDashOffset = this.dashPhase * extraStrokeScale;
                try {
                    this.ctx.globalAlpha = this.strokeOpacity;
                    if (path2d) {
                        this.ctx.stroke(path2d);
                    }
                    else {
                        this.ctx.stroke();
                    }
                } finally {
                    this.ctx.globalAlpha = prevAlpha;
                }
            }
        });
        this.clearPath();
    }
    fillAndStroke(rule) {
        if (!this.path.length)
            return;
        this.applyPendingClip();
        this.drawPath((path2d) => {
            const prevAlpha = this.ctx.globalAlpha;
            this.ctx.fillStyle = this.fillStyle;
            this.ctx.globalAlpha = this.fillOpacity;
            try {
                if (path2d) {
                    this.ctx.fill(path2d, rule);
                }
                else {
                    this.ctx.fill(rule);
                }
            }
            finally {
                this.ctx.globalAlpha = prevAlpha;
            }
        });
        // Capture the FILL's DeviceCMYK into the blend-space buffer (same as fill()) so a
        // `B`/`b` fill+stroke backdrop is available for CMYK transparency-group compositing.
        this._captureCmykFill(rule);
        this.drawPath((path2d) => {
            const prevAlpha = this.ctx.globalAlpha;
            this.ctx.strokeStyle = this.strokeStyle;
            this.ctx.lineCap = this.lineCap;
            this.ctx.lineJoin = this.lineJoin;
            this.ctx.miterLimit = this.miterLimit;

            // Non-uniform CTM stroke adjustment (§8.4.3.2)
            const t = this.ctx.getTransform();
            const det = Math.abs(t.a * t.d - t.b * t.c);
            const sx = Math.hypot(t.a, t.b);
            const sy = Math.hypot(t.c, t.d);
            const isNonUniform = sx > 0 && sy > 0 && Math.abs(sx - sy) / Math.max(sx, sy) > 0.01;

            if (isNonUniform && det > 1e-10) {
                const avgScale = Math.sqrt(det);
                this.ctx.lineWidth = this.lineWidth * avgScale;
                this.ctx.setLineDash(this.dash.map(d => d * avgScale));
                this.ctx.lineDashOffset = this.dashPhase * avgScale;
                this.ctx.save();
                this.ctx.resetTransform();
                try {
                    this.ctx.globalAlpha = this.strokeOpacity;
                    this._tracePathOnContext(this.ctx);
                    this.ctx.stroke();
                } finally {
                    this.ctx.restore();
                    this.ctx.globalAlpha = prevAlpha;
                }
            } else {
                this.ctx.lineWidth = this.lineWidth;
                this.ctx.setLineDash(this.dash);
                this.ctx.lineDashOffset = this.dashPhase;
                try {
                    this.ctx.globalAlpha = this.strokeOpacity;
                    if (path2d) {
                        this.ctx.stroke(path2d);
                    }
                    else {
                        this.ctx.stroke();
                    }
                } finally {
                    this.ctx.globalAlpha = prevAlpha;
                }
            }
        });
        this.clearPath();
    }
    discardPath() {
        this.applyPendingClip();
        this.clearPath();
    }
    applyPendingClip() {
        if (!this.pendingClipRule || !this.path.length)
            return;
        this.drawPath((path2d) => {
            if (path2d) {
                this.ctx.clip(path2d, this.pendingClipRule);
            }
            else {
                this.ctx.clip(this.pendingClipRule);
            }
        });
        this.pendingClipRule = null;
    }
    clearPath() {
        this.path.length = 0;
        this.cachedPath2D = null;
        this.currentX = 0;
        this.currentY = 0;
        this.subpathStartX = 0;
        this.subpathStartY = 0;
        this.hasCurrentPoint = false;
    }
    _shouldUseNativeCurves() {
        return typeof Path2D !== 'undefined' && (!Number.isFinite(this.flatness) || this.flatness >= 0.5);
    }
    _getPath2D() {
        if (!this.path.length || !this._shouldUseNativeCurves())
            return null;
        if (this.cachedPath2D)
            return this.cachedPath2D;
        const path2d = new Path2D();
        for (const seg of this.path) {
            if (seg.type === 'move')
                path2d.moveTo(seg.x, seg.y);
            else if (seg.type === 'line')
                path2d.lineTo(seg.x, seg.y);
            else if (seg.type === 'curve')
                path2d.bezierCurveTo(seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3);
            else if (seg.type === 'close')
                path2d.closePath();
        }
        this.cachedPath2D = path2d;
        return path2d;
    }
    _tracePathOnContext(ctx) {
        ctx.beginPath();
        for (const seg of this.path) {
            if (seg.type === 'move')
                ctx.moveTo(seg.x, seg.y);
            else if (seg.type === 'line')
                ctx.lineTo(seg.x, seg.y);
            else if (seg.type === 'curve')
                ctx.bezierCurveTo(seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3);
            else if (seg.type === 'close')
                ctx.closePath();
        }
    }
    _getPathBounds() {
        if (!this.path.length) return null;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const seg of this.path) {
            if (seg.type === 'move' || seg.type === 'line') {
                minX = Math.min(minX, seg.x);
                minY = Math.min(minY, seg.y);
                maxX = Math.max(maxX, seg.x);
                maxY = Math.max(maxY, seg.y);
            } else if (seg.type === 'curve') {
                minX = Math.min(minX, seg.x1, seg.x2, seg.x3);
                minY = Math.min(minY, seg.y1, seg.y2, seg.y3);
                maxX = Math.max(maxX, seg.x1, seg.x2, seg.x3);
                maxY = Math.max(maxY, seg.y1, seg.y2, seg.y3);
            }
        }
        if (!isFinite(minX)) return null;
        return { x: Math.floor(minX), y: Math.floor(minY), width: Math.ceil(maxX - minX), height: Math.ceil(maxY - minY) };
    }
    drawPath(paint) {
        const ctx = this.ctx;
        try {
            const path2d = this._getPath2D();
            if (!path2d) {
                if (Number.isFinite(this.flatness) && this.flatness > 0 && this.flatness < 0.5) {
                    ctx.beginPath();
                    let currentX = 0;
                    let currentY = 0;
                    let subpathStartX = 0;
                    let subpathStartY = 0;
                    let hasCurrentPoint = false;
                    for (const seg of this.path) {
                        if (seg.type === 'move') {
                            ctx.moveTo(seg.x, seg.y);
                            currentX = seg.x;
                            currentY = seg.y;
                            subpathStartX = seg.x;
                            subpathStartY = seg.y;
                            hasCurrentPoint = true;
                        }
                        else if (seg.type === 'line') {
                            ctx.lineTo(seg.x, seg.y);
                            currentX = seg.x;
                            currentY = seg.y;
                            hasCurrentPoint = true;
                        }
                        else if (seg.type === 'curve') {
                            if (hasCurrentPoint) {
                                this.flattenCubicCurve(ctx, currentX, currentY, seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3, this.flatness, 0);
                            }
                            else {
                                ctx.bezierCurveTo(seg.x1, seg.y1, seg.x2, seg.y2, seg.x3, seg.y3);
                            }
                            currentX = seg.x3;
                            currentY = seg.y3;
                            hasCurrentPoint = true;
                        }
                        else if (seg.type === 'close') {
                            ctx.closePath();
                            currentX = subpathStartX;
                            currentY = subpathStartY;
                        }
                    }
                }
                else {
                    this._tracePathOnContext(ctx);
                }
            }
            paint(path2d);
            pushVectorResult({
                ok: true,
                subsystem: VECTOR_SUBSYSTEM,
                stage: 'draw-path'
            });
        }
        catch (err) {
            pushVectorResult({
                ok: false,
                subsystem: VECTOR_SUBSYSTEM,
                stage: 'draw-path',
                error: (err === null || err === void 0 ? void 0 : err.message) || 'vector drawPath error'
            });
        }
    }
    flattenCubicCurve(ctx, x0, y0, x1, y1, x2, y2, x3, y3, tolerance, depth) {
        if (depth >= 16 || this.isCubicFlatEnough(x0, y0, x1, y1, x2, y2, x3, y3, tolerance)) {
            ctx.lineTo(x3, y3);
            return;
        }
        const x01 = (x0 + x1) * 0.5;
        const y01 = (y0 + y1) * 0.5;
        const x12 = (x1 + x2) * 0.5;
        const y12 = (y1 + y2) * 0.5;
        const x23 = (x2 + x3) * 0.5;
        const y23 = (y2 + y3) * 0.5;
        const x012 = (x01 + x12) * 0.5;
        const y012 = (y01 + y12) * 0.5;
        const x123 = (x12 + x23) * 0.5;
        const y123 = (y12 + y23) * 0.5;
        const x0123 = (x012 + x123) * 0.5;
        const y0123 = (y012 + y123) * 0.5;
        this.flattenCubicCurve(ctx, x0, y0, x01, y01, x012, y012, x0123, y0123, tolerance, depth + 1);
        this.flattenCubicCurve(ctx, x0123, y0123, x123, y123, x23, y23, x3, y3, tolerance, depth + 1);
    }
    isCubicFlatEnough(x0, y0, x1, y1, x2, y2, x3, y3, tolerance) {
        const d1 = this.pointLineDistance(x1, y1, x0, y0, x3, y3);
        const d2 = this.pointLineDistance(x2, y2, x0, y0, x3, y3);
        return Math.max(d1, d2) <= tolerance;
    }
    pointLineDistance(px, py, x0, y0, x1, y1) {
        const dx = x1 - x0;
        const dy = y1 - y0;
        const len = Math.hypot(dx, dy);
        if (len < 1e-9)
            return Math.hypot(px - x0, py - y0);
        return Math.abs(dy * px - dx * py + x1 * y0 - y1 * x0) / len;
    }
    clamp(value) {
        if (!Number.isFinite(value))
            return 1;
        if (value < 0)
            return 0;
        if (value > 1)
            return 1;
        return value;
    }
}
// Expose globally for downstream scripts (e.g., text.js) and Node helpers
if (typeof window !== 'undefined') {
    window.VectorRenderer = VectorRenderer;
}
if (typeof globalThis !== 'undefined') {
    globalThis.VectorRenderer = VectorRenderer;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports.VectorRenderer = VectorRenderer;
}
