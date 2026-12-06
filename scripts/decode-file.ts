// 録画・受信映像のテスト番号を読み、60秒窓ごとの固有フレーム数を出す。 npx tsx scripts/decode-file.ts <file> [--max=180] [--start=0]
import { decode } from "./framecode.js";
const file = process.argv[2];
const num = (k: string) => { const v = process.argv.find((a) => a.startsWith(`--${k}=`)); return v ? Number(v.split("=")[1]) : undefined; };
const r = await decode(file, { maxSec: num("max"), startSec: num("start") });
console.log(JSON.stringify({ width: r.width, height: r.height, fps: r.fps, durationSec: r.durationSec, windows: r.windows }, null, 1));
