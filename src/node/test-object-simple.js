#!/usr/bin/env node

/**
 * Simple test - just check if object 73 exists after parsing
 */

const { spawn } = require('child_process');
const path = require('path');

async function testObject73Simple() {
  console.log('\n=== Testing Object 73 0 Resolution (Simple) ===\n');

  const pdfPath = '/home/tim/Documents/pdf tools/issues to fix/dont work at all/fixed/AAT_page3.pdf';

  // Run chromium-pdf-to-image which uses the same parser
  const proc = spawn('node', [
    path.join(__dirname, 'chromium-pdf-to-image.js'),
    pdfPath,
    '1',
    '--out-dir', '/tmp/test-obj-73',
    '--dpr', '1'
  ]);

  let stdout = '';
  let hasObject73Error = false;
  let hasObjStmLogs = false;
  let parsedSuccessfully = false;

  proc.stdout.on('data', data => {
    stdout += data.toString();
    const text = data.toString();

    if (text.includes('Object 73') && text.includes('not found')) {
      hasObject73Error = true;
    }
    if (text.includes('ObjStm')) {
      hasObjStmLogs = true;
    }
    if (text.includes('Saved') && text.includes('.png')) {
      parsedSuccessfully = true;
    }
  });

  proc.stderr.on('data', data => {
    stdout += data.toString();
  });

  await new Promise((resolve, reject) => {
    proc.on('close', code => {
      if (code !== 0 && !parsedSuccessfully) {
        reject(new Error(`Process exited with code ${code}`));
      } else {
        resolve();
      }
    });
    proc.on('error', reject);
  });

  console.log('--- Test Results ---');
  console.log(`✓ PDF parsed: ${parsedSuccessfully ? 'YES' : 'NO'}`);
  console.log(`✓ ObjStm processing: ${hasObjStmLogs ? 'YES' : 'NO'}`);
  console.log(`✗ "Object 73 not found" error: ${hasObject73Error ? 'YES (BAD!)' : 'NO (GOOD!)'}`);

  if (hasObject73Error) {
    console.log('\n❌ FAILED: Object 73 0 is still not found!');
    process.exit(1);
  } else if (parsedSuccessfully) {
    console.log('\n✅ PASSED: PDF parsed successfully, no "Object 73 not found" error!');
  } else {
    console.log('\n⚠️  UNCERTAIN: Check manually');
  }
}

testObject73Simple().catch(err => {
  console.error('Test failed:', err.message);
  process.exit(1);
});
