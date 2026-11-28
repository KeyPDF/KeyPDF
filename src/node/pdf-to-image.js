const { JSDOM } = require('jsdom');
const fs = require('fs').promises;
const { Canvas, Image } = require('canvas');

// Global trace storage
let globalTraceData = { text: [], image: [], vector: [], xref: [] };

/**
 * Converts PDF to images using the internal PDF engine (not Chromium)
 * Runs the PDF rendering engine in a JSDOM environment with canvas support
 */
async function convertPdfToImages(pdfPath, options = {}) {
  const {
    pages = 'all',
    scale = 1.0,
    format = 'png',
    collectTrace = true
  } = options;

  // Reset trace data
  if (collectTrace) {
    globalTraceData = { text: [], image: [], vector: [], xref: [] };
  }

  // Read PDF file
  const pdfBytes = await fs.readFile(pdfPath);

  // Create JSDOM environment
  const dom = new JSDOM(`
    <!DOCTYPE html>
    <html>
      <body>
        <div id="canvas-container"></div>
        <div id="out"></div>
      </body>
    </html>
  `, {
    url: 'http://localhost',
    pretendToBeVisual: true,
    resources: 'usable'
  });

  const { window } = dom;
  global.window = window;
  global.document = window.document;
  global.navigator = window.navigator;
  global.Image = Image;
  global.HTMLCanvasElement = Canvas;

  // Override createElement to return canvas objects
  const originalCreateElement = window.document.createElement.bind(window.document);
  window.document.createElement = function(tagName) {
    if (tagName.toLowerCase() === 'canvas') {
      return new Canvas(300, 150);
    }
    return originalCreateElement(tagName);
  };

  // Setup trace collection
  if (collectTrace) {
    window.__PDF_ENGINE_TRACE__ = {
      events: [],
      add: function(data) {
        this.events.push(data);
        const subsystem = data.subsystem || 'unknown';
        if (globalTraceData[subsystem]) {
          globalTraceData[subsystem].push(data);
        }
      },
      byPage: function(pageIndex) {
        return this.events.filter(e => e.pageIndex === pageIndex);
      },
      bySubsystem: function(subsystem) {
        return this.events.filter(e => e.subsystem === subsystem);
      },
      byObject: function(objId) {
        return this.events.filter(e => e.objId === objId);
      }
    };
  }

  // Load the PDF engine modules
  // Note: This is a simplified approach - in production you'd load all dist/editor/ files in order
  // For now, we'll use a placeholder that explains the limitation

  try {
    // Load fflate
    require('../fflate.js');

    // Load dist modules in order (would need to be adapted for Node.js)
    // This is where you'd load: utils, ccitt, vector, opentype, text, images, etc.
    // However, these files use browser globals and would need adaptation for Node.js

    // For now, return an error indicating this needs the chromium renderer
    throw new Error('Internal PDF engine rendering in Node.js requires loading browser-specific modules. Use Chromium renderer instead or run in browser.');

  } catch (error) {
    // Fallback: suggest using Chromium renderer
    return {
      success: false,
      error: error.message,
      suggestion: 'Use convertPdfToImagesChromium() from chromium-pdf-to-image.js instead'
    };
  }
}

/**
 * Returns collected trace data from the last rendering
 */
function getTraceData() {
  return globalTraceData;
}

/**
 * Clears the global trace data
 */
function clearTraceData() {
  globalTraceData = { text: [], image: [], vector: [], xref: [] };
}

module.exports = {
  convertPdfToImages,
  getTraceData,
  clearTraceData
};
