import subprocess, time, re, difflib
from rapidocr import RapidOCR

def norm(s):
    s = s.lower().replace('↔','')
    s = re.sub(r"[^a-z0-9.']+", ' ', s)
    return [w.strip(".'") for w in s.split() if w.strip(".'")]

def wacc(truth, hyp):
    t, h = norm(truth), norm(hyp)
    sm = difflib.SequenceMatcher(a=t, b=h)
    return sum(b.size for b in sm.get_matching_blocks()) / max(1, len(t)), len(t)

cases = [('moles-dir','printed directions'), ('csr-body','typed essay scan'), ('moles-hand','mixed print+handwriting')]

for name, kw in [('v2 default (ch)', {}), ('v2 english models', {'params': {'Global.lang_det':'en_mobile','Global.lang_rec':'en_mobile'}})]:
    try:
        ocr = RapidOCR(**kw)
    except Exception as e:
        print(f'{name}: init failed: {e}'); continue
    print(f'== {name}')
    tot, acc_w = 0, 0.0
    for key, label in cases:
        truth = open(f'truth_{key.replace("-","_")}.txt').read()
        t0 = time.time()
        try:
            out = ocr(f'{key}.png')
            hyp = ' '.join(out.txts or [])
        except Exception as e:
            hyp = ''
        dt = time.time() - t0
        a, nw = wacc(truth, hyp)
        tot += nw; acc_w += a*nw
        print(f'  {label:26s} {a*100:5.1f}%  ({dt:.1f}s)')
    print(f'  WEIGHTED {acc_w/tot*100:.1f}%')
