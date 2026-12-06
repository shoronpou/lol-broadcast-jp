// OBS の PNG（1920x1080）の復号と readCooldowns を、番組サーバーの 100ms の tick を止めないよう別スレッドで行う。
// 1920x1080 の復号は主スレッドで約80ms（tools/cooldown/bench.ts の実測）かかり、tick を詰まらせるため。
import { parentPort } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { decodeShot } from "./cooldown-image.js";
import { readCooldowns } from "./cooldown.js";

export interface CdWorkerReq { id: number; b64: string }
export interface CdWorkerRes {
  id: number;
  ok: boolean;
  error?: string;
  width?: number; height?: number;
  slots?: Record<string, { state: string; remaining: number | null; why: string }>;
  decodeMs?: number; readMs?: number;
}

parentPort?.on("message", (m: CdWorkerReq) => {
  try {
    const t0 = performance.now();
    const png = decodeShot(m.b64); // BMP（既定）でも PNG でも、中身の先頭で見分ける
    const t1 = performance.now();
    const r = readCooldowns({ width: png.width, height: png.height, data: png.data });
    const t2 = performance.now();
    parentPort!.postMessage({ id: m.id, ok: true, width: png.width, height: png.height, slots: r.slots, decodeMs: t1 - t0, readMs: t2 - t1 } satisfies CdWorkerRes);
  } catch (e: any) {
    parentPort!.postMessage({ id: m.id, ok: false, error: String(e?.message ?? e).slice(0, 120) } satisfies CdWorkerRes);
  }
});
