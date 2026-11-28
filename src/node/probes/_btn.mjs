import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-7.pdf', logs=[];
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('console',m=>logs.push('['+m.type()+'] '+m.text())); p.on('pageerror',e=>logs.push('ERR '+e.message));
await p.setViewport({width:1000,height:1400,deviceScaleFactor:2});
async function shot(n){const el=(await p.$$('.pdf-page'))[0]; if(el) await fs.writeFile(n, await el.screenshot({type:'png'}));}
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'u.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 // trigger the REAL button path with a file chooser (this also enters edit mode)
 const chooserP=p.waitForFileChooser({timeout:10000}).catch(()=>null);
 await p.evaluate(()=>window.__keypdfAddImage());
 const chooser=await chooserP;
 console.log('file chooser opened:',!!chooser);
 if(chooser){ await chooser.accept(['/tmp/e.svg']); }
 await new Promise(r=>setTimeout(r,1500));
 const state=await p.evaluate(()=>{
   const els=(window.__pdfJsonPageEditor.state.model.page.elements||[]);
   const vecs=els.filter(e=>e&&e.type==='vector');
   const imgs=els.filter(e=>e&&e.type==='image'&&e.__imageEdited);
   const wraps=document.querySelectorAll('.json-edit-image-wrap');
   return {vectors:vecs.length,rasterImages:imgs.length,overlays:wraps.length,
     overlayRects:Array.from(wraps).map(w=>{const r=w.getBoundingClientRect();return{l:Math.round(r.left),t:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),vis:getComputedStyle(w).visibility,disp:getComputedStyle(w).display};})};
 });
 console.log('AFTER BUTTON+FILE:',JSON.stringify(state));
 await shot('/tmp/btn_edit.png');
 console.log('--- svg/vector/error logs ---'); logs.filter(l=>/svg|vector|ERR|error|Error|fail|raster/i.test(l)).slice(0,20).forEach(l=>console.log(l));
}catch(e){console.error('FATAL',e.message);logs.slice(-15).forEach(l=>console.error(l));}finally{await b.close();}
