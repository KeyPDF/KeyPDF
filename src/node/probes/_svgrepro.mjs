import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-12.pdf';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
await p.setViewport({width:1000,height:1400,deviceScaleFactor:2});
p.on('console',m=>{const t=m.text();if(/TokenSplice|vector|svg|error|Error|fall/i.test(t))console.log('PAGE:',t.slice(0,300));});
const svg=await fs.readFile('/home/tim/Downloads/crescent-moon-svgrepo-com.svg','utf8');
try{
 await p.goto(URL,{waitUntil:'networkidle2',timeout:60000});
 await p.waitForFunction(()=>typeof window.__pdfLoadBytes==='function',{timeout:60000});
 const by=await fs.readFile(pdf);
 await p.evaluate(async(b64,fn)=>{const bin=atob(b64);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);await window.__pdfLoadBytes(u,fn);},by.toString('base64'),'untitled-12.pdf');
 await p.waitForFunction(()=>document.querySelectorAll('.pdf-page canvas').length>0,{timeout:60000});
 await new Promise(r=>setTimeout(r,1500));
 const entered=await p.evaluate(()=>{window.__KEYPDF_FORCE_FULL_PAGE_REBUILD=true;return window.__pdfSetEditModeActive(true);});
 await new Promise(r=>setTimeout(r,4000));
 const st=await p.evaluate(()=>({hasModel:!!(window.__pdfJsonPageEditor&&window.__pdfJsonPageEditor.hasModel&&window.__pdfJsonPageEditor.hasModel()),editOn:window.__PDF_JSON_EDIT_MODE_ACTIVE===true,haveConv:typeof window.__svgToPdfVector}));
 console.log('after edit-entry:',JSON.stringify(st),'entered=',entered);
 const added=await p.evaluate(s=>{const el=window.__pdfJsonPageEditor.addVectorSvgFromText(s);return el?{type:el.type,x:el.x,y:el.y,w:el.width,h:el.height,ops:(el.__vectorOps||'').length}:null;},svg);
 console.log('added element:',JSON.stringify(added));
 await new Promise(r=>setTimeout(r,600));
 await p.screenshot({path:'/tmp/svg_canvas.png'});
 // Save through the REAL button path
 const saved=await p.evaluate(async()=>{
   const chunks=[];
   window.__deliverOverride=true;
   const bb=await window.__pdfJsonPageEditor.generatePdf();
   let s="";for(let i=0;i<bb.length;i++)s+=String.fromCharCode(bb[i]);return btoa(s);
 });
 await fs.writeFile('/tmp/svg_saved.pdf', Buffer.from(saved,'base64'));
 console.log('saved bytes',Buffer.from(saved,'base64').length);
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
