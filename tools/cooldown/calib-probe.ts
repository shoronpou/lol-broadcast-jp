// 実機の素の画像の一行・一列の明るさ（と RGB）を出す。枠の位置を測るための道具。
// 使い方: npx tsx tools/cooldown/calib-probe.ts <live のファイル名> row <y> <x0> <x1> | col <x> <y0> <y1>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeShot } from "../../src/server/cooldown-image.js";
import { COOLDOWN_DIR } from "./lib.js";
const [file, mode, a, b, c] = process.argv.slice(2);
const img = decodeShot(readFileSync(join(COOLDOWN_DIR, "live", file)).toString("base64"));
const at = (x: number, y: number) => { const i = (y * img.width + x) * 4; return [img.data[i], img.data[i + 1], img.data[i + 2]]; };
if (mode === "row") for (let x = +b; x <= +c; x++) console.log(`x=${x} y=${a}`, at(x, +a).join(","));
else for (let y = +b; y <= +c; y++) console.log(`y=${y} x=${a}`, at(+a, y).join(","));
