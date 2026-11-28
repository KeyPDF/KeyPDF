// ============================================================================
// PDF Serializer - Saves Annotations and Form Fields to PDF
// Uses CUSTOM PDF infrastructure (no external libraries)
// ============================================================================

/**
 * Save PDF with annotations and form fields using native PDF writer
 * @param {Uint8Array} originalBytes - Original PDF bytes
 * @param {Array} annotations - Array of annotation objects
 * @param {Array} formFields - Array of form field objects
 * @param {object} pageInfo - Page information (pageObjNum, rootNum, etc.)
 * @returns {Promise<Uint8Array>} - Modified PDF bytes
 */
async function savePDFWithAnnotationsAndForms(originalBytes, annotations = [], formFields = [], pageInfo = {}) {
  console.log('[PDFSerializer] Saving PDF with', annotations.length, 'annotations and', formFields.length, 'form fields');

  // Create native PDF writer
  const writer = new NativePDFWriter(originalBytes);
  await writer.init();

  console.log('[PDFSerializer] Native writer initialized');

  // Group annotations and form fields by page
  const annotsByPage = groupByPage(annotations);
  const fieldsByPage = groupByPage(formFields);

  // Track all annotation/field references
  const annotRefsByPage = new Map();
  const allFieldRefs = [];

  // Process each page
  for (const pageIndex of new Set([...annotsByPage.keys(), ...fieldsByPage.keys()])) {
    const pageAnnots = annotsByPage.get(pageIndex) || [];
    const pageFields = fieldsByPage.get(pageIndex) || [];

    if (pageAnnots.length === 0 && pageFields.length === 0) continue;

    const annotRefs = [];

    // Create annotation objects
    for (const annot of pageAnnots) {
      const annotObj = createAnnotationObject(annot);

      // If annotation defines a custom appearance stream, store it as a
      // separate Form XObject and reference it via /AP /N.
      if (annotObj.appearance && annotObj.appearance.dict && annotObj.appearance.stream) {
        const appearanceRef = writer.addObject(annotObj.appearance.dict, annotObj.appearance.stream);
        annotObj.dict.AP = { '/N': { ref: appearanceRef.objNum, gen: 0 } };
      }

      const {objNum} = writer.addObject(annotObj.dict, annotObj.stream);
      annotRefs.push({ref: objNum, gen: 0});
    }

    // Create form field objects
    for (const field of pageFields) {
      const fieldObj = createFormFieldObject(field);
      const {objNum} = writer.addObject(fieldObj.dict, fieldObj.stream);
      annotRefs.push({ref: objNum, gen: 0});
      allFieldRefs.push({ref: objNum, gen: 0});
    }

    annotRefsByPage.set(pageIndex, annotRefs);
  }

  // Update page objects with /Annots arrays
  for (const [pageIndex, annotRefs] of annotRefsByPage.entries()) {
    const pageObjNum = pageInfo.pageObjNums?.[pageIndex] || pageInfo.pageObjNum;
    if (!pageObjNum) {
      console.warn('[PDFSerializer] No page object number for page', pageIndex);
      continue;
    }

    // Get existing page object by object number (preserve actual generation)
    const existingPage = findObjectByNum(writer, pageObjNum);

    if (existingPage) {
      const existingAnnots = parseRefArrayFromDictStr(existingPage.dictStr || '', '/Annots');
      const mergedAnnots = [...existingAnnots, ...annotRefs];
      const annotsRaw = refsToRawArray(mergedAnnots);
      const newPageDictStr = upsertTopLevelKeyRaw(existingPage.dictStr || '<< >>', '/Annots', annotsRaw);

      const pageKey = `${existingPage.num} ${existingPage.gen || 0}`;
      writer.objects.set(pageKey, {
        num: existingPage.num,
        gen: existingPage.gen || 0,
        dict: null,
        dictStr: newPageDictStr,
        stream: existingPage.stream || null,
        raw: null
      });
      writer.modifiedObjects.add(pageKey);
      console.log('[PDFSerializer] Updated page', pageIndex, 'object', pageObjNum, 'with', annotRefs.length, 'annotations');
    }
  }

  // If there are form fields, add /AcroForm to catalog
  if (allFieldRefs.length > 0) {
    const existingCatalog = findObjectByNum(writer, writer.rootNum);

    if (existingCatalog) {
      const acroFormRaw = `<< /Fields ${refsToRawArray(allFieldRefs)} /NeedAppearances true >>`;
      const newCatalogDictStr = upsertTopLevelKeyRaw(existingCatalog.dictStr || '<< >>', '/AcroForm', acroFormRaw);

      const catalogKey = `${existingCatalog.num} ${existingCatalog.gen || 0}`;
      writer.objects.set(catalogKey, {
        num: existingCatalog.num,
        gen: existingCatalog.gen || 0,
        dict: null,
        dictStr: newCatalogDictStr,
        stream: existingCatalog.stream || null,
        raw: null
      });
      writer.modifiedObjects.add(catalogKey);
      console.log('[PDFSerializer] Updated catalog with AcroForm containing', allFieldRefs.length, 'fields');
    }
  }

  // Build the modified PDF
  const modifiedPDF = await writer.build();

  console.log('[PDFSerializer] PDF saved successfully,', modifiedPDF.length, 'bytes');

  return modifiedPDF;
}

