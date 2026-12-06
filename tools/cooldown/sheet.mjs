// 見本の W と R のマスを並べた確認用の画像を作る（目視ラベル用）。番号は左上に3x5のドット文字で焼く。
// 使い方: node tools/cooldown/sheet.mjs <出力png> <開始番号> <件数> [dir=evidence/cooldown/samples] [x...=cells]
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { PNG } = require("pngjs");

const [outPath, startS, countS, dir = "evidence/cooldown/samples"] = process.argv.slice(2);
const files = readdirSync(dir).filter((f) => f.endsWith(".png")).sort();
const start = Number(startS), count = Number(countS);
const CELLS = [{ n: "W", x: 54 }, { n: "R", x: 148 }]; // 帯の中の相対 x（W=844-790, R=938-790）
const S = Number(process.env.SHEET_S ?? 3), CW = 42, CH = 42, CY = 6, COLS = Number(process.env.SHEET_COLS ?? 4), GAP = 4;
const tileW = (CELLS.length * CW + (CELLS.length - 1) * GAP) * S + 8, tileH = CH * S + 12;
const rows = Math.ceil(count / COLS);
const out = new PNG({ width: COLS * tileW, height: rows * tileH });
out.data.fill(30);
for (let i = 3; i < out.data.length; i += 4) out.data[i] = 255;
const FONT = { 0: "111101101101111", 1: "010110010010111", 2: "111001111100111", 3: "111001111001111", 4: "101101111001001", 5: "111100111001111", 6: "111100111101111", 7: "111001001001001", 8: "111101111101111", 9: "111101111001111" };
function stamp(x0, y0, num) { String(num).split("").forEach((ch, k) => { const g = FONT[ch]; for (let r = 0; r < 5; r++) for (let c = 0; c < 3; c++) if (g[r * 3 + c] === "1") for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) { const o = ((y0 + r * 2 + dy) * out.width + x0 + (k * 4 + c) * 2 + dx) * 4; out.data[o] = 255; out.data[o + 1] = 255; out.data[o + 2] = 0; } }); }
for (let k = 0; k < count && start + k < files.length; k++) {
  const p = PNG.sync.read(readFileSync(join(dir, files[start + k])));
  const tx = (k % COLS) * tileW, ty = Math.floor(k / COLS) * tileH;
  CELLS.forEach((c, ci) => {
    for (let y = 0; y < CH * S; y++) for (let x = 0; x < CW * S; x++) {
      const sx = c.x + Math.floor(x / S), sy = CY + Math.floor(y / S);
      const si = (sy * p.width + sx) * 4, di = ((ty + 12 + y) * out.width + tx + 4 + ci * (CW + GAP) * S + x) * 4;
      out.data[di] = p.data[si]; out.data[di + 1] = p.data[si + 1]; out.data[di + 2] = p.data[si + 2]; out.data[di + 3] = 255;
    }
  });
  stamp(tx + 4, ty + 1, start + k);
}
writeFileSync(outPath, PNG.sync.write(out));
console.log("sheet", outPath, "files", files.length, "from", start, "n", count);
