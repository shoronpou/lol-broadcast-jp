// 切り替え（スティンガー）の効果音を独自に合成する。公式の音は使わない・聞き写さない。
// 構成: 頭の風切り（帯域をなぞるノイズ。0〜0.50秒）＋低い打音（60→36 Hz の正弦。0.14秒に頭、0.55秒で減衰）。ピーク -10 dBFS 前後（小〜中）。
// 使い方: node tools/sfx/make-stinger.mjs   → overlay/sfx/stinger.wav（44.1 kHz・モノ・16bit・0.90秒）
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SR = 44100;
const DUR = 0.9;
const N = Math.round(SR * DUR);
const out = new Float64Array(N);

// 決まった乱数（毎回同じ音にする）
let seed = 0x2f6e2b1;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff * 2 - 1; };

// 風切り: 2次の帯域通過（状態変数フィルタ）。中心周波数を 700→3600 Hz へ掃引し、包絡は 0.18 秒で立ち上がり、0.5 秒までに消える
let low = 0, band = 0;
for (let i = 0; i < N; i++) {
  const t = i / SR;
  if (t > 0.55) break;
  const fc = 700 + (3600 - 700) * Math.min(1, t / 0.5);
  const f = 2 * Math.sin(Math.PI * fc / SR);
  const q = 0.35;
  const x = rnd();
  low += f * band;
  const high = x - low - q * band;
  band += f * high;
  const env = t < 0.18 ? (t / 0.18) ** 1.6 : Math.max(0, 1 - (t - 0.18) / 0.34) ** 1.4;
  out[i] += band * env * 0.55;
}

// 低い打音: 60→36 Hz の正弦。0.14 秒から。立ち上がり 6 ms、減衰は指数
{
  const t0 = 0.14;
  let phase = 0;
  for (let i = Math.floor(t0 * SR); i < N; i++) {
    const t = i / SR - t0;
    const f = 36 + 24 * Math.exp(-t * 9);
    phase += 2 * Math.PI * f / SR;
    const att = Math.min(1, t / 0.006);
    out[i] += Math.sin(phase) * att * Math.exp(-t * 6.2) * 0.95;
  }
}

// 末尾 40 ms を絞ってクリックを防ぎ、ピークを -10 dBFS に合わせる
for (let i = N - Math.round(SR * 0.04); i < N; i++) out[i] *= (N - i) / (SR * 0.04);
let peak = 0; for (const v of out) peak = Math.max(peak, Math.abs(v));
const gain = 10 ** (-10 / 20) / peak;

const pcm = Buffer.alloc(44 + N * 2);
pcm.write("RIFF", 0); pcm.writeUInt32LE(36 + N * 2, 4); pcm.write("WAVE", 8); pcm.write("fmt ", 12);
pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(SR, 24); pcm.writeUInt32LE(SR * 2, 28);
pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write("data", 36); pcm.writeUInt32LE(N * 2, 40);
for (let i = 0; i < N; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(out[i] * gain * 32767))), 44 + i * 2);

const dest = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "overlay", "sfx", "stinger.wav");
mkdirSync(dirname(dest), { recursive: true });
writeFileSync(dest, pcm);
console.log("wrote", dest, `${DUR}s peak=-10dBFS`);
