import puppeteer from 'puppeteer';
import fs from 'fs/promises';
const URL='http://127.0.0.1:8000/', pdf='/home/tim/Downloads/untitled-12.pdf';
const b=await puppeteer.launch({headless:'new',args:['--no-sandbox']}); const p=await b.newPage();
await p.setViewport({width:1200,height:1400,deviceScaleFactor:2});
const svg=await fs.readFile('/home/tim/Downloads/crescent-moon-svgrepo-com.svg','utf8');
const dump=async(tag)=>{
  const st=await p.evaluate(()=>{
    const w=document.querySelector('.json-edit-image-wrap');
    if(!w) return null;
    const r=w.getBoundingClientRect();
    const cs=getComputedStyle(w);
    // What paints on top at the wrap's center?
    const el=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
    return {connected:w.isConnected,z:cs.zIndex,display:cs.display,vis:cs.visibility,op:cs.opacity,
      cls:w.className,rect:[r.x|0,r.y|0,r.width|0,r.height|0],
      topAtCenter:el?el.tagName+'.'+String(el.className).slice(0,60):null,
      siblingsAfter:(()=>{let n=w.nextElementSibling,out=[];while(n){out.push(n.tagName+'.'+String(n.className).split(' ')[0]);n=n.nextElementSibling;}return out.slice(0,8);})()};
  });
  console.log(tag,JSON.stringify(st));
};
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
 await new Promise(r=>setTimeout(r,500));
 await dump('selected:');
 await p.screenshot({path:'/tmp/desel_before.png'});
 // Click on an empty area of the page (top-left quadrant, away from the SVG).
 const pg=await p.evaluate(()=>{const r=document.querySelector('.json-edit-page,.pdf-page').getBoundingClientRect();return{x:r.x,y:r.y};});
 await p.mouse.click(pg.x+60,pg.y+60);
 await new Promise(r=>setTimeout(r,800));
 await dump('after page click:');
 await p.screenshot({path:'/tmp/desel_after1.png'});
 // Also click OUTSIDE the page (gray app background) — a different code path.
 await p.mouse.click(pg.x-100,pg.y+300);
 await new Promise(r=>setTimeout(r,800));
 await dump('after outside click:');
 await p.screenshot({path:'/tmp/desel_after2.png'});
}catch(e){console.error('FATAL',e.message);}finally{await b.close();}
