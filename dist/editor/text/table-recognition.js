/**
 * Table recognition for PDF text layout.
 *
 * Given the stable text lines produced by text.js buildStableTextLineObjects(),
 * detect grid-aligned tables by clustering line Y positions into rows and run
 * X positions into columns, then assigning runs to cells.
 *
 * Exposes:
 *   window.detectPdfTables(lines, pageWidth, pageHeight) -> TableStructure[]
 *   window.renderPdfTableOverlays(outputContainer, tables)
 *   window.clearPdfTableOverlays(outputContainer)
 *   window.__pdfTableRecognition = { detectPdfTables, renderPdfTableOverlays, clearPdfTableOverlays }
 *
 * Each TableStructure:
 * {
 *   id: string,
 *   bounds: { left, top, width, height },
 *   rows: number,
 *   cols: number,
 *   rowYs: number[],       // top of each row band
 *   columnXs: number[],    // left of each column band
 *   columnRights: number[],// right of each column band
 *   rowBottoms: number[],  // bottom of each row band
 *   cells: [{
 *     row, col,
 *     bounds: { left, top, width, height },
 *     text: string,
 *     runIds: number[],
 *     sourceRunIds: number[],
 *     lineIds: string[]
 *   }]
 * }
 */

(function () {
  'use strict';

  const MIN_ROWS = 3;
  const MIN_COLS = 2;
  const MIN_FILLED_RATIO = 0.6;

  function median(values) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
  }

  function num(v, fallback = 0) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function getRunLeft(run) {
    return num(run && run.x);
  }

  function getRunRight(run) {
    const x = getRunLeft(run);
    const width = num(run && run.width);
    if (width > 0) return x + width;
    const bounds = run && run.bounds;
    if (bounds && Number.isFinite(Number(bounds.right))) return Number(bounds.right);
    const text = String((run && run.text) || '');
    const fontSize = num(run && run.fontSize, 12);
    return x + Math.max(fontSize * 0.25, text.length * fontSize * 0.5);
  }

  function normalizeLines(lines) {
    if (!Array.isArray(lines)) return [];
    return lines
      .filter((line) => line && line.text && String(line.text).trim().length)
      .map((line) => {
        const left = num(line.left);
        const top = num(line.top);
        const width = num(line.width);
        const height = num(line.height);
        const runs = Array.isArray(line.runs)
          ? line.runs
              .filter((run) => run && typeof run.text === 'string' && run.text.length)
              .map((run) => ({
                id: num(run.id, NaN),
                sourceRunId: num(run.sourceRunId, NaN),
                text: String(run.text || ''),
                left: getRunLeft(run),
                right: getRunRight(run),
                fontSize: num(run.fontSize, height || 12),
                raw: run
              }))
              .sort((a, b) => a.left - b.left)
          : [];
        return {
          id: String(line.id || ''),
          left,
          top,
          right: left + Math.max(width, 0),
          bottom: top + Math.max(height, 0),
          width,
          height,
          text: String(line.text || ''),
          runs,
          runIds: Array.isArray(line.runIds) ? line.runIds.slice() : [],
          sourceRunIds: Array.isArray(line.sourceRunIds) ? line.sourceRunIds.slice() : [],
          rotationDeg: num(line.rotationDeg, 0)
        };
      })
      // Tables are axis-aligned only (skip rotated lines).
      .filter((line) => Math.abs(line.rotationDeg) < 2 && line.height > 0 && line.width > 0);
  }

  /**
   * Cluster lines into vertically adjacent groups separated by gaps larger
   * than a few line-heights. Returns array of line arrays (each sorted by top).
   */
  function groupByVerticalProximity(lines) {
    const sorted = lines.slice().sort((a, b) => a.top - b.top);
    const medianHeight = median(sorted.map((l) => l.height)) || 12;
    const gapLimit = Math.max(medianHeight * 2.5, 14);
    const groups = [];
    let current = null;
    for (const line of sorted) {
      if (!current) {
        current = [line];
        continue;
      }
      const prev = current[current.length - 1];
      const gap = line.top - prev.bottom;
      if (gap > gapLimit) {
        groups.push(current);
        current = [line];
      } else {
        current.push(line);
      }
    }
    if (current) groups.push(current);
    return groups;
  }

  /**
   * Cluster a sorted-array of X values with a proximity tolerance.
   * Returns [{ center, items: [{ x, line }] }].
   */
  function clusterAnchorsWithTolerance(anchors, tolerance) {
    const sorted = anchors.slice().sort((a, b) => a.x - b.x);
    const clusters = [];
    let current = null;
    for (const a of sorted) {
      if (!current) {
        current = { items: [a], xs: [a.x] };
        continue;
      }
      const last = current.xs[current.xs.length - 1];
      if (a.x - last <= tolerance) {
        current.items.push(a);
        current.xs.push(a.x);
      } else {
        clusters.push(current);
        current = { items: [a], xs: [a.x] };
      }
    }
    if (current) clusters.push(current);
    return clusters.map((c) => ({ center: median(c.xs), items: c.items }));
  }

  /**
   * Try to recognize a table from a candidate vertical group of lines.
   *
   * Approach: each line contributes ONE anchor — the X of its leftmost run.
   * Cluster those anchors into columns. A column must contain >=3 lines to
   * qualify (kills phantom columns from paragraph word-breaks). The leftmost
   * column acts as the "row anchor" — its lines mark row boundaries, and
   * lines belonging to other columns are absorbed into whichever row they
   * fall under. This handles tables where RHS cells span multiple lines.
   */
  function recognizeTableFromGroup(group, idPrefix, options) {
    if (!group || group.length < MIN_ROWS) return null;

    // Font scale for tolerance.
    const fontSizes = [];
    for (const line of group) {
      for (const run of line.runs) {
        if (run.fontSize > 0) fontSizes.push(run.fontSize);
      }
    }
    const medianFont = median(fontSizes) || 12;

    const uniformGrid = recognizeUniformRunGridFromGroup(group, idPrefix, medianFont, options);
    if (uniformGrid) return uniformGrid;

    // Column assignment tolerance. Generous because within one column, runs
    // may start at slightly different X (bullet indents, justified wrapping).
    const tolerance = Math.max(medianFont * 2.2, 12);

    // Column anchors per line: leftmost run, plus any run that starts after
    // a big intra-line gap (a "column break" vs. ordinary word spacing).
    // The source text runs are often glyph-sized shards, so a visually
    // separate narrow index column can be only ~1.5 font-heights from the
    // following label (for example "31" | "Mouth / tongue"). Keep this below
    // ordinary table cell gutters while still above normal inter-word gaps.
    const columnGapMin = Math.max(medianFont * 1.25, 10);
    const anchors = [];
    for (const line of group) {
      if (!line.runs.length) continue;
      for (let i = 0; i < line.runs.length; i++) {
        const run = line.runs[i];
        if (i === 0) {
          anchors.push({ x: run.left, line, run, isLeftmost: true });
          continue;
        }
        const prev = line.runs[i - 1];
        const gap = run.left - prev.right;
        if (gap >= columnGapMin) {
          anchors.push({ x: run.left, line, run, isLeftmost: false });
        }
      }
    }
    if (anchors.length < MIN_ROWS) return null;

    const rawClusters = clusterAnchorsWithTolerance(anchors, tolerance);

    // A column must anchor at least 3 *distinct* lines to be real
    // (counting anchors would double-count lines with both LHS and RHS runs).
    const MIN_COL_LINES = 3;
    const columns = rawClusters
      .map((c) => {
        const uniqueLines = new Set(c.items.map((i) => i.line));
        return { center: c.center, items: c.items, uniqueLines };
      })
      .filter((c) => c.uniqueLines.size >= MIN_COL_LINES)
      .sort((a, b) => a.center - b.center)
      .map((c) => ({
        center: c.center,
        lines: Array.from(c.uniqueLines)
      }));

    if (columns.length < MIN_COLS) return null;

    // For each anchor, assign it to nearest column (if within tolerance).
    // Then, for each line, walk its runs in X order: anchor runs switch the
    // current column, and every run in between belongs to that column. So a
    // line with "Sample Date:   May 2025" gets partitioned into
    //   col 0 = ["S", "a", "mp", "le", " D", ..., ": "]
    //   col 1 = ["May 2025"]
    const anchorRunToCol = new Map();
    for (const anchor of anchors) {
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < columns.length; i++) {
        const d = Math.abs(columns[i].center - anchor.x);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      if (best < 0 || bestDist > tolerance) continue;
      anchorRunToCol.set(anchor.run, best);
    }

    const anchorByLine = new Map();
    for (const line of group) {
      const runs = Array.isArray(line.runs) ? line.runs : [];
      if (!runs.length) continue;
      const sortedRuns = runs.slice().sort((a, b) => a.left - b.left);
      const colMap = new Map();
      let currentCol = -1;
      for (const run of sortedRuns) {
        if (anchorRunToCol.has(run)) {
          currentCol = anchorRunToCol.get(run);
        }
        if (currentCol < 0) continue;
        if (!colMap.has(currentCol)) colMap.set(currentCol, []);
        colMap.get(currentCol).push(run);
      }
      if (colMap.size) anchorByLine.set(line, colMap);
    }

    // Rows: leftmost column (index 0) triggers new rows. A line's columns
    // contribute to the row; lines with only non-anchor columns attach to
    // the currently-open row (= multi-line cell continuation).
    // First, constrain the table to the vertical span that actually has
    // non-leftmost-column content. Paragraphs below a table share the same
    // left margin and would otherwise extend the table downward.
    let rhsMinTop = Infinity;
    let rhsMaxBottom = -Infinity;
    for (const [line, colMap] of anchorByLine) {
      for (const ci of colMap.keys()) {
        if (ci === 0) continue;
        if (line.top < rhsMinTop) rhsMinTop = line.top;
        if (line.bottom > rhsMaxBottom) rhsMaxBottom = line.bottom;
      }
    }
    if (!Number.isFinite(rhsMinTop) || !Number.isFinite(rhsMaxBottom)) return null;
    // Small buffer equal to one line height so leading/trailing anchor-only
    // lines in the same row aren't clipped.
    const tableSpanTop = rhsMinTop - medianFont * 1.2;
    const tableSpanBottom = rhsMaxBottom + medianFont * 1.2;

    const assignedLines = group
      .filter((l) => anchorByLine.has(l))
      .filter((l) => l.top >= tableSpanTop && l.top <= tableSpanBottom)
      .sort((a, b) => a.top - b.top);

    if (assignedLines.length < MIN_ROWS) return null;

    const rowBuckets = [];
    let currentRow = null;
    for (const line of assignedLines) {
      const colMap = anchorByLine.get(line);
      const hasAnchor = colMap.has(0);
      if (hasAnchor) {
        if (currentRow) rowBuckets.push(currentRow);
        currentRow = { cells: new Map(), top: line.top, bottom: line.bottom };
      }
      if (!currentRow) continue;
      for (const [ci, runs] of colMap) {
        if (!currentRow.cells.has(ci)) currentRow.cells.set(ci, []);
        currentRow.cells.get(ci).push({ line, runs });
      }
      currentRow.top = Math.min(currentRow.top, line.top);
      currentRow.bottom = Math.max(currentRow.bottom, line.bottom);
    }
    if (currentRow) rowBuckets.push(currentRow);

    if (rowBuckets.length < MIN_ROWS) return null;

    // Require most rows to actually span 2+ columns.
    const multiColRows = rowBuckets.filter((r) => r.cells.size >= 2).length;
    if (multiColRows / rowBuckets.length < MIN_FILLED_RATIO) return null;

    // Build cells.
    const cells = [];
    let tableLeft = Infinity;
    let tableRight = -Infinity;
    let tableTop = Infinity;
    let tableBottom = -Infinity;
    const rowYs = [];
    const rowBottoms = [];
    const columnXs = columns.map(() => Infinity);
    const columnRights = columns.map(() => -Infinity);

    for (let ri = 0; ri < rowBuckets.length; ri++) {
      const row = rowBuckets[ri];
      // Clamp row bottom to just before next row's top so overlays line up.
      const nextTop = ri + 1 < rowBuckets.length ? rowBuckets[ri + 1].top : Infinity;
      const rowBottom = Math.min(row.bottom, nextTop - 0.5);
      rowYs.push(row.top);
      rowBottoms.push(rowBottom);

      for (let ci = 0; ci < columns.length; ci++) {
        const entries = row.cells.get(ci) || [];
        if (!entries.length) {
          cells.push({
            row: ri,
            col: ci,
            bounds: null,
            text: '',
            runIds: [],
            sourceRunIds: [],
            lineIds: []
          });
          continue;
        }
        let cellLeft = Infinity;
        let cellRight = -Infinity;
        let cellTop = Infinity;
        let cellBottom = -Infinity;
        const runIds = [];
        const sourceRunIds = [];
        const textParts = [];
        const lineIds = [];
        for (const entry of entries) {
          const { line, runs } = entry;
          lineIds.push(line.id);
          // Cell bounds: use only the runs actually in this column, so a
          // line containing LHS+RHS contributes distinct bounds per column.
          const columnRuns = Array.isArray(runs) && runs.length ? runs : line.runs;
          for (const run of columnRuns) {
            cellLeft = Math.min(cellLeft, run.left);
            cellRight = Math.max(cellRight, run.right);
            if (Number.isFinite(run.id)) runIds.push(run.id);
            if (Number.isFinite(run.sourceRunId)) sourceRunIds.push(run.sourceRunId);
          }
          // Cell Y-bounds track the whole row, so single-line cells in a
          // tall row still get a full-row-height textbox (keeps LHS/RHS
          // textbox heights symmetric).
          cellTop = row.top;
          cellBottom = rowBottom;
          // Runs are glyph-level shards. Their `text` already contains any
          // intrinsic spaces, so concatenate without adding separators;
          // then collapse any runs of whitespace.
          const txt = columnRuns
            .slice()
            .sort((a, b) => a.left - b.left)
            .map((r) => r.text)
            .join('')
            .replace(/\s+/g, ' ')
            .trim();
          if (txt) textParts.push(txt);
        }
        cells.push({
          row: ri,
          col: ci,
          bounds: {
            left: cellLeft,
            top: cellTop,
            width: Math.max(0, cellRight - cellLeft),
            height: Math.max(0, cellBottom - cellTop)
          },
          text: textParts.filter((t) => t.length).join('\n'),
          runIds: Array.from(new Set(runIds)),
          sourceRunIds: Array.from(new Set(sourceRunIds)),
          lineIds
        });
        tableLeft = Math.min(tableLeft, cellLeft);
        tableRight = Math.max(tableRight, cellRight);
        tableTop = Math.min(tableTop, cellTop);
        tableBottom = Math.max(tableBottom, cellBottom);
        columnXs[ci] = Math.min(columnXs[ci], cellLeft);
        columnRights[ci] = Math.max(columnRights[ci], cellRight);
      }
    }

    if (!Number.isFinite(tableLeft) || !Number.isFinite(tableRight)) return null;

    // Fill column bounds for empty columns with their cluster center.
    for (let ci = 0; ci < columns.length; ci++) {
      if (!Number.isFinite(columnXs[ci])) columnXs[ci] = columns[ci].center;
      if (!Number.isFinite(columnRights[ci])) columnRights[ci] = columns[ci].center;
    }

    if (looksLikeParallelProseColumns(cells, rowBuckets.length, columns.length)) {
      return null;
    }

    if (!hasStrongTableSignals(cells, rowBuckets.length, columns.length)) {
      return null;
    }

    return {
      id: `${idPrefix}-${rowBuckets.length}x${columns.length}`,
      bounds: {
        left: tableLeft,
        top: tableTop,
        width: Math.max(0, tableRight - tableLeft),
        height: Math.max(0, tableBottom - tableTop)
      },
      rows: rowBuckets.length,
      cols: columns.length,
      rowYs,
      rowBottoms,
      columnXs,
      columnRights,
      cells
    };
  }

  function recognizeUniformRunGridFromGroup(group, idPrefix, medianFont, options) {
    const lines = Array.isArray(group) ? group.filter((line) => line && Array.isArray(line.runs) && line.runs.length) : [];
    if (lines.length < MIN_ROWS) return null;

    const xTolerance = Math.max(2, medianFont * 0.25);
    const runAnchors = [];
    for (const line of lines) {
      for (const run of line.runs) {
        const x = num(run.left, num(run.x, NaN));
        if (!Number.isFinite(x)) continue;
        runAnchors.push({ x, line, run });
      }
    }
    if (runAnchors.length < MIN_ROWS * MIN_COLS) return null;

    // Keep sparse columns here. Exporters like Google Docs omit text for
    // empty cells, so a valid column may only have one visible run while
    // still sitting on an otherwise regular grid.
    const xClusters = clusterAnchorsWithTolerance(runAnchors, xTolerance)
      .map((cluster) => ({
        center: cluster.center,
        items: cluster.items,
        uniqueLines: new Set(cluster.items.map((item) => item.line))
      }))
      .filter((cluster) => cluster.uniqueLines.size >= 1)
      .sort((a, b) => a.center - b.center);
    if (xClusters.length < 3) return null;

    const gaps = [];
    for (let i = 1; i < xClusters.length; i++) gaps.push(xClusters[i].center - xClusters[i - 1].center);
    const medianGap = median(gaps.filter((gap) => gap > 0));
    if (!(medianGap > medianFont * 2.2)) return null;
    const regularGaps = gaps.filter((gap) => Math.abs(gap - medianGap) <= Math.max(4, medianGap * 0.18)).length;
    if (regularGaps < Math.max(2, Math.ceil(gaps.length * 0.7))) return null;

    const sortedLines = lines.slice().sort((a, b) => a.top - b.top);
    const rowBands = [];
    let current = null;
    const rowBreakGap = Math.max(medianFont * 1.45, 15);
    let previousTop = NaN;
    for (const line of sortedLines) {
      if (!current) {
        current = { lines: [line], top: line.top, bottom: line.bottom };
        previousTop = line.top;
        continue;
      }
      const gap = line.top - previousTop;
      if (gap > rowBreakGap) {
        rowBands.push(current);
        current = { lines: [line], top: line.top, bottom: line.bottom };
      } else {
        current.lines.push(line);
        current.top = Math.min(current.top, line.top);
        current.bottom = Math.max(current.bottom, line.bottom);
      }
      previousTop = line.top;
    }
    if (current) rowBands.push(current);
    if (rowBands.length < MIN_ROWS) return null;

    const colForX = (x) => {
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < xClusters.length; i++) {
        const dist = Math.abs(xClusters[i].center - x);
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
      return bestDist <= Math.max(xTolerance, medianGap * 0.45) ? best : -1;
    };

    const rowForLine = new Map();
    rowBands.forEach((band, row) => {
      for (const line of band.lines) rowForLine.set(line, row);
    });

    const cellEntries = new Map();
    for (const line of lines) {
      const row = rowForLine.get(line);
      if (!Number.isFinite(row)) continue;
      for (const run of line.runs) {
        const x = num(run.left, num(run.x, NaN));
        const col = colForX(x);
        if (col < 0) continue;
        const key = `${row}:${col}`;
        if (!cellEntries.has(key)) cellEntries.set(key, []);
        cellEntries.get(key).push({ line, run });
      }
    }

    const filled = cellEntries.size;
    const rows = rowBands.length;
    const cols = xClusters.length;
    if (filled < Math.max(MIN_ROWS * MIN_COLS, Math.ceil(rows * cols * 0.45))) return null;

    const imageGridBox = findMatchingImageGridBox(
      Array.isArray(options && options.imageBoxes) ? options.imageBoxes : [],
      xClusters,
      rowBands,
      rows,
      cols,
      medianGap,
      medianFont
    );

    const columnXs = [];
    const columnRights = [];
    if (imageGridBox) {
      const cellWidth = imageGridBox.width / cols;
      for (let col = 0; col < cols; col++) {
        columnXs.push(imageGridBox.left + cellWidth * col);
        columnRights.push(imageGridBox.left + cellWidth * (col + 1));
      }
    } else {
      const inferredLeft = xClusters[0].center - Math.max(2, Math.min(medianGap * 0.18, medianFont * 0.65));
      for (let col = 0; col < cols; col++) {
        const left = inferredLeft + medianGap * col;
        columnXs.push(left);
        columnRights.push(left + medianGap);
      }
    }

    let rowYs = rowBands.map((band) => band.top);
    let rowBottoms = rowBands.map((band, row) => {
      const next = row + 1 < rowBands.length ? rowBands[row + 1].top - 0.5 : band.bottom;
      return Math.max(band.top, Math.min(band.bottom, next));
    });
    if (imageGridBox) {
      const cellHeight = imageGridBox.height / rows;
      rowYs = [];
      rowBottoms = [];
      for (let row = 0; row < rows; row++) {
        rowYs.push(imageGridBox.top + cellHeight * row);
        rowBottoms.push(imageGridBox.top + cellHeight * (row + 1));
      }
    }

    const cells = [];
    let tableLeft = Infinity;
    let tableRight = -Infinity;
    let tableTop = Infinity;
    let tableBottom = -Infinity;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const entries = cellEntries.get(`${row}:${col}`) || [];
        const runIds = [];
        const sourceRunIds = [];
        const lineIds = [];
        const textParts = [];
        const byLine = new Map();
        for (const entry of entries) {
          if (!byLine.has(entry.line)) byLine.set(entry.line, []);
          byLine.get(entry.line).push(entry.run);
        }
        for (const [line, runs] of Array.from(byLine.entries()).sort((a, b) => a[0].top - b[0].top)) {
          lineIds.push(line.id);
          const sortedRuns = runs.slice().sort((a, b) => num(a.left) - num(b.left));
          for (const run of sortedRuns) {
            if (Number.isFinite(run.id)) runIds.push(run.id);
            if (Number.isFinite(run.sourceRunId)) sourceRunIds.push(run.sourceRunId);
          }
          const text = sortedRuns.map((run) => String(run.text || '')).join('').replace(/\s+/g, ' ').trim();
          if (text) textParts.push(text);
        }
        const bounds = {
          left: columnXs[col],
          top: rowYs[row],
          width: Math.max(0, columnRights[col] - columnXs[col]),
          height: Math.max(0, rowBottoms[row] - rowYs[row])
        };
        cells.push({
          row,
          col,
          bounds,
          text: textParts.join('\n'),
          runIds: Array.from(new Set(runIds)),
          sourceRunIds: Array.from(new Set(sourceRunIds)),
          lineIds: Array.from(new Set(lineIds))
        });
        tableLeft = Math.min(tableLeft, bounds.left);
        tableRight = Math.max(tableRight, bounds.left + bounds.width);
        tableTop = Math.min(tableTop, bounds.top);
        tableBottom = Math.max(tableBottom, bounds.top + bounds.height);
      }
    }

    if (!hasStrongTableSignals(cells, rows, cols)) return null;

    return {
      id: `${idPrefix}-${rows}x${cols}`,
      bounds: {
        left: tableLeft,
        top: tableTop,
        width: Math.max(0, tableRight - tableLeft),
        height: Math.max(0, tableBottom - tableTop)
      },
      rows,
      cols,
      rowYs,
      rowBottoms,
      columnXs,
      columnRights,
      cells
    };
  }

  function findMatchingImageGridBox(imageBoxes, xClusters, rowBands, rows, cols, medianGap, medianFont) {
    if (!Array.isArray(imageBoxes) || !imageBoxes.length || !Array.isArray(xClusters) || !xClusters.length || !Array.isArray(rowBands) || !rowBands.length) return null;
    if (!(rows >= MIN_ROWS && cols >= 3 && medianGap > 0)) return null;

    const firstX = xClusters[0].center;
    const lastX = xClusters[xClusters.length - 1].center;
    const firstTop = rowBands[0].top;
    const lastBottom = Math.max(...rowBands.map((band) => num(band.bottom)));
    const expectedWidth = medianGap * cols;
    const expectedCellHeight = Math.max(medianFont * 1.8, (lastBottom - firstTop) / Math.max(1, rows));

    let best = null;
    for (const rawBox of imageBoxes) {
      if (!rawBox) continue;
      const left = num(rawBox.left, NaN);
      const top = num(rawBox.top, NaN);
      const width = num(rawBox.width, NaN);
      const height = num(rawBox.height, NaN);
      if (!(Number.isFinite(left) && Number.isFinite(top) && width > 1 && height > 1)) continue;
      const right = left + width;
      const bottom = top + height;

      if (width < expectedWidth * 0.75 || width > expectedWidth * 1.35) continue;
      if (height < expectedCellHeight * rows * 0.65 || height > expectedCellHeight * rows * 2.6) continue;
      if (left > firstX + medianFont || right < lastX - medianFont) continue;
      if (top > firstTop + medianFont || bottom < lastBottom - medianFont) continue;

      const textInsetLeft = firstX - left;
      const textInsetRight = right - lastX;
      if (textInsetLeft < -medianFont || textInsetLeft > medianGap * 0.45) continue;
      if (textInsetRight < medianGap * 0.25 || textInsetRight > medianGap * 1.45) continue;

      const widthScore = Math.abs(width - expectedWidth) / Math.max(1, expectedWidth);
      const leftScore = Math.abs(textInsetLeft - Math.min(medianGap * 0.12, medianFont * 0.65)) / Math.max(1, medianGap);
      const topScore = Math.max(0, top - firstTop) / Math.max(1, medianFont);
      const score = widthScore + leftScore + topScore;
      if (!best || score < best.score) best = { score, box: { left, top, width, height } };
    }
    return best ? best.box : null;
  }

  function looksLikeParallelProseColumns(cells, rowCount, colCount) {
    if (colCount !== 2 || rowCount < 5 || !Array.isArray(cells) || !cells.length) return false;
    const byRow = new Map();
    for (const cell of cells) {
      if (!cell || !cell.text || !cell.bounds) continue;
      if (!byRow.has(cell.row)) byRow.set(cell.row, []);
      byRow.get(cell.row).push(cell);
    }
    const fullRows = Array.from(byRow.values()).filter((row) => row.length >= 2);
    if (fullRows.length / Math.max(1, rowCount) < 0.85) return false;

    let valueSignalRows = 0;
    let shortLabelRows = 0;
    let longProsePairRows = 0;
    const lengthsByCol = [[], []];
    for (const row of fullRows) {
      const left = row.find((cell) => cell.col === 0);
      const right = row.find((cell) => cell.col === 1);
      if (!left || !right) continue;
      const leftText = String(left.text || '').trim();
      const rightText = String(right.text || '').trim();
      lengthsByCol[0].push(leftText.length);
      lengthsByCol[1].push(rightText.length);
      const hasTablePunctuation = /[:=]$/.test(leftText) || /[:=]/.test(leftText.slice(0, 28));
      const hasValueShape = /\d/.test(leftText) || /\d/.test(rightText);
      const shortLabel = leftText.length > 0 && leftText.length <= Math.max(18, rightText.length * 0.55);
      if (hasTablePunctuation || hasValueShape) valueSignalRows++;
      if (shortLabel) shortLabelRows++;
      if (looksLikeProseCell(leftText) && looksLikeProseCell(rightText)) longProsePairRows++;
    }

    const medianLength = (values) => {
      const nums = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
      if (!nums.length) return 0;
      const mid = Math.floor(nums.length / 2);
      return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) * 0.5;
    };
    const leftMedian = medianLength(lengthsByCol[0]);
    const rightMedian = medianLength(lengthsByCol[1]);
    const valueSignalRatio = valueSignalRows / Math.max(1, fullRows.length);
    const shortLabelRatio = shortLabelRows / Math.max(1, fullRows.length);
    const longProsePairRatio = longProsePairRows / Math.max(1, fullRows.length);

    // Two newspaper-style columns have long prose lines in both columns and
    // no value/delimiter signals. Reject those even if the PDF emitted same-Y
    // runs in one source line; that same-source shape is also common for
    // multicolumn prose.
    if (longProsePairRatio >= 0.35 && leftMedian > 28 && rightMedian > 28) return true;

    return valueSignalRatio < 0.35
      && shortLabelRatio < 0.55
      && leftMedian > 22
      && rightMedian > 22;
  }

  function looksLikeProseCell(text) {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    if (value.length < 36) return false;
    const words = value.split(/\s+/).filter(Boolean);
    if (words.length < 5) return false;
    const letters = (value.match(/[A-Za-z\u0400-\u04ff]/g) || []).length;
    const digits = (value.match(/\d/g) || []).length;
    if (letters < 12 || digits > letters * 0.45) return false;
    return /[a-z\u0430-\u044f]/.test(value) && /[.,;)]/.test(value);
  }

  // pdf2docx rule (is_list_item): a leftmost column of bullet/numbering markers
  // means the block is a LIST, not a table. The narrow marker column reads as a
  // real column to the geometric detector — the dominant false positive.
  function isListMarkerText(text) {
    const s = String(text || '').trim();
    if (!s || s.length > 4) return false;
    if (/^[•‣⁃⁌⁍∙○●▪◦◘☙❥❧⦾⦿·‧∙*‐‑‒–—-]+$/.test(s)) return true;
    if (/^\(?[0-9]{1,3}[.)]$/.test(s)) return true;
    if (/^\(?[a-zA-Z][.)]$/.test(s)) return true;
    if (/^[ivxlcdmIVXLCDM]{1,5}[.)]$/.test(s)) return true;
    return false;
  }

  function hasStrongTableSignals(cells, rowCount, colCount) {
    if (!Array.isArray(cells) || rowCount < MIN_ROWS || colCount < MIN_COLS) return false;

    const byRow = new Map();
    for (const cell of cells) {
      if (!cell || !cell.bounds) continue;
      if (!byRow.has(cell.row)) byRow.set(cell.row, []);
      byRow.get(cell.row).push(cell);
    }

    // Reject list layouts: if the leftmost column is dominated by list markers
    // (bullets / "1." / "a)" / "iv."), this is a bulleted/numbered list.
    const firstColTexts = [];
    for (const row of byRow.values()) {
      let leftmost = null;
      for (const cell of row) {
        if (cell.col == null) continue;
        if (!leftmost || cell.col < leftmost.col) leftmost = cell;
      }
      const t = leftmost ? String(leftmost.text || '').trim() : '';
      if (t) firstColTexts.push(t);
    }
    if (firstColTexts.length >= 2) {
      const markers = firstColTexts.filter(isListMarkerText).length;
      if (markers / firstColTexts.length >= 0.6) return false;
    }

    const rows = Array.from(byRow.values()).filter((row) => {
      const nonEmpty = row.filter((cell) => String(cell.text || '').trim().length > 0);
      return nonEmpty.length >= Math.min(2, colCount);
    });
    if (rows.length < MIN_ROWS) return false;

    const filledCells = cells.filter((cell) => cell && cell.bounds && String(cell.text || '').trim().length > 0).length;
    const filledRatio = filledCells / Math.max(1, rowCount * colCount);
    if (filledRatio < 0.55) return false;

    let numericRows = 0;
    let delimiterRows = 0;
    let compactRows = 0;
    let labelValueRows = 0;
    let proseRows = 0;

    for (const row of rows) {
      const nonEmpty = row
        .filter((cell) => String(cell.text || '').trim().length > 0)
        .sort((a, b) => a.col - b.col);
      const texts = nonEmpty.map((cell) => String(cell.text || '').replace(/\s+/g, ' ').trim());
      if (!texts.length) continue;

      const numericLikeCount = texts.filter((text) => isNumericTableValue(text)).length;
      if (numericLikeCount > 0) numericRows++;

      if (texts.some((text, index) => index === 0 && /[:=]\s*$/.test(text) && text.length <= 48)) {
        delimiterRows++;
      }

      const lengths = texts.map((text) => text.length);
      const words = texts.map((text) => text.split(/\s+/).filter(Boolean).length);
      const allCompact = lengths.every((length) => length <= 42) && words.every((count) => count <= 5);
      if (allCompact) compactRows++;

      const first = texts[0] || '';
      const rest = texts.slice(1);
      if (
        first.length > 0 &&
        first.length <= 32 &&
        rest.length &&
        rest.some((text) => text.length <= 80 && !looksLikeProseCell(text))
      ) {
        labelValueRows++;
      }

      if (texts.length >= 2 && texts.filter(looksLikeProseCell).length >= 2) {
        proseRows++;
      }
    }

    const rowBase = Math.max(1, rows.length);
    const numericRatio = numericRows / rowBase;
    const delimiterRatio = delimiterRows / rowBase;
    const compactRatio = compactRows / rowBase;
    const labelValueRatio = labelValueRows / rowBase;
    const proseRatio = proseRows / rowBase;

    // Be conservative with two-column candidates: most false positives are
    // ordinary two-column articles, not real tables.
    if (colCount === 2) {
      if (proseRatio >= 0.25 && compactRatio < 0.65) return false;
      return numericRatio >= 0.45
        || delimiterRatio >= 0.45
        || labelValueRatio >= 0.65
        || (compactRatio >= 0.8 && rowCount <= 24);
    }

    if (proseRatio >= 0.35 && numericRatio < 0.25) return false;
    return numericRatio >= 0.25
      || delimiterRatio >= 0.35
      || compactRatio >= 0.65
      || labelValueRatio >= 0.5;
  }

  function isNumericTableValue(text) {
    const value = String(text || '').trim();
    if (!value) return false;
    if (/[$€£¥%]|(?:\b\d{1,2}[:/.-]\d{1,4}\b)|(?:\b\d+(?:[.,]\d+)+\b)/.test(value)) return true;
    const compact = value.replace(/[\s,.$€£¥%()/-]/g, '');
    if (!compact) return false;
    const digits = (compact.match(/\d/g) || []).length;
    const letters = (compact.match(/[A-Za-z\u0400-\u04ff]/g) || []).length;
    if (digits >= 2 && digits >= letters) return true;
    return digits > 0 && value.length <= 18 && letters <= 2;
  }

  function detectPdfTables(lines, pageWidth, pageHeight, options) {
    const normalized = normalizeLines(lines);
    if (normalized.length < MIN_ROWS) return [];
    const ruledTables = detectRuledTablesFromSegments(
      normalized,
      options && Array.isArray(options.ruleSegments) ? options.ruleSegments : [],
      pageWidth,
      pageHeight
    );
    if (ruledTables.length) return ruledTables;
    const groups = groupByVerticalProximity(normalized);
    const tables = [];
    let idx = 0;
    for (const group of groups) {
      const table = recognizeTableFromGroup(group, `table-${idx}`, options || {});
      if (table) tables.push(table);
      idx++;
    }
    return tables;
  }

  // ---------------- Ruled grid recognition ----------------
  //
  // Some PDFs draw a real table grid with vector strokes, but the text inside
  // cells wraps across multiple baselines. Text-only detection can then invent
  // extra rows. When a ruled grid is present, prefer the drawn structure:
  // N horizontal rules define N-1 rows, and M vertical rules define M-1 cols.

  function extractPdfTableRuleSegments(tokens, pageWidth, pageHeight) {
    if (!Array.isArray(tokens) || !tokens.length) return [];
    const stateStack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    let path = [];
    const operands = [];
    const segments = [];
    const shortFragments = [];

    const isNum = (v) => Number.isFinite(Number(v));
    const popNums = (count) => {
      if (operands.length < count) return null;
      const vals = operands.splice(operands.length - count, count).map(Number);
      return vals.every(Number.isFinite) ? vals : null;
    };
    const transformPoint = (x, y) => ({
      x: ctm[0] * x + ctm[2] * y + ctm[4],
      y: ctm[1] * x + ctm[3] * y + ctm[5]
    });
    const concatMatrix = (m) => {
      // Many generated PDFs start their content stream with
      // "1 0 0 -1 0 pageHeight cm" to author in top-left coordinates.
      // Text-line geometry is already in that top-left space, so ignore that
      // page flip for table-rule extraction.
      const h = num(pageHeight);
      if (
        Math.abs(m[0] - 1) < 1e-6 &&
        Math.abs(m[1]) < 1e-6 &&
        Math.abs(m[2]) < 1e-6 &&
        Math.abs(m[3] + 1) < 1e-6 &&
        Math.abs(m[4]) < 1e-6 &&
        (!h || Math.abs(m[5] - h) < 2)
      ) {
        return;
      }
      ctm = [
        ctm[0] * m[0] + ctm[2] * m[1],
        ctm[1] * m[0] + ctm[3] * m[1],
        ctm[0] * m[2] + ctm[2] * m[3],
        ctm[1] * m[2] + ctm[3] * m[3],
        ctm[0] * m[4] + ctm[2] * m[5] + ctm[4],
        ctm[1] * m[4] + ctm[3] * m[5] + ctm[5]
      ];
    };
    const addLine = (a, b) => {
      if (!a || !b) return;
      const dx = Math.abs(b.x - a.x);
      const dy = Math.abs(b.y - a.y);
      if (dx > 1.5 && dy > 1.5) return; // not near-axis-aligned (diagonal)
      const seg = {
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        orientation: dx <= dy ? 'v' : 'h'
      };
      // Keep short near-axis fragments aside so dashed/dotted rules (each dash
      // < 8 units) can be stitched back into a single rule after parsing.
      if (Math.hypot(dx, dy) < 8) shortFragments.push(seg);
      else segments.push(seg);
    };
    // A filled thin rectangle (re ... f) is a common way to draw a table rule or
    // a hairline border. Emit its centerline along the long axis as a rule.
    const emitThinFillRules = (items) => {
      let pts = [];
      const flush = () => {
        if (pts.length >= 2) {
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const p of pts) {
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
          }
          const w = maxX - minX;
          const h = maxY - minY;
          if (Math.min(w, h) <= 3 && Math.max(w, h) >= 5) {
            const cy = (minY + maxY) * 0.5;
            const cx = (minX + maxX) * 0.5;
            const seg = (w >= h)
              ? { x1: minX, y1: cy, x2: maxX, y2: cy, orientation: 'h' }
              : { x1: cx, y1: minY, x2: cx, y2: maxY, orientation: 'v' };
            // A grid commonly draws each cell border as a SHORT per-row thin fill
            // strip (one row tall); after page scaling each is only a few units
            // long. Stitch those collinear strips into one full-length rule (same
            // path as dashed lines) instead of dropping them, so vertical column
            // rules are recovered and the grid registers as a vector table.
            if (Math.max(w, h) < 8) shortFragments.push(seg);
            else segments.push(seg);
          }
        }
        pts = [];
      };
      for (const item of items) {
        if (item.type === 'm') { flush(); pts.push(item); }
        else if (item.type === 'l') pts.push(item);
      }
      flush();
    };
    const strokePath = () => {
      let current = null;
      let subpathStart = null;
      for (const item of path) {
        if (item.type === 'm') {
          current = item;
          subpathStart = item;
        } else if (item.type === 'l') {
          addLine(current, item);
          current = item;
        } else if (item.type === 'h' && current && subpathStart) {
          addLine(current, subpathStart);
          current = subpathStart;
        }
      }
      path = [];
    };

    for (const token of tokens) {
      if (!token) continue;
      if (token.type === 'number' && isNum(token.value)) {
        operands.push(Number(token.value));
        continue;
      }
      if (token.type !== 'operator') continue;
      const op = String(token.value || '');
      if (op === 'q') {
        stateStack.push(ctm.slice());
      } else if (op === 'Q') {
        ctm = stateStack.length ? stateStack.pop() : [1, 0, 0, 1, 0, 0];
        path = [];
      } else if (op === 'cm') {
        const m = popNums(6);
        if (m) concatMatrix(m);
      } else if (op === 'm') {
        const p = popNums(2);
        if (p) path.push(Object.assign({ type: 'm' }, transformPoint(p[0], p[1])));
      } else if (op === 'l') {
        const p = popNums(2);
        if (p) path.push(Object.assign({ type: 'l' }, transformPoint(p[0], p[1])));
      } else if (op === 'h') {
        path.push({ type: 'h' });
      } else if (op === 'c') {
        // Bezier: approximate by a lineto to its endpoint (rounded borders).
        const p = popNums(6);
        if (p) path.push(Object.assign({ type: 'l' }, transformPoint(p[4], p[5])));
      } else if (op === 'v' || op === 'y') {
        const p = popNums(4);
        if (p) path.push(Object.assign({ type: 'l' }, transformPoint(p[2], p[3])));
      } else if (op === 're') {
        const r = popNums(4);
        if (r) {
          const [x, y, w, h] = r;
          const p1 = transformPoint(x, y);
          const p2 = transformPoint(x + w, y);
          const p3 = transformPoint(x + w, y + h);
          const p4 = transformPoint(x, y + h);
          path.push(Object.assign({ type: 'm' }, p1));
          path.push(Object.assign({ type: 'l' }, p2));
          path.push(Object.assign({ type: 'l' }, p3));
          path.push(Object.assign({ type: 'l' }, p4));
          path.push({ type: 'h' });
        }
      } else if (op === 'S' || op === 's') {
        if (op === 's') path.push({ type: 'h' });
        strokePath();
      } else if (op === 'f' || op === 'f*' || op === 'F' || op === 'B' || op === 'B*' || op === 'b' || op === 'b*') {
        emitThinFillRules(path);
        path = [];
      } else if (op === 'n') {
        path = [];
      }
      if (op !== 'cm') operands.length = 0;
    }

    stitchShortFragments(shortFragments, segments);
    return segments;
  }

  // Merge short collinear near-axis fragments (dashed/dotted rules) into a single
  // rule segment per axis position, bridging small dash gaps.
  function stitchShortFragments(frags, out) {
    if (!Array.isArray(frags) || frags.length < 2) return;
    const axes = { h: [], v: [] };
    for (const f of frags) {
      if (f.orientation === 'h') {
        axes.h.push({ pos: (f.y1 + f.y2) * 0.5, a: Math.min(f.x1, f.x2), b: Math.max(f.x1, f.x2) });
      } else {
        axes.v.push({ pos: (f.x1 + f.x2) * 0.5, a: Math.min(f.y1, f.y2), b: Math.max(f.y1, f.y2) });
      }
    }
    for (const orient of ['h', 'v']) {
      const items = axes[orient];
      if (items.length < 2) continue;
      const clusters = clusterPositions(items, (it) => it.pos, 2.5);
      for (const cluster of clusters) {
        const parts = cluster.items.slice().sort((p, q) => p.a - q.a);
        let spanStart = parts[0].a;
        let spanEnd = parts[0].b;
        let covered = parts[0].b - parts[0].a;
        const emit = () => {
          const span = spanEnd - spanStart;
          // Require real length and that fragments cover most of it (a true
          // dashed line, not a few unrelated ticks at the same position).
          if (span >= 8 && covered / span >= 0.4) {
            if (orient === 'h') out.push({ x1: spanStart, y1: cluster.pos, x2: spanEnd, y2: cluster.pos, orientation: 'h' });
            else out.push({ x1: cluster.pos, y1: spanStart, x2: cluster.pos, y2: spanEnd, orientation: 'v' });
          }
        };
        for (let i = 1; i < parts.length; i++) {
          const p = parts[i];
          if (p.a - spanEnd <= 6) {
            if (p.b > spanEnd) { covered += p.b - Math.max(spanEnd, p.a); spanEnd = p.b; }
          } else {
            emit();
            spanStart = p.a; spanEnd = p.b; covered = p.b - p.a;
          }
        }
        emit();
      }
    }
  }

  function extractPdfTableImageBoxes(tokens, pageWidth, pageHeight) {
    if (!Array.isArray(tokens) || !tokens.length) return [];
    const stateStack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    const operands = [];
    const boxes = [];
    const seen = new Set();

    const popNums = (count) => {
      if (operands.length < count) return null;
      const vals = operands.splice(operands.length - count, count).map(Number);
      return vals.every(Number.isFinite) ? vals : null;
    };
    const concatMatrix = (m) => {
      ctm = [
        ctm[0] * m[0] + ctm[2] * m[1],
        ctm[1] * m[0] + ctm[3] * m[1],
        ctm[0] * m[2] + ctm[2] * m[3],
        ctm[1] * m[2] + ctm[3] * m[3],
        ctm[0] * m[4] + ctm[2] * m[5] + ctm[4],
        ctm[1] * m[4] + ctm[3] * m[5] + ctm[5]
      ];
    };
    const transformPoint = (x, y) => ({
      x: ctm[0] * x + ctm[2] * y + ctm[4],
      y: ctm[1] * x + ctm[3] * y + ctm[5]
    });

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) continue;
      if (token.type === 'number' && Number.isFinite(Number(token.value))) {
        operands.push(Number(token.value));
        continue;
      }
      if (token.type !== 'operator') continue;
      const op = String(token.value || '');
      if (op === 'q') {
        stateStack.push(ctm.slice());
      } else if (op === 'Q') {
        ctm = stateStack.length ? stateStack.pop() : [1, 0, 0, 1, 0, 0];
      } else if (op === 'cm') {
        const m = popNums(6);
        if (m) concatMatrix(m);
      } else if (op === 'Do') {
        const p1 = transformPoint(0, 0);
        const p2 = transformPoint(1, 0);
        const p3 = transformPoint(1, 1);
        const p4 = transformPoint(0, 1);
        const left = Math.min(p1.x, p2.x, p3.x, p4.x);
        const right = Math.max(p1.x, p2.x, p3.x, p4.x);
        const pdfBottom = Math.min(p1.y, p2.y, p3.y, p4.y);
        const pdfTop = Math.max(p1.y, p2.y, p3.y, p4.y);
        const width = right - left;
        const height = pdfTop - pdfBottom;
        if (width > Math.max(20, num(pageWidth) * 0.04) && height > Math.max(12, num(pageHeight) * 0.015)) {
          const top = num(pageHeight) - pdfTop;
          const key = `${Math.round(left)}:${Math.round(top)}:${Math.round(width)}:${Math.round(height)}`;
          if (!seen.has(key)) {
            seen.add(key);
            boxes.push({ left, top, width, height });
          }
        }
      }
      if (op !== 'cm') operands.length = 0;
    }
    return boxes;
  }

  function clusterPositions(items, getPos, tolerance) {
    const sorted = items.slice().sort((a, b) => getPos(a) - getPos(b));
    const clusters = [];
    let cur = null;
    for (const item of sorted) {
      const pos = getPos(item);
      if (!Number.isFinite(pos)) continue;
      if (!cur || Math.abs(pos - cur.positions[cur.positions.length - 1]) > tolerance) {
        if (cur) clusters.push(cur);
        cur = { items: [item], positions: [pos] };
      } else {
        cur.items.push(item);
        cur.positions.push(pos);
      }
    }
    if (cur) clusters.push(cur);
    return clusters.map((cluster) => ({
      pos: median(cluster.positions),
      items: cluster.items
    }));
  }

  function detectRuledTablesFromSegments(lines, segments, pageWidth, pageHeight) {
    if (!Array.isArray(lines) || !lines.length || !Array.isArray(segments) || !segments.length) return [];
    const minHLen = Math.max(40, num(pageWidth) * 0.08);
    const minVLen = Math.max(24, num(pageHeight) * 0.025);
    const horizontals = [];
    const verticals = [];
    for (const seg of segments) {
      const x1 = num(seg.x1);
      const y1 = num(seg.y1);
      const x2 = num(seg.x2);
      const y2 = num(seg.y2);
      const dx = Math.abs(x2 - x1);
      const dy = Math.abs(y2 - y1);
      if (dx >= minHLen && dy <= 2) {
        horizontals.push({ y: (y1 + y2) * 0.5, x1: Math.min(x1, x2), x2: Math.max(x1, x2) });
      } else if (dy >= minVLen && dx <= 2) {
        verticals.push({ x: (x1 + x2) * 0.5, y1: Math.min(y1, y2), y2: Math.max(y1, y2) });
      }
    }
    if (horizontals.length < 2 || verticals.length < 2) return [];

    const hClusters = clusterPositions(horizontals, (h) => h.y, 2.5)
      .map((cluster) => ({
        y: cluster.pos,
        x1: Math.min(...cluster.items.map((h) => h.x1)),
        x2: Math.max(...cluster.items.map((h) => h.x2))
      }));
    const vClusters = clusterPositions(verticals, (v) => v.x, 2.5)
      .map((cluster) => ({
        x: cluster.pos,
        y1: Math.min(...cluster.items.map((v) => v.y1)),
        y2: Math.max(...cluster.items.map((v) => v.y2))
      }));

    let best = null;
    for (let hi = 0; hi < hClusters.length; hi++) {
      for (let hj = hi + 1; hj < hClusters.length; hj++) {
        const top = hClusters[hi].y;
        const bottom = hClusters[hj].y;
        if (bottom - top < minVLen) continue;
        const hs = hClusters.filter((h) => h.y >= top - 2 && h.y <= bottom + 2);
        const left = Math.max(...hs.map((h) => h.x1));
        const right = Math.min(...hs.map((h) => h.x2));
        if (!(right - left >= minHLen)) continue;
        const vs = vClusters.filter((v) => v.x >= left - 3 && v.x <= right + 3 && v.y1 <= top + 3 && v.y2 >= bottom - 3);
        if (hs.length < 2 || vs.length < 2) continue;
        const score = hs.length * vs.length;
        if (!best || score > best.score) {
          best = { score, hs, vs };
        }
      }
    }
    if (!best) return [];

    const xs = Array.from(new Set(best.vs.map((v) => Number(v.x.toFixed(3))))).sort((a, b) => a - b);
    const ys = Array.from(new Set(best.hs.map((h) => Number(h.y.toFixed(3))))).sort((a, b) => a - b);
    if (xs.length < 2 || ys.length < 2) return [];

    const rows = ys.length - 1;
    const cols = xs.length - 1;
    const rawCells = [];
    const lineAssignments = new Map();
    const rowForY = (y) => {
      for (let i = 0; i < rows; i++) if (y >= ys[i] - 2 && y <= ys[i + 1] + 2) return i;
      return -1;
    };
    const colForX = (x) => {
      for (let i = 0; i < cols; i++) if (x >= xs[i] - 2 && x <= xs[i + 1] + 2) return i;
      return -1;
    };

    for (const line of lines) {
      const runs = Array.isArray(line.runs) && line.runs.length ? line.runs : [{
        id: NaN,
        sourceRunId: NaN,
        text: line.text,
        left: line.left,
        right: line.right,
        raw: null
      }];
      for (const run of runs) {
        const cx = (num(run.left) + num(run.right, num(run.left))) * 0.5;
        const cy = (num(line.top) + num(line.bottom, num(line.top))) * 0.5;
        const row = rowForY(cy);
        const col = colForX(cx);
        if (row < 0 || col < 0) continue;
        const key = `${row}:${col}`;
        if (!lineAssignments.has(key)) lineAssignments.set(key, []);
        lineAssignments.get(key).push({ line, run });
      }
    }

    let filled = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const key = `${row}:${col}`;
        const entries = lineAssignments.get(key) || [];
        const byLine = new Map();
        for (const entry of entries) {
          if (!byLine.has(entry.line)) byLine.set(entry.line, []);
          byLine.get(entry.line).push(entry.run);
        }
        const runIds = [];
        const sourceRunIds = [];
        const lineIds = [];
        const textParts = [];
        for (const [line, runs] of Array.from(byLine.entries()).sort((a, b) => a[0].top - b[0].top)) {
          lineIds.push(line.id);
          const sortedRuns = runs.slice().sort((a, b) => num(a.left) - num(b.left));
          for (const run of sortedRuns) {
            if (Number.isFinite(run.id)) runIds.push(run.id);
            if (Number.isFinite(run.sourceRunId)) sourceRunIds.push(run.sourceRunId);
          }
          const txt = sortedRuns.map((run) => String(run.text || '')).join('').replace(/\s+/g, ' ').trim();
          if (txt) textParts.push(txt);
        }
        if (textParts.length) filled++;
        rawCells.push({
          row,
          col,
          bounds: {
            left: xs[col],
            top: ys[row],
            width: Math.max(0, xs[col + 1] - xs[col]),
            height: Math.max(0, ys[row + 1] - ys[row])
          },
          text: textParts.join('\n'),
          runIds: Array.from(new Set(runIds)),
          sourceRunIds: Array.from(new Set(sourceRunIds)),
          lineIds: Array.from(new Set(lineIds))
        });
      }
    }

    if (filled < Math.max(MIN_ROWS, Math.ceil(rows * cols * 0.25))) return [];
    const pruned = pruneEmptySpacerBands(xs, ys, rawCells);
    return [{
      id: `ruled-table-0-${pruned.rows}x${pruned.cols}`,
      bounds: {
        left: pruned.left,
        top: pruned.top,
        width: pruned.right - pruned.left,
        height: pruned.bottom - pruned.top
      },
      rows: pruned.rows,
      cols: pruned.cols,
      rowYs: pruned.rowYs,
      rowBottoms: pruned.rowBottoms,
      columnXs: pruned.columnXs,
      columnRights: pruned.columnRights,
      cells: pruned.cells
    }];
  }

  function pruneEmptySpacerBands(xs, ys, cells) {
    const rawRows = ys.length - 1;
    const rawCols = xs.length - 1;
    const colFilled = new Array(rawCols).fill(0);
    const rowFilled = new Array(rawRows).fill(0);
    for (const cell of cells) {
      if (!cell || !String(cell.text || '').trim()) continue;
      colFilled[cell.col] = (colFilled[cell.col] || 0) + 1;
      rowFilled[cell.row] = (rowFilled[cell.row] || 0) + 1;
    }

    const widths = [];
    for (let col = 0; col < rawCols; col++) {
      if (colFilled[col] > 0) widths.push(xs[col + 1] - xs[col]);
    }
    const heights = [];
    for (let row = 0; row < rawRows; row++) {
      if (rowFilled[row] > 0) heights.push(ys[row + 1] - ys[row]);
    }
    const medianWidth = median(widths.filter((v) => v > 0)) || 0;
    const medianHeight = median(heights.filter((v) => v > 0)) || 0;
    const keepCols = [];
    for (let col = 0; col < rawCols; col++) {
      const width = xs[col + 1] - xs[col];
      const emptySpacer = colFilled[col] === 0 && width <= Math.max(18, medianWidth * 0.7);
      if (!emptySpacer) keepCols.push(col);
    }
    const keepRows = [];
    for (let row = 0; row < rawRows; row++) {
      const height = ys[row + 1] - ys[row];
      const emptySpacer = rowFilled[row] === 0 && height <= Math.max(10, medianHeight * 0.45);
      if (!emptySpacer) keepRows.push(row);
    }
    if (!keepCols.length || !keepRows.length) {
      for (let col = 0; col < rawCols; col++) keepCols.push(col);
      for (let row = 0; row < rawRows; row++) keepRows.push(row);
    }

    const colMap = new Map(keepCols.map((col, i) => [col, i]));
    const rowMap = new Map(keepRows.map((row, i) => [row, i]));
    const prunedCells = [];
    for (const cell of cells) {
      if (!colMap.has(cell.col) || !rowMap.has(cell.row)) continue;
      prunedCells.push(Object.assign({}, cell, {
        row: rowMap.get(cell.row),
        col: colMap.get(cell.col)
      }));
    }
    const columnXs = keepCols.map((col) => xs[col]);
    const columnRights = keepCols.map((col) => xs[col + 1]);
    const rowYs = keepRows.map((row) => ys[row]);
    const rowBottoms = keepRows.map((row) => ys[row + 1]);
    const left = Math.min(...columnXs);
    const right = Math.max(...columnRights);
    const top = Math.min(...rowYs);
    const bottom = Math.max(...rowBottoms);
    return {
      rows: keepRows.length,
      cols: keepCols.length,
      rowYs,
      rowBottoms,
      columnXs,
      columnRights,
      cells: prunedCells,
      left,
      right,
      top,
      bottom
    };
  }

  // ---------------- Overlay rendering ----------------

  const OVERLAY_CLASS = 'pdf-table-overlay';
  const OVERLAY_Z = 5;

  function clearPdfTableOverlays(outputContainer) {
    if (!outputContainer) return;
    const existing = outputContainer.querySelectorAll(`.${OVERLAY_CLASS}`);
    existing.forEach((el) => el.remove());
  }

  function buildOverlay(table) {
    const { bounds } = table;
    const wrapper = document.createElement('div');
    wrapper.className = OVERLAY_CLASS;
    wrapper.dataset.tableId = table.id;
    wrapper.dataset.rows = String(table.rows);
    wrapper.dataset.cols = String(table.cols);
    Object.assign(wrapper.style, {
      position: 'absolute',
      left: `${bounds.left}px`,
      top: `${bounds.top}px`,
      width: `${Math.max(1, bounds.width)}px`,
      height: `${Math.max(1, bounds.height)}px`,
      pointerEvents: 'none',
      zIndex: String(OVERLAY_Z),
      boxSizing: 'border-box',
      border: 'none',
      background: 'transparent'
    });

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', String(bounds.width));
    svg.setAttribute('height', String(bounds.height));
    svg.setAttribute('viewBox', `0 0 ${bounds.width} ${bounds.height}`);
    svg.style.position = 'absolute';
    svg.style.left = '0';
    svg.style.top = '0';
    svg.style.width = '100%';
    svg.style.height = '100%';
    svg.style.pointerEvents = 'none';
    svg.style.overflow = 'visible';

    const stroke = 'rgba(30, 120, 255, 0.35)';

    // Horizontal row separators (between rows).
    for (let i = 1; i < table.rowYs.length; i++) {
      const y = table.rowYs[i] - bounds.top;
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', '0');
      line.setAttribute('x2', String(bounds.width));
      line.setAttribute('y1', String(y));
      line.setAttribute('y2', String(y));
      line.setAttribute('stroke', stroke);
      line.setAttribute('stroke-width', '0.6');
      line.setAttribute('stroke-dasharray', '2 3');
      svg.appendChild(line);
    }

    // Vertical column separators (between columns).
    for (let i = 1; i < table.columnXs.length; i++) {
      const x = (table.columnXs[i] + table.columnRights[i - 1]) * 0.5 - bounds.left;
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('y1', '0');
      line.setAttribute('y2', String(bounds.height));
      line.setAttribute('x1', String(x));
      line.setAttribute('x2', String(x));
      line.setAttribute('stroke', stroke);
      line.setAttribute('stroke-width', '0.6');
      line.setAttribute('stroke-dasharray', '2 3');
      svg.appendChild(line);
    }

    wrapper.appendChild(svg);

    // Small badge in the corner showing rows x cols.
    const badge = document.createElement('div');
    badge.textContent = `${table.rows} \u00D7 ${table.cols}`;
    Object.assign(badge.style, {
      position: 'absolute',
      top: '-14px',
      left: '0',
      fontSize: '10px',
      lineHeight: '12px',
      padding: '1px 4px',
      color: '#1e78ff',
      background: 'rgba(255, 255, 255, 0.85)',
      border: '1px solid rgba(30, 120, 255, 0.4)',
      borderRadius: '2px',
      fontFamily: 'system-ui, sans-serif',
      pointerEvents: 'none',
      whiteSpace: 'nowrap'
    });
    wrapper.appendChild(badge);

    return wrapper;
  }

  function renderPdfTableOverlays(outputContainer, tables) {
    if (!outputContainer) return [];
    clearPdfTableOverlays(outputContainer);
    const out = [];
    if (!Array.isArray(tables)) return out;
    for (const table of tables) {
      if (!table || !table.bounds) continue;
      const el = buildOverlay(table);
      outputContainer.appendChild(el);
      out.push(el);
    }
    return out;
  }

  /**
   * Given the original stable-line array and detected tables, return a new
   * array where any line shared across multiple table cells has been split
   * into per-cell clones. This is needed so the editor's textbox rendering
   * preserves each cell's left/width instead of collapsing the column gap
   * into one wide flowing line.
   */
  function applyTableLineSplits(lines, tables) {
    if (!Array.isArray(lines) || !Array.isArray(tables) || !tables.length) {
      return lines;
    }

    // For each source line: list of (cellKey, tableId, row, col, runIdSet, bounds, singleSource).
    const splits = new Map();
    const cellLineIds = new Map();
    const tableCells = [];
    for (const t of tables) {
      if (!t || !Array.isArray(t.cells)) continue;
      for (const cell of t.cells) {
        if (cell && cell.bounds) {
          tableCells.push({ table: t, cell });
        }
        if (!cell || !Array.isArray(cell.lineIds) || !cell.lineIds.length) continue;
        if (!Array.isArray(cell.runIds) || !cell.runIds.length) continue;
        const cellKey = `${t.id}|r${cell.row}c${cell.col}`;
        cellLineIds.set(cellKey, cell.lineIds.slice());
        const runIdSet = new Set(cell.runIds);
        const singleSource = cell.lineIds.length === 1;
        const cellBounds = cell.bounds ? {
          left: num(cell.bounds.left),
          top: num(cell.bounds.top),
          width: num(cell.bounds.width),
          height: num(cell.bounds.height)
        } : null;
        for (const lineId of cell.lineIds) {
          if (!splits.has(lineId)) splits.set(lineId, []);
          splits.get(lineId).push({
            cellKey,
            tableId: t.id,
            row: cell.row,
            col: cell.col,
            runIdSet,
            cellBounds,
            singleSource
          });
        }
      }
    }

    if (!splits.size && !tableCells.length) return lines;

    // Horizontal split pass: when a source line is shared across multiple
    // cells (typical single-line row), clone the line once per cell. For
    // lines that belong to exactly one cell, keep them as-is.
    const out = [];
    // Track the produced (cellKey -> lineIds[]) so we can tag them with the
    // shared edit-group afterwards.
    const producedCellLineIds = new Map();
    function noteProduced(cellKey, lineId) {
      if (!producedCellLineIds.has(cellKey)) producedCellLineIds.set(cellKey, []);
      producedCellLineIds.get(cellKey).push(lineId);
    }

    for (const line of lines) {
      const assignments = splits.get(line.id);
      if (!assignments || !assignments.length) {
        out.push(line);
        continue;
      }
      const originalRuns = Array.isArray(line.runs) ? line.runs : [];
      if (assignments.length === 1) {
        // No horizontal split needed. Still clone so we can expand bounds
        // to match the cell (so a single-line cell in a tall row gets a
        // full-row-height textbox).
        const info = assignments[0];
        const subset = originalRuns.filter((r) => info.runIdSet.has(Number(r && r.id)));
        const runsForCell = subset.length ? subset : originalRuns;
        let produced = line;
        if (info.singleSource && info.cellBounds && originalRuns.length) {
          const clone = buildCellLineClone(line, runsForCell, info, info.cellBounds);
          // Preserve the stable-line's original id — nothing was split.
          clone.id = line.id;
          produced = clone;
        } else if (subset.length && subset.length < originalRuns.length) {
          produced = buildCellLineClone(line, subset, info, info.cellBounds);
        } else {
          produced = Object.assign({}, line, {
            __pdfTextboxBounds: info.cellBounds && info.cellBounds.width > 0 && info.cellBounds.height > 0
              ? {
                  left: info.cellBounds.left,
                  top: info.cellBounds.top,
                  width: info.cellBounds.width,
                  height: info.cellBounds.height
                }
              : line.__pdfTextboxBounds,
            __pdfTableCellRef: {
              tableId: info.tableId,
              row: info.row,
              col: info.col
            }
          });
        }
        out.push(produced);
        noteProduced(info.cellKey, produced.id);
        continue;
      }
      if (!originalRuns.length) {
        out.push(line);
        continue;
      }
      const clones = [];
      for (const info of assignments) {
        const subset = originalRuns.filter((r) => info.runIdSet.has(Number(r && r.id)));
        if (!subset.length) continue;
        clones.push(buildCellLineClone(line, subset, info, info.cellBounds));
      }
      if (!clones.length) {
        out.push(line);
      } else {
        clones.sort((a, b) => a.left - b.left);
        for (const c of clones) {
          out.push(c);
          const ref = c.__pdfTableCellRef;
          if (ref) noteProduced(`${ref.tableId}|r${ref.row}c${ref.col}`, c.id);
        }
      }
    }

    // Ruled grids can have empty cells. They still need a stable line object
    // so the textbox layer and rich editor expose the cell as an editable box.
    for (const { table, cell } of tableCells) {
      const cellKey = `${table.id}|r${cell.row}c${cell.col}`;
      if (producedCellLineIds.has(cellKey)) continue;
      const emptyLine = buildEmptyCellLine(table, cell);
      if (!emptyLine) continue;
      out.push(emptyLine);
      noteProduced(cellKey, emptyLine.id);
    }
    applyInheritedEmptyCellStyles(out, tableCells);

    // Tag every line belonging to the same cell with a shared editGroupId so
    // the rich editor groups them into a single overlay/outline. This also
    // works for the outer (row-shared) case where a single-line cell may
    // span only one source line — the group has one member.
    const byId = new Map();
    for (const l of out) if (l && l.id != null) byId.set(l.id, l);
    for (const [cellKey, ids] of producedCellLineIds) {
      if (!ids || !ids.length) continue;
      const groupId = `pdf-table-cell-${cellKey}`;
      for (const id of ids) {
        const l = byId.get(id);
        if (l) l.__textboxEditGroupId = groupId;
      }
    }

    return out;
  }

  function styleKey(style) {
    if (!style) return '';
    return [
      style.font || '',
      style.fontDisplayName || '',
      style.fontSize || '',
      style.color || '',
      style.fontWeight || '',
      style.fontStyle || ''
    ].join('\u0001');
  }

  function styleFromRun(run) {
    if (!run) return null;
    const fontSize = num(run.fontSize, NaN);
    return {
      font: typeof run.font === 'string' ? run.font : '',
      fontDisplayName: typeof run.fontDisplayName === 'string' ? run.fontDisplayName : '',
      fontSize: Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 12,
      color: run.color || '#000000',
      fontWeight: run.fontWeight || '',
      fontStyle: run.fontStyle || ''
    };
  }

  function mostCommonStyle(styles) {
    const counts = new Map();
    const byKey = new Map();
    for (const style of styles || []) {
      const key = styleKey(style);
      if (!key) continue;
      byKey.set(key, style);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let bestKey = '';
    let bestCount = -1;
    for (const [key, count] of counts) {
      if (count > bestCount) {
        bestKey = key;
        bestCount = count;
      }
    }
    return bestKey ? byKey.get(bestKey) : null;
  }

  function cellStyleFromLine(line) {
    const runStyles = (Array.isArray(line && line.runs) ? line.runs : [])
      .map(styleFromRun)
      .filter(Boolean);
    const style = runStyles.length ? mostCommonStyle(runStyles)
      : line && line.__pdfInheritedStyle ? { ...line.__pdfInheritedStyle }
      : null;
    if (!style) return null;
    return Object.assign({}, style, cellTextInsetsFromLine(line));
  }

  function cellTextInsetsFromLine(line) {
    const bounds = line && line.__pdfTextboxBounds ? line.__pdfTextboxBounds : null;
    const cellLeft = num(bounds && bounds.left, NaN);
    const cellTop = num(bounds && bounds.top, NaN);
    const cellWidth = num(bounds && bounds.width, NaN);
    const cellHeight = num(bounds && bounds.height, NaN);
    const lineLeft = num(line && line.left, NaN);
    const lineTop = num(line && line.top, NaN);
    const lineWidth = num(line && line.width, NaN);
    const lineHeight = num(line && line.height, NaN);
    const firstRun = Array.isArray(line && line.runs) && line.runs.length ? line.runs[0] : null;
    const baselineY = num(firstRun && firstRun.y, NaN);
    const out = {};
    if (Number.isFinite(cellLeft) && Number.isFinite(lineLeft)) {
      out.insetLeft = Math.max(0, lineLeft - cellLeft);
    }
    if (Number.isFinite(cellTop) && Number.isFinite(lineTop)) {
      out.insetTop = Math.max(0, lineTop - cellTop);
    }
    if (Number.isFinite(cellLeft) && Number.isFinite(cellWidth) && Number.isFinite(lineLeft) && Number.isFinite(lineWidth)) {
      out.insetRight = Math.max(0, cellLeft + cellWidth - (lineLeft + lineWidth));
    }
    if (Number.isFinite(cellTop) && Number.isFinite(cellHeight) && Number.isFinite(lineTop) && Number.isFinite(lineHeight)) {
      out.insetBottom = Math.max(0, cellTop + cellHeight - (lineTop + lineHeight));
    }
    if (Number.isFinite(cellTop) && Number.isFinite(baselineY)) {
      out.baselineInset = Math.max(0, baselineY - cellTop);
    }
    if (Number.isFinite(lineHeight) && lineHeight > 0) {
      out.lineHeight = lineHeight;
    }
    return out;
  }

  function applyStyleToEmptyLine(line, style) {
    if (!line || !style) return;
    line.__pdfInheritedStyle = { ...style };
    const bounds = line.__pdfTextboxBounds || { left: line.left, top: line.top, width: line.width, height: line.height };
    const cellLeft = num(bounds.left);
    const cellTop = num(bounds.top);
    const cellWidth = num(bounds.width);
    const cellHeight = num(bounds.height);
    const inheritedFontSize = num(style.fontSize, 12);
    const insetLeft = Math.min(Math.max(0, num(style.insetLeft, inheritedFontSize * 0.45)), Math.max(0, cellWidth - 1));
    const insetTop = Math.min(Math.max(0, num(style.insetTop, inheritedFontSize * 0.35)), Math.max(0, cellHeight - 1));
    const insetRight = Math.max(0, num(style.insetRight, insetLeft));
    const lineHeight = Math.min(
      Math.max(1, num(style.lineHeight, inheritedFontSize * 1.15)),
      Math.max(1, cellHeight - insetTop)
    );
    line.left = cellLeft + insetLeft;
    line.top = cellTop + insetTop;
    line.width = Math.max(1, cellWidth - insetLeft - Math.min(insetRight, Math.max(0, cellWidth - insetLeft - 1)));
    line.height = lineHeight;
    line.x = line.left;
    line.y = line.top + line.height * 0.5;
    const baselineY = cellTop + Math.min(
      Math.max(0, num(style.baselineInset, insetTop + lineHeight * 0.75)),
      cellHeight
    );
    if (Array.isArray(line.runs) && line.runs.length) {
      for (const run of line.runs) {
        if (!run || typeof run !== 'object') continue;
        run.x = line.left;
        run.y = baselineY;
      }
      return;
    }
    line.runs = [{
      id: NaN,
      sourceRunId: NaN,
      text: '',
      x: line.left,
      y: baselineY,
      width: 0,
      font: style.font || '',
      fontDisplayName: style.fontDisplayName || style.font || '',
      fontSize: inheritedFontSize,
      color: style.color || '#000000',
      fontWeight: style.fontWeight || '',
      fontStyle: style.fontStyle || ''
    }];
  }

  function applyInheritedEmptyCellStyles(lines, tableCells) {
    if (!Array.isArray(lines) || !lines.length || !Array.isArray(tableCells) || !tableCells.length) return;
    const linesByCell = new Map();
    for (const line of lines) {
      const ref = line && line.__pdfTableCellRef;
      if (!ref || !ref.tableId) continue;
      const key = `${ref.tableId}|r${ref.row}c${ref.col}`;
      if (!linesByCell.has(key)) linesByCell.set(key, []);
      linesByCell.get(key).push(line);
    }

    const cellsByTable = new Map();
    for (const item of tableCells) {
      const table = item && item.table;
      const cell = item && item.cell;
      if (!table || !cell) continue;
      if (!cellsByTable.has(table.id)) cellsByTable.set(table.id, []);
      cellsByTable.get(table.id).push(cell);
    }

    for (const [tableId, cells] of cellsByTable) {
      const sortedCells = cells.slice().sort((a, b) => (a.row - b.row) || (a.col - b.col));
      const allStyles = [];
      const styleByCell = new Map();
      for (const cell of sortedCells) {
        const key = `${tableId}|r${cell.row}c${cell.col}`;
        const cellLines = linesByCell.get(key) || [];
        const styles = cellLines
          .filter((line) => !line.__pdfSyntheticEmptyTableCell && String(line.text || '').trim())
          .map(cellStyleFromLine)
          .filter(Boolean);
        const style = mostCommonStyle(styles);
        if (style) {
          styleByCell.set(key, style);
          allStyles.push(style);
        }
      }
      const tableFallback = mostCommonStyle(allStyles);
      let previousStyle = tableFallback;
      for (const cell of sortedCells) {
        const key = `${tableId}|r${cell.row}c${cell.col}`;
        const ownStyle = styleByCell.get(key);
        if (ownStyle) {
          previousStyle = ownStyle;
          continue;
        }
        const inherited = previousStyle || tableFallback;
        if (!inherited) continue;
        const cellLines = linesByCell.get(key) || [];
        for (const line of cellLines) {
          if (line && line.__pdfSyntheticEmptyTableCell) applyStyleToEmptyLine(line, inherited);
        }
      }
    }
  }

  function buildEmptyCellLine(table, cell) {
    const bounds = cell && cell.bounds;
    if (!bounds) return null;
    const left = num(bounds.left);
    const top = num(bounds.top);
    const width = num(bounds.width);
    const height = num(bounds.height);
    if (!(width > 0.5 && height > 0.5)) return null;
    return {
      id: `${table.id}-empty-r${cell.row}c${cell.col}`,
      runs: [],
      runIds: [],
      sourceRunIds: [],
      primarySourceRunId: null,
      charIds: [],
      glyphPlacements: [],
      operatorGroups: [],
      text: '',
      left,
      top,
      width,
      height,
      x: left,
      y: top + height * 0.5,
      hidden: false,
      rotationDeg: 0,
      alignment: 'left',
      __pdfSyntheticEmptyTableCell: true,
      __pdfTextboxBounds: { left, top, width, height },
      __pdfTableCellRef: {
        tableId: table.id,
        row: cell.row,
        col: cell.col
      }
    };
  }

  function buildCellLineClone(line, runs, info, cellBounds) {
    const xs = runs.map((r) => num(r && r.x));
    const rights = runs.map((r) => {
      const x = num(r && r.x);
      const w = num(r && r.width);
      if (w > 0) return x + w;
      return x;
    });
    const runsLeft = xs.length ? Math.min(...xs) : num(line.left);
    const runsRight = rights.length ? Math.max(...rights) : (runsLeft + num(line.width));
    const widthFromRuns = Math.max(0, runsRight - runsLeft);

    // Keep text geometry as the actual ink/text line so editor padding
    // inside a ruled table cell is preserved. The full cell rectangle is
    // carried separately as __pdfTextboxBounds for hit targets and overlays.
    const top = num(line.top);
    const height = num(line.height);
    const left = runsLeft;
    const origWidth = num(line.width);
    const width = widthFromRuns > 2 ? widthFromRuns
      : origWidth > 0 ? Math.min(origWidth, Math.max(widthFromRuns, origWidth * 0.5))
      : widthFromRuns;

    const runIds = runs
      .map((r) => Number(r && r.id))
      .filter((v) => Number.isFinite(v));
    const sourceRunIds = runs
      .map((r) => Number(r && r.sourceRunId))
      .filter((v) => Number.isFinite(v));
    const charIds = runs.flatMap((r) => Array.isArray(r && r.charIds) ? r.charIds : []);
    const glyphPlacements = runs.flatMap((r) => Array.isArray(r && r.glyphPlacements) ? r.glyphPlacements : []);
    const operatorGroups = Array.from(new Set(
      runs.flatMap((r) => Array.isArray(r && r.operatorGroups) ? r.operatorGroups : [])
    ));
    const text = composeCellTextFromRuns(runs);

    return Object.assign({}, line, {
      id: `${line.id}-t${info.tableId}-r${info.row}c${info.col}`,
      runs,
      runIds,
      sourceRunIds,
      primarySourceRunId: sourceRunIds.length ? sourceRunIds[0] : null,
      charIds,
      glyphPlacements,
      operatorGroups,
      text,
      left,
      top,
      width,
      height,
      x: left,
      hidden: false,
      rebuiltText: undefined,
      rebuiltOperatorGroups: undefined,
      __pdfTextboxBounds: cellBounds && cellBounds.width > 0 && cellBounds.height > 0
        ? {
            left: cellBounds.left,
            top: cellBounds.top,
            width: cellBounds.width,
            height: cellBounds.height
          }
        : undefined,
      __pdfTableCellRef: {
        tableId: info.tableId,
        row: info.row,
        col: info.col
      }
    });
  }

  function composeCellTextFromRuns(runs) {
    const sorted = (Array.isArray(runs) ? runs : [])
      .slice()
      .sort((a, b) => num(a && a.x) - num(b && b.x));
    const out = [];
    for (const run of sorted) {
      const raw = String((run && run.text) || '');
      if (!raw) continue;
      out.push(raw);
    }
    return out.join('').replace(/\s+/g, ' ').trim();
  }

  // ---------------- Header / footer region grouping ----------------
  //
  // Lines in the top/bottom strip of the page get isolated from the main
  // paragraph body. Otherwise the rich editor's adjacent-line heuristic can
  // swallow a footer like "PDF Bookmark Sample" into the last paragraph
  // textbox because they share the same left margin and are only a line or
  // two apart vertically. Within a region, lines are clustered by X so that
  // a left-aligned footer label and a right-aligned page number remain two
  // separate textboxes.

  const HEADER_RATIO = 0.10;
  const FOOTER_RATIO = 0.90;

  function clusterRegionLines(regionLines, pageWidth) {
    if (!regionLines.length) return [];
    const sorted = regionLines.slice().sort((a, b) => num(a && a.left) - num(b && b.left));
    const heights = regionLines
      .map((line) => num(line && line.height))
      .filter((value) => value > 0)
      .sort((a, b) => a - b);
    const medianHeight = heights.length
      ? (heights[Math.floor((heights.length - 1) / 2)] + heights[Math.floor(heights.length / 2)]) * 0.5
      : 12;
    const gapThreshold = Math.max(32, Math.min(80, medianHeight * 2.5, (num(pageWidth) || 600) * 0.065));
    const clusters = [[sorted[0]]];
    for (let i = 1; i < sorted.length; i++) {
      const cur = sorted[i];
      const bucket = clusters[clusters.length - 1];
      const bucketRight = Math.max(...bucket.map((l) => num(l.left) + num(l.width)));
      if (num(cur.left) - bucketRight > gapThreshold) {
        clusters.push([cur]);
      } else {
        bucket.push(cur);
      }
    }
    return clusters;
  }

  function detectDocumentColumnBands(lines, pageWidth, medianHeight) {
    const pageW = num(pageWidth);
    if (!(pageW > 0) || !Array.isArray(lines) || lines.length < 8) return [];
    const anchorTol = Math.max(8, medianHeight * 0.85);
    const anchors = lines
      .filter((line) => {
        if (!line || line.__pdfTableCellRef) return false;
        const left = num(line.left);
        const width = num(line.width);
        const text = String(line.text || '').trim();
        if (!text || !(width > medianHeight)) return false;
        // Full-width headings and section rules are not column anchors.
        return width <= pageW * 0.62 && left >= -2 && left <= pageW * 0.92;
      })
      .map((line) => ({ x: num(line.left), line }))
      .sort((a, b) => a.x - b.x);
    if (anchors.length < 8) return [];

    const clusters = [];
    let current = null;
    for (const anchor of anchors) {
      if (!current || Math.abs(anchor.x - current.center) > anchorTol) {
        current = { xs: [anchor.x], lines: [anchor.line], center: anchor.x };
        clusters.push(current);
      } else {
        current.xs.push(anchor.x);
        current.lines.push(anchor.line);
        current.center = median(current.xs);
      }
    }

    const minLines = Math.max(3, Math.ceil(lines.length * 0.14));
    const real = clusters
      .filter((cluster) => new Set(cluster.lines).size >= minLines)
      .sort((a, b) => a.center - b.center);
    if (real.length < 2) return [];

    // Band boundary between adjacent columns sits in the gutter — between
    // this column's content right edge and the next column's left anchor.
    // The midpoint of the two anchors is wrong for body text: a column
    // anchored at x=32 with ~260-wide lines would get a boundary at x~174,
    // making every normal body line "cross" the band and lose its group.
    const boundaries = [];
    for (let i = 0; i + 1 < real.length; i++) {
      const cluster = real[i];
      const next = real[i + 1];
      const rights = cluster.lines
        .map((line) => num(line.left) + num(line.width))
        .sort((a, b) => a - b);
      const contentRight = rights.length
        ? rights[Math.min(rights.length - 1, Math.floor(rights.length * 0.9))]
        : cluster.center;
      let boundary = (Math.max(contentRight, cluster.center) + next.center) * 0.5;
      boundary = Math.min(Math.max(boundary, cluster.center + 10), next.center - 2);
      boundaries.push(boundary);
    }
    const bands = real.map((cluster, index) => {
      const left = index > 0 ? boundaries[index - 1] : 0;
      const right = index + 1 < real.length ? boundaries[index] : pageW;
      return {
        index,
        anchorLeft: cluster.center,
        left,
        right,
        width: Math.max(1, right - left)
      };
    });

    const usable = bands.filter((band) => band.width >= Math.max(80, pageW * 0.18));
    return usable.length >= 2 ? usable : [];
  }

  function clusterColumnParagraphs(columnLines, columnIndex, medianHeight, pageWidth) {
    if (!Array.isArray(columnLines) || !columnLines.length) return [];
    const pageW = num(pageWidth) || 600;
    const sorted = columnLines
      .slice()
      .sort((a, b) => num(a.top) - num(b.top) || num(a.left) - num(b.left));
    const groups = [];
    let current = [];
    const flush = () => {
      if (current.length) groups.push(current);
      current = [];
    };
    for (const line of sorted) {
      if (!line || !String(line.text || '').trim()) continue;
      if (!current.length) {
        current.push(line);
        continue;
      }
      const prev = current[current.length - 1];
      const prevBottom = num(prev.top) + Math.max(num(prev.height), medianHeight);
      const vGap = num(line.top) - prevBottom;
      const fontA = num(prev.runs && prev.runs[0] && prev.runs[0].fontSize, num(prev.height, medianHeight));
      const fontB = num(line.runs && line.runs[0] && line.runs[0].fontSize, num(line.height, medianHeight));
      const sizeOk = Math.min(fontA, fontB) / Math.max(fontA, fontB, 1) >= 0.72;
      const leftDelta = Math.abs(num(line.left) - num(prev.left));
      const right = num(line.left) + num(line.width);
      const prevRight = num(prev.left) + num(prev.width);
      const rightDelta = Math.abs(right - prevRight);
      const related = leftDelta <= Math.max(26, medianHeight * 2.1)
        || rightDelta <= Math.max(34, medianHeight * 2.8)
        || leftDelta <= pageW * 0.045;
      const joinsParagraph = vGap >= -2
        && vGap <= Math.max(14, medianHeight * 1.15)
        && sizeOk
        && related;
      if (joinsParagraph) {
        current.push(line);
      } else {
        flush();
        current.push(line);
      }
    }
    flush();
    return groups
      .filter((group) => group.length >= 2)
      .map((group, index) => ({
        kind: 'body-column',
        index: `${columnIndex}-${index}`,
        lines: group
      }));
  }

  function detectColumnParagraphGroups(lines, pageWidth, pageHeight) {
    const empty = { groups: [], bands: [] };
    if (!Array.isArray(lines) || !lines.length) return empty;
    const H = num(pageHeight);
    const pageW = num(pageWidth);
    if (!(H > 0) || !(pageW > 0)) return empty;
    const headerCutoff = H * HEADER_RATIO;
    const footerCutoff = H * FOOTER_RATIO;
    const body = lines.filter((line) => {
      if (!line || line.__pdfTableCellRef || line.__textboxEditGroupId) return false;
      if (Math.abs(num(line.rotationDeg)) >= 2) return false;
      const text = String(line.text || '').trim();
      if (!text) return false;
      const mid = num(line.top) + num(line.height) * 0.5;
      return mid > headerCutoff && mid < footerCutoff;
    });
    if (body.length < 8) return empty;
    const heights = body.map((line) => num(line.height)).filter((value) => value > 0);
    const medianHeight = median(heights) || 12;
    const bands = detectDocumentColumnBands(body, pageW, medianHeight);
    if (bands.length < 2) return empty;

    const byColumn = bands.map(() => []);
    for (const line of body) {
      const left = num(line.left);
      const width = num(line.width);
      const center = left + width * 0.5;
      let bestIndex = -1;
      for (let i = 0; i < bands.length; i++) {
        const band = bands[i];
        if (center >= band.left && center <= band.right) {
          bestIndex = i;
          break;
        }
      }
      if (bestIndex < 0) continue;
      const band = bands[bestIndex];
      const lineRight = left + width;
      const crossesBand = left < band.left - medianHeight || lineRight > band.right + Math.max(medianHeight * 2, band.width * 0.18);
      if (crossesBand && width > band.width * 1.25) continue;
      byColumn[bestIndex].push(line);
    }

    return {
      groups: byColumn.flatMap((columnLines, index) => clusterColumnParagraphs(columnLines, index, medianHeight, pageW)),
      bands
    };
  }

  function detectPageRegionGroups(lines, pageWidth, pageHeight) {
    if (!Array.isArray(lines) || !lines.length) return [];
    const H = num(pageHeight);
    if (!(H > 0)) return [];
    const headerCutoff = H * HEADER_RATIO;
    const footerCutoff = H * FOOTER_RATIO;
    const header = [];
    const footer = [];
    for (const l of lines) {
      if (!l) continue;
      // Skip lines already assigned to a table cell — they have their own group.
      if (l.__pdfTableCellRef) continue;
      const mid = num(l.top) + num(l.height) * 0.5;
      const pageW = num(pageWidth);
      const left = num(l.left);
      const width = num(l.width);
      const looksLikeBodyLine = pageW > 0
        && width >= pageW * 0.55
        && left <= pageW * 0.18;
      if (mid <= headerCutoff) header.push(l);
      else if (mid >= footerCutoff && !looksLikeBodyLine) footer.push(l);
    }
    const groups = [];
    const columnLayout = detectColumnParagraphGroups(lines, pageWidth, pageHeight);
    groups.push(...columnLayout.groups);
    // On column layouts, header/footer x-clustering must not bridge the
    // gutter — body text running into the footer band would otherwise merge
    // the bottom lines of every column into one cross-column group.
    const bands = columnLayout.bands;
    const splitClusterByBands = (cluster) => {
      if (!Array.isArray(bands) || bands.length < 2) return [cluster];
      const buckets = new Map();
      for (const line of cluster) {
        const width = num(line.width);
        const center = num(line.left) + width * 0.5;
        let idx = bands.findIndex((band) => center >= band.left && center <= band.right);
        if (idx >= 0 && width > bands[idx].width * 1.25) idx = -1;
        if (!buckets.has(idx)) buckets.set(idx, []);
        buckets.get(idx).push(line);
      }
      return Array.from(buckets.values());
    };
    let headerIndex = 0;
    clusterRegionLines(header, pageWidth).forEach((cluster) => {
      splitClusterByBands(cluster).forEach((part) => {
        groups.push({ kind: 'header', index: headerIndex++, lines: part });
      });
    });
    let footerIndex = 0;
    clusterRegionLines(footer, pageWidth).forEach((cluster) => {
      splitClusterByBands(cluster).forEach((part) => {
        groups.push({ kind: 'footer', index: footerIndex++, lines: part });
      });
    });
    return groups;
  }

  function applyPageRegionGrouping(lines, regionGroups) {
    if (!Array.isArray(lines) || !Array.isArray(regionGroups) || !regionGroups.length) return lines;
    const byId = new Map();
    for (const l of lines) if (l && l.id != null) byId.set(l.id, l);
    for (const g of regionGroups) {
      const groupId = `pdf-page-${g.kind}-${g.index}`;
      for (const member of g.lines) {
        const l = byId.get(member.id);
        if (!l || l.__textboxEditGroupId) continue;
        l.__textboxEditGroupId = groupId;
      }
    }
    return lines;
  }

  // ---------------- Orphan bullet merging ----------------
  //
  // When PDF layout emits a bullet glyph with a slightly different Y baseline
  // than its accompanying text, buildStableTextLineObjects can end up with a
  // tiny "•" line floating on its own. Merge it into the adjacent text line
  // whose vertical span overlaps, so the bullet renders as a prefix instead
  // of a ghost line.

  const BULLET_ONLY_RE = /^[\s\u2022\u25CF\u25CB\u25E6\u2023\u00B7*•●○◦‣·]+$/u;

  function linesYOverlap(a, b) {
    const aTop = num(a.top);
    const aBot = aTop + num(a.height);
    const bTop = num(b.top);
    const bBot = bTop + num(b.height);
    const overlap = Math.min(aBot, bBot) - Math.max(aTop, bTop);
    const minH = Math.min(num(a.height) || 1, num(b.height) || 1);
    return overlap > minH * 0.3;
  }

  function mergeOrphanBulletLines(lines) {
    if (!Array.isArray(lines) || lines.length < 2) return lines;
    const consumed = new Set();
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      if (consumed.has(i)) continue;
      const bullet = lines[i];
      if (!bullet) { out.push(bullet); continue; }
      const trimmed = String(bullet.text || '').trim();
      if (!trimmed || trimmed.length > 2 || !BULLET_ONLY_RE.test(trimmed)) {
        out.push(bullet);
        continue;
      }
      const bulletRight = num(bullet.left) + num(bullet.width);
      // Find the nearest partner line (any index, unconsumed) to the right
      // whose Y range overlaps this bullet's Y range.
      let partnerIdx = -1;
      let partnerLeft = Infinity;
      for (let j = 0; j < lines.length; j++) {
        if (j === i || consumed.has(j)) continue;
        const o = lines[j];
        if (!o || o.__pdfTableCellRef && bullet.__pdfTableCellRef
            && (o.__pdfTableCellRef.tableId !== bullet.__pdfTableCellRef.tableId
              || o.__pdfTableCellRef.row !== bullet.__pdfTableCellRef.row
              || o.__pdfTableCellRef.col !== bullet.__pdfTableCellRef.col)) {
          continue;
        }
        if (num(o.left) + 0.5 < bulletRight) continue;
        if (!linesYOverlap(bullet, o)) continue;
        if (num(o.left) < partnerLeft) {
          partnerIdx = j;
          partnerLeft = num(o.left);
        }
      }
      if (partnerIdx < 0) { out.push(bullet); continue; }
      const partner = lines[partnerIdx];
      const mergedLeft = Math.min(num(bullet.left), num(partner.left));
      const mergedRight = Math.max(
        num(bullet.left) + num(bullet.width),
        num(partner.left) + num(partner.width)
      );
      const mergedTop = Math.min(num(bullet.top), num(partner.top));
      const mergedBottom = Math.max(
        num(bullet.top) + num(bullet.height),
        num(partner.top) + num(partner.height)
      );
      const concatArr = (k) => [
        ...(Array.isArray(bullet[k]) ? bullet[k] : []),
        ...(Array.isArray(partner[k]) ? partner[k] : [])
      ];
      const mergedText = (String(bullet.text || '').replace(/\s+$/, '')
        + ' '
        + String(partner.text || '').replace(/^\s+/, '')).replace(/\s+/g, ' ').trim();
      const merged = Object.assign({}, partner, {
        // Keep partner's id so downstream references (e.g. table cell lineIds)
        // still resolve to a real line.
        text: mergedText,
        runs: concatArr('runs'),
        runIds: concatArr('runIds'),
        sourceRunIds: concatArr('sourceRunIds'),
        charIds: concatArr('charIds'),
        glyphPlacements: concatArr('glyphPlacements'),
        operatorGroups: Array.from(new Set(concatArr('operatorGroups'))),
        left: mergedLeft,
        top: mergedTop,
        width: mergedRight - mergedLeft,
        height: mergedBottom - mergedTop,
        x: mergedLeft,
        __textboxEditGroupId: partner.__textboxEditGroupId || bullet.__textboxEditGroupId || null
      });
      out.push(merged);
      consumed.add(i);
      consumed.add(partnerIdx);
    }
    return out;
  }

  const api = {
    detectPdfTables,
    extractPdfTableRuleSegments,
    extractPdfTableImageBoxes,
    renderPdfTableOverlays,
    clearPdfTableOverlays,
    applyTableLineSplits,
    detectPageRegionGroups,
    applyPageRegionGrouping,
    mergeOrphanBulletLines
  };

  if (typeof window !== 'undefined') {
    window.detectPdfTables = detectPdfTables;
    window.extractPdfTableRuleSegments = extractPdfTableRuleSegments;
    window.extractPdfTableImageBoxes = extractPdfTableImageBoxes;
    window.renderPdfTableOverlays = renderPdfTableOverlays;
    window.clearPdfTableOverlays = clearPdfTableOverlays;
    window.applyTableLineSplits = applyTableLineSplits;
    window.detectPageRegionGroups = detectPageRegionGroups;
    window.applyPageRegionGrouping = applyPageRegionGrouping;
    window.mergeOrphanBulletLines = mergeOrphanBulletLines;
    window.__pdfTableRecognition = api;
  }
})();
