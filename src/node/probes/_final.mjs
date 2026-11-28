import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-7.pdf';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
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
 console.log('version:', await p.evaluate(()=>window.__svgToPdfVectorVersion));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,3500));
 await p.evaluate(s=>window.__pdfJsonPageEditor.addVectorSvgFromText(s),svg);
 await new Promise(r=>setTimeout(r,500));
 await p.evaluate(()=>window.__pdfSetEditModeActive(false)); // real exit -> app re-renders saved pdf
 await new Promise(r=>setTimeout(r,2500));
 await shot('/tmp/final_app.png');
 console.log('done');
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
