import puppeteer from 'puppeteer';
const PDF = process.argv[2];
const QUERY = process.argv[3];
const b = await puppeteer.launch({ headless:'new', args:['--no-sandbox'] });
const p = await b.newPage();
p.on('console', m => { const t=m.text(); if(/redact|omit|splice|glyph|redactRun/i.test(t)) console.log('  [page]', t.slice(0,140)); });
await p.goto('http://localhost:8000/final.html', { waitUntil:'networkidle2' });
await (await p.$('input[type=file]')).uploadFile(PDF);
await p.waitForSelector('.pdf-page canvas', { timeout:30000 });
await new Promise(r=>setTimeout(r,3000));
const info = await p.evaluate(async (q) => {
  const rm = window.__pdfRedactionEditMode;
  const search = await rm.search(q);
  const rects = await rm.redactSearchMatches();
  // Inspect the edit model for omission marks
  let omitted=0, partial=0, texts=0, matchTextEls=[];
  const je = window.__pdfJsonPageEditor;
  if (je && je.state && je.state.model) {
    const els = je.state.model.page.elements || [];
    for (const e of els) {
      if (e.type!=='text') continue; texts++;
      if (e.__jsonOmitted) omitted++;
      if (Array.isArray(e.__redactedCharIndexes)&&e.__redactedCharIndexes.length) partial++;
      if ((e.text||'').toLowerCase().includes(q.toLowerCase())) matchTextEls.push((e.text||'').slice(0,40));
    }
  }
  return { searchHits: search && (search.hits!=null?search.hits:search), rects: Array.isArray(rects)?rects.length:rects, hasModel: !!(je&&je.hasModel&&je.hasModel()), texts, omitted, partial, matchTextEls: matchTextEls.slice(0,3) };
}, QUERY);
console.log(JSON.stringify(info,null,1));
await b.close();
