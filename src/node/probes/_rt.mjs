import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-5 copy.pdf', logs=[];
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('console',m=>logs.push(m.text())); p.on('pageerror',e=>logs.push('ERR '+e.message));
await p.setViewport({width:1000,height:1400,deviceScaleFactor:2});
const svg=await fs.readFile('/tmp/real.svg','utf8');
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'u.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 const conv=await p.evaluate(s=>{const v=window.__svgToPdfVector(s);return v?{w:v.width,h:v.height,ops:v.ops}:null;},svg);
 console.log('CONVERT w/h:',conv&&conv.w,conv&&conv.h);
 console.log('OPS:\n'+(conv?conv.ops:'null'));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,3500));
 await p.evaluate(s=>window.__pdfJsonPageEditor.addVectorSvgFromText(s),svg);
 await new Promise(r=>setTimeout(r,300));
 const chk=await p.evaluate(async()=>{const bb=await window.__pdfJsonPageEditor.generatePdf();await window.__pdfLoadBytes(bb,'saved.pdf');await new Promise(r=>setTimeout(r,500));const cr=await window.__pdfGetPageContentString(0);const c=(cr&&cr.content)||'';return{hasRed:c.includes('0.886 0 0.102 rg'),hasBlue:c.includes('0 0.4 1 RG')||c.includes('0.000 0.400 1.000 RG'),mOps:(c.match(/\bm\b/g)||[]).length};});
 console.log('SAVED CHECK:',JSON.stringify(chk));
 await new Promise(r=>setTimeout(r,1200));
 const el=(await p.$$('.pdf-page'))[0];
 await fs.writeFile('/tmp/svg_v3.png',await el.screenshot({type:'png'}));
 console.log('shot ok');
}catch(e){console.error('FATAL',e.message);logs.slice(-15).forEach(l=>console.error(l));}finally{await b.close();}
