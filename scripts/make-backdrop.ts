// 描画の背景に敷く、無地に近い合成画像（1920x1080）を作る。ゲーム映像の代わり。実ゲームの画像は使わない。
// 使い方: npm run backdrop   → cache/backdrop.png（render-scenes.ts が既定で読む）
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PNG } from "pngjs";
import { ROOT } from "../src/server/paths.js";

const W = 1920, H = 1080;
const png = new PNG({ width: W, height: H });
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    // 左上から右下へ、暗い緑がかった灰色のなだらかなグラデーション。64px ごとに薄い格子線を入れて、模擬の背景だと分かるようにする
    const t = (x / W + y / H) / 2;
    const grid = x % 64 === 0 || y % 64 === 0 ? 8 : 0;
    png.data[i] = Math.round(26 + 22 * t) + grid;
    png.data[i + 1] = Math.round(38 + 26 * t) + grid;
    png.data[i + 2] = Math.round(40 + 22 * t) + grid;
    png.data[i + 3] = 255;
  }
}
const dir = join(ROOT, "cache");
await mkdir(dir, { recursive: true });
await writeFile(join(dir, "backdrop.png"), PNG.sync.write(png));
console.log("cache/backdrop.png を作った");
