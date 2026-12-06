# voicelab — tools for building and measuring the caster voices

Small scripts around the local Irodori-TTS server that the broadcast uses for its two voices (play-by-play and color).
They are optional: without them the broadcast falls back to VOICEVOX Nemo or the Windows Japanese voice.

## No voice recordings are shipped

This repository contains **no voice recordings, no reference WAVs and no trained voices**.
The voices work in two ways.

1. **Caption only (default).** Each role is described by a text caption and a seed (see `src/server/irodori.ts`, `IRODORI_VOICES`).
   Irodori synthesizes a synthetic voice from the caption. No reference audio is needed.
2. **Bring your own reference.** If the Irodori server has a WAV with the expected name in its `voices/` directory
   (`caster_pbp_v0.wav`, `caster_pbp_hot_v1.wav`, `caster_color_v1.wav`, ...), the broadcast passes it as the reference voice.
   Raising the hype level then keeps the voice recognizably the same (speaker similarity 0.89–0.92 with a reference, 0.78–0.84 without).
   Only use audio you made yourself or have explicit permission to use. **Never use a real person's voice without their consent.**

To make your own caption-only reference voices: run `synth.py lines-r1.json <outdir>` against the server and copy the generated WAVs you like into `voices/`.

For a third-party voice you have permission for, `config/voices.local.json` and `config/rights.local.json` (both git-ignored) let you record who granted what.
`planIrodoriProfiles` in `src/server/voices.ts` refuses a role unless the speaker granted the use themselves, the grant is not revoked,
the evidence file exists, the scope covers generation and broadcast, and the reference WAV is a plain file name inside the voices directory.

## Files

| File | Purpose |
|---|---|
| `irodori_local_server.py` | Minimal Irodori-TTS server (`127.0.0.1:8088`, `POST /speak`, `GET /health`). Needs the Irodori-TTS code, a checkpoint and a codec; point to them with `IRODORI_CKPT`, `IRODORI_CODEC`, `IRODORI_VOICES` |
| `synth.py` | Synthesize a JSON list of lines and record how long each took |
| `prosody.py` | Measure speaking rate, f0, pitch range and loudness range (faster-whisper + Praat) |
| `speaker_sim.py` | Speaker-embedding cosine similarity (Resemblyzer): does the voice stay the same across hype levels? |
| `render_seq.py` | Render a script with a voice setting and lay the lines out with realistic gaps |
| `text_normalizer.py` | Text normalization used before synthesis |
| `lines-r1..r4.json` | Test lines and settings (r1: no reference, r2: with/without reference, r3: top-level speed, r4: explicit duration) |
| `loop/voices-v0..v13.json`, `loop/script-fight.json` | Voice settings tried in the tuning loop and the script they were rendered with |
| `prompts/` | System prompts for the LLM play-by-play / color roles |

## What was measured

- Synthesis takes 0.3–1.1 s per sentence on a GPU (1.6–1.7 s when the GPU is shared).
- With a reference WAV the model's predicted length becomes about 4 s regardless of the line, which fills short lines with nonsense sounds.
  The broadcast therefore computes the duration from the amount of text and the hype level and passes it as `seconds` (`irodoriSeconds`).
- The MeanFlow (MF) checkpoint ignores `cfg_text`, `cfg_caption` and `cfg_speaker`; what matters is the caption, the reference, the speed and the number of steps.
- Dropping Japanese commas breaks the reading. Replacing a final "！" with "っ！" is used only at hype level 4 and above.
- Annotation emoji (`ALLOWED_ANNOTATION_EMOJIS` in Irodori: 💪 💥 ⏩ 😱 😲) steer delivery.

## Usage

```
# start the server (set IRODORI_CKPT / IRODORI_CODEC / IRODORI_VOICES first, run inside the Irodori environment)
python irodori_local_server.py

# synthesize and measure
python synth.py lines-r4.json <outdir>
python prosody.py <outdir> --out <outdir>/p.json
python speaker_sim.py <reference.wav> <outdir>
```

The broadcast server starts Irodori once on its own only when both `LOLB_IRODORI_SERVER` (path to `irodori_local_server.py`) and
`LOLB_IRODORI_PY` (path to the Python of the Irodori environment) are set. `LOLB_IRODORI_AUTOSTART=0` disables it.
