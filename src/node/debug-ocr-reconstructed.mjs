// Render ONLY KeyPDF's reconstructed OCR layer.
//
// The input page is flattened to a scan by default, OCR is run through the real
// editor pipeline, and the source raster/patch/images are hidden before capture.
// The resulting PNG therefore contains reconstructed OCR text on plain paper,
// with no original text pixels underneath to make the result look better.
//
// Usage:
//   node src/node/debug-ocr-reconstructed.mjs <pdf-or-image> [pageIndex=0]
//     [--dpi=200] [--output=/tmp/ocr-reconstructed.png] [--no-flatten]
//
// Requires the KeyPDF dev server on http://localhost:8000, Ghostscript for
// flattening PDFs, and ImageMagick when the input is a raster image.
import puppeteer from 'puppeteer';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, extname, join, parse, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const raw = process.argv.slice(2);
const flags = raw.filter((arg) => arg.startsWith('--'));
const positional = raw.filter((arg) => !arg.startsWith('--'));
const inputFile = positional[0];
const requestedPage = Number(positional[1] || 0);
const flatten = !flags.includes('--no-flatten');
const pixelDiff = flags.includes('--pixel-diff') || flags.includes('--diff');
const textureGlyphs = flags.includes('--texture-glyphs') || flags.includes('--texture');
const autoCalibrate = flags.includes('--auto-calibrate');
const numberFlag = (name, fallback) => {
  const flag = flags.find((arg) => arg.startsWith(`--${name}=`));
  const value = flag ? Number(flag.slice(flag.indexOf('=') + 1)) : fallback;
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const stringFlag = (name) => {
  const flag = flags.find((arg) => arg.startsWith(`--${name}=`));
  return flag ? flag.slice(flag.indexOf('=') + 1) : '';
};
const dpi = numberFlag('dpi', 200);
const deviceScaleFactor = numberFlag('scale', 2);
const candidateFont = stringFlag('candidate-font');
const candidateStroke = numberFlag('candidate-stroke', NaN);
const candidateWidthMode = stringFlag('candidate-width-mode') || 'tracking';
const candidateScaleXFactor = numberFlag('candidate-scale-x-factor', 1);
const materialThreshold = numberFlag('pixel-threshold', 64);

if (!inputFile) {
  console.error(
    'usage: node src/node/debug-ocr-reconstructed.mjs <pdf-or-image> [pageIndex=0] ' +
    '[--dpi=200] [--output=/tmp/ocr-reconstructed.png] [--no-flatten]'
  );
  process.exit(2);
}
if (!existsSync(inputFile)) {
  console.error(`ERROR: no such file: ${inputFile}`);
  process.exit(2);
}
if (!Number.isInteger(requestedPage) || requestedPage < 0) {
  console.error('ERROR: pageIndex must be a zero-based non-negative integer');
  process.exit(2);
}

const stem = basename(inputFile, extname(inputFile)).replace(/[^A-Za-z0-9._-]+/g, '-') || 'document';
const outputFile = resolve(
  stringFlag('output') ||
  join(tmpdir(), `${stem}-p${requestedPage + 1}-ocr-reconstructed.png`)
);
const outputParts = parse(outputFile);
const diffFile = resolve(
  stringFlag('diff-output') ||
  join(dirname(outputFile), `${outputParts.name}-pixel-diff.png`)
);
const sourceFile = resolve(
  stringFlag('source-output') ||
  join(dirname(outputFile), `${outputParts.name}-source.png`)
);

let loadFile = inputFile;
let loadPage = requestedPage;
const isPdf = extname(inputFile).toLowerCase() === '.pdf';
if (!isPdf) {
  if (requestedPage !== 0) {
    console.error('ERROR: image inputs only have pageIndex 0');
    process.exit(2);
  }
  loadFile = join(tmpdir(), `keypdf-ocr-reconstructed-${stem}-image.pdf`);
  try {
    // Wrap without resampling. PDF is only the document container; OCR still
    // receives the original raster pixels.
    execFileSync('magick', [inputFile, loadFile], {
      stdio: ['ignore', 'ignore', 'inherit']
    });
  } catch (error) {
    console.error(`ERROR: ImageMagick image import failed: ${error?.message || error}`);
    process.exit(1);
  }
  loadPage = 0;
  console.log(`wrapped raster image -> ${loadFile}`);
} else if (flatten) {
  loadFile = join(
    tmpdir(),
    `keypdf-ocr-reconstructed-${stem}-p${requestedPage + 1}-${dpi}dpi.pdf`
  );
  try {
    execFileSync('gs', [
      '-q', '-dNOPAUSE', '-dBATCH',
      '-sDEVICE=pdfimage24',
      `-r${dpi}`,
      `-dFirstPage=${requestedPage + 1}`,
      `-dLastPage=${requestedPage + 1}`,
      `-sOutputFile=${loadFile}`,
      inputFile
    ], { stdio: ['ignore', 'ignore', 'inherit'] });
  } catch (error) {
    console.error(`ERROR: Ghostscript flatten failed: ${error?.message || error}`);
    process.exit(1);
  }
  loadPage = 0;
  console.log(`flattened page ${requestedPage + 1} @ ${dpi}dpi -> ${loadFile}`);
}

const browser = await puppeteer.launch({
  headless: 'new',
  args: ['--no-sandbox'],
  protocolTimeout: 300000
});
const page = await browser.newPage();
await page.setViewport({ width: 1500, height: 2100, deviceScaleFactor });
page.on('pageerror', (error) => console.error(`PAGE ERROR: ${error.message}`));

try {
  if (flags.includes('--no-catalog')) {
    // Baseline mode: disable the curated-library font matcher so the rebuild
    // uses the traced scan font (for before/after comparisons).
    await page.evaluateOnNewDocument(() => { window.__KP_OCR_FONT_MATCH = false; });
  }
  await page.goto('http://localhost:8000/', {
    waitUntil: 'networkidle2',
    timeout: 60000
  });
  await page.waitForFunction(
    () => typeof window.__pdfLoadBytes === 'function',
    { timeout: 30000 }
  );

  await page.evaluate(async (base64, name) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    await window.__pdfLoadBytes(bytes, name);
  }, readFileSync(loadFile).toString('base64'), basename(loadFile));

  await page.waitForFunction(
    () => document.querySelectorAll('.pdf-page canvas').length > 0,
    { timeout: 60000 }
  );

  let sourceBuffer = null;
  if (pixelDiff) {
    const sourceRect = await page.evaluate((pageIndex) => {
      const pages = [...document.querySelectorAll('.pdf-page')];
      const pageNode = pages[pageIndex] || pages[0];
      if (!pageNode) return null;
      const rect = pageNode.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    }, loadPage);
    if (!sourceRect) throw new Error('source page unavailable for pixel diff');
    sourceBuffer = await page.screenshot({
      clip: sourceRect,
      omitBackground: false
    });
  }

  const entered = await page.evaluate(async (pageIndex) => {
    window.__currentPageIndex = pageIndex;
    const editor = window.__pdfJsonPageEditor;
    if (!editor) return { error: 'JSON page editor unavailable' };
    try {
      await editor.enter();
      return { ok: true };
    } catch (error) {
      return { error: error?.message || String(error) };
    }
  }, loadPage);
  if (entered.error) throw new Error(`editor enter failed: ${entered.error}`);

  await page.waitForFunction(
    () => document.querySelectorAll('.json-edit-textbox[data-ocr="1"]').length > 0,
    { timeout: 240000 }
  );
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready;
  });

  const reconstruction = await page.evaluate(async ({
    candidateFontUrl, stroke, widthMode, scaleXFactor, useTextureGlyphs
  }) => {
    const editor = window.__pdfJsonPageEditor;
    const editPage = editor?.state?.pageDiv;
    if (!editor || !editPage) return { error: 'OCR edit page unavailable' };

    let revealed = 0;
    try {
      revealed = useTextureGlyphs && typeof editor.debugOcrTextureCompareMode === 'function'
        ? (editor.debugOcrTextureCompareMode(true) || 0)
        : (editor.debugOcrCompareMode(true) || 0);
    } catch (error) {
      return { error: error?.message || String(error) };
    }

    if (candidateFontUrl) {
      const family = '__OcrDiffCandidate';
      const face = new FontFace(family, `url("${candidateFontUrl}")`);
      await face.load();
      document.fonts.add(face);
      const measure = document.createElement('canvas').getContext('2d');
      for (const span of editPage.querySelectorAll('.json-edit-textbox[data-ocr="1"] span')) {
        const targetWidth = span.getBoundingClientRect().width;
        const fontSize = parseFloat(span.style.fontSize) || 12;
        span.style.fontFamily = `"${family}"`;
        span.style.letterSpacing = '0px';
        if (Number.isFinite(stroke)) {
          span.style.webkitTextStroke = `${stroke}px currentColor`;
        }
        const naturalWidth = span.getBoundingClientRect().width;
        const count = Array.from(span.textContent || '').length;
        if ((widthMode === 'scale' || widthMode === 'ink') &&
            targetWidth > 0 && naturalWidth > 0) {
          let measuredWidth = naturalWidth;
          if (widthMode === 'ink') {
            measure.font = `${fontSize}px "${family}"`;
            const inkMetrics = measure.measureText(span.textContent || '');
            const inkWidth = Number(inkMetrics.actualBoundingBoxLeft) +
              Number(inkMetrics.actualBoundingBoxRight);
            if (Number.isFinite(inkWidth) && inkWidth > 0) measuredWidth = inkWidth;
          }
          span.style.transformOrigin = 'left top';
          const baseScale = targetWidth / measuredWidth;
          span.dataset.ocrCandidateBaseScale = String(baseScale);
          span.style.transform =
            `scaleX(${baseScale * (Number(scaleXFactor) || 1)})`;
        } else if (count > 1 && targetWidth > 0 && naturalWidth > 0) {
          span.style.letterSpacing = `${(targetWidth - naturalWidth) / (count - 1)}px`;
        }
        const baseline = parseFloat(span.dataset.ocrBaseline);
        if (Number.isFinite(baseline)) {
          measure.font = `${fontSize}px "${family}"`;
          const metrics = measure.measureText('Hg');
          const ascent = Number(metrics.fontBoundingBoxAscent);
          const descent = Number(metrics.fontBoundingBoxDescent);
          if (Number.isFinite(ascent) && Number.isFinite(descent)) {
            const spanBaseline = (fontSize - (ascent + descent)) / 2 + ascent;
            span.style.top = `${baseline - spanBaseline}px`;
          }
        }
      }
    }

    // Keep only reconstructed DOM text. Hide the source scan, white-cover patch,
    // imported images and any underlying viewer canvas.
    const pdfPage = editPage.closest('.pdf-page') || editPage.parentElement;
    if (pdfPage) {
      pdfPage.querySelectorAll('canvas, img, svg').forEach((node) => {
        node.style.visibility = 'hidden';
      });
    }
    editPage.style.background = '#fff';
    editPage.querySelectorAll(
      '.json-edit-background,.json-edit-ocr-patch,.json-edit-image,.json-edit-image-layer'
    ).forEach((node) => {
      node.style.visibility = 'hidden';
    });

    const style = document.createElement('style');
    style.textContent = [
      '.json-edit-page{background:#fff!important;}',
      '.json-edit-textbox,.json-edit-textbox-active{outline:none!important;border-color:transparent!important;}',
      '.json-edit-line, .json-edit-textbox span{background:transparent!important;outline:none!important;}',
      '.json-edit-resize-handle,.json-edit-rotate-handle,.json-edit-image-delete{display:none!important;}'
    ].join('');
    document.head.appendChild(style);

    const rect = editPage.getBoundingClientRect();
    const lines = editPage.querySelectorAll('.json-edit-line').length;
    const spans = editPage.querySelectorAll('.json-edit-textbox[data-ocr="1"] span').length;
    return {
      revealed,
      lines,
      spans,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
    };
  }, {
    candidateFontUrl: candidateFont,
    stroke: candidateStroke,
    widthMode: candidateWidthMode,
    scaleXFactor: candidateScaleXFactor,
    useTextureGlyphs: textureGlyphs
  });
  if (reconstruction.error) throw new Error(reconstruction.error);

  if (autoCalibrate) {
    if (!pixelDiff || !sourceBuffer) {
      throw new Error('--auto-calibrate requires --pixel-diff');
    }
    if (!candidateFont) {
      throw new Error('--auto-calibrate requires --candidate-font=<url>');
    }
    const sourceForCalibration = PNG.sync.read(Buffer.from(sourceBuffer));
    const factors = [0.995, 1, 1.005, 1.01, 1.015, 1.02, 1.025];
    const strokes = [0.4, 0.5, 0.6];
    let best = null;
    for (const stroke of strokes) {
      for (const factor of factors) {
        await page.evaluate(({ strokePx, widthFactor }) => {
          document.querySelectorAll(
            '.json-edit-textbox[data-ocr="1"] span[data-ocr-candidate-base-scale]'
          ).forEach((span) => {
            const base = Number(span.dataset.ocrCandidateBaseScale) || 1;
            span.style.webkitTextStroke = `${strokePx}px currentColor`;
            span.style.transform = `scaleX(${base * widthFactor})`;
          });
        }, { strokePx: stroke, widthFactor: factor });
        const candidateBuffer = await page.screenshot({
          clip: reconstruction.rect,
          omitBackground: false
        });
        const candidate = PNG.sync.read(Buffer.from(candidateBuffer));
        if (candidate.width !== sourceForCalibration.width ||
            candidate.height !== sourceForCalibration.height) {
          throw new Error('auto-calibration screenshot dimensions changed');
        }
        let changed = 0;
        for (let i = 0; i < candidate.data.length; i += 4) {
          const maxDelta = Math.max(
            Math.abs(sourceForCalibration.data[i] - candidate.data[i]),
            Math.abs(sourceForCalibration.data[i + 1] - candidate.data[i + 1]),
            Math.abs(sourceForCalibration.data[i + 2] - candidate.data[i + 2])
          );
          if (maxDelta > materialThreshold) changed++;
        }
        if (!best || changed < best.changed) best = { changed, stroke, factor };
      }
    }
    await page.evaluate(({ strokePx, widthFactor }) => {
      document.querySelectorAll(
        '.json-edit-textbox[data-ocr="1"] span[data-ocr-candidate-base-scale]'
      ).forEach((span) => {
        const base = Number(span.dataset.ocrCandidateBaseScale) || 1;
        span.style.webkitTextStroke = `${strokePx}px currentColor`;
        span.style.transform = `scaleX(${base * widthFactor})`;
      });
    }, { strokePx: best.stroke, widthFactor: best.factor });
    console.log(
      `auto calibration: stroke ${best.stroke}px, width factor ${best.factor}, ` +
      `>${materialThreshold} candidate ${(best.changed * 100 /
        (sourceForCalibration.width * sourceForCalibration.height)).toFixed(4)}%`
    );
  }

  await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  const reconstructionBuffer = await page.screenshot({
    path: outputFile,
    clip: reconstruction.rect,
    omitBackground: false
  });

  console.log(
    `reconstructed-only: ${reconstruction.lines} lines, ${reconstruction.spans} spans, ` +
    `${reconstruction.revealed} OCR boxes`
  );
  console.log(`wrote ${outputFile}`);

  if (pixelDiff) {
    const source = PNG.sync.read(Buffer.from(sourceBuffer));
    const rebuilt = PNG.sync.read(Buffer.from(reconstructionBuffer));
    if (source.width !== rebuilt.width || source.height !== rebuilt.height) {
      throw new Error(
        `pixel diff requires identical dimensions; original is ${source.width}x${source.height}, ` +
        `reconstruction is ${rebuilt.width}x${rebuilt.height}`
      );
    }

    const diff = new PNG({ width: source.width, height: source.height });
    pixelmatch(source.data, rebuilt.data, diff.data, source.width, source.height, {
      threshold: 0,
      includeAA: true,
      alpha: 0.15
    });

    let changed = 0;
    const thresholdCounts = new Map(
      [2, 4, 8, 12, 16, 24, 32, 48, 64].map((threshold) => [threshold, 0])
    );
    let absoluteError = 0;
    let squaredError = 0;
    let maxError = 0;
    const pixels = source.width * source.height;
    for (let i = 0; i < source.data.length; i += 4) {
      let different = false;
      let pixelMaxError = 0;
      for (let channel = 0; channel < 3; channel++) {
        const delta = Math.abs(source.data[i + channel] - rebuilt.data[i + channel]);
        if (delta) different = true;
        if (delta > pixelMaxError) pixelMaxError = delta;
        absoluteError += delta;
        squaredError += delta * delta;
        if (delta > maxError) maxError = delta;
      }
      if (different) changed++;
      for (const threshold of thresholdCounts.keys()) {
        if (pixelMaxError > threshold) {
          thresholdCounts.set(threshold, thresholdCounts.get(threshold) + 1);
        }
      }
    }

    writeFileSync(sourceFile, Buffer.from(sourceBuffer));
    writeFileSync(diffFile, PNG.sync.write(diff));
    const samples = pixels * 3;
    const changedPct = changed / pixels * 100;
    const mae = absoluteError / samples;
    const rmse = Math.sqrt(squaredError / samples);
    console.log(
      `strict pixel diff: ${changed}/${pixels} changed (${changedPct.toFixed(4)}%), ` +
      `RGB MAE ${mae.toFixed(4)}, RMSE ${rmse.toFixed(4)}, max error ${maxError}`
    );
    console.log(
      'changed pixels above max-channel threshold: ' +
      [...thresholdCounts]
        .map(([threshold, count]) => `>${threshold}: ${(count / pixels * 100).toFixed(4)}%`)
        .join(' | ')
    );
    const materialChanged = [...thresholdCounts.entries()]
      .filter(([threshold]) => threshold <= materialThreshold)
      .sort((a, b) => b[0] - a[0])[0];
    if (materialChanged) {
      const materialPct = materialChanged[1] / pixels * 100;
      console.log(
        `material pixel diff (max-channel delta >${materialChanged[0]}): ` +
        `${materialPct.toFixed(4)}%`
      );
      if (materialChanged[1] === 0) {
        throw new Error(
          'invalid 0% material diff: reconstruction is implausibly identical to the source'
        );
      }
    }
    if (changed === 0) {
      throw new Error(
        'invalid 0% diff: source and reconstruction are pixel-identical; ' +
        'the source layer probably leaked into the reconstructed capture'
      );
    }
    console.log(`wrote ${sourceFile}`);
    console.log(`wrote ${diffFile}`);
  }
} finally {
  await browser.close();
}
