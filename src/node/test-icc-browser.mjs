// Quick test: load GWG010 in browser and check if __kpCmykIccLookup is set
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';

const PDF_PATH = '/home/tim/Downloads/ghent pdf/GWG010_CMYK_OP_x3.pdf';

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    protocolTimeout: 60000,
  });
  const page = await browser.newPage();

  // Capture console output
  page.on('console', msg => console.log('[BROWSER]', msg.type(), msg.text()));
  page.on('pageerror', err => console.error('[PAGEERR]', err.message));

  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });

  const b64 = readFileSync(PDF_PATH).toString('base64');
  await page.evaluate(async (b64) => {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);

    // Monkey-patch extractCmykOutputIntentIcc path
    const origExtract = window.__pdfUtils?.parseCmykIccProfile;
    if (origExtract) {
      const origFn = origExtract;
      window.__pdfUtils.parseCmykIccProfile = function(bytes) {
        console.log('[ICC] parseCmykIccProfile called, bytes.length =', bytes?.length);
        const result = origFn.call(this, bytes);
        console.log('[ICC] result type:', typeof result);
        return result;
      };
    } else {
      console.log('[ICC] parseCmykIccProfile NOT available on __pdfUtils');
    }

    await window.__pdfLoadBytes(u, 'GWG010_CMYK_OP_x3.pdf');
  }, b64);

  // Wait for render
  await new Promise(r => setTimeout(r, 3000));

  const result = await page.evaluate(() => {
    return {
      iccLookupSet: typeof window.__kpCmykIccLookup === 'function',
      iccLookupType: typeof window.__kpCmykIccLookup,
      pdfUtils: typeof window.__pdfUtils,
      pdfUtilsHasIcc: !!(window.__pdfUtils && window.__pdfUtils.parseCmykIccProfile),
      rootKey: window.__pdfRootKey || '(none)',
      // Try cmyk conversion
      cmykResult: (typeof window.__kpCmykIccLookup === 'function')
        ? window.__kpCmykIccLookup(1, 0, 0, 0).map(v => Math.round(v * 255))
        : null,
      // Also check if utils cmykToRgb would use ICC
      cmykFromUtils: (window.__pdfUtils && window.__pdfUtils.cmykToRgb)
        ? window.__pdfUtils.cmykToRgb(1, 0, 0, 0).map(v => Math.round(v * 255))
        : null,
    };
  });

  console.log('\n=== RESULT ===');
  console.log(JSON.stringify(result, null, 2));

  // Test cyan conversion (C=1,M=0,Y=0,K=0)
  // Expected for ISO Coated v2: ~(0, 158, 206)
  // Naive formula gives: (0, 255, 255)
  console.log('\nCyan (1,0,0,0) expected: [0, 158, 206]');
  if (result.cmykFromUtils) {
    console.log('Got:', result.cmykFromUtils);
    const correct = result.cmykFromUtils[0] < 20 && result.cmykFromUtils[1] < 180 && result.cmykFromUtils[2] > 180;
    console.log('ICC applied correctly:', correct);
  }

  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
