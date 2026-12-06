// 本人視点の自分のスキル欄のクールダウンを、OBS の GAME_LIVE の画面から定期的に読んで model へ渡す（番組サーバーの結び）。
// 入口の条件は cooldown-gate.ts（読む側・使う側が同じ関数）。条件を満たさない間は OBS へ要求も出さない。
// 重さ: 取得（OBS の GetSourceScreenshot。1920x1080 の BMP。PNG は OBS 側の圧縮が重い）→ 別スレッドで復号＋読み取り。同時に1回だけ。1回の合計が長いほど次までの間隔を延ばす。
import { Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { shotToBuffer, sniffFormat } from "./cooldown-image.js";
import { join } from "node:path";
import type { RawFrame } from "./model.js";
import type { CdWorkerRes } from "./cooldown-worker.js";

export interface CdDecoded { slots: Record<string, { state: string; remaining: number | null; why: string }>; width: number; height: number; decodeMs: number; readMs: number }
export type CdDecode = (b64: string) => Promise<CdDecoded>;

/** 別スレッドの復号。落ちたら次の呼び出しで作り直す。tsx（.ts）でも dist（.js）でも同じ並びのファイルを開く */
export class WorkerDecoder {
  private w: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, { res: (d: CdDecoded) => void; rej: (e: Error) => void }>();
  private spawn(): Worker {
    const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
    const w = new Worker(fileURLToPath(new URL(`./cooldown-worker.${ext}`, import.meta.url)));
    w.on("message", (m: CdWorkerRes) => {
      const p = this.pending.get(m.id); if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.res({ slots: m.slots!, width: m.width!, height: m.height!, decodeMs: m.decodeMs!, readMs: m.readMs! });
      else p.rej(new Error(m.error ?? "worker error"));
    });
    const fail = (e: Error) => { for (const p of this.pending.values()) p.rej(e); this.pending.clear(); if (this.w === w) this.w = null; };
    w.on("error", (e) => fail(e as Error));
    w.on("exit", () => fail(new Error("worker exited")));
    w.unref(); // 番組サーバーの終了を止めない
    return w;
  }
  decode: CdDecode = (b64) => new Promise((res, rej) => {
    const w = (this.w ??= this.spawn());
    const id = ++this.seq;
    this.pending.set(id, { res, rej });
    w.postMessage({ id, b64 });
  });
  async close() { const w = this.w; this.w = null; if (w) await w.terminate(); }
}

export interface CdFrameSlots { Q: CdSlotRead; W: CdSlotRead; E: CdSlotRead; R: CdSlotRead; D: CdSlotRead; F: CdSlotRead }
export interface CdSlotRead { state: "ready" | "cooldown" | "unknown"; remaining: number | null; why: string }

export interface CooldownReaderDeps {
  /** 入口の条件（cooldown-gate.ts の cooldownCaptureAllowed を main.ts が束ねたもの）。偽なら OBS へ要求を出さない */
  allowed: () => boolean;
  /** OBS の GAME_LIVE を 1920x1080 で取る（base64。BMP でも PNG でもよい。data: 接頭辞つきでもよい） */
  shoot: () => Promise<string>;
  /** 応答が返った時点のゲーム時刻の推定（秒）。時計が無ければ null（その回は捨てる）。映像より先の時刻にしない */
  gameTime: () => number | null;
  decode: CdDecode;
  onFrame: (f: RawFrame) => void;
  generation: () => number;
  /** 保存先。null なら保存しない（LOLB_COOLDOWN_CAPTURE=0） */
  captureDir: string | null;
  baseMs?: number;
  maxMs?: number;
  now?: () => number;
  log?: (s: string) => void;
}

const pct = (a: number[], p: number) => a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : null;
const r1 = (x: number | null) => x == null ? null : Math.round(x * 10) / 10;
const stamp = (d = new Date()) => { const p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

export class CooldownReader {
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private busy = false;
  private intervalMs: number;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private fails = 0;
  private lastLogAt = 0;
  private readonly ring: { shoot: number; decode: number; read: number; total: number }[] = [];
  private lastErr: string | null = null;
  private lastResult: { at: number; slots: Record<string, string> } | null = null;
  private capGen = -1;
  private capSaved = { first: false, cooldown: false };
  counts = { attempts: 0, frames: 0, skippedGate: 0, droppedGate: 0, errors: 0, saved: 0 };

  constructor(private d: CooldownReaderDeps) {
    this.baseMs = d.baseMs ?? 500; this.maxMs = d.maxMs ?? 5000; this.intervalMs = this.baseMs;
  }

  start() { if (!this.stopped) return; this.stopped = false; this.schedule(this.baseMs); }
  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = null; }
  private schedule(ms: number) { if (this.stopped) return; this.timer = setTimeout(() => { void this.step(); }, ms); this.timer.unref?.(); }

  /** 1回分（テストから直接呼べる）。条件を満たさない・前の回が終わっていないときは何もしない */
  async step(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    let next = this.intervalMs;
    try {
      if (!this.d.allowed()) { this.counts.skippedGate++; return; }
      this.counts.attempts++;
      const now = this.d.now ?? (() => performance.now());
      const t0 = now();
      const b64 = await this.d.shoot();
      const t1 = now();
      // 取っている間に条件が変わったら（シーンの切替・リプレイ・注目選手の変更）、この画像は使わない・保存しない
      if (!this.d.allowed()) { this.counts.droppedGate++; return; }
      const gt = this.d.gameTime();
      if (gt == null) { this.counts.droppedGate++; return; }
      const dec = await this.d.decode(b64);
      const t2 = now();
      if (!this.d.allowed()) { this.counts.droppedGate++; return; }
      const slots = dec.slots as unknown as CdFrameSlots;
      this.d.onFrame({ sourceId: "obs-game-live", kind: "povCooldowns", payload: { slots }, reqStartMono: t0, reqEndMono: t1, gameTimeHi: gt, provenance: "pov-screen" });
      this.counts.frames++;
      this.lastResult = { at: Date.now(), slots: Object.fromEntries(Object.entries(slots).map(([k, v]) => [k, v.state === "cooldown" ? `cd ${v.remaining}` : v.state])) };
      this.ring.push({ shoot: t1 - t0, decode: dec.decodeMs, read: dec.readMs, total: t2 - t0 });
      if (this.ring.length > 120) this.ring.shift();
      this.fails = 0; this.lastErr = null;
      this.maybeCapture(b64, slots);
      // 重いほど間隔を延ばす（1回の所要の3倍・既定の下限は baseMs・上限は maxMs）。tick（100ms）を詰まらせない・OBS に負担をかけない
      next = Math.min(this.maxMs, Math.max(this.baseMs, (t2 - t0) * 3));
      this.log(t2 - t0);
    } catch (e: any) {
      this.counts.errors++; this.fails++;
      const msg = String(e?.message ?? e).slice(0, 100);
      // 読み取りが黙って死なないよう、エラーの内容が変わったときだけログに出す（worker が起動できない等）
      if (msg !== this.lastErr) this.d.log?.(`[cooldown] 読み取りに失敗: ${msg}（${this.counts.errors} 回目・次は ${Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.fails, 4))}ms 後）`);
      this.lastErr = msg;
      next = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.fails, 4));
    } finally {
      this.intervalMs = next; this.busy = false; this.schedule(next);
    }
  }

  private maybeCapture(b64: string, slots: CdFrameSlots) {
    const dir = this.d.captureDir; if (!dir) return;
    const g = this.d.generation();
    if (g !== this.capGen) { this.capGen = g; this.capSaved = { first: false, cooldown: false }; }
    const hasCd = (["Q", "W", "E", "R"] as const).some((s) => slots[s].state === "cooldown");
    const why = !this.capSaved.first ? "first" : hasCd && !this.capSaved.cooldown ? "cooldown" : null;
    if (!why) return;
    if (why === "first") this.capSaved.first = true;
    if (hasCd) this.capSaved.cooldown = true; // 最初の1枚が cooldown を含むなら、その1枚で両方を兼ねる（1試合2枚まで）
    const buf = shotToBuffer(b64);
    const ext = sniffFormat(buf) === "bmp" ? "bmp" : "png"; // OBS が返した形式のまま保存する（BMP を PNG に作り直すと重い）
    try { mkdirSync(dir, { recursive: true }); } catch { /* 書けなければ下の writeFile で失敗を数える */ }
    const file = join(dir, `${stamp()}_g${g}_${why}.${ext}`);
    void writeFile(file, buf, { flag: "wx" }).then(() => { this.counts.saved++; this.d.log?.(`[cooldown] 較正用に GAME_LIVE の画像（${ext}）を保存 ${file}（${buf.length} バイト）`); }).catch(() => { this.counts.errors++; });
  }

  private log(totalMs: number) {
    const t = performance.now();
    if (this.counts.frames === 1 || t - this.lastLogAt > 60_000) {
      this.lastLogAt = t;
      const s = this.stats();
      this.d.log?.(`[cooldown] 取得+復号 合計 ${r1(totalMs)}ms（直近${s.n}回の中央値 取得 ${s.shootMs.p50}・復号 ${s.decodeMs.p50}・読み取り ${s.readMs.p50}・合計 ${s.totalMs.p50}ms、p95 ${s.totalMs.p95}ms）間隔 ${this.intervalMs}ms`);
    }
  }

  stats() {
    const col = (k: "shoot" | "decode" | "read" | "total") => { const a = this.ring.map((x) => x[k]); return { p50: r1(pct(a, 0.5)), p95: r1(pct(a, 0.95)), max: r1(a.length ? Math.max(...a) : null) }; };
    return { n: this.ring.length, shootMs: col("shoot"), decodeMs: col("decode"), readMs: col("read"), totalMs: col("total") };
  }

  status() {
    return { running: !this.stopped, intervalMs: this.intervalMs, counts: { ...this.counts }, lastError: this.lastErr, last: this.lastResult, timing: this.stats() };
  }
}
