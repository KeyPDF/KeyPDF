// PDF Blend Mode Implementation per ISO 32000-1:2008 Section 11.3.5
// Custom pixel-level blending to match PDF specification exactly

(function() {
  'use strict';

  // Blend parser utilities (moved from image-blend.js)
  // Mapping of PDF blend mode names to Canvas globalCompositeOperation values.
  const blendMap = {
    Normal: 'source-over',
    Compatible: 'source-over',
    Multiply: 'multiply',
    Screen: 'screen',
    Overlay: 'overlay',
    Darken: 'darken',
    Lighten: 'lighten',
    ColorDodge: 'color-dodge',
    ColorBurn: 'color-burn',
    HardLight: 'hard-light',
    SoftLight: 'soft-light',
    Difference: 'difference',
    Exclusion: 'exclusion',
    Hue: 'hue',
    Saturation: 'saturation',
    Color: 'color',
    Luminosity: 'luminosity'
  };

  // Extract blend mode token from BM entry; handles name or single-item array.
  function normalizeBlendToken(raw) {
    if (!raw) return null;
    let bm = String(raw || '');
    if (bm.startsWith('[')) {
      const m = bm.match(/\/([A-Za-z0-9._+-]+)/);
      bm = m ? m[1] : bm;
    }
    if (bm.startsWith('/')) bm = bm.slice(1);
    return bm || null;
  }

  function mapBlendModeValue(raw) {
    const token = normalizeBlendToken(raw);
    if (!token) return null;
    return blendMap[token] || null;
  }

  // Parse BM entry from an ExtGState dictionary string.
  function parseBlendModeFromDict(dictStr) {
    if (!dictStr) return null;
    const bmMatch = dictStr.match(/\/BM\s*(\[[^\]]+\]|\/[A-Za-z0-9._+-]+)/);
    if (!bmMatch) return null;
    return mapBlendModeValue(bmMatch[1]);
  }

  // Clamp value to [0, 1] range
  function clamp(v) {
    return Math.max(0, Math.min(1, v));
  }

  // ========== SEPARABLE BLEND MODES ==========
  // These blend modes operate on each color component independently

  function blendNormal(backdrop, source) {
    return source;
  }

  function blendMultiply(backdrop, source) {
    return backdrop * source;
  }

  function blendScreen(backdrop, source) {
    return backdrop + source - backdrop * source;
  }

  function blendOverlay(backdrop, source) {
    if (backdrop <= 0.5) {
      return 2 * backdrop * source;
    } else {
      return 1 - 2 * (1 - backdrop) * (1 - source);
    }
  }

  function blendDarken(backdrop, source) {
    return Math.min(backdrop, source);
  }

  function blendLighten(backdrop, source) {
    return Math.max(backdrop, source);
  }

  // ISO 32000-1 §11.3.5.2 — edge-case order matters (Cb tested BEFORE Cs). These
  // extremes (Cb=0/1, Cs=0/1) are hit constantly in DeviceCMYK ink blending.
  function blendColorDodge(backdrop, source) {
    if (backdrop <= 0) return 0;      // Cb == 0 → 0
    if (source >= 1) return 1;        // Cs == 1 → 1
    return Math.min(1, backdrop / (1 - source));
  }

  function blendColorBurn(backdrop, source) {
    if (backdrop >= 1) return 1;      // Cb == 1 → 1
    if (source <= 0) return 0;        // Cs == 0 → 0
    return 1 - Math.min(1, (1 - backdrop) / source);
  }

  function blendHardLight(backdrop, source) {
    if (source <= 0.5) {
      return 2 * backdrop * source;
    } else {
      return 1 - 2 * (1 - backdrop) * (1 - source);
    }
  }

  function blendSoftLight(backdrop, source) {
    if (source <= 0.5) {
      return backdrop - (1 - 2 * source) * backdrop * (1 - backdrop);
    } else {
      let d;
      if (backdrop <= 0.25) {
        d = ((16 * backdrop - 12) * backdrop + 4) * backdrop;
      } else {
        d = Math.sqrt(backdrop);
      }
      return backdrop + (2 * source - 1) * (d - backdrop);
    }
  }

  function blendDifference(backdrop, source) {
    return Math.abs(backdrop - source);
  }

  function blendExclusion(backdrop, source) {
    return backdrop + source - 2 * backdrop * source;
  }

  // ========== NON-SEPARABLE BLEND MODES ==========
  // These operate on RGB as a unit

  // Helper: RGB to Luminosity
  function luminosity(r, g, b) {
    return 0.3 * r + 0.59 * g + 0.11 * b;
  }

  // Helper: Set luminosity of color (r,g,b) to lum
  function setLuminosity(r, g, b, lum) {
    const d = lum - luminosity(r, g, b);
    let rc = r + d;
    let gc = g + d;
    let bc = b + d;

    const l = luminosity(rc, gc, bc);
    const n = Math.min(rc, gc, bc);
    const x = Math.max(rc, gc, bc);

    if (n < 0) {
      rc = l + ((rc - l) * l) / (l - n);
      gc = l + ((gc - l) * l) / (l - n);
      bc = l + ((bc - l) * l) / (l - n);
    }
    if (x > 1) {
      rc = l + ((rc - l) * (1 - l)) / (x - l);
      gc = l + ((gc - l) * (1 - l)) / (x - l);
      bc = l + ((bc - l) * (1 - l)) / (x - l);
    }

    return [clamp(rc), clamp(gc), clamp(bc)];
  }

  // Helper: Get saturation
  function saturation(r, g, b) {
    return Math.max(r, g, b) - Math.min(r, g, b);
  }

  // Helper: Set saturation
  function setSaturation(r, g, b, sat) {
    let colors = [
      { val: r, idx: 0 },
      { val: g, idx: 1 },
      { val: b, idx: 2 }
    ];
    colors.sort((a, b) => a.val - b.val);

    const min = colors[0];
    const mid = colors[1];
    const max = colors[2];

    if (max.val > min.val) {
      mid.val = ((mid.val - min.val) * sat) / (max.val - min.val);
      max.val = sat;
    } else {
      mid.val = 0;
      max.val = 0;
    }
    min.val = 0;

    const result = [0, 0, 0];
    result[colors[0].idx] = colors[0].val;
    result[colors[1].idx] = colors[1].val;
    result[colors[2].idx] = colors[2].val;

    return result;
  }

  function blendHue(backdropR, backdropG, backdropB, sourceR, sourceG, sourceB) {
    const [r, g, b] = setSaturation(sourceR, sourceG, sourceB, saturation(backdropR, backdropG, backdropB));
    return setLuminosity(r, g, b, luminosity(backdropR, backdropG, backdropB));
  }

  function blendSaturation(backdropR, backdropG, backdropB, sourceR, sourceG, sourceB) {
    const [r, g, b] = setSaturation(backdropR, backdropG, backdropB, saturation(sourceR, sourceG, sourceB));
    return setLuminosity(r, g, b, luminosity(backdropR, backdropG, backdropB));
  }

  function blendColor(backdropR, backdropG, backdropB, sourceR, sourceG, sourceB) {
    return setLuminosity(sourceR, sourceG, sourceB, luminosity(backdropR, backdropG, backdropB));
  }

  function blendLuminosity(backdropR, backdropG, backdropB, sourceR, sourceG, sourceB) {
    return setLuminosity(backdropR, backdropG, backdropB, luminosity(sourceR, sourceG, sourceB));
  }

  // ========== MAIN BLEND FUNCTION ==========

  /**
   * Apply PDF blend mode to source image over backdrop
   * @param {CanvasRenderingContext2D} ctx - The canvas context (contains backdrop)
   * @param {HTMLImageElement|HTMLCanvasElement} sourceImage - The source image to blend
   * @param {number} dx - Destination x
   * @param {number} dy - Destination y
   * @param {number} dw - Destination width
   * @param {number} dh - Destination height
   * @param {string} blendMode - PDF blend mode name (e.g., 'Multiply', 'Screen')
   */
  function applyPdfBlend(ctx, sourceImage, dx, dy, dw, dh, blendMode) {
    // Get backdrop (current canvas content)
    const backdropData = ctx.getImageData(dx, dy, dw, dh);
    const backdrop = backdropData.data;

    // Draw source to temporary canvas
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = dw;
    tempCanvas.height = dh;
    const tempCtx = tempCanvas.getContext('2d');
    tempCtx.drawImage(sourceImage, 0, 0, dw, dh);
    const sourceData = tempCtx.getImageData(0, 0, dw, dh);
    const source = sourceData.data;

    // Result buffer
    const result = ctx.createImageData(dw, dh);
    const out = result.data;

    // Select blend function
    let blendFunc = null;
    let isNonSeparable = false;

    switch (blendMode) {
      case 'Normal': blendFunc = blendNormal; break;
      case 'Multiply': blendFunc = blendMultiply; break;
      case 'Screen': blendFunc = blendScreen; break;
      case 'Overlay': blendFunc = blendOverlay; break;
      case 'Darken': blendFunc = blendDarken; break;
      case 'Lighten': blendFunc = blendLighten; break;
      case 'ColorDodge': blendFunc = blendColorDodge; break;
      case 'ColorBurn': blendFunc = blendColorBurn; break;
      case 'HardLight': blendFunc = blendHardLight; break;
      case 'SoftLight': blendFunc = blendSoftLight; break;
      case 'Difference': blendFunc = blendDifference; break;
      case 'Exclusion': blendFunc = blendExclusion; break;
      case 'Hue':
        blendFunc = blendHue;
        isNonSeparable = true;
        break;
      case 'Saturation':
        blendFunc = blendSaturation;
        isNonSeparable = true;
        break;
      case 'Color':
        blendFunc = blendColor;
        isNonSeparable = true;
        break;
      case 'Luminosity':
        blendFunc = blendLuminosity;
        isNonSeparable = true;
        break;
      default:
        // Unknown blend mode - use source-over
        ctx.putImageData(sourceData, dx, dy);
        return;
    }

    // Blend pixel by pixel
    for (let i = 0; i < backdrop.length; i += 4) {
      // Normalize to [0, 1]
      const br = backdrop[i] / 255;
      const bg = backdrop[i + 1] / 255;
      const bb = backdrop[i + 2] / 255;
      const ba = backdrop[i + 3] / 255;

      const sr = source[i] / 255;
      const sg = source[i + 1] / 255;
      const sb = source[i + 2] / 255;
      const sa = source[i + 3] / 255;

      let cr, cg, cb;

      if (ba <= 0) {
        // No backdrop contribution: blend function should not darken against
        // implicit black; use source color directly.
        cr = sr;
        cg = sg;
        cb = sb;
      } else if (isNonSeparable) {
        // Non-separable blend modes
        [cr, cg, cb] = blendFunc(br, bg, bb, sr, sg, sb);
      } else {
        // Separable blend modes
        cr = blendFunc(br, sr);
        cg = blendFunc(bg, sg);
        cb = blendFunc(bb, sb);
      }

      // Result alpha (source-over)
      const ca = sa + ba * (1 - sa);

      // PDF blend compositing in premultiplied space:
      // Co = (1-ab)*as*Cs + (1-as)*ab*Cb + as*ab*B(Cb, Cs)
      // Convert back to unassociated color by dividing by alpha.
      if (ca > 0) {
        const outRp = ((1 - ba) * sa * sr) + ((1 - sa) * ba * br) + (sa * ba * cr);
        const outGp = ((1 - ba) * sa * sg) + ((1 - sa) * ba * bg) + (sa * ba * cg);
        const outBp = ((1 - ba) * sa * sb) + ((1 - sa) * ba * bb) + (sa * ba * cb);
        out[i] = Math.round(clamp(outRp / ca) * 255);
        out[i + 1] = Math.round(clamp(outGp / ca) * 255);
        out[i + 2] = Math.round(clamp(outBp / ca) * 255);
      } else {
        out[i] = 0;
        out[i + 1] = 0;
        out[i + 2] = 0;
      }
      out[i + 3] = Math.round(ca * 255);
    }

    // Put blended result back
    ctx.putImageData(result, dx, dy);
  }

  const SEPARABLE_BLEND = {
    Multiply: blendMultiply, Screen: blendScreen, Overlay: blendOverlay,
    Darken: blendDarken, Lighten: blendLighten, ColorDodge: blendColorDodge,
    ColorBurn: blendColorBurn, HardLight: blendHardLight, SoftLight: blendSoftLight,
    Difference: blendDifference, Exclusion: blendExclusion
  };
  // Composite a transparency group onto ctx with a SEPARABLE blend evaluated on the
  // TRUE DeviceCMYK components captured during rendering (srcBuf = the group's CMYK
  // buffer, dstBuf = the page's CMYK buffer). a2b converts the blended CMYK back to
  // sRGB for display. This is exact for CMYK content — no RGB round-trip — which is
  // what a DeviceCMYK-blending transparency group requires.
  function applyPdfBlendCmykNative(ctx, srcBuf, dstBuf, blendMode, a2b, groupAlpha) {
    const bf = SEPARABLE_BLEND[blendMode];
    if (!bf || !srcBuf || !dstBuf || typeof a2b !== 'function') return false;
    const w = srcBuf.w, h = srcBuf.h;
    if (dstBuf.w !== w || dstBuf.h !== h) return false;
    const n = w * h;
    const ga = (typeof groupAlpha === 'number' && groupAlpha >= 0 && groupAlpha <= 1) ? groupAlpha : 1;
    const sc = srcBuf.c, sm = srcBuf.m, sy = srcBuf.y, sk = srcBuf.k, sA = srcBuf.a;
    const dc = dstBuf.c, dm = dstBuf.m, dy = dstBuf.y, dk = dstBuf.k, dA = dstBuf.a;
    // If the group captured no DeviceCMYK coverage (e.g. its content is ICCBased/RGB
    // and could not be captured accurately), decline so the caller falls back to the
    // ordinary RGB composite instead of blitting nothing.
    let hasCoverage = false;
    for (let i = 0; i < n; i++) { if (sA[i] > 1e-6) { hasCoverage = true; break; } }
    if (!hasCoverage) return false;
    let img;
    try { img = ctx.getImageData(0, 0, w, h); } catch (_) { return false; }
    const d = img.data;
    const cache = new Map();
    const toRgb = (c, m, y, k) => {
      const key = (((c * 63) | 0) << 18 | ((m * 63) | 0) << 12 | ((y * 63) | 0) << 6 | ((k * 63) | 0)) >>> 0;
      let v = cache.get(key);
      if (!v) { v = a2b(c, m, y, k); cache.set(key, v); }
      return v;
    };
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const sa = sA[i] * ga;
      if (sa <= 1e-6) continue;
      const ba = dA[i];
      // Blended colour in CMYK (source over backdrop with blend where both present).
      let rc, rm, ry, rk;
      if (ba <= 1e-6) { rc = sc[i]; rm = sm[i]; ry = sy[i]; rk = sk[i]; }
      else {
        rc = bf(dc[i], sc[i]); rm = bf(dm[i], sm[i]); ry = bf(dy[i], sy[i]); rk = bf(dk[i], sk[i]);
      }
      const rgb = toRgb(rc, rm, ry, rk);
      // Composite that colour over the current canvas pixel with alpha sa.
      const br = d[p] / 255, bg = d[p + 1] / 255, bb = d[p + 2] / 255, bca = d[p + 3] / 255;
      const outA = sa + bca * (1 - sa);
      if (outA > 0) {
        d[p]     = Math.round(clamp((sa * rgb[0] + bca * (1 - sa) * br) / outA) * 255);
        d[p + 1] = Math.round(clamp((sa * rgb[1] + bca * (1 - sa) * bg) / outA) * 255);
        d[p + 2] = Math.round(clamp((sa * rgb[2] + bca * (1 - sa) * bb) / outA) * 255);
        d[p + 3] = Math.round(outA * 255);
      }
      // Update the page CMYK buffer (blended-over result) for subsequent blends.
      const na = sa + ba * (1 - sa);
      if (na > 1e-6) {
        const wS = (1 - ba) * sa, wB = (1 - sa) * ba, wBl = sa * ba, inv = 1 / na;
        dc[i] = (wS * sc[i] + wB * dc[i] + wBl * rc) * inv;
        dm[i] = (wS * sm[i] + wB * dm[i] + wBl * rm) * inv;
        dy[i] = (wS * sy[i] + wB * dy[i] + wBl * ry) * inv;
        dk[i] = (wS * sk[i] + wB * dk[i] + wBl * rk) * inv;
        dA[i] = na;
      }
    }
    try { ctx.putImageData(img, 0, 0); } catch (_) { return false; }
    return true;
  }

  // Export to global scope
  const api = { applyPdfBlend, applyPdfBlendCmykNative };
  const parserApi = { mapBlendModeValue, parseBlendModeFromDict, normalizeBlendToken };
  if (typeof globalThis !== 'undefined') {
    globalThis.__pdfBlendModes = api;
    globalThis.__pdfBlendParser = parserApi;
  }
  if (typeof window !== 'undefined') {
    window.__pdfBlendModes = api;
    window.__pdfBlendParser = parserApi;
  }
})();
