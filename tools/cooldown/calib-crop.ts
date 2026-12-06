// 実機の素の画像（evidence/cooldown/live/）から、帯を切って整数倍に拡大した PNG を calib/ へ書く（目視用）。
// 使い方: npx tsx tools/cooldown/calib-crop.ts <live のファイル名> <x> <y> <w> <h> <倍率> <出力名> [--grid]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { decodeShot } from "../../src/server/cooldown-image.js";
import { COOLDOWN_DIR } from "./lib.js";

const [file, xs, ys, ws, hs, ks, out] = process.argv.slice(2);
const grid = process.argv.includes("--grid");
const buf = readFileSync(join(COOLDOWN_DIR, "live", file));
const img = decodeShot(buf.toString("base64"));
const x0 = +xs, y0 = +ys, w = +ws, h = +hs, k = +ks;
const png = new PNG({ width: w * k, height: h * k });
for (let y = 0; y < h * k; y++) for (let x = 0; x < w * k; x++) {
  const sx = x0 + Math.floor(x / k), sy = y0 + Math.floor(y / k);
  const si = (sy * img.width + sx) * 4, di = (y * w * k + x) * 4;
  let r = img.data[si], g = img.data[si + 1], b = img.data[si + 2];
  if (grid && (x % (k * 10) === 0 || y % (k * 10) === 0)) { r = 255; g = 0; b = 255; }
  png.data[di] = r; png.data[di + 1] = g; png.data[di + 2] = b; png.data[di + 3] = 255;
}
writeFileSync(join(COOLDOWN_DIR, "calib", out), PNG.sync.write(png));
console.log(`${img.width}x${img.height} -> ${out} ${png.width}x${png.height}`);
