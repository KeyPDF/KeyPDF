(function() {
  'use strict';

  function isDarkGray(data, offset) {
    const alpha = data[offset + 3];
    if (alpha < 32) return false;
    const r = data[offset];
    const g = data[offset + 1];
    const b = data[offset + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const gray = (r + g + b) / 3;
    return gray < 150 && (max - min) < 85;
  }

  function mergeLineRuns(lines, maxGap) {
    const out = [];
    let group = null;
    for (const line of lines) {
      if (!group || line.pos - group.end > maxGap) {
        if (group) out.push(Math.round(group.sum / group.weight));
        group = { end: line.pos, sum: line.pos * line.weight, weight: line.weight };
      } else {
        group.end = line.pos;
        group.sum += line.pos * line.weight;
        group.weight += line.weight;
      }
    }
    if (group) out.push(Math.round(group.sum / group.weight));
    return out;
  }

  function scanHorizontalLines(data, width, height) {
    const minRun = Math.max(64, Math.round(width * 0.14));
    const raw = [];
    for (let y = 0; y < height; y++) {
      let run = 0;
      let best = 0;
      for (let x = 0; x < width; x++) {
        if (isDarkGray(data, (y * width + x) * 4)) {
          run++;
          if (run > best) best = run;
        } else {
          run = 0;
        }
      }
      if (best >= minRun) raw.push({ pos: y, weight: best });
    }
    return mergeLineRuns(raw, 3);
  }

  function scanVerticalLines(data, width, height) {
    const minRun = Math.max(64, Math.round(height * 0.12));
    const raw = [];
    for (let x = 0; x < width; x++) {
      let run = 0;
      let best = 0;
      for (let y = 0; y < height; y++) {
        if (isDarkGray(data, (y * width + x) * 4)) {
          run++;
          if (run > best) best = run;
        } else {
          run = 0;
        }
      }
      if (best >= minRun) raw.push({ pos: x, weight: best });
    }
    return mergeLineRuns(raw, 3);
  }

  function darkCoverage(data, width, height, x0, y0, x1, y1) {
    const steps = Math.max(1, Math.round(Math.hypot(x1 - x0, y1 - y0)));
    let hits = 0;
    for (let i = 0; i <= steps; i++) {
      const x = Math.max(0, Math.min(width - 1, Math.round(x0 + (x1 - x0) * i / steps)));
      const y = Math.max(0, Math.min(height - 1, Math.round(y0 + (y1 - y0) * i / steps)));
      if (isDarkGray(data, (y * width + x) * 4)) hits++;
    }
    return hits / (steps + 1);
  }

  function hasRule(data, width, height, x0, y0, x1, y1) {
    return darkCoverage(data, width, height, x0, y0, x1, y1) >= 0.35;
  }

  function connectedLineComponents(hLines, vLines, data, width, height) {
    const cells = [];
    for (let row = 0; row < hLines.length - 1; row++) {
      const top = hLines[row];
      const bottom = hLines[row + 1];
      if (bottom - top < 8) continue;
      for (let col = 0; col < vLines.length - 1; col++) {
        const left = vLines[col];
        const right = vLines[col + 1];
        if (right - left < 8) continue;
        const topOk = hasRule(data, width, height, left, top, right, top);
        const bottomOk = hasRule(data, width, height, left, bottom, right, bottom);
        const leftOk = hasRule(data, width, height, left, top, left, bottom);
        const rightOk = hasRule(data, width, height, right, top, right, bottom);
        if (topOk && bottomOk && leftOk && rightOk) {
          cells.push({
            left,
            top,
            width: right - left,
            height: bottom - top,
            row,
            col,
            source: 'graphics-grid'
          });
        }
      }
    }
    return cells;
  }

  function removeNoiseCells(cells, pageWidth, pageHeight) {
    const pageArea = Math.max(1, pageWidth * pageHeight);
    return cells.filter((cell) => {
      const area = cell.width * cell.height;
      return cell.width >= 8 &&
        cell.height >= 8 &&
        area >= pageArea * 0.00025 &&
        area <= pageArea * 0.55;
    }).sort((a, b) => (a.top - b.top) || (a.left - b.left));
  }

  function eraseRects(ctx, width, height, rects) {
    if (!Array.isArray(rects) || !rects.length) return;
    ctx.save();
    ctx.fillStyle = '#fff';
    rects.forEach((rect) => {
      if (!rect) return;
      const left = Math.max(0, Math.floor(Number(rect.left) || 0));
      const top = Math.max(0, Math.floor(Number(rect.top) || 0));
      const right = Math.min(width, Math.ceil(left + (Number(rect.width) || 0)));
      const bottom = Math.min(height, Math.ceil(top + (Number(rect.height) || 0)));
      if (right > left && bottom > top) ctx.fillRect(left, top, right - left, bottom - top);
    });
    ctx.restore();
  }

  function grayscaleImage(image) {
    const data = image.data;
    for (let i = 0; i < data.length; i += 4) {
      const y = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
      data[i] = y;
      data[i + 1] = y;
      data[i + 2] = y;
    }
    return image;
  }

  function prepareCanvas(canvas, options) {
    const width = Math.max(1, canvas.width || 0);
    const height = Math.max(1, canvas.height || 0);
    const work = document.createElement('canvas');
    work.width = width;
    work.height = height;
    const ctx = work.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(canvas, 0, 0);
    eraseRects(ctx, width, height, options && options.excludeRects);
    try {
      const img = grayscaleImage(ctx.getImageData(0, 0, width, height));
      ctx.putImageData(img, 0, 0);
    } catch (_) {
      return null;
    }
    return work;
  }

  function findGraphicCrops(data, width, height) {
    const step = 2;
    const gw = Math.ceil(width / step);
    const gh = Math.ceil(height / step);
    const marked = new Uint8Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        let hit = false;
        for (let yy = gy * step; yy < Math.min(height, gy * step + step) && !hit; yy++) {
          for (let xx = gx * step; xx < Math.min(width, gx * step + step); xx++) {
            if (isDarkGray(data, (yy * width + xx) * 4)) { hit = true; break; }
          }
        }
        if (hit) marked[gy * gw + gx] = 1;
      }
    }
    const seen = new Uint8Array(marked.length);
    const crops = [];
    const minArea = Math.max(80, width * height * 0.00003);
    const queue = [];
    for (let i = 0; i < marked.length; i++) {
      if (!marked[i] || seen[i]) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      let count = 0;
      seen[i] = 1;
      queue.length = 0;
      queue.push(i);
      while (queue.length) {
        const cur = queue.pop();
        const x = cur % gw;
        const y = (cur / gw) | 0;
        count++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            const ni = ny * gw + nx;
            if (!marked[ni] || seen[ni]) continue;
            seen[ni] = 1;
            queue.push(ni);
          }
        }
      }
      const left = Math.max(0, minX * step - 3);
      const top = Math.max(0, minY * step - 3);
      const right = Math.min(width, (maxX + 1) * step + 3);
      const bottom = Math.min(height, (maxY + 1) * step + 3);
      const cropArea = (right - left) * (bottom - top);
      if (count * step * step >= minArea && cropArea >= minArea) {
        crops.push({ left, top, width: right - left, height: bottom - top });
      }
    }
    return crops.sort((a, b) => (b.width * b.height) - (a.width * a.height)).slice(0, 80);
  }

  function scanCanvasForTables(canvas, offsetLeft, offsetTop) {
    const width = Math.max(1, canvas.width || 0);
    const height = Math.max(1, canvas.height || 0);
    if (width < 80 || height < 80) return { tables: [] };
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { tables: [] };
    let image;
    try {
      image = ctx.getImageData(0, 0, width, height);
    } catch (err) {
      return { tables: [] };
    }

    const hLines = scanHorizontalLines(image.data, width, height);
    const vLines = scanVerticalLines(image.data, width, height);
    if (hLines.length < 2 || vLines.length < 2) return { tables: [] };

    const cells = removeNoiseCells(
      connectedLineComponents(hLines, vLines, image.data, width, height),
      width,
      height
    );
    const rows = new Set(cells.map((cell) => cell.row)).size;
    const cols = new Set(cells.map((cell) => cell.col)).size;
    if (cells.length < 4 || rows < 2 || cols < 2) return { tables: [] };
    cells.forEach((cell) => {
      cell.left += offsetLeft || 0;
      cell.top += offsetTop || 0;
    });
    return { tables: [{ cells, structure: 'graphics-grid', confidence: 0.84 }] };
  }

  function median(values) {
    const xs = (values || []).filter(Number.isFinite).sort((a, b) => a - b);
    if (!xs.length) return 0;
    const mid = Math.floor(xs.length / 2);
    return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) * 0.5;
  }

  function clusterByPosition(items, posFn, tolerance) {
    const sorted = (items || []).slice().sort((a, b) => posFn(a) - posFn(b));
    const clusters = [];
    let cur = null;
    sorted.forEach((item) => {
      const pos = posFn(item);
      if (!Number.isFinite(pos)) return;
      if (!cur || Math.abs(pos - cur.positions[cur.positions.length - 1]) > tolerance) {
        if (cur) clusters.push(cur);
        cur = { items: [item], positions: [pos] };
      } else {
        cur.items.push(item);
        cur.positions.push(pos);
      }
    });
    if (cur) clusters.push(cur);
    return clusters.map((cluster) => ({
      pos: median(cluster.positions),
      items: cluster.items
    }));
  }

  function mergeSpans(spans, gapTolerance) {
    const sorted = (spans || [])
      .filter((span) => span && Number.isFinite(span[0]) && Number.isFinite(span[1]) && span[1] > span[0])
      .sort((a, b) => a[0] - b[0]);
    const out = [];
    sorted.forEach((span) => {
      const last = out[out.length - 1];
      if (!last || span[0] > last[1] + gapTolerance) {
        out.push([span[0], span[1]]);
      } else if (span[1] > last[1]) {
        last[1] = span[1];
      }
    });
    return out;
  }

  function spanCoverage(spans, start, end, tolerance) {
    if (!(end > start)) return 0;
    const merged = mergeSpans((spans || []).map((span) => [
      Math.max(start, span[0] - tolerance),
      Math.min(end, span[1] + tolerance)
    ]), tolerance);
    let covered = 0;
    merged.forEach((span) => {
      covered += Math.max(0, span[1] - span[0]);
    });
    return covered / Math.max(1, end - start);
  }

  function tableBounds(table) {
    const cells = Array.isArray(table && table.cells) ? table.cells : [];
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    cells.forEach((cell) => {
      if (!cell) return;
      const x0 = Number(cell.left);
      const y0 = Number(cell.top);
      const w = Number(cell.width);
      const h = Number(cell.height);
      if (![x0, y0, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return;
      left = Math.min(left, x0);
      top = Math.min(top, y0);
      right = Math.max(right, x0 + w);
      bottom = Math.max(bottom, y0 + h);
    });
    if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) {
      return null;
    }
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  }

  function overlapRatio(a, b) {
    const ab = tableBounds(a);
    const bb = tableBounds(b);
    if (!ab || !bb) return 0;
    const left = Math.max(ab.left, bb.left);
    const top = Math.max(ab.top, bb.top);
    const right = Math.min(ab.right, bb.right);
    const bottom = Math.min(ab.bottom, bb.bottom);
    const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
    if (!intersection) return 0;
    const aArea = ab.width * ab.height;
    const bArea = bb.width * bb.height;
    return intersection / Math.max(1, Math.min(aArea, bArea));
  }

  function dedupeTables(tables) {
    const ranked = (tables || [])
      .filter((table) => table && Array.isArray(table.cells) && table.cells.length)
      .slice()
      .sort((a, b) => {
        const ac = Number(a.confidence) || 0;
        const bc = Number(b.confidence) || 0;
        if (bc !== ac) return bc - ac;
        return (b.cells.length - a.cells.length);
      });
    const kept = [];
    ranked.forEach((table) => {
      if (kept.some((other) => overlapRatio(table, other) > 0.72)) return;
      kept.push(table);
    });
    return kept.sort((a, b) => {
      const ab = tableBounds(a) || { top: 0, left: 0 };
      const bb = tableBounds(b) || { top: 0, left: 0 };
      return (ab.top - bb.top) || (ab.left - bb.left);
    });
  }

  function connectedCellGroups(cells) {
    const byKey = new Map();
    cells.forEach((cell, index) => byKey.set(`${cell.row}:${cell.col}`, index));
    const seen = new Set();
    const groups = [];
    cells.forEach((_cell, index) => {
      if (seen.has(index)) return;
      const queue = [index];
      const group = [];
      seen.add(index);
      while (queue.length) {
        const current = queue.pop();
        const cell = cells[current];
        group.push(cell);
        [[0, -1], [0, 1], [-1, 0], [1, 0]].forEach(([dr, dc]) => {
          const nextIndex = byKey.get(`${cell.row + dr}:${cell.col + dc}`);
          if (nextIndex == null || seen.has(nextIndex)) return;
          seen.add(nextIndex);
          queue.push(nextIndex);
        });
      }
      groups.push(group);
    });
    return groups;
  }

  function recognizeVectorTables(options, canvasWidth, canvasHeight) {
    const segments = Array.isArray(options && options.ruleSegments) ? options.ruleSegments : [];
    const pageWidth = Number(options && options.pageWidth) || canvasWidth;
    const pageHeight = Number(options && options.pageHeight) || canvasHeight;
    if (!segments.length || !(pageWidth > 0) || !(pageHeight > 0)) return [];
    const sx = canvasWidth / pageWidth;
    const sy = canvasHeight / pageHeight;
    const hRaw = [];
    const vRaw = [];
    segments.forEach((seg) => {
      if (!seg) return;
      const x1 = Number(seg.x1) * sx;
      const x2 = Number(seg.x2) * sx;
      const y1 = Number(seg.y1) * sy;
      const y2 = Number(seg.y2) * sy;
      if (![x1, x2, y1, y2].every(Number.isFinite)) return;
      const dx = Math.abs(x2 - x1);
      const dy = Math.abs(y2 - y1);
      if (dx >= Math.max(12, canvasWidth * 0.025) && dy <= Math.max(2, canvasHeight * 0.0025)) {
        hRaw.push({ y: (y1 + y2) * 0.5, x1: Math.min(x1, x2), x2: Math.max(x1, x2) });
      } else if (dy >= Math.max(10, canvasHeight * 0.015) && dx <= Math.max(2, canvasWidth * 0.0025)) {
        vRaw.push({ x: (x1 + x2) * 0.5, y1: Math.min(y1, y2), y2: Math.max(y1, y2) });
      }
    });
    if (hRaw.length < 2 || vRaw.length < 2) return [];
    const snapTol = Math.max(2, Math.min(canvasWidth, canvasHeight) * 0.003);
    const joinTol = Math.max(4, Math.min(canvasWidth, canvasHeight) * 0.006);
    const hLines = [];
    clusterByPosition(hRaw, (h) => h.y, snapTol).forEach((cluster) => {
      mergeSpans(cluster.items.map((h) => [h.x1, h.x2]), joinTol).forEach((span) => {
        hLines.push({ y: cluster.pos, x1: span[0], x2: span[1] });
      });
    });
    const vLines = [];
    clusterByPosition(vRaw, (v) => v.x, snapTol).forEach((cluster) => {
      mergeSpans(cluster.items.map((v) => [v.y1, v.y2]), joinTol).forEach((span) => {
        vLines.push({ x: cluster.pos, y1: span[0], y2: span[1] });
      });
    });
    const xs = Array.from(new Set(vLines.map((v) => Math.round(v.x)))).sort((a, b) => a - b);
    const ys = Array.from(new Set(hLines.map((h) => Math.round(h.y)))).sort((a, b) => a - b);
    if (xs.length < 2 || ys.length < 2) return [];
    const cells = [];
    const coverageNeeded = 0.52;
    for (let row = 0; row < ys.length - 1; row++) {
      const top = ys[row], bottom = ys[row + 1];
      if (bottom - top < Math.max(5, canvasHeight * 0.004)) continue;
      for (let col = 0; col < xs.length - 1; col++) {
        const left = xs[col], right = xs[col + 1];
        if (right - left < Math.max(5, canvasWidth * 0.004)) continue;
        const topCoverage = spanCoverage(hLines.filter((h) => Math.abs(h.y - top) <= snapTol).map((h) => [h.x1, h.x2]), left, right, snapTol);
        const bottomCoverage = spanCoverage(hLines.filter((h) => Math.abs(h.y - bottom) <= snapTol).map((h) => [h.x1, h.x2]), left, right, snapTol);
        const leftCoverage = spanCoverage(vLines.filter((v) => Math.abs(v.x - left) <= snapTol).map((v) => [v.y1, v.y2]), top, bottom, snapTol);
        const rightCoverage = spanCoverage(vLines.filter((v) => Math.abs(v.x - right) <= snapTol).map((v) => [v.y1, v.y2]), top, bottom, snapTol);
        if (topCoverage >= coverageNeeded && bottomCoverage >= coverageNeeded && leftCoverage >= coverageNeeded && rightCoverage >= coverageNeeded) {
          cells.push({
            left,
            top,
            width: right - left,
            height: bottom - top,
            row,
            col,
            source: 'vector-grid'
          });
        }
      }
    }
    const cleanCells = removeNoiseCells(cells, canvasWidth, canvasHeight);
    const tables = [];
    connectedCellGroups(cleanCells).forEach((group, tableIndex) => {
      const rows = new Set(group.map((cell) => cell.row)).size;
      const cols = new Set(group.map((cell) => cell.col)).size;
      if (group.length < 2 || (rows < 2 && cols < 2)) return;
      tables.push({
        cells: group.sort((a, b) => (a.top - b.top) || (a.left - b.left)),
        structure: 'vector-grid',
        confidence: 0.98,
        tableIndex
      });
    });
    return tables;
  }

  function normalizeStructuredTables(options, canvasWidth, canvasHeight) {
    const input = Array.isArray(options && options.structuredTables) ? options.structuredTables : [];
    if (!input.length) return [];
    const pageWidth = Number(options && options.pageWidth) || canvasWidth;
    const pageHeight = Number(options && options.pageHeight) || canvasHeight;
    const sx = canvasWidth / Math.max(1, pageWidth);
    const sy = canvasHeight / Math.max(1, pageHeight);
    const out = [];
    input.forEach((table, tableIndex) => {
      if (!table) return;
      const cells = [];
      const rawCells = Array.isArray(table.cells) ? table.cells : [];
      rawCells.forEach((cell) => {
        if (!cell) return;
        let bounds = null;
        if (Array.isArray(table.columnXs) && Array.isArray(table.columnRights) &&
            Array.isArray(table.rowYs) && Array.isArray(table.rowBottoms)) {
          const row = Number(cell.row);
          const col = Number(cell.col);
          if (Number.isFinite(row) && Number.isFinite(col)) {
            const left = Number(table.columnXs[col]);
            const right = Number(table.columnRights[col]);
            const top = Number(table.rowYs[row]);
            const bottom = Number(table.rowBottoms[row]);
            if ([left, right, top, bottom].every(Number.isFinite)) {
              bounds = { left, top, width: right - left, height: bottom - top };
            }
          }
        }
        if (!bounds) bounds = cell.bounds || null;
        if (!bounds) return;
        const left = Number(bounds.left);
        const top = Number(bounds.top);
        const width = Number(bounds.width);
        const height = Number(bounds.height);
        if (![left, top, width, height].every(Number.isFinite) || width <= 1 || height <= 1) return;
        cells.push({
          left: left * sx,
          top: top * sy,
          width: width * sx,
          height: height * sy,
          row: Number(cell.row) || 0,
          col: Number(cell.col) || 0,
          source: 'text-grid'
        });
      });
      if (cells.length >= 2) {
        out.push({
          cells,
          structure: 'text-grid',
          confidence: Number(table.confidence) || Number(table.__confidence) || 0.72,
          tableIndex
        });
      }
    });
    return out;
  }

  function recognize(canvas, options) {
    const work = prepareCanvas(canvas, options || {});
    if (!work) return { tables: [] };
    const width = work.width;
    const height = work.height;
    const vectorTables = recognizeVectorTables(options || {}, width, height);
    const ctx = work.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { tables: [] };
    let image;
    try {
      image = ctx.getImageData(0, 0, width, height);
    } catch (_) {
      return { tables: [] };
    }
    const crops = findGraphicCrops(image.data, width, height);
    const rasterTables = [];
    crops.forEach((crop) => {
      if (crop.width < 80 || crop.height < 80) return;
      const cv = document.createElement('canvas');
      cv.width = crop.width;
      cv.height = crop.height;
      const cctx = cv.getContext('2d', { willReadFrequently: true });
      if (!cctx) return;
      cctx.drawImage(work, crop.left, crop.top, crop.width, crop.height, 0, 0, crop.width, crop.height);
      const result = scanCanvasForTables(cv, crop.left, crop.top);
      if (result.tables && result.tables.length) rasterTables.push.apply(rasterTables, result.tables);
    });
    if (!rasterTables.length) {
      const fallback = scanCanvasForTables(work, 0, 0);
      if (fallback.tables && fallback.tables.length) rasterTables.push.apply(rasterTables, fallback.tables);
    }
    const structuredTables = normalizeStructuredTables(options || {}, width, height);
    const tables = dedupeTables(vectorTables.concat(rasterTables, structuredTables));
    return {
      tables,
      debug: {
        graphicsCrops: crops.length,
        vectorTables: vectorTables.length,
        rasterTables: rasterTables.length,
        structuredTables: structuredTables.length
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Presence-only detection: decide "is this region a table?" without resolving
  // rows/columns/cells. Far more tolerant of unclosed cells than recognize():
  // it only asks whether a grid-like crossing structure of ruled lines exists.
  // ---------------------------------------------------------------------------

  function buildVectorLines(options, canvasWidth, canvasHeight) {
    const segments = Array.isArray(options && options.ruleSegments) ? options.ruleSegments : [];
    const pageWidth = Number(options && options.pageWidth) || canvasWidth;
    const pageHeight = Number(options && options.pageHeight) || canvasHeight;
    if (!segments.length || !(pageWidth > 0) || !(pageHeight > 0)) return { hLines: [], vLines: [] };
    const sx = canvasWidth / pageWidth;
    const sy = canvasHeight / pageHeight;
    const hRaw = [];
    const vRaw = [];
    segments.forEach((seg) => {
      if (!seg) return;
      const x1 = Number(seg.x1) * sx;
      const x2 = Number(seg.x2) * sx;
      const y1 = Number(seg.y1) * sy;
      const y2 = Number(seg.y2) * sy;
      if (![x1, x2, y1, y2].every(Number.isFinite)) return;
      const dx = Math.abs(x2 - x1);
      const dy = Math.abs(y2 - y1);
      if (dx >= Math.max(12, canvasWidth * 0.025) && dy <= Math.max(2, canvasHeight * 0.0025)) {
        hRaw.push({ y: (y1 + y2) * 0.5, x1: Math.min(x1, x2), x2: Math.max(x1, x2) });
      } else if (dy >= Math.max(10, canvasHeight * 0.015) && dx <= Math.max(2, canvasWidth * 0.0025)) {
        vRaw.push({ x: (x1 + x2) * 0.5, y1: Math.min(y1, y2), y2: Math.max(y1, y2) });
      }
    });
    const snapTol = Math.max(2, Math.min(canvasWidth, canvasHeight) * 0.003);
    const joinTol = Math.max(4, Math.min(canvasWidth, canvasHeight) * 0.006);
    const hLines = [];
    clusterByPosition(hRaw, (h) => h.y, snapTol).forEach((cluster) => {
      mergeSpans(cluster.items.map((h) => [h.x1, h.x2]), joinTol).forEach((span) => {
        hLines.push({ y: cluster.pos, x1: span[0], x2: span[1] });
      });
    });
    const vLines = [];
    clusterByPosition(vRaw, (v) => v.x, snapTol).forEach((cluster) => {
      mergeSpans(cluster.items.map((v) => [v.y1, v.y2]), joinTol).forEach((span) => {
        vLines.push({ x: cluster.pos, y1: span[0], y2: span[1] });
      });
    });
    return { hLines, vLines, snapTol };
  }

  // Count intersections between horizontal and vertical lines and return the
  // bounding box of the crossing points plus how many distinct lines took part.
  function gridCrossings(hLines, vLines, tol) {
    let crossings = 0;
    const usedH = new Set();
    const usedV = new Set();
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (let hi = 0; hi < hLines.length; hi++) {
      const h = hLines[hi];
      for (let vi = 0; vi < vLines.length; vi++) {
        const v = vLines[vi];
        if (v.x >= h.x1 - tol && v.x <= h.x2 + tol && h.y >= v.y1 - tol && h.y <= v.y2 + tol) {
          crossings++;
          usedH.add(hi);
          usedV.add(vi);
          if (v.x < left) left = v.x;
          if (v.x > right) right = v.x;
          if (h.y < top) top = h.y;
          if (h.y > bottom) bottom = h.y;
        }
      }
    }
    if (!crossings) return null;
    return {
      crossings,
      distinctH: usedH.size,
      distinctV: usedV.size,
      bounds: { left, top, width: right - left, height: bottom - top }
    };
  }

  // A grid is a table if it has at least a 2x2 arrangement of lines AND is
  // subdivided on at least one axis (3+ parallel lines), so a lone rectangular
  // frame (figure/photo/form box) is not mistaken for a table.
  function scoreGridPresence(grid, canvasWidth, canvasHeight) {
    if (!grid) return null;
    const { crossings, distinctH, distinctV, bounds } = grid;
    if (distinctH < 2 || distinctV < 2) return null;
    if (distinctH < 3 && distinctV < 3) return null; // just a frame, not subdivided
    if (crossings < 5) return null;
    if (!(bounds.width > 4) || !(bounds.height > 4)) return null;
    const possible = distinctH * distinctV;
    const density = possible > 0 ? crossings / possible : 0;
    if (density < 0.45) return null; // sparse/accidental alignment
    // Full-page frame with no real interior subdivision -> not a table.
    const coversPage = bounds.width >= canvasWidth * 0.9 && bounds.height >= canvasHeight * 0.9;
    if (coversPage && distinctH < 3 && distinctV < 3) return null;
    const lineBonus = Math.min(0.2, (distinctH + distinctV - 4) * 0.03);
    const confidence = Math.min(0.97, 0.55 + density * 0.25 + lineBonus);
    return { bounds: Object.assign({}, bounds), confidence };
  }

  function otsuThreshold(data, width, height) {
    const hist = new Array(256).fill(0);
    const total = width * height;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 32) continue;
      hist[data[i]]++; // grayscale: r==g==b
    }
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, maxVar = -1, threshold = 150;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) { maxVar = between; threshold = t; }
    }
    // Clamp: rules are darker than paper; never treat near-white as ink.
    return Math.max(60, Math.min(threshold, 205));
  }

  function scanRunLines(mask, width, height, axis) {
    const out = [];
    if (axis === 'h') {
      const minRun = Math.max(48, Math.round(width * 0.1));
      for (let y = 0; y < height; y++) {
        let run = 0, best = 0;
        for (let x = 0; x < width; x++) {
          if (mask[y * width + x]) { run++; if (run > best) best = run; } else run = 0;
        }
        if (best >= minRun) out.push({ pos: y, weight: best });
      }
    } else {
      const minRun = Math.max(48, Math.round(height * 0.08));
      for (let x = 0; x < width; x++) {
        let run = 0, best = 0;
        for (let y = 0; y < height; y++) {
          if (mask[y * width + x]) { run++; if (run > best) best = run; } else run = 0;
        }
        if (best >= minRun) out.push({ pos: x, weight: best });
      }
    }
    return mergeLineRuns(out, 3);
  }

  function rasterPresence(work) {
    const width = work.width;
    const height = work.height;
    if (width < 80 || height < 80) return null;
    const ctx = work.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    let image;
    try { image = ctx.getImageData(0, 0, width, height); } catch (_) { return null; }
    const data = image.data;
    const threshold = otsuThreshold(data, width, height);
    const mask = new Uint8Array(width * height);
    for (let p = 0, i = 0; i < data.length; i += 4, p++) {
      mask[p] = (data[i + 3] >= 32 && data[i] < threshold) ? 1 : 0;
    }
    const hPos = scanRunLines(mask, width, height, 'h');
    const vPos = scanRunLines(mask, width, height, 'v');
    if (hPos.length < 2 || vPos.length < 2) return null;
    const hLines = hPos.map((y) => ({ y, x1: 0, x2: width }));
    const vLines = vPos.map((x) => ({ x, y1: 0, y2: height }));
    // Only count a crossing where the rendered pixels actually intersect.
    const tol = Math.max(2, Math.round(Math.min(width, height) * 0.004));
    const realH = [];
    const realV = [];
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity, crossings = 0;
    hLines.forEach((h, hi) => {
      vLines.forEach((v, vi) => {
        let hit = false;
        for (let dy = -tol; dy <= tol && !hit; dy++) {
          for (let dx = -tol; dx <= tol; dx++) {
            const yy = h.y + dy, xx = v.x + dx;
            if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
            if (mask[yy * width + xx]) { hit = true; break; }
          }
        }
        if (hit) {
          crossings++;
          realH[hi] = true;
          realV[vi] = true;
          if (v.x < left) left = v.x;
          if (v.x > right) right = v.x;
          if (h.y < top) top = h.y;
          if (h.y > bottom) bottom = h.y;
        }
      });
    });
    if (!crossings) return null;
    const grid = {
      crossings,
      distinctH: realH.filter(Boolean).length,
      distinctV: realV.filter(Boolean).length,
      bounds: { left, top, width: right - left, height: bottom - top }
    };
    const scored = scoreGridPresence(grid, width, height);
    if (!scored) return null;
    scored.confidence = Math.min(scored.confidence, 0.9); // raster is less certain
    return scored;
  }

  function matchesImageFrame(bounds, options, canvasWidth, canvasHeight) {
    const boxes = Array.isArray(options && options.imageBoxes) ? options.imageBoxes : [];
    if (!boxes.length) return false;
    const pageWidth = Number(options && options.pageWidth) || canvasWidth;
    const pageHeight = Number(options && options.pageHeight) || canvasHeight;
    const sx = canvasWidth / Math.max(1, pageWidth);
    const sy = canvasHeight / Math.max(1, pageHeight);
    return boxes.some((box) => {
      if (!box) return false;
      const bl = Number(box.left) * sx;
      const bt = Number(box.top) * sy;
      const bw = Number(box.width) * sx;
      const bh = Number(box.height) * sy;
      if (![bl, bt, bw, bh].every(Number.isFinite)) return false;
      const left = Math.max(bounds.left, bl);
      const top = Math.max(bounds.top, bt);
      const right = Math.min(bounds.left + bounds.width, bl + bw);
      const bottom = Math.min(bounds.top + bounds.height, bt + bh);
      const inter = Math.max(0, right - left) * Math.max(0, bottom - top);
      if (!inter) return false;
      const area = bounds.width * bounds.height;
      return inter / Math.max(1, area) > 0.85;
    });
  }

  function recognizePresence(canvas, options) {
    const opts = options || {};
    const work = prepareCanvas(canvas, opts);
    if (!work) return { present: false, tables: [] };
    const width = work.width;
    const height = work.height;
    const candidates = [];

    const vec = buildVectorLines(opts, width, height);
    const vectorScored = scoreGridPresence(
      gridCrossings(vec.hLines, vec.vLines, vec.snapTol || 3),
      width,
      height
    );
    if (vectorScored && !matchesImageFrame(vectorScored.bounds, opts, width, height)) {
      candidates.push({ bounds: vectorScored.bounds, confidence: vectorScored.confidence, structure: 'vector-presence' });
    }

    const rasterScored = rasterPresence(work);
    if (rasterScored && !matchesImageFrame(rasterScored.bounds, opts, width, height)) {
      candidates.push({ bounds: rasterScored.bounds, confidence: rasterScored.confidence, structure: 'raster-presence' });
    }

    // Keep the strongest non-overlapping candidates.
    const ranked = candidates.sort((a, b) => b.confidence - a.confidence);
    const kept = [];
    ranked.forEach((cand) => {
      const dup = kept.some((other) => {
        const left = Math.max(cand.bounds.left, other.bounds.left);
        const top = Math.max(cand.bounds.top, other.bounds.top);
        const right = Math.min(cand.bounds.left + cand.bounds.width, other.bounds.left + other.bounds.width);
        const bottom = Math.min(cand.bounds.top + cand.bounds.height, other.bounds.top + other.bounds.height);
        const inter = Math.max(0, right - left) * Math.max(0, bottom - top);
        if (!inter) return false;
        const minArea = Math.min(cand.bounds.width * cand.bounds.height, other.bounds.width * other.bounds.height);
        return inter / Math.max(1, minArea) > 0.6;
      });
      if (!dup) kept.push(cand);
    });
    return { present: kept.length > 0, tables: kept };
  }

  window.__keypdfTableGraphicsRecognizer = { recognize, recognizePresence };
})();
