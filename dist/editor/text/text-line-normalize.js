// Shared geometry-only line/word normalization.
//
// Layout recognition must depend on the FINAL GLYPH GEOMETRY (x, y, advance,
// fontSize) and unicode text only — never on how a given PDF engine happened to
// author the content stream (per-glyph vs per-word vs per-line Tj/TJ, real
// spaces vs positioning jumps, CID/Type0 vs simple fonts, font-object
// subsetting, reading order). Otherwise the same visual document exported by
// Google Docs vs MS Word vs LibreOffice gets recognized as a different editable
// layout.
//
// This module is the single source of truth for the tolerances + gap rules used
// by all three recognition consumers:
//   - converter   : pdf-to-maker.js flushTextFragmentsToPDFMaker (builds the edit model)
//   - edit path   : json-page-editor.js groupLines (builds editable textboxes)
//   - canvas/view : text.js buildStableTextLineObjects (selection / search / highlight)
//
// All thresholds are font-size-relative so per-engine baseline rounding/jitter
// and resolution differences do not change the recognized result.
(function (root) {
  'use strict';

  // Two glyphs/runs belong to the same text line when their baselines (PDF y)
  // are within this tolerance. Real text leading is >= ~1.0x the font size, so a
  // tolerance of 0.4x never merges adjacent lines, while being loose enough to
  // absorb baseline jitter and pull raised/lowered inline glyphs into the line.
  function baselineTolerance(fontSize) {
    var fs = Number(fontSize);
    if (!Number.isFinite(fs) || fs <= 0) fs = 12;
    return Math.max(1.5, fs * 0.4);
  }

  // Median positive x-advance between consecutive glyph fragments on a line.
  // This is the engine-invariant estimate of the font's "natural" inter-glyph
  // step, used to derive the space / break thresholds below.
  function medianGap(xDeltas, fontSize) {
    var deltas = [];
    for (var i = 0; i < xDeltas.length; i++) {
      var d = Number(xDeltas[i]);
      if (Number.isFinite(d) && d > 0.25) deltas.push(d);
    }
    if (!deltas.length) {
      var fs = Number(fontSize);
      return Math.max(1, (Number.isFinite(fs) && fs > 0 ? fs : 12) * 0.5);
    }
    deltas.sort(function (a, b) { return a - b; });
    return deltas[Math.floor(deltas.length / 2)];
  }

  // Gap thresholds for splitting a baseline-aligned run of glyphs into words and
  // separate runs. normalGap is medianGap(...) for the line.
  //   gap > spaceThreshold  -> insert word space(s)
  //   gap > breakThreshold  -> start a new run entirely (column/cell/large gap)
  function gapThresholds(normalGap, fontSize) {
    var fs = Number(fontSize);
    if (!Number.isFinite(fs) || fs <= 0) fs = 12;
    var n = Number(normalGap);
    if (!Number.isFinite(n) || n <= 0) n = Math.max(1, fs * 0.5);
    return {
      normalGap: n,
      spaceThreshold: Math.max(fs * 0.3, n * 1.8),
      breakThreshold: Math.max(fs * 2.5, n * 8)
    };
  }

  // A reconstructed word gap is always a SINGLE space, matching the edit path's
  // joinRunsWithGaps (one space per positive gap). Justification stretches the
  // one real space arbitrarily wide, so gap magnitude must NOT be turned into a
  // space count — doing so produced "facilisis      rhoncus" on justified text.
  // Genuine repeated spaces are encoded as literal space chars in the source and
  // ride along in the fragment text, so they are never lost by this collapse.
  // Tab/column-sized gaps are handled upstream by breakThreshold (a new run),
  // not here.
  function spacesForGap(gap, normalGap) {
    return 1;
  }

  // Elements sharing a baseline are not necessarily one line: headers, footers
  // and table rows place words on opposite sides at the same y. Split only where
  // the horizontal jump between consecutive elements is far beyond a plausible
  // justified word gap. Word/book PDFs often stretch spaces aggressively; a low
  // threshold shreds normal prose into multiple editable textboxes.
  function sameBaselineSplitGap(fontSize) {
    var fs = Number(fontSize);
    if (!Number.isFinite(fs) || fs <= 0) fs = 12;
    return fs * 10.0;
  }

  var api = {
    baselineTolerance: baselineTolerance,
    medianGap: medianGap,
    gapThresholds: gapThresholds,
    spacesForGap: spacesForGap,
    sameBaselineSplitGap: sameBaselineSplitGap
  };

  if (root && typeof root === 'object') root.__pdfLineNormalize = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
