"""Irodori-TTS をこの PC の中だけで呼ぶ小さなサーバー（127.0.0.1:8088）。
公式の Irodori-TTS-Server は一部の Windows 環境で読み込み中に止まったため、infer.py と同じ InferenceRuntime を直接使う。
POST /speak  {"text","caption","ref_wav","seed","num_steps","duration_scale","seconds","speed"} → audio/wav（48kHz・モノラル・16bit）
GET  /health → {"ok":true,"model":...}
実在の人の声を参照音声にしない（モデルの規約: 本人の明示の同意なしの複製・なりすまし禁止）。ref_wav は voices/ の合成した声だけを許す。
"""
import io, json, os, sys, threading, time, wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import torch, numpy as np
from irodori_tts.inference_runtime import InferenceRuntime, RuntimeKey, SamplingRequest, resolve_cfg_scales

# 既定はこのスクリプトを動かす場所からの相対パス。環境変数 IRODORI_CKPT / IRODORI_CODEC / IRODORI_VOICES で絶対パスを渡すのが確実
CKPT = os.environ.get("IRODORI_CKPT", "models/irodori-v4.1-mf/model.safetensors")
CODEC = os.environ.get("IRODORI_CODEC", "models/dacvae/weights.pth")
VOICES = os.environ.get("IRODORI_VOICES", "voices")
PORT = int(os.environ.get("IRODORI_PORT", "8088"))
PREC = os.environ.get("IRODORI_PRECISION", "fp32")
os.makedirs(VOICES, exist_ok=True)

rt = InferenceRuntime.from_key(RuntimeKey(checkpoint=CKPT, model_device="cuda", codec_repo=CODEC, model_precision=PREC, codec_device="cuda",
                                          codec_precision="fp32", codec_deterministic_encode=True, codec_deterministic_decode=True,
                                          compile_model=False, compile_dynamic=False, split_rare_tokens=False))
lock = threading.Lock()

def to_wav(audio: torch.Tensor, sr: int, speed: float = 1.0) -> bytes:
    a = audio.detach().float().cpu().reshape(-1).numpy()
    a = np.clip(a, -1, 1)
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(int(sr)); w.writeframes((a * 32767).astype("<i2").tobytes())
    return b.getvalue()

def synth(p: dict):
    ref = p.get("ref_wav")
    if ref:
        ref = os.path.join(VOICES, os.path.basename(ref))
        if not ref.endswith(".wav"): ref += ".wav"
        if not os.path.exists(ref): raise ValueError("voices/ に無い参照音声")
    cap = p.get("caption") or None
    use_spk = bool(rt.model_cfg.use_speaker_condition_resolved and ref)
    ct, cc, cs, _ = resolve_cfg_scales(cfg_guidance_mode="independent", cfg_scale_text=float(p.get("cfg_text", 3.0)), cfg_scale_caption=float(p.get("cfg_caption", 3.0)),
                                       cfg_scale_speaker=float(p.get("cfg_speaker", 5.0)), cfg_scale=None,
                                       use_caption_condition=bool(rt.model_cfg.use_caption_condition and cap), use_speaker_condition=use_spk)
    req = SamplingRequest(text=str(p["text"]), caption=cap, ref_wav=ref, no_ref=not ref, num_steps=p.get("num_steps"), seed=p.get("seed"),
                          duration_scale=float(p.get("duration_scale", 1.0)), seconds=(float(p["seconds"]) if p.get("seconds") else None), cfg_scale_text=ct, cfg_scale_caption=cc, cfg_scale_speaker=cs)
    t0 = time.time()
    with lock:
        r = rt.synthesize(req, log_fn=None)
    return to_wav(r.audio, r.sample_rate), int((time.time() - t0) * 1000), r.used_seed

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body, ctype="application/json", extra=None):
        self.send_response(code); self.send_header("content-type", ctype); self.send_header("content-length", str(len(body)))
        for k, v in (extra or {}).items(): self.send_header(k, v)
        self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        if self.path.startswith("/health"): return self._send(200, json.dumps({"ok": True, "model": os.path.basename(os.path.dirname(CKPT)), "voices": sorted(os.listdir(VOICES))}).encode())
        self._send(404, b"{}")
    def do_POST(self):
        if not self.path.startswith("/speak"): return self._send(404, b"{}")
        try:
            p = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
            wav, ms, seed = synth(p)
            self._send(200, wav, "audio/wav", {"x-synth-ms": str(ms), "x-seed": str(seed)})
        except Exception as e:
            self._send(500, json.dumps({"error": str(e)[:300]}).encode())

if __name__ == "__main__":
    synth({"text": "準備できました。"})  # 温める
    print(f"ready on 127.0.0.1:{PORT}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
