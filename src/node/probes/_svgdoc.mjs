// SVG-as-document import probe: open an .svg file directly (no PDF loaded),
// verify the generated document is TRUE VECTOR, then import a second SVG in
// edit mode, deselect by clicking elsewhere (the "disappears" scenario), and
// save — checking the second SVG both stays visible and lands in the file.
import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
await p.setViewport({width:1200,height:1400,deviceScaleFactor:1});
p.on('dialog',d=>d.accept().catch(()=>{}));
p.on('pageerror',e=>console.log('PAGEERR',e.message.slice(0,200)));
const flag=await fs.readFile('/home/tim/Downloads/Flag_of_Kazakhstan (1).svg','utf8');
const moon=await fs.readFile('/home/tim/Downloads/crescent-moon-svgrepo-com.svg','utf8');
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>window.__pdfMainCtx&&typeof window.__pdfMainCtx.loadAnyFile==='function',{timeout:60000});
 // 1) Open the SVG directly as a document.
 await p.evaluate(async(svg)=>{
   const f=new File([svg],'flag.svg',{type:'image/svg+xml'});
   await window.__pdfMainCtx.loadAnyFile(f);
 },flag);
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 const docInfo=await p.evaluate(()=>{
   const by=window.__pdfFileBytes; let s='';
   for(let i=0;i<Math.min(by.length,by.length);i++)s+=String.fromCharCode(by[i]);
   return {bytes:by.length,hasDCT:s.includes('DCTDecode'),hasImage:s.includes('/Image'),hasPathOps:/\d c\n|\d l\n| re\n/.test(s), name:window.__currentPdfFileName__||null};
 });
 console.log('doc:',JSON.stringify(docInfo));
 await p.screenshot({path:'/tmp/svgdoc_open.png'});
 // 2) Edit mode + second SVG import.
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await p.waitForFunction(()=>window.__pdfJsonPageEditor?.hasModel?.(),{timeout:30000});
 await new Promise(r=>setTimeout(r,600));
 await p.evaluate(s=>window.__pdfJsonPageEditor.addVectorSvgFromText(s),moon);
 await new Promise(r=>setTimeout(r,400));
 // 3) Click somewhere else (deselect).
 const pg=await p.evaluate(()=>{const r=document.querySelector('.json-edit-page,.pdf-page').getBoundingClientRect();return{x:r.x,y:r.y};});
 await p.mouse.click(pg.x+40,pg.y+40);
 await new Promise(r=>setTimeout(r,700));
 const vis=await p.evaluate(()=>{
   const w=document.querySelector('.json-edit-image-wrap:not(.locked)');
   if(!w)return null;
   const r=w.getBoundingClientRect();
   const cs=getComputedStyle(w);
   const el=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
   return {z:cs.zIndex,display:cs.display,topAtCenter:el?el.tagName+'.'+String(el.className).split(' ')[0]:null,cls:w.className};
 });
 console.log('after deselect:',JSON.stringify(vis));
 await p.screenshot({path:'/tmp/svgdoc_deselected.png'});
 // 4) Save and verify the second SVG is in the output.
 const saved=await p.evaluate(async()=>{const bb=await window.__pdfJsonPageEditor.generatePdf();let s='';for(let i=0;i<bb.length;i++)s+=String.fromCharCode(bb[i]);return btoa(s);});
 await fs.writeFile('/tmp/svgdoc_saved.pdf',Buffer.from(saved,'base64'));
 console.log('saved bytes',Buffer.from(saved,'base64').length);
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
