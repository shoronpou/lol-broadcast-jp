"""ローカルの Irodori サーバー（127.0.0.1:8088 POST /speak）で台詞を合成して、かかった時間を測る。
使い方: py -3 -I synth.py lines.json outdir
lines.json: [{"id":"x","text":"...","caption":"...","seed":123,"ref_wav":"voices/の名前（任意）","num_steps":4,"duration_scale":1.0}]
"""
import sys, json, time, urllib.request, os
lines = json.load(open(sys.argv[1], encoding="utf-8")); out = sys.argv[2]; os.makedirs(out, exist_ok=True)
res = []
for l in lines:
    body = {k: v for k, v in l.items() if k != "id"}
    t0 = time.time()
    req = urllib.request.Request("http://127.0.0.1:8088/speak", data=json.dumps(body).encode(), headers={"content-type": "application/json"})
    try:
        r = urllib.request.urlopen(req, timeout=120); wav = r.read(); ms = int((time.time() - t0) * 1000)
        p = os.path.join(out, l["id"] + ".wav"); open(p, "wb").write(wav)
        res.append({"id": l["id"], "ms": ms, "synth_ms": r.headers.get("x-synth-ms"), "bytes": len(wav), "text": l["text"]})
    except Exception as e:
        res.append({"id": l["id"], "error": str(e)[:200]})
    print(json.dumps(res[-1], ensure_ascii=False), flush=True)
json.dump(res, open(os.path.join(out, "timing.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
