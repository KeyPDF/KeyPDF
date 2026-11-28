import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-7.pdf', logs=[];
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('console',m=>logs.push('['+m.type()+'] '+m.text())); p.on('pageerror',e=>logs.push('ERR '+e.message));
await p.setViewport({width:1000,height:1400,deviceScaleFactor:1});   // DPR 1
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
 await new Promise(r=>setTimeout(r,700));
 await p.evaluate(()=>window.__pdfSetEditModeActive(false));
 await new Promise(r=>setTimeout(r,2500));
 await shot('/tmp/dpr1_nozoom.png');
 // count non-white pixels in the page canvas region as an objective "is it empty" check
 const px=await p.evaluate(()=>{const c=document.querySelector('.pdf-page canvas');if(!c)return'no canvas';const ctx=c.getContext('2d',{willReadFrequently:true});const d=ctx.getImageData(0,0,c.width,c.height).data;let nonwhite=0;for(let i=0;i<d.length;i+=4){if(d[i]<245||d[i+1]<245||d[i+2]<245)nonwhite++;}return{w:c.width,h:c.height,nonwhite};});
 console.log('CANVAS pixels (nonwhite=vector visible):',JSON.stringify(px));
}catch(e){console.error('FATAL',e.message);logs.slice(-15).forEach(l=>console.error(l));}finally{await b.close();}