/**
 * Find xref offset in PDF
 */
function findXRefOffset(pdfBytes) {
  const decoder = new TextDecoder();
  const str = decoder.decode(pdfBytes);

  // For incrementally-updated PDFs, use the LAST startxref.
  const re = /startxref\s+(\d+)/g;
  let m = null;
  let last = null;
  while ((m = re.exec(str)) !== null) {
    last = m;
  }
  return last ? parseInt(last[1], 10) : null;
}

/**
 * Group items by page index
 */
function groupByPage(items) {
  const byPage = new Map();
  for (const item of items) {
    const pageIdx = item.page || 0;
    if (!byPage.has(pageIdx)) {
      byPage.set(pageIdx, []);
    }
    byPage.get(pageIdx).push(item);
  }
  return byPage;
}

/**
 * Create annotation object for PDF
 */
function createAnnotationObject(annot) {
  const dict = {
    Type: '/Annot',
    Rect: annot.rect
  };

  // Color
  if (annot.color) {
    dict.C = annot.color;
  }

  // Opacity (CA for constant alpha)
  if (annot.opacity !== undefined) {
    dict.CA = annot.opacity;
  }

  // Contents (skip for highlights by default to avoid comment-like behavior in viewers)
  if (annot.contents && annot.type !== 'highlight') {
    dict.Contents = String(annot.contents);
  }

  // Type-specific properties
  if (annot.type === 'highlight') {
    dict.Subtype = '/Highlight';

    if (annot.quadPoints && annot.quadPoints.length > 0) {
      dict.QuadPoints = normalizeQuadPoints(annot.quadPoints);
    }

    // Provide an explicit rectangular appearance so viewers do not fallback
    // to rounded marker-like default highlight rendering.
    const appearance = createHighlightAppearance(annot);
    if (appearance) {
      return { dict, stream: null, appearance };
    }
  } else if (annot.type === 'ink') {
    dict.Subtype = '/Ink';

    if (annot.inkList && annot.inkList.length > 0) {
      dict.InkList = annot.inkList;
    }

    // Border style
    if (annot.width) {
      dict.BS = {
        Type: '/Border',
        W: annot.width,
        S: '/S' // Solid
      };
    }
    const appearance = createAnnotationAppearance(annot, createInkAppearanceStream(annot));
    if (appearance) {
      return { dict, stream: null, appearance };
    }
  } else if (annot.type === 'text') {
    dict.Subtype = '/Text';

    if (annot.iconName) {
      dict.Name = `/${annot.iconName}`;
    }

    if (annot.open !== undefined) {
      dict.Open = !!annot.open;
    }
  } else if (annot.type === 'stamp') {
    dict.Subtype = '/Stamp';

    if (annot.iconName) {
      dict.Name = `/${annot.iconName}`;
    }
    const appearance = createAnnotationAppearance(annot, createStampAppearanceStream(annot));
    if (appearance) {
      return { dict, stream: null, appearance };
    }
  } else if (annot.type === 'freeText') {
    dict.Subtype = '/FreeText';
    dict.DA = `(/Helv ${formatPdfNum(annot.fontSize || 12)} Tf 0 0 0 rg)`;
    dict.Q = 0;
    const appearance = createFreeTextAppearance(annot);
    if (appearance) {
      return { dict, stream: null, appearance };
    }
  } else if (annot.type === 'shape') {
    if (annot.shape === 'ellipse') {
      dict.Subtype = '/Circle';
    } else if (annot.shape === 'line') {
      dict.Subtype = '/Line';
      const points = Array.isArray(annot.points) ? annot.points : [[annot.rect[0], annot.rect[1]], [annot.rect[2], annot.rect[3]]];
      dict.L = [points[0][0], points[0][1], points[1][0], points[1][1]];
    } else {
      dict.Subtype = '/Square';
    }
    if (annot.width) {
      dict.BS = {
        Type: '/Border',
        W: annot.width,
        S: '/S'
      };
    }
    const appearance = createShapeAppearance(annot);
    if (appearance) {
      return { dict, stream: null, appearance };
    }
  }

  return { dict, stream: null };
}

