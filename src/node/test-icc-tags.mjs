// Test ICC profile tags and rendering intents for ISO Coated v2
import { readFileSync } from 'node:fs';
import { createDeflate } from 'node:zlib';

// Load the GWG010 PDF and find the ICC profile
const pdfBytes = new Uint8Array(readFileSync('/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG010_CMYK_OP_x3.pdf'));

// Find the ICC stream (object 6 0 R based on prior analysis)
// Quick approach: search for the acsp signature in the PDF
let iccStart = -1;
for (let i = 0; i < pdfBytes.length - 4; i++) {
  if (pdfBytes[i] === 0x61 && pdfBytes[i+1] === 0x63 && pdfBytes[i+2] === 0x73 && pdfBytes[i+3] === 0x70) {
    // Could be 'acsp' - check if preceded by typical ICC profile size
    iccStart = i - 36; // acsp is at offset 36 in ICC profile
    if (iccStart >= 0) break;
  }
}

if (iccStart < 0) {
  console.log('ICC profile not found raw - need to decompress');
  // The profile is FlateDecode compressed - use the pre-saved decompressed version
  // Let's use a different approach: check the profile from our ghent test
  process.exit(1);
}

const d = pdfBytes.subarray(iccStart);
console.log('ICC profile found at offset', iccStart);
console.log('Profile size:', (d[0]<<24|d[1]<<16|d[2]<<8|d[3]));
console.log('ICC version:', d[8], d[9], d[10], d[11]);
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

console.log('\nAvailable tags:');
for (const [sig, {off, sz}] of Object.entries(tags)) {
  const typeSig = String.fromCharCode(d[off],d[off+1],d[off+2],d[off+3]);
  const isA2B = sig.startsWith('A2B');
  const line = `  ${sig}: offset=${off}, size=${sz}, type=${typeSig}${isA2B?' ← RENDERING INTENT':''}`;
  console.log(line);
}

console.log('\nRendering intent tags:');
for (const tag of ['A2B0', 'A2B1', 'A2B2', 'A2B3']) {
  if (tags[tag]) {
    const {off, sz} = tags[tag];
    const typeSig = String.fromCharCode(d[off],d[off+1],d[off+2],d[off+3]);
    console.log(`  ${tag}: type=${typeSig}, size=${sz}`);
  } else {
    console.log(`  ${tag}: NOT PRESENT`);
  }
}
