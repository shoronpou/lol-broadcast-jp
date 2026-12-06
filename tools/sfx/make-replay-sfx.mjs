// リプレイの入り・戻りの効果音を独自に合成する（公式の音は使わない・聞き写さない）。stinger.wav と同じ作り方（ノイズの風切り＋低い打音）。
// replay-in.wav  1.20秒: 巻き戻しの短い3連の音（0.04〜0.26秒）→ 上へ掃引する風切り（0〜0.40秒）→ 覆いが閉じる瞬間の低い打音＋金属の余韻（0.30秒に頭）→ 抜ける風切り（0.62〜1.15秒）
// replay-out.wav 1.00秒: 軽い。下へ掃引する短い風切り（0〜0.30秒）→ 小さな明るい2音（0.30秒に頭）→ 抜ける風切り（0.55〜0.95秒）。入りより小さく短い
// 使い方: node tools/sfx/make-replay-sfx.mjs   → overlay/sfx/replay-in.wav, replay-out.wav（44.1 kHz・モノ・16bit）。
//   音量は stinger.wav の統合ラウドネス（ffmpeg ebur128）に ±0.5 LU で合わせる（ffmpeg が無ければピーク -10 dBFS のまま）。
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SR = 44100;
const HERE = dirname(fileURLToPath(import.meta.url));
const SFX = join(HERE, "..", "..", "overlay", "sfx");

function makeRnd(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0xffffffff * 2 - 1; }; }

/** 帯域通過ノイズ（状態変数フィルタ）を out に足す。fc(t) は中心周波数、env(t) は包絡（秒基準） */
function wind(out, rnd, t0, t1, fc, env, q = 0.35, gain = 1) {
  let low = 0, band = 0;
  for (let i = Math.floor(t0 * SR); i < Math.min(out.length, Math.floor(t1 * SR)); i++) {
    const t = i / SR - t0;
    const f = 2 * Math.sin(Math.PI * Math.min(9000, fc(t)) / SR);
    const x = rnd();
    low += f * band;
    const high = x - low - q * band;
    band += f * high;
    out[i] += band * env(t) * gain;
  }
}
/** 周波数が下がる正弦の打音（減衰は指数） */
function thud(out, t0, f0, f1, decay, gain, dur) {
  let phase = 0;
  for (let i = Math.floor(t0 * SR); i < Math.min(out.length, Math.floor((t0 + dur) * SR)); i++) {
    const t = i / SR - t0;
    phase += 2 * Math.PI * (f1 + (f0 - f1) * Math.exp(-t * 14)) / SR;
    out[i] += Math.sin(phase) * Math.min(1, t / 0.005) * Math.exp(-t * decay) * gain;
  }
}
/** 一定周波数の正弦（金属の余韻・短い音） */
function tone(out, t0, f, decay, gain, dur) {
  for (let i = Math.floor(t0 * SR); i < Math.min(out.length, Math.floor((t0 + dur) * SR)); i++) {
    const t = i / SR - t0;
    out[i] += Math.sin(2 * Math.PI * f * t) * Math.min(1, t / 0.003) * Math.exp(-t * decay) * gain;
  }
}
const smooth = (x) => x * x * (3 - 2 * x);

