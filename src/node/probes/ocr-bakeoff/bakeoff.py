import subprocess, time, re, difflib, json
from rapidocr_onnxruntime import RapidOCR

def norm(s):
    s = s.lower().replace('↔','')
    s = re.sub(r"[^a-z0-9.']+", ' ', s)
    return [w.strip(".'") for w in s.split() if w.strip(".'")]

def wacc(truth, hyp):
    t, h = norm(truth), norm(hyp)
    sm = difflib.SequenceMatcher(a=t, b=h)
    match = sum(b.size for b in sm.get_matching_blocks())
    return match / max(1, len(t)), len(t)

ocr = RapidOCR()
cases = [('moles-dir','printed directions'), ('csr-body','typed essay scan'), ('moles-hand','mixed print+handwriting')]
results = []
for key, label in cases:
    img = f'{key}.png'
    truth = open(f'truth_{key.replace("-","_")}.txt').read()
    t0 = time.time()
    tess = subprocess.run(['tesseract', img, '-', '--psm', '3'], capture_output=True, text=True).stdout
    t_tess = time.time() - t0
    t0 = time.time()
    res, _ = ocr(img)
    t_rapid = time.time() - t0
    rapid = ' '.join(r[1] for r in (res or []))
    ta, nw = wacc(truth, tess); ra, _ = wacc(truth, rapid)
    results.append((label, nw, ta, t_tess, ra, t_rapid))
    print(f'--- {label} ({nw} truth words)')
    print(f'  tesseract: {ta*100:5.1f}% acc  {t_tess:5.2f}s')
    print(f'  rapidocr : {ra*100:5.1f}% acc  {t_rapid:5.2f}s')
print()
tw = sum(r[1] for r in results)
print(f'WEIGHTED  tesseract {sum(r[1]*r[2] for r in results)/tw*100:.1f}%  |  rapidocr {sum(r[1]*r[4] for r in results)/tw*100:.1f}%')