function createAnnotationAppearance(annot, streamText) {
  if (!annot || !Array.isArray(annot.rect) || annot.rect.length < 4 || !streamText) return null;
  const [x0, y0, x1, y1] = annot.rect;
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  return {
    dict: {
      Type: '/XObject',
      Subtype: '/Form',
      BBox: [0, 0, w, h],
      Resources: { '/Font': { '/Helv': { '/Type': '/Font', '/Subtype': '/Type1', '/BaseFont': '/Helvetica' } } }
    },
    stream: new TextEncoder().encode(streamText)
  };
}

function createHighlightAppearance(annot) {
  if (!annot || !Array.isArray(annot.rect) || annot.rect.length < 4) return null;
  const quadPoints = normalizeQuadPoints(annot.quadPoints || []);
  if (!Array.isArray(quadPoints) || quadPoints.length < 8) return null;

  const color = Array.isArray(annot.color) && annot.color.length >= 3
    ? annot.color.map(v => Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1)
    : [1, 1, 0];

  const opacity = Number.isFinite(annot.opacity) ? Math.max(0, Math.min(1, annot.opacity)) : 0.3;
  const [x0, y0, x1, y1] = annot.rect;

  const lines = [];
  lines.push('q');
  lines.push(`${formatPdfNum(color[0])} ${formatPdfNum(color[1])} ${formatPdfNum(color[2])} rg`);
  lines.push(`/GS1 gs`);

  for (let i = 0; i + 7 < quadPoints.length; i += 8) {
    const xs = [quadPoints[i], quadPoints[i + 2], quadPoints[i + 4], quadPoints[i + 6]];
    const ys = [quadPoints[i + 1], quadPoints[i + 3], quadPoints[i + 5], quadPoints[i + 7]];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const w = maxX - minX;
    const h = maxY - minY;
    if (w > 0 && h > 0) {
      lines.push(`${formatPdfNum(minX - x0)} ${formatPdfNum(minY - y0)} ${formatPdfNum(w)} ${formatPdfNum(h)} re f`);
    }
  }
  lines.push('Q');

  const streamText = lines.join('\n');
  const stream = new TextEncoder().encode(streamText);
  const appearanceDict = {
    Type: '/XObject',
    Subtype: '/Form',
    BBox: [0, 0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)],
    Resources: {
      '/ExtGState': {
        '/GS1': {
          '/Type': '/ExtGState',
          '/ca': opacity,
          '/CA': opacity
        }
      }
    }
  };

  return { dict: appearanceDict, stream };
}

