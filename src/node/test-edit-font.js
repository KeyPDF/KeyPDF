const puppeteer = require('puppeteer');
const path = require('path');
const http = require('http');
const fs = require('fs');

function contentTypeForPath(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  switch (ext) {
    case '.html': return 'text/html; charset=utf-8';
    case '.js': return 'application/javascript';
    case '.css': return 'text/css';
    case '.ttf': return 'font/ttf';
    case '.otf': return 'font/otf';
    case '.pfa': return 'font/type1';
    case '.pdf': return 'application/pdf';
    default: return 'application/octet-stream';
  }
}

async function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(req.url.split('?')[0]);
    const filePath = path.join(rootDir, urlPath);

    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    res.writeHead(200, { 'Content-Type': contentTypeForPath(filePath) });
    fs.createReadStream(filePath).pipe(res);
  });

  return new Promise((resolve) => {
    server.listen(0, () => {
      const port = server.address().port;
      resolve({ server, port });
    });
  });
}

(async () => {
  const pdfPath = process.argv[2] || '/home/tim/Downloads/Гайд__Как_управлять_людьми_.pdf';
  const headless = process.argv.includes('--headful') ? false : true;

  // Start HTTP server
  const rootDir = path.resolve(__dirname, '..');
  const { server, port } = await startStaticServer(rootDir);
  console.log(`HTTP server started on port ${port}`);

  const browser = await puppeteer.launch({
    headless,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();

  // Collect console messages
  const consoleLogs = [];
  page.on('console', msg => {
    const text = msg.text();
    consoleLogs.push(text);
    console.log('BROWSER:', text);
  });

  page.on('pageerror', error => {
    console.log('PAGE ERROR:', error.message);
  });

  // Navigate to the PDF viewer
  const viewerUrl = `http://localhost:${port}/index.html`;

  console.log('Opening:', viewerUrl);
  await page.goto(viewerUrl, { waitUntil: 'load', timeout: 30000 });

  // Load the PDF via file input
  console.log('Loading PDF:', pdfPath);
  const fileInput = await page.$('input[type="file"]');
  if (fileInput) {
    await fileInput.uploadFile(pdfPath);
    await new Promise(r => setTimeout(r, 5000)); // Wait for PDF to load and render
  } else {
    console.log('File input not found');
    await browser.close();
    server.close();
    return;
  }
  console.log('\n=== PDF loaded, waiting for page render ===\n');

  // Check what elements exist
  const pageInfo = await page.evaluate(() => {
    const selectors = [
      '.page-container',
      '#page-container-0',
      'canvas',
      '#pdfCanvas',
      '[class*="page"]',
      '[id*="page"]'
    ];

    const found = {};
    selectors.forEach(sel => {
      const els = document.querySelectorAll(sel);
      if (els.length > 0) {
        found[sel] = els.length;
      }
    });

    return found;
  });

  console.log('Page elements found:', pageInfo);

  if (!Object.keys(pageInfo).length) {
    console.log('No page elements found. Taking screenshot...');
    await page.screenshot({ path: '/tmp/debug-font-issue/failed-load.png', fullPage: true });
    console.log('Screenshot saved. Exiting.');
    await browser.close();
    server.close();
    return;
  }

  await new Promise(r => setTimeout(r, 2000));

  // Find and click edit button
  console.log('\n=== Finding edit button ===\n');
  const editBtnInfo = await page.evaluate(() => {
    // Try different selectors
    const selectors = ['#editBtn', 'button:contains("Edit")', '[onclick*="edit"]', 'button', '.edit-btn'];
    let found = null;

    // Get all buttons
    const buttons = Array.from(document.querySelectorAll('button'));
    const editButton = buttons.find(btn =>
      btn.textContent.includes('Edit') || btn.id.includes('edit')
    );

    if (editButton) {
      editButton.click();
      return { found: true, id: editButton.id, text: editButton.textContent };
    }

    return { found: false, buttonCount: buttons.length, buttonTexts: buttons.map(b => b.textContent).slice(0, 10) };
  });

  console.log('Edit button info:', editBtnInfo);
  await new Promise(r => setTimeout(r, 2000));

  // Click on the text "КАК УПРАВЛЯТЬ ЛЮДЬМИ" which is visible in the middle
  console.log('\n=== Clicking on text to edit ===\n');

  // Get canvas position and click on the text
  const clickInfo = await page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    if (!canvas) return { success: false, msg: 'No canvas found' };

    const rect = canvas.getBoundingClientRect();
    // Click on the middle of the text which appears to be centered
    const clickX = rect.left + rect.width / 2;
    const clickY = rect.top + rect.height / 2 + 30; // Slightly below center where text is

    canvas.click();

    // Also try clicking at the specific coordinates
    const event = new MouseEvent('click', {
      view: window,
      bubbles: true,
      cancelable: true,
      clientX: clickX,
      clientY: clickY
    });
    canvas.dispatchEvent(event);

    return { success: true, x: clickX, y: clickY, rect };
  });

  console.log('Click info:', clickInfo);
  await new Promise(r => setTimeout(r, 3000));

  // Check editor state
  console.log('\n=== Checking editor state ===\n');
  const editorState = await page.evaluate(() => {
    return {
      hasEditorV2: !!window.editorV2,
      hasEditor: !!window.editor,
      editBtnExists: !!document.getElementById('editBtn'),
      editBtnText: document.getElementById('editBtn')?.textContent,
      hasEditInput: !!document.querySelector('.edit-hidden-input'),
      hasActiveTextbox: !!(window.editorV2 && window.editorV2.activeTextbox),
      textSelectionModel: !!document.querySelector('canvas')?.__pdfTextSelectionModel
    };
  });

  console.log('Editor state:', editorState);

  // Get the computed style of the edit input
  console.log('\n=== Checking edit input styles ===\n');
  const inputStyle = await page.evaluate(() => {
    const input = document.querySelector('.edit-hidden-input');
    if (!input) return null;

    const computed = window.getComputedStyle(input);
    return {
      fontFamily: computed.fontFamily,
      fontWeight: computed.fontWeight,
      fontStyle: computed.fontStyle,
      fontSize: computed.fontSize
    };
  });

  // Get detailed font setup information
  const fontSetup = await page.evaluate(() => {
    if (!window.editorV2 || !window.editorV2.activeTextbox) return null;

    const textbox = window.editorV2.activeTextbox;
    const props = textbox.textbox?.properties || {};

    // Get the actual font cache entry
    let cacheEntry = null;
    if (textbox.font) {
      cacheEntry = {
        name: textbox.font.name,
        cssFamily: textbox.font.cssFamily,
        cssStyle: textbox.font.cssStyle,
        cssWeight: textbox.font.cssWeight,
        type: textbox.font.type
      };
    }

    return {
      // From textbox properties
      propsFont: props.font,
      propsFontDisplayName: props.fontDisplayName,
      propsFontSize: props.fontSize,

      // From activeTextbox
      fontCssFamily: textbox.fontCssFamily,
      fontStyle: textbox.fontStyle,
      fontWeight: textbox.fontWeight,
      font: textbox.font ? 'present' : 'null',
      fontEntry: textbox.fontEntry ? 'present' : 'null',

      // Resolved
      resolvedFamily: textbox.getResolvedFontFamily ? textbox.getResolvedFontFamily() : 'N/A',

      // Cache entry details
      cacheEntry
    };
  });

  console.log('\n=== Font Setup Details ===');
  console.log(JSON.stringify(fontSetup, null, 2));

  if (inputStyle) {
    console.log('\n=== Edit Input Computed Style ===');
    console.log(JSON.stringify(inputStyle, null, 2));
  } else {
    console.log('No edit input found');
    // If no edit input, try to manually start editing
    console.log('Attempting to manually trigger edit...');
    await page.evaluate(() => {
      if (window.editorV2 && document.querySelector('canvas')) {
        const canvas = document.querySelector('canvas');
        const rect = canvas.getBoundingClientRect();
        // Try to click at page coordinates
        const x = 100; // PDF coordinates
        const y = 100;

        if (window.editorV2.handleCanvasClick) {
          window.editorV2.handleCanvasClick({ clientX: rect.left + 200, clientY: rect.top + 200 });
        }
      }
    });
    await new Promise(r => setTimeout(r, 2000));
  }

  // Take screenshot
  await page.screenshot({ path: '/tmp/debug-font-issue/edit-mode-screenshot.png', fullPage: true });
  console.log('\nScreenshot saved to /tmp/debug-font-issue/edit-mode-screenshot.png');

  // Filter and display EditableTextbox logs
  console.log('\n=== EditableTextbox Font Setup Logs ===');
  const fontLogs = consoleLogs.filter(log => log.includes('EditableTextbox') || log.includes('Font setup'));
  fontLogs.forEach(log => console.log(log));

  console.log('\n=== Test complete. Browser will stay open for 5 seconds ===');
  await new Promise(r => setTimeout(r, 5000));

  await browser.close();
  server.close();
})().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
