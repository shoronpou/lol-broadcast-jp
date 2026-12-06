"""台本（役・優先度・開始秒）を声の設定どおりに合成し、実際の間で並べた1本の wav にする。声の聞き比べ（voice_loop.py）の自作側。
使い方: py -3 -I render_seq.py <script.json> <voices.json> <out.wav>
script.json: [{"t":0.0,"role":"pbp","p":6,"text":"..."}]   p は commentary.ts の優先度 1〜10
voices.json: src/server/irodori.ts の IRODORI_VOICES と同じ形（{"pbp":{"ref","seed","base","hype":{"1":{"cap","rate"}...}},"color":{...}}）
  任意で "cfg_text","cfg_caption","cfg_speaker","num_steps" を役ごとに足せる。
台詞が前の台詞の終わりより早く始まる場合は、前の台詞の終わり＋0.25秒にずらす（重ねない）。
"""
import sys, json, io, wave, urllib.request
import numpy as np

def hype(p):
    return 5 if p >= 9 else 4 if p >= 8 else 3 if p >= 6 else 2 if p >= 4 else 1

def units(t):
    u = 0.0
    for ch in t:
        o = ord(ch)
        if 0x3041 <= o <= 0x30FF: u += 0.3 if ch in "ゃゅょャュョァィゥェォぁぃぅぇぉ" else 1
        elif 0x4E00 <= o <= 0x9FFF or ch == "々": u += 1.6
        elif ch.isascii() and ch.isalnum(): u += 0.8
        elif "０" <= ch <= "９": u += 0.8
    return u

def seconds(t, rate):
    return round(min(20, max(1.1, units(t) / rate + 0.3)), 2)

def spoken(text, hy):
    """段4以上: 文末の「！」を「っ！」にして勢いでつなぐ（Gemini の聞き比べ v0 の指摘 c。読点を消すと v2 で読み崩れたので残す）"""
    if hy < 4: return text
    t = text
    out = []
    for i, ch in enumerate(t):
        if ch == "！" and i > 0 and t[i - 1] not in "っッー！": out.append("っ")
        out.append(ch)
    return "".join(out)

STATE = {"peak_t": -99.0, "n": 0}

def synth(line, v, transform=False, glow=False, now=0.0):
    hy = hype(line["p"])
    # 余韻: 段5の直後（8秒以内）の台詞は段を1つ上げて、急に平熱へ戻らないようにする（聞き比べ v10・v11 の指摘）
    if glow and hy < 5 and now - STATE["peak_t"] < 8: hy = min(5, hy + 1)
    if hy == 5: STATE["peak_t"] = now
    h = v["hype"][str(hy)]
    text = spoken(line["text"], hy) if transform else line["text"]
    text = h.get("emoji", "") + text  # 絵文字で話し方を指定（Irodori の ALLOWED_ANNOTATION_EMOJIS。💥勢いよく・⏩早口・😲驚き など）
    body = {"text": text, "caption": v["base"] + h["cap"], "ref_wav": h.get("ref", v["ref"]), "seed": v["seed"] + ((STATE.__setitem__("n", STATE["n"] + 1) or STATE["n"]) % 3 if glow and hy >= 4 else 0), "seconds": seconds(text, h["rate"])}
    for k in ("cfg_text", "cfg_caption", "cfg_speaker", "num_steps"):
        if k in v: body[k] = v[k]
    req = urllib.request.Request("http://127.0.0.1:8088/speak", data=json.dumps(body).encode(), headers={"content-type": "application/json"})
    w = wave.open(io.BytesIO(urllib.request.urlopen(req, timeout=120).read()))
    return w.getframerate(), np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32)

def main():
    script = json.load(open(sys.argv[1], encoding="utf-8")); voices = json.load(open(sys.argv[2], encoding="utf-8")); out = sys.argv[3]
    sr, clips, cur = 48000, [], 0.0
    for l in script:
        sr, x = synth(l, voices[l["role"]], voices.get("transform", False), voices.get("glow", False), cur)
        start = cur + float(voices["gap"]) if "gap" in voices and clips else max(float(l["t"]), cur + 0.25)
        clips.append((start, x)); cur = start + len(x) / sr
    y = np.zeros(int((cur + 0.5) * sr), dtype=np.float32)
    for s, x in clips:
        i = int(s * sr); y[i:i + len(x)] += x
    y = np.clip(y, -32768, 32767).astype(np.int16)
    with wave.open(out, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(y.tobytes())
    print(json.dumps({"out": out, "sec": round(len(y) / sr, 2), "lines": len(script)}))

if __name__ == "__main__":
    main()