function createShapeAppearance(annot) {
  if (!annot || !Array.isArray(annot.rect) || annot.rect.length < 4) return null;
  const [x0, y0, x1, y1] = annot.rect;
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const color = Array.isArray(annot.color) ? annot.color : [0, 0, 0];
  const lineWidth = Math.max(0.5, Number(annot.width) || 2);
  const inset = lineWidth / 2;
  const lines = ['q'];
  lines.push(`${formatPdfNum(lineWidth)} w`);
  lines.push(`${formatPdfNum(color[0])} ${formatPdfNum(color[1])} ${formatPdfNum(color[2])} RG`);
  if (annot.shape === 'ellipse') {
    const cx = w / 2, cy = h / 2, rx = Math.max(1, (w - lineWidth) / 2), ry = Math.max(1, (h - lineWidth) / 2);
    const k = 0.5522847498;
    lines.push(`${formatPdfNum(cx + rx)} ${formatPdfNum(cy)} m`);
    lines.push(`${formatPdfNum(cx + rx)} ${formatPdfNum(cy + ry * k)} ${formatPdfNum(cx + rx * k)} ${formatPdfNum(cy + ry)} ${formatPdfNum(cx)} ${formatPdfNum(cy + ry)} c`);
    lines.push(`${formatPdfNum(cx - rx * k)} ${formatPdfNum(cy + ry)} ${formatPdfNum(cx - rx)} ${formatPdfNum(cy + ry * k)} ${formatPdfNum(cx - rx)} ${formatPdfNum(cy)} c`);
    lines.push(`${formatPdfNum(cx - rx)} ${formatPdfNum(cy - ry * k)} ${formatPdfNum(cx - rx * k)} ${formatPdfNum(cy - ry)} ${formatPdfNum(cx)} ${formatPdfNum(cy - ry)} c`);
    lines.push(`${formatPdfNum(cx + rx * k)} ${formatPdfNum(cy - ry)} ${formatPdfNum(cx + rx)} ${formatPdfNum(cy - ry * k)} ${formatPdfNum(cx + rx)} ${formatPdfNum(cy)} c S`);
  } else if (annot.shape === 'line') {
    const points = Array.isArray(annot.points) ? annot.points : [[x0, y0], [x1, y1]];
    lines.push(`${formatPdfNum(points[0][0] - x0)} ${formatPdfNum(points[0][1] - y0)} m`);
    lines.push(`${formatPdfNum(points[1][0] - x0)} ${formatPdfNum(points[1][1] - y0)} l S`);
  } else {
    lines.push(`${formatPdfNum(inset)} ${formatPdfNum(inset)} ${formatPdfNum(Math.max(1, w - lineWidth))} ${formatPdfNum(Math.max(1, h - lineWidth))} re S`);
  }
  lines.push('Q');
  return {
    dict: { Type: '/XObject', Subtype: '/Form', BBox: [0, 0, w, h], Resources: {} },
    stream: new TextEncoder().encode(lines.join('\n'))
  };
}

function createFreeTextAppearance(annot) {
  if (!annot || !Array.isArray(annot.rect) || annot.rect.length < 4) return null;
  const [x0, y0, x1, y1] = annot.rect;
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const stroke = Array.isArray(annot.color) ? annot.color : [0, 0, 0];
  const fill = Array.isArray(annot.fillColor) ? annot.fillColor : [1, 1, 1];
  const textColor = Array.isArray(annot.textColor) ? annot.textColor : [0, 0, 0];
  const fontSize = Math.max(4, Number(annot.fontSize) || 12);
  const lines = String(annot.contents || '').split(/\r?\n/).slice(0, Math.max(1, Math.floor((h - 8) / (fontSize * 1.2))));
  const content = ['q'];
  content.push(`${formatPdfNum(fill[0])} ${formatPdfNum(fill[1])} ${formatPdfNum(fill[2])} rg`);
  content.push(`0 0 ${formatPdfNum(w)} ${formatPdfNum(h)} re f`);
  content.push(`${formatPdfNum(stroke[0])} ${formatPdfNum(stroke[1])} ${formatPdfNum(stroke[2])} RG`);
  content.push(`1 w 0.5 0.5 ${formatPdfNum(Math.max(1, w - 1))} ${formatPdfNum(Math.max(1, h - 1))} re S`);
  content.push('BT');
  content.push(`/Helv ${formatPdfNum(fontSize)} Tf`);
  content.push(`${formatPdfNum(textColor[0])} ${formatPdfNum(textColor[1])} ${formatPdfNum(textColor[2])} rg`);
  let y = h - fontSize - 5;
  for (const line of lines) {
    content.push(`6 ${formatPdfNum(Math.max(4, y))} Td (${escapeString(line)}) Tj`);
    content.push(`-6 ${formatPdfNum(-fontSize * 1.2)} Td`);
    y -= fontSize * 1.2;
  }
  content.push('ET');
  content.push('Q');
  return {
    dict: {
      Type: '/XObject',
      Subtype: '/Form',
      BBox: [0, 0, w, h],
      Resources: { '/Font': { '/Helv': { '/Type': '/Font', '/Subtype': '/Type1', '/BaseFont': '/Helvetica' } } }
    },
    stream: new TextEncoder().encode(content.join('\n'))
  };
}

