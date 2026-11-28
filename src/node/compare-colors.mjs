// Sample specific pixels from GS ref and our render to compare colors
import { PNG } from 'pngjs';
import { readFileSync } from 'node:fs';

const refPng = PNG.sync.read(readFileSync('/tmp/visual-diff-test/gs-ref.png'));
const ourPng = PNG.sync.read(readFileSync('/tmp/visual-diff-test/our-resized.png'));

console.log(`GS size: ${refPng.width}x${refPng.height}`);
console.log(`Our size: ${ourPng.width}x${ourPng.height}`);

// The "image" patch (column c) should be pure magenta raster image
// Looking at GWG010 layout: pink squares are around x=40-80%, y=30-70%
// Sample a 10x10 region in the center of the "image c" patch
// GS is 510x283, so the image patch is roughly at x=230-280, y=80-160

function avgPatch(png, x, y, w, h) {
  let r = 0, g = 0, b = 0, count = 0;
  for (let py = y; py < y + h && py < png.height; py++) {
    for (let px = x; px < x + w && px < png.width; px++) {
      const i = (py * png.width + px) * 4;
      r += png.data[i]; g += png.data[i+1]; b += png.data[i+2];
      count++;
    }
  }
  return [Math.round(r/count), Math.round(g/count), Math.round(b/count)];
}

// Sample various regions in GWG010
// Based on the 510x283 layout of the GS image
const regions = [
  { name: 'font-a-bg (top-left patch)', x: 50, y: 70, w: 60, h: 60 },
  { name: 'image-c patch center', x: 218, y: 70, w: 70, h: 70 },
  { name: 'mask-d patch center', x: 298, y: 70, w: 70, h: 70 },
  { name: 'shading-e patch center', x: 378, y: 70, w: 70, h: 70 },
  { name: 'white border area', x: 5, y: 5, w: 20, h: 20 },
  { name: 'OPM1 image-h patch center', x: 218, y: 175, w: 70, h: 70 },
  { name: 'OPM1 shading-j patch center', x: 378, y: 175, w: 70, h: 70 },
];

console.log('\nColor comparison (GS vs Our):');
console.log('Region'.padEnd(35) + 'GS (ref)'.padEnd(20) + 'Ours'.padEnd(20) + 'Diff');
for (const r of regions) {
  const gs = avgPatch(refPng, r.x, r.y, r.w, r.h);
  const ours = avgPatch(ourPng, r.x, r.y, r.w, r.h);
  const maxDiff = Math.max(Math.abs(gs[0]-ours[0]), Math.abs(gs[1]-ours[1]), Math.abs(gs[2]-ours[2]));
  console.log(
    r.name.padEnd(35) +
    `[${gs[0]},${gs[1]},${gs[2]}]`.padEnd(20) +
    `[${ours[0]},${ours[1]},${ours[2]}]`.padEnd(20) +
    `max=${maxDiff}`
  );
}

// Now let's compute what our ICC lookup gives for typical CMYK values
console.log('\n--- ICC Lookup verification ---');
console.log('We need to check: does GS use the same ICC profile as we load?');
console.log('GS uses the PDF OutputIntent ICC profile by default for CMYK→sRGB conversion');
console.log('If our ICC parser is correct, pure magenta M=1 should match GS');

// What ICC should give for pure colors (from ISO Coated v2):
// C=1,M=0,Y=0,K=0 → cyan → should be ~[0,158,206]
// C=0,M=1,Y=0,K=0 → magenta → check GS
// C=0,M=0,Y=1,K=0 → yellow → check GS
// C=0,M=0,Y=0,K=1 → black → should be ~[19,19,21]

// Sample these from GS reference image (if we can find solid color areas)
// "image c" and "mask d" patches should be solid magenta (M=1)
console.log('\nSampling "mask d" patch (should be solid M=1 magenta):');
const maskD = avgPatch(refPng, 298, 75, 70, 70);
console.log('GS RGB for M=1:', maskD);

const maskDOurs = avgPatch(ourPng, 298, 75, 70, 70);
console.log('Our RGB for M=1:', maskDOurs);

console.log('\nSampling "image c" patch (raster M=1):');
const imgC = avgPatch(refPng, 218, 75, 70, 70);
console.log('GS RGB for image M=1:', imgC);
const imgCOurs = avgPatch(ourPng, 218, 75, 70, 70);
console.log('Our RGB for image M=1:', imgCOurs);