function replayIn() {
  const N = Math.round(SR * 1.2), out = new Float64Array(N), rnd = makeRnd(0x51a7c3);
  // 巻き戻しの3連: 下がる短い音
  for (const [i, t0] of [0.04, 0.12, 0.20].entries()) {
    for (let k = Math.floor(t0 * SR); k < Math.floor((t0 + 0.055) * SR); k++) {
      const t = k / SR - t0, f = 2300 - 900 * (t / 0.055) - i * 160;
      out[k] += Math.sin(2 * Math.PI * f * t) * Math.sin(Math.PI * (t / 0.055)) * 0.22;
    }
  }
  // 上へ掃引する風切り（覆いが閉じる 0.30 秒に向かって強くなる）
  wind(out, rnd, 0, 0.42, (t) => 350 + 4650 * smooth(t / 0.4), (t) => Math.min(1, (t / 0.34) ** 1.5) * (t > 0.34 ? Math.max(0, 1 - (t - 0.34) / 0.08) : 1), 0.33, 0.62);
  // 覆いが閉じる瞬間: 低い打音＋金属の余韻（鳴りの頭 0.30 秒）
  thud(out, 0.30, 92, 40, 5.5, 1.0, 0.75);
  tone(out, 0.30, 880, 4.2, 0.17, 0.7); tone(out, 0.30, 1320, 5.0, 0.10, 0.6); tone(out, 0.30, 1763, 6.5, 0.06, 0.5);
  wind(out, rnd, 0.30, 0.36, () => 2600, (t) => Math.exp(-t * 50), 0.5, 0.5); // 頭の短い打撃のざらつき
  // 抜ける風切り（下へ掃引。覆いが開く 0.86 秒に向かって消える）
  wind(out, rnd, 0.62, 1.15, (t) => 3800 - 3200 * smooth(t / 0.53), (t) => Math.sin(Math.PI * Math.min(1, t / 0.53)) ** 1.4, 0.4, 0.42);
  return out;
}
function replayOut() {
  const N = Math.round(SR * 1.0), out = new Float64Array(N), rnd = makeRnd(0x7be2d1);
  wind(out, rnd, 0, 0.32, (t) => 3600 - 2800 * smooth(t / 0.3), (t) => Math.sin(Math.PI * Math.min(1, t / 0.32)) ** 1.2, 0.38, 0.5);
  thud(out, 0.26, 70, 46, 9, 0.5, 0.4);
  tone(out, 0.26, 1175, 7, 0.14, 0.45); tone(out, 0.34, 1568, 8, 0.12, 0.4); // 「ピン・ポン」ではなく、短い2つの明るい点
  wind(out, rnd, 0.52, 0.95, (t) => 3200 - 2600 * smooth(t / 0.43), (t) => Math.sin(Math.PI * Math.min(1, t / 0.43)) ** 1.4, 0.4, 0.3);
  return out;
}

function toWav(out, peakDb, gainDb = 0) {
  const N = out.length;
  for (let i = N - Math.round(SR * 0.05); i < N; i++) out[i] *= Math.max(0, (N - i) / (SR * 0.05)); // 末尾を絞ってクリックを防ぐ
  let peak = 0; for (const v of out) peak = Math.max(peak, Math.abs(v));
  const gain = 10 ** ((peakDb + gainDb) / 20) / peak;
  const pcm = Buffer.alloc(44 + N * 2);
  pcm.write("RIFF", 0); pcm.writeUInt32LE(36 + N * 2, 4); pcm.write("WAVE", 8); pcm.write("fmt ", 12);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(SR, 24); pcm.writeUInt32LE(SR * 2, 28);
  pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write("data", 36); pcm.writeUInt32LE(N * 2, 40);
  for (let i = 0; i < N; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(out[i] * gain * 32767))), 44 + i * 2);
  return pcm;
}

/** ffmpeg ebur128 の統合ラウドネス（LUFS）。測れなければ null */
function lufs(file) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"], { encoding: "utf8", windowsHide: true });
  return parseLufs(r.stderr);
}
function parseLufs(text) { const m = [...String(text).matchAll(/I:\s+(-?[\d.]+) LUFS/g)]; return m.length ? Number(m[m.length - 1][1]) : null; }

mkdirSync(SFX, { recursive: true });
const ref = lufs(join(SFX, "stinger.wav"));
console.log("stinger.wav", ref == null ? "(ラウドネス測定なし)" : `${ref} LUFS`);
for (const [name, make] of [["replay-in.wav", replayIn], ["replay-out.wav", replayOut]]) {
  const file = join(SFX, name);
  let wav = toWav(make(), -10);
  writeFileSync(file, wav);
  const first = ref == null ? null : lufs(file);
  if (ref != null && first != null) {
    // 入りは stinger と同じ、戻りは「軽い」ので 1.5 LU 小さく（±2 LU の範囲内）
    const target = ref - (name === "replay-out.wav" ? 1.5 : 0);
    wav = toWav(make(), -10, target - first);
    writeFileSync(file, wav);
  }
  const after = ref == null ? null : lufs(file);
  console.log("wrote", file, `${(readFileSync(file).length - 44) / 2 / SR}s`, after == null ? "" : `${after} LUFS (stinger 比 ${(after - ref).toFixed(2)} LU)`);
}