function formatPdfNum(num) {
  if (!Number.isFinite(num)) return '0';
  if (Number.isInteger(num)) return String(num);
  return num.toFixed(6).replace(/\.?0+$/, '');
}

/**
 * Create form field widget annotation object for PDF
 */
function createFormFieldObject(field) {
  const dict = {
    Type: '/Annot',
    Subtype: '/Widget',
    Rect: field.rect,
    T: String(field.fieldName || '') // Field name
  };

  // Field type and flags
  if (field.type === 'checkbox') {
    dict.FT = '/Btn'; // Button field
    dict.Ff = 0; // Flags: 0 for checkbox (no pushbutton flag)

    // Appearance states
    dict.AS = field.value ? '/Yes' : '/Off';
    dict.V = field.value ? '/Yes' : '/Off';
    const checkboxDefault = field.defaultValue ? '/Yes' : '/Off';
    dict.DV = checkboxDefault;

    // Create appearance dictionary with normal appearance
    // This is simplified - a full implementation would create proper appearance streams
  } else if (field.type === 'text') {
    dict.FT = '/Tx'; // Text field
    dict.Ff = field.multiline ? 4096 : 0; // Multiline flag

    if (field.value) {
      dict.V = String(field.value);
    }
    if (field.defaultValue != null && field.defaultValue !== '') {
      dict.DV = String(field.defaultValue);
    }

    if (field.maxLength) {
      dict.MaxLen = field.maxLength;
    }
  } else if (field.type === 'radio') {
    dict.FT = '/Btn'; // Button field
    dict.Ff = 32768; // Radio button flag
    dict.T = String(field.group || ''); // Group name

    dict.AS = field.value ? `/${field.exportValue}` : '/Off';
    dict.V = field.value ? `/${field.exportValue}` : '/Off';
    if (field.defaultValue) {
      dict.DV = `/${field.defaultValue}`;
    }
  } else if (field.type === 'dropdown') {
    dict.FT = '/Ch'; // Choice field
    dict.Ff = 131072; // Combo (dropdown) flag

    // Options array
    if (field.options && field.options.length > 0) {
      dict.Opt = field.options.map(opt => (
        opt && opt.value && opt.display && opt.value !== opt.display
          ? [String(opt.value), String(opt.display)]
          : String((opt && (opt.display || opt.value)) || '')
      ));
    }

    if (field.value) {
      dict.V = String(field.value);
    }
    if (field.defaultValue != null && field.defaultValue !== '') {
      dict.DV = String(field.defaultValue);
    }
  } else if (field.type === 'button') {
    dict.FT = '/Btn';
    dict.Ff = 65536; // Pushbutton flag
    if (field.altName) {
      dict.TU = String(field.altName);
    }
  }

  // Read-only flag
  if (field.readOnly) {
    dict.Ff = (dict.Ff || 0) | 1; // Set read-only bit
  }

  // Required flag
  if (field.required) {
    dict.Ff = (dict.Ff || 0) | 2; // Set required bit
  }

  return { dict, stream: null };
}

/**
 * Create appearance stream for ink annotation
 */
function createInkAppearanceStream(annot) {
  const [x0, y0, x1, y1] = annot.rect;
  const width = x1 - x0;
  const height = y1 - y0;

  let content = '';
  content += 'q\n'; // Save state
  content += `${annot.width || 1} w\n`; // Line width
  content += `${annot.color[0]} ${annot.color[1]} ${annot.color[2]} RG\n`; // Stroke color

  for (const path of annot.inkList) {
    for (let i = 0; i < path.length; i++) {
      const [x, y] = path[i];
      const relX = x - x0;
      const relY = y - y0;

      if (i === 0) {
        content += `${relX} ${relY} m\n`;
      } else {
        content += `${relX} ${relY} l\n`;
      }
    }
    content += 'S\n'; // Stroke
  }

  content += 'Q\n'; // Restore state

  return content;
}

/**
 * Create appearance stream for stamp annotation
 */
