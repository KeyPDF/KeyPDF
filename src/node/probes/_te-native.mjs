// Run text-edit's OWN app (text-edit/index.html autotest) headless on an image; print its style/font decisions.
import puppeteer from 'puppeteer';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const require_write = (f, d) => writeFileSync(f, Buffer.from(d.split(',')[1], 'base64'));
const [img, extra = ''] = process.argv.slice(2);
const name = 'kp' + Date.now();
const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 900000 });
const page = await browser.newPage();
page.on('pageerror', e => console.log('PAGE ERROR', e.message));
await page.goto(`http://localhost:8777/index.html?autotest=${encodeURIComponent(img)}&report=${name}&${extra}`, { timeout: 120000 });
const f = `/tmp/gf-report/${name}.json`;
for (let i = 0; i < 900 && !existsSync(f); i++) await new Promise(r => setTimeout(r, 1000));
await browser.close();
const j = JSON.parse(readFileSync(f, 'utf8'));
if (j.error) { console.log('ERROR', j.error); process.exit(1); }
console.log(j.ms + 'ms size=' + JSON.stringify(j.size));
for (const g of j.groups) console.log('STYLE', g.name, 'lines=' + g.lines, 'cap=' + g.cap, '->', g.choice, JSON.stringify(g.top || '').slice(0, 300));
const out = process.env.OUT; if (out) { for (const k of ['composite', 'natural']) if (j[k]) require_write(out + '-' + k + '.png', j[k]); }
