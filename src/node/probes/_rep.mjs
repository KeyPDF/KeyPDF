import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-7.pdf', logs=[];
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
p.on('console',m=>logs.push(m.text()));
await p.setViewport({width:1000,height:1300,deviceScaleFactor:1});
const svg=await fs.readFile('/home/tim/Downloads/win-svgrepo-com.svg','utf8');
// objective: count non-white pixels in the whole .pdf-page bounding box (DOM+canvas via screenshot)
async function nonwhite(tag){const el=(await p.$$('.pdf-page'))[0];if(!el)return tag+':nopage';const buf=await el.screenshot({type:'png'});
 // quick: write and count via sharp-less: use png dimensions from buffer is hard; just save and let caller inspect
 await fs.writeFile('/tmp/rep_'+tag+'.png',buf); return tag+':shot';}
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'u.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 await p.evaluate(()=>window.__pdfSetEditModeActive(true));
 await new Promise(r=>setTimeout(r,3500));
 // zoom in first (like a user working zoomed)
 const zoomed=await p.evaluate(()=>{ if(typeof window.zoomTo==='function'){window.zoomTo(1.5); return 'zoomTo1.5';} return 'no zoomTo'; });
 console.log('zoom:',zoomed);
 await new Promise(r=>setTimeout(r,1200));
 // add object
 const added=await p.evaluate(s=>{const el=window.__pdfJsonPageEditor.addVectorSvgFromText(s);return !!el;},svg);
 console.log('added:',added);
 // capture frames at 0, 300, 1000, 2500 ms
 for(const t of [50,400,1200,2600]){ await new Promise(r=>setTimeout(r,t===50?50:t-(t===400?400:0))); }
 await new Promise(r=>setTimeout(r,100)); 
 // measure overlay + its img
 const info=await p.evaluate(()=>{const w=document.querySelector('.json-edit-image-wrap');if(!w)return'no overlay';const img=w.querySelector('img');const r=w.getBoundingClientRect();const cs=getComputedStyle(w);
   return {rect:{l:Math.round(r.left),t:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)},vis:cs.visibility,disp:cs.display,op:cs.opacity,imgComplete:img&&img.complete,imgNW:img&&img.naturalWidth,imgDecoding:img&&img.decoding,transform:cs.transform};});
 console.log('OVERLAY:',JSON.stringify(info));
 await nonwhite('zoomed_added');
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
