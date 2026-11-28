"use strict";

// ============================================================================
// PdfSaver — orchestrate text-edit save back into the original PDF
// ============================================================================
//
// Save model
//   1.  Patch the original stream for pages with ordinary textbox edits:
//         - replace only matched edited text operators
//         - preserve all unedited page bytes and resources verbatim.
//
//   2.  Use full-page reconstruction only for redactions. Redaction must
//       remove source text rather than leave extractable content underneath.
//
//   3.  Serialize through the compact writer when it can resolve the edited
//       page, with an incremental-update fallback for object-stream pages the
//       writer cannot materialize.

(function () {

  // ── DOM scanning ─────────────────────────────────────────────────────────

  function getPageContainers() {
    const root = document.getElementById('outputContainer');
    if (!root) return [];
    if (Array.isArray(root.__pdfTextLines) && root.__pdfTextLines.length) return [root];
    const kids = Array.from(root.querySelectorAll('.pdf-page'));
    const withLines = kids.filter(k => Array.isArray(k.__pdfTextLines) && k.__pdfTextLines.length);
    return withLines.length ? withLines : (root ? [root] : []);
  }

  function getModifiedLinesForContainer(container) {
    const out = [];
    if (!container || !Array.isArray(container.__pdfTextLines)) return out;
    for (const line of container.__pdfTextLines) {
      if (line && line.__pdfDeletedTextbox === true) {
        out.push(line);
      } else if (line && Array.isArray(line.__pdfPartialRedactionRects) && line.__pdfPartialRedactionRects.length > 0) {
        out.push(line);
      } else if (Array.isArray(line.rebuiltOperatorGroups) && line.rebuiltOperatorGroups.length > 0) {
        out.push(line);
      }
    }
    return out;
  }

  function linePatchSourceGroups(line) {
    return []
      .concat(Array.isArray(line && line.__originalOperatorGroupsForRebuild) ? line.__originalOperatorGroupsForRebuild : [])
      .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : []);
  }

  function lineHasPatchSource(line) {
    return linePatchSourceGroups(line).some((op) => typeof op === 'string' && /\b(?:Tj|TJ|'|")\s*$/.test(op.trim()));
  }

  function lineSaveText(line) {
    return String((line && typeof line.rebuiltText === 'string' ? line.rebuiltText : line && line.text) || '');
  }

  function modifiedLineGroups(container, modified) {
    const modifiedSet = new Set((modified || []).filter(Boolean).map((line) => String(line.id)));
    const groups = [];
    if (!modifiedSet.size) return groups;
    if (typeof window !== 'undefined' && typeof window.__pdfGroupAdjacentTextLines === 'function') {
      try {
        const editorGroups = window.__pdfGroupAdjacentTextLines(container.__pdfTextLines);
        if (Array.isArray(editorGroups)) {
          for (const group of editorGroups) {
            const members = (Array.isArray(group) ? group : []).filter((line) => line && modifiedSet.has(String(line.id)));
            if (members.length > 1) groups.push(members);
          }
        }
      } catch (_) {}
    }
    const seen = new Set(groups.flat().map((line) => String(line.id)));
    const byExplicitGroup = new Map();
    for (const line of modified || []) {
      if (!line || seen.has(String(line.id)) || !line.__textboxEditGroupId) continue;
      const key = String(line.__textboxEditGroupId);
      if (!byExplicitGroup.has(key)) byExplicitGroup.set(key, []);
      byExplicitGroup.get(key).push(line);
    }
    for (const group of byExplicitGroup.values()) {
      if (group.length > 1) groups.push(group);
    }
    return groups;
  }

  function medianNumber(values, fallback) {
    const nums = (Array.isArray(values) ? values : [])
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    if (!nums.length) return fallback;
    const mid = Math.floor(nums.length / 2);
    return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) * 0.5;
  }

  function canCoalesceAsFlowParagraph(lines) {
    const ordered = (Array.isArray(lines) ? lines : [])
      .filter((line) => line)
      .slice()
      .sort((a, b) => {
        const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
        if (Math.abs(dy) > 0.5) return dy;
        return (Number(a.left) || 0) - (Number(b.left) || 0);
      });
    if (ordered.length < 2) return false;
    const fontSizes = ordered.map((line) => {
      const run = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
      return Math.max(1, Number(run && run.fontSize) || Number(line.height) || 12);
    });
    const medianFont = medianNumber(fontSizes, 12);
    const lefts = ordered.map((line) => Number(line.left) || 0);
    const rights = ordered.map((line) => (Number(line.left) || 0) + Math.max(0, Number(line.width) || 0));
    const widths = ordered.map((line) => Math.max(0, Number(line.width) || 0));
    const maxLeft = Math.max(...lefts);
    const maxRight = Math.max(...rights);
    const medianWidth = medianNumber(widths.filter((width) => width > 0), 0);
    const body = ordered.length > 1 ? ordered.slice(0, -1) : ordered;
    const anchorLeft = medianNumber(body.map((line) => Number(line.left) || 0), Math.min(...lefts));
    const leftTol = Math.max(8, medianFont * 1.5);
    const indentedBodyLines = body.filter((line) => Math.abs((Number(line.left) || 0) - anchorLeft) > leftTol).length;
    if (indentedBodyLines > Math.max(1, Math.floor(body.length * 0.2))) return false;
    const shortBodyLines = body.filter((line) => {
      const width = Math.max(0, Number(line.width) || 0);
      return medianWidth > 0 && width < medianWidth * 0.68;
    }).length;
    if (shortBodyLines > Math.max(0, Math.floor(body.length * 0.2))) return false;
    if (maxLeft - Math.min(...lefts) > Math.max(36, medianFont * 4) && maxRight - Math.min(...lefts) > medianWidth * 1.2) return false;
    const baselines = ordered.map((line) => Number(line.top) || 0);
    const steps = [];
    for (let i = 1; i < baselines.length; i++) {
      const step = baselines[i] - baselines[i - 1];
      if (Number.isFinite(step) && step > 0) steps.push(step);
    }
    if (steps.length >= 2) {
      const medianStep = medianNumber(steps, 0);
      if (medianStep > 0) {
        const maxStep = Math.max(...steps);
        const irregular = steps.filter((step) => Math.abs(step - medianStep) > Math.max(2, medianStep * 0.35)).length;
        if (irregular > 0 || maxStep > medianStep * 1.45) return false;
      }
    }
    const alignments = new Set(ordered.map((line) => String(line.__pdfTextAlign || line.alignment || '').toLowerCase()).filter(Boolean));
    if (alignments.size > 1 && !(alignments.size === 2 && alignments.has('justify') && alignments.has('left'))) return false;
    return true;
  }

  function coalesceModifiedVisualLines(container, modified) {
    if (!container || !Array.isArray(modified) || modified.length < 2) return modified;
    const skipIds = new Set();
    for (const group of modifiedLineGroups(container, modified)) {
      const members = group
        .filter((line) => line && Array.isArray(line.rebuiltOperatorGroups) && line.rebuiltOperatorGroups.length)
        .sort((a, b) => {
          const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
          if (Math.abs(dy) > 0.5) return dy;
          return (Number(a.left) || 0) - (Number(b.left) || 0);
      });
      if (members.length < 2) continue;
      if (!canCoalesceAsFlowParagraph(members)) continue;
      const primary = members.find(lineHasPatchSource) || members[0];
      if (!primary || typeof container.__pdfRebuildTextboxOperators !== 'function') continue;
      const ordered = members.slice().sort((a, b) => {
        const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
        if (Math.abs(dy) > 0.5) return dy;
        return (Number(a.left) || 0) - (Number(b.left) || 0);
      });
      const combinedText = ordered.map(lineSaveText).join('\n');
      const primaryRun = Array.isArray(primary.runs) && primary.runs.length ? primary.runs[0] : null;
      const fontSize = Math.max(1, Number(primaryRun && primaryRun.fontSize) || Number(primary.height) || 12);
      const next = ordered.find((line) => line !== primary && Number.isFinite(Number(line.top)));
      const topDelta = next ? Math.abs((Number(next.top) || 0) - (Number(primary.top) || 0)) : 0;
      const lh = topDelta > 0 ? topDelta / fontSize : Number(primary.__pdfLineHeightMultiplier);
      container.__pdfRebuildTextboxOperators(primary.id, combinedText, {
        hasHardLineBreaks: true,
        lineHeightMultiplier: Number.isFinite(lh) && lh > 0 ? lh : undefined,
        textAlign: primary.__pdfTextAlign || primary.alignment || undefined,
        fitWidth: Number(primary.__pdfFitWidth) || undefined
      });
      for (const line of members) {
        if (line === primary) continue;
        line.rebuiltOperatorGroups = [];
        line.rebuiltText = lineSaveText(line);
        skipIds.add(String(line.id));
      }
    }
    const filtered = modified.filter((line) => line && !skipIds.has(String(line.id)));
    // Build a map from primary ID → sorted deletion-only clones of the non-primary
    // members.  Each clone is inserted immediately AFTER its primary in the result
    // so that rebuildContentStream processes them while cursor is still just past
    // the primary's ET — before cursor advances past the members' byte positions.
    const deletionCloneMap = new Map();
    for (const group of modifiedLineGroups(container, modified)) {
      const nonPrimaries = group
        .filter((line) => line && skipIds.has(String(line.id)))
        .sort((a, b) => {
          const dy = (Number(a.top) || 0) - (Number(b.top) || 0);
          if (Math.abs(dy) > 0.5) return dy;
          return (Number(a.left) || 0) - (Number(b.left) || 0);
        });
      if (!nonPrimaries.length) continue;
      const primaryInFiltered = filtered.find((line) =>
        line && group.includes(line) && !skipIds.has(String(line.id))
      );
      if (!primaryInFiltered) continue;
      const clones = nonPrimaries
        .filter((line) => Array.isArray(line.operatorGroups) && line.operatorGroups.length)
        .map((line) => Object.assign({}, line, {
          operatorGroups: line.operatorGroups.slice(),
          rebuiltOperatorGroups: [],
          __pdfDeletedTextbox: true
        }));
      if (clones.length) deletionCloneMap.set(String(primaryInFiltered.id), clones);
    }
    const result = [];
    for (const line of filtered) {
      result.push(line);
      const clones = deletionCloneMap.get(String(line && line.id));
      if (clones) result.push(...clones);
    }
    return result;
  }

  function pageObjNumFromContainer(container) {
    const pd = container && container.__pdfPageData;
    const pageKey = (pd && pd.pageKey) ||
                    (container && container.dataset && container.dataset.pageKey) || '';
    const num = parseInt(String(pageKey).split(/\s+/)[0], 10);
    return Number.isFinite(num) && num > 0 ? num : 0;
  }

  function pageGenFromContainer(container) {
    const pd = container && container.__pdfPageData;
    const pageKey = (pd && pd.pageKey) ||
                    (container && container.dataset && container.dataset.pageKey) || '';
    const parts = String(pageKey).split(/\s+/);
    const gen = parseInt(parts[1], 10);
    return Number.isFinite(gen) && gen >= 0 ? gen : 0;
  }

  // Source-of-truth bytes for a page's content stream.
  function pageContentBytes(container) {
    const pd = container && container.__pdfPageData;
    if (!pd) return null;
    if (pd.contentBytes instanceof Uint8Array && pd.contentBytes.length) return pd.contentBytes;
    if (typeof pd.content === 'string' && pd.content.length) {
      const out = new Uint8Array(pd.content.length);
      for (let i = 0; i < pd.content.length; i++) out[i] = pd.content.charCodeAt(i) & 0xFF;
      return out;
    }
    return null;
  }

  function positiveNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  function parseMediaBoxSize(pageDict) {
    const m = String(pageDict || '').match(/\/(?:MediaBox|CropBox)\s*\[\s*([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s*\]/);
    if (!m) return null;
    const x0 = Number(m[1]);
    const y0 = Number(m[2]);
    const x1 = Number(m[3]);
    const y1 = Number(m[4]);
    const width = Math.abs(x1 - x0);
    const height = Math.abs(y1 - y0);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  function pageSizeFromContainer(container) {
    const pd = container && container.__pdfPageData;
    const state = container && container.__pdfTextLayerState;
    const model = state && state.selectionModel;
    const dictSize = parseMediaBoxSize(pd && pd.pageDict);
    return {
      width: positiveNumber(
        dictSize && dictSize.width,
        positiveNumber(
          state && state.logicalWidth,
          positiveNumber(
            model && model.pageWidth,
            positiveNumber(
              pd && (pd.width || pd.originalWidth),
              positiveNumber(container && container.dataset && container.dataset.pageWidth, 612)
            )
          )
        )
      ),
      height: positiveNumber(
        dictSize && dictSize.height,
        positiveNumber(
          state && state.logicalHeight,
          positiveNumber(
            model && model.pageHeight,
            positiveNumber(
              pd && (pd.height || pd.originalHeight),
              positiveNumber(container && container.dataset && container.dataset.pageHeight, 792)
            )
          )
        )
      )
    };
  }

  function encodeLatin1(s) {
    const str = String(s || '');
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xFF;
    return out;
  }

  function decodeLatin1(bytes) {
    return new TextDecoder('latin1').decode(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0));
  }

  function concatBytes(parts) {
    let total = 0;
    for (const part of parts) total += part.length || 0;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length || 0;
    }
    return out;
  }

  function safePdfName(value, fallback) {
    const raw = String(value || fallback || 'KeyPdfFont').replace(/^\//, '');
    return '/' + (raw.replace(/[^A-Za-z0-9_.-]+/g, '') || fallback || 'KeyPdfFont');
  }

  function collectUsedCharCodes(lines) {
    const chars = new Set();
    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line || line.__pdfDeletedTextbox) continue;
      for (const ch of String(line.text || line.rebuiltText || '')) {
        const code = ch.charCodeAt(0);
        if (code >= 0 && code <= 255) chars.add(code);
      }
    }
    if (!chars.size) for (let c = 32; c <= 126; c++) chars.add(c);
    chars.add(32);
    return chars;
  }

  function reverseToUnicodeMap(pdfFont) {
    const tu = pdfFont && pdfFont.toUnicode;
    const map = tu && (tu.map || tu);
    const reverse = {};
    const forward = {};
    if (map && typeof map === 'object') {
      for (const [code, value] of Object.entries(map)) {
        const text = typeof value === 'number' ? String.fromCodePoint(value) : String(value || '');
        const numericCode = Number(code);
        if (Number.isFinite(numericCode) && text) forward[numericCode] = text;
        if (Array.from(text).length !== 1) continue;
        if (reverse[text] == null) reverse[text] = numericCode;
      }
    }
    const enc = pdfFont && pdfFont.encodingMap;
    if (enc && typeof enc === 'object') {
      for (const [code, value] of Object.entries(enc)) {
        const text = typeof value === 'number' ? String.fromCodePoint(value) : String(value || '');
        const numericCode = Number(code);
        if (Number.isFinite(numericCode) && text && forward[numericCode] == null) forward[numericCode] = text;
        if (Array.from(text).length !== 1) continue;
        if (reverse[text] == null) reverse[text] = numericCode;
      }
    }
    if (!Object.keys(reverse).length && !Object.keys(forward).length) return null;
    const encoding = String((pdfFont && pdfFont.encoding) || '');
    const isSimpleFont = !(pdfFont && pdfFont.isComposite);
    const isSingleByteEncoding = /WinAnsi|MacRoman|MacExpert|Standard/i.test(encoding);
    return {
      reverse,
      forward,
      bytesPerChar: isSimpleFont && isSingleByteEncoding
        ? 1
        : Math.max(1, Number(tu && tu.bytesPerChar) || Number(pdfFont && pdfFont.bytesPerChar) || Number(pdfFont && pdfFont.cidBytes) || (pdfFont && pdfFont.isComposite ? 2 : 1))
    };
  }

  function firstFontNameFromLine(line) {
    const groups = []
      .concat(Array.isArray(line && line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups : [])
      .concat(Array.isArray(line && line.operatorGroups) ? line.operatorGroups : []);
    for (const block of groups) {
      const m = String(block || '').match(/\/([^\s/()[\]<>%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/);
      if (m) return m[1];
    }
    const run = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    return run && typeof run.font === 'string' ? run.font.replace(/^\//, '') : '';
  }

  function originalFontResourceNames(lines) {
    const names = new Set();
    const tfRe = /\/([^\s/()[\]<>%]+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/g;
    for (const line of Array.isArray(lines) ? lines : []) {
      const groups = Array.isArray(line && line.operatorGroups) ? line.operatorGroups : [];
      for (const block of groups) {
        let m;
        tfRe.lastIndex = 0;
        while ((m = tfRe.exec(String(block || ''))) !== null) names.add(m[1]);
      }
    }
    return Array.from(names);
  }

  function buildOriginalFontCodecs(container, allLines) {
    if (typeof window === 'undefined' || typeof window.buildFontMapFromCache !== 'function') return {};
    const sampleLine = (Array.isArray(allLines) ? allLines : []).find(line => line && !line.__pdfDeletedTextbox) || null;
    const fontCache = fontCacheForContainer(container, sampleLine);
    const fontMap = window.buildFontMapFromCache(fontCache);
    const codecs = {};
    for (const name of originalFontResourceNames(allLines)) {
      const entry = fontMap[name] || fontMap['/' + name] || null;
      const codec = reverseToUnicodeMap(entry && entry.pdf);
      if (codec) {
        codec.resourceName = name;
        codec.baseName = String(
          (entry && entry.pdf && (entry.pdf.baseFont || entry.pdf.name || entry.pdf.fontName))
          || (entry && (entry.baseFont || entry.name))
          || name
        );
        codec.isComposite = !!(entry && entry.pdf && entry.pdf.isComposite);
        codec.encoding = String(entry && entry.pdf && entry.pdf.encoding || '');
        codecs[name] = codec;
      }
    }
    return codecs;
  }

  function chooseSourceFontName(lines) {
    const scores = new Map();
    let first = '';
    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line || line.__pdfDeletedTextbox) continue;
      const name = firstFontNameFromLine(line);
      if (!name) continue;
      if (!first) first = name;
      const textLen = Math.max(1, String(line.rebuiltText || line.text || '').replace(/\s+/g, '').length);
      scores.set(name, (scores.get(name) || 0) + textLen);
    }
    let best = first;
    let bestScore = -1;
    for (const [name, score] of scores.entries()) {
      const currentIsBold = /bold|black|heavy|semibold|demibold/i.test(normalizedFontBaseName(best));
      const candidateIsBold = /bold|black|heavy|semibold|demibold/i.test(normalizedFontBaseName(name));
      if (score > bestScore || (score === bestScore && currentIsBold && !candidateIsBold)) {
        best = name;
        bestScore = score;
      }
    }
    return best || '';
  }

  function fontCacheForContainer(container, line) {
    return (line && line.__pdfFontCache)
      || (container && container.__pdfFontCache)
      || (container && container.__pdfPageData && container.__pdfPageData.fontCache)
      || (typeof window !== 'undefined' && window.fontCache)
      || null;
  }

  function normalizedFontBaseName(name) {
    return String(name || '').replace(/^[A-Z]{6}\+/, '');
  }

  function bundledFontStyleSuffix(name) {
    const n = normalizedFontBaseName(name).toLowerCase();
    if (/bold[\s_-]*italic|bolditalic|italic[\s_-]*bold|bold[\s_-]*oblique|oblique[\s_-]*bold/.test(n)) return 'BoldItalic';
    const bold = /bold|black|heavy|semibold|demibold|medium|[-_]bd\b/.test(n);
    const italic = /italic|oblique|[-_]it\b/.test(n);
    if (bold && italic) return 'BoldItalic';
    if (bold) return 'Bold';
    if (italic) return 'Italic';
    return 'Regular';
  }

  function stripStyleSuffix(name) {
    return normalizedFontBaseName(name).replace(/[-_\s]?(bolditalic|bold-italic|italic|oblique|regular|bold|black|heavy|semibold|demibold|medium)$/i, '');
  }

  function compatibleBundledFontInfo(name) {
    const n = normalizedFontBaseName(name).toLowerCase();
    const style = bundledFontStyleSuffix(name);
    if (/ubuntu\s*mono|ubuntumono/.test(n)) {
      return {
        path: `fonts-main/ufl/ubuntumono/UbuntuMono-${style}.ttf`,
        baseFontName: `/UbuntuMono-${style}`
      };
    }
    if (/^ubuntu(?:[-_\s]|$)|ubuntu\s*sans|ubuntusans/.test(n)) {
      return {
        path: `fonts-main/ufl/ubuntu/Ubuntu-${style}.ttf`,
        baseFontName: `/Ubuntu-${style}`
      };
    }
    if (/courier|mono|typewriter|consola|menlo|monaco/.test(n)) {
      return {
        path: `basettffonts/mono/CourierPrime-${style}.ttf`,
        baseFontName: `/CourierPrime-${style}`
      };
    }
    if (/times|roman|serif|georgia|garamond|cambria|baskerville|palatino|batang|schoolbook|bookman|mincho|ming|song/.test(n)) {
      return {
        path: `basettffonts/serif/Tinos-${style}.ttf`,
        baseFontName: `/Tinos-${style}`
      };
    }
    if (/arial|helvetica|sans|roboto|calibri|verdana|tahoma|noto|dejavu|liberation|open\s*sans|opensans|lato|segoe|ubuntu/.test(n)) {
      return {
        path: `basettffonts/sans/Arimo-${style}.ttf`,
        baseFontName: `/Arimo-${style}`
      };
    }
    return {
      path: `basettffonts/sans/Arimo-${style}.ttf`,
      baseFontName: `/Arimo-${style}`
    };
  }

  let catalogFontPromise = null;
  async function loadCatalogFontForEmbedding(name) {
    const requested = String(name || '').replace(/^[A-Z]{6}\+/, '').trim();
    if (!requested || typeof fetch !== 'function') return null;
    const normalize = (value) => String(value || '')
      .replace(/^[A-Z]{6}\+/, '')
      .replace(/[^a-z0-9]+/gi, '')
      .toLowerCase();
    const target = normalize(requested);
    if (!target) return null;
    try {
      if (!catalogFontPromise) {
        catalogFontPromise = fetch('fonts-catalog.json')
          .then((resp) => resp && resp.ok ? resp.json() : [])
          .catch(() => []);
      }
      const catalog = await catalogFontPromise;
      const entry = Array.isArray(catalog)
        ? catalog.find((item) => normalize(item && item.family) === target)
        : null;
      const fonts = entry && Array.isArray(entry.fonts) ? entry.fonts : [];
      const pick = fonts.find((font) => Number(font && font.weight) === 400 && font.style === 'normal')
        || fonts.find((font) => font && font.style === 'normal')
        || fonts[0];
      if (!entry || !pick || !pick.file || !entry.dir) return null;
      const path = `fonts-main/${entry.dir}/${pick.file}`;
      const resp = await fetch(path);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return {
        bytes: new Uint8Array(await resp.arrayBuffer()),
        baseFontName: `/${String(pick.file).replace(/\.[^.]+$/, '') || entry.family || requested}`
      };
    } catch (err) {
      console.warn('[PdfSaver] Could not load catalog font:', requested, err && err.message ? err.message : err);
      return null;
    }
  }

  async function loadCompatibleBundledFont(name) {
    const catalogFont = await loadCatalogFontForEmbedding(name);
    if (catalogFont) return catalogFont;
    const info = compatibleBundledFontInfo(name);
    const path = info && info.path;
    if (!path || typeof fetch !== 'function') return null;
    try {
      const resp = await fetch(path);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return {
        bytes: new Uint8Array(await resp.arrayBuffer()),
        baseFontName: info.baseFontName
      };
    } catch (err) {
      console.warn('[PdfSaver] Could not load compatible bundled font:', path, err && err.message ? err.message : err);
      return null;
    }
  }

  function fontHasWinAnsiCoverage(fontBytes, usedChars) {
    if (!(fontBytes instanceof Uint8Array) || !fontBytes.length) return false;
    if (typeof window === 'undefined' || typeof window.TTF !== 'function') return true;
    try {
      const ttf = new window.TTF(fontBytes.buffer.slice(fontBytes.byteOffset, fontBytes.byteOffset + fontBytes.byteLength));
      ttf.parse();
      const codes = Array.from(usedChars && usedChars.size ? usedChars : collectUsedCharCodes([]))
        .filter(code => code >= 33 && code <= 126);
      const sample = codes.length ? codes : [65, 66, 67, 97, 98, 99, 100];
      for (const code of sample) {
        if (!ttf.cmap(code)) return false;
      }
      return true;
    } catch (_) {
      return true;
    }
  }

  function parseEmbeddedFontMetrics(fontBytes, usedCharCodes) {
    if (typeof window !== 'undefined' && typeof window.CustomFontManager === 'function') {
      try {
        const manager = new window.CustomFontManager();
        return manager.parseTTFBasic(fontBytes, usedCharCodes);
      } catch (err) {
        console.warn('[PdfSaver] Could not parse embedded font metrics; using fallback widths:', err && err.message ? err.message : err);
      }
    }
    return {};
  }

  function simpleWidthsFromTtfBytes(fontBytes) {
    if (!(fontBytes instanceof Uint8Array) || !fontBytes.length) return null;
    if (typeof window === 'undefined' || typeof window.TTF !== 'function') return null;
    try {
      const ttf = new window.TTF(fontBytes.buffer.slice(fontBytes.byteOffset, fontBytes.byteOffset + fontBytes.byteLength));
      ttf.parse();
      const unitsPerEm = Number(ttf.unitsPerEm) || 1000;
      const scaleWidth = (width) => Math.round((Number(width) || 0) * 1000 / unitsPerEm);
      const fallbackWidth = scaleWidth((ttf.hmtx && ttf.hmtx[0] && ttf.hmtx[0].advanceWidth) || unitsPerEm * 0.5) || 500;
      const widths = [];
      for (let code = 32; code <= 255; code++) {
        const gid = typeof ttf.cmap === 'function' ? ttf.cmap(code) : 0;
        const metric = gid && ttf.hmtx ? ttf.hmtx[gid] : null;
        widths.push(metric && Number.isFinite(Number(metric.advanceWidth))
          ? scaleWidth(metric.advanceWidth)
          : fallbackWidth);
      }
      return widths.length === 224 ? widths : null;
    } catch (err) {
      console.warn('[PdfSaver] Could not parse full TTF width table:', err && err.message ? err.message : err);
      return null;
    }
  }

  async function prepareBundledVariantFontResource(baseName, style, usedCharCodes) {
    const family = stripStyleSuffix(baseName || 'Arial') || 'Arial';
    // Use catalog lookup first so Acme-Regular normalizes to 'acme' (bare family) correctly.
    // loadCompatibleBundledFont falls back to Arimo for unknown names, masking the real font.
    let bundled = await loadCatalogFontForEmbedding(`${family}-${style}`)
               || await loadCatalogFontForEmbedding(family)
               || await loadCompatibleBundledFont(`${family}-${style}`);
    if (!bundled || !(bundled.bytes instanceof Uint8Array) || !bundled.bytes.length) return null;
    let fontBytes = bundled.bytes;
    if (usedCharCodes instanceof Set && usedCharCodes.size > 0
        && typeof window.keyfontConvertFontBytes === 'function') {
      try {
        const subsetResult = await window.keyfontConvertFontBytes(fontBytes, {
          targetFormat: 'ttf',
          keepUnicodeChars: usedCharCodes
        });
        if (subsetResult && subsetResult.bytes instanceof Uint8Array && subsetResult.bytes.length) {
          fontBytes = subsetResult.bytes;
        }
      } catch (e) {
        console.warn('[PdfSaver] Font subsetting failed, using full font:', e.message);
      }
    }
    // Drop layout/hinting-metadata tables (GPOS/GSUB/kern/hdmx/post/…) the PDF
    // never uses — subsetting only empties glyf, so these otherwise bloat the
    // file (e.g. Ubuntu keeps ~180KB of them).
    if (typeof window !== 'undefined' && typeof window.__keypdfTrimFontTables === 'function') {
      fontBytes = window.__keypdfTrimFontTables(fontBytes);
    }
    const metrics = parseEmbeddedFontMetrics(fontBytes, usedCharCodes);
    return {
      sourceName: `${family}-${style}`,
      baseFontName: safePdfName(bundled.baseFontName || (metrics && metrics.postScriptName) || `KeyPdf${style}`, `KeyPdf${style}`),
      bytes: fontBytes,
      metrics: metrics || {},
      simpleWidths: simpleWidthsFromTtfBytes(fontBytes)
    };
  }

  function cleanCssFontName(name) {
    return String(name || '').split(',')[0].trim().replace(/^["']|["']$/g, '').trim();
  }

  function changedVisualFontNameFromLine(line) {
    if (!line || line.__pdfDeletedTextbox) return '';
    const overrides = Array.isArray(line.__pdfRunOverrides) ? line.__pdfRunOverrides : [];
    for (const override of overrides) {
      if (!override || !override.fontChanged) continue;
      const name = cleanCssFontName(override.fontDisplayName || override.font || override.fontFamily);
      if (name) return name;
    }
    const runs = Array.isArray(line.runs) ? line.runs : [];
    for (const run of runs) {
      if (!run || !run.__pdfRunOverride) continue;
      const name = cleanCssFontName(run.fontDisplayName || run.font || run.__rebuiltCssFontFamily);
      if (name) return name;
    }
    if (line.__rebuiltFontVisualOnly) {
      const name = cleanCssFontName(line.__rebuiltCssFontFamily);
      if (name) return name;
    }
    return '';
  }

  function replacementFontNameFromLines(lines) {
    for (const line of Array.isArray(lines) ? lines : []) {
      const name = changedVisualFontNameFromLine(line);
      if (name) return name;
    }
    return '';
  }

  // Returns { fontResource, fontFamilySlotMap } where fontFamilySlotMap maps
  // lowercase font name → slot index (slot 0 → KP1-KP4, slot 1 → KP5-KP8, ...).
  async function prepareAllEmbeddedFontsForPage(container, allLines) {
    const seen = new Set();
    const fontNames = [];
    for (const line of Array.isArray(allLines) ? allLines : []) {
      const name = changedVisualFontNameFromLine(line);
      if (name && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase());
        fontNames.push(name);
      }
    }
    if (!fontNames.length) {
      const resource = await prepareEmbeddedFontForPage(container, allLines);
      return { fontResource: resource, fontFamilySlotMap: {} };
    }
    const fontFamilySlotMap = {};
    const allVariants = {};
    let primaryResource = null;
    for (let slot = 0; slot < fontNames.length; slot++) {
      const fontName = fontNames[slot];
      fontFamilySlotMap[fontName.toLowerCase()] = slot;
      const linesForFont = (Array.isArray(allLines) ? allLines : []).filter(line => {
        const n = changedVisualFontNameFromLine(line);
        return n && n.toLowerCase() === fontName.toLowerCase();
      });
      const resource = await prepareEmbeddedFontForPage(container, linesForFont);
      if (!resource) continue;
      if (!primaryResource) primaryResource = resource;
      const base = slot * 4 + 1;
      const vars = (resource.variants && typeof resource.variants === 'object') ? resource.variants
        : { KP1: resource, KP2: resource, KP3: resource, KP4: resource };
      allVariants[`KP${base}`]     = vars.KP1 || resource;
      allVariants[`KP${base + 1}`] = vars.KP2 || resource;
      allVariants[`KP${base + 2}`] = vars.KP3 || resource;
      allVariants[`KP${base + 3}`] = vars.KP4 || resource;
    }
    if (!primaryResource) return { fontResource: null, fontFamilySlotMap: {} };
    const combinedFontResource = Object.assign({}, primaryResource, { variants: allVariants });
    return { fontResource: combinedFontResource, fontFamilySlotMap };
  }

  async function prepareEmbeddedFontForPage(container, allLines) {
    const requestedReplacementName = replacementFontNameFromLines(allLines);
    const sourceName = requestedReplacementName || chooseSourceFontName(allLines);
    const sampleLine = (Array.isArray(allLines) ? allLines : []).find(line => line && !line.__pdfDeletedTextbox) || null;
    const fontCache = fontCacheForContainer(container, sampleLine);
    if (!sourceName || typeof window === 'undefined') return null;
    const fontMap = typeof window.buildFontMapFromCache === 'function'
      ? window.buildFontMapFromCache(fontCache)
      : {};
    const fontEntry = fontMap[sourceName] || fontMap['/' + sourceName] || null;
    if (!fontEntry && !requestedReplacementName) return null;
    const originalBaseName = (fontEntry && fontEntry.pdf && (fontEntry.pdf.baseFont || fontEntry.pdf.name || fontEntry.pdf.fontName))
      || (fontEntry && fontEntry.baseFont)
      || (fontEntry && fontEntry.name)
      || sourceName;
    const isSubsetFont = /^[A-Z]{6}\+/.test(String(originalBaseName || ''));
    let usedBundledFont = false;
    let bundledBaseFontName = '';
    let prepared = null;
    let fontBytes = null;
    const usedCharCodes = collectUsedCharCodes(allLines);
    if (isSubsetFont) {
      const bundled = await loadCompatibleBundledFont(originalBaseName);
      if (bundled && bundled.bytes instanceof Uint8Array && bundled.bytes.length) {
        fontBytes = bundled.bytes;
        bundledBaseFontName = bundled.baseFontName || '';
        usedBundledFont = true;
      }
    }
    if (!fontBytes && fontEntry && typeof window.prepareFontForEmbedding === 'function') {
      prepared = await window.prepareFontForEmbedding(fontEntry, sourceName);
      if (prepared && prepared.bytes instanceof Uint8Array && prepared.bytes.length) {
        fontBytes = prepared.bytes;
      }
    }
    if (!fontBytes && requestedReplacementName) {
      const bundled = await loadCompatibleBundledFont(requestedReplacementName);
      if (bundled && bundled.bytes instanceof Uint8Array && bundled.bytes.length) {
        fontBytes = bundled.bytes;
        bundledBaseFontName = bundled.baseFontName || '';
        usedBundledFont = true;
      }
    }
    if (!fontBytes) return null;
    if (!usedBundledFont && !fontHasWinAnsiCoverage(fontBytes, usedCharCodes)) {
      const bundled = await loadCompatibleBundledFont(originalBaseName);
      if (bundled && bundled.bytes instanceof Uint8Array && bundled.bytes.length) {
        console.warn('[PdfSaver] Original embedded font is not WinAnsi-compatible for literal text; using bundled compatible TTF:', originalBaseName);
        fontBytes = bundled.bytes;
        bundledBaseFontName = bundled.baseFontName || '';
        usedBundledFont = true;
      }
    }

    let metrics = parseEmbeddedFontMetrics(fontBytes, usedCharCodes);
    const ttfSimpleWidths = simpleWidthsFromTtfBytes(fontBytes);

    const primary = {
      sourceName,
      baseFontName: safePdfName(
        bundledBaseFontName
        || (metrics && metrics.postScriptName)
        || (fontEntry && fontEntry.pdf && (fontEntry.pdf.baseFont || fontEntry.pdf.name || fontEntry.pdf.fontName))
        || (fontEntry && fontEntry.baseFont)
        || (fontEntry && fontEntry.name)
        || sourceName
        || 'KeyPdfFont',
        'KeyPdfFont'
      ),
      bytes: fontBytes,
      metrics: metrics || {},
      simpleWidths: ttfSimpleWidths || (usedBundledFont ? null : simpleWidthsFromOriginalPdfFont(fontEntry && fontEntry.pdf))
    };
    if (usedBundledFont) {
      const variantBaseName = requestedReplacementName || bundledBaseFontName || originalBaseName;
      primary.variants = {
        KP1: await prepareBundledVariantFontResource(variantBaseName, 'Regular', usedCharCodes) || primary,
        KP2: await prepareBundledVariantFontResource(variantBaseName, 'Bold', usedCharCodes) || primary,
        KP3: await prepareBundledVariantFontResource(variantBaseName, 'Italic', usedCharCodes) || primary,
        KP4: await prepareBundledVariantFontResource(variantBaseName, 'BoldItalic', usedCharCodes) || primary
      };
      primary.baseFontName = primary.variants.KP1.baseFontName;
      primary.bytes = primary.variants.KP1.bytes;
      primary.metrics = primary.variants.KP1.metrics || {};
      primary.simpleWidths = primary.variants.KP1.simpleWidths || ttfSimpleWidths || null;
    }
    return primary;
  }

  function simpleWidthsFromOriginalPdfFont(pdf) {
    const defaultWidth = Math.round(Number(pdf && pdf.missingWidth) || 500);
    const widths = new Array(224).fill(defaultWidth);
    const originalWidths = pdf && pdf.widths;
    const toUnicode = pdf && pdf.toUnicode && (pdf.toUnicode.map || pdf.toUnicode);
    if (!originalWidths || !toUnicode || typeof originalWidths !== 'object' || typeof toUnicode !== 'object') return null;
    for (const [encoded, mapped] of Object.entries(toUnicode)) {
      const width = Number(originalWidths[encoded]);
      if (!Number.isFinite(width)) continue;
      const chars = Array.from(typeof mapped === 'number' ? String.fromCodePoint(mapped) : String(mapped || ''));
      if (chars.length !== 1) continue;
      const code = chars[0].charCodeAt(0);
      if (code >= 32 && code <= 255) widths[code - 32] = Math.round(width);
    }
    return widths;
  }

  function standardHelveticaWidths() {
    const widths = new Array(224).fill(500);
    const ascii = {
      32: 278, 33: 278, 34: 355, 35: 556, 36: 556, 37: 889, 38: 667, 39: 222,
      40: 333, 41: 333, 42: 389, 43: 584, 44: 278, 45: 333, 46: 278, 47: 278,
      48: 556, 49: 556, 50: 556, 51: 556, 52: 556, 53: 556, 54: 556, 55: 556,
      56: 556, 57: 556, 58: 278, 59: 278, 60: 584, 61: 584, 62: 584, 63: 556,
      64: 1015, 65: 667, 66: 667, 67: 722, 68: 722, 69: 667, 70: 611, 71: 778,
      72: 722, 73: 278, 74: 500, 75: 667, 76: 556, 77: 833, 78: 722, 79: 778,
      80: 667, 81: 778, 82: 722, 83: 667, 84: 611, 85: 722, 86: 667, 87: 944,
      88: 667, 89: 667, 90: 611, 91: 278, 92: 278, 93: 278, 94: 469, 95: 556,
      96: 222, 97: 556, 98: 556, 99: 500, 100: 556, 101: 556, 102: 278, 103: 556,
      104: 556, 105: 222, 106: 222, 107: 500, 108: 222, 109: 833, 110: 556, 111: 556,
      112: 556, 113: 556, 114: 333, 115: 500, 116: 278, 117: 556, 118: 500, 119: 722,
      120: 500, 121: 500, 122: 500, 123: 334, 124: 260, 125: 334, 126: 584
    };
    for (const [code, width] of Object.entries(ascii)) {
      widths[Number(code) - 32] = width;
    }
    return widths;
  }

  function simpleWidthsArray(fontResource) {
    if (fontResource && Array.isArray(fontResource.simpleWidths) && fontResource.simpleWidths.length === 224) {
      return fontResource.simpleWidths.map(w => Math.round(Number(w) || 500));
    }
    const metrics = fontResource && fontResource.metrics;
    const widths = standardHelveticaWidths();
    const w = Array.isArray(metrics && metrics.widths) ? metrics.widths : [];
    for (let i = 0; i < w.length; i += 2) {
      const start = Number(w[i]);
      const arr = Array.isArray(w[i + 1]) ? w[i + 1] : null;
      if (!Number.isFinite(start) || !arr) continue;
      for (let j = 0; j < arr.length; j++) {
        const code = start + j;
        if (code >= 32 && code <= 255 && Number.isFinite(Number(arr[j]))) {
          widths[code - 32] = Math.round(Number(arr[j]));
        }
      }
    }
    return widths;
  }

  function appendFontObjects(fontResource, nextObjNum) {
    if (!fontResource || !(fontResource.bytes instanceof Uint8Array) || !fontResource.bytes.length) return null;
    const fontFileNum = nextObjNum;
    const descriptorNum = nextObjNum + 1;
    const fontNum = nextObjNum + 2;
    const metrics = fontResource.metrics || {};
    const bbox = Array.isArray(metrics.bbox) && metrics.bbox.length >= 4 ? metrics.bbox : [-200, -200, 1000, 1000];
    const widths = simpleWidthsArray(fontResource);
    const baseFontName = fontResource.baseFontName || '/KeyPdfFont';
    return {
      fontRef: `${fontNum} 0 R`,
      nextObjNum: nextObjNum + 3,
      objects: [
        {
          num: fontFileNum,
          bytes: concatBytes([
            encodeLatin1(`${fontFileNum} 0 obj\n<< /Length ${fontResource.bytes.length} /Length1 ${fontResource.bytes.length} >>\nstream\n`),
            fontResource.bytes,
            encodeLatin1('\nendstream\nendobj\n')
          ])
        },
        {
          num: descriptorNum,
          bytes: encodeLatin1(`${descriptorNum} 0 obj\n<< /Type /FontDescriptor /FontName ${baseFontName} /Flags ${Math.round(Number(metrics.flags) || 32)} /FontBBox [${bbox.map(n => Math.round(Number(n) || 0)).join(' ')}] /ItalicAngle 0 /Ascent ${Math.round(Number(metrics.ascent) || 800)} /Descent ${Math.round(Number(metrics.descent) || -200)} /CapHeight ${Math.round(Number(metrics.capHeight) || 700)} /StemV 80 /FontFile2 ${fontFileNum} 0 R >>\nendobj\n`)
        },
        {
          num: fontNum,
          bytes: encodeLatin1(`${fontNum} 0 obj\n<< /Type /Font /Subtype /TrueType /BaseFont ${baseFontName} /FirstChar 32 /LastChar 255 /Widths [${widths.join(' ')}] /FontDescriptor ${descriptorNum} 0 R /Encoding /WinAnsiEncoding >>\nendobj\n`)
        }
      ]
    };
  }

  // Remap /KP1-/KP4 refs in pre-built operator groups to the correct per-font slot.
  // Operator groups are built at edit time using KP1-4 (slot 0 defaults).
  // At save time, slot 1 → KP5-KP8, slot 2 → KP9-KP12, etc.
  function remapKpFontRefsForSlot(groups, slot) {
    if (slot === 0 || !Array.isArray(groups) || !groups.length) return groups;
    const base = slot * 4;
    return groups.map(g => {
      if (typeof g !== 'string') return g;
      return g.replace(/\/(KP([1-4]))(\s)/g, (m, kp, n, ws) => `/KP${base + parseInt(n, 10)}${ws}`);
    });
  }

  function fontResourceSet(fontResource) {
    if (fontResource && fontResource.variants && typeof fontResource.variants === 'object') {
      return Object.assign({}, fontResource.variants);
    }
    return fontResource
      ? { KP1: fontResource, KP2: fontResource, KP3: fontResource, KP4: fontResource }
      : {};
  }

  function usedKeyPdfFontNames(contentBytes) {
    const text = decodeLatin1(contentBytes instanceof Uint8Array ? contentBytes : new Uint8Array(contentBytes || 0));
    const used = new Set();
    const re = /\/(KP\d+)\s+[-+]?\d*\.?\d+(?:[eE][+-]?\d+)?\s+Tf\b/g;
    let m;
    while ((m = re.exec(text)) !== null) used.add(m[1]);
    return used;
  }

  function filterFontResourceSet(fontResource, contentBytes) {
    if (!fontResource) return null;
    const used = usedKeyPdfFontNames(contentBytes);
    if (!used.size) return null;
    const variants = fontResourceSet(fontResource);
    const kept = {};
    for (const name of used) {
      if (variants[name]) kept[name] = variants[name];
    }
    if (!Object.keys(kept).length) return null;
    const primaryName = kept.KP1 ? 'KP1' : Object.keys(kept)[0];
    return Object.assign({}, kept[primaryName], { variants: kept });
  }

  function fontBytesKey(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) return '';
    let h = 2166136261;
    const step = Math.max(1, Math.floor(bytes.length / 4096));
    for (let i = 0; i < bytes.length; i += step) {
      h ^= bytes[i];
      h = Math.imul(h, 16777619) >>> 0;
    }
    h ^= bytes.length & 0xFF;
    h = Math.imul(h, 16777619) >>> 0;
    return `${bytes.length}:${h.toString(16)}`;
  }

  function appendFontResourceSet(fontResource, nextObjNum, sharedRefsByBytes) {
    const objects = [];
    const refs = {};
    let next = nextObjNum;
    const variants = fontResourceSet(fontResource);
    const byBytes = sharedRefsByBytes instanceof Map ? sharedRefsByBytes : new Map();
    for (const [name, resource] of Object.entries(variants)) {
      if (!resource || !(resource.bytes instanceof Uint8Array) || !resource.bytes.length) continue;
      const key = fontBytesKey(resource.bytes) || resource.bytes;
      if (byBytes.has(key)) {
        refs[name] = byBytes.get(key);
        continue;
      }
      const appended = appendFontObjects(resource, next);
      if (!appended) continue;
      objects.push(...appended.objects);
      refs[name] = appended.fontRef;
      byBytes.set(key, appended.fontRef);
      next = appended.nextObjNum;
    }
    return { objects, refs, nextObjNum: next };
  }

  function fontResourceEntries(refs, fallbackRef) {
    const out = [];
    const map = refs && typeof refs === 'object' ? refs : {};
    for (const [name, ref] of Object.entries(map)) {
      if (ref) out.push(`/${name} ${ref}`);
    }
    if (!out.length && fallbackRef) out.push(`/KP1 ${fallbackRef}`);
    return out.join('\n');
  }

  function pad10(n) {
    return String(Math.max(0, Math.floor(Number(n) || 0))).padStart(10, '0');
  }

  function findStartXRefOffset(originalText) {
    const re = /startxref\s+(\d+)/g;
    let match;
    let last = null;
    while ((match = re.exec(originalText)) !== null) last = match;
    return last ? parseInt(last[1], 10) : 0;
  }

  function maxObjectNumber(originalText) {
    const re = /(?:^|\n)(\d+)\s+(\d+)\s+obj\b/g;
    let max = 0;
    let match;
    while ((match = re.exec(originalText)) !== null) {
      const num = parseInt(match[1], 10);
      if (Number.isFinite(num) && num > max) max = num;
    }
    return max;
  }

  function latestTrailerInfo(originalText, fallbackSize) {
    const startxref = findStartXRefOffset(originalText);
    const trailers = Array.from(originalText.matchAll(/trailer\s*(<<[\s\S]*?>>)/g));
    const trailer = trailers.length ? trailers[trailers.length - 1][1] : originalText;
    const root = (trailer.match(/\/Root\s+(\d+)\s+(\d+)\s+R/) || originalText.match(/\/Root\s+(\d+)\s+(\d+)\s+R/));
    if (!root) throw new Error('Cannot find /Root for incremental save trailer');
    const info = trailer.match(/\/Info\s+(\d+)\s+(\d+)\s+R/) || originalText.match(/\/Info\s+(\d+)\s+(\d+)\s+R/);
    const id = trailer.match(/\/ID\s*\[\s*([^\s\]]+)\s+([^\s\]]+)\s*\]/) || originalText.match(/\/ID\s*\[\s*([^\s\]]+)\s+([^\s\]]+)\s*\]/);
    const size = (trailer.match(/\/Size\s+(\d+)/) || originalText.match(/\/Size\s+(\d+)/));
    return {
      startxref,
      rootRef: `${root[1]} ${root[2]} R`,
      infoRef: info ? `${info[1]} ${info[2]} R` : '',
      idPair: id ? [id[1], id[2]] : null,
      size: size ? Math.max(parseInt(size[1], 10) || 0, fallbackSize) : fallbackSize
    };
  }

  function markSavedPages(rebuiltPages, finalBytes) {
    for (const page of rebuiltPages) {
      if (!page || !page.changed || !page.container) continue;
      const pd = page.container.__pdfPageData;
      if (pd) {
        pd.contentBytes = page.rebuiltContentBytes;
        pd.content = decodeLatin1(page.rebuiltContentBytes);
        if (finalBytes instanceof Uint8Array && finalBytes.length) {
          pd.fileBytes = finalBytes;
        }
      }
      page.container.__pdfStreamWasRebuilt = true;
      const savedIds = new Set((page.modifiedLines || [])
        .filter(Boolean)
        .map(line => String(line.id)));
      const pageLines = Array.isArray(page.container.__pdfTextLines)
        ? page.container.__pdfTextLines
        : [];
      for (const line of pageLines) {
        if (!line) continue;
        const wasSaved = savedIds.has(String(line.id));
        const hadRebuilt = Array.isArray(line.rebuiltOperatorGroups) && line.rebuiltOperatorGroups.length;
        if (wasSaved) {
          const savedText = String(line.rebuiltText != null ? line.rebuiltText : (line.text != null ? line.text : ''));
          line.text = savedText;
          line.__originalTextForRebuild = savedText;
          if (Array.isArray(line.__originalRunsForRebuild) && line.__originalRunsForRebuild.length === 1) {
            line.__originalRunsForRebuild = [Object.assign({}, line.__originalRunsForRebuild[0], { text: savedText })];
          }
        }
        if (hadRebuilt) {
          line.operatorGroups = line.rebuiltOperatorGroups.slice();
        }
        delete line.rebuiltOperatorGroups;
        delete line.rebuiltText;
        delete line.__pdfDeletedTextbox;
        delete line.__pdfLiteralTextWasEdited;
        delete line.__pdfRunOverrides;
        delete line.__rebuiltFontVisualOnly;
      }
    }
  }

  // ── Page-dict /Contents upsert ───────────────────────────────────────────

  function stripDictEntry(body, name) {
    let src = String(body || '');
    const key = '/' + name;
    for (;;) {
      const idx = src.indexOf(key);
      if (idx < 0) return src;
      let p = idx + key.length;
      while (/\s/.test(src[p] || '')) p++;

      const ref = src.slice(p).match(/^\d+\s+\d+\s+R\b/);
      if (ref) {
        src = src.slice(0, idx) + ' ' + src.slice(p + ref[0].length);
        continue;
      }

      if (src.slice(p, p + 2) === '<<') {
        let depth = 0;
        let q = p;
        while (q < src.length) {
          if (src.slice(q, q + 2) === '<<') { depth++; q += 2; continue; }
          if (src.slice(q, q + 2) === '>>') {
            depth--;
            q += 2;
            if (depth <= 0) break;
            continue;
          }
          q++;
        }
        src = src.slice(0, idx) + ' ' + src.slice(q);
        continue;
      }

      const arr = src[p] === '[';
      if (arr) {
        const end = src.indexOf(']', p + 1);
        src = src.slice(0, idx) + ' ' + src.slice(end >= 0 ? end + 1 : p + 1);
        continue;
      }

      const nameValue = src.slice(p).match(/^\/[^\s<>[\]()\/]+/);
      if (nameValue) {
        src = src.slice(0, idx) + ' ' + src.slice(p + nameValue[0].length);
        continue;
      }

      return src.slice(0, idx) + ' ' + src.slice(p);
    }
  }

  function findBalancedDictRange(src, start) {
    if (String(src || '').slice(start, start + 2) !== '<<') return null;
    let depth = 0;
    let i = start;
    while (i < src.length) {
      if (src.slice(i, i + 2) === '<<') { depth++; i += 2; continue; }
      if (src.slice(i, i + 2) === '>>') {
        depth--;
        i += 2;
        if (depth <= 0) return { start, end: i, text: src.slice(start, i) };
        continue;
      }
      i++;
    }
    return null;
  }

  function addF1ToResourceDict(resourceDictText, fontResourceText) {
    const resourcesText = String(fontResourceText || '').trim();
    if (!resourcesText) return String(resourceDictText || '').trim();
    const src = String(resourceDictText || '').trim();
    if (src.slice(0, 2) !== '<<') return '';
    const resRange = findBalancedDictRange(src, 0);
    if (!resRange) return '';

    let resBody = resRange.text.slice(2, -2);
    const fontIdx = resBody.indexOf('/Font');
    if (fontIdx >= 0) {
      let fp = fontIdx + '/Font'.length;
      while (/\s/.test(resBody[fp] || '')) fp++;
      if (resBody.slice(fp, fp + 2) === '<<') {
          const fontRange = findBalancedDictRange(resBody, fp);
          if (fontRange) {
            let fontBody = fontRange.text.slice(2, -2);
            fontBody = stripDictEntry(fontBody, 'KP1');
            fontBody = stripDictEntry(fontBody, 'KP2');
            fontBody = stripDictEntry(fontBody, 'KP3');
            fontBody = stripDictEntry(fontBody, 'KP4');
            const entries = resourcesText.startsWith('/KP') ? resourcesText : `/KP1 ${resourcesText}`;
            const newFontDict = `<<${fontBody}\n${entries}\n>>`;
            resBody = resBody.slice(0, fontRange.start) + newFontDict + resBody.slice(fontRange.end);
          }
        } else {
          const entries = resourcesText.startsWith('/KP') ? resourcesText : `/KP1 ${resourcesText}`;
          resBody = stripDictEntry(resBody, 'Font') + `\n/Font << ${entries} >>`;
        }
      } else {
      const entries = resourcesText.startsWith('/KP') ? resourcesText : `/KP1 ${resourcesText}`;
      resBody += `\n/Font << ${entries} >>`;
    }
    return `<<${resBody}\n>>`;
  }

  function indirectResourceRef(dictStr) {
    const match = String(dictStr || '').match(/\/Resources\s+(\d+)\s+(\d+)\s+R\b/);
    if (!match) return null;
    return {
      num: parseInt(match[1], 10),
      gen: parseInt(match[2], 10)
    };
  }

  function extractObjectDictText(pdfText, objNum, objGen) {
    const num = Number(objNum);
    const gen = Number(objGen) || 0;
    if (!Number.isFinite(num) || num <= 0) return '';
    const re = new RegExp(`(?:^|\\n)${num}\\s+${gen}\\s+obj\\b`, 'g');
    const match = re.exec(String(pdfText || ''));
    if (!match) return '';
    const start = match.index + match[0].length;
    const dictStart = pdfText.indexOf('<<', start);
    const endObj = pdfText.indexOf('endobj', start);
    if (dictStart < 0 || (endObj >= 0 && dictStart > endObj)) return '';
    const range = findBalancedDictRange(pdfText, dictStart);
    return range ? range.text : '';
  }

  function appendResourceObjectWithF1(originalText, pageDict, fontResourceText, nextObjNum) {
    const ref = indirectResourceRef(pageDict);
    if (!ref) return null;
    const originalResources = extractObjectDictText(originalText, ref.num, ref.gen);
    const newResources = addF1ToResourceDict(originalResources, fontResourceText);
    if (!newResources) return null;
    const objNum = nextObjNum;
    return {
      resourceRef: `${objNum} 0 R`,
      nextObjNum: objNum + 1,
      dictText: newResources,
      bytes: encodeLatin1(`${objNum} 0 obj\n${newResources}\nendobj\n`)
    };
  }

  function addF1ToResources(body, fontResourceText) {
    const resourcesText = String(fontResourceText || '').trim();
    let src = String(body || '');
    if (!resourcesText) return src;
    const resIdx = src.indexOf('/Resources');
    if (resIdx < 0) {
      const entries = resourcesText.startsWith('/KP') ? resourcesText : `/KP1 ${resourcesText}`;
      return `${src}\n/Resources << /Font << ${entries} >> >>`;
    }

    let p = resIdx + '/Resources'.length;
    while (/\s/.test(src[p] || '')) p++;

    // Inline resource dictionary: keep XObject, ExtGState, ColorSpace, etc.,
    // and only add/replace KeyPDF fallback font entries. Original page font
    // names such as /F4 must remain untouched for reverse-ToUnicode saves.
    if (src.slice(p, p + 2) === '<<') {
      const resRange = findBalancedDictRange(src, p);
      if (!resRange) return src;
      const newResources = addF1ToResourceDict(resRange.text, resourcesText);
      if (!newResources) return src;
      return src.slice(0, resRange.start) + newResources + src.slice(resRange.end);
    }

    // If resources are indirect, keep the existing page stable for now. The
    // full rewrite path can resolve this later; replacing it here would drop
    // XObjects again.
    return src;
  }

  function upsertContentsRef(dictStr, newRef, fontRef, resourceRef) {
    const src = String(dictStr || '').trim();
    const fRef = String(fontRef || '').trim();
    const rRef = String(resourceRef || '').trim();
    const f1Resource = fRef;
    const fontEntries = f1Resource.startsWith('/KP') ? f1Resource : `/KP1 ${f1Resource}`;
    if (!src.startsWith('<<')) {
      return f1Resource
        ? `<< /Contents ${newRef}\n/Resources << /Font << ${fontEntries} >> >> >>`
        : `<< /Contents ${newRef} >>`;
    }
    const close = src.lastIndexOf('>>');
    if (close < 0) {
      return f1Resource
        ? `<< /Contents ${newRef}\n/Resources << /Font << ${fontEntries} >> >> >>`
        : `<< /Contents ${newRef} >>`;
    }
    let body = src.slice(2, close);

    // Strip only /Contents. Keep /Resources so existing XObjects/images and
    // graphics state resources remain available to the non-text page stream.
    body = stripDictEntry(body, 'Contents');
    if (rRef) {
      body = stripDictEntry(body, 'Resources');
      body += `\n/Resources ${rRef}`;
    } else if (f1Resource) {
      body = addF1ToResources(body, f1Resource);
    }

    return `<<${body}\n/Contents ${newRef}\n>>`;
  }

  function contentRefsFromPageDict(dictStr) {
    const src = String(dictStr || '');
    const match = src.match(/\/Contents\s*(?:(\d+)\s+(\d+)\s+R|\[([\s\S]*?)\])/);
    if (!match) return [];
    const refs = [];
    if (match[1]) {
      refs.push({ num: parseInt(match[1], 10), gen: parseInt(match[2], 10) || 0 });
    }
    const arrayBody = match[3] || '';
    const re = /(\d+)\s+(\d+)\s+R/g;
    let m;
    while ((m = re.exec(arrayBody)) !== null) {
      refs.push({ num: parseInt(m[1], 10), gen: parseInt(m[2], 10) || 0 });
    }
    return refs.filter(ref => Number.isFinite(ref.num) && ref.num > 0);
  }

  function lineHasRedaction(line) {
    if (!line) return false;
    if (line.__pdfRedactedTextbox === true) return true;
    return Array.isArray(line.__pdfPartialRedactionRects) && line.__pdfPartialRedactionRects.length > 0;
  }

  function pageHasRedactions(page) {
    return (Array.isArray(page && page.modifiedLines) ? page.modifiedLines : [])
      .some(lineHasRedaction);
  }

  function deleteOriginalContentStreamsForRedaction(writer, pageDict) {
    if (!writer || !writer.deletedObjects) return;
    for (const ref of contentRefsFromPageDict(pageDict)) {
      writer.deletedObjects.add(`${ref.num} ${ref.gen || 0}`);
      console.log('[PdfSaver] Removed original redacted content stream object', `${ref.num} ${ref.gen || 0}`);
    }
  }

  function findWriterObject(writer, objNum) {
    if (!writer || !writer.objects) return null;
    for (const obj of writer.objects.values()) {
      if (obj && obj.num === objNum) return obj;
    }
    return null;
  }

  function dictToStrFallback(dict) {
    if (!dict || typeof dict !== 'object') return '<< >>';
    const parts = ['<<'];
    for (const [k, v] of Object.entries(dict)) {
      const key = k.startsWith('/') ? k : '/' + k;
      parts.push(`\n${key} ${v}`);
    }
    parts.push('\n>>');
    return parts.join('');
  }

  // ── Save pipeline ────────────────────────────────────────────────────────

  // Return page lines for a unified rewrite. Edited lines keep the exact
  // committed preview operators; unedited lines keep their original operators
  // so alignment and source kerning are not reinterpreted during save.
  // Line objects are shallow-cloned; originals are not mutated.
  function buildAllLinesWithOps(container, modifiedOverride) {
    const lines = Array.isArray(container.__pdfTextLines) ? container.__pdfTextLines : [];
    const overrideById = new Map();
    const deletedCloneIds = new Set();
    for (const line of Array.isArray(modifiedOverride) ? modifiedOverride : []) {
      if (!line) continue;
      const id = String(line.id);
      if (line.__pdfDeletedTextbox === true && !line.rebuiltOperatorGroups?.length) {
        deletedCloneIds.add(id);
      }
      overrideById.set(id, line);
    }
    return lines.map(line => {
      if (!line || line.__pdfDeletedTextbox) return line;
      if (deletedCloneIds.has(String(line.id))) {
        return Object.assign({}, line, {
          __pdfDeletedTextbox: true,
          rebuiltOperatorGroups: [],
          operatorGroups: Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : []
        });
      }
      if (overrideById.has(String(line.id))) {
        line = Object.assign({}, line, overrideById.get(String(line.id)));
      }
      const hasCommittedEdit = Array.isArray(line.rebuiltOperatorGroups) && line.rebuiltOperatorGroups.length > 0;
      const hasPartialRedaction = Array.isArray(line.__pdfPartialRedactionRects) && line.__pdfPartialRedactionRects.length > 0;
      if (hasCommittedEdit) {
        // Edited lines need identity-CTM page-level operators for placement
        // (same as unedited lines) — otherwise literalPlacementFromOps reads
        // raw CTM-space Tm/Td from the original ops and emits the wrong x/y
        // and unscaled font size, while unedited rebuild output uses baked
        // page-space coords. Build fresh ops with the edited text so save
        // output matches the no-edit rebuild output.
        const editedPageOps = (container && typeof container.__pdfBuildLineOperators === 'function')
          ? container.__pdfBuildLineOperators(line.id, line.rebuiltText || line.text)
          : [];
        return Object.assign({}, line, {
          operatorGroups: Array.isArray(editedPageOps) && editedPageOps.length
            ? editedPageOps.slice()
            : (Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : []),
          rebuiltOperatorGroups: Array.isArray(line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups.slice() : [],
          __pdfLiteralTextWasEdited: true
        });
      }
      // In redaction mode the whole content stream is rewritten so redacted
      // source bytes are removed. Untouched lines must still keep their source
      // show operators; regenerating every line from detected text loses
      // original TJ kerning/position-only word gaps and collapses spacing in
      // PDFs that do not encode literal space glyphs.
      if (!hasPartialRedaction) {
        return Object.assign({}, line, {
          operatorGroups: Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : [],
          rebuiltOperatorGroups: [],
          __pdfLiteralTextWasEdited: false
        });
      }
      const pageLevelOps = (container && typeof container.__pdfBuildLineOperators === 'function')
        ? container.__pdfBuildLineOperators(line.id, line.text)
        : [];
      return Object.assign({}, line, {
        operatorGroups: Array.isArray(pageLevelOps) && pageLevelOps.length
          ? pageLevelOps.slice()
          : (Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : []),
        rebuiltOperatorGroups: [],
        __pdfLiteralTextWasEdited: false
      });
    }).filter(Boolean);
  }

  function compactOperatorGroupsForPatch(groups) {
    // Reduce the operator list to [firstPlacement, lastShow] so that
    // findBestMatchingGroupRange produces the smallest possible byte span.
    // The Tm (absolute position) is unique per row; using it as the first
    // anchor prevents matching an earlier row's Tf and then spanning across
    // many rows to reach the correct Tj.
    const list = Array.isArray(groups) ? groups.map(g => String(g || '')).filter(Boolean) : [];
    if (!list.length) return [];
    const isPlacement = (s) => /\b(?:Tm|Td|TD|T\*)\b/.test(s);
    const isShow = (s) => /(?:Tj|TJ|'|")\s*$/.test(s.trim());
    let firstPlacement = null;
    let lastShow = null;
    for (const op of list) {
      if (firstPlacement === null && isPlacement(op)) firstPlacement = op;
      if (isShow(op)) lastShow = op;
    }
    if (firstPlacement && lastShow) {
      return firstPlacement === lastShow ? [firstPlacement] : [firstPlacement, lastShow];
    }
    if (lastShow) return [lastShow];
    return list;
  }

  function remapModifiedLineFontSlots(modifiedLines, fontFamilySlotMap) {
    if (!fontFamilySlotMap || !Object.keys(fontFamilySlotMap).length) return modifiedLines;
    return modifiedLines.map((line) => {
      if (!line || !Array.isArray(line.rebuiltOperatorGroups) || !line.rebuiltOperatorGroups.length) return line;
      const fontName = changedVisualFontNameFromLine(line);
      if (!fontName) return line;
      const slot = fontFamilySlotMap[fontName.toLowerCase()];
      if (typeof slot !== 'number' || slot === 0) return line;
      return Object.assign({}, line, {
        rebuiltOperatorGroups: remapKpFontRefsForSlot(line.rebuiltOperatorGroups, slot)
      });
    });
  }

  function compactModifiedLinesForPatch(modifiedLines) {
    return (Array.isArray(modifiedLines) ? modifiedLines : []).map((line) => {
      if (!line || !Array.isArray(line.operatorGroups) || !line.operatorGroups.length) return line;
      const compact = compactOperatorGroupsForPatch(line.operatorGroups);
      if (!compact.length || compact.length >= line.operatorGroups.length) return line;
      return Object.assign({}, line, { operatorGroups: compact });
    });
  }

  // Ordinary edits are surgical stream patches: the original renderer output
  // remains the source of truth for every unmodified item on the page. A
  // redacted page is the deliberate exception because its source text must be
  // removed from the saved content stream.
  async function collectRebuiltPages() {
    if (!window.PageRebuilder || typeof window.PageRebuilder.rebuildContentStream !== 'function') {
      throw new Error('PageRebuilder stream patcher is not loaded');
    }
    const out = [];
    for (const container of getPageContainers()) {
      const collectedModified = getModifiedLinesForContainer(container);
      if (!collectedModified.length) continue;
      const modified = coalesceModifiedVisualLines(container, collectedModified);

      const pageObjNum = pageObjNumFromContainer(container);
      if (!pageObjNum) {
        throw new Error(`Cannot identify page object number for container "${container.id || container.dataset.pageKey || '?'}"`);
      }
      const origBytes = pageContentBytes(container);
      if (!origBytes) {
        throw new Error(`Page object #${pageObjNum} has no captured content-stream bytes`);
      }

      const pageSize = pageSizeFromContainer(container);
      const isRedaction = modified.some(lineHasRedaction);
      const hasFontReplacement = modified.some(line => !!changedVisualFontNameFromLine(line));
      const needsUnifiedRewrite = isRedaction || hasFontReplacement;
      const linesForFonts = needsUnifiedRewrite ? buildAllLinesWithOps(container, modified) : modified;
      const { fontResource, fontFamilySlotMap } = await prepareAllEmbeddedFontsForPage(container, linesForFonts);
      const fontCodecs = buildOriginalFontCodecs(container, needsUnifiedRewrite ? linesForFonts : modified);
      const rebuildOpts = Object.assign({}, pageSize, {
        pageWidth: pageSize.width,
        pageHeight: pageSize.height,
        fontResource,
        fontResources: fontResourceSet(fontResource),
        fontCodecs,
        fontFamilySlotMap
      });
      let rebuilt;
      const saveMode = isRedaction ? 'rebuild-redaction' : (hasFontReplacement ? 'rebuild-font-replacement' : 'patch');
      if (needsUnifiedRewrite) {
        const allLines = remapModifiedLineFontSlots(linesForFonts, fontFamilySlotMap);
        rebuilt = window.PageRebuilder.rebuildPageUnified(origBytes, allLines, rebuildOpts);
      } else {
        const patchLines = compactModifiedLinesForPatch(remapModifiedLineFontSlots(modified, fontFamilySlotMap));
        rebuilt = window.PageRebuilder.rebuildContentStream(origBytes, patchLines, rebuildOpts);
      }
      if (!(rebuilt instanceof Uint8Array)) {
        console.warn(`[PdfSaver] stream update returned non-bytes for page #${pageObjNum}, skipping`);
        continue;
      }
      const protectedRebuild = protectAgainstDroppedPageText(origBytes, rebuilt, modified);
      const protectedBytes = protectedRebuild.bytes;
      if (protectedRebuild.modeSuffix === ':text-drop-original') {
        throw new Error(`Cannot save page object #${pageObjNum}: rebuild removed too much existing text. Aborting save.`);
      }
      const usedFallbackFontResource = filterFontResourceSet(fontResource, protectedBytes);

      out.push({
        container,
        pageObjNum,
        pageGen: pageGenFromContainer(container),
        pageWidth: pageSize.width,
        pageHeight: pageSize.height,
        fontResource: usedFallbackFontResource,
        origContentBytes: origBytes,
        rebuiltContentBytes: protectedBytes,
        saveMode: `${saveMode}${protectedRebuild.modeSuffix || ''}`,
        pageDict: (container.__pdfPageData && container.__pdfPageData.pageDict) || '',
        modifiedLines: modified.slice(),
        modifiedCount: modified.length,
        changed: !sameBytes(origBytes, protectedBytes)
      });
    }
    return out;
  }

  function sameBytes(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function streamHasVisibleTextOperators(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) return false;
    const text = decodeLatin1(bytes);
    return /\bBT\b[\s\S]*?\b(?:Tj|TJ|'|")\b[\s\S]*?\bET\b/.test(text);
  }

  function streamTextShowStats(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) return { bt: 0, show: 0 };
    const text = decodeLatin1(bytes);
    return {
      bt: (text.match(/\bBT\b/g) || []).length,
      show: (text.match(/(?:\bTj\b|\bTJ\b|(?<!\S)['"](?!\S))/g) || []).length
    };
  }

  function rebuiltDropsTooMuchText(origBytes, rebuiltBytes) {
    const orig = streamTextShowStats(origBytes);
    const rebuilt = streamTextShowStats(rebuiltBytes);
    if (orig.show <= 0) return false;
    if (rebuilt.show <= 0) return true;
    return false;
  }

  function protectAgainstDroppedPageText(origBytes, rebuiltBytes, modifiedLines) {
    if ((Array.isArray(modifiedLines) ? modifiedLines : []).some(lineHasRedaction)) {
      return { bytes: rebuiltBytes, modeSuffix: ':redaction' };
    }
    if (!streamHasVisibleTextOperators(origBytes) || !rebuiltDropsTooMuchText(origBytes, rebuiltBytes)) {
      return { bytes: rebuiltBytes, modeSuffix: '' };
    }
    console.warn('[PdfSaver] Rebuilt page stream dropped too much visible text — aborting save for this page.');
    return { bytes: origBytes, modeSuffix: ':text-drop-original' };
  }

  // Single NativePDFWriter pass: for every modified page add a new content-
  // stream object and update /Contents. All other objects pass through.
  async function buildPatchedPdf(originalBytes, rebuiltPages) {
    if (typeof NativePDFWriter !== 'function') {
      throw new Error('NativePDFWriter is not loaded');
    }
    const originalText = decodeLatin1(originalBytes);
    const writer = new NativePDFWriter(originalBytes);
    await writer.init();
    const sharedFontRefsByBytes = new Map();

    for (const page of rebuiltPages) {
      if (!page.changed) continue;
      const pageObj = findWriterObject(writer, page.pageObjNum);
      if (!pageObj) {
        throw new Error(`Page object #${page.pageObjNum} not found in writer`);
      }
      let fontResourceText = '';
      let resourceRef = '';
      if (page.fontResource) {
        try {
          // Only embed the variants actually referenced in the rebuilt content stream.
          // De-duplicate by bytes identity so variants sharing the same TTF file get
          // one font object instead of four identical copies.
          const filtered = filterFontResourceSet(page.fontResource, page.rebuiltContentBytes);
          const variants = fontResourceSet(filtered || page.fontResource);
          const entries = [];
          for (const [name, resource] of Object.entries(variants)) {
            if (!resource || !(resource.bytes instanceof Uint8Array) || !resource.bytes.length) continue;
            const bytesKey = fontBytesKey(resource.bytes) || resource.bytes;
            let ref = sharedFontRefsByBytes.get(bytesKey);
            if (!ref) {
              const fileRef = writer.addObject({ Length1: resource.bytes.length }, resource.bytes);
              const metrics = resource.metrics || {};
              const bbox = Array.isArray(metrics.bbox) && metrics.bbox.length >= 4 ? metrics.bbox : [-200, -200, 1000, 1000];
              const descRef = writer.addObject({
                Type: 'FontDescriptor',
                FontName: resource.baseFontName || '/KeyPdfFont',
                Flags: Math.round(Number(metrics.flags) || 32),
                FontBBox: bbox.map(n => Math.round(Number(n) || 0)),
                ItalicAngle: 0,
                Ascent: Math.round(Number(metrics.ascent) || 800),
                Descent: Math.round(Number(metrics.descent) || -200),
                CapHeight: Math.round(Number(metrics.capHeight) || 700),
                StemV: 80,
                FontFile2: { ref: fileRef.objNum, gen: 0 }
              });
              const fontRefObj = writer.addObject({
                Type: 'Font',
                Subtype: 'TrueType',
                BaseFont: resource.baseFontName || '/KeyPdfFont',
                FirstChar: 32,
                LastChar: 255,
                Widths: simpleWidthsArray(resource),
                FontDescriptor: { ref: descRef.objNum, gen: 0 },
                Encoding: 'WinAnsiEncoding'
              });
              ref = `${fontRefObj.objNum} 0 R`;
              sharedFontRefsByBytes.set(bytesKey, ref);
            }
            entries.push(`/${name} ${ref}`);
          }
          fontResourceText = entries.join('\n');
        } catch (err) {
          console.warn('[PdfSaver] Full-rewrite embedded font failed; using Helvetica fallback:', err && err.message ? err.message : err);
        }
      }
      const dictStr  = pageObj.dictStr || dictToStrFallback(pageObj.dict);
      const resourceAppend = appendResourceObjectWithF1(originalText, dictStr, fontResourceText || '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', writer.nextObjNum);
      if (resourceAppend) {
        const objNum = writer.nextObjNum++;
        const key = `${objNum} 0`;
        writer.objects.set(key, {
          num: objNum,
          gen: 0,
          dict: null,
          dictStr: resourceAppend.dictText,
          stream: null,
          raw: null
        });
        writer.modifiedObjects.add(key);
        resourceRef = resourceAppend.resourceRef;
      }
      const { objNum: newContentNum } = writer.addObject({}, page.rebuiltContentBytes);
      const newDict  = upsertContentsRef(dictStr, `${newContentNum} 0 R`, fontResourceText, resourceRef);
      const pageKey  = `${pageObj.num} ${pageObj.gen || 0}`;
      if (pageHasRedactions(page)) {
        deleteOriginalContentStreamsForRedaction(writer, dictStr);
      }

      writer.objects.set(pageKey, {
        num: pageObj.num,
        gen: pageObj.gen || 0,
        dict: null,
        dictStr: newDict,
        stream: null,
        raw: null
      });
      writer.modifiedObjects.add(pageKey);
    }

    return await writer.build();
  }

  function buildIncrementalPatchedPdf(originalBytes, rebuiltPages) {
    const original = originalBytes instanceof Uint8Array ? originalBytes : new Uint8Array(originalBytes || 0);
    const changed = rebuiltPages.filter(p => p && p.changed);
    if (!changed.length) return original;

    const originalText = decodeLatin1(original);
    const maxObj = maxObjectNumber(originalText);
    const trailerInfo = latestTrailerInfo(originalText, maxObj + 1);
    let nextObjNum = Math.max(maxObj + 1, trailerInfo.size || 0);
    const sharedFontRefsByBytes = new Map();
    const entries = [];
    const chunks = [];
    let offset = original.length;
    if (original.length && original[original.length - 1] !== 10) {
      const nl = encodeLatin1('\n');
      chunks.push(nl);
      offset += nl.length;
    }

    for (const page of changed) {
      let fontRef = '';
      let resourceRef = '';
      let fontResourceText = '';
      const fontAppend = appendFontResourceSet(page.fontResource, nextObjNum, sharedFontRefsByBytes);
      if (fontAppend) {
        for (const obj of fontAppend.objects) {
          entries.push({ num: obj.num, gen: 0, offset });
          chunks.push(obj.bytes);
          offset += obj.bytes.length;
        }
        fontRef = fontAppend.refs.KP1 || Object.values(fontAppend.refs)[0] || '';
        fontResourceText = fontResourceEntries(fontAppend.refs, fontRef);
        nextObjNum = fontAppend.nextObjNum;
      }

      const fallbackFontText = fontResourceText || fontRef;
      const resourceAppend = fallbackFontText
        ? appendResourceObjectWithF1(originalText, page.pageDict, fallbackFontText, nextObjNum)
        : null;
      if (resourceAppend) {
        entries.push({ num: nextObjNum, gen: 0, offset });
        chunks.push(resourceAppend.bytes);
        offset += resourceAppend.bytes.length;
        resourceRef = resourceAppend.resourceRef;
        nextObjNum = resourceAppend.nextObjNum;
      }

      const contentObjNum = nextObjNum++;
      const contentHeader = `${contentObjNum} 0 obj\n<< /Length ${page.rebuiltContentBytes.length} >>\nstream\n`;
      const contentFooter = `\nendstream\nendobj\n`;
      const contentBytes = concatBytes([
        encodeLatin1(contentHeader),
        page.rebuiltContentBytes,
        encodeLatin1(contentFooter)
      ]);
      entries.push({ num: contentObjNum, gen: 0, offset });
      chunks.push(contentBytes);
      offset += contentBytes.length;

      const pageDict = upsertContentsRef(page.pageDict, `${contentObjNum} 0 R`, fallbackFontText, resourceRef);
      const pageObj = encodeLatin1(`${page.pageObjNum} ${page.pageGen || 0} obj\n${pageDict}\nendobj\n`);
      entries.push({ num: page.pageObjNum, gen: page.pageGen || 0, offset });
      chunks.push(pageObj);
      offset += pageObj.length;
    }

    const xrefOffset = offset;
    entries.sort((a, b) => a.num - b.num || a.gen - b.gen);
    const sections = [];
    for (let i = 0; i < entries.length;) {
      const start = entries[i].num;
      const rows = [];
      let j = i;
      while (j < entries.length && entries[j].num === start + rows.length) {
        rows.push(`${pad10(entries[j].offset)} ${String(entries[j].gen).padStart(5, '0')} n \n`);
        j++;
      }
      sections.push(`${start} ${rows.length}\n${rows.join('')}`);
      i = j;
    }

    const trailer = latestTrailerInfo(originalText, Math.max(nextObjNum, trailerInfo.size || 0, maxObj + 1));
    const trailerLines = [
      'xref',
      sections.join(''),
      'trailer',
      '<<',
      `/Size ${Math.max(nextObjNum, trailer.size)}`,
      `/Root ${trailer.rootRef}`
    ];
    if (trailer.infoRef) trailerLines.push(`/Info ${trailer.infoRef}`);
    if (trailer.idPair) trailerLines.push(`/ID [${trailer.idPair[0]} ${trailer.idPair[1]}]`);
    if (trailer.startxref) trailerLines.push(`/Prev ${trailer.startxref}`);
    trailerLines.push('>>', 'startxref', String(xrefOffset), '%%EOF', '');
    chunks.push(encodeLatin1(trailerLines.join('\n')));
    return concatBytes([original, ...chunks]);
  }

  // Public — save all pending text edits into the given PDF bytes.
  // Returns the final PDF Uint8Array. If there are no edits returns original.
  async function saveTextEdits(pdfBytes) {
    if (!pdfBytes) throw new Error('PdfSaver.saveTextEdits: pdfBytes required');
    const original = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);

    const rebuiltPages = await collectRebuiltPages();
    const changedPages = rebuiltPages.filter(p => p.changed);
    if (!changedPages.length) {
      console.log('[PdfSaver] No content-stream changes detected — returning original bytes');
      return original;
    }

    console.log('[PdfSaver] Patching', changedPages.length, 'page(s):',
                changedPages.map(p => `obj#${p.pageObjNum} [${p.saveMode || 'unified'}] (${p.modifiedCount} lines, ${p.rebuiltContentBytes.length}B)`).join(', '));

    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let finalBytes;
    try {
      finalBytes = await buildPatchedPdf(original, changedPages);
    } catch (err) {
      if (changedPages.some(page => pageHasRedactions(page))) throw err;
      console.warn('[PdfSaver] Full writer could not patch edited page; using incremental update:', err && err.message ? err.message : err);
      try {
        finalBytes = buildIncrementalPatchedPdf(original, changedPages);
      } catch (incrementalErr) {
        throw new Error(`PDF serialization failed: ${err && err.message ? err.message : err}; incremental fallback failed: ${incrementalErr && incrementalErr.message ? incrementalErr.message : incrementalErr}`);
      }
    }
    markSavedPages(changedPages, finalBytes);
    const dt = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
    console.log('[PdfSaver] Save serialization time:', dt.toFixed(1), 'ms');
    console.log('[PdfSaver] Final PDF size:', finalBytes.length);
    return finalBytes;
  }

  function hasPendingEdits() {
    for (const c of getPageContainers()) {
      if (!Array.isArray(c.__pdfTextLines)) continue;
      for (const l of c.__pdfTextLines) {
        if (l && l.__pdfDeletedTextbox === true) return true;
        if (Array.isArray(l.rebuiltOperatorGroups) && l.rebuiltOperatorGroups.length > 0) return true;
      }
    }
    return false;
  }

  function getPendingModifiedSegments() {
    const out = [];
    for (const c of getPageContainers()) {
      if (!Array.isArray(c.__pdfTextLines)) continue;
      out.push(...getModifiedLinesForContainer(c));
    }
    return out;
  }

  // ── Debug: rebuild every page without any textbox edits ─────────────────

  async function debugRebuildPages() {
    if (!window.PageRebuilder || typeof window.PageRebuilder.rebuildPageUnified !== 'function') {
      throw new Error('PageRebuilder.rebuildPageUnified is not loaded');
    }
    const original = window.__pdfFileBytes;
    if (!(original instanceof Uint8Array) || !original.length) {
      throw new Error('No PDF loaded (window.__pdfFileBytes is empty)');
    }

    const rebuiltPages = [];
    for (const container of getPageContainers()) {
      const pageObjNum = pageObjNumFromContainer(container);
      if (!pageObjNum) continue;
      const origBytes = pageContentBytes(container);
      if (!origBytes) continue;

      // Build lines with all edits stripped — treat every line as unedited
      const rawLines = buildAllLinesWithOps(container);
      const cleanLines = rawLines.map(line => {
        if (!line) return line;
        return Object.assign({}, line, {
          rebuiltOperatorGroups: [],
          __pdfLiteralTextWasEdited: false,
          __pdfDeletedTextbox: false
        });
      });

      const pageSize = pageSizeFromContainer(container);
      const fontCodecs = buildOriginalFontCodecs(container, cleanLines);
      const rebuildOpts = Object.assign({}, pageSize, {
        pageWidth: pageSize.width,
        pageHeight: pageSize.height,
        fontCodecs
      });

      const rebuilt = window.PageRebuilder.rebuildPageUnified(origBytes, cleanLines, rebuildOpts);
      if (!(rebuilt instanceof Uint8Array)) {
        console.warn(`[DebugRebuild] rebuildPageUnified returned non-bytes for page #${pageObjNum}, skipping`);
        continue;
      }

      const pageSize2 = pageSizeFromContainer(container);
      rebuiltPages.push({
        container,
        pageObjNum,
        pageGen: pageGenFromContainer(container),
        pageWidth: pageSize2.width,
        pageHeight: pageSize2.height,
        fontResource: null,
        origContentBytes: origBytes,
        rebuiltContentBytes: rebuilt,
        saveMode: 'debug-rebuild',
        pageDict: (container.__pdfPageData && container.__pdfPageData.pageDict) || '',
        modifiedLines: [],
        modifiedCount: 0,
        changed: true
      });
    }

    if (!rebuiltPages.length) {
      throw new Error('No pages found to rebuild');
    }

    return await buildPatchedPdf(original, rebuiltPages);
  }

  if (typeof window !== 'undefined') {
    window.__pdfDebugRebuildPages = debugRebuildPages;
  }

  // ── window.textEditor compatibility shim ─────────────────────────────────

  function createTextEditorInterface() {
    return {
      get isEditMode() { return window.__PDF_EDIT_MODE_ENABLED === true; },
      enableEditMode() { /* state owned by __pdfSetEditModeActive */ },
      disableEditMode() { /* state owned by __pdfSetEditModeActive */ },
      getModifiedSegments() { return getPendingModifiedSegments(); }
    };
  }

  function installTextEditorProperty() {
    const iface = createTextEditorInterface();
    try {
      Object.defineProperty(window, 'textEditor', {
        get() { return iface; },
        set(v) {
          if (v !== null && v !== undefined) {
            Object.defineProperty(window, 'textEditor', {
              value: v, writable: true, configurable: true
            });
          }
        },
        configurable: true
      });
    } catch (_) {
      window.textEditor = iface;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', installTextEditorProperty);
  } else {
    installTextEditorProperty();
  }

  // ── Exports ──────────────────────────────────────────────────────────────

  const api = {
    saveTextEdits,
    hasPendingEdits,
    getPendingModifiedSegments,
    _internals: {
      collectRebuiltPages,
      buildPatchedPdf,
      buildIncrementalPatchedPdf,
      upsertContentsRef
    }
  };
  if (typeof window !== 'undefined')     window.PdfSaver     = api;
  if (typeof globalThis !== 'undefined') globalThis.PdfSaver = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
