import subprocess, time, re, difflib, unicodedata, collections
from rapidocr import RapidOCR

def norm(s):
    s = unicodedata.normalize('NFKD', s)
    s = ''.join(c for c in s if not unicodedata.combining(c)).lower()
    s = re.sub(r"[^a-z0-9.']+", ' ', s)
    return [w.strip(".'") for w in s.split() if w.strip(".'")]

def scores(truth, hyp):
    t, h = norm(truth), norm(hyp)
    sm = difflib.SequenceMatcher(a=t, b=h, autojunk=False)
    seq = sum(b.size for b in sm.get_matching_blocks())/max(1,len(t))
    tc, hc = collections.Counter(t), collections.Counter(h)
    inter = sum((tc&hc).values())
    p = inter/max(1,sum(hc.values())); r = inter/max(1,sum(tc.values()))
    return seq, 2*p*r/max(1e-9,p+r), len(t)

ocr = RapidOCR()
truth = open('truth_gp_block.txt').read()
img = 'gp-block-2500.png'
tess = subprocess.run(['tesseract',img,'-','--psm','3'],capture_output=True,text=True).stdout
out = ocr(img); pp = ' '.join(out.txts or [])
for name, hyp in (('tesseract',tess),('PP-OCRv6',pp)):
    seq,f1,n = scores(truth,hyp)
    print(f'{name:10s} seq {seq*100:5.1f}%  f1 {f1*100:5.1f}%  (truth {n} words)')
print('--- tesseract sample:', ' '.join(norm(tess))[:150])
print('--- ppv6 sample     :', ' '.join(norm(pp))[:150])
