import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
await p.setViewport({width:1000,height:1200,deviceScaleFactor:1});
p.on('dialog',d=>d.accept().catch(()=>{}));
const svg=await fs.readFile('/tmp/gradient-torture.svg','utf8');
try{
 await p.goto('http://127.0.0.1:8000/',{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>window.__pdfMainCtx&&typeof window.__pdfMainCtx.loadAnyFile==='function',{timeout:60000});
 // A) SVG-as-document (main.js path incl. patterns) — rendered by OUR viewer.
 await p.evaluate(async(s)=>{await window.__pdfMainCtx.loadAnyFile(new File([s],'grad.svg',{type:'image/svg+xml'}));},svg);
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,2500));
 await p.screenshot({path:'/tmp/grad_inapp.png'});
 // Save it out for poppler check of the main.js pattern serialization.
 const bytes=await p.evaluate(()=>{const by=window.__pdfFileBytes;let s='';for(let i=0;i<by.length;i++)s+=String.fromCharCode(by[i]);return btoa(s);});
 await fs.writeFile('/tmp/grad_doc.pdf',Buffer.from(bytes,'base64'));
 // B) Forced-reconstruct editor save with a gradient element.
 await p.evaluate(()=>{window.__KEYPDF_FORCE_FULL_PAGE_REBUILD=true;});
 const blank=await fs.readFile('/home/tim/Downloads/untitled-12.pdf');
 await p.evaluate(async(b64)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,'blank.pdf');},blank.toString('base64'));
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1200));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await p.waitForFunction(()=>window.__pdfJsonPageEditor?.hasModel?.(),{timeout:30000});
 await new Promise(r=>setTimeout(r,500));
 await p.evaluate(s=>window.__pdfJsonPageEditor.addVectorSvgFromText(s),svg);
 const saved=await p.evaluate(async()=>{const bb=await window.__pdfJsonPageEditor.generatePdf();let s='';for(let i=0;i<bb.length;i++)s+=String.fromCharCode(bb[i]);return btoa(s);});
 await fs.writeFile('/tmp/grad_reconstruct.pdf',Buffer.from(saved,'base64'));
 console.log('ok');
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
