// Test ICC lookup values in browser vs Node.js reference
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

// Node.js reference computation
const d = new Uint8Array(readFileSync('/tmp/gwg010-icc.bin'));
const tagCount = (d[128]<<24|d[129]<<16|d[130]<<8|d[131]);
const tags = {};
for (let t = 0; t < tagCount; t++) {
  const base = 132 + t*12;
  const sig = String.fromCharCode(d[base],d[base+1],d[base+2],d[base+3]);
  const off = (d[base+4]<<24|d[base+5]<<16|d[base+6]<<8|d[base+7]);
  const sz = (d[base+8]<<24|d[base+9]<<16|d[base+10]<<8|d[base+11]);
  tags[sig] = { off, sz };
}

function nodeIccLookup(c, m, y, k) {
  const {off} = tags['A2B0'];
  const nG = d[off+10], nInE = (d[off+48]<<8|d[off+49]), nOutE = (d[off+50]<<8|d[off+51]);
  const nIn = d[off+8], nOut = d[off+9];
  const inTabOff = off + 48 + 4;
  const clutOff = inTabOff + nIn * nInE * 2;
  const G3 = nG**3, G2 = nG**2;
  const outTabOff = clutOff + nG**4 * nOut * 2;

  const readIn = (v, ch) => {
    const base = inTabOff + ch * nInE * 2;
    const i = Math.min(nInE-1, Math.floor(v * (nInE-1)));
    return ((d[base+i*2]<<8|d[base+i*2+1]) / 65535) * (nG-1);
  };
  const readOut = (v, ch) => {
    const base = outTabOff + ch * nOutE * 2;
    const i = Math.min(nOutE-1, Math.floor(v/65535*(nOutE-1)));
    return (d[base+i*2]<<8|d[base+i*2+1]) / 65535;
  };
  const readClut = (ci, mi, yi, ki) => {
    const idx = (ci*G3 + mi*G2 + yi*nG + ki) * nOut;
    return [(d[clutOff+idx*2]<<8|d[clutOff+idx*2+1]),
            (d[clutOff+(idx+1)*2]<<8|d[clutOff+(idx+1)*2+1]),
            (d[clutOff+(idx+2)*2]<<8|d[clutOff+(idx+2)*2+1])];
  };

  const cv = readIn(c, 0), mv = readIn(m, 1), yv = readIn(y, 2), kv = readIn(k, 3);
  const c0 = Math.min(nG-2, Math.floor(cv)), c1 = c0+1, cf = cv-c0;
  const m0 = Math.min(nG-2, Math.floor(mv)), m1 = m0+1, mf = mv-m0;
  const y0 = Math.min(nG-2, Math.floor(yv)), y1 = y0+1, yf = yv-y0;
  const k0 = Math.min(nG-2, Math.floor(kv)), k1 = k0+1, kf = kv-k0;

  let v0=0, v1=0, v2=0;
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
    const clut = readClut(ci, mi, yi, ki);
    const ov0 = readOut(clut[0], 0), ov1 = readOut(clut[1], 1), ov2 = readOut(clut[2], 2);
    v0 += ov0*w; v1 += ov1*w; v2 += ov2*w;
  }

  const L = v0*100, av = v1*255-128, bv = v2*255-128;
  const fy = (L+16)/116, fx = av/500+fy, fz = fy-bv/200;
  const f = v => v > 0.20689655 ? v*v*v : (v-16/116)/7.787;
  const x = 0.9642*f(fx), yn = f(fy), z = 0.8251*f(fz);
  const xd = x*0.9555766 + yn*(-0.0230393) + z*0.0631636;
  const yd = x*(-0.0282895) + yn*1.0099416 + z*0.0210077;
  const zd = x*0.0122982 + yn*(-0.0204830) + z*1.3299098;
  const lr = xd*3.2406 + yd*(-1.5372) + zd*(-0.4986);
  const lg = xd*(-0.9689) + yd*1.8758 + zd*0.0415;
  const lb = xd*0.0557 + yd*(-0.2040) + zd*1.0570;
  const gm = v => v <= 0.0031308 ? 12.92*v : 1.055*Math.pow(Math.max(0,v),1/2.4) - 0.055;
  return [Math.round(Math.max(0,Math.min(255,gm(lr)*255))),
          Math.round(Math.max(0,Math.min(255,gm(lg)*255))),
          Math.round(Math.max(0,Math.min(255,gm(lb)*255)))];
}

// Test values
const testCases = [
  [0, 0, 0, 0],   // white
  [1, 0, 0, 0],   // cyan
  [0, 1, 0, 0],   // magenta
  [0, 0, 1, 0],   // yellow
  [0, 0, 0, 1],   // black
  [0.1, 0, 0, 0], // light cyan
  [0, 0.3, 0, 0], // 30% magenta
  [0, 0.5, 0, 0], // 50% magenta
  [0.5, 0.5, 0, 0], // cyan+magenta
];

console.log('CMYK Value'.padEnd(25) + 'Node.js ref'.padEnd(20) + 'Browser');

// Launch browser
const PDF_PATH = '/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG010_CMYK_OP_x3.pdf';

const browser = await puppeteer.launch({
  headless: 'new',
  userDataDir: '/tmp/kp-icc-vals',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
  protocolTimeout: 60000,
});
const page = await browser.newPage();
await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2', timeout: 30000 });
await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });

// Load the PDF to get ICC
const b64 = readFileSync(PDF_PATH).toString('base64');
await page.evaluate(async (b64) => {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  await window.__pdfLoadBytes(u, 'GWG010.pdf');
}, b64);
await new Promise(r => setTimeout(r, 2000));

const browserResults = await page.evaluate((testCases) => {
  if (!window.__kpCmykIccLookup) return null;
  return testCases.map(([c,m,y,k]) => ({
    cmyk: [c,m,y,k],
    rgb: window.__kpCmykIccLookup(c,m,y,k).map(v => Math.round(v*255))
  }));
}, testCases);

for (let i = 0; i < testCases.length; i++) {
  const [c,m,y,k] = testCases[i];
  const nodeRef = nodeIccLookup(c, m, y, k);
  const browserRef = browserResults ? browserResults[i].rgb : 'N/A';
  const match = browserResults && nodeRef.every((v,j) => Math.abs(v - browserRef[j]) <= 2);
  console.log(
    `[${c},${m},${y},${k}]`.padEnd(25) +
    nodeRef.join(',').padEnd(20) +
    (browserResults ? browserRef.join(',') : 'N/A') +
    (match ? ' ✓' : ' ✗ DIFF')
  );
}

await browser.close();
