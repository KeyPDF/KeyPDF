#!/usr/bin/env node

/**
 * Directly compare SVG conversion outputs from browser vs Node.js logic
 */

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

// Read the svg-debug.js to get Node.js conversion functions
const svgDebugCode = fs.readFileSync(path.join(__dirname, 'svg-debug.js'), 'utf8');

// Read pdfmaker.js to get browser conversion functions
const pdfmakerCode = fs.readFileSync(path.join(__dirname, '..', 'dist', 'maker', 'pdfmaker.js'), 'utf8');

function extractNodeJsConversion(svgPath) {
  const svgContent = fs.readFileSync(svgPath, 'utf8');
  const dom = new JSDOM(svgContent, { contentType: 'image/svg+xml' });
  const svgElement = dom.window.document.documentElement;

  // Extract helper functions from svg-debug.js
  const helperStart = svgDebugCode.indexOf('class SvgMatrix');
  const helperEnd = svgDebugCode.indexOf('function generatePdfOperators');
  const helpers = svgDebugCode.substring(helperStart, helperEnd);

  // Extract processSvgElement function
  const processStart = svgDebugCode.indexOf('function processSvgElement');
  const processEnd = svgDebugCode.indexOf('// Main conversion');
  const processFunc = svgDebugCode.substring(processStart, processEnd);

  // Execute in a sandbox
  const sandbox = { console, Math };
  const code = `
    ${helpers}
    ${processFunc}

    const pathObjects = processSvgElement(svgElement, new SvgMatrix());
    pathObjects;
  `;

  try {
    const func = new Function('svgElement', 'console', 'Math', code);
    return func(svgElement, console, Math);
  } catch (err) {
    console.error('Node.js conversion error:', err);
    return [];
  }
}

function extractBrowserConversion(svgPath) {
  const svgContent = fs.readFileSync(svgPath, 'utf8');
  const dom = new JSDOM(svgContent, { contentType: 'image/svg+xml' });
  const svgElement = dom.window.document.documentElement;

  // Extract SvgMatrix and helper functions from pdfmaker.js
  const matrixStart = pdfmakerCode.indexOf('class SvgMatrix');
  const matrixEnd = pdfmakerCode.indexOf('function parseSvgColor');
  const matrixClass = pdfmakerCode.substring(matrixStart, matrixEnd);

  // Extract color parsing
  const colorStart = pdfmakerCode.indexOf('function parseSvgColor');
  const colorEnd = pdfmakerCode.indexOf('function parseTransform');
  const colorFunc = pdfmakerCode.substring(colorStart, colorEnd);

  // Extract parseTransform
  const transformStart = pdfmakerCode.indexOf('function parseTransform');
  const transformEnd = pdfmakerCode.indexOf('function parsePathData');
  const transformFunc = pdfmakerCode.substring(transformStart, transformEnd);

  // Extract svgShapeToPath
  const shapeStart = pdfmakerCode.indexOf('function svgShapeToPath');
  const shapeEnd = pdfmakerCode.indexOf('function processSvgElement');
  const shapeFunc = pdfmakerCode.substring(shapeStart, shapeEnd);

  // Extract processSvgElement
  const processStart = pdfmakerCode.indexOf('function processSvgElement');
  // Find the end - look for the next "function" or end of object
  let processEnd = pdfmakerCode.indexOf('\n    function ', processStart + 10);
  if (processEnd === -1) {
    processEnd = pdfmakerCode.indexOf('\n  }', processStart) + 4;
  }
  const processFunc = pdfmakerCode.substring(processStart, processEnd);

  const code = `
    ${matrixClass}
    ${colorFunc}
    ${transformFunc}
    ${shapeFunc}
    ${processFunc}

    try {
      const pathObjects = processSvgElement(svgElement, new SvgMatrix());
      pathObjects;
    } catch (err) {
      console.error('Error in processSvgElement:', err);
      [];
    }
  `;

  try {
    const func = new Function('svgElement', 'console', 'Math', code);
    return func(svgElement, console, Math);
  } catch (err) {
    console.error('Browser conversion error:', err);
    console.error('Code:', code.substring(0, 500));
    return [];
  }
}

function compareConversions(svgPath) {
  console.log(`🔍 Comparing conversions for: ${svgPath}\n`);

  const nodeJsResult = extractNodeJsConversion(svgPath);
  console.log(`📦 Node.js version: ${nodeJsResult.length} path objects`);

  const browserResult = extractBrowserConversion(svgPath);
  console.log(`🌐 Browser version: ${browserResult.length} path objects\n`);

  // Compare results
  if (nodeJsResult.length !== browserResult.length) {
    console.log(`⚠️  Different number of path objects!`);
    console.log(`   Node.js: ${nodeJsResult.length}`);
    console.log(`   Browser: ${browserResult.length}\n`);
  }

  // Compare first path object in detail
  if (nodeJsResult.length > 0 && browserResult.length > 0) {
    console.log('📊 First path object comparison:');
    console.log('\n--- Node.js ---');
    console.log(JSON.stringify(nodeJsResult[0], null, 2).substring(0, 500));
    console.log('\n--- Browser ---');
    console.log(JSON.stringify(browserResult[0], null, 2).substring(0, 500));
  }

  return { nodeJsResult, browserResult };
}

// CLI
if (require.main === module) {
  const args = process.argv.slice(2);

  if (args.length === 0 || args[0] === '--help') {
    console.log('Usage: node node/compare-conversions.js <svg-file>');
    console.log('');
    console.log('Compares SVG conversion between Node.js and browser versions');
    process.exit(0);
  }

  const svgPath = args[0];

  if (!fs.existsSync(svgPath)) {
    console.error(`Error: File not found: ${svgPath}`);
    process.exit(1);
  }

  compareConversions(svgPath);
}

module.exports = { compareConversions };