function createStampAppearanceStream(annot) {
  const [x0, y0, x1, y1] = annot.rect;
  const width = x1 - x0;
  const height = y1 - y0;

  let content = '';
  content += 'q\n'; // Save state
  content += `${annot.color[0]} ${annot.color[1]} ${annot.color[2]} RG\n`; // Stroke color
  content += '3 w\n'; // Border width
  content += `5 5 ${width - 10} ${height - 10} re S\n`; // Rectangle

  // Text (simplified - would need proper font handling)
  content += 'BT\n';
  content += '/Helv 16 Tf\n'; // Font
  content += `${annot.color[0]} ${annot.color[1]} ${annot.color[2]} rg\n`; // Fill color
  content += `${width / 2} ${height / 2} Td\n`; // Position
  content += `(${escapeString(annot.contents || annot.iconName || 'STAMP')}) Tj\n`;
  content += 'ET\n';

  content += 'Q\n'; // Restore state

  return content;
}

/**
 * Escape special characters in PDF strings
 */
function escapeString(str) {
  if (!str) return '';

  let escaped = '';
  for (const char of str) {
    switch (char) {
      case '\\':
        escaped += '\\\\';
        break;
      case '(':
        escaped += '\\(';
        break;
      case ')':
        escaped += '\\)';
        break;
      case '\n':
        escaped += '\\n';
        break;
      case '\r':
        escaped += '\\r';
        break;
      case '\t':
        escaped += '\\t';
        break;
      default:
        const code = char.charCodeAt(0);
        if (code < 32 || code > 126) {
          // Escape non-printable as octal
          escaped += '\\' + code.toString(8).padStart(3, '0');
        } else {
          escaped += char;
        }
    }
  }
  return escaped;
}

function normalizeQuadPoints(quadPoints) {
  if (!Array.isArray(quadPoints) || quadPoints.length < 8) return quadPoints;
  const out = [];
  for (let i = 0; i + 7 < quadPoints.length; i += 8) {
    out.push(...normalizeQuadOrder(quadPoints.slice(i, i + 8)));
  }
  return out;
}

function normalizeQuadOrder(quad) {
  if (!Array.isArray(quad) || quad.length < 8) return quad;
  const xs = [Number(quad[0]), Number(quad[2]), Number(quad[4]), Number(quad[6])];
  const ys = [Number(quad[1]), Number(quad[3]), Number(quad[5]), Number(quad[7])];
  if (xs.some(v => !Number.isFinite(v)) || ys.some(v => !Number.isFinite(v))) return quad;

  let minX = Math.min(...xs);
  let maxX = Math.max(...xs);
  let minY = Math.min(...ys);
  let maxY = Math.max(...ys);

  // Keep markup quads non-degenerate for strict viewers.
  const minExtent = 1.0;
  if ((maxX - minX) < minExtent) {
    const cx = (minX + maxX) * 0.5;
    minX = cx - minExtent * 0.5;
    maxX = cx + minExtent * 0.5;
  }
  if ((maxY - minY) < minExtent) {
    const cy = (minY + maxY) * 0.5;
    minY = cy - minExtent * 0.5;
    maxY = cy + minExtent * 0.5;
  }

  // Canonical text-markup order expected by many viewers:
  // top-left, top-right, bottom-left, bottom-right.
  return [
    minX, maxY,
    maxX, maxY,
    minX, minY,
    maxX, minY
  ];
}

function findObjectByNum(writer, objNum) {
  for (const obj of writer.objects.values()) {
    if (obj && obj.num === objNum) return obj;
  }
  return null;
}

function refsToRawArray(refs) {
  const parts = (refs || [])
    .filter(r => r && Number.isFinite(r.ref))
    .map(r => `${r.ref} ${Number.isFinite(r.gen) ? r.gen : 0} R`);
  return `[${parts.join(' ')}]`;
}

function parseRefArrayFromDictStr(dictStr, keyName) {
  if (!dictStr || !keyName) return [];
  const m = String(dictStr).match(new RegExp(`${escapeRegExp(keyName)}\\s*\\[([\\s\\S]*?)\\]`));
  if (!m) return [];
  const refs = [];
  const re = /(\d+)\s+(\d+)\s+R/g;
  let hit = null;
  while ((hit = re.exec(m[1])) !== null) {
    refs.push({ ref: parseInt(hit[1], 10), gen: parseInt(hit[2], 10) });
  }
  return refs;
}

