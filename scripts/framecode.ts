// テストパターンの番号セルを読む。録画・受信映像の各フレームから番号を取り出し、60秒窓ごとに固有番号を数える。
import { spawn, execFileSync } from "node:child_process";
import { PATTERN } from "./make-testpattern-const.js";

export interface WindowStat { index: number; startSec: number; frames: number; decoded: number; distinct: number; badComplement: number; minN: number | null; maxN: number | null }
export interface DecodeResult { width: number; height: number; fps: string; durationSec: number; windows: WindowStat[] }

export function probe(file: string): { width: number; height: number; fps: string; durationSec: number } {
  const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,avg_frame_rate:format=duration", "-of", "json", file], { encoding: "utf8" });
  const j = JSON.parse(out);
  return { width: j.streams[0].width, height: j.streams[0].height, fps: j.streams[0].avg_frame_rate, durationSec: Number(j.format.duration) };
}

/** 映像を元の解像度のまま読み、番号セルの2段を判定する（拡大縮小して数を水増ししない）。 */
export async function decode(file: string, opts: { windowSec?: number; startSec?: number; maxSec?: number } = {}): Promise<DecodeResult> {
  const info = probe(file);
  const sx = info.width / PATTERN.width, sy = info.height / PATTERN.height;
  const y0 = Math.round(PATTERN.y0 * sy), h = Math.round(PATTERN.rowH * 2 * sy);
  const W = info.width;
  const args = ["-v", "error"];
  if (opts.startSec) args.push("-ss", String(opts.startSec));
  args.push("-i", file);
  if (opts.maxSec) args.push("-t", String(opts.maxSec));
  // -vsync passthrough: 受信映像の重複フレームもそのまま数える（固有数で判定するため）
  args.push("-vf", `crop=${W}:${h}:0:${y0},format=gray`, "-fps_mode", "passthrough", "-f", "rawvideo", "-");
  const frameBytes = W * h;
  const winSec = opts.windowSec ?? 60;
  const windows: WindowStat[] = [];
  let buf: Buffer = Buffer.alloc(0); let idx = 0;
  const pts: number[] = [];
  // 時刻は各フレームの pts を別に取らず、受信映像の公称 fps ではなく到着順で窓を分ける（idx/60）
  // 窓は記録の公称 fps で区切る（受信録画は 60fps 固定で取る前提。違えば結果に fps を残す）
  const [fn, fd] = info.fps.split("/").map(Number); const nominal = fd ? fn / fd : 60;
  const cur = () => {
    const w = Math.floor(idx / (nominal * winSec));
    while (windows.length <= w) windows.push({ index: windows.length, startSec: (opts.startSec ?? 0) + windows.length * winSec, frames: 0, decoded: 0, distinct: 0, badComplement: 0, minN: null, maxN: null });
    return windows[w];
  };
  const sets: Set<number>[] = [];
  const cellY = [Math.round(PATTERN.rowH * 0.5 * sy), Math.round(PATTERN.rowH * 1.5 * sy)];
  const readFrame = (f: Buffer) => {
    const w = cur(); w.frames++;
    let n = 0, ok = true;
    for (let b = 0; b < PATTERN.bits; b++) {
      const cx = Math.round((b + 0.5) * PATTERN.cellW * sx);
      // セル中央の 9 点平均
      const avg = (yy: number) => { let s = 0; for (let dy = -2; dy <= 2; dy += 2) for (let dx = -6; dx <= 6; dx += 6) s += f[(yy + dy) * W + cx + dx]; return s / 9; };
      const a = avg(cellY[0]), c = avg(cellY[1]);
      const ba = a > 128 ? 1 : 0, bc = c > 128 ? 1 : 0;
      if (ba === bc || Math.abs(a - c) < 60) { ok = false; break; }
      n = n * 2 + ba;
    }
    if (!ok) { w.badComplement++; idx++; return; }
    w.decoded++;
    (sets[w.index] ??= new Set()).add(n);
    w.minN = w.minN == null ? n : Math.min(w.minN, n);
    w.maxN = w.maxN == null ? n : Math.max(w.maxN, n);
    idx++;
  };
  await new Promise<void>((resolve, reject) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "inherit"] });
    p.stdout.on("data", (d: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, d]) : d;
      while (buf.length >= frameBytes) { readFrame(buf.subarray(0, frameBytes)); buf = buf.subarray(frameBytes); }
    });
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`))));
  });
  for (const w of windows) w.distinct = sets[w.index]?.size ?? 0;
  void pts;
  return { ...info, windows };
}
