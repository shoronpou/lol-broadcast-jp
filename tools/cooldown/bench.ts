// 取得した PNG（OBS の GetSourceScreenshot 相当）の復号と readCooldowns の時間を測る。1920x1080 に見本の帯を貼り、帯の外はゲーム画面らしい乱れ（圧縮しにくい）で埋める。
// 実行: npx tsx tools/cooldown/bench.ts [反復回数]
import { PNG } from "pngjs";
import { performance } from "node:perf_hooks";
import { bandToPixels, sampleFiles } from "./lib.js";
import { readCooldowns } from "../../src/server/cooldown.js";

const N = Number(process.argv[2] ?? 30);
const f = sampleFiles()[40];
const px = bandToPixels(f);
let s = 12345; const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const d = px.data as Uint8Array;
for (let y = 0; y < 1080; y++) for (let x = 0; x < 1920; x++) {
  if (x >= 790 && x < 990 && y >= 980 && y < 1040) continue;
  const i = (y * 1920 + x) * 4, n = Math.floor(rnd() * 24);
  d[i] = 30 + ((x >> 2) % 90) + n; d[i + 1] = 40 + ((y >> 2) % 80) + n; d[i + 2] = 60 + ((x + y) % 50) + n; d[i + 3] = 255;
}
const png = new PNG({ width: 1920, height: 1080 }); Buffer.from(d.buffer).copy(png.data);
const buf = PNG.sync.write(png, { colorType: 6, deflateLevel: 1 });
const b64 = `data:image/png;base64,${buf.toString("base64")}`;
console.log(`png ${(buf.length / 1e6).toFixed(2)} MB（base64 ${(b64.length / 1e6).toFixed(2)} MB）`);
const dec: number[] = [], rd: number[] = [];
for (let k = 0; k < N; k++) {
  const t0 = performance.now();
  const img = PNG.sync.read(Buffer.from(b64.replace(/^data:image\/png;base64,/, ""), "base64"));
  const t1 = performance.now();
  const r = readCooldowns({ width: img.width, height: img.height, data: img.data });
  const t2 = performance.now();
  dec.push(t1 - t0); rd.push(t2 - t1);
  if (k === 0) console.log("W", r.slots.W.state, r.slots.W.remaining, "R", r.slots.R.state);
}
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(1);
console.log(`復号 中央値 ${q(dec, 0.5)}ms・p95 ${q(dec, 0.95)}ms／読み取り 中央値 ${q(rd, 0.5)}ms・p95 ${q(rd, 0.95)}ms（n=${N}）`);
