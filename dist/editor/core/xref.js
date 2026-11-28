"use strict";

(function() {
  function getPdfWasm() {
    const api = (typeof globalThis !== "undefined" && globalThis.__pdfWasm)
      || (typeof window !== "undefined" && window.__pdfWasm)
      || null;
    if (api && typeof api.isReady === "function" && api.isReady()) {
      return api;
    }
    return null;
  }

  function applyParsedEntries(rows, xrefEntries) {
    if (!Array.isArray(rows) || rows.length === 0) {
      return false;
    }
    for (const row of rows) {
      if (!row || !Number.isFinite(row.objNum)) {
        continue;
      }
      const existing = xrefEntries.get(row.objNum);
      if (existing) {
        const newIsLaterDirect = row.kind === "n" &&
          Number.isFinite(row.field1) &&
          existing.type === "in-use" &&
          Number.isFinite(existing.offset) &&
          row.field1 > existing.offset;
        if (!newIsLaterDirect) {
          continue;
        }
      }
      if (row.kind === "f") {
        xrefEntries.set(row.objNum, { type: "free", nextFree: row.field1, gen: row.field2 });
      } else if (row.kind === "n") {
        xrefEntries.set(row.objNum, { type: "in-use", offset: row.field1, gen: row.field2 });
      } else if (row.kind === "c") {
        xrefEntries.set(row.objNum, { type: "compressed", objStm: row.field1, index: row.field2 });
      }
    }
    return true;
  }

  function readBytes(bytes, start, length) {
    let val = 0;
    // Use multiplication instead of bitwise shift to avoid 32-bit overflow.
    for (let i = 0; i < length; i++) {
      val = val * 256 + bytes[start + i];
    }
    return val;
  }

  function parseTraditionalXref(xrefText, xrefEntries, debugInfo) {
    const wasm = getPdfWasm();
    if (wasm && typeof wasm.parseTraditionalXref === "function") {
      try {
        const rows = wasm.parseTraditionalXref(String(xrefText || ""));
        if (applyParsedEntries(rows, xrefEntries)) {
          debugInfo.push(`Parsed ${xrefEntries.size} entries from traditional xref table`);
          return;
        }
      } catch (err) {
        debugInfo.push(`WASM traditional xref parser failed: ${err && err.message ? err.message : err}`);
      }
    }
    const lines = String(xrefText || "").split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i].trim();
      if (line === "xref") {
        i++;
        continue;
      }
      const subsectionMatch = line.match(/^(\d+)\s+(\d+)$/);
      if (subsectionMatch) {
        const firstObj = parseInt(subsectionMatch[1], 10);
        const numObjs = parseInt(subsectionMatch[2], 10);
        for (let j = 0; j < numObjs; j++) {
          i++;
          const entryLine = lines[i] && lines[i].trim();
          if (!entryLine) {
            continue;
          }
          const entryMatch = entryLine.match(/^(\d{10}) (\d{5}) ([fn])$/);
          if (entryMatch) {
            const offset = parseInt(entryMatch[1], 10);
            const gen = parseInt(entryMatch[2], 10);
            const status = entryMatch[3];
            const objNum = firstObj + j;
            // Later incremental updates can redefine an object at a higher offset.
            const existing = xrefEntries.get(objNum);
            const shouldStore = !existing ||
              (status === "n" && existing.type === "in-use" && Number.isFinite(existing.offset) && offset > existing.offset);
            if (shouldStore) {
              if (status === "f") {
                xrefEntries.set(objNum, { type: "free", nextFree: offset, gen });
              } else if (status === "n") {
                xrefEntries.set(objNum, { type: "in-use", offset, gen });
              }
            }
          }
        }
      }
      i++;
    }
    debugInfo.push(`Parsed ${xrefEntries.size} entries from traditional xref table`);
  }

  function parseXrefStream(xrefStreamObj, xrefEntries, debugInfo) {
    function parseDecodeParmsNumber(dict, name) {
      const re = new RegExp("\\/" + name + "\\s+(-?\\d+)");
      const match = String(dict || "").match(re);
      return match ? parseInt(match[1], 10) : NaN;
    }

    function undoPngPredictor(bytes, columns, colors = 1, bitsPerComponent = 8) {
      const rowLength = Math.max(1, Number(columns) || 1);
      const bpp = Math.max(1, Math.ceil((Math.max(1, colors) * Math.max(1, bitsPerComponent)) / 8));
      const out = [];
      let pos = 0;
      let prev = new Uint8Array(rowLength);
      while (pos < bytes.length) {
        const filter = bytes[pos++];
        const row = bytes.subarray(pos, Math.min(pos + rowLength, bytes.length));
        pos += row.length;
        const decoded = new Uint8Array(row.length);
        for (let i = 0; i < row.length; i++) {
          const left = i >= bpp ? decoded[i - bpp] : 0;
          const up = i < prev.length ? prev[i] : 0;
          const upLeft = i >= bpp && (i - bpp) < prev.length ? prev[i - bpp] : 0;
          let value = row[i];
          if (filter === 1) {
            value = (value + left) & 255;
          } else if (filter === 2) {
            value = (value + up) & 255;
          } else if (filter === 3) {
            value = (value + Math.floor((left + up) / 2)) & 255;
          } else if (filter === 4) {
            const p = left + up - upLeft;
            const pa = Math.abs(p - left);
            const pb = Math.abs(p - up);
            const pc = Math.abs(p - upLeft);
            value = (value + (pa <= pb && pa <= pc ? left : (pb <= pc ? up : upLeft))) & 255;
          }
          decoded[i] = value;
          out.push(value);
        }
        prev = decoded.length === rowLength ? decoded : (() => {
          const padded = new Uint8Array(rowLength);
          padded.set(decoded);
          return padded;
        })();
      }
      return new Uint8Array(out);
    }

    function decodedStringToBytes(str) {
      const data = new Uint8Array(str.length);
      for (let i = 0; i < str.length; i++) {
        data[i] = str.charCodeAt(i) & 255;
      }
      return data;
    }

    function getXrefStreamBytes() {
      let data = xrefStreamObj._decodedBytes instanceof Uint8Array
        ? xrefStreamObj._decodedBytes
        : decodedStringToBytes(String(xrefStreamObj.decoded || ""));
      const dict = String(xrefStreamObj.dict || "");
      const predictor = parseDecodeParmsNumber(dict, "Predictor");
      if (Number.isFinite(predictor) && predictor >= 10) {
        const wMatch = dict.match(/\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/);
        const entrySize = wMatch ? wMatch.slice(1, 4).map(Number).reduce((sum, n) => sum + n, 0) : 0;
        const columns = parseDecodeParmsNumber(dict, "Columns") || entrySize || 1;
        const colors = parseDecodeParmsNumber(dict, "Colors") || 1;
        const bitsPerComponent = parseDecodeParmsNumber(dict, "BitsPerComponent") || 8;
        const wasm = getPdfWasm();
        if (wasm && typeof wasm.applyPngPredictor === "function") {
          try {
            data = wasm.applyPngPredictor(data, columns, colors, bitsPerComponent);
          } catch (_) {
            data = undoPngPredictor(data, columns, colors, bitsPerComponent);
          }
        } else {
          data = undoPngPredictor(data, columns, colors, bitsPerComponent);
        }
        debugInfo.push(`Applied PNG predictor ${predictor} to XRef stream ${xrefStreamObj.num} ${xrefStreamObj.gen}`);
      }
      return data;
    }

    const wasm = getPdfWasm();
    if (wasm && typeof wasm.parseXrefStream === "function" && xrefStreamObj && xrefStreamObj.decoded) {
      try {
        const data = getXrefStreamBytes();
        const rows = wasm.parseXrefStream(String(xrefStreamObj.dict || ""), data);
        if (applyParsedEntries(rows, xrefEntries)) {
          debugInfo.push(
            `Parsed ${xrefEntries.size} entries from XRef stream ${xrefStreamObj.num} ${xrefStreamObj.gen}`
          );
          return;
        }
      } catch (err) {
        debugInfo.push(`WASM xref stream parser failed: ${err && err.message ? err.message : err}`);
      }
    }
    if (!xrefStreamObj.decoded) {
      debugInfo.push(
        `Cannot parse XRef stream ${xrefStreamObj.num} ${xrefStreamObj.gen}: not decoded.`
      );
      return;
    }
    const dict = xrefStreamObj.dict || "";
    const wMatch = dict.match(/\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/);
    const indexMatch = dict.match(/\/Index\s*\[([^]]*)\]/);
    const sizeMatch = dict.match(/\/Size\s+(\d+)/);
    if (!wMatch) {
      debugInfo.push(
        `XRef stream ${xrefStreamObj.num} ${xrefStreamObj.gen} missing /W field.`
      );
      return;
    }
    const W = wMatch.slice(1, 4).map(Number);
    const Index = indexMatch
      ? indexMatch[1].trim().split(/\s+/).map(Number).filter(n => !isNaN(n))
      : [0, sizeMatch ? parseInt(sizeMatch[1], 10) : 0];
    const data = getXrefStreamBytes();
    const w0 = W[0];
    const w1 = W[1];
    const w2 = W[2];
    const entrySize = w0 + w1 + w2;
    let byteIdx = 0;
    for (let i = 0; i < Index.length; i += 2) {
      const startObj = Index[i];
      const count = Index[i + 1];
      for (let j = 0; j < count; j++) {
        if (byteIdx + entrySize > data.length) {
          break;
        }
        const type = w0 ? readBytes(data, byteIdx, w0) : 1;
        const field1 = readBytes(data, byteIdx + w0, w1);
        const field2 = readBytes(data, byteIdx + w0 + w1, w2);
        byteIdx += entrySize;
        const objNum = startObj + j;
        // Later incremental updates can redefine an object at a higher offset.
        const existing = xrefEntries.get(objNum);
        const shouldStore = !existing ||
          (type === 1 && existing.type === "in-use" && Number.isFinite(existing.offset) && field1 > existing.offset);
        if (shouldStore) {
          if (type === 0) {
            xrefEntries.set(objNum, { type: "free", nextFree: field1, gen: field2 });
          } else if (type === 1) {
            xrefEntries.set(objNum, { type: "in-use", offset: field1, gen: field2 });
          } else if (type === 2) {
            xrefEntries.set(objNum, { type: "compressed", objStm: field1, index: field2 });
          }
        }
      }
    }
    debugInfo.push(
      `Parsed ${xrefEntries.size} entries from XRef stream ${xrefStreamObj.num} ${xrefStreamObj.gen}`
    );
  }

  const api = { readBytes, parseTraditionalXref, parseXrefStream };
  if (typeof window !== "undefined") {
    window.__pdfXrefUtils = api;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.__pdfXrefUtils = api;
  }
})();
