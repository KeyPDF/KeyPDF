import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-7.pdf';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
await p.setViewport({width:900,height:1200,deviceScaleFactor:1});
const svg=await fs.readFile('/home/tim/Downloads/win-svgrepo-com.svg','utf8');
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'u.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 console.log('version:',await p.evaluate(()=>window.__svgToPdfVectorVersion));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,3500));
 await p.evaluate(s=>window.__pdfJsonPageEditor.addVectorSvgFromText(s),svg);
 await new Promise(r=>setTimeout(r,400));
 const info=await p.evaluate(()=>{const w=document.querySelector('.json-edit-image-wrap');const img=w&&w.querySelector('img');return {overlay:!!w,imgDecoding:img&&img.decoding,imgComplete:img&&img.complete,nw:img&&img.naturalWidth};});
 console.log('OVERLAY:',JSON.stringify(info));
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
