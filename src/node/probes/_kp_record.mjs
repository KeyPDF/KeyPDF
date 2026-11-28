// Records a real KeyPDF editing session as timestamped JPEG frames + action log.
//
// Editor facts learned the hard way:
//  - Caret is set by clicks; Home/End are unreliable, arrows work.
//  - Clicking a glyph edge exactly does not activate; 6px inside does.
//  - The font-replacement dialog is debounced, steals focus, and DESELECTS the
//    active textbox; keystrokes while it is up vanish.
//  - The "Keep original font" choice is remembered per font afterwards.
//
// So every textbox edit follows: activate -> prime one char -> wait for the
// dialog -> resolve + reselect -> remove the primed char -> do the real edit
// (now dialog-free). All loops are bounded; every mutation is length-verified.
import puppeteer from 'puppeteer';
import fs from 'fs';

const OUT = '/tmp/kp_frames';
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

setTimeout(() => { console.error('WATCHDOG: 150s exceeded'); process.exit(3); }, 150000);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => Date.now() / 1000;

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/chromium', headless: 'new', args: ['--no-sandbox'],
  defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
});
const page = await browser.newPage();
await page.goto('http://localhost:8000/', { waitUntil: 'networkidle2', timeout: 60000 });
await sleep(1500);
await (await page.$('input#file')).uploadFile('keypdf-demo.pdf');
await sleep(7000);
await page.click('[title="Toggle dark mode"]');
await sleep(1200);

await page.evaluate(() => {
  const style = document.createElement('style');
  style.textContent = `
    #kpFakeCursor { position: fixed; z-index: 2147483647; pointer-events: none;
      width: 26px; height: 38px; left: 900px; top: 820px; opacity: 0; }
    @keyframes kpRipple { from { transform: scale(.25); opacity: .85; }
                          to   { transform: scale(1.6); opacity: 0; } }
    .kpRipple { position: fixed; z-index: 2147483646; pointer-events: none;
      width: 56px; height: 56px; margin: -28px 0 0 -28px; border-radius: 50%;
      border: 3.5px solid #7c9bff; animation: kpRipple .5s ease-out forwards; }`;
  document.head.appendChild(style);
  const c = document.createElement('div');
  c.id = 'kpFakeCursor';
  c.innerHTML = `<svg width="26" height="38" viewBox="0 0 26 38">
    <polygon points="1,1 1,28 8,22 13,34 18,31.5 13,20 21,19"
      fill="#ffffff" stroke="#1c2240" stroke-width="1.8"/></svg>`;
  document.body.appendChild(c);
});

const actions = [];
const log = (name, data = {}) => actions.push({ name, t: now(), ...data });

const cursorTo = async (x, y, ms = 700) => {
  await page.evaluate((x, y, ms) => {
    const c = document.getElementById('kpFakeCursor');
    c.style.transition = `left ${ms}ms cubic-bezier(.25,.6,.3,1), top ${ms}ms cubic-bezier(.25,.6,.3,1)`;
    c.style.opacity = '1';
    c.style.left = x + 'px'; c.style.top = y + 'px';
  }, x, y, ms);
  await sleep(ms + 60);
  await page.mouse.move(x, y);
};

const clickAt = async (x, y) => {
  await page.mouse.click(x, y);
  await page.evaluate((x, y) => {
    const r = document.createElement('div');
    r.className = 'kpRipple'; r.style.left = x + 'px'; r.style.top = y + 'px';
    document.body.appendChild(r); setTimeout(() => r.remove(), 600);
  }, x, y);
};

const rectOf = sel => page.evaluate(s => {
  const e = document.querySelector(s); if (!e) return null;
  const r = e.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
}, sel);

const boxRect = needle => page.evaluate(n => {
  const box = [...document.querySelectorAll('.json-edit-textbox')]
    .find(b => (b.textContent || '').includes(n));
  if (!box) return null;
  const r = box.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
}, needle);

const endPointOf = needle => page.evaluate(n => {
  const box = [...document.querySelectorAll('.json-edit-textbox')]
    .find(b => (b.textContent || '').includes(n));
  if (!box) return null;
  const spans = [...box.querySelectorAll('span')].filter(s => (s.textContent || '').trim());
  if (!spans.length) return null;
  const last = spans[spans.length - 1].getBoundingClientRect();
  return { x: last.right - 6, y: last.y + last.height / 2 };
}, needle);

const activeLen = () => page.evaluate(() => {
  const e = document.querySelector('.json-edit-textbox-active');
  return e ? e.textContent.length : -1;
});

const activeText = () => page.evaluate(() => {
  const e = document.querySelector('.json-edit-textbox-active');
  return e ? e.textContent : null;
});

