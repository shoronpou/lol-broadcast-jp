// 1920x1080 の PNG（OBS の GetSourceScreenshot で撮った GAME_LIVE など）に、読み取りの欄を重ねて確かめる道具。
// 使い方: npx tsx tools/cooldown/probe.ts <入力.png> <出力.png>
// 標準出力に 6 欄の読み取りを出し、出力 PNG には欄の枠（Q W E R ＝緑、D F が layout に入っていれば＝水色）を描く。
// D・F の位置と大きさ（CD_LAYOUT_1920.slots.D/F）は 2026-11-25 に実機の画像で測った（evidence/cooldown/calib/）。
// LoL・OBS には触れない。入力はファイルだけ。
import { readFileSync, writeFileSync } from "node:fs";
import { PNG } from "pngjs";
import { CD_LAYOUT_1920, CD_SLOTS, readCooldowns } from "../../src/server/cooldown.js";

const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) { console.error("usage: probe.ts <in.png> <out.png>"); process.exit(2); }
const png = PNG.sync.read(readFileSync(inp));
const r = readCooldowns({ width: png.width, height: png.height, data: png.data });
for (const s of CD_SLOTS) console.log(s, r.slots[s].state, r.slots[s].remaining, r.slots[s].why);
const box = (x: number, y: number, w: number, h: number, c: [number, number, number]) => {
  for (let i = 0; i < w; i++) for (const yy of [y, y + h - 1]) { const o = (yy * png.width + x + i) * 4; png.data[o] = c[0]; png.data[o + 1] = c[1]; png.data[o + 2] = c[2]; }
  for (let j = 0; j < h; j++) for (const xx of [x, x + w - 1]) { const o = ((y + j) * png.width + xx) * 4; png.data[o] = c[0]; png.data[o + 1] = c[1]; png.data[o + 2] = c[2]; }
};
for (const s of CD_SLOTS) { const q = CD_LAYOUT_1920.slots[s]; if (q) box(q.x - 1, q.y - 1, (q.size ?? CD_LAYOUT_1920.size) + 2, (q.size ?? CD_LAYOUT_1920.size) + 2, s === "D" || s === "F" ? [0, 220, 255] : [0, 255, 0]); }
writeFileSync(outp, PNG.sync.write(png));
console.log("wrote", outp);
