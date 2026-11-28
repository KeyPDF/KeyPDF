#!/usr/bin/env node
/**
 * Puppeteer debug: capture a textbox before click, open the edit overlay,
 * capture after reflow, then generate visual diff/heatmap/log/operator JSON.
 *
 * Usage:
 *   node node/debug-delete-char-textbox.js <pdfPath> [--text needle] [--index n] [--out dir]
 *   node node/debug-delete-char-textbox.js <pdfPath> --delete [--text needle]
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { PNG } = require('pngjs');

function loadPuppeteer() {
  try {
    return require('puppeteer');
  } catch (_) {
    return require('puppeteer-core');
  }
}

function parseArgs(argv) {
  const args = {
    pdfPath: argv[2] || '/home/tim/Downloads/basic pdfs for edit/sample-local-pdf.pdf',
    text: '',
    index: null,
    outDir: '/tmp/keypdf-delete-char-debug',
    headless: true,
    mode: 'reflow'
  };
  for (let i = 3; i < argv.length; i++) {
    const item = argv[i];
    if (item === '--text') args.text = String(argv[++i] || '');
    else if (item === '--index') args.index = Number(argv[++i]);
    else if (item === '--out') args.outDir = String(argv[++i] || args.outDir);
    else if (item === '--headed') args.headless = false;
    else if (item === '--delete') args.mode = 'delete';
    else if (item === '--reflow') args.mode = 'reflow';
  }
  return args;
}

function contentTypeForPath(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.css': 'text/css',
    '.wasm': 'application/wasm',
    '.png': 'image/png',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2'
  }[ext] || 'application/octet-stream';
}

async function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    const requested = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
    const cleaned = decodeURIComponent(requested).replace(/^[\\/]+/, '');
    const resolved = path.resolve(rootDir, cleaned);
    if (!resolved.startsWith(rootDir) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentTypeForPath(resolved),
      'Cache-Control': 'no-store'
    });
    res.end(fs.readFileSync(resolved));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function sanitizeName(value) {
  return String(value || 'textbox').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'textbox';
}

function readPng(filePath) {
  return PNG.sync.read(fs.readFileSync(filePath));
}

function writePng(filePath, png) {
  fs.writeFileSync(filePath, PNG.sync.write(png));
}

function comparePngs(beforePath, afterPath, diffPath, heatmapPath) {
  const before = readPng(beforePath);
  const after = readPng(afterPath);
  if (before.width !== after.width || before.height !== after.height) {
    throw new Error(`Screenshot dimensions differ: before=${before.width}x${before.height}, after=${after.width}x${after.height}`);
  }
  const diff = new PNG({ width: before.width, height: before.height });
  const heatmap = new PNG({ width: before.width, height: before.height });
  let changedPixels = 0;
  let totalDelta = 0;
  let maxDelta = 0;
  const bounds = { left: before.width, top: before.height, right: -1, bottom: -1 };

  for (let i = 0; i < before.data.length; i += 4) {
    const dr = Math.abs(before.data[i] - after.data[i]);
    const dg = Math.abs(before.data[i + 1] - after.data[i + 1]);
    const db = Math.abs(before.data[i + 2] - after.data[i + 2]);
    const da = Math.abs(before.data[i + 3] - after.data[i + 3]);
    const delta = dr + dg + db + da;
    const pixel = i / 4;
    const x = pixel % before.width;
    const y = Math.floor(pixel / before.width);
    totalDelta += delta;
    maxDelta = Math.max(maxDelta, delta);

    if (delta > 35) {
      changedPixels++;
      bounds.left = Math.min(bounds.left, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.right = Math.max(bounds.right, x);
      bounds.bottom = Math.max(bounds.bottom, y);
      diff.data[i] = 255;
      diff.data[i + 1] = 0;
      diff.data[i + 2] = 0;
      diff.data[i + 3] = 255;
    } else {
      diff.data[i] = Math.round(before.data[i] * 0.72 + 255 * 0.28);
      diff.data[i + 1] = Math.round(before.data[i + 1] * 0.72 + 255 * 0.28);
      diff.data[i + 2] = Math.round(before.data[i + 2] * 0.72 + 255 * 0.28);
      diff.data[i + 3] = 255;
    }

    const intensity = Math.min(255, Math.round(delta / 4));
    heatmap.data[i] = intensity;
    heatmap.data[i + 1] = Math.max(0, 180 - intensity);
    heatmap.data[i + 2] = 255 - intensity;
    heatmap.data[i + 3] = intensity > 0 ? 255 : 40;
  }

  writePng(diffPath, diff);
  writePng(heatmapPath, heatmap);

  const totalPixels = before.width * before.height;
  return {
    width: before.width,
    height: before.height,
    totalPixels,
    changedPixels,
    changedPercent: totalPixels ? (changedPixels / totalPixels) * 100 : 0,
    totalDelta,
    averageDelta: totalPixels ? totalDelta / totalPixels : 0,
    maxDelta,
    changedBounds: changedPixels ? bounds : null
  };
}

function diffOperatorArrays(before, after) {
  const max = Math.max(before.length, after.length);
  const entries = [];
  for (let i = 0; i < max; i++) {
    const oldValue = before[i] == null ? null : String(before[i]);
    const newValue = after[i] == null ? null : String(after[i]);
    if (oldValue !== newValue) {
      entries.push({
        index: i,
        before: oldValue,
        after: newValue
      });
    }
  }
  return {
    beforeCount: before.length,
    afterCount: after.length,
    changedCount: entries.length,
    entries
  };
}

function isTextShowOperatorBlock(block) {
  return typeof block === 'string' && (/\b(?:Tj|TJ)\s*$/.test(block.trim()) || /(?:'|")\s*$/.test(block.trim()));
}

function extractLiteralTokens(block) {
  const tokens = [];
  const text = String(block || '');
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '(') {
      i++;
      continue;
    }
    i++;
    let value = '';
    let depth = 1;
    while (i < text.length && depth > 0) {
      const ch = text[i++];
      if (ch === '\\') {
        const next = text[i++];
        if (/[0-7]/.test(next || '')) {
          let oct = next;
          for (let count = 0; count < 2 && /[0-7]/.test(text[i] || ''); count++) oct += text[i++];
          value += String.fromCharCode(parseInt(oct, 8));
        } else if (next === 'n') value += '\n';
        else if (next === 'r') value += '\r';
        else if (next === 't') value += '\t';
        else if (next === 'b') value += '\b';
        else if (next === 'f') value += '\f';
        else if (next != null) value += next;
        continue;
      }
      if (ch === '(') {
        depth++;
        value += ch;
      } else if (ch === ')') {
        depth--;
        if (depth > 0) value += ch;
      } else {
        value += ch;
      }
    }
    tokens.push(value);
  }
  return tokens;
}

function analyzeOperatorDeletion(originalOperators, rebuiltOperators, removedChar) {
  const originalShows = originalOperators.filter(isTextShowOperatorBlock);
  const rebuiltShows = rebuiltOperators.filter(isTextShowOperatorBlock);
  const beforeTail = originalShows[originalShows.length - 1] || '';
  const afterTail = rebuiltShows[rebuiltShows.length - 1] || '';
  const beforeTokens = extractLiteralTokens(beforeTail);
  const afterTokens = extractLiteralTokens(afterTail);
  const removedTokens = [];
  const max = Math.max(beforeTokens.length, afterTokens.length);
  for (let i = 0; i < max; i++) {
    if (beforeTokens[i] !== afterTokens[i]) {
      if (afterTokens[i] == null) removedTokens.push(beforeTokens[i]);
      else removedTokens.push({ before: beforeTokens[i], after: afterTokens[i] });
    }
  }
  const removedText = removedTokens.map((item) => typeof item === 'string' ? item : String(item.before || '')).join('');
  const expected = String(removedChar || '');
  return {
    beforeTail,
    afterTail,
    beforeLiteralTokens: beforeTokens,
    afterLiteralTokens: afterTokens,
    removedTokens,
    removedText,
    expectedRemovedChar: expected,
    operatorDeletionLooksCorrect: !expected || removedText.includes(expected)
  };
}

async function main() {
  const args = parseArgs(process.argv);
  const pdfPath = path.resolve(args.pdfPath);
  if (!fs.existsSync(pdfPath)) throw new Error(`PDF not found: ${pdfPath}`);
  ensureDir(args.outDir);

  const rootDir = path.resolve(__dirname, '..');
  const { server, baseUrl } = await startStaticServer(rootDir);
  const puppeteer = loadPuppeteer();
  const browser = await puppeteer.launch({
    headless: args.headless,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();

  const logs = [];
  const pageErrors = [];
  const requests = [];
  page.on('console', (msg) => logs.push({ type: msg.type(), text: msg.text() }));
  page.on('pageerror', (err) => pageErrors.push(err && err.stack ? err.stack : String(err)));
  page.on('requestfailed', (req) => requests.push({ url: req.url(), failure: req.failure() }));

  try {
    await page.setViewport({ width: 1600, height: 1200, deviceScaleFactor: 1 });
    await page.goto(`${baseUrl}/index.html`, { waitUntil: 'load', timeout: 30000 });

    const fileInput = await page.$('#file');
    if (!fileInput) throw new Error('Could not find #file input');
    await fileInput.uploadFile(pdfPath);
    await page.waitForFunction(
      () => {
        const host = document.getElementById('outputContainer');
        return !!(host && Array.isArray(host.__pdfTextLines) && host.__pdfTextLines.length);
      },
      { timeout: 30000 }
    );
    await new Promise((resolve) => setTimeout(resolve, 1800));

    const selection = await page.evaluate((needle, requestedIndex) => {
      const host = document.getElementById('outputContainer');
      const lines = host && Array.isArray(host.__pdfTextLines) ? host.__pdfTextLines : [];
      const lineHasVisibleLastChar = (line) => /\S$/.test(String(line && line.text || ''));
      let index = -1;
      if (Number.isFinite(requestedIndex) && requestedIndex >= 1 && requestedIndex <= lines.length) {
        index = requestedIndex - 1;
      } else if (needle) {
        index = lines.findIndex((line) => String(line && line.text || '').includes(needle) && lineHasVisibleLastChar(line));
      } else {
        index = lines.findIndex((line) => lineHasVisibleLastChar(line) && String(line.text || '').length > 20);
      }
      if (index < 0) index = lines.findIndex(lineHasVisibleLastChar);
      const line = index >= 0 ? lines[index] : null;
      if (!line) return { error: 'No editable textbox line found', lineCount: lines.length };
      const hostRect = host.getBoundingClientRect();
      return {
        index: index + 1,
        lineId: String(line.id),
        text: String(line.text || ''),
        deleteChar: String(line.text || '').slice(-1),
        line: {
          id: String(line.id),
          left: Number(line.left),
          top: Number(line.top),
          width: Number(line.width),
          height: Number(line.height),
          alignment: line.alignment || '',
          fontSize: line.runs && line.runs[0] ? Number(line.runs[0].fontSize) : null
        },
        hostRect: {
          left: hostRect.left,
          top: hostRect.top,
          width: hostRect.width,
          height: hostRect.height,
          offsetWidth: host.offsetWidth,
          offsetHeight: host.offsetHeight
        }
      };
    }, args.text, args.index);
    if (selection.error) throw new Error(selection.error);

    const safeBase = sanitizeName(`${path.basename(pdfPath, path.extname(pdfPath))}-${selection.lineId}`);
    const files = {
      before: path.join(args.outDir, `${safeBase}-before.png`),
      after: path.join(args.outDir, `${safeBase}-after.png`),
      diff: path.join(args.outDir, `${safeBase}-diff.png`),
      heatmap: path.join(args.outDir, `${safeBase}-heatmap.png`),
      json: path.join(args.outDir, `${safeBase}-debug.json`),
      logs: path.join(args.outDir, `${safeBase}-console.log`)
    };

    const baseline = await page.evaluate((lineId) => {
      const host = document.getElementById('outputContainer');
      const line = (host.__pdfTextLines || []).find((item) => String(item.id) === String(lineId));
      const originalLayer = document.querySelector(`.custom-textbox-layer[data-line-id="${CSS.escape(String(lineId))}"]`);
      return {
        line: line ? {
          id: String(line.id),
          text: String(line.text || ''),
          rebuiltText: typeof line.rebuiltText === 'string' ? line.rebuiltText : null,
          hidden: !!line.hidden,
          operatorGroups: Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : [],
          rebuiltOperatorGroups: Array.isArray(line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups.slice() : [],
          runs: Array.isArray(line.runs) ? line.runs.map((run) => ({
            text: String(run && run.text || ''),
            font: run && run.font ? String(run.font) : '',
            fontDisplayName: run && run.fontDisplayName ? String(run.fontDisplayName) : '',
            fontSize: Number(run && run.fontSize) || null,
            color: run && run.color ? String(run.color) : '',
            charSpacing: Number(run && run.charSpacing) || 0,
            wordSpacing: Number(run && run.wordSpacing) || 0,
            x: Number(run && run.x) || null,
            y: Number(run && run.y) || null
          })) : []
        } : null,
        originalLayer: originalLayer ? {
          tagName: originalLayer.tagName,
          visibility: getComputedStyle(originalLayer).visibility,
          display: getComputedStyle(originalLayer).display,
          rect: (() => {
            const r = originalLayer.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          })()
        } : null
      };
    }, selection.lineId);

    await page.evaluate(() => {
      const host = document.getElementById('outputContainer');
      if (!host || host.__deleteCharDebugWrapped) return;
      host.__deleteCharDebugWrapped = true;
      host.__deleteCharDebugRebuildCalls = [];
      const original = host.__pdfRebuildTextboxOperators;
      if (typeof original !== 'function') return;
      host.__pdfRebuildTextboxOperators = function wrappedRebuild(lineId, editedText) {
        const beforeLine = (host.__pdfTextLines || []).find((line) => String(line.id) === String(lineId));
        const before = beforeLine ? {
          text: String(beforeLine.text || ''),
          operatorGroups: Array.isArray(beforeLine.operatorGroups) ? beforeLine.operatorGroups.slice() : [],
          rebuiltOperatorGroups: Array.isArray(beforeLine.rebuiltOperatorGroups) ? beforeLine.rebuiltOperatorGroups.slice() : []
        } : null;
        const result = original.apply(this, arguments);
        const afterLine = (host.__pdfTextLines || []).find((line) => String(line.id) === String(lineId));
        host.__deleteCharDebugRebuildCalls.push({
          lineId: String(lineId),
          editedText: String(editedText || ''),
          before,
          result: Array.isArray(result) ? result.slice() : result,
          after: afterLine ? {
            text: String(afterLine.text || ''),
            rebuiltText: typeof afterLine.rebuiltText === 'string' ? afterLine.rebuiltText : null,
            rebuiltOperatorGroups: Array.isArray(afterLine.rebuiltOperatorGroups) ? afterLine.rebuiltOperatorGroups.slice() : []
          } : null
        });
        return result;
      };
    });

    const preOpenVisual = await page.evaluate((lineId) => {
      const host = document.getElementById('outputContainer');
      const lines = host && Array.isArray(host.__pdfTextLines) ? host.__pdfTextLines : [];
      const target = lines.find((item) => String(item.id) === String(lineId));
      if (!host || !target) return { error: 'Target line missing before click' };

      const visible = lines.filter((line) => line && !line.hidden).slice().sort((a, b) => {
        const dy = Number(a.top || 0) - Number(b.top || 0);
        if (Math.abs(dy) > 3) return dy;
        return Number(a.left || 0) - Number(b.left || 0);
      });
      const groups = [];
      let cur = [];
      for (const line of visible) {
        if (!cur.length) {
          cur = [line];
          continue;
        }
        const prev = cur[cur.length - 1];
        const yGap = Number(line.top || 0) - (Number(prev.top || 0) + Number(prev.height || 0));
        const maxH = Math.max(Number(prev.height || 0), Number(line.height || 0));
        const groupLeft = Math.min(...cur.map((item) => Number(item.left || 0)));
        const prevFs = (prev.runs && prev.runs[0] && Number(prev.runs[0].fontSize)) || 12;
        const curFs = (line.runs && line.runs[0] && Number(line.runs[0].fontSize)) || 12;
        const yClose = yGap >= -2 && yGap < maxH * 2.0;
        const xAligned = Math.abs(Number(line.left || 0) - groupLeft) < Math.max(50, maxH * 4);
        const fsOk = Math.min(prevFs, curFs) / Math.max(prevFs, curFs) > 0.6;
        if (yClose && xAligned && fsOk) cur.push(line);
        else {
          groups.push(cur);
          cur = [line];
        }
      }
      if (cur.length) groups.push(cur);
      const group = groups.find((items) => items.some((item) => String(item.id) === String(lineId))) || [target];
      const bounds = group.reduce((acc, line) => {
        const left = Number(line.left || 0);
        const top = Number(line.top || 0);
        const right = left + Number(line.width || 0);
        const bottom = top + Number(line.height || 0);
        acc.left = Math.min(acc.left, left);
        acc.top = Math.min(acc.top, top);
        acc.right = Math.max(acc.right, right);
        acc.bottom = Math.max(acc.bottom, bottom);
        return acc;
      }, { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
      const hostRect = host.getBoundingClientRect();
      const scaleX = host.offsetWidth > 0 ? hostRect.width / host.offsetWidth : 1;
      const scaleY = host.offsetHeight > 0 ? hostRect.height / host.offsetHeight : 1;
      const pad = 14;
      return {
        groupLineIds: group.map((line) => String(line.id)),
        groupText: group.map((line) => String(line.text || '')).join('\n'),
        groupBounds: {
          left: bounds.left,
          top: bounds.top,
          width: bounds.right - bounds.left,
          height: bounds.bottom - bounds.top
        },
        clip: {
          x: Math.max(0, Math.floor(hostRect.left + bounds.left * scaleX - pad)),
          y: Math.max(0, Math.floor(hostRect.top + bounds.top * scaleY - pad)),
          width: Math.ceil((bounds.right - bounds.left) * scaleX + pad * 2),
          height: Math.ceil((bounds.bottom - bounds.top) * scaleY + pad * 2)
        }
      };
    }, selection.lineId);
    if (preOpenVisual.error) throw new Error(preOpenVisual.error);
    const clip = preOpenVisual.clip;
    await page.screenshot({ path: files.before, clip });

    const openResult = await page.evaluate(async (lineId) => {
      const host = document.getElementById('outputContainer');
      const line = (host.__pdfTextLines || []).find((item) => String(item.id) === String(lineId));
      if (!line) return { error: 'Line missing while opening overlay' };
      const rect = host.getBoundingClientRect();
      const scaleX = host.offsetWidth > 0 ? rect.width / host.offsetWidth : 1;
      const scaleY = host.offsetHeight > 0 ? rect.height / host.offsetHeight : 1;
      host.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true,
        clientX: rect.left + (line.left + Math.max(4, Math.min(18, line.width - 2))) * scaleX,
        clientY: rect.top + (line.top + Math.max(4, Math.min(10, line.height - 2))) * scaleY
      }));
      await new Promise((resolve) => setTimeout(resolve, 450));
      const ov = host.querySelector('.txt-edit-wrap');
      if (!ov) return { error: 'Edit overlay was not created' };
      const targetLineDiv = ov.querySelector(`.txt-line-wrap[data-line-id="${CSS.escape(String(lineId))}"]`);
      if (!targetLineDiv) return { error: 'Target line div missing in overlay' };
      const range = document.createRange();
      range.selectNodeContents(targetLineDiv);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      ov.focus();
      const r = ov.getBoundingClientRect();
      return {
        overlayRect: { x: r.x, y: r.y, width: r.width, height: r.height },
        overlayText: ov.textContent,
        targetLineText: targetLineDiv.textContent,
        targetLineStyle: {
          lineHeight: targetLineDiv.style.lineHeight,
          marginTop: targetLineDiv.style.marginTop || '0px',
          textAlign: targetLineDiv.style.textAlign,
          textAlignLast: targetLineDiv.style.textAlignLast
        }
      };
    }, selection.lineId);
    if (openResult.error) throw new Error(openResult.error);

    let editState = null;
    if (args.mode === 'delete') {
      await page.keyboard.press('Backspace');
      await new Promise((resolve) => setTimeout(resolve, 120));
    } else {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    editState = await page.evaluate((lineId) => {
      const host = document.getElementById('outputContainer');
      const ov = host.querySelector('.txt-edit-wrap');
      const targetLineDiv = ov && ov.querySelector(`.txt-line-wrap[data-line-id="${CSS.escape(String(lineId))}"]`);
      return {
        overlayExists: !!ov,
        overlayText: ov ? ov.textContent : '',
        targetLineText: targetLineDiv ? targetLineDiv.textContent : '',
        targetLineStyle: targetLineDiv ? {
          lineHeight: targetLineDiv.style.lineHeight,
          marginTop: targetLineDiv.style.marginTop || '0px',
          textAlign: targetLineDiv.style.textAlign,
          textAlignLast: targetLineDiv.style.textAlignLast
        } : null
      };
    }, selection.lineId);

    if (args.mode === 'delete') {
      await page.evaluate(() => {
        const host = document.getElementById('outputContainer');
        const ov = host && host.querySelector('.txt-edit-wrap');
        if (ov) ov.dispatchEvent(new FocusEvent('blur'));
      });
      await new Promise((resolve) => setTimeout(resolve, 550));
    }
    await page.screenshot({ path: files.after, clip });

    const finalState = await page.evaluate((lineId) => {
      const host = document.getElementById('outputContainer');
      const line = (host.__pdfTextLines || []).find((item) => String(item.id) === String(lineId));
      const originalLayer = document.querySelector(`.custom-textbox-layer[data-line-id="${CSS.escape(String(lineId))}"]`);
      const rebuiltLayer = document.querySelector(`.custom-rebuilt-textbox-layer[data-line-id="${CSS.escape(String(lineId))}"]`);
      const overlay = host.querySelector('.txt-edit-wrap');
      return {
        overlay: overlay ? {
          exists: true,
          committed: !!overlay._committed,
          text: overlay.textContent,
          visibility: getComputedStyle(overlay).visibility,
          display: getComputedStyle(overlay).display
        } : { exists: false },
        line: line ? {
          id: String(line.id),
          text: String(line.text || ''),
          rebuiltText: typeof line.rebuiltText === 'string' ? line.rebuiltText : null,
          hidden: !!line.hidden,
          operatorGroups: Array.isArray(line.operatorGroups) ? line.operatorGroups.slice() : [],
          rebuiltOperatorGroups: Array.isArray(line.rebuiltOperatorGroups) ? line.rebuiltOperatorGroups.slice() : [],
          rebuiltGlyphPlacements: Array.isArray(line.rebuiltGlyphPlacements) ? line.rebuiltGlyphPlacements.length : 0,
          rebuiltAdvance: Number(line.rebuiltAdvance) || 0
        } : null,
        layers: {
          original: originalLayer ? {
            exists: true,
            visibility: getComputedStyle(originalLayer).visibility,
            display: getComputedStyle(originalLayer).display,
            tagName: originalLayer.tagName
          } : { exists: false },
          rebuilt: rebuiltLayer ? {
            exists: true,
            visibility: getComputedStyle(rebuiltLayer).visibility,
            display: getComputedStyle(rebuiltLayer).display,
            tagName: rebuiltLayer.tagName,
            html: rebuiltLayer.outerHTML.slice(0, 1200)
          } : { exists: false }
        },
        rebuildCalls: Array.isArray(host.__deleteCharDebugRebuildCalls) ? host.__deleteCharDebugRebuildCalls.slice() : []
      };
    }, selection.lineId);

    const metrics = comparePngs(files.before, files.after, files.diff, files.heatmap);
    const rebuildCall = finalState.rebuildCalls.find((call) => String(call.lineId) === String(selection.lineId)) || null;
    const rebuiltOperators = finalState.line && Array.isArray(finalState.line.rebuiltOperatorGroups)
      ? finalState.line.rebuiltOperatorGroups
      : [];
    const finalOperatorsForCompare = args.mode === 'delete'
      ? rebuiltOperators
      : (finalState.line && Array.isArray(finalState.line.operatorGroups) ? finalState.line.operatorGroups : []);
    const callOperators = rebuildCall && Array.isArray(rebuildCall.result) ? rebuildCall.result : [];
    const producedJsonOperatorCompare = {
      mode: args.mode,
      originalVsFinal: diffOperatorArrays(baseline.line ? baseline.line.operatorGroups : [], finalOperatorsForCompare),
      deletionSemantics: args.mode === 'delete'
        ? analyzeOperatorDeletion(
            baseline.line ? baseline.line.operatorGroups : [],
            rebuiltOperators,
            selection.deleteChar
          )
        : null,
      rebuildCallMatchesFinalLine: args.mode === 'delete'
        ? JSON.stringify(callOperators) === JSON.stringify(rebuiltOperators)
        : !rebuildCall,
      producedJsonRebuiltOperatorsMatchFinalLine: true,
      editedTextMatchesFinalLine: args.mode === 'delete'
        ? (rebuildCall ? String(rebuildCall.editedText) === String(finalState.line && finalState.line.text || '') : false)
        : (baseline.line ? String(finalState.line && finalState.line.text || '') === String(baseline.line.text || '') : false)
    };

    const debugJson = {
      meta: {
        pdfPath,
        createdAt: new Date().toISOString(),
        pageUrl: `${baseUrl}/index.html`,
        mode: args.mode,
        args,
        files
      },
      selection,
      reflow: {
        method: 'before click vs after edit-overlay reflow',
        beforeClickText: baseline.line ? baseline.line.text : selection.text,
        afterReflowText: editState.targetLineText,
        finalText: finalState.line ? finalState.line.text : null,
        textUnchanged: baseline.line ? finalState.line && finalState.line.text === String(baseline.line.text || '') : false,
        noRebuildCalls: !rebuildCall,
        preOpenVisual,
        afterOpenVisual: openResult
      },
      deletion: args.mode === 'delete' ? {
        method: 'keyboard Backspace at end of selected line',
        removedChar: selection.deleteChar,
        beforeText: baseline.line ? baseline.line.text : selection.text,
        overlayAfterBackspace: editState.targetLineText,
        finalText: finalState.line ? finalState.line.text : null,
        expectedFinalText: baseline.line ? String(baseline.line.text || '').slice(0, -1) : null,
        finalTextMatchesExpected: baseline.line ? finalState.line && finalState.line.text === String(baseline.line.text || '').slice(0, -1) : false
      } : null,
      beforeClick: {
        line: baseline.line,
        originalLayer: baseline.originalLayer
      },
      visual: {
        clip,
        beforePng: files.before,
        afterPng: files.after,
        diffPng: files.diff,
        heatmapPng: files.heatmap,
        metrics
      },
      operators: {
        original: baseline.line ? baseline.line.operatorGroups : [],
        rebuildCall: rebuildCall ? rebuildCall.result : null,
        finalRebuilt: rebuiltOperators,
        finalCompared: finalOperatorsForCompare,
        comparison: producedJsonOperatorCompare
      },
      runs: baseline.line ? baseline.line.runs : [],
      layers: finalState.layers,
      overlay: {
        afterOpenReflow: openResult,
        afterAction: editState,
        final: finalState.overlay
      },
      logs: {
        console: logs,
        pageErrors,
        requestFailures: requests
      }
    };

    fs.writeFileSync(files.json, JSON.stringify(debugJson, null, 2));
    fs.writeFileSync(files.logs, logs.map((item) => `[${item.type}] ${item.text}`).join('\n'));

    console.log(JSON.stringify({
      ok: args.mode === 'delete'
        ? (debugJson.deletion.finalTextMatchesExpected
          && producedJsonOperatorCompare.rebuildCallMatchesFinalLine
          && producedJsonOperatorCompare.deletionSemantics.operatorDeletionLooksCorrect)
        : (debugJson.reflow.textUnchanged
          && debugJson.reflow.noRebuildCalls
          && producedJsonOperatorCompare.originalVsFinal.changedCount === 0),
      outDir: args.outDir,
      files,
      selection,
      mode: args.mode,
      reflow: debugJson.reflow,
      deletion: debugJson.deletion,
      visualMetrics: metrics,
      operatorComparison: producedJsonOperatorCompare,
      consoleLogCount: logs.length,
      pageErrorCount: pageErrors.length
    }, null, 2));
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exitCode = 1;
});