const dialogButton = () => page.evaluate(() => {
  const cands = [...document.querySelectorAll('button')].filter(b =>
    b.offsetParent && /keep\s*original/i.test(b.textContent || ''));
  if (!cands.length) return null;
  const r = cands[0].getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
});

const resolveDialog = async (readPause = 1500) => {
  const btn = await dialogButton();
  if (!btn) return false;
  log('fontDialogShown');
  await sleep(readPause);
  await cursorTo(btn.x, btn.y, 600);
  await clickAt(btn.x, btn.y);
  log('fontDialogKept');
  await sleep(700);
  return true;
};

// Activate `needle`'s textbox with the caret at the very end. Bounded retries.
const selectEnd = async (needle, withCursor = false) => {
  for (let attempt = 0; attempt < 4; attempt++) {
    const e = await endPointOf(needle);
    if (!e) throw new Error('no endpoint for ' + needle);
    if (withCursor && attempt === 0) await cursorTo(e.x, e.y, 850);
    await clickAt(e.x, e.y);
    await sleep(750);
    if ((await activeLen()) >= 0) {
      for (let k = 0; k < 5; k++) { await page.keyboard.press('ArrowRight'); await sleep(140); }
      return;
    }
  }
  throw new Error('could not activate ' + needle);
};

// Font priming. The dialog is keystroke-triggered: the async font check flags
// the missing glyph, then the NEXT key event pops the modal. So: type the
// missing char, give the check a beat, type a space to trigger the dialog,
// resolve it, then remove both chars — the real sentence then types clean.
const primeFont = async (needle, ch) => {
  const len0 = await activeLen();
  await page.keyboard.type(ch);
  await sleep(1300);
  await page.keyboard.type(' ');
  await sleep(400);
  let fired = false;
  for (let w = 0; w < 18 && !fired; w++) {
    fired = !!(await dialogButton());
    if (!fired) await sleep(200);
  }
  if (fired) {
    await resolveDialog();
    await selectEnd(needle);
  }
  for (let g = 0; g < 8 && (await activeLen()) > len0; g++) {
    await page.keyboard.press('Backspace');
    await sleep(250);
  }
  log('primed', { needle: needle.slice(0, 10), fired });
};

// Length-verified typing. The dialog can appear while keystrokes still land,
// so it is checked and resolved after EVERY char, then focus is restored.
const typeInto = async (needle, text, delay) => {
  let guard = 0;
  for (let i = 0; i < text.length && guard < text.length * 3 + 20; ) {
    guard++;
    const len0 = await activeLen();
    await page.keyboard.type(text[i]);
    await sleep(delay);
    const grew = (await activeLen()) > len0;
    if (await dialogButton()) { await resolveDialog(); await selectEnd(needle); }
    if (grew) i++;
    else if (!(await dialogButton())) await sleep(250);
  }
  // late debounced dialog: resolve it before the next beat clicks anything
  for (let w = 0; w < 25; w++) {
    if (await dialogButton()) { await resolveDialog(); await selectEnd(needle); break; }
    await sleep(200);
  }
};

// Ensure the textbox tail reads `suffixAnchor + sentence` exactly. If the
// dialog interruption mangled the first words, delete back to the anchor and
// retype — the font choice is resolved by now, so the retype is clean.
const repairTail = async (needle, suffixAnchor, sentence) => {
  const cur = ((await activeText()) || '').trimEnd();
  if (cur.endsWith((suffixAnchor + sentence).trimEnd())) return;
  log('repairStart');
  for (let g = 0; g < 70; g++) {
    const t = ((await activeText()) || '').trimEnd();
    if (t.endsWith(suffixAnchor.trimEnd())) break;
    await page.keyboard.press('Backspace');
    await sleep(90);
  }
  await sleep(400);
  log('repairRetype');
  for (const ch of sentence) { await page.keyboard.type(ch); await sleep(85); }
  log('repairEnd', { text: ((await activeText()) || '').slice(-60) });
};

// Length-verified deletion of exactly `n` chars from the caret.
const deleteChars = async (n, delay = 170) => {
  for (let done = 0, guard = 0; done < n && guard < n * 3 + 10; guard++) {
    const len0 = await activeLen();
    await page.keyboard.press('Backspace');
    await sleep(delay);
    if ((await activeLen()) < len0) done++;
  }
};

// ---- screencast
const cdp = await page.createCDPSession();
const frameTimes = [];
let fi = 0;
cdp.on('Page.screencastFrame', ev => {
  fs.writeFileSync(`${OUT}/frame_${String(fi).padStart(5, '0')}.jpg`,
    Buffer.from(ev.data, 'base64'));
  frameTimes.push(ev.metadata.timestamp);
  fi++;
  cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
});
await cdp.send('Page.startScreencast',
  { format: 'jpeg', quality: 90, maxWidth: 1440, maxHeight: 900, everyNthFrame: 1 });
