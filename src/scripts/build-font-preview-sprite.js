#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { createCanvas, registerFont } = require('canvas');
const sharp = require('sharp');

const rootDir = path.resolve(__dirname, '..');
const catalogPath = path.join(rootDir, 'fonts-catalog.json');
const fontsRoot = path.join(rootDir, 'fonts-main');
const outImage = path.join(rootDir, 'font-previews.webp');
const outJson = path.join(rootDir, 'font-previews.json');

const TILE_W = 260;
const TILE_H = 48;
const COLS = 6;
const PAD_X = 14;
const BASELINE = 31;

function pickFont(entry) {
  return (entry.fonts || []).find((f) => Number(f.weight) === 400 && f.style === 'normal')
    || (entry.fonts || []).find((f) => f.style === 'normal')
    || (entry.fonts || [])[0]
    || null;
}

function cssSafeFamily(index) {
  return `KeyPdfPreviewFont${index}`;
}

function drawFallback(ctx, family, x, y) {
  const maxW = TILE_W - PAD_X * 2;
  let fontSize = 20;
  ctx.font = `${fontSize}px Arial`;
  while (ctx.measureText(family).width > maxW && fontSize > 11) {
    fontSize -= 1;
    ctx.font = `${fontSize}px Arial`;
  }
  ctx.fillStyle = '#1f2937';
  const baseline = BASELINE - Math.round((20 - fontSize) / 2);
  ctx.fillText(family, x + PAD_X, y + baseline);
}

// Base fonts from basettffonts/ that should always appear at the top of the picker.
// Each entry: { family, file } where file is relative to rootDir.
const BASE_FONT_ENTRIES = [
  { family: 'Arimo',            file: 'basettffonts/sans/Arimo-Regular.ttf' },
  { family: 'Tinos',            file: 'basettffonts/serif/Tinos-Regular.ttf' },
  { family: 'Courier Prime',    file: 'basettffonts/mono/CourierPrime-Regular.ttf' },
  { family: 'Liberation Sans',  file: 'basettffonts/LiberationSans/LiberationSans-Regular.ttf' },
  { family: 'Liberation Serif', file: 'basettffonts/LiberationSans/LiberationSerif-Regular.ttf' },
  { family: 'Liberation Mono',  file: 'basettffonts/LiberationSans/LiberationMono-Regular.ttf' },
];

async function main() {
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));

  // Deduplicate: skip base font entries that are already in the catalog by family name.
  const catalogKeys = new Set(catalog.map((e) => e.family.replace(/[^a-z0-9]+/gi, '').toLowerCase()));
  const baseFonts = BASE_FONT_ENTRIES.filter(
    (e) => !catalogKeys.has(e.family.replace(/[^a-z0-9]+/gi, '').toLowerCase())
  );

  // All entries: base fonts first (pinned to the top), then catalog fonts.
  const allEntries = [
    ...baseFonts.map((e) => ({ family: e.family, _baseFontFile: path.join(rootDir, e.file) })),
    ...catalog.map((e) => ({ ...e, _catalogEntry: true }))
  ];

  const rows = Math.ceil(allEntries.length / COLS);
  const width = COLS * TILE_W;
  const height = rows * TILE_H;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const mapping = {};
  let registered = 0;
  let missing = 0;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);

  for (let i = 0; i < allEntries.length; i++) {
    const entry = allEntries[i];
    const col = i % COLS;
    const row = Math.floor(i / COLS);
    const x = col * TILE_W;
    const y = row * TILE_H;
    const pick = entry._catalogEntry ? pickFont(entry) : null;
    const filePath = entry._baseFontFile
      || (pick ? path.join(fontsRoot, entry.dir, pick.file) : '');
    const internalFamily = cssSafeFamily(i);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, TILE_W, TILE_H);
    ctx.fillStyle = '#e5e7eb';
    ctx.fillRect(x, y + TILE_H - 1, TILE_W, 1);

    let loaded = false;
    if (filePath && fs.existsSync(filePath)) {
      try {
        registerFont(filePath, {
          family: internalFamily,
          weight: String((pick && pick.weight) || 400),
          style: (pick && pick.style) || 'normal'
        });
        loaded = true;
        registered++;
      } catch (_) {
        missing++;
      }
    } else {
      missing++;
    }

    if (loaded) {
      const maxW = TILE_W - PAD_X * 2;
      let fontSize = 20;
      ctx.font = `${fontSize}px "${internalFamily}"`;
      while (ctx.measureText(entry.family).width > maxW && fontSize > 11) {
        fontSize -= 1;
        ctx.font = `${fontSize}px "${internalFamily}"`;
      }
      ctx.fillStyle = '#111827';
      const baseline = BASELINE - Math.round((20 - fontSize) / 2);
      ctx.fillText(entry.family, x + PAD_X, y + baseline);
    } else {
      drawFallback(ctx, entry.family, x, y);
    }

    const canonicalKey = entry.family.replace(/[^a-z0-9]+/gi, '').toLowerCase();
    mapping[canonicalKey] = {
      family: entry.family,
      x,
      y,
      w: TILE_W,
      h: TILE_H
    };
  }

  const png = canvas.toBuffer('image/png');
  await sharp(png)
    .webp({ quality: 76, effort: 6 })
    .toFile(outImage);

  fs.writeFileSync(outJson, JSON.stringify({
    image: 'font-previews.webp',
    width,
    height,
    tileWidth: TILE_W,
    tileHeight: TILE_H,
    fonts: mapping,
    generatedAt: new Date().toISOString()
  }), 'utf8');

  const imageSize = fs.statSync(outImage).size;
  const total = allEntries.length;
  console.log(`font previews: ${total} fonts (${baseFonts.length} base + ${catalog.length} catalog), ${registered} rendered, ${missing} fallback`);
  console.log(`wrote ${path.relative(rootDir, outImage)} (${Math.round(imageSize / 1024)} KB)`);
  console.log(`wrote ${path.relative(rootDir, outJson)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
