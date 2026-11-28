import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('pageerror',e=>console.log('PAGEERR',e.message.slice(0,200)));
await p.setViewport({width:1200,height:1400,deviceScaleFactor:1});
const pdf=await fs.readFile('/home/tim/Downloads/0000070.pdf');
try{
 await p.goto('http://127.0.0.1:8000/',{waitUntil:'domcontentloaded',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 await p.evaluate(async(b64)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,'d.pdf');},pdf.toString('base64'));
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1200));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await p.waitForFunction(()=>window.__pdfJsonPageEditor?.hasModel?.(),{timeout:60000});
 const n=await p.evaluate(()=>document.querySelectorAll('.json-edit-textbox').length);
 console.log('EDIT OK, boxes:',n);
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
