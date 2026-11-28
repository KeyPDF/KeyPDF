import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-7.pdf', logs=[];
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('console',m=>logs.push('['+m.type()+'] '+m.text())); p.on('pageerror',e=>logs.push('ERR '+e.message));
await p.setViewport({width:1000,height:1400,deviceScaleFactor:2});
const svg=await fs.readFile('/home/tim/Downloads/win-svgrepo-com.svg','utf8');
async function shot(n){const el=(await p.$$('.pdf-page'))[0]; if(el) await fs.writeFile(n, await el.screenshot({type:'png'}));}
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'u.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 // 1. raw converter
 const conv=await p.evaluate(s=>{try{const v=window.__svgToPdfVector(s);return v?{ok:true,w:v.width,h:v.height,iw:v.intrinsicWidth,ih:v.intrinsicHeight,opsLen:v.ops.length,fills:(v.ops.match(/rg/g)||[]).length,mOps:(v.ops.match(/\bm\b/g)||[]).length,head:v.ops.slice(0,300)}:{ok:false,reason:'null'};}catch(e){return{ok:false,err:e.message};}},svg);
 console.log('CONVERTER:',JSON.stringify(conv,null,1));
 // 2. add + render in edit
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,3500));
 const add=await p.evaluate(s=>{try{const el=window.__pdfJsonPageEditor.addVectorSvgFromText(s);return el?{type:el.type,w:el.width,h:el.height}:{fail:'null - fell back to raster?'};}catch(e){return{err:e.message};}},svg);
 console.log('ADD:',JSON.stringify(add));
 await new Promise(r=>setTimeout(r,800));
 await shot('/tmp/win_edit.png');
 // 3. save + reload
 await p.evaluate(async()=>{const bb=await window.__pdfJsonPageEditor.generatePdf();await window.__pdfLoadBytes(bb,'saved.pdf');});
 await new Promise(r=>setTimeout(r,1500));
 await shot('/tmp/win_saved.png');
 console.log('--- logs ---'); logs.filter(l=>/svg|vector|ERR|error|fail|raster|null/i.test(l)).slice(0,15).forEach(l=>console.log(l));
}catch(e){console.error('FATAL',e.message);logs.slice(-15).forEach(l=>console.error(l));}finally{await b.close();}
