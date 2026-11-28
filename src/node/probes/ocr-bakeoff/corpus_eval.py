import subprocess, time, re, difflib, unicodedata, collections, sys
from rapidocr import RapidOCR

def norm(s):
    s = unicodedata.normalize('NFKC', s).lower()
    s = re.sub(r"[^a-z0-9.']+", ' ', s)
    return [w.strip(".'") for w in s.split() if w.strip(".'")]

def seq_acc(t, h):
    sm = difflib.SequenceMatcher(a=t, b=h, autojunk=False)
    return sum(b.size for b in sm.get_matching_blocks()) / max(1, len(t))

def bag_f1(t, h):
    tc, hc = collections.Counter(t), collections.Counter(h)
    inter = sum((tc & hc).values())
    p = inter / max(1, sum(hc.values())); r = inter / max(1, sum(tc.values()))
    return 2*p*r/max(1e-9, p+r)

ocr = RapidOCR()
rows = []
for i in range(20):
    truth = norm(open(f'corpus/{i:02d}.truth.txt').read())
    for variant, img in [('clean', f'corpus/{i:02d}.clean-1.png'), ('scan', f'corpus/{i:02d}.scan.jpg')]:
        t0=time.time(); tess = subprocess.run(['tesseract',img,'-','--psm','3'],capture_output=True,text=True).stdout; tt=time.time()-t0
        t0=time.time()
        try: out = ocr(img); hyp_pp = ' '.join(out.txts or [])
        except Exception: hyp_pp = ''
        tp=time.time()-t0
        ht, hp = norm(tess), norm(hyp_pp)
        rows.append((i, variant, len(truth), seq_acc(truth,ht), bag_f1(truth,ht), tt, seq_acc(truth,hp), bag_f1(truth,hp), tp))
        r = rows[-1]
        print(f'{i:02d} {variant:5s} n={r[2]:4d} | tess seq {r[3]*100:5.1f} f1 {r[4]*100:5.1f} ({r[5]:4.1f}s) | ppv6 seq {r[6]*100:5.1f} f1 {r[7]*100:5.1f} ({r[8]:4.1f}s)', flush=True)

import statistics
for variant in ('clean','scan'):
    sel = [r for r in rows if r[1]==variant]
    tw = sum(r[2] for r in sel)
    print(f'== {variant}: pages={len(sel)} | tesseract seq {sum(r[2]*r[3] for r in sel)/tw*100:.1f}% f1 {sum(r[2]*r[4] for r in sel)/tw*100:.1f}% avg {statistics.mean(r[5] for r in sel):.1f}s'
          f' | PP-OCRv6 seq {sum(r[2]*r[6] for r in sel)/tw*100:.1f}% f1 {sum(r[2]*r[7] for r in sel)/tw*100:.1f}% avg {statistics.mean(r[8] for r in sel):.1f}s')
