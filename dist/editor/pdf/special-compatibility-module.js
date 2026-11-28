"use strict";

// ============================================================================
// SpecialCompatibilityModule (SCM)  —  DEAD CODE (kept for possible return)
// ============================================================================
// No longer wired into the save path. All saves go through
// PageRebuilder.rebuildPageUnified (see pdf-saver.js collectRebuiltPages).
// Retained verbatim in case the patch/append-style strategy is needed again.
// ============================================================================
//
// Save strategy for producer-style compatibility:
//   - Preserve the original page content stream for unedited text/graphics.
//   - Delete only the original operator ranges for edited/deleted textboxes.
//   - Append edited replacement text as fresh text objects at the end.
//
// This avoids the full-page text rewrite path for Google Docs / Microsoft Word /
// Acrobat-style PDFs, where unedited text may be stored as per-word positioned
// text objects, TJ arrays, inherited graphics state, or multiple content chunks.

(function () {
  function encodeLatin1(value) {
    const str = String(value || '');
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xFF;
    return out;
  }

  function concatBytes(parts) {
    let total = 0;
    for (const part of parts) total += part && part.length ? part.length : 0;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      if (!part || !part.length) continue;
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  function matMul(A, B) {
    const [a1, b1, c1, d1, e1, f1] = A;
    const [a2, b2, c2, d2, e2, f2] = B;
    return [
      a1 * a2 + b1 * c2,
      a1 * b2 + b1 * d2,
      c1 * a2 + d1 * c2,
      c1 * b2 + d1 * d2,
      e1 * a2 + f1 * c2 + e2,
      e1 * b2 + f1 * d2 + f2
    ];
  }

  function matInverse(M) {
    const [a, b, c, d, e, f] = M;
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-10) return null;
    return [
      d / det,
      -b / det,
      -c / det,
      a / det,
      (c * f - d * e) / det,
      (b * e - a * f) / det
    ];
  }

  function isIdentityMatrix(M) {
    const eps = 1e-6;
    return Math.abs(M[0] - 1) < eps
      && Math.abs(M[1]) < eps
      && Math.abs(M[2]) < eps
      && Math.abs(M[3] - 1) < eps
      && Math.abs(M[4]) < eps
      && Math.abs(M[5]) < eps;
  }

  function computePostCTM(bytes) {
    const internals = window.PageRebuilder && window.PageRebuilder._internals;
    if (!internals || typeof internals.tokenize !== 'function' || typeof internals.groupOperators !== 'function') {
      return [1, 0, 0, 1, 0, 0];
    }
    const tokens = internals.tokenize(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0));
    const groups = internals.groupOperators(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0), tokens);
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    for (const group of groups) {
      if (!group) continue;
      if (group.opName === 'q') {
        stack.push(ctm.slice());
      } else if (group.opName === 'Q') {
        if (stack.length) ctm = stack.pop();
      } else if (group.opName === 'cm') {
        const nums = (group.atoms || [])
          .filter((atom) => atom && atom.k === 'num')
          .map((atom) => Number(atom.v));
        if (nums.length === 6 && nums.every(Number.isFinite)) ctm = matMul(nums, ctm);
      }
    }
    return ctm;
  }

  function normalizeProducer(value) {
    return String(value || '').toLowerCase();
  }

  function detectProducerMode(options) {
    const meta = normalizeProducer(
      (options && (options.producer || options.creator || options.pageDict || options.documentInfo)) || ''
    );
    if (/google|skia|docs/.test(meta)) return 'google-docs';
    if (/microsoft|word|office/.test(meta)) return 'microsoft-word';
    if (/adobe|acrobat|distiller/.test(meta)) return 'adobe-acrobat';
    return 'generic';
  }

  function groupsHaveBalancedTextObjects(groups) {
    let balance = 0;
    for (const raw of Array.isArray(groups) ? groups : []) {
      const parts = String(raw || '').split(/\r?\n/);
      for (const part of parts) {
        const t = part.trim();
        if (t === 'BT') balance++;
        else if (t === 'ET') balance--;
      }
    }
    return balance === 0;
  }

  function escapeLiteralText(text) {
    return String(text || '')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  }

  function lineFontSize(line) {
    const run = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    return Math.max(1, Number(run && run.fontSize) || Number(line && line.height) || 12);
  }

  function lineColor(line) {
    const run = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    const color = String((run && run.color) || '#000000');
    const hex = color.match(/^#?([0-9a-f]{6})$/i);
    if (hex) {
      const n = parseInt(hex[1], 16);
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
    const rgb = color.match(/rgba?\(([^)]+)\)/i);
    if (rgb) {
      const parts = rgb[1].split(',').map((part) => Number(part.trim()));
      if (parts.length >= 3 && parts.every((n, i) => i >= 3 || Number.isFinite(n))) {
        return [parts[0] / 255, parts[1] / 255, parts[2] / 255];
      }
    }
    return [0, 0, 0];
  }

  function appendReplacementBlocks(modifiedLines, options) {
    const blocks = [];
    const pageHeight = Math.max(1, Number(options && (options.pageHeight || options.height)) || 792);
    for (const line of Array.isArray(modifiedLines) ? modifiedLines : []) {
      if (!line || line.__pdfDeletedTextbox === true) continue;
      const text = String(
        typeof line.rebuiltText === 'string' ? line.rebuiltText : (line.text || '')
      ).replace(/\r\n?/g, '\n');
      if (!text.length) continue;
      const fs = lineFontSize(line);
      const x = Number(line.left) || 0;
      const top = Number(line.top) || 0;
      const baselineY = pageHeight - top - fs * 0.78;
      const rgb = lineColor(line);
      const lines = text.split('\n');
      const ops = [
        'BT',
        `${fmt(rgb[0])} ${fmt(rgb[1])} ${fmt(rgb[2])} rg`,
        `/KP1 ${fmt(fs)} Tf`,
        `1 0 0 1 ${fmt(x)} ${fmt(baselineY)} Tm`,
        '0 Tc',
        '0 Tw'
      ];
      const lineHeight = Math.max(fs, Number(line.height) || fs * 1.2);
      for (let i = 0; i < lines.length; i++) {
        if (i > 0) ops.push(`0 ${fmt(-lineHeight)} Td`);
        ops.push(`(${escapeLiteralText(lines[i])}) Tj`);
      }
      ops.push('ET');
      blocks.push(ops.join('\n'));
    }
    if (!blocks.length) return new Uint8Array(0);
    return encodeLatin1('\nq\n' + blocks.join('\n') + '\nQ\n');
  }

  function fmt(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '0';
    return num.toFixed(4).replace(/\.?0+$/, '') || '0';
  }

  function buildMaskBlocks(modifiedLines, options) {
    const pageHeight = Math.max(1, Number(options && (options.pageHeight || options.height)) || 792);
    const blocks = [];
    for (const line of Array.isArray(modifiedLines) ? modifiedLines : []) {
      if (!line) continue;
      const left = Number(line.left);
      const top = Number(line.top);
      const width = Number(line.width);
      const height = Math.max(1, Number(line.height) || 12);
      if (!Number.isFinite(left) || !Number.isFinite(top) || !(width > 0)) continue;
      const padX = 1.5;
      const padY = Math.max(1, height * 0.18);
      const x = left - padX;
      const y = pageHeight - top - height - padY;
      const w = width + padX * 2;
      const h = height + padY * 2;
      blocks.push(`q 1 1 1 rg ${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)} re f Q`);
    }
    return blocks.length ? encodeLatin1('\n' + blocks.join('\n') + '\n') : new Uint8Array(0);
  }

  function redactionRectForLine(line) {
    const rect = line && line.__pdfRedactionRect ? line.__pdfRedactionRect : null;
    const left = Number(rect && rect.left);
    const top = Number(rect && rect.top);
    const width = Number(rect && rect.width);
    const height = Number(rect && rect.height);
    if (Number.isFinite(left) && Number.isFinite(top) && width > 0 && height > 0) {
      return { left, top, width, height };
    }
    const fallbackLeft = Number(line && line.left);
    const fallbackTop = Number(line && line.top);
    const fallbackWidth = Number(line && line.width);
    const fallbackHeight = Math.max(1, Number(line && line.height) || 12);
    if (!Number.isFinite(fallbackLeft) || !Number.isFinite(fallbackTop) || !(fallbackWidth > 0)) return null;
    const padX = Math.max(1, Math.min(4, fallbackHeight * 0.18));
    const padY = Math.max(0.5, Math.min(3, fallbackHeight * 0.14));
    return {
      left: fallbackLeft - padX,
      top: fallbackTop - padY,
      width: fallbackWidth + padX * 2,
      height: fallbackHeight + padY * 2
    };
  }

  function buildRedactionBlocks(modifiedLines, options) {
    const pageHeight = Math.max(1, Number(options && (options.pageHeight || options.height)) || 792);
    const blocks = [];
    const pushRect = (rect) => {
      if (!rect || !(Number(rect.width) > 0) || !(Number(rect.height) > 0)) return;
      const y = pageHeight - Number(rect.top) - Number(rect.height);
      blocks.push(`q 0 0 0 rg ${fmt(rect.left)} ${fmt(y)} ${fmt(rect.width)} ${fmt(rect.height)} re f Q`);
    };
    for (const line of Array.isArray(modifiedLines) ? modifiedLines : []) {
      if (!line) continue;
      // Partial redactions: only the selected character region is blacked.
      (Array.isArray(line.__pdfPartialRedactionRects) ? line.__pdfPartialRedactionRects : []).forEach(pushRect);
      if (line.__pdfRedactedTextbox !== true) continue;
      pushRect(redactionRectForLine(line));
    }
    return blocks.length ? encodeLatin1('\n' + blocks.join('\n') + '\n') : new Uint8Array(0);
  }

  function transformPoint(M, x, y) {
    return [
      x * M[0] + y * M[2] + M[4],
      x * M[1] + y * M[3] + M[5]
    ];
  }

  function groupNums(group) {
    return (group && Array.isArray(group.atoms) ? group.atoms : [])
      .filter((atom) => atom && atom.k === 'num')
      .map((atom) => Number(atom.v))
      .filter(Number.isFinite);
  }

  function lineHitForTextPoint(line, pageX, baselineFromTop, fontPx) {
    if (!line) return false;
    const left = Number(line.left);
    const top = Number(line.top);
    const width = Number(line.width);
    const height = Math.max(1, Number(line.height) || fontPx || 12);
    if (!Number.isFinite(left) || !Number.isFinite(top) || !(width > 0)) return false;
    const padX = Math.max(8, Math.min(36, height * 0.35));
    const padTop = Math.max(12, height * 0.75);
    const padBottom = Math.max(16, height * 0.45);
    return pageX >= left - padX
      && pageX <= left + width + padX
      && baselineFromTop >= top - padTop
      && baselineFromTop <= top + height + padBottom;
  }

  function applyByteEdits(srcBytes, edits) {
    const editsSorted = (Array.isArray(edits) ? edits : [])
      .filter((edit) => edit && edit.byteEnd > edit.byteStart)
      .sort((a, b) => a.byteStart - b.byteStart);
    if (!editsSorted.length) return null;
    const merged = [];
    for (const edit of editsSorted) {
      const last = merged[merged.length - 1];
      if (last && edit.byteStart <= last.byteEnd) {
        last.byteEnd = Math.max(last.byteEnd, edit.byteEnd);
      } else {
        merged.push({ byteStart: edit.byteStart, byteEnd: edit.byteEnd });
      }
    }
    let total = 0;
    let prev = 0;
    for (const edit of merged) {
      total += Math.max(0, edit.byteStart - prev);
      prev = Math.max(prev, edit.byteEnd);
    }
    total += Math.max(0, srcBytes.length - prev);
    const out = new Uint8Array(total);
    let outPos = 0;
    prev = 0;
    for (const edit of merged) {
      const span = Math.max(0, edit.byteStart - prev);
      if (span > 0) {
        out.set(srcBytes.subarray(prev, edit.byteStart), outPos);
        outPos += span;
      }
      prev = Math.max(prev, edit.byteEnd);
    }
    if (prev < srcBytes.length) out.set(srcBytes.subarray(prev), outPos);
    return out;
  }

  function decodeLatin1(bytes, start, end) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    const from = Math.max(0, Number(start) || 0);
    const to = Math.min(src.length, Number(end) || src.length);
    let out = '';
    for (let i = from; i < to; i++) out += String.fromCharCode(src[i]);
    return out;
  }

  function explodeOperatorGroupStrings(groups) {
    const internals = window.PageRebuilder && window.PageRebuilder._internals;
    if (!internals || typeof internals.tokenize !== 'function' || typeof internals.groupOperators !== 'function') {
      return Array.isArray(groups) ? groups.slice() : [];
    }
    const out = [];
    for (const raw of Array.isArray(groups) ? groups : []) {
      const text = String(raw || '');
      if (!text.trim()) continue;
      try {
        const bytes = encodeLatin1(text);
        const tokens = internals.tokenize(bytes);
        const parsed = internals.groupOperators(bytes, tokens);
        if (parsed.length > 1) {
          for (const group of parsed) {
            if (!group || group.isInlineImage) continue;
            out.push(decodeLatin1(bytes, group.byteStart, group.byteEnd));
          }
          continue;
        }
      } catch (_) {}
      out.push(text);
    }
    return out;
  }

  function rebuildContentStreamQuietly(originalBytes, modifiedLines) {
    const originalWarn = console && console.warn;
    if (typeof originalWarn !== 'function') {
      return window.PageRebuilder.rebuildContentStream(originalBytes, modifiedLines);
    }
    console.warn = function (...args) {
      const msg = args.map((arg) => String(arg)).join(' ');
      if (msg.includes('[PageRebuilder] line') && msg.includes('has no matched original groups')) return;
      originalWarn.apply(console, args);
    };
    try {
      return window.PageRebuilder.rebuildContentStream(originalBytes, modifiedLines);
    } finally {
      console.warn = originalWarn;
    }
  }

  function textShowCount(bytes) {
    const text = bytes instanceof Uint8Array ? decodeLatin1(bytes) : String(bytes || '');
    return (text.match(/(?:\bTj\b|\bTJ\b|(?<!\S)['"](?!\S))/g) || []).length;
  }

  function preservesEnoughText(originalBytes, candidateBytes) {
    const originalCount = textShowCount(originalBytes);
    if (originalCount <= 0) return true;
    const candidateCount = textShowCount(candidateBytes);
    const minAllowed = originalCount >= 6 ? Math.max(1, Math.floor(originalCount * 0.5)) : 1;
    if (candidateCount < minAllowed) {
      console.warn(`[SCM] Rejecting text deletion candidate that keeps only ${candidateCount}/${originalCount} text-show operators`);
      return false;
    }
    return true;
  }

  function deleteTextObjectsByGeometry(originalBytes, modifiedLines, options) {
    const internals = window.PageRebuilder && window.PageRebuilder._internals;
    if (!internals || typeof internals.tokenize !== 'function' || typeof internals.groupOperators !== 'function') {
      return null;
    }
    const bytes = originalBytes instanceof Uint8Array ? originalBytes : new Uint8Array(originalBytes || 0);
    const pageHeight = Math.max(1, Number(options && (options.pageHeight || options.height)) || 792);
    const lines = (Array.isArray(modifiedLines) ? modifiedLines : []).filter(Boolean);
    if (!lines.length) return null;
    const tokens = internals.tokenize(bytes);
    const groups = internals.groupOperators(bytes, tokens);
    const edits = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    let textObject = null;

    for (const group of groups) {
      if (!group) continue;
      const op = group.opName || '';
      if (!textObject) {
        if (op === 'q') {
          stack.push(ctm.slice());
        } else if (op === 'Q') {
          if (stack.length) ctm = stack.pop();
        } else if (op === 'cm') {
          const nums = groupNums(group);
          if (nums.length === 6) ctm = matMul(nums, ctm);
        } else if (op === 'BT') {
          textObject = {
            byteStart: group.byteStart,
            byteEnd: group.byteEnd,
            ctm: ctm.slice(),
            tm: [1, 0, 0, 1, 0, 0],
            fontSize: 12,
            hit: false
          };
        }
        continue;
      }

      textObject.byteEnd = group.byteEnd;
      if (op === 'Tf') {
        const nums = groupNums(group);
        if (nums.length) textObject.fontSize = Math.max(1, nums[nums.length - 1]);
      } else if (op === 'Tm') {
        const nums = groupNums(group);
        if (nums.length === 6) textObject.tm = nums.slice();
      } else if (op === 'Td' || op === 'TD') {
        const nums = groupNums(group);
        if (nums.length >= 2) {
          textObject.tm = matMul([1, 0, 0, 1, nums[0], nums[1]], textObject.tm);
        }
      } else if (op === 'T*') {
        textObject.tm = matMul([1, 0, 0, 1, 0, -textObject.fontSize * 1.2], textObject.tm);
      }

      if (/^(?:Tj|TJ|'|")$/.test(op)) {
        const combined = matMul(textObject.tm, textObject.ctm);
        const point = transformPoint(combined, 0, 0);
        const scaleX = Math.hypot(combined[0], combined[1]) || 1;
        const fontPx = Math.max(1, textObject.fontSize * scaleX);
        const baselineFromTop = pageHeight - point[1];
        if (lines.some((line) => lineHitForTextPoint(line, point[0], baselineFromTop, fontPx))) {
          textObject.hit = true;
        }
      }

      if (op === 'ET') {
        if (textObject.hit) {
          edits.push({ byteStart: textObject.byteStart, byteEnd: textObject.byteEnd });
        }
        textObject = null;
      }
    }

    const out = applyByteEdits(bytes, edits);
    if (!(out instanceof Uint8Array)) return null;
    return preservesEnoughText(bytes, out) ? out : null;
  }

  function deleteOriginalTextRanges(originalBytes, modifiedLines, options) {
    if (!window.PageRebuilder || typeof window.PageRebuilder.rebuildContentStream !== 'function') {
      return null;
    }
    let current = originalBytes instanceof Uint8Array ? originalBytes : new Uint8Array(originalBytes || 0);
    let patchedCount = 0;
    let hadMatchFailure = false;
    for (const line of Array.isArray(modifiedLines) ? modifiedLines : []) {
      if (!line || !Array.isArray(line.operatorGroups) || !line.operatorGroups.length) continue;
      const operatorGroups = explodeOperatorGroupStrings(line.operatorGroups);
      if (!operatorGroups.length) continue;
      const deleteLine = Object.assign({}, line, {
        __pdfDeletedTextbox: true,
        operatorGroups,
        rebuiltOperatorGroups: ['BT', 'ET']
      });
      const next = rebuildContentStreamQuietly(current, [deleteLine]);
      if (!(next instanceof Uint8Array)) {
        hadMatchFailure = true;
        break;
      }
      if (!preservesEnoughText(originalBytes, next)) {
        hadMatchFailure = true;
        break;
      }
      current = next;
      patchedCount++;
    }
    if (!hadMatchFailure && patchedCount) return { bytes: current, method: 'patch' };
    const geometric = deleteTextObjectsByGeometry(originalBytes, modifiedLines, options);
    if (geometric instanceof Uint8Array) return { bytes: geometric, method: 'geometry' };
    if (hadMatchFailure) console.warn('[SCM] Could not delete original text ranges by exact or geometric match');
    return null;
  }

  function rebuildPage(originalBytes, modifiedLines, options) {
    const source = originalBytes instanceof Uint8Array ? originalBytes : new Uint8Array(originalBytes || 0);
    if (!Array.isArray(modifiedLines) || !modifiedLines.length) return source;
    const patchedOriginal = deleteOriginalTextRanges(source, modifiedLines, options);
    const appendBytes = appendReplacementBlocks(modifiedLines, options);
    const redactionBytes = buildRedactionBlocks(modifiedLines, options);
    const hasRedactions = redactionBytes.length > 0;
    const usedMaskFallback = !(patchedOriginal && patchedOriginal.bytes instanceof Uint8Array);
    if (hasRedactions && usedMaskFallback) return null;
    const baseBytes = usedMaskFallback ? source : patchedOriginal.bytes;
    const maskBytes = usedMaskFallback ? buildMaskBlocks(modifiedLines, options) : new Uint8Array(0);
    const finalCTM = computePostCTM(baseBytes);
    const inv = !isIdentityMatrix(finalCTM) ? matInverse(finalCTM) : null;
    const correctionBytes = inv
      ? encodeLatin1(`\nq\n${inv.map(fmt).join(' ')} cm\n`)
      : (maskBytes.length || appendBytes.length || redactionBytes.length ? encodeLatin1('\nq\n') : new Uint8Array(0));
    const correctionEndBytes = correctionBytes.length ? encodeLatin1('\nQ\n') : new Uint8Array(0);
    const rebuilt = (maskBytes.length || appendBytes.length || redactionBytes.length)
      ? concatBytes([baseBytes, correctionBytes, maskBytes, appendBytes, redactionBytes, correctionEndBytes])
      : baseBytes;
    return {
      bytes: rebuilt,
      mode: detectProducerMode(options) + (usedMaskFallback ? ':mask' : `:${patchedOriginal.method || 'patch'}`),
      changed: rebuilt.length !== source.length || appendBytes.length > 0
    };
  }

  const api = {
    rebuildPage,
    _internals: {
      appendReplacementBlocks,
      buildMaskBlocks,
      computePostCTM,
      deleteTextObjectsByGeometry,
      deleteOriginalTextRanges,
      detectProducerMode
    }
  };

  if (typeof window !== 'undefined') window.SpecialCompatibilityModule = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
