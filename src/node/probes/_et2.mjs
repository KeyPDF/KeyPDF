import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-7.pdf', logs=[];
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('console',m=>logs.push('['+m.type()+'] '+m.text())); p.on('pageerror',e=>logs.push('ERR '+e.message));
await p.setViewport({width:1000,height:1400,deviceScaleFactor:2});
const svg=await fs.readFile('/tmp/e.svg','utf8');
async function shot(n){const el=(await p.$$('.pdf-page'))[0]; if(el) await fs.writeFile(n, await el.screenshot({type:'png'}));}
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'u.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,3500));
 await p.evaluate(s=>window.__pdfJsonPageEditor.addVectorSvgFromText(s),svg);
 // exit IMMEDIATELY (like a user clicking done fast — history checkpoint may not have committed)
 await new Promise(r=>setTimeout(r,150));
 const st=await p.evaluate(()=>({canUndo:window.__pdfJsonPageEditor.canUndo(), structural:window.__pdfHasUnsavedStructuralChanges}));
 console.log('BEFORE EXIT:',JSON.stringify(st));
 // toggle edit OFF via the real path
 await p.evaluate(()=>window.__pdfSetEditModeActive(false));
 await new Promise(r=>setTimeout(r,2000));
 await shot('/tmp/e2_exit_nozoom.png');
 const canvasState=await p.evaluate(()=>{const c=document.querySelector('.pdf-page canvas');return c?{w:c.width,h:c.height,cssW:c.style.width}:'no canvas';});
 console.log('CANVAS after exit:',JSON.stringify(canvasState));
 // simulate a zoom
 await p.evaluate(()=>{ if(typeof window.__pdfZoomIn==='function')window.__pdfZoomIn(); else if(window.__pdfSetZoomLevel)window.__pdfSetZoomLevel(1.25); });
 await new Promise(r=>setTimeout(r,2000));
 await shot('/tmp/e2_exit_zoom.png');
 console.log('--- zoom fns ---', await p.evaluate(()=>Object.keys(window).filter(k=>/zoom/i.test(k))));
 console.log('--- errors ---'); logs.filter(l=>/ERR|error|Error|fail|Fail|warn/i.test(l)).slice(0,15).forEach(l=>console.log(l));
}catch(e){console.error('FATAL',e.message);logs.slice(-15).forEach(l=>console.error(l));}finally{await b.close();}
