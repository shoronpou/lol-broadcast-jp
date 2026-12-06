// 録画（番組の合成後）から、スキル欄 Q〜R の帯（x790〜990・y980〜1040）を切り出して evidence/cooldown/samples に置く。
// 使い方: node tools/cooldown/cut-samples.mjs <動画> <タグ> <開始秒> <長さ秒> [fps=2]
// ゲームの HUD が番組の表に隠れていない区間（stripが出ている区間）だけを渡す。LoL・OBS・本番サーバーには触れない（ffmpeg が録画ファイルを読むだけ）。
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const BAND = { x: 790, y: 980, w: 200, h: 60 };
const [video, tag, ss, dur, fps = "2"] = process.argv.slice(2);
if (!video || !tag || ss == null || dur == null) { console.error("usage: cut-samples.mjs <video> <tag> <ss> <dur> [fps]"); process.exit(2); }
const out = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "evidence", "cooldown", "samples");
mkdirSync(out, { recursive: true });
const ff = process.env.FFMPEG ?? "ffmpeg";
execFileSync(ff, ["-v", "error", "-y", "-ss", String(ss), "-t", String(dur), "-i", video,
  "-vf", `fps=${fps},crop=${BAND.w}:${BAND.h}:${BAND.x}:${BAND.y}`, join(out, `${tag}_s${ss}_%03d.png`)], { windowsHide: true, stdio: "inherit" });
console.log("done", tag, ss, dur, fps);
