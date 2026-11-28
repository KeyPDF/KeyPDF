import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-5 copy.pdf', logs=[];
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('pageerror',e=>logs.push('ERR '+e.message));
await p.setViewport({width:1000,height:1400,deviceScaleFactor:2});
const svg=await fs.readFile('/tmp/op.svg','utf8');
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'u.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1200));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,3500));
 await new Promise(r=>setTimeout(r,800));
 await p.evaluate(s=>window.__pdfJsonPageEditor.addVectorSvgFromText(s),svg);
 await new Promise(r=>setTimeout(r,300));
 // generate ONCE, inspect raw bytes for ExtGState, then reload for visual
 const res=await p.evaluate(async()=>{
   const bb=await window.__pdfJsonPageEditor.generatePdf();
   let s=''; for(let i=0;i<bb.length;i++) s+=String.fromCharCode(bb[i]);
   const out={hasExtG:s.includes('/ExtGState'), caMatches:(s.match(/\/ca\s*[0-9.]+/g)||[]), gsRefsInContent:null};
   window.__savedForReload = bb;
   return out;
 });
 console.log('RAW /ExtGState present:',res.hasExtG);
 console.log('RAW /ca entries:',JSON.stringify(res.caMatches));
 await p.evaluate(async()=>{await window.__pdfLoadBytes(window.__savedForReload,'saved.pdf');});
 await new Promise(r=>setTimeout(r,1200));
 const cr=await p.evaluate(async()=>{const c=await window.__pdfGetPageContentString(0);return (c&&c.content)||'';});
 console.log('CONTENT gs refs:',JSON.stringify(cr.match(/\/KPv\d+gs\d+ gs/g)));
 const el=(await p.$$('.pdf-page'))[0];
 await fs.writeFile('/tmp/opacity.png',await el.screenshot({type:'png'}));
 console.log('shot ok');
}catch(e){console.error('FATAL',e.message);logs.slice(-15).forEach(l=>console.error(l));}finally{await b.close();}
