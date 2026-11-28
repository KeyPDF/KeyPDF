// Diagnostic: trace ICC extraction in browser
import puppeteer from 'puppeteer';
import { readFileSync } from 'node:fs';

const PDF_PATH = '/home/tim/Downloads/ghent pdf/Ghent_PDF_Output_Suite_V50_Patches/Categories/1-CMYK/Patches/GWG010_CMYK_OP_x3.pdf';

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    userDataDir: '/tmp/kp-icc-diag',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    protocolTimeout: 60000,
  });
  const page = await browser.newPage();
  page.on('console', msg => console.log('[BROWSER]', msg.type(), msg.text()));
  page.on('pageerror', err => console.error('[PAGEERR]', err.message));

  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle2', timeout: 30000 });
  await page.waitForFunction(() => typeof window.__pdfLoadBytes === 'function', { timeout: 30000 });

  // Inject a wrapper to intercept extractCmykOutputIntentIcc
  // We can't directly access that function, but we can trace via __pdfUtils and window state
  await page.evaluate(() => {
    // Wrap parseCmykIccProfile to log calls
    if (window.__pdfUtils && window.__pdfUtils.parseCmykIccProfile) {
      const orig = window.__pdfUtils.parseCmykIccProfile.bind(window.__pdfUtils);
      window.__pdfUtils.parseCmykIccProfile = (bytes) => {
        console.log('[ICC-TRACE] parseCmykIccProfile called, bytes.length:', bytes ? bytes.length : 'null');
        if (bytes && bytes.length > 4) {
          const hdr = [bytes[0],bytes[1],bytes[2],bytes[3]].map(b => b.toString(16).padStart(2,'0')).join(' ');
          console.log('[ICC-TRACE] first 4 bytes:', hdr, '(should be 00 00 xx xx = profile size)');
          // byte 36 = 'acsp' signature
          if (bytes.length > 40) {
            const sig = String.fromCharCode(bytes[36],bytes[37],bytes[38],bytes[39]);
            console.log('[ICC-TRACE] acsp sig:', sig);
          }
        }
        const result = orig(bytes);
        console.log('[ICC-TRACE] result type:', typeof result);
        return result;
      };
      console.log('[ICC-TRACE] parseCmykIccProfile wrapped');
    } else {
      console.log('[ICC-TRACE] parseCmykIccProfile NOT available:',
        typeof window.__pdfUtils,
        window.__pdfUtils ? Object.keys(window.__pdfUtils).join(',') : 'null');
    }
  });

  const b64 = readFileSync(PDF_PATH).toString('base64');
  console.log('Loading PDF...');
  await page.evaluate(async (b64) => {
    const bin = atob(b64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    await window.__pdfLoadBytes(u, 'GWG010.pdf');
  }, b64);

  await new Promise(r => setTimeout(r, 3000));

  const result = await page.evaluate(() => {
    const ctx = window.__pdfMainCtx;
    return {
      iccLookupSet: typeof window.__kpCmykIccLookup === 'function',
      rootKey: window.__pdfRootKey || '(none)',
      hasMainCtx: !!ctx,
      // Try to get catalog object dict
      catalogDictPreview: (() => {
        try {
          if (!ctx || !ctx.objects) return 'no objects';
          const rootKey = window.__pdfRootKey;
          const obj = ctx.objects.get(rootKey);
          if (!obj) return 'catalog obj not found for key: ' + rootKey;
          return (obj.dict || obj.raw || '').slice(0, 200);
        } catch(e) { return 'err: ' + e.message; }
      })(),
      cmykTest: typeof window.__kpCmykIccLookup === 'function'
        ? window.__kpCmykIccLookup(1, 0, 0, 0).map(v => Math.round(v * 255))
        : 'not set',
      naiveTest: window.__pdfUtils?.cmykToRgb?.(1, 0, 0, 0)?.map(v => Math.round(v * 255)) || 'n/a'
    };
  });

  console.log('\n=== RESULT ===');
  console.log(JSON.stringify(result, null, 2));
  console.log('\nCyan (1,0,0,0) - expected ~[0,158,206], naive=[0,255,255]');

  await browser.close();
})().catch(e => { console.error('FATAL:', e.message); process.exit(1); });
