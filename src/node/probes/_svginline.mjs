import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-12.pdf';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
await p.setViewport({width:1200,height:1400,deviceScaleFactor:2});
p.on('pageerror',e=>console.log('PAGEERR',e.message));
const svg=await fs.readFile('/home/tim/Downloads/crescent-moon-svgrepo-com.svg','utf8');
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'untitled-12.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,4000));
 await p.evaluate(s=>window.__pdfJsonPageEditor.addVectorSvgFromText(s),svg);
 await new Promise(r=>setTimeout(r,600));
 const st=await p.evaluate(()=>{
   const h=document.querySelector('.json-edit-vector-holder');
   const w=document.querySelector('.json-edit-image-wrap');
   return {holder:!!h,shadowSvg:!!(h&&h.shadowRoot&&h.shadowRoot.querySelector('svg')),
     hasImg:!!(w&&w.querySelector('img.json-edit-image')),
     thumbImg:!!(w&&w.__vectorThumbImg),
     rect:h?(r=>[r.width|0,r.height|0])(h.getBoundingClientRect()):null};
 });
 console.log('mount:',JSON.stringify(st));
 await p.screenshot({path:'/tmp/inline_added.png'});
 // Drag the SE corner to resize, then drag the body to move.
 const box=await p.evaluate(()=>{const w=document.querySelector('.json-edit-image-wrap');const r=w.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height};});
 await p.mouse.move(box.x+box.w-3,box.y+box.h-3); await p.mouse.down();
 await p.mouse.move(box.x+box.w+57,box.y+box.h+57,{steps:5}); await p.mouse.up();
 await new Promise(r=>setTimeout(r,300));
 await p.mouse.move(box.x+box.w/2,box.y+box.h/2); await p.mouse.down();
 await p.mouse.move(box.x+box.w/2-120,box.y+box.h/2-100,{steps:5}); await p.mouse.up();
 await new Promise(r=>setTimeout(r,300));
 const after=await p.evaluate(()=>{const w=document.querySelector('.json-edit-image-wrap');const el=w.__jsonImageElement;const r=w.getBoundingClientRect();return{css:[r.width|0,r.height|0],model:{x:el.x|0,y:el.y|0,w:el.width|0,h:el.height|0}};});
 console.log('after resize+move:',JSON.stringify(after));
 await p.screenshot({path:'/tmp/inline_moved.png'});
 const saved=await p.evaluate(async()=>{const bb=await window.__pdfJsonPageEditor.generatePdf();let s="";for(let i=0;i<bb.length;i++)s+=String.fromCharCode(bb[i]);return btoa(s);});
 await fs.writeFile('/tmp/inline_saved.pdf', Buffer.from(saved,'base64'));
 console.log('saved bytes',Buffer.from(saved,'base64').length);
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
