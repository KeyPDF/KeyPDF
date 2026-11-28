import subprocess, os, re, unicodedata, random
D = "/home/tim/Documents/Keypdf(wasm-editon) copy/src/dataset"
pdfs = sorted(f for f in os.listdir(D) if f.endswith('.pdf'))
picked = []
for f in pdfs:
    try:
        txt = subprocess.run(['pdftotext','-l','1',os.path.join(D,f),'-'],capture_output=True,text=True,timeout=20).stdout
    except Exception: continue
    words = re.findall(r"[A-Za-z0-9][A-Za-z0-9.']*", unicodedata.normalize('NFKC', txt))
    # single-column-ish heuristic: decent word count, mostly ascii words
    if 100 <= len(words) <= 700:
        picked.append((f, len(words)))
random.seed(42); random.shuffle(picked)
picked = picked[:20]
for i,(f,n) in enumerate(picked):
    print(f'{i:02d}\t{n}\t{f}')
    subprocess.run(['pdftotext','-l','1',os.path.join(D,f),f'corpus/{i:02d}.truth.txt'],timeout=30)
    subprocess.run(['pdftoppm','-r','200','-png','-f','1','-l','1',os.path.join(D,f),f'corpus/{i:02d}.clean'],timeout=60)
