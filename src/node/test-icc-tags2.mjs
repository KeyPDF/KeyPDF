// Extract and analyze ICC profile tags from GWG010 PDF via Node.js
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const pdfBytes = readFileSync('/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG010_CMYK_OP_x3.pdf');
const pdfText = pdfBytes.toString('latin1');

// Find object 6 (DestOutputProfile stream per prior analysis)
// Search for "6 0 obj"
function findObjStream(text, bytes, objNum) {
  const pattern = `\n${objNum} 0 obj`;
  const idx = text.indexOf(pattern);
  if (idx < 0) return null;

  const dictStart = text.indexOf('<<', idx);
  const dictEnd = text.indexOf('>>', dictStart) + 2;
  const dictStr = text.slice(dictStart, dictEnd);

  const lenMatch = dictStr.match(/\/Length\s+(\d+)/);
  if (!lenMatch) return null;
  const streamLen = parseInt(lenMatch[1]);

  const streamKeyword = text.indexOf('stream', dictEnd);
  let dataStart = streamKeyword + 6;
  if (bytes[dataStart] === 0x0D && bytes[dataStart+1] === 0x0A) dataStart += 2;
  else if (bytes[dataStart] === 0x0A) dataStart += 1;

  const compressed = bytes.slice(dataStart, dataStart + streamLen);
  const hasFlate = dictStr.includes('FlateDecode') || dictStr.includes('Flate');

  return { dictStr, compressed, hasFlate };
}

// Try to find the ICC profile stream - look for a large FlateDecode stream
let iccBytes = null;

// Find all objects with FlateDecode streams and try to inflate them
const objPattern = /\n(\d+) 0 obj/g;
let m;
while ((m = objPattern.exec(pdfText)) !== null) {
  const objNum = parseInt(m[1]);
  try {
    const obj = findObjStream(pdfText, pdfBytes, objNum);
    if (!obj || !obj.hasFlate) continue;
    if (!obj.dictStr.includes('ColorSpace') && !obj.dictStr.includes('ICCBased') &&
        obj.compressed.length < 100000) continue;  // ICC profiles are large

    try {
      const decompressed = inflateSync(obj.compressed);
      // Check if it's an ICC profile (starts with size and has 'acsp' at offset 36)
      if (decompressed.length > 100 &&
          decompressed[36] === 0x61 && decompressed[37] === 0x63 &&
          decompressed[38] === 0x73 && decompressed[39] === 0x70) {
        console.log(`Found ICC profile in object ${objNum}, decompressed size: ${decompressed.length}`);
        iccBytes = decompressed;
        break;
      }
    } catch (_) {}
  } catch (_) {}
}

if (!iccBytes) {
  // Try searching for large FlateDecode streams
  console.log('Scanning for large FlateDecode streams...');
  const re = /(\d+) 0 obj[\s\S]*?stream\r?\n/g;
  let m2;
  while ((m2 = re.exec(pdfText)) !== null) {
    // Simplified check for large streams
  }
  console.log('ICC profile not found. Trying byte scan for compressed ICC...');
  // Look for zlib header (78 9C or 78 DA) near an ICC-like stream
  for (let i = 0; i < pdfBytes.length - 100; i++) {
    if ((pdfBytes[i] === 0x78 && (pdfBytes[i+1] === 0x9C || pdfBytes[i+1] === 0xDA || pdfBytes[i+1] === 0x01)) ) {
      try {
        const rest = pdfBytes.slice(i, Math.min(i + 2000000, pdfBytes.length));
        const dec = inflateSync(rest);
        if (dec.length > 100 && dec[36] === 0x61 && dec[37] === 0x63 && dec[38] === 0x73 && dec[39] === 0x70) {
          console.log(`Found ICC at byte ${i}, decompressed to ${dec.length} bytes`);
          iccBytes = dec;
          break;
        }
      } catch (_) {}
    }
  }
}

if (!iccBytes) {
  console.error('Could not find ICC profile');
  process.exit(1);
}

const d = iccBytes;
console.log('\n=== ICC Profile Analysis ===');
console.log('Size:', (d[0]<<24|d[1]<<16|d[2]<<8|d[3]));
console.log('Version:', `${d[8]}.${d[9]}`);
console.log('Device class:', String.fromCharCode(d[4],d[5],d[6],d[7]));
console.log('Color space:', String.fromCharCode(d[16],d[17],d[18],d[19]));
console.log('PCS:', String.fromCharCode(d[20],d[21],d[22],d[23]));

const tagCount = (d[128]<<24|d[129]<<16|d[130]<<8|d[131]);
console.log('Tag count:', tagCount);

const tags = {};
for (let t = 0; t < tagCount; t++) {
  const base = 132 + t*12;
  if (base+12 > d.length) break;
  const sig = String.fromCharCode(d[base],d[base+1],d[base+2],d[base+3]);
  const off = (d[base+4]<<24|d[base+5]<<16|d[base+6]<<8|d[base+7]);
  const sz  = (d[base+8]<<24|d[base+9]<<16|d[base+10]<<8|d[base+11]);
  tags[sig] = { off, sz };
}

