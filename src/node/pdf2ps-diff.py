import sys, glob, os, numpy as np
from PIL import Image
# Strict per-pixel fidelity: % of pixels whose max RGB-channel delta > THR.
# AA/sub-pixel jitter stays under THR; real differences (missing content, wrong
# colour) exceed it. A geometrically faithful conversion floors near 0%.
OUT, name = sys.argv[1], sys.argv[2]
A_SUF = sys.argv[3] if len(sys.argv) > 3 else 'ref'
B_SUF = sys.argv[4] if len(sys.argv) > 4 else 'ps'
THR = 40
refs = sorted(glob.glob(f'{OUT}/{name}_{A_SUF}_*.png'), key=lambda p: int(p.rsplit('_',1)[1].split('.')[0]))
res = []
for op in refs:
    pg = op.rsplit('_',1)[1].split('.')[0]
    pp = f'{OUT}/{name}_{B_SUF}_{pg}.png'
    if not os.path.exists(pp): res.append(f'p{pg}=MISSING'); continue
    A = np.asarray(Image.open(op).convert('RGB'), int); B = np.asarray(Image.open(pp).convert('RGB'), int)
    h = min(A.shape[0], B.shape[0]); w = min(A.shape[1], B.shape[1])
    if h < 4 or w < 4: res.append(f'p{pg}=SIZE'); continue
    A = A[:h,:w]; B = B[:h,:w]
    d = np.abs(A - B).max(axis=2)
    res.append(f'p{pg}={100.0*(d>THR).sum()/d.size:.3f}%')
print('  '.join(res))