function upsertTopLevelKeyRaw(dictStr, keyName, rawValue) {
  const src = String(dictStr || '').trim();
  if (!src.startsWith('<<') || !src.endsWith('>>')) {
    return `<< ${keyName} ${rawValue} >>`;
  }
  let body = src.slice(2, -2);

  // Remove existing top-level key assignment if present.
  // Handles values as: ref, array, dict, name, number, string.
  const keyRe = new RegExp(
    `(?:\\s|^)${escapeRegExp(keyName)}\\s*(<<[\\s\\S]*?>>|\\[[\\s\\S]*?\\]|\\([^\\)]*\\)|\\d+\\s+\\d+\\s+R|\\/[^\\s<>\\[\\]\\(\\)]+|[^\\s<>\\[\\]\\(\\)]+)`,
    'g'
  );
  body = body.replace(keyRe, ' ');

  return `<<${body}\n${keyName} ${rawValue}\n>>`;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeDictionaryForWriter(dict) {
  if (!dict || typeof dict !== 'object' || Array.isArray(dict)) {
    return {};
  }

  const normalized = {};
  for (const [key, value] of Object.entries(dict)) {
    normalized[key] = normalizePdfValue(value);
  }
  return normalized;
}

function normalizePdfValue(value) {
  if (value === null || value === undefined) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(normalizePdfValue);
  }

  if (typeof value === 'object') {
    if ('ref' in value && Number.isFinite(value.ref)) {
      return { ref: value.ref, gen: Number.isFinite(value.gen) ? value.gen : 0 };
    }

    const result = {};
    for (const [k, v] of Object.entries(value)) {
      result[k] = normalizePdfValue(v);
    }
    return result;
  }

  if (typeof value !== 'string') {
    return value;
  }

  const token = value.trim();
  if (!token) return '';

  if (/^-?\d+(\.\d+)?$/.test(token)) {
    const num = Number(token);
    return Number.isFinite(num) ? num : token;
  }

  const refMatch = token.match(/^(\d+)\s+(\d+)\s+R$/);
  if (refMatch) {
    return { ref: parseInt(refMatch[1], 10), gen: parseInt(refMatch[2], 10) };
  }

  if (token === 'true') return true;
  if (token === 'false') return false;
  if (token === 'null') return null;

  if (token.startsWith('[') && token.endsWith(']')) {
    return parsePdfArrayToken(token);
  }

  if (token.startsWith('<<') && token.endsWith('>>')) {
    return parsePdfDictToken(token);
  }

  if (token.startsWith('(') && token.endsWith(')')) {
    return unescapeLiteralPdfString(token.slice(1, -1));
  }

  return token;
}

function parsePdfArrayToken(token) {
  const inner = token.slice(1, -1).trim();
  if (!inner) return [];
  const parts = inner.match(/<<[\s\S]*?>>|\[[^\[\]]*\]|\d+\s+\d+\s+R|\/[^\s<>\[\]\(\)]+|\([^\)]*\)|[^\s]+/g) || [];
  return parts.map(part => normalizePdfValue(part));
}

function parsePdfDictToken(token) {
  const inner = token.replace(/^<<\s*/, '').replace(/\s*>>$/, '');
  const parts = inner.match(/\/[A-Za-z0-9#]+|<<[\s\S]*?>>|\[[^\[\]]*\]|\d+\s+\d+\s+R|\([^\)]*\)|[^\s<>\[\]\/]+/g) || [];
  const dict = {};

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.startsWith('/')) {
      const key = p;
      const val = parts[i + 1];
      if (val !== undefined) {
        dict[key] = normalizePdfValue(val);
        i++;
      }
    }
  }

  return dict;
}

function unescapeLiteralPdfString(str) {
  return str
    .replace(/\\\(/g, '(')
    .replace(/\\\)/g, ')')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t');
}

// Export for use in other modules
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    savePDFWithAnnotationsAndForms,
    createAnnotationObject,
    createFormFieldObject
  };
}

// Also expose as global for browser use
if (typeof window !== 'undefined') {
  window.PDFSerializer = {
    savePDFWithAnnotationsAndForms,
    createAnnotationObject,
    createFormFieldObject
  };
}
