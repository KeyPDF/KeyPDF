import puppeteer from 'puppeteer'; import fs from 'fs';
async function check(cfgObj) {
  fs.writeFileSync('_cf_host.html', `<!DOCTYPE html><html><body>
<script type="module" src="/embed/keypdf-embed.js"></script>
<keypdf-editor id="ed" src="/final.html" config='${JSON.stringify(cfgObj)}' style="width:900px;height:600px"></keypdf-editor>
</body></html>`);
  const browser = await puppeteer.launch({ headless:'new', args:['--no-sandbox'], protocolTimeout:120000 });
  const page = await browser.newPage();
  await page.goto('http://localhost:8000/_cf_host.html', { waitUntil:'networkidle0' });
  await page.evaluate(() => new Promise(r=>{const e=document.getElementById('ed');let d=0;e.ready().then(()=>{d=1;r()});setTimeout(()=>{if(!d)r()},60000)}));
  await new Promise(r=>setTimeout(r,800));
  const fr = await (await page.$('keypdf-editor iframe')).contentFrame();
  const vis = await fr.evaluate(() => ['edit','annotate','redact','forms','pages','protect'].map(c => {
    const it = document.querySelector('.cat-item[data-cat="'+c+'"]');
    return c + ':' + (it ? (getComputedStyle(it).display!=='none'?'SHOWN':'hid') : 'none');
  }).join(' '));
  console.log(JSON.stringify(cfgObj)+' -> '+vis);
  await browser.close();
}
await check({ features:['edit','annotate'] });
await check({ features:[] });
await check({});
fs.rmSync('_cf_host.html',{force:true});