// Check rendering intent tags
console.log('\nRendering intent tags:');
for (const tag of ['A2B0', 'A2B1', 'A2B2', 'A2B3']) {
  if (tags[tag]) {
    const {off, sz} = tags[tag];
    const typeSig = off + 4 <= d.length ? String.fromCharCode(d[off],d[off+1],d[off+2],d[off+3]) : 'N/A';
    const nIn = off + 8 < d.length ? d[off+8] : 0;
    const nOut = off + 9 < d.length ? d[off+9] : 0;
    const nG = off + 10 < d.length ? d[off+10] : 0;
    console.log(`  ${tag}: type=${typeSig}, size=${sz}, nIn=${nIn}, nOut=${nOut}, nGrid=${nG}`);
  } else {
    console.log(`  ${tag}: NOT PRESENT`);
  }
}

// Now compute magenta for both A2B0 and A2B1
function computeIcc(d, tagSig) {
  // Find the tag
  const tagCount2 = (d[128]<<24|d[129]<<16|d[130]<<8|d[131]);
  let off = -1, sz = 0;
  for (let t = 0; t < tagCount2; t++) {
    const base = 132 + t*12;
    const sig = String.fromCharCode(d[base],d[base+1],d[base+2],d[base+3]);
    if (sig === tagSig) {
      off = (d[base+4]<<24|d[base+5]<<16|d[base+6]<<8|d[base+7]);
      sz = (d[base+8]<<24|d[base+9]<<16|d[base+10]<<8|d[base+11]);
      break;
    }
  }
  if (off < 0) return null;

  const typeSig = String.fromCharCode(d[off],d[off+1],d[off+2],d[off+3]);
  if (typeSig !== 'mft2') { console.log(`  ${tagSig} type=${typeSig}, not mft2, skipping`); return null; }

  const nIn = d[off+8], nOut = d[off+9], nG = d[off+10];
  const hdrEnd = off + 48;
  const nInE = (d[hdrEnd]<<8|d[hdrEnd+1]);
  const nOutE = (d[hdrEnd+2]<<8|d[hdrEnd+3]);

  const inTabOff = hdrEnd + 4;
  const clutOff = inTabOff + nIn * nInE * 2;
  const clutTotal = nG**nIn * nOut;
  const outTabOff = clutOff + clutTotal * 2;

  // Check PCS
  const pcs = String.fromCharCode(d[20],d[21],d[22],d[23]);
  const isLab = pcs.trimEnd() === 'Lab';

  // Read input curves
  const inCurves = [];
  for (let ch = 0; ch < nIn; ch++) {
    const curve = new Uint16Array(nInE);
    const base = inTabOff + ch * nInE * 2;
    for (let j = 0; j < nInE; j++) curve[j] = (d[base+j*2]<<8)|d[base+j*2+1];
    inCurves.push(curve);
  }

  // Read output curves
  const outCurves = [];
  for (let ch = 0; ch < nOut; ch++) {
    const curve = new Uint16Array(nOutE);
    const base = outTabOff + ch * nOutE * 2;
    for (let j = 0; j < nOutE; j++) curve[j] = (d[base+j*2]<<8)|d[base+j*2+1];
    outCurves.push(curve);
  }

  // Read CLUT
  const G2 = nG*nG, G3 = nG*nG*nG;
  function getClut(ci, mi, yi, ki) {
    const idx = (ci*G3 + mi*G2 + yi*nG + ki) * nOut;
    return [
      (d[clutOff + idx*2]<<8)|d[clutOff + idx*2+1],
      (d[clutOff + (idx+1)*2]<<8)|d[clutOff + (idx+1)*2+1],
      (d[clutOff + (idx+2)*2]<<8)|d[clutOff + (idx+2)*2+1],
    ];
  }

  function labToSrgb(L, a, b) {
    const fy = (L+16)/116, fx = a/500+fy, fz = fy-b/200;
    const f = v => v > 0.20689655 ? v*v*v : (v-16/116)/7.787;
    const x = 0.9642*f(fx), y = f(fy), z = 0.8251*f(fz);
    const xd = x*0.9555766 + y*(-0.0230393) + z*0.0631636;
    const yd = x*(-0.0282895) + y*1.0099416 + z*0.0210077;
    const zd = x*0.0122982 + y*(-0.0204830) + z*1.3299098;
    const lr = xd*3.2406 + yd*(-1.5372) + zd*(-0.4986);
    const lg = xd*(-0.9689) + yd*1.8758 + zd*0.0415;
    const lb = xd*0.0557 + yd*(-0.2040) + zd*1.0570;
    const gm = v => v <= 0.0031308 ? 12.92*v : 1.055*Math.pow(Math.max(0,v), 1/2.4) - 0.055;
    return [Math.round(Math.max(0,Math.min(255, gm(lr)*255))),
            Math.round(Math.max(0,Math.min(255, gm(lg)*255))),
            Math.round(Math.max(0,Math.min(255, gm(lb)*255)))];
  }

  // Test specific CMYK values
  const testCases = [
    {name:'White (0,0,0,0)', c:0, m:0, y:0, k:0},
    {name:'Cyan (1,0,0,0)', c:1, m:0, y:0, k:0},
    {name:'Magenta (0,1,0,0)', c:0, m:1, y:0, k:0},
    {name:'Yellow (0,0,1,0)', c:0, m:0, y:1, k:0},
    {name:'Black (0,0,0,1)', c:0, m:0, y:0, k:1},
    {name:'C+M (1,1,0,0)', c:1, m:1, y:0, k:0},
    {name:'M+Y (0,1,1,0)', c:0, m:1, y:1, k:0},
  ];

  const results = [];
  for (const tc of testCases) {
    const applyIn = (v, ch) => {
      const i = Math.min(nInE-1, Math.floor(v * (nInE-1)));
      return inCurves[ch][i] / 65535 * (nG-1);
    };
    const cv = applyIn(tc.c, 0), mv = applyIn(tc.m, 1), yv = applyIn(tc.y, 2), kv = applyIn(tc.k, 3);
    const c0 = Math.min(nG-2, Math.floor(cv)), c1 = c0+1, cf = cv-c0;
    const m0 = Math.min(nG-2, Math.floor(mv)), m1 = m0+1, mf = mv-m0;
    const y0 = Math.min(nG-2, Math.floor(yv)), y1 = y0+1, yf = yv-y0;
    const k0 = Math.min(nG-2, Math.floor(kv)), k1 = k0+1, kf = kv-k0;

    let r=0, g=0, b=0;
    const corners = [
      [c0,m0,y0,k0,(1-cf)*(1-mf)*(1-yf)*(1-kf)],[c0,m0,y0,k1,(1-cf)*(1-mf)*(1-yf)*kf],
      [c0,m0,y1,k0,(1-cf)*(1-mf)*yf*(1-kf)],[c0,m0,y1,k1,(1-cf)*(1-mf)*yf*kf],
      [c0,m1,y0,k0,(1-cf)*mf*(1-yf)*(1-kf)],[c0,m1,y0,k1,(1-cf)*mf*(1-yf)*kf],
      [c0,m1,y1,k0,(1-cf)*mf*yf*(1-kf)],[c0,m1,y1,k1,(1-cf)*mf*yf*kf],
      [c1,m0,y0,k0,cf*(1-mf)*(1-yf)*(1-kf)],[c1,m0,y0,k1,cf*(1-mf)*(1-yf)*kf],
      [c1,m0,y1,k0,cf*(1-mf)*yf*(1-kf)],[c1,m0,y1,k1,cf*(1-mf)*yf*kf],
      [c1,m1,y0,k0,cf*mf*(1-yf)*(1-kf)],[c1,m1,y0,k1,cf*mf*(1-yf)*kf],
      [c1,m1,y1,k0,cf*mf*yf*(1-kf)],[c1,m1,y1,k1,cf*mf*yf*kf],
    ];

    for (const [ci,mi,yi,ki,w] of corners) {
      if (w < 1e-9) continue;
      const clut = getClut(ci, mi, yi, ki);
      const applyOut = (v, ch) => {
        const i = Math.min(nOutE-1, Math.floor(v/65535*(nOutE-1)));
        return outCurves[ch][i] / 65535;
      };
      const v0 = applyOut(clut[0], 0), v1 = applyOut(clut[1], 1), v2 = applyOut(clut[2], 2);
      let rgb;
      if (isLab) {
        const L = v0*100, av = v1*255-128, bv = v2*255-128;
        rgb = labToSrgb(L, av, bv);
      }
      r += rgb[0]*w; g += rgb[1]*w; b += rgb[2]*w;
    }
    results.push({name: tc.name, rgb: [Math.round(r), Math.round(g), Math.round(b)]});
  }
  return results;
}

const results0 = computeIcc(d, 'A2B0');
const results1 = computeIcc(d, 'A2B1');

console.log('\n=== Color lookup comparison ===');
console.log('CMYK Value'.padEnd(25) + 'A2B0 (Perceptual)'.padEnd(22) + 'A2B1 (RelColori)'.padEnd(22) + 'GS observed');
const gsValues = {
  'White (0,0,0,0)': [255,255,255],
  'Cyan (1,0,0,0)': [0, 158, 207],  // expected
  'Magenta (0,1,0,0)': [247, 214, 228], // from pixel sampling
  'Yellow (0,0,1,0)': [255, 255, 0],  // estimated
  'Black (0,0,0,1)': [19, 19, 21],   // expected
};

if (results0 && results1) {
  for (let i = 0; i < results0.length; i++) {
    const gs = gsValues[results0[i].name] || '?';
    const gsStr = Array.isArray(gs) ? `[${gs.join(',')}]` : gs;
    console.log(
      results0[i].name.padEnd(25) +
      `[${results0[i].rgb.join(',')}]`.padEnd(22) +
      `[${results1[i].rgb.join(',')}]`.padEnd(22) +
      gsStr
    );
  }
}
