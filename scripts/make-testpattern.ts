// 受信検証用の 1920x1080 60fps テストパターンを作る。
// 各フレームに番号を 16bit の白黒セル（y=480..540）とその反転（y=540..600）で焼き込む。
// 受信側は2段が補数になっているフレームだけを数える（圧縮で崩れたものは数えない）。
// 使い方: npm run testpattern -- [--sec=200]
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/server/paths.js";

import { PATTERN } from "./make-testpattern-const.js";
export { PATTERN };

const sec = Number(process.argv.find((a) => a.startsWith("--sec="))?.split("=")[1] ?? 200);
const outDir = join(ROOT, "cache", "testpattern");
mkdirSync(outDir, { recursive: true });
const out = join(outDir, `numbered_1080p60_${sec}s.mp4`);
const bit = (inv: boolean) => `lum='255*${inv ? "(1-" : "("}mod(floor(N/pow(2,15-X)),2))':cb=128:cr=128`;
const font = "C\\:/Windows/Fonts/consola.ttf";
const fc = [
  `testsrc2=s=1920x1080:r=60:d=${sec},format=yuv420p[bg]`,
  `nullsrc=s=16x1:r=60:d=${sec},geq=${bit(false)},scale=1920:60:flags=neighbor,format=yuv420p[b0]`,
  `nullsrc=s=16x1:r=60:d=${sec},geq=${bit(true)},scale=1920:60:flags=neighbor,format=yuv420p[b1]`,
  `[bg][b0]overlay=0:${PATTERN.y0}[v1]`,
  `[v1][b1]overlay=0:${PATTERN.y0 + PATTERN.rowH}[v2]`,
  `[v2]drawtext=fontfile='${font}':text='FRAME %{n}':x=60:y=620:fontsize=72:fontcolor=white:box=1:boxcolor=black@0.7[v]`,
].join(";");
execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-filter_complex", fc,
  "-f", "lavfi", "-i", `sine=f=1000:b=4:d=${sec}`,
  "-map", "[v]", "-map", "0:a", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-g", "60", "-pix_fmt", "yuv420p", "-r", "60",
  "-c:a", "aac", "-b:a", "160k", "-shortest", out], { stdio: "inherit" });
console.log(out);
