import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-7.pdf', logs=[];
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('console',m=>logs.push('['+m.type()+'] '+m.text())); p.on('pageerror',e=>logs.push('ERR '+e.message));
await p.setViewport({width:1000,height:1400,deviceScaleFactor:2});
const svg=await fs.readFile('/tmp/e.svg','utf8');
async function shot(name){const el=(await p.$$('.pdf-page'))[0]; if(el) await fs.writeFile(name, await el.screenshot({type:'png'}));}
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'u.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,3500));
 const addRes=await p.evaluate(s=>{try{const el=window.__pdfJsonPageEditor.addVectorSvgFromText(s);return el?{ok:true,type:el.type,w:el.width,h:el.height,x:el.x,y:el.y}:{ok:false};}catch(e){return{ok:false,err:e.message};}},svg);
 console.log('ADD:',JSON.stringify(addRes));
 await new Promise(r=>setTimeout(r,500));
 const ov=await p.evaluate(()=>{const w=document.querySelectorAll('.json-edit-image-wrap');return {count:w.length, imgLoaded:Array.from(w).map(e=>{const i=e.querySelector('img');return i?{complete:i.complete,nw:i.naturalWidth}:null;})};});
 console.log('EDIT OVERLAY:',JSON.stringify(ov));
 await shot('/tmp/e_edit.png');
 // save + reload (simulates exit/save) WITHOUT zoom
 const saved=await p.evaluate(async()=>{const bb=await window.__pdfJsonPageEditor.generatePdf();window.__b=bb;await window.__pdfLoadBytes(bb,'saved.pdf');return bb.length;});
 console.log('SAVED bytes:',saved);
 await new Promise(r=>setTimeout(r,1500));
 await shot('/tmp/e_saved_nozoom.png');
 // now zoom to trigger re-render
 await p.evaluate(()=>{ if(window.__pdfSetZoom) window.__pdfSetZoom(1.5); else if(window.__pdfZoomIn) window.__pdfZoomIn(); });
 await new Promise(r=>setTimeout(r,1500));
 await shot('/tmp/e_saved_zoom.png');
 console.log('--- errors ---'); logs.filter(l=>/ERR|error|Error|fail|Fail/.test(l)).slice(0,20).forEach(l=>console.log(l));
}catch(e){console.error('FATAL',e.message);logs.slice(-15).forEach(l=>console.error(l));}finally{await b.close();}
