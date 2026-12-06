// LoL を開いただけで中継を自動でオンにし、閉じて一定時間たったらオフに戻す見張り役。
// 状態機械（LolWatchMachine）は時計も入出力も持たない純粋な部品。ポーラー（LolWatch）が2秒ごとに「LoL が開いているか」を確かめて機械へ渡し、
// 返った行動（on / off）を main.ts の setBroadcast へ渡す。音声経路（castroute）の再確認などの安全の門番は setBroadcast の中にあり、ここでは弱めない。
//
// 「LoL が開いている」= LCU の lockfile が存在して読める（lcu.ts の lockfileCandidates / parseLockfile）、または League of Legends.exe が動いている。
// 規則:
//  - 閉→開: 中継をオンにする。ただし今回のセッション中に本人が画面でオフにしていたら、LoL を閉じて開き直すまでオフのまま。
//  - 開→閉が autoOffSec 秒続いたらオフにする。ゲームのプロセスが動いている間は「開いている」ので、絶対にオフにしない。
//  - 開→閉を一度も見ていない（本人が手動でオンにした・LoL が一度も開いていない）中継は、自動ではオフにしない。
//  - 本人が「自動オンを止める」（hold）にしている間は、LoL を開いても自動でオンにしない。hold はファイルに残り、番組サーバーの再起動・LoL の開き直しをまたぐ（11/25 本人「obsでのlol配信はいったん止めて」）。
//    自動オフ（LoL を閉じた後）は hold 中も動く。本人の手動のオンは hold 中でもできる。
// LCU のパスワードは扱わない（lockfile を読んで形が正しいかを見るだけで、ログ・状態には出さない）。
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createConnection } from "node:net";
import { lockfileCandidates, parseLockfile } from "./lcu.js";

export interface LolWatchInput { lockfile: boolean; game: boolean }
export type LolWatchAct = "on" | "off" | null;
export interface LolWatchStatus { enabled: boolean; lolOpen: boolean; suppressedByUser: boolean; offInSec: number | null; held: boolean }

export class LolWatchMachine {
  /** 初期状態は「閉じている」。最初の確認で開いていれば、閉→開として中継をオンにする */
  private open = false;
  private suppressed = false;
  /** 開→閉を見た時刻（猶予の起点）。null なら猶予は動いていない */
  private closedSince: number | null = null;
  /** 本人が自動オンを止めている（ファイルに残る。LolWatch が読み書きする） */
  held = false;
  constructor(private autoOffMs: number) {}

  get lolOpen() { return this.open; }
  get suppressedByUser() { return this.suppressed; }
  /** 自動オフまでの残り秒（猶予が動いていないときは null） */
  offInSec(now: number): number | null {
    return this.closedSince == null ? null : Math.max(0, Math.ceil((this.autoOffMs - (now - this.closedSince)) / 1000));
  }

  /** 1回の確認。broadcastOn は今の中継の状態。返り値が on / off なら、呼び出し側がその操作をする */
  step(now: number, input: LolWatchInput, broadcastOn: boolean): LolWatchAct {
    const open = input.lockfile || input.game; // ゲームのプロセスが動いている間は、必ず「開いている」
    const was = this.open;
    this.open = open;
    if (open) {
      this.closedSince = null;
      if (!was) { // 閉→開
        this.suppressed = false;
        return broadcastOn || this.held ? null : "on";
      }
      return null;
    }
    // 閉じている
    this.suppressed = false; // 閉じたので、手動オフの抑止はここで終わり
    if (was) this.closedSince = now; // 開→閉
    if (this.closedSince != null && broadcastOn && now - this.closedSince >= this.autoOffMs) { this.closedSince = null; return "off"; }
    if (!broadcastOn) this.closedSince = null; // すでにオフ。猶予は要らない
    return null;
  }

  /** 本人が操作画面でオフにした。LoL が開いている間だけ、閉じて開き直すまで自動のオンを抑える */
  noteUserOff() { if (this.open) this.suppressed = true; }
  /** 本人が操作画面でオンにした。抑止を解き、動いていた自動オフの猶予も止める（本人の意思を自動で潰さない） */
  noteUserOn() { this.suppressed = false; this.closedSince = null; }
}

/** 自動オンの停止（hold）をファイルに残す。読めない・壊れているときは「止めている」とみなす（本人の停止を勝手に解かない） */
export interface HoldStore { load(): boolean; save(held: boolean): void }
export function fileHoldStore(path: string): HoldStore {
  return {
    load() {
      if (!existsSync(path)) return false;
      try { return JSON.parse(readFileSync(path, "utf8"))?.held !== false; } catch { return true; }
    },
    save(held) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ held, at: new Date().toISOString() }) + "\n", "utf8");
    },
  };
}

