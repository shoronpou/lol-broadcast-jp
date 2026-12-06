"""話者埋め込み（Resemblyzer）で wav どうしの cos 類似度を測る。同じ人の声か、段ごとに別人になっていないかを見る。
使い方: <irodori-venv の python> speaker_sim.py <anchor.wav> <wav|dir>... [--out result.json]
cos はおよそ 0.75 以上で同じ話者、0.6 未満で別人の目安（Resemblyzer の一般的な値。厳密な閾値ではない）。
"""
import sys, os, json, glob
from resemblyzer import VoiceEncoder, preprocess_wav
import numpy as np
args = [a for a in sys.argv[1:]]
out = None
if "--out" in args:
    i = args.index("--out"); out = args[i + 1]; del args[i:i + 2]
anchor, rest = args[0], args[1:]
files = []
for r in rest:
    files += sorted(glob.glob(os.path.join(r, "*.wav"))) if os.path.isdir(r) else [r]
enc = VoiceEncoder(device="cpu")
a = enc.embed_utterance(preprocess_wav(anchor))
res = []
for f in files:
    e = enc.embed_utterance(preprocess_wav(f))
    res.append({"file": os.path.basename(f), "cos": round(float(np.dot(a, e) / (np.linalg.norm(a) * np.linalg.norm(e))), 3)})
    print(res[-1]["file"], res[-1]["cos"])
if out: json.dump({"anchor": os.path.basename(anchor), "results": res}, open(out, "w", encoding="utf-8"), indent=1)
