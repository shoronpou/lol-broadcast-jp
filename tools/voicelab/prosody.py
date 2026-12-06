"""話し方の測定（任意の日本語の実況音声と、合成した実況を同じ物差しで測る）。
使い方: py -3 -I prosody.py <wav か フォルダ>... --out result.json
測るもの: 話す速さ（1秒あたりの文字＝ほぼモーラ）、声の高さ（中央値・幅・半音）、声の大きさの揺れ、間の割合、1つの発話の長さ。
"""
import sys, json, glob, os, math, statistics as st
import numpy as np, parselmouth
from faster_whisper import WhisperModel

def files(args):
    for a in args:
        if os.path.isdir(a): yield from sorted(glob.glob(os.path.join(a, "*.wav")))
        else: yield a

def measure(model, path):
    snd = parselmouth.Sound(path)
    dur = snd.get_total_duration()
    segs, _ = model.transcribe(path, language="ja", vad_filter=True, word_timestamps=False, beam_size=1)
    segs = list(segs)
    speech = sum(s.end - s.start for s in segs)
    chars = sum(len([c for c in s.text if not c.isspace() and c not in "、。！？!?,."]) for s in segs)
    pitch = snd.to_pitch(time_step=0.01, pitch_floor=70, pitch_ceiling=600)
    f0 = pitch.selected_array["frequency"]; f0 = f0[f0 > 0]
    inten = snd.to_intensity(time_step=0.05)
    db = inten.values[0]; db = db[db > 40]
    st_range = 12 * math.log2(np.percentile(f0, 95) / np.percentile(f0, 5)) if len(f0) > 20 else None
    lens = [s.end - s.start for s in segs]
    return {
        "file": os.path.basename(path), "dur": round(dur, 2),
        "speech_ratio": round(speech / dur, 3) if dur else None,
        "chars_per_sec": round(chars / speech, 2) if speech else None,
        "f0_median": round(float(np.median(f0)), 1) if len(f0) else None,
        "f0_range_st": round(st_range, 1) if st_range else None,
        "db_p90_minus_p10": round(float(np.percentile(db, 90) - np.percentile(db, 10)), 1) if len(db) > 10 else None,
        "utt_len_median": round(st.median(lens), 2) if lens else None,
        "text": "".join(s.text for s in segs)[:400],
    }

if __name__ == "__main__":
    args = sys.argv[1:]; out = None
    if "--out" in args: i = args.index("--out"); out = args[i + 1]; args = args[:i] + args[i + 2:]
    m = WhisperModel("large-v3-turbo", device="cuda", compute_type="float16")
    res = [measure(m, f) for f in files(args)]
    js = json.dumps(res, ensure_ascii=False, indent=1)
    if out: open(out, "w", encoding="utf-8").write(js)
    sys.stdout.buffer.write(js.encode("utf-8"))