export function lolWatchEnabledByEnv(env: NodeJS.ProcessEnv = process.env) { return env.LOLB_AUTO_ON_LOL !== "0"; }
export function autoOffSecFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const n = Number(env.LOLB_AUTO_OFF_SEC);
  return Number.isFinite(n) && n > 0 ? n : 90;
}

/** lockfile が存在して読め、形が正しく、そのポートで LCU が実際に待ち受けている（中身は返さない）。
 *  LoL が落ちると古い lockfile が残ることがあるので、ファイルだけでは「開いている」と数えない（11/24） */
export async function lockfileOpen(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  for (const f of lockfileCandidates(env)) {
    let creds = null;
    try { creds = existsSync(f) ? parseLockfile(readFileSync(f, "utf8")) : null; } catch { /* 読めなければ次へ */ }
    if (creds && await portListening(creds.port)) return true;
  }
  return false;
}

function portListening(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((res) => {
    const s = createConnection({ host: "127.0.0.1", port });
    const done = (ok: boolean) => { s.destroy(); res(ok); };
    s.setTimeout(timeoutMs);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

/** ゲームのプロセスが動いているか。確かめられなかったときは null（呼び出し側は直前の値を保つ） */
export function gameProcessRunning(env: NodeJS.ProcessEnv = process.env): Promise<boolean | null> {
  if (process.platform !== "win32") return Promise.resolve(false);
  const name = env.LOLB_LOL_GAME_PROCESS ?? "League of Legends.exe";
  return new Promise((res) => {
    execFile("tasklist", ["/FI", `IMAGENAME eq ${name}`, "/NH"], { timeout: 6000, windowsHide: true },
      (err, out) => res(err ? null : String(out).toLowerCase().includes(name.toLowerCase())));
  });
}

export interface LolWatchDeps {
  now: () => number;
  autoOffSec: number;
  isBroadcastOn: () => boolean;
  setBroadcast: (on: boolean) => void;
  lockfileOpen?: () => boolean | Promise<boolean>;
  gameRunning?: () => Promise<boolean | null>;
  log?: (msg: string) => void;
  pollMs?: number;
  hold?: HoldStore;
}

export class LolWatch {
  readonly machine: LolWatchMachine;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastGame = false;
  constructor(private d: LolWatchDeps) {
    this.machine = new LolWatchMachine(d.autoOffSec * 1000);
    this.machine.held = d.hold?.load() ?? false;
    if (this.machine.held) d.log?.("[lolwatch] 自動オンは止めてあります（操作画面で再開できます）");
  }
  /** 本人が操作画面で自動オンを止める・再開する。書き込みに失敗したら投げる（呼び出し側が本人に伝える） */
  setHold(held: boolean) { this.d.hold?.save(held); this.machine.held = held; }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.d.pollMs ?? 2000);
    this.timer.unref?.();
    void this.tick();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** 1回の確認（テストからも呼べる）。前の確認が終わっていなければ重ねない */
  async tick(): Promise<LolWatchAct> {
    if (this.busy) return null;
    this.busy = true;
    try {
      const lockfile = await (this.d.lockfileOpen ?? (() => lockfileOpen()))();
      if (!lockfile) { // lockfile が開いていれば、プロセスは見なくても「開いている」
        const g = await (this.d.gameRunning ?? (() => gameProcessRunning()))();
        if (g !== null) this.lastGame = g; // 確かめられなかったら直前の値（ゲーム中なら、ゲーム中のまま）
      }
      const act = this.machine.step(this.d.now(), { lockfile, game: lockfile ? false : this.lastGame }, this.d.isBroadcastOn());
      if (act) {
        this.d.log?.(act === "on" ? "[lolwatch] LoL を検出: 中継をオンにします" : `[lolwatch] LoL の終了から ${this.d.autoOffSec} 秒: 中継をオフにします`);
        this.d.setBroadcast(act === "on");
      }
      return act;
    } catch (e: any) {
      this.d.log?.(`[lolwatch] 確認に失敗: ${String(e?.message ?? e).slice(0, 80)}`);
      return null;
    } finally { this.busy = false; }
  }

  noteUserToggle(on: boolean) { if (on) this.machine.noteUserOn(); else this.machine.noteUserOff(); }
  status(): LolWatchStatus {
    return { enabled: true, lolOpen: this.machine.lolOpen, suppressedByUser: this.machine.suppressedByUser, offInSec: this.machine.offInSec(this.d.now()), held: this.machine.held };
  }
}
