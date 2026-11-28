(function () {
  "use strict";

  var JSON_PAGE_EDITOR_VERSION = "2026-06-28-zone-split-divider-img-v1";
  try {
    console.log("[json-page-editor] loaded version:", JSON_PAGE_EDITOR_VERSION);
    if (typeof window !== "undefined") window.__JSON_PAGE_EDITOR_VERSION = JSON_PAGE_EDITOR_VERSION;
  } catch (_) {}

  var state = {
    active: false,
    dirty: false,
    pageIndex: -1,
    pageDiv: null,
    sourceBytes: null,
    sourcePageData: null,
    model: null,
    originalHtml: "",
    writer: null,
    activeBox: null,
    selectedSpans: [],
    selectedRanges: [],
    highlightTextboxes: false,
    highlightTableCells: false
  };

  function currentPageIndex() {
    var index = Number(window.__currentPageIndex);
    if (Number.isInteger(index) && index >= 0) return index;
    var selector = document.getElementById("pageSel");
    return Math.max(0, (parseInt(selector && selector.value, 10) || 1) - 1);
  }

  function pageDivAt(index) {
    return document.querySelector('.pdf-page[data-page-index="' + index + '"]');
  }

  function sourceBytes() {
    var bytes = window.__pdfFileBytes;
    if (!(bytes instanceof Uint8Array) || !bytes.length) {
      throw new Error("No loaded PDF bytes are available for JSON editing.");
    }
    return bytes;
  }

  function modelHasTextElements(elements) {
    return (elements || []).some(function (element) {
      return element && element.type === "text" && String(element.text || "").trim().length > 0;
    });
  }

  // True when the converter already recovered a SUBSTANTIAL real text layer from
  // the page — enough alphanumeric content that re-running OCR would only replace
  // accurate, correctly-positioned text with slower, less precise tesseract boxes.
  // This is the common "scanned image + embedded invisible (Tr 3) OCR layer" PDF:
  // the embedded layer is authored at creation time, sits exactly under the scan,
  // and is what every other viewer searches/copies. Re-OCRing it is both slow
  // (never finishes over a big document) and misplaces redaction boxes.
  function modelTextLooksUsable(elements, pageRot) {
    // Only DISPLAY-UPRIGHT text counts: an embedded OCR layer authored without
    // accounting for the page's /Rotate selects as vertical strips over an
    // upright scan (element rotation + page rotation != 0) — that layer is
    // garbage for editing/search, so it must NOT block the OCR fallback.
    var rot = (((Number(pageRot) || 0) % 360) + 360) % 360;
    var alnum = 0;
    (elements || []).forEach(function (element) {
      if (!element || element.type !== "text") return;
      var eff = ((((Number(element.rotation) || 0) + rot) % 360) + 360) % 360;
      if (eff > 180) eff -= 360;
      if (Math.abs(eff) > 20) return; // sideways/upside-down in display
      var t = String(element.text || "");
      for (var i = 0; i < t.length; i++) {
        var ch = t.charCodeAt(i);
        if ((ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch > 127) {
          alnum++;
          if (alnum >= 16) return;
        }
      }
    });
    return alnum >= 16;
  }

  function pageDataHasTextOperators(pageData) {
    var content = pageData && typeof pageData.content === "string" ? pageData.content : "";
    if (/\b(?:BT|Tj|TJ|'|")\b/.test(content)) return true;
    // When we HAVE the content and it shows no text operators, that is
    // authoritative — do not fall through to the fontCache heuristic. The cache
    // gets seeded by fonts the page never draws with (e.g. the AcroForm
    // default-appearance Helv on annotation-bearing pages), which made pure
    // vector-drawing pages (whiteboard exports: only m/l/S strokes) throw
    // "no editable text for a TEXT page" instead of taking the vectorized/
    // no-text flow.
    if (content) return false;
    var fontCache = pageData && pageData.fontCache;
    if (fontCache instanceof Map && fontCache.size > 0) return true;
    if (fontCache && typeof fontCache === "object" && Object.keys(fontCache).length > 0) return true;
    return false;
  }

  // True when every LITERAL string shown by the page's text operators is
  // whitespace ("[( )] TJ" — scan pages often carry one stray space op). Hex
  // strings can't be judged without the font's encoding, so any hex show op
  // counts as real text (conservative). Used to keep such pages on the
  // scan/no-text flow instead of hard-failing "no editable text".
  function pageTextOperatorsAreWhitespaceOnly(pageData) {
    var content = pageData && typeof pageData.content === "string" ? pageData.content : "";
    if (!content) return false;
    if (/<[0-9A-Fa-f\s]*>\s*(?:Tj|TJ|'|")/.test(content)) return false;
    if (/<[0-9A-Fa-f\s]+>[^\]]*\]\s*TJ/.test(content)) return false;
    var re = /\(((?:[^()\\]|\\.)*)\)/g;
    var m, sawShow = false;
    while ((m = re.exec(content)) !== null) {
      var tail = content.slice(re.lastIndex, re.lastIndex + 24);
      if (!/^\s*(?:\]?\s*(?:Tj|TJ|'|")|[-\d.]+\s)/.test(tail)) continue; // not a show-op string
      sawShow = true;
      // Any non-whitespace char in the raw literal (escapes included) counts as
      // real text — conservative: only pure-space strings pass as whitespace.
      if (/[^\s]/.test(m[1])) return false;
    }
    return sawShow;
  }

  // True when the page paints SOMETHING (fills/strokes a path, draws a shading,
  // image, or inline image) — used to tell a vectorized/outlined-text page (worth
  // offering OCR on) from a genuinely blank page (nothing to recover).
  function pageHasVisibleMarks(pageData) {
    var s = pageData && typeof pageData.content === "string" ? pageData.content : "";
    if (!s) return false;
    return /(^|\s)(?:f|F|f\*|S|s|B|B\*|b|b\*|sh|Do|BI)(?=\s|$)/.test(s);
  }

  function colorCss(color) {
    if (!Array.isArray(color) || color.length < 3) return "#000";
    return "rgb(" + color.slice(0, 3).map(function (channel) {
      return Math.max(0, Math.min(255, Math.round(Number(channel || 0) * 255)));
    }).join(",") + ")";
  }

  function colorLuminance(color) {
    if (!Array.isArray(color) || color.length < 3) return 0;
    return 0.299 * (Number(color[0]) || 0) +
      0.587 * (Number(color[1]) || 0) +
      0.114 * (Number(color[2]) || 0);
  }

  function backgroundCanvasLooksLight(canvas) {
    if (!canvas || canvas.__jsonLightBackgroundSample != null) return !!(canvas && canvas.__jsonLightBackgroundSample);
    var light = true;
    try {
      var ctx = canvas.getContext && canvas.getContext("2d", { willReadFrequently: true });
      var w = Number(canvas.width) || 0;
      var h = Number(canvas.height) || 0;
      if (!ctx || !w || !h) return false;
      var total = 0;
      var lightCount = 0;
      var darkCount = 0;
      for (var yi = 1; yi <= 5; yi++) {
        for (var xi = 1; xi <= 5; xi++) {
          var x = Math.max(0, Math.min(w - 1, Math.round((w * xi) / 6)));
          var y = Math.max(0, Math.min(h - 1, Math.round((h * yi) / 6)));
          var px = ctx.getImageData(x, y, 1, 1).data;
          var alpha = (Number(px[3]) || 0) / 255;
          var lum = alpha * ((0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2]) / 255) + (1 - alpha);
          total++;
          if (lum >= 0.86) lightCount++;
          if (lum <= 0.35) darkCount++;
        }
      }
      light = total > 0 && lightCount / total >= 0.88 && darkCount === 0;
    } catch (_) {
      light = false;
    }
    canvas.__jsonLightBackgroundSample = light;
    return light;
  }

  // True when the page has a large (≈half-page+) image element. The background
  // canvas the light-check samples does NOT include image overlays (they paint on
  // top as separate elements), so on an image-backed page it reads as the white
  // page and would wrongly darken light text drawn over the (often dark) image.
  function pageHasLargeImage(model) {
    if (!model || !model.page) return false;
    if (model.__jsonHasLargeImage != null) return model.__jsonHasLargeImage;
    var els = model.page.elements || [];
    var area = (Number(model.page.width) || 0) * (Number(model.page.height) || 0);
    var hit = area > 0 && els.some(function (e) {
      return e && e.type === "image" && (Number(e.width) || 0) * (Number(e.height) || 0) >= area * 0.4;
    });
    model.__jsonHasLargeImage = hit;
    return hit;
  }

  // A page-spanning image at the page origin is a background (scan/page picture),
  // not editable content. It must render but stay LOCKED — the user shouldn't be
  // able to click it and accidentally grab/drag it over everything.
  function isBackgroundImage(element, model) {
    if (!element || element.type !== "image" || !model || !model.page) return false;
    var pageW = Number(model.page.width) || 0;
    var pageH = Number(model.page.height) || 0;
    if (!(pageW > 0) || !(pageH > 0)) return false;
    var w = Number(element.width) || 0;
    var h = Number(element.height) || 0;
    var x = Number(element.x) || 0;
    var y = Number(element.y) || 0; // bottom-left origin: a full-page image sits at y≈0
    return w >= pageW * 0.9 && h >= pageH * 0.9 &&
      x <= pageW * 0.05 && y <= pageH * 0.05;
  }

  // Average luminance (0-255) of the background canvas UNDER the element's own
  // rect, or null when it can't be sampled. The global page-average heuristic
  // mis-fired on banner headlines: a mostly-white page with a WHITE title on a
  // dark/blue vector band flipped the title to near-black in edit mode (view
  // showed white, edit showed dark — the reported color mismatch). Only the
  // pixels behind THIS run can decide whether white text needs darkening.
  function backgroundLuminanceUnderElement(canvas, element, model) {
    try {
      if (!canvas || !canvas.width || !canvas.height || !element) return null;
      var page = model && model.page ? model.page : null;
      var pw = page ? Number(page.width) : 0;
      var ph = page ? Number(page.height) : 0;
      if (!(pw > 0 && ph > 0)) return null;
      var ctx = canvas.getContext && canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      var sx = canvas.width / pw, sy = canvas.height / ph;
      var fs = Number(element.fontSize) || 12;
      var ex = Number(element.x) || 0;
      var ey = Number(element.y) || 0; // baseline, PDF space (origin bottom-left)
      var ew = Math.max(fs, Math.min(Number(element.width) || fs * 6, pw - ex));
      var x0 = Math.max(0, Math.floor(ex * sx));
      var y0 = Math.max(0, Math.floor((ph - ey - fs) * sy)); // ascent above baseline
      var w = Math.max(2, Math.min(canvas.width - x0, Math.ceil(ew * sx)));
      var h = Math.max(2, Math.min(canvas.height - y0, Math.ceil(fs * 1.2 * sy)));
      if (w < 2 || h < 2) return null;
      var img = ctx.getImageData(x0, y0, w, h);
      var d = img.data, sum = 0, n = 0;
      var step = Math.max(1, Math.floor((w * h) / 2000)) * 4; // sample ≤~2000 px
      for (var i = 0; i < d.length; i += step) {
        sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        n++;
      }
      return n ? sum / n : null;
    } catch (_) { return null; }
  }

  function editorTextColorCss(element, backgroundCanvas, model) {
    var color = element && element.color;
    if (colorLuminance(color) >= 0.86) {
      var local = backgroundLuminanceUnderElement(backgroundCanvas, element, model);
      if (local != null) {
        // Local sample is authoritative: darken white text only when the pixels
        // BEHIND it are actually light.
        if (local >= 200) return "#111827";
        return colorCss(color);
      }
      if (backgroundCanvasLooksLight(backgroundCanvas) && !pageHasLargeImage(model)) {
        return "#111827";
      }
    }
    return colorCss(color);
  }

  function colorHex(color) {
    if (!Array.isArray(color) || color.length < 3) return "#000000";
    return "#" + color.slice(0, 3).map(function (channel) {
      return Math.max(0, Math.min(255, Math.round(Number(channel || 0) * 255)))
        .toString(16).padStart(2, "0");
    }).join("");
  }

  function parseHexColor(value) {
    var hex = String(value || "").trim();
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
    return [
      parseInt(hex.slice(1, 3), 16) / 255,
      parseInt(hex.slice(3, 5), 16) / 255,
      parseInt(hex.slice(5, 7), 16) / 255
    ];
  }

  function inputFormatForFontType(type) {
    switch (String(type || "").toLowerCase()) {
      case "type1": return "pfa";
      case "cff": return "cff";
      case "opentype":
      case "otf":
      case "otf-cff": return "otf";
      default: return "ttf";
    }
  }

  function fontProgramTypeFromBytes(bytes, fallback) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 4) return fallback || "truetype";
    var b0 = bytes[0], b1 = bytes[1], b2 = bytes[2], b3 = bytes[3];
    if (b0 === 0x4f && b1 === 0x54 && b2 === 0x54 && b3 === 0x4f) return "opentype";
    if (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) return "truetype";
    if (b0 === 0x74 && b1 === 0x72 && b2 === 0x75 && b3 === 0x65) return "truetype";
    if (b0 === 0x74 && b1 === 0x79 && b2 === 0x70 && b3 === 0x31) return "truetype";
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x46) return "truetype";
    if (b0 === 0x77 && b1 === 0x4f && b2 === 0x46 && b3 === 0x32) return "truetype";
    if (b0 === 0x01 && b1 === 0x00 && b2 >= 0x01 && b2 <= 0x04) return "cff";
    return fallback || "truetype";
  }

  function isTrueTypeProgram(bytes) {
    return fontProgramTypeFromBytes(bytes, null) === "truetype";
  }

  function fontAliasesForName(aliasMap, fontName) {
    return Object.keys(aliasMap || {}).filter(function (alias) {
      return alias.charAt(0) !== "/" && aliasMap[alias] === fontName;
    });
  }

  // Pull the PDF font dictionary's /Widths (the authoritative glyph advances per
  // ISO 32000-2 §9.2.4) off the first matching run that carries them. Every run
  // sharing a font asset references the same PDF font, so any one is canonical.
  function pdfMetricsFromElements(elements) {
    for (var i = 0; i < (elements || []).length; i++) {
      var metrics = elements[i] && elements[i].sourcePdfFontMetrics;
      if (!metrics) continue;
      var widths = metrics.widths;
      var hasWidths = (Array.isArray(widths) && widths.length) ||
        (typeof Map !== "undefined" && widths instanceof Map && widths.size) ||
        (widths && typeof widths === "object" && Object.keys(widths).length);
      if (!hasWidths) continue;
      return {
        widths: widths,
        firstChar: Number(metrics.firstChar),
        missingWidth: Number(metrics.missingWidth)
      };
    }
    return null;
  }

  async function buildCanonicalFontAssets(elements, converter) {
    var sourceFonts = typeof converter.getEmbeddedFontsForImport === "function"
      ? converter.getEmbeddedFontsForImport()
      : [];
    var aliasMap = typeof converter.getImportFontAliasMap === "function"
      ? converter.getImportFontAliasMap()
      : {};
    var assets = [];
    for (var i = 0; i < sourceFonts.length; i++) {
      var source = sourceFonts[i];
      var aliases = fontAliasesForName(aliasMap, source.name);
      var matchingElements = (elements || []).filter(function (element) {
        return element && element.type === "text" && aliases.indexOf(element.font) !== -1;
      });
      if (!matchingElements.length) continue;
      var asset = {
        id: "font-" + (assets.length + 1),
        name: source.name,
        aliases: aliases,
        originalType: source.type,
        __sourceEmbedded: true, // real font program from the source PDF
        sourceProgram: { type: source.type, bytes: source.bytes },
        exportProgram: null
      };
      // NOTE: keyfontConvertFontBytes is NOT reentrant (it mutates a shared
      // module-level `state`), so these conversions must stay SEQUENTIAL — a
      // Promise.all here interleaves parseFont calls and corrupts glyph output.
      // The per-call cost is mitigated by the converter's own result cache.
      await convertCanonicalFontAsset(asset, source, matchingElements);
      matchingElements.forEach(function (element) {
        element.fontAssetId = asset.id;
      });
      assets.push(asset);
    }
    return assets;
  }

  async function convertCanonicalFontAsset(asset, source, matchingElements) {
      try {
        if (typeof window.keyfontConvertFontBytes !== "function") {
          throw new Error("KeyFont conversion API is unavailable.");
        }
        var targetFormat = "ttf";
        // ISO 32000-2 §9.2.4: a glyph's advance (w0) comes from the font
        // dictionary's /Widths array, NOT the embedded font program. CFF/Type1
        // subset programs routinely carry charstring widths that differ from the
        // PDF /Widths, so a browser face built straight from the program lays out
        // each character at the wrong advance. Hand the PDF metrics to the
        // converter so the export TTF's hmtx matches /Widths (applied by
        // keyfont's applyPdfMetricsToGlyphRecords for the bare CFF/Type1 path).
        var convertOptions = {
          targetFormat: targetFormat,
          inputFormat: inputFormatForFontType(source.type),
          fileName: source.name + "." + inputFormatForFontType(source.type)
        };
        var pdfMetrics = pdfMetricsFromElements(matchingElements);
        if (pdfMetrics) convertOptions.pdfMetrics = pdfMetrics;
        // ToUnicode-derived Unicode->GID pairs so the export TTF gets a real
        // Unicode cmap. Subset programs often ship only a code->GID cmap, which
        // makes the browser face map DOM text (Unicode) to the wrong glyphs
        // (e.g. a space rendering as 'F'). See _buildImportCmapPairs.
        if (Array.isArray(source.cmapPairs) && source.cmapPairs.length) {
          convertOptions.cmapPairs = source.cmapPairs;
        }
        if (typeof window !== "undefined" && window.__KP_FONTCONV_DEBUG) {
          console.log("[FontConvDbg]", source.name, "pairs=" + (source.cmapPairs ? source.cmapPairs.length : 0),
            "c2u=" + (source.codeToUnicode ? Object.keys(source.codeToUnicode).length : 0),
            "type=" + source.type);
        }
        // Preferred: let keyfont compose this code->Unicode map with the font's
        // real code->gid cmap. Correct even when glyph order isn't sequential
        // with code (Cyrillic/CJK subsets) — unlike the cmapPairs gid guess.
        if (source.codeToUnicode && typeof source.codeToUnicode === "object") {
          convertOptions.codeToUnicode = source.codeToUnicode;
        }
        var result = await window.keyfontConvertFontBytes(source.bytes, convertOptions);
        if (result && result.bytes instanceof Uint8Array && result.bytes.length) {
          var resultType = fontProgramTypeFromBytes(result.bytes, targetFormat === "otf" ? "opentype" : "truetype");
          asset.exportProgram = { type: resultType, name: source.name, bytes: result.bytes };
        }
      } catch (_) {
        if (String(source.type).toLowerCase() === "truetype" && isTrueTypeProgram(source.bytes)) {
          asset.exportProgram = { type: "truetype", name: source.name, bytes: source.bytes };
        }
      }
  }

  // Browsers' FontFace API can't load bare CFF (Type1C/FontFile3) or Type1
  // (FontFile) programs, only sfnt/woff. Wrap them in an OpenType (OTF) sfnt via
  // the keyfont converter so edit-mode DOM text renders with the document's real
  // glyphs. Without this every CFF/Type1 glyph falls back to Arial, which is the
  // dominant view-vs-edit pixel drift on LaTeX/academic PDFs (almost all CFF).
  async function programToFaceSource(program, programType) {
    if (typeof window === "undefined" || typeof window.keyfontConvertFontBytes !== "function") return null;
    try {
      var res = await window.keyfontConvertFontBytes(program.bytes, {
        inputFormat: inputFormatForFontType(programType),
        targetFormat: "otf"
      });
      var bytes = res && res.bytes;
      if (!(bytes instanceof Uint8Array) || !bytes.length) return null;
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    } catch (err) {
      console.warn("[FontReplace] EDIT MODE: keyfont " + String(programType).toUpperCase() +
        "->OTF conversion failed; this font will be replaced by a system substitute.", err && err.message ? err.message : err);
      return null; // fall back to system font, same as before the conversion existed
    }
  }

  function markAssetFontLoadResult(model, assetId, loaded) {
    var affected = 0;
    ((model.page && model.page.elements) || []).forEach(function (element) {
      if (element && element.type === "text" && element.fontAssetId === assetId) {
        if (loaded) {
          element.__embeddedFaceLoaded = true;
          delete element.__embeddedFaceFailed;
        } else {
          element.__embeddedFaceFailed = true;
        }
        affected++;
      }
    });
    if (!loaded && affected) {
      var asset = ((model.assets && model.assets.fonts) || []).find(function (a) { return a && a.id === assetId; });
      console.warn("[FontReplace] EDIT MODE: embedded font could not be loaded as a browser face — " +
        (affected) + " run(s) will render with a SYSTEM SUBSTITUTE font instead of the document's real glyphs.", {
          assetId: assetId,
          fontName: asset && asset.name,
          originalType: asset && asset.originalType,
          reason: "keyfont conversion or FontFace.load() failed (or no program bytes)"
        });
    }
  }

  async function loadModelFonts(model) {
    var fonts = model.assets && model.assets.fonts || [];
    for (var i = 0; i < fonts.length; i++) {
      var asset = fonts[i];
      var program = asset.exportProgram || asset.sourceProgram;
      if (!program || !(program.bytes instanceof Uint8Array)) {
        markAssetFontLoadResult(model, asset && asset.id, false);
        continue;
      }
      var programType = String(program.type || "").toLowerCase();
      var source;
      if (/^(cff|type1)$/.test(programType)) {
        source = await programToFaceSource(program, programType);
        if (!source) {
          markAssetFontLoadResult(model, asset.id, false);
          continue;
        }
      } else {
        source = program.bytes.buffer.slice(
          program.bytes.byteOffset,
          program.bytes.byteOffset + program.bytes.byteLength
        );
      }
      var names = [asset.name].concat(asset.aliases || []).filter(function (name, index, values) {
        return name && values.indexOf(name) === index;
      });
      var faceLoaded = false;
      for (var j = 0; j < names.length; j++) {
        try {
          var face = new FontFace(names[j], source);
          await face.load();
          document.fonts.add(face);
          faceLoaded = true;
          // Styled faces (e.g. "DejaVuSans-Bold") must ALSO be registered
          // under their base family with the right weight/style descriptors.
          // Spans render as family "DejaVuSans" + font-weight:700; without
          // this registration the browser only finds the regular face and
          // synthesizes a faux bold that doesn't match the document.
          var baseName = stripSubsetPrefix(names[j]).replace(/-(BoldItalic|BoldOblique|Bold|Italic|Oblique)$/i, "");
          var styleSuffix = (stripSubsetPrefix(names[j]).match(/-(BoldItalic|BoldOblique|Bold|Italic|Oblique)$/i) || [])[1] || "";
          if (styleSuffix && baseName && baseName !== names[j]) {
            var styledFace = new FontFace(baseName, source, {
              weight: /bold/i.test(styleSuffix) ? "700" : "400",
              style: /(italic|oblique)/i.test(styleSuffix) ? "italic" : "normal"
            });
            await styledFace.load();
            document.fonts.add(styledFace);
          }
        } catch (_) { /* Export can still use fallback if the browser rejects a face. */ }
      }
      // Record that this asset's real embedded glyphs are available as a browser
      // face, so the edit DOM uses them instead of a system fallback. Mark the
      // elements that reference it (see shouldUseBrowserFallbackFont): a subset
      // CID font frequently maps glyphs to low (<32) codes, which used to force
      // every such font — even fully-loadable TrueType subsets like Google Docs'
      // Roboto/Pacifico — onto Times New Roman the moment edit mode opened.
      if (faceLoaded) {
        asset.__faceLoaded = true;
        markAssetFontLoadResult(model, asset.id, true);
      } else {
        markAssetFontLoadResult(model, asset.id, false);
      }
    }
  }

  function stripSubsetPrefix(name) {
    return String(name || "").replace(/^[A-Z]{6}\+/, "");
  }

  function browserFamilyForPdfName(name) {
    var clean = stripSubsetPrefix(name);
    if (/^(Z003|Zapf|URWChancery|Chancery)/i.test(clean)) return "Z003";
    if (/^Arial/i.test(clean) || /^Helvetica/i.test(clean)) return "Arial";
    if (/^Times(NewRoman|NewRomanPS)?/i.test(clean)) return "Times New Roman";
    if (/^Courier/i.test(clean)) return "Courier New";
    return clean.replace(/-(Bold|Italic|Oblique|BoldItalic|BoldOblique).*$/i, "").replace(/MT$/i, "") || clean;
  }

  // Weight/slant detection that also understands foundry ABBREVIATIONS — many
  // subset names use them (e.g. "HelveticaNeueLTStd-Bd" / "-It"). A plain
  // /bold/ or /italic/ test misses these, so bold/italic text was rendered at
  // regular weight/upright in edit mode.
  function nameLooksBold(name) {
    var s = String(name || "");
    return /bold|black|heavy/i.test(s) ||
      /(?:^|[-\s_])(?:bd|blk|hv|semibd|demibd|sb)(?:$|[-\s_\d])/i.test(s);
  }
  function nameLooksItalic(name) {
    var s = String(name || "");
    return /italic|oblique|slanted/i.test(s) ||
      /(?:^|[-\s_])(?:it|ita|obl)(?:$|[-\s_\d])/i.test(s);
  }

  function standardExportFontForName(name) {
    var clean = stripSubsetPrefix(name);
    if (/^(Z003|Zapf|URWChancery|Chancery)/i.test(clean)) return "ZapfChancery-MediumItalic";
    var bold = nameLooksBold(clean);
    var italic = nameLooksItalic(clean);
    // Classify metric-equivalent families too (Tinos/Liberation/Nimbus...),
    // not just literal Times/Courier prefixes — a "LiberationSerif-Bold"
    // subset must fall back to Times-Bold, not Helvetica.
    var low = clean.toLowerCase();
    var base = /^times|tinos|liberation ?serif|liberationserif|nimbus ?rom|nimbusrom|thorndale/.test(low) ? "Times"
      : /^courier|cousine|liberation ?mono|liberationmono|nimbus ?mono|nimbusmono|cumberland/.test(low) ? "Courier"
      : "Helvetica";
    if (base === "Times") return bold && italic ? "Times-BoldItalic" : bold ? "Times-Bold" : italic ? "Times-Italic" : "Times-Roman";
    return bold && italic ? base + "-BoldOblique" : bold ? base + "-Bold" : italic ? base + "-Oblique" : base;
  }

  // The name with the most style/family signal wins. A run's displayFontName
  // is often a mapped browser family ("Times New Roman") that lost the Bold
  // token, and element.font can even be a bare PDF resource name ("F4") when
  // the run kept its canonical asset binding — classifying THAT produced
  // "Helvetica" regular for a Times-Bold subset. Score every candidate name
  // and let element.fontWeight/fontStyle fill whatever the winner lacks.
  function bestFallbackFontName(element, asset) {
    var metrics = (element && element.sourcePdfFontMetrics) || {};
    var candidates = [
      element && element.displayFontName,
      asset && asset.name,
      asset && asset.exportProgram && asset.exportProgram.name,
      metrics.baseFontName,
      metrics.importFontName,
      element && element.font
    ];
    var best = null, bestScore = -1;
    candidates.forEach(function (cand) {
      if (!cand) return;
      var clean = stripSubsetPrefix(String(cand));
      if (!/[a-z]{3}/i.test(clean)) return; // resource-ish names ("F4", "TT0") carry no signal
      var score = 0;
      if (/times|tinos|liberation|nimbus|thorndale|cousine|cumberland|helvetica|arial|arimo|albany|courier|zapf|chancery/i.test(clean)) score += 2;
      if (nameLooksBold(clean)) score += 1;
      if (nameLooksItalic(clean)) score += 1;
      if (score > bestScore) { bestScore = score; best = clean; }
    });
    return best || String((element && (element.displayFontName || element.font)) || "Helvetica");
  }

  function styledExportFont(element, family) {
    var name = String(family || element.displayFontName || element.font || "Helvetica");
    if (String(element.fontWeight || "").toLowerCase() === "bold" ||
        Number(element.fontWeight) >= 700) name += "-Bold";
    if (String(element.fontStyle || "").toLowerCase() === "italic") name += "-Italic";
    return standardExportFontForName(name);
  }

  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView && ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset || 0, value.byteLength || 0);
    }
    if (Array.isArray(value)) return new Uint8Array(value);
    return null;
  }

  // Lazy catalog of Google Fonts (fonts-main/) for the JSON editor's
  // font-swap path. The legacy editor maintains the same map in a closure;
  // we duplicate it here because we can't reach into that scope.
  var _jsonCatalogMap = null;
  var _jsonCatalogPromise = null;
  function loadJsonFontCatalog() {
    if (_jsonCatalogPromise) return _jsonCatalogPromise;
    _jsonCatalogPromise = (async function () {
      try {
        var res = await fetch("./fonts-catalog.json");
        if (!res.ok) return null;
        var data = await res.json();
        var map = new Map();
        (data || []).forEach(function (entry) {
          if (entry && entry.family) map.set(String(entry.family).toLowerCase(), entry);
        });
        _jsonCatalogMap = map;
        return map;
      } catch (_) { return null; }
    })();
    return _jsonCatalogPromise;
  }

  async function fetchFontBytesForFamily(family) {
    if (!family) return null;
    // 1. Existing window.fontCache (legacy editor populates this for any font
    //    already loaded via its dropdown / upload flow).
    if (window.fontCache instanceof Map && window.fontCache.has(family)) {
      var entry = window.fontCache.get(family);
      var bytes = toBytes(entry && (entry.ttfBytes || entry.bytes));
      if (bytes && bytes.length) {
        return { bytes: bytes, type: /^opentype$/i.test(String(entry.type || "")) ? "opentype" : "truetype", file: family };
      }
    }
    // 2. fonts-main catalog (Google Fonts bundled with the app).
    var catalog = await loadJsonFontCatalog();
    if (catalog) {
      var hit = catalog.get(String(family).toLowerCase());
      if (hit) {
        var pick = (hit.fonts || []).find(function (f) { return f.weight === 400 && f.style === "normal"; })
          || (hit.fonts || []).find(function (f) { return f.style === "normal"; })
          || (hit.fonts || [])[0];
        if (pick) {
          try {
            var url = "./fonts-main/" + hit.dir + "/" + pick.file;
            var res = await fetch(url);
            if (res.ok) {
              var bytes2 = new Uint8Array(await res.arrayBuffer());
              return { bytes: bytes2, type: /\.otf$/i.test(pick.file) ? "opentype" : "truetype", file: pick.file };
            }
          } catch (_) { /* fall through */ }
        }
      }
    }
    // 3. A font installed on THIS device (Local Font Access API). The font
    //    picker captured the FontData when the user loaded system fonts; read
    //    its actual file bytes so the chosen face EMBEDS on save instead of
    //    silently collapsing to a base-14 fallback.
    try {
      if (window.__kpLocalFonts instanceof Map) {
        var fd = window.__kpLocalFonts.get(String(family).toLowerCase());
        if (fd && typeof fd.blob === "function") {
          var fbBlob = await fd.blob();
          var fbBytes = new Uint8Array(await fbBlob.arrayBuffer());
          if (fbBytes.length) {
            var isOtf = fbBytes.length > 4 && fbBytes[0] === 0x4F && fbBytes[1] === 0x54 && fbBytes[2] === 0x54 && fbBytes[3] === 0x4F;
            return { bytes: fbBytes, type: isOtf ? "opentype" : "truetype", file: family };
          }
        }
      }
    } catch (_) { /* fall through */ }
    return null;
  }

  // PDF resource names cannot contain whitespace or several punctuation
  // characters without escaping, and the writer just emits "/<name>" literally.
  // Strip everything risky so "Abhaya Libre" becomes "AbhayaLibre".
  function sanitizeFontResourceName(name) {
    var clean = String(name || "Font").replace(/[\s()<>\[\]{}\/%#"'`]/g, "");
    return clean || "Font";
  }

  async function ensureFontAssetForFamily(family) {
    if (!family || !state.model) return null;
    var assets = state.model.assets.fonts = state.model.assets.fonts || [];
    var resourceName = sanitizeFontResourceName(family);
    var existing = assets.find(function (a) {
      if (!a) return false;
      if (a.name === resourceName) return true;
      if (Array.isArray(a.aliases) && (a.aliases.indexOf(family) !== -1 || a.aliases.indexOf(resourceName) !== -1)) return true;
      return false;
    });
    if (existing && existing.exportProgram && existing.exportProgram.bytes instanceof Uint8Array) {
      return existing;
    }
    var found = await fetchFontBytesForFamily(family);
    if (!found || !found.bytes || !found.bytes.length) return null;
    // Make sure the browser can render the family (CSS @font-face).
    try {
      var face = new FontFace(family, found.bytes.buffer.slice(
        found.bytes.byteOffset,
        found.bytes.byteOffset + found.bytes.byteLength
      ));
      await face.load();
      document.fonts.add(face);
    } catch (_) { /* CSS face is best-effort */ }
    var type = found.type === "opentype" ? "opentype" : "truetype";
    var asset = {
      id: "font-user-" + (assets.length + 1),
      name: resourceName,                 // PDF resource name (no spaces)
      aliases: [family, resourceName],    // CSS family name preserved as alias
      originalType: type,
      sourceProgram: { type: type, bytes: found.bytes },
      exportProgram: { type: type, name: resourceName, bytes: found.bytes }
    };
    assets.push(asset);
    return asset;
  }

  // Save-time barrier: for every user-styled run whose bound font asset has no
  // embeddable bytes yet, resolve the real bytes for its chosen family (catalog
  // fetch or a captured system-font blob) and re-bind the run. Without this, a
  // run that was styled before its bytes finished loading — or a system font
  // with no catalog entry — falls through to a single base-14 substitute, so
  // multiple distinct fonts all render as one wrong font on save.
  async function ensureAllRunFontAssetsReady() {
    if (!state.model || !state.model.page) return;
    var els = state.model.page.elements || [];
    var assets = state.model.assets.fonts = state.model.assets.fonts || [];
    var byId = {};
    assets.forEach(function (a) { if (a && a.id) byId[a.id] = a; });
    var resolvedByFamily = {};
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el || el.type !== "text" || el.__jsonOmitted || !String(el.text || "").length) continue;
      var fam = el.displayFontName;
      if (!fam) continue; // untouched original-PDF run — leave its font alone
      var bound = el.fontAssetId ? byId[el.fontAssetId] : null;
      if (bound && bound.exportProgram && bound.exportProgram.bytes instanceof Uint8Array && bound.exportProgram.bytes.length) continue;
      var key = String(fam).toLowerCase();
      var resolved = resolvedByFamily[key];
      if (resolved === undefined) {
        try { resolved = await ensureFontAssetForFamily(fam); } catch (_) { resolved = null; }
        resolvedByFamily[key] = resolved || null;
      }
      if (resolved) {
        el.fontAssetId = resolved.id;
        el.font = resolved.name;
        byId[resolved.id] = resolved;
      }
    }
  }

  async function supplementFontsFromViewer(elements, pageDiv, assets) {
    var pageKey = pageDiv && pageDiv.dataset && pageDiv.dataset.pageKey;
    var cache = pageKey && window.__pdfFontCachesByPage instanceof Map
      ? window.__pdfFontCachesByPage.get(pageKey)
      : null;
    if (!(cache instanceof Map) && window.fontCache instanceof Map) cache = window.fontCache;
    // Installing the viewer's font faces (KeyFont OTF conversion per font, ~1-2s
    // each) is the single biggest cost of entering edit mode. But for any font
    // whose embedded program was already converted by buildCanonicalFontAssets
    // and loaded by loadModelFonts, the viewer face is redundant — the run
    // renders with the canonical embedded face (displayFontName below points at
    // it). So install the viewer faces only for run-bearing resources that have
    // NO canonical asset, and do it WITHOUT blocking edit-mode entry (it's a
    // fallback face that can finish painting just after the page opens).
    var needsViewerInstall = false;
    if (cache instanceof Map) {
      cache.forEach(function (entry, resourceName) {
        if (needsViewerInstall) return;
        var hasRuns = (elements || []).some(function (element) {
          return element && element.type === "text" && element.font === resourceName;
        });
        if (!hasRuns) return;
        var covered = (assets || []).some(function (a) {
          return a && a.exportProgram && a.exportProgram.bytes instanceof Uint8Array &&
            a.aliases && a.aliases.indexOf(resourceName) !== -1;
        });
        if (!covered) needsViewerInstall = true;
      });
    } else {
      needsViewerInstall = true; // no cache metadata — preserve old behavior
    }
    if (needsViewerInstall && pageKey && typeof window.__pdfInstallFontsForEditing === "function") {
      Promise.resolve()
        .then(function () { return window.__pdfInstallFontsForEditing({ pageKey: pageKey }); })
        .catch(function () { /* Optional fallback faces; failure is non-fatal. */ });
    }
    if (!(cache instanceof Map)) return assets;
    cache.forEach(function (entry, resourceName) {
      var runs = (elements || []).filter(function (element) {
        return element && element.type === "text" && element.font === resourceName;
      });
      if (!runs.length) return;
      var resolvedName = stripSubsetPrefix(entry && (entry.cssFamily || entry.name) || resourceName);
      var family = browserFamilyForPdfName(resolvedName);
      var bytes = toBytes(entry && entry.ttfBytes);
      var asset = assets.find(function (candidate) {
        return candidate.aliases && candidate.aliases.indexOf(resourceName) !== -1;
      });
      if (!asset && bytes && bytes.length) {
        asset = {
          id: "font-" + (assets.length + 1),
          name: resolvedName || resourceName,
          aliases: [resourceName],
          originalType: "truetype",
          __sourceEmbedded: false, // viewer-cache face (substitute for an unembedded font)
          sourceProgram: { type: "truetype", bytes: bytes },
          exportProgram: { type: "truetype", name: resolvedName || resourceName, bytes: bytes }
        };
        assets.push(asset);
      }
      // Prefer the embedded font program's OWN browser face (built by
      // buildCanonicalFontAssets and loaded by loadModelFonts) whenever it
      // exists. ISO 32000-2 §9.6.5.2: an embedded Type1/Type1C(CFF) program
      // carries the document's real glyphs keyed by name — they must be used,
      // not a substitute. browserFamilyForPdfName collapses distinct embedded
      // faces onto base-14 families (e.g. HelveticaNeueLTW1G-Roman -> "Arial"),
      // which silently swapped real document fonts for Arial in edit mode even
      // though the embedded glyphs loaded fine. The fallback family is only
      // correct when there is no usable embedded program to render with.
      var embeddedAsset = asset && asset.exportProgram &&
        asset.exportProgram.bytes instanceof Uint8Array ? asset : null;
      runs.forEach(function (element) {
        element.sourceFontResource = resourceName;
        element.displayFontName = embeddedAsset
          ? embeddedAsset.name
          : (family || (asset ? asset.name : null));
        element.fontWeight = nameLooksBold(resolvedName) ? "700" : "400";
        element.fontStyle = nameLooksItalic(resolvedName) ? "italic" : "normal";
        if (asset) {
          element.fontAssetId = asset.id;
          element.font = asset.name;
        } else {
          element.font = standardExportFontForName(resolvedName);
        }
      });
    });
    return assets;
  }

  function modelFontName(model, element) {
    var resolved = resolveModelFontName(model, element);
    logEditFontSubstitution(model, element, resolved);
    return resolved;
  }

  // Metric-compatible substitute family that is ACTUALLY bundled/loaded as a
  // webfont in this editor (Tinos↔Times, Arimo↔Arial/Helvetica, CourierPrime↔
  // Courier, Z003↔ZapfChancery). Returns null for families we do not bundle so
  // the caller leaves the generic fallback. Used to build the span's font-family
  // FALLBACK — not to replace the primary face.
  function bundledFamilyForPdfName(name) {
    var low = stripSubsetPrefix(String(name || "")).toLowerCase();
    if (!low) return null;
    if (/^(z003|zapf|urwchancery|chancery)/.test(low)) return "Z003";
    if (/(^|[^a-z])(times|tinos|thorndale)|liberation ?serif|liberationserif|nimbus ?rom|nimbusrom/.test(low)) return "Tinos";
    if (/(^|[^a-z])(arial|helvetica|arimo|albany|verdana|tahoma|segoe|roboto|open ?sans|calibri)|liberation ?sans|liberationsans|nimbus ?san|nimbussan/.test(low)) return "Arimo";
    if (/(^|[^a-z])(courier|cousine|cumberland|consol|mono)|courier ?prime|courierprime|liberation ?mono|liberationmono|nimbus ?mono|nimbusmono/.test(low)) return "CourierPrime";
    return null;
  }

  // Build the span's CSS font-family: the resolved primary face, then a bundled
  // metric-compatible fallback (Tinos/Arimo/CourierPrime), then a matching
  // generic. The embedded fonts here are SUBSETS — they only contain the glyphs
  // the document already used — so a newly typed character that isn't in the
  // subset would otherwise fall to the generic sans (wrong for a Times document)
  // or render as tofu. Falling to the bundled full Times (Tinos) instead keeps
  // new characters in the right typeface with all glyphs present.
  function editorFontFamilyStack(model, element) {
    var primary = modelFontName(model, element);
    var bundled = bundledFamilyForPdfName(primary);
    var serif = bundled === "Tinos";
    var mono = bundled === "CourierPrime";
    var generic = mono ? "monospace" : serif || bundled === "Z003" ? "serif" : "sans-serif";
    var stack = '"' + String(primary).replace(/"/g, "") + '"';
    if (bundled && bundled !== primary) stack += ', "' + bundled + '"';
    // Keep a system name too (present on some OSes) before the generic.
    if (serif) stack += ', "Times New Roman"';
    else if (bundled === "Arimo") stack += ', Arial';
    else if (mono) stack += ', "Courier New"';
    return stack + ", " + generic;
  }

  function resolveModelFontName(model, element) {
    if (shouldUseBrowserFallbackFont(element)) {
      var metrics = element && element.sourcePdfFontMetrics || {};
      return browserFamilyForPdfName(metrics.baseFontName || element.displayFontName || metrics.importFontName || metrics.exportFontName || element.font);
    }
    if (element.displayFontName) return element.displayFontName;
    var fonts = model.assets && model.assets.fonts || [];
    var asset = fonts.find(function (candidate) { return candidate.id === element.fontAssetId; });
    return asset ? asset.name : (element.font || "Arial");
  }

  function embeddedAssetForElement(model, element) {
    var fonts = model && model.assets && model.assets.fonts || [];
    return fonts.find(function (candidate) { return candidate && candidate.id === element.fontAssetId; }) || null;
  }

  function usesExactLoadedEmbeddedFace(model, element) {
    if (!element || !element.__embeddedFaceLoaded) return false;
    var asset = embeddedAssetForElement(model, element);
    if (!asset || !asset.exportProgram || !(asset.exportProgram.bytes instanceof Uint8Array)) return false;
    return resolveModelFontName(model, element) === asset.name;
  }

  function renderFontWeight(model, element) {
    var weight = element && element.fontWeight || "400";
    var asset = usesExactLoadedEmbeddedFace(model, element) ? embeddedAssetForElement(model, element) : null;
    if (asset && Number(weight) >= 700 && nameLooksBold(asset.name)) return "400";
    return weight;
  }

  function renderFontStyle(model, element) {
    var style = element && element.fontStyle || "normal";
    var asset = usesExactLoadedEmbeddedFace(model, element) ? embeddedAssetForElement(model, element) : null;
    if (asset && style === "italic" && nameLooksItalic(asset.name)) return "normal";
    return style;
  }

  // Layer-2 replacement log: warn once per font ONLY when a run that owns a
  // usable embedded face still renders with a different (substitute) family —
  // i.e. the document's real glyphs are being dropped in edit mode. Runs that
  // resolve to their own embedded asset are the correct case and stay silent.
  function logEditFontSubstitution(model, element, resolved) {
    if (typeof window === "undefined") return;
    var fonts = (model && model.assets && model.assets.fonts) || [];
    var asset = fonts.find(function (a) { return a && a.id === element.fontAssetId; });
    var hasEmbedded = !!(asset && asset.exportProgram && asset.exportProgram.bytes instanceof Uint8Array);
    var usesEmbedded = !!(asset && (asset.name === resolved ||
      (Array.isArray(asset.aliases) && asset.aliases.indexOf(resolved) !== -1)));
    if (!hasEmbedded || usesEmbedded) return;
    var seen = window.__editFontSubLogged || (window.__editFontSubLogged = new Set());
    var key = String(element && element.font) + "|" + String(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    console.warn("[FontReplace] EDIT MODE: run font \"" + String(element && element.font) +
      "\" has a loaded embedded face but is rendering as substitute family \"" + resolved +
      "\" — document glyphs dropped.", {
        embeddedAsset: asset && asset.name,
        reason: shouldUseBrowserFallbackFont(element)
          ? "shouldUseBrowserFallbackFont=true"
          : "displayFontName override points to a non-embedded family"
      });
  }

  function shouldUseBrowserFallbackFont(element) {
    if (element && element.__useBrowserFallbackFont) return true;
    // The embedded font was successfully loaded as a browser face, so render the
    // document's real glyphs rather than a system substitute. Without this gate,
    // the low-code heuristic below misfires on ordinary subset CID fonts (Google
    // Docs Roboto/Pacifico/etc.) and reverts them to Times New Roman on edit.
    if (element && element.__embeddedFaceLoaded) return false;
    var metrics = element && element.sourcePdfFontMetrics;
    // CFF/Type1 cannot be loaded by the browser directly, but this editor wraps
    // them into OpenType via keyfont. Do not force fallback before that attempt;
    // fallback is only correct after the conversion/load actually failed.
    if (/^(cff|type1)$/i.test(String(metrics && metrics.embeddedFontType || ""))) {
      return !!(element && element.__embeddedFaceFailed);
    }
    var encoding = element && element.sourceEncoding;
    var map = encoding && encoding.unicodeToCodeMap;
    if (!map || typeof map !== "object") return false;
    return Object.keys(map).some(function (key) {
      var code = Number(map[key]);
      return Number.isFinite(code) && code > 0 && code < 32;
    });
  }

  function pdfMetricWidth(element) {
    var metrics = element && element.sourcePdfFontMetrics;
    var encoding = element && element.sourceEncoding;
    var map = encoding && encoding.unicodeToCodeMap;
    if (!metrics || !map || typeof map !== "object") return 0;
    var firstChar = Number(metrics.firstChar);
    var widths = metrics.widths;
    if (!widths || !Number.isFinite(firstChar)) return 0;
    var fontSize = Number(element.fontSize) || 12;
    var scale = Number.isFinite(Number(element.textScale)) ? Number(element.textScale) : 1;
    var charSpacing = Number(element.charSpacing) || 0;
    var wordSpacing = Number(element.wordSpacing) || 0;
    var text = String(element.text || "");
    var total = 0;
    for (var i = 0; i < text.length; i++) {
      var ch = text.charAt(i);
      var code = Number(map[ch]);
      if (!Number.isFinite(code)) code = ch.charCodeAt(0);
      var width = Number(metrics.missingWidth);
      var index = code - firstChar;
      var rawWidth = null;
      if (Array.isArray(widths)) {
        if (index >= 0 && index < widths.length) rawWidth = widths[index];
      } else if (typeof widths === "object") {
        rawWidth = Object.prototype.hasOwnProperty.call(widths, code) ? widths[code] : null;
      }
      if (Number.isFinite(Number(rawWidth))) {
        width = Number(rawWidth);
      }
      if (!Number.isFinite(width) || width <= 0) width = 500;
      total += width * fontSize / 1000;
      if (i < text.length - 1) total += charSpacing * scale;
      if (code === 32) total += wordSpacing * scale;
    }
    return Math.max(0, total * scale);
  }

  function plausibleTextAdvance(width, element, text) {
    var value = Number(width);
    if (!(value > 0)) return false;
    if (element && element.__ocr) return true;
    var source = String(text != null ? text : (element && element.text) || "");
    var visibleChars = source.replace(/\s+/g, "").length;
    if (visibleChars >= 4) {
      var fontSize = Number(element && element.fontSize) || 12;
      if (value < visibleChars * fontSize * 0.08) return false;
    }
    return true;
  }

  function measuredWidth(element, model) {
    var pdfWidth = pdfMetricWidth(element);
    if (plausibleTextAdvance(pdfWidth, element)) return Math.max(1, pdfWidth);
    var canvas = measuredWidth.canvas || (measuredWidth.canvas = document.createElement("canvas"));
    var context = canvas.getContext("2d");
    // Prefer the precise source-font advance width captured at import time
    // (PDFToMaker stores it from the real font /Widths). Canvas measureText
    // falls back to Arial when the embedded font isn't loaded, which over- or
    // under-estimates serif/math fonts and corrupts inter-run gap detection.
    var stored = Number(element && element.sourceAdvanceWidth);
    if (plausibleTextAdvance(stored, element)) {
      return Math.max(1, stored);
    }
    context.font = (Number(element.fontSize) || 12) + 'px "' + modelFontName(model, element) + '", Arial';
    var text = String(element.text || "");
    var width = context.measureText(text).width;
    width += Math.max(0, text.length - 1) * (Number(element.charSpacing) || 0);
    return Math.max(1, width);
  }

  function measuredTextWidth(element, model, text) {
    var clone = cloneElement(element || {});
    clone.text = String(text || "");
    clone.sourceAdvanceWidth = null;
    var width = pdfMetricWidth(clone);
    if (plausibleTextAdvance(width, clone, text)) return width;
    var canvas = measuredWidth.canvas || (measuredWidth.canvas = document.createElement("canvas"));
    var context = canvas.getContext("2d");
    context.font = (Number(element && element.fontSize) || 12) + 'px "' + modelFontName(model, element) + '", Arial';
    var source = String(text || "");
    width = context.measureText(source).width;
    width += Math.max(0, source.length - 1) * (Number(element && element.charSpacing) || 0);
    return Math.max(0, width);
  }

  function sampleCanvasRgb(canvas, x, y) {
    if (!canvas || typeof canvas.getContext !== "function") return null;
    var cx = Math.max(0, Math.min((Number(canvas.width) || 1) - 1, Math.round(Number(x) || 0)));
    var cy = Math.max(0, Math.min((Number(canvas.height) || 1) - 1, Math.round(Number(y) || 0)));
    try {
      var px = canvas.getContext("2d", { willReadFrequently: true }).getImageData(cx, cy, 1, 1).data;
      return [px[0], px[1], px[2]];
    } catch (_) {
      return null;
    }
  }

  function rgbDistance(a, b) {
    if (!a || !b) return 0;
    var dr = (a[0] || 0) - (b[0] || 0);
    var dg = (a[1] || 0) - (b[1] || 0);
    var db = (a[2] || 0) - (b[2] || 0);
    return Math.sqrt(dr * dr + dg * dg + db * db);
  }

  function textPaintOrderOccluders(model, backgroundCanvas) {
    var occluders = [];
    if (!model || !model.page || !backgroundCanvas) return occluders;
    var page = model.page;
    var pageW = Number(page.width) || 0;
    var pageH = Number(page.height) || 0;
    if (!(pageW > 0) || !(pageH > 0)) return occluders;
    var sx = (Number(backgroundCanvas.width) || pageW) / pageW;
    var sy = (Number(backgroundCanvas.height) || pageH) / pageH;
    (page.elements || []).forEach(function (element) {
      if (!element || element.type !== "text" || element.__ocr) return;
      var text = String(element.text || "");
      if (text.replace(/\s+/g, "").length < 2) return;
      var first = text.search(/\S/);
      if (first < 0) return;
      var x0 = Number(element.x) || 0;
      var baseline = Number(element.y) || 0;
      var fs = Number(element.fontSize) || 12;
      var sampleY = (pageH - (baseline + fs * 0.35)) * sy;
      var baseX = (x0 + measuredTextWidth(element, model, text.slice(0, first)) +
        measuredTextWidth(element, model, text.charAt(first)) * 0.5) * sx;
      var base = sampleCanvasRgb(backgroundCanvas, baseX, sampleY);
      if (!base) return;
      var trimAt = -1;
      for (var i = first; i < text.length; i++) {
        var ch = text.charAt(i);
        if (/\s/.test(ch)) continue;
        var right = x0 + measuredTextWidth(element, model, text.slice(0, i + 1));
        var sample = sampleCanvasRgb(backgroundCanvas, (right - Math.max(0.5, fs * 0.03)) * sx, sampleY);
        if (rgbDistance(base, sample) <= 80) continue;
        var rest = text.slice(i).replace(/\s+/g, "");
        if (rest.length < 1) continue;
        var changed = 0;
        var checked = 0;
        for (var j = i; j < text.length; j++) {
          if (/\s/.test(text.charAt(j))) continue;
          var rj = x0 + measuredTextWidth(element, model, text.slice(0, j + 1));
          var sj = sampleCanvasRgb(backgroundCanvas, (rj - Math.max(0.5, fs * 0.03)) * sx, sampleY);
          checked++;
          if (rgbDistance(base, sj) > 80) changed++;
        }
        if (checked && changed / checked >= 0.75 && i > first) {
          trimAt = i;
          break;
        }
      }
      if (trimAt > first) {
        var left = x0 + measuredTextWidth(element, model, text.slice(0, trimAt));
        var right = x0 + measuredTextWidth(element, model, text);
        var pad = Math.max(1, fs * 0.08);
        occluders.push({
          left: Math.max(0, left - pad),
          top: Math.max(0, pageH - (baseline + fs * 1.05) - pad),
          width: Math.max(1, Math.min(pageW, right + pad) - Math.max(0, left - pad)),
          height: Math.max(1, Math.min(pageH, pageH - (baseline - fs * 0.25) + pad) - Math.max(0, pageH - (baseline + fs * 1.05) - pad))
        });
      }
    });
    return occluders;
  }

  function buildTextOcclusionLayer(model, backgroundCanvas, dispW, dispH) {
    var rects = textPaintOrderOccluders(model, backgroundCanvas);
    if (!rects.length || !backgroundCanvas || !model || !model.page) return null;
    var layer = document.createElement("div");
    layer.className = "json-edit-occlusion-layer";
    layer.style.width = dispW + "px";
    layer.style.height = dispH + "px";
    var pageW = Number(model.page.width) || dispW;
    var pageH = Number(model.page.height) || dispH;
    var sx = (Number(backgroundCanvas.width) || pageW) / pageW;
    var sy = (Number(backgroundCanvas.height) || pageH) / pageH;
    rects.forEach(function (r) {
      var patch = document.createElement("canvas");
      var sw = Math.max(1, Math.round(r.width * sx));
      var sh = Math.max(1, Math.round(r.height * sy));
      patch.width = sw;
      patch.height = sh;
      patch.style.position = "absolute";
      patch.style.left = r.left + "px";
      patch.style.top = r.top + "px";
      patch.style.width = r.width + "px";
      patch.style.height = r.height + "px";
      var ctx = patch.getContext("2d");
      if (ctx) {
        ctx.drawImage(
          backgroundCanvas,
          Math.max(0, Math.round(r.left * sx)),
          Math.max(0, Math.round(r.top * sy)),
          sw,
          sh,
          0,
          0,
          sw,
          sh
        );
      }
      layer.appendChild(patch);
    });
    return layer;
  }

  function visibleElementBounds(element, model, x) {
    var text = String(element && element.text || "");
    var left = Number(x);
    if (!Number.isFinite(left)) left = Number(element && element.x) || 0;
    var fullRight = left + measuredWidth(element, model);
    var first = text.search(/\S/);
    if (first < 0) return { left: left, right: left, width: 0, fullRight: fullRight };
    var last = text.length - 1;
    while (last >= first && /\s/.test(text.charAt(last))) last--;
    // ISO 32000-2 defines glyph width as text-position displacement, and notes
    // that this is distinct from glyph outline dimensions. sourceAdvanceWidth is
    // useful for preserving PDF text positioning, but it is not a textbox bound:
    // it may include TJ kerning, justification movement, or column/table gaps.
    // Bounds for edit hitboxes must therefore be computed from the visible text
    // itself, with leading/trailing whitespace trimmed, not from the full run
    // displacement to the next text position.
    var leading = first > 0 ? measuredTextWidth(element, model, text.slice(0, first)) : 0;
    if (first > 0) leading += (Number(element && element.charSpacing) || 0);
    var visible = measuredTextWidth(element, model, text.slice(first, last + 1));
    var visibleLeft = left + leading;
    return {
      left: visibleLeft,
      right: Math.max(visibleLeft, visibleLeft + visible),
      width: Math.max(0, visible),
      fullRight: fullRight
    };
  }

  // Concatenate a line's runs into its text. PDF word spaces between adjacent
  // runs are often POSITIONAL gaps rather than literal space characters (most
  // commonly at a font/style boundary, e.g. roman "of" followed by italic "x").
  // Joining run.text with "" drops those spaces ("of x" -> "ofx"), so re-insert
  // a single space wherever the horizontal gap to the previous run looks like a
  // word break and neither side already carries whitespace.
  function joinRunsWithGaps(runs, model) {
    var out = "";
    for (var i = 0; i < runs.length; i++) {
      var el = runs[i].element;
      var t = String(el.text || "");
      if (out.length && t.length && !/\s$/.test(out) && !/^\s/.test(t)) {
        var prev = runs[i - 1];
        var prevRight = visibleElementBounds(prev.element, model, prev.x).right;
        var gap = Number(runs[i].x) - prevRight;
        var fs = Math.max(Number(prev.element.fontSize) || 12, Number(el.fontSize) || 12);
        var diffFont = String(prev.element.fontName || prev.element.font || "") !==
                       String(el.fontName || el.font || "");
        var alnumBoundary = /[\w)\]]$/.test(out) && /^[\w(\[]/.test(t);
        // same-font word space: clear positive gap; cross-font word space: the
        // measured edges can touch or slightly overlap, so allow a small
        // negative tolerance but require an alphanumeric word boundary.
        if (gap > 0.15 * fs || (diffFont && alnumBoundary && gap > -0.25 * fs)) {
          out += " ";
        }
      }
      out += t;
    }
    return out;
  }

  function cloneElement(element) {
    var copy = {};
    Object.keys(element || {}).forEach(function (key) {
      copy[key] = element[key];
    });
    return copy;
  }

  // ─── Highlight anchoring (edit-mode integration) ───
  // Highlights are absolute-positioned /Highlight annotations in PDF user
  // space. On edit entry we CONSUME them and tag the text elements each one
  // covers (__hlColor/__hlId), so the highlight rides along as those runs move,
  // reflow, or are deleted — the run's DOM background IS the highlight. On exit
  // we rebuild highlight annotations from the tagged runs' final positions.
  function measuredElementWidth(element) {
    var w = Number(element.advanceWidth);
    if (Number.isFinite(w) && w > 0) return w;
    w = Number(element.width);
    if (Number.isFinite(w) && w > 0) return w;
    var text = String(element.text || "");
    return text.length * (Number(element.fontSize) || 12) * 0.5;
  }
  // Correct the per-glyph advance width for text drawn glyph-by-glyph.
  //
  // Some PDFs place EVERY glyph with its own Td (each at an absolute text-matrix
  // position) and give the CID font no /W array — so the only advance available
  // at extraction is the nominal /DW (a single constant ~font-size value, e.g.
  // 13.2 for a Times G AND a Times r alike). That constant is wrong: the real
  // drawn advance of each glyph is the distance to the NEXT glyph. positionRuns'
  // gap-collapse trusts that nominal advance, so for a wide letter (G, real ink
  // ~17px) it computes previousRight = x + 13.2, sees a phantom ~4px gap to the
  // correctly-placed next glyph, and SNAPS it leftward — flattening the whole
  // line's proportional spacing into a uniform pitch (the "Gr ün" / "gün" /
  // dropped-letter garble). The glyph x positions themselves are correct (they
  // come straight from the text matrix), so the fix is to feed each glyph its
  // TRUE advance = gap to the next glyph. Then the phantom gap is ~0, nothing
  // collapses, and the real embedded font renders tight (matches the external
  // renderer) with no scaling/distortion.
  //
  // Scoped to the per-glyph signature — a single-character run whose same-line
  // neighbour is ALSO a single character — so ordinary multi-glyph runs (which
  // carry accurate /Widths-based advances) are never touched. A big jump to the
  // neighbour (word space / line end, > ~2.5em) is left as the stored advance.
  function deriveAdvanceWidthsFromPositions(model) {
    try {
      var els = (model && model.page && model.page.elements) || [];
      var byLine = {};
      els.forEach(function (e) {
        if (!e || e.type !== "text" || e.__jsonOmitted) return;
        if (!Number.isFinite(Number(e.x)) || !Number.isFinite(Number(e.y))) return;
        var key = Math.round(Number(e.y));
        (byLine[key] || (byLine[key] = [])).push(e);
      });
      var isSingleGlyph = function (e) { return String((e && e.text) || "").length === 1; };
      Object.keys(byLine).forEach(function (k) {
        var line = byLine[k].sort(function (a, b) { return (Number(a.x) || 0) - (Number(b.x) || 0); });
        for (var i = 0; i < line.length; i++) {
          var cur = line[i], nxt = line[i + 1];
          var fs = Number(cur.fontSize) || 12;
          var stored = Number(cur.sourceAdvanceWidth);
          var hasStored = Number.isFinite(stored) && stored > 0;
          if (nxt && isSingleGlyph(cur) && isSingleGlyph(nxt)) {
            // Per-glyph run: the true advance is the distance to the next glyph.
            var gap = (Number(nxt.x) || 0) - (Number(cur.x) || 0);
            if (gap > 0.1 && gap <= fs * 2.5) {
              gap = Math.round(gap * 1000) / 1000;
              cur.sourceAdvanceWidth = gap;
              cur.advanceWidth = gap;
              continue;
            }
          }
          // Not the per-glyph case (or an unusable gap): only fill a genuinely
          // missing advance; never overwrite a real /Widths-based one.
          if (!hasStored) {
            var t = String(cur.text || "");
            var adv = (nxt && (Number(nxt.x) - Number(cur.x)) > 0.1 && (Number(nxt.x) - Number(cur.x)) <= fs * 2.5)
              ? (Number(nxt.x) - Number(cur.x))
              : Math.max(fs * 0.25, t.length * fs * 0.5);
            adv = Math.round(adv * 1000) / 1000;
            cur.sourceAdvanceWidth = adv;
            if (!(Number(cur.advanceWidth) > 0)) cur.advanceWidth = adv;
          }
        }
      });
    } catch (_) {}
  }
  function importHighlightsIntoModel(model, pageIndex) {
    try {
      var bridge = (typeof window !== "undefined") && window.__pdfHighlightBridge;
      if (!bridge || typeof bridge.getForPage !== "function") return;
      var highlights = bridge.getForPage(pageIndex) || [];
      if (!highlights.length) return;
      var els = model.page.elements || [];
      var off = model.page.__cropOffset || { x: 0, y: 0 };
      var offX = Number(off.x) || 0, offY = Number(off.y) || 0;
      // Remember the source highlights so exit can re-emit (with their color,
      // opacity, id preserved) and so we can clear the originals from the view.
      state.__importedHighlights = highlights.map(function (h) {
        return { id: h.id, color: h.color, opacity: h.opacity };
      });
      highlights.forEach(function (h) {
        var quads = Array.isArray(h.quadPoints) ? h.quadPoints : [];
        if (quads.length && Array.isArray(quads[0])) quads = quads.reduce(function (a, b) { return a.concat(b); }, []);
        for (var q = 0; q + 7 < quads.length; q += 8) {
          var xs = [quads[q], quads[q + 2], quads[q + 4], quads[q + 6]].map(function (v) { return Number(v) - offX; });
          var ys = [quads[q + 1], quads[q + 3], quads[q + 5], quads[q + 7]].map(function (v) { return Number(v) - offY; });
          var qxMin = Math.min.apply(null, xs), qxMax = Math.max.apply(null, xs);
          var qyMin = Math.min.apply(null, ys), qyMax = Math.max.apply(null, ys);
          var qyMid = (qyMin + qyMax) / 2;
          els.forEach(function (el) {
            if (!el || el.type !== "text" || el.__jsonOmitted) return;
            if (!String(el.text || "").trim()) return;
            var left = Number(el.x) || 0;
            var right = left + measuredElementWidth(el);
            var baseline = Number(el.y) || 0;
            var fs = Number(el.fontSize) || 12;
            // baseline sits near the quad's vertical band, and the run overlaps
            // the quad horizontally by more than half its width.
            var vertOk = baseline >= qyMin - fs * 0.4 && baseline <= qyMax + fs * 0.2 &&
              qyMid >= baseline - fs * 0.3 && qyMid <= baseline + fs * 1.1;
            var ovl = Math.min(right, qxMax) - Math.max(left, qxMin);
            var horizOk = ovl > (right - left) * 0.35;
            if (vertOk && horizOk) {
              el.__hlColor = h.color;
              el.__hlId = h.id;
              el.__hlOpacity = h.opacity;
            }
          });
        }
      });
      // The originals are now owned by the edit model; drop the standalone
      // annotations so they neither double-draw nor save at the stale position.
      if (typeof bridge.removeForPage === "function") bridge.removeForPage(pageIndex);
    } catch (_) {}
  }
  function highlightCssColor(color, opacity) {
    var c = Array.isArray(color) ? color : [1, 0.9, 0.2];
    var r = Math.round((Number(c[0]) || 0) * 255);
    var g = Math.round((Number(c[1]) || 0) * 255);
    var b = Math.round((Number(c[2]) || 0) * 255);
    var a = Number.isFinite(Number(opacity)) ? Number(opacity) : 0.4;
    return "rgba(" + r + "," + g + "," + b + "," + Math.max(0.15, Math.min(0.6, a)) + ")";
  }
  // Rebuild highlight annotations from the tagged runs' current positions and
  // hand them back to the annotation system. Grouped per highlight id and per
  // visual line so each line becomes one quad (matching how highlights render).
  function reconcileHighlightsToAnnotations() {
    try {
      var bridge = (typeof window !== "undefined") && window.__pdfHighlightBridge;
      if (!bridge || typeof bridge.setForPage !== "function") return;
      if (!state.__importedHighlights || !state.__importedHighlights.length) return;
      var model = state.model;
      if (!model || !model.page) return;
      var off = model.page.__cropOffset || { x: 0, y: 0 };
      var offX = Number(off.x) || 0, offY = Number(off.y) || 0;
      var byId = {};
      (model.page.elements || []).forEach(function (el) {
        if (!el || el.type !== "text" || el.__jsonOmitted || el.__hlId == null) return;
        if (!String(el.text || "").trim()) return;
        (byId[el.__hlId] || (byId[el.__hlId] = [])).push(el);
      });
      var out = [];
      state.__importedHighlights.forEach(function (src) {
        var group = byId[src.id];
        if (!group || !group.length) return; // all covered text deleted -> drop
        // Split the group into visual lines by baseline.
        var lines = [];
        group.slice().sort(function (a, b) { return (Number(b.y) || 0) - (Number(a.y) || 0) || (Number(a.x) || 0) - (Number(b.x) || 0); })
          .forEach(function (el) {
            var fs = Number(el.fontSize) || 12;
            var line = lines.find(function (l) { return Math.abs(l.baseline - (Number(el.y) || 0)) <= fs * 0.6; });
            if (!line) { line = { baseline: Number(el.y) || 0, els: [] }; lines.push(line); }
            line.els.push(el);
          });
        var quadPoints = [];
        var rMinX = Infinity, rMinY = Infinity, rMaxX = -Infinity, rMaxY = -Infinity;
        lines.forEach(function (line) {
          var fs = Math.max.apply(null, line.els.map(function (e) { return Number(e.fontSize) || 12; }));
          var left = Math.min.apply(null, line.els.map(function (e) { return Number(e.x) || 0; }));
          var right = Math.max.apply(null, line.els.map(function (e) { return (Number(e.x) || 0) + measuredElementWidth(e); }));
          var top = line.baseline + fs * 0.82 + offY;
          var bot = line.baseline - fs * 0.22 + offY;
          var l = left + offX, r = right + offX;
          // QuadPoints order: x1 y1 (top-left) x2 y2 (top-right) x3 y3 (bottom-left) x4 y4 (bottom-right)
          quadPoints.push(l, top, r, top, l, bot, r, bot);
          rMinX = Math.min(rMinX, l); rMaxX = Math.max(rMaxX, r);
          rMinY = Math.min(rMinY, bot); rMaxY = Math.max(rMaxY, top);
        });
        if (!quadPoints.length) return;
        out.push({
          id: src.id, type: "highlight", color: src.color,
          opacity: Number.isFinite(Number(src.opacity)) ? Number(src.opacity) : 0.3,
          quadPoints: quadPoints, rect: [rMinX, rMinY, rMaxX, rMaxY]
        });
      });
      var pageIndex = Number(state.pageIndex) || 0;
      bridge.setForPage(pageIndex, out);
    } catch (_) {}
  }

  function groupLines(model) {
    var pageHeight = Number(model.page.height);
    var text = [];
    (model.page.elements || []).forEach(function (element, index) {
      if (element.type === "text" && !element.__jsonOmitted && String(element.text || "").length) {
        text.push({ element: element, index: index });
      }
    });
    text.sort(function (a, b) {
      var dy = Number(b.element.y) - Number(a.element.y);
      return Math.abs(dy) > 0.6 ? dy : Number(a.element.x) - Number(b.element.x);
    });
    var LN = (typeof window !== "undefined" && window.__pdfLineNormalize) || null;
    var baselineTol = function (fontSize) {
      return LN ? LN.baselineTolerance(fontSize) : Math.max(1.5, (Number(fontSize) || 12) * 0.4);
    };
    var splitGap = function (fontSize) {
      return LN ? LN.sameBaselineSplitGap(fontSize) : (Number(fontSize) || 12) * 10.0;
    };
    var lines = [];
    text.forEach(function (item) {
      var y = Number(item.element.y);
      // Engine-invariant baseline tolerance (shared with the converter + canvas
      // recognizers): font-size-relative so per-engine baseline jitter doesn't
      // change which glyphs land on the same recognized line.
      var tol = baselineTol(Number(item.element.fontSize));
      var itemFs = Number(item.element.fontSize) || 12;
      var line = lines.find(function (candidate) {
        var candidateFs = Number(candidate.fontSize) || itemFs;
        var ratio = Math.min(candidateFs, itemFs) / Math.max(candidateFs, itemFs);
        var allowed = ratio < 0.6 ? Math.min(tol, Number(candidate.tol) || tol) : Math.max(tol, Number(candidate.tol) || tol);
        return Math.abs(candidate.y - y) <= allowed;
      });
      if (!line) {
        line = { y: y, tol: tol, fontSize: itemFs, items: [] };
        lines.push(line);
      }
      line.fontSize = Math.max(Number(line.fontSize) || 0, itemFs);
      line.tol = Math.max(Number(line.tol) || 0, tol);
      line.items.push(item);
    });
    var buildLine = function (y, items) {
      var fontSize = Math.max.apply(null, items.map(function (item) {
        return Number(item.element.fontSize) || 12;
      }));
      var runs = items.map(function (item) {
        return {
          sourceIndex: item.index,
          x: Number(item.element.x),
          element: item.element
        };
      });
      var bounds = runs.map(function (run) { return visibleElementBounds(run.element, model, run.x); });
      var visibleBounds = bounds.filter(function (bound) { return bound.width > 0; });
      if (!visibleBounds.length) visibleBounds = bounds;
      var left = Math.min.apply(null, visibleBounds.map(function (bound) { return bound.left; }));
      var right = Math.max.apply(null, visibleBounds.map(function (bound) { return bound.right; }));
      // advanceRight = where the line's text-positioning actually ENDS, taken
      // from sourceAdvanceWidth (the PDF text-position displacement). Justified
      // text reaches the right margin only via justification movement baked into
      // that advance; the visible-glyph `right` drops it (and over-measures via
      // the Arial fallback when the embedded font isn't loaded), so visible-only
      // rights look ragged and a justified paragraph is misread as left-aligned.
      // NOT used for box bounds/hitboxes (it can include trailing/cell gaps) —
      // only for alignment detection. See inferGroupLineAlignments.
      var advanceRight = Math.max.apply(null, runs.map(function (run, i) {
        var adv = Number(run.element && run.element.sourceAdvanceWidth);
        if (plausibleTextAdvance(adv, run.element)) return run.x + adv;
        return bounds[i] ? bounds[i].right : right;
      }));
      return {
        y: y,
        left: left,
        top: pageHeight - y - fontSize * 0.82,
        width: Math.max(2, right - left),
        advanceRight: advanceRight,
        height: fontSize * 1.18,
        runs: runs,
        text: joinRunsWithGaps(runs, model)
      };
    };
    var built = [];
    lines.forEach(function (line) {
      line.items.sort(function (a, b) { return Number(a.element.x) - Number(b.element.x); });
      // Elements sharing a baseline are not necessarily one line: headers,
      // footers and table rows place words on opposite sides of the page at
      // the same y. Split where the horizontal jump between consecutive
      // elements far exceeds any plausible word gap.
      var segment = [line.items[0]];
      for (var i = 1; i < line.items.length; i++) {
        var prev = segment[segment.length - 1];
        var item = line.items[i];
        var prevRight = visibleElementBounds(prev.element, model, prev.element.x).right;
        var gap = Number(item.element.x) - prevRight;
        var refFont = Math.max(
          Number(prev.element.fontSize) || 12,
          Number(item.element.fontSize) || 12
        );
        if (gap > splitGap(refFont)) {
          built.push(buildLine(line.y, segment));
          segment = [item];
        } else {
          segment.push(item);
        }
      }
      built.push(buildLine(line.y, segment));
    });
    return splitGroupedLinesAtColumnGutters(built, model, pageHeight);
  }

  // Baseline grouping above merges every element sharing a y into one line —
  // on multi-column pages that fuses the left and right columns whenever
  // their baselines align, and the resulting full-width lines later collapse
  // the column partition in groupAdjacentTextLines. Detect page-level column
  // gutters (vertical whitespace channels that almost no line puts ink into,
  // with several lines living entirely on each side) and split any line whose
  // own internal whitespace covers such a channel.
  function splitGroupedLinesAtColumnGutters(lines, model, pageHeight) {
    if (!Array.isArray(lines) || lines.length < 8) return lines;
    var rows = [];
    lines.forEach(function (line) {
      var intervals = (line.runs || []).map(function (run) {
        var b = visibleElementBounds(run.element, model, run.x);
        return [b.left, b.right];
      }).filter(function (iv) {
        return Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] > iv[0];
      }).sort(function (a, b) { return a[0] - b[0]; });
      if (!intervals.length) return;
      var right = intervals.reduce(function (max, iv) { return Math.max(max, iv[1]); }, -Infinity);
      rows.push({ line: line, intervals: intervals, left: intervals[0][0], right: right });
    });
    if (rows.length < 8) return lines;
    // Split each line at the supplied gutters: for every line that straddles a
    // gutter, break its runs into a left piece and a right piece (per gutter).
    var splitLinesByGutters = function (allLines, allRows, mdl, gutters) {
      var binSize = 2;
      var rebuildPiece = function (line, runs) {
        var fontSize = Math.max.apply(null, runs.map(function (run) {
          return Number(run.element.fontSize) || 12;
        }));
        var bounds = runs.map(function (run) { return visibleElementBounds(run.element, mdl, run.x); })
          .filter(function (bound) { return bound.width > 0; });
        if (!bounds.length) bounds = runs.map(function (run) { return visibleElementBounds(run.element, mdl, run.x); });
        var left = Math.min.apply(null, bounds.map(function (bound) { return bound.left; }));
        var right = Math.max.apply(null, bounds.map(function (bound) { return bound.right; }));
        return {
          y: line.y,
          left: left,
          top: pageHeight - line.y - fontSize * 0.82,
          width: Math.max(2, right - left),
          height: fontSize * 1.18,
          runs: runs,
          text: joinRunsWithGaps(runs, mdl)
        };
      };
      var out = [];
      var rowByLine = new Map();
      allRows.forEach(function (row) { rowByLine.set(row.line, row); });
      allLines.forEach(function (line) {
        var row = rowByLine.get(line);
        if (!row || row.intervals.length < 2) { out.push(line); return; }
        // Merge intervals, collect internal whitespace gaps.
        var merged = [];
        row.intervals.forEach(function (iv) {
          var last = merged[merged.length - 1];
          if (last && iv[0] <= last[1] + 0.5) last[1] = Math.max(last[1], iv[1]);
          else merged.push([iv[0], iv[1]]);
        });
        var boundaries = [];
        gutters.forEach(function (gutter) {
          if (!(row.left < gutter.start - 2 && row.right > gutter.end + 2)) return;
          for (var i = 1; i < merged.length; i++) {
            var gapStart = merged[i - 1][1];
            var gapEnd = merged[i][0];
            // The internal whitespace must overlap the gutter band: its gap must
            // bracket the gutter (tolerant by one bin) so ragged column edges
            // that reach slightly into the gutter still split.
            if (gapStart <= gutter.end - binSize && gapEnd >= gutter.start + binSize &&
                gapEnd > gutter.start && gapStart < gutter.end) {
              boundaries.push(gutter.center != null ? gutter.center : (gutter.start + gutter.end) * 0.5);
              break;
            }
          }
        });
        if (!boundaries.length) { out.push(line); return; }
        boundaries.sort(function (a, b) { return a - b; });
        var remaining = line.runs.slice();
        boundaries.forEach(function (boundary) {
          var piece = remaining.filter(function (run) { return run.x < boundary - 0.5; });
          remaining = remaining.filter(function (run) { return run.x >= boundary - 0.5; });
          if (piece.length) out.push(rebuildPiece(line, piece));
        });
        if (remaining.length) out.push(rebuildPiece(line, remaining));
      });
      return out;
    };
    // Prefer the authoritative gutters detected upstream from the raw fragment
    // geometry (PDFToMaker), which sees the true inter-column whitespace before
    // any baseline merge. Only fall back to the local histogram when absent.
    var authoritativeGutters = (model && model.page && model.page.__columnGutters) || null;
    if (Array.isArray(authoritativeGutters) && authoritativeGutters.length) {
      var gutters0 = authoritativeGutters
        .map(function (g) {
          var s = Number(g.start), e = Number(g.end);
          return Number.isFinite(s) && Number.isFinite(e) && e > s ? { start: s, end: e } : null;
        })
        .filter(Boolean)
        .sort(function (a, b) { return a.start - b.start; });
      if (gutters0.length) return splitLinesByGutters(lines, rows, model, gutters0);
    }
    var minLeft = Infinity;
    var maxRight = -Infinity;
    rows.forEach(function (row) {
      if (row.left < minLeft) minLeft = row.left;
      if (row.right > maxRight) maxRight = row.right;
    });
    var span = maxRight - minLeft;
    if (!isFinite(span) || span < 120 || span > 20000) return lines;
    var fonts = rows.map(function (row) { return lineFontSize(row.line); }).sort(function (a, b) { return a - b; });
    var medianFont = (fonts[Math.floor((fonts.length - 1) / 2)] + fonts[Math.floor(fonts.length / 2)]) * 0.5 || 12;
    var binSize = 2;
    var binCount = Math.max(1, Math.ceil(span / binSize) + 1);
    var occCount = new Uint16Array(binCount);
    var stamp = new Int32Array(binCount);
    rows.forEach(function (row, rowIndex) {
      var token = rowIndex + 1;
      row.intervals.forEach(function (iv) {
        var b0 = Math.max(0, Math.floor((iv[0] - minLeft) / binSize));
        var b1 = Math.min(binCount - 1, Math.floor((iv[1] - minLeft) / binSize));
        for (var b = b0; b <= b1; b++) {
          if (stamp[b] !== token) { stamp[b] = token; occCount[b]++; }
        }
      });
    });
    var occTol = Math.max(1, Math.round(rows.length * 0.05));
    var minGutterWidth = Math.max(7, medianFont * 0.5);
    var minSideWidth = Math.max(50, medianFont * 3);
    // Some PDFs emit a left-column word and the right-column word that shares
    // its baseline as ONE text run with no internal x-break, so the run's
    // bounds paint straight across the gutter. When enough lines do this the
    // channel never goes near-empty and a pure "empty channel" search finds
    // nothing — the columns then collapse together. So besides near-empty bins,
    // also accept bins whose occupancy is a deep valley relative to the dense
    // column interiors flanking it (peak-relative cap below, depth-checked per
    // candidate in flushRun).
    var peakOcc = 0;
    for (var pb = 0; pb < binCount; pb++) if (occCount[pb] > peakOcc) peakOcc = occCount[pb];
    var valleyCap = Math.max(occTol, Math.round(peakOcc * 0.55));
    var gutters = [];
    var runLen = 0;
    var runStart = -1;
    var flushRun = function (endBin) {
      if (runLen <= 0) return;
      var start = minLeft + runStart * binSize;
      var end = minLeft + endBin * binSize;
      var firstBin = runStart;
      runLen = 0;
      if (end - start < minGutterWidth) return;
      if (start - minLeft < minSideWidth || maxRight - end < minSideWidth) return;
      // Depth guard for the relative path: the channel's deepest bin must be
      // clearly below the column density immediately flanking it (sampled as the
      // max over a small window just outside the run, to read the column
      // interior rather than its taper). A genuinely near-empty channel
      // (minInRun <= occTol) always passes; a shallow valley must sit at most
      // ~60% of the flanking column density. This stops a uniformly dense single
      // column or a gentle margin taper from being split.
      var minInRun = Infinity;
      for (var ib = firstBin; ib < endBin; ib++) if (occCount[ib] < minInRun) minInRun = occCount[ib];
      var leftDensity = 0;
      for (var lb = Math.max(0, firstBin - 4); lb < firstBin; lb++) leftDensity = Math.max(leftDensity, occCount[lb]);
      var rightDensity = 0;
      for (var rb = endBin; rb < Math.min(binCount, endBin + 4); rb++) rightDensity = Math.max(rightDensity, occCount[rb]);
      var flank = Math.min(leftDensity, rightDensity);
      var deepValley = minInRun <= occTol
        || (flank >= Math.max(occTol * 3, 8) && minInRun <= flank * 0.6);
      if (!deepValley) return;
      var fullyLeft = 0;
      var fullyRight = 0;
      var crossing = 0;
      rows.forEach(function (row) {
        if (row.right <= start + 2) fullyLeft++;
        else if (row.left >= end - 2) fullyRight++;
        else if (row.left < start - 2 && row.right > end + 2) crossing++;
      });
      // Either several lines live entirely on each side of the channel, or —
      // when every baseline is shared so no line stays on one side — many
      // lines cross it cleanly (ink on both sides, none inside) and the
      // channel sits deep inside the text span rather than near an edge.
      var sideEvidence = fullyLeft >= 3 && fullyRight >= 3;
      var crossEvidence = crossing >= Math.max(4, Math.round(rows.length * 0.15))
        && start - minLeft >= Math.max(minSideWidth, span * 0.18)
        && maxRight - end >= Math.max(minSideWidth, span * 0.18);
      if (!sideEvidence && !crossEvidence) return;
      gutters.push({ start: start, end: end });
    };
    for (var b = 0; b < binCount; b++) {
      if (occCount[b] <= valleyCap) {
        if (runLen === 0) runStart = b;
        runLen++;
      } else {
        flushRun(b);
      }
    }
    flushRun(binCount);
    if (!gutters.length) return lines;
    return splitLinesByGutters(lines, rows, model, gutters);
  }

  // ---------------------------------------------------------------------------
  // Table grid recognition (JSON edit path).
  //
  // groupLines() merges every element on a baseline into one line, so a table
  // row arrives as a single line whose runs are its cells. Without structure
  // those cells render as one fused textbox ("7 40 100" -> "740100"). This
  // detector finds rectangular blocks of uniformly-spaced rows that share a set
  // of vertical column boundaries and returns a grid model — rows x cols, each
  // cell carrying its source runs — so the editor can render a real, editable
  // table. Source-agnostic: md, docx and PDF all funnel through groupLines.
  // ---------------------------------------------------------------------------
  function runBoundsForTable(run, model) {
    var b = visibleElementBounds(run.element, model, run.x);
    if (b && b.width > 0) return b;
    var left = Number(run.x) || 0;
    var w = measuredWidth(run.element, model);
    return { left: left, right: left + w, width: w };
  }

  // Find vertical whitespace bands shared across a block of rows. Returns the
  // sorted x-positions of column SEPARATORS (band midpoints). Mirrors the
  // gutter detector's relative-valley logic but yields every internal band.
  function detectColumnSeparators(rowIntervals, minLeft, maxRight, medianFont) {
    var span = maxRight - minLeft;
    if (!(span > 20)) return [];
    var binSize = 2;
    var binCount = Math.max(1, Math.ceil(span / binSize) + 1);
    var occ = new Uint16Array(binCount);
    var stamp = new Int32Array(binCount);
    rowIntervals.forEach(function (intervals, rowIndex) {
      var token = rowIndex + 1;
      intervals.forEach(function (iv) {
        var b0 = Math.max(0, Math.floor((iv[0] - minLeft) / binSize));
        var b1 = Math.min(binCount - 1, Math.floor((iv[1] - minLeft) / binSize));
        for (var b = b0; b <= b1; b++) { if (stamp[b] !== token) { stamp[b] = token; occ[b]++; } }
      });
    });
    var rows = rowIntervals.length;
    var peak = 0;
    for (var pb = 0; pb < binCount; pb++) if (occ[pb] > peak) peak = occ[pb];
    var occTol = Math.max(1, Math.round(rows * 0.08));
    var cap = Math.max(occTol, Math.round(peak * 0.5));
    var minBandWidth = Math.max(4, medianFont * 0.35);
    var minColWidth = Math.max(10, medianFont * 1.2);
    var seps = [];
    var runLen = 0;
    var runStart = -1;
    var flush = function (endBin) {
      if (runLen <= 0) return;
      var start = minLeft + runStart * binSize;
      var end = minLeft + endBin * binSize;
      var first = runStart;
      runLen = 0;
      if (end - start < minBandWidth) return;
      // Reject the outer margins: a separator must have a real column on each side.
      if (start - minLeft < minColWidth || maxRight - end < minColWidth) return;
      var minIn = Infinity;
      for (var ib = first; ib < endBin; ib++) if (occ[ib] < minIn) minIn = occ[ib];
      var leftD = 0; for (var lb = Math.max(0, first - 4); lb < first; lb++) leftD = Math.max(leftD, occ[lb]);
      var rightD = 0; for (var rb = endBin; rb < Math.min(binCount, endBin + 4); rb++) rightD = Math.max(rightD, occ[rb]);
      var flank = Math.min(leftD, rightD);
      var deep = minIn <= occTol || (flank >= Math.max(occTol * 3, 4) && minIn <= flank * 0.6);
      if (!deep) return;
      seps.push((start + end) * 0.5);
    };
    for (var b = 0; b < binCount; b++) {
      if (occ[b] <= cap) { if (runLen === 0) runStart = b; runLen++; }
      else flush(b);
    }
    flush(binCount);
    return seps;
  }

  // Added (empty) table rows are placeholder space-cells; groupLines' same-
  // baseline split shatters them into separate single-cell lines. Re-merge any
  // lines sharing a baseline when at least one carries a placeholder run, so the
  // row is seen as one multi-cell row again. Scoped to placeholders so it never
  // re-fuses genuine multi-column text (which the gutter splitter deliberately
  // separated).
  function mergePlaceholderBaselines(lines, model) {
    var groups = [];
    lines.forEach(function (line) {
      var y = Number(line.y) || 0;
      var tol = Math.max(2, lineFontSize(line) * 0.4);
      var g = null;
      for (var i = 0; i < groups.length; i++) {
        if (Math.abs(groups[i].y - y) <= tol) { g = groups[i]; break; }
      }
      if (!g) { g = { y: y, lines: [] }; groups.push(g); }
      g.lines.push(line);
    });
    var out = [];
    groups.forEach(function (g) {
      var hasPlaceholder = g.lines.some(function (l) {
        return (l.runs || []).some(function (r) { return r.element && r.element.__tableCellPlaceholder; });
      });
      if (g.lines.length < 2 || !hasPlaceholder) { out.push.apply(out, g.lines); return; }
      var runs = [];
      g.lines.forEach(function (l) { runs.push.apply(runs, l.runs || []); });
      runs.sort(function (a, b) { return (Number(a.x) || 0) - (Number(b.x) || 0); });
      var bounds = runs.map(function (r) { return runBoundsForTable(r, model); });
      var left = Math.min.apply(null, bounds.map(function (b) { return b.left; }));
      var right = Math.max.apply(null, bounds.map(function (b) { return b.right; }));
      var fs = Math.max.apply(null, g.lines.map(lineFontSize));
      out.push({
        y: g.y,
        left: left,
        top: Math.min.apply(null, g.lines.map(function (l) { return Number(l.top) || 0; })),
        width: Math.max(2, right - left),
        height: fs * 1.18,
        runs: runs,
        text: joinRunsWithGaps(runs, model)
      });
    });
    return out;
  }

  // Greedily merge overlapping/touching rects into bounding boxes so the table
  // white-out region only ever grows (covers deleted rows/cols' old borders).
  function unionTableRects(rects) {
    var list = (rects || []).map(function (r) {
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    });
    var merged = true;
    while (merged) {
      merged = false;
      for (var i = 0; i < list.length && !merged; i++) {
        for (var j = i + 1; j < list.length; j++) {
          var a = list[i], b = list[j];
          var pad = 4;
          var overlap = !(b.left > a.right + pad || b.right < a.left - pad ||
            b.top > a.bottom + pad || b.bottom < a.top - pad);
          if (overlap) {
            a.left = Math.min(a.left, b.left); a.top = Math.min(a.top, b.top);
            a.right = Math.max(a.right, b.right); a.bottom = Math.max(a.bottom, b.bottom);
            list.splice(j, 1); merged = true; break;
          }
        }
      }
    }
    return list;
  }

  // pdf2docx rule (is_list_item): a leftmost column made of list markers means
  // the block is a LIST, not a table. Bullet/numbering glyphs sit in a narrow
  // ~1-char column that the geometric column detector mistakes for a real
  // column. Markers = bullet glyphs, leading dashes/asterisks, or ordinals like
  // "1." "a)" "iv.". Bare numbers ("1","2") are NOT markers — those are valid
  // index/data columns — so trailing punctuation is required for numeric/alpha.
  function isListMarkerText(text) {
    var s = String(text || "").trim();
    if (!s || s.length > 4) return false;
    if (/^[•‣⁃⁌⁍∙○●▪◦◘☙❥❧⦾⦿·‧∙*‐‑‒–—-]+$/.test(s)) return true;
    if (/^\(?[0-9]{1,3}[.)]$/.test(s)) return true;       // 1.  (1)  12)
    if (/^\(?[a-zA-Z][.)]$/.test(s)) return true;          // a.  (b)  c)
    if (/^[ivxlcdmIVXLCDM]{1,5}[.)]$/.test(s)) return true; // iv.  (II)
    return false;
  }

  // Shift captured vector cell rects into CropBox-relative model space (matching
  // the crop shift applied to text elements). dx/dy are 0 when there is no crop.
  function shiftTableCellRects(rects, dx, dy) {
    if (!Array.isArray(rects) || !rects.length) return rects || null;
    if (!dx && !dy) return rects;
    return rects.map(function (r) {
      return { left: r.left - dx, right: r.right - dx, top: r.top - dy, bottom: r.bottom - dy };
    });
  }

  function shiftTableSegments(segs, dx, dy) {
    if (!Array.isArray(segs) || !segs.length) return segs || null;
    if (!dx && !dy) return segs;
    return segs.map(function (s) {
      return { x1: s.x1 - dx, y1: s.y1 - dy, x2: s.x2 - dx, y2: s.y2 - dy, orientation: s.orientation };
    });
  }

  function shiftColumnGutters(gutters, dx) {
    if (!Array.isArray(gutters) || !gutters.length) return gutters || null;
    if (!dx) return gutters;
    return gutters.map(function (g) {
      return { start: g.start - dx, end: g.end - dx, center: (g.center != null ? g.center - dx : ((g.start + g.end) * 0.5 - dx)) };
    });
  }

  function clusterSortedValues(vals, tol) {
    var s = vals.slice().sort(function (a, b) { return a - b; });
    var out = [], cur = [];
    for (var i = 0; i < s.length; i++) {
      if (!cur.length || s[i] - cur[cur.length - 1] <= tol) cur.push(s[i]);
      else { out.push(cur.reduce(function (a, b) { return a + b; }, 0) / cur.length); cur = [s[i]]; }
    }
    if (cur.length) out.push(cur.reduce(function (a, b) { return a + b; }, 0) / cur.length);
    return out;
  }

  // ===========================================================================
  // pdfplumber table-detection algorithm, ported from jsvine/pdfplumber
  // (pdfplumber/table.py + utils/{geometry,clustering}.py, MIT License).
  // Derives table cells from the INTERSECTIONS of edges. Edges come from drawn
  // rules AND/OR from word alignment (`words_to_edges_v/h`), so it reconstructs
  // tables whose columns are only implied by aligned text (e.g. a transcript
  // section with no vertical rules). All coordinates are top-down: top < bottom,
  // x0 < x1 — the same convention pdfplumber uses.
  // ---------------------------------------------------------------------------
  function ppClusterList(xs, tolerance) {
    var sorted = xs.slice().sort(function (a, b) { return a - b; });
    if (tolerance === 0 || sorted.length < 2) return sorted.map(function (x) { return [x]; });
    var groups = [], current = [sorted[0]], last = sorted[0];
    for (var i = 1; i < sorted.length; i++) {
      var x = sorted[i];
      if (x <= last + tolerance) current.push(x);
      else { groups.push(current); current = [x]; }
      last = x;
    }
    groups.push(current);
    return groups;
  }
  function ppMakeClusterDict(values, tolerance) {
    var uniq = Array.from(new Set(values));
    var clusters = ppClusterList(uniq, tolerance);
    var d = new Map();
    clusters.forEach(function (cl, i) { cl.forEach(function (v) { d.set(v, i); }); });
    return d;
  }
  function ppClusterObjects(xs, keyFn, tolerance) {
    var dict = ppMakeClusterDict(xs.map(keyFn), tolerance);
    var tuples = xs.map(function (x) { return [x, dict.get(keyFn(x))]; });
    tuples.sort(function (a, b) { return a[1] - b[1]; });
    var out = [], curId = null, cur = null;
    tuples.forEach(function (t) {
      if (t[1] !== curId) { cur = []; out.push(cur); curId = t[1]; }
      cur.push(t[0]);
    });
    return out;
  }
  function ppMoveObject(obj, axis, delta) {
    var o = Object.assign({}, obj);
    if (axis === "h") { o.x0 = obj.x0 + delta; o.x1 = obj.x1 + delta; }
    else { o.top = obj.top + delta; o.bottom = obj.bottom + delta; }
    return o;
  }
  function ppSnapObjects(objs, attr, tolerance) {
    var axis = (attr === "x0" || attr === "x1") ? "h" : "v";
    var clusters = ppClusterObjects(objs, function (o) { return o[attr]; }, tolerance);
    var out = [];
    clusters.forEach(function (cluster) {
      var avg = cluster.reduce(function (s, o) { return s + o[attr]; }, 0) / cluster.length;
      cluster.forEach(function (o) { out.push(ppMoveObject(o, axis, avg - o[attr])); });
    });
    return out;
  }
  function ppObjectsToBbox(objects) {
    var x0 = Infinity, top = Infinity, x1 = -Infinity, bottom = -Infinity;
    objects.forEach(function (o) {
      if (o.x0 < x0) x0 = o.x0; if (o.top < top) top = o.top;
      if (o.x1 > x1) x1 = o.x1; if (o.bottom > bottom) bottom = o.bottom;
    });
    return [x0, top, x1, bottom];
  }
  function ppBboxToRect(b) { return { x0: b[0], top: b[1], x1: b[2], bottom: b[3] }; }
  function ppGetBboxOverlap(a, b) {
    var oL = Math.max(a[0], b[0]), oR = Math.min(a[2], b[2]);
    var oB = Math.min(a[3], b[3]), oT = Math.max(a[1], b[1]);
    var w = oR - oL, h = oB - oT;
    return (h >= 0 && w >= 0 && h + w > 0) ? [oL, oT, oR, oB] : null;
  }
  function ppResizeObject(obj, key, value) {
    var o = Object.assign({}, obj);
    o[key] = value;
    if (key === "x0") o.width = obj.x1 - value;
    else if (key === "x1") o.width = value - obj.x0;
    else if (key === "top") o.height = (obj.height || (obj.bottom - obj.top)) - (value - obj.top);
    else if (key === "bottom") o.height = (obj.height || (obj.bottom - obj.top)) + (value - obj.bottom);
    return o;
  }
  function ppWordsToEdgesH(words, threshold) {
    var byTop = ppClusterObjects(words, function (w) { return w.top; }, 1);
    var rects = byTop.filter(function (c) { return c.length >= threshold; })
      .map(function (c) { return ppBboxToRect(ppObjectsToBbox(c)); });
    if (!rects.length) return [];
    var minX0 = Math.min.apply(null, rects.map(function (r) { return r.x0; }));
    var maxX1 = Math.max.apply(null, rects.map(function (r) { return r.x1; }));
    var edges = [];
    rects.forEach(function (r) {
      edges.push({ x0: minX0, x1: maxX1, top: r.top, bottom: r.top, width: maxX1 - minX0, orientation: "h" });
      edges.push({ x0: minX0, x1: maxX1, top: r.bottom, bottom: r.bottom, width: maxX1 - minX0, orientation: "h" });
    });
    return edges;
  }
  function ppWordsToEdgesV(words, threshold) {
    var byX0 = ppClusterObjects(words, function (w) { return w.x0; }, 1);
    var byX1 = ppClusterObjects(words, function (w) { return w.x1; }, 1);
    var byCenter = ppClusterObjects(words, function (w) { return (w.x0 + w.x1) / 2; }, 1);
    var clusters = byX0.concat(byX1).concat(byCenter);
    clusters.sort(function (a, b) { return b.length - a.length; });
    var bboxes = clusters.filter(function (c) { return c.length >= threshold; }).map(ppObjectsToBbox);
    var condensed = [];
    bboxes.forEach(function (bbox) {
      var overlap = condensed.some(function (c) { return ppGetBboxOverlap(bbox, c); });
      if (!overlap) condensed.push(bbox);
    });
    if (!condensed.length) return [];
    var rects = condensed.map(ppBboxToRect).sort(function (a, b) { return a.x0 - b.x0; });
    var maxX1 = Math.max.apply(null, rects.map(function (r) { return r.x1; }));
    var minTop = Math.min.apply(null, rects.map(function (r) { return r.top; }));
    var maxBottom = Math.max.apply(null, rects.map(function (r) { return r.bottom; }));
    var out = rects.map(function (b) { return { x0: b.x0, x1: b.x0, top: minTop, bottom: maxBottom, height: maxBottom - minTop, orientation: "v" }; });
    out.push({ x0: maxX1, x1: maxX1, top: minTop, bottom: maxBottom, height: maxBottom - minTop, orientation: "v" });
    return out;
  }
  function ppSnapEdges(edges, xTol, yTol) {
    var v = edges.filter(function (e) { return e.orientation === "v"; });
    var h = edges.filter(function (e) { return e.orientation === "h"; });
    return ppSnapObjects(v, "x0", xTol).concat(ppSnapObjects(h, "top", yTol));
  }
  function ppJoinEdgeGroup(edges, orientation, tolerance) {
    var minP = orientation === "h" ? "x0" : "top";
    var maxP = orientation === "h" ? "x1" : "bottom";
    var sorted = edges.slice().sort(function (a, b) { return a[minP] - b[minP]; });
    var joined = [sorted[0]];
    for (var i = 1; i < sorted.length; i++) {
      var e = sorted[i], last = joined[joined.length - 1];
      if (e[minP] <= last[maxP] + tolerance) {
        if (e[maxP] > last[maxP]) joined[joined.length - 1] = ppResizeObject(last, maxP, e[maxP]);
      } else joined.push(e);
    }
    return joined;
  }
  function ppMergeEdges(edges, snapX, snapY, joinX, joinY) {
    var es = edges;
    if (snapX > 0 || snapY > 0) es = ppSnapEdges(es, snapX, snapY);
    var groups = new Map();
    es.forEach(function (e) {
      var k = e.orientation === "h" ? "h|" + e.top : "v|" + e.x0;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(e);
    });
    var out = [];
    groups.forEach(function (items, k) {
      var orient = k.charAt(0);
      var tol = orient === "h" ? joinX : joinY;
      ppJoinEdgeGroup(items, orient, tol).forEach(function (e) { out.push(e); });
    });
    return out;
  }
  function ppEdgeKey(e) { return e.x0 + "," + e.top + "," + e.x1 + "," + e.bottom; }
  function ppEdgesToIntersections(edges, xTol, yTol) {
    var inters = new Map();
    var vEdges = edges.filter(function (e) { return e.orientation === "v"; })
      .sort(function (a, b) { return (a.x0 - b.x0) || (a.top - b.top); });
    var hEdges = edges.filter(function (e) { return e.orientation === "h"; })
      .sort(function (a, b) { return (a.top - b.top) || (a.x0 - b.x0); });
    vEdges.forEach(function (v) {
      hEdges.forEach(function (h) {
        if (v.top <= h.top + yTol && v.bottom >= h.top - yTol && v.x0 >= h.x0 - xTol && v.x0 <= h.x1 + xTol) {
          var key = v.x0 + "," + h.top;
          if (!inters.has(key)) inters.set(key, { x: v.x0, y: h.top, v: [], h: [] });
          inters.get(key).v.push(v); inters.get(key).h.push(h);
        }
      });
    });
    return inters;
  }
  function ppIntersectionsToCells(inters) {
    var points = Array.from(inters.values()).map(function (p) { return [p.x, p.y]; });
    points.sort(function (a, b) { return (a[0] - b[0]) || (a[1] - b[1]); });
    var n = points.length;
    function edgeSet(edges) { return new Set(edges.map(ppEdgeKey)); }
    function getInter(p) { return inters.get(p[0] + "," + p[1]); }
    function edgeConnects(p1, p2) {
      if (p1[0] === p2[0]) {
        var s1 = edgeSet(getInter(p1).v), s2 = edgeSet(getInter(p2).v), found = false;
        s1.forEach(function (e) { if (s2.has(e)) found = true; });
        if (found) return true;
      }
      if (p1[1] === p2[1]) {
        var t1 = edgeSet(getInter(p1).h), t2 = edgeSet(getInter(p2).h), f2 = false;
        t1.forEach(function (e) { if (t2.has(e)) f2 = true; });
        if (f2) return true;
      }
      return false;
    }
    var cells = [];
    for (var i = 0; i < n; i++) {
      if (i === n - 1) continue;
      var pt = points[i], rest = points.slice(i + 1);
      var below = rest.filter(function (x) { return x[0] === pt[0]; });
      var right = rest.filter(function (x) { return x[1] === pt[1]; });
      var found = null;
      for (var bi = 0; bi < below.length && !found; bi++) {
        if (!edgeConnects(pt, below[bi])) continue;
        for (var ri = 0; ri < right.length; ri++) {
          if (!edgeConnects(pt, right[ri])) continue;
          var br = [right[ri][0], below[bi][1]];
          if (inters.has(br[0] + "," + br[1]) && edgeConnects(br, right[ri]) && edgeConnects(br, below[bi])) {
            found = [pt[0], pt[1], br[0], br[1]];
            break;
          }
        }
      }
      if (found) cells.push(found);
    }
    return cells;
  }
  function ppCellsToTables(cells) {
    function corners(b) { return [[b[0], b[1]], [b[0], b[3]], [b[2], b[1]], [b[2], b[3]]]; }
    function ck(c) { return c[0] + "," + c[1]; }
    var remaining = cells.slice();
    var currentCorners = new Set(), currentCells = [], tables = [];
    while (remaining.length) {
      var initial = currentCells.length;
      remaining.slice().forEach(function (cell) {
        var cc = corners(cell);
        if (currentCells.length === 0) {
          cc.forEach(function (c) { currentCorners.add(ck(c)); });
          currentCells.push(cell); remaining.splice(remaining.indexOf(cell), 1);
        } else {
          var cnt = cc.filter(function (c) { return currentCorners.has(ck(c)); }).length;
          if (cnt > 0) {
            cc.forEach(function (c) { currentCorners.add(ck(c)); });
            currentCells.push(cell); remaining.splice(remaining.indexOf(cell), 1);
          }
        }
      });
      if (currentCells.length === initial) {
        tables.push(currentCells.slice()); currentCorners = new Set(); currentCells = [];
      }
    }
    if (currentCells.length) tables.push(currentCells.slice());
    return tables.filter(function (t) { return t.length > 1; });
  }
  // Run the pdfplumber finder over a set of words + ruling edges (top-down space).
  function ppFindTables(words, rulingEdges, opts) {
    opts = opts || {};
    var snap = opts.snap != null ? opts.snap : 3;
    var join = opts.join != null ? opts.join : 3;
    var inter = opts.inter != null ? opts.inter : 3;
    var edgeMin = opts.edgeMin != null ? opts.edgeMin : 3;
    var minWV = opts.minWordsV != null ? opts.minWordsV : 3;
    var minWH = opts.minWordsH != null ? opts.minWordsH : 1;
    var v = rulingEdges.filter(function (e) { return e.orientation === "v"; });
    var h = rulingEdges.filter(function (e) { return e.orientation === "h"; });
    if (opts.textV !== false) v = v.concat(ppWordsToEdgesV(words, minWV));
    if (opts.textH !== false) h = h.concat(ppWordsToEdgesH(words, minWH));
    var edges = ppMergeEdges(v.concat(h), snap, snap, join, join);
    edges = edges.filter(function (e) {
      var dim = e.orientation === "v" ? (e.bottom - e.top) : (e.x1 - e.x0);
      return dim >= edgeMin;
    });
    var inters = ppEdgesToIntersections(edges, inter, inter);
    return ppCellsToTables(ppIntersectionsToCells(inters));
  }

  // Bridge: build editor grids (same shape as buildLatticeGridsFromSegments) from
  // pdfplumber tables. Gated to the page's drawn-border region(s) so the
  // text-derived-edges pass cannot invent tables out of borderless prose/code
  // (pdfplumber's text strategy alone over-detects — confining it to where rules
  // already prove a table keeps the old safety while recovering columns that the
  // simple lattice pass misses, e.g. an unruled transcript column-group).
  function buildPdfplumberGridsFromSegments(model, allLines) {
    var page = model.page;
    var segs = page && page.__tableSegments;
    if (!Array.isArray(segs) || segs.length < 4) return [];
    var pageH = Number(page.height) || 0;
    var medianFont = medianNumber((allLines || []).map(lineFontSize), 12) || 12;
    var hsegs = segs.filter(function (s) { return s.orientation === "h"; });
    var vsegs = segs.filter(function (s) { return s.orientation === "v"; });
    if (hsegs.length < 2 || vsegs.length < 2) return [];
    // Ruling edges in top-down display space.
    var rulingEdges = [];
    segs.forEach(function (s) {
      var lo, hi;
      if (s.orientation === "v") {
        lo = pageH - Math.max(s.y1, s.y2); hi = pageH - Math.min(s.y1, s.y2);
        rulingEdges.push({ x0: (s.x1 + s.x2) / 2, x1: (s.x1 + s.x2) / 2, top: lo, bottom: hi, height: hi - lo, orientation: "v" });
      } else {
        var ty = pageH - s.y1;
        rulingEdges.push({ x0: Math.min(s.x1, s.x2), x1: Math.max(s.x1, s.x2), top: ty, bottom: ty, width: Math.abs(s.x2 - s.x1), orientation: "h" });
      }
    });
    var regionTop = Math.min.apply(null, rulingEdges.map(function (e) { return e.top; }));
    var regionBottom = Math.max.apply(null, rulingEdges.map(function (e) { return e.bottom; }));
    var regionLeft = Math.min.apply(null, rulingEdges.map(function (e) { return e.x0; }));
    var regionRight = Math.max.apply(null, rulingEdges.map(function (e) { return e.x1; }));
    // Words = the text runs whose centre lies inside the bordered region.
    var words = [], runOf = new Map();
    (allLines || []).forEach(function (line) {
      var top = Number(line.top) || 0, h = Number(line.height) || medianFont;
      var cy = top + h * 0.5;
      if (cy < regionTop - medianFont || cy > regionBottom + medianFont) return;
      (line.runs || []).forEach(function (run) {
        var b = runBoundsForTable(run, model);
        if (!(b && Number.isFinite(b.left) && b.right > b.left)) return;
        if (b.right < regionLeft - medianFont || b.left > regionRight + medianFont) return;
        var w = { x0: b.left, x1: b.right, top: top, bottom: top + h, __run: run, __line: line };
        words.push(w);
      });
    });
    if (words.length < 4) return [];
    var tables = ppFindTables(words, rulingEdges, { snap: 3, join: 3, inter: 3, edgeMin: 3, minWordsV: 3, minWordsH: 1 });
    var grids = [];
    tables.forEach(function (cells) {
      var xsSet = clusterSortedValues(cells.reduce(function (a, c) { a.push(c[0], c[2]); return a; }, []), Math.max(2, medianFont * 0.4));
      var ysSet = clusterSortedValues(cells.reduce(function (a, c) { a.push(c[1], c[3]); return a; }, []), Math.max(2, medianFont * 0.4));
      if (xsSet.length < 3 || ysSet.length < 2) return; // need >=2 columns, >=1 row
      var xs = xsSet.slice(), rowTops = ysSet.slice();
      var colCount = xs.length - 1, rowCount = rowTops.length - 1;
      if (colCount < 2 || rowCount < 1) return;
      var rowsArr = [];
      for (var r = 0; r < rowCount; r++) {
        var cols = [];
        for (var c = 0; c < colCount; c++) cols.push({ runs: [], text: "" });
        rowsArr.push({ line: { top: rowTops[r], height: rowTops[r + 1] - rowTops[r], y: pageH - rowTops[r] }, cols: cols });
      }
      var usedLines = new Set();
      words.forEach(function (w) {
        var cy = (w.top + w.bottom) * 0.5, cx = (w.x0 + w.x1) * 0.5;
        var ri = -1; for (var i = 0; i < rowCount; i++) { if (cy >= rowTops[i] - 2 && cy <= rowTops[i + 1] + 2) { ri = i; break; } }
        if (ri < 0) return;
        var ci = -1; for (var j = 0; j < colCount; j++) { if (cx >= xs[j] - 2 && cx <= xs[j + 1] + 2) { ci = j; break; } }
        if (ci < 0) return;
        rowsArr[ri].cols[ci].runs.push(w.__run);
        usedLines.add(w.__line);
      });
      var filled = 0;
      rowsArr.forEach(function (re) { re.cols.forEach(function (cell) { cell.text = joinRunsWithGaps(cell.runs, model); if (String(cell.text || "").trim()) filled++; }); });
      if (filled < 4) return;
      grids.push({
        left: xs[0], top: rowTops[0], right: xs[xs.length - 1], bottom: rowTops[rowTops.length - 1],
        width: xs[xs.length - 1] - xs[0], height: rowTops[rowTops.length - 1] - rowTops[0],
        edges: xs, colCount: colCount, rowCount: rowCount, rows: rowsArr,
        lines: Array.from(usedLines), medianFont: medianFont, __lattice: true, __pdfplumber: true
      });
    });
    return grids;
  }

  // pdf2docx "lattice table": build the grid directly from drawn border strokes
  // (captured by PDFToMaker as __tableSegments, in model space). This is the most
  // reliable signal — it works regardless of how the cell TEXT is laid out
  // (wrapped, fused, or empty), which is exactly where the text-geometry detector
  // fails (Google Docs / Word tables). N horizontal rules → N-1 rows; M vertical
  // rules → M-1 columns. Text runs are assigned to cells by position.
  // Largest stitched length of collinear rule strips. For axis "v" we group by x
  // and merge the [y] intervals; for "h" we group by y and merge the [x]
  // intervals. Returns the max total covered length across groups, so many short
  // per-cell strips on one column/row read as the full-length rule they form.
  function maxStitchedRuleSpan(segs, axis, tol) {
    if (!Array.isArray(segs) || !segs.length) return 0;
    var t = Math.max(1, Number(tol) || 1);
    var groups = new Map();
    segs.forEach(function (s) {
      var pos = axis === "v" ? (s.x1 + s.x2) * 0.5 : (s.y1 + s.y2) * 0.5;
      var lo = axis === "v" ? Math.min(s.y1, s.y2) : Math.min(s.x1, s.x2);
      var hi = axis === "v" ? Math.max(s.y1, s.y2) : Math.max(s.x1, s.x2);
      if (![pos, lo, hi].every(Number.isFinite)) return;
      var key = Math.round(pos / t);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push([lo, hi]);
    });
    var best = 0;
    groups.forEach(function (ivs) {
      ivs.sort(function (a, b) { return a[0] - b[0]; });
      var cov = 0, curLo = ivs[0][0], curHi = ivs[0][1];
      for (var i = 1; i < ivs.length; i++) {
        if (ivs[i][0] <= curHi + t) { if (ivs[i][1] > curHi) curHi = ivs[i][1]; }
        else { cov += curHi - curLo; curLo = ivs[i][0]; curHi = ivs[i][1]; }
      }
      cov += curHi - curLo;
      if (cov > best) best = cov;
    });
    return best;
  }

  // Group border segments into spatially-CONNECTED components so each drawn
  // table becomes its own grid. Without this, a page with several tables (e.g. a
  // two-column layout with a table in each column, or stacked tables separated by
  // prose) has ALL its rules clustered into one global hY/vX set, producing a
  // single mega-grid that spans the whole content area and swallows the prose
  // between the tables as bogus cells. Two segments join a component when their
  // (slightly padded) bounding boxes touch/overlap; the grid's own rules cross at
  // corners so a real table stays one component, while a column gutter or a
  // vertical text gap between tables keeps them apart.
  function clusterTableSegments(segs, gap) {
    var n = segs.length;
    var parent = new Array(n);
    for (var i = 0; i < n; i++) parent[i] = i;
    var find = function (a) { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
    var union = function (a, b) { a = find(a); b = find(b); if (a !== b) parent[a] = b; };
    var boxes = segs.map(function (s) {
      return { x0: Math.min(s.x1, s.x2) - gap, x1: Math.max(s.x1, s.x2) + gap,
        y0: Math.min(s.y1, s.y2) - gap, y1: Math.max(s.y1, s.y2) + gap };
    });
    for (var a = 0; a < n; a++) {
      for (var b = a + 1; b < n; b++) {
        var A = boxes[a], B = boxes[b];
        if (!(A.x1 < B.x0 || A.x0 > B.x1 || A.y1 < B.y0 || A.y0 > B.y1)) union(a, b);
      }
    }
    var groups = {};
    for (var k = 0; k < n; k++) { var r = find(k); (groups[r] = groups[r] || []).push(segs[k]); }
    return Object.keys(groups).map(function (key) { return groups[key]; });
  }

  function buildLatticeGridsFromSegments(model, allLines) {
    var page = model.page;
    var segs = page && page.__tableSegments;
    if (!Array.isArray(segs) || segs.length < 4) return [];
    var medianFont = medianNumber((allLines || []).map(lineFontSize), 12) || 12;
    // Padding kept below the smallest inter-table gap (a column gutter is ~1 em,
    // stacked tables leave a text-line gap) so distinct tables never merge, but a
    // real grid's crossing rules (gap ~0) still connect.
    var joinGap = Math.max(2, medianFont * 0.3);
    var clusters = clusterTableSegments(segs, joinGap);
    var grids = [];
    clusters.forEach(function (clusterSegs) {
      var g = buildOneLatticeGrid(model, allLines, clusterSegs, medianFont);
      if (g) grids.push(g);
    });
    return grids;
  }

  function buildOneLatticeGrid(model, allLines, segs, medianFont) {
    var page = model.page;
    if (!Array.isArray(segs) || segs.length < 4) return null;
    var pageH = Number(page.height) || 0;
    var tol = Math.max(3, medianFont * 0.4);
    var hsegs = segs.filter(function (s) { return s.orientation === "h"; });
    var vsegs = segs.filter(function (s) { return s.orientation === "v"; });
    if (hsegs.length < 2 || vsegs.length < 2) return null;
    var hY = clusterSortedValues(hsegs.map(function (s) { return (s.y1 + s.y2) * 0.5; }), tol);
    var vX = clusterSortedValues(vsegs.map(function (s) { return (s.x1 + s.x2) * 0.5; }), tol);
    // Require at least a 2x2 grid (>=3 rules each way) to count as a table.
    if (hY.length < 3 || vX.length < 3) return null;
    var colMin = vX[0], colMax = vX[vX.length - 1];
    var rowYMin = hY[0], rowYMax = hY[hY.length - 1];
    if (!(colMax - colMin > medianFont) || !(rowYMax - rowYMin > medianFont)) return null;
    // The rules must actually enclose a rectangle: horizontals span most of the
    // column width, verticals span most of the row height. Rejects stray
    // underlines + a lone vertical rule masquerading as a grid. Use STITCHED
    // coverage (not the longest single segment): a grid often draws each rule as
    // many short per-row/per-column strips, so the longest single piece is tiny
    // even though the strips together span the whole side. Merge collinear strips
    // (same perpendicular position, within tol) and take the best total coverage.
    var hSpan = maxStitchedRuleSpan(hsegs, "h", tol);
    var vSpan = maxStitchedRuleSpan(vsegs, "v", tol);
    if (hSpan < (colMax - colMin) * 0.6 || vSpan < (rowYMax - rowYMin) * 0.6) return null;

    var xs = vX.slice(); // column edges in left/x space (unflipped)
    var rowTops = hY.map(function (y) { return pageH - y; }).sort(function (a, b) { return a - b; });
    var colCount = xs.length - 1;
    var rowCount = rowTops.length - 1;
    var rowsArr = [];
    for (var r = 0; r < rowCount; r++) {
      var bTop = rowTops[r], bBot = rowTops[r + 1];
      var cols = [];
      for (var c = 0; c < colCount; c++) cols.push({ runs: [], text: "" });
      rowsArr.push({ line: { top: bTop, height: bBot - bTop, y: pageH - bTop }, cols: cols });
    }
    var usedLines = [];
    (allLines || []).forEach(function (line) {
      var lt = Number(line.top) || 0;
      var cy = lt + (Number(line.height) || medianFont) * 0.5;
      var r = -1;
      for (var i = 0; i < rowCount; i++) { if (cy >= rowTops[i] - 2 && cy <= rowTops[i + 1] + 2) { r = i; break; } }
      if (r < 0) return;
      var contributed = false;
      (line.runs || []).forEach(function (run) {
        var b = runBoundsForTable(run, model);
        // Assign by the run's LEFT edge, not its center: a cell's content begins at
        // the cell's left, and a run that fuses across columns (or overruns into
        // the next one) still belongs to the column it STARTS in. Center-based
        // assignment mis-filed fused numeric runs into the wrong column.
        var runLeft = Number(b.left);
        var cx = Number.isFinite(runLeft) ? runLeft : (Number(b.left) + Number(b.right)) * 0.5;
        var c = -1;
        for (var j = 0; j < colCount; j++) { if (cx >= xs[j] - 2 && cx <= xs[j + 1] + 2) { c = j; break; } }
        if (c < 0) return;
        rowsArr[r].cols[c].runs.push(run);
        contributed = true;
      });
      if (contributed) usedLines.push(line);
    });
    rowsArr.forEach(function (re) { re.cols.forEach(function (cell) { cell.text = joinRunsWithGaps(cell.runs, model); }); });
    var filled = 0;
    rowsArr.forEach(function (re) { re.cols.forEach(function (cell) { if (String(cell.text || "").trim()) filled++; }); });
    if (filled < 2) return null;
    return {
      left: xs[0], top: rowTops[0], right: xs[xs.length - 1], bottom: rowTops[rowTops.length - 1],
      width: xs[xs.length - 1] - xs[0], height: rowTops[rowTops.length - 1] - rowTops[0],
      edges: xs, colCount: colCount, rowCount: rowCount, rows: rowsArr,
      lines: usedLines, medianFont: medianFont, __lattice: true
    };
  }

  function detectTableGrids(model, precomputedLines) {
    if (!model || !model.page) return [];
    var sourceLines = Array.isArray(precomputedLines) ? precomputedLines : groupLines(model);
    var allLines = sourceLines.filter(function (l) {
      if (!l || !(l.runs || []).length) return false;
      if (String(l.text || "").trim()) return true;
      return (l.runs || []).some(function (r) { return r.element && r.element.__tableCellPlaceholder; });
    });
    allLines = mergePlaceholderBaselines(allLines, model);
    var grids = [];
    var consumed = new Set();
    // 1) Lattice pass: build grids from drawn border strokes (most reliable).
    buildLatticeGridsFromSegments(model, allLines).forEach(function (g) {
      grids.push(g);
      (g.lines || []).forEach(function (l) { consumed.add(l); });
    });
    // 1b) pdfplumber pass (ported edge-intersection table finder) is available as
    //     a RECOGNITION api — see window.__pdfplumberFindTables /
    //     buildPdfplumberGridsFromSegments. It is intentionally NOT wired to
    //     auto-render grids here: on a page whose text the converter already
    //     positions faithfully (e.g. a dense transcript), re-flowing it into table
    //     cells REDUCES visual fidelity, and pdfplumber's text-edge strategy
    //     over-segments very dense layouts. The drawn-border lattice grid above is
    //     used where it succeeds; everything else keeps its faithful positioned
    //     text. Use the api below to extract/recognise tables on demand.
    // 2) Geometric (text-alignment) table pass — DISABLED. It inferred a table
    //    from uniformly-spaced, column-aligned text, which false-positived on
    //    non-table content (CSS/code blocks, multi-column prose) and drew a
    //    spurious grid overlay over normal text ("crazy overlay"). Only the
    //    drawn-border lattice pass above produces table grids now; everything
    //    else flows as normal editable textboxes. To re-enable, restore
    //    `geomLines` to the (non-lattice) line set below.
    var geomLines = [];
    if (geomLines.length < 4) return grids;
    var byTop = geomLines.slice().sort(function (a, b) {
      return (Number(a.top) || 0) - (Number(b.top) || 0);
    });
    var idx = 0;
    while (idx < byTop.length) {
      // Grow a block of rows with uniform vertical spacing and similar font.
      var block = [byTop[idx]];
      var fsBlock = lineFontSize(byTop[idx]);
      var gaps = [];
      var k = idx + 1;
      while (k < byTop.length) {
        var prev = block[block.length - 1];
        var cand = byTop[k];
        var gap = (Number(cand.top) || 0) - ((Number(prev.top) || 0) + (Number(prev.height) || 0));
        var fsCand = lineFontSize(cand);
        var fsOk = Math.min(fsBlock, fsCand) / Math.max(fsBlock, fsCand) > 0.55;
        var medGap = gaps.length ? medianNumber(gaps, 0) : null;
        var gapOk = gap >= -fsBlock * 0.5 && gap <= Math.max(fsBlock * 1.8, (medGap == null ? fsBlock * 1.8 : medGap + fsBlock));
        if (!fsOk || !gapOk) break;
        if (medGap != null && Math.abs(gap - medGap) > Math.max(4, medGap * 0.9 + fsBlock * 0.5)) break;
        gaps.push(gap);
        block.push(cand);
        k++;
      }
      if (block.length >= 3) {
        var grid = buildGridFromBlock(block, model);
        if (grid && grid.lines.length) {
          grids.push(grid);
          // Advance past only the rows the grid actually consumed (edge prose
          // rows were trimmed and must still flow as normal text below/above).
          var lastKept = grid.lines[grid.lines.length - 1];
          var pos = block.indexOf(lastKept);
          idx = pos >= 0 ? idx + pos + 1 : k;
          continue;
        }
      }
      idx++;
    }
    return grids;
  }

  function buildGridFromBlock(block, model) {
    var medianFont = medianNumber(block.map(lineFontSize), 12) || 12;
    var rowIntervals = [];
    var minLeft = Infinity, maxRight = -Infinity;
    block.forEach(function (line) {
      var ivs = (line.runs || []).map(function (run) {
        var b = runBoundsForTable(run, model);
        return [b.left, b.right];
      }).filter(function (iv) { return Number.isFinite(iv[0]) && Number.isFinite(iv[1]) && iv[1] > iv[0]; })
        .sort(function (a, b) { return a[0] - b[0]; });
      rowIntervals.push(ivs);
      ivs.forEach(function (iv) { if (iv[0] < minLeft) minLeft = iv[0]; if (iv[1] > maxRight) maxRight = iv[1]; });
    });
    if (!isFinite(minLeft) || !isFinite(maxRight)) return null;
    var seps = detectColumnSeparators(rowIntervals, minLeft, maxRight, medianFont);
    // Forced separators from +Col: an added empty column has no ink, so the
    // geometric detector can't find its boundary. Inject any stored boundary
    // that falls inside this block's span + vertical range.
    var blockTop0 = Math.min.apply(null, block.map(function (l) { return Number(l.top) || 0; }));
    var blockBottom0 = Math.max.apply(null, block.map(function (l) { return (Number(l.top) || 0) + (Number(l.height) || 0); }));
    var forced = (model.page && model.page.__forceColSeps) || [];
    forced.forEach(function (f) {
      if (f.x > minLeft + 4 && f.x < maxRight - 4 &&
          f.bottom > blockTop0 - 4 && f.top < blockBottom0 + 4 &&
          !seps.some(function (s) { return Math.abs(s - f.x) <= 4; })) {
        seps.push(f.x);
      }
    });
    seps.sort(function (a, b) { return a - b; });
    if (seps.length < 1) return null; // need ≥2 columns to be a table
    // Column boundary edges: [minLeft, sep1, sep2, ..., maxRight].
    var edges = [minLeft].concat(seps).concat([maxRight]);
    var colCount = edges.length - 1;
    if (colCount < 2) return null;
    // Assign each row's runs to columns by run center.
    var cells = [];
    block.forEach(function (line) {
      var row = [];
      for (var c = 0; c < colCount; c++) row.push({ runs: [] });
      var colsTouched = {};
      (line.runs || []).forEach(function (run) {
        var b = runBoundsForTable(run, model);
        var center = (b.left + b.right) * 0.5;
        var c = 0;
        for (; c < colCount; c++) { if (center < edges[c + 1] || c === colCount - 1) break; }
        row[c].runs.push(run);
        colsTouched[c] = true;
      });
      row.forEach(function (cell) { cell.text = joinRunsWithGaps(cell.runs, model); });
      cells.push({ line: line, cols: row, filledCols: Object.keys(colsTouched).length });
    });
    // Trim leading/trailing rows that occupy a single column — these are prose
    // (a heading or paragraph adjacent to the table) that uniform spacing pulled
    // into the block. They must NOT be consumed so they still render as normal
    // text. Interior single-column rows (a partly-filled table row) are kept.
    while (cells.length && cells[cells.length - 1].filledCols < 2) cells.pop();
    while (cells.length && cells[0].filledCols < 2) cells.shift();
    var multiColRows = cells.filter(function (r) { return r.filledCols >= 2; }).length;
    // Need several uniform rows. Multi-column flowing prose (e.g. a two-column
    // dictionary) fragments into short, irregular blocks; a real table is a
    // consistent grid of >=4 rows.
    if (cells.length < 4) return null;
    if (multiColRows < Math.max(2, Math.ceil(cells.length * 0.5))) return null;
    // pdf2docx rule: reject when the leftmost column is a list-marker column
    // (bullets/numbering). That signals a bulleted/numbered LIST whose narrow
    // marker column the geometric detector misreads as a table column — the
    // dominant false positive ("draws tables on top of the PDF for no reason").
    var firstColTexts = cells
      .map(function (r) { return String((r.cols[0] && r.cols[0].text) || "").trim(); })
      .filter(function (t) { return t.length > 0; });
    if (firstColTexts.length >= 2) {
      var markerCount = firstColTexts.filter(isListMarkerText).length;
      if (markerCount / firstColTexts.length >= 0.6) return null;
    }
    // Prose-vs-table guards: (a) cells are short tokens, not wrapped sentences;
    // (b) the grid is densely filled (prose columns leave many cells empty as
    // text wraps irregularly). Placeholder (added) cells are empty and excluded.
    var wordCounts = [];
    var placeholderCount = 0;
    cells.forEach(function (rowEntry) {
      rowEntry.cols.forEach(function (cell) {
        var hasPlaceholder = (cell.runs || []).some(function (r) { return r.element && r.element.__tableCellPlaceholder; });
        if (hasPlaceholder) { placeholderCount++; return; }
        var t = String(cell.text || "").trim();
        if (t) wordCounts.push(t.split(/\s+/).filter(Boolean).length);
      });
    });
    var totalCells = cells.length * colCount;
    var fillRate = totalCells ? (wordCounts.length + placeholderCount) / totalCells : 0;
    if (fillRate < 0.7) return null;
    if (wordCounts.length) {
      var avgWords = wordCounts.reduce(function (s, n) { return s + n; }, 0) / wordCounts.length;
      var longCells = wordCounts.filter(function (n) { return n > 8; }).length;
      if (avgWords > 4.5 || longCells / wordCounts.length > 0.25) return null;
    }
    block = cells.map(function (r) { return r.line; });
    var top = Math.min.apply(null, block.map(function (l) { return Number(l.top) || 0; }));
    var bottom = Math.max.apply(null, block.map(function (l) { return (Number(l.top) || 0) + (Number(l.height) || 0); }));
    return {
      left: minLeft,
      top: top,
      right: maxRight,
      bottom: bottom,
      width: maxRight - minLeft,
      height: bottom - top,
      edges: edges,
      colCount: colCount,
      rowCount: block.length,
      rows: cells,
      lines: block,
      medianFont: medianFont
    };
  }

  function lineRight(line) {
    return Number(line.left) + Number(line.width);
  }

  function lineCenter(line) {
    return Number(line.left) + Number(line.width) / 2;
  }

  function lineFontSize(line) {
    return Math.max(8, Number(line.height) / 1.18 || 12);
  }

  // True when most of a line's runs render bold (declared weight or a
  // bold-named face). Used to tell headings from body text while grouping.
  function lineDominantlyBold(line) {
    var bold = 0, total = 0;
    ((line && line.runs) || []).forEach(function (run) {
      var el = run && run.element;
      if (!el || !/\S/.test(String(el.text || ""))) return;
      total++;
      var w = String(el.fontWeight || "").toLowerCase();
      if (w === "bold" || Number(w) >= 600 ||
          nameLooksBold(String(el.displayFontName || el.font || ""))) bold++;
    });
    return total > 0 && bold >= total * 0.6;
  }

  function lineHasWordSpaces(line) {
    return /\S\s+\S/.test(String(line && line.text || ""));
  }

  function spread(values) {
    if (!values.length) return 0;
    return Math.max.apply(null, values) - Math.min.apply(null, values);
  }

  function setDetectedLineAlignment(line, align) {
    line.alignment = align;
    (line.runs || []).forEach(function (run) {
      if (run.element) run.element.align = align;
    });
  }

  function inferSingleLineAlignment(line, pageWidth) {
    var fontSize = lineFontSize(line);
    var left = Number(line.left) || 0;
    var width = Number(line.width) || 0;
    var rightMargin = Math.max(0, pageWidth - lineRight(line));
    var marginDelta = Math.abs(left - rightMargin);
    var centerDelta = Math.abs(lineCenter(line) - pageWidth / 2);
    var tolerance = Math.max(8, fontSize * 1.2);
    // A line that nearly fills the page has equal margins by construction —
    // that's a full body line, not a centered one. Centering needs real
    // whitespace on both sides.
    var hasRealMargins = pageWidth > 0 && width < pageWidth * 0.78
      && left > Math.max(24, fontSize * 2) && rightMargin > Math.max(24, fontSize * 2);
    if (hasRealMargins && centerDelta <= tolerance && marginDelta <= Math.max(18, fontSize * 2.4)) return "center";
    if (rightMargin <= Math.max(12, fontSize * 1.5) && left > rightMargin + Math.max(20, fontSize * 2)) return "right";
    return "left";
  }

  function inferGroupLineAlignments(group, pageWidth) {
    if (!group || !group.length) return [];
    // Single source of truth: defer to the canonical detector defined in
    // text.js (window.__pdfInferGroupAlignment) so the alignment computed when
    // a textbox is opened matches what extraction and export use. A paragraph
    // has one alignment; the final line of a justified paragraph is handled
    // downstream by setLineAlignment(isFinalLine). The block below is a
    // fallback only used if that global is unavailable.
    if (typeof window !== 'undefined' && typeof window.__pdfInferGroupAlignment === 'function') {
      var sharedAlign = window.__pdfInferGroupAlignment(group.map(function (line) {
        var left = Number(line && line.left) || 0;
        // Use advanceRight (true text-position end incl. justification movement)
        // for the right edge so justified paragraphs are recognized; fall back to
        // visible width when no advance is available.
        var advRight = Number(line && line.advanceRight);
        var width = (Number.isFinite(advRight) && advRight > left)
          ? advRight - left
          : (Number(line && line.width) || 0);
        return {
          left: left,
          width: width,
          top: Number(line && line.top) || 0,
          height: Number(line && line.height) || 0,
          text: String(line && line.text || "")
        };
      }), pageWidth);
      if (sharedAlign === "justify") {
        // Justify must never stretch a line that doesn't reach the right margin
        // (a paragraph's short last line, or a short heading that now shares a
        // box with body text after grouping) — those stay left. Only lines that
        // nearly fill the group's width are justified.
        var gMaxW = Math.max.apply(null, group.map(function (l) { return Number(l && l.width) || 0; }));
        return group.map(function (l, idx) {
          // The FINAL line of a paragraph is never justified — even when it is
          // long enough to pass the width test — because justified text leaves
          // its last line ragged-right (that is what makes it read as the end of
          // a paragraph). Detect the paragraph end as either the group's last
          // line or a line followed by a larger-than-normal vertical gap (a
          // paragraph break). Without this, editing stretched a long last line to
          // the full box width, which looked wrong.
          var isParagraphLast = idx === group.length - 1;
          if (!isParagraphLast) {
            var cur = group[idx], nxt = group[idx + 1];
            var advance = (Number(nxt && nxt.top) || 0) - (Number(cur && cur.top) || 0);
            var lineH = Math.max(Number(cur && cur.height) || 0, Number(nxt && nxt.height) || 0) || 12;
            if (advance > lineH * 1.6) isParagraphLast = true;
          }
          if (isParagraphLast) return "left";
          return gMaxW > 0 && (Number(l && l.width) || 0) >= gMaxW * 0.82 ? "justify" : "left";
        });
      }
      if (sharedAlign) return group.map(function () { return sharedAlign; });
    }
    if (group.length === 1) return [inferSingleLineAlignment(group[0], pageWidth)];
    var maxFont = Math.max.apply(null, group.map(lineFontSize));
    var tolerance = Math.max(8, maxFont * 0.9);
    var lefts = group.map(function (line) { return Number(line.left) || 0; });
    var rights = group.map(lineRight);
    var centers = group.map(lineCenter);
    var leftSpread = spread(lefts);
    var rightSpread = spread(rights);
    var centerSpread = spread(centers);
    var widths = group.map(function (line) { return Number(line.width) || 0; });
    var widthSpread = spread(widths);
    var result = group.map(function (line) {
      return inferSingleLineAlignment(line, pageWidth);
    });

    if (centerSpread <= tolerance && widthSpread > tolerance) {
      return group.map(function () { return "center"; });
    }

    if (rightSpread <= tolerance && leftSpread > tolerance) {
      return group.map(function () { return "right"; });
    }

    if (group.length >= 3 && leftSpread <= tolerance) {
      var body = group.slice(0, -1);
      var bodyRightSpread = spread(body.map(lineRight));
      var last = group[group.length - 1];
      var averageBodyRight = body.reduce(function (sum, line) { return sum + lineRight(line); }, 0) / body.length;
      var finalShortfall = averageBodyRight - lineRight(last);
      var hasSpacedBody = body.some(lineHasWordSpaces);
      if (bodyRightSpread <= tolerance && finalShortfall > Math.max(18, maxFont * 2) && hasSpacedBody) {
        body.forEach(function (_line, index) { result[index] = "justify"; });
      }
    }

    return result;
  }

  // A group with no rendered glyph — every run is whitespace/empty — must NOT
  // become an editable textbox. PDFs often place lone space elements for kerning
  // and these collapsed to width-2 phantom boxes scattered near real boxes; a
  // misclick activated one and (having no source font/run and no wrap boundary)
  // let the user type forever in the default browser font. The whitespace
  // elements stay in the model (rendered on the background, untouched on save) —
  // we only refuse to surface an empty box for them.
  function groupHasRenderableText(group) {
    return (group || []).some(function (line) {
      if (line && /\S/.test(String(line.text || ""))) return true;
      return (line && line.runs || []).some(function (run) {
        return run && run.element && /\S/.test(String(run.element.text || ""));
      });
    });
  }

  function textboxesFor(lines, width, height) {
    var host = { __pdfTextSelectionModel: { pageWidth: width, pageHeight: height } };
    lines.forEach(function (line) { line.__textboxHost = host; });
    var groups = groupAdjacentTextLines(lines).filter(groupHasRenderableText);
    return groups.map(function (group) {
      group = group.slice().sort(function (a, b) { return a.top - b.top; });
      inferGroupLineAlignments(group, width).forEach(function (align, index) {
        setDetectedLineAlignment(group[index], align);
      });
      var left = Math.min.apply(null, group.map(function (line) { return line.left; }));
      var top = Math.min.apply(null, group.map(function (line) { return line.top; }));
      var right = Math.max.apply(null, group.map(function (line) { return line.left + line.width; }));
      var bottom = Math.max.apply(null, group.map(function (line) { return line.top + line.height; }));
      return { left: left, top: top, width: right - left, height: bottom - top, lines: group };
    });
  }

  // A textbox whose rectangle sits entirely within another's is never a real
  // separate box — it's a fragment the line grouper split out (e.g. a run with
  // a bad advance, or a stray continuation) that geometrically lands inside its
  // parent paragraph. Nested boxes can't be selected/edited sensibly, so fold
  // each contained box's lines back into its container and recompute bounds.
  function mergeNestedTextboxes(boxes) {
    if (!Array.isArray(boxes) || boxes.length < 2) return boxes;
    var EPS = 1;
    function right(b) { return b.left + b.width; }
    function bottom(b) { return b.top + b.height; }
    function area(b) { return Math.max(0, b.width) * Math.max(0, b.height); }
    function contains(outer, inner) {
      return inner.left >= outer.left - EPS && inner.top >= outer.top - EPS &&
        right(inner) <= right(outer) + EPS && bottom(inner) <= bottom(outer) + EPS;
    }
    function boxMedianFontSize(box) {
      return medianNumber((box.lines || []).map(lineFontSize), 12) || 12;
    }
    function compatibleNestedTextScale(outer, inner) {
      var outerFs = boxMedianFontSize(outer);
      var innerFs = boxMedianFontSize(inner);
      var ratio = Math.min(outerFs, innerFs) / Math.max(outerFs, innerFs);
      return ratio >= 0.62;
    }
    function recomputeBounds(box) {
      var ls = box.lines;
      box.left = Math.min.apply(null, ls.map(function (l) { return Number(l.left) || 0; }));
      box.top = Math.min.apply(null, ls.map(function (l) { return Number(l.top) || 0; }));
      var r = Math.max.apply(null, ls.map(function (l) { return (Number(l.left) || 0) + (Number(l.width) || 0); }));
      var b = Math.max.apply(null, ls.map(function (l) { return (Number(l.top) || 0) + (Number(l.height) || 0); }));
      box.width = r - box.left;
      box.height = b - box.top;
      box.lines = ls.slice().sort(function (a, c) { return a.top - c.top; });
    }
    var result = boxes.slice();
    var changed = true;
    while (changed) {
      changed = false;
      for (var i = 0; i < result.length && !changed; i++) {
        for (var j = 0; j < result.length; j++) {
          if (i === j) continue;
          var outer = result[i], inner = result[j];
          if (!outer || !inner) continue;
          // Fold the smaller box into the larger when the smaller is contained.
          if (contains(outer, inner) && area(inner) <= area(outer) && compatibleNestedTextScale(outer, inner)) {
            outer.lines = outer.lines.concat(inner.lines);
            recomputeBounds(outer);
            result.splice(j, 1);
            changed = true;
            break;
          }
        }
      }
    }
    return result;
  }

  function lineLayoutLeftForBox(line, box) {
    var align = String(line && line.alignment || "").toLowerCase();
    if (align === "right" || align === "center" || align === "justify") {
      return Number(box && box.left) || 0;
    }
    return Number(line && line.left) || Number(box && box.left) || 0;
  }

  function medianNumber(values, fallback) {
    var nums = (values || []).map(Number).filter(function (value) {
      return Number.isFinite(value);
    }).sort(function (a, b) { return a - b; });
    if (!nums.length) return fallback || 0;
    var mid = Math.floor(nums.length / 2);
    return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) * 0.5;
  }

  function getTextboxPageSize(lines) {
    var hostLine = (lines || []).find(function (line) { return line && line.__textboxHost; });
    var host = hostLine && hostLine.__textboxHost;
    var model = host && host.__pdfTextSelectionModel;
    var maxRight = 0;
    var maxBottom = 0;
    (lines || []).forEach(function (line) {
      maxRight = Math.max(maxRight, (Number(line && line.left) || 0) + (Number(line && line.width) || 0));
      maxBottom = Math.max(maxBottom, (Number(line && line.top) || 0) + (Number(line && line.height) || 0));
    });
    return {
      width: Number(model && model.pageWidth) || Number(host && host.clientWidth) || maxRight,
      height: Number(model && model.pageHeight) || Number(host && host.clientHeight) || maxBottom
    };
  }

  function getLineBoundsForGrouping(line) {
    var box = line && line.__pdfTextboxBounds;
    var left = Number(box && box.left);
    var top = Number(box && box.top);
    var width = Number(box && box.width);
    var height = Number(box && box.height);
    if (Number.isFinite(left) && Number.isFinite(top) && width > 0 && height > 0) {
      return { left: left, top: top, width: width, height: height };
    }
    return {
      left: Number(line && line.left) || 0,
      top: Number(line && line.top) || 0,
      width: Math.max(0, Number(line && line.width) || 0),
      height: Math.max(0, Number(line && line.height) || 0)
    };
  }

  function groupBounds(group) {
    var left = Infinity;
    var top = Infinity;
    var right = -Infinity;
    var bottom = -Infinity;
    (group || []).forEach(function (line) {
      var b = getLineBoundsForGrouping(line);
      left = Math.min(left, b.left);
      top = Math.min(top, b.top);
      right = Math.max(right, b.left + b.width);
      bottom = Math.max(bottom, b.top + b.height);
    });
    if (!Number.isFinite(left)) return { left: 0, top: 0, width: 0, height: 0 };
    return { left: left, top: top, width: right - left, height: bottom - top };
  }

  function getLineBottomGap(prev, line) {
    if (!prev || !line) return 0;
    return (Number(line.top) || 0) - ((Number(prev.top) || 0) + (Number(prev.height) || lineFontSize(prev)));
  }

  function getLineEdges(line) {
    var left = Number(line && line.left) || 0;
    var width = Math.max(0, Number(line && line.width) || 0);
    return { left: left, right: left + width, width: width, center: left + width * 0.5 };
  }

  function horizontalOverlapRatio(a, b) {
    var left = Math.max(a.left, b.left);
    var right = Math.min(a.right, b.right);
    return Math.max(0, right - left) / Math.max(1, Math.min(a.width || 1, b.width || 1));
  }

  function partitionLinesByColumn(lines, gutters) {
    // Authoritative-gutter path: when the converter handed us real column gutters
    // (detected from the raw pre-merge fragment geometry), assign each line to the
    // inter-gutter SLOT its center falls in, rather than growing column bounds
    // greedily. The greedy path collapses multi-column pages: a full-width line
    // (title/footnote that legitimately spans the gutter) joins the first column
    // and blows its right edge across the gutter, after which every right-column
    // line tests "inside" that column and the two columns fuse into one. Slotting
    // by gutter can't fuse, and a genuine full-width spanner becomes its own group
    // instead of contaminating a column.
    var gutterList = (gutters || []).map(function (g) {
      return { start: Number(g.start), end: Number(g.end),
        center: Number.isFinite(Number(g.center)) ? Number(g.center) : (Number(g.start) + Number(g.end)) * 0.5 };
    }).filter(function (g) { return Number.isFinite(g.start) && Number.isFinite(g.end) && g.end > g.start; })
      .sort(function (a, b) { return a.center - b.center; });
    if (gutterList.length) {
      var slots = {};
      var spanners = [];
      (lines || []).forEach(function (line) {
        var e = getLineEdges(line);
        // Spans a gutter (real content on both sides) -> full-width, own group.
        var spans = gutterList.some(function (g) { return e.left < g.start - 2 && e.right > g.end + 2; });
        if (spans) { spanners.push(line); return; }
        var si = 0;
        for (var k = 0; k < gutterList.length; k++) { if (e.center > gutterList[k].center) si = k + 1; else break; }
        (slots[si] = slots[si] || []).push(line);
      });
      var out = [];
      Object.keys(slots).map(Number).sort(function (a, b) { return a - b; })
        .forEach(function (si) { out.push(slots[si]); });
      spanners.forEach(function (line) { out.push([line]); });
      return out;
    }
    var columns = [];
    var heights = (lines || []).map(lineFontSize).filter(function (value) {
      return Number.isFinite(value) && value > 0;
    }).sort(function (a, b) { return a - b; });
    var medianHeight = heights.length
      ? (heights[Math.floor((heights.length - 1) / 2)] + heights[Math.floor(heights.length / 2)]) * 0.5
      : 12;
    (lines || []).slice().sort(function (a, b) {
      var ae = getLineEdges(a);
      var be = getLineEdges(b);
      return ae.left - be.left || (Number(a.top) || 0) - (Number(b.top) || 0);
    }).forEach(function (line) {
      var edges = getLineEdges(line);
      var best = null;
      var bestScore = -Infinity;
      columns.forEach(function (column) {
        var colEdges = {
          left: column.left,
          right: column.right,
          width: Math.max(1, column.right - column.left),
          center: (column.left + column.right) * 0.5
        };
        var overlap = horizontalOverlapRatio(edges, colEdges);
        var leftClose = Math.abs(edges.left - column.anchorLeft) <= Math.max(36, medianHeight * 3.5);
        var centerInside = edges.center >= column.left - Math.max(12, medianHeight)
          && edges.center <= column.right + Math.max(12, medianHeight);
        if (overlap >= 0.25 || leftClose || centerInside) {
          var score = overlap * 100 - Math.abs(edges.left - column.anchorLeft) * 0.01;
          if (score > bestScore) {
            best = column;
            bestScore = score;
          }
        }
      });
      if (!best) {
        columns.push({ left: edges.left, right: edges.right, anchorLeft: edges.left, lines: [line] });
      } else {
        best.lines.push(line);
        best.left = Math.min(best.left, edges.left);
        best.right = Math.max(best.right, edges.right);
        var sortedLefts = best.lines.map(function (item) { return getLineEdges(item).left; }).sort(function (a, b) { return a - b; });
        best.anchorLeft = sortedLefts[Math.floor(sortedLefts.length / 2)];
      }
    });
    return columns.sort(function (a, b) { return a.left - b.left; }).map(function (column) { return column.lines; });
  }

  // Paragraph-vs-poster classifier for a single already-column-partitioned run
  // of lines (top-sorted). A "paragraph-like" column is continuous prose/list
  // flow that shares a left margin (or a small staircase of list indents) and
  // fills the column width — it should collapse into ONE editable textbox so
  // editing reflows naturally, instead of being shredded into a box per
  // paragraph. A "poster-like" column (scattered short fragments at unrelated
  // x positions and wildly varying sizes — slides, brochures, resumes) is left
  // to the normal per-paragraph grouping below.
  //
  // `relaxed` is set when the document's source is known to be paragraph-based
  // (Markdown/HTML/plaintext/Word imports), so we trust the structure and only
  // guard against genuinely separate regions (huge whitespace bands, tables).
  function classifyColumnAsParagraphFlow(sorted, pageWidth, pageHeight, relaxed) {
    var n = sorted.length;
    if (n < (relaxed ? 3 : 5)) return false;
    var lefts = sorted.map(function (l) { return Number(l.left) || 0; });
    var rights = sorted.map(function (l) { return (Number(l.left) || 0) + (Number(l.width) || 0); });
    var colLeft = Math.min.apply(null, lefts);
    var colRight = Math.max.apply(null, rights);
    var colWidth = Math.max(1, colRight - colLeft);
    var fsList = sorted.map(lineFontSize);
    var medFs = medianNumber(fsList, 12) || 12;
    // (1) No enormous internal whitespace band — that signals two regions
    // (e.g. a header block far above the body) rather than one flow.
    var byTop = sorted.slice().sort(function (a, b) { return (Number(a.top) || 0) - (Number(b.top) || 0); });
    for (var i = 1; i < byTop.length; i++) {
      if (getLineBottomGap(byTop[i - 1], byTop[i]) > medFs * (relaxed ? 14 : 6)) return false;
    }
    // (2) Left edges form a small set of indent levels (paragraphs + nested
    // list indents), not arbitrary scatter. Count distinct left "buckets".
    var tol = Math.max(8, medFs * 1.2);
    var buckets = [];
    lefts.slice().sort(function (a, b) { return a - b; }).forEach(function (x) {
      var b = buckets.find(function (v) { return Math.abs(v - x) <= tol; });
      if (b === undefined) buckets.push(x);
    });
    var indentLevels = buckets.length;
    // (3) Prose fills the column: a healthy share of lines reach near the
    // column's right edge. Scattered poster text rarely does.
    var fillCount = rights.filter(function (r) { return (r - colLeft) >= colWidth * 0.72; }).length;
    var fillFrac = fillCount / n;
    // (4) Font sizes mostly uniform (headings allowed; poster = many wild sizes).
    var fsOutliers = fsList.filter(function (f) { return f > medFs * 2.4 || f < medFs * 0.42; }).length;
    var fsRegular = fsOutliers / n < 0.3;
    if (relaxed) {
      // Trust the source; only the region/table guards above can veto.
      return indentLevels <= Math.max(5, Math.ceil(n * 0.6));
    }
    return indentLevels <= 4
      && fillFrac >= 0.4
      && fsRegular
      && colWidth >= pageWidth * 0.3;
  }

  function isIsolatedPageNumberGroup(group, pageWidth, pageHeight) {
    if (!group || group.length !== 1) return false;
    var line = group[0];
    var text = String(line && line.text || "").trim();
    var width = Number(line && line.width) || 0;
    if (!/^[0-9ivxlcdm]+$/i.test(text) || width > Math.max(40, pageWidth * 0.12)) return false;
    // A lone roman numeral / digit is only a page number in the top or bottom
    // page margin. Without this guard, isolated content glyphs that happen to be
    // roman-numeral letters — e.g. the base "x" of a superscript "x^y", a lone
    // "i"/"v"/"x" cell in a table — get silently deleted mid-page.
    var ph = Number(pageHeight) || 0;
    if (ph > 0) {
      var top = Number(line && line.top) || 0;
      var bottom = top + (Number(line && line.height) || 0);
      var inTopMargin = top <= ph * 0.1;
      var inBottomMargin = bottom >= ph * 0.9;
      if (!inTopMargin && !inBottomMargin) return false;
    }
    return true;
  }

  function groupAdjacentTextLines(lines) {
    if (!Array.isArray(lines) || !lines.length) return [];
    var visible = lines.filter(function (line) {
      return line && (!line.hidden || line.__textboxEditGroupId);
    });
    if (!visible.length) return [];
    var page = getTextboxPageSize(visible);
    var pageWidth = Math.max(1, Number(page.width) || 0);
    var pageHeight = Math.max(1, Number(page.height) || 0);
    // Visual separators (top-down model space): images that divide the page into
    // sections. A paragraph-flow column must NOT be collapsed ACROSS one of these
    // into a single huge textbox that spans the image — text above and below a
    // dividing image are separate blocks. (Text that merely WRAPS beside an image
    // is unaffected: the band must horizontally overlap the text column to split,
    // and side-by-side text sits in a different x range.)
    var pageMedianFs = (function () {
      var fss = visible.map(lineFontSize).filter(function (f) { return f > 0; }).sort(function (a, b) { return a - b; });
      return fss.length ? fss[Math.floor(fss.length / 2)] : 12;
    })();
    var separatorBands = (function () {
      var bands = [];
      var els = (state.model && state.model.page && state.model.page.elements) || [];
      els.forEach(function (el) {
        if (!el || el.__jsonOmitted || el.type !== "image") return;
        var y = Number(el.y), h = Number(el.height), x = Number(el.x), w = Number(el.width);
        if (![y, h, x, w].every(Number.isFinite) || h <= 0 || w <= 0) return;
        if (h < pageMedianFs * 1.5) return; // ignore tiny inline images / icons
        bands.push({ top: pageHeight - (y + h), bottom: pageHeight - y, left: x, right: x + w });
      });
      return bands;
    })();
    var splitColumnAtSeparators = function (sortedLines) {
      if (!separatorBands.length || sortedLines.length < 2) return [sortedLines];
      var colLeft = Math.min.apply(null, sortedLines.map(function (l) { return Number(l.left) || 0; }));
      var colRight = Math.max.apply(null, sortedLines.map(function (l) { return (Number(l.left) || 0) + (Number(l.width) || 0); }));
      var relevant = separatorBands.filter(function (s) { return s.right > colLeft + 4 && s.left < colRight - 4; });
      if (!relevant.length) return [sortedLines];
      // A *content-dividing* image is one that text actually flows around: it sits
      // below the top margin (so page-header / decorative banners beside the title
      // don't trigger a split) and at least a few text lines run beside it (its
      // vertical span overlaps their baselines). Such an image carves the column
      // into three zones — ABOVE it, BESIDE it, and BELOW it — each its own box.
      var dividers = relevant.filter(function (s) {
        if (s.top < pageMedianFs * 2) return false; // page-top decoration, not a divider
        var beside = 0;
        sortedLines.forEach(function (l) {
          var lt = Number(l.top) || 0;
          var lc = lt + (Number(l.height) || 0) * 0.5; // line center
          if (!(lc > s.top && lc < s.bottom)) return;  // not vertically beside the image
          var ll = Number(l.left) || 0;
          var lr = ll + (Number(l.width) || 0);
          if (lr <= s.left + 4 || ll >= s.right - 4) beside++; // beside, not over, the image
        });
        return beside >= 3;
      });
      if (!dividers.length) return [sortedLines];
      // Collect the horizontal edges (top + bottom of each dividing image) that the
      // flow crosses. Splitting when consecutive lines straddle an edge yields the
      // above / beside / below sections.
      var edges = [];
      dividers.forEach(function (s) { edges.push(s.top, s.bottom); });
      edges.sort(function (a, b) { return a - b; });
      var out = [], cur = [sortedLines[0]];
      for (var i = 1; i < sortedLines.length; i++) {
        var prevTop = Number(sortedLines[i - 1].top) || 0;
        var prevBottom = prevTop + (Number(sortedLines[i - 1].height) || 0);
        var curTop = Number(sortedLines[i].top) || 0;
        var prevMid = prevTop + (Number(sortedLines[i - 1].height) || 0) * 0.5;
        var curMid = curTop + (Number(sortedLines[i].height) || 0) * 0.5;
        var crosses = edges.some(function (e) { return prevMid < e - 2 && curMid >= e - 2; });
        if (crosses) { out.push(cur); cur = [sortedLines[i]]; }
        else cur.push(sortedLines[i]);
      }
      out.push(cur);
      return out;
    };
    var explicitGroups = new Map();
    var ungrouped = [];
    visible.forEach(function (line) {
      var groupId = line && line.__textboxEditGroupId ? String(line.__textboxEditGroupId) : "";
      if (!groupId) {
        ungrouped.push(line);
        return;
      }
      if (!explicitGroups.has(groupId)) explicitGroups.set(groupId, []);
      explicitGroups.get(groupId).push(line);
    });
    var groups = Array.from(explicitGroups.values()).map(function (group) {
      return group.slice().sort(function (a, b) {
        var dy = (Number(a.top) || 0) - (Number(b.top) || 0);
        if (Math.abs(dy) > 3) return dy;
        return (Number(a.left) || 0) - (Number(b.left) || 0);
      });
    });
    var pageGuttersForColumns = (state.model && state.model.page && state.model.page.__columnGutters) || null;
    partitionLinesByColumn(ungrouped, pageGuttersForColumns).forEach(function (columnLines) {
      var sorted = columnLines.slice().sort(function (a, b) {
        var dy = (Number(a.top) || 0) - (Number(b.top) || 0);
        if (Math.abs(dy) > 3) return dy;
        return (Number(a.left) || 0) - (Number(b.left) || 0);
      });
      if (!sorted.length) return;
      // Source-clipped table cells (each cell drawn clipped to its column) must
      // never be collapsed into one reflowing paragraph textbox: that produced a
      // single huge box spanning a whole block of columns × all rows. When this
      // column is predominantly clipped cells, keep each line as its own box (the
      // same per-row treatment the uniform-gap `tableLike` path gives the rest of
      // the table) instead of falling through to the paragraph-flow collapse.
      var clippedCellLines = sorted.filter(function (l) {
        return (l.runs || []).some(function (r) {
          return r && r.element && Number.isFinite(Number(r.element.sourceClipRight));
        });
      }).length;
      if (clippedCellLines >= Math.max(3, sorted.length * 0.5)) {
        sorted.forEach(function (line) { groups.push([line]); });
        return;
      }
      var gaps = [];
      for (var gi = 1; gi < sorted.length; gi++) {
        var g = getLineBottomGap(sorted[gi - 1], sorted[gi]);
        if (Number.isFinite(g) && g >= 0) gaps.push(g);
      }
      var typicalGap = gaps.length ? medianNumber(gaps.slice().sort(function (a, b) { return a - b; }).slice(0, Math.max(1, Math.ceil(gaps.length * 0.65))), 0) : 0;
      var gapMax = gaps.reduce(function (m, value) { return value > m ? value : m; }, 0);
      var gapMean = gaps.length ? gaps.reduce(function (s, value) { return s + value; }, 0) / gaps.length : 0;
      var gapStd = gaps.length > 1 ? Math.sqrt(gaps.reduce(function (s, value) { return s + Math.pow(value - gapMean, 2); }, 0) / gaps.length) : 0;
      var medianFs = medianNumber(sorted.map(lineFontSize), 12);
      var avgWords = sorted.length ? sorted.reduce(function (sum, line) {
        return sum + String(line && line.text || "").trim().split(/\s+/).filter(Boolean).length;
      }, 0) / sorted.length : 0;
      var maxLineWidth = sorted.reduce(function (m, line) {
        return Math.max(m, Number(line && line.width) || 0);
      }, 0);
      var tableLike = gaps.length >= 8
        && gapStd < Math.max(1.0, gapMean * 0.25)
        && gapMax < medianFs
        && typicalGap < medianFs
        && avgWords > 0 && avgWords < 6;
      if (tableLike) {
        sorted.forEach(function (line) { groups.push([line]); });
        return;
      }
      // Paragraph-like columns collapse into a single textbox so editing
      // reflows as continuous prose. Poster-like columns fall through to the
      // per-paragraph grouping below. See classifyColumnAsParagraphFlow.
      var paragraphRelaxed = !!(typeof window !== "undefined" && window.__pdfParagraphSourceHint);
      var __isFlow = classifyColumnAsParagraphFlow(sorted, pageWidth, pageHeight, paragraphRelaxed);
      if (typeof window !== "undefined" && window.__KP_GROUP_DEBUG) {
        console.log("[GroupDbg] column n=" + sorted.length + " flow=" + __isFlow +
          " first=" + String(sorted[0].text || "").slice(0, 30) +
          " last=" + String(sorted[sorted.length - 1].text || "").slice(0, 30));
      }
      if (__isFlow) {
        // Don't collapse across a dividing image — split the column into one
        // reflowing textbox per section between separators.
        // NATIVE PDFs additionally split at PARAGRAPH gaps (a Word ToS page
        // was collapsing into one 34-line mega-box; Enter/reflow inside it
        // corrupted the text). Imports (__pdfParagraphSourceHint) keep the
        // whole-column reflow they were designed for.
        var splitFlowIntoParagraphs = function (seg) {
          if (paragraphRelaxed || seg.length < 3) return [seg];
          // Whitespace-only lines ARE the paragraph separators in many Word
          // PDFs (a blank paragraph is a real line element, so the pitch stays
          // uniform and no vertical gap ever opens). Each becomes its own
          // group, which groupHasRenderableText later filters out — the
          // separator elements stay untouched in the model for the save path.
          var isBlank = function (l) { return !/\S/.test(String(l && l.text || "")); };
          var gapsIn = [];
          for (var q = 1; q < seg.length; q++) {
            var g = (Number(seg[q].top) || 0) - ((Number(seg[q - 1].top) || 0) + (Number(seg[q - 1].height) || 0));
            if (Number.isFinite(g) && g >= 0) gapsIn.push(g);
          }
          var sortedG = gapsIn.slice().sort(function (a, b) { return a - b; });
          var medG = sortedG.length ? sortedG[Math.floor(sortedG.length / 2)] : 0;
          var parts = [[]];
          for (var q2 = 0; q2 < seg.length; q2++) {
            var curL = seg[q2];
            if (isBlank(curL)) {
              // close the current paragraph, isolate the separator line
              if (parts[parts.length - 1].length) parts.push([]);
              parts[parts.length - 1].push(curL);
              parts.push([]);
              continue;
            }
            var prevPart = parts[parts.length - 1];
            if (prevPart.length) {
              var prevL = prevPart[prevPart.length - 1];
              var g2 = (Number(curL.top) || 0) - ((Number(prevL.top) || 0) + (Number(prevL.height) || 0));
              var hRef = Math.max(Number(prevL.height) || 0, Number(curL.height) || 0, 8);
              // Measured on Word output: intra-paragraph leading ~1.7px, a
              // blank-line paragraph gap ~= one line height. Both conditions
              // must clearly exceed the column's own typical leading.
              var thresh = Math.max(medG * 2.5 + 2, hRef * 0.5);
              if (g2 > thresh) parts.push([]);
            }
            parts[parts.length - 1].push(curL);
          }
          return parts.filter(function (part) { return part.length; });
        };
        splitColumnAtSeparators(sorted).forEach(function (seg) {
          if (!seg.length) return;
          splitFlowIntoParagraphs(seg).forEach(function (para) { if (para.length) groups.push(para); });
        });
        return;
      }
      var cur = [sorted[0]];
      for (var i = 1; i < sorted.length; i++) {
        var prev = cur[cur.length - 1];
        var line = sorted[i];
        // A superscript/footnote-marker fragment shares the visual row of its
        // base line but is tiny and starts mid-line. Two guards keep it from
        // shredding a paragraph: (a) measure boundaries against the row's
        // DOMINANT member, not the attachment; (b) join same-row attachments
        // without boundary evaluation at all.
        for (var pb = cur.length - 2; pb >= 0; pb--) {
          var cand = cur[pb];
          var pTop0 = Number(prev.top) || 0, pH0 = Number(prev.height) || 0;
          var cTop0 = Number(cand.top) || 0, cH0 = Number(cand.height) || 0;
          var rowOv = Math.min(pTop0 + pH0, cTop0 + cH0) - Math.max(pTop0, cTop0);
          if (rowOv < Math.min(pH0, cH0) * 0.5) break;
          if (cH0 > pH0 || (Number(cand.width) || 0) > (Number(prev.width) || 0)) prev = cand;
        }
        var yGap = (Number(line.top) || 0) - ((Number(prev.top) || 0) + (Number(prev.height) || 0));
        var maxH = Math.max(Number(prev.height) || lineFontSize(prev), Number(line.height) || lineFontSize(line));
        var pTop = Number(prev.top) || 0, pH = Number(prev.height) || 0;
        var lTop = Number(line.top) || 0, lH = Number(line.height) || 0;
        var vOverlap = Math.min(pTop + pH, lTop + lH) - Math.max(pTop, lTop);
        var prevRightEdge = (Number(prev.left) || 0) + (Number(prev.width) || 0);
        var sameVisualRow = vOverlap >= Math.min(pH, lH) * 0.6
          && (Number(line.left) || 0) >= (Number(prev.left) || 0) - Math.max(4, maxH)
          && (Number(line.left) || 0) <= prevRightEdge + Math.max(6, maxH * 1.5);
        if (sameVisualRow) { cur.push(line); continue; }
        var groupLeft = Math.min.apply(null, cur.map(function (l) { return Number(l.left) || 0; }));
        var groupRight = Math.max.apply(null, cur.map(function (l) { return (Number(l.left) || 0) + (Number(l.width) || 0); }));
        var groupCenter = (groupLeft + groupRight) / 2;
        var lineCenterX = (Number(line.left) || 0) + (Number(line.width) || 0) * 0.5;
        var leftDiff = Math.abs((Number(line.left) || 0) - groupLeft);
        var centerDiff = Math.abs(lineCenterX - groupCenter);
        var overlapTolerance = Math.max(2, maxH * 0.55);
        var prevFs = lineFontSize(prev);
        var curFs = lineFontSize(line);
        var refFs0 = Math.max(prevFs, curFs) || maxH || 12;
        // Grouping philosophy: when consecutive lines keep essentially the same
        // left edge (no dramatic x shift), prefer fewer, larger textboxes —
        // tolerate bigger vertical gaps and don't treat a short trailing line as
        // a boundary, so paragraphs sharing a left margin stay in one box. Only
        // a real x jump or a font-size change should break the run.
        var stronglyXAligned = Math.abs((Number(line.left) || 0) - (Number(prev.left) || 0)) <= Math.max(6, refFs0 * 1.2)
          && leftDiff < Math.max(12, maxH * 1.2);
        var maxJoinGap = Math.min(Math.max(20, maxH * 2.4, typicalGap + maxH * 1.6), maxH * 3.8);
        if (stronglyXAligned) maxJoinGap = Math.max(maxJoinGap, maxH * 4.5);
        var yClose = yGap >= -overlapTolerance && yGap <= maxJoinGap;
        var xAligned = leftDiff < Math.max(50, maxH * 4) || centerDiff < Math.max(20, maxH * 2);
        var fsOk = Math.min(prevFs, curFs) / Math.max(prevFs, curFs) > 0.6;
        var shortUpperPageBlock = pageHeight > 0
          && cur.length < 5
          && Math.max.apply(null, cur.map(function (l) { return Number(l.top) || 0; }).concat([Number(line.top) || 0])) < Math.max(320, pageHeight * 0.42)
          && Math.max(groupRight, (Number(line.left) || 0) + (Number(line.width) || 0)) > pageWidth * 0.58
          && Math.max(groupRight - groupLeft, Number(line.width) || 0) < pageWidth * 0.48;
        var titleBlockAligned = shortUpperPageBlock
          && yGap >= -overlapTolerance
          && yGap <= Math.max(24, maxH * 1.25)
          && Math.min(prevFs, curFs) / Math.max(prevFs, curFs) > 0.6
          && (Math.abs(((Number(line.left) || 0) + (Number(line.width) || 0)) - groupRight) < Math.max(10, maxH * 1.5)
            || centerDiff < Math.max(28, maxH * 2.5));
        var gapSuggestsParagraphBreak = yGap > Math.max(18, maxH * 1.2)
          && Math.min(prevFs, curFs) / Math.max(prevFs, curFs) < 0.72;
        var refFs = refFs0;
        var prevWidth = Number(prev.width) || 0;
        var leftEdgeJump = Math.abs((Number(line.left) || 0) - (Number(prev.left) || 0)) > refFs * 2.5;
        var fontScaleMismatch = Math.min(prevFs, curFs) / Math.max(prevFs, curFs) < 0.6;
        var mismatchedScaleAndIndent = fontScaleMismatch &&
          Math.abs((Number(line.left) || 0) - (Number(prev.left) || 0)) > Math.max(8, Math.min(prevFs, curFs) * 1.2);
        // A short trailing line is only a boundary when the x edge also moves —
        // a paragraph's short last line above a same-margin paragraph is not.
        var shortPredecessor = maxLineWidth > 0 && prevWidth > 0 && prevWidth < maxLineWidth * 0.15
          && !stronglyXAligned;
        var baselineGapTooLarge = yGap > refFs * (stronglyXAligned ? 3.0 : 2.0);
        var hardBoundary = leftEdgeJump || mismatchedScaleAndIndent || shortPredecessor || baselineGapTooLarge;
        if (!hardBoundary && ((yClose && xAligned && fsOk && !gapSuggestsParagraphBreak) || titleBlockAligned)) {
          cur.push(line);
        } else {
          if (typeof window !== "undefined" && window.__KP_GROUP_DEBUG) {
            console.log("[GroupDbg] break before '" + String(line.text || "").slice(0, 28) +
              "' prev='" + String(prev.text || "").slice(0, 28) + "' " +
              JSON.stringify({ yGap: Math.round(yGap * 10) / 10, leftDiff: Math.round(leftDiff),
                yClose: yClose, xAligned: xAligned, fsOk: fsOk, gapPara: gapSuggestsParagraphBreak,
                leftEdgeJump: leftEdgeJump, scaleIndent: mismatchedScaleAndIndent,
                shortPred: shortPredecessor, bigGap: baselineGapTooLarge }));
          }
          groups.push(cur);
          cur = [line];
        }
      }
      groups.push(cur);
    });
    return groups.filter(function (group) { return !isIsolatedPageNumberGroup(group, pageWidth, pageHeight); });
  }

  function shouldCollectAsSingleLines(group, pageDiv) {
    var lines = Array.isArray(group) ? group.filter(Boolean) : [];
    if (lines.length < 4) return false;
    // Column-paragraph groups were already validated as flowing body text by
    // the region detector — never shred them into per-line boxes.
    var explicitId = String(lines[0] && lines[0].__textboxEditGroupId || "");
    if (explicitId.indexOf("body-column") >= 0) return false;
    var avgWords = lines.reduce(function (sum, line) {
      return sum + String(line && line.text || "").trim().split(/\s+/).filter(Boolean).length;
    }, 0) / Math.max(1, lines.length);
    var bounds = groupBounds(lines);
    var page = getTextboxPageSize(lines);
    var model = pageDiv && pageDiv.__pdfTextSelectionModel;
    var pageWidth = Math.max(1, Number(model && model.pageWidth) || Number(page && page.width) || Number(pageDiv && pageDiv.clientWidth) || 1);
    // This path is for sparse table/list rows, not normal prose. Book/essay
    // paragraphs can average 5-8 words per visual line, especially in narrow
    // columns or justified text; treating those as table-like shredded one
    // continuous paragraph into many detected textboxes.
    if (!(avgWords > 0 && avgWords <= 4.5) || !(Number(bounds.width) > pageWidth * 0.45)) return false;
    var avgDensity = lines.reduce(function (sum, line) {
      var chars = String(line && line.text || "").replace(/\s+/g, "").length;
      var fs = lineFontSize(line);
      var w = Math.max(1, Number(line && line.width) || 1);
      return sum + (chars * fs * 0.5) / w;
    }, 0) / Math.max(1, lines.length);
    if (avgDensity > 0.42) return false;
    var sorted = lines.slice().sort(function (a, b) { return (Number(a.top) || 0) - (Number(b.top) || 0); });
    var gaps = [];
    for (var i = 1; i < sorted.length; i++) {
      var gap = getLineBottomGap(sorted[i - 1], sorted[i]);
      if (Number.isFinite(gap) && gap >= 0) gaps.push(gap);
    }
    if (gaps.length < 3) return false;
    var mean = gaps.reduce(function (sum, gap) { return sum + gap; }, 0) / gaps.length;
    var std = Math.sqrt(gaps.reduce(function (sum, gap) { return sum + Math.pow(gap - mean, 2); }, 0) / gaps.length);
    return std < Math.max(1.2, mean * 0.35);
  }

  function collectFormTextboxRects(pageDiv, options) {
    if (!pageDiv || typeof pageDiv.querySelectorAll !== "function") return [];
    var includeAll = !!(options && options.includeAll);
    return Array.prototype.slice.call(pageDiv.querySelectorAll(".pdf-form-field-wrapper")).map(function (wrapper) {
      var type = String(wrapper.dataset.fieldType || "").toLowerCase();
      if (!includeAll && type !== "text" && type !== "dropdown") return null;
      var left = parseFloat(wrapper.style.left);
      var top = parseFloat(wrapper.style.top);
      var width = parseFloat(wrapper.style.width);
      var height = parseFloat(wrapper.style.height);
      if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
      if (!(width > 0.75 && height > 0.75)) return null;
      return {
        left: left,
        top: top,
        width: width,
        height: height,
        text: String(wrapper.textContent || ""),
        kind: "form-" + (type || "field"),
        fieldType: type,
        fieldName: String(wrapper.dataset.qualifiedName || wrapper.dataset.fieldName || ""),
        runIds: []
      };
    }).filter(Boolean);
  }

  function collectDetectedTextboxes(pageDiv, options) {
    if (!pageDiv) return [];
    options = options || {};
    var formRects = collectFormTextboxRects(pageDiv, options);
    if (formRects.length >= 8 && !options.staticText) return formRects;
    var lines = Array.isArray(pageDiv.__pdfTextLines) ? pageDiv.__pdfTextLines : [];
    var rects = [];
    groupAdjacentTextLines(lines).forEach(function (group) {
      // Skip whitespace-only groups so they don't surface as empty, infinitely
      // typeable phantom textboxes (see groupHasRenderableText).
      if (!groupHasRenderableText(group)) return;
      if (shouldCollectAsSingleLines(group, pageDiv)) {
        group.forEach(function (line) {
          if (!/\S/.test(String(line && line.text || ""))) return;
          var b = groupBounds([line]);
          rects.push({
            left: b.left,
            top: b.top,
            width: b.width,
            height: b.height,
            text: String(line && line.text || ""),
            lineIds: line && line.id != null ? [line.id] : [],
            runIds: Array.isArray(line && line.runIds) ? line.runIds : []
          });
        });
        return;
      }
      var b = groupBounds(group);
      rects.push({
        left: b.left,
        top: b.top,
        width: b.width,
        height: b.height,
        text: group.map(function (line) { return String(line && line.text || ""); }).join("\n"),
        lineIds: group.map(function (line) { return line && line.id; }).filter(function (id) { return id != null; }),
        runIds: group.reduce(function (out, line) {
          return out.concat(Array.isArray(line && line.runIds) ? line.runIds : []);
        }, [])
      });
    });
    if (options.includeForms) return rects.concat(formRects);
    return rects;
  }

  function markDirty() {
    state.dirty = true;
    window.__pdfHasUnsavedStructuralChanges = true;
    if (typeof window.__pdfSyncEditModeButtons === "function") window.__pdfSyncEditModeButtons();
    scheduleHistory();
  }

  // ===== Undo / Redo (Ctrl+Z / Ctrl+Y) =====
  // Snapshot-based history at the page-model level. The model (page.elements)
  // is the source of truth once edits are committed, and buildEditablePage()
  // can recreate the entire editable layer from it — so undo == restore a
  // previous elements snapshot and re-render. Snapshots are JSON strings
  // (cheap clone + cheap equality). History is per current page model; moving
  // to another page reseeds (single-model history, v1).
  var hist = { stack: [], index: -1, modelRef: null, timer: null };
  var historyBusy = false;

  function elementsJson() {
    try { return JSON.stringify(state.model.page.elements); } catch (_) { return null; }
  }

  // True when a page HAS text runs but every one is omitted (or empty) — i.e. it
  // would render completely blank. A commit that omitted the original runs but
  // produced zero replacement runs (collapsed contenteditable structure) lands
  // here; recording or restoring such a state is what made "undo erase all text".
  function snapshotHasTextButAllOmitted(els) {
    if (!Array.isArray(els)) return false;
    var hasText = false, anyVisible = false;
    for (var i = 0; i < els.length; i++) {
      var e = els[i];
      if (!e || e.type !== "text" || !String(e.text || "").length) continue;
      hasText = true;
      if (!e.__jsonOmitted) { anyVisible = true; break; }
    }
    return hasText && !anyVisible;
  }

  function resetHistory() {
    if (hist.timer) { clearTimeout(hist.timer); hist.timer = null; }
    hist.stack = [];
    hist.index = -1;
    hist.modelRef = state.model || null;
    if (!state.model || !state.model.page) return;
    var json = elementsJson();
    if (json == null) return;
    hist.stack.push(json);
    hist.index = 0;
  }

  function scheduleHistory() {
    if (historyBusy || !state.model) return;
    if (hist.timer) clearTimeout(hist.timer);
    hist.timer = setTimeout(function () { hist.timer = null; recordHistory(); }, 500);
  }

  // Flush any in-progress edit of the active box into the model, then push the
  // current elements snapshot if it differs from the top of the stack.
  function recordHistory() {
    if (historyBusy || !state.model || !state.model.page) return;
    if (hist.timer) { clearTimeout(hist.timer); hist.timer = null; }
    if (state.model !== hist.modelRef) resetHistory();
    historyBusy = true;
    try {
      if (state.activeBox && typeof state.activeBox.__jsonCommit === "function") {
        state.activeBox.__jsonCommit();
      }
    } catch (_) { /* ignore commit errors for history */ }
    historyBusy = false;
    var json = elementsJson();
    if (json == null) return;
    // Never record an "all text omitted" page — it would render blank, so a
    // later undo/redo landing on it looks like the editor ate every glyph.
    if (snapshotHasTextButAllOmitted(state.model.page.elements)) return;
    if (hist.index >= 0 && hist.stack[hist.index] === json) return;
    if (hist.index < hist.stack.length - 1) hist.stack = hist.stack.slice(0, hist.index + 1);
    hist.stack.push(json);
    if (hist.stack.length > 80) hist.stack.shift();
    hist.index = hist.stack.length - 1;
  }

  function rerenderFromModel() {
    if (!state.pageDiv || !state.model) return;
    var page = state.pageDiv.querySelector(".json-edit-page");
    var bg = page ? page.querySelector(".json-edit-background") : null;
    if (bg && bg.parentNode) bg.parentNode.removeChild(bg);
    state.activeBox = null;
    state.selectedSpans = [];
    state.selectedRanges = [];
    state.selectedImage = null;
    clearSelectionOverlay();
    var fresh = buildEditablePage(state.model, bg || undefined);
    if (page && page.parentNode) page.replaceWith(fresh);
    else state.pageDiv.appendChild(fresh);
  }

  function applyHistorySnapshot(json) {
    var els;
    try { els = JSON.parse(json); } catch (_) { return; }
    if (!Array.isArray(els)) return;
    // Defence in depth: refuse to restore a blank (all-text-omitted) snapshot,
    // so undo/redo can never leave the page empty even if one slipped in.
    if (snapshotHasTextButAllOmitted(els)) return;
    historyBusy = true;
    try {
      state.model.page.elements = els;
      window.__pdfJsonPageModel = state.model;
      rerenderFromModel();
      state.dirty = hist.index > 0;
      if (state.dirty) window.__pdfHasUnsavedStructuralChanges = true;
      if (typeof window.__pdfSyncEditModeButtons === "function") window.__pdfSyncEditModeButtons();
    } finally {
      historyBusy = false;
    }
  }

  function undoHistory() {
    if (!state.model) return false;
    recordHistory();           // capture in-progress edits so redo can return to them
    if (hist.index <= 0) return false;
    hist.index--;
    applyHistorySnapshot(hist.stack[hist.index]);
    return true;
  }

  function redoHistory() {
    if (!state.model) return false;
    if (hist.index >= hist.stack.length - 1) return false;
    hist.index++;
    applyHistorySnapshot(hist.stack[hist.index]);
    return true;
  }

  function jsonSpansInBox(boxDiv) {
    return boxDiv ? Array.prototype.slice.call(boxDiv.querySelectorAll("span[data-source-index]")) : [];
  }

  function boxTextForCompare(value) {
    // nbsp <-> space is a contenteditable artifact, not a real content change.
    return String(value == null ? "" : value).split(String.fromCharCode(0xA0)).join(" ");
  }

  // Round-trip invariant: snapshot the box's pristine DOM and the model-element
  // fields that editing mutates, captured when a textbox is activated. If a
  // later keystroke returns the box text to this pristine value (e.g. type a
  // character then delete it) and no intentional formatting change happened in
  // between, restoreBoxPristine puts everything back byte-for-byte instead of
  // leaving the line in its recomputed/compacted state.
  // The move/rotate grips are UI chrome living inside the box div; they must
  // never be part of the pristine snapshot. Restoring HTML that contains them
  // would insert listener-less clones, and the grip keep-alive observer then
  // re-appends the live ones on top — duplicated grips and a box that never
  // compares equal to its own snapshot.
  function boxContentHtmlWithoutGrips(boxDiv) {
    if (!boxDiv.querySelector(".kp-textbox-drag-grip,.kp-textbox-rotate-grip")) {
      return boxDiv.innerHTML;
    }
    var clone = boxDiv.cloneNode(true);
    Array.prototype.slice.call(clone.querySelectorAll(".kp-textbox-drag-grip,.kp-textbox-rotate-grip"))
      .forEach(function (n) { n.remove(); });
    return clone.innerHTML;
  }

  function snapshotBoxPristine(boxDiv) {
    if (!boxDiv || !state.model || !state.model.page) return;
    var elems = state.model.page.elements || [];
    var fields = {};
    jsonSpansInBox(boxDiv).forEach(function (span) {
      var idx = Number(span.dataset.sourceIndex);
      if (!Number.isFinite(idx) || idx in fields) return;
      var el = elems[idx];
      if (el) fields[idx] = cloneElement(el);
    });
    boxDiv.__jsonPristine = {
      html: boxContentHtmlWithoutGrips(boxDiv),
      text: boxTextForCompare(boxDiv.textContent),
      elemCount: elems.length,
      lineCount: boxDiv.querySelectorAll(".json-edit-line").length,
      fields: fields
    };
    boxDiv.__jsonFormattingChanged = false;
  }

  function restoreBoxPristine(boxDiv) {
    var snap = boxDiv && boxDiv.__jsonPristine;
    var elems = state.model && state.model.page && state.model.page.elements;
    if (!snap || !elems) return false;
    // Elements appended during this edit session (span splits, new runs) are
    // now orphaned — drop them from output.
    for (var i = snap.elemCount; i < elems.length; i++) {
      if (elems[i]) elems[i].__jsonOmitted = true;
    }
    // Restore captured fields in place; spans reference these elements by index.
    Object.keys(snap.fields).forEach(function (key) {
      var el = elems[Number(key)];
      var pristineEl = snap.fields[key];
      if (!el) return;
      Object.keys(el).forEach(function (k) { if (!(k in pristineEl)) delete el[k]; });
      Object.keys(pristineEl).forEach(function (k) { el[k] = pristineEl[k]; });
    });
    boxDiv.innerHTML = snap.html;
    Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line")).forEach(captureLineNaturalGaps);
    return true;
  }

  function markBoxFormattingChanged() {
    if (state.activeBox) {
      state.activeBox.__jsonFormattingChanged = true;
      state.activeBox.dataset.changed = "1";
    }
  }

  function clearSelectionOverlay() {
    Array.prototype.slice.call(document.querySelectorAll(".json-sel-highlight")).forEach(function (node) {
      node.remove();
    });
  }

  function rangePointInSpan(span, offset) {
    var walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    var node;
    var remaining = offset;
    while ((node = walker.nextNode())) {
      var len = node.textContent.length;
      if (remaining <= len) return { node: node, offset: remaining };
      remaining -= len;
    }
    return null;
  }

  // Focusing a formatting-panel input moves the document selection out of the
  // contenteditable, so the blue highlight vanishes while the user picks a
  // color or types a font size. Paint static highlight rectangles over the
  // remembered ranges so the selection stays visible.
  function renderSelectionOverlay() {
    clearSelectionOverlay();
    if (!state.activeBox || !state.activeBox.isConnected) return;
    var host = state.activeBox.closest(".json-edit-page") || state.activeBox.parentElement;
    if (!host) return;
    var hostRect = host.getBoundingClientRect();
    var scaleX = hostRect.width / Math.max(1, host.offsetWidth);
    var scaleY = hostRect.height / Math.max(1, host.offsetHeight);
    var rects = [];
    if (state.selectedRanges && state.selectedRanges.length) {
      state.selectedRanges.forEach(function (part) {
        if (!part || !part.span || !part.span.isConnected) return;
        var startPoint = rangePointInSpan(part.span, part.start);
        var endPoint = rangePointInSpan(part.span, part.end);
        if (!startPoint || !endPoint) return;
        try {
          var range = document.createRange();
          range.setStart(startPoint.node, startPoint.offset);
          range.setEnd(endPoint.node, endPoint.offset);
          Array.prototype.slice.call(range.getClientRects()).forEach(function (cr) { rects.push(cr); });
        } catch (_) { /* skip part */ }
      });
    } else if (state.selectedSpans && state.selectedSpans.length) {
      state.selectedSpans.forEach(function (span) {
        if (span && span.isConnected) rects.push(span.getBoundingClientRect());
      });
    }
    rects.forEach(function (cr) {
      if (!(cr.width > 0) || !(cr.height > 0)) return;
      var div = document.createElement("div");
      div.className = "json-sel-highlight";
      div.style.cssText = "position:absolute;pointer-events:none;background:rgba(33,118,255,0.3);z-index:3;";
      div.style.left = ((cr.left - hostRect.left) / scaleX) + "px";
      div.style.top = ((cr.top - hostRect.top) / scaleY) + "px";
      div.style.width = (cr.width / scaleX) + "px";
      div.style.height = (cr.height / scaleY) + "px";
      host.appendChild(div);
    });
  }

  function rememberSelection() {
    if (!state.active || !state.activeBox || !window.getSelection) return;
    var selection = window.getSelection();
    if (!selection || !selection.rangeCount ||
        !state.activeBox.contains(selection.anchorNode) ||
        !state.activeBox.contains(selection.focusNode)) {
      var activeEl = document.activeElement;
      if (state.activeBox && activeEl && activeEl.closest && activeEl.closest("#txt-props")
          && ((state.selectedRanges && state.selectedRanges.length) || (state.selectedSpans && state.selectedSpans.length))) {
        renderSelectionOverlay();
      } else {
        clearSelectionOverlay();
      }
      return;
    }
    clearSelectionOverlay();
    if (selection.isCollapsed) {
      state.selectedSpans = [];
      state.selectedRanges = [];
      var caretNode = selection.anchorNode && (selection.anchorNode.nodeType === Node.TEXT_NODE
        ? selection.anchorNode.parentElement
        : selection.anchorNode);
      var caretSpan = caretNode && caretNode.closest && caretNode.closest("span[data-source-index]");
      if (caretSpan) showPropertiesForElement(elementForSpan(caretSpan));
      return;
    }
    var range = selection.getRangeAt(0);
    var parts = jsonSpansInBox(state.activeBox).map(function (span) {
      try {
        if (!range.intersectsNode(span)) return null;
      } catch (_) {
        return null;
      }
      var length = String(span.textContent || "").length;
      var start = span.contains(range.startContainer)
        ? textOffsetWithin(span, range.startContainer, range.startOffset)
        : 0;
      var end = span.contains(range.endContainer)
        ? textOffsetWithin(span, range.endContainer, range.endOffset)
        : length;
      start = Math.max(0, Math.min(length, start));
      end = Math.max(start, Math.min(length, end));
      return end > start ? { span: span, start: start, end: end } : null;
    }).filter(function (part) { return part !== null; });
    if (!parts.length) return;
    state.selectedRanges = parts;
    state.selectedSpans = parts.map(function (part) { return part.span; });
    showPropertiesForElement(elementForSpan(state.selectedSpans[0]));
  }

  function textOffsetWithin(root, container, offset) {
    var range = document.createRange();
    range.setStart(root, 0);
    try { range.setEnd(container, offset); } catch (_) { return 0; }
    return range.toString().length;
  }

  function createSpanPart(span, element, text, x) {
    if (!text) return null;
    var copy = cloneElement(element);
    delete copy.__jsonOmitted;
    // sourceAdvanceWidth / sourceTextArray describe the WHOLE original run. A
    // part carrying a chunk of that run must not inherit them — otherwise
    // spanFullAdvanceWidth reports the full run width for every word part and
    // compactLineLayout packs each part a full-run advance apart, exploding a
    // justified line by +runWidth per word ("xLorem  ip  sum … dolor" scatter).
    // (Previously only guarded for __ocr parts, where the same blow-up was
    // first seen; the failure is identical for ordinary merged PDF runs.)
    if (String(text) !== String(element.text || "")) {
      delete copy.sourceAdvanceWidth;
      delete copy.__origAdvanceWidth;
      delete copy.sourceTextArray;
      delete copy.sourceTextArrayText;
    } else if (copy.__ocr) {
      delete copy.sourceAdvanceWidth;
    }
    copy.text = text;
    copy.x = x;
    state.model.page.elements.push(copy);
    var node = span.cloneNode(false);
    node.dataset.sourceIndex = String(state.model.page.elements.length - 1);
    node.style.left = ((parseFloat(span.style.left) || 0) + x - (Number(element.x) || 0)) + "px";
    node.textContent = text;
    // Parts are contiguous pieces of one span — only the FIRST part keeps the
    // span's natural gap to its predecessor (callers re-apply it).
    delete node.dataset.gapBefore;
    return { span: node, element: copy };
  }

  function materializeSelectedSpans() {
    var parts = state.selectedRanges || [];
    if (!parts.length) return formattingTargets();
    var targets = [];
    parts.forEach(function (part) {
      var span = part.span;
      var element = elementForSpan(span);
      var text = String(span && span.textContent || "");
      if (!element || !span || !span.isConnected) return;
      if (part.start === 0 && part.end === text.length) {
        targets.push(span);
        return;
      }
      element.__jsonOmitted = true;
      var x = Number(element.x) || 0;
      var fragment = document.createDocumentFragment();
      var firstPart = null;
      var before = createSpanPart(span, element, text.slice(0, part.start), x);
      if (before) {
        firstPart = before;
        fragment.appendChild(before.span);
        x += measuredWidth(before.element, state.model);
      }
      var selected = createSpanPart(span, element, text.slice(part.start, part.end), x);
      if (selected) {
        if (!firstPart) firstPart = selected;
        fragment.appendChild(selected.span);
        targets.push(selected.span);
        x += measuredWidth(selected.element, state.model);
      }
      var after = createSpanPart(span, element, text.slice(part.end), x);
      if (after) {
        if (!firstPart) firstPart = after;
        fragment.appendChild(after.span);
      }
      if (firstPart && span.dataset.gapBefore != null) {
        firstPart.span.dataset.gapBefore = span.dataset.gapBefore;
      }
      span.replaceWith(fragment);
    });
    state.selectedRanges = [];
    state.selectedSpans = targets;
    return targets.length ? targets : formattingTargets();
  }

  function formattingTargets() {
    var saved = (state.selectedSpans || []).filter(function (span) {
      return span && span.isConnected && state.activeBox && state.activeBox.contains(span);
    });
    return saved.length ? saved : jsonSpansInBox(state.activeBox);
  }

  function elementForSpan(span) {
    return state.model && state.model.page.elements[Number(span && span.dataset.sourceIndex)];
  }

  function displayedFontName(element) {
    return stripSubsetPrefix(element && modelFontName(state.model || { assets: { fonts: [] } }, element) || "Unknown PDF font");
  }

  function ensureCurrentFontOption(select, element) {
    var name = displayedFontName(element);
    var exact = Array.prototype.slice.call(select.options).find(function (option) {
      return option.dataset.jsonPdfFont === name || option.value === name;
    });
    if (!exact) {
      exact = document.createElement("option");
      exact.value = name;
      exact.textContent = name;
      exact.dataset.jsonPdfFont = name;
      select.appendChild(exact);
    }
    select.value = exact.value;
    syncVisibleFontPicker(select, exact);
  }

  function syncVisibleFontPicker(select, selectedOption) {
    var picker = select && select.closest ? select.closest(".font-picker") : null;
    if (!picker || !selectedOption) return;
    var current = picker.querySelector(".font-picker-current");
    if (current) {
      current.classList.add("fallback");
      current.style.backgroundImage = "";
      current.style.backgroundPosition = "";
      current.style.fontFamily = '"' + String(selectedOption.value || selectedOption.textContent || "").replace(/"/g, '\\"') + '", sans-serif';
      current.style.fontSize = "14px";
      current.textContent = selectedOption.textContent || selectedOption.value || "";
    }
    var list = picker.querySelector(".font-picker-list");
    if (list && !list.querySelector('[data-value="' + String(selectedOption.value || "").replace(/"/g, '\\"') + '"]')) {
      var row = document.createElement("div");
      row.className = "font-picker-option";
      row.dataset.value = selectedOption.value || "";
      row.setAttribute("role", "option");
      var preview = document.createElement("span");
      preview.className = "font-picker-preview fallback";
      preview.textContent = selectedOption.textContent || selectedOption.value || "";
      preview.style.fontFamily = current ? current.style.fontFamily : "";
      preview.style.fontSize = "14px";
      row.appendChild(preview);
      row.addEventListener("mousedown", function (event) {
        event.preventDefault();
        select.value = selectedOption.value || "";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        picker.classList.remove("open");
      });
      list.appendChild(row);
    }
    Array.prototype.slice.call(picker.querySelectorAll(".font-picker-option")).forEach(function (row) {
      var active = row.dataset && row.dataset.value === selectedOption.value;
      row.classList.toggle("active", active);
      row.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  // Opening the properties panel RESIZES the workspace and re-centers the
  // page. If that happens while the mouse button is still down (activating
  // click, drag-selection), the text shifts ~90px under the pointer and the
  // selection grabs whatever slid underneath. Defer any panel opening to the
  // end of the pointer gesture.
  var __pointerGestureDown = false;
  var __pendingShowProps = undefined;
  if (typeof document !== "undefined") {
    document.addEventListener("pointerdown", function () { __pointerGestureDown = true; }, true);
    var __gestureEnd = function () {
      __pointerGestureDown = false;
      if (__pendingShowProps !== undefined) {
        var el = __pendingShowProps;
        __pendingShowProps = undefined;
        setTimeout(function () { try { showPropertiesForElement(el); } catch (_) {} }, 0);
      }
    };
    document.addEventListener("pointerup", __gestureEnd, true);
    document.addEventListener("pointercancel", __gestureEnd, true);
  }

  function showPropertiesForElement(element) {
    if (__pointerGestureDown) { __pendingShowProps = arguments[0]; return; }
    if (!element) return;
    var panel = document.getElementById("txt-props");
    if (panel) panel.classList.add("active");
    var size = document.getElementById("txt-font-size");
    // PDF matrices produce sizes like 7.994999516875006 — show at most one
    // decimal; the model keeps full precision unless the user edits the value.
    if (size) size.value = String(Math.round((Number(element.fontSize) || 12) * 10) / 10);
    var hex = colorHex(element.color);
    var colorInput = document.getElementById("txt-color-hex");
    var colorCustom = document.getElementById("txt-color-custom");
    var colorButton = document.getElementById("txt-color-btn");
    if (colorInput) colorInput.value = hex;
    if (colorCustom) colorCustom.value = hex;
    if (colorButton) colorButton.style.background = hex;
    var lineHeight = document.getElementById("txt-line-height");
    if (lineHeight) {
      // A single-line box has no inter-line gap to measure. Prefer a ratio the
      // user explicitly set on this box (persisted across Enter) over the
      // default single-spacing so the panel doesn't appear to reset.
      var measuredLH = measureBoxLineHeight(state.activeBox);
      var storedRatio = Number(state.activeBox && state.activeBox.dataset && state.activeBox.dataset.lineHeightRatio);
      var singleLine = boxLinesSorted(state.activeBox).length < 2;
      lineHeight.value = String(
        singleLine
          ? (storedRatio > 0 ? storedRatio : 1)
          : (measuredLH || storedRatio || Number(element.lineHeight) || 1)
      );
    }
    var letterSpacing = document.getElementById("txt-letter-spacing");
    if (letterSpacing) letterSpacing.value = String(Number(element.charSpacing) || 0);
    var family = document.getElementById("txt-font-family");
    if (family) ensureCurrentFontOption(family, element);
    document.querySelectorAll("[data-txt-style]").forEach(function (chip) {
      var style = chip.dataset.txtStyle;
      var active = style === "bold"
        ? Number(element.fontWeight) >= 700 || element.fontWeight === "bold"
        : style === "italic"
          ? element.fontStyle === "italic"
          : style === "underline"
            ? String(element.textDecoration || "").indexOf("underline") !== -1
            : style === "strike"
              ? String(element.textDecoration || "").indexOf("line-through") !== -1
              : false;
      chip.classList.toggle("active", active);
    });
    document.querySelectorAll("[data-txt-align]").forEach(function (chip) {
      chip.classList.toggle("active", chip.dataset.txtAlign === (element.align || "left"));
    });
  }

  // Lines/spans are absolutely positioned, so CSS line-height is inert — the
  // real line spacing is the baseline-to-baseline distance between line divs.
  // These helpers measure it (as a ratio of font size) for the panel and
  // reposition a box's lines when the user changes it.
  function lineFontSizePxOf(lineDiv) {
    var span = lineDiv && lineDiv.querySelector("span");
    var fs = span ? parseFloat(span.style.fontSize) : 0;
    if (!(fs > 0)) fs = (parseFloat(lineDiv && lineDiv.style.height) || 14) / 1.18;
    return fs || 12;
  }

  function boxLinesSorted(boxDiv) {
    return Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line"))
      .sort(function (a, b) { return (parseFloat(a.style.top) || 0) - (parseFloat(b.style.top) || 0); });
  }

  function measureBoxLineHeight(boxDiv) {
    if (!boxDiv) return 0;
    var lines = boxLinesSorted(boxDiv);
    if (lines.length < 2) return 0;
    var ratios = [];
    for (var i = 1; i < lines.length; i++) {
      var gap = (parseFloat(lines[i].style.top) || 0) - (parseFloat(lines[i - 1].style.top) || 0);
      var fs = lineFontSizePxOf(lines[i - 1]);
      if (gap > 0 && fs > 0) ratios.push(gap / fs);
    }
    if (!ratios.length) return 0;
    ratios.sort(function (a, b) { return a - b; });
    return Math.round(ratios[Math.floor(ratios.length / 2)] * 100) / 100;
  }

  function applyLineHeightToBox(boxDiv, ratio) {
    if (!boxDiv || !(ratio > 0)) return;
    var lines = boxLinesSorted(boxDiv);
    if (lines.length < 2) return;
    var pageHeight = Number(state.model && state.model.page && state.model.page.height) || 0;
    var boxTop = parseFloat(boxDiv.style.top) || 0;
    var cursor = parseFloat(lines[0].style.top) || 0;
    lines.forEach(function (lineDiv, i) {
      var fs = lineFontSizePxOf(lineDiv);
      if (i > 0) {
        cursor += ratio * lineFontSizePxOf(lines[i - 1]);
        lineDiv.style.top = cursor + "px";
      }
      lineDiv.dataset.lineAdvance = String(ratio * fs);
      // Keep the model y in sync so the new spacing survives commit/reopen.
      var absTop = boxTop + (parseFloat(lineDiv.style.top) || 0);
      lineDiv.dataset.lineY = String(pageHeight - absTop - fs * 0.82);
    });
    var last = lines[lines.length - 1];
    boxDiv.style.height = ((parseFloat(last.style.top) || 0) + (parseFloat(last.style.height) || 14)) + "px";
  }

  function applyFormatting(properties) {
    // Formatting an unrevealed OCR line would change invisible spans under the
    // scan — reveal the affected line(s) first so the user sees the result.
    if (state.activeBox && state.activeBox.dataset.ocr === "1" && state.activeBox.__jsonBoxRef) {
      try { revealOcrSelectionLines(state.activeBox, state.activeBox.__jsonBoxRef); } catch (_) {}
    }
    // Line height is a box-level layout property, not a per-span style.
    if (Number.isFinite(properties.lineHeight) && state.activeBox) {
      markBoxFormattingChanged();
      // Remember the chosen ratio at the box level. A single-line box has no
      // inter-line gap for applyLineHeightToBox to reposition (it early-returns),
      // so without this the ratio is lost and the first Enter uses default
      // spacing. createFlowLine and the properties panel read this back.
      state.activeBox.dataset.lineHeightRatio = String(properties.lineHeight);
      applyLineHeightToBox(state.activeBox, properties.lineHeight);
      jsonSpansInBox(state.activeBox).forEach(function (span) {
        var el = elementForSpan(span);
        if (el) el.lineHeight = properties.lineHeight;
      });
      // Line height is a positional change carried on dataset.lineY; it only
      // reaches the model via commitTextbox, which skips boxes unless this flag
      // is set. Without it, changing ONLY line height never persists on save.
      state.activeBox.dataset.changed = "1";
      markDirty();
      if (Object.keys(properties).length === 1) return;
    }
    var spans = materializeSelectedSpans();
    if (!spans.length) return;
    markBoxFormattingChanged();
    spans.forEach(function (span) {
      var element = elementForSpan(span);
      if (!element) return;
      // Mark the run as user-restyled so commitTextbox re-emits it (and only it).
      // Without a touch flag, commit can't tell a colour/size/spacing change from
      // an untouched run when their text and position are unchanged, and would
      // either rebuild the whole box or silently drop the style change.
      element.__formattingTouched = true;
      // A font / weight / style change swaps the glyph set, so the ORIGINAL
      // font's advance metrics no longer apply. Drop every carrier that encodes
      // them — the run's absolute advance and its source TJ kerning — otherwise
      // the export re-emits the old widths/positions under the new font (glyphs
      // overlap where the new font is wider, gap where it is narrower) and edit
      // mode squeezes the run via applySpanWidthCorrection. Width is re-measured
      // from the new font on both render and export.
      if (properties.fontFamily || properties.fontWeight || properties.fontStyle) {
        // Preserve the ORIGINAL advance before clearing it — reflow-on-swap uses
        // it to tell an intra-word segment break (gap ~0, flow contiguous) from a
        // real word gap (insert a space) when laying the run out in the new font.
        if (Number.isFinite(Number(element.sourceAdvanceWidth)) && !Number.isFinite(Number(element.__origAdvanceWidth))) {
          element.__origAdvanceWidth = Number(element.sourceAdvanceWidth);
        }
        delete element.sourceAdvanceWidth;
        delete element.sourceTextArray;
        delete element.sourceTextArrayText;
        // Mark a real user font swap so the token-splice save re-emits this run
        // with the new font resource. Unmarked runs keep their original font
        // bytes verbatim (see spliceFontContext).
        element.__fontSwapped = true;
      }
      if (properties.color) {
        element.color = properties.color.slice();
        span.style.color = colorCss(element.color);
      }
      if (Number.isFinite(properties.fontSize)) {
        element.fontSize = properties.fontSize;
        span.style.fontSize = properties.fontSize + "px";
      }
      if (Number.isFinite(properties.charSpacing)) {
        element.charSpacing = properties.charSpacing;
        span.style.letterSpacing = properties.charSpacing + "px";
      }
      if (properties.fontFamily) {
        element.displayFontName = properties.fontFamily;
        if (properties.fontAssetId) {
          // Real font: bind the model asset so the export path embeds the TTF
          // bytes and the writer uses hex encoding off the new font's cmap.
          element.fontAssetId = properties.fontAssetId;
          element.font = properties.fontExportName || properties.fontFamily;
          // The user picked this face explicitly from the font dropdown — the
          // live missing-glyph fallback must NOT second-guess it and re-open the
          // font-replacement dialog on the next keystroke.
          element.__userFontChoice = true;
          delete element.sourcePdfFontMetrics;
          delete element.sourceEncoding;
        } else {
          // No asset available — keep the base14 fallback so the PDF saves.
          delete element.fontAssetId;
          delete element.sourcePdfFontMetrics;
        }
        span.style.fontFamily = '"' + properties.fontFamily.replace(/"/g, "") + '", Arial, sans-serif';
      }
      if (properties.fontWeight) {
        element.fontWeight = properties.fontWeight;
        span.style.fontWeight = properties.fontWeight;
      }
      if (properties.fontStyle) {
        element.fontStyle = properties.fontStyle;
        span.style.fontStyle = properties.fontStyle;
      }
      if (properties.textDecoration !== undefined) {
        element.textDecoration = properties.textDecoration;
        span.style.textDecoration = properties.textDecoration || "none";
      }
      // Only collapse to a base14 export name when we don't have a real asset
      // bound. With an asset, element.font is the asset's name and the writer
      // routes through CustomFontManager.
      if (!properties.fontAssetId &&
          (properties.fontFamily || properties.fontWeight || properties.fontStyle)) {
        element.font = styledExportFont(element, element.displayFontName);
        delete element.fontAssetId;
        delete element.sourcePdfFontMetrics;
      }
    });
    // Font / size / letter-spacing changes alter every following glyph's
    // rendered width. Without a re-pack the line keeps the old span positions,
    // producing overlaps where the new glyphs are wider and visible gaps where
    // they're narrower. Repack each touched line so positions match the new
    // metrics, then re-apply alignment.
    if (properties.fontFamily ||
        Number.isFinite(properties.fontSize) ||
        Number.isFinite(properties.charSpacing) ||
        properties.fontWeight ||
        properties.fontStyle) {
      var repackBox = state.activeBox ? {
        left: parseFloat(state.activeBox.style.left) || 0,
        width: parseFloat(state.activeBox.style.width) || 0
      } : null;
      var seenLines = [];
      spans.forEach(function (span) {
        var line = span.closest && span.closest(".json-edit-line");
        if (line && seenLines.indexOf(line) === -1) seenLines.push(line);
      });
      seenLines.forEach(function (line) { compactLineLayout(line, repackBox); });
    }
    markDirty();
    showPropertiesForElement(elementForSpan(spans[0]));
    // Restore the visible selection over the freshly formatted spans —
    // formatting from a panel input had collapsed it, leaving the user with
    // no feedback about what was just changed (and no selection for a
    // follow-up tweak like a second color or size change).
    var liveSpans = spans.filter(function (span) { return span && span.isConnected; });
    if (liveSpans.length && window.getSelection) {
      var firstTn = firstTextNodeInside(liveSpans[0]);
      var lastTn = lastTextNodeInside(liveSpans[liveSpans.length - 1]);
      if (firstTn && lastTn) {
        try {
          var restoreRange = document.createRange();
          restoreRange.setStart(firstTn, 0);
          restoreRange.setEnd(lastTn, lastTn.textContent.length);
          var restoreSel = window.getSelection();
          restoreSel.removeAllRanges();
          restoreSel.addRange(restoreRange);
        } catch (_) { /* selection restore is best-effort */ }
      }
    }
    // Hand focus back to the textbox after a panel-driven change so the next
    // blur commits normally and the editing session feels uninterrupted.
    if (state.activeBox && state.activeBox.isConnected && !state.activeBox.contains(document.activeElement)) {
      state.activeBox.focus({ preventScroll: true });
    }
  }

  function selectedFamilyName(value) {
    return String(value || "Arial").split(",")[0].replace(/^[\s\"']+|[\s\"']+$/g, "") || "Arial";
  }

  function lineSpans(line) {
    return Array.prototype.slice.call(line.querySelectorAll("span[data-source-index]"));
  }

  // Inter-word whitespace can be purely positional — many PDFs place word
  // fragments at absolute x with no " " characters between them. Re-packing
  // spans flush against each other (compactLineLayout & friends) fuses those
  // words. Record each span's natural gap to its predecessor once, when the
  // box is activated, so every later re-pack can reproduce the spacing.
  function captureLineNaturalGaps(line) {
    if (!line || typeof line.querySelectorAll !== "function") return;
    var spans = Array.prototype.slice.call(line.querySelectorAll("span"));
    if (!spans.length) return;
    delete spans[0].dataset.gapBefore;
    for (var i = 1; i < spans.length; i++) {
      var prev = spans[i - 1];
      // Use the PDF-sourced advance width (spanFullAdvanceWidth) rather than
      // offsetWidth for unedited spans: embedded fonts may still be loading when
      // captureLineNaturalGaps runs, making offsetWidth reflect the fallback
      // font's metrics instead of the real font's, which corrupts the gap and
      // later causes compactLineLayout to squeeze or overlap runs.
      var prevW = spanFullAdvanceWidth(prev);
      var gap = (parseFloat(spans[i].style.left) || 0)
        - ((parseFloat(prev.style.left) || 0) + prevW);
      spans[i].dataset.gapBefore = String(Math.round(gap * 100) / 100);
    }
  }

  function spanGapBefore(span) {
    var gap = parseFloat(span && span.dataset && span.dataset.gapBefore);
    if (!Number.isFinite(gap)) return 0;
    // Small negatives are kerning/rounding; large negatives mean the captured
    // geometry overlapped — treat those as touching.
    return Math.max(gap, -2);
  }

  function shouldPreserveGapBetweenText(leftText, rightText) {
    var left = String(leftText || "");
    var right = String(rightText || "");
    if (!left || !right) return false;
    if (/\s$/.test(left) || /^\s/.test(right)) return true;
    // A PDF can split a single word across multiple text operators. Do not turn
    // that operator boundary into a generated word gap on save.
    if (/[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right)) return false;
    return true;
  }

  function splitLineRunsAtSpaces(line) {
    lineSpans(line).forEach(function (span) {
      var text = String(span.textContent || "");
      var chunks = text.match(/\s+|[^\s]+/g) || [];
      if (chunks.length <= 1) return;
      var element = elementForSpan(span);
      if (!element) return;
      element.__jsonOmitted = true;
      var x = Number(element.x) || 0;
      var fragment = document.createDocumentFragment();
      var firstPart = null;
      chunks.forEach(function (chunk) {
        var part = createSpanPart(span, element, chunk, x);
        if (!part) return;
        if (!firstPart) firstPart = part;
        fragment.appendChild(part.span);
        x += measuredWidth(part.element, state.model);
      });
      if (firstPart && span.dataset.gapBefore != null) {
        firstPart.span.dataset.gapBefore = span.dataset.gapBefore;
      }
      span.replaceWith(fragment);
    });
  }

  function naturalLineLayout(line, spans) {
    if (!line.__jsonNaturalLayout || line.__jsonNaturalLayout.length !== spans.length) {
      line.__jsonNaturalLayout = spans.map(function (span) {
        return parseFloat(span.style.left) || 0;
      });
    }
    return line.__jsonNaturalLayout.slice();
  }

  function visibleLineMetrics(spans, offsets) {
    var text = spans.map(function (span) { return String(span.textContent || ""); }).join("");
    var visibleLength = text.replace(/\s+$/, "").length;
    var seen = 0;
    var spaces = 0;
    var right = 0;
    spans.forEach(function (span, index) {
      var value = String(span.textContent || "");
      var visible = value.slice(0, Math.max(0, Math.min(value.length, visibleLength - seen)));
      if (visible) {
        spaces += (visible.match(/\s/g) || []).length;
        right = Math.max(right, offsets[index] + measuredSpanText(span, visible));
      }
      seen += value.length;
    });
    return { right: right, spaces: spaces };
  }

  // A justify line is FINAL when no later line of the SAME PARAGRAPH follows.
  // The old sibling walks scanned the whole textbox, so in a box holding
  // several paragraphs the NEXT paragraph's lines made every paragraph-final
  // line look non-final — one typed character then stretched "pulvinar quis,
  // nisl." across the full width. A vertical gap > 1.8x line height marks a
  // paragraph break (same heuristic as paragraphLineGroups).
  function justifyLineIsFinal(line) {
    var parent = line && line.parentElement;
    if (!parent) return true;
    var cur = line;
    for (var hop = 0; hop < 400; hop++) {
      var curTop = parseFloat(cur.style.top) || 0;
      var curH = parseFloat(cur.style.height) || 12;
      var next = null;
      var nextTop = Infinity;
      for (var sib = parent.firstElementChild; sib; sib = sib.nextElementSibling) {
        if (sib === cur || !sib.classList || !sib.classList.contains("json-edit-line") || sib.dataset.enterCreated) continue;
        var t = parseFloat(sib.style.top) || 0;
        if (t > curTop + 0.5 && t < nextTop) { next = sib; nextTop = t; }
      }
      if (!next) return true;
      var nextH = parseFloat(next.style.height) || 12;
      if (nextTop - curTop > Math.max(curH, nextH) * 1.8) return true; // paragraph break
      var span = next.querySelector && next.querySelector("span");
      var src = span && typeof elementForSpan === "function" ? elementForSpan(span) : null;
      if (span && /\S/.test(String(span.textContent || "")) && (!src || src.align === "justify")) return false;
      cur = next; // blank/whitespace line inside the paragraph: keep walking
    }
    return true;
  }

  function setLineAlignment(line, align, boxRight, isFinalLine, visualOnly) {
    if (align === "justify") splitLineRunsAtSpaces(line);
    var spans = lineSpans(line);
    if (!spans.length) return;
    var natural = naturalLineLayout(line, spans);
    var lineLeft = Number(line.dataset.lineLeft) || 0;
    var availableWidth = Math.max(0, boxRight - lineLeft);
    var metrics = visibleLineMetrics(spans, natural);
    var shift = align === "center"
      ? Math.max(0, availableWidth - metrics.right) / 2
      : align === "right"
        ? Math.max(0, availableWidth - metrics.right)
        : 0;
    var extraPerSpace = align === "justify" && !isFinalLine && metrics.spaces > 0
      ? Math.max(0, availableWidth - metrics.right) / metrics.spaces
      : 0;
    var seenSpaces = 0;
    spans.forEach(function (span, index) {
      var left = natural[index] + shift + seenSpaces * extraPerSpace;
      span.style.left = left + "px";
      var element = elementForSpan(span);
      if (element) {
        if (!visualOnly) {
          element.x = lineLeft + left;
          // Coordinates now encode alignment. Retaining imported word spacing
          // would make export stretch final paragraph lines a second time.
          element.wordSpacing = 0;
          delete element.sourceTextArray;
          delete element.sourceTextArrayText;
        }
        element.align = align;
      }
      seenSpaces += (String(span.textContent || "").match(/\s/g) || []).length;
    });
  }

  function paragraphLineGroups(lines) {
    var ordered = lines.slice().sort(function (a, b) {
      return (parseFloat(a.style.top) || 0) - (parseFloat(b.style.top) || 0);
    });
    var groups = [];
    ordered.forEach(function (line) {
      var previousGroup = groups[groups.length - 1];
      var previous = previousGroup && previousGroup[previousGroup.length - 1];
      var gap = previous ? (parseFloat(line.style.top) || 0) - (parseFloat(previous.style.top) || 0) : 0;
      var maxAdvance = previous
        ? Math.max(parseFloat(previous.style.height) || 12, parseFloat(line.style.height) || 12) * 1.8
        : 0;
      if (!previous || lineFlowSignature(previous) !== lineFlowSignature(line) || gap > maxAdvance) {
        previousGroup = [];
        groups.push(previousGroup);
      }
      previousGroup.push(line);
    });
    return groups;
  }

  function applyAlignment(align) {
    if (!state.activeBox || !state.model) return;
    markBoxFormattingChanged();
    var selected = materializeSelectedSpans();
    var lines = [];
    selected.forEach(function (span) {
      var line = span.closest(".json-edit-line");
      if (line && lines.indexOf(line) === -1) lines.push(line);
    });
    var boxRight = (parseFloat(state.activeBox.style.left) || 0) +
      (parseFloat(state.activeBox.style.width) || 0);
    paragraphLineGroups(lines).forEach(function (group) {
      group.forEach(function (line, index) {
        setLineAlignment(line, align, boxRight, index === group.length - 1);
      });
    });
    markDirty();
    document.querySelectorAll("[data-txt-align]").forEach(function (chip) {
      chip.classList.toggle("active", chip.dataset.txtAlign === align);
    });
  }

  function bindPropertiesPanel() {
    if (document.documentElement.dataset.jsonPropertiesBound === "1") return;
    document.documentElement.dataset.jsonPropertiesBound = "1";
    // Undo/redo. Capture phase + preventDefault so the browser's native
    // contenteditable undo (which scatters our absolutely-positioned spans)
    // never runs while the JSON editor is active.
    document.addEventListener("keydown", function (event) {
      if (!state.active || !state.model) return;
      // Delete a selected image (not while editing text / a form field).
      if ((event.key === "Delete" || event.key === "Backspace") && state.selectedImage) {
        var dt = event.target;
        var inField = dt && (dt.tagName === "INPUT" || dt.tagName === "TEXTAREA"
          || dt.isContentEditable || (dt.closest && dt.closest(".json-edit-textbox")));
        if (!inField) {
          event.preventDefault();
          deleteSelectedImage();
          return;
        }
      }
      var mod = event.ctrlKey || event.metaKey;
      if (!mod) return;
      // Leave native undo to the properties-panel form fields.
      var tgt = event.target;
      if (tgt && (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA" || tgt.tagName === "SELECT")) return;
      var key = String(event.key || "").toLowerCase();
      if (key === "z" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        undoHistory();
      } else if ((key === "z" && event.shiftKey) || key === "y") {
        event.preventDefault();
        event.stopPropagation();
        redoHistory();
      } else if (key === "a" && state.active) {
        // Scope select-all to the editor. The native select-all also selects the
        // viewer's text-selection layer sitting BEHIND edit mode, leaving a
        // highlight the user can't clear (edit-mode clicks never reach it). Take
        // over: select the active textbox's contents, or — if no box is being
        // edited — just cancel, so nothing on the page behind gets selected.
        event.preventDefault();
        event.stopPropagation();
        var sel = window.getSelection();
        if (sel) sel.removeAllRanges();
        if (state.activeBox && sel) {
          // Select the TEXT only — never selectNodeContents(box). A textbox also
          // holds absolutely-positioned NON-text children (background canvas,
          // drag grips, rotate knob, pristine overlay). Selecting the whole box
          // paints the native highlight over the full-box background canvas and
          // chrome, which is the "garbage" select-all people saw. Anchor the
          // range to the first/last real glyph so it lands cleanly on the text.
          var lines = state.activeBox.querySelectorAll(".json-edit-line");
          var firstScope = lines.length ? lines[0] : state.activeBox;
          var lastScope = lines.length ? lines[lines.length - 1] : state.activeBox;
          var startNode = firstTextNodeInside(firstScope);
          var endNode = lastTextNodeInside(lastScope);
          var range = document.createRange();
          if (startNode && endNode) {
            range.setStart(startNode, 0);
            range.setEnd(endNode, (endNode.textContent || "").length);
          } else {
            range.selectNodeContents(state.activeBox);
          }
          sel.addRange(range);
        }
      }
    }, true);
    // Clicking anywhere that isn't an image overlay clears the image selection.
    // (Image overlays stopPropagation on pointerdown, so this won't fire for
    // them and won't clobber the just-made selection.)
    document.addEventListener("pointerdown", function (event) {
      if (!state.selectedImage) return;
      var t = event.target;
      if (t && t.closest && t.closest(".json-edit-image-wrap")) return;
      deselectImageOverlay();
    }, true);
    document.addEventListener("selectionchange", rememberSelection);
    var font = document.getElementById("txt-font-family");
    var size = document.getElementById("txt-font-size");
    var color = document.getElementById("txt-color-hex");
    var customColor = document.getElementById("txt-color-custom");
    var lineHeight = document.getElementById("txt-line-height");
    var spacing = document.getElementById("txt-letter-spacing");
    if (font) font.addEventListener("change", async function () {
      if (!state.active) return;
      var targets = formattingTargets();
      var family = selectedFamilyName(font.value);
      if (targets.length && targets.every(function (span) {
        return displayedFontName(elementForSpan(span)) === family;
      })) return;
      var asset = await ensureFontAssetForFamily(family);
      applyFormatting({
        fontFamily: family,
        fontAssetId: asset && asset.id,
        fontExportName: asset && asset.name
      });
    });
    if (size) size.addEventListener("change", function () {
      if (state.active) applyFormatting({ fontSize: Math.max(4, Number(size.value) || 12) });
    });
    if (color) color.addEventListener("change", function () {
      var parsed = parseHexColor(color.value);
      if (state.active && parsed) applyFormatting({ color: parsed });
    });
    if (customColor) customColor.addEventListener("change", function () {
      var parsed = parseHexColor(customColor.value);
      if (state.active && parsed) applyFormatting({ color: parsed });
    });
    if (lineHeight) lineHeight.addEventListener("change", function () {
      if (state.active) applyFormatting({ lineHeight: Math.max(0.8, Number(lineHeight.value) || 1.25) });
    });
    if (spacing) spacing.addEventListener("change", function () {
      if (state.active) applyFormatting({ charSpacing: Number(spacing.value) || 0 });
    });
    var PALETTE = [
      "#000000", "#444444", "#666666", "#999999", "#cccccc", "#eeeeee", "#f3f3f3", "#ffffff", "#980000", "#ff0000",
      "#ff9900", "#ffff00", "#00ff00", "#00ffff", "#4a86e8", "#0000ff", "#9900ff", "#ff00ff", "#e6b8af", "#f4cccc",
      "#fce5cd", "#fff2cc", "#d9ead3", "#d0e0e3", "#c9daf8", "#cfe2f3", "#d9d2e9", "#ead1dc", "#dd7e6b", "#ea9999",
      "#f9cb9c", "#ffe599", "#b6d7a8", "#a2c4c9", "#a4c2f4", "#9fc5e8", "#b4a7d6", "#d5a6bd", "#cc4125", "#e06666"
    ];
    function ensureColorGrid() {
      var grid = document.getElementById("txt-color-grid");
      if (!grid || grid.childElementCount) return;
      PALETTE.forEach(function (hexValue) {
        var cell = document.createElement("div");
        cell.className = "txt-color-cell";
        cell.style.background = hexValue;
        cell.title = hexValue;
        grid.appendChild(cell);
      });
    }
    // ─── Color wheel + RGB fields (popup extension) ───
    // Built lazily into #txt-color-popup below the swatch grid: an HSV
    // hue/saturation wheel with a brightness slider plus R/G/B number fields.
    // Every pick funnels through #txt-color-custom's change event, so the one
    // apply path serves both the PDF editor and the canvas-doc binding in
    // main.js (which calls window.__kpEnsureColorWheel from its own grid setup).
    function hsvToRgb(h, s, v) {
      var i = Math.floor(h * 6), f = h * 6 - i;
      var p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
      var rgb = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
      return rgb.map(function (c) { return Math.round(c * 255); });
    }
    function rgbToHsv(r, g, b) {
      r /= 255; g /= 255; b /= 255;
      var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      var h = 0;
      if (d) {
        if (max === r) h = ((g - b) / d + 6) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h /= 6;
      }
      return [h, max ? d / max : 0, max];
    }
    function rgbToHexStr(rgb) {
      return "#" + rgb.map(function (c) {
        return ("0" + Math.max(0, Math.min(255, Math.round(c))).toString(16)).slice(-2);
      }).join("");
    }
    function ensureColorWheel() {
      var popup = document.getElementById("txt-color-popup");
      if (!popup || document.getElementById("txt-color-wheel")) return;
      var custom = document.getElementById("txt-color-custom");
      var D = 176, R = D / 2;
      var wrap = document.createElement("div");
      wrap.id = "txt-color-wheel-wrap";
      wrap.style.cssText = "display:flex;flex-direction:column;gap:6px;margin-bottom:8px;";
      var cvs = document.createElement("canvas");
      cvs.id = "txt-color-wheel";
      cvs.width = D; cvs.height = D;
      cvs.style.cssText = "width:" + D + "px;height:" + D + "px;margin:0 auto;cursor:crosshair;touch-action:none;display:block;";
      var val = document.createElement("input");
      val.id = "txt-color-val";
      val.type = "range"; val.min = "0"; val.max = "100"; val.value = "100";
      val.title = "Brightness";
      val.style.cssText = "width:100%;";
      var rgbRow = document.createElement("div");
      rgbRow.style.cssText = "display:flex;gap:4px;align-items:center;font-size:11px;";
      var rgbInputs = ["r", "g", "b"].map(function (ch) {
        var lab = document.createElement("span");
        lab.textContent = ch.toUpperCase();
        var inp = document.createElement("input");
        inp.id = "txt-color-" + ch;
        inp.type = "number"; inp.min = "0"; inp.max = "255"; inp.value = "0";
        inp.style.cssText = "flex:1;width:100%;min-width:0;height:26px;border:1px solid #d0d5dd;border-radius:6px;padding:0 4px;font-size:12px;";
        rgbRow.appendChild(lab);
        rgbRow.appendChild(inp);
        return inp;
      });
      wrap.appendChild(cvs);
      wrap.appendChild(val);
      wrap.appendChild(rgbRow);
      // insert below the swatch grid, above the hex row
      var grid = document.getElementById("txt-color-grid");
      if (grid && grid.nextSibling) popup.insertBefore(wrap, grid.nextSibling);
      else popup.appendChild(wrap);
      var hue = 0, sat = 0;
      var ctx = cvs.getContext("2d");
      function drawWheel() {
        var v = Number(val.value) / 100;
        var img = ctx.createImageData(D, D);
        var d = img.data;
        for (var y = 0; y < D; y++) {
          for (var x = 0; x < D; x++) {
            var dx = x - R + 0.5, dy = y - R + 0.5;
            var r = Math.sqrt(dx * dx + dy * dy);
            if (r > R) continue;
            var h = (Math.atan2(dy, dx) / (2 * Math.PI) + 1) % 1;
            var rgb = hsvToRgb(h, Math.min(1, r / R), v);
            var o = (y * D + x) * 4;
            d[o] = rgb[0]; d[o + 1] = rgb[1]; d[o + 2] = rgb[2];
            d[o + 3] = r > R - 1.5 ? Math.round(255 * (R - r) / 1.5) : 255;
          }
        }
        ctx.putImageData(img, 0, 0);
        // marker at the current hue/sat
        var mx = R + Math.cos(hue * 2 * Math.PI) * sat * (R - 2);
        var my = R + Math.sin(hue * 2 * Math.PI) * sat * (R - 2);
        ctx.beginPath();
        ctx.arc(mx, my, 5, 0, 2 * Math.PI);
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(mx, my, 6.5, 0, 2 * Math.PI);
        ctx.strokeStyle = "rgba(0,0,0,.55)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      function currentRgb() {
        return hsvToRgb(hue, sat, Number(val.value) / 100);
      }
      function reflect(rgb) {
        rgbInputs[0].value = String(rgb[0]);
        rgbInputs[1].value = String(rgb[1]);
        rgbInputs[2].value = String(rgb[2]);
        if (custom) custom.value = rgbToHexStr(rgb);
        var btn = document.getElementById("txt-color-btn");
        if (btn) btn.style.background = rgbToHexStr(rgb);
      }
      function commit() {
        if (!custom) return;
        custom.dispatchEvent(new Event("change", { bubbles: true }));
      }
      // Live preview while dragging: apply the colour continuously (throttled
      // to one commit per frame) instead of waiting for pointer release.
      var livePending = false;
      function commitLive() {
        if (livePending) return;
        livePending = true;
        requestAnimationFrame(function () {
          livePending = false;
          commit();
        });
      }
      function pickAt(e) {
        var rect = cvs.getBoundingClientRect();
        var dx = (e.clientX - rect.left) * (D / rect.width) - R;
        var dy = (e.clientY - rect.top) * (D / rect.height) - R;
        hue = (Math.atan2(dy, dx) / (2 * Math.PI) + 1) % 1;
        sat = Math.min(1, Math.sqrt(dx * dx + dy * dy) / R);
        drawWheel();
        reflect(currentRgb());
        commitLive();
      }
      cvs.addEventListener("pointerdown", function (e) {
        // preventDefault keeps focus (and the text selection) in the textbox,
        // same as the toolbar buttons.
        e.preventDefault();
        pickAt(e);
        var move = function (me) { me.preventDefault(); pickAt(me); };
        var up = function () {
          window.removeEventListener("pointermove", move, true);
          window.removeEventListener("pointerup", up, true);
          commit();
        };
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", up, true);
      });
      val.addEventListener("input", function () {
        drawWheel();
        reflect(currentRgb());
        commitLive();
      });
      val.addEventListener("change", commit);
      rgbInputs.forEach(function (inp) {
        inp.addEventListener("change", function () {
          var rgb = rgbInputs.map(function (i2) { return Math.max(0, Math.min(255, Number(i2.value) || 0)); });
          var hsv = rgbToHsv(rgb[0], rgb[1], rgb[2]);
          hue = hsv[0]; sat = hsv[1];
          val.value = String(Math.round(hsv[2] * 100));
          drawWheel();
          reflect(rgb);
          commit();
        });
      });
      // expose a sync hook so the popup can mirror the current colour on open
      wrap.__kpSyncFromHex = function (hexValue) {
        var parsed = parseHexColor(hexValue);
        if (!parsed) return;
        var rgb = parsed.map(function (c) { return Math.round(c * 255); });
        var hsv = rgbToHsv(rgb[0], rgb[1], rgb[2]);
        hue = hsv[0]; sat = hsv[1];
        val.value = String(Math.round(hsv[2] * 100));
        drawWheel();
        rgbInputs[0].value = String(rgb[0]);
        rgbInputs[1].value = String(rgb[1]);
        rgbInputs[2].value = String(rgb[2]);
      };
      drawWheel();
    }
    if (typeof window !== "undefined") window.__kpEnsureColorWheel = ensureColorWheel;
    function toggleColorPopup(force) {
      var popup = document.getElementById("txt-color-popup");
      if (!popup) return;
      var show = force !== undefined ? force : popup.style.display === "none";
      if (show) {
        ensureColorGrid();
        ensureColorWheel();
        var wrap = document.getElementById("txt-color-wheel-wrap");
        var custom = document.getElementById("txt-color-custom");
        if (wrap && wrap.__kpSyncFromHex && custom) wrap.__kpSyncFromHex(custom.value);
      }
      popup.style.display = show ? "block" : "none";
    }
    document.addEventListener("mousedown", function (event) {
      if (!state.active) return;
      // Clicking anywhere outside the popup closes it.
      var popup = document.getElementById("txt-color-popup");
      if (popup && popup.style.display !== "none"
          && !(event.target.closest && event.target.closest("#txt-color-popup, #txt-color-btn"))) {
        toggleColorPopup(false);
      }
      var target = event.target && event.target.closest && event.target.closest("[data-txt-style], [data-txt-align], .txt-color-cell, #txt-color-btn, #txt-color-apply, #txt-size-dec, #txt-size-inc, #txt-ls-dec, #txt-ls-inc, #txt-lh-dec, #txt-lh-inc, #txt-delete-box");
      if (!target) return;
      // Keep focus (and therefore the text selection) inside the textbox —
      // without this every toolbar click blurred the contenteditable, the
      // focusout handler committed + tore down editing, and the user's
      // selection vanished before the formatting could apply.
      event.preventDefault();
      setTimeout(function () {
        if (target.id === "txt-color-btn") {
          toggleColorPopup();
          return;
        }
        if (target.matches(".txt-color-cell, #txt-color-apply")) {
          var value = target.matches(".txt-color-cell")
            ? window.getComputedStyle(target).backgroundColor
            : (customColor && customColor.value);
          var parsed = parseHexColor(value);
          if (!parsed && /^rgb/.test(String(value))) {
            var rgb = String(value).match(/\d+/g) || [];
            parsed = rgb.length >= 3 ? rgb.slice(0, 3).map(function (part) { return Number(part) / 255; }) : null;
          }
          if (parsed) applyFormatting({ color: parsed });
          toggleColorPopup(false);
          return;
        }
        if (target.dataset.txtStyle === "bold") {
          var first = elementForSpan(formattingTargets()[0]);
          applyFormatting({ fontWeight: first && (Number(first.fontWeight) >= 700 || first.fontWeight === "bold") ? "400" : "700" });
        } else if (target.dataset.txtStyle === "italic") {
          var selected = elementForSpan(formattingTargets()[0]);
          applyFormatting({ fontStyle: selected && selected.fontStyle === "italic" ? "normal" : "italic" });
        } else if (target.dataset.txtStyle === "underline" || target.dataset.txtStyle === "strike") {
          var decorated = elementForSpan(formattingTargets()[0]);
          var token = target.dataset.txtStyle === "underline" ? "underline" : "line-through";
          var decorations = String(decorated && decorated.textDecoration || "").split(/\s+/).filter(Boolean);
          if (decorations.indexOf(token) === -1) decorations.push(token);
          else decorations = decorations.filter(function (value) { return value !== token; });
          applyFormatting({ textDecoration: decorations.join(" ") });
        } else if (target.dataset.txtAlign) {
          applyAlignment(target.dataset.txtAlign);
        } else if (target.id === "txt-size-dec" || target.id === "txt-size-inc") {
          // The buttons must actually step the value — applying the current
          // input value verbatim made them no-ops.
          var sizeStep = target.id === "txt-size-inc" ? 1 : -1;
          var newSize = Math.max(4, (Number(size && size.value) || 12) + sizeStep);
          if (size) size.value = String(newSize);
          applyFormatting({ fontSize: newSize });
        } else if (target.id === "txt-ls-dec" || target.id === "txt-ls-inc") {
          var lsStep = target.id === "txt-ls-inc" ? 0.1 : -0.1;
          var newSpacing = Math.round(((Number(spacing && spacing.value) || 0) + lsStep) * 10) / 10;
          if (spacing) spacing.value = String(newSpacing);
          applyFormatting({ charSpacing: newSpacing });
        } else if (target.id === "txt-lh-dec" || target.id === "txt-lh-inc") {
          var lhStep = target.id === "txt-lh-inc" ? 0.05 : -0.05;
          var newLineHeight = Math.max(0.8, Math.round(((Number(lineHeight && lineHeight.value) || 1.25) + lhStep) * 100) / 100);
          if (lineHeight) lineHeight.value = String(newLineHeight);
          applyFormatting({ lineHeight: newLineHeight });
        } else if (target.id === "txt-delete-box" && state.activeBox) {
          jsonSpansInBox(state.activeBox).forEach(function (span) {
            var element = elementForSpan(span);
            if (element) element.__jsonOmitted = true;
          });
          state.activeBox.remove();
          state.activeBox = null;
          state.selectedSpans = [];
          state.selectedRanges = [];
          var panel = document.getElementById("txt-props");
          if (panel) panel.classList.remove("active");
          markDirty();
        }
      }, 0);
    });
  }

  function splitRunCanJoin(previousText, nextText) {
    var left = String(previousText || "");
    var right = String(nextText || "");
    if (!left || !right || /\s$/.test(left) || /^\s/.test(right)) return false;
    var previousChar = left.charAt(left.length - 1);
    var nextChar = right.charAt(0);
    if (/[A-Za-z0-9]$/.test(previousChar) && /^[a-z0-9]/.test(nextChar)) return true;
    if (/[A-Za-z0-9]$/.test(previousChar) && /^[,.;:!?\]\)]/.test(nextChar)) return true;
    return false;
  }

  // Even out a justified line WITHOUT splitting runs or moving them. A per-word-
  // positioned engine (Google Docs) draws a justified line as chunks whose gaps
  // ARE the (expanded) word spaces; import renders each chunk at its font-natural
  // width, so a chunk ends short and the whole expanded space piles up as one gap
  // before the next chunk ("fermentum    magna"). Fill that shortfall back INTO
  // the run via letter-spacing so each run reaches just short of the next one —
  // leaving exactly one space where there is no space glyph between them, or
  // filling flush where a space glyph already carries the gap. No run splitting
  // (that dropped/overlapped words on other justified PDFs) and no model mutation:
  // letter-spacing flows to the saved run through the charSpacing pin, so edit and
  // save match. Skipped entirely for non-justified lines (positions stay trusted).
  function evenJustifyLineDisplay(lineDiv) {
    var spans = Array.prototype.slice.call(lineDiv.querySelectorAll("span")).filter(function (s) {
      return String(s.textContent || "").length;
    });
    if (spans.length < 2) return;
    spans.sort(function (a, b) { return (parseFloat(a.style.left) || 0) - (parseFloat(b.style.left) || 0); });
    var probe = evenJustifyLineDisplay.canvas || (evenJustifyLineDisplay.canvas = document.createElement("canvas"));
    var ctx = probe.getContext("2d");
    for (var i = 0; i < spans.length - 1; i++) {
      var cur = spans[i], nxt = spans[i + 1];
      var curText = String(cur.textContent || "");
      if (!curText.length) continue;
      var curLeft = parseFloat(cur.style.left) || 0;
      var slot = (parseFloat(nxt.style.left) || 0) - curLeft;
      if (!(slot > 0)) continue;
      var st = cur.style;
      ctx.font = [st.fontStyle || "normal", st.fontWeight || "400", st.fontSize || "12px", st.fontFamily || "Arial"].join(" ");
      var natural = ctx.measureText(curText).width + Math.max(0, curText.length - 1) * (parseFloat(st.letterSpacing) || 0);
      // Reserve one space only when no space glyph already sits at this boundary.
      var needSpace = !/\s$/.test(curText) && !/^\s/.test(String(nxt.textContent || ""));
      var oneSpace = needSpace ? ctx.measureText(" ").width : 0;
      var target = slot - oneSpace;
      // Only fill a genuine shortfall, and never more than ~2× (a real column/tab
      // gap must stay a gap, not smear one run across it).
      if (target <= natural + 0.5 || target > natural * 2) continue;
      var gaps = Math.max(1, curText.length - 1);
      var base = parseFloat(st.letterSpacing) || 0;
      cur.style.letterSpacing = (base + (target - natural) / gaps).toFixed(4) + "px";
    }
  }

  function positionRuns(lineDiv, line) {
    var spans = Array.prototype.slice.call(lineDiv.querySelectorAll("span"));
    var layoutLeft = Number(lineDiv && lineDiv.dataset && lineDiv.dataset.lineLeft);
    if (!Number.isFinite(layoutLeft)) layoutLeft = Number(line && line.left) || 0;
    spans.forEach(function (span) {
      var source = state.model.page.elements[Number(span.dataset.sourceIndex)];
      if (source && !span.dataset.generated) {
        span.style.left = (Number(source.x) - layoutLeft) + "px";
      }
    });
    spans.sort(function (a, b) {
      return (parseFloat(a.style.left) || 0) - (parseFloat(b.style.left) || 0);
    });
    for (var i = 1; i < spans.length; i++) {
      var previous = spans[i - 1];
      var current = spans[i];
      if (!splitRunCanJoin(previous.textContent, current.textContent)) continue;
      // Only collapse a gap left by ONE word the renderer split into several
      // same-font show-text ops (kerning). A font/size/style change marks a
      // genuine element boundary (roman "cos"|italic "x", body "as"|monospace
      // "repeat") whose small gap is a real word space — never fuse those, even
      // when the gap is sub-space-width, or "cos x"->"cosx", "as repeat"->
      // "asrepeat", "ln x"->"lnx" lose the space.
      if (previous.style.fontFamily !== current.style.fontFamily ||
          previous.style.fontSize !== current.style.fontSize ||
          previous.style.fontStyle !== current.style.fontStyle ||
          previous.style.fontWeight !== current.style.fontWeight) {
        continue;
      }
      var previousLeft = parseFloat(previous.style.left) || 0;
      var currentLeft = parseFloat(current.style.left) || 0;
      var previousRight = previousLeft + spanFullAdvanceWidth(previous);
      var gap = currentLeft - previousRight;
      var fontSize = parseFloat(current.style.fontSize) || 12;
      // Only close near-flush gaps from a word the renderer split into multiple
      // show-text ops (kerning/sub-pixel positioning). A real inter-word space is
      // ~0.25em — collapsing gaps up to fontSize*1.25 fused those ("of x"->"ofx",
      // most visible at font/style boundaries). Cap below a space width so word
      // spaces survive; spans stay at their true x and match the canvas.
      if (gap > 0.5 && gap <= Math.max(1.5, fontSize * 0.2)) {
        current.style.left = previousRight + "px";
        var currentSource = state.model.page.elements[Number(current.dataset.sourceIndex)];
        if (currentSource && !current.dataset.generated) {
          currentSource.x = line.left + previousRight;
          delete currentSource.sourceTextArray;
          delete currentSource.sourceTextArrayText;
        }
      }
    }
    alignRunsToBaseline(spans);
  }

  // Font ascent (top-of-line-box to baseline, px) of a span, measured with the
  // exact font it renders with. With line-height:1 this is the offset from the
  // span's top edge down to the text baseline.
  function spanFontAscent(span) {
    var canvas = spanFontAscent.canvas || (spanFontAscent.canvas = document.createElement("canvas"));
    var ctx = canvas.getContext("2d");
    var st = (span && span.style) || {};
    var fs = parseFloat(st.fontSize) || 12;
    ctx.font = [st.fontStyle || "normal", st.fontWeight || "400", fs + "px", st.fontFamily || "serif"].join(" ");
    var m = ctx.measureText("Hg");
    var a = Number(m.fontBoundingBoxAscent);
    return (Number.isFinite(a) && a > 0) ? a : fs * 0.8;
  }

  // Spans in a line are position:absolute with top:0, which TOP-aligns them.
  // Re-anchor each span vertically from two sources:
  //   1. Font-size: a run mixing sizes (e.g. a small-caps name: tall "R" + short
  //      "YABOKON") would otherwise put the shorter glyphs' baseline too high.
  //      Drop each span by (tallest ascent - its ascent) so the run shares one
  //      baseline like real type.
  //   2. Source baseline (element.y): stacked copies that build an emboss/shadow
  //      effect sit on slightly different baselines (e.g. a black "R" at y=709.9
  //      and a grey highlight at y=709.6). Forcing both onto one baseline turns
  //      the diagonal offset into flat horizontal doubling. Offsetting each span
  //      down by (topmost source baseline - its baseline) preserves that
  //      sub-pixel vertical stagger, so the emboss survives.
  // Same-size, same-baseline lines are untouched (both terms 0).
  function alignRunsToBaseline(spans) {
    if (!spans || spans.length < 2) return;
    var ascents = spans.map(spanFontAscent);
    var maxA = Math.max.apply(null, ascents);
    var els = (state.model && state.model.page && state.model.page.elements) || [];
    var ys = spans.map(function (s) {
      var e = els[Number(s.dataset.sourceIndex)];
      return (e && Number.isFinite(Number(e.y))) ? Number(e.y) : null;
    });
    var maxY = null;
    ys.forEach(function (y) { if (y != null && (maxY == null || y > maxY)) maxY = y; });
    spans.forEach(function (span, i) {
      var top = maxA - ascents[i];
      // Preserve only small (sub-em) source-baseline staggers — the realm of
      // emboss/shadow copies. Larger gaps are separate baselines, not stacks.
      if (maxY != null && ys[i] != null) {
        var dy = maxY - ys[i];
        if (dy > 0 && dy <= Math.max(2, maxA * 0.5)) top += dy;
      }
      span.style.top = (top > 0.25) ? (top.toFixed(2) + "px") : "";
    });
  }

  // Per-line overflow: when the caret's line exceeds box.width, split it at the
  // last whitespace and push the overflow into a BRAND NEW line inserted right
  // after it. The next ORIGINAL PDF line is never touched — preserving per-line
  // layout, while still letting the user type past the visual right edge.
  // Height counterpart of the single-line width growth in wrapLineIfOverflow:
  // when an edit adds lines (Enter split, overflow wrap), the new line used to
  // poke out below the fixed outline — the box looked like the text "shifted
  // to the bottom" without the box expanding. Grow-only; merges/deletes keep
  // the taller outline (harmless, and shrinking mid-edit makes the outline
  // jump around the caret).
  function growBoxHeightToContent(boxDiv, box) {
    if (!boxDiv || !box) return;
    var maxBottom = 0;
    Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line")).forEach(function (ld) {
      var bottom = (parseFloat(ld.style.top) || 0) +
        (parseFloat(ld.style.height) || ld.offsetHeight || 0);
      if (bottom > maxBottom) maxBottom = bottom;
    });
    if (maxBottom > (Number(box.height) || 0) + 0.5) {
      box.height = maxBottom;
      boxDiv.style.height = maxBottom + "px";
    }
  }

  function wrapCurrentLineIfOverflow(boxDiv, box) {
    if (!boxDiv || !box) return;
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return;
    var anchor = sel.anchorNode;
    var element = anchor && (anchor.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor);
    var line = element && element.closest && element.closest(".json-edit-line");
    if (!line) return;
    wrapLineIfOverflow(boxDiv, box, line);
  }

  function wrapLineIfOverflow(boxDiv, box, line) {
    if (!boxDiv || !box || !line) return;
    var boxWidth = Number(box.width) || 0;
    if (!(boxWidth > 0)) return;
    // The line div is indented by line.style.left inside the box, so its usable
    // content width (in line-local span coordinates) is box.width minus that
    // indent. Comparing line-local content width against the full box.width let
    // an indented line overflow the box's right edge by the indent amount.
    var lineIndent = parseFloat(line.style.left) || 0;
    var lineCapacity = Math.max(0, boxWidth - lineIndent);

    var spans = Array.prototype.slice.call(line.querySelectorAll("span"));
    if (!spans.length) return;
    // Spans are absolutely positioned (CSS) — scrollWidth ignores them.
    // Compute the actual content width by walking spans: left + measured text.
    function measureLineWidth() {
      // Sum of rendered widths is what the line WOULD occupy with zero
      // inter-span padding. Catches mid-line growth where the typed span
      // expands but later absolutely-positioned spans don't shift, leaving
      // max-right unchanged at the previous boxWidth.
      var total = 0;
      var rightMost = 0;
      for (var i = 0; i < spans.length; i++) {
        var s = spans[i];
        var w = s.offsetWidth;
        if (!w) w = measuredSpanText(s, s.textContent || "");
        total += w;
        var l = s.offsetLeft;
        if (l + w > rightMost) rightMost = l + w;
      }
      return Math.max(total, rightMost);
    }
    if (measureLineWidth() <= lineCapacity + 4) return;

    // A single-line textbox has no real wrap boundary — its width IS the text
    // width (headers, labels, isolated lines). Grow the box with the text
    // instead of inventing a second line; only when the page edge stops us
    // does normal wrapping take over.
    if (boxDiv.querySelectorAll(".json-edit-line").length === 1) {
      var pageWidth = Number(state.model && state.model.page && state.model.page.width) || 0;
      var neededWidth = measureLineWidth() + lineIndent + 4;
      var maxBoxWidth = pageWidth > 0 ? Math.max(0, pageWidth - (Number(box.left) || 0) - 2) : Infinity;
      if (neededWidth <= maxBoxWidth) {
        if (neededWidth > boxWidth) {
          box.width = neededWidth;
          boxDiv.style.width = neededWidth + "px";
        }
        return;
      }
    }

    var offsets = selectionOffsets(boxDiv);

    // Find the LINE-WIDE last whitespace boundary so a word that straddles
    // multiple spans moves to the new line as a single piece. Walking only the
    // last span would split mid-word whenever the trailing span happened to
    // hold no whitespace.
    var splitSpanIdx = -1;
    var splitCharIdx = -1;
    // Skip trailing whitespace-only spans first — otherwise we'd target the
    // last space, hit the !moveHalf && !hasFollowing early-return, and bail
    // after splitting just one word. We want the whitespace that has actual
    // content following it line-wide.
    var startSearch = spans.length - 1;
    while (startSearch >= 0 && /^\s*$/.test(spans[startSearch].textContent || "")) startSearch--;
    if (startSearch < 0) return;
    for (var si = startSearch; si >= 0 && splitSpanIdx < 0; si--) {
      var txt = String(spans[si].textContent || "");
      // For the rightmost content-bearing span, ignore trailing whitespace
      // INSIDE its text too so the split lands at a real word boundary.
      var ciCap = txt.length;
      if (si === startSearch) {
        while (ciCap > 0 && /\s/.test(txt.charAt(ciCap - 1))) ciCap--;
      }
      for (var ci = ciCap - 1; ci >= 0; ci--) {
        if (/\s/.test(txt.charAt(ci))) {
          splitSpanIdx = si;
          splitCharIdx = ci;
          break;
        }
      }
    }

    // Prefer flowing the overflow into the line that already sits below us
    // (real paragraph continuation), so a typed word joins the next line
    // instead of opening an empty row beneath it. Only fall back to a fresh
    // synthetic when there's nothing below — e.g. wrap on the textbox's last
    // line, or the next sibling belongs to a different paragraph (Enter
    // break).
    var existing = line.nextElementSibling;
    var flowLineTop = parseFloat(line.style.top) || 0;
    var flowLineHeight = parseFloat(line.style.height) || 12;
    // Skip SAME-ROW fragments: a superscript footnote marker (or split style
    // run) occupies the same visual row as its host line in its own tiny line
    // div. Flowing paragraph text into it fused whole sentences into a 8px
    // marker line whose lineAdvance is ~0 — every subsequent synthetic line
    // then stacked at the SAME top, printing rows on top of each other.
    while (existing && existing.classList && existing.classList.contains("json-edit-line")
        && Math.abs((parseFloat(existing.style.top) || 0) - flowLineTop) < flowLineHeight * 0.5) {
      existing = existing.nextElementSibling;
    }
    var canFlowInto = existing
      && existing.classList && existing.classList.contains("json-edit-line")
      && !existing.dataset.enterCreated;
    if (canFlowInto) {
      // A vertical gap clearly larger than one line height is a designed
      // paragraph/section break — overflow must open a fresh line in front
      // of it, not flow into the next paragraph (mirrors the pull guard in
      // tryPullWordFromNextLine).
      var flowNextTop = parseFloat(existing.style.top) || 0;
      if (flowNextTop - flowLineTop > flowLineHeight * 1.7) canFlowInto = false;
      // Mirror of tryPullWordFromNextLine's size guard: a clearly different
      // line height means a different block — most commonly a heading sitting
      // above its body paragraph in the same textbox. Flowing the heading's
      // overflow INTO the body line mixes two font sizes on one row and then
      // re-wraps the whole paragraph at the heading's capacity. Overflow must
      // open its own same-style row instead (createFlowLine pushes the lines
      // below down to make room).
      var flowNextHeight = parseFloat(existing.style.height) || 12;
      if (Math.min(flowLineHeight, flowNextHeight) / Math.max(flowLineHeight, flowNextHeight, 1) < 0.85) {
        canFlowInto = false;
      }
    }
    var reuse = !!canFlowInto;
    var newLine;
    if (reuse) {
      newLine = existing;
    } else {
      newLine = createFlowLine(boxDiv, box, line);
      if (line.nextSibling !== newLine && line.parentNode) {
        line.parentNode.insertBefore(newLine, line.nextSibling);
      }
      newLine.dataset.synthetic = "1";
    }
    // Stamp the wrap with the current input cycle: tryPullWordFromNextLine
    // must not reverse this push within the SAME keystroke, but a later
    // deletion that makes room again should pull the word back up.
    newLine.__jsonWrappedCycle = boxDiv.__jsonInputCycle || 0;

    function prependToLine(target, fragmentSpans) {
      // The wrapped fragment and the line's existing first word need a word
      // boundary between them — a real space character, not just a visual
      // gap: compactLineLayout re-packs spans flush against each other, so a
      // geometric-only gap would vanish on the next deletion and the words
      // would fuse (in the DOM and in the exported PDF).
      var lastFrag = fragmentSpans[fragmentSpans.length - 1];
      var firstExisting = target.querySelector("span");
      if (lastFrag && firstExisting
          && !/\s$/.test(lastFrag.textContent || "")
          && !/^\s/.test(firstExisting.textContent || "")
          && lastFrag.dataset.midWord !== "1"
          && firstExisting.dataset.midWord !== "1") {
        lastFrag.textContent = (lastFrag.textContent || "") + " ";
      }
      // Shift existing spans on target right by total prepend width, then
      // insert the new spans at the start in DOM order (left-to-right).
      var totalW = fragmentSpans.reduce(function (acc, s) { return acc + (s.offsetWidth || 0); }, 0);
      Array.prototype.slice.call(target.querySelectorAll("span")).forEach(function (s) {
        s.style.left = ((parseFloat(s.style.left) || 0) + totalW) + "px";
      });
      var cursor = 0;
      var anchor = target.firstChild;
      fragmentSpans.forEach(function (s, fi) {
        if (fi) cursor += spanGapBefore(s);
        s.style.left = cursor + "px";
        target.insertBefore(s, anchor);
        cursor += s.offsetWidth || 0;
      });
    }

    if (splitSpanIdx >= 0) {
      var splitSpan = spans[splitSpanIdx];
      var splitText = String(splitSpan.textContent || "");
      // Keep the boundary whitespace at the end of the staying half so the
      // box's character stream is byte-identical across the wrap — the
      // offset-based caret restores (here and in the input handler) count
      // characters, and any dropped char would shift every caret after it.
      var keepHalf = splitText.slice(0, splitCharIdx + 1);
      var moveHalf = splitText.slice(splitCharIdx + 1);
      var hasFollowing = splitSpanIdx < spans.length - 1;
      if (!moveHalf && !hasFollowing) {
        // Trailing whitespace only — leave it alone so the keystroke registers.
        if (!reuse && newLine.parentNode) newLine.remove();
        restoreSelectionOffsets(boxDiv, offsets);
        return;
      }
      var toMove = [];
      if (moveHalf) {
        splitSpan.textContent = keepHalf;
        var head = splitSpan.cloneNode(false);
        head.style.left = "0px";
        head.textContent = moveHalf;
        head.dataset.generated = "1";
        delete head.dataset.gapBefore;
        toMove.push(head);
      }
      // If moveHalf was empty, splitSpan stays intact — preserving every
      // whitespace character on the original line so offset-based caret
      // restoration doesn't overshoot and slingshot the caret to the end of
      // the textbox.
      for (var ti = splitSpanIdx + 1; ti < spans.length; ti++) toMove.push(spans[ti]);
      if (reuse) {
        // Temporarily attach to measure offsetWidth, then prepend.
        toMove.forEach(function (s) {
          if (!s.isConnected) newLine.appendChild(s);
        });
        prependToLine(newLine, toMove);
      } else {
        var cursorLeft = 0;
        toMove.forEach(function (s, mi) {
          if (mi) cursorLeft += spanGapBefore(s);
          s.style.left = cursorLeft + "px";
          newLine.appendChild(s);
          cursorLeft += s.offsetWidth || 0;
        });
      }
    } else {
      var lastSpan = spans[spans.length - 1];
      var lastText = String(lastSpan.textContent || "");
      if (!lastText) {
        if (!reuse && newLine.parentNode) newLine.remove();
        return;
      }
      lastSpan.textContent = lastText.slice(0, -1);
      var charClone = lastSpan.cloneNode(false);
      charClone.style.left = "0px";
      charClone.textContent = lastText.slice(-1);
      charClone.dataset.generated = "1";
      // This split is INSIDE a token (the line held no whitespace to break on).
      // Mark both halves so no join site synthesizes a separator space between
      // them — otherwise a long unbreakable run wraps into "L o r e m".
      charClone.dataset.midWord = "1";
      lastSpan.dataset.midWord = "1";
      delete charClone.dataset.gapBefore;
      if (reuse) {
        newLine.appendChild(charClone);
        prependToLine(newLine, [charClone]);
      } else {
        newLine.appendChild(charClone);
      }
    }

    // Inherit the source line's alignment so a justified paragraph stays
    // justified across the overflow split.
    var srcSpan = line.querySelector("span[data-source-index]");
    var srcEl = srcSpan && typeof elementForSpan === "function" ? elementForSpan(srcSpan) : null;
    var srcAlign = (srcEl && srcEl.align) || "";
    if (srcAlign === "justify") {
      var boxRight = (Number(box.left) || 0) + (Number(box.width) || 0);
      // newLine is the paragraph's final line only when nothing of the SAME
      // paragraph follows it (paragraph-gap aware).
      var newLineIsFinal = justifyLineIsFinal(newLine);
      try {
        // `line` always has content after it (we just moved spans out of it),
        // so it's never the final paragraph line.
        setLineAlignment(line, "justify", boxRight, false);
        setLineAlignment(newLine, "justify", boxRight, newLineIsFinal);
      } catch (e) { /* alignment best-effort */ }
    }

    // If the source line is still over the limit, keep splitting from it.
    // The depth guard only exists to stop a hypothetical no-progress loop —
    // it must comfortably exceed the number of lines a paragraph can have,
    // or the cascade dies mid-paragraph and every line past the cap is left
    // permanently overflowing the textbox (seen at cap 8 on a 10-line
    // paragraph: the tail lines ran ~270px past the box edge).
    if (measureLineWidth() > lineCapacity + 4 && (boxDiv.__wrapDepth = (boxDiv.__wrapDepth || 0) + 1) < 300) {
      wrapLineIfOverflow(boxDiv, box, line);
      boxDiv.__wrapDepth -= 1;
    }
    // If pushing content into the next line tipped it over, cascade — that's
    // how the typed overflow flows through a paragraph instead of pooling
    // into one over-stuffed continuation line.
    if (newLine && newLine !== line && (boxDiv.__wrapDepth = (boxDiv.__wrapDepth || 0) + 1) < 300) {
      wrapLineIfOverflow(boxDiv, box, newLine);
      boxDiv.__wrapDepth -= 1;
    }
    restoreSelectionOffsets(boxDiv, offsets);
  }

  // Snapshot every span's rendered geometry so the input handler can shift
  // subsequent siblings to close gaps left by deletion (or push them right when
  // a span grows — letting wrapCurrentLineIfOverflow catch mid-line overflow).
  // Geometric per-line alignment detection. Per-span src.align is checked
  // first only for "justify" — original justified paragraphs lose their
  // visible-justify geometry mid-edit (surviving spans shift right when the
  // first one gets pulled to the previous line), and geometric detection
  // would mis-label them "right". For non-justify cases we still use the
  // geometric heuristic since src.align can stale (e.g. Enter-cloned spans).
  function detectLineAlignment(line, box) {
    if (!line || !box) return "left";
    var spans = line.querySelectorAll("span");
    if (!spans.length) return "left";
    if (!line.dataset.enterCreated && typeof elementForSpan === "function") {
      var storedAlign = "";
      var storedCount = 0;
      var sawExplicitLeft = false;
      for (var srcI = 0; srcI < spans.length; srcI++) {
        var srcEl = elementForSpan(spans[srcI]);
        var text = String(spans[srcI].textContent || "");
        if (!text || /^\s+$/.test(text)) continue;
        if (srcEl && srcEl.align === "justify") return "justify";
        if (srcEl && (srcEl.align === "right" || srcEl.align === "center")) {
          if (!storedAlign) storedAlign = srcEl.align;
          if (storedAlign === srcEl.align) storedCount += 1;
        }
        if (srcEl && srcEl.align === "left") sawExplicitLeft = true;
      }
      if (storedAlign && storedCount > 0) return storedAlign;
      // Explicit left wins over geometry. A full line of a left-aligned
      // paragraph touches both box edges and the geometric check below would
      // call it "justify" — compactLineLayout would then stretch it back to
      // exactly box width after every keystroke, keeping the line at
      // permanent overflow so each further word wraps onto its own line.
      if (sawExplicitLeft) return "left";
    }
    var leftMost = Infinity;
    var rightMost = -Infinity;
    var nonEmpty = 0;
    var wordSpans = 0;
    var lineOffset = parseFloat(line.style.left) || 0;
    for (var i = 0; i < spans.length; i++) {
      var s = spans[i];
      var t = s.textContent || "";
      if (!t) continue;
      nonEmpty += 1;
      if (!/^\s+$/.test(t)) wordSpans += 1;
      var l = lineOffset + s.offsetLeft;
      var r = l + s.offsetWidth;
      if (l < leftMost) leftMost = l;
      if (r > rightMost) rightMost = r;
    }
    if (!nonEmpty || leftMost === Infinity) return "left";
    var boxWidth = Number(box.width) || 0;
    if (!(boxWidth > 0)) return "left";
    var leftGap = Math.max(0, leftMost);
    var rightGap = Math.max(0, boxWidth - rightMost);
    var fontSize = parseFloat(line.style.height) || 12;
    var tol = Math.max(2, fontSize * 0.5);
    var touchesLeft = leftGap <= tol;
    var touchesRight = rightGap <= tol;
    if (touchesLeft && touchesRight && wordSpans > 1) {
      // Both edges met by separate word spans → justified.
      return "justify";
    }
    if (touchesLeft && !touchesRight) return "left";
    if (touchesRight && !touchesLeft) return "right";
    if (!touchesLeft && !touchesRight && Math.abs(leftGap - rightGap) <= tol * 2) {
      return "center";
    }
    return "left";
  }

  // Per-line repack. Walks spans in DOM order, drops empties, then lays each
  // out flush against the previous one. Detects the line's pre-compact
  // alignment geometrically and re-applies it so center/right/justify lines
  // don't quietly collapse back to left after a deletion.
  // Pull the first word from the next line up to this line when the deletion
  // opened enough room for it — word-by-word reflow, never partial words.
  // Returns true if a word moved (caller loops while that's the case).
  function tryPullWordFromNextLine(line, box) {
    if (!line || !line.isConnected || !box) return false;
    var next = line.nextElementSibling;
    if (!next || !next.classList || !next.classList.contains("json-edit-line")) return false;
    // Don't merge into Enter-created lines — those are explicit user paragraph
    // breaks and the user wouldn't expect the next paragraph's first word to
    // jump up into the previous one.
    if (next.dataset.enterCreated) return false;
    // Synthetic overflow lines are wrap *targets*. Pulling from one in the
    // SAME input cycle that pushed into it would immediately reverse the wrap
    // and leave the original line perpetually overflowing. On a LATER cycle
    // (e.g. the user deleted the character that caused the wrap) pulling the
    // word back up is exactly what should happen — wrap must be reversible.
    if (next.dataset.synthetic === "1") {
      var hostBox = line.closest && line.closest(".json-edit-textbox");
      var currentCycle = (hostBox && hostBox.__jsonInputCycle) || 0;
      if (!currentCycle || next.__jsonWrappedCycle === currentCycle) return false;
    }
    // A vertical gap clearly larger than one line height is a paragraph /
    // section break the PDF designed in (blank-line spacing between blocks).
    // Reflow must never pull the next paragraph's first word across it.
    var pullLineTop = parseFloat(line.style.top) || 0;
    var pullNextTop = parseFloat(next.style.top) || 0;
    var pullLineHeight = parseFloat(line.style.height) || 12;
    var pullNextHeight = parseFloat(next.style.height) || 12;
    // A different line height means a different block — most commonly a heading
    // sitting above a body paragraph. Pulling the paragraph's first word up into
    // the heading line fuses two distinct blocks, so never cross a size change.
    // (Lines within one paragraph share a height, giving a ratio of ~1.)
    if (Math.min(pullLineHeight, pullNextHeight) / Math.max(pullLineHeight, pullNextHeight, 1) < 0.85) return false;
    // Use the smaller line height as the paragraph-gap reference so a tall
    // heading's height can't inflate the threshold and swallow the gap below it.
    if (pullNextTop - pullLineTop > Math.min(pullLineHeight, pullNextHeight) * 1.7) return false;
    var boxWidth = Number(box.width) || 0;
    if (!(boxWidth > 0)) return false;
    // Spans are positioned in line-local coordinates, but the line div itself
    // sits at line.style.left inside the box (paragraph indent). The usable
    // width for content is therefore box.width MINUS that indent — otherwise a
    // pulled word fills up to box.width locally and renders indent-px past the
    // box's right edge (matching reflowTextbox's lineCapacity).
    var lineLeft = parseFloat(line.style.left) || 0;
    var lineCapacity = boxWidth - lineLeft;
    if (!(lineCapacity > 0)) return false;

    var spans = Array.prototype.slice.call(line.querySelectorAll("span")).filter(function (s) {
      return s.textContent;
    });
    if (!spans.length) return false;
    var lastSpan = spans[spans.length - 1];
    var lineRight = (parseFloat(lastSpan.style.left) || 0) + lastSpan.offsetWidth;
    var available = lineCapacity - lineRight;
    if (available <= 0) return false;

    var nextSpans = Array.prototype.slice.call(next.querySelectorAll("span")).filter(function (s) {
      return s.textContent;
    });
    if (!nextSpans.length) return false;

    // Some PDFs (decorative/brochure layouts) put each glyph in its own span.
    // Pulling one at a time would scatter individual letters with spaces
    // between them. Gather the leading run of non-whitespace spans as ONE
    // word, optionally including a leading whitespace separator span.
    var unit = [];
    var unitWidth = 0;
    for (var ni = 0; ni < nextSpans.length; ni++) {
      var s = nextSpans[ni];
      var txt = String(s.textContent || "");
      if (/^\s+$/.test(txt)) {
        // Whitespace-only span. Include only if it's the FIRST item (leading
        // separator); otherwise we've reached the boundary after the word.
        if (unit.length === 0) {
          unit.push(s);
          unitWidth += s.offsetWidth || 0;
          continue;
        } else {
          break;
        }
      }
      // Non-whitespace span — part of the word.
      unit.push(s);
      unitWidth += s.offsetWidth || 0;
      // If this span itself contains whitespace mid-text (e.g. "foo bar"), it
      // already covers a word and a boundary — stop here.
      if (/\s/.test(txt)) break;
    }
    if (!unit.length) return false;

    var fontSize = parseFloat(unit[0].style.fontSize) || parseFloat(lastSpan.style.fontSize) || 12;
    var firstUnitText = String(unit[0].textContent || "");
    // Don't bridge a mid-token wrap with a synthesized space — that turns an
    // unbreakable run back into "L o r e m" (see wrapLineIfOverflow midWord).
    var midWordJoin = lastSpan.dataset.midWord === "1" || unit[0].dataset.midWord === "1";
    var needSeparator = !midWordJoin
      && !/\s$/.test(lastSpan.textContent || "") && !/^\s/.test(firstUnitText);
    var separatorWidth = needSeparator ? fontSize * 0.3 : 0;
    if (unitWidth + separatorWidth > available + 0.5) return false;

    if (needSeparator) {
      lastSpan.textContent = (lastSpan.textContent || "") + " ";
    }
    var refreshedLineRight = (parseFloat(lastSpan.style.left) || 0) + lastSpan.offsetWidth;
    var cursor = refreshedLineRight;
    unit.forEach(function (s, ui) {
      if (ui) cursor += spanGapBefore(s);
      s.style.left = cursor + "px";
      line.appendChild(s);
      cursor += s.offsetWidth || 0;
    });

    // If pulling that span emptied the next line, collapse it.
    var stillHas = Array.prototype.slice.call(next.querySelectorAll("span")).some(function (s) {
      return s.textContent;
    });
    if (!stillHas) {
      removeEmptyLineAndCollapse(next);
    } else {
      // Re-pack the donor line so the surviving spans flow back to its left
      // edge (or re-justify) instead of leaving a hole where the pulled word
      // used to sit. Re-packing also cascades the pull through to the line
      // below it, which is what you'd want when one delete pulls a chain.
      compactLineLayout(next, box);
    }
    return true;
  }

  // When a line has nothing left in it (user deleted everything) we want it
  // gone — not left as an empty gap. Removes the line div and pulls every
  // sibling positioned below it up by one advance step.
  function removeEmptyLineAndCollapse(line) {
    var parent = line && line.parentNode;
    if (!parent) return;
    var advance = Number(line.dataset.lineAdvance) || parseFloat(line.style.height) || 14;
    var lineTop = parseFloat(line.style.top) || 0;
    Array.prototype.slice.call(parent.querySelectorAll(".json-edit-line")).forEach(function (sib) {
      if (sib === line) return;
      var sTop = parseFloat(sib.style.top) || 0;
      if (sTop > lineTop + 0.5) {
        sib.style.top = (sTop - advance) + "px";
        if (sib.dataset.lineY) {
          sib.dataset.lineY = String(Number(sib.dataset.lineY) + advance);
        }
      }
    });
    line.remove();
  }

  function compactLineLayout(line, box) {
    if (!line || !line.isConnected) return;
    var preAlign = !line.dataset.enterCreated ? detectLineAlignment(line, box) : "left";
    Array.prototype.slice.call(line.querySelectorAll("span")).forEach(function (s) {
      if (!s.textContent) s.remove();
    });
    var spans = Array.prototype.slice.call(line.querySelectorAll("span"));
    if (!spans.length) {
      // Whole line went away — pull the lines below up to fill the gap so the
      // textbox doesn't hold an empty row in the middle of its content.
      removeEmptyLineAndCollapse(line);
      return;
    }
    // Alignment is explicit editor state. Do not demote justify based on
    // content width after deletion; only the alignment toolbar may change it.
    // Always anchor at 0. Line-level indent lives on line.style.left; using
    // the first span's current style.left as anchor would inherit whatever
    // position that span happened to be at (e.g. the second span after a
    // word-steal pulled the first one away), pushing the rest of the line
    // out to the right of the textbox.
    var cursor = 0;
    spans.forEach(function (s, index) {
      if (index) cursor += spanGapBefore(s);
      s.style.left = cursor + "px";
      // Prefer PDF-sourced advance (spanFullAdvanceWidth) for unedited spans so
      // compactLineLayout is immune to embedded-font loading timing: if the font
      // hasn't loaded yet, offsetWidth reflects the fallback font and the repack
      // squeezes or spreads runs. For edited/generated spans, falls back to
      // canvas measurement.
      cursor += spanFullAdvanceWidth(s);
    });
    delete line.__jsonNaturalLayout;
    if (!box) return;
    // After packing, try to pull words up from the next line while there's
    // room. Word-by-word reflow that matches "fill any opened space with the
    // next line's first word." Bounded by an iteration cap so a bad measure
    // can't infinite-loop.
    if (!line.dataset.enterCreated) {
      var guard = 0;
      while (guard++ < 32 && tryPullWordFromNextLine(line, box)) { /* keep pulling */ }
    }
    if (preAlign === "justify" || preAlign === "center" || preAlign === "right") {
      var boxRight = (Number(box.left) || 0) + (Number(box.width) || 0);
      var isFinal = preAlign === "justify" ? justifyLineIsFinal(line) : true;
      try {
        setLineAlignment(line, preAlign, boxRight, isFinal);
      } catch (e) { /* alignment best-effort */ }
    }
  }

  // Cheap caret save that preserves the actual DOM node + offset. Survives
  // span re-packing (the most common case). Only fails when setLineAlignment
  // ran on the caret's line and replaced its span via splitLineRunsAtSpaces —
  // we then fall back to the char-offset restore.
  function saveCaretNode(boxDiv) {
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    var r = sel.getRangeAt(0);
    if (!boxDiv.contains(r.startContainer)) return null;
    return {
      node: r.startContainer,
      offset: r.startOffset,
      isText: r.startContainer.nodeType === Node.TEXT_NODE
    };
  }

  function restoreCaretNode(boxDiv, saved) {
    if (!saved || !saved.node || !saved.node.isConnected || !boxDiv.contains(saved.node)) return false;
    var max = saved.isText
      ? (saved.node.nodeValue ? saved.node.nodeValue.length : 0)
      : saved.node.childNodes.length;
    // The node was truncated since the save (wrap moved its tail to another
    // line). Clamping would park the caret at the end of the shortened line
    // while the typed text lives on the next one — every subsequent keystroke
    // would then land before the wrapped word and re-wrap, scrambling the
    // text. Report stale so the caller falls back to char-offset restore,
    // which follows the moved text.
    if (saved.isText && saved.offset > max) return false;
    try {
      var range = document.createRange();
      range.setStart(saved.node, Math.min(saved.offset, max));
      range.collapse(true);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch (_) { return false; }
  }

  function linesTouchedBySelection(boxDiv) {
    var lines = [];
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return lines;
    var range = sel.getRangeAt(0);
    function addNode(node) {
      var el = node && (node.nodeType === Node.TEXT_NODE ? node.parentElement : node);
      var line = el && el.closest && el.closest(".json-edit-line");
      if (line && lines.indexOf(line) === -1 && boxDiv.contains(line)) lines.push(line);
    }
    addNode(range.startContainer);
    addNode(range.endContainer);
    return lines;
  }

  // Enter inside an editable textbox: split the current line at the caret and
  // push everything after the caret into a brand new flow line.
  function splitLineAtCaret(boxDiv, box) {
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return false;
    var range = sel.getRangeAt(0);
    var anchor = range.startContainer;
    var offset = range.startOffset;
    var el = anchor && (anchor.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor);
    var span = el && el.closest && el.closest("span");
    var line = span && span.closest(".json-edit-line");
    if (!line || !span) return false;
    var spans = Array.prototype.slice.call(line.querySelectorAll("span"));
    var idx = spans.indexOf(span);
    if (idx < 0) return false;

    var text = String(span.textContent || "");
    var leftText = text.slice(0, offset);
    var rightText = text.slice(offset);

    var newLine = createFlowLine(boxDiv, box, line);
    if (line.nextSibling !== newLine && line.parentNode) {
      line.parentNode.insertBefore(newLine, line.nextSibling);
    }
    newLine.dataset.synthetic = "1";
    newLine.dataset.enterCreated = "1";

    var splitLeft = parseFloat(span.style.left) || 0;
    var splitWidth = span.offsetWidth;
    var clone = null;
    if (rightText) {
      span.textContent = leftText;
      clone = span.cloneNode(false);
      clone.style.left = "0px";
      clone.textContent = rightText;
      clone.dataset.generated = "1";
      delete clone.dataset.gapBefore;
      newLine.appendChild(clone);
    }

    // Move following spans onto the new line, rebasing their lefts so the new
    // line starts at x=0 (or right after the clone if the split was mid-span).
    var baseOffset = clone ? clone.offsetWidth : 0;
    for (var i = idx + 1; i < spans.length; i++) {
      var s = spans[i];
      var oldLeft = parseFloat(s.style.left) || 0;
      var rebased = oldLeft - (splitLeft + splitWidth) + baseOffset;
      if (rebased < 0) rebased = 0;
      s.style.left = rebased + "px";
      newLine.appendChild(s);
    }

    delete line.__jsonNaturalLayout;
    delete newLine.__jsonNaturalLayout;

    var firstSpan = newLine.querySelector("span");
    if (!firstSpan) {
      // Caret was at end of last span — make sure new line has at least one
      // editable span so the caret has somewhere to land.
      firstSpan = span.cloneNode(false);
      firstSpan.style.left = "0px";
      firstSpan.textContent = "";
      firstSpan.dataset.generated = "1";
      delete firstSpan.dataset.gapBefore;
      newLine.appendChild(firstSpan);
    }
    var tn = firstSpan.firstChild;
    if (!tn) { tn = document.createTextNode(""); firstSpan.appendChild(tn); }
    var r = document.createRange();
    r.setStart(tn, 0);
    r.setEnd(tn, 0);
    sel.removeAllRanges();
    sel.addRange(r);

    boxDiv.dataset.changed = "1";
    return true;
  }

  function createFlowLine(boxDiv, box, afterLine) {
    // A user-set box line-height ratio wins: a single-line box has no stored
    // lineAdvance, so the first Enter would otherwise fall back to the default
    // 1.18 pitch and drop the chosen spacing.
    var boxRatio = Number(boxDiv && boxDiv.dataset && boxDiv.dataset.lineHeightRatio);
    var afterFs = lineFontSizePxOf(afterLine);
    var advance = (boxRatio > 0 && afterFs > 0)
      ? boxRatio * afterFs
      : (Number(afterLine.dataset.lineAdvance) || Number(afterLine.style.height.replace("px", "")) * 1.18 || 14);
    // lineAdvance can be ~0 when the previous sibling shared this line's row
    // (same-row superscript fragment) — a zero/near-zero advance would stack
    // the new line ON TOP of this one.
    var advFloor = (parseFloat(afterLine.style.height) || 12) * 1.05;
    if (!(advance >= advFloor)) advance = Math.max(advFloor, 8);
    var newTop = parseFloat(afterLine.style.top) + advance;
    // Push every sibling positioned at or below the new slot down by one
    // advance so the synthetic line has a row of its own. Subsequent wraps on
    // the same line reuse the now-existing synthetic, so this push happens at
    // most once per real overflow — not per keystroke.
    // Push relative to the ANCHOR line's top, not the computed newTop: when
    // the stored lineAdvance is larger than the column's real pitch (Word
    // output: advance 16.7 vs actual 15.8), a newTop-based test skipped the
    // immediate next line — the Enter line then landed ON it (overprinted
    // text after save). Anything more than half a row below the anchor is a
    // following line; same-row fragments (superscripts) stay put.
    var afterTop = parseFloat(afterLine.style.top) || 0;
    var rowTol = Math.min(advance, parseFloat(afterLine.style.height) || 12) * 0.5;
    Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line")).forEach(function (sib) {
      if (sib === afterLine) return;
      var sTop = parseFloat(sib.style.top) || 0;
      if (sTop > afterTop + rowTol) {
        sib.style.top = (sTop + advance) + "px";
        if (sib.dataset.lineY) {
          sib.dataset.lineY = String(Number(sib.dataset.lineY) - advance);
        }
      }
    });
    var line = document.createElement("div");
    line.className = "json-edit-line";
    line.dataset.lineY = String(Number(afterLine.dataset.lineY) - advance);
    // Inherit the source line's left indent so a new/continuation line keeps the
    // paragraph's (or nested list item's) left margin instead of snapping to the
    // box's far-left edge. The box can span most of the page width, so resetting
    // to 0 jumped the caret well left of where the user was typing and dropped
    // the indent — see the "margin ignored on new line" report.
    var inheritLeftPx = parseFloat(afterLine.style.left);
    if (!Number.isFinite(inheritLeftPx)) inheritLeftPx = 0;
    var inheritLineLeft = afterLine.dataset.lineLeft != null
      ? afterLine.dataset.lineLeft
      : String(box.left);
    line.dataset.lineLeft = inheritLineLeft;
    line.dataset.lineAdvance = String(advance);
    line.style.left = inheritLeftPx + "px";
    line.style.top = newTop + "px";
    line.style.height = afterLine.style.height;
    boxDiv.appendChild(line);
    boxDiv.style.height = Math.max(parseFloat(boxDiv.style.height) || 0, newTop + parseFloat(line.style.height)) + "px";
    return line;
  }

  function firstTextNodeInside(node) {
    if (!node) return null;
    if (node.nodeType === Node.TEXT_NODE) return node;
    var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    return walker.nextNode();
  }

  function lastTextNodeInside(node) {
    if (!node) return null;
    if (node.nodeType === Node.TEXT_NODE) return node;
    var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    var last = null;
    var n;
    while ((n = walker.nextNode())) last = n;
    return last;
  }

  // When contenteditable empties a span, the browser parks the caret on the
  // span element itself (with offset = childIndex). Our offset-based restore
  // walks text nodes only — an element anchor would silently fall through and
  // get clamped to the END of the box. Normalize element anchors to the
  // nearest text node so caret positions survive the round-trip.
  function normalizeAnchor(node, offset) {
    if (!node) return null;
    if (node.nodeType === Node.TEXT_NODE) return { node: node, offset: offset };
    if (offset >= node.childNodes.length) {
      var lastTxt = lastTextNodeInside(node);
      if (lastTxt) return { node: lastTxt, offset: lastTxt.nodeValue ? lastTxt.nodeValue.length : 0 };
      // Empty element — find the preceding text node by walking up.
      return { node: node, offset: 0 };
    }
    var child = node.childNodes[offset];
    var firstTxt = firstTextNodeInside(child);
    if (firstTxt) return { node: firstTxt, offset: 0 };
    return { node: node, offset: offset };
  }

  function selectionOffsets(root) {
    var selection = window.getSelection && window.getSelection();
    if (!selection || !selection.rangeCount || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) {
      return null;
    }
    // Use a Range from root-start to (anchor|focus) and take .toString().length
    // — Range projects element anchors (e.g. a span the browser parked the
    // caret on after deleting its text node) onto the character stream
    // reliably, where a manual text-node walk would silently fall through.
    function offsetOf(target, offset) {
      if (!target) return 0;
      var max = target.nodeType === Node.TEXT_NODE
        ? (target.nodeValue ? target.nodeValue.length : 0)
        : target.childNodes.length;
      try {
        var range = document.createRange();
        range.setStart(root, 0);
        range.setEnd(target, Math.min(offset, max));
        return range.toString().length;
      } catch (_) { return 0; }
    }
    return {
      anchor: offsetOf(selection.anchorNode, selection.anchorOffset),
      focus: offsetOf(selection.focusNode, selection.focusOffset)
    };
  }

  function restoreSelectionOffsets(root, offsets) {
    if (!offsets || !window.getSelection) return;
    var nodes = [];
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) nodes.push(node);
    function resolve(offset) {
      var remaining = offset;
      for (var i = 0; i < nodes.length; i++) {
        if (remaining <= nodes[i].nodeValue.length) return { node: nodes[i], offset: remaining };
        remaining -= nodes[i].nodeValue.length;
      }
      var last = nodes[nodes.length - 1];
      return last ? { node: last, offset: last.nodeValue.length } : null;
    }
    var anchor = resolve(offsets.anchor);
    var focus = resolve(offsets.focus);
    if (!anchor || !focus) return;
    var selection = window.getSelection();
    if (typeof selection.setBaseAndExtent === "function") {
      selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
    } else {
      var range = document.createRange();
      range.setStart(anchor.node, anchor.offset);
      range.setEnd(focus.node, focus.offset);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }

  function selectWordAroundNode(root, targetNode, targetOffset) {
    if (!root || !targetNode || !window.getSelection) return false;
    var lineRoot = targetNode.nodeType === Node.TEXT_NODE ? targetNode.parentElement : targetNode;
    lineRoot = lineRoot && lineRoot.closest ? lineRoot.closest(".json-edit-line") : null;
    if (!lineRoot || !root.contains(lineRoot)) lineRoot = root;
    var nodes = [];
    var walker = document.createTreeWalker(lineRoot, NodeFilter.SHOW_TEXT);
    var node;
    var text = "";
    while ((node = walker.nextNode())) {
      if (!node.nodeValue) continue;
      nodes.push({ node: node, start: text.length, end: text.length + node.nodeValue.length });
      text += node.nodeValue;
    }
    if (!nodes.length || !text) return false;
    var part = nodes.find(function (item) { return item.node === targetNode; });
    if (!part) return false;
    var index = part.start + Math.max(0, Math.min(Number(targetOffset) || 0, part.end - part.start));
    if (index >= text.length) index = text.length - 1;
    var isWordChar = function (ch) { return /[0-9A-Za-z_\u00C0-\u024F\u0400-\u04FF]/.test(ch || ""); };
    if (!isWordChar(text.charAt(index)) && index > 0 && isWordChar(text.charAt(index - 1))) index -= 1;
    if (!isWordChar(text.charAt(index))) return false;
    var start = index;
    var end = index + 1;
    while (start > 0 && isWordChar(text.charAt(start - 1))) start--;
    while (end < text.length && isWordChar(text.charAt(end))) end++;
    function resolve(pos) {
      if (pos >= text.length) {
        var last = nodes[nodes.length - 1];
        return { node: last.node, offset: last.end - last.start };
      }
      for (var i = 0; i < nodes.length; i++) {
        if (pos >= nodes[i].start && pos <= nodes[i].end) {
          return { node: nodes[i].node, offset: Math.max(0, Math.min(pos - nodes[i].start, nodes[i].end - nodes[i].start)) };
        }
      }
      return null;
    }
    var a = resolve(start);
    var b = resolve(end);
    if (!a || !b) return false;
    var selection = window.getSelection();
    var range = document.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  function selectJsonWordAtPoint(boxDiv, event) {
    if (!boxDiv || !event || !window.getSelection) return false;
    var selection = window.getSelection();
    if (selection && selection.rangeCount && boxDiv.contains(selection.anchorNode)) {
      var range = selection.getRangeAt(0);
      if (selectWordAroundNode(boxDiv, range.startContainer, range.startOffset)) return true;
    }
    var caret = null;
    if (document.caretPositionFromPoint) {
      var pos = document.caretPositionFromPoint(event.clientX, event.clientY);
      if (pos) caret = { node: pos.offsetNode, offset: pos.offset };
    } else if (document.caretRangeFromPoint) {
      var caretRange = document.caretRangeFromPoint(event.clientX, event.clientY);
      if (caretRange) caret = { node: caretRange.startContainer, offset: caretRange.startOffset };
    }
    return !!(caret && boxDiv.contains(caret.node) && selectWordAroundNode(boxDiv, caret.node, caret.offset));
  }

  // Width of a span's FULL text. When the span still holds its original
  // imported element text, trust the precise source-font advance captured at
  // import (sourceAdvanceWidth) over canvas re-measurement: the editor's
  // fallback font is wider than the embedded PDF font, which over-measures and
  // makes legitimate inter-run word spaces look like sub-pixel kerning to
  // collapse. Falls back to canvas measurement for edited/generated spans.
  function spanFullAdvanceWidth(span) {
    if (span && !span.dataset.generated && state.model && state.model.page) {
      var src = state.model.page.elements[Number(span.dataset.sourceIndex)];
      if (src && !src.__fontSwapped && !src.__formattingTouched &&
          String(span.textContent || "") === String(src.text || "")) {
        var w = Number(src.sourceAdvanceWidth);
        if (Number.isFinite(w) && w > 0) return w;
      }
    }
    return measuredSpanText(span, span.textContent);
  }

  // Pin a span's rendered glyph run to the PDF's exact advance width. The editor
  // renders with a fallback/re-encoded webfont that is typically ~1% wider than
  // the embedded font's /Widths, so over a long run the text spills past its slot
  // and collides with the next positioned run ("such as" overrunning "repeat").
  //
  // We absorb that gap into letter-spacing (tracking): the difference between the
  // rendered width and the PDF advance is distributed across the inter-glyph
  // gaps, so the run's total advance matches the source exactly WITHOUT distorting
  // glyph shapes. (The old approach used a scaleX transform, which squashed the
  // letters themselves, did not change the layout box — so width-based
  // measurements still saw the natural width — and lingered onto freshly typed
  // text after an edit because nothing reset it.) Only applied to unedited
  // imported spans that carry a reliable source advance.
  // Place an OCR span so its glyph BASELINE lands exactly on the scanned
  // baseline (span.dataset.ocrBaseline = scan baseline offset from the line
  // top, in px). The browser puts the baseline at (lineBox - (A+D))/2 + A from
  // the span top (line-height:1), where A/D are the FONT's ascent/descent —
  // and the traced scan-font's A is the max ink-top over all its glyphs, so a
  // single tall outlier glyph shifts every line. Measuring the real A/D and
  // compensating with span.style.top makes the baseline exact for ANY font
  // (traced, substitute, or still-loading fallback).
  var __ocrAscentCache = {};
  function ocrTrueSpanBaseline(span) {
    var target = parseFloat(span.dataset && span.dataset.ocrBaseline);
    if (!Number.isFinite(target)) return;
    var fs = parseFloat(span.style.fontSize) || 12;
    var key = span.style.fontFamily + "|" + (span.style.fontWeight || "400") + "|" + fs;
    var m = __ocrAscentCache[key];
    if (m === undefined) {
      m = null;
      try {
        var cv = ocrTrueSpanBaseline.__cv || (ocrTrueSpanBaseline.__cv = document.createElement("canvas"));
        var ctx = cv.getContext("2d");
        ctx.font = (span.style.fontWeight || "400") + " " + fs + "px " + span.style.fontFamily;
        var mt = ctx.measureText("Hg");
        var a = Number(mt.fontBoundingBoxAscent), d = Number(mt.fontBoundingBoxDescent);
        if (Number.isFinite(a) && Number.isFinite(d) && a > 0) m = { a: a, d: d };
      } catch (_) { m = null; }
      __ocrAscentCache[key] = m;
    }
    if (!m) return;
    var spanBaseline = (fs - (m.a + m.d)) / 2 + m.a;
    span.style.top = (Math.round((target - spanBaseline) * 100) / 100) + "px";
  }

  // Async font arrival (FontFace load / traced-font install) changes the
  // measured ascent — re-true every OCR span once all fonts settle.
  function scheduleOcrBaselineRetrue() {
    if (!document.fonts || !document.fonts.ready || state.__ocrRetrueQueued) return;
    state.__ocrRetrueQueued = true;
    document.fonts.ready.then(function () {
      state.__ocrRetrueQueued = false;
      __ocrAscentCache = {};
      if (!state.pageDiv) return;
      Array.prototype.forEach.call(
        state.pageDiv.querySelectorAll("span[data-ocr-baseline]"), ocrTrueSpanBaseline);
    }).catch(function () { state.__ocrRetrueQueued = false; });
  }

  function applySpanWidthCorrection(span, element) {
    if (!span || !element) return;
    // A clipped table cell (sourceClipRight) is visually cut off at its column,
    // so it can never collide with the next run — the whole reason for the
    // letter-spacing tightening below. Applying it here would compress the
    // glyphs (the source renders them at natural spacing, just clipped), so the
    // cell looks denser than the viewer until the user nudges letter-spacing.
    if (Number.isFinite(Number(element.sourceClipRight))) return;
    var target = Number(element.sourceAdvanceWidth);
    if (!Number.isFinite(target) || target <= 0) return;
    var text = String(span.textContent || "");
    if (text !== String(element.text || "")) return;
    // A single glyph has no inter-glyph gap to absorb the difference, and a lone
    // ~1% width mismatch can't meaningfully collide with the next run; leave it.
    if (text.length < 2) return;
    var natural = measuredSpanText(span, text);
    if (!Number.isFinite(natural) || natural <= 0.5) return;
    var ratio = target / natural;
    // Runs rendering WIDER than their source slot (ratio < 1) overflow and collide
    // with the next positioned run — tighten them via negative letter-spacing below.
    //
    // Runs rendering NARROWER than their slot (ratio > 1) fall SHORT. Usually that
    // slack is a real trailing GAP to the next run (md/docx merged runs report
    // sourceAdvanceWidth = endX - x, gaps included) and must NOT be filled — that is
    // the "huge letter-spacing despite charSpacing 0" the tighten-only rule was
    // written for. The ONE case worth filling is a justified run that carries
    // INTERNAL spaces: a Google-Docs-style paragraph draws each line as word chunks
    // positioned so the line reaches the right margin, with the justify expansion
    // living inside those chunks. Left un-widened the chunk renders short and dumps
    // all its slack into one big gap before the next chunk ("et    ipsum"), so both
    // edit mode AND the save show lumpy justify instead of the viewer's even
    // spacing. Fill it via letter-spacing (positive delta in the shared formula
    // below): unlike word-spacing, Tc also applies to Type0/CID fonts — which the
    // embedded justify fonts are exported as — so edit mode and the saved PDF stay
    // identical. Gate tightly: internal spaces present, and only a modest shortfall
    // so an over-reported advance can't blow the line apart.
    var widenOk = ratio > 1.002 && ratio < 1.12 &&
      String(text).replace(/^\s+|\s+$/g, "").indexOf(" ") !== -1;
    // OCR words: sourceAdvanceWidth is the word's MEASURED scan width (from
    // tesseract symbol boxes), so aligning to it is always correct — the wider
    // band (both directions) is what keeps every rebuilt word covering exactly
    // the ink it replaces instead of drifting off it.
    if (element.__ocr) widenOk = ratio > 1.002 && ratio < 1.5;
    if (ratio >= 0.998 && !widenOk) return;
    // Floor: a near-zero target is a bogus advance (e.g. runs merged from
    // fragments whose advance was never recomputed report ratio ~0.05).
    // Crushing the run to chase it squeezed whole lines; trust natural instead.
    if (ratio < (element.__ocr ? 0.55 : 0.7)) return;
    // measuredSpanText already includes the current letter-spacing (charSpacing)
    // in `natural`, applied across (len-1) gaps. Add the delta needed to reach
    // the target across those same gaps. Negative tracking simply tightens the
    // glyphs back together; it never warps their shapes.
    var base = parseFloat(span.style.letterSpacing) || 0;
    var delta = (target - natural) / (text.length - 1);
    span.style.letterSpacing = (base + delta).toFixed(4) + "px";
  }

  // Source-cell clip: the PDF clips each table cell to its column (W n), so a
  // long cell ("Willscot Mobile Mini Holdings Corp.") is truncated in the viewer.
  // Mirror that visually so the cell doesn't overflow into the next column, while
  // keeping the full text in the model (and the span) so editing/saving is
  // lossless. Spans are position:absolute, so width + overflow:hidden clips
  // cleanly without disturbing the inline flow. `spanLeftX` is the span's
  // page-space x (run.x); sourceClipRight is the cell's right edge in the same
  // space, so the visible width is their difference.
  function applySpanCellClip(span, element, spanLeftX) {
    if (!span || !element) return;
    var clipRight = Number(element.sourceClipRight);
    if (!Number.isFinite(clipRight)) return;
    var leftX = Number.isFinite(Number(spanLeftX)) ? Number(spanLeftX) : Number(element.x);
    var width = clipRight - leftX;
    if (!(width > 0)) return;
    span.style.overflow = "hidden";
    span.style.whiteSpace = "nowrap";
    span.style.width = width + "px";
    span.style.maxWidth = width + "px";
    span.dataset.cellClipWidth = String(width);
  }

  function measuredSpanText(span, text) {
    var canvas = measuredSpanText.canvas || (measuredSpanText.canvas = document.createElement("canvas"));
    var context = canvas.getContext("2d");
    var style = span && span.style || {};
    context.font = [
      style.fontStyle || "normal",
      style.fontWeight || "400",
      style.fontSize || "12px",
      style.fontFamily || "Arial"
    ].join(" ");
    var value = String(text || "");
    var width = context.measureText(value).width;
    width += Math.max(0, value.length - 1) * (parseFloat(style.letterSpacing) || 0);
    // CSS word-spacing widens every space; the width measurement must include it
    // or a justify-widened run reports short and the caller mis-packs the line.
    var ws = parseFloat(style.wordSpacing) || 0;
    if (ws) width += (value.split(" ").length - 1) * ws;
    return Math.max(value ? 0.5 : 0, width);
  }

  function lineFlowSignature(line) {
    var span = line && line.querySelector("span[data-source-index]");
    if (!span) return "";
    // Imported PDFs commonly carry slightly different glyph tracking on
    // every line. Tracking is not a paragraph boundary for alignment.
    return [
      span.style.fontFamily,
      span.style.fontSize,
      span.style.fontWeight,
      span.style.fontStyle,
      span.style.color
    ].join("|");
  }

  function flowLinesForSelection(boxDiv) {
    var lines = Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line"));
    var selection = window.getSelection && window.getSelection();
    if (!selection || !selection.rangeCount) return lines;
    function lineForNode(node) {
      var element = node && (node.nodeType === Node.TEXT_NODE ? node.parentElement : node);
      return element && element.closest && element.closest(".json-edit-line");
    }
    var start = lines.indexOf(lineForNode(selection.anchorNode));
    var end = lines.indexOf(lineForNode(selection.focusNode));
    if (start < 0 && end < 0) return lines;
    if (start < 0) start = end;
    if (end < 0) end = start;
    if (start > end) {
      var swap = start;
      start = end;
      end = swap;
    }
    var signature = lineFlowSignature(lines[start]) || lineFlowSignature(lines[end]);
    if (!signature) return lines.slice(start, end + 1);
    while (start > 0 && lineFlowSignature(lines[start - 1]) === signature) start -= 1;
    while (end < lines.length - 1 && lineFlowSignature(lines[end + 1]) === signature) end += 1;
    return lines.slice(start, end + 1);
  }

  function reflowTextbox(boxDiv, box, flowLines) {
    var offsets = selectionOffsets(boxDiv);
    var lines = Array.isArray(flowLines) && flowLines.length
      ? flowLines
      : flowLinesForSelection(boxDiv);
    if (!lines.length) return;
    var fragments = [];
    lines.forEach(function (line) {
      Array.prototype.slice.call(line.querySelectorAll("span[data-source-index]")).forEach(function (span) {
        var text = String(span.textContent || "");
        if (text) fragments.push({ source: span, text: text });
      });
      line.innerHTML = "";
    });
    var lineIndex = 0;
    var line = lines[0];
    var cursor = 0;
    function lineCapacity(target) {
      return Math.max(2, Number(box.width) - (parseFloat(target.style.left) || 0));
    }
    var capacity = lineCapacity(line);
    function nextLine() {
      lineIndex += 1;
      line = lines[lineIndex];
      if (!line) {
        line = createFlowLine(boxDiv, box, lines[lines.length - 1]);
        lines.push(line);
      }
      cursor = 0;
      capacity = lineCapacity(line);
    }
    fragments.forEach(function (fragment) {
      var remaining = fragment.text;
      while (remaining) {
        if (cursor > 0 && cursor + measuredSpanText(fragment.source, remaining.charAt(0)) > capacity + 0.5) {
          nextLine();
        }
        var count = 0;
        while (count < remaining.length) {
          var candidate = remaining.slice(0, count + 1);
          if (count > 0 && cursor + measuredSpanText(fragment.source, candidate) > capacity + 0.5) break;
          count += 1;
          if (cursor + measuredSpanText(fragment.source, candidate) > capacity + 0.5) break;
        }
        if (!count) count = 1;
        // Prefer a word boundary: breaking exactly at capacity split words in
        // half ("narro|wer") whenever the box was resized. Backtrack to the
        // last space inside the fitted slice unless the word fills the line.
        if (count < remaining.length && !/\s/.test(remaining.charAt(count))) {
          var slice = remaining.slice(0, count);
          var lastSpace = slice.search(/\s\S*$/);
          if (lastSpace > 0) count = lastSpace + 1;
        }
        var text = remaining.slice(0, count);
        var span = fragment.source.cloneNode(false);
        delete span.dataset.gapBefore;
        span.style.left = cursor + "px";
        span.textContent = text;
        line.appendChild(span);
        cursor += measuredSpanText(span, text);
        remaining = remaining.slice(count);
        if (remaining) nextLine();
      }
    });
    restoreSelectionOffsets(boxDiv, offsets);
  }

  function moveOverflow(boxDiv, box) {
    var offsets = selectionOffsets(boxDiv);
    var lines = Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line"));
    lines.forEach(function (line, lineIndex) {
      var lastSpan = line.querySelector("span:last-child");
      if (!lastSpan) return;
      while (line.scrollWidth > box.width + 1 && String(lastSpan.textContent || "").length > 1) {
        var text = lastSpan.textContent;
        var moved = text.charAt(text.length - 1);
        lastSpan.textContent = text.slice(0, -1);
        var next = lines[lineIndex + 1];
        if (!next) {
          next = createFlowLine(boxDiv, box, line);
          lines.push(next);
        }
        var first = next.querySelector("span");
        if (!first || first.dataset.sourceIndex !== lastSpan.dataset.sourceIndex) {
          first = lastSpan.cloneNode(false);
          first.dataset.generated = "1";
          delete first.dataset.gapBefore;
          first.style.left = "0px";
          first.textContent = "";
          next.insertBefore(first, next.firstChild);
        }
        first.textContent = moved + first.textContent;
      }
    });
    restoreSelectionOffsets(boxDiv, offsets);
  }

  // After a select-all delete the box has no .json-edit-line left; the
  // browser then inserts typed text as bare nodes directly under boxDiv.
  // commitTextbox only reads ".json-edit-line span[data-source-index]", so
  // that text would vanish on commit. Rebuild a single structured line from
  // the stray content, styled after the box's first original run.
  function rebuildEmptyBoxLine(boxDiv, box) {
    var donor = box && box.lines && box.lines[0] && box.lines[0].runs && box.lines[0].runs[0];
    if (!donor || !donor.element) return null;
    var stray = String(boxDiv.textContent || "");
    while (boxDiv.firstChild) boxDiv.removeChild(boxDiv.firstChild);
    var firstLine = box.lines[0];
    var lineDiv = document.createElement("div");
    lineDiv.className = "json-edit-line";
    lineDiv.dataset.lineY = String(firstLine.y);
    lineDiv.dataset.lineLeft = String(box.left);
    lineDiv.dataset.lineAdvance = String(firstLine.height * 1.18 || 14);
    lineDiv.style.left = "0px";
    lineDiv.style.top = "0px";
    lineDiv.style.height = firstLine.height + "px";
    var element = donor.element;
    var backgroundCanvas = state.pageDiv && state.pageDiv.querySelector
      ? state.pageDiv.querySelector(".json-edit-background")
      : null;
    var span = document.createElement("span");
    span.dataset.sourceIndex = String(donor.sourceIndex);
    span.dataset.generated = "1";
    span.style.left = "0px";
    span.style.fontFamily = editorFontFamilyStack(state.model, element);
    span.style.fontSize = (Number(element.fontSize) || 12) + "px";
    span.style.fontWeight = renderFontWeight(state.model, element);
    span.style.fontStyle = renderFontStyle(state.model, element);
    span.style.color = editorTextColorCss(element, backgroundCanvas, state.model);
    span.style.textDecoration = element.textDecoration || "none";
    span.style.letterSpacing = (Number(element.charSpacing) || 0) + "px";
    span.textContent = stray;
    lineDiv.appendChild(span);
    boxDiv.appendChild(lineDiv);
    return lineDiv;
  }

  // Clicking the padding at the very start of a textbox (or a gap between
  // spans/lines) parks the caret directly in boxDiv or a lineDiv — OUTSIDE any
  // styled span. Text typed there becomes a bare node: it renders in the
  // page's default font/size on one unpositioned line, and commitTextbox
  // (which only reads span[data-source-index]) silently drops it on save.
  // Move a collapsed caret into the nearest real span before input lands.
  function normalizeCaretIntoSpan(boxDiv) {
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
    var anchor = sel.anchorNode;
    if (!anchor || !boxDiv.contains(anchor)) return;
    var el = anchor.nodeType === Node.TEXT_NODE ? anchor.parentElement : anchor;
    if (el && el.closest && el.closest("span[data-source-index]")) return;
    var spans = jsonSpansInBox(boxDiv);
    if (!spans.length) return;
    var caret = document.createRange();
    try { caret.setStart(anchor, sel.anchorOffset); caret.collapse(true); } catch (_) { return; }
    var target = null, atStart = true;
    for (var i = 0; i < spans.length; i++) {
      var probe = document.createRange();
      probe.selectNode(spans[i]);
      if (caret.compareBoundaryPoints(Range.START_TO_START, probe) <= 0) { target = spans[i]; break; }
    }
    if (!target) { target = spans[spans.length - 1]; atStart = false; }
    var textNode = target.firstChild;
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) {
      textNode = document.createTextNode("");
      target.insertBefore(textNode, target.firstChild || null);
    }
    var range = document.createRange();
    try {
      range.setStart(textNode, atStart ? 0 : textNode.nodeValue.length);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) { /* keep the browser's caret if ours can't be placed */ }
  }

  // Safety net for text that still lands outside a proper span (paste, IME,
  // browser-inserted wrappers): fold each stray node's text into the adjacent
  // span in document order, so it takes that run's font/size/position and
  // survives commit. Returns true when the DOM changed.
  function adoptStrayContent(boxDiv) {
    var spans = jsonSpansInBox(boxDiv);
    if (!spans.length) return false;
    var strays = [];
    var scan = function (parent) {
      Array.prototype.slice.call(parent.childNodes).forEach(function (n) {
        if (n.nodeType === Node.TEXT_NODE) {
          if (n.nodeValue && n.nodeValue.length) strays.push(n);
          return;
        }
        if (n.nodeType !== Node.ELEMENT_NODE) return;
        if (n.classList && n.classList.contains("json-edit-line")) { scan(n); return; }
        if (n.matches && n.matches("span[data-source-index]")) return;
        if (n.classList && (n.classList.contains("json-edit-textbox-highlight-layer") ||
          n.classList.contains("json-edit-textbox-visual-highlight"))) return;
        // Unknown element directly in the box/line (browser-inserted <font>/
        // <span>/<br>/<div> around typed text) — adopt its text, drop the node.
        strays.push(n);
      });
    };
    scan(boxDiv);
    if (!strays.length) return false;
    strays.forEach(function (n) {
      var text = n.nodeType === Node.TEXT_NODE ? n.nodeValue : String(n.textContent || "");
      var prev = null, next = null;
      for (var i = 0; i < spans.length; i++) {
        var pos = spans[i].compareDocumentPosition(n);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) prev = spans[i];
        else if (pos & Node.DOCUMENT_POSITION_PRECEDING) { next = spans[i]; break; }
      }
      if (n.parentNode) n.parentNode.removeChild(n);
      if (!text) return;
      // Keep overall text order: text BEFORE a span prepends into it, text
      // AFTER a span appends to it (continuing that run's formatting).
      if (prev) prev.textContent = prev.textContent + text;
      else if (next) next.textContent = text + next.textContent;
    });
    return true;
  }

  function commitTextbox(boxDiv, box) {
    if (!boxDiv || boxDiv.dataset.changed !== "1") return;
    if (!boxDiv.querySelector(".json-edit-line") && String(boxDiv.textContent || "").trim().length) {
      rebuildEmptyBoxLine(boxDiv, box);
    }
    // Save unit: a textbox is a textbox. Once a user changes any part of it,
    // do not splice replacement text back into the original PDF text operators.
    // Omit every original run owned by this box, then append source-less clones
    // for the current visible spans. The save path blanks those old operators
    // and emits the clones through the same PDFGenerator fragment route used by
    // full-page rebuilds, but only for this textbox.
    var committedIndices = [];
    // When the original embedded subset lacks a glyph the user typed, keep the
    // original font for every UNCHANGED run and substitute the closest standard
    // font only on the runs that actually need the missing glyph (per-run
    // fallback below via elementFontLacksGlyphsForText). This used to prompt with
    // a blocking confirm() on every such commit offering to swap the WHOLE box to
    // a standard font; that popup is gone — the per-run fallback is the
    // least-surprising default and matches the WYSIWYG face the span already
    // shows while typing (applyLiveMissingGlyphFallback).
    var replaceMissingGlyphBoxFont = false;
    // Font-consistency pass: if ANY span of this box needs the missing-glyph
    // fallback, every span sharing that same font asset must take the SAME
    // substitute. Per-span substitution left the box a mid-word mix of the
    // embedded face (runs whose own text happened to be covered) and the
    // fallback face (runs with the typed glyph) — visibly two fonts in one
    // sentence, both live and in the saved PDF.
    var fallbackAssetIds = {};
    Array.prototype.slice.call(boxDiv.querySelectorAll("span[data-source-index]")).forEach(function (span) {
      var original = state.model.page.elements[Number(span.dataset.sourceIndex)];
      if (!original || original.fontAssetId == null) return;
      if (elementFontLacksGlyphsForText(original, String(span.textContent || ""))) {
        fallbackAssetIds[original.fontAssetId] = true;
      }
    });
    var ownedIndices = {};
    box.lines.forEach(function (line) {
      line.runs.forEach(function (run) { ownedIndices[run.sourceIndex] = true; });
    });
    jsonSpansInBox(boxDiv).forEach(function (span) {
      ownedIndices[Number(span.dataset.sourceIndex)] = true;
    });
    // Clones this box pushed on a previous commit are also owned — without this a
    // second commit would leave the first commit's output in the model.
    (boxDiv.__jsonCommittedIndices || []).forEach(function (index) {
      ownedIndices[index] = true;
    });
    // __jsonCommittedIndices lives on the DOM div, which is REBUILT when the user
    // clicks out and back into the box — losing the list. A clone from commit 1
    // whose span was then deleted outright (selection covering the whole run) is
    // referenced by nothing at commit 2, stays un-omitted, and resurfaces in the
    // saved PDF at its stale position. So ownership is also persisted on the
    // model elements themselves: every clone (and omitted original) carries this
    // box's stable owner tag, and each commit re-owns everything so tagged.
    var allEls = state.model.page.elements;
    var boxOwnerId = null;
    Object.keys(ownedIndices).forEach(function (index) {
      var el = allEls[Number(index)];
      if (boxOwnerId == null && el && el.__jsonBoxOwner != null) boxOwnerId = el.__jsonBoxOwner;
    });
    if (boxOwnerId == null) {
      state.__jsonBoxOwnerSeq = (state.__jsonBoxOwnerSeq || 0) + 1;
      boxOwnerId = "bx" + state.__jsonBoxOwnerSeq;
    }
    allEls.forEach(function (el, index) {
      if (el && el.__jsonBoxOwner === boxOwnerId) ownedIndices[index] = true;
    });
    // Rotated box: the DOM lines the clones are read from are the UNrotated
    // layout (the rotation is a CSS transform on the box div), but cloneElement
    // copies each original's per-element `rotation`. Without re-applying the
    // rigid box transform here, the save rotated every word in place at its
    // unrotated position — words spun individually while the box layout stayed
    // straight. Same math as applyTextboxRotation: rotate the anchor about the
    // box centre, stamp rotation = -boxDeg (CSS clockwise -> PDF ccw).
    var boxDeg = Number(box.rotationDeg) || 0;
    var rotCos = 1, rotSin = 0, rotPx = 0, rotPy = 0;
    if (boxDeg) {
      var rotPhi = (-boxDeg * Math.PI) / 180;
      rotCos = Math.cos(rotPhi);
      rotSin = Math.sin(rotPhi);
      rotPx = (Number(box.left) || 0) + (Number(box.width) || 0) / 2;
      rotPy = (Number(state.model.page.height) || 792) -
        ((Number(box.top) || 0) + (Number(box.height) || 0) / 2);
    }
    Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line")).forEach(function (lineDiv) {
      var lineY = Number(lineDiv.dataset.lineY);
      var lineLeft = Number(lineDiv.dataset.lineLeft);
      Array.prototype.slice.call(lineDiv.querySelectorAll("span[data-source-index]")).forEach(function (span) {
        var text = String(span.textContent || "");
        var srcIndex = Number(span.dataset.sourceIndex);
        var original = state.model.page.elements[srcIndex];
        if (!text || !original) return;
        var spanLeft = parseFloat(span.style.left) || 0;
        // WYSIWYG position: span.style.left IS what the user sees, for EVERY kind
        // of change. The input handler repositions trailing spans after a text
        // edit, and setLineAlignment writes the center/right shift (and justify
        // inter-word expansion) straight into style.left too. So export must use
        // lineLeft + spanLeft verbatim. (A previous "formattingReflow" branch
        // re-packed each line flush from lineLeft via an exportCursor, which
        // discarded the alignment offset entirely — center/right/justify looked
        // applied in the editor but the saved PDF stayed left-aligned. Same class
        // of bug as the "Broch ure" export-time shift: never recompute a position
        // the DOM already holds.)
        var newX = lineLeft + spanLeft;
        var element = cloneElement(original);
        delete element.__jsonOmitted;
        element.text = text;
        element.x = newX;
        element.y = lineY;
        if (boxDeg) {
          var rrx = element.x - rotPx, rry = element.y - rotPy;
          element.x = rotPx + rotCos * rrx - rotSin * rry;
          element.y = rotPy + rotSin * rrx + rotCos * rry;
          element.rotation = -boxDeg;
        } else if (Number(element.rotation) && Number(original && original.rotation) === Number(element.rotation) && box.rotationDeg !== undefined) {
          // A box that was rotated and then rotated back to 0: clear the stale
          // copied rotation, the DOM position is the whole truth again.
          delete element.rotation;
        }
        element.width = Math.max(Number(element.width) || 0, measuredSpanText(span, text) + 1);
        // WYSIWYG width pin: the span's live CSS letter-spacing is the complete
        // tracking the user actually saw (source Tc, initialised at span build,
        // plus the render-time width correction — which both tightens overflowing
        // runs and widens short justified chunks — and any user tracking). Carry it
        // into the clone as charSpacing so PDFGenerator emits the same Tc and the
        // saved run lays out at the same width as the edit-mode DOM. Tc (unlike Tw)
        // also applies to the Type0/CID fonts these justify runs export as. Editor
        // page units are CSS px 1:1, so no conversion.
        element.charSpacing = parseFloat(span.style.letterSpacing) || 0;
        element.__textboxFragmentClone = true;
        element.__noWrapExport = true;
        // This clone is emitted by a fresh generated textbox fragment. It must
        // not carry the original operator byte range, TJ array, source encoding,
        // or source advance width; those belong only to the bytes we are blanking.
        delete element.__src;
        delete element.__srcMulti;
        delete element.__fontSwapped;
        delete element.__formattingTouched;
        delete element.__origAdvanceWidth;
        delete element.sourceAdvanceWidth;
        delete element.sourceTextArray;
        delete element.sourceTextArrayText;
        delete element.sourceEncoding;
        delete element.sourceClipLeft;
        delete element.sourceClipRight;
        if (replaceMissingGlyphBoxFont ||
            (original.fontAssetId != null && fallbackAssetIds[original.fontAssetId]) ||
            elementFontLacksGlyphsForText(original, text)) {
          // The exported CLONE falls back to a standard font (the embedded subset
          // can't draw the typed glyph on save). Do NOT re-font the live DOM span
          // to match: commitTextbox also runs on every undo-history checkpoint
          // mid-typing, and flipping the whole run to Arial the instant one
          // out-of-subset glyph was typed was jarring ("type one letter, half the
          // word turns to Arial"). Leaving the span in its embedded family lets the
          // browser fall back ONLY the single missing glyph while editing; the
          // save-time substitution still happens through the clone.
          // 'keep' decision: the run stays on its original font; export splits
          // out ONLY the missing characters (splitRunForMissingGlyphsExport).
          if (fontSwapDecisionFor(original) !== "keep") useStandardFallbackFont(element);
        }
        element.__jsonBoxOwner = boxOwnerId;
        committedIndices.push(state.model.page.elements.length);
        state.model.page.elements.push(element);
      });
    });
    Object.keys(ownedIndices).forEach(function (index) {
      var el = state.model.page.elements[Number(index)];
      if (el) { el.__jsonOmitted = true; el.__jsonBoxOwner = boxOwnerId; }
    });
    boxDiv.__jsonCommittedIndices = committedIndices;
    boxDiv.dataset.changed = "0";
    markDirty();
  }

  // A committed span is unchanged from its source bytes when its text, position,
  // size, colour and font all match what the original operator encoded. Such runs
  // are left active so the byte-splice preserves them; everything else is
  // re-emitted. Reflow that shifts a run beyond posTol counts as changed (its
  // bytes encode the old position). __fontSwapped / __formattingTouched flag a
  // user restyle even when text and position are identical.
  function spanUnchangedFromSource(el, text, newX, newY, posTol) {
    if (!el || el.__fontSwapped || el.__formattingTouched) return false;
    var origText = el.__srcOriginalText;
    // No recorded source text (added run, OCR, etc.) — can't prove it's pristine.
    if (origText == null) return false;
    if (text !== String(origText)) return false;
    var ox = Number(el.__srcOriginalX);
    var oy = Number(el.__srcOriginalY);
    if (!Number.isFinite(ox) || !Number.isFinite(oy)) return false;
    if (Math.abs(newX - ox) > posTol || Math.abs(newY - oy) > posTol) return false;
    if (Number.isFinite(Number(el.__srcOriginalFontSize)) &&
        Math.abs(Number(el.fontSize) - Number(el.__srcOriginalFontSize)) > 0.05) return false;
    var oldColor = el.__srcOriginalColor;
    var newColor = el.color;
    if (Array.isArray(oldColor) && Array.isArray(newColor)) {
      for (var i = 0; i < Math.min(oldColor.length, newColor.length); i++) {
        if (Math.abs(Number(oldColor[i]) - Number(newColor[i])) > 0.002) return false;
      }
    }
    return true;
  }

  // Where is the collapsed caret relative to its line's character stream?
  function caretLineAndEdge(boxDiv) {
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount || !sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    var node = range.startContainer;
    var el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    var line = el && el.closest && el.closest(".json-edit-line");
    if (!line || !boxDiv.contains(line)) return null;
    var before = 0;
    try {
      var r = document.createRange();
      r.setStart(line, 0);
      r.setEnd(range.startContainer, range.startOffset);
      before = r.toString().length;
    } catch (_) { return null; }
    var total = (line.textContent || "").length;
    return { line: line, atStart: before === 0, atEnd: before >= total };
  }

  // Deterministic merge of `line`'s content onto the end of the previous
  // line. Chrome's native Backspace across absolutely-positioned line divs
  // mangles the DOM (splits spans, scatters characters, drops positioning);
  // we intercept the keystroke and do the merge ourselves instead.
  function mergeLineIntoPrevious(boxDiv, box, line) {
    if (!line || !line.isConnected) return false;
    var prev = line.previousElementSibling;
    while (prev && (!prev.classList || !prev.classList.contains("json-edit-line"))) {
      prev = prev.previousElementSibling;
    }
    if (!prev) return false;
    var moved = Array.prototype.slice.call(line.querySelectorAll("span")).filter(function (s) {
      return s.textContent;
    });
    if (!moved.length) {
      removeEmptyLineAndCollapse(line);
      return true;
    }
    var prevSpans = Array.prototype.slice.call(prev.querySelectorAll("span")).filter(function (s) {
      return s.textContent;
    });
    var junctionSpan = prevSpans.length ? prevSpans[prevSpans.length - 1] : null;
    if (junctionSpan
        && !/\s$/.test(junctionSpan.textContent || "")
        && !/^\s/.test(moved[0].textContent || "")) {
      junctionSpan.textContent = (junctionSpan.textContent || "") + " ";
    }
    var cursor = junctionSpan
      ? (parseFloat(junctionSpan.style.left) || 0) + junctionSpan.offsetWidth
      : 0;
    moved.forEach(function (s, i) {
      if (i) cursor += spanGapBefore(s);
      s.style.left = cursor + "px";
      prev.appendChild(s);
      cursor += s.offsetWidth || 0;
    });
    removeEmptyLineAndCollapse(line);
    // Caret lands at the junction — the start of the moved content.
    var caretNode = firstTextNodeInside(moved[0]);
    if (caretNode) {
      var sel = window.getSelection();
      var r2 = document.createRange();
      r2.setStart(caretNode, 0);
      r2.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r2);
    }
    // The merged line may exceed the box — push overflow back down.
    wrapLineIfOverflow(boxDiv, box, prev);
    return true;
  }

  // Native vertical caret movement degenerates to horizontal stepping here:
  // every span is absolutely positioned, so the browser sees no vertical
  // line structure. Move the caret to the nearest x on the prev/next line.
  function moveCaretVertically(boxDiv, dir) {
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return false;
    var range = sel.getRangeAt(0);
    var node = range.startContainer;
    var el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    var line = el && el.closest && el.closest(".json-edit-line");
    if (!line || !boxDiv.contains(line)) return false;
    var target = dir > 0 ? line.nextElementSibling : line.previousElementSibling;
    while (target && (!target.classList || !target.classList.contains("json-edit-line"))) {
      target = dir > 0 ? target.nextElementSibling : target.previousElementSibling;
    }
    if (!target) {
      // At the top/bottom boundary there is no line to move to. Returning false
      // here would let the browser run native vertical movement, which in a
      // contenteditable full of absolutely-positioned line divs parks the caret
      // directly in the box (outside every line). Typed text then renders at the
      // box origin and overlaps line 1. Clamp the caret to the current line's
      // edge and report success so the caller preventDefaults instead.
      var edgeNode = dir > 0 ? lastTextNodeInside(line) : firstTextNodeInside(line);
      if (!edgeNode) return false;
      try {
        var rEdge = document.createRange();
        rEdge.setStart(edgeNode, dir > 0 ? (edgeNode.textContent || "").length : 0);
        rEdge.collapse(true);
        sel.removeAllRanges();
        sel.addRange(rEdge);
        return true;
      } catch (_) { return false; }
    }
    var caretRect = range.getClientRects()[0];
    var x;
    if (caretRect) {
      x = caretRect.left;
    } else {
      var spanEl = (el.closest && el.closest("span")) || el;
      x = spanEl.getBoundingClientRect().left;
    }
    // The line div itself has zero layout size (children are absolute) —
    // compute the target's content bounds from its spans.
    var left = Infinity;
    var right = -Infinity;
    var midY = null;
    Array.prototype.forEach.call(target.querySelectorAll("span"), function (s) {
      if (!s.textContent) return;
      var sr = s.getBoundingClientRect();
      if (!sr.width && !sr.height) return;
      if (sr.left < left) left = sr.left;
      if (sr.right > right) right = sr.right;
      if (midY == null) midY = sr.top + sr.height / 2;
    });
    var posInfo = null;
    if (isFinite(left) && midY != null) {
      var tx = Math.min(Math.max(x, left + 0.5), right - 0.5);
      if (document.caretPositionFromPoint) {
        var p = document.caretPositionFromPoint(tx, midY);
        if (p) posInfo = { node: p.offsetNode, offset: p.offset };
      } else if (document.caretRangeFromPoint) {
        var cr = document.caretRangeFromPoint(tx, midY);
        if (cr) posInfo = { node: cr.startContainer, offset: cr.startOffset };
      }
      if (posInfo && !target.contains(posInfo.node)) posInfo = null;
    }
    if (!posInfo) {
      var tn = firstTextNodeInside(target);
      if (!tn) return false;
      posInfo = { node: tn, offset: 0 };
    }
    try {
      var r3 = document.createRange();
      r3.setStart(posInfo.node, posInfo.offset);
      r3.collapse(true);
      sel.removeAllRanges();
      sel.addRange(r3);
      return true;
    } catch (_) { return false; }
  }

  // Activating an OCR box turns the invisible per-glyph overlay into a real,
  // flowing editable paragraph: white the whole block off the scan, reveal every
  // glyph in its ink colour, then pack the glyphs into normal flow so subsequent
  // typing wraps/rearranges like ordinary text (instead of staying pinned).
  // Reveal an OCR box's text LAZILY, one line at a time. Revealing = cover the
  // scanned ink with the sampled background, switch the transparent OCR spans
  // to visible traced-font text, and repack the line into editable flow.
  // Doing this for the WHOLE box on activation wrecked pages with display /
  // poster text: clicking one word patched a giant band across every line and
  // re-drew untouched bubble lettering in the traced scan font (which cannot
  // reproduce it). Per-line lazy reveal keeps every untouched line as ORIGINAL
  // scan pixels — only the line(s) the user actually edits are patched and
  // re-rendered, so an edit looks local instead of repainting the whole block.
  function revealOcrLinesForFlow(boxDiv, box, onlyLines, skipCompact) {
    if (boxDiv.dataset.ocr !== "1") return;
    var allLines = Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line"));
    var targetLines = (Array.isArray(onlyLines) && onlyLines.length)
      ? onlyLines.filter(function (l) { return l && allLines.indexOf(l) !== -1; })
      : allLines;
    targetLines = targetLines.filter(function (l) { return l.dataset.ocrRevealed !== "1"; });
    if (!targetLines.length) return;
    var page = boxDiv.closest && boxDiv.closest(".json-edit-page");
    var patchCv = page && page.querySelector(".json-edit-ocr-patch");
    var ctx = patchCv && patchCv.getContext ? patchCv.getContext("2d") : null;
    var pw = Number(state.model.page.width) || 0;
    var ph = Number(state.model.page.height) || 0;
    var pbx = patchCv && pw ? patchCv.width / pw : 1;
    var pby = patchCv && ph ? patchCv.height / ph : 1;
    var targetSpans = [];
    targetLines.forEach(function (l) {
      l.dataset.ocrRevealed = "1";
      targetSpans.push.apply(targetSpans, Array.prototype.slice.call(l.querySelectorAll("span")));
    });
    targetSpans.forEach(function (s) {
      var el = state.model.page.elements[Number(s.dataset.sourceIndex)];
      if (ctx && el && el.__ocrBox && !el.__ocrPatched) {
        var b = el.__ocrBox;
        // Cover the scanned ink with the line's sampled background colour, not a
        // hard white, so colored paper / shaded cells stay seamless.
        ctx.fillStyle = Array.isArray(b.bg) ? colorCss(b.bg) : "#fff";
        var rx = b.left * pbx, ry = b.top * pby, rw = b.width * pbx, rh = b.height * pby;
        // Feather the cover's edges so it blends into the surrounding scan
        // instead of showing a hard rectangle seam. We INFLATE the fill by the
        // blur radius and blur by the same amount, so the opaque core still
        // fully covers the ink while the falloff fades over the (background)
        // padding around it.
        var blurR = Math.max(2, Math.min(8, Math.round(rh * 0.12)));
        ctx.save();
        if (typeof ctx.filter === "string") ctx.filter = "blur(" + blurR + "px)";
        ctx.fillRect(rx - blurR, ry - blurR, rw + 2 * blurR, rh + 2 * blurR);
        ctx.restore();
        el.__ocrPatched = true;
      }
      if (s.dataset.ocrColor) s.style.color = s.dataset.ocrColor;
      // Match the scan's blur: revealed text drawn dead-crisp next to (or on)
      // scanned ink looks pasted-on. Blur by the scan's measured AA ramp,
      // scaled to this run's size.
      // Each element uses ITS cluster font's measured AA ramp.
      var blurAsset = el ? embeddedAssetForElement(state.model, el) : null;
      var blurEm = blurAsset && Number(blurAsset.__ocrBlurEm) || 0;
      if (blurEm > 0.004 && el) {
        var blurPx = Math.min(1.4, blurEm * (Number(el.fontSize) || 12) * 0.5);
        if (blurPx >= 0.15) s.style.filter = "blur(" + blurPx.toFixed(2) + "px)";
      }
    });
    // skipCompact (debug-ocr COMPARE mode): leave every glyph at its ABSOLUTE
    // pinned x (span.style.left from run.x) so the revealed traced text overlays
    // the scan exactly where the ink was — a faithful rebuild then pixel-matches
    // the scan. The normal editor path repacks into flow for editability instead.
    if (skipCompact) return;
    // Pack the revealed glyphs into normal flow so the block reads as a paragraph.
    // The per-glyph spans carry no space characters, so we seed each glyph's
    // inter-gap from the OCR GEOMETRY (element.x/advanceWidth) — font-independent,
    // so letters inside a word touch (gap≈0) and only real word breaks keep a gap.
    // Capturing from rendered offsetWidth instead would fold in the Helvetica vs
    // scanned-glyph width mismatch and split words ("consec etur"). compactLineLayout
    // then reads these gaps via spanGapBefore.
    targetLines.forEach(function (line) {
      var spans = Array.prototype.slice.call(line.querySelectorAll("span"));
      for (var i = 1; i < spans.length; i++) {
        var prev = state.model.page.elements[Number(spans[i - 1].dataset.sourceIndex)];
        var cur = state.model.page.elements[Number(spans[i].dataset.sourceIndex)];
        var gap = 0;
        if (prev && cur) {
          gap = (Number(cur.x) || 0) - ((Number(prev.x) || 0) + (Number(prev.advanceWidth) || 0));
          // A real word space is ~0.22em; smaller gaps are inter-letter kerning
          // inside a word, so flush them. (Otherwise tesseract's loose letters
          // split words like "sapie n".)
          var fs = Number(cur.fontSize) || Number(prev.fontSize) || 11;
          if (!(gap > fs * 0.2)) gap = 0;
        }
        spans[i].dataset.gapBefore = String(Math.round(gap * 100) / 100);
      }
      if (spans[0]) delete spans[0].dataset.gapBefore;
      try { compactLineLayout(line, box); } catch (e) { /* best-effort flow */ }
    });
  }

  // Full-box reveal, kept for callers that genuinely need everything visible.
  function revealOcrBoxForFlow(boxDiv, box) {
    if (boxDiv.dataset.ocr !== "1" || boxDiv.dataset.ocrFlow === "1") return;
    boxDiv.dataset.ocrFlow = "1";
    revealOcrLinesForFlow(boxDiv, box, null);
  }

  // Reveal just the line(s) the caret/selection touches, preserving the caret
  // across the compaction (which rebuilds span nodes), then re-baseline the
  // round-trip pristine snapshot: it was taken on the UNrevealed DOM, and
  // restoring that after the ink has been patched would leave a blank line
  // (transparent spans over covered ink).
  function revealOcrSelectionLines(boxDiv, box, extraLines) {
    if (!boxDiv || boxDiv.dataset.ocr !== "1") return;
    var lines = [];
    try { lines = linesTouchedBySelection(boxDiv) || []; } catch (_) { lines = []; }
    (extraLines || []).forEach(function (l) { if (l && lines.indexOf(l) === -1) lines.push(l); });
    lines = lines.filter(function (l) { return l && l.dataset && l.dataset.ocrRevealed !== "1"; });
    if (!lines.length) return;
    var offsets = selectionOffsets(boxDiv);
    revealOcrLinesForFlow(boxDiv, box, lines);
    try { restoreSelectionOffsets(boxDiv, offsets); } catch (_) {}
    try { snapshotBoxPristine(boxDiv); } catch (_) {}
  }

  // Tab / Shift+Tab between table cells (row-major, wraps across rows). Commits
  // the current cell first so its edit is in the model before focus moves.
  function moveTableCellFocus(currentBox, dir) {
    var grids = state.__tableGrids || [];
    var info = currentBox && currentBox.__tableCell;
    if (!info) return;
    var grid = grids[info.gridIndex];
    if (!grid || !grid.__cellBoxes || !grid.__cellBoxes.length) return;
    if (currentBox.__boxDiv) commitTextbox(currentBox.__boxDiv, currentBox);
    var idx = info.row * grid.colCount + info.col;
    var next = idx + dir;
    if (next < 0 || next >= grid.__cellBoxes.length) return;
    var nextBox = grid.__cellBoxes[next];
    var div = nextBox && nextBox.__boxDiv;
    if (!div) return;
    activateTextbox(div, nextBox);
    div.focus({ preventScroll: true });
    try {
      var range = document.createRange();
      range.selectNodeContents(div);
      range.collapse(false);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) { /* caret placement is best-effort */ }
  }



  // Chrome's NATIVE drag selection is broken over position:absolute spans in
  // a contenteditable: the anchor resolves to the box start (or nothing), so
  // dragging over "a few characters" and deleting wiped start..drag-end.
  // Drive the selection ourselves from caret hit-tests during the drag.
  function caretPointAt(x, y) {
    try {
      if (document.caretRangeFromPoint) {
        var r = document.caretRangeFromPoint(x, y);
        return r ? { node: r.startContainer, offset: r.startOffset } : null;
      }
      if (document.caretPositionFromPoint) {
        var p = document.caretPositionFromPoint(x, y);
        return p ? { node: p.offsetNode, offset: p.offset } : null;
      }
    } catch (_) {}
    return null;
  }

  function startManualDragSelection(boxDiv, downEvent) {
    if (!downEvent || downEvent.button !== 0 || downEvent.shiftKey) return;
    // The box DOM can be REBUILT during the gesture (activation commits /
    // reflows), which detaches any node we captured at mousedown. Resolve
    // both endpoints fresh from coordinates on every update, against the
    // LIVE active box.
    var liveBox = function () {
      return (state.activeBox && state.activeBox.isConnected) ? state.activeBox
        : (boxDiv.isConnected ? boxDiv : null);
    };
    var pointIn = function (x, y) {
      var f = caretPointAt(x, y);
      if (!f || !f.node || !f.node.isConnected) return null;
      var el = f.node.nodeType === 3 ? f.node.parentElement : f.node;
      var host = el && el.closest ? el.closest(".json-edit-textbox") : null;
      var lb = liveBox();
      if (!host || !lb || host !== lb) return null;
      return f;
    };
    if (!pointIn(downEvent.clientX, downEvent.clientY) && !caretPointAt(downEvent.clientX, downEvent.clientY)) return;
    // Kill the native drag entirely — Chrome's selection engine mis-anchors
    // over position:absolute spans — and drive the caret ourselves.
    downEvent.preventDefault();
    var startX = downEvent.clientX, startY = downEvent.clientY;
    var lastXY = null;
    var dragging = false;
    var blockNative = function (e) { e.preventDefault(); };
    var applyRange = function () {
      var lb = liveBox();
      if (lb) { try { lb.focus({ preventScroll: true }); } catch (_) {} }
      var a = pointIn(startX, startY);
      if (!a) return;
      var f = lastXY ? (pointIn(lastXY.x, lastXY.y) || a) : a;
      try { window.getSelection().setBaseAndExtent(a.node, a.offset, f.node, f.offset); } catch (_) {}
    };
    applyRange();
    var mm = function (me) {
      if (!dragging && Math.hypot(me.clientX - startX, me.clientY - startY) < 3) return;
      dragging = true;
      lastXY = { x: me.clientX, y: me.clientY };
      applyRange();
      me.preventDefault();
    };
    var up = function () {
      window.removeEventListener("pointermove", mm, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      // Native click/selection finalization at mouseup can still collapse or
      // extend the range — re-assert ours after it settles.
      setTimeout(function () {
        applyRange();
        document.removeEventListener("selectstart", blockNative, true);
        if (dragging) { try { rememberSelection(); } catch (_) {} }
      }, 0);
    };
    // While we drive the drag, the native selection engine must stay out.
    document.addEventListener("selectstart", blockNative, true);
    window.addEventListener("pointermove", mm, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  }

  function activateTextbox(boxDiv, box, pointerEvent) {
    if (boxDiv.dataset.editing === "1") {
      // Already editing — unless the box is WEDGED: a commit exception during
      // focusout used to leave editing="1" with contentEditable off, and every
      // later click early-returned here ("edit mode just stops working").
      if (boxDiv.contentEditable === "true") return;
      boxDiv.dataset.editing = "0"; // stale flag: fall through and re-activate
    }
    boxDiv.dataset.editing = "1";
    // Hosted release: drop the pixel-identical view raster so the live
    // editable text underneath becomes visible.
    removePristineOverlay(boxDiv);
    // OCR boxes are NOT revealed here: activation keeps the original scan
    // pixels; lines reveal lazily on first edit (see beforeinput/keydown).
    boxDiv.__jsonBoxRef = box;
    Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line")).forEach(captureLineNaturalGaps);
    snapshotBoxPristine(boxDiv);
    state.activeBox = boxDiv;
    state.selectedSpans = [];
    state.selectedRanges = [];
    boxDiv.classList.add("json-edit-textbox-active");
    boxDiv.contentEditable = "true";
    boxDiv.spellcheck = false;
    try {
      showPropertiesForElement(elementForSpan(jsonSpansInBox(boxDiv)[0]));
    } catch (err) {
      console.error("[JsonEdit] properties panel sync failed:", err);
    }
    // Attach once per box. Re-activation after a blur used to stack a second
    // copy of every handler — Enter would then split the line twice per
    // keypress and the input pipeline ran twice per keystroke.
    if (boxDiv.__jsonHandlersAttached) {
      if (!pointerEvent) boxDiv.focus({ preventScroll: true });
      return;
    }
    boxDiv.__jsonHandlersAttached = true;
    boxDiv.addEventListener("beforeinput", function () {
      // OCR lazy reveal: patch + show only the line(s) this edit touches.
      if (boxDiv.dataset.ocr === "1") revealOcrSelectionLines(boxDiv, box);
      // A caret parked outside any span (click on the box's leading padding)
      // must be moved into the nearest run BEFORE the browser inserts text,
      // or the typed text lands unstyled and outside the save path.
      normalizeCaretIntoSpan(boxDiv);
      boxDiv.__jsonPendingFlowLines = flowLinesForSelection(boxDiv);
      boxDiv.__jsonTouchedLines = linesTouchedBySelection(boxDiv);
    });
    boxDiv.addEventListener("input", function () {
      boxDiv.dataset.changed = "1";
      boxDiv.__jsonInputCycle = (boxDiv.__jsonInputCycle || 0) + 1;
      // Safety net: anything that still landed outside a proper span (paste,
      // IME composition, browser wrapper elements) is folded into the
      // adjacent run so it keeps real formatting and survives commit.
      if (boxDiv.querySelector(".json-edit-line")) {
        var strayOffsets = selectionOffsets(boxDiv);
        if (adoptStrayContent(boxDiv)) restoreSelectionOffsets(boxDiv, strayOffsets);
      }
      // Typing doesn't go through markDirty; schedule an undo checkpoint here so
      // a pause in typing becomes an undo step (debounced in scheduleHistory).
      scheduleHistory();
      // Missing-glyph face: handled at the END of this handler (after reflow
      // rebuilds spans) by applyLiveMissingGlyphFallback — it switches EVERY
      // span of the box that shares the flagged font, so the live view shows
      // one consistent face (the exact catalog font when available, else the
      // same base-14 substitute the save picks). The old behavior of leaving
      // the embedded family and letting the browser patch single glyphs
      // produced mid-word two-font rendering.
      if (!boxDiv.querySelector(".json-edit-line") && String(boxDiv.textContent || "").length) {
        var savedEmptyOffsets = selectionOffsets(boxDiv);
        if (rebuildEmptyBoxLine(boxDiv, box)) {
          restoreSelectionOffsets(boxDiv, savedEmptyOffsets);
        }
        boxDiv.__jsonPendingFlowLines = null;
        boxDiv.__jsonTouchedLines = null;
        return;
      }
      // Round-trip invariant: if the box text has returned to exactly what it
      // was when editing started (e.g. a char was typed then deleted) and no
      // intentional formatting change happened, restore the pristine snapshot
      // verbatim instead of leaving the line in its recomputed/compacted state.
      if (boxDiv.__jsonPristine && !boxDiv.__jsonFormattingChanged
        && boxTextForCompare(boxDiv.textContent) === boxDiv.__jsonPristine.text
        && boxDiv.querySelectorAll(".json-edit-line").length === boxDiv.__jsonPristine.lineCount
        && !boxDiv.querySelector(".json-edit-line[data-enter-created]")) {
        // A pressed-Enter line break is invisible to textContent (sibling line
        // divs contribute no "\n"), so text-only equality wrongly matched a box
        // that now has an extra line — restoring pristine then collapsed the new
        // line and re-materialized text on delete (the "duplicate char / can't
        // delete" bug). Require structural parity (same line count, no
        // user-created break) before trusting the round-trip restore.
        var revertOffsets = selectionOffsets(boxDiv);
        if (restoreBoxPristine(boxDiv)) {
          restoreSelectionOffsets(boxDiv, revertOffsets);
          boxDiv.__jsonPendingFlowLines = null;
          boxDiv.__jsonTouchedLines = null;
          return;
        }
      }
      // OCR boxes: the scan region was whited and the text revealed when the box
      // was activated (revealOcrBoxForFlow). From here on the text is a normal
      // editable paragraph, so it falls through to the standard flow path below
      // and reflows/wraps/rearranges like any other text on edit.
      // Per-line mode: do NOT redistribute across original PDF lines.
      // Instead, only wrap the line being typed in — push the overflow into a
      // brand new synthetic line right after it. Original line N+1 is never
      // touched on edit. (window.__KEYPDF_JSON_REFLOW = true restores old behavior.)
      if (typeof window !== "undefined" && window.__KEYPDF_JSON_REFLOW === true) {
        reflowTextbox(boxDiv, box, boxDiv.__jsonPendingFlowLines);
      } else {
        // compactLineLayout calls setLineAlignment, which destroys and rebuilds
        // span DOM nodes — that invalidates the live Selection and the caret
        // would otherwise collapse to the start of the box. Snapshot character
        // offsets across the box and restore once everything's rebuilt.
        var savedNode = saveCaretNode(boxDiv);
        var savedOffsets = selectionOffsets(boxDiv);
        var touched = boxDiv.__jsonTouchedLines || [];
        linesTouchedBySelection(boxDiv).forEach(function (l) {
          if (touched.indexOf(l) === -1) touched.push(l);
        });
        // Wrap first against the pre-justify width: deletions never grow the
        // line, so this is a no-op for them. Compacting before wrap would
        // re-stretch the line to exactly box.width via setLineAlignment,
        // making the subsequent overflow check trip on subpixel rendering and
        // pile up an empty synthetic row on every keystroke.
        wrapCurrentLineIfOverflow(boxDiv, box);
        touched.forEach(function (line) { compactLineLayout(line, box); });
        if (!restoreCaretNode(boxDiv, savedNode)) {
          restoreSelectionOffsets(boxDiv, savedOffsets);
        }
      }
      boxDiv.__jsonPendingFlowLines = null;
      boxDiv.__jsonTouchedLines = null;
      growBoxHeightToContent(boxDiv, box);
      // AFTER reflow: compactLineLayout rebuilds span nodes from the model,
      // which wipes any previously applied substitute face — re-apply it
      // box-wide so typed out-of-subset glyphs render consistently.
      applyLiveMissingGlyphFallback(boxDiv);
    });
    boxDiv.addEventListener("keydown", function (event) {
      // OCR lazy reveal for structural keys (these preventDefault, so no
      // beforeinput fires): reveal the caret line, plus the neighbour a
      // Backspace-at-start / Delete-at-end merge will pull in.
      if (boxDiv.dataset.ocr === "1" &&
          (event.key === "Enter" || event.key === "Backspace" || event.key === "Delete")) {
        revealOcrSelectionLines(boxDiv, box);
        var revEdge = caretLineAndEdge(boxDiv);
        if (revEdge && revEdge.line) {
          var sib = null;
          if (event.key === "Backspace" && revEdge.atStart) sib = revEdge.line.previousElementSibling;
          if (event.key === "Delete" && revEdge.atEnd) sib = revEdge.line.nextElementSibling;
          while (sib && (!sib.classList || !sib.classList.contains("json-edit-line"))) {
            sib = (event.key === "Backspace") ? sib.previousElementSibling : sib.nextElementSibling;
          }
          if (sib) revealOcrSelectionLines(boxDiv, box, [sib]);
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        boxDiv.blur();
      }
      if (event.key === "Enter") {
        event.preventDefault();
        // Enter inserts a new line / paragraph break at the caret — the standard
        // text-editing behavior. (It used to commit-and-exit; users editing
        // document-style content expect Enter to add a line.) Commit/exit is
        // still available via Escape or by clicking outside the textbox.
        if (splitLineAtCaret(boxDiv, box)) {
          boxDiv.dataset.changed = "1";
          growBoxHeightToContent(boxDiv, box);
        }
      }
      var plainKey = !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
      if (event.key === "Backspace" && plainKey) {
        var bsEdge = caretLineAndEdge(boxDiv);
        if (bsEdge && bsEdge.atStart) {
          // Never let the browser merge absolutely-positioned line divs —
          // it scatters spans. Even when there is no previous line, default
          // handling would still try and mangle the first line.
          event.preventDefault();
          if (mergeLineIntoPrevious(boxDiv, box, bsEdge.line)) {
            boxDiv.dataset.changed = "1";
          }
        }
      }
      if (event.key === "Delete" && plainKey) {
        var delEdge = caretLineAndEdge(boxDiv);
        if (delEdge && delEdge.atEnd) {
          event.preventDefault();
          var nextLine = delEdge.line.nextElementSibling;
          while (nextLine && (!nextLine.classList || !nextLine.classList.contains("json-edit-line"))) {
            nextLine = nextLine.nextElementSibling;
          }
          if (nextLine && mergeLineIntoPrevious(boxDiv, box, nextLine)) {
            boxDiv.dataset.changed = "1";
          }
        }
      }
      if ((event.key === "ArrowDown" || event.key === "ArrowUp") && plainKey) {
        if (moveCaretVertically(boxDiv, event.key === "ArrowDown" ? 1 : -1)) {
          event.preventDefault();
        }
      }
    });
    boxDiv.addEventListener("focusout", function () {
      setTimeout(function () {
        if (boxDiv.contains(document.activeElement)) return;
        // Focus moving into the formatting panel is part of the same editing
        // gesture (typing a font size, picking a color). Ending the session
        // here would cancel the selection the user is trying to format.
        var active = document.activeElement;
        if (active && active.closest && active.closest("#txt-props")) return;
        clearSelectionOverlay();
        try {
          commitTextbox(boxDiv, box);
        } catch (err) {
          // A failed commit must NOT leave the box wedged (editing flag stuck
          // "1" while contentEditable resets) — that killed all further edits.
          console.error("[JsonEdit] commit on blur failed:", err);
        }
        boxDiv.contentEditable = "false";
        boxDiv.dataset.editing = "0";
        boxDiv.classList.remove("json-edit-textbox-active");
      }, 0);
    });
    // During a pointer activation the browser is about to resolve the caret
    // from the actual click/drag coordinates. Focusing here resets it to the
    // first text node and makes selection appear to originate at the top.
    if (!pointerEvent) boxDiv.focus({ preventScroll: true });
  }

  // ===== Interactive images (drag / resize / replace / delete) =====
  function imagePageHeight(model) {
    return Number(model && model.page && model.page.height) || 0;
  }

  function selectImageOverlay(wrap) {
    if (state.selectedImage && state.selectedImage !== wrap) {
      state.selectedImage.classList.remove("selected");
      state.selectedImage.style.zIndex = state.selectedImage.__jsonBaseZ || "1";
    }
    state.selectedImage = wrap || null;
    if (wrap) {
      wrap.classList.add("selected");
      wrap.style.zIndex = "6"; // above textboxes so handles are usable
    }
  }

  function deselectImageOverlay() {
    if (state.selectedImage) {
      state.selectedImage.classList.remove("selected");
      state.selectedImage.style.zIndex = state.selectedImage.__jsonBaseZ || "1";
    }
    state.selectedImage = null;
  }

  // The model element is the source of truth (the page is regenerated from it
  // on save), so writing geometry straight back to the element persists it —
  // no textbox-style commit needed. y is PDF-space (origin bottom-left).
  function commitImageWrapToElement(wrap) {
    var el = wrap.__jsonImageElement;
    if (!el) return;
    var ph = imagePageHeight(wrap.__jsonImageModel);
    var left = parseFloat(wrap.style.left) || 0;
    var top = parseFloat(wrap.style.top) || 0;
    var w = parseFloat(wrap.style.width) || 0;
    var h = parseFloat(wrap.style.height) || 0;
    var moved = Math.abs((Number(el.x) || 0) - Math.round(left * 100) / 100) > 0.01 ||
      Math.abs((Number(el.y) || 0) - Math.round((ph - top - h) * 100) / 100) > 0.01 ||
      Math.abs((Number(el.width) || 0) - Math.round(w * 100) / 100) > 0.01 ||
      Math.abs((Number(el.height) || 0) - Math.round(h * 100) / 100) > 0.01;
    el.x = Math.round(left * 100) / 100;
    el.y = Math.round((ph - top - h) * 100) / 100;
    el.width = Math.round(w * 100) / 100;
    el.height = Math.round(h * 100) / 100;
    if (moved) el.__imageEdited = true;
  }

  function startImageDrag(wrap, startEvent, corner) {
    var startX = startEvent.clientX, startY = startEvent.clientY;
    var startLeft = parseFloat(wrap.style.left) || 0;
    var startTop = parseFloat(wrap.style.top) || 0;
    var startW = parseFloat(wrap.style.width) || 0;
    var startH = parseFloat(wrap.style.height) || 0;
    var minSize = 8;
    // The page may be displayed zoomed (CSS scale): convert screen-pixel
    // deltas to page (model) pixels so the image tracks the cursor 1:1.
    var pageEl = wrap.closest && wrap.closest(".json-edit-page");
    var scale = 1;
    if (pageEl && pageEl.offsetWidth) {
      var pr = pageEl.getBoundingClientRect();
      if (pr.width > 0) scale = pr.width / pageEl.offsetWidth;
    }
    if (!(scale > 0)) scale = 1;
    // On rotated pages the image wrap lives in the unrotated rotor, so a screen-space
    // drag delta must be mapped back through the inverse of the rotor rotation.
    var dragRot = (((Number(state.model && state.model.page && state.model.page.rotation) || 0) % 360) + 360) % 360;
    function toLocalDelta(sx, sy) {
      if (dragRot === 90) return { x: sy, y: -sx };
      if (dragRot === 180) return { x: -sx, y: -sy };
      if (dragRot === 270) return { x: -sy, y: sx };
      return { x: sx, y: sy };
    }
    // Robust touch drag: capture the pointer so tracking survives the finger
    // drifting off the small handle, block native scrolling, and suppress text
    // selection for the duration (on mobile the drag was selecting the whole page).
    var pid = startEvent.pointerId;
    try { if (pid != null && wrap.setPointerCapture) wrap.setPointerCapture(pid); } catch (_) {}
    var prevUS = document.body.style.userSelect, prevWUS = document.body.style.webkitUserSelect;
    document.body.style.userSelect = "none";
    document.body.style.webkitUserSelect = "none";
    var blockTouch = function (te) { te.preventDefault(); };
    document.addEventListener("touchmove", blockTouch, { passive: false });
    function onMove(e) {
      if (pid != null && e.pointerId != null && e.pointerId !== pid) return;
      var _d = toLocalDelta((e.clientX - startX) / scale, (e.clientY - startY) / scale);
      var dx = _d.x, dy = _d.y;
      if (!corner) {
        wrap.style.left = (startLeft + dx) + "px";
        wrap.style.top = (startTop + dy) + "px";
      } else {
        var left = startLeft, top = startTop, w = startW, h = startH;
        if (corner.indexOf("e") >= 0) w = Math.max(minSize, startW + dx);
        if (corner.indexOf("s") >= 0) h = Math.max(minSize, startH + dy);
        if (corner.indexOf("w") >= 0) { w = Math.max(minSize, startW - dx); left = startLeft + (startW - w); }
        if (corner.indexOf("n") >= 0) { h = Math.max(minSize, startH - dy); top = startTop + (startH - h); }
        wrap.style.left = left + "px";
        wrap.style.top = top + "px";
        wrap.style.width = w + "px";
        wrap.style.height = h + "px";
      }
    }
    function onUp() {
      document.removeEventListener("pointermove", onMove, true);
      document.removeEventListener("pointerup", onUp, true);
      document.removeEventListener("pointercancel", onUp, true);
      document.removeEventListener("touchmove", blockTouch);
      document.body.style.userSelect = prevUS;
      document.body.style.webkitUserSelect = prevWUS;
      try { if (pid != null && wrap.releasePointerCapture) wrap.releasePointerCapture(pid); } catch (_) {}
      commitImageWrapToElement(wrap);
      markBoxFormattingChanged();
      markDirty();
    }
    document.addEventListener("pointermove", onMove, true);
    document.addEventListener("pointerup", onUp, true);
    document.addEventListener("pointercancel", onUp, true);
  }

  // ===== Insert new content (Add Text / Add Image) =====
  function editContentLayer() {
    if (!state.pageDiv) return null;
    return state.pageDiv.querySelector(".json-edit-rotor") || state.pageDiv.querySelector(".json-edit-page");
  }

  // Screen point -> page-local (unrotated model) coords, accounting for the
  // CSS zoom scale on the edit page.
  function editPageLocalPoint(clientX, clientY) {
    var layer = editContentLayer();
    if (!layer) return null;
    var r = layer.getBoundingClientRect();
    var sx = layer.offsetWidth ? r.width / layer.offsetWidth : 1;
    var sy = layer.offsetHeight ? r.height / layer.offsetHeight : 1;
    return {
      x: (clientX - r.left) / (sx || 1),
      y: (clientY - r.top) / (sy || 1)
    };
  }

  // Move an inserted textbox: shift the DOM box plus every coordinate the
  // save path reads (model elements, box/line geometry, lineDiv datasets).
  function applyTextboxMove(boxDiv, box, dx, dy) {
    if (!dx && !dy) return;
    var shifted = new Set();
    var shiftEl = function (el) {
      if (!el || shifted.has(el)) return;
      shifted.add(el);
      if (Number.isFinite(Number(el.x))) el.x = Number(el.x) + dx;
      if (Number.isFinite(Number(el.y))) el.y = Number(el.y) - dy; // display down = PDF y down
    };
    box.left += dx;
    box.top += dy;
    (box.lines || []).forEach(function (line) {
      line.left = (Number(line.left) || 0) + dx;
      line.top = (Number(line.top) || 0) + dy;
      line.y = (Number(line.y) || 0) - dy;
      (line.runs || []).forEach(function (run) {
        run.x = (Number(run.x) || 0) + dx;
        shiftEl(run.element);
      });
    });
    var els = state.model.page.elements;
    Array.prototype.slice.call(boxDiv.querySelectorAll(".json-edit-line")).forEach(function (ld) {
      ld.dataset.lineY = String((Number(ld.dataset.lineY) || 0) - dy);
      ld.dataset.lineLeft = String((Number(ld.dataset.lineLeft) || 0) + dx);
      Array.prototype.slice.call(ld.querySelectorAll("span[data-source-index]")).forEach(function (sp) {
        shiftEl(els[Number(sp.dataset.sourceIndex)]);
      });
    });
    committedCloneElements(boxDiv, box).forEach(shiftEl);
    // A move is a pure transform: the model coordinates above are the whole
    // edit. Do NOT mark source-backed boxes as changed — commitTextbox would
    // rebuild/reflow their runs from the DOM. The token-splice save detects
    // the coordinate change per run (spliceTextGeometryChanged) and re-emits
    // just those draws at the new position, keeping the original text bytes,
    // encoding and layout. Inserted (source-less) boxes still need the commit
    // so their DOM text lands in the model.
    if (!textboxHasSourceRuns(boxDiv, box)) boxDiv.dataset.changed = "1";
    markDirty();
  }

  // After commitTextbox the DOM spans still reference the (now omitted)
  // original elements, while the content that actually saves lives in the
  // fragment clones the commit pushed. A move/rotate performed AFTER a commit
  // must transform those clones too — otherwise the editor shows the new
  // position but the saved PDF keeps the old one (move/rotate "worked on
  // unedited text only"). Clones are found via the box's stable owner tag.
  function committedCloneElements(boxDiv, box) {
    var els = (state.model && state.model.page && state.model.page.elements) || [];
    var owners = {};
    var mark = function (el) { if (el && el.__jsonBoxOwner != null) owners[el.__jsonBoxOwner] = true; };
    ((box && box.lines) || []).forEach(function (line) {
      (line.runs || []).forEach(function (run) { mark(run.element); });
    });
    Array.prototype.slice.call(boxDiv.querySelectorAll("span[data-source-index]")).forEach(function (sp) {
      mark(els[Number(sp.dataset.sourceIndex)]);
    });
    (boxDiv.__jsonCommittedIndices || []).forEach(function (i) { mark(els[i]); });
    if (!Object.keys(owners).length) return [];
    return els.filter(function (el) {
      return el && !el.__jsonOmitted && el.__jsonBoxOwner != null && owners[el.__jsonBoxOwner];
    });
  }

  function textboxHasSourceRuns(boxDiv, box) {
    var found = false;
    ((box && box.lines) || []).forEach(function (line) {
      (line.runs || []).forEach(function (run) {
        if (run.element && run.element.__src) found = true;
      });
    });
    if (found) return true;
    var els = state.model.page.elements;
    Array.prototype.slice.call(boxDiv.querySelectorAll("span[data-source-index]")).forEach(function (sp) {
      var el = els[Number(sp.dataset.sourceIndex)];
      if (el && el.__src) found = true;
    });
    return found;
  }

  // Rigid rotation of a whole textbox: rotate every owned run's anchor around
  // the box centre and stamp the per-element rotation the PDF emitters
  // (addTextToStream / canvas render) understand. Pure transform — like a
  // move, it never reflows or rebuilds the text; the splice save re-emits the
  // affected draws with a rotated text matrix.
  function applyTextboxRotation(boxDiv, box, newDeg) {
    var prevDeg = Number(box.rotationDeg) || 0;
    var deltaCss = newDeg - prevDeg;
    if (!deltaCss) return;
    box.rotationDeg = newDeg;
    var pageH = Number(state.model.page.height) || 792;
    // CSS rotate is clockwise on screen; PDF matrices are counter-clockwise
    // (y-up), so the PDF angle is the negation.
    var phi = (-deltaCss * Math.PI) / 180;
    var cos = Math.cos(phi), sin = Math.sin(phi);
    // Pivot = box centre, in PDF coords (matches transform-origin 50% 50%).
    var px = (Number(box.left) || 0) + (Number(box.width) || 0) / 2;
    var py = pageH - ((Number(box.top) || 0) + (Number(box.height) || 0) / 2);
    var seen = new Set();
    var rotateEl = function (el) {
      if (!el || seen.has(el)) return;
      seen.add(el);
      var ax = Number(el.x), ay = Number(el.y);
      if (Number.isFinite(ax) && Number.isFinite(ay)) {
        var rx = ax - px, ry = ay - py;
        el.x = px + cos * rx - sin * ry;
        el.y = py + sin * rx + cos * ry;
      }
      el.rotation = (Number(el.rotation) || 0) - deltaCss;
      if (Math.abs(el.rotation) < 0.01) delete el.rotation;
    };
    (box.lines || []).forEach(function (line) {
      (line.runs || []).forEach(function (run) { rotateEl(run.element); });
    });
    var els = state.model.page.elements;
    Array.prototype.slice.call(boxDiv.querySelectorAll("span[data-source-index]")).forEach(function (sp) {
      rotateEl(els[Number(sp.dataset.sourceIndex)]);
    });
    committedCloneElements(boxDiv, box).forEach(rotateEl);
    if (!textboxHasSourceRuns(boxDiv, box)) boxDiv.dataset.changed = "1";
    markDirty();
  }

  function attachTextboxDragGrip(boxDiv, box) {
    // Selection chrome styled like a regular textbox editor (border you can
    // grab + corner handles + a rotate knob on a stem), replacing the old
    // detached side buttons. Every piece hugs or touches the box, so the
    // pointer never crosses a dead zone where :hover drops and the controls
    // vanish before they can be grabbed.
    var grip = document.createElement("div");
    grip.className = "kp-textbox-drag-grip";
    grip.title = "Drag to move";
    grip.innerHTML =
      '<div class="kp-edge kp-edge-t"></div><div class="kp-edge kp-edge-b"></div>' +
      '<div class="kp-edge kp-edge-l"></div><div class="kp-edge kp-edge-r"></div>' +
      '<div class="kp-corner kp-corner-nw"></div><div class="kp-corner kp-corner-ne"></div>' +
      '<div class="kp-corner kp-corner-sw"></div><div class="kp-corner kp-corner-se"></div>';
    grip.addEventListener("pointerdown", function (e) {
      if (e.button !== undefined && e.button !== 0 && e.pointerType !== "touch") return;
      e.preventDefault();
      e.stopPropagation();
      var layer = editContentLayer();
      if (!layer) return;
      var r = layer.getBoundingClientRect();
      var scale = layer.offsetWidth ? r.width / layer.offsetWidth : 1;
      if (!(scale > 0)) scale = 1;
      var startX = e.clientX, startY = e.clientY;
      var startLeft = parseFloat(boxDiv.style.left) || 0;
      var startTop = parseFloat(boxDiv.style.top) || 0;
      var dx = 0, dy = 0;
      var blockScroll = function (te) { te.preventDefault(); };
      var move = function (me) {
        me.preventDefault();
        dx = (me.clientX - startX) / scale;
        dy = (me.clientY - startY) / scale;
        boxDiv.style.left = (startLeft + dx) + "px";
        boxDiv.style.top = (startTop + dy) + "px";
      };
      var up = function () {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", up, true);
        window.removeEventListener("touchmove", blockScroll, { capture: true });
        applyTextboxMove(boxDiv, box, dx, dy);
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", up, true);
      window.addEventListener("touchmove", blockScroll, { passive: false, capture: true });
    });
    // Corner handles RESIZE the box (edges still move it). Width drives the
    // wrap capacity, so releasing re-wraps the text to the new width; n/w
    // corners move the box edge and keep the content anchored to it.
    Array.prototype.slice.call(grip.querySelectorAll(".kp-corner")).forEach(function (corner) {
      var isW = /kp-corner-(nw|sw)/.test(corner.className);
      var isN = /kp-corner-(nw|ne)/.test(corner.className);
      corner.addEventListener("pointerdown", function (e) {
        if (e.button !== undefined && e.button !== 0 && e.pointerType !== "touch") return;
        e.preventDefault();
        e.stopPropagation();
        var layer = editContentLayer();
        if (!layer) return;
        var r = layer.getBoundingClientRect();
        var scale = layer.offsetWidth ? r.width / layer.offsetWidth : 1;
        if (!(scale > 0)) scale = 1;
        var startX = e.clientX, startY = e.clientY;
        var startLeft = parseFloat(boxDiv.style.left) || 0;
        var startTop = parseFloat(boxDiv.style.top) || 0;
        var startW = parseFloat(boxDiv.style.width) || Number(box.width) || 40;
        var startH = parseFloat(boxDiv.style.height) || Number(box.height) || 20;
        var dx = 0, dy = 0;
        var blockScroll = function (te) { te.preventDefault(); };
        var move = function (me) {
          me.preventDefault();
          dx = (me.clientX - startX) / scale;
          dy = (me.clientY - startY) / scale;
          var w = Math.max(20, startW + (isW ? -dx : dx));
          var h = Math.max(14, startH + (isN ? -dy : dy));
          boxDiv.style.width = w + "px";
          boxDiv.style.height = h + "px";
          if (isW) boxDiv.style.left = (startLeft + (startW - w)) + "px";
          if (isN) boxDiv.style.top = (startTop + (startH - h)) + "px";
        };
        var up = function () {
          window.removeEventListener("pointermove", move, true);
          window.removeEventListener("pointerup", up, true);
          window.removeEventListener("pointercancel", up, true);
          window.removeEventListener("touchmove", blockScroll, { capture: true });
          var w = Math.max(20, startW + (isW ? -dx : dx));
          var h = Math.max(14, startH + (isN ? -dy : dy));
          var dLeft = isW ? startW - w : 0;
          var dTop = isN ? startH - h : 0;
          // Anchor the content to the moved edge, then commit the new bounds
          // and re-wrap the text to the new width.
          if (dLeft || dTop) applyTextboxMove(boxDiv, box, dLeft, dTop);
          box.width = w;
          box.height = h;
          boxDiv.style.width = w + "px";
          boxDiv.style.height = h + "px";
          try { reflowTextbox(boxDiv, box); } catch (err) { /* keep bounds even if re-wrap fails */ }
          boxDiv.dataset.changed = "1";
          if (typeof boxDiv.__jsonCommit === "function") { try { boxDiv.__jsonCommit(); } catch (err) {} }
          markDirty();
        };
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", up, true);
        window.addEventListener("pointercancel", up, true);
        window.addEventListener("touchmove", blockScroll, { passive: false, capture: true });
      });
    });
    boxDiv.appendChild(grip);
    // Rotate handle: drag in a circle around the box centre. CSS preview via
    // transform; the model transform is applied once on release.
    var rotGrip = document.createElement("div");
    rotGrip.className = "kp-textbox-rotate-grip";
    rotGrip.title = "Drag to rotate";
    // The stem doubles as the hover bridge between the box edge and the knob
    // (both are descendants, so :hover on the box never breaks on the way up).
    // Boxes near the top of the page would have the knob clipped by the page's
    // overflow:hidden — hang it below the box instead.
    rotGrip.innerHTML = '<div class="kp-rot-stem"></div><div class="kp-rot-knob"></div>';
    if ((Number(box.top) || 0) < 34) rotGrip.classList.add("kp-rot-below");
    rotGrip.addEventListener("pointerdown", function (e) {
      if (e.button !== undefined && e.button !== 0 && e.pointerType !== "touch") return;
      e.preventDefault();
      e.stopPropagation();
      var rect = boxDiv.getBoundingClientRect();
      var cx = rect.left + rect.width / 2;
      var cy = rect.top + rect.height / 2;
      var startAngle = Math.atan2(e.clientY - cy, e.clientX - cx);
      var baseDeg = Number(box.rotationDeg) || 0;
      var liveDeg = baseDeg;
      boxDiv.style.transformOrigin = "50% 50%";
      var blockScroll = function (te) { te.preventDefault(); };
      var move = function (me) {
        me.preventDefault();
        var a = Math.atan2(me.clientY - cy, me.clientX - cx);
        var deg = baseDeg + ((a - startAngle) * 180) / Math.PI;
        // Shift snaps to 15°; otherwise whole degrees.
        deg = me.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg);
        liveDeg = ((deg % 360) + 360) % 360;
        if (liveDeg > 180) liveDeg -= 360;
        boxDiv.style.transform = liveDeg ? "rotate(" + liveDeg + "deg)" : "";
      };
      var up = function () {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", up, true);
        window.removeEventListener("touchmove", blockScroll, { capture: true });
        applyTextboxRotation(boxDiv, box, liveDeg);
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", up, true);
      window.addEventListener("touchmove", blockScroll, { passive: false, capture: true });
    });
    boxDiv.appendChild(rotGrip);
    if (Number(box.rotationDeg)) {
      boxDiv.style.transformOrigin = "50% 50%";
      boxDiv.style.transform = "rotate(" + Number(box.rotationDeg) + "deg)";
    }
    // The input pipeline rebuilds the box's children on edit, dropping the
    // grips — re-attach whenever they disappear.
    new MutationObserver(function () {
      if (!grip.isConnected && boxDiv.isConnected) boxDiv.appendChild(grip);
      if (!rotGrip.isConnected && boxDiv.isConnected) boxDiv.appendChild(rotGrip);
    }).observe(boxDiv, { childList: true });
  }

  function addTextBoxAt(lx, ly) {
    if (!state.model || !state.model.page) return null;
    var layer = editContentLayer();
    if (!layer) return null;
    var pageH = Number(state.model.page.height) || 792;
    var pageW = Number(state.model.page.width) || 612;
    var fontSize = 16;
    var text = "New text";
    lx = Math.max(4, Math.min(pageW - 80, Number(lx) || 40));
    ly = Math.max(4, Math.min(pageH - fontSize * 2, Number(ly) || 40));
    var el = {
      type: "text",
      text: text,
      x: lx,
      y: pageH - ly - fontSize * 0.85,
      fontSize: fontSize,
      // Standard-14 base font: saves reference /Helvetica instead of
      // embedding anything (Arimo is its metric twin for display).
      font: "Helvetica",
      color: [0, 0, 0],
      charSpacing: 0,
      advanceWidth: text.length * fontSize * 0.52
    };
    var els = state.model.page.elements;
    els.push(el); // append only — the array is index-referenced, never spliced
    var idx = els.length - 1;
    var box = {
      left: lx - 2,
      top: ly - 2,
      width: el.advanceWidth + 12,
      height: fontSize * 1.5,
      lines: [{
        y: el.y,
        top: ly,
        left: lx,
        height: fontSize * 1.25,
        alignment: "left",
        runs: [{ element: el, sourceIndex: idx, x: lx }]
      }]
    };
    var boxDiv = document.createElement("div");
    boxDiv.className = "json-edit-textbox";
    boxDiv.style.left = box.left + "px";
    boxDiv.style.top = box.top + "px";
    boxDiv.style.width = box.width + "px";
    boxDiv.style.height = box.height + "px";
    var lineDiv = document.createElement("div");
    lineDiv.className = "json-edit-line";
    lineDiv.dataset.lineY = String(el.y);
    lineDiv.dataset.lineLeft = String(lx);
    lineDiv.dataset.lineAdvance = String(fontSize * 1.25);
    lineDiv.style.left = (lx - box.left) + "px";
    lineDiv.style.top = (ly - box.top) + "px";
    lineDiv.style.height = box.lines[0].height + "px";
    var span = document.createElement("span");
    span.dataset.sourceIndex = String(idx);
    span.style.left = "0px";
    span.style.fontFamily = '"Arimo", Arial, sans-serif';
    span.style.fontSize = fontSize + "px";
    span.style.fontWeight = "normal";
    span.style.fontStyle = "normal";
    span.style.color = "#000";
    span.style.letterSpacing = "0px";
    span.textContent = text;
    lineDiv.appendChild(span);
    boxDiv.appendChild(lineDiv);
    boxDiv.addEventListener("mousedown", function (event) {
      activateTextbox(boxDiv, box, event);
      startManualDragSelection(boxDiv, event);
    });
    boxDiv.__jsonCommit = function () { commitTextbox(boxDiv, box); };
    // A brand-new box has no original PDF operators: it must always go through
    // the commit->clone path on save.
    boxDiv.dataset.changed = "1";
    attachTextboxDragGrip(boxDiv, box);
    layer.appendChild(boxDiv);
    markDirty();
    activateTextbox(boxDiv, box);
    // Select the placeholder so typing replaces it immediately.
    try {
      var range = document.createRange();
      range.selectNodeContents(span);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) {}
    return boxDiv;
  }

  // One-shot placement: crosshair over the page, next click/tap drops the box.
  function addTextBoxInteractive() {
    var layer = editContentLayer();
    if (!layer) return false;
    var pageEl = state.pageDiv.querySelector(".json-edit-page");
    if (!pageEl) return false;
    if (state.__addTextArm) return true; // already armed
    state.__addTextArm = true;
    var prevCursor = pageEl.style.cursor;
    pageEl.style.cursor = "crosshair";
    var cleanup = function () {
      state.__addTextArm = false;
      pageEl.style.cursor = prevCursor;
      pageEl.removeEventListener("pointerdown", place, true);
      document.removeEventListener("keydown", onKey, true);
    };
    var place = function (e) {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
      var p = editPageLocalPoint(e.clientX, e.clientY);
      if (p) addTextBoxAt(p.x, p.y);
    };
    var onKey = function (e) {
      if (e.key === "Escape") { e.preventDefault(); cleanup(); }
    };
    pageEl.addEventListener("pointerdown", place, true);
    document.addEventListener("keydown", onKey, true);
    return true;
  }

  function addImageFromFile() {
    if (!state.model || !state.model.page) return false;
    var layer = editContentLayer();
    if (!layer) return false;
    var input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.style.display = "none";
    input.addEventListener("change", function () {
      var file = input.files && input.files[0];
      if (!file) { input.remove(); return; }
      var reader = new FileReader();
      reader.onload = function () {
        var dataUrl = String(reader.result || "");
        input.remove();
        if (!dataUrl) return;
        var probe = new Image();
        probe.onload = function () {
          var pageW = Number(state.model.page.width) || 612;
          var pageH = Number(state.model.page.height) || 792;
          var natW = probe.naturalWidth || 200;
          var natH = probe.naturalHeight || 200;
          var w = Math.min(natW, pageW * 0.5);
          var h = w * (natH / natW);
          if (h > pageH * 0.5) { h = pageH * 0.5; w = h * (natW / natH); }
          var el = {
            type: "image",
            data: dataUrl,
            x: (pageW - w) / 2,
            y: pageH - ((pageH - h) / 2) - h, // centered, PDF bottom-left origin
            width: w,
            height: h,
            __imageEdited: true
          };
          var els = state.model.page.elements;
          els.push(el); // append only, never splice
          var idx = els.length - 1;
          var wrap = buildImageOverlay(el, idx, state.model);
          layer.appendChild(wrap);
          selectImageOverlay(wrap);
          markBoxFormattingChanged();
          markDirty();
        };
        probe.src = dataUrl;
      };
      reader.readAsDataURL(file);
    });
    document.body.appendChild(input);
    input.click();
    return true;
  }

  // "#rrggbb" -> a PDF "r g b" operand (each 0..1). null on a bad value.
  function hexToPdfRgb(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    var n = parseInt(m[1], 16);
    var r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
    return r.toFixed(4) + " " + g.toFixed(4) + " " + b.toFixed(4);
  }

  function hexToRgbArray(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  // Fill the current PDF page with a solid background colour. Stored on the page
  // model as __bgColor and baked in at save by PREPENDING a fill rectangle to the
  // page content stream (so it sits BEHIND the original text/graphics — which
  // almost never paint their own page background). Pass null/"" to clear it.
  function updatePageBackgroundPreview(color, targetPage) {
    var pageEl = targetPage || (state.pageDiv && state.pageDiv.querySelector && state.pageDiv.querySelector(".json-edit-page"));
    if (!pageEl) return;
    var preview = pageEl.querySelector(".json-edit-page-background");
    if (!color) {
      if (preview) preview.remove();
      return;
    }
    if (!preview) {
      preview = document.createElement("div");
      preview.className = "json-edit-page-background";
      // Keep the tint above the page raster but below all editable content.
      // Multiply mirrors the PDF save path: white areas become the selected
      // colour while existing dark text and graphics remain visible.
      var background = pageEl.querySelector(".json-edit-background");
      if (background && background.nextSibling) pageEl.insertBefore(preview, background.nextSibling);
      else if (background) pageEl.appendChild(preview);
      else pageEl.insertBefore(preview, pageEl.firstChild);
    }
    preview.style.backgroundColor = String(color);
  }

  async function setPageBackgroundColor(color) {
    // Target the page the user is LOOKING AT, not whatever page was last active.
    // enter() re-syncs state.model to the viewport page (currentPageIndex); when
    // edit mode is already on, __pdfSetEditModeActive skips enter(), so the
    // active model could otherwise be a different page and the colour would land
    // on the wrong one (the reported "nothing changed").
    try { await enter(); } catch (_) {}
    if (!state.model || !state.model.page) return false;
    var rgb = color ? hexToPdfRgb(color) : null;
    state.model.page.__bgColor = rgb ? color : null;
    // A rendered PDF canvas is normally opaque white. Painting behind that
    // canvas (the old destination-over implementation) can never be seen, even
    // on a blank page. Use a dedicated multiply layer above the raster instead.
    try { updatePageBackgroundPreview(rgb ? color : null); } catch (_) { /* preview is best-effort */ }
    markBoxFormattingChanged();
    markDirty();
    return true;
  }

  // Place a signature (a PNG data-URL from the draw pad / upload) as a movable,
  // resizable image on the current page. Reuses the image machinery, so it
  // drags/resizes and bakes into the saved PDF (alpha -> SMask) like any image.
  function addSignature(dataUrl) {
    if (!state.model || !state.model.page || !dataUrl) return false;
    var layer = editContentLayer();
    if (!layer) return false;
    var probe = new Image();
    probe.onload = function () {
      var pageW = Number(state.model.page.width) || 612;
      var pageH = Number(state.model.page.height) || 792;
      var natW = probe.naturalWidth || 300;
      var natH = probe.naturalHeight || 120;
      // Signatures read best fairly small — target ~35% of the page width.
      var w = Math.min(natW, pageW * 0.35);
      var h = w * (natH / natW);
      if (h > pageH * 0.4) { h = pageH * 0.4; w = h * (natW / natH); }
      var el = {
        type: "image",
        data: dataUrl,
        x: (pageW - w) / 2,
        y: pageH - ((pageH - h) / 2) - h, // centered, PDF bottom-left origin
        width: w,
        height: h,
        __imageEdited: true,
        __signature: true
      };
      var els = state.model.page.elements;
      els.push(el); // append only, never splice
      var idx = els.length - 1;
      var wrap = buildImageOverlay(el, idx, state.model);
      layer.appendChild(wrap);
      selectImageOverlay(wrap);
      markBoxFormattingChanged();
      markDirty();
    };
    probe.src = dataUrl;
    return true;
  }

  function replaceImageOverlay(wrap) {
    if (!wrap.__jsonImageElement) return;
    var input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.style.display = "none";
    input.addEventListener("change", function () {
      var file = input.files && input.files[0];
      if (!file) { input.remove(); return; }
      var reader = new FileReader();
      reader.onload = function () {
        var dataUrl = String(reader.result || "");
        if (dataUrl) {
          // Keep the file's own encoding (PNG retains its alpha channel; the
          // save path turns alpha into a PDF SMask).
          wrap.__jsonImageElement.data = dataUrl;
          wrap.__jsonImageElement.__imageEdited = true;
          var img = wrap.querySelector("img.json-edit-image");
          if (img) img.src = dataUrl;
          markBoxFormattingChanged();
          markDirty();
        }
        input.remove();
      };
      reader.readAsDataURL(file);
    });
    document.body.appendChild(input);
    input.click();
  }

  function deleteSelectedImage() {
    var wrap = state.selectedImage;
    if (!wrap || !wrap.__jsonImageElement) return false;
    wrap.__jsonImageElement.__jsonOmitted = true;
    wrap.remove();
    state.selectedImage = null;
    markBoxFormattingChanged();
    markDirty();
    return true;
  }

  // ===== Z-order (bring to front / forward / backward / send to back) =====
  // Paint order in the exported PDF follows the element array, but the array
  // itself must NEVER be re-ordered: DOM spans (dataset.sourceIndex), image
  // wraps (__jsonImageSourceIndex), box.lines run.sourceIndex and each div's
  // __jsonCommittedIndices all reference elements BY ARRAY INDEX, and a splice
  // silently corrupts every one of them (stale runs re-appearing in saves).
  // Instead each element can carry a fractional __zOrder paint key (default =
  // its array index); the export path sorts a COPY by that key.
  function paintKey(el, index) {
    return (el && el.__zOrder != null && Number.isFinite(Number(el.__zOrder)))
      ? Number(el.__zOrder) : index;
  }

  function paintOrderedElements() {
    var els = (state.model && state.model.page && state.model.page.elements) || [];
    return els.map(function (el, i) { return { el: el, k: paintKey(el, i), i: i }; })
      .sort(function (a, b) { return (a.k - b.k) || (a.i - b.i); });
  }

  // Live visual feedback: equal-z siblings paint in DOM order, so sort the
  // wraps' DOM positions by paint order. Textboxes are a flat z-index 2
  // layer, so an image painting after every live text element is lifted
  // above that layer (z 3) — otherwise "Bring to Front" is invisible until
  // save.
  function syncImageWrapDomOrder() {
    var order = paintOrderedElements();
    var rank = new Map();
    order.forEach(function (p, r) { rank.set(p.el, r); });
    var root = state.pageDiv || document;
    var wraps = Array.prototype.slice.call(root.querySelectorAll(".json-edit-image-wrap"));
    if (!wraps.length) return;
    wraps.sort(function (a, b) {
      return (rank.get(a.__jsonImageElement) || 0) - (rank.get(b.__jsonImageElement) || 0);
    });
    for (var i = wraps.length - 2; i >= 0; i--) {
      if (wraps[i].parentNode && wraps[i + 1].parentNode === wraps[i].parentNode) {
        wraps[i].parentNode.insertBefore(wraps[i], wraps[i + 1]);
      }
    }
    var lastTextRank = -1;
    order.forEach(function (p, r) {
      if (p.el && p.el.type === "text" && !p.el.__jsonOmitted) lastTextRank = r;
    });
    wraps.forEach(function (w) {
      if (!w.__jsonImageElement || w.__jsonImageLocked) return;
      var z = (rank.get(w.__jsonImageElement) || 0) > lastTextRank ? "3" : "1";
      w.__jsonBaseZ = z;
      if (w !== state.selectedImage) w.style.zIndex = z;
    });
  }

  function reorderSelectedImage(dir) {
    var wrap = state.selectedImage;
    if (!wrap || !wrap.__jsonImageElement || !state.model) return false;
    var el = wrap.__jsonImageElement;
    var order = paintOrderedElements();
    var pos = -1;
    order.forEach(function (p, r) { if (p.el === el) pos = r; });
    if (pos < 0) return false;
    var newKey = null;
    if (dir === "front") {
      if (pos === order.length - 1) return false;
      newKey = order[order.length - 1].k + 1;
    } else if (dir === "back") {
      if (pos === 0) return false;
      newKey = order[0].k - 1;
    } else if (dir === "forward") {
      if (pos >= order.length - 1) return false;
      var nextK = order[pos + 1].k;
      newKey = (pos + 2 < order.length) ? (nextK + order[pos + 2].k) / 2 : nextK + 1;
    } else if (dir === "backward") {
      if (pos <= 0) return false;
      var prevK = order[pos - 1].k;
      newKey = (pos - 2 >= 0) ? (prevK + order[pos - 2].k) / 2 : prevK - 1;
    } else {
      return false;
    }
    el.__zOrder = newKey;
    syncImageWrapDomOrder();
    el.__imageEdited = true;
    markBoxFormattingChanged();
    markDirty();
    return true;
  }

  function buildImageOverlay(element, sourceIndex, model) {
    var ph = imagePageHeight(model);
    var wrap = document.createElement("div");
    wrap.className = "json-edit-image-wrap";
    wrap.style.left = Number(element.x) + "px";
    wrap.style.top = (ph - Number(element.y) - Number(element.height)) + "px";
    wrap.style.width = Number(element.width) + "px";
    wrap.style.height = Number(element.height) + "px";
    wrap.__jsonImageElement = element;
    wrap.__jsonImageSourceIndex = sourceIndex;
    wrap.__jsonImageModel = model;

    var img = document.createElement("img");
    img.className = "json-edit-image";
    img.src = element.data;
    img.draggable = false;
    wrap.appendChild(img);

    // A full-page background image is locked: it paints but takes no pointer
    // input, so clicks fall through to the text/cells above it and it can't be
    // selected, dragged, resized or replaced.
    if (isBackgroundImage(element, model)) {
      wrap.classList.add("locked");
      wrap.style.pointerEvents = "none";
      wrap.style.cursor = "default";
      wrap.__jsonImageLocked = true;
      return wrap;
    }

    ["nw", "ne", "sw", "se"].forEach(function (corner) {
      var h = document.createElement("div");
      h.className = "json-edit-image-handle " + corner;
      h.dataset.corner = corner;
      wrap.appendChild(h);
    });

    // Delete button (shown when the image is selected) — the keyboard Delete
    // already removed images, but there was no on-screen control, so only
    // textboxes had a visible delete. Sits just above the top-right corner.
    var del = document.createElement("div");
    del.className = "json-edit-image-delete";
    del.title = "Delete image";
    del.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" stroke="currentColor" fill="none" stroke-width="2.2" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg>';
    del.addEventListener("pointerdown", function (event) {
      event.preventDefault();
      event.stopPropagation();
      selectImageOverlay(wrap);
      deleteSelectedImage();
    });
    wrap.appendChild(del);

    wrap.addEventListener("mousedown", function (e) { e.stopPropagation(); });
    wrap.addEventListener("pointerdown", function (event) {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      selectImageOverlay(wrap);
      var corner = event.target && event.target.classList
        && event.target.classList.contains("json-edit-image-handle")
        ? event.target.dataset.corner : null;
      startImageDrag(wrap, event, corner);
    });
    wrap.addEventListener("dblclick", function (event) {
      event.preventDefault();
      event.stopPropagation();
      replaceImageOverlay(wrap);
    });
    return wrap;
  }

  // Relative luminance (0 = black, 1 = white) of a PDF colour array.
  function elementColorLuminance(c) {
    if (!Array.isArray(c) || !c.length) return 0;
    if (c.length === 1) return Math.min(1, Math.max(0, Number(c[0]) || 0));
    if (c.length >= 4) { // CMYK -> approximate
      var k = Number(c[3]) || 0;
      var r = (1 - (Number(c[0]) || 0)) * (1 - k);
      var g = (1 - (Number(c[1]) || 0)) * (1 - k);
      var b = (1 - (Number(c[2]) || 0)) * (1 - k);
      return 0.299 * r + 0.587 * g + 0.114 * b;
    }
    return 0.299 * (Number(c[0]) || 0) + 0.587 * (Number(c[1]) || 0) + 0.114 * (Number(c[2]) || 0);
  }

  // Emboss/shadow headers draw the same text 2-3 times, stacked with a sub-pixel
  // offset in different shades. On a canvas those copies anti-alias into one
  // crisp bevelled glyph; rendered as separate DOM glyphs they instead look
  // doubled ("QQUUAALLIITTYY"). For the editing view we keep only the darkest
  // copy of each overlapping stack and hide the lighter highlight copies, so the
  // text reads as clean single letters. All copies stay in the model, so the
  // emboss is fully preserved when the PDF is saved.
  function computeEmbossHideSet(elements) {
    var hide = new Set();
    if (!Array.isArray(elements)) return hide;
    var buckets = new Map();
    for (var i = 0; i < elements.length; i++) {
      var e = elements[i];
      // Omitted elements never render — but after a commit every live element
      // has an omitted twin at the SAME x/y with the SAME text. Including them
      // here paired each twin set and hid the LIVE copy (clones sit at later
      // indices), so rebuilding from an undo snapshot blanked the whole page
      // except the box being edited.
      if (!e || e.__jsonOmitted || !e.text || !e.text.trim()) continue;
      var key = e.text + "|" + Math.round((Number(e.fontSize) || 0) * 2);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(i);
    }
    buckets.forEach(function (idxs) {
      if (idxs.length < 2) return;
      idxs.forEach(function (ia) {
        var ea = elements[ia];
        var la = elementColorLuminance(ea.color);
        for (var b = 0; b < idxs.length; b++) {
          var ib = idxs[b];
          if (ib === ia) continue;
          var eb = elements[ib];
          if (Math.abs((Number(ea.x) || 0) - (Number(eb.x) || 0)) < 1.5 &&
              Math.abs((Number(ea.y) || 0) - (Number(eb.y) || 0)) < 1.5) {
            var lb = elementColorLuminance(eb.color);
            // Hide this copy if an overlapping twin is darker (or equally dark
            // but earlier, so exactly one of a set survives).
            if (lb < la || (lb === la && ib < ia)) { hide.add(ia); break; }
          }
        }
      });
    });
    return hide;
  }

  // ─── Pristine textbox overlays (hosted release only) ───
  // In the release build, edit mode keeps each textbox looking EXACTLY like
  // view mode: the view canvas is snapshotted before the edit DOM replaces it,
  // and every textbox gets a cropped raster of its original pixels on top of
  // the (re-typeset) editable text. The overlay is removed the moment the box
  // is activated for editing, revealing the live text underneath.
  function captureViewSnapshot(pageDiv) {
    state.__viewSnapshotCanvas = null;
    if (typeof window === "undefined" || window.__KEYPDF_HOSTED !== true) return;
    try {
      if (!pageDiv || pageDiv.querySelector(".json-edit-page")) return; // already edit DOM
      var vc = pageDiv.querySelector("canvas");
      // Released off-screen canvases are parked at 1x1 — nothing to snapshot.
      if (!vc || vc.width < 8 || vc.height < 8) return;
      var sc = document.createElement("canvas");
      sc.width = vc.width;
      sc.height = vc.height;
      sc.getContext("2d").drawImage(vc, 0, 0);
      state.__viewSnapshotCanvas = sc;
    } catch (_) { state.__viewSnapshotCanvas = null; }
  }

  function attachPristineOverlay(boxDiv, box, dispW, dispH, backgroundCanvas) {
    try {
      // Touch/mobile: skip the raster snapshot overlay and keep the live,
      // re-rendered editable text (.json-edit-line) visible instead. The
      // per-textbox snapshot canvases blow mobile browsers' canvas-memory budget,
      // which blanks large ones (e.g. a whole reflowing paragraph) to black; the
      // alpha-key below then treats black-vs-page as ink and keeps it opaque —
      // painting a black box over the text. Without the overlay,
      // data-pristine-overlay stays unset so the real text of the box shows.
      if (typeof window !== "undefined" && window.matchMedia &&
          window.matchMedia("(pointer: coarse)").matches) return;
      var snap = state.__viewSnapshotCanvas;
      if (!snap || !dispW || !dispH) return;
      var sx = snap.width / dispW, sy = snap.height / dispH;
      var pad = 2; // descenders/italics overhang the box rect slightly
      var l = Math.max(0, box.left - pad);
      var t = Math.max(0, box.top - pad);
      var w = Math.min(dispW, box.left + box.width + pad) - l;
      var h = Math.min(dispH, box.top + box.height + pad) - t;
      if (w <= 0 || h <= 0) return;
      var cv = document.createElement("canvas");
      cv.width = Math.max(1, Math.round(w * sx));
      cv.height = Math.max(1, Math.round(h * sy));
      cv.className = "json-edit-pristine-overlay";
      cv.style.position = "absolute";
      cv.style.left = (l - box.left) + "px";
      cv.style.top = (t - box.top) + "px";
      cv.style.width = w + "px";
      cv.style.height = h + "px";
      cv.style.pointerEvents = "none";
      cv.style.zIndex = "6";
      var ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(snap, l * sx, t * sy, w * sx, h * sy, 0, 0, cv.width, cv.height);
      // Knock the page background out of the crop: the background canvas is the
      // page render WITHOUT the editable text, so any pixel where the snapshot
      // matches it is background, not text ink. An opaque crop carries the page
      // background along and covers a neighbouring/overlapping box's live text
      // — edited text visually "sank under" the adjacent overlays. Alpha ramps
      // from 0 (identical) to 255 so anti-aliased glyph edges stay smooth.
      if (backgroundCanvas && backgroundCanvas.width > 1 && backgroundCanvas.height > 1) {
        var bg = document.createElement("canvas");
        bg.width = cv.width;
        bg.height = cv.height;
        var bctx = bg.getContext("2d", { willReadFrequently: true });
        var bsx = backgroundCanvas.width / dispW, bsy = backgroundCanvas.height / dispH;
        bctx.drawImage(backgroundCanvas, l * bsx, t * bsy, w * bsx, h * bsy, 0, 0, cv.width, cv.height);
        var snapData = ctx.getImageData(0, 0, cv.width, cv.height);
        var bgData = bctx.getImageData(0, 0, cv.width, cv.height);
        var sd = snapData.data, bd = bgData.data;
        for (var p = 0; p < sd.length; p += 4) {
          var d = Math.abs(sd[p] - bd[p]) + Math.abs(sd[p + 1] - bd[p + 1]) + Math.abs(sd[p + 2] - bd[p + 2]);
          if (d < 24) sd[p + 3] = 0;
          else if (d < 96) sd[p + 3] = Math.min(sd[p + 3], Math.round(255 * (d - 24) / 72));
        }
        ctx.putImageData(snapData, 0, 0);
      }
      boxDiv.appendChild(cv);
      boxDiv.dataset.pristineOverlay = "1";
    } catch (_) {}
  }

  function removePristineOverlay(boxDiv) {
    if (!boxDiv || boxDiv.dataset.pristineOverlay !== "1") return;
    delete boxDiv.dataset.pristineOverlay;
    var ov = boxDiv.querySelector(".json-edit-pristine-overlay");
    if (ov) ov.remove();
  }

  function buildEditablePage(model, backgroundCanvas) {
    var embossHide = computeEmbossHideSet(model.page.elements);
    var page = document.createElement("div");
    page.className = "json-edit-page";
    // /Rotate is a display rotation. The page model + elements remain in unrotated
    // user space; for 90/270 the outer page box is dimension-swapped (landscape)
    // and the editable content is placed in an unrotated "rotor" that a single CSS
    // transform rotates into place. This keeps element coords (and therefore save)
    // unrotated while the layer lines up with the rotated background render.
    var rot = (((Number(model.page.rotation) || 0) % 360) + 360) % 360;
    var rotSwap = rot === 90 || rot === 270;
    var pw = Number(model.page.width) || 0;
    var ph = Number(model.page.height) || 0;
    var dispW = rotSwap ? ph : pw;
    var dispH = rotSwap ? pw : ph;
    page.style.width = dispW + "px";
    page.style.height = dispH + "px";
    if (backgroundCanvas) {
      // The background render already has /Rotate baked in, so it is sized to the
      // (display) outer box and NOT placed inside the rotor.
      backgroundCanvas.className = "json-edit-background";
      backgroundCanvas.style.left = "0px";
      backgroundCanvas.style.top = "0px";
      backgroundCanvas.style.width = dispW + "px";
      backgroundCanvas.style.height = dispH + "px";
      page.appendChild(backgroundCanvas);
    }
    if (model.page.__bgColor) updatePageBackgroundPreview(model.page.__bgColor, page);
    // contentLayer is where textboxes/images go. For rotated pages it is the rotor
    // (unrotated coord space) transformed into the display box.
    var contentLayer = page;
    if (rot) {
      var rotor = document.createElement("div");
      rotor.className = "json-edit-rotor";
      rotor.style.width = pw + "px";
      rotor.style.height = ph + "px";
      rotor.style.transformOrigin = "0 0";
      if (rot === 90) rotor.style.transform = "translate(" + ph + "px,0) rotate(90deg)";
      else if (rot === 180) rotor.style.transform = "translate(" + pw + "px," + ph + "px) rotate(180deg)";
      else if (rot === 270) rotor.style.transform = "translate(0," + pw + "px) rotate(-90deg)";
      page.appendChild(rotor);
      contentLayer = rotor;
    }
    if (typeof window !== "undefined" && window.__pdfDbgAlign) window.__pdfDbgModel = model;
    // Table grids are detected from the raw lines BEFORE paragraph/textbox
    // grouping (which would otherwise collapse a table's rows into one reflow
    // box). Their source lines are excluded from the normal textbox flow and
    // rendered as a real editable grid (renderTableGrid) instead.
    var allModelLines = groupLines(model);
    var detectedGrids = detectTableGrids(model, allModelLines);
    state.__tableGrids = detectedGrids;
    var consumedByTable = new Set();
    detectedGrids.forEach(function (g) { (g.lines || []).forEach(function (l) { consumedByTable.add(l); }); });
    var flowLines = consumedByTable.size
      ? allModelLines.filter(function (l) { return !consumedByTable.has(l); })
      : allModelLines;
    var boxes = mergeNestedTextboxes(textboxesFor(flowLines, model.page.width, model.page.height));
    // A single-line textbox has no inter-line spacing, so its line height is
    // meaningless — pin it to 1 (single spacing) at detection. Otherwise it
    // inherits whatever paragraph line-height the run carried from extraction
    // (e.g. 1.15), which showed a misleading value in the panel and, worse,
    // spaced a second line wrong the moment the user pressed Enter.
    boxes.forEach(function (box) {
      if (!box || !Array.isArray(box.lines) || box.lines.length !== 1) return;
      (box.lines[0].runs || []).forEach(function (run) {
        if (run && run.element) run.element.lineHeight = 1;
      });
    });
    // Turn each detected table cell into its own editable box so it reuses the
    // full textbox edit/commit/save lifecycle; tag it with its grid position for
    // borders and Tab navigation. Empty cells get a placeholder box so the grid
    // stays rectangular and every cell is clickable.
    detectedGrids.forEach(function (grid, gridIndex) {
      grid.__cellBoxes = [];
      // Row band boundaries: split the inter-row gaps at their midpoints so each
      // cell fills its full row height (no empty strips between rows).
      var bandTop = [];
      var bandBottom = [];
      grid.rows.forEach(function (rowEntry, r) {
        var line = rowEntry.line;
        var lineTop = Number(line.top) || 0;
        var lineBottom = lineTop + (Number(line.height) || grid.medianFont * 1.18);
        if (r === 0) {
          bandTop[r] = grid.top;
        } else {
          var prevBottom = (Number(grid.rows[r - 1].line.top) || 0) + (Number(grid.rows[r - 1].line.height) || grid.medianFont * 1.18);
          var mid = (prevBottom + lineTop) * 0.5;
          bandTop[r] = mid;
          bandBottom[r - 1] = mid;
        }
        bandBottom[r] = lineBottom; // overwritten for non-last rows above
      });
      bandBottom[grid.rows.length - 1] = grid.bottom;
      grid.__bandTop = bandTop;
      grid.__bandBottom = bandBottom;
      grid.rows.forEach(function (rowEntry, r) {
        var line = rowEntry.line;
        var bTop = bandTop[r];
        var bHeight = Math.max(grid.medianFont, bandBottom[r] - bandTop[r]);
        var lineTopInBand = Number(line.top) || bTop;
        rowEntry.cols.forEach(function (cell, c) {
          var colLeft = grid.edges[c];
          var colRight = grid.edges[c + 1];
          var runs = cell.runs || [];
          var cellWidth = Math.max(2, colRight - colLeft - 4);
          // Text line height for stacking wrapped sub-lines. For a lattice grid
          // line.height is the whole row-BAND height, so it must NOT be used to
          // step between sub-lines (that pushes line 2 a full band down, into the
          // row below). Use the font line height instead.
          var lineH = grid.__lattice
            ? grid.medianFont * 1.18
            : (Number(line.height) || grid.medianFont * 1.18);
          var cellLines;
          // Lattice cells can hold text wrapped across several baselines (one
          // grid row spans multiple physical lines). Stack those as separate
          // sub-lines so they don't render on top of each other. The geometric
          // path keeps its single-line cell (one physical line per row).
          if (grid.__lattice && runs.length) {
            var sub = [];
            runs.forEach(function (run) {
              var ey = Number(run.element && run.element.y);
              if (!Number.isFinite(ey)) ey = 0;
              var g = null;
              for (var si = 0; si < sub.length; si++) { if (Math.abs(sub[si].y - ey) <= grid.medianFont * 0.6) { g = sub[si]; break; } }
              if (!g) { g = { y: ey, runs: [] }; sub.push(g); }
              g.runs.push(run);
            });
            sub.sort(function (a, b) { return b.y - a.y; }); // higher model-y first (visually top)
            cellLines = sub.map(function (g, gi) {
              return {
                // Use the sub-line's OWN text baseline (its runs' original
                // element.y), not the row-BAND top (line.y). dataset.lineY drives
                // commit (element.y = lineY); using the band top rewrote an edited
                // cell's runs to the band top so the saved text sat higher than the
                // untouched cells, even though edit mode (which renders from `top`
                // + element.y) looked correct.
                y: Number.isFinite(g.y) ? g.y : line.y,
                left: Math.min.apply(null, g.runs.map(function (run) { return runBoundsForTable(run, model).left; })),
                top: bTop + 2 + gi * lineH,
                width: cellWidth,
                height: lineH,
                runs: g.runs,
                text: joinRunsWithGaps(g.runs, model),
                alignment: "left"
              };
            });
          } else {
            cellLines = [{
              y: line.y,
              left: runs.length ? Math.min.apply(null, runs.map(function (run) { return runBoundsForTable(run, model).left; })) : colLeft + 2,
              top: lineTopInBand,
              width: cellWidth,
              height: lineH,
              runs: runs,
              text: cell.text || "",
              alignment: "left"
            }];
          }
          var box = {
            left: colLeft,
            top: bTop,
            width: Math.max(4, colRight - colLeft),
            height: bHeight,
            lines: cellLines,
            __tableCell: { gridIndex: gridIndex, row: r, col: c }
          };
          grid.__cellBoxes.push(box);
          boxes.push(box);
        });
      });
    });
    // Frozen view pixels must not include a movable image: after a drag or
    // resize the frozen copy would stay behind as a ghost. Boxes overlapping
    // such an image keep live rendering instead of a pristine overlay.
    var pristineImageRects = [];
    if (typeof window !== "undefined" && window.__KEYPDF_HOSTED === true && !rot && state.__viewSnapshotCanvas) {
      var ihp = imagePageHeight(model);
      (model.page.elements || []).forEach(function (el) {
        if (!el || el.__jsonOmitted || el.type !== "image" || typeof el.data !== "string") return;
        if (isBackgroundImage(el, model)) return;
        pristineImageRects.push({
          left: Number(el.x) || 0,
          top: ihp - (Number(el.y) || 0) - (Number(el.height) || 0),
          width: Number(el.width) || 0,
          height: Number(el.height) || 0
        });
      });
    }
    function boxIntersectsMovableImage(b) {
      var pad = 2; // overlay crop pad — a touching image still bleeds in
      for (var i = 0; i < pristineImageRects.length; i++) {
        var r = pristineImageRects[i];
        if (b.left - pad < r.left + r.width && b.left + b.width + pad > r.left &&
            b.top - pad < r.top + r.height && b.top + b.height + pad > r.top) return true;
      }
      return false;
    }
    boxes.forEach(function (box) {
      var boxDiv = document.createElement("div");
      boxDiv.className = "json-edit-textbox";
      boxDiv.style.left = box.left + "px";
      boxDiv.style.top = box.top + "px";
      boxDiv.style.width = box.width + "px";
      boxDiv.style.height = box.height + "px";
      if (box.__tableCell) {
        boxDiv.classList.add("json-edit-table-cell");
        boxDiv.dataset.tableGrid = String(box.__tableCell.gridIndex);
        boxDiv.dataset.tableRow = String(box.__tableCell.row);
        boxDiv.dataset.tableCol = String(box.__tableCell.col);
        box.__boxDiv = boxDiv;
      }
      // OCR boxes are "pinned": every character is mapped to its exact image x,
      // so edits must stay local (no line repack/reflow) — see the input handler.
      var ocrIndices = [];
      box.lines.forEach(function (l) {
        (l.runs || []).forEach(function (r) {
          if (r.element && r.element.__ocr) ocrIndices.push(r.sourceIndex);
        });
      });
      if (ocrIndices.length) {
        boxDiv.dataset.ocr = "1";
        // Remember every OCR glyph index in this box so the input handler can tell
        // which characters were DELETED (their span is gone from the DOM) and
        // white them off the scan — a native backspace removes the one-char span
        // before "input" fires, so a current-span scan alone would miss it.
        boxDiv.__ocrIndices = ocrIndices;
      }
      // Hosted release: keep the box pixel-identical to view mode until the
      // user actually edits it (OCR boxes already do their own lazy reveal;
      // rotated pages skip — the snapshot is in display space, boxes are not).
      if (typeof window !== "undefined" && window.__KEYPDF_HOSTED === true &&
          !rot && !ocrIndices.length && state.__viewSnapshotCanvas &&
          !boxIntersectsMovableImage(box)) {
        attachPristineOverlay(boxDiv, box, dispW, dispH, backgroundCanvas);
      }
      box.lines.forEach(function (line, index) {
        var lineDiv = document.createElement("div");
        var layoutLeft = lineLayoutLeftForBox(line, box);
        lineDiv.className = "json-edit-line";
        lineDiv.dataset.lineY = String(line.y);
        lineDiv.dataset.lineLeft = String(layoutLeft);
        lineDiv.dataset.lineAdvance = String(index && line.top - box.lines[index - 1].top || line.height * 1.18);
        lineDiv.style.left = (layoutLeft - box.left) + "px";
        lineDiv.style.top = (line.top - box.top) + "px";
        lineDiv.style.height = line.height + "px";
        line.runs.forEach(function (run) {
          // Redundant emboss/shadow copy: don't create a DOM span at all. A
          // hidden (display:none) span has zero offsetWidth, which corrupts the
          // inter-run gap measurement on edit (captureLineNaturalGaps) and blows
          // character spacing up. Omitting it keeps layout correct; the copy
          // stays in the model so unedited headers still save with the full
          // emboss (an edited header commits only its visible dark copy).
          if (embossHide.has(run.sourceIndex)) return;
          var span = document.createElement("span");
          var element = run.element;
          span.dataset.sourceIndex = String(run.sourceIndex);
          span.style.left = (run.x - layoutLeft) + "px";
          span.style.fontFamily = editorFontFamilyStack(model, element);
          span.style.fontSize = (Number(element.fontSize) || 12) + "px";
          span.style.fontWeight = renderFontWeight(model, element);
          span.style.fontStyle = renderFontStyle(model, element);
          if (element.__ocr) {
            // OCR text is an INVISIBLE hit-testing layer over the untouched scan.
            // It only becomes visible (in its detected ink colour) for a character
            // the user actually edits — see the pinned OCR input handler.
            span.dataset.ocrColor = colorHex(element.color);
            span.style.color = "transparent";
            // Self-truing baseline: the traced scan-font's ascent metric is the
            // MAX ink-top across its glyphs, so one tall outlier drops every
            // rendered baseline (glyphs sat ~40% low on the scan). Instead of
            // trusting the font, measure where this font+size actually puts its
            // baseline and offset the span so it lands on the SCANNED baseline
            // (element.y). Re-trued after async font load — see ocrTrueSpanBaseline.
            span.dataset.ocrBaseline = String(
              Math.round(((Number(model.page.height) || 0) - (Number(element.y) || 0) - line.top) * 100) / 100
            );
            ocrTrueSpanBaseline(span);
          } else {
            span.style.color = editorTextColorCss(element, backgroundCanvas, model);
          }
          span.style.textDecoration = element.textDecoration || "none";
          span.style.letterSpacing = (Number(element.charSpacing) || 0) + "px";
          // Anchored highlight: the run's own background IS the highlight, so it
          // moves, reflows and deletes with the text (see importHighlightsIntoModel).
          if (element.__hlColor) {
            span.style.background = highlightCssColor(element.__hlColor, element.__hlOpacity);
            span.style.borderRadius = "1px";
          }
          span.textContent = element.text;
          applySpanWidthCorrection(span, element);
          applySpanCellClip(span, element, run.x);
          lineDiv.appendChild(span);
        });
        positionRuns(lineDiv, line);
        // Imported spans keep their authoritative source x-positions (the engine's
        // exact aligned layout) — re-deriving positions via setLineAlignment drifts
        // the line and splitting runs dropped/overlapped words on other justified
        // PDFs. The ONLY adjustment is letter-spacing WITHIN each run of a justified
        // line to reabsorb the lumpy inter-chunk gaps (see evenJustifyLineDisplay);
        // runs never move and the model is untouched.
        if (line.alignment === "justify") evenJustifyLineDisplay(lineDiv);
        boxDiv.appendChild(lineDiv);
      });
      // A single outline around the whole textbox (the editable container), not
      // one box per line. The tight content bounds are recomputed from the live
      // DOM in refreshTextboxVisualHighlights when highlights are toggled on;
      // this geometry-based fill is the fallback before that measurement runs.
      var highlightLayer = document.createElement("div");
      highlightLayer.className = "json-edit-textbox-highlight-layer";
      var hBox = document.createElement("div");
      hBox.className = "json-edit-textbox-visual-highlight";
      hBox.style.left = "0";
      hBox.style.top = "0";
      hBox.style.width = "100%";
      hBox.style.height = "100%";
      highlightLayer.appendChild(hBox);
      boxDiv.appendChild(highlightLayer);
      if (state.highlightTextboxes) boxDiv.classList.add("json-edit-textbox-highlighted");
      if (state.highlightTableCells && boxDiv.classList.contains("json-edit-table-cell")) boxDiv.classList.add("json-edit-table-cell-highlighted");
      boxDiv.addEventListener("mousedown", function (event) {
        activateTextbox(boxDiv, box, event);
        startManualDragSelection(boxDiv, event);
        if (event.button !== 0) return;
        var now = typeof performance !== "undefined" ? performance.now() : Date.now();
        var last = boxDiv.__jsonLastClick || null;
        boxDiv.__jsonClickState = {
          startX: event.clientX,
          startY: event.clientY,
          doubleClickCandidate: !!(last && (now - last.time) <= 500 && Math.hypot(event.clientX - last.x, event.clientY - last.y) <= 10)
        };
      });
      boxDiv.addEventListener("mouseup", function (event) {
        var clickState = boxDiv.__jsonClickState;
        if (!clickState) return;
        boxDiv.__jsonClickState = null;
        var moved = Math.hypot(event.clientX - clickState.startX, event.clientY - clickState.startY);
        if (clickState.doubleClickCandidate && moved <= 12) {
          setTimeout(function () {
            if (selectJsonWordAtPoint(boxDiv, event)) rememberSelection();
          }, 0);
          boxDiv.__jsonLastClick = null;
        } else if (moved < 4) {
          boxDiv.__jsonLastClick = {
            time: typeof performance !== "undefined" ? performance.now() : Date.now(),
            x: event.clientX,
            y: event.clientY
          };
        } else {
          boxDiv.__jsonLastClick = null;
        }
      });
      boxDiv.addEventListener("dblclick", function (event) {
        if (boxDiv.dataset.editing !== "1") activateTextbox(boxDiv, box, event);
        if (selectJsonWordAtPoint(boxDiv, event)) {
          event.preventDefault();
          rememberSelection();
        }
      });
      boxDiv.__jsonCommit = function () { commitTextbox(boxDiv, box); };
      if (box.__tableCell) {
        boxDiv.addEventListener("keydown", function (event) {
          if (event.key === "Tab") {
            event.preventDefault();
            moveTableCellFocus(box, event.shiftKey ? -1 : 1);
          }
        });
      }
      // Move/rotate grips for every regular textbox. Table cells live inside a
      // grid (dragging one cell would tear the table) and OCR boxes are pinned
      // to their scan pixels — both keep the grip off.
      if (!box.__tableCell && !ocrIndices.length) {
        attachTextboxDragGrip(boxDiv, box);
      }
      contentLayer.appendChild(boxDiv);
    });
    if (backgroundCanvas && rot === 0) {
      var occlusionLayer = buildTextOcclusionLayer(model, backgroundCanvas, dispW, dispH);
      if (occlusionLayer) page.appendChild(occlusionLayer);
    }
    // Record table geometry on the model so save (editedPage) can white out the
    // region and redraw borders as vector lines after structural edits. Once a
    // table on the page has been edited, ALL its tables switch to redrawn borders
    // (background borders would no longer match the new row/column structure).
    var tableEdited = !!(model.page && model.page.__tablesEdited);
    model.page.__renderedTableGeom = detectedGrids.map(function (grid) {
      return {
        left: grid.left, top: grid.top, width: grid.width, height: grid.height,
        edges: grid.edges.slice(),
        rowBands: grid.rows.map(function (_r, i) {
          return { top: grid.__bandTop[i], bottom: grid.__bandBottom[i] };
        })
      };
    });
    // Track the maximal area each table has ever occupied so the background
    // white-out covers the ORIGINAL borders/shading even after rows/columns were
    // deleted (a shrunk grid would otherwise leave ghost lines outside it).
    model.page.__tableWhiteRegions = unionTableRects(
      (model.page.__tableWhiteRegions || []).concat(detectedGrids.map(function (g) {
        return { left: g.left, top: g.top, right: g.left + g.width, bottom: g.top + g.height };
      }))
    );
    if (tableEdited && backgroundCanvas && rot === 0) {
      var bgctx = backgroundCanvas.getContext("2d");
      if (bgctx) {
        var bgsx = backgroundCanvas.width / (Number(model.page.width) || backgroundCanvas.width);
        var bgsy = backgroundCanvas.height / (Number(model.page.height) || backgroundCanvas.height);
        bgctx.save();
        bgctx.fillStyle = "#fff";
        var bgPad = 20; // cover cell padding/borders drawn beyond the text bbox
        model.page.__tableWhiteRegions.forEach(function (g) {
          bgctx.fillRect((g.left - bgPad) * bgsx, (g.top - bgPad) * bgsy, (g.right - g.left + bgPad * 2) * bgsx, (g.bottom - g.top + bgPad * 2) * bgsy);
        });
        bgctx.restore();
      }
    }
    // Grid border overlays, drawn behind the cell boxes so the table reads as a
    // real ruled grid. Purely visual in edit mode; persisted on save separately.
    detectedGrids.forEach(function (grid, gridIndex) {
      var overlay = document.createElement("div");
      overlay.className = "json-edit-table-grid";
      overlay.style.left = grid.left + "px";
      overlay.style.top = grid.top + "px";
      overlay.style.width = Math.max(1, grid.width) + "px";
      overlay.style.height = Math.max(1, grid.height) + "px";
      contentLayer.appendChild(overlay);
    });
    // Focusing a contenteditable box near the page edge makes the browser
    // auto-scroll this overflow:hidden container to reveal the caret. The
    // scroll offset shifts every textbox out of the clip region permanently —
    // boxes turn invisible and unclickable while their style positions still
    // look correct. Pin the scroll to 0.
    page.addEventListener("scroll", function () {
      if (page.scrollLeft) page.scrollLeft = 0;
      if (page.scrollTop) page.scrollTop = 0;
    });
    baselineSpliceGeometry(model);
    (model.page.elements || []).forEach(function (element, index) {
      if (element.__jsonOmitted || element.type !== "image" || typeof element.data !== "string") return;
      // Background-class images are painted INSIDE the baked background canvas
      // now (in true paint order, under any boxes/rules drawn after them); an
      // overlay copy would re-cover that content. They were locked/uneditable
      // as overlays anyway.
      if (isBackgroundImage(element, model)) return;
      contentLayer.appendChild(buildImageOverlay(element, index, model));
    });
    // OCR magic-edit white-cover layer. Appended LAST so it stacks above the scan
    // image overlay (same z-index 1); text spans (z-index 2) stay on top. Sized 2x
    // the display box for crisp patches.
    var hasOcr = (model.page.elements || []).some(function (e) { return e && e.__ocr && !e.__jsonOmitted; });
    if (hasOcr) {
      var patchCv = document.createElement("canvas");
      patchCv.className = "json-edit-ocr-patch";
      patchCv.width = Math.max(1, Math.round(dispW * 2));
      patchCv.height = Math.max(1, Math.round(dispH * 2));
      patchCv.style.width = dispW + "px";
      patchCv.style.height = dispH + "px";
      contentLayer.appendChild(patchCv);
      // Traced scan-fonts install asynchronously; re-true OCR baselines once
      // they land (initial truing ran against the fallback font's metrics).
      scheduleOcrBaselineRetrue();
    }
    return page;
  }

  function installStyles() {
    if (document.getElementById("jsonPageEditorStyles")) return;
    var style = document.createElement("style");
    style.id = "jsonPageEditorStyles";
    style.textContent =
      ".json-page-host{overflow:hidden!important;contain:none!important;}" +
      ".json-edit-page{position:relative;background:#fff;overflow:hidden;}" +
      ".json-edit-rotor{position:absolute;left:0;top:0;z-index:1;}" +
      ".json-edit-occlusion-layer{position:absolute;left:0;top:0;pointer-events:none;z-index:3;}" +
      // OCR text is transparent, so without an explicit caret-color the caret
      // would inherit transparent and be invisible. Force a visible caret.
      ".json-edit-textbox[data-ocr]{caret-color:#111827;}" +
      ".json-edit-textbox[data-ocr] span{caret-color:#111827;}" +
      ".json-edit-background{position:absolute;inset:0;pointer-events:none;z-index:0;}" +
      ".json-edit-page-background{position:absolute;inset:0;pointer-events:none;z-index:1;mix-blend-mode:multiply;}" +
      // White cover layer for the magic OCR edit. The scan is an IMAGE overlay
      // (z-index 1), not on the background canvas — so the per-character white
      // patches must sit ABOVE the image and BELOW the text spans (z-index 2).
      ".json-edit-ocr-patch{position:absolute;left:0;top:0;pointer-events:none;z-index:1;}" +
      ".json-edit-textbox{position:absolute;cursor:text;white-space:pre;outline:1px dashed transparent;z-index:2;}" +
      // Pristine overlay (hosted release): while a box still wears its view-mode
      // raster, hide the re-typeset lines beneath — they can run a hair wider
      // than the box and would poke out past the overlay's edge.
      ".json-edit-textbox[data-pristine-overlay] .json-edit-line{visibility:hidden;}" +
      // Textbox selection chrome (visible on hover / while active): grabbable
      // border strips + corner handles for moving, and a rotate knob on a stem.
      ".kp-textbox-drag-grip{position:absolute;inset:0;display:none;pointer-events:none;z-index:7;}" +
      ".json-edit-textbox:hover > .kp-textbox-drag-grip,.json-edit-textbox-active > .kp-textbox-drag-grip{display:block;}" +
      ".kp-textbox-drag-grip .kp-edge{position:absolute;pointer-events:auto;cursor:move;touch-action:none;}" +
      ".kp-edge-t{left:-5px;right:-5px;top:-5px;height:9px;}" +
      ".kp-edge-b{left:-5px;right:-5px;bottom:-5px;height:9px;}" +
      ".kp-edge-l{left:-5px;top:-5px;bottom:-5px;width:9px;}" +
      ".kp-edge-r{right:-5px;top:-5px;bottom:-5px;width:9px;}" +
      ".kp-textbox-drag-grip .kp-corner{position:absolute;width:9px;height:9px;background:#fff;border:1.5px solid #2c68c9;border-radius:2px;box-sizing:border-box;pointer-events:auto;touch-action:none;}" +
      ".kp-corner-nw,.kp-corner-se{cursor:nwse-resize;}" +
      ".kp-corner-ne,.kp-corner-sw{cursor:nesw-resize;}" +
      ".kp-corner-nw{left:-5px;top:-5px;}.kp-corner-ne{right:-5px;top:-5px;}" +
      ".kp-corner-sw{left:-5px;bottom:-5px;}.kp-corner-se{right:-5px;bottom:-5px;}" +
      ".kp-textbox-rotate-grip{position:absolute;left:50%;top:0;width:0;height:0;display:none;pointer-events:none;z-index:7;}" +
      ".json-edit-textbox:hover > .kp-textbox-rotate-grip,.json-edit-textbox-active > .kp-textbox-rotate-grip{display:block;}" +
      ".kp-rot-stem{position:absolute;left:-9px;top:-16px;width:18px;height:16px;pointer-events:auto;cursor:grab;touch-action:none;background:linear-gradient(to right,transparent 8px,#2c68c9 8px,#2c68c9 10px,transparent 10px);}" +
      ".kp-rot-knob{position:absolute;left:-7px;top:-28px;width:14px;height:14px;border-radius:50%;background:#fff;border:2px solid #2c68c9;box-sizing:border-box;pointer-events:auto;cursor:grab;touch-action:none;box-shadow:0 1px 3px rgba(0,0,0,.25);}" +
      ".kp-rot-below{top:auto;bottom:0;}" +
      ".kp-rot-below .kp-rot-stem{top:0;}" +
      ".kp-rot-below .kp-rot-knob{top:14px;}" +
      ".json-edit-textbox:hover{outline-color:rgba(44,104,201,.3);}" +
      ".json-edit-textbox-active{outline:1px solid #2c68c9;background:rgba(44,104,201,.035);}" +
      // Edit-mode text selection color. Without this, mobile browsers fall back
      // to their default selection, which renders as an inverted black bar with
      // light text. Keep the text's own colour (color:inherit) + a subtle blue,
      // matching the view layer.
      ".json-edit-page ::selection{background:rgba(59,130,246,.35);color:inherit;}" +
      ".json-edit-page ::-moz-selection{background:rgba(59,130,246,.35);color:inherit;}" +
      ".json-edit-textbox-highlight-layer{position:absolute;inset:0;pointer-events:none;display:none;z-index:4;}" +
      ".json-edit-textbox-highlighted .json-edit-textbox-highlight-layer{display:block;}" +
      ".json-edit-textbox-visual-highlight{position:absolute;box-sizing:border-box;border:1.5px solid rgba(245,158,11,.95);background:rgba(245,158,11,.10);box-shadow:0 0 0 1px rgba(255,255,255,.55) inset,0 0 0 2px rgba(245,158,11,.18);}" +
      // Table grid: outer box + per-cell rules so a recognized table reads as a
      // real ruled grid. The cell boxes (z-index 2) sit above this overlay.
      ".json-edit-table-grid{position:absolute;pointer-events:none;z-index:1;}" +
      ".json-edit-table-cell{}" +
      ".json-edit-table-cell-highlighted{outline:2px solid rgba(16,185,129,.95)!important;background:rgba(16,185,129,.14)!important;box-shadow:0 0 0 1px rgba(255,255,255,.55) inset,0 0 0 3px rgba(16,185,129,.20);}" +
      ".json-edit-table-cell:hover{outline-color:rgba(44,104,201,.6);background:rgba(44,104,201,.05);}" +
      ".json-edit-table-cell.json-edit-textbox-active{outline:1.5px solid #2c68c9;}" +
      ".json-edit-line{position:absolute;white-space:pre;line-height:1;overflow:visible;}" +
      ".json-edit-line span{position:absolute;white-space:pre;line-height:1;}" +
      ".json-edit-image-wrap{position:absolute;z-index:1;cursor:move;box-sizing:border-box;touch-action:none;-webkit-user-select:none;user-select:none;}" +
      ".json-edit-image{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;user-select:none;}" +
      ".json-edit-image-wrap:hover{outline:1px dashed rgba(44,104,201,.4);}" +
      ".json-edit-image-wrap.selected{outline:1.5px solid #2c68c9;}" +
      ".json-edit-image-handle{position:absolute;width:10px;height:10px;background:#fff;border:1.5px solid #2c68c9;border-radius:2px;display:none;z-index:1;touch-action:none;}" +
      ".json-edit-image-wrap.selected .json-edit-image-handle{display:block;}" +
      ".json-edit-image-handle.nw{left:-6px;top:-6px;cursor:nwse-resize;}" +
      ".json-edit-image-handle.ne{right:-6px;top:-6px;cursor:nesw-resize;}" +
      ".json-edit-image-handle.sw{left:-6px;bottom:-6px;cursor:nesw-resize;}" +
      ".json-edit-image-handle.se{right:-6px;bottom:-6px;cursor:nwse-resize;}" +
      ".json-edit-image-delete{position:absolute;top:-12px;right:-12px;width:22px;height:22px;display:none;align-items:center;justify-content:center;background:#dc2626;color:#fff;border-radius:50%;cursor:pointer;z-index:3;box-shadow:0 1px 4px rgba(0,0,0,.35);touch-action:none;}" +
      ".json-edit-image-delete:hover{background:#b91c1c;}" +
      ".json-edit-image-wrap.selected .json-edit-image-delete{display:flex;}" +
      // Finger-sized resize handles + delete on touch devices (10px is too small
      // to grab, which made resize feel jumpy/impossible on mobile).
      "@media(pointer:coarse){.json-edit-image-handle{width:18px;height:18px;}.json-edit-image-handle.nw{left:-9px;top:-9px;}.json-edit-image-handle.ne{right:-9px;top:-9px;}.json-edit-image-handle.sw{left:-9px;bottom:-9px;}.json-edit-image-handle.se{right:-9px;bottom:-9px;}.json-edit-image-delete{width:30px;height:30px;top:-16px;right:-16px;}}";
    document.head.appendChild(style);
  }

  function commitOpenEdits() {
    if (!state.pageDiv) return;
    Array.prototype.slice.call(state.pageDiv.querySelectorAll(".json-edit-textbox")).forEach(function (box) {
      if (typeof box.__jsonCommit === "function") box.__jsonCommit();
      box.contentEditable = "false";
    });
  }

  // Render the full page raster (image + vectors, INCLUDING the scan) at a higher
  // resolution so tesseract has enough detail to recognise text accurately.
  async function renderPageRasterForOcr(pageData, pageWidth, pageHeight, scale) {
    if (!pageData || typeof window.renderPage !== "function") return null;
    var canvas = document.createElement("canvas");
    var hadDpi = Object.prototype.hasOwnProperty.call(window, "PDF_RENDER_DPI");
    var prevDpi = window.PDF_RENDER_DPI;
    var hadHeadless = Object.prototype.hasOwnProperty.call(window, "__PDF_RENDER_HEADLESS");
    var prevHeadless = window.__PDF_RENDER_HEADLESS;
    try {
      window.__PDF_RENDER_HEADLESS = true;
      window.PDF_RENDER_DPI = 72 * scale;
      await window.renderPage(
        Object.assign({}, pageData, {
          layerMode: "base",
          renderIntent: "ocr-source",
          width: pageWidth,
          height: pageHeight
        }),
        canvas,
        null
      );
      return canvas;
    } catch (err) {
      console.warn("[JsonPageEditor] OCR source render failed:", err && err.message ? err.message : err);
      return null;
    } finally {
      if (hadDpi) window.PDF_RENDER_DPI = prevDpi; else delete window.PDF_RENDER_DPI;
      if (hadHeadless) window.__PDF_RENDER_HEADLESS = prevHeadless; else delete window.__PDF_RENDER_HEADLESS;
    }
  }

  // Separate text ink from the background within an image region and return the
  // ink colour as [r,g,b] (0..1). Uses Otsu's method on luminance to split the
  // region into two clusters, treats the SMALLER cluster as ink (glyph strokes
  // are sparse vs the page), and averages the core ink pixels (excluding the
  // anti-aliased fringe near the threshold so the hue isn't washed toward the
  // background). Handles dark-on-light and light-on-dark.
  // Otsu-split the box into ink (minority cluster) and background (majority
  // cluster) and return the average colour of EACH, in one pass. The background
  // colour is what an OCR edit must paint over the scan ink — covering with a
  // hard white leaves an ugly patch on coloured paper / tinted boxes / shaded
  // table cells; the local paper colour blends in.
  function detectInkAndBackground(img, W, H, bx0, by0, bx1, by1, inkFallback, bgFallback) {
    var fi = inkFallback || [0, 0, 0];
    var fb = bgFallback || [1, 1, 1];
    var x0 = Math.max(0, Math.floor(bx0)), y0 = Math.max(0, Math.floor(by0));
    var x1 = Math.min(W, Math.ceil(bx1)), y1 = Math.min(H, Math.ceil(by1));
    if (x1 <= x0 || y1 <= y0) return { ink: fi, bg: fb };
    var data = img.data;
    var hist = new Array(256).fill(0);
    var n = 0, x, y, i, L;
    for (y = y0; y < y1; y++) {
      var row = y * W * 4;
      for (x = x0; x < x1; x++) {
        i = row + x * 4;
        L = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
        hist[L]++; n++;
      }
    }
    if (!n) return { ink: fi, bg: fb };
    // Otsu threshold.
    var sum = 0, t;
    for (t = 0; t < 256; t++) sum += t * hist[t];
    var sumB = 0, wB = 0, maxVar = -1, thresh = 128;
    for (t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      var wF = n - wB; if (!wF) break;
      sumB += t * hist[t];
      var mB = sumB / wB, mF = (sum - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) { maxVar = between; thresh = t; }
    }
    // Otsu's argmax sits at the edge of a cluster for flat (un-antialiased)
    // fills, which would let the margin below swallow a whole colour. Re-centre
    // the split at the MIDPOINT of the two cluster means so the margin only ever
    // trims true edge pixels, never a solid region.
    var sB = 0, cB = 0, sA = 0, cA = 0;
    for (t = 0; t <= thresh; t++) { sB += t * hist[t]; cB += hist[t]; }
    for (t = thresh + 1; t < 256; t++) { sA += t * hist[t]; cA += hist[t]; }
    var meanBelow = cB ? sB / cB : thresh;
    var meanAbove = cA ? sA / cA : thresh;
    var mid = (meanBelow + meanAbove) / 2;
    var inkBelow = cB <= cA; // ink = minority (darker) cluster
    // Average the core of each cluster (skip a margin around the split) so
    // anti-aliased edge pixels don't muddy either colour. Record an ink mask so
    // the background can be sampled from the pixels CLOSEST to the letters (the
    // local halo) rather than the whole box — on gradients or near a colour
    // boundary the immediate surround is the right colour to cover the ink with.
    var margin = 12;
    var bw = x1 - x0, bh = y1 - y0;
    var inkMask = new Uint8Array(bw * bh);
    var ir = 0, ig = 0, ib = 0, ic = 0;       // ink core
    var br = 0, bg = 0, bb = 0, bc = 0;       // whole-box background (fallback)
    for (y = y0; y < y1; y++) {
      var row2 = y * W * 4;
      for (x = x0; x < x1; x++) {
        i = row2 + x * 4;
        L = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
        var inkSide = inkBelow ? (L <= mid - margin) : (L >= mid + margin);
        var bgSide = inkBelow ? (L >= mid + margin) : (L <= mid - margin);
        if (inkSide) { inkMask[(y - y0) * bw + (x - x0)] = 1; ir += data[i]; ig += data[i + 1]; ib += data[i + 2]; ic++; }
        else if (bgSide) { br += data[i]; bg += data[i + 1]; bb += data[i + 2]; bc++; }
      }
    }
    if (!ic) { // fringe-only region: fall back to the whole ink cluster
      for (y = y0; y < y1; y++) {
        var row3 = y * W * 4;
        for (x = x0; x < x1; x++) {
          i = row3 + x * 4;
          L = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
          if ((L <= mid) === inkBelow) { ir += data[i]; ig += data[i + 1]; ib += data[i + 2]; ic++; }
        }
      }
    }
    // Integral image of the ink mask → O(1) "is there ink within R px" queries.
    var iw = bw + 1;
    var integ = new Int32Array(iw * (bh + 1));
    for (var yy = 0; yy < bh; yy++) {
      var ro = (yy + 1) * iw, rp = yy * iw, rowAcc = 0;
      for (var xx = 0; xx < bw; xx++) {
        rowAcc += inkMask[yy * bw + xx];
        integ[ro + xx + 1] = integ[rp + xx + 1] + rowAcc;
      }
    }
    var inkInWindow = function (cx, cy, R) {
      var ax = Math.max(0, cx - R), ay = Math.max(0, cy - R);
      var bx = Math.min(bw - 1, cx + R), by = Math.min(bh - 1, cy + R);
      if (bx < ax || by < ay) return 0;
      return integ[(by + 1) * iw + (bx + 1)] - integ[ay * iw + (bx + 1)] - integ[(by + 1) * iw + ax] + integ[ay * iw + ax];
    };
    // Halo = background pixels in an ANNULUS around the letters: within Rout of
    // ink (so the colour is local to the text) but at least Rin away from it.
    // The inner skip matters because the pixels hugging a stroke are anti-alias
    // fringe tinted toward the ink colour — sampling them would pull the cover
    // toward the text colour. Both radii scale with the text height.
    var Rout = Math.max(3, Math.min(10, Math.round(bh * 0.16)));
    var Rin = Math.max(2, Math.min(Rout - 1, Math.round(bh * 0.06)));
    var hr = 0, hg = 0, hb = 0, hc = 0;
    for (y = y0; y < y1; y++) {
      var row4 = y * W * 4, ly = y - y0;
      for (x = x0; x < x1; x++) {
        i = row4 + x * 4;
        L = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
        var isBg = inkBelow ? (L >= mid + margin) : (L <= mid - margin);
        if (!isBg) continue;
        var lx = x - x0;
        if (inkInWindow(lx, ly, Rout) > 0 && inkInWindow(lx, ly, Rin) === 0) {
          hr += data[i]; hg += data[i + 1]; hb += data[i + 2]; hc++;
        }
      }
    }
    // Prefer the halo colour (closest to the letters); fall back to the whole-box
    // background, then the caller's fallback, when there aren't enough samples.
    var bgOut = hc >= 8
      ? [hr / hc / 255, hg / hc / 255, hb / hc / 255]
      : (bc ? [br / bc / 255, bg / bc / 255, bb / bc / 255] : fb);
    return {
      ink: ic ? [ir / ic / 255, ig / ic / 255, ib / ic / 255] : fi,
      bg: bgOut
    };
  }

  // Tesseract's page segmentation DROPS very large display text (letters
  // taller than ~250px in the OCR raster — think poster headings): the body
  // recognizes fine but the heading never appears. Detect ink the first pass
  // left uncovered and re-recognize it on a DOWNSCALED copy (big letters
  // shrink into tesseract's comfort zone), then map the recovered lines back
  // into full-resolution coordinates and merge.
  async function recoverLargeOcrText(canvas, img, lines) {
    if (!canvas || !img || !window.__pdfOcr) return null;
    var W = canvas.width, H = canvas.height;
    // Ink threshold for the whole page (Otsu via the font builder when
    // available; a fixed luminance cut is an acceptable fallback).
    var mid = 150, inkBelow = true;
    try {
      if (window.__pdfOcrFontBuilder && window.__pdfOcrFontBuilder.__otsuSplit) {
        var split = window.__pdfOcrFontBuilder.__otsuSplit(img, W, H, 0, 0, W, H);
        if (split) { mid = split.mid; inkBelow = split.inkBelow; }
      }
    } catch (_) {}
    // Coarse grids: which cells hold ink, which are covered by recognized lines.
    var G = 8;
    var gw = Math.ceil(W / G), gh = Math.ceil(H / G);
    var inkCells = new Uint8Array(gw * gh);
    var data = img.data;
    for (var y = 0; y < H; y += 2) {
      var row = y * W * 4;
      for (var x = 0; x < W; x += 2) {
        var i = row + x * 4;
        var L = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        if (inkBelow ? (L <= mid) : (L >= mid)) inkCells[((y / G) | 0) * gw + ((x / G) | 0)] = 1;
      }
    }
    // Giant glyphs half-survive pass 1 as garbage: a 300px 'O' comes back as a
    // lone "©" line whose box then COVERS the region, hiding it from recovery
    // and leaving a junk element in the output. A line far taller than the
    // page's typical text that read as only a character or two is such a
    // suspect: it doesn't count as coverage, and it's dropped when the
    // recovery pass re-reads its area.
    var normalHeights = (lines || [])
      .filter(function (ln) { return (ln.chars || []).length >= 3; })
      .map(function (ln) { return Number(ln.fontHeight) || 0; })
      .sort(function (a, b) { return a - b; });
    var medH = normalHeights.length ? normalHeights[normalHeights.length >> 1] : 0;
    var suspects = new Set();
    (lines || []).forEach(function (ln, idx) {
      var txt = String(ln.text || "").replace(/\s+/g, "");
      // fontHeight comes from tesseract ROW stats and can stay body-sized even
      // for a giant misread — judge by the actual box height too.
      var hEff = Math.max(Number(ln.fontHeight) || 0, (ln.y1 - ln.y0) || 0);
      if (medH > 0 && hEff > medH * 2.2 && txt.length <= 3) suspects.add(idx);
      // Even taller boxes that read as a short junk string ("©Q1j") are the
      // same failure at larger sizes — don't let them mask the region either.
      if (medH > 0 && hEff > medH * 3.5 && txt.length <= 8) suspects.add(idx);
    });
    var covered = new Uint8Array(gw * gh);
    (lines || []).forEach(function (ln, idx) {
      if (suspects.has(idx)) return;
      var cx0 = Math.max(0, ((ln.x0 - 6) / G) | 0), cx1 = Math.min(gw - 1, ((ln.x1 + 6) / G) | 0);
      var cy0 = Math.max(0, ((ln.y0 - 6) / G) | 0), cy1 = Math.min(gh - 1, ((ln.y1 + 6) / G) | 0);
      for (var cy = cy0; cy <= cy1; cy++) for (var cx = cx0; cx <= cx1; cx++) covered[cy * gw + cx] = 1;
    });
    var inkCount = 0, uncov = 0;
    var ux0 = gw, uy0 = gh, ux1 = -1, uy1 = -1;
    for (var c = 0; c < inkCells.length; c++) {
      if (!inkCells[c]) continue;
      inkCount++;
      if (covered[c]) continue;
      uncov++;
      var cxx = c % gw, cyy = (c / gw) | 0;
      if (cxx < ux0) ux0 = cxx;
      if (cxx > ux1) ux1 = cxx;
      if (cyy < uy0) uy0 = cyy;
      if (cyy > uy1) uy1 = cyy;
    }
    if (typeof window !== "undefined" && window.__OCR_RECOVER_DEBUG) {
      console.info("[OcrRecover] ink=" + inkCount + " uncovered=" + uncov +
        " bbox=" + [ux0, uy0, ux1, uy1].join(",") + " (cells of " + G + "px)");
    }
    // Not enough leftover ink to be a missed heading (specks/noise/edges).
    // ABSOLUTE threshold only: the old `uncov < inkCount * 0.05` fraction gate
    // skipped recovery whenever a page was text-dense — a giant headline is
    // only 2-4% of a full page's ink, so exactly the pages that needed the
    // pass never ran it.
    if (ux1 < 0 || uncov < 30) return null;
    // Recognize the uncovered region CROPPED AND ALONE. Even a moderately
    // sized heading is classified as a photo when it towers over tiny body
    // text in the same image — isolating the crop removes that context, and
    // downscaling brings giant letters into tesseract's comfort zone.
    var HuPx = (uy1 - uy0 + 1) * G;
    var pad = Math.max(4 * G, Math.round(HuPx * 0.3));
    var cropX = Math.max(0, ux0 * G - pad);
    var cropY = Math.max(0, uy0 * G - pad);
    var cropW = Math.min(W, (ux1 + 1) * G + pad) - cropX;
    var cropH = Math.min(H, (uy1 + 1) * G + pad) - cropY;
    if (!(cropW > 0) || !(cropH > 0)) return null;
    var f = Math.min(1, Math.max(0.1, 110 / Math.max(1, HuPx)));
    var small = document.createElement("canvas");
    small.width = Math.max(1, Math.round(cropW * f));
    small.height = Math.max(1, Math.round(cropH * f));
    var sctx = small.getContext("2d");
    if (!sctx) return null;
    sctx.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, small.width, small.height);
    // Single-line PSM when the region is one text row (typical heading);
    // single-block otherwise. Default segmentation drops giant glyphs as
    // non-text even in an isolated crop.
    var psm = cropH <= HuPx * 1.8 ? "7" : "6";
    var pass2 = await window.__pdfOcr.recognizeCanvas(small, { psm: psm });
    if (typeof window !== "undefined" && window.__OCR_RECOVER_DEBUG) {
      console.info("[OcrRecover] pass2 scale=" + f.toFixed(2) + " canvas=" + small.width + "x" + small.height +
        " lines=" + ((pass2 && pass2.length) || 0) +
        (pass2 && pass2.length ? " [" + pass2.map(function (l) { return JSON.stringify(l.text.slice(0, 20)); }).join(", ") + "]" : ""));
    }
    if (!pass2 || !pass2.length) return null;
    var inv = cropW / small.width; // exact inverse of the applied scale
    var overlapsExisting = function (bx0, by0, bx1, by1) {
      for (var li = 0; li < lines.length; li++) {
        if (suspects.has(li)) continue;
        var ln = lines[li];
        var ov = Math.max(0, Math.min(bx1, ln.x1) - Math.max(bx0, ln.x0)) *
                 Math.max(0, Math.min(by1, ln.y1) - Math.max(by0, ln.y0));
        var area = Math.max(1, (bx1 - bx0) * (by1 - by0));
        if (ov / area > 0.3) return true;
      }
      return false;
    };
    var recovered = [];
    pass2.forEach(function (ln) {
      var sx0 = cropX + ln.x0 * inv, sy0 = cropY + ln.y0 * inv;
      var sx1 = cropX + ln.x1 * inv, sy1 = cropY + ln.y1 * inv;
      // Only NEW text: the crop can still contain fringes of already-
      // recognized lines — those stay with their full-resolution reads.
      if (overlapsExisting(sx0, sy0, sx1, sy1)) return;
      recovered.push({
        text: ln.text,
        x0: sx0, y0: sy0, x1: sx1, y1: sy1,
        baselineY: cropY + ln.baselineY * inv,
        fontHeight: ln.fontHeight * inv,
        chars: (ln.chars || []).map(function (ch) {
          return {
            text: ch.text,
            x0: cropX + ch.x0 * inv, y0: cropY + ch.y0 * inv,
            x1: cropX + ch.x1 * inv, y1: cropY + ch.y1 * inv,
            wordStart: ch.wordStart
          };
        })
      });
    });
    if (!recovered.length) return null;
    // Drop suspect garbage lines whose region a recovered line re-read.
    var dropIdx = new Set();
    suspects.forEach(function (idx) {
      var ln = lines[idx];
      for (var ri = 0; ri < recovered.length; ri++) {
        var r = recovered[ri];
        var ov = Math.max(0, Math.min(ln.x1, r.x1) - Math.max(ln.x0, r.x0)) *
                 Math.max(0, Math.min(ln.y1, r.y1) - Math.max(ln.y0, r.y0));
        if (ov > 0.5 * Math.max(1, (ln.x1 - ln.x0) * (ln.y1 - ln.y0))) { dropIdx.add(idx); return; }
      }
    });
    console.info("[JsonPageEditor] OCR second pass recovered " + recovered.length +
      " large-text line(s) at scale " + f.toFixed(2) +
      (dropIdx.size ? " (replacing " + dropIdx.size + " garbage line(s))" : ""));
    return { lines: recovered, dropIdx: dropIdx };
  }

  // Recognise a scanned page and synthesise per-character text elements (in PDF
  // user space, bottom-left origin) plus white cover rects (top-left origin, PDF
  // pts). Characters share their line's baseline + font height (no jitter) but
  // keep their exact x from the symbol boxes, and take the line's detected ink
  // colour. They feed the SAME groupLines()/textboxesFor() pipeline as regular
  // PDFs, so the OCR output groups into editable textboxes identically.
  async function buildOcrTextElements(pageData, pageWidth, pageHeight) {
    if (!window.__pdfOcr || !(pageWidth > 0) || !(pageHeight > 0)) return null;
    // OCR raster resolution. This canvas is copied into tesseract's WASM heap
    // (native memory, NOT the JS heap) plus getImageData + the traced-font
    // symbol reads, so its pixel count is the dominant memory spike when
    // entering edit mode on a scanned page — enough to crash the tab on a
    // machine with little free RAM. 2x (~144 DPI for a 72pt page) recognises
    // as well as 3x for document scans while using ~55% less memory; the cap
    // keeps oversized scans (e.g. 3400x4400) from exploding.
    var scale = 2;
    var MAX_PX = 3000;
    var longest = Math.max(pageWidth, pageHeight);
    if (longest * scale > MAX_PX) scale = Math.max(1.25, MAX_PX / longest);
    var canvas = await renderPageRasterForOcr(pageData, pageWidth, pageHeight, scale);
    if (!canvas || !canvas.width || !canvas.height) return null;
    var sx = canvas.width / pageWidth;
    var sy = canvas.height / pageHeight;
    // LAYOUT ANALYSIS (zoning) — the "Acrobat step": classify the page into text
    // vs NON-text (icons, logos, photos, QR, rules) BEFORE recognition, then mask
    // the non-text zones so tesseract only ever reads real text. Without this an
    // icon column reads as garbage ("00 ie a") and buries the real text. The
    // graphics are untouched in the page raster, so they stay as scan pixels.
    var ocrCanvas = canvas;
    var graphicZones = null;
    try {
      if (window.__pdfOcrLayout) {
        var lctx = canvas.getContext("2d");
        var lImg = lctx ? lctx.getImageData(0, 0, canvas.width, canvas.height) : null;
        if (lImg) {
          var layout = window.__pdfOcrLayout.analyze(lImg, canvas.width, canvas.height);
          window.__pdfLastOcrLayout = layout; // debug hook
          graphicZones = layout && layout.graphicZones && layout.graphicZones.length ? layout.graphicZones : null;
          if (layout && layout.graphicMask) {
            console.info("[JsonPageEditor] OCR layout: erasing " + (layout._nGraphic || 0) +
              " non-text component(s) before recognition (textH≈" + Math.round(layout.textH) + "px).");
            ocrCanvas = window.__pdfOcrLayout.maskGraphics(canvas, layout);
            try { window.__pdfLastOcrMaskedDataUrl = ocrCanvas.toDataURL("image/png"); } catch (_) {}
          }
          try { window.__pdfLastOcrRawDataUrl = canvas.toDataURL("image/png"); } catch (_) {}
        }
      }
    } catch (layoutErr) {
      console.warn("[JsonPageEditor] OCR layout analysis failed; recognising full page:",
        layoutErr && layoutErr.message ? layoutErr.message : layoutErr);
      ocrCanvas = canvas;
    }
    var lines = await window.__pdfOcr.recognizeCanvas(ocrCanvas);
    // Scanner-metadata contradiction: some scans store the image UPRIGHT but
    // carry a bogus /Rotate — the display raster (rotation applied) then shows
    // the text SIDEWAYS and recognition yields nothing. Detect the near-empty
    // yield and retry in RAW orientation; raw coordinates map straight into
    // the (unrotated) model space, so the recognized text overlays the
    // sideways-displayed glyphs exactly.
    var ocrYield = function (ls) {
      var n = 0;
      (ls || []).forEach(function (ln) {
        var t = String(ln && ln.text || "").replace(/\s+/g, "");
        if (t.length >= 2) n += t.length;
      });
      return n;
    };
    var pageRotM = String((pageData && pageData.pageDict) || "").match(/\/Rotate\s+(-?\d+)/);
    var pageRot = pageRotM ? (((parseInt(pageRotM[1], 10) || 0) % 360) + 360) % 360 : 0;
    // Rotated pages are NORMALIZED: whichever canvas orientation wins the
    // recognition, its pixel space becomes the page's model space (rotation 0)
    // and the raster itself becomes the page image. Without this the boxes of
    // a display-oriented recognition were treated as raw-space coordinates
    // with rotation 0 — the OCR text then rendered sideways/misplaced.
    var normalize = pageRot === 90 || pageRot === 180 || pageRot === 270;
    if (normalize) {
      var backRot = (360 - pageRot) % 360;
      var rawCanvas = document.createElement("canvas");
      var swap = backRot === 90 || backRot === 270;
      rawCanvas.width = swap ? canvas.height : canvas.width;
      rawCanvas.height = swap ? canvas.width : canvas.height;
      var rctx = rawCanvas.getContext("2d");
      if (rctx) {
        if (backRot === 90) { rctx.translate(rawCanvas.width, 0); rctx.rotate(Math.PI / 2); }
        else if (backRot === 180) { rctx.translate(rawCanvas.width, rawCanvas.height); rctx.rotate(Math.PI); }
        else { rctx.translate(0, rawCanvas.height); rctx.rotate(-Math.PI / 2); }
        rctx.drawImage(ocrCanvas, 0, 0);
        var rawLines = await window.__pdfOcr.recognizeCanvas(rawCanvas);
        var yDisp = ocrYield(lines);
        var yRaw = ocrYield(rawLines);
        console.info("[JsonPageEditor] OCR rotated page: display-orientation yield " + yDisp +
          " chars vs raw-orientation " + yRaw + " chars");
        // Sideways text still produces junk fragments, so a plain low-yield
        // gate misses the contradiction — compare BOTH orientations and keep
        // the clearly better read (raw must win decisively; ties keep display).
        if (yRaw >= 25 && yRaw > yDisp * 1.3) {
          console.info("[JsonPageEditor] OCR: /Rotate " + pageRot +
            " contradicts the scan (text is upright in the raw image) — using raw-orientation recognition.");
          canvas = rawCanvas;
          lines = rawLines;
        }
      }
    }
    var normalizedW = pageWidth, normalizedH = pageHeight, pageRaster = null;
    if (normalize) {
      // Model space = the chosen canvas's orientation. Keep the physical page
      // area (raw dims swapped when the canvas is the swapped orientation).
      var canvasSwapped = (canvas.width > canvas.height) !== (pageWidth > pageHeight);
      normalizedW = canvasSwapped ? pageHeight : pageWidth;
      normalizedH = canvasSwapped ? pageWidth : pageHeight;
      sx = canvas.width / normalizedW;
      sy = canvas.height / normalizedH;
      try { pageRaster = canvas.toDataURL("image/jpeg", 0.88); } catch (e) { pageRaster = null; }
    }
    // One read of the scan pixels for ink-colour detection.
    var img = null;
    try {
      var ictx = canvas.getContext("2d");
      if (ictx) img = ictx.getImageData(0, 0, canvas.width, canvas.height);
    } catch (_) { img = null; }
    // Very large display text (posters, big headings) is DROPPED by tesseract's
    // segmentation. Recover it with a downscaled second pass over any ink the
    // first pass left uncovered. Feed it the MASKED raster (graphics painted out)
    // so it can't "recover" a masked icon/logo as giant garbage text.
    var recoveryImg = img;
    if (graphicZones && ocrCanvas !== canvas) {
      try {
        var octx = ocrCanvas.getContext("2d");
        if (octx) recoveryImg = octx.getImageData(0, 0, ocrCanvas.width, ocrCanvas.height);
      } catch (_) { recoveryImg = img; }
    }
    try {
      if (recoveryImg) {
        var recovered = await recoverLargeOcrText(ocrCanvas, recoveryImg, lines || []);
        if (recovered && recovered.lines) {
          lines = (lines || [])
            .filter(function (_, idx) { return !recovered.dropIdx.has(idx); })
            .concat(recovered.lines);
        }
      }
    } catch (err2) {
      console.warn("[JsonPageEditor] large-text OCR recovery failed:", err2 && err2.message ? err2.message : err2);
    }
    // Belt-and-suspenders: even after ink-masking, drop any recognised line whose
    // box sits mostly inside a COMPACT non-text zone (a stray straddling read).
    // Skip page-spanning zones (an outline frame's bbox) — those enclose real
    // text and must not trigger drops; the ink-mask already erased their ink.
    if (graphicZones && graphicZones.length && lines && lines.length) {
      var zoneW = canvas.width, zoneH = canvas.height;
      var compactZones = graphicZones.filter(function (g) {
        return (g.x1 - g.x0) < zoneW * 0.6 && (g.y1 - g.y0) < zoneH * 0.6;
      });
      var lineArea = function (ln) { return Math.max(1, (ln.x1 - ln.x0) * (ln.y1 - ln.y0)); };
      var insideGraphic = function (ln) {
        for (var z = 0; z < compactZones.length; z++) {
          var g = compactZones[z];
          var ix = Math.max(0, Math.min(ln.x1, g.x1) - Math.max(ln.x0, g.x0));
          var iy = Math.max(0, Math.min(ln.y1, g.y1) - Math.max(ln.y0, g.y0));
          if (ix * iy > lineArea(ln) * 0.6) return true;
        }
        return false;
      };
      var beforeN = lines.length;
      lines = lines.filter(function (ln) { return !insideGraphic(ln); });
      if (lines.length !== beforeN) {
        console.info("[JsonPageEditor] OCR layout: dropped " + (beforeN - lines.length) +
          " line(s) overlapping non-text zones.");
      }
    }
    // Row-merge: tesseract fragments display/stylised text into several "lines"
    // on the SAME visual row with inconsistent row metrics ('K' one line,
    // "eyPDF.net" another with a smaller row height) — every fragment then
    // renders at a different size. Merge lines whose boxes share a row
    // (vertical overlap ≥55% of the shorter) and let the TALLEST fragment
    // donate the row metrics (fontHeight/baseline); word x-geometry is
    // per-symbol anyway so the merge cannot misplace anything.
    if (lines && lines.length > 1) {
      var rowsMerged = [];
      lines.slice().sort(function (a, b) { return a.x0 - b.x0; }).forEach(function (ln) {
        var host = null;
        for (var ri = 0; ri < rowsMerged.length; ri++) {
          var r = rowsMerged[ri];
          var ov = Math.min(ln.y1, r.y1) - Math.max(ln.y0, r.y0);
          var minH = Math.min(ln.y1 - ln.y0, r.y1 - r.y0);
          // Same row AND nearly TOUCHING (≤0.6 line height): heals a word split
          // across fragments ('K'|'eyPDF.net'). Anything looser chain-fuses
          // separate columns through stray ghost fragments between them.
          var hGap = Math.max(ln.x0 - r.x1, r.x0 - ln.x1);
          if (ov > minH * 0.55 && hGap < Math.max(ln.y1 - ln.y0, r.y1 - r.y0) * 0.6) { host = r; break; }
        }
        if (!host) {
          rowsMerged.push({
            text: ln.text, x0: ln.x0, y0: ln.y0, x1: ln.x1, y1: ln.y1,
            baselineY: ln.baselineY, fontHeight: ln.fontHeight,
            chars: (ln.chars || []).slice(), __tallest: ln.y1 - ln.y0
          });
          return;
        }
        host.text = ln.x0 < host.x0 ? (ln.text + " " + host.text) : (host.text + " " + ln.text);
        host.x0 = Math.min(host.x0, ln.x0); host.x1 = Math.max(host.x1, ln.x1);
        host.y0 = Math.min(host.y0, ln.y0); host.y1 = Math.max(host.y1, ln.y1);
        var h = ln.y1 - ln.y0;
        if (h > host.__tallest) {
          host.__tallest = h;
          host.baselineY = ln.baselineY;
          host.fontHeight = ln.fontHeight;
        }
        host.chars = host.chars.concat(ln.chars || []);
        host.chars.sort(function (a, b) { return a.x0 - b.x0; });
      });
      if (rowsMerged.length !== lines.length) {
        console.info("[JsonPageEditor] OCR row-merge: " + lines.length + " tesseract lines -> " +
          rowsMerged.length + " visual rows.");
        lines = rowsMerged;
      }
    }
    // Row-metric sanity: tesseract sometimes reports a row_height far off the
    // row's true em ("Tim R." got 27pt for ~46pt glyphs), which mis-scales the
    // whole rendered line AND poisons the scan-font tracer's unit mapping when
    // glyphs are shared across lines. Measure the em from the SYMBOLS: median
    // cap/digit ink height ≈ 0.72em, median x-height letter ink ≈ 0.50em —
    // robust statistics from the actual boxes, not a bbox guess. Replace the
    // reported row_height only when it disagrees by >25%.
    (lines || []).forEach(function (ln) {
      if (!ln || !ln.chars || ln.chars.length < 2) return;
      var capHs = [], xHs = [];
      ln.chars.forEach(function (chr) {
        var t = chr.text || "";
        var h = chr.y1 - chr.y0;
        if (!(h > 2)) return;
        if (/^[A-Z0-9]$/.test(t)) capHs.push(h);
        else if (/^[acemnorsuvwxz]$/.test(t)) xHs.push(h);
      });
      var med = function (a) { if (!a.length) return 0; a.sort(function (p, q) { return p - q; }); return a[a.length >> 1]; };
      var emEst = 0;
      if (capHs.length >= 2) emEst = med(capHs) / 0.72;
      else if (xHs.length >= 2) emEst = med(xHs) / 0.50;
      if (emEst > 3) {
        var fh = Number(ln.fontHeight) || 0;
        if (!(fh > 0) || Math.abs(fh - emEst) / emEst > 0.25) ln.fontHeight = emEst;
      }
      // Baseline from measured ink bottoms: tesseract's row-fit baseline sits a
      // couple of px off the true ink baseline; the traced font's glyphs are
      // snapped to THEIR ink bottoms, so placing lines at the reported baseline
      // shifted whole words off the scan. The median bottom of no-descender
      // alphanumerics IS the ink baseline — use it when it disagrees.
      var bottoms = [];
      ln.chars.forEach(function (chr) {
        var t = chr.text || "";
        if (!/^[A-Za-z0-9]$/.test(t) || /^[gjpqyQ]$/.test(t)) return;
        if (chr.y1 - chr.y0 > 2) bottoms.push(chr.y1);
      });
      if (bottoms.length >= 3) {
        var inkBase = med(bottoms);
        var reported = Number(ln.baselineY);
        var emPx = Number(ln.fontHeight) || (ln.y1 - ln.y0);
        if (!Number.isFinite(reported) || Math.abs(inkBase - reported) > Math.max(1.5, emPx * 0.03)) {
          ln.baselineY = inkBase;
        }
      }
    });
    var elements = [];
    var whiteRects = [];
    var round2 = function (v) { return Math.round(v * 100) / 100; };
    // Build a real TTF from the scanned letterforms so edited text renders in
    // the document's OWN glyph shapes instead of a Helvetica substitute. Best
    // effort: any failure just leaves the classic substitute path in place.
    var scanFont = null;
    try {
      if (img && window.__pdfOcrFontBuilder) {
        console.info("[JsonPageEditor] building scan font from " + ((lines && lines.length) || 0) + " OCR lines…");
        scanFont = window.__pdfOcrFontBuilder.buildFromRecognition(img, canvas.width, canvas.height, lines);
        if (scanFont) {
          console.info("[JsonPageEditor] OCR scan font built: " + scanFont.family +
            " (" + scanFont.glyphCount + " glyphs traced from the scan)");
        }
      }
    } catch (err) {
      console.warn("[JsonPageEditor] OCR scan-font build failed; using substitute font:",
        err && err.message ? err.message : err);
      scanFont = null;
    }
    var ocrFamily = scanFont && scanFont.family ? scanFont.family : "Helvetica";
    // Pages mixing typefaces get one traced font per style cluster; each line
    // maps to its cluster's family (falling back to the primary).
    var familyForLine = function (ln) {
      if (scanFont && scanFont.lineFamilyByLine && scanFont.lineFamilyByLine.get(ln)) {
        return scanFont.lineFamilyByLine.get(ln);
      }
      return ocrFamily;
    };
    (lines || []).forEach(function (ln) {
      if (!ln || !ln.text) return;
      var leftPt = ln.x0 / sx;
      var rightPt = ln.x1 / sx;
      var topPt = ln.y0 / sy;
      var botPt = ln.y1 / sy;
      // Shared, normalized line metrics — no per-glyph size/baseline jitter.
      var fontSize = Math.max(4, (Number(ln.fontHeight) || (ln.y1 - ln.y0)) / sy);
      var baseTop = (ln.baselineY != null ? ln.baselineY : ln.y1) / sy;
      var baselinePtY = round2((normalize ? normalizedH : pageHeight) - baseTop);
      // Detect the line's ink AND background colour from the scan in one pass.
      var det = img
        ? detectInkAndBackground(img, canvas.width, canvas.height, ln.x0, ln.y0, ln.x1, ln.y1, [0, 0, 0], [1, 1, 1])
        : { ink: [0, 0, 0], bg: [1, 1, 1] };
      var color = [round2(det.ink[0]), round2(det.ink[1]), round2(det.ink[2])];
      var bgColor = [round2(det.bg[0]), round2(det.bg[1]), round2(det.bg[2])];
      var pad = Math.max(0.3, fontSize * 0.05);
      var mkElement = function (text, ex0, ex1, ey0, ey1) {
        return {
          type: "text",
          text: text,
          x: round2(ex0),
          y: baselinePtY,
          fontSize: round2(fontSize),
          advanceWidth: Math.max(1, ex1 - ex0),
          // Report the true (scanned) width so alignment detection sees the
          // line reach the right margin and infers justify when the scan is
          // justified, and so applySpanWidthCorrection can align the rendered
          // width to the scan's.
          sourceAdvanceWidth: Math.max(1, ex1 - ex0),
          font: familyForLine(ln),
          sourceFontAlias: familyForLine(ln),
          color: color,
          rotation: 0,
          __ocr: true,
          __ocrBox: {
            left: round2(ex0 - pad),
            top: round2(ey0 - pad),
            width: round2((ex1 - ex0) + pad * 2),
            height: round2((ey1 - ey0) + pad * 2),
            // Local background colour sampled from the scan, used to cover the
            // scanned ink on edit instead of a hard white (which patches badly
            // on coloured paper / shaded cells).
            bg: bgColor
          }
        };
      };
      // ONE element per WORD, pinned at the word's exact scanned x. A single
      // per-line element accumulated horizontal drift: the substitute/traced
      // font never matches the scan's pitch exactly, so by mid-line the render
      // slid visibly off the ink. Per-word pinning resets the error at every
      // word (each word starts at its true x; only intra-word width can drift,
      // and applySpanWidthCorrection aligns that). Word geometry comes from
      // tesseract's symbol boxes (chars carry wordStart flags); lines without
      // symbol boxes (large-text recovery) fall back to one line element.
      var words = [];
      (ln.chars || []).forEach(function (chr) {
        if (chr.wordStart || !words.length) words.push([]);
        words[words.length - 1].push(chr);
      });
      var lineWordTexts = String(ln.text).split(/\s+/).filter(Boolean);
      if (words.length && words.length === lineWordTexts.length) {
        words.forEach(function (wchars, wi) {
          var wx0 = Infinity, wx1 = -Infinity, wy0 = Infinity, wy1 = -Infinity;
          wchars.forEach(function (chr) {
            if (chr.x0 < wx0) wx0 = chr.x0;
            if (chr.x1 > wx1) wx1 = chr.x1;
            if (chr.y0 < wy0) wy0 = chr.y0;
            if (chr.y1 > wy1) wy1 = chr.y1;
          });
          if (!(wx1 > wx0)) return;
          // Use tesseract's WORD TEXT (split from the line text, which carries
          // its language-model corrections) rather than concatenated symbols —
          // symbols occasionally drop/merge low-confidence characters.
          // Vertical geometry stays LINE-level: a lowercase word's own bbox top
          // is its x-height, and feeding that into the line-box math dropped
          // the rendered text by the cap-to-x gap (~40% of the line height).
          elements.push(mkElement(lineWordTexts[wi], wx0 / sx, wx1 / sx, topPt, botPt));
        });
      } else {
        elements.push(mkElement(ln.text, leftPt, rightPt, topPt, botPt));
      }
    });
    // No upfront white-out: the scan stays fully visible. White cover is applied
    // per character only when that character is actually edited (see input
    // handler), so unedited text remains the original image.
    // Release the large OCR raster's backing store now that recognition and
    // font tracing are done — otherwise it lingers as native canvas memory
    // through the whole edit session, stacked on top of the edit-mode 2x
    // background canvas.
    try { img = null; if (canvas) { canvas.width = 1; canvas.height = 1; } } catch (_) {}
    // Terminate the tesseract worker: its WASM heap (grown to fit this page's
    // raster — often 100s of MB of NATIVE memory) stays allocated for the whole
    // edit session otherwise, leaving no headroom, so the tab crashed once the
    // user started typing (each keystroke's transient allocations tipped it
    // over). Freeing it here, before editing begins, is the fix. A later
    // scanned page lazily re-inits the worker.
    try { if (window.__pdfOcr && typeof window.__pdfOcr.terminate === "function") window.__pdfOcr.terminate(); } catch (_) {}
    return {
      elements: elements,
      // Rotated page normalized to the recognized orientation: the caller
      // rebuilds the page as an unrotated page of these dims with the raster
      // as its image (original sideways image objects are dropped).
      normalized: normalize && pageRaster ? { width: normalizedW, height: normalizedH, raster: pageRaster } : null,
      whiteRects: null,
      // Traced scan font (TTF bytes) — registered as a model font asset by the
      // caller so the edit DOM face and the save-time embed both use it.
      fontProgram: scanFont && scanFont.bytes
        ? { family: scanFont.family, bytes: scanFont.bytes, blurEm: Number(scanFont.blurEm) || 0 }
        : null,
      // All traced style-cluster fonts (the primary plus any secondary
      // typefaces found on the page) — each becomes its own font asset.
      fontPrograms: scanFont && Array.isArray(scanFont.fonts)
        ? scanFont.fonts.map(function (f) {
            return { family: f.family, bytes: f.bytes, blurEm: Number(f.blurEm) || 0 };
          })
        : null
    };
  }

  async function renderTextFreePageBackground(pageData, model) {
    if (!pageData || typeof window.renderPage !== "function" || !model || !model.page) return null;
    var canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(Number(model.page.width) || Number(pageData.width) || 612));
    canvas.height = Math.max(1, Math.round(Number(model.page.height) || Number(pageData.height) || 792));
    var hadHeadlessFlag = Object.prototype.hasOwnProperty.call(window, "__PDF_RENDER_HEADLESS");
    var previousHeadless = window.__PDF_RENDER_HEADLESS;
    var hadSkipImagesFlag = Object.prototype.hasOwnProperty.call(window, "__PDF_JSON_EDIT_SKIP_IMAGES");
    var previousSkipImages = window.__PDF_JSON_EDIT_SKIP_IMAGES;
    var hadSkipVectorsFlag = Object.prototype.hasOwnProperty.call(window, "__PDF_JSON_EDIT_SKIP_VECTORS");
    var previousSkipVectors = window.__PDF_JSON_EDIT_SKIP_VECTORS;
    try {
      window.__PDF_RENDER_HEADLESS = true;
      // Images are drawn as interactive overlays (buildImageOverlays); keep them
      // out of the baked background to avoid a double-paint and to let drag/
      // resize/replace/delete show through. But skip ONLY the images that were
      // actually extracted as overlay elements: images nested inside Form
      // XObjects are often NOT extracted, and blanket-skipping erased them from
      // the page entirely (e.g. white TOC boxes vanished, leaving text floating
      // on the photo). Identity is geometric — resource names are ambiguous
      // (a form's inner /Im0 can shadow the page's /Im0).
      // NOTE: the blanket __PDF_JSON_EDIT_SKIP_IMAGES flag is intentionally NOT
      // set here any more: nested renderers (transparency-group forms, inline
      // images) honored it via their own gates and erased images that were
      // never extracted as overlays. The rect list below is the only skip.
      // Each element publishes BOTH y-interpretations (bottom-origin and
      // top-origin) because some extraction paths store image y top-origin.
      var pageHForRects = Number(model.page.height) || canvas.height;
      var skipRects = [];
      (model.page.elements || [])
        .filter(function (el) {
          // Background-class images (locked full-page photos) stay IN the baked
          // background: pulling them out as overlays hoisted them ABOVE content
          // painted after them (semi-transparent boxes, rules), hiding it.
          return el && el.type === "image" && !el.__jsonOmitted && !isBackgroundImage(el, model);
        })
        .forEach(function (el) {
          var w = Number(el.width) || 0, h = Number(el.height) || 0, x = Number(el.x) || 0, y = Number(el.y) || 0;
          skipRects.push({ left: x, top: pageHForRects - y - h, width: w, height: h });
          skipRects.push({ left: x, top: y, width: w, height: h });
        });
      window.__PDF_JSON_EDIT_SKIP_IMAGE_RECTS = skipRects;
      if (model.page.__skipVectorBackground === true || model.page.__bulkDeleteContentKind === "vectors") {
        window.__PDF_JSON_EDIT_SKIP_VECTORS = true;
      }
      await window.renderPage(
        Object.assign({}, pageData, {
          layerMode: "base",
          renderIntent: "json-edit-background",
          width: Number(model.page.width) || pageData.width,
          height: Number(model.page.height) || pageData.height,
          skipVectorPainting: model.page.__skipVectorBackground === true || model.page.__bulkDeleteContentKind === "vectors"
        }),
        canvas,
        null
      );
      // OCR pages: white out the scanned ink under each recognised word so the
      // editable OCR text reads cleanly over a blank background.
      var rects = model.page && model.page.__ocrWhiteRects;
      if (Array.isArray(rects) && rects.length) {
        var bctx = canvas.getContext("2d");
        if (bctx) {
          var bsx = canvas.width / (Number(model.page.width) || canvas.width);
          var bsy = canvas.height / (Number(model.page.height) || canvas.height);
          bctx.save();
          bctx.fillStyle = "#fff";
          rects.forEach(function (r) {
            bctx.fillRect(r.left * bsx, r.top * bsy, r.width * bsx, r.height * bsy);
          });
          bctx.restore();
        }
      }
      return canvas;
    } catch (err) {
      console.warn("[JsonPageEditor] Text-free background render failed:", err && err.message ? err.message : err);
      return null;
    } finally {
      if (hadHeadlessFlag) window.__PDF_RENDER_HEADLESS = previousHeadless;
      else delete window.__PDF_RENDER_HEADLESS;
      if (hadSkipImagesFlag) window.__PDF_JSON_EDIT_SKIP_IMAGES = previousSkipImages;
      else delete window.__PDF_JSON_EDIT_SKIP_IMAGES;
      delete window.__PDF_JSON_EDIT_SKIP_IMAGE_RECTS;
      if (hadSkipVectorsFlag) window.__PDF_JSON_EDIT_SKIP_VECTORS = previousSkipVectors;
      else delete window.__PDF_JSON_EDIT_SKIP_VECTORS;
    }
  }

  function pdfLooksEncrypted(bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length) return false;
    var tail = bytes.slice(Math.max(0, bytes.length - 4096));
    var text = new TextDecoder("latin1").decode(tail);
    return /\/Encrypt\b/.test(text);
  }

  // NativePDFWriter reads raw stream bytes and cannot decrypt; on encrypted
  // PDFs the converted page comes out as garbage and JSON editing silently
  // falls back to legacy mode. Route through qpdf (empty password covers the
  // common owner-password-only case) before converting.
  async function maybeDecryptForJsonEdit(bytes) {
    try {
      if (!pdfLooksEncrypted(bytes)) return bytes;
      var qpdf = window.__qpdfStructure;
      if (!qpdf || typeof qpdf.decryptPdf !== "function") return bytes;
      var decrypted = await qpdf.decryptPdf(bytes, "");
      if (decrypted && decrypted.length) {
        console.log("[JsonPageEditor] Decrypted source PDF via qpdf for JSON editing");
        return decrypted instanceof Uint8Array ? decrypted : new Uint8Array(decrypted);
      }
    } catch (err) {
      console.warn("[JsonPageEditor] qpdf decrypt failed; using original bytes:", err && err.message ? err.message : err);
    }
    return bytes;
  }

  // One editing session per page. Historically the editor held a single
  // global model, so editing was one-shot: entering on another page (or a
  // second time) silently overwrote the model and lost the first page's
  // edits. Sessions are suspended/resumed as the user moves between pages
  // and ALL dirty sessions are patched into the PDF on save.
  var sessions = Object.create(null);

  function snapshotCurrentSession() {
    if (!Number.isFinite(Number(state.pageIndex)) || !state.model) return;
    var pageData = state.pageDiv && state.pageDiv.__pdfPageData || {};
    var previous = sessions[state.pageIndex] || {};
    sessions[state.pageIndex] = {
      model: state.model,
      pageDiv: state.pageDiv,
      sourcePageData: state.sourcePageData,
      originalHtml: state.originalHtml,
      dirty: state.dirty,
      pageKey: String(pageData.pageKey ||
        (state.pageDiv && state.pageDiv.dataset && state.pageDiv.dataset.pageKey) ||
        previous.pageKey ||
        (state.sourcePageData && state.sourcePageData.pageKey) ||
        "")
    };
  }

  async function resumeSession(index) {
    var session = sessions[index];
    if (!session) return false;
    state.model = session.model;
    state.sourcePageData = session.sourcePageData;
    state.originalHtml = session.originalHtml;
    state.dirty = session.dirty;
    state.pageIndex = index;
    state.pageDiv = session.pageDiv && session.pageDiv.isConnected ? session.pageDiv : pageDivAt(index);
    session.pageDiv = state.pageDiv;
    state.activeBox = null;
    state.selectedSpans = [];
    state.selectedRanges = [];
    window.__pdfJsonPageModel = state.model;
    if (state.pageDiv && (session.forceRebuild || !state.pageDiv.querySelector(".json-edit-page"))) {
      // The viewer re-rendered this page since we left it — rebuild the
      // editable surface from the session's model.
      var background = await renderTextFreePageBackground(state.sourcePageData, state.model);
      captureViewSnapshot(state.pageDiv);
      state.pageDiv.innerHTML = "";
      state.pageDiv.classList.add("json-page-host");
      state.pageDiv.__pdfTextLines = [];
      state.pageDiv.appendChild(buildEditablePage(state.model, background));
      session.forceRebuild = false;
    }
    resetHistory();
    return true;
  }

  async function enter() {
    var __tt = (typeof window !== "undefined" && window.__PDF_DBG_TIME) ? performance.now() : 0;
    var __lap = __tt ? function (n) { var now = performance.now(); console.log("[enter-time] " + n + ": " + Math.round(now - __tt) + "ms"); __tt = now; } : function () {};
    var index = currentPageIndex();
    if (state.active && state.pageIndex === index && state.model) return true;
    if (state.active && state.model) {
      commitOpenEdits();
      snapshotCurrentSession();
    }
    if (await resumeSession(index)) {
      state.active = true;
      window.__PDF_JSON_EDIT_MODE_ACTIVE = true;
      restoreEditOverlayInteractivity();
      restoreLoadedAnnotationLayer();
      return true;
    }
    if (typeof window.NativePDFWriter !== "function" ||
        typeof window.PDFToMakerConverter !== "function" ||
        typeof window.PDFGenerator !== "function") {
      throw new Error("JSON PDF editing modules have not loaded.");
    }
    var bytes = state.sourceBytes instanceof Uint8Array && state.sourceBytes.length
      ? state.sourceBytes
      : await maybeDecryptForJsonEdit(sourceBytes());
    var pageDiv = pageDivAt(index);
    if (!pageDiv) throw new Error("The current page has not rendered yet.");
    var sourcePageData = pageDiv.__pdfPageData || null;
    var writer = new window.NativePDFWriter(bytes);
    await writer.init();
    __lap("writer.init");
    var converter = new window.PDFToMakerConverter(writer);
    await converter.convertPage(index);
    __lap("convertPage");
    var extracted = converter.getPDFMaker().pages[0];
    if (!extracted) throw new Error("The current page could not be converted to JSON.");
    // CropBox handling: a viewer (and our background render) shows the CropBox
    // sub-rectangle, not the full MediaBox. Build the editable model in CropBox
    // space — page sized to the crop, element coordinates shifted by the crop
    // origin — so the text overlay lines up with the crop-rendered background and
    // the page fits its host. The origin is added back on save (editedPage) so
    // content still lands MediaBox-absolute in the (preserved) page dictionary.
    // No-op when there is no CropBox / it equals the MediaBox.
    var __pageObjForBox = converter.getPageObject(index);
    var __mediaBoxAbs = __pageObjForBox
      ? converter._getMediaBox(__pageObjForBox)
      : (extracted.mediaBox || [0, 0, extracted.width, extracted.height]);
    var __cropBoxAbs = __pageObjForBox ? converter._getCropBox(__pageObjForBox) : __mediaBoxAbs;
    var __cropOffsetX = Number(__cropBoxAbs[0]) || 0;
    var __cropOffsetY = Number(__cropBoxAbs[1]) || 0;
    var __cropW = (Number(__cropBoxAbs[2]) || 0) - __cropOffsetX;
    var __cropH = (Number(__cropBoxAbs[3]) || 0) - __cropOffsetY;
    var __hasCrop = (__cropW > 0 && __cropH > 0) && (
      Math.abs(__cropBoxAbs[0] - __mediaBoxAbs[0]) > 0.01 ||
      Math.abs(__cropBoxAbs[1] - __mediaBoxAbs[1]) > 0.01 ||
      Math.abs(__cropBoxAbs[2] - __mediaBoxAbs[2]) > 0.01 ||
      Math.abs(__cropBoxAbs[3] - __mediaBoxAbs[3]) > 0.01
    );
    if (__cropW > 0 && __cropH > 0) {
      extracted.width = __cropW;
      extracted.height = __cropH;
      extracted.mediaBox = [0, 0, __cropW, __cropH];
    }
    if (!sourcePageData) {
      try {
        var pageObjForRender = converter.getPageObject(index);
        var pageResourcesForRender = pageObjForRender ? await converter.getPageResources(pageObjForRender) : null;
        var pageContentBytesForRender = await converter.getPageContentStream(index);
        var pageFontCacheForRender = pageObjForRender
          ? await converter.buildFontCache(pageResourcesForRender || {}, pageObjForRender)
          : new Map();
        sourcePageData = {
          content: pageContentBytesForRender ? new TextDecoder("latin1").decode(pageContentBytesForRender) : "",
          contentBytes: pageContentBytesForRender || new Uint8Array(),
          fontCache: pageFontCacheForRender || new Map(),
          width: extracted.width,
          height: extracted.height,
          // Render the ABSOLUTE CropBox region (renderPage offsets content by the
          // box origin), so this fallback background matches the cropped view.
          pageBox: __cropBoxAbs || extracted.mediaBox || [0, 0, extracted.width, extracted.height],
          xrefEntries: writer.xrefTable,
          objects: writer.objects,
          fileBytes: bytes,
          pageDict: pageObjForRender ? (pageObjForRender.dictStr || pageObjForRender.raw || "") : "",
          pageKey: pageObjForRender ? (pageObjForRender.num + " " + (pageObjForRender.gen || 0)) : "",
          currentPageKey: pageObjForRender ? (pageObjForRender.num + " " + (pageObjForRender.gen || 0)) : "",
          pageIndex: index
        };
      } catch (err) {
        console.warn("[JsonPageEditor] Failed to build render data for edit background:", err && err.message ? err.message : err);
      }
    }
    state.sourceBytes = bytes;
    state.sourcePageData = sourcePageData;
    state.writer = writer;
    state.pageIndex = index;
    state.pageDiv = pageDiv;
    state.originalHtml = pageDiv.innerHTML;
    var elements = extracted.elements || [];
    // Shift the native (MediaBox-absolute) elements into CropBox space so they
    // line up with the crop-rendered background. OCR elements (built below from
    // the crop raster) are already crop-relative, so this must run on the native
    // elements first.
    if (__hasCrop) {
      elements.forEach(function (el) {
        if (!el) return;
        if (Number.isFinite(Number(el.x))) el.x = Number(el.x) - __cropOffsetX;
        if (Number.isFinite(Number(el.y))) el.y = Number(el.y) - __cropOffsetY;
        if (Number.isFinite(Number(el.__srcOriginalX))) el.__srcOriginalX = Number(el.__srcOriginalX) - __cropOffsetX;
        if (Number.isFinite(Number(el.__srcOriginalY))) el.__srcOriginalY = Number(el.__srcOriginalY) - __cropOffsetY;
      });
    }
    // OCR fallback for scanned / image-only pages. Normal text PDFs must stay on
    // the native PDF text path so their fonts, spacing, and save behavior remain
    // editable as source text.
    var ocrWhiteRects = null;
    var ocrFontPrograms = null;
    try {
      // looksLikeOcrPage only scans the PAGE content string for text operators,
      // so a page whose text lives inside a Form XObject (page shows just
      // "/X2 Do") looks image-only and wrongly triggers OCR — burying the real,
      // correctly-extracted text under garbage OCR glyphs. The converter DOES
      // recurse into forms, so if it already produced real text elements, trust
      // them and skip OCR.
      // The converter recursed into the page's Form XObjects and already
      // produced real text, but the page content string itself has no text
      // operators (text lives in "/X2 Do") — exactly the shape looksLikeOcrPage
      // misreads as an image-only scan. Suppress OCR in that case so the real
      // text isn't buried under garbage. (An invisible Tr-3 OCR layer DOES have
      // text operators in the page string, so it still OCRs as before.)
      var pageContentStr = (sourcePageData && typeof sourcePageData.content === "string") ? sourcePageData.content : "";
      var formHiddenRealText = modelHasTextElements(elements) &&
        !/\b(?:BT|Tj|TJ|'|")\b/.test(pageContentStr);
      // A page that already carries a substantial embedded text layer (e.g. a
      // scan with its own invisible Tr-3 OCR text) must NOT be re-OCR'd: the
      // embedded layer is accurate and correctly positioned, whereas re-running
      // tesseract is slow (stalls over a long document) and misplaces redaction
      // boxes. looksLikeOcrPage keys purely on "image + invisible text" and can't
      // tell a good embedded layer from a garbage one, so guard it here.
      var pageRotUsableM = String((sourcePageData && sourcePageData.pageDict) || "").match(/\/Rotate\s+(-?\d+)/);
      var haveUsableTextLayer = modelTextLooksUsable(elements, pageRotUsableM ? parseInt(pageRotUsableM[1], 10) : 0);
      var needsOcrFallback = window.__pdfOcr && !formHiddenRealText && !haveUsableTextLayer &&
        window.__pdfOcr.looksLikeOcrPage(sourcePageData && sourcePageData.content);
      if (needsOcrFallback) {
        if (typeof window.setEditModeStatus === "function") window.setEditModeStatus("Running OCR…");
        var ocrResult = await buildOcrTextElements(sourcePageData, extracted.width, extracted.height);
        if (ocrResult && ocrResult.elements.length) {
          if (ocrResult.normalized) {
            // Rotated scan normalized: the page becomes an UNROTATED page in
            // the recognized orientation, its image is the upright raster
            // (the original sideways image objects are dropped — they only
            // made sense under the old /Rotate).
            elements = [{
              type: "image",
              data: ocrResult.normalized.raster,
              x: 0,
              y: 0,
              width: ocrResult.normalized.width,
              height: ocrResult.normalized.height,
              __ocrPageRaster: true
            }].concat(ocrResult.elements);
            extracted.width = ocrResult.normalized.width;
            extracted.height = ocrResult.normalized.height;
            extracted.mediaBox = [0, 0, ocrResult.normalized.width, ocrResult.normalized.height];
            sourcePageData.__kpRotationNormalized = true;
            console.info("[JsonPageEditor] OCR: rotated page normalized to " +
              ocrResult.normalized.width + "x" + ocrResult.normalized.height + " upright space.");
          } else {
            // Drop any existing unusable/invisible text; keep images/other as background.
            elements = elements.filter(function (el) { return el && el.type !== "text"; })
              .concat(ocrResult.elements);
          }
          ocrWhiteRects = ocrResult.whiteRects;
          ocrFontPrograms = ocrResult.fontPrograms || (ocrResult.fontProgram ? [ocrResult.fontProgram] : null);
        }
      }
    } catch (err) {
      console.warn("[JsonPageEditor] OCR failed; leaving page as-is:", err && err.message ? err.message : err);
    }
    // Vectorized / outlined text: the page paints marks but exposes NO editable
    // text and NO image for the OCR heuristic above (its glyphs are drawn as
    // vector paths). There is nothing to edit as source text — tell the user and
    // offer OCR, which rasterises the rendered page and recovers the text.
    if (!ocrWhiteRects && !modelHasTextElements(elements) && !pageDataHasTextOperators(sourcePageData)
        && pageHasVisibleMarks(sourcePageData) && window.__pdfOcr) {
      // Non-blocking: a window.confirm() here FROZE edit-mode entry whenever no
      // one answered it (automation, background tabs) — enter() simply never
      // resolved. Default to skipping the slow/approximate OCR and surface the
      // situation as a status note; opt in explicitly with
      // window.__KEYPDF_VECTOR_OCR = true before entering edit mode.
      var runVectorOcr = (typeof window !== "undefined" && window.__KEYPDF_VECTOR_OCR === true);
      if (!runVectorOcr) {
        console.info("[JsonPageEditor] Page text is vectorized (outlines) — no editable text. Set window.__KEYPDF_VECTOR_OCR = true and re-enter edit mode to OCR it.");
        if (typeof window.setEditModeStatus === "function") {
          try { window.setEditModeStatus("No editable text on this page", "Its text is drawn as vector outlines. OCR can approximate it (see console)."); } catch (_) {}
        }
      }
      if (runVectorOcr) {
        try {
          if (typeof window.setEditModeStatus === "function") window.setEditModeStatus("Running OCR…");
          var vOcr = await buildOcrTextElements(sourcePageData, extracted.width, extracted.height);
          if (vOcr && vOcr.elements.length) {
            elements = elements.filter(function (el) { return el && el.type !== "text"; }).concat(vOcr.elements);
            ocrWhiteRects = vOcr.whiteRects;
            ocrFontPrograms = vOcr.fontPrograms || (vOcr.fontProgram ? [vOcr.fontProgram] : null);
          }
        } catch (err2) {
          console.warn("[JsonPageEditor] vectorized-page OCR failed:", err2 && err2.message ? err2.message : err2);
        }
      }
    }
    // Only hard-fail when conversion DROPPED text: zero text elements for a
    // page whose content shows text. A model whose text elements are all
    // whitespace is a faithful conversion of a whitespace-only page (e.g. an
    // empty Google-Docs table: every cell is one <0003> Tj hex show that the
    // PDF's own ToUnicode maps to a space — pageTextOperatorsAreWhitespaceOnly
    // can't see that because it treats any HEX show as real text). Refusing to
    // open the editor there blocks editing a visibly empty page.
    var convProducedTextElements = (elements || []).some(function (el) {
      return el && el.type === "text";
    });
    if (!modelHasTextElements(elements) && !convProducedTextElements
        && pageDataHasTextOperators(sourcePageData)
        && !pageTextOperatorsAreWhitespaceOnly(sourcePageData)) {
      throw new Error("JSON page conversion produced no editable text for a text page.");
    }
    // PDF text matrices yield sizes like 7.994999516875006. Hold model numbers
    // at 3 significant figures (the UI rounds further for display) — plenty of
    // layout fidelity without the float noise leaking into inputs or exports.
    var toSigFigs = function (value, sig) {
      var n = Number(value);
      if (!Number.isFinite(n) || n === 0) return n;
      var mag = Math.pow(10, sig - Math.ceil(Math.log10(Math.abs(n))));
      return Math.round(n * mag) / mag;
    };
    elements.forEach(function (element) {
      if (!element || element.type !== "text") return;
      if (Number.isFinite(Number(element.fontSize))) element.fontSize = toSigFigs(Number(element.fontSize), 3);
      if (Number.isFinite(Number(element.charSpacing))) element.charSpacing = toSigFigs(Number(element.charSpacing), 3);
    });
    __lap("pre-fonts");
    var assets = await buildCanonicalFontAssets(elements, converter);
    __lap("buildCanonicalFontAssets");
    assets = await supplementFontsFromViewer(elements, pageDiv, assets);
    __lap("supplementFontsFromViewer");
    // Traced OCR scan fonts (one per typeface cluster on the page): register
    // each as a regular model font asset so loadModelFonts installs the
    // browser faces (edit DOM shows the scanned letterforms) and the save
    // path embeds the TTFs like any other font. Elements point at their
    // line's cluster font via element.font (set in buildOcrTextElements).
    if (Array.isArray(ocrFontPrograms) && ocrFontPrograms.length) {
      var ocrAssetByFamily = new Map();
      ocrFontPrograms.forEach(function (program, pi) {
        if (!(program && program.bytes instanceof Uint8Array && program.bytes.length)) return;
        var ocrFontAsset = {
          id: pi === 0 ? "font-ocr-scan" : "font-ocr-scan-" + (pi + 1),
          name: program.family,
          aliases: [program.family],
          originalType: "truetype",
          sourceProgram: { type: "truetype", bytes: program.bytes },
          exportProgram: { type: "truetype", name: program.family, bytes: program.bytes },
          // Scan AA softness (em fraction) — applied as a display blur when
          // OCR text is revealed so it matches the blur of the scan around it.
          __ocrBlurEm: Number(program.blurEm) || 0
        };
        assets.push(ocrFontAsset);
        ocrAssetByFamily.set(program.family, ocrFontAsset.id);
      });
      if (ocrAssetByFamily.size) {
        var primaryOcrAssetId = ocrAssetByFamily.values().next().value;
        elements.forEach(function (el) {
          if (!el || el.type !== "text" || !el.__ocr) return;
          el.fontAssetId = ocrAssetByFamily.get(el.font) || primaryOcrAssetId;
        });
      }
    }
    // Display rotation (/Rotate) lives in the page dict. The model + elements stay
    // in UNROTATED user space (so save round-trips unchanged); rotation is applied
    // only as a display transform when the editable layer is built.
    var pageRotation = 0;
    var rotateMatch = String((sourcePageData && sourcePageData.pageDict) || "").match(/\/Rotate\s+(-?\d+)/);
    if (rotateMatch) pageRotation = (((parseInt(rotateMatch[1], 10) || 0) % 360) + 360) % 360;
    // OCR normalized the page into an upright space: the dict /Rotate no
    // longer applies to the rebuilt content.
    if (sourcePageData && sourcePageData.__kpRotationNormalized) pageRotation = 0;
    state.model = {
      schema: "keypdf.page-model",
      version: 1,
      coordinateSystem: "PDF points; origin at bottom-left",
      page: {
        width: extracted.width,
        height: extracted.height,
        rotation: pageRotation,
        mediaBox: extracted.mediaBox || [0, 0, extracted.width, extracted.height],
        elements: elements,
        __tableCellRects: shiftTableCellRects(extracted.__tableCellRects, __hasCrop ? __cropOffsetX : 0, __hasCrop ? __cropOffsetY : 0),
        __tableSegments: shiftTableSegments(extracted.__tableSegments, __hasCrop ? __cropOffsetX : 0, __hasCrop ? __cropOffsetY : 0),
        __columnGutters: shiftColumnGutters(extracted.__columnGutters, __hasCrop ? __cropOffsetX : 0),
        __ocrWhiteRects: ocrWhiteRects,
        __sourceContent: extracted.__sourceContent || (sourcePageData && sourcePageData.content) || "",
        __sourceStreams: extracted.__sourceStreams || { page: (extracted.__sourceContent || (sourcePageData && sourcePageData.content) || "") },
        // Crop origin (PDF pts) to add back on export so content lands
        // MediaBox-absolute in the preserved page dict. Null when uncropped.
        __cropOffset: __hasCrop ? { x: __cropOffsetX, y: __cropOffsetY } : null
      },
      assets: {
        fonts: assets
      }
    };
    await loadModelFonts(state.model);
    __lap("loadModelFonts");
    // PDFs that position every glyph with its own Td and give the CID font no
    // /Widths arrive with no per-glyph sourceAdvanceWidth, which makes the edit
    // layout re-space them from the fallback font's metrics (dropped/merged
    // letters). Backfill the true advances from the glyph x-positions first.
    deriveAdvanceWidthsFromPositions(state.model);
    // Anchor existing highlight annotations to the text runs they cover so they
    // follow edits (see importHighlightsIntoModel). Uses the current page index.
    importHighlightsIntoModel(state.model, Number(state.pageIndex) || 0);
    var backgroundCanvas = await renderTextFreePageBackground(sourcePageData, state.model);
    __lap("renderBackground");
    installStyles();
    bindPropertiesPanel();
    captureViewSnapshot(pageDiv);
    pageDiv.innerHTML = "";
    pageDiv.classList.add("json-page-host");
    pageDiv.__pdfTextLines = [];
    pageDiv.appendChild(buildEditablePage(state.model, backgroundCanvas));
    __lap("buildEditablePage");
    resetHistory();
    // Same focus-scroll protection for the host (see buildEditablePage).
    pageDiv.addEventListener("scroll", function () {
      if (pageDiv.scrollLeft) pageDiv.scrollLeft = 0;
      if (pageDiv.scrollTop) pageDiv.scrollTop = 0;
    });
    state.active = true;
    state.dirty = false;
    window.__PDF_JSON_EDIT_MODE_ACTIVE = true;
    window.__pdfJsonPageModel = state.model;
    restoreEditOverlayInteractivity();
    restoreLoadedAnnotationLayer();
    snapshotCurrentSession();
    bindEditPageSwitcher();
    return true;
  }

  // Undo the pointer-events:none that exit() paints on the kept edit overlay, so
  // re-entering edit mode (including the resumeSession reuse path, which does not
  // rebuild the DOM) makes the textboxes clickable again.

  // Entering edit mode replaces the page div's children, which deletes the
  // LOADED-annotation overlay (the canvas that draws the PDF's own /Annots).
  // Annotations then "disappeared in edit mode" and only reappeared when a
  // zoom-triggered re-render happened to refresh them. The per-node render
  // state survives on the page div, so ask the annotation module to rebuild
  // its layer over the fresh edit DOM.
  function restoreLoadedAnnotationLayer() {
    try {
      if (state.pageDiv && state.pageDiv.__pdfLoadedAnnotationRenderState &&
          typeof window.__pdfRefreshLoadedAnnotationLayer === "function") {
        window.__pdfRefreshLoadedAnnotationLayer(state.pageDiv);
      }
    } catch (_) { /* best-effort overlay restore */ }
  }

  function restoreEditOverlayInteractivity() {
    Array.prototype.slice.call(document.querySelectorAll(".json-edit-page, .json-edit-textbox"))
      .forEach(function (el) { el.style.pointerEvents = ""; });
  }

  // While edit mode is on, clicking a page that isn't the current session's
  // page switches the editor to it (suspending the current session).
  function bindEditPageSwitcher() {
    if (document.documentElement.dataset.jsonPageSwitcherBound === "1") return;
    document.documentElement.dataset.jsonPageSwitcherBound = "1";
    document.addEventListener("mousedown", function (event) {
      if (!state.active) return;
      var pageDiv = event.target && event.target.closest && event.target.closest(".pdf-page");
      if (!pageDiv) return;
      var index = parseInt(pageDiv.dataset && pageDiv.dataset.pageIndex, 10);
      if (!Number.isFinite(index) || index === state.pageIndex) return;
      window.__currentPageIndex = index;
      enter().catch(function (err) {
        console.warn("[JsonPageEditor] Page switch failed:", err && err.message ? err.message : err);
      });
    }, true);
  }

  // The export program is usually the document's SUBSET font — it only has
  // glyphs for characters the original page used. Typed characters outside
  // that set (digits, symbols…) map to GID 0 and render as rectangles in the
  // saved PDF, while the editor looks fine because the browser silently falls
  // back to Arial. Check coverage via the font's cmap so such elements can be
  // exported with a standard font instead.
  function exportProgramCoversText(asset, text) {
    var program = asset && asset.exportProgram;
    var bytes = program && program.bytes;
    if (!(bytes instanceof Uint8Array) || typeof window.TTF !== "function") return true;
    if (!("__exportCmapFont" in asset)) {
      try {
        var ttf = new window.TTF(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        ttf.parse();
        asset.__exportCmapFont = typeof ttf.cmap === "function" ? ttf : null;
      } catch (_) {
        asset.__exportCmapFont = null;
      }
    }
    if (!asset.__exportCmapFont) return true; // coverage unknown — keep embedded font
    var value = String(text || "");
    for (var i = 0; i < value.length; i++) {
      if (/\s/.test(value.charAt(i))) continue;
      var cp = value.codePointAt(i);
      if (cp > 0xFFFF) i++;
      var gid = 0;
      try {
        gid = asset.__exportCmapFont.cmap(cp) || 0;
        // Symbol fonts map ASCII into the F0xx private-use range.
        if (!gid && cp >= 0x20 && cp < 0x100) gid = asset.__exportCmapFont.cmap(0xF000 + cp) || 0;
      } catch (_) { gid = 0; }
      if (!gid) return false;
      // A SUBSET font commonly keeps the cmap entry for a code point but DROPS
      // its outline (only the glyphs the document actually used were embedded).
      // cmap(cp) then returns a non-zero gid whose glyph is EMPTY — it renders
      // blank ("I typed q, it's empty"). Treat a zero-length glyph as uncovered
      // so the missing-glyph fallback swaps in a full face (Tinos/etc.).
      if (typeof asset.__exportCmapFont.glyphRange === "function") {
        try {
          var range = asset.__exportCmapFont.glyphRange(gid);
          if (!range || !(Number(range.length) > 0)) return false;
        } catch (_) { /* can't tell — fall through, keep embedded */ }
      }
    }
    return true;
  }

  function fontAssetForElement(element) {
    var fonts = (state.model && state.model.assets && state.model.assets.fonts) || [];
    return fonts.find(function (asset) { return asset && asset.id === element.fontAssetId; }) || null;
  }

  function elementFontLacksGlyphsForText(element, text) {
    var asset = fontAssetForElement(element);
    return !!(asset && asset.exportProgram && asset.exportProgram.bytes instanceof Uint8Array &&
      /\S/.test(String(text || "")) && !exportProgramCoversText(asset, text));
  }

  // ── Exact Google-catalog swap for out-of-subset glyphs ──
  // When the embedded subset's family IS a bundled Google font (exact family
  // match, exact weight+style variant available), the first missing glyph
  // swaps the run to that full font instead of a base-14 substitute. Prepared
  // asynchronously at typing time (applyLiveMissingGlyphFallback), consumed
  // synchronously at commit/save. Keyed by the original fontAssetId.
  var __catalogSwapByAsset = new Map();
  if (typeof window !== "undefined") window.__kpCatalogSwaps = __catalogSwapByAsset;

  function normalizedFamilyKey(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  // "OpenSans-SemiboldItalic" -> {familyKey:"opensans", weight:600, italic:true}
  function parseEmbeddedFontName(name) {
    var clean = stripSubsetPrefix(name).replace(/,/g, "-");
    var tokens = clean.split(/[-_ ]+/).filter(Boolean);
    var weight = null, italic = false;
    function classify(tok) {
      var t = tok.toLowerCase().replace(/(mt|psmt|ps)$/, "");
      var it = false;
      if (/(italic|oblique|ital)$/.test(t)) { it = true; t = t.replace(/(italic|oblique|ital)$/, ""); }
      var w = null;
      if (t) {
        if (/^(black|heavy)$/.test(t)) w = 900;
        else if (/^(extrabold|ultrabold|xbold)$/.test(t)) w = 800;
        else if (/^(bold|bd)$/.test(t)) w = 700;
        else if (/^(semibold|demibold|demi|semibd|demibd)$/.test(t)) w = 600;
        else if (/^medium$/.test(t)) w = 500;
        else if (/^(regular|normal|book|roman|rg)$/.test(t)) w = 400;
        else if (/^light$/.test(t)) w = 300;
        else if (/^(extralight|ultralight)$/.test(t)) w = 200;
        else if (/^(thin|hairline)$/.test(t)) w = 100;
        else return null;
      }
      if (w == null && !it) return null;
      return { weight: w, italic: it };
    }
    while (tokens.length > 1) {
      var got = classify(tokens[tokens.length - 1]);
      if (!got) break;
      tokens.pop();
      if (got.weight != null && weight == null) weight = got.weight;
      if (got.italic) italic = true;
    }
    return {
      familyKey: normalizedFamilyKey(tokens.join("").replace(/(MT|PSMT|PS)$/i, "")),
      weight: weight == null ? 400 : weight,
      italic: italic
    };
  }

  var _jsonCatalogNormMap = null;
  async function catalogEntryForFamilyKey(familyKey) {
    if (!familyKey) return null;
    var map = await loadJsonFontCatalog();
    if (!map) return null;
    if (!_jsonCatalogNormMap) {
      _jsonCatalogNormMap = new Map();
      map.forEach(function (entry) {
        _jsonCatalogNormMap.set(normalizedFamilyKey(entry.family), entry);
      });
    }
    return _jsonCatalogNormMap.get(familyKey) || null;
  }

  function prepareCatalogSwapForElement(element) {
    var asset = fontAssetForElement(element);
    if (!asset || __catalogSwapByAsset.has(asset.id)) return;
    __catalogSwapByAsset.set(asset.id, { status: "pending" });
    (async function () {
      var entry = null, parsed = null;
      var names = [asset.name, element.displayFontName, asset.exportProgram && asset.exportProgram.name];
      for (var i = 0; i < names.length && !entry; i++) {
        if (!names[i]) continue;
        parsed = parseEmbeddedFontName(names[i]);
        entry = await catalogEntryForFamilyKey(parsed.familyKey);
      }
      if (!entry) { __catalogSwapByAsset.set(asset.id, { status: "none" }); return; }
      // Exact variant only: the catalog must carry this precise weight+style.
      var style = parsed.italic ? "italic" : "normal";
      var variant = (entry.fonts || []).find(function (f) {
        return Number(f.weight) === parsed.weight && String(f.style) === style;
      });
      if (!variant) { __catalogSwapByAsset.set(asset.id, { status: "none" }); return; }
      try {
        var res = await fetch("./fonts-main/" + entry.dir + "/" + variant.file);
        if (!res.ok) throw new Error("HTTP " + res.status);
        var bytes = new Uint8Array(await res.arrayBuffer());
        if (!bytes.length) throw new Error("empty font file");
        var assets = state.model.assets.fonts = state.model.assets.fonts || [];
        var swapName = sanitizeFontResourceName(entry.family) +
          (parsed.weight !== 400 ? "-" + parsed.weight : "") + (parsed.italic ? "-Italic" : "");
        var swapAsset = assets.find(function (a) { return a && a.name === swapName; });
        if (!swapAsset) {
          swapAsset = {
            id: "font-swap-" + (assets.length + 1),
            name: swapName,
            aliases: [entry.family],
            originalType: /\.otf$/i.test(variant.file) ? "opentype" : "truetype",
            __sourceEmbedded: true, // full catalog font: embed it, never re-map to base14
            sourceProgram: { type: "truetype", bytes: bytes },
            exportProgram: { type: "truetype", name: swapName, bytes: bytes }
          };
          assets.push(swapAsset);
        }
        // Register the browser face so live spans render the real variant.
        try {
          var face = new FontFace(entry.family,
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            { weight: String(parsed.weight), style: style });
          await face.load();
          document.fonts.add(face);
        } catch (_) { /* face load is cosmetic; export still works */ }
        __catalogSwapByAsset.set(asset.id, {
          status: "ready",
          asset: swapAsset,
          family: entry.family,
          weight: parsed.weight,
          italic: parsed.italic
        });
      } catch (_) {
        __catalogSwapByAsset.set(asset.id, { status: "none" });
      }
    })();
  }

  function readyCatalogSwapForElement(element) {
    var entry = element && element.fontAssetId != null
      ? __catalogSwapByAsset.get(element.fontAssetId) : null;
    return entry && entry.status === "ready" ? entry : null;
  }

  function applyCatalogSwapToElement(element, swap) {
    element.displayFontName = swap.family;
    element.fontAssetId = swap.asset.id;
    element.font = swap.asset.name;
    element.fontWeight = String(swap.weight);
    element.fontStyle = swap.italic ? "italic" : "normal";
    element.__fontSwapped = true;
    delete element.sourcePdfFontMetrics;
    element.sourceEncoding = null;
    delete element.sourceAdvanceWidth;
    delete element.sourceTextArray;
    delete element.sourceTextArrayText;
    element.__forceReconstructRun = true;
  }

  // ── Font-replacement dialog state ──
  // First out-of-subset glyph per font asset asks the user what to do:
  //   'replace' — swap the run(s) to a substitute font (previous behaviour)
  //   'keep'    — keep the original font; ONLY the missing characters are
  //               exported in a substitute (per-glyph independence)
  var __kpFontSwapDecision = new Map(); // assetId -> 'replace' | 'keep'
  var __kpFontSwapChoice = new Map();   // assetId -> explicit base family ('Helvetica'|'Times'|'Courier')
  var __kpFontSwapAsked = new Set();
  if (typeof window !== "undefined") {
    window.__kpFontSwapDecisions = __kpFontSwapDecision; // debugging/probing hook
  }

  function fontSwapDecisionFor(el) {
    var id = el && (el.fontAssetId != null ? el.fontAssetId : el.__fallbackFromAssetId);
    return id != null ? __kpFontSwapDecision.get(id) : null;
  }

  function chosenOrBestFallback(element, asset) {
    var id = element && (element.fontAssetId != null ? element.fontAssetId : element.__fallbackFromAssetId);
    var choice = id != null ? __kpFontSwapChoice.get(id) : null;
    return choice || bestFallbackFontName(element, asset);
  }

  function useStandardFallbackFont(element) {
    // An explicit user pick from the dialog beats the automatic catalog swap.
    var explicit = element.fontAssetId != null && __kpFontSwapChoice.get(element.fontAssetId);
    // Exact catalog match beats base-14: same family, full glyph coverage.
    var swap = explicit ? null : readyCatalogSwapForElement(element);
    if (swap) { applyCatalogSwapToElement(element, swap); return; }
    // Kick preparation for the NEXT commit/save of this asset's runs.
    prepareCatalogSwapForElement(element);
    var asset = fontAssetForElement(element);
    // Remember the asset this run fell back FROM: if its catalog swap becomes
    // ready before the save, elementsWithExportFonts upgrades this run from
    // the base-14 substitute to the exact catalog font.
    if (element.fontAssetId != null) element.__fallbackFromAssetId = element.fontAssetId;
    element.font = styledExportFont(element, chosenOrBestFallback(element, asset));
    element.fontAssetId = null;
    element.sourcePdfFontMetrics = null;
    element.sourceEncoding = null;
    delete element.sourceAdvanceWidth;
    delete element.sourceTextArray;
    delete element.sourceTextArrayText;
    element.__forceReconstructRun = true;
  }

  // Render the DOM span with the SAME family the save will embed for a
  // fallback run. element.font is the base-14 export name (e.g.
  // "Helvetica-Bold"); browserFamilyForPdfName maps it to the CSS family the
  // viewer uses for that face, so edit mode and the saved render agree.
  function applyFallbackFaceToSpan(span, element) {
    if (!span || !element || !element.font) return;
    var family = browserFamilyForPdfName(element.font);
    if (!family) family = String(element.font).split("-")[0] || "Arial";
    span.style.fontFamily = '"' + String(family).replace(/"/g, "") + '", Arial, sans-serif';
    span.dataset.kpFallbackFace = "1";
  }

  // ── "Font replacement" dialog ──
  // Shown once per font asset when the user first types a character the
  // embedded subset can't draw. Offers a replacement font (with preview) or
  // keeping the original font (missing characters get substituted
  // individually at export).
  function showFontSwapDialog(original, boxDiv, caretSpan) {
    var assetId = original.fontAssetId;
    if (assetId == null || __kpFontSwapAsked.has(assetId)) return;
    __kpFontSwapAsked.add(assetId);
    prepareCatalogSwapForElement(original); // resolve the exact match in parallel
    var asset = fontAssetForElement(original);
    // Traced OCR fonts carry an internal name ("OCRScanFont1"); show something
    // meaningful instead, and word the prompt for a scan rather than an embed.
    var isOcrFont = original.__ocr || (asset && typeof asset.id === "string" && asset.id.indexOf("font-ocr-scan") === 0);
    var fontName = isOcrFont ? "Scanned text (traced from the page)"
      : ((asset && asset.name) || original.displayFontName || original.font || "embedded font");
    // Preview ONLY the line being typed in — the whole box's textContent fuses
    // every line into one string ("Sample PDFThis is a simple...").
    var previewText = String((caretSpan && caretSpan.textContent) || original.text || "").replace(/\s+/g, " ").trim().slice(0, 70) ||
      "The quick brown fox jumps over the lazy dog";

    var recommended = bestFallbackFontName(original, asset);
    var cssFor = function (val) {
      if (val === "auto") {
        var swapNow = readyCatalogSwapForElement(original);
        if (swapNow) return '"' + swapNow.family + '", Arial, sans-serif';
        return '"' + (browserFamilyForPdfName(recommended) || recommended.split("-")[0] || "Arial") + '", Arial, sans-serif';
      }
      return { Helvetica: "Arial, Helvetica, sans-serif", Times: '"Times New Roman", Times, serif', Courier: '"Courier New", Courier, monospace' }[val] || "Arial";
    };

    var ov = document.createElement("div");
    ov.id = "kpFontSwapDialog";
    ov.style.cssText = "position:fixed;inset:0;z-index:100000;background:rgba(15,23,42,.45);display:flex;align-items:center;justify-content:center;";
    ov.innerHTML =
      '<div style="width:380px;max-width:92vw;background:var(--surface-2,#fff);color:var(--text,#1f2937);border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.3);padding:20px 22px;font:13px/1.5 var(--font-sans,system-ui,sans-serif);">' +
      '<div style="font-size:16px;font-weight:700;margin-bottom:6px;">Font replacement</div>' +
      '<div style="color:var(--text-3,#64748b);">' +
      (isOcrFont
        ? "This page was scanned — its text was rebuilt from the letter shapes on the image, which don’t include the new characters you’re typing."
        : "The original font is missing some of the characters you typed.") + "</div>" +
      '<div style="font-family:var(--font-mono,monospace);font-size:12px;color:var(--text-2,#3f4a5c);background:var(--surface-sunken,#eff1f4);border-radius:6px;padding:5px 9px;margin:10px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + fontName.replace(/</g, "&lt;") + "</div>" +
      '<div id="kpFsPreview" style="font-size:16px;border:1px solid var(--border,#d9dde3);border-radius:8px;padding:9px 11px;margin-bottom:12px;min-height:22px;overflow:hidden;"></div>' +
      '<label style="display:block;color:var(--text-3,#64748b);margin-bottom:5px;">Choose a replacement font:</label>' +
      '<select id="kpFsSelect" style="width:100%;padding:7px 9px;border:1px solid var(--border,#d9dde3);border-radius:8px;background:var(--surface,#f7f8fa);color:inherit;font:inherit;margin-bottom:14px;">' +
      '<option value="auto">Recommended (closest match)</option>' +
      '<option value="Helvetica">Helvetica / Arial</option>' +
      '<option value="Times">Times</option>' +
      '<option value="Courier">Courier</option>' +
      "</select>" +
      '<div style="display:flex;gap:9px;">' +
      '<button id="kpFsReplace" style="flex:1;padding:9px 0;border:0;border-radius:8px;background:var(--accent,#2f6fe4);color:#fff;font-weight:600;cursor:pointer;">Replace font</button>' +
      '<button id="kpFsKeep" style="flex:1;padding:9px 0;border:1px solid var(--border,#d9dde3);border-radius:8px;background:transparent;color:inherit;font-weight:600;cursor:pointer;">Keep original font</button>' +
      "</div>" +
      '<div style="color:var(--muted,#8a94a6);font-size:11.5px;margin-top:8px;">Keep original: only the missing characters are shown in a substitute font.</div>' +
      "</div>";
    document.body.appendChild(ov);

    var preview = ov.querySelector("#kpFsPreview");
    var select = ov.querySelector("#kpFsSelect");
    preview.textContent = previewText;
    preview.style.fontFamily = cssFor("auto");
    select.addEventListener("change", function () {
      preview.style.fontFamily = cssFor(select.value);
    });

    var closeDialog = function () { ov.remove(); };
    var restyle = function (family) {
      if (!boxDiv) return;
      boxDiv.querySelectorAll("span[data-source-index]").forEach(function (sp) {
        var elX = state.model.page.elements[Number(sp.dataset.sourceIndex)];
        if (!elX || elX.fontAssetId !== assetId) return;
        sp.style.fontFamily = family;
        sp.dataset.kpFallbackFace = "1";
      });
    };
    ov.querySelector("#kpFsReplace").addEventListener("click", function () {
      __kpFontSwapDecision.set(assetId, "replace");
      if (select.value !== "auto") __kpFontSwapChoice.set(assetId, select.value);
      restyle(cssFor(select.value));
      if (boxDiv) boxDiv.dataset.changed = "1";
      closeDialog();
    });
    ov.querySelector("#kpFsKeep").addEventListener("click", function () {
      __kpFontSwapDecision.set(assetId, "keep");
      if (boxDiv) boxDiv.dataset.changed = "1";
      closeDialog();
    });
    // Escape / outside click = replace with the recommendation (the previous
    // automatic behaviour), so dismissing never leaves broken glyphs behind.
    ov.addEventListener("mousedown", function (e) {
      if (e.target === ov) { __kpFontSwapDecision.set(assetId, "replace"); restyle(cssFor("auto")); closeDialog(); }
    });
  }

  // Typing-time version of the commit fallback: as soon as the caret span
  // contains a character the ORIGINAL embedded subset cannot draw, switch the
  // span to the substitute face the save will use. Without this the browser
  // silently paints the glyph with a system font and the divergence only
  // becomes visible after saving.
  function applyLiveMissingGlyphFallback(boxDiv) {
    if (!state.model || !state.model.page) return;
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return;
    var node = sel.getRangeAt(0).startContainer;
    var el = node && (node.nodeType === Node.TEXT_NODE ? node.parentElement : node);
    var span = el && el.closest && el.closest("span[data-source-index]");
    if (!span || !boxDiv.contains(span) || span.dataset.kpFallbackFace === "1") return;
    var original = state.model.page.elements[Number(span.dataset.sourceIndex)];
    if (!original) return;
    // Respect an explicit user font pick — the dropdown already bound a full
    // face; never re-open the "font is missing glyphs" dialog over it.
    if (original.__userFontChoice) return;
    if (!elementFontLacksGlyphsForText(original, String(span.textContent || ""))) return;
    var decision = fontSwapDecisionFor(original);
    if (decision === "keep") return; // browser falls back per glyph; export splits per glyph
    if (!decision) {
      // Ask once per font asset — including OCR-traced scan fonts (which only
      // contain the glyphs seen on the scan, so any new character is "missing").
      // The dialog is once-per-asset and its answer is remembered, so the user
      // is asked a single time per font, not on every keystroke; until they
      // answer, the browser substitutes just the missing glyph live.
      showFontSwapDialog(original, boxDiv, span);
      return;
    }
    // First missing glyph on this asset: start resolving the exact Google
    // catalog match right away, while the user is still typing.
    prepareCatalogSwapForElement(original);
    var swap = readyCatalogSwapForElement(original);
    var pendingEntry = original.fontAssetId != null ? __catalogSwapByAsset.get(original.fontAssetId) : null;
    var pending = pendingEntry && pendingEntry.status === "pending";
    // Consistency: the whole BOX must show one face per font. Switch every
    // span sharing the flagged font asset, not just the caret span — text
    // reflows across spans while typing, and a caret-only switch left
    // sentences rendering as a mid-word mix of embedded and fallback faces
    // (the saved PDF then matched that mix via the per-run commit).
    var targets = Array.prototype.slice.call(boxDiv.querySelectorAll("span[data-source-index]"))
      .filter(function (s) {
        var elX = state.model.page.elements[Number(s.dataset.sourceIndex)];
        return elX && elX.fontAssetId != null && elX.fontAssetId === original.fontAssetId;
      });
    if (!targets.length) targets = [span];
    targets.forEach(function (s) {
      var elX = state.model.page.elements[Number(s.dataset.sourceIndex)] || original;
      // The embedded face carried its weight/slant in the GLYPHS, so the span
      // was rendered with font-weight 400 to avoid double-emboldening
      // (renderFontWeight). A substitute family draws regular glyphs — restore
      // the real weight/slant via CSS or the whole box flips to regular.
      var assetX = fontAssetForElement(elX);
      var faceName = (assetX && assetX.name) || elX.displayFontName || elX.font || "";
      if (Number(elX.fontWeight) >= 700 || nameLooksBold(faceName)) s.style.fontWeight = "700";
      if (String(elX.fontStyle || "").toLowerCase() === "italic" || nameLooksItalic(faceName)) s.style.fontStyle = "italic";
      if (swap) {
        s.style.fontFamily = '"' + String(swap.family).replace(/"/g, "") + '", Arial, sans-serif';
        s.dataset.kpFallbackFace = "1";
        return;
      }
      var probe = cloneElement(original);
      useStandardFallbackFont(probe); // resolves the same substitute the save picks
      applyFallbackFaceToSpan(s, probe);
      // A pending catalog lookup may still upgrade these spans on a later
      // keystroke — only pin the base-14 face once the lookup concluded "none".
      if (pending) delete s.dataset.kpFallbackFace;
    });
  }

  // Per-export map of fontAssetId -> subset+trimmed font bytes, built by
  // buildExportFontSubsets() before each page is serialised and read by
  // elementsWithExportFonts(). Null when no subsetting applies.
  var __exportFontSubsets = null;

  // Map a substitute/base family to its standard-14 PDF base font name.
  function standard14ExportName(fontName, asset) {
    var n = String(stripSubsetPrefix((asset && asset.name) || fontName || "")).toLowerCase();
    var bold = /bold|heavy|black|[-_ ]bd(?![a-z])/.test(n);
    var italic = /italic|oblique|[-_ ]it(?![a-z])/.test(n);
    if (/courier|courierprime|liberation ?mono|nimbusmono/.test(n))
      return "Courier" + (bold && italic ? "-BoldOblique" : bold ? "-Bold" : italic ? "-Oblique" : "");
    if (/times|tinos|nimbusrom|liberation ?serif/.test(n))
      return bold && italic ? "Times-BoldItalic" : bold ? "Times-Bold" : italic ? "Times-Italic" : "Times-Roman";
    if (/helvetica|arial|arimo|liberation ?sans|nimbussan/.test(n))
      return "Helvetica" + (bold && italic ? "-BoldOblique" : bold ? "-Bold" : italic ? "-Oblique" : "");
    return null;
  }

  function isWinAnsiSafeText(text) {
    return /^[\x09\x0A\x0D\x20-\x7E\xA0-\xFF\u20AC\u2018\u2019\u201C\u201D\u2013\u2014\u2026\u2022]*$/.test(String(text || ""));
  }

  // ── Unicode export substitutes ──
  // Base-14 fonts are written with WinAnsi encoding, which cannot express
  // Cyrillic/Greek/etc — new or substituted runs with such text looked fine
  // in edit mode (browser font) but saved as garbage bytes. Before export,
  // swap every non-WinAnsi run that has no covering embedded font to the
  // bundled metric twin of its base family (Arimo/Tinos/Cousine — full
  // Cyrillic coverage); the normal embed+subset pipeline handles the rest.
  var __unicodeFontBytesCache = new Map();

  function base14UnicodeFamily(fontName) {
    var n = String(fontName || "").toLowerCase();
    if (n.indexOf("courier") !== -1 || n.indexOf("mono") !== -1) return "Cousine";
    if (n.indexOf("times") !== -1 || n.indexOf("serif") !== -1) return "Tinos";
    return "Arimo";
  }

  async function ensureUnicodeExportFonts(model) {
    try {
      if (!model || !model.page) return;
      var els = model.page.elements || [];
      if (!model.assets) model.assets = {};
      var fontsArr = model.assets.fonts = model.assets.fonts || [];
      var fontsById = new Map(fontsArr.map(function (a) { return [a.id, a]; }));
      var need = els.filter(function (el) {
        if (!el || el.type !== "text" || el.__jsonOmitted) return false;
        if (!/\S/.test(String(el.text || ""))) return false;
        if (isWinAnsiSafeText(el.text)) return false;
        var asset = el.fontAssetId != null ? fontsById.get(el.fontAssetId) : null;
        if (asset && asset.exportProgram && asset.exportProgram.bytes instanceof Uint8Array &&
            exportProgramCoversText(asset, el.text)) return false; // real font covers it
        return true;
      });
      if (!need.length) return;
      for (var ni = 0; ni < need.length; ni++) {
        var el2 = need[ni];
        var family = base14UnicodeFamily(el2.font || el2.displayFontName);
        var fname = String(el2.font || "");
        var bold = Number(el2.fontWeight) >= 600 || /bold|[-_ ]bd(?![a-z])/i.test(fname);
        var italic = String(el2.fontStyle || "").toLowerCase() === "italic" || /italic|oblique/i.test(fname);
        var entry = await catalogEntryForFamilyKey(normalizedFamilyKey(family));
        if (!entry) continue;
        var wantW = bold ? 700 : 400;
        var wantS = italic ? "italic" : "normal";
        var variant = (entry.fonts || []).find(function (f) { return Number(f.weight) === wantW && String(f.style) === wantS; })
          || (entry.fonts || []).find(function (f) { return Number(f.weight) === 400 && String(f.style) === "normal"; });
        if (!variant) continue;
        var cacheKey = entry.dir + "/" + variant.file;
        var bytes = __unicodeFontBytesCache.get(cacheKey);
        if (!bytes) {
          try {
            var res = await fetch("./fonts-main/" + cacheKey);
            if (!res.ok) continue;
            bytes = new Uint8Array(await res.arrayBuffer());
          } catch (e) { continue; }
          if (!bytes.length) continue;
          __unicodeFontBytesCache.set(cacheKey, bytes);
        }
        var name = sanitizeFontResourceName(entry.family) + (wantW !== 400 ? "-" + wantW : "") + (italic ? "-Italic" : "");
        var uniAsset = fontsArr.find(function (a) { return a && a.name === name; });
        if (!uniAsset) {
          uniAsset = {
            id: "font-uni-" + (fontsArr.length + 1),
            name: name,
            aliases: [entry.family],
            originalType: /\.otf$/i.test(variant.file) ? "opentype" : "truetype",
            __sourceEmbedded: true, // full font: embed it, never re-map to base14
            sourceProgram: { type: "truetype", bytes: bytes },
            exportProgram: { type: "truetype", name: name, bytes: bytes }
          };
          fontsArr.push(uniAsset);
          fontsById.set(uniAsset.id, uniAsset);
        }
        el2.fontAssetId = uniAsset.id;
        el2.font = name;
        el2.displayFontName = entry.family;
        delete el2.sourcePdfFontMetrics;
        el2.sourceEncoding = null;
        delete el2.sourceAdvanceWidth;
        delete el2.sourceTextArray;
        delete el2.sourceTextArrayText;
        el2.__forceReconstructRun = true;
      }
      console.info("[JsonPageEditor] export: Unicode substitute embedded for " + need.length + " non-WinAnsi run(s).");
    } catch (err) {
      console.warn("[JsonPageEditor] unicode export substitution failed:", err);
    }
  }

  async function buildExportFontSubsets(model) {
    var out = new Map();
    var fonts = (model && model.assets && model.assets.fonts) || [];
    if (!fonts.length) return out;
    // Collect the code points each font asset actually renders.
    var usedByAsset = new Map();
    var elements = (model.page && model.page.elements) || [];
    elements.forEach(function (el) {
      if (!el || el.type !== "text" || el.__jsonOmitted || !el.fontAssetId) return;
      var set = usedByAsset.get(el.fontAssetId);
      if (!set) { set = new Set(); usedByAsset.set(el.fontAssetId, set); }
      var text = String(el.text || "");
      for (var k = 0; k < text.length; k++) {
        var cp = text.codePointAt(k);
        set.add(cp);
        if (cp > 0xFFFF) k++; // surrogate pair
      }
    });
    // Always keep the space glyph in every subset. The space is a blank (no-
    // contour) glyph; if it isn't in the keep set the subsetter drops both the
    // glyph AND its cmap 0x20 entry, so buildCIDToGIDMap then maps the space code
    // to GID 0 (.notdef) and every space renders as a .notdef box on the saved
    // page ("Your☐Company"). Requesting it explicitly keeps the cmap entry alive.
    usedByAsset.forEach(function (set) { set.add(0x20); });
    for (var i = 0; i < fonts.length; i++) {
      var asset = fonts[i];
      var prog = asset && asset.exportProgram;
      if (!prog || !(prog.bytes instanceof Uint8Array) || !prog.bytes.length) continue;
      if (String(prog.type || "").toLowerCase() !== "truetype" || !isTrueTypeProgram(prog.bytes)) continue; // only glyf TTF
      var used = usedByAsset.get(asset.id);
      if (!used || !used.size) continue;
      var bytes = prog.bytes;
      try {
        if (typeof window.keyfontConvertFontBytes === "function") {
          var r = await window.keyfontConvertFontBytes(bytes, { targetFormat: "ttf", keepUnicodeChars: used });
          if (r && r.bytes instanceof Uint8Array && r.bytes.length && r.bytes.length < bytes.length) bytes = r.bytes;
        }
      } catch (e) { /* keep full font on failure */ }
      if (typeof window.__keypdfTrimFontTables === "function") bytes = window.__keypdfTrimFontTables(bytes);
      if (bytes && bytes.length && bytes !== prog.bytes) out.set(asset.id, bytes);
    }
    return out;
  }

  // Can the asset's export font draw a real space glyph? Many subsets can't:
  // the source PDF laid words out with positional gaps (Td/TJ) and never drew a
  // space, so the subset has no space glyph and no cmap 0x20. Re-emitting a run
  // containing literal spaces through such a font maps them to GID 0 = the
  // .notdef BOX ("Your☐Company"). exportProgramCoversText deliberately skips
  // whitespace, so probe the cached cmap directly.
  function assetMapsSpace(asset) {
    if (!asset) return true;
    if (!("__exportCmapFont" in asset)) exportProgramCoversText(asset, "x"); // populates the cache
    var f = asset.__exportCmapFont;
    if (!f) return true; // unknown coverage — keep current behavior
    try { return (f.cmap(0x20) || 0) > 0; } catch (_) { return true; }
  }

  // Split a run into per-WORD positioned elements (words advance past the
  // measured space widths; no space glyph is ever drawn) — the same layout the
  // source PDF used. Word x-positions are measured with the run's own face so
  // the export matches what edit mode shows.
  function splitRunAtSpacesForExport(copy) {
    var text = String(copy.text || "");
    var parts = text.match(/\s+|\S+/g) || [];
    if (parts.length <= 1) return [copy];
    var canvas = canvasTextWidth.canvas || (canvasTextWidth.canvas = document.createElement("canvas"));
    var ctx = canvas.getContext("2d");
    ctx.font = (Number(copy.fontSize) || 12) + 'px "' + modelFontName(state.model, copy) + '", Arial';
    var cs = Number(copy.charSpacing) || 0;
    var out = [];
    var consumed = "";
    parts.forEach(function (part) {
      if (/\S/.test(part)) {
        var prefixW = consumed
          ? ctx.measureText(consumed).width + consumed.length * cs
          : 0;
        var piece = cloneElement(copy);
        piece.text = part;
        piece.x = (Number(copy.x) || 0) + prefixW;
        piece.width = Math.max(1, ctx.measureText(part).width + Math.max(0, part.length - 1) * cs + 1);
        delete piece.sourceTextArray;
        delete piece.sourceTextArrayText;
        out.push(piece);
      }
      consumed += part;
    });
    return out.length ? out : [copy];
  }

  // 'Keep original font' export path: consecutive covered characters stay one
  // run in the embedded font; each stretch of MISSING characters becomes its
  // own positioned piece in the substitute font. Widths measured with the
  // same canvas technique as splitRunAtSpacesForExport.
  function splitRunForMissingGlyphsExport(copy, asset) {
    var text = String(copy.text || "");
    var segs = [];
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      var ok = /\s/.test(ch) || exportProgramCoversText(asset, ch);
      if (segs.length && segs[segs.length - 1].ok === ok) segs[segs.length - 1].text += ch;
      else segs.push({ ok: ok, text: ch });
    }
    var canvas = canvasTextWidth.canvas || (canvasTextWidth.canvas = document.createElement("canvas"));
    var ctx = canvas.getContext("2d");
    ctx.font = (Number(copy.fontSize) || 12) + 'px "' + modelFontName(state.model, copy) + '", Arial';
    var cs = Number(copy.charSpacing) || 0;
    var out = [];
    var consumed = "";
    segs.forEach(function (seg) {
      var prefixW = consumed ? ctx.measureText(consumed).width + consumed.length * cs : 0;
      var piece = cloneElement(copy);
      piece.text = seg.text;
      piece.x = (Number(copy.x) || 0) + prefixW;
      piece.width = Math.max(1, ctx.measureText(seg.text).width + Math.max(0, seg.text.length - 1) * cs + 1);
      piece.__noWrapExport = true;
      delete piece.__src;
      delete piece.__srcMulti;
      delete piece.sourceTextArray;
      delete piece.sourceTextArrayText;
      delete piece.sourceAdvanceWidth;
      piece.sourceEncoding = null;
      if (seg.ok) {
        // Covered piece: embed the original font program (same attach the
        // normal path performs further down).
        piece.sourcePdfFontMetrics = cloneElement(piece.sourcePdfFontMetrics || {});
        piece.sourcePdfFontMetrics.embeddedFont = {
          type: fontProgramTypeFromBytes(asset.exportProgram.bytes, asset.exportProgram.type || "truetype"),
          name: asset.exportProgram.name || asset.name || piece.font,
          bytes: (__exportFontSubsets && __exportFontSubsets.get(asset.id)) || asset.exportProgram.bytes
        };
      } else {
        piece.font = styledExportFont(piece, chosenOrBestFallback(piece, asset));
        piece.fontAssetId = null;
        piece.sourcePdfFontMetrics = null;
      }
      out.push(piece);
      consumed += seg.text;
    });
    return out.length ? out : [copy];
  }

  function elementsWithExportFonts(elements, assets) {
    var fontsById = new Map((assets || []).map(function (asset) {
      return [asset.id, asset];
    }));
    var mapped = elements.filter(function (element) { return !element.__jsonOmitted; }).map(function (element) {
      var copy = cloneElement(element);
      if (copy.type === "text") {
        // JSON editor stores exact positioned runs. Alignment is editor state
        // used to reflow/anchor those runs, but PDFMaker interprets
        // align="right"/"center" as x being an anchor point. Export as left
        // aligned so x remains the run's left edge.
        copy.align = "left";
      }
      // A run committed to a base-14 substitute while its catalog swap was
      // still loading: upgrade it now that the exact font is ready.
      if (copy.type === "text" && !copy.fontAssetId && copy.__fallbackFromAssetId != null) {
        var lateSwap = __catalogSwapByAsset.get(copy.__fallbackFromAssetId);
        if (lateSwap && lateSwap.status === "ready" && exportProgramCoversText(lateSwap.asset, copy.text)) {
          applyCatalogSwapToElement(copy, lateSwap);
        }
      }
      var asset = fontsById.get(copy.fontAssetId);
      var assetLacksGlyphs = false;
      var textIsWhitespaceOnly = copy.type === "text" && !/\S/.test(String(copy.text || ""));
      // Out-of-subset glyphs: prefer the exact Google-catalog swap (same
      // family, right weight/style, full coverage) over a base-14 substitute.
      if (copy.type === "text" && !textIsWhitespaceOnly && asset && asset.exportProgram &&
          asset.exportProgram.bytes instanceof Uint8Array && !exportProgramCoversText(asset, copy.text)) {
        // User chose "keep the original font": split the run so ONLY the
        // missing characters go to a substitute; everything else stays in the
        // original embedded font.
        if (fontSwapDecisionFor(copy) === "keep") {
          return splitRunForMissingGlyphsExport(copy, asset);
        }
        var catalogSwap = readyCatalogSwapForElement(copy);
        if (catalogSwap && exportProgramCoversText(catalogSwap.asset, copy.text)) {
          applyCatalogSwapToElement(copy, catalogSwap);
          asset = catalogSwap.asset;
        } else {
          prepareCatalogSwapForElement(copy); // resolves in time for the next save
        }
      }
      // The source PDF used this font WITHOUT embedding it (the asset bytes
      // are just our display substitute). If it maps to a standard-14 face
      // and the text is WinAnsi-safe, reference the base font instead of
      // embedding the substitute — a 2-character edit must not ship a font.
      if (copy.type === "text" && asset && asset.__sourceEmbedded === false) {
        var stdName = standard14ExportName(copy.font, asset);
        if (stdName && isWinAnsiSafeText(copy.text)) {
          copy.font = stdName;
          delete copy.fontAssetId;
          return copy;
        }
      }
      if (asset && asset.exportProgram && asset.exportProgram.bytes instanceof Uint8Array) {
        if (copy.type !== "text" || (!textIsWhitespaceOnly && exportProgramCoversText(asset, copy.text))) {
          copy.sourcePdfFontMetrics = cloneElement(copy.sourcePdfFontMetrics || {});
          copy.sourcePdfFontMetrics.embeddedFont = {
            type: fontProgramTypeFromBytes(asset.exportProgram.bytes, asset.exportProgram.type || "truetype"),
            name: asset.exportProgram.name || asset.name || copy.font,
            // Embed a per-document subset (only the glyphs used, stripped of
            // GPOS/GSUB/hinting tables) when available — embedding the full
            // font otherwise bloats the PDF (e.g. switching to Ubuntu).
            bytes: (__exportFontSubsets && __exportFontSubsets.get(asset.id)) || asset.exportProgram.bytes
          };
          // Fonts with NO space glyph (positional-gap sources) cannot draw the
          // run's literal spaces — emit per-word positioned pieces instead, so
          // no space glyph is ever shown (see splitRunAtSpacesForExport).
          if (copy.type === "text" && /\S\s+\S/.test(String(copy.text || "")) && !assetMapsSpace(asset)) {
            return splitRunAtSpacesForExport(copy);
          }
          return copy;
        }
        assetLacksGlyphs = !textIsWhitespaceOnly;
      }
      if (copy.type === "text" && (textIsWhitespaceOnly || assetLacksGlyphs || shouldUseBrowserFallbackFont(copy))) {
        var replacedFrom = copy.displayFontName || copy.font;
        copy.font = styledExportFont(copy, chosenOrBestFallback(copy, asset));
        copy.fontAssetId = null;
        copy.sourcePdfFontMetrics = null;
        copy.sourceEncoding = null;
        copy.sourceAdvanceWidth = null;
        copy.sourceTextArray = null;
        copy.sourceTextArrayText = null;
        if (!textIsWhitespaceOnly) {
          console.warn("[FontReplace] SAVE: replacing embedded font with standard base-14 font \"" + copy.font + "\".", {
            replacedFrom: replacedFrom,
            text: String(copy.text || "").slice(0, 40),
            reason: assetLacksGlyphs
              ? "embedded subset does not contain glyphs for this text (typed chars outside the original subset)"
              : "element flagged for browser-fallback font (embedded face unavailable/failed)"
          });
        }
      }
      return copy;
    });
    var flat = [];
    mapped.forEach(function (m) {
      if (Array.isArray(m)) flat.push.apply(flat, m);
      else flat.push(m);
    });
    return flat;
  }

  function sameTextExportStyle(left, right) {
    if (!left || !right || left.type !== "text" || right.type !== "text") return false;
    // A clipped table cell must stay a standalone element so its per-cell clip is
    // emitted on save; never merge it (or its neighbor) into a shared TJ run.
    if (Number.isFinite(Number(left.sourceClipRight)) || Number.isFinite(Number(right.sourceClipRight))) return false;
    var sameColor = JSON.stringify(left.color || []) === JSON.stringify(right.color || []);
    var sameDecoration = String(left.textDecoration || "") === String(right.textDecoration || "");
    return left.font === right.font &&
      left.fontAssetId === right.fontAssetId &&
      Math.abs((Number(left.y) || 0) - (Number(right.y) || 0)) <= 0.05 &&
      Math.abs((Number(left.fontSize) || 0) - (Number(right.fontSize) || 0)) <= 0.01 &&
      Math.abs((Number(left.rotation) || 0) - (Number(right.rotation) || 0)) <= 0.01 &&
      Math.abs((Number(left.charSpacing) || 0) - (Number(right.charSpacing) || 0)) <= 0.01 &&
      sameColor && sameDecoration &&
      String(left.fontWeight || "") === String(right.fontWeight || "") &&
      String(left.fontStyle || "") === String(right.fontStyle || "");
  }

  function canvasTextWidth(element) {
    var canvas = canvasTextWidth.canvas || (canvasTextWidth.canvas = document.createElement("canvas"));
    var context = canvas.getContext("2d");
    context.font = (Number(element.fontSize) || 12) + 'px "' + modelFontName(state.model, element) + '", Arial';
    var text = String(element.text || "");
    var width = context.measureText(text).width;
    width += Math.max(0, text.length - 1) * (Number(element.charSpacing) || 0);
    return Math.max(1, width);
  }

  function exportTextWidth(element) {
    var embedded = element && element.sourcePdfFontMetrics && element.sourcePdfFontMetrics.embeddedFont;
    return embedded ? canvasTextWidth(element) : measuredWidth(element, state.model);
  }

  function mergePositionedTextForExport(elements) {
    var result = [];
    var run = null;
    function flush() {
      if (!run) return;
      if (run.parts.length > 1) {
        run.element.text = run.text;
        run.element.wordSpacing = 0;
        run.element.sourceTextArray = run.array;
        run.element.sourceTextArrayText = run.text;
        run.element.width = Math.max(
          Number(run.element.width) || 0,
          Math.max(1, Number(run.nextX) - (Number(run.element.x) || 0))
        );
        // A merged run is contiguous source glyphs at ABSOLUTE positions (emitted
        // via sourceTextArray as one TJ). Its width is just endX-startX, which can
        // fall a hair under the rendered width in the export font — the exporter
        // then WRAPS the last glyph to a new line ("sind" -> "sin" + "d" one line
        // down) and, being multi-line, discards the exact TJ positioning. Pin it
        // no-wrap so positioned text always stays on its own line.
        run.element.__noWrapExport = true;
      }
      result.push(run.element);
      run = null;
    }
    // Original (pre-swap) advance of an element, used to measure the ORIGINAL gap
    // between segments so reflow-on-swap can tell intra-word breaks from word gaps.
    var origWidth = function (el) {
      var w = Number(el && el.__origAdvanceWidth);
      if (Number.isFinite(w) && w > 0) return w;
      return exportTextWidth(el);
    };
    var newRun = function (element) {
      var r = {
        element: cloneElement(element),
        text: String(element.text || ""),
        array: [String(element.text || "")],
        parts: [element],
        swapped: !!element.__fontSwapped,
        nextX: Number(element.x) + exportTextWidth(element),
        origNextX: Number(element.x) + origWidth(element)
      };
      delete r.element.sourceTextArray;
      delete r.element.sourceTextArrayText;
      return r;
    };
    (elements || []).forEach(function (element) {
      if (!element || element.type !== "text" || !String(element.text || "")) {
        flush();
        result.push(element);
        return;
      }
      if (element.__textboxFragmentClone) {
        flush();
        var standalone = cloneElement(element);
        delete standalone.sourceTextArray;
        delete standalone.sourceTextArrayText;
        result.push(standalone);
        return;
      }
      if (!run || !sameTextExportStyle(run.element, element)) {
        flush();
        run = newRun(element);
        return;
      }
      var gap = Number(element.x) - run.nextX;
      var fontSize = Math.max(1, Number(element.fontSize) || 12);
      var adjustment = -gap * 1000 / fontSize;
      var maxJoinGap = Math.max(40, fontSize * 5);
      if (!Number.isFinite(gap) || Math.abs(gap) > maxJoinGap) {
        flush();
        run = newRun(element);
        return;
      }
      var text = String(element.text || "");
      if (run.swapped) {
        // Reflow: lay the swapped run out in the NEW font. Don't pin segments to
        // their old x (that opens gaps inside words with a narrower font); flow
        // them contiguously. Reconstruct word spacing from the ORIGINAL gap: a gap
        // near a space width means a real word break -> inject a space char (the
        // new font's space advance handles it); a ~0 gap is an intra-word break ->
        // stay contiguous.
        var origGap = Number(element.x) - run.origNextX;
        var needsSpace = Number.isFinite(origGap) && origGap >= fontSize * 0.16 &&
          !/\s$/.test(run.text) && !/^\s/.test(text);
        if (needsSpace) text = " " + text;
        var last = run.array[run.array.length - 1];
        if (typeof last === "string") run.array[run.array.length - 1] = last + text;
        else run.array.push(text);
        run.text += text;
        run.parts.push(element);
        run.nextX = Number(element.x) + exportTextWidth(element);
        run.origNextX = Number(element.x) + origWidth(element);
        return;
      }
      if (Math.abs(adjustment) > 0.5) run.array.push(adjustment);
      var last2 = run.array[run.array.length - 1];
      if (typeof last2 === "string") run.array[run.array.length - 1] = last2 + text;
      else run.array.push(text);
      run.text += text;
      run.parts.push(element);
      run.nextX = Number(element.x) + exportTextWidth(element);
      run.origNextX = Number(element.x) + origWidth(element);
    });
    flush();
    return result;
  }

  function editedPage(backgroundCanvasOverride) {
    var page = state.model.page;
    // The model is in CropBox space; add the crop origin back so exported content
    // lands MediaBox-absolute (the saved page keeps its original MediaBox/CropBox).
    var crop = page.__cropOffset || null;
    var cox = crop ? (Number(crop.x) || 0) : 0;
    var coy = crop ? (Number(crop.y) || 0) : 0;
    var backgroundCanvas = backgroundCanvasOverride || (state.pageDiv && state.pageDiv.querySelector
      ? state.pageDiv.querySelector(".json-edit-background")
      : null);
    var sourceElements = (page.elements || []);
    // Z-order overrides (bring to front / send to back) live in fractional
    // __zOrder paint keys — the array order itself is index-referenced
    // everywhere and never re-sorted in place. Export sorts a copy.
    if (sourceElements.some(function (el) { return el && el.__zOrder != null; })) {
      sourceElements = sourceElements
        .map(function (el, i) { return { el: el, k: paintKey(el, i), i: i }; })
        .sort(function (a, b) { return (a.k - b.k) || (a.i - b.i); })
        .map(function (p) { return p.el; });
    }
    // Images are now interactive overlays and are no longer baked into the
    // text-free background (see __PDF_JSON_EDIT_SKIP_IMAGES), so they must be
    // exported as their own elements — otherwise resized/moved images (and all
    // images) would be dropped on save. Omitted (deleted) images are excluded.
    var exportElements = backgroundCanvas
      ? sourceElements.filter(function (element) {
          return element && (element.type === "text"
            // A text-clip-layer image (its pixels only showed THROUGH invisible
            // Tr-clip glyphs) must NOT be re-emitted on the rebuild: without the
            // clip it floods the page opaque (the black block). The editable text
            // now carries that visual, and the baked text-free background already
            // holds the real page content — so drop it here.
            || (element.type === "image" && !element.__jsonOmitted && !element.__textClipLayer && typeof element.data === "string"));
        })
      : sourceElements;
    // Shift content out of CropBox space back to MediaBox-absolute (on clones, so
    // the live editable model keeps its crop-relative coordinates).
    if (crop) {
      exportElements = exportElements.map(function (el) {
        var c = cloneElement(el);
        if (Number.isFinite(Number(c.x))) c.x = Number(c.x) + cox;
        if (Number.isFinite(Number(c.y))) c.y = Number(c.y) + coy;
        // The cell clip x-edges are in the same space as x, so shift them too.
        if (Number.isFinite(Number(c.sourceClipLeft))) c.sourceClipLeft = Number(c.sourceClipLeft) + cox;
        if (Number.isFinite(Number(c.sourceClipRight))) c.sourceClipRight = Number(c.sourceClipRight) + cox;
        return c;
      });
    }
    // OCR pages: the scan image already contains the original text. Only the
    // characters/blocks the user actually edited were whited + revealed in the
    // editor (el.__ocrPatched). So (1) drop UNedited OCR text — writing it would
    // double the scan — and (2) bake the editor's white-cover patch canvas in as
    // an image between the scan and the text, so the original ink under edits is
    // hidden in the exported PDF exactly as on screen.
    var ocrPatchCv = state.pageDiv && state.pageDiv.querySelector
      ? state.pageDiv.querySelector(".json-edit-ocr-patch")
      : null;
    if (ocrPatchCv && ocrPatchCv.width && ocrPatchCv.height) {
      exportElements = exportElements.filter(function (el) {
        return !(el && el.type === "text" && el.__ocr && !el.__ocrPatched);
      });
      var ocrImgs = [], ocrTxts = [];
      exportElements.forEach(function (el) { (el.type === "image" ? ocrImgs : ocrTxts).push(el); });
      exportElements = ocrImgs.concat([{
        type: "image",
        data: ocrPatchCv,
        x: cox,
        y: coy,
        width: Number(page.width) || 612,
        height: Number(page.height) || 792,
        opacity: 1
      }], ocrTxts);
    }
    var elements = mergePositionedTextForExport(
      elementsWithExportFonts(exportElements, (state.model.assets && state.model.assets.fonts) || [])
    );
    // Structurally-edited tables: the baked background no longer has matching
    // ruled lines (rows/cols were added/removed), so white out each table region
    // on the background and redraw the grid as vector lines that match the new
    // structure. Unedited tables keep their original background borders.
    var tableGeom = page.__tablesEdited && Array.isArray(page.__renderedTableGeom) ? page.__renderedTableGeom : null;
    if (tableGeom && backgroundCanvas) {
      var tctx = backgroundCanvas.getContext("2d");
      if (tctx) {
        var tsx = backgroundCanvas.width / (Number(page.width) || backgroundCanvas.width);
        var tsy = backgroundCanvas.height / (Number(page.height) || backgroundCanvas.height);
        tctx.save();
        tctx.fillStyle = "#fff";
        var tPad = 20;
        (page.__tableWhiteRegions || []).forEach(function (g) {
          tctx.fillRect((g.left - tPad) * tsx, (g.top - tPad) * tsy, (g.right - g.left + tPad * 2) * tsx, (g.bottom - g.top + tPad * 2) * tsy);
        });
        tctx.restore();
      }
    }
    if (backgroundCanvas) {
      var exportBackgroundCanvas = backgroundCanvas;
      if (page.__bgColor && backgroundCanvas.width && backgroundCanvas.height) {
        // The renderer's page raster includes an opaque white canvas even when
        // the PDF itself never painted white. Make only that paper-white area
        // transparent in an EXPORT COPY so the real background rectangle below
        // can show through. Dark/coloured page art remains above the background;
        // unlike Multiply, the colour is never painted over text or graphics.
        try {
          var knockedOut = document.createElement("canvas");
          knockedOut.width = backgroundCanvas.width;
          knockedOut.height = backgroundCanvas.height;
          var knockoutCtx = knockedOut.getContext("2d", { willReadFrequently: true });
          knockoutCtx.drawImage(backgroundCanvas, 0, 0);
          var pixels = knockoutCtx.getImageData(0, 0, knockedOut.width, knockedOut.height);
          var data = pixels.data;
          for (var pi = 0; pi < data.length; pi += 4) {
            var paper = Math.min(data[pi], data[pi + 1], data[pi + 2]);
            if (paper >= 250) data[pi + 3] = 0;
            else if (paper > 242) data[pi + 3] = Math.round(data[pi + 3] * (250 - paper) / 8);
          }
          knockoutCtx.putImageData(pixels, 0, 0);
          exportBackgroundCanvas = knockedOut;
        } catch (_) { /* fall back to the original raster */ }
      }
      elements.unshift({
        type: "image",
        data: exportBackgroundCanvas,
        x: cox,
        y: coy,
        width: Number(page.width) || 612,
        height: Number(page.height) || 792,
        opacity: 1
      });
    }
    var exportBgRgb = hexToRgbArray(page.__bgColor);
    if (exportBgRgb) {
      elements.unshift({
        type: "rectangle",
        x: cox,
        y: coy,
        width: Number(page.width) || 612,
        height: Number(page.height) || 792,
        fillColor: exportBgRgb,
        strokeColor: null
      });
    }
    if (tableGeom) {
      var ph = Number(page.height) || 792;
      var stroke = [0.32, 0.34, 0.38];
      tableGeom.forEach(function (g) {
        var left = g.edges[0];
        var right = g.edges[g.edges.length - 1];
        var top = g.top;
        var bottom = g.top + g.height;
        var hys = [top];
        g.rowBands.forEach(function (band) { hys.push(band.bottom); });
        hys.forEach(function (cy) {
          elements.push({ type: "line", x1: left + cox, y1: ph - cy + coy, x2: right + cox, y2: ph - cy + coy, strokeColor: stroke, lineWidth: 0.7 });
        });
        g.edges.forEach(function (ex) {
          elements.push({ type: "line", x1: ex + cox, y1: ph - top + coy, x2: ex + cox, y2: ph - bottom + coy, strokeColor: stroke, lineWidth: 0.7 });
        });
      });
    }
    return {
      width: page.width,
      height: page.height,
      mediaBox: page.mediaBox,
      elements: elements
    };
  }

  // Build export-ready elements for the hybrid reconstruct FRAGMENT: only the
  // given (dirty) text elements, no background image, crop-shifted to MediaBox
  // space and given export fonts — the same transforms editedPage applies, so
  // the re-emitted runs land exactly where they sit in the editor.
  function buildFragmentExportElements(model, els) {
    var page = model && model.page ? model.page : null;
    if (!page) return [];
    var crop = page.__cropOffset || null;
    var cox = crop ? (Number(crop.x) || 0) : 0;
    var coy = crop ? (Number(crop.y) || 0) : 0;
    var src = (els || []).filter(function (el) { return el && el.type === "text" && !el.__jsonOmitted; });
    if (crop) {
      src = src.map(function (el) {
        var c = cloneElement(el);
        if (Number.isFinite(Number(c.x))) c.x = Number(c.x) + cox;
        if (Number.isFinite(Number(c.y))) c.y = Number(c.y) + coy;
        if (Number.isFinite(Number(c.sourceClipLeft))) c.sourceClipLeft = Number(c.sourceClipLeft) + cox;
        if (Number.isFinite(Number(c.sourceClipRight))) c.sourceClipRight = Number(c.sourceClipRight) + cox;
        return c;
      });
    }
    return mergePositionedTextForExport(
      elementsWithExportFonts(src, (model.assets && model.assets.fonts) || [])
    );
  }

  // Parse the /Font resource names already in use on the source page so the
  // fragment's fresh font names never collide with (and silently replace) an
  // original font that untouched spliced bytes still reference.
  function originalPageFontNames(writer, sourceDict) {
    var names = new Set();
    var dictText = String(sourceDict || "");
    var resMatch = dictText.match(/\/Resources\s+(\d+)\s+(\d+)\s+R\b/);
    if (resMatch) {
      var ro = writer.objects.get(resMatch[1] + " " + resMatch[2]) || writer.objects.get(resMatch[1] + " 0");
      dictText = (ro && ro.dictStr) || "";
    }
    var fontIdx = dictText.indexOf("/Font");
    if (fontIdx < 0) return names;
    var p = fontIdx + 5;
    while (/\s/.test(dictText[p] || "")) p++;
    var indir = dictText.slice(p).match(/^(\d+)\s+(\d+)\s+R\b/);
    var fontDictText = "";
    if (indir) {
      var fo = writer.objects.get(indir[1] + " " + indir[2]) || writer.objects.get(indir[1] + " 0");
      fontDictText = (fo && fo.dictStr) || "";
    } else if (dictText.slice(p, p + 2) === "<<") {
      var range = findPdfDictRange(dictText, p);
      fontDictText = range ? range.text : "";
    }
    var re = /\/([^\s/<>\[\]()]+)/g, m;
    while ((m = re.exec(fontDictText)) !== null) names.add(m[1]);
    return names;
  }

  // Generate a small reconstructed content fragment (uncompressed) for the dirty
  // runs and remap its font objects into the writer. Returns the fragment's
  // content bytes (as a binary string to concat after the spliced stream) plus
  // the /Font resource entries to merge into the page resources. Returns null on
  // any failure so the caller can fall back to a full reconstruct.
  async function buildReconstructFragment(writer, sourceDict, patch) {
    var els = patch && patch.reconstructElements;
    if (!els || !els.length) return null;
    var model = patch.sourceModel;
    var page = model && model.page;
    if (!page) return null;
    var fragmentElements = buildFragmentExportElements(model, els);
    if (!fragmentElements.length) return null;
    var fragmentModel = {
      width: page.width,
      height: page.height,
      mediaBox: page.mediaBox,
      elements: fragmentElements
    };
    var prevSubsets = __exportFontSubsets;
    var prevDisableCompression = (typeof window !== "undefined") ? window.DISABLE_PDF_COMPRESSION : undefined;
    try {
      await ensureUnicodeExportFonts(model);
      __exportFontSubsets = await buildExportFontSubsets(model);
      if (typeof window !== "undefined") window.DISABLE_PDF_COMPRESSION = true; // need raw bytes to concat
      var tempDoc = new window.PDFDocumentBuilder();
      var generator = new window.PDFGenerator();
      var created = await generator.createPageContent(tempDoc, fragmentModel);
      var contentRef = created && created.contentRef;
      if (!contentRef || !tempDoc.objects.has(contentRef.objNum)) return null;
      var contentObj = tempDoc.objects.get(contentRef.objNum);
      var contentBytes = contentObj && contentObj.stream;
      if (!(contentBytes instanceof Uint8Array)) return null;
      // Remap every fragment object into the writer (the content object becomes
      // an orphan and is dropped by build()'s GC; the fonts are referenced via
      // the entries we return).
      var refMap = new Map();
      tempDoc.objects.forEach(function (_, tempObjNum) { refMap.set(Number(tempObjNum), writer.nextObjNum++); });
      tempDoc.objects.forEach(function (obj, tempObjNum) {
        var mappedObjNum = refMap.get(Number(tempObjNum));
        var key = mappedObjNum + " 0";
        writer.objects.set(key, {
          num: mappedObjNum, gen: 0,
          dict: cloneWithRemappedRefs(obj.dict || {}, refMap),
          stream: obj.stream || null, raw: null, dictStr: null
        });
        writer.modifiedObjects.add(key);
      });
      var fontMap = (created.resources && created.resources.Font) || {};
      var usedNames = originalPageFontNames(writer, sourceDict);
      var contentStr = "";
      for (var b = 0; b < contentBytes.length; b++) contentStr += String.fromCharCode(contentBytes[b]);
      var entries = [];
      Object.keys(fontMap).forEach(function (name) {
        var mappedNum = refMap.get(Number(fontMap[name].ref));
        if (!Number.isFinite(mappedNum)) return;
        var safe = name, n = 0;
        while (usedNames.has(safe)) { safe = name + "_kh" + (n++); }
        usedNames.add(safe);
        if (safe !== name) {
          // rewrite the /<name> token (always followed by whitespace before Tf)
          contentStr = contentStr.replace(
            new RegExp("/" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=\\s)", "g"),
            "/" + safe
          );
        }
        entries.push("/" + safe + " " + mappedNum + " 0 R");
      });
      return { content: contentStr, fontEntries: entries.join("\n") };
    } catch (err) {
      console.warn("[TokenSplice] hybrid fragment generation failed; reconstructing page.", err && err.message);
      return null;
    } finally {
      __exportFontSubsets = prevSubsets;
      if (typeof window !== "undefined") {
        if (prevDisableCompression === undefined) delete window.DISABLE_PDF_COMPRESSION;
        else window.DISABLE_PDF_COMPRESSION = prevDisableCompression;
      }
    }
  }

  function cloneWithRemappedRefs(value, refMap) {
    if (!value || typeof value !== "object") return value;
    if (Number.isFinite(Number(value.ref))) {
      var mapped = refMap.get(Number(value.ref));
      return { ref: mapped || Number(value.ref), gen: Number(value.gen) || 0 };
    }
    if (Array.isArray(value)) {
      return value.map(function (item) { return cloneWithRemappedRefs(item, refMap); });
    }
    var out = {};
    Object.keys(value).forEach(function (key) {
      out[key] = cloneWithRemappedRefs(value[key], refMap);
    });
    return out;
  }

  function escapePdfLiteralBytes(text) {
    var s = String(text || "");
    var out = "";
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i) & 0xFF;
      if (c === 0x28 || c === 0x29 || c === 0x5C) out += "\\" + String.fromCharCode(c);
      else if (c === 0x0A) out += "\\n";
      else if (c === 0x0D) out += "\\r";
      else if (c === 0x09) out += "\\t";
      else if (c < 0x20 || c > 0x7E) out += "\\" + c.toString(8).padStart(3, "0");
      else out += String.fromCharCode(c);
    }
    return out;
  }

  // Split a hex-string's inner digits into per-glyph chunks (2*bytesPerChar hex
  // digits each). Returns null if it doesn't divide evenly.
  function splitHexGlyphs(hex, glyphHex) {
    if (hex.length % glyphHex !== 0) return null;
    var out = [];
    for (var i = 0; i < hex.length; i += glyphHex) out.push(hex.slice(i, i + glyphHex));
    return out;
  }

  // Split a literal string's inner (already-escaped) bytes into per-glyph
  // escaped-unit groups. Each PDF byte is one escaped unit (`\ddd`, `\c`, or a
  // raw char); `bytesPerChar` units make one glyph. Returns an array of glyph
  // strings (each a byte-identical slice of the original), or null on a ragged
  // split. Survivors re-wrapped from these slices stay byte-for-byte identical.
  function splitLiteralGlyphs(inner, bytesPerChar) {
    var units = [];
    for (var i = 0; i < inner.length;) {
      if (inner[i] === "\\") {
        var j = i + 1;
        if (j < inner.length && inner[j] >= "0" && inner[j] <= "7") {
          var k = j; while (k < inner.length && k < j + 3 && inner[k] >= "0" && inner[k] <= "7") k++;
          units.push(inner.slice(i, k)); i = k;
        } else { units.push(inner.slice(i, j + 1)); i = j + 1; }
      } else { units.push(inner[i]); i += 1; }
    }
    if (units.length % bytesPerChar !== 0) return null;
    var glyphs = [];
    for (var g = 0; g < units.length; g += bytesPerChar) glyphs.push(units.slice(g, g + bytesPerChar).join(""));
    return glyphs;
  }

  // Redact the selected glyphs IN PLACE within the run's ORIGINAL operand bytes.
  // Surviving glyphs keep their exact bytes; each redacted glyph is replaced by a
  // `-advance` movement number (in a `[ … ] TJ` array), so it draws nothing while
  // every following glyph stays in its original position. All existing kerning
  // numbers in the source array are preserved verbatim. Works for both per-glyph
  // `<hex> Tj` sequences (Google Docs) and kerned `[ (s) n (s) … ] TJ` arrays.
  // Returns the rewritten operand, or null when the structure isn't recognised
  // (caller falls back to the re-emit path).
  function redactGlyphCodesInPlace(operand, element) {
    if (typeof operand !== "string" || !operand) return null;
    var redSet = new Set((Array.isArray(element.__redactedCharIndexes) ? element.__redactedCharIndexes : [])
      .map(Number).filter(Number.isFinite));
    if (!redSet.size) return null;
    var original = String(element.__srcOriginalText == null ? element.text || "" : element.__srcOriginalText);
    var originalChars = Array.from(original);
    var bytesPerChar = Math.max(1, Number(element.sourceEncoding && element.sourceEncoding.bytesPerChar) || 1);
    var glyphHex = 2 * bytesPerChar;
    // Reverse code→char map, so each glyph can be checked against the character
    // it's supposed to be. Overprinted/duplicate-drawn glyphs (bold effects) make
    // the operand carry MORE glyphs than el.text has characters, breaking the
    // positional glyph↔char alignment — blanking by index would then hit the
    // WRONG glyphs and leak the redaction target. If a glyph doesn't decode to
    // the expected char we bail (→ caller fails closed to a whole-run omit).
    var codeToUni = null;
    var u2c = element.sourceEncoding && element.sourceEncoding.unicodeToCodeMap;
    if (u2c && typeof u2c === "object") {
      codeToUni = new Map();
      Object.keys(u2c).forEach(function (ch) { var c = Number(u2c[ch]); if (Number.isFinite(c) && !codeToUni.has(c)) codeToUni.set(c, ch); });
    }
    function litGlyphBytes(s) {
      var b = [];
      for (var i = 0; i < s.length;) {
        if (s[i] === "\\") {
          var j = i + 1;
          if (s[j] >= "0" && s[j] <= "7") { var k = j; while (k < s.length && k < j + 3 && s[k] >= "0" && s[k] <= "7") k++; b.push(parseInt(s.slice(j, k), 8) & 0xFF); i = k; }
          else { var esc = { n: 10, r: 13, t: 9, b: 8, f: 12 }; b.push(esc[s[j]] != null ? esc[s[j]] : (s.charCodeAt(j) & 0xFF)); i = j + 1; }
        } else { b.push(s.charCodeAt(i) & 0xFF); i++; }
      }
      return b;
    }
    function decodeGlyph(glyphStr, isHexTok) {
      if (!codeToUni) return null;
      var code = isHexTok ? parseInt(glyphStr, 16)
        : litGlyphBytes(glyphStr).reduce(function (a, b) { return a * 256 + b; }, 0);
      return codeToUni.has(code) ? codeToUni.get(code) : null;
    }
    // Map a glyph to the ORIGINAL character index it draws, advancing `cursor`
    // past newly-drawn characters. Overprint/bold text draws a character (or a
    // whole prefix) MORE than once — such a glyph won't decode to the next
    // expected char, so it's matched to the nearest earlier (or a small skip
    // ahead) occurrence WITHOUT advancing the cursor. That way EVERY draw of a
    // redacted character is blanked (removing only the first draw would leave an
    // identical second copy — recoverable text under the box). With no decode map
    // available it falls back to strict sequential (the original behaviour).
    var cursor = 0;
    function resolveGlyph(glyphStr, isHexTok) {
      var uni = decodeGlyph(glyphStr, isHexTok);
      if (uni == null || uni === originalChars[cursor]) {
        if (cursor >= originalChars.length) return -1;
        return cursor++;
      }
      for (var j = cursor - 1; j >= 0 && j >= cursor - 64; j--) if (originalChars[j] === uni) return j;
      for (var k = cursor; k < originalChars.length && k < cursor + 4; k++) if (originalChars[k] === uni) { cursor = k + 1; return k; }
      return -1; // unresolvable → bail
    }
    // Locate each text-showing op: a TJ array or a single-string Tj. Anything
    // else that shows text (', ") makes us bail for safety.
    var re = /(\[[\s\S]*?\])\s*TJ|(<[0-9A-Fa-f]*>|\((?:[^()\\]|\\.)*\))\s*Tj|(\S)\s*(?:'|")/g;
    var m, last = 0, out = "", charIndex = 0, bailed = false;
    // For a redacted glyph, emit its advance as a negative TJ number so following
    // glyphs don't shift. Advance matches showing the glyph (width + Tc/Tw).
    function advNum(ci) {
      var adv = sourceGlyphAdvanceUnits(element, originalChars[ci] || " ");
      return " " + formatPdfNumberForSplice(-adv) + " ";
    }
    // Expand one string token (`<hex>` or `(lit)`) into array items, replacing
    // redacted glyphs with movement numbers and keeping runs of survivors as
    // byte-identical string slices. Returns the item text, or null to bail.
    function expandString(tok) {
      var isHex = tok[0] === "<";
      var inner = tok.slice(1, -1);
      var glyphs = isHex ? splitHexGlyphs(inner, glyphHex) : splitLiteralGlyphs(inner, bytesPerChar);
      if (glyphs == null) return null;
      var open = isHex ? "<" : "(", close = isHex ? ">" : ")";
      var res = "", run = "";
      for (var g = 0; g < glyphs.length; g++) {
        var ci = resolveGlyph(glyphs[g], isHex);
        if (ci < 0) return null; // unresolvable → bail
        if (redSet.has(ci)) {
          if (run) { res += open + run + close + " "; run = ""; }
          res += advNum(ci);
        } else run += glyphs[g];
      }
      if (run) res += open + run + close + " ";
      return res;
    }
    while ((m = re.exec(operand))) {
      if (m[3] !== undefined) { bailed = true; break; }  // ' or " → bail
      out += operand.slice(last, m.index);
      if (m[2] !== undefined) {
        // Single-string `Tj`. When it holds exactly ONE glyph, that glyph is
        // independently positioned (its own Td/Tm ran), so a redacted glyph
        // becomes `<> Tj` / `() Tj` with ZERO advance — nothing else moves. This
        // is the byte-exact per-glyph path (Google Docs) and must not add a
        // movement (which would shift the next glyph).
        var tok = m[2], isHex = tok[0] === "<";
        var glyphs = isHex ? splitHexGlyphs(tok.slice(1, -1), glyphHex)
                           : splitLiteralGlyphs(tok.slice(1, -1), bytesPerChar);
        if (glyphs == null) { bailed = true; break; }
        if (glyphs.length === 1) {
          var ci1 = resolveGlyph(glyphs[0], isHex);
          if (ci1 < 0) { bailed = true; break; } // unresolvable → bail
          out += redSet.has(ci1) ? (isHex ? "<> Tj" : "() Tj") : m[0];
          last = m.index + m[0].length;
          continue;
        }
        // Multi-glyph Tj: glyphs share one position, so redacting needs the
        // `-advance` compensation → rewrite as a TJ array.
        var ex2 = expandString(tok);
        if (ex2 == null) { bailed = true; break; }
        out += "[ " + ex2 + "] TJ";
        last = m.index + m[0].length;
        continue;
      }
      // TJ array: walk its tokens, expanding strings (with -advance for redacted
      // glyphs) and copying every existing kerning number verbatim.
      var items = "[ ";
      var arrRe = /<[0-9A-Fa-f]*>|\((?:[^()\\]|\\.)*\)|[-+]?[0-9]*\.?[0-9]+/g;
      var inner = m[1].slice(1, -1), t;
      while ((t = arrRe.exec(inner))) {
        var tv = t[0];
        if (tv[0] === "<" || tv[0] === "(") { var ex = expandString(tv); if (ex == null) { bailed = true; break; } items += ex; }
        else items += " " + tv + " ";
      }
      if (bailed) break;
      out += items + "] TJ";
      last = m.index + m[0].length;
    }
    if (bailed || cursor === 0) return null;
    if (cursor !== originalChars.length) return null;  // every character must be accounted for
    out += operand.slice(last);
    return out;
  }

  function encodeSpliceTextOperand(element, text, context) {
    context = context || {};
    var encodingElement = context.encodingElement || element;
    var tj = encodeRedactedTextOperand(element, encodingElement);
    if (!tj) tj = encodeSpliceTextArrayOperand(element, text, encodingElement);
    var body;
    if (tj) body = tj;
    else {
      var encoded = encodeSpliceTextStringOperand(encodingElement, text);
      body = encoded == null ? null : encoded + " Tj";
    }
    if (body == null) return null;
    if (context.fontPrefix) body = context.fontPrefix + " " + body;
    if (context.fontSuffix) body += " " + context.fontSuffix;
    return body + "\n";
  }

  function sourceGlyphAdvanceUnits(element, ch) {
    var metrics = element && element.sourcePdfFontMetrics;
    var encoding = element && element.sourceEncoding;
    var map = encoding && encoding.unicodeToCodeMap;
    var code = map && Object.prototype.hasOwnProperty.call(map, ch) ? Number(map[ch]) : ch.charCodeAt(0);
    var width = Number(metrics && metrics.missingWidth);
    var widths = metrics && metrics.widths;
    var first = Number(metrics && metrics.firstChar);
    if (Array.isArray(widths) && Number.isFinite(first)) {
      var index = code - first;
      if (index >= 0 && index < widths.length && Number.isFinite(Number(widths[index]))) width = Number(widths[index]);
    } else if (widths && typeof widths === "object" && Number.isFinite(Number(widths[code]))) {
      width = Number(widths[code]);
    }
    if (!Number.isFinite(width) || width <= 0) width = 500;
    var fs = Math.max(0.01, Number(element && element.fontSize) || 12);
    width += (Number(element && element.charSpacing) || 0) * 1000 / fs;
    if (ch === " ") width += (Number(element && element.wordSpacing) || 0) * 1000 / fs;
    return width;
  }

  // Security-sensitive partial redaction. Surviving characters are encoded in
  // the original font; selected characters contribute only a negative TJ value
  // (a forward text-position adjustment). Their character codes are therefore
  // absent from the saved content while the suffix keeps its original position.
  function encodeRedactedTextOperand(element, encodingElement) {
    var indexes = element && Array.isArray(element.__redactedCharIndexes)
      ? new Set(element.__redactedCharIndexes.map(Number).filter(Number.isFinite))
      : null;
    if (!indexes || !indexes.size) return null;
    var original = String(element.__srcOriginalText == null ? element.text || "" : element.__srcOriginalText);
    var chars = Array.from(original);
    if (!chars.length) return null;
    var sourceArray = Array.isArray(element.sourceTextArray) && element.sourceTextArrayText === original
      ? element.sourceTextArray.slice()
      : null;
    // Positional TJ gaps can be exposed to the editor as visible spaces even
    // though no space exists in the source strings. Those indexes do not align,
    // so use the logical text and correct its final advance below.
    var sourceArrayText = sourceArray
      ? sourceArray.filter(function (item) { return typeof item === "string"; }).join("")
      : "";
    var preservesSourceAdjustments = !!sourceArray && sourceArrayText === original;
    var sourceItems = preservesSourceAdjustments ? sourceArray : [original];
    var parts = [];
    var charIndex = 0;
    var textBuffer = "";
    var movement = 0;
    var generatedAdvanceUnits = 0;
    var flushText = function () {
      if (!textBuffer) return true;
      var encoded = encodeSpliceTextStringOperand(encodingElement || element, textBuffer);
      if (encoded == null) return false;
      parts.push(encoded);
      textBuffer = "";
      return true;
    };
    var flushMovement = function () {
      if (!movement) return;
      parts.push(formatPdfNumberForSplice(movement));
      movement = 0;
    };
    for (var itemIndex = 0; itemIndex < sourceItems.length; itemIndex++) {
      var item = sourceItems[itemIndex];
      if (typeof item === "number") {
        if (!flushText()) return null;
        movement += Number(item) || 0;
        continue;
      }
      if (typeof item !== "string") return null;
      var itemChars = Array.from(item);
      for (var i = 0; i < itemChars.length; i++, charIndex++) {
        var ch = itemChars[i];
        generatedAdvanceUnits += sourceGlyphAdvanceUnits(element, ch);
        if (indexes.has(charIndex)) {
          if (!flushText()) return null;
          movement -= sourceGlyphAdvanceUnits(element, ch);
        } else {
          flushMovement();
          textBuffer += ch;
        }
      }
    }
    if (!flushText()) return null;
    if (!preservesSourceAdjustments) {
      var sourceAdvance = Number(element.sourceAdvanceWidth);
      var fs = Math.max(0.01, Number(element.fontSize) || 12);
      var textScale = Number.isFinite(Number(element.textScale)) ? Number(element.textScale) : 1;
      if (sourceAdvance > 0 && textScale > 0) {
        // TJ numbers are subtracted from the text advance. Correct the run to
        // the exact imported endpoint so later relative-positioned text cannot
        // move when proportional glyphs are removed.
        movement += generatedAdvanceUnits - (sourceAdvance * 1000 / (fs * textScale));
      }
    }
    flushMovement();
    return parts.length ? "[" + parts.join(" ") + "] TJ" : null;
  }

  function encodeSpliceTextStringOperand(element, text) {
    var value = String(text == null ? "" : text);
    if (element && element.__spliceUtf16Hex) {
      var unicodeHex = "";
      for (var u = 0; u < value.length; u++) {
        unicodeHex += value.charCodeAt(u).toString(16).padStart(4, "0").toUpperCase();
      }
      return "<" + unicodeHex + ">";
    }
    var encoding = element && element.sourceEncoding;
    if (encoding && encoding.mode === "cid") {
      var map = encoding.unicodeToCodeMap;
      var bytesPerChar = Math.max(1, Number(encoding.bytesPerChar) || 2);
      if (!map || typeof map !== "object") return null;
      var bytes = [];
      var hex = "";
      var chars = Array.from(value);
      for (var i = 0; i < chars.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(map, chars[i])) return null;
        var code = Number(map[chars[i]]);
        if (!Number.isFinite(code) || code < 0) return null;
        if (bytesPerChar === 1 && code <= 0xFF) bytes.push(code & 0xFF);
        for (var b = bytesPerChar - 1; b >= 0; b--) {
          hex += ((code >> (8 * b)) & 0xFF).toString(16).padStart(2, "0");
        }
      }
      if (bytesPerChar === 1 && bytes.length === chars.length) {
        var literal = "";
        for (var k = 0; k < bytes.length; k++) literal += String.fromCharCode(bytes[k]);
        return "(" + escapePdfLiteralBytes(literal) + ")";
      }
      return "<" + hex + ">";
    }
    return "(" + escapePdfLiteralBytes(value) + ")";
  }

  function spliceTextSegments(originalSegments, originalText, editedText) {
    var originalChars = Array.from(String(originalText || ""));
    var editedChars = Array.from(String(editedText || ""));
    var prefix = 0;
    while (prefix < originalChars.length && prefix < editedChars.length && originalChars[prefix] === editedChars[prefix]) prefix++;
    var suffix = 0;
    while (suffix < originalChars.length - prefix &&
           suffix < editedChars.length - prefix &&
           originalChars[originalChars.length - 1 - suffix] === editedChars[editedChars.length - 1 - suffix]) {
      suffix++;
    }
    var oldEnd = originalChars.length - suffix;
    var newEnd = editedChars.length - suffix;
    var cursor = 0;
    return originalSegments.map(function (segment) {
      var chars = Array.from(String(segment || ""));
      var start = cursor;
      var end = cursor + chars.length;
      cursor = end;
      if (end <= prefix || start >= oldEnd) return chars.join("");
      var out = [];
      if (prefix > start) out = out.concat(chars.slice(0, prefix - start));
      if (start <= prefix && end >= oldEnd) out = out.concat(editedChars.slice(prefix, newEnd));
      if (oldEnd < end) out = out.concat(chars.slice(oldEnd - start));
      return out.join("");
    });
  }

  function encodeSpliceTextArrayOperand(element, text, encodingElement) {
    var sourceArray = element && Array.isArray(element.sourceTextArray) ? element.sourceTextArray : null;
    var sourceText = element && typeof element.sourceTextArrayText === "string" ? element.sourceTextArrayText : null;
    if (!sourceArray || sourceText == null || sourceText !== String(element.__srcOriginalText || "")) return null;
    var stringItems = sourceArray.filter(function (item) { return typeof item === "string"; });
    if (!stringItems.length) return null;
    var arrayText = stringItems.join("");
    var editedValue = String(text == null ? "" : text);
    var compactSourceText = sourceText.replace(/\s+/g, "");
    var compactEditedText = editedValue.replace(/\s+/g, "");
    var editedSegments;
    if (arrayText === sourceText) {
      editedSegments = spliceTextSegments(stringItems, sourceText, editedValue);
    } else if (arrayText === compactSourceText) {
      // Some PDFs express word gaps only as TJ numeric adjustments. The editor
      // exposes those gaps as spaces, but the replacement must keep them out of
      // the strings or spacing collapses/doubles. Preserve the original numbers
      // and apply the text edit to the compact string payload.
      editedSegments = spliceTextSegments(stringItems, arrayText, compactEditedText);
    } else {
      return null;
    }
    var stringIndex = 0;
    var parts = [];
    for (var i = 0; i < sourceArray.length; i++) {
      var item = sourceArray[i];
      if (typeof item === "number") {
        parts.push(String(item));
        continue;
      }
      if (typeof item !== "string") return null;
      var encoded = encodeSpliceTextStringOperand(encodingElement || element, editedSegments[stringIndex++]);
      if (encoded == null) return null;
      parts.push(encoded);
    }
    var body = "[" + parts.join(" ") + "] TJ";
    return body;
  }

  function firstPageResourceAlias(asset) {
    var aliases = asset && Array.isArray(asset.aliases) ? asset.aliases : [];
    for (var i = 0; i < aliases.length; i++) {
      if (/^F\d+$/i.test(String(aliases[i] || ""))) return aliases[i];
    }
    return null;
  }

  function spliceEmbeddedFontResourceName(asset, element) {
    var base = sanitizeFontResourceName(asset && asset.name || element && (element.font || element.displayFontName) || "Font");
    return "KP" + base.replace(/^KP/i, "");
  }

  function spliceFontContext(pageModel, element, requiredFonts) {
    // Only a font the USER actually swapped should re-emit with a new font
    // resource. Import binds every run to a font asset whose page-resource alias
    // (e.g. F2) differs from the run's original /Font name (e.g. TT7); without
    // this gate spliceFontContext mistook that for a swap on unedited runs and
    // forced a re-encode under the wrong font — aborting/corrupting the splice.
    // Unswapped runs keep their original font: encode via the original encoding,
    // no Tf prefix.
    if (!(element && element.__fontSwapped)) {
      return { encodingElement: element };
    }
    var page = pageModel && pageModel.page;
    var elements = page && page.elements || [];
    var fonts = pageModel && pageModel.assets && pageModel.assets.fonts || [];
    var originalResource = String(element && (element.__srcOriginalFont || element.sourceFontResource || "") || "").replace(/^\//, "");
    var originalSize = Number(element && element.__srcOriginalFontSize);
    var targetResource = "";
    var encodingElement = element;
    var asset = null;
    if (element && element.fontAssetId) {
      asset = fonts.find(function (candidate) { return candidate && candidate.id === element.fontAssetId; }) || null;
      targetResource = firstPageResourceAlias(asset) || "";
      if (asset && !targetResource && asset.exportProgram && toBytes(asset.exportProgram.bytes)) {
        targetResource = spliceEmbeddedFontResourceName(asset, element);
        encodingElement = { __spliceUtf16Hex: true };
        if (requiredFonts && targetResource) {
          var request = requiredFonts.get(targetResource);
          if (!request) {
            request = { resourceName: targetResource, asset: asset, chars: new Set() };
            requiredFonts.set(targetResource, request);
          }
          Array.from(String(element.text || "")).forEach(function (ch) { request.chars.add(ch); });
        }
      } else if (asset && !targetResource && originalResource) {
        return null;
      }
      var donor = elements.find(function (candidate) {
        return candidate && candidate !== element &&
          candidate.type === "text" &&
          candidate.fontAssetId === element.fontAssetId &&
          candidate.sourceEncoding &&
          (candidate.sourceFontResource || candidate.__srcOriginalFont);
      });
      if (donor && !(encodingElement && encodingElement.__spliceUtf16Hex)) encodingElement = donor;
    }
    if (!targetResource && element && element.sourceFontResource) {
      targetResource = String(element.sourceFontResource).replace(/^\//, "");
    }
    if (!targetResource || !originalResource || targetResource === originalResource) {
      return { encodingElement: encodingElement || element };
    }
    if (!(encodingElement && (encodingElement.sourceEncoding || encodingElement.__spliceUtf16Hex))) return null;
    var size = Number(element && element.fontSize) || originalSize || 12;
    var restoreSize = Number.isFinite(originalSize) ? originalSize : size;
    return {
      encodingElement: encodingElement,
      fontPrefix: "/" + targetResource + " " + formatPdfNumberForSplice(size) + " Tf",
      fontSuffix: "/" + originalResource + " " + formatPdfNumberForSplice(restoreSize) + " Tf"
    };
  }

  function formatPdfNumberForSplice(value) {
    var n = Number(value);
    if (!Number.isFinite(n)) return "0";
    return String(Math.round(n * 1000000) / 1000000).replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1");
  }

  // Editable-page construction NORMALIZES some source geometry (run
  // coalescing, justify packing shift x by a few points). That drift is NOT a
  // user edit: comparing against the raw extraction baseline made the splice
  // blank + re-emit untouched runs at the drifted positions, mangling text the
  // user never touched (keypdf-demo-2: 'tellus dolor' -> 'te llusdolor').
  // baselineSpliceGeometry() snapshots the model AFTER the build passes; the
  // geometry check compares against that snapshot when present.
  function baselineSpliceGeometry(model) {
    var els = (model && model.page && model.page.elements) || [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el || el.type !== "text" || !el.__src) continue;
      if (el.__spliceBaseX == null && Number.isFinite(Number(el.x))) el.__spliceBaseX = Number(el.x);
      if (el.__spliceBaseY == null && Number.isFinite(Number(el.y))) el.__spliceBaseY = Number(el.y);
      if (el.__spliceBaseFontSize == null && Number.isFinite(Number(el.fontSize))) el.__spliceBaseFontSize = Number(el.fontSize);
      if (el.__spliceBaseRotation == null) el.__spliceBaseRotation = Number(el.rotation) || 0;
    }
  }

  function spliceTextGeometryChanged(element) {
    if (!element || !element.__src) return false;
    var tol = 0.05;
    var baseX = Number.isFinite(Number(element.__spliceBaseX)) ? Number(element.__spliceBaseX) : Number(element.__srcOriginalX);
    var baseY = Number.isFinite(Number(element.__spliceBaseY)) ? Number(element.__spliceBaseY) : Number(element.__srcOriginalY);
    var baseFs = Number.isFinite(Number(element.__spliceBaseFontSize)) ? Number(element.__spliceBaseFontSize) : Number(element.__srcOriginalFontSize);
    if (Number.isFinite(baseX) && Math.abs(Number(element.x) - baseX) > tol) return true;
    if (Number.isFinite(baseY) && Math.abs(Number(element.y) - baseY) > tol) return true;
    if (Number.isFinite(baseFs) && Math.abs(Number(element.fontSize) - baseFs) > 0.05) return true;
    var baseRot = Number(element.__spliceBaseRotation) || 0;
    if (Math.abs((Number(element.rotation) || 0) - baseRot) > 0.01) return true;
    var oldColor = element.__srcOriginalColor;
    var newColor = element.color;
    if (Array.isArray(oldColor) && Array.isArray(newColor)) {
      for (var i = 0; i < Math.min(oldColor.length, newColor.length); i++) {
        if (Math.abs(Number(oldColor[i]) - Number(newColor[i])) > 0.002) return true;
      }
    }
    return false;
  }

  function buildSplicedPageContent(pageModel) {
    var result = buildSplicedPageContentResult(pageModel);
    return result && result.ok ? result.content : null;
  }

  function buildSplicedPageContentResult(pageModel) {
    var page = pageModel && pageModel.page ? pageModel.page : null;
    var source = page && (page.__sourceContent || (page.__sourceStreams && page.__sourceStreams.page));
    if (typeof source !== "string" || !source.length) return { ok: false, reason: "missing source page content" };
    // Text can live in the page content stream OR inside a Form XObject's stream
    // (streamId "xobject:NUM GEN", stored in __sourceStreams). Redacting XObject
    // text must splice THAT stream, not the page's — otherwise the omission is
    // marked but the glyphs survive in the saved file (a security bug). Only pure
    // redaction (whole-run blank or in-place partial glyph removal) is spliceable
    // inside a form; anything needing a re-emit fragment routes to reconstruct.
    var sourceStreams = (page && page.__sourceStreams) || null;
    var streamContentFor = function (id) {
      return id === "page" ? source
        : (sourceStreams && typeof sourceStreams[id] === "string" ? sourceStreams[id] : null);
    };
    var elements = page.elements || [];
    // Stencil page: the visible content is opaque images revealed through
    // invisible Tr-clip glyphs (__textClipLayer). A byte-splice keeps those
    // images AND their clip; editing a run blanks that run's clip-glyphs, so its
    // image is no longer masked and floods opaque (black block), while removing
    // the image would make the UNTOUCHED (still image-through-clip) runs vanish.
    // Neither is expressible as a splice — the whole page must be rebuilt so the
    // clip-images are dropped and every run is re-drawn as normal visible text.
    if (elements.some(function (e) { return e && e.type === "image" && e.__textClipLayer && !e.__jsonOmitted; })) {
      return { ok: false, reason: "text-clip stencil page (rebuild drops clip images)" };
    }
    // Token-splice only rewrites text-show operators; it leaves the original
    // content's images, vectors and XObjects untouched. So any IMAGE change
    // (replace, move/resize, delete, or a newly added image) cannot be expressed
    // by a splice and must route to the full reconstruct. (Image edits set
    // __imageEdited / __jsonOmitted; a newly added image has no source byte range
    // because it was never in the original stream.)
    for (var ii = 0; ii < elements.length; ii++) {
      var imgEl = elements[ii];
      if (imgEl && imgEl.type === "image" && (imgEl.__imageEdited || imgEl.__jsonOmitted || imgEl.__added || imgEl.__isNew)) {
        return { ok: false, reason: "image edited (handled by reconstruct)", element: ii };
      }
      // A user font swap re-emits the run under a newly embedded font. Route it
      // through the HYBRID partial reconstruct (blank this run's original bytes,
      // re-emit ONLY this run with a freshly embedded font via the reconstruct
      // fragment) — NOT the full-page rebuild. The full rebuild re-rasterizes the
      // page background via renderTextFreePageBackground, which drops the
      // transparency of full-page image layers (opaque black block + vanished
      // decoration images on transparency-group PDFs like the song-sheet). The
      // hybrid path leaves the original content stream — and therefore every
      // image/vector — completely untouched. The same fragment mechanism already
      // handles out-of-subset ("missing glyph") runs, so a swapped font embeds
      // reliably. (A splice-in-place of the swapped font is what mis-encoded; the
      // reconstruct fragment does not have that problem.)
      if (imgEl && imgEl.type === "text" && imgEl.__fontSwapped && !imgEl.__jsonOmitted && imgEl.__src) {
        imgEl.__forceReconstructRun = true;
      }
      // Edited OCR text needs the editor's ink-cover canvas baked between the
      // scan and the re-emitted text (the scan image still SHOWS the original
      // words underneath). Only the full reconstruct (editedPage) does that —
      // a splice fragment would draw the new text straight over the old ink.
      if (imgEl && imgEl.type === "text" && imgEl.__ocr && imgEl.__ocrPatched) {
        return { ok: false, reason: "OCR text edited (handled by reconstruct)", element: ii };
      }
    }
    var bySource = new Map();
    var edits = [];
    var requiredFonts = new Map();
    // Hybrid save: runs that cannot be expressed as a byte-splice (their glyph is
    // missing from the original embedded subset, or they reflowed to a new
    // position, or they are brand-new added text) are collected here. Their
    // original show-operator bytes are BLANKED (same as a deletion) and the runs
    // are re-emitted as a small reconstructed content fragment that embeds a
    // fresh font — appended after the spliced stream. Every UNTOUCHED run keeps
    // its original bytes and font, so editing one box no longer rebuilds the
    // whole page. (Image edits / whole-document font swaps still route to the
    // full reconstruct above; those are not partial-friendly.)
    var reconstructEls = [];
    for (var i = 0; i < elements.length; i++) {
      var el = elements[i];
      if (!el || el.type !== "text") continue;
      if (el.__srcMulti) {
        var hasMultiOriginalText = el.__srcOriginalText != null;
        var multiOriginal = hasMultiOriginalText ? String(el.__srcOriginalText) : "";
        var multiChanged = !!el.__jsonOmitted ||
          (Array.isArray(el.__redactedCharIndexes) && el.__redactedCharIndexes.length > 0) ||
          (hasMultiOriginalText && String(el.text || "") !== multiOriginal) ||
          spliceTextGeometryChanged(el) ||
          !!el.__fontSwapped;
        // Some PDFs import one visible text run from several source operators.
        // That cannot be safely rewritten as a single token-splice edit, but an
        // untouched multi-source run does not need rewriting at all. Keep its
        // original bytes so one edit elsewhere does not force a full-page
        // reconstruction and re-encode every custom subset font on the page.
        if (multiChanged) {
          if (Array.isArray(el.__redactedCharIndexes) && el.__redactedCharIndexes.length > 0) el.__jsonOmitted = true;
          return { ok: false, reason: "text run maps to multiple source operators", element: i };
        }
        continue;
      }
      var src = el.__src;
      var text = String(el.text || "");
      if (!src) {
        // UNedited OCR text must never be re-emitted: the scan image already
        // shows those words — drawing them again doubles the page. (Edited OCR
        // routes to the full reconstruct above.)
        if (el.__ocr && !el.__ocrPatched) continue;
        // Brand-new text the user added has no original bytes to preserve or
        // blank — emit it through the reconstruct fragment.
        if (!el.__jsonOmitted && text.length) { reconstructEls.push(el); continue; }
        continue;
      }
      var elStreamSource = streamContentFor(src.stream);
      if (typeof elStreamSource !== "string") return { ok: false, reason: "source stream unavailable", element: i, stream: src.stream };
      if (![src.operandStart, src.opEnd].every(Number.isFinite) || src.operandStart < 0 || src.opEnd > elStreamSource.length || src.opEnd <= src.operandStart) {
        return { ok: false, reason: "invalid source byte range", element: i };
      }
      var key = [src.stream, src.operandStart, src.opEnd].join(":");
      var group = bySource.get(key);
      if (!group) {
        group = { src: src, active: [], omitted: [] };
        bySource.set(key, group);
      }
      if (el.__jsonOmitted) group.omitted.push({ element: el, index: i });
      else group.active.push({ element: el, index: i });
    }

    var groups = Array.from(bySource.values());
    for (var g = 0; g < groups.length; g++) {
      var group = groups[g];
      var src = group.src;
      // Text inside a Form XObject: splice its OWN stream. Only pure redaction is
      // safe here (a form stream can't host a re-emit fragment, and reflow / font
      // swap / text edits inside a form are rare) — anything else fails closed to
      // the full reconstruct so the redacted text can never leak.
      if (src.stream !== "page") {
        var xsrc = streamContentFor(src.stream);
        if (typeof xsrc !== "string") return { ok: false, reason: "xobject stream unavailable", element: (group.active[0] || group.omitted[0] || {}).index, stream: src.stream };
        if (group.active.length > 1) return { ok: false, reason: "xobject shared show operator", element: group.active[0].index };
        if (!group.active.length) {
          if (group.omitted.length) edits.push({ stream: src.stream, start: src.operandStart, end: src.opEnd, replacement: "" });
          continue;
        }
        var xel = group.active[0].element;
        var xtext = String(xel.text || "");
        var xoriginal = String(xel.__srcOriginalText == null ? "" : xel.__srcOriginalText);
        var xhasRedact = Array.isArray(xel.__redactedCharIndexes) && xel.__redactedCharIndexes.length > 0;
        // Unchanged run inside the form → leave its bytes untouched.
        if (xtext === xoriginal && !group.omitted.length && !xhasRedact) continue;
        // Partial redaction: blank only the selected glyph codes in place.
        if (xtext === xoriginal && !group.omitted.length && xhasRedact) {
          var xInPlace = redactGlyphCodesInPlace(xsrc.slice(src.operandStart, src.opEnd), xel);
          if (xInPlace != null) { edits.push({ stream: src.stream, start: src.operandStart, end: src.opEnd, replacement: xInPlace }); continue; }
        }
        // Whole-run redaction (omitted) → blank the operator.
        if (group.omitted.length && !group.active.length) { edits.push({ stream: src.stream, start: src.operandStart, end: src.opEnd, replacement: "" }); continue; }
        // Anything else (text change, geometry, font swap, un-in-place-able
        // partial) can't be re-emitted into a form stream — fail closed. Mark any
        // partial-redaction run fully omitted so the reconstruct export drops it.
        if (xhasRedact) xel.__jsonOmitted = true;
        return { ok: false, reason: "xobject run needs reconstruct", element: group.active[0].index, stream: src.stream };
      }
      if (group.active.length > 1) {
        // Several editable runs map onto one original show-operator (e.g. a line
        // the editor split into spans). Splicing can't choose between them. If
        // NONE of them changed, keep the original bytes untouched; otherwise
        // blank the shared operator once and re-emit every run via the fragment.
        var anyChanged = group.active.some(function (a) {
          var t = String(a.element.text || "");
          var o = String(a.element.__srcOriginalText == null ? "" : a.element.__srcOriginalText);
          return t !== o ||
            (Array.isArray(a.element.__redactedCharIndexes) && a.element.__redactedCharIndexes.length > 0) ||
            (!a.element.__jsonOmitted && spliceTextGeometryChanged(a.element));
        });
        if (!anyChanged && !group.omitted.length) continue;
        // A shared show operator cannot be partially reconstructed without
        // risking that the reconstructed fragment contains the redacted text.
        // Fail closed: force the normal full-page reconstruction, whose export
        // sees the partial element as omitted below.
        var hasPartialRedaction = group.active.some(function (a) {
          return Array.isArray(a.element.__redactedCharIndexes) && a.element.__redactedCharIndexes.length > 0;
        });
        if (hasPartialRedaction) {
          group.active.forEach(function (a) {
            if (Array.isArray(a.element.__redactedCharIndexes) && a.element.__redactedCharIndexes.length > 0) {
              a.element.__jsonOmitted = true;
            }
          });
          return { ok: false, reason: "partial redaction shares a source operator", element: group.active[0].index };
        }
        edits.push({ start: src.operandStart, end: src.opEnd, replacement: "" });
        group.active.forEach(function (a) { reconstructEls.push(a.element); });
        continue;
      }
      if (!group.active.length) {
        if (group.omitted.length) edits.push({ start: src.operandStart, end: src.opEnd, replacement: "" });
        continue;
      }
      var el = group.active[0].element;
      var activeIndex = group.active[0].index;
      var text = String(el.text || "");
      var original = String(el.__srcOriginalText == null ? "" : el.__srcOriginalText);
      // An empty, unchanged run draws nothing — keep its original operator bytes
      // verbatim and never run it through the encoder. (Such a run can carry a
      // spurious font-swap context or share its byte range with omitted duplicate
      // siblings; encoding an empty operand failed and aborted the WHOLE-page
      // splice to a full reconstruction — the may2025 encoding break.)
      if (text === original && !text.length) continue;
      if (el.__forceReconstructRun) {
        edits.push({ start: src.operandStart, end: src.opEnd, replacement: "" });
        reconstructEls.push(el);
        continue;
      }
      // A run that reflowed to a new position cannot be byte-spliced in place
      // (its bytes encode the OLD position). Blank the old draw and re-emit it at
      // its new position via the reconstruct fragment.
      if (!el.__jsonOmitted && spliceTextGeometryChanged(el)) {
        edits.push({ start: src.operandStart, end: src.opEnd, replacement: "" });
        reconstructEls.push(el);
        continue;
      }
      var fontContext = spliceFontContext(pageModel, el, requiredFonts);
      if (!fontContext) return { ok: false, reason: "selected font is not available as a page font resource", element: activeIndex };
      // Re-emit only when the text changed, a run was omitted, or there is text to
      // restyle for a font swap.
      if (text !== original || group.omitted.length ||
          (Array.isArray(el.__redactedCharIndexes) && el.__redactedCharIndexes.length > 0) ||
          (fontContext.fontPrefix && text.length > 0)) {
        // Prefer byte-exact in-place glyph blanking for a pure partial redaction
        // (only __redactedCharIndexes changed, text otherwise identical). This
        // keeps every surviving glyph's original bytes + absolute position, so
        // heavily-kerned / per-glyph-positioned runs (Google Docs) don't shift.
        if (text === original && !group.omitted.length && !(fontContext.fontPrefix && text.length > 0) &&
            Array.isArray(el.__redactedCharIndexes) && el.__redactedCharIndexes.length > 0) {
          var inPlace = redactGlyphCodesInPlace(
            source.slice(src.operandStart, src.opEnd), el);
          if (inPlace != null) { edits.push({ start: src.operandStart, end: src.opEnd, replacement: inPlace }); continue; }
          // In-place couldn't safely map the redacted characters to glyph codes
          // (e.g. duplicate-drawn/overprinted glyphs break the 1:1 alignment). A
          // re-emit here risks blanking the WRONG glyphs and leaking the target,
          // so fail CLOSED: omit the whole run's operator bytes. Over-removes the
          // rest of the run, but a redaction must never leave the target
          // recoverable.
          el.__jsonOmitted = true;
          edits.push({ start: src.operandStart, end: src.opEnd, replacement: "" });
          continue;
        }
        var replacement = encodeSpliceTextOperand(el, text, fontContext);
        // The edit needs a glyph the original embedded subset lacks. Rather than
        // reconstruct the WHOLE page (which would re-embed every other box's font
        // too), blank this run and re-emit just it with a fresh font.
        if (replacement == null) {
          edits.push({ start: src.operandStart, end: src.opEnd, replacement: "" });
          reconstructEls.push(el);
          continue;
        }
        edits.push({ start: src.operandStart, end: src.opEnd, replacement: replacement });
      }
    }
    // Overprint/bold text is drawn twice; the model keeps ONE draw's operator but
    // records each dropped second draw in __overprintSrcs. For every run that got
    // redacted (omitted or partially), blank those second-draw operators too —
    // otherwise the removed text survives in the untracked duplicate copy.
    (function blankOverprintDuplicates() {
      var seen = {};
      edits.forEach(function (e) { seen[(e.stream || "page") + ":" + e.start + ":" + e.end] = true; });
      elements.forEach(function (el) {
        if (!el || el.type !== "text" || !Array.isArray(el.__overprintSrcs) || !el.__overprintSrcs.length) return;
        var redacted = el.__jsonOmitted || (Array.isArray(el.__redactedCharIndexes) && el.__redactedCharIndexes.length > 0);
        if (!redacted) return;
        el.__overprintSrcs.forEach(function (s) {
          if (!s || !Number.isFinite(s.operandStart) || !Number.isFinite(s.opEnd) || s.opEnd <= s.operandStart) return;
          var stream = s.stream || "page";
          var key = stream + ":" + s.operandStart + ":" + s.opEnd;
          if (seen[key]) return;
          var streamSrc = streamContentFor(stream);
          if (typeof streamSrc !== "string" || s.opEnd > streamSrc.length) return;
          seen[key] = true;
          edits.push({ stream: stream, start: s.operandStart, end: s.opEnd, replacement: "" });
        });
      });
    })();
    if (!edits.length && !reconstructEls.length) return { ok: true, content: source, edits: 0 };
    // Apply edits to their own stream (page content or a Form XObject stream).
    // Edits carry an optional .stream ("page" when absent).
    var applyStreamEdits = function (text, list) {
      list.sort(function (a, b) { return b.start - a.start; });
      var prevStart = text.length + 1;
      var out = text;
      for (var e = 0; e < list.length; e++) {
        var edit = list[e];
        if (edit.end > prevStart) return null; // overlapping
        out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
        prevStart = edit.start;
      }
      return out;
    };
    var editsByStream = {};
    edits.forEach(function (ed) { var s = ed.stream || "page"; (editsByStream[s] = editsByStream[s] || []).push(ed); });
    var out = applyStreamEdits(source, editsByStream.page || []);
    if (out == null) return { ok: false, reason: "overlapping source edits" };
    var streamPatches = [];
    Object.keys(editsByStream).forEach(function (s) {
      if (s === "page") return;
      var so = streamContentFor(s);
      if (typeof so !== "string") return;
      var patched = applyStreamEdits(so, editsByStream[s]);
      if (patched != null && patched !== so) streamPatches.push({ stream: s, content: patched });
    });
    if (typeof window !== "undefined" && window.__HYBRID_DEBUG) {
      window.__hybridDbg = {
        edits: edits.length,
        streamPatches: streamPatches.length,
        reconstructCount: reconstructEls.length,
        reconstruct: reconstructEls.map(function (e) {
          return { text: String(e.text || "").slice(0, 25), x: e.x, y: e.y, ox: e.__srcOriginalX, oy: e.__srcOriginalY, fs: e.fontSize, ofs: e.__srcOriginalFontSize };
        })
      };
    }
    return {
      ok: true,
      content: out,
      edits: edits.length,
      fontRequests: Array.from(requiredFonts.values()),
      reconstructElements: reconstructEls.length ? reconstructEls : null,
      streamPatches: streamPatches.length ? streamPatches : null
    };
  }

  async function buildSpliceFontResourceEntries(writer, fontRequests) {
    var requests = Array.isArray(fontRequests) ? fontRequests.filter(function (request) {
      var program = request && request.asset && request.asset.exportProgram;
      return request && request.asset && request.resourceName &&
        program && toBytes(program.bytes) && toBytes(program.bytes).length;
    }) : [];
    if (!requests.length) return "";
    var tempDoc = new window.PDFDocumentBuilder();
    var generator = new window.PDFGenerator();
    var elements = requests.map(function (request, index) {
      var asset = request.asset;
      var program = asset && asset.exportProgram;
      var programBytes = toBytes(program && program.bytes);
      var chars = request.chars instanceof Set ? Array.from(request.chars).join("") : "A";
      return {
        type: "text",
        text: chars || "A",
        x: 1,
        y: 10 + index,
        width: 500,
        fontSize: 1,
        font: request.resourceName,
        color: [0, 0, 0],
        sourcePdfFontMetrics: {
          embeddedFont: {
            type: fontProgramTypeFromBytes(programBytes, program.type || "truetype"),
            name: request.resourceName,
            bytes: programBytes
          }
        }
      };
    });
    var created = await generator.createPageContent(tempDoc, {
      width: 10,
      height: 10,
      mediaBox: [0, 0, 10, 10],
      elements: elements
    });
    var refMap = new Map();
    tempDoc.objects.forEach(function (_, tempObjNum) {
      refMap.set(Number(tempObjNum), writer.nextObjNum++);
    });
    tempDoc.objects.forEach(function (obj, tempObjNum) {
      var mappedObjNum = refMap.get(Number(tempObjNum));
      var key = mappedObjNum + " 0";
      writer.objects.set(key, {
        num: mappedObjNum,
        gen: 0,
        dict: cloneWithRemappedRefs(obj.dict || {}, refMap),
        stream: obj.stream || null,
        raw: null,
        dictStr: null
      });
      writer.modifiedObjects.add(key);
    });
    var fontResources = created && created.resources && created.resources.Font || {};
    return requests.map(function (request) {
      var ref = fontResources[request.resourceName];
      var mapped = ref && Number.isFinite(Number(ref.ref)) ? refMap.get(Number(ref.ref)) : null;
      return mapped ? "/" + request.resourceName + " " + mapped + " 0 R" : "";
    }).filter(Boolean).join("\n");
  }

  function findPdfDictRange(src, start) {
    var text = String(src || "");
    if (text.slice(start, start + 2) !== "<<") return null;
    var depth = 0;
    for (var i = start; i < text.length - 1; i++) {
      var pair = text.slice(i, i + 2);
      if (pair === "<<") { depth++; i++; continue; }
      if (pair === ">>") {
        depth--;
        i++;
        if (depth === 0) return { start: start, end: i + 1, text: text.slice(start, i + 1) };
      }
    }
    return null;
  }

  function stripPdfDictEntry(body, name) {
    var src = String(body || "");
    var key = "/" + String(name || "").replace(/^\//, "");
    var idx = src.indexOf(key);
    if (idx < 0) return src;
    var p = idx + key.length;
    while (/\s/.test(src[p] || "")) p++;
    var end = p;
    if (src.slice(p, p + 2) === "<<") {
      var dict = findPdfDictRange(src, p);
      end = dict ? dict.end : p;
    } else if (src[p] === "[") {
      var depth = 0;
      for (; end < src.length; end++) {
        if (src[end] === "[") depth++;
        else if (src[end] === "]" && --depth === 0) { end++; break; }
      }
    } else {
      var rest = src.slice(p);
      var nextKey = rest.search(/\s\/[^\s<>\[\]\(\)\/]+/);
      end = nextKey >= 0 ? p + nextKey : src.length;
    }
    return src.slice(0, idx) + src.slice(end);
  }

  function addFontEntriesToResourceDict(resourceDictText, fontEntries) {
    var entries = String(fontEntries || "").trim();
    var src = String(resourceDictText || "").trim();
    if (!entries || src.slice(0, 2) !== "<<") return "";
    var range = findPdfDictRange(src, 0);
    if (!range) return "";
    var body = range.text.slice(2, -2);
    var fontIdx = body.indexOf("/Font");
    if (fontIdx >= 0) {
      var p = fontIdx + "/Font".length;
      while (/\s/.test(body[p] || "")) p++;
      if (body.slice(p, p + 2) === "<<") {
        var fontRange = findPdfDictRange(body, p);
        if (!fontRange) return "";
        var fontBody = fontRange.text.slice(2, -2);
        entries.split(/\n+/).forEach(function (entry) {
          var m = String(entry || "").match(/^\/([^\s]+)\s+/);
          if (m) fontBody = stripPdfDictEntry(fontBody, m[1]);
        });
        body = body.slice(0, fontRange.start) + "<<" + fontBody + "\n" + entries + "\n>>" + body.slice(fontRange.end);
      } else {
        body = stripPdfDictEntry(body, "Font") + "\n/Font << " + entries + " >>";
      }
    } else {
      body += "\n/Font << " + entries + " >>";
    }
    return "<<" + body + "\n>>";
  }

  // When a page's /Font is an INDIRECT dictionary (/Font 282 0 R — extremely
  // common; the whole /Resources may be inline while /Font points out to a shared
  // object), the hybrid save must ADD its freshly-embedded fonts to THAT object,
  // not rebuild an inline /Font. The old path stripped "/Font 282 0 R" and wrote
  // "/Font << only-the-new-fonts >>", so every byte-preserved run that still says
  // "/F1 Tf" hit an undefined tag → the whole page rendered BLANK ("Unknown font
  // tag F1"). Here we merge the new entries into the referenced font object and
  // leave the page dict's "/Font 282 0 R" untouched, so both the original tags
  // (/F1../F7) and the new subset fonts resolve. Returns true on success.
  function addFontEntriesToIndirectFont(writer, sourceDict, fontEntries) {
    var entries = String(fontEntries || "").trim();
    if (!entries) return false;
    // Resolve the resources dict text: inline in the page dict, or the object a
    // "/Resources N 0 R" points to.
    var resText = String(sourceDict || "");
    var resIndirect = resText.match(/\/Resources\s+(\d+)\s+(\d+)\s+R\b/);
    if (resIndirect) {
      var resObj = writer.objects.get(resIndirect[1] + " " + resIndirect[2]) || writer.objects.get(resIndirect[1] + " 0");
      resText = (resObj && resObj.dictStr) || "";
    }
    var fontRef = resText.match(/\/Font\s+(\d+)\s+(\d+)\s+R\b/);
    if (!fontRef) return false; // /Font is inline (or absent) — not this path
    var key = fontRef[1] + " " + fontRef[2];
    var fontObj = writer.objects.get(key) || writer.objects.get(fontRef[1] + " 0");
    if (!fontObj) return false;
    var dictText = fontObj.dictStr;
    if (!dictText && fontObj.raw) { var mm = String(fontObj.raw).match(/<<[\s\S]*>>/); dictText = mm ? mm[0] : null; }
    if (typeof dictText !== "string") return false;
    var range = findPdfDictRange(dictText.trim(), 0);
    if (!range) return false;
    var body = range.text.slice(2, -2);
    // Drop any existing entries the new set overrides, then append.
    entries.split(/\n+/).forEach(function (entry) {
      var m = String(entry || "").match(/^\/([^\s]+)\s+/);
      if (m) body = stripPdfDictEntry(body, m[1]);
    });
    var newFontDict = "<<" + body + "\n" + entries + "\n>>";
    var writeKey = fontObj.num + " " + (fontObj.gen || 0);
    writer.objects.set(writeKey, { num: fontObj.num, gen: fontObj.gen || 0, dict: null, dictStr: newFontDict, stream: null, raw: null });
    writer.modifiedObjects.add(writeKey);
    return true;
  }

  function appendSpliceResourceObject(writer, sourceDict, fontEntries) {
    var entries = String(fontEntries || "").trim();
    if (!entries) return "";
    var match = String(sourceDict || "").match(/\/Resources\s+(\d+)\s+(\d+)\s+R\b/);
    if (!match) return "";
    var obj = writer.objects.get(match[1] + " " + match[2]) || writer.objects.get(match[1] + " 0");
    var dictText = obj && obj.dictStr;
    var newDict = addFontEntriesToResourceDict(dictText, entries);
    if (!newDict) return "";
    var objNum = writer.nextObjNum++;
    var key = objNum + " 0";
    writer.objects.set(key, { num: objNum, gen: 0, dict: null, dictStr: newDict, stream: null, raw: null });
    writer.modifiedObjects.add(key);
    return objNum + " 0 R";
  }

  // Insert "/name ref" into an /ExtGState sub-dict of a resource dict string,
  // creating /ExtGState if absent. Returns the new "<< ... >>" or "" on failure
  // (indirect /ExtGState is left alone — the caller falls back).
  function insertExtGStateIntoResourceDict(resText, name, ref) {
    var src = String(resText || "").trim();
    if (src.slice(0, 2) !== "<<") return "";
    var range = findPdfDictRange(src, 0);
    if (!range) return "";
    var body = range.text.slice(2, -2);
    var entry = name + " " + ref;
    var gsIdx = body.indexOf("/ExtGState");
    if (gsIdx >= 0) {
      var q = gsIdx + "/ExtGState".length;
      while (/\s/.test(body[q] || "")) q++;
      if (body.slice(q, q + 2) !== "<<") return ""; // indirect ExtGState — bail
      var gr = findPdfDictRange(body, q);
      if (!gr) return "";
      var gb = gr.text.slice(2, -2);
      body = body.slice(0, gr.start) + "<<" + gb + " " + entry + " >>" + body.slice(gr.end);
    } else {
      body += "\n/ExtGState << " + entry + " >>";
    }
    return "<<" + body + "\n>>";
  }

  // Add a named ExtGState reference to a page dict's /Resources (inline or
  // indirect). Returns the rewritten PAGE dict string, or null if it couldn't be
  // done. Used to register the Multiply blend state a page-background fill needs.
  function addExtGStateToPageDict(writer, pageDictStr, name, ref) {
    var src = String(pageDictStr || "");
    var mInd = src.match(/\/Resources\s+(\d+)\s+(\d+)\s+R\b/);
    if (mInd) {
      var obj = writer.objects.get(mInd[1] + " " + mInd[2]) || writer.objects.get(mInd[1] + " 0");
      if (!obj || typeof obj.dictStr !== "string") return null;
      var newRes = insertExtGStateIntoResourceDict(obj.dictStr, name, ref);
      if (!newRes) return null;
      var num = writer.nextObjNum++;
      writer.objects.set(num + " 0", { num: num, gen: 0, dict: null, dictStr: newRes, stream: null, raw: null });
      writer.modifiedObjects.add(num + " 0");
      return src.replace(/\/Resources\s+\d+\s+\d+\s+R\b/, "/Resources " + num + " 0 R");
    }
    var ri = src.indexOf("/Resources");
    if (ri >= 0) {
      var p = ri + "/Resources".length;
      while (/\s/.test(src[p] || "")) p++;
      if (src.slice(p, p + 2) === "<<") {
        var range = findPdfDictRange(src, p);
        if (range) {
          var newRes2 = insertExtGStateIntoResourceDict(range.text, name, ref);
          if (newRes2) return src.slice(0, range.start) + newRes2 + src.slice(range.end);
        }
      }
    }
    return null;
  }

  // The appended hybrid fragment inherits whatever CTM the spliced content left
  // active. Many PDFs open with a top-level `1 0 0 -1 0 H cm` page flip that is
  // never popped, so a naive append draws the fragment upside-down at the top.
  // Walk the content tracking q/Q nesting, accumulate the cm operators that are
  // still in effect at the end (depth 0), and return the inverse as a cm string
  // so the fragment can reset to page (identity) space first.
  // Scan a content stream and report what it leaves DANGLING at its end, so a
  // fragment appended after it can reset to clean page space:
  //   pops — count of unbalanced `q` levels (emit that many `Q` to pop them;
  //          this is the only way to drop their clips — a clip can't be inverted)
  //   cm   — inverse of the CTM active AFTER those pops (the base level), as a
  //          "a b c d e f" string; "" when identity, null when singular.
  function contentEndStateReset(content) {
    var src = String(content || "");
    var ctm = [1, 0, 0, 1, 0, 0];
    var stack = [];
    var nums = [];
    var i = 0, n = src.length;
    var mul = function (N, M) {
      return [
        N[0] * M[0] + N[1] * M[2],
        N[0] * M[1] + N[1] * M[3],
        N[2] * M[0] + N[3] * M[2],
        N[2] * M[1] + N[3] * M[3],
        N[4] * M[0] + N[5] * M[2] + M[4],
        N[4] * M[1] + N[5] * M[3] + M[5]
      ];
    };
    while (i < n) {
      var ch = src[i];
      if (ch === "(") { // skip literal string
        var d = 1; i++;
        while (i < n && d > 0) {
          if (src[i] === "\\") i += 2;
          else { if (src[i] === "(") d++; else if (src[i] === ")") d--; i++; }
        }
        nums = []; continue;
      }
      if (ch === "<") { // skip hex string (not dict — dicts are << )
        if (src[i + 1] === "<") { i += 2; nums = []; continue; }
        while (i < n && src[i] !== ">") i++;
        i++; nums = []; continue;
      }
      if (ch === "%") { while (i < n && src[i] !== "\n" && src[i] !== "\r") i++; continue; }
      if (/\s/.test(ch)) { i++; continue; }
      // read a token
      var j = i;
      while (j < n && !/[\s()<>\[\]{}\/%]/.test(src[j])) j++;
      var tok = src.slice(i, j);
      if (j === i) { i++; nums = []; continue; }
      i = j;
      if (/^[-+]?[0-9.]+$/.test(tok)) { nums.push(parseFloat(tok)); continue; }
      if (tok === "q") { stack.push(ctm.slice()); }
      else if (tok === "Q") { if (stack.length) ctm = stack.pop(); }
      else if (tok === "cm" && nums.length >= 6) {
        var N = nums.slice(nums.length - 6);
        ctm = mul(N, ctm);
      } else if (tok === "BI") {
        // Inline image: the binary payload between ID and EI is raw sample data
        // that would garble the token scan (stray q/Q/cm bytes). Skip to the EI
        // delimited by whitespace on both sides.
        var ei = i;
        while (ei < n) {
          ei = src.indexOf("EI", ei);
          if (ei < 0) { ei = n; break; }
          var before = src[ei - 1] || " ";
          var after = src[ei + 2] || " ";
          if (/\s/.test(before) && /[\s%\/\[<(]/.test(after)) break;
          ei += 2;
        }
        i = Math.min(n, ei + 2);
      }
      nums = [];
    }
    // Popping every unbalanced q restores the state saved at the FIRST unmatched
    // q — i.e. the bottom of the remaining stack. Anything applied at base level
    // before that q (or when the stream is balanced, the final CTM) is what the
    // inverse cm must undo. Cap the pops so a mis-parse can't emit a Q flood.
    var pops = Math.min(stack.length, 64);
    var base = stack.length ? stack[0] : ctm;
    var a = base[0], b = base[1], c = base[2], d2 = base[3], e = base[4], f = base[5];
    var det = a * d2 - b * c;
    var cm;
    if (!det || !isFinite(det)) {
      cm = null; // degenerate CTM — still wrap/reset, just can't undo the matrix
    } else if (Math.abs(a - 1) < 1e-9 && Math.abs(b) < 1e-9 && Math.abs(c) < 1e-9 &&
        Math.abs(d2 - 1) < 1e-9 && Math.abs(e) < 1e-9 && Math.abs(f) < 1e-9) {
      cm = ""; // already identity — no reset needed
    } else {
      var inv = [
        d2 / det,
        -b / det,
        -c / det,
        a / det,
        (c * f - d2 * e) / det,
        (b * e - a * f) / det
      ];
      cm = inv.map(function (v) {
        var r = Math.round(v * 1000000) / 1000000;
        return String(r === 0 ? 0 : r);
      }).join(" ");
    }
    return { pops: pops, cm: cm };
  }

  // Merge named /Font entries directly into a page dict's INLINE /Resources
  // (returns the patched page-dict string). Used by the hybrid save when the
  // page resources are inline, since appendSpliceResourceObject only handles
  // indirect resources and upsert can only inject one font entry.
  function mergeInlineFontResources(pageDict, fontEntries) {
    var src = String(pageDict || "");
    var entries = String(fontEntries || "").trim();
    if (!entries) return src;
    var idx = src.indexOf("/Resources");
    if (idx < 0) {
      var close = src.lastIndexOf(">>");
      if (close < 0) return null;
      return src.slice(0, close) + "\n/Resources << /Font << " + entries + " >> >>\n" + src.slice(close);
    }
    var p = idx + "/Resources".length;
    while (/\s/.test(src[p] || "")) p++;
    if (src.slice(p, p + 2) !== "<<") return null; // indirect — handled elsewhere
    var range = findPdfDictRange(src, p);
    if (!range) return null;
    var newRes = addFontEntriesToResourceDict(range.text, entries);
    if (!newRes) return null;
    return src.slice(0, range.start) + newRes + src.slice(range.end);
  }

  async function generatePatchedPdf(patches) {
    if (typeof window.NativePDFWriter !== "function" ||
        typeof window.PDFGenerator !== "function" ||
        typeof window.PDFDocumentBuilder !== "function") {
      throw new Error("Single-page PDF patching modules are not loaded.");
    }
    var upsert = window.PdfSaver && window.PdfSaver._internals && window.PdfSaver._internals.upsertContentsRef;
    if (typeof upsert !== "function") {
      throw new Error("PDF page dictionary patcher is not available.");
    }
    var source = state.sourceBytes || sourceBytes();
    var writer = new window.NativePDFWriter(source);
    await writer.init();

    for (var p = 0; p < patches.length; p++) {
      var patch = patches[p];
      var pageObjNum = parseInt(String(patch.pageKey || "").split(/\s+/)[0], 10);
      var pageGen = parseInt(String(patch.pageKey || "").split(/\s+/)[1], 10);
      if (!Number.isFinite(pageObjNum) || pageObjNum <= 0) {
        throw new Error("Cannot identify the edited page object for save.");
      }
      if (!Number.isFinite(pageGen) || pageGen < 0) pageGen = 0;

      var pageObj = writer.objects.get(pageObjNum + " " + pageGen) || writer.objects.get(pageObjNum + " 0");
      if (!pageObj) {
        throw new Error("Edited page object #" + pageObjNum + " was not found in the source PDF.");
      }

      // Text redacted inside a Form XObject is spliced in that XObject's own
      // stream. Update each such object in place: replacing its decoded content
      // and marking it modified makes build() re-encode (recompress) it, keeping
      // /Type /Subtype /BBox /Matrix /Resources from its parsed dict. The old
      // compressed bytes are dropped, so the redacted glyphs don't survive.
      if (Array.isArray(patch.streamPatches)) {
        for (var sp = 0; sp < patch.streamPatches.length; sp++) {
          var sPatch = patch.streamPatches[sp];
          var xm = /^xobject:(\d+)\s+(\d+)$/.exec(String(sPatch.stream || ""));
          if (!xm) continue;
          var xObj = writer.objects.get(xm[1] + " " + xm[2]) || writer.objects.get(xm[1] + " 0");
          if (!xObj || !xObj.stream) continue;
          xObj.stream = sPatch.content; // string → build() encodes + recompresses per /Filter
          var xKey = xObj.num + " " + (xObj.gen || 0);
          writer.objects.set(xKey, xObj);
          writer.modifiedObjects.add(xKey);
        }
      }

      var splicedContent = patch.splicedContent != null
        ? patch.splicedContent
        : (patch.forceRebuild ? null : buildSplicedPageContent(patch.sourceModel));
      var sourceDict = pageObj.dictStr || patch.pageDict || "<< >>";
      var newPageDict;
      if (splicedContent != null) {
        var spliceFontEntries = await buildSpliceFontResourceEntries(writer, patch.fontRequests);
        // Hybrid: re-emit the runs that could not be spliced (new glyphs /
        // reflowed / added text) as a small fragment appended after the spliced
        // bytes, embedding fresh fonts — every untouched run keeps its original
        // bytes and font.
        var hybridContent = splicedContent;
        var hybridFontEntries = spliceFontEntries || "";
        if (patch.reconstructElements && patch.reconstructElements.length) {
          var fragment = await buildReconstructFragment(writer, sourceDict, patch);
          if (!fragment) {
            throw new Error("Could not re-emit edited text runs for save (hybrid fragment failed).");
          }
          // Start the fragment from a truly clean slate. The original content can
          // end with: unpopped q levels (whose CLIPS would swallow the fragment —
          // a clip cannot be inverted, only popped), a residual base-level CTM
          // (page-flip/scale would move the runs), and live text state (an
          // inherited Tr 3 renders the fragment invisible, Tz stretches it,
          // Tc/Tw re-track it). Pop the q levels, invert the base CTM, and zero
          // the text state explicitly; then isolate the fragment in its own q/Q.
          var reset = contentEndStateReset(splicedContent);
          var prologue = "";
          for (var qi = 0; qi < reset.pops; qi++) prologue += "Q\n";
          prologue += "q\n";
          if (reset.cm) prologue += reset.cm + " cm\n";
          prologue += "0 Tc 0 Tw 100 Tz 0 Tr 0 Ts [] 0 d\n";
          var fragmentBlock = prologue + fragment.content + "\nQ\n";
          hybridContent = splicedContent + "\n" + fragmentBlock;
          if (fragment.fontEntries) {
            hybridFontEntries = hybridFontEntries ? (hybridFontEntries + "\n" + fragment.fontEntries) : fragment.fontEntries;
          }
        }
        // A page background is the FIRST paint operation. It must never be an
        // overlay: text, images and vector art are painted afterward, above it.
        var pageBg = patch.sourceModel && patch.sourceModel.page && patch.sourceModel.page.__bgColor;
        var pageBgRgb = pageBg ? hexToPdfRgb(pageBg) : null;
        if (pageBgRgb) {
          var bgW = Number(patch.sourceModel.page.width) || 612;
          var bgH = Number(patch.sourceModel.page.height) || 792;
          var bgCrop = patch.sourceModel.page.__cropOffset || null;
          var bgX = bgCrop ? (Number(bgCrop.x) || 0) : 0;
          var bgY = bgCrop ? (Number(bgCrop.y) || 0) : 0;
          hybridContent = "q " + pageBgRgb + " rg " + bgX.toFixed(2) + " " + bgY.toFixed(2) + " "
            + bgW.toFixed(2) + " " + bgH.toFixed(2) + " re f Q\n" + hybridContent;
        }
        var patchedDict = sourceDict;
        // FIRST choice: if the page's /Font is an indirect object, add the new
        // fonts into it (preserves the original /F1../Fn tags the untouched
        // spliced content still references). Only when that doesn't apply do we
        // fall back to the indirect-/Resources append or inline-/Font rebuild.
        if (hybridFontEntries && addFontEntriesToIndirectFont(writer, sourceDict, hybridFontEntries)) {
          hybridFontEntries = "";
        }
        var spliceResourceRef = appendSpliceResourceObject(writer, sourceDict, hybridFontEntries);
        if (hybridFontEntries && !spliceResourceRef) {
          // appendSpliceResourceObject only handles INDIRECT /Resources. For the
          // hybrid path the entries may name several fonts at once (the original
          // font plus a Helvetica substitute) — upsert's single-entry /KP1 path
          // mangles that, so merge them straight into the inline /Resources here.
          if (patch.reconstructElements && patch.reconstructElements.length) {
            var merged = mergeInlineFontResources(sourceDict, hybridFontEntries);
            if (!merged) throw new Error("Could not merge hybrid font resources into the page.");
            patchedDict = merged;
            hybridFontEntries = "";
          } else if (/\/Resources\s+\d+\s+\d+\s+R\b/.test(sourceDict)) {
            throw new Error("Could not append spliced font resources to indirect page resources.");
          }
        }
        console.info("[TokenSplice] SAVE: patched page content stream.", {
          pageKey: patch.pageKey,
          edits: Number.isFinite(Number(patch.spliceEdits)) ? Number(patch.spliceEdits) : undefined,
          bytes: hybridContent.length,
          reconstructedRuns: patch.reconstructElements ? patch.reconstructElements.length : 0,
          fonts: hybridFontEntries ? String(hybridFontEntries).split(/\n/).length : 0
        });
        var spliceObj = writer.addObject({ "/Length": 0 }, hybridContent);
        newPageDict = upsert(patchedDict, spliceObj.objNum + " 0 R", spliceResourceRef ? "" : hybridFontEntries, spliceResourceRef || null);
      } else {
        if (patch.spliceFallbackReason) {
          console.warn("[TokenSplice] SAVE: falling back to full reconstruction.", {
            pageKey: patch.pageKey,
            reason: patch.spliceFallbackReason,
            element: patch.spliceFallbackElement,
            stream: patch.spliceFallbackStream
          });
        }
        var tempDoc = new window.PDFDocumentBuilder();
        var generator = new window.PDFGenerator();
        var created = await generator.createPageContent(tempDoc, patch.pageModel);
        var contentRef = created && created.contentRef;
        if (!contentRef || !tempDoc.objects.has(contentRef.objNum)) {
          throw new Error("Edited page content stream was not generated.");
        }
        var refMap = new Map();
        tempDoc.objects.forEach(function (_, tempObjNum) {
          refMap.set(Number(tempObjNum), writer.nextObjNum++);
        });
        tempDoc.objects.forEach(function (obj, tempObjNum) {
          var mappedObjNum = refMap.get(Number(tempObjNum));
          var key = mappedObjNum + " 0";
          writer.objects.set(key, {
            num: mappedObjNum,
            gen: 0,
            dict: cloneWithRemappedRefs(obj.dict || {}, refMap),
            stream: obj.stream || null,
            raw: null,
            dictStr: null
          });
          writer.modifiedObjects.add(key);
        });

        var resourceRefObj = writer.addObject(cloneWithRemappedRefs(created.resources || {}, refMap), null);
        newPageDict = upsert(
          sourceDict,
          refMap.get(contentRef.objNum) + " 0 R",
          "",
          resourceRefObj.objNum + " 0 R"
        );
      }
      var sourcePageKey = pageObj.num + " " + (pageObj.gen || 0);
      writer.objects.set(sourcePageKey, {
        num: pageObj.num,
        gen: pageObj.gen || 0,
        dict: null,
        dictStr: newPageDict,
        stream: null,
        raw: null
      });
      writer.modifiedObjects.add(sourcePageKey);
    }
    return await writer.build();
  }

  function normalizeDeleteContentKind(kind) {
    var value = String(kind || "").toLowerCase().trim();
    if (value === "text" || value === "texts") return "text";
    if (value === "image" || value === "images" || value === "img") return "images";
    if (value === "vector" || value === "vectors" || value === "graphic" || value === "graphics") return "vectors";
    throw new Error("Unknown PDF cleanup target: " + kind);
  }

  function pageContentHasTextPaint(content) {
    return /\b(?:BT|Tj|TJ|'|")\b/.test(String(content || ""));
  }

  function pageContentMayHaveImages(content) {
    return /(^|\s)(?:BI|Do)(?=\s|$)/.test(String(content || ""));
  }

  function pageContentMayHaveVectors(content) {
    return /(^|\s)(?:f|F|f\*|S|s|B|B\*|b|b\*|sh|Do)(?=\s|$)/.test(String(content || ""));
  }

  async function prepareBulkDeleteSourceBytes() {
    if (state.model) {
      commitOpenEdits();
      snapshotCurrentSession();
    }
    var bytes = state.sourceBytes instanceof Uint8Array && state.sourceBytes.length
      ? state.sourceBytes
      : sourceBytes();
    var dirtyKeys = Object.keys(sessions).filter(function (key) {
      return sessions[key] && sessions[key].dirty;
    });
    if (dirtyKeys.length && state.model) {
      var updated = await generatePdf();
      if (updated instanceof Uint8Array && updated.length) {
        bytes = updated;
        state.sourceBytes = updated;
        window.__pdfFileBytes = updated;
      }
    }
    reset();
    return await maybeDecryptForJsonEdit(bytes);
  }

  async function createBulkDeleteSession(converter, writer, bytes, pageIndex, kind) {
    var pageObj = converter.getPageObject(pageIndex);
    if (!pageObj) return null;
    await converter.convertPage(pageIndex);
    var pages = converter.getPDFMaker().pages || [];
    var extracted = pages[pages.length - 1];
    if (!extracted) return null;

    var mediaBoxAbs = typeof converter._getMediaBox === "function"
      ? converter._getMediaBox(pageObj)
      : (extracted.mediaBox || [0, 0, extracted.width, extracted.height]);
    var cropBoxAbs = typeof converter._getCropBox === "function"
      ? converter._getCropBox(pageObj)
      : mediaBoxAbs;
    var cropOffsetX = Number(cropBoxAbs && cropBoxAbs[0]) || 0;
    var cropOffsetY = Number(cropBoxAbs && cropBoxAbs[1]) || 0;
    var cropW = (Number(cropBoxAbs && cropBoxAbs[2]) || 0) - cropOffsetX;
    var cropH = (Number(cropBoxAbs && cropBoxAbs[3]) || 0) - cropOffsetY;
    var hasCrop = (cropW > 0 && cropH > 0) && (
      Math.abs(cropBoxAbs[0] - mediaBoxAbs[0]) > 0.01 ||
      Math.abs(cropBoxAbs[1] - mediaBoxAbs[1]) > 0.01 ||
      Math.abs(cropBoxAbs[2] - mediaBoxAbs[2]) > 0.01 ||
      Math.abs(cropBoxAbs[3] - mediaBoxAbs[3]) > 0.01
    );
    if (cropW > 0 && cropH > 0) {
      extracted.width = cropW;
      extracted.height = cropH;
      extracted.mediaBox = [0, 0, cropW, cropH];
    }

    var contentBytes = await converter.getPageContentStream(pageIndex);
    var content = contentBytes ? new TextDecoder("latin1").decode(contentBytes) : "";
    var resources = await converter.getPageResources(pageObj);
    var fontCache = await converter.buildFontCache(resources || {}, pageObj);
    var pageKey = pageObj.num + " " + (pageObj.gen || 0);
    var sourcePageData = {
      content: content,
      contentBytes: contentBytes || new Uint8Array(),
      fontCache: fontCache || new Map(),
      width: extracted.width,
      height: extracted.height,
      pageBox: cropBoxAbs || extracted.mediaBox || [0, 0, extracted.width, extracted.height],
      xrefEntries: writer.xrefTable,
      objects: writer.objects,
      fileBytes: bytes,
      pageDict: pageObj.dictStr || pageObj.raw || "",
      pageKey: pageKey,
      currentPageKey: pageKey,
      pageIndex: pageIndex
    };

    var elements = extracted.elements || [];
    if (hasCrop) {
      elements.forEach(function (el) {
        if (!el) return;
        if (Number.isFinite(Number(el.x))) el.x = Number(el.x) - cropOffsetX;
        if (Number.isFinite(Number(el.y))) el.y = Number(el.y) - cropOffsetY;
      });
    }

    var count = 0;
    if (kind === "text") {
      elements.forEach(function (el) {
        if (el && el.type === "text" && !el.__jsonOmitted) {
          el.__jsonOmitted = true;
          count++;
        }
      });
      if (!count && !pageContentHasTextPaint(content)) return null;
      if (!count) count = 1;
    } else if (kind === "images") {
      elements.forEach(function (el) {
        if (el && el.type === "image" && !el.__jsonOmitted) {
          el.__jsonOmitted = true;
          count++;
        }
      });
      if (!count && !pageContentMayHaveImages(content)) return null;
      if (!count) count = 1;
    } else if (kind === "vectors") {
      if (!pageContentMayHaveVectors(content)) return null;
      count = 1;
    }

    var visibleTextElements = elements.filter(function (el) {
      return el && el.type === "text" && !el.__jsonOmitted;
    });
    var assets = await buildCanonicalFontAssets(visibleTextElements, converter);
    var pageDiv = pageDivAt(pageIndex);
    assets = await supplementFontsFromViewer(visibleTextElements, pageDiv, assets);
    var pageRotation = 0;
    var rotateMatch = String(sourcePageData.pageDict || "").match(/\/Rotate\s+(-?\d+)/);
    if (rotateMatch) pageRotation = (((parseInt(rotateMatch[1], 10) || 0) % 360) + 360) % 360;
    // OCR normalized the page into an upright space: the /Rotate in the dict
    // no longer applies to the rebuilt content.
    if (sourcePageData.__kpRotationNormalized) pageRotation = 0;
    var model = {
      schema: "keypdf.page-model",
      version: 1,
      coordinateSystem: "PDF points; origin at bottom-left",
      page: {
        width: extracted.width,
        height: extracted.height,
        rotation: pageRotation,
        mediaBox: extracted.mediaBox || [0, 0, extracted.width, extracted.height],
        elements: elements,
        __tableCellRects: shiftTableCellRects(extracted.__tableCellRects, hasCrop ? cropOffsetX : 0, hasCrop ? cropOffsetY : 0),
        __tableSegments: shiftTableSegments(extracted.__tableSegments, hasCrop ? cropOffsetX : 0, hasCrop ? cropOffsetY : 0),
        __columnGutters: shiftColumnGutters(extracted.__columnGutters, hasCrop ? cropOffsetX : 0),
        __ocrWhiteRects: null,
        __cropOffset: hasCrop ? { x: cropOffsetX, y: cropOffsetY } : null,
        __bulkDeleteContentKind: kind,
        __skipVectorBackground: kind === "vectors"
      },
      assets: {
        fonts: assets
      }
    };
    await loadModelFonts(model);
    return {
      count: count,
      session: {
        model: model,
        pageDiv: pageDiv,
        sourcePageData: sourcePageData,
        originalHtml: pageDiv ? pageDiv.innerHTML : "",
        dirty: true,
        pageKey: pageKey,
        forceRebuild: true
      }
    };
  }

  async function deleteAllContentKind(kind, options) {
    var target = normalizeDeleteContentKind(kind);
    if (typeof window.NativePDFWriter !== "function" ||
        typeof window.PDFToMakerConverter !== "function" ||
        typeof window.PDFGenerator !== "function") {
      throw new Error("PDF cleanup modules have not loaded.");
    }
    var bytes = await prepareBulkDeleteSourceBytes();
    var writer = new window.NativePDFWriter(bytes);
    await writer.init();
    var converter = new window.PDFToMakerConverter(writer);
    var pageCount = typeof converter.getPageCount === "function" ? converter.getPageCount() : 0;
    if (!pageCount) throw new Error("No pages were found in the PDF.");

    var total = 0;
    var touched = 0;
    var firstIndex = null;
    var currentIndex = currentPageIndex();
    for (var i = 0; i < pageCount; i++) {
      var built = await createBulkDeleteSession(converter, writer, bytes, i, target);
      if (built && built.session) {
        sessions[i] = built.session;
        total += built.count || 0;
        touched++;
        if (firstIndex === null) firstIndex = i;
      }
      if (options && typeof options.onProgress === "function") options.onProgress(i + 1, pageCount);
    }

    state.sourceBytes = bytes;
    state.writer = writer;
    if (!touched) {
      window.__PDF_EDIT_MODE_ENABLED = false;
      window.__PDF_JSON_EDIT_MODE_ACTIVE = false;
      return { kind: target, count: 0, pages: 0 };
    }

    var activeIndex = sessions[currentIndex] ? currentIndex : firstIndex;
    var activeSession = sessions[activeIndex];
    state.model = activeSession.model;
    state.sourcePageData = activeSession.sourcePageData;
    state.originalHtml = activeSession.originalHtml || "";
    state.pageIndex = activeIndex;
    state.pageDiv = activeSession.pageDiv && activeSession.pageDiv.isConnected
      ? activeSession.pageDiv
      : pageDivAt(activeIndex);
    activeSession.pageDiv = state.pageDiv;
    state.dirty = true;
    state.active = false;
    state.activeBox = null;
    state.selectedSpans = [];
    state.selectedRanges = [];
    window.__pdfJsonPageModel = state.model;
    window.__PDF_EDIT_MODE_ENABLED = false;
    window.__PDF_JSON_EDIT_MODE_ACTIVE = false;
    window.__pdfHasUnsavedStructuralChanges = true;
    resetHistory();
    if (typeof window.__pdfSyncEditModeButtons === "function") window.__pdfSyncEditModeButtons();
    return { kind: target, count: total, pages: touched };
  }

  async function generatePdf() {
    if (!state.model) throw new Error("No JSON page edit is active.");
    commitOpenEdits();
    // Push anchored highlights back to the annotation system at their current
    // positions so a save-from-edit-mode embeds them where the text now sits.
    reconcileHighlightsToAnnotations();
    snapshotCurrentSession();
    var dirtyKeys = Object.keys(sessions).filter(function (key) {
      return sessions[key] && sessions[key].dirty;
    });
    if (!dirtyKeys.length) {
      return state.sourceBytes instanceof Uint8Array ? state.sourceBytes : sourceBytes();
    }
    // editedPage/measure helpers read state.* — point them at each dirty
    // session in turn, then restore the live one.
    var live = {
      model: state.model,
      pageDiv: state.pageDiv,
      sourcePageData: state.sourcePageData
    };
    var patches = [];
    try {
      for (var i = 0; i < dirtyKeys.length; i++) {
        var session = sessions[dirtyKeys[i]];
        state.model = session.model;
        state.pageDiv = session.pageDiv;
        state.sourcePageData = session.sourcePageData;
        // Every user-chosen font must have real bytes bound before export, or
        // runs whose asset never loaded (catalog race, or a system font picked
        // before its bytes were captured) all collapse onto ONE base-14 fallback
        // — the "all lines became one blocky font on save" bug.
        await ensureAllRunFontAssetsReady();
        // BEFORE any export cloning: non-WinAnsi runs must already point at
        // their embedded Unicode substitute (the splice fragment builder
        // clones elements early — patching later never reached the output).
        await ensureUnicodeExportFonts(session.model);
        var forceFullPageRebuild = typeof window !== "undefined" && window.__KEYPDF_FORCE_FULL_PAGE_REBUILD === true;
        // A source PDF may explicitly paint an opaque white page rectangle.
        // Prepending a genuine background below that stream preserves the colour
        // structurally but leaves it invisible. Rebuild background-coloured pages
        // so editedPage() can knock out paper-white pixels and put the colour at
        // the bottom without tinting content above it.
        var hasPageBackground = !!(session.model && session.model.page && hexToRgbArray(session.model.page.__bgColor));
        var spliceResult = (forceFullPageRebuild || session.forceRebuild || hasPageBackground)
          ? { ok: false, reason: forceFullPageRebuild ? "full page rebuild forced"
              : (hasPageBackground ? "page background requires paper-white reconstruction" : "session marked forceRebuild") }
          : buildSplicedPageContentResult(session.model);
        if (spliceResult && spliceResult.ok) {
          patches.push({
            splicedContent: spliceResult.content,
            spliceEdits: spliceResult.edits,
            fontRequests: spliceResult.fontRequests,
            reconstructElements: spliceResult.reconstructElements || null,
            streamPatches: spliceResult.streamPatches || null,
            sourceModel: session.model,
            pageKey: session.pageKey,
            forceRebuild: false
          });
          continue;
        }

        var backgroundCanvas = session.pageDiv && session.pageDiv.querySelector
          ? session.pageDiv.querySelector(".json-edit-background")
          : null;
        if (!backgroundCanvas) {
          backgroundCanvas = await renderTextFreePageBackground(session.sourcePageData, session.model);
        }
        await ensureUnicodeExportFonts(session.model);
        __exportFontSubsets = await buildExportFontSubsets(session.model);
        patches.push({
          pageModel: editedPage(backgroundCanvas),
          sourceModel: session.model,
          pageKey: session.pageKey,
          forceRebuild: true,
          spliceFallbackReason: spliceResult && spliceResult.reason,
          spliceFallbackElement: spliceResult && spliceResult.element,
          spliceFallbackStream: spliceResult && spliceResult.stream
        });
      }
    } finally {
      __exportFontSubsets = null;
      state.model = live.model;
      state.pageDiv = live.pageDiv;
      state.sourcePageData = live.sourcePageData;
    }
    return generatePatchedPdf(patches);
  }

  function exit() {
    commitOpenEdits();
    // Re-emit anchored highlights from the runs' final positions before the
    // edit DOM is frozen, so leaving edit mode shows them correctly aligned.
    reconcileHighlightsToAnnotations();
    snapshotCurrentSession();
    state.active = false;
    state.highlightTextboxes = false;
    state.highlightTableCells = false;
    window.__PDF_JSON_EDIT_MODE_ACTIVE = false;
    window.__PDF_TEXTBOX_HIGHLIGHTS_ENABLED = false;
    window.__PDF_TABLE_CELL_HIGHLIGHTS_ENABLED = false;
    // The edit DOM is intentionally kept for display after exit (re-rendering the
    // patched page here double-paints), but its textboxes sit at z=2 with
    // pointer-events:auto and would keep swallowing clicks meant for other modes
    // (annotation, text selection). Make the whole overlay click-through while
    // edit mode is off. A parent pointer-events:none does NOT override a child's
    // CSS pointer-events:auto, so neutralise the textboxes explicitly too; a fresh
    // enter() rebuilds the boxes with their default (interactive) state.
    Array.prototype.slice.call(document.querySelectorAll(".json-edit-page, .json-edit-textbox"))
      .forEach(function (el) { el.style.pointerEvents = "none"; });
    if (typeof window.__pdfSyncEditModeButtons === "function") window.__pdfSyncEditModeButtons();
  }

  function acceptSavedPdf(bytes) {
    state.sourceBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    state.dirty = false;
    Object.keys(sessions).forEach(function (key) {
      if (sessions[key]) sessions[key].dirty = false;
    });
  }

  // Full teardown for a document swap (load/append/reload): every session and
  // model belongs to the previous bytes and must not leak into the new one.
  function reset() {
    state.active = false;
    state.dirty = false;
    state.model = null;
    state.pageDiv = null;
    state.sourcePageData = null;
    state.sourceBytes = null;
    state.writer = null;
    state.pageIndex = null;
    state.activeBox = null;
    state.selectedSpans = [];
    state.selectedRanges = [];
    state.highlightTextboxes = false;
    state.highlightTableCells = false;
    Object.keys(sessions).forEach(function (key) { delete sessions[key]; });
    window.__PDF_JSON_EDIT_MODE_ACTIVE = false;
    window.__PDF_TEXTBOX_HIGHLIGHTS_ENABLED = false;
    window.__PDF_TABLE_CELL_HIGHLIGHTS_ENABLED = false;
    window.__pdfJsonPageModel = null;
  }

  function applyTextboxHighlightState() {
    var active = state.highlightTextboxes === true;
    Array.prototype.slice.call(document.querySelectorAll(".json-edit-textbox")).forEach(function (box) {
      refreshTextboxVisualHighlights(box);
      box.classList.toggle("json-edit-textbox-highlighted", active);
    });
    window.__PDF_TEXTBOX_HIGHLIGHTS_ENABLED = active;
    if (typeof window.__pdfSyncEditModeButtons === "function") window.__pdfSyncEditModeButtons();
    return active;
  }

  function refreshTextboxVisualHighlights(box) {
    if (!box || typeof box.querySelectorAll !== "function") return;
    var layer = box.querySelector(".json-edit-textbox-highlight-layer");
    if (!layer) return;
    layer.textContent = "";
    // ONE outline per textbox, fit tightly to its actual rendered text. Measured
    // from the live DOM (getBoundingClientRect) so it matches exactly what the
    // user sees regardless of zoom/scroll — no per-line boxes, and no
    // advance-width overshoot into trailing whitespace.
    var spans = Array.prototype.slice.call(box.querySelectorAll("span[data-source-index]"));
    var boxRect = box.getBoundingClientRect();
    // getBoundingClientRect returns VIEWPORT px, but style.left/width below are
    // in the box's LOCAL coordinate space. When the page is zoomed (CSS
    // transform: scale on the canvas/page container) the two differ by the
    // zoom factor — writing viewport px into local styles gets scaled AGAIN by
    // the transform, so the highlight drifted and over/under-sized with zoom.
    // Divide the measurements by the effective scale (screen size / layout
    // size of the box itself).
    var scaleX = box.offsetWidth ? boxRect.width / box.offsetWidth : 1;
    var scaleY = box.offsetHeight ? boxRect.height / box.offsetHeight : 1;
    if (!(scaleX > 0) || !Number.isFinite(scaleX)) scaleX = 1;
    if (!(scaleY > 0) || !Number.isFinite(scaleY)) scaleY = 1;
    var minL = Infinity, minT = Infinity, maxR = -Infinity, maxB = -Infinity;
    spans.forEach(function (span) {
      if (span.offsetParent === null && !span.getClientRects().length) return; // hidden
      var r = span.getBoundingClientRect();
      if (!(r.width > 0) && !(r.height > 0)) return;
      if (r.left < minL) minL = r.left;
      if (r.top < minT) minT = r.top;
      if (r.right > maxR) maxR = r.right;
      if (r.bottom > maxB) maxB = r.bottom;
    });
    var h = document.createElement("div");
    h.className = "json-edit-textbox-visual-highlight";
    if (Number.isFinite(minL) && maxR > minL) {
      h.style.left = ((minL - boxRect.left) / scaleX) + "px";
      h.style.top = ((minT - boxRect.top) / scaleY) + "px";
      h.style.width = ((maxR - minL) / scaleX) + "px";
      h.style.height = Math.max(1, (maxB - minT) / scaleY) + "px";
    } else {
      // No measurable text (e.g. image-only or OCR) — fall back to the box.
      h.style.left = "0"; h.style.top = "0"; h.style.width = "100%"; h.style.height = "100%";
    }
    layer.appendChild(h);
  }

  function toggleTextboxHighlights(force) {
    if (typeof force === "boolean") state.highlightTextboxes = force;
    else state.highlightTextboxes = !state.highlightTextboxes;
    return applyTextboxHighlightState();
  }

  function applyTableCellHighlightState() {
    var active = state.highlightTableCells === true;
    Array.prototype.slice.call(document.querySelectorAll(".json-edit-table-cell")).forEach(function (cell) {
      cell.classList.toggle("json-edit-table-cell-highlighted", active);
    });
    window.__PDF_TABLE_CELL_HIGHLIGHTS_ENABLED = active;
    if (typeof window.__pdfSyncEditModeButtons === "function") window.__pdfSyncEditModeButtons();
    return active;
  }

  function toggleTableCellHighlights(force) {
    if (typeof force === "boolean") state.highlightTableCells = force;
    else state.highlightTableCells = !state.highlightTableCells;
    return applyTableCellHighlightState();
  }

  window.__pdfDetectTableGrids = function () {
    return state.model ? detectTableGrids(state.model) : [];
  };
  window.__pdfGroupAdjacentTextLines = groupAdjacentTextLines;
  window.__pdfCollectTextboxes = function (pageDiv, options) {
    return collectDetectedTextboxes(pageDiv, options || {});
  };
  window.__pdfCollectFormTextboxes = function (pageDiv, options) {
    return collectFormTextboxRects(pageDiv, options || {});
  };

  // Expose the ported pdfplumber table finder for table extraction/recognition.
  // ppFindTables(words, rulingEdges, opts) -> tables (each a list of cell bboxes
  // [x0,top,x1,bottom]); words/edges in top-down space. buildPdfplumberGridsFrom-
  // Segments(model, allLines) returns editor-shaped grids for a bordered region.
  window.__pdfplumberFindTables = ppFindTables;
  window.__pdfplumberGridsFromSegments = buildPdfplumberGridsFromSegments;

  // DEBUG (debug.html): reveal EVERY OCR box's reconstructed text at once so the
  // rebuild can be eyeballed against the underlying scan without clicking each
  // box. Non-destructive — it only flips the invisible per-glyph overlay spans
  // to visible, in a bright debug colour and in their PINNED positions (no scan
  // patch, no reflow, no model change), and it skips lines the user genuinely
  // edited (dataset.ocrRevealed). Returns the number of glyphs toggled.
  function debugRevealAllOcr(show) {
    if (!state.pageDiv) return 0;
    var boxes = state.pageDiv.querySelectorAll(".json-edit-textbox[data-ocr=\"1\"]");
    var count = 0;
    Array.prototype.forEach.call(boxes, function (boxDiv) {
      Array.prototype.forEach.call(boxDiv.querySelectorAll(".json-edit-line"), function (line) {
        if (line.dataset && line.dataset.ocrRevealed === "1") return; // real edit — leave it
        Array.prototype.forEach.call(line.querySelectorAll("span"), function (s) {
          if (!s.dataset || !s.dataset.ocrColor) return;
          if (show) {
            s.dataset.ocrDbg = "1";
            s.style.color = "#e11d48";
            s.style.background = "rgba(225,29,72,0.08)";
            s.style.outline = "0.5px solid rgba(225,29,72,0.35)";
            count++;
          } else if (s.dataset.ocrDbg === "1") {
            delete s.dataset.ocrDbg;
            s.style.color = "transparent";
            s.style.background = "";
            s.style.outline = "";
            count++;
          }
        });
      });
    });
    return count;
  }

  // DEBUG (debug-ocr.mjs): OCR-fidelity COMPARE mode. Renders the rebuild EXACTLY
  // as the product commits it — white-cover the scanned text and draw the traced
  // glyphs in their ink colour — but PINNED (no reflow) so each glyph sits where
  // the scan ink was. Non-text graphics (icons, photos, QR) are left untouched,
  // so they pixel-match the scan (~0% diff) and only TEXT fidelity is measured.
  // A faithful rebuild approaches 0%; a mistraced/missing/misplaced glyph spikes
  // its box. Returns the number of OCR boxes revealed.
  function debugOcrCompareMode(on) {
    if (!state.pageDiv) return 0;
    // Fonts are loaded by the time a compare runs — re-true baselines against
    // the REAL font metrics (the async fonts.ready re-true may not have fired
    // before the harness screenshots).
    if (on) {
      __ocrAscentCache = {};
      Array.prototype.forEach.call(
        state.pageDiv.querySelectorAll("span[data-ocr-baseline]"), ocrTrueSpanBaseline);
    }
    var boxes = state.pageDiv.querySelectorAll(".json-edit-textbox[data-ocr=\"1\"]");
    var count = 0;
    Array.prototype.forEach.call(boxes, function (boxDiv) {
      if (on) {
        try { revealOcrLinesForFlow(boxDiv, null, null, true); count++; } catch (e) {}
      }
    });
    return count;
  }

  window.__pdfJsonPageEditor = {
    enter: enter,
    exit: exit,
    reset: reset,
    hasModel: function () { return !!state.model; },
    isActive: function () { return state.active; },
    generatePdf: generatePdf,
    undo: undoHistory,
    redo: redoHistory,
    canUndo: function () { return hist.index > 0; },
    canRedo: function () { return hist.index < hist.stack.length - 1; },
    acceptSavedPdf: acceptSavedPdf,
    deleteAllContentKind: deleteAllContentKind,
    reorderSelectedImage: reorderSelectedImage,
    addTextBoxInteractive: addTextBoxInteractive,
    addTextBoxAt: addTextBoxAt,
    addImageFromFile: addImageFromFile,
    addSignature: addSignature,
    setPageBackgroundColor: setPageBackgroundColor,
    hasSelectedImage: function () { return !!(state.selectedImage && state.selectedImage.__jsonImageElement); },
    toggleTextboxHighlights: toggleTextboxHighlights,
    debugRevealAllOcr: debugRevealAllOcr,
    debugOcrCompareMode: debugOcrCompareMode,
    __recoverLargeOcrText: recoverLargeOcrText,
    applyTextboxHighlightState: applyTextboxHighlightState,
    toggleTableCellHighlights: toggleTableCellHighlights,
    applyTableCellHighlightState: applyTableCellHighlightState,
    state: state,
    // Exposed for tests: OCR cover background/ink colour detection.
    __detectInkAndBackground: detectInkAndBackground,
    __encodeRedactedTextOperand: encodeRedactedTextOperand,
    __buildSplicedPageContentResult: buildSplicedPageContentResult
  };
})();