log('castStart');
await sleep(900);

// 1) open Edit tool
const editTool = await page.evaluate(() => {
  const el = [...document.querySelectorAll('.cat-item')].find(e =>
    /edit/i.test(e.textContent || '') && !/text/i.test(e.textContent || ''));
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
});
await cursorTo(editTool.x, editTool.y, 900);
log('clickEditTool');
await clickAt(editTool.x, editTool.y);
await sleep(1100);

// 2) heading: "Some text" -> "Some REAL text"
log('clickHeading');
await selectEnd('Some text', true);
log('headingActive', { rect: await rectOf('.json-edit-textbox-active'),
                       box: await boxRect('Some') });
await primeFont('Some', 'R');
log('deleteStart');
for (let g = 0; g < 10; g++) {              // "Some text " -> "Some " exactly
  const t = (await activeText()) || '';
  if (t.endsWith('Some ') || !t.startsWith('Some')) break;
  const len0 = await activeLen();
  await page.keyboard.press('Backspace');
  await sleep(170);
  if ((await activeLen()) >= len0) await sleep(200);
}
await sleep(350);
log('typeHeadingStart');
await typeInto('Some', 'REAL text', 120);
await repairTail('Some', 'Some ', 'REAL text');
log('typeHeadingEnd', { len: await activeLen(), text: await activeText() });
await sleep(1300);

// 3) paragraph: append a sentence -> live reflow
log('clickParagraph');
await selectEnd('ipsum', true);
log('paragraphActive', { rect: await rectOf('.json-edit-textbox-active'),
                         box: await boxRect('ipsum') });
await primeFont('ipsum', 'K');
log('typeParagraphStart');
await typeInto('ipsum', ' KeyPDF typed this live.', 95);
await repairTail('ipsum', 'elit.', ' KeyPDF typed this live.');
log('typeParagraphEnd', { len: await activeLen(),
                          tail: (((await activeText()) || '').trimEnd()).slice(-40) });
await sleep(1200);

// 4) font swap on the big title (select via click, no typing -> no dialog)
await resolveDialog();                      // clear any straggler modal first
const t = await boxRect('Keypdf Browser');
await cursorTo(t.x + t.w / 2, t.y + t.h / 2, 850);
log('clickTitle');
await clickAt(t.x + t.w / 2, t.y + t.h / 2);
await sleep(900);
if ((await activeLen()) < 0) { await clickAt(t.x + t.w / 2, t.y + t.h / 2); await sleep(900); }
log('titleActive', { rect: await rectOf('.json-edit-textbox-active'), box: t });
const fpb = await rectOf('.font-picker-button');
await cursorTo(fpb.x + fpb.w / 2, fpb.y + fpb.h / 2, 700);
log('openFontPicker', { rect: fpb });
await clickAt(fpb.x + fpb.w / 2, fpb.y + fpb.h / 2);
await sleep(700);
const search = await rectOf('.font-picker-search');
await cursorTo(search.x + search.w / 2, search.y + search.h / 2, 450);
await clickAt(search.x + search.w / 2, search.y + search.h / 2);
log('typeFontSearch', { rect: search });
for (const ch of 'lobster') { await page.keyboard.type(ch); await sleep(110); }
await sleep(1800);
const opt = await page.evaluate(() => {
  const o = [...document.querySelectorAll('.font-picker-option')]
    .find(e => e.offsetParent && e.getBoundingClientRect().height > 4);
  if (!o) return null;
  const r = o.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
});
log('fontOption', { rect: opt });
if (opt) {
  await cursorTo(opt.x, opt.y, 550);
  log('pickFont');
  await clickAt(opt.x, opt.y);
  await sleep(3200);
}
log('fontSwapped', { title: await boxRect('Keypdf Browser') });

// 5) save
const save = await rectOf('.side-tool.primary');
log('saveRect', { rect: save });
if (save) {
  const client = await page.createCDPSession();
  await client.send('Browser.setDownloadBehavior',
    { behavior: 'allow', downloadPath: '/tmp' }).catch(() => {});
  await cursorTo(save.x + save.w / 2, save.y + save.h / 2, 900);
  log('clickSave');
  await clickAt(save.x + save.w / 2, save.y + save.h / 2);
  await sleep(2200);
}
log('castEnd');

await cdp.send('Page.stopScreencast');
await sleep(300);
fs.writeFileSync(`${OUT}/session.json`, JSON.stringify({ frameTimes, actions }, null, 1));
console.log(`frames: ${fi}`);
console.log(actions.map(a => `${a.name}@${(a.t - actions[0].t).toFixed(2)}`).join(' '));
await browser.close();
process.exit(0);
