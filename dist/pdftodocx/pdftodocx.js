(function () {
  "use strict";

  const input = document.getElementById("pdf-input");
  const convertButton = document.getElementById("convert-btn");
  const fileMeta = document.getElementById("file-meta");
  const statusList = document.getElementById("status-list");
  const preview = document.getElementById("json-preview");
  const jsonDownload = document.getElementById("json-download");
  const docxDownload = document.getElementById("docx-download");

  let selectedFile = null;
  let activeJsonObjectUrl = "";
  let activeDocxObjectUrl = "";

  function setStatus(items) {
    statusList.replaceChildren();
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = item;
      statusList.appendChild(li);
    }
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index += 1;
    }
    return `${value.toFixed(index ? 1 : 0)} ${units[index]}`;
  }

  function setJsonDownload(blob, filename) {
    if (activeJsonObjectUrl) URL.revokeObjectURL(activeJsonObjectUrl);
    activeJsonObjectUrl = URL.createObjectURL(blob);
    jsonDownload.href = activeJsonObjectUrl;
    jsonDownload.download = filename;
    jsonDownload.hidden = false;
  }

  function setDocxDownload(blob, filename) {
    if (activeDocxObjectUrl) URL.revokeObjectURL(activeDocxObjectUrl);
    activeDocxObjectUrl = URL.createObjectURL(blob);
    docxDownload.href = activeDocxObjectUrl;
    docxDownload.download = filename;
    docxDownload.hidden = false;
  }

  function clearDownloads() {
    if (activeJsonObjectUrl) URL.revokeObjectURL(activeJsonObjectUrl);
    if (activeDocxObjectUrl) URL.revokeObjectURL(activeDocxObjectUrl);
    activeJsonObjectUrl = "";
    activeDocxObjectUrl = "";
    jsonDownload.href = "#";
    jsonDownload.hidden = true;
    docxDownload.href = "#";
    docxDownload.hidden = true;
  }

  function cssColorToHex(color) {
    const text = String(color || "").trim();
    const rgb = text.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (!rgb) return text || "#000000";
    return "#" + [rgb[1], rgb[2], rgb[3]]
      .map((v) => Math.max(0, Math.min(255, Number(v) || 0)).toString(16).padStart(2, "0"))
      .join("");
  }

  function lineBBox(line) {
    const left = Number(line.left) || 0;
    const top = Number(line.top) || 0;
    const width = Number(line.width) || 0;
    const height = Number(line.height) || 0;
    return [left, top, left + width, top + height].map((v) => Math.round(v * 100) / 100);
  }

  function normalizeRun(run, fallbackLine) {
    const bounds = run && run.bounds;
    const rect = run && run.rect;
    const left = Number(bounds && bounds.left) || Number(rect && rect.left) || Number(run && run.x) || Number(fallbackLine.left) || 0;
    const top = Number(bounds && bounds.top) || Number(rect && rect.top) || Number(fallbackLine.top) || 0;
    const right = Number(bounds && bounds.right) || Number(rect && rect.right) || (left + (Number(run && run.width) || Number(fallbackLine.width) || 0));
    const bottom = Number(bounds && bounds.bottom) || Number(rect && rect.bottom) || (top + (Number(run && run.height) || Number(fallbackLine.height) || 0));
    const font = String(run && (run.font || run.fontFamily || run.fontName || run.fontResource) || "");
    const weight = String(run && (run.fontWeight || "") || "").toLowerCase();
    const style = String(run && (run.fontStyle || "") || "").toLowerCase();
    return {
      text: String(run && run.text || ""),
      bbox: [left, top, right, bottom].map((v) => Math.round(v * 100) / 100),
      font,
      fontResource: String(run && run.fontResource || ""),
      fontSize: Math.round((Number(run && run.fontSize) || Number(fallbackLine.fontSize) || 0) * 100) / 100,
      color: cssColorToHex(run && run.color || fallbackLine.color),
      bold: weight === "bold" || Number(weight) >= 600 || /bold/i.test(font),
      italic: style === "italic" || /italic|oblique/i.test(font)
    };
  }

  function sameRunStyle(a, b) {
    return a.font === b.font
      && a.fontResource === b.fontResource
      && a.fontSize === b.fontSize
      && a.color === b.color
      && a.bold === b.bold
      && a.italic === b.italic;
  }

  function mergeRunBoxes(a, b) {
    return [
      Math.min(a[0], b[0]),
      Math.min(a[1], b[1]),
      Math.max(a[2], b[2]),
      Math.max(a[3], b[3])
    ].map((v) => Math.round(v * 100) / 100);
  }

  function coalesceRuns(runs) {
    const merged = [];
    for (const run of runs) {
      const previous = merged[merged.length - 1];
      if (previous && sameRunStyle(previous, run)) {
        previous.text += run.text;
        previous.bbox = mergeRunBoxes(previous.bbox, run.bbox);
      } else {
        merged.push({ ...run, bbox: run.bbox.slice() });
      }
    }
    return merged;
  }

  function normalizeLine(line) {
    const rawRuns = Array.isArray(line.runs) && line.runs.length
      ? line.runs.map((run) => normalizeRun(run, line))
      : [normalizeRun({ text: line.text }, line)];
    const runs = coalesceRuns(rawRuns).filter((run) => run.text.length);
    const lineText = String(line.text || "");
    if (runs.length === 1 && lineText && runs[0].text.replace(/\s+/g, "") === lineText.replace(/\s+/g, "")) {
      runs[0].text = lineText;
    }
    const bbox = runs.length
      ? runs.reduce((box, run) => ([
          Math.min(box[0], run.bbox[0]),
          Math.min(box[1], run.bbox[1]),
          Math.max(box[2], run.bbox[2]),
          Math.max(box[3], run.bbox[3])
        ]), [Infinity, Infinity, -Infinity, -Infinity]).map((v) => Math.round(v * 100) / 100)
      : lineBBox(line);
    const cellRef = line && line.__pdfTableCellRef;
    return {
      id: String(line.id || ""),
      text: lineText,
      bbox,
      alignment: String(line.alignment || line.textAlign || "left"),
      rotationDeg: Math.round((Number(line.rotationDeg) || 0) * 100) / 100,
      hidden: !!line.hidden,
      runs,
      tableCellRef: cellRef && cellRef.tableId != null
        ? {
            tableId: String(cellRef.tableId),
            row: Number(cellRef.row) || 0,
            col: Number(cellRef.col) || 0
          }
        : null,
      textboxGroupId: String(line && line.__textboxEditGroupId || "")
    };
  }

  function rawLineBox(line) {
    const bounds = line && line.__pdfTextboxBounds ? line.__pdfTextboxBounds : null;
    const left = Number(bounds && bounds.left) || Number(line && line.left) || 0;
    const top = Number(bounds && bounds.top) || Number(line && line.top) || 0;
    const width = Number(bounds && bounds.width) || Number(line && line.width) || 0;
    const height = Number(bounds && bounds.height) || Number(line && line.height) || 0;
    return { left, top, width, height };
  }

  function normalizeTextboxes(rawLines) {
    const source = Array.isArray(rawLines) ? rawLines.filter(Boolean) : [];
    const explicit = new Map();
    const free = [];
    for (const line of source) {
      if (!line || line.hidden || isInternalExtractionText(line.text)) continue;
      const bounds = line.__pdfTextboxBounds;
      const groupKey = line.__textboxEditGroupId
        ? `group:${line.__textboxEditGroupId}`
        : (bounds && Number(bounds.width) > 0 && Number(bounds.height) > 0
          ? `bounds:${Math.round((Number(bounds.left) || 0) * 10) / 10}:${Math.round((Number(bounds.top) || 0) * 10) / 10}:${Math.round((Number(bounds.width) || 0) * 10) / 10}:${Math.round((Number(bounds.height) || 0) * 10) / 10}`
          : "");
      if (groupKey) {
        if (!explicit.has(groupKey)) explicit.set(groupKey, []);
        explicit.get(groupKey).push(line);
      } else {
        free.push(line);
      }
    }
    const groups = Array.from(explicit.entries()).map(([key, lines]) => ({ key, lines }));
    free.forEach((line, index) => groups.push({ key: `line:${line.id || index}`, lines: [line] }));
    return groups.map((group) => {
      const lines = group.lines
        .map(normalizeLine)
        .filter((line) => line && !line.hidden && String(line.text || "").trim() && !isInternalExtractionText(line.text))
        .sort((a, b) => {
          const ay = Array.isArray(a.bbox) ? Number(a.bbox[1]) || 0 : 0;
          const by = Array.isArray(b.bbox) ? Number(b.bbox[1]) || 0 : 0;
          if (Math.abs(ay - by) > 2) return ay - by;
          const ax = Array.isArray(a.bbox) ? Number(a.bbox[0]) || 0 : 0;
          const bx = Array.isArray(b.bbox) ? Number(b.bbox[0]) || 0 : 0;
          return ax - bx;
        });
      if (!lines.length) return null;
      const boxes = group.lines.map(rawLineBox).filter((box) => box.width > 0.5 && box.height > 0.5);
      if (!boxes.length) return null;
      const left = Math.min(...boxes.map((box) => box.left));
      const top = Math.min(...boxes.map((box) => box.top));
      const right = Math.max(...boxes.map((box) => box.left + box.width));
      const bottom = Math.max(...boxes.map((box) => box.top + box.height));
      return {
        id: group.key,
        bbox: [left, top, right, bottom].map((v) => Math.round(v * 100) / 100),
        text: lines.map((line) => line.text).join("\n"),
        lines
      };
    }).filter(Boolean).sort((a, b) => {
      const ay = a.bbox[1];
      const by = b.bbox[1];
      if (Math.abs(ay - by) > 8) return ay - by;
      return a.bbox[0] - b.bbox[0];
    });
  }

  function xmlEscape(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function cleanXmlText(value) {
    return String(value == null ? "" : value)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  }

  function isInternalExtractionText(value) {
    return /^\${3}[0-9A-Fa-f-]{20,}\${3}$/.test(String(value || "").trim());
  }

  function ptToTwips(value) {
    const n = Number(value);
    return Math.max(0, Math.round((Number.isFinite(n) ? n : 0) * 20));
  }

  function ptToHalfPoints(value) {
    const n = Number(value);
    return Math.max(2, Math.round((Number.isFinite(n) && n > 0 ? n : 11) * 2));
  }

  function docxColor(value) {
    const text = cssColorToHex(value).replace(/^#/, "").toUpperCase();
    return /^[0-9A-F]{6}$/.test(text) ? text : "000000";
  }

  function dataUrlToBytes(dataUrl) {
    const text = String(dataUrl || "");
    const comma = text.indexOf(",");
    if (comma < 0) return new Uint8Array(0);
    const meta = text.slice(0, comma);
    const payload = text.slice(comma + 1);
    if (!/;base64/i.test(meta)) return new TextEncoder().encode(decodeURIComponent(payload));
    const bin = atob(payload);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function elementToPngDataUrl(el) {
    if (!el) return "";
    if (typeof el.toDataURL === "function") {
      try {
        return el.toDataURL("image/png");
      } catch (_) {
        return "";
      }
    }
    const width = Number(el.naturalWidth || el.width) || 0;
    const height = Number(el.naturalHeight || el.height) || 0;
    if (!width || !height) return "";
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";
    try {
      ctx.drawImage(el, 0, 0, width, height);
      return canvas.toDataURL("image/png");
    } catch (_) {
      return "";
    }
  }

  function alignmentToDocx(value) {
    const align = String(value || "").toLowerCase();
    if (align === "center") return "center";
    if (align === "right") return "right";
    if (align === "justify") return "both";
    return "left";
  }

  function runToXml(run) {
    const text = cleanXmlText(run.text);
    if (!text || isInternalExtractionText(text)) return "";
    const rawFont = String(run.font || run.fontResource || "").trim();
    const font = xmlEscape(!rawFont || /^F\d+$/i.test(rawFont) || /^[A-Z]{6}\+/.test(rawFont) ? "Arial" : rawFont);
    const size = ptToHalfPoints(run.fontSize);
    const color = docxColor(run.color);
    const bold = run.bold ? "<w:b/>" : "";
    const italic = run.italic ? "<w:i/>" : "";
    return [
      "<w:r>",
      "<w:rPr>",
      `<w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}" w:cs="${font}"/>`,
      bold,
      italic,
      `<w:color w:val="${color}"/>`,
      `<w:sz w:val="${size}"/>`,
      `<w:szCs w:val="${size}"/>`,
      "</w:rPr>",
      `<w:t xml:space="preserve">${xmlEscape(text)}</w:t>`,
      "</w:r>"
    ].join("");
  }

  function paragraphPropertiesXml(align) {
    return [
      "<w:pPr>",
      `<w:jc w:val="${align}"/>`,
      `<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>`,
      "</w:pPr>"
    ].join("");
  }

  function lineToParagraphXml(line, previousLine) {
    const bbox = Array.isArray(line.bbox) ? line.bbox : [0, 0, 0, 0];
    const previousBox = previousLine && Array.isArray(previousLine.bbox) ? previousLine.bbox : null;
    const leftIndent = ptToTwips(Math.max(0, bbox[0] || 0));
    const before = previousBox ? ptToTwips(Math.max(0, (bbox[1] || 0) - (previousBox[3] || 0))) : 0;
    const align = alignmentToDocx(line.alignment);
    const runs = Array.isArray(line.runs) && line.runs.length
      ? line.runs.map(runToXml).join("")
      : runToXml({ text: line.text, fontSize: 11, color: "#000000" });
    return [
      "<w:p>",
      "<w:pPr>",
      `<w:jc w:val="${align}"/>`,
      `<w:ind w:left="${leftIndent}"/>`,
      `<w:spacing w:before="${before}" w:after="0" w:line="240" w:lineRule="auto"/>`,
      "</w:pPr>",
      runs,
      "</w:p>"
    ].join("");
  }

  function lineToTextBoxXml(line, pageIndex, lineIndex) {
    const bbox = Array.isArray(line.bbox) ? line.bbox : [0, 0, 0, 0];
    const x = Math.max(0, Number(bbox[0]) || 0);
    const y = Math.max(0, Number(bbox[1]) || 0);
    const maxFontSize = Math.max(1, ...(Array.isArray(line.runs) ? line.runs.map((run) => Number(run.fontSize) || 0) : [0]));
    const w = Math.max(1, (Number(bbox[2]) || x + 1) - x + Math.max(4, maxFontSize * 0.75));
    const h = Math.max(maxFontSize * 1.45, (Number(bbox[3]) || y + 1) - y + Math.max(3, maxFontSize * 0.35));
    const align = alignmentToDocx(line.alignment);
    const runs = Array.isArray(line.runs) && line.runs.length
      ? line.runs.map(runToXml).join("")
      : runToXml({ text: line.text, fontSize: 11, color: "#000000" });
    const id = `kp_txbx_${pageIndex + 1}_${lineIndex + 1}`;
    const z = 1000 + pageIndex * 10000 + lineIndex;
    return [
      "<w:r><w:pict>",
      `<v:shape id="${id}" type="#_x0000_t202" stroked="false" filled="false" strokeweight="0" style="position:absolute;margin-left:${x.toFixed(2)}pt;margin-top:${y.toFixed(2)}pt;width:${w.toFixed(2)}pt;height:${h.toFixed(2)}pt;z-index:${z};mso-position-horizontal:absolute;mso-position-horizontal-relative:page;mso-position-vertical:absolute;mso-position-vertical-relative:page;mso-wrap-style:none">`,
      '<v:stroke on="false"/>',
      `<v:textbox inset="0,0,0,0" style="mso-fit-shape-to-text:false">`,
      "<w:txbxContent>",
      "<w:p>",
      paragraphPropertiesXml(align),
      runs,
      "</w:p>",
      "</w:txbxContent>",
      "</v:textbox>",
      "</v:shape>",
      "</w:pict></w:r>"
    ].join("");
  }

  function tableLineKey(line) {
    const ref = line && line.tableCellRef;
    if (!ref || !ref.tableId) return "";
    return `${ref.tableId}|${ref.row}|${ref.col}`;
  }

  function linesForTableCell(page, table, row, col) {
    const tableId = String(table && table.id || "");
    const key = `${tableId}|${row}|${col}`;
    const cell = Array.isArray(table && table.cells)
      ? table.cells.find((item) => Number(item && item.row) === row && Number(item && item.col) === col)
      : null;
    const lineIds = new Set(Array.isArray(cell && cell.lineIds) ? cell.lineIds.map(String) : []);
    return (Array.isArray(page.lines) ? page.lines : [])
      .filter((line) => !line.hidden && (tableLineKey(line) === key || lineIds.has(String(line.id || ""))))
      .slice()
      .sort((a, b) => {
        const ay = Array.isArray(a.bbox) ? Number(a.bbox[1]) || 0 : 0;
        const by = Array.isArray(b.bbox) ? Number(b.bbox[1]) || 0 : 0;
        if (Math.abs(ay - by) > 2) return ay - by;
        const ax = Array.isArray(a.bbox) ? Number(a.bbox[0]) || 0 : 0;
        const bx = Array.isArray(b.bbox) ? Number(b.bbox[0]) || 0 : 0;
        return ax - bx;
      });
  }

  function tableCellParagraphsXml(lines) {
    if (!lines.length) return "<w:p/>";
    return lines.filter((line) => line && !isInternalExtractionText(line.text)).map((line) => {
      const align = alignmentToDocx(line.alignment);
      const firstRun = Array.isArray(line.runs) && line.runs.length ? line.runs[0] : null;
      const runs = runToXml({
        ...(firstRun || {}),
        text: String(line.text || (firstRun && firstRun.text) || "")
      });
      return `<w:p>${paragraphPropertiesXml(align)}${runs}</w:p>`;
    }).join("") || "<w:p/>";
  }

  function tableColumns(table) {
    const cols = Math.max(0, Number(table && table.columns) || Number(table && table.cols) || 0);
    const xs = Array.isArray(table && table.columnXs) ? table.columnXs.map(Number) : [];
    const rights = Array.isArray(table && table.columnRights) ? table.columnRights.map(Number) : [];
    const bbox = Array.isArray(table && table.bbox) ? table.bbox : [0, 0, 0, 0];
    const totalWidth = Math.max(1, (Number(bbox[2]) || 0) - (Number(bbox[0]) || 0));
    if (cols > 0 && xs.length >= cols && rights.length >= cols) {
      return Array.from({ length: cols }, (_, i) => Math.max(8, (rights[i] || xs[i] || 0) - (xs[i] || 0)));
    }
    if (cols > 0) return Array.from({ length: cols }, () => totalWidth / cols);
    return [];
  }

  function tableRows(table) {
    const rows = Math.max(0, Number(table && table.rows) || 0);
    const ys = Array.isArray(table && table.rowYs) ? table.rowYs.map(Number) : [];
    const bottoms = Array.isArray(table && table.rowBottoms) ? table.rowBottoms.map(Number) : [];
    const bbox = Array.isArray(table && table.bbox) ? table.bbox : [0, 0, 0, 0];
    const totalHeight = Math.max(1, (Number(bbox[3]) || 0) - (Number(bbox[1]) || 0));
    if (rows > 0 && ys.length >= rows && bottoms.length >= rows) {
      return Array.from({ length: rows }, (_, i) => Math.max(8, (bottoms[i] || ys[i] || 0) - (ys[i] || 0)));
    }
    if (rows > 0) return Array.from({ length: rows }, () => totalHeight / rows);
    return [];
  }

  function tableToXml(page, table, pageIndex, tableIndex) {
    if (!table || !Array.isArray(table.bbox)) return "";
    const colWidths = tableColumns(table);
    const rowHeights = tableRows(table);
    if (!colWidths.length || !rowHeights.length) return "";
    const bbox = table.bbox;
    const x = Math.max(0, Number(bbox[0]) || 0);
    const y = Math.max(0, Number(bbox[1]) || 0);
    const w = Math.max(1, (Number(bbox[2]) || x + 1) - x);
    const h = Math.max(1, (Number(bbox[3]) || y + 1) - y);
    const tableId = String(table.id || `table-${pageIndex + 1}-${tableIndex + 1}`);
    const tblGrid = colWidths.map((width) => `<w:gridCol w:w="${ptToTwips(width)}"/>`).join("");
    const rows = rowHeights.map((height, rowIndex) => {
      const cells = colWidths.map((width, colIndex) => {
        const lines = linesForTableCell(page, table, rowIndex, colIndex);
        return [
          "<w:tc>",
          "<w:tcPr>",
          `<w:tcW w:w="${ptToTwips(width)}" w:type="dxa"/>`,
          '<w:tcMar><w:top w:w="20" w:type="dxa"/><w:left w:w="35" w:type="dxa"/><w:bottom w:w="20" w:type="dxa"/><w:right w:w="35" w:type="dxa"/></w:tcMar>',
          "</w:tcPr>",
          tableCellParagraphsXml(lines),
          "</w:tc>"
        ].join("");
      }).join("");
      return `<w:tr><w:trPr><w:trHeight w:val="${ptToTwips(height)}" w:hRule="atLeast"/></w:trPr>${cells}</w:tr>`;
    }).join("");
    const id = `kp_tbl_${pageIndex + 1}_${tableIndex + 1}`;
    const z = 800 + pageIndex * 10000 + tableIndex;
    return [
      "<w:p>",
      paragraphPropertiesXml("left"),
      "<w:r><w:pict>",
      `<v:shape id="${id}" type="#_x0000_t202" stroked="f" filled="f" style="position:absolute;margin-left:${x.toFixed(2)}pt;margin-top:${y.toFixed(2)}pt;width:${w.toFixed(2)}pt;height:${h.toFixed(2)}pt;z-index:${z};mso-position-horizontal:absolute;mso-position-horizontal-relative:page;mso-position-vertical:absolute;mso-position-vertical-relative:page;mso-wrap-style:none">`,
      '<v:textbox inset="0,0,0,0" style="mso-fit-shape-to-text:false">',
      "<w:txbxContent>",
      "<w:tbl>",
      "<w:tblPr>",
      `<w:tblW w:w="${ptToTwips(w)}" w:type="dxa"/>`,
      '<w:tblLayout w:type="fixed"/>',
      '<w:tblBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/><w:insideH w:val="nil"/><w:insideV w:val="nil"/></w:tblBorders>',
      "</w:tblPr>",
      `<w:tblGrid>${tblGrid}</w:tblGrid>`,
      rows,
      "</w:tbl>",
      "</w:txbxContent>",
      "</v:textbox>",
      "</v:shape>",
      "</w:pict></w:r>",
      "</w:p>"
    ].join("");
  }

  function tableToNativeXml(page, table) {
    if (!table || !Array.isArray(table.bbox)) return "";
    const colWidths = tableColumns(table);
    const rowHeights = tableRows(table);
    if (!colWidths.length || !rowHeights.length) return "";
    const w = Math.max(1, (Number(table.bbox[2]) || 0) - (Number(table.bbox[0]) || 0));
    const tblGrid = colWidths.map((width) => `<w:gridCol w:w="${ptToTwips(width)}"/>`).join("");
    const rows = rowHeights.map((height, rowIndex) => {
      const cells = colWidths.map((width, colIndex) => {
        const lines = linesForTableCell(page, table, rowIndex, colIndex);
        return [
          "<w:tc>",
          "<w:tcPr>",
          `<w:tcW w:w="${ptToTwips(width)}" w:type="dxa"/>`,
          '<w:tcBorders><w:top w:val="single" w:sz="4" w:color="808080"/><w:left w:val="single" w:sz="4" w:color="808080"/><w:bottom w:val="single" w:sz="4" w:color="808080"/><w:right w:val="single" w:sz="4" w:color="808080"/></w:tcBorders>',
          '<w:tcMar><w:top w:w="20" w:type="dxa"/><w:left w:w="35" w:type="dxa"/><w:bottom w:w="20" w:type="dxa"/><w:right w:w="35" w:type="dxa"/></w:tcMar>',
          "</w:tcPr>",
          tableCellParagraphsXml(lines),
          "</w:tc>"
        ].join("");
      }).join("");
      return `<w:tr><w:trPr><w:trHeight w:val="${ptToTwips(height)}" w:hRule="atLeast"/></w:trPr>${cells}</w:tr>`;
    }).join("");
    return [
      "<w:tbl>",
      "<w:tblPr>",
      `<w:tblW w:w="${ptToTwips(w)}" w:type="dxa"/>`,
      '<w:tblLayout w:type="fixed"/>',
      '<w:tblBorders><w:top w:val="single" w:sz="4" w:color="808080"/><w:left w:val="single" w:sz="4" w:color="808080"/><w:bottom w:val="single" w:sz="4" w:color="808080"/><w:right w:val="single" w:sz="4" w:color="808080"/><w:insideH w:val="single" w:sz="4" w:color="808080"/><w:insideV w:val="single" w:sz="4" w:color="808080"/></w:tblBorders>',
      "</w:tblPr>",
      `<w:tblGrid>${tblGrid}</w:tblGrid>`,
      rows,
      "</w:tbl>"
    ].join("");
  }

  function ruleToShapeXml(rule, pageIndex, ruleIndex) {
    const x1 = Number(rule && rule.x1) || 0;
    const y1 = Number(rule && rule.y1) || 0;
    const x2 = Number(rule && rule.x2) || 0;
    const y2 = Number(rule && rule.y2) || 0;
    const left = Math.min(x1, x2);
    const top = Math.min(y1, y2);
    const width = Math.max(0.5, Math.abs(x2 - x1));
    const height = Math.max(0.5, Math.abs(y2 - y1));
    const id = `kp_rule_${pageIndex + 1}_${ruleIndex + 1}`;
    const z = 100 + pageIndex * 10000 + ruleIndex;
    return [
      "<w:r><w:pict>",
      `<v:rect id="${id}" stroked="false" filled="true" fillcolor="#000000" style="position:absolute;margin-left:${left.toFixed(2)}pt;margin-top:${top.toFixed(2)}pt;width:${width.toFixed(2)}pt;height:${height.toFixed(2)}pt;z-index:${z};mso-position-horizontal:absolute;mso-position-horizontal-relative:page;mso-position-vertical:absolute;mso-position-vertical-relative:page;mso-wrap-style:none">`,
      '<v:fill on="true" color="#000000"/>',
      "</v:rect>",
      "</w:pict></w:r>"
    ].join("");
  }

  function vectorShapeToXml(shape, pageIndex, shapeIndex) {
    if (!shape || !Array.isArray(shape.commands) || !shape.commands.length) return "";
    const bbox = Array.isArray(shape.bbox) ? shape.bbox : [0, 0, 1, 1];
    const left = Math.max(0, Number(bbox[0]) || 0);
    const top = Math.max(0, Number(bbox[1]) || 0);
    const width = Math.max(0.5, (Number(bbox[2]) || left + 1) - left);
    const height = Math.max(0.5, (Number(bbox[3]) || top + 1) - top);
    const scale = 100;
    const path = shape.commands.map((cmd) => {
      if (!cmd || !cmd.points) return "";
      const pts = cmd.points.map((p) => `${Math.round((p.x - left) * scale)},${Math.round((p.y - top) * scale)}`);
      if (cmd.type === "m") return `m ${pts[0]}`;
      if (cmd.type === "l") return `l ${pts[0]}`;
      if (cmd.type === "c" && pts.length >= 3) return `c ${pts.join(" ")}`;
      if (cmd.type === "x") return "x";
      return "";
    }).filter(Boolean).join(" ") + " e";
    const id = `kp_vec_${pageIndex + 1}_${shapeIndex + 1}`;
    const z = 200 + pageIndex * 10000 + shapeIndex;
    const stroke = shape.stroke ? "true" : "false";
    const fill = shape.fill ? "true" : "false";
    const strokeColor = xmlEscape(shape.strokeColor || "#000000");
    const fillColor = xmlEscape(shape.fillColor || "#000000");
    const strokeWeight = Math.max(0.25, Number(shape.lineWidth) || 0.5);
    return [
      "<w:r><w:pict>",
      `<v:shape id="${id}" coordorigin="0 0" coordsize="${Math.round(width * scale)} ${Math.round(height * scale)}" path="${xmlEscape(path)}" stroked="${stroke}" filled="${fill}" strokeweight="${strokeWeight.toFixed(2)}pt" strokecolor="${strokeColor}" fillcolor="${fillColor}" style="position:absolute;margin-left:${left.toFixed(2)}pt;margin-top:${top.toFixed(2)}pt;width:${width.toFixed(2)}pt;height:${height.toFixed(2)}pt;z-index:${z};mso-position-horizontal:absolute;mso-position-horizontal-relative:page;mso-position-vertical:absolute;mso-position-vertical-relative:page;mso-wrap-style:none">`,
      "</v:shape>",
      "</w:pict></w:r>"
    ].join("");
  }

  function shapeTypeXml() {
    return [
      "<w:p><w:r><w:pict>",
      `<v:shapetype id="_x0000_t202" coordsize="21600,21600" o:spt="202" path="m,l,21600r21600,l21600,xe">`,
      `<v:stroke joinstyle="miter"/>`,
      `<v:path gradientshapeok="t" o:connecttype="rect"/>`,
      "</v:shapetype>",
      "</w:pict></w:r></w:p>"
    ].join("");
  }

  function pageLines(page) {
    return (Array.isArray(page.lines) ? page.lines : [])
      .filter((line) => line && !line.hidden && String(line.text || "").trim())
      .filter((line) => !isInternalExtractionText(line.text))
      .slice()
      .sort((a, b) => {
        const ay = Array.isArray(a.bbox) ? Number(a.bbox[1]) || 0 : 0;
        const by = Array.isArray(b.bbox) ? Number(b.bbox[1]) || 0 : 0;
        if (Math.abs(ay - by) > 2) return ay - by;
        const ax = Array.isArray(a.bbox) ? Number(a.bbox[0]) || 0 : 0;
        const bx = Array.isArray(b.bbox) ? Number(b.bbox[0]) || 0 : 0;
        return ax - bx;
      });
  }

  function tableLineKeys(page) {
    const keys = new Set();
    for (const line of Array.isArray(page && page.lines) ? page.lines : []) {
      const key = tableLineKey(line);
      if (key) keys.add(key);
    }
    for (const table of Array.isArray(page && page.tables) ? page.tables : []) {
      for (const cell of Array.isArray(table && table.cells) ? table.cells : []) {
        for (const id of Array.isArray(cell && cell.lineIds) ? cell.lineIds : []) {
          keys.add(`id:${String(id)}`);
        }
      }
    }
    return keys;
  }

  function textboxContainsTableLine(textbox, tableKeys) {
    if (!tableKeys || !tableKeys.size) return false;
    const lines = Array.isArray(textbox && textbox.lines) ? textbox.lines : [];
    return lines.some((line) => tableKeys.has(tableLineKey(line)) || tableKeys.has(`id:${String(line && line.id || "")}`));
  }

  function blockTop(block) {
    const bbox = Array.isArray(block && block.bbox) ? block.bbox : [0, 0, 0, 0];
    return Number(bbox[1]) || 0;
  }

  function blockLeft(block) {
    const bbox = Array.isArray(block && block.bbox) ? block.bbox : [0, 0, 0, 0];
    return Number(bbox[0]) || 0;
  }

  function flowSpacerXml(previousBlock, block) {
    if (!previousBlock) return "";
    const prevBox = Array.isArray(previousBlock.bbox) ? previousBlock.bbox : [0, 0, 0, 0];
    const box = Array.isArray(block && block.bbox) ? block.bbox : [0, 0, 0, 0];
    const gap = Math.max(0, (Number(box[1]) || 0) - (Number(prevBox[3]) || 0));
    if (gap < 4) return "";
    return `<w:p><w:pPr><w:spacing w:before="${ptToTwips(Math.min(gap, 36))}" w:after="0"/></w:pPr></w:p>`;
  }

  function textboxToFlowXml(textbox) {
    const lines = Array.isArray(textbox && textbox.lines) ? textbox.lines : [];
    const paragraphs = [];
      for (let i = 0; i < lines.length; i++) {
        paragraphs.push(lineToParagraphXml(lines[i], i > 0 ? lines[i - 1] : null));
      }
    return paragraphs.join("");
  }

  function pageToFlowXml(page) {
    const tableKeys = tableLineKeys(page);
    const textboxes = Array.isArray(page.textboxes) && page.textboxes.length
      ? page.textboxes
      : [{ bbox: [0, 0, 0, 0], lines: pageLines(page) }];
    const blocks = [];
    for (const textbox of textboxes) {
      const lines = (Array.isArray(textbox && textbox.lines) ? textbox.lines : [])
        .filter((line) => line && !tableLineKey(line) && !tableKeys.has(`id:${String(line.id || "")}`));
      if (!lines.length || textboxContainsTableLine(textbox, tableKeys)) continue;
      blocks.push({
        type: "textbox",
        bbox: Array.isArray(textbox.bbox) ? textbox.bbox : lines[0].bbox,
        textbox: { ...textbox, lines }
      });
    }
    for (const table of Array.isArray(page.tables) ? page.tables : []) {
      if (!table || !Array.isArray(table.bbox)) continue;
      blocks.push({ type: "table", bbox: table.bbox, table });
    }
    blocks.sort((a, b) => {
      const dy = blockTop(a) - blockTop(b);
      if (Math.abs(dy) > 8) return dy;
      return blockLeft(a) - blockLeft(b);
    });
    const out = [];
    let previousBlock = null;
    for (const block of blocks) {
      out.push(flowSpacerXml(previousBlock, block));
      if (block.type === "table") {
        out.push(tableToNativeXml(page, block.table));
      } else {
        out.push(textboxToFlowXml(block.textbox));
      }
      previousBlock = block;
    }
    return out.join("");
  }

  function pageToPositionedXml(page, pageIndex) {
    const hasNativeTables = Array.isArray(page.tables) && page.tables.length > 0;
    const tableBoxes = (Array.isArray(page.tables) ? page.tables : [])
      .map((table) => Array.isArray(table && table.bbox) ? table.bbox : null)
      .filter(Boolean);
    const insideTable = (rule) => tableBoxes.some((box) => {
      const x = ((Number(rule && rule.x1) || 0) + (Number(rule && rule.x2) || 0)) / 2;
      const y = ((Number(rule && rule.y1) || 0) + (Number(rule && rule.y2) || 0)) / 2;
      return x >= box[0] - 1 && x <= box[2] + 1 && y >= box[1] - 1 && y <= box[3] + 1;
    });
    const rules = (hasNativeTables ? [] : (Array.isArray(page.ruleSegments) ? page.ruleSegments : []))
      .filter((rule) => !insideTable(rule))
      .map((rule, index) => ruleToShapeXml(rule, pageIndex, index))
      .join("");
    const vectors = (hasNativeTables ? [] : (Array.isArray(page.vectorShapes) ? page.vectorShapes : []))
      .map((shape, index) => vectorShapeToXml(shape, pageIndex, index))
      .join("");
    const images = (Array.isArray(page.images) ? page.images : [])
      .map((image, index) => pageImageXml(image, pageIndex, index))
      .join("");
    const graphics = rules + vectors + images;
    const graphicsXml = graphics ? `<w:p>${paragraphPropertiesXml("left")}${graphics}</w:p>` : "";
    const textXml = pageToFlowXml(page);
    return graphicsXml + (textXml || "<w:p/>");
  }

  function pageBackgroundXml(page, pageIndex) {
    const image = page && page.backgroundImage;
    if (!image || !image.rId) return "";
    const width = Math.max(1, Number(page.width) || Number(image.width) || 612);
    const height = Math.max(1, Number(page.height) || Number(image.height) || 792);
    const id = `kp_page_bg_${pageIndex + 1}`;
    return [
      "<w:p>",
      paragraphPropertiesXml("left"),
      "<w:r><w:pict>",
      `<v:shape id="${id}" type="#_x0000_t75" stroked="f" filled="t" style="position:absolute;margin-left:0pt;margin-top:0pt;width:${width.toFixed(2)}pt;height:${height.toFixed(2)}pt;z-index:1;mso-position-horizontal:absolute;mso-position-horizontal-relative:page;mso-position-vertical:absolute;mso-position-vertical-relative:page;mso-wrap-style:none">`,
      `<v:imagedata r:id="${xmlEscape(image.rId)}" o:title="page ${pageIndex + 1}"/>`,
      "</v:shape>",
      "</w:pict></w:r>",
      "</w:p>"
    ].join("");
  }

  function pageImageXml(image, pageIndex, imageIndex) {
    if (!image || !image.rId) return "";
    const x = Math.max(0, Number(image.left) || 0);
    const y = Math.max(0, Number(image.top) || 0);
    const w = Math.max(1, Number(image.width) || 1);
    const h = Math.max(1, Number(image.height) || 1);
    const id = `kp_img_${pageIndex + 1}_${imageIndex + 1}`;
    const z = 500 + pageIndex * 10000 + imageIndex;
    return [
      "<w:r><w:pict>",
      `<v:shape id="${id}" type="#_x0000_t75" stroked="false" filled="true" style="position:absolute;margin-left:${x.toFixed(2)}pt;margin-top:${y.toFixed(2)}pt;width:${w.toFixed(2)}pt;height:${h.toFixed(2)}pt;z-index:${z};mso-position-horizontal:absolute;mso-position-horizontal-relative:page;mso-position-vertical:absolute;mso-position-vertical-relative:page;mso-wrap-style:none">`,
      `<v:imagedata r:id="${xmlEscape(image.rId)}" o:title="${xmlEscape(image.name || id)}"/>`,
      "</v:shape>",
      "</w:pict></w:r>"
    ].join("");
  }

  function pageBreakXml() {
    return `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
  }

  function makeDocumentXml(data) {
    const pages = Array.isArray(data.pages) ? data.pages : [];
    const firstPage = pages[0] || { width: 612, height: 792 };
    const body = pages.map((page, index) => {
      const pageXml = pageToPositionedXml(page, index);
      return index < pages.length - 1 ? pageXml + pageBreakXml() : pageXml;
    }).join("");
    const width = ptToTwips(firstPage.width || 612);
    const height = ptToTwips(firstPage.height || 792);
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:w10="urn:schemas-microsoft-com:office:word" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml" xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup" xmlns:wpi="http://schemas.microsoft.com/office/word/2010/wordprocessingInk" xmlns:wne="http://schemas.microsoft.com/office/word/2006/wordml" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" mc:Ignorable="w14 w15 wp14">
  <w:body>
    ${shapeTypeXml()}
    ${body || "<w:p/>"}
    <w:sectPr>
      <w:pgSz w:w="${width}" w:h="${height}"/>
      <w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/>
      <w:cols w:space="720"/>
      <w:docGrid w:linePitch="360"/>
    </w:sectPr>
  </w:body>
</w:document>`;
  }

  function makeDocxBlob(data) {
    const zip = window.fflate;
    if (!zip || typeof zip.zipSync !== "function") {
      throw new Error("fflate zip writer is not loaded.");
    }
    const enc = new TextEncoder();
    const pages = Array.isArray(data.pages) ? data.pages : [];
    const mediaFiles = {};
    const mediaRelationships = [];
    if (data && data.outputMode === "visual") {
      for (let i = 0; i < pages.length; i++) {
        const image = pages[i] && pages[i].backgroundImage;
        if (!image || !image.dataUrl) continue;
        const bytes = dataUrlToBytes(image.dataUrl);
        if (!bytes || !bytes.length) continue;
        const rId = `rIdPageImage${i + 1}`;
        const name = `page-${i + 1}.png`;
        image.rId = rId;
        mediaFiles[`word/media/${name}`] = bytes;
        mediaRelationships.push(
          `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`
        );
      }
    }
    for (let i = 0; i < pages.length; i++) {
      const images = Array.isArray(pages[i] && pages[i].images) ? pages[i].images : [];
      for (let j = 0; j < images.length; j++) {
        const image = images[j];
        if (!image || !image.dataUrl) continue;
        const bytes = dataUrlToBytes(image.dataUrl);
        if (!bytes || !bytes.length) continue;
        const rId = `rIdImage${i + 1}_${j + 1}`;
        const name = `image-${i + 1}-${j + 1}.png`;
        image.rId = rId;
        mediaFiles[`word/media/${name}`] = bytes;
        mediaRelationships.push(
          `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${name}"/>`
        );
      }
    }
    const files = {
      "[Content_Types].xml": enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`),
      "_rels/.rels": enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`),
      "word/_rels/document.xml.rels": enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  ${mediaRelationships.join("\n  ")}
</Relationships>`),
      "word/styles.xml": enc.encode(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
    <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:sz w:val="22"/></w:rPr>
  </w:style>
</w:styles>`),
      "word/document.xml": enc.encode(makeDocumentXml(data))
    };
    Object.assign(files, mediaFiles);
    const bytes = zip.zipSync(files, { level: 6 });
    return new Blob([bytes], {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    });
  }

  function normalizeTable(table) {
    const bounds = table && table.bounds;
    const bbox = bounds
      ? [
          Number(bounds.left) || 0,
          Number(bounds.top) || 0,
          Number(bounds.right) || ((Number(bounds.left) || 0) + (Number(bounds.width) || 0)),
          Number(bounds.bottom) || ((Number(bounds.top) || 0) + (Number(bounds.height) || 0))
        ].map((v) => Math.round(v * 100) / 100)
      : null;
    const cells = Array.isArray(table && table.cells)
      ? table.cells.map((cell) => ({
          row: Number(cell && cell.row) || 0,
          col: Number(cell && cell.col) || 0,
          text: String(cell && cell.text || ""),
          lineIds: Array.isArray(cell && cell.lineIds) ? cell.lineIds.map(String) : [],
          bbox: cell && cell.bounds
            ? [
                Number(cell.bounds.left) || 0,
                Number(cell.bounds.top) || 0,
                Number(cell.bounds.right) || ((Number(cell.bounds.left) || 0) + (Number(cell.bounds.width) || 0)),
                Number(cell.bounds.bottom) || ((Number(cell.bounds.top) || 0) + (Number(cell.bounds.height) || 0))
              ].map((v) => Math.round(v * 100) / 100)
            : null
        }))
      : [];
    return {
      id: String(table && table.id || ""),
      bbox,
      rows: Array.isArray(table && table.rows) ? table.rows.length : (Number(table && table.rows) || 0),
      columns: Array.isArray(table && table.columns) ? table.columns.length : (Number(table && table.columns) || Number(table && table.cols) || 0),
      rowYs: Array.isArray(table && table.rowYs) ? table.rowYs.map((v) => Math.round((Number(v) || 0) * 100) / 100) : [],
      rowBottoms: Array.isArray(table && table.rowBottoms) ? table.rowBottoms.map((v) => Math.round((Number(v) || 0) * 100) / 100) : [],
      columnXs: Array.isArray(table && table.columnXs) ? table.columnXs.map((v) => Math.round((Number(v) || 0) * 100) / 100) : [],
      columnRights: Array.isArray(table && table.columnRights) ? table.columnRights.map((v) => Math.round((Number(v) || 0) * 100) / 100) : [],
      cells
    };
  }

  function boxesOverlap(a, b, pad) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    const p = Number(pad) || 0;
    return !(a[2] < b[0] - p || a[0] > b[2] + p || a[3] < b[1] - p || a[1] > b[3] + p);
  }

  function inferAlignedTables(rawLines, existingTables) {
    const existingBoxes = (Array.isArray(existingTables) ? existingTables : [])
      .map((table) => {
        const box = table && (table.bbox || (table.bounds
          ? [
              Number(table.bounds.left) || 0,
              Number(table.bounds.top) || 0,
              Number(table.bounds.right) || ((Number(table.bounds.left) || 0) + (Number(table.bounds.width) || 0)),
              Number(table.bounds.bottom) || ((Number(table.bounds.top) || 0) + (Number(table.bounds.height) || 0))
            ]
          : null));
        return Array.isArray(box) ? box.map(Number) : null;
      })
      .filter(Boolean);
    const lines = (Array.isArray(rawLines) ? rawLines : [])
      .filter((line) => line && !line.hidden && String(line.text || "").trim() && !isInternalExtractionText(line.text))
      .filter((line) => !line.__pdfTableCellRef)
      .map((line) => {
        const bbox = lineBBox(line);
        return { line, bbox };
      })
      .filter((item) => item.bbox[2] > item.bbox[0] && item.bbox[3] > item.bbox[1])
      .filter((item) => !existingBoxes.some((box) => boxesOverlap(item.bbox, box, 2)))
      .sort((a, b) => {
        if (Math.abs(a.bbox[1] - b.bbox[1]) > 3) return a.bbox[1] - b.bbox[1];
        return a.bbox[0] - b.bbox[0];
      });
    const rows = [];
    for (const item of lines) {
      const row = rows.find((candidate) => Math.abs(candidate.y - item.bbox[1]) <= 3);
      if (row) {
        row.items.push(item);
        row.y = Math.min(row.y, item.bbox[1]);
        row.bottom = Math.max(row.bottom, item.bbox[3]);
      } else {
        rows.push({ y: item.bbox[1], bottom: item.bbox[3], items: [item] });
      }
    }
    const candidateRows = rows
      .map((row) => ({
        y: row.y,
        bottom: row.bottom,
        items: row.items.sort((a, b) => a.bbox[0] - b.bbox[0])
      }))
      .filter((row) => {
        if (row.items.length < 3) return false;
        const left = row.items[0].bbox[0];
        const right = row.items[row.items.length - 1].bbox[2];
        return right - left >= 120;
      })
      .sort((a, b) => a.y - b.y);
    const groups = [];
    let current = [];
    for (const row of candidateRows) {
      const previous = current[current.length - 1];
      const compatible = previous
        && row.y - previous.bottom <= 32
        && Math.abs(row.items.length - previous.items.length) <= 1;
      if (!previous || compatible) {
        current.push(row);
      } else {
        if (current.length >= 2) groups.push(current);
        current = [row];
      }
    }
    if (current.length >= 2) groups.push(current);

    return groups.map((group, tableIndex) => {
      if (group.length > 6) return null;
      const xs = [];
      for (const row of group) {
        for (const item of row.items) {
          const x = item.bbox[0];
          const match = xs.findIndex((value) => Math.abs(value - x) <= 12);
          if (match >= 0) xs[match] = Math.min(xs[match], x);
          else xs.push(x);
        }
      }
      xs.sort((a, b) => a - b);
      if (xs.length < 3) return null;
      if (xs.length > 6) return null;
      const pageRight = Math.max(...group.flatMap((row) => row.items.map((item) => item.bbox[2])));
      const colRights = xs.map((x, index) => {
        if (index + 1 < xs.length) return Math.max(x + 12, xs[index + 1] - 4);
        return pageRight;
      });
      const cells = [];
      const rowYs = [];
      const rowBottoms = [];
      group.forEach((row, rowIndex) => {
        rowYs.push(Math.round(row.y * 100) / 100);
        rowBottoms.push(Math.round(row.bottom * 100) / 100);
        row.items.forEach((item) => {
          let col = 0;
          for (let i = 0; i < xs.length; i++) {
            if (Math.abs(item.bbox[0] - xs[i]) < Math.abs(item.bbox[0] - xs[col])) col = i;
          }
          cells.push({
            row: rowIndex,
            col,
            text: String(item.line.text || ""),
            lineIds: [String(item.line.id || "")],
            bounds: {
              left: item.bbox[0],
              top: item.bbox[1],
              right: item.bbox[2],
              bottom: item.bbox[3],
              width: item.bbox[2] - item.bbox[0],
              height: item.bbox[3] - item.bbox[1]
            }
          });
        });
      });
      const left = Math.min(...xs);
      const top = Math.min(...rowYs);
      const right = Math.max(...colRights);
      const bottom = Math.max(...rowBottoms);
      return {
        id: `inferred-aligned-table-${tableIndex}`,
        bounds: { left, top, right, bottom, width: right - left, height: bottom - top },
        rows: group.length,
        columns: xs.length,
        rowYs,
        rowBottoms,
        columnXs: xs.map((x) => Math.round(x * 100) / 100),
        columnRights: colRights.map((x) => Math.round(x * 100) / 100),
        cells
      };
    }).filter(Boolean);
  }

  function normalizeRuleSegments(segments, rawLines, pageHeight) {
    if (!Array.isArray(segments) || !segments.length) return [];
    const h = Number(pageHeight) || 0;
    const textTops = (Array.isArray(rawLines) ? rawLines : [])
      .map((line) => Number(line && line.top))
      .filter(Number.isFinite);
    const minTextTop = textTops.length ? Math.min(...textTops) : 0;
    const rawYs = segments.flatMap((rule) => [Number(rule && rule.y1), Number(rule && rule.y2)])
      .filter(Number.isFinite);
    const maxRuleY = rawYs.length ? Math.max(...rawYs) : 0;
    const directDistance = Math.abs(maxRuleY - minTextTop);
    const flippedDistance = h ? Math.abs((h - maxRuleY) - minTextTop) : directDistance;
    const flipY = h > 0 && flippedDistance + 2 < directDistance;

    return segments.map((rule) => {
      const y1 = Number(rule && rule.y1) || 0;
      const y2 = Number(rule && rule.y2) || 0;
      return {
        x1: Math.round((Number(rule && rule.x1) || 0) * 100) / 100,
        y1: Math.round((flipY ? h - y1 : y1) * 100) / 100,
        x2: Math.round((Number(rule && rule.x2) || 0) * 100) / 100,
        y2: Math.round((flipY ? h - y2 : y2) * 100) / 100,
        orientation: String(rule && rule.orientation || "")
      };
    });
  }

  function rgbToHex(r, g, b) {
    return "#" + [r, g, b].map((v) => {
      const n = Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
      return n.toString(16).padStart(2, "0");
    }).join("");
  }

  function pdfColorToHex(values, mode) {
    const nums = (values || []).map(Number);
    if (mode === "gray") {
      const g = (nums[0] || 0) * 255;
      return rgbToHex(g, g, g);
    }
    if (mode === "cmyk") {
      const c = nums[0] || 0;
      const m = nums[1] || 0;
      const y = nums[2] || 0;
      const k = nums[3] || 0;
      return rgbToHex(255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k));
    }
    return rgbToHex((nums[0] || 0) * 255, (nums[1] || 0) * 255, (nums[2] || 0) * 255);
  }

  function normalizeVectorShapes(shapes, rawLines, pageHeight) {
    if (!Array.isArray(shapes) || !shapes.length) return [];
    const h = Number(pageHeight) || 0;
    const textTops = (Array.isArray(rawLines) ? rawLines : [])
      .map((line) => Number(line && line.top))
      .filter(Number.isFinite);
    const minTextTop = textTops.length ? Math.min(...textTops) : 0;
    const ys = shapes.flatMap((shape) => (shape.points || []).map((p) => Number(p.y))).filter(Number.isFinite);
    const maxY = ys.length ? Math.max(...ys) : 0;
    const flipY = h > 0 && Math.abs((h - maxY) - minTextTop) + 2 < Math.abs(maxY - minTextTop);
    return shapes.map((shape) => {
      const commands = shape.commands.map((cmd) => ({
        type: cmd.type,
        points: cmd.points.map((p) => ({
          x: Math.round((Number(p.x) || 0) * 100) / 100,
          y: Math.round((flipY ? h - (Number(p.y) || 0) : (Number(p.y) || 0)) * 100) / 100
        }))
      }));
      const points = commands.flatMap((cmd) => cmd.points);
      const xs = points.map((p) => p.x);
      const normYs = points.map((p) => p.y);
      return {
        commands,
        bbox: [
          Math.min(...xs),
          Math.min(...normYs),
          Math.max(...xs),
          Math.max(...normYs)
        ].map((v) => Math.round(v * 100) / 100),
        stroke: !!shape.stroke,
        fill: !!shape.fill,
        strokeColor: shape.strokeColor || "#000000",
        fillColor: shape.fillColor || "#000000",
        lineWidth: Math.round((Number(shape.lineWidth) || 0.5) * 100) / 100
      };
    }).filter((shape) => {
      const w = shape.bbox[2] - shape.bbox[0];
      const h2 = shape.bbox[3] - shape.bbox[1];
      const hasCurve = shape.commands.some((cmd) => cmd.type === "c");
      const ruleLikeStroke = shape.stroke && !shape.fill && !hasCurve;
      if (ruleLikeStroke) return false;
      return w >= 0.5 && h2 >= 0.5;
    });
  }

  function extractVectorShapes(tokens) {
    if (!Array.isArray(tokens) || !tokens.length) return [];
    const shapes = [];
    const stack = [];
    const operands = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    let path = [];
    let strokeColor = "#000000";
    let fillColor = "#000000";
    let lineWidth = 0.5;
    const popNums = (count) => {
      if (operands.length < count) return null;
      const vals = operands.splice(operands.length - count, count).map(Number);
      return vals.every(Number.isFinite) ? vals : null;
    };
    const transform = (x, y) => ({
      x: ctm[0] * x + ctm[2] * y + ctm[4],
      y: ctm[1] * x + ctm[3] * y + ctm[5]
    });
    const paintPath = (stroke, fill, close) => {
      if (!path.length) return;
      const commands = close ? path.concat([{ type: "x", points: [] }]) : path.slice();
      const points = commands.flatMap((cmd) => cmd.points || []);
      if (points.length >= 2) {
        shapes.push({ commands, points, stroke, fill, strokeColor, fillColor, lineWidth });
      }
      path = [];
    };
    for (const token of tokens) {
      if (!token) continue;
      if (token.type === "number" && Number.isFinite(Number(token.value))) {
        operands.push(Number(token.value));
        continue;
      }
      if (token.type !== "operator") continue;
      const op = String(token.value || "");
      if (op === "q") {
        stack.push({ ctm: ctm.slice(), strokeColor, fillColor, lineWidth });
      } else if (op === "Q") {
        const state = stack.pop();
        if (state) {
          ctm = state.ctm;
          strokeColor = state.strokeColor;
          fillColor = state.fillColor;
          lineWidth = state.lineWidth;
        }
      } else if (op === "cm") {
        const m = popNums(6);
        if (m) ctm = multiplyMatrix(ctm, m);
      } else if (op === "w") {
        const n = popNums(1);
        if (n) lineWidth = Math.max(0.25, n[0]);
      } else if (op === "RG" || op === "rg") {
        const vals = popNums(3);
        if (vals) {
          const color = pdfColorToHex(vals, "rgb");
          if (op === "RG") strokeColor = color;
          else fillColor = color;
        }
      } else if (op === "G" || op === "g") {
        const vals = popNums(1);
        if (vals) {
          const color = pdfColorToHex(vals, "gray");
          if (op === "G") strokeColor = color;
          else fillColor = color;
        }
      } else if (op === "K" || op === "k") {
        const vals = popNums(4);
        if (vals) {
          const color = pdfColorToHex(vals, "cmyk");
          if (op === "K") strokeColor = color;
          else fillColor = color;
        }
      } else if (op === "m") {
        const p = popNums(2);
        if (p) path.push({ type: "m", points: [transform(p[0], p[1])] });
      } else if (op === "l") {
        const p = popNums(2);
        if (p) path.push({ type: "l", points: [transform(p[0], p[1])] });
      } else if (op === "c") {
        const p = popNums(6);
        if (p) path.push({ type: "c", points: [transform(p[0], p[1]), transform(p[2], p[3]), transform(p[4], p[5])] });
      } else if (op === "v") {
        const p = popNums(4);
        if (p) path.push({ type: "c", points: [transform(p[0], p[1]), transform(p[0], p[1]), transform(p[2], p[3])] });
      } else if (op === "y") {
        const p = popNums(4);
        if (p) path.push({ type: "c", points: [transform(p[0], p[1]), transform(p[2], p[3]), transform(p[2], p[3])] });
      } else if (op === "h") {
        path.push({ type: "x", points: [] });
      } else if (op === "re") {
        const r = popNums(4);
        if (r) {
          const [x, y, w, h] = r;
          path.push({ type: "m", points: [transform(x, y)] });
          path.push({ type: "l", points: [transform(x + w, y)] });
          path.push({ type: "l", points: [transform(x + w, y + h)] });
          path.push({ type: "l", points: [transform(x, y + h)] });
          path.push({ type: "x", points: [] });
        }
      } else if (op === "S" || op === "s") {
        paintPath(true, false, op === "s");
      } else if (op === "f" || op === "f*" || op === "F") {
        paintPath(false, true, true);
      } else if (op === "B" || op === "B*" || op === "b" || op === "b*") {
        paintPath(true, true, op === "b" || op === "b*");
      } else if (op === "n") {
        path = [];
      }
      if (op !== "cm") operands.length = 0;
    }
    return shapes;
  }

  function imagePlacementFromMatrix(name, matrix, pageHeight) {
    const m = Array.isArray(matrix) ? matrix : [1, 0, 0, 1, 0, 0];
    const points = [
      { x: m[4], y: m[5] },
      { x: m[0] + m[4], y: m[1] + m[5] },
      { x: m[2] + m[4], y: m[3] + m[5] },
      { x: m[0] + m[2] + m[4], y: m[1] + m[3] + m[5] }
    ];
    const left = Math.min(...points.map((p) => p.x));
    const right = Math.max(...points.map((p) => p.x));
    const bottom = Math.min(...points.map((p) => p.y));
    const topPdf = Math.max(...points.map((p) => p.y));
    const width = Math.max(1, right - left);
    const height = Math.max(1, topPdf - bottom);
    return {
      name: String(name || ""),
      left: Math.round(left * 100) / 100,
      top: Math.round(((Number(pageHeight) || 0) - topPdf) * 100) / 100,
      width: Math.round(width * 100) / 100,
      height: Math.round(height * 100) / 100
    };
  }

  function multiplyMatrix(a, b) {
    return [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5]
    ];
  }

  async function extractPageImages(pageData, tokens) {
    if (!Array.isArray(tokens) || !tokens.length || typeof window.preparePageImageResources !== "function") return [];
    const helper = await window.preparePageImageResources(pageData, null);
    if (!helper || typeof helper.decodeXObject !== "function") return [];
    const ctmStack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    const images = [];
    const seen = new Set();
    for (const token of tokens) {
      if (!token || !token.op) continue;
      if (token.op === "q") {
        ctmStack.push(ctm.slice());
      } else if (token.op === "Q") {
        ctm = ctmStack.length ? ctmStack.pop() : [1, 0, 0, 1, 0, 0];
      } else if (token.op === "cm" && Array.isArray(token.args) && token.args.length >= 6) {
        ctm = multiplyMatrix(ctm, token.args.slice(0, 6).map(Number));
      } else if (token.op === "Do") {
        const name = token.args && token.args[0];
        if (!name) continue;
        const decoded = await helper.decodeXObject(name);
        if (!decoded || !decoded.el) continue;
        const placement = imagePlacementFromMatrix(name, ctm, Number(pageData && pageData.height) || 0);
        if (placement.width < 2 || placement.height < 2) continue;
        const key = `${decoded.key}:${placement.left}:${placement.top}:${placement.width}:${placement.height}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const dataUrl = elementToPngDataUrl(decoded.el);
        if (!dataUrl) continue;
        images.push({
          ...placement,
          sourceKey: String(decoded.key || ""),
          pixelWidth: Number(decoded.width) || 0,
          pixelHeight: Number(decoded.height) || 0,
          contentType: "image/png",
          extension: "png",
          dataUrl
        });
      }
    }
    return images;
  }

  function canvasToPngDataUrl(canvas) {
    if (!canvas || typeof canvas.toDataURL !== "function") return "";
    try {
      return canvas.toDataURL("image/png");
    } catch (_) {
      return "";
    }
  }

  function ensureEngineReady() {
    if (typeof window.renderPdfToImages === "function" && typeof window.renderPage === "function") {
      return;
    }
    if (typeof window.initPDFExplorer === "function") {
      window.initPDFExplorer();
    } else if (typeof initPDFExplorer === "function") {
      initPDFExplorer();
    }
    if (typeof window.renderPdfToImages !== "function") {
      throw new Error("KeyPDF render API did not initialize.");
    }
  }

  async function extractKeyPdfJson(file) {
    ensureEngineReady();

    const originalRenderPage = window.renderPage;
    if (typeof originalRenderPage !== "function") {
      throw new Error("KeyPDF text renderer is not loaded.");
    }

    const extractedPages = new Map();
    window.__PDF_EDIT_MODE_ENABLED = true;
    window.__PDF_RENDER_ANNOTS = false;
    window.__PDF_RENDER_HEADLESS = true;

    window.renderPage = async function renderPageAndCollect(pageData, outputContainer, viewportWrapper) {
      const previousHeadless = window.__PDF_RENDER_HEADLESS;
      window.__PDF_RENDER_HEADLESS = false;
      if (pageData && typeof pageData === "object") {
        pageData.forceEditorLayer = true;
      }
      let outcome;
      try {
        outcome = await originalRenderPage.call(this, pageData, outputContainer, viewportWrapper);
      } finally {
        window.__PDF_RENDER_HEADLESS = previousHeadless;
      }
      const pageIndex = Number(pageData && pageData.pageIndex) || 0;
      const lines = Array.isArray(outputContainer && outputContainer.__pdfTextLines)
        ? outputContainer.__pdfTextLines
        : [];
      const detectedTables = Array.isArray(outputContainer && outputContainer.__pdfDetectedTables)
        ? outputContainer.__pdfDetectedTables
        : [];
      const tables = detectedTables.concat(inferAlignedTables(lines, detectedTables));
      let ruleSegments = [];
      let vectorShapes = [];
      let images = [];
      try {
        const tokenize = typeof window.tokenize === "function" ? window.tokenize : null;
        if (tokenize && typeof window.extractPdfTableRuleSegments === "function") {
          const tokens = tokenize(pageData && pageData.content || "", pageData && pageData.contentBytes);
          ruleSegments = window.extractPdfTableRuleSegments(
            tokens,
            Number(pageData && pageData.width) || 0,
            Number(pageData && pageData.height) || 0
          ) || [];
          vectorShapes = extractVectorShapes(tokens);
        }
      } catch (err) {
        console.warn("[pdftodocx] rule extraction failed:", err);
      }
      try {
        const tokenizeImages = typeof window.tokenizeContent === "function" ? window.tokenizeContent : null;
        if (tokenizeImages && typeof window.preparePageImageResources === "function") {
          images = await extractPageImages(pageData, tokenizeImages(pageData && pageData.content || ""));
        }
      } catch (err) {
        console.warn("[pdftodocx] image extraction failed:", err);
      }
      extractedPages.set(pageIndex, {
        pageIndex,
        pageNumber: pageIndex + 1,
        width: Number(pageData && pageData.width) || 0,
        height: Number(pageData && pageData.height) || 0,
        pageBox: Array.isArray(pageData && pageData.pageBox) ? pageData.pageBox.slice() : null,
        lines: lines.map(normalizeLine),
        textboxes: normalizeTextboxes(lines),
        tables: tables.map(normalizeTable),
        ruleSegments: normalizeRuleSegments(ruleSegments, lines, Number(pageData && pageData.height) || 0),
        vectorShapes: normalizeVectorShapes(vectorShapes, lines, Number(pageData && pageData.height) || 0),
        images
      });
      return outcome;
    };

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const rendered = await window.renderPdfToImages(bytes, {
        outputScale: 1,
        format: "png"
      });
      const pages = Array.from(extractedPages.values()).sort((a, b) => a.pageIndex - b.pageIndex);
      const renderedByIndex = new Map();
      for (const page of rendered) {
        if (!page) continue;
        const dataUrl = page.dataUrl || canvasToPngDataUrl(page.canvas);
        if (!dataUrl) continue;
        renderedByIndex.set(Number(page.pageIndex) || 0, {
          contentType: "image/png",
          extension: "png",
          dataUrl,
          width: Number(page.width) || 0,
          height: Number(page.height) || 0
        });
      }
      for (const page of pages) {
        const image = renderedByIndex.get(Number(page.pageIndex) || 0);
        if (image) page.backgroundImage = image;
      }
      return {
        engine: "keypdf",
        kind: "pdf-to-docx-normalized-json",
        source: {
          name: file.name,
          size: file.size,
          type: file.type || "application/pdf"
        },
        pageCount: pages.length,
        rendered: rendered.map((page) => ({
          pageIndex: page.pageIndex,
          pageNumber: page.pageNumber,
          ok: page.ok !== false,
          width: page.width,
          height: page.height,
          error: page.error || ""
        })),
        pages
      };
    } finally {
      window.renderPage = originalRenderPage;
    }
  }

  async function convertFileToDocx(file) {
    const data = await extractKeyPdfJson(file);
    const json = JSON.stringify(data, null, 2);
    return {
      data,
      json,
      jsonBlob: new Blob([json], { type: "application/json" }),
      docxBlob: makeDocxBlob(data)
    };
  }

  window.KeyPdfDocx = {
    extractKeyPdfJson,
    makeDocxBlob,
    makeDocumentXml,
    convertFileToDocx
  };

  if (!input || !convertButton || !fileMeta || !statusList || !preview || !jsonDownload || !docxDownload) {
    return;
  }

  input.addEventListener("change", () => {
    selectedFile = input.files && input.files[0] ? input.files[0] : null;
    convertButton.disabled = !selectedFile;

    if (!selectedFile) {
      fileMeta.textContent = "No file selected";
      setStatus(["Waiting for a PDF."]);
      clearDownloads();
      preview.textContent = "No extraction yet.";
      return;
    }

    fileMeta.textContent = `${selectedFile.name} (${formatBytes(selectedFile.size)})`;
    clearDownloads();
    setStatus([
      "PDF selected.",
      "Ready to extract with KeyPDF.",
      "DOCX writer is ready."
    ]);
  });

  convertButton.addEventListener("click", async () => {
    if (!selectedFile) return;

    convertButton.disabled = true;
    clearDownloads();
    preview.textContent = "Extracting...";

    try {
      setStatus([
        "Reading PDF bytes.",
        "Rendering pages through KeyPDF.",
        "Collecting normalized text lines and tables."
      ]);
      const result = await convertFileToDocx(selectedFile);
      const data = result.data;
      const json = result.json;
      preview.textContent = json.length > 60000 ? `${json.slice(0, 60000)}\n... truncated preview ...` : json;
      const baseName = selectedFile.name.replace(/\.pdf$/i, "");
      setJsonDownload(result.jsonBlob, `${baseName}-keypdf-extract.json`);
      setDocxDownload(result.docxBlob, `${baseName}.docx`);
      setStatus([
        `Extracted ${data.pageCount} page(s).`,
        `Collected ${data.pages.reduce((sum, page) => sum + page.lines.length, 0)} text line(s).`,
        "DOCX and JSON are ready for download."
      ]);
    } catch (error) {
      console.error(error);
      preview.textContent = error && error.stack ? error.stack : String(error);
      setStatus([
        "Extraction failed.",
        error && error.message ? error.message : String(error)
      ]);
    } finally {
      convertButton.disabled = !selectedFile;
    }
  });
})();
