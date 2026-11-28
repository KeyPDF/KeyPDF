#!/usr/bin/env node

/**
 * Direct test of AdvancedPDFAnalyzer to verify it handles PNG predictors
 */

const fs = require('fs');
const path = require('path');

// Load pdfanalyzer.js directly
const pdfAnalyzerPath = path.join(__dirname, '../dist/editor/core/pdfanalyzer.js');
const pdfAnalyzerCode = fs.readFileSync(pdfAnalyzerPath, 'utf8');

// Create a minimal global environment
global.window = global;
global.globalThis = global;

// Load the analyzer
eval(pdfAnalyzerCode);

async function testAnalyzer() {
  console.log('\n=== Testing AdvancedPDFAnalyzer directly ===\n');

  const pdfPath = '/home/tim/Documents/pdf tools/issues to fix/dont work at all/fixed/AAT_page3.pdf';
  const pdfBytes = fs.readFileSync(pdfPath);

  console.log(`✓ Loaded PDF (${pdfBytes.length} bytes)`);

  const analyzer = new global.AdvancedPDFAnalyzer();
  console.log('✓ Created AdvancedPDFAnalyzer instance');

  const result = await analyzer.analyzePDF(pdfBytes);
  console.log(`\n✓ Analysis result: ${result.ok ? 'SUCCESS' : 'FAILED'}`);

  if (result.ok) {
    const xrefMap = analyzer.getConsolidatedXrefMap();
    console.log(`✓ XRef entries: ${xrefMap.size}`);

    // Check for object 73
    const entry73 = xrefMap.get(73);
    if (entry73) {
      console.log(`\n✅ Object 73 found in xref!`);
      console.log(`   Type: ${entry73.inStream ? 'compressed' : 'uncompressed'}`);
      if (entry73.inStream) {
        console.log(`   ObjStm: ${entry73.streamObjNum}`);
        console.log(`   Index: ${entry73.streamIndex}`);
      } else {
        console.log(`   Offset: ${entry73.offset}`);
      }

      // Try to get the object
      const obj73 = analyzer.getObjectByNumber(73);
      if (obj73) {
        console.log(`✅ Object 73 retrieved successfully!`);
        console.log(`   Value: ${JSON.stringify(obj73).substring(0, 100)}`);
      } else {
        console.log(`❌ Object 73 in xref but not parsed`);
      }
    } else {
      console.log(`\n❌ Object 73 NOT found in xref`);

      // Show what objects ARE in stream 71
      console.log('\nObjects in ObjStm 71:');
      for (const [num, entry] of xrefMap.entries()) {
        if (entry.inStream && entry.streamObjNum === 71) {
          console.log(`  - Object ${num}`);
        }
      }
    }
  } else {
    console.log(`\n❌ Analysis failed: ${result.error}`);
  }

  console.log('\n=== Done ===\n');
  return result.ok && xrefMap.has(73);
}

testAnalyzer()
  .then(success => process.exit(success ? 0 : 1))
  .catch(err => {
    console.error('\n❌ Test crashed:', err.message);
    console.error(err.stack);
    process.exit(1);
  });
