// 自動ハイライト: 大事な場面（連続キル・エース・バロン・スティール・インヒビター）のあと、交戦が落ち着いたら
// OBS のリプレイバッファー（直近の Program を録り続ける機能）を保存し、その場面の少し前から数秒だけ「LoL リプレイ」シーンで流して元のシーンへ戻す。
// 自分でプレイ中でも使える（Program に映っていた映像を流し直すだけ。全体マップの別カメラではない）。
// 前提: OBS がプロファイル「LoL JP Broadcast」（リプレイバッファー設定あり）で動いていて、`npm run obs:add-caster` で「LoL リプレイ」シーンを足してあること。
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { Notice, SceneName } from "../shared/types.js";
import { type CleanReplay, fitReplayItem } from "./clean-replay.js";

export const REPLAY_SCENE = "LoL リプレイ";
export const REPLAY_INPUT = "REPLAY";
/** 頭出しが手前のキーフレームに止まってよい幅（OBS の既定のキーフレーム間隔は最大数秒） */
const KEYFRAME_SLACK_MS = 4000;
const probeFile = promisify(execFile);

async function replayDurationMs(file: string): Promise<number> {
  const { stdout } = await probeFile("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file,
  ], { timeout: 3000, windowsHide: true });
  const ms = Number(stdout.trim()) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) throw new Error("保存したリプレイの長さを測れない");
  return ms;
}

export interface HighlightCue {
  /** 流すと決めた時刻（programTime）。失敗したときに間隔の起点を戻すのに使う */
  decidedAt?: number;
  /** 本人視点で、本人がその場面で何をしたか（記録用） */
  role?: "killer" | "victim" | "assist" | null;
  /** 場面の最初の出来事のゲーム時刻 */
  at: number;
  /** 場面の最後の出来事のゲーム時刻 */
  lastAt: number;
  reason: string;
  /** 流す長さ（秒）。窓の終わり（最後の出来事の少しあと）で止める */
  len: number;
  /** 今（programTime）から何秒前から流すか */
  back: number;
  /** バッファーに収まらず、頭の助走を削った */
  clipped: boolean;
  generation: number;
}

/** 同じ交戦とみなす出来事の間隔（秒）。Director の「12秒以内に2キル＝交戦」と同じ */
export const FIGHT_GAP_SEC = 12;
/** 最初の出来事の何秒前から流すか（交戦の頭から。8〜10秒前）・最後の出来事の何秒あとで止めるか（3〜4秒後。そのあとは歩く・買い物・死亡画面） */
export const HL_LEAD_SEC = 9;
export const HL_TAIL_SEC = 3.5;
/** リプレイ全体の上限 36 秒 */
export const HL_MAX_LEN_SEC = 36;
/** 保存の遅れ（保存を頼んでからファイルに入るまで）の見込み。バッファーの余裕に数える */
export const HL_SAVE_MARGIN_SEC = 2;
/** 本人視点の助走・余韻・待ち（11/27 実試合の録画で測定）。観戦の 9 秒の助走・17 秒の待ちのままだと、
 *  リプレイの 6〜7 割が本人の歩く・買い物の映像になり、キルはリプレイの最後の 1〜3 秒（LIVE の切り替えの直前）にしか映らず、
 *  しかもキルの 25〜35 秒後に流れて「全然違う場面」に見えた。本人視点はキルを真ん中に置き、早めに流す */
export const HL_POV_LEAD_SEC = 5;
export const HL_POV_TAIL_SEC = 4.5;
export const HL_POV_QUIET_SEC = 7;

const WEIGHT: Partial<Record<Notice["kind"], number>> = { firstblood: 2, multikill: 2, ace: 3, baron: 3, inhib: 1 };

/** 本人がこの出来事の当事者か（キル: 倒した・倒された・アシスト。ほかは倒した・アシスト）。本人を特定できない（localId なし）ときは null */
export function localRole(n: Notice): "killer" | "victim" | "assist" | null {
  const me = n.localId;
  if (!me) return null;
  if (n.killerId === me) return "killer";
  if (n.victimId === me) return "victim";
  if (n.assistIds?.includes(me)) return "assist";
  return null;
}

/**
 * 出来事が「流す場面」に関わるか（relevant）と、その重み（score。0 は流す理由にならない）。純粋関数。
 * - 本人視点（personal）: 本人が倒した・倒された・アシストしたキルだけ。ドラゴン・ヘラルド・バロンは本人が倒した・アシストしたときだけ。
 *   遠くのキル・エース・タワー・インヒビターは本人の画面に映っていないので数えない（映っていないところを流すと、歩く・買い物の映像になる）。
 * - 観戦: 従来どおり。全てのキルは交戦の長さを決めるために数え（score 0）、連続キル・エース・バロン・スティール・ファーストブラッド・インヒビターが流す理由になる。
 */
export function momentOf(n: Notice, personal: boolean): { relevant: boolean; score: number } {
  const no = { relevant: false, score: 0 };
  if (personal) {
    const role = localRole(n);
    if (!role) return no;
    switch (n.kind) {
      // 本人が倒した・倒されたキルを、アシストより優先する（11/27 本人「私のキルやキルされたときにリプレイが入るはず」）。
      // アシストは本人の画面の端の出来事のことが多く、待っている本人のキル・デスを上書きしない
      case "kill": return { relevant: true, score: role === "assist" ? 1 : 2 };
      case "multikill": return role === "killer" ? { relevant: true, score: (n.streak ?? 0) >= 3 ? 3 : 2 } : no;
      case "firstblood": return role === "killer" ? { relevant: true, score: 2 } : no;
      case "baron": return role === "victim" ? no : { relevant: true, score: 3 };
      case "dragon": return role === "victim" ? no : { relevant: true, score: n.sub === "スティール" ? 3 : 1 };
      case "herald": return role === "victim" ? no : { relevant: true, score: 1 };
      default: return no;
    }
  }
  if (n.kind === "kill") return { relevant: true, score: 0 };
  let score = WEIGHT[n.kind] ?? 0;
  if (n.kind === "dragon" && n.sub === "スティール") score = 3;
  if (n.kind === "multikill" && (n.streak ?? 0) >= 3) score = 3;
  return { relevant: score > 0, score };
}

export interface WindowPlan {
  /** 窓の始まり・終わり（ゲーム時刻） */
  startAt: number; endAt: number;
  /** 今（nowAt）から何秒前から流すか・流す長さ */
  backSec: number; lenSec: number;
  /** バッファーに収まらず、始まりを後ろへ動かした */
  clipped: boolean;
}

/**
 * 流す窓を決める純粋関数。最初の出来事の leadSec 前から、最後の出来事の tailSec 後まで（今を超えない）。
 * 長さは maxLenSec まで（超えるときは古い側＝頭を削る。最後のキルと終わりは必ず残す）。
 * バッファー（bufferSec から保存の遅れの margin を引いた分）に収まらなければ、頭の助走を削る（終わりは動かさない）。
 * minLenSec を指定すると、短い場面は頭の助走を足して長さを揃える（既定は足さない）。
 */
export function planWindow(firstAt: number, lastAt: number, nowAt: number, o: { leadSec?: number; tailSec?: number; maxLenSec?: number; minLenSec?: number; bufferSec?: number; marginSec?: number } = {}): WindowPlan {
  const lead = o.leadSec ?? HL_LEAD_SEC, tail = o.tailSec ?? HL_TAIL_SEC, maxLen = o.maxLenSec ?? HL_MAX_LEN_SEC;
  const usable = (o.bufferSec ?? 40) - (o.marginSec ?? HL_SAVE_MARGIN_SEC);
  const endAt = Math.min(lastAt + tail, nowAt);
  let startAt = firstAt - lead;
  if (o.minLenSec && endAt - startAt < o.minLenSec) startAt = endAt - o.minLenSec;
  if (endAt - startAt > maxLen) startAt = endAt - maxLen;
  let clipped = false;
  if (nowAt - startAt > usable) { startAt = nowAt - usable; clipped = true; }
  startAt = Math.min(startAt, endAt - 1); // 終わりが窓の外へ出るほど遅いときも 1 秒は流す
  return { startAt, endAt, backSec: nowAt - startAt, lenSec: endAt - startAt, clipped };
}

/** いつ・どの場面を流すかだけを決める（OBS には触らない）。 */
export class HighlightPlanner {
  private gen = -1;
  private seen = new Set<string>();
  /** 待っている場面（同じ交戦の出来事をまとめたもの）。first/last は最初・最後の出来事のゲーム時刻 */
  private pending: { first: number; last: number; reason: string; score: number; role: HighlightCue["role"] } | null = null;
  private lastPlayedAt = -1e9;
  /** 直前の lastPlayedAt（流せなかったときに戻す） */
  private prevPlayedAt = -1e9;
  private lastAnyKillAt = -1e9;
  private primed = false;

  constructor(private opts: { quietSec?: number; cooldownSec?: number; maxWaitSec?: number; lenSec?: number; bufferSec?: number; leadSec?: number; tailSec?: number; minLenSec?: number;
    /** 本人視点の待ち・助走・余韻（省略時は HL_POV_*） */ povQuietSec?: number; povLeadSec?: number; povTailSec?: number } = {}) {}

  /** 流すと決めた場面を流せなかった（映像に切り替わる前に失敗・中断した）: 間隔の起点を戻し、次の場面を待たせない */
  release(cue: HighlightCue) {
    if (cue.decidedAt != null && cue.generation === this.gen && this.lastPlayedAt === cue.decidedAt) this.lastPlayedAt = this.prevPlayedAt;
  }

  /** OBS のリプレイバッファーの長さ（秒）が分かったら教える（窓の計画がバッファーに収まるように） */
  setBuffer(sec: number | undefined) { if (sec && sec > 0) this.opts.bufferSec = sec; }
  /** 最後の出来事から、流すのをあきらめるまでの待ち（秒）。窓の終わりがバッファーに残る長さまで */
  get maxWaitSec(): number { return this.opts.maxWaitSec ?? Math.min(40, (this.opts.bufferSec ?? 40) - 6); }

  /**
   * programTime: Program に出ている時刻。scene: 今の番組の場面。lastKillAt: 直近のキルのゲーム時刻（観戦で、交戦が続いているかを見る補助）。
   * personal: 本人視点（練習・ボット戦を含む）。本人が関わった出来事だけを場面にする。
   * 流すべきときだけ HighlightCue を返す。
   */
  observe(notices: Notice[], programTime: number | null, scene: SceneName, generation: number, lastKillAt: number | null, personal = false): HighlightCue | null {
    if (programTime == null) return null;
    if (generation !== this.gen) { this.gen = generation; this.seen.clear(); this.pending = null; this.lastPlayedAt = -1e9; this.lastAnyKillAt = -1e9; this.primed = false; }
    if (!this.primed) { for (const n of notices) this.seen.add(n.id); this.primed = true; return null; }
    for (const n of [...notices].sort((a, b) => a.at - b.at)) {
      if (this.seen.has(n.id) || n.at > programTime + 0.25) continue;
      this.seen.add(n.id);
      if (n.kind === "kill") this.lastAnyKillAt = Math.max(this.lastAnyKillAt, n.at);
      const m = momentOf(n, personal);
      if (!m.relevant) continue;
      const role = personal ? localRole(n) : null;
      const reason = n.kind === "multikill" ? `${n.killer ?? ""} ${n.streak}連続キル`
        : n.kind === "kill" ? (role === "killer" ? "キル（本人）" : role === "victim" ? "デス（本人）" : role === "assist" ? "アシスト（本人）" : "キル") : n.title;
      const p = this.pending;
      // 同じ交戦（間隔 FIGHT_GAP_SEC 以内）なら1つにまとめる: 最初と最後の時刻を広げ、理由は重い方
      if (p && n.at - p.last <= FIGHT_GAP_SEC && p.first - n.at <= FIGHT_GAP_SEC) {
        p.first = Math.min(p.first, n.at); p.last = Math.max(p.last, n.at);
        if (m.score >= p.score && m.score > 0) { p.score = m.score; p.reason = reason; p.role = role; }
      } else if (!p || m.score >= p.score) this.pending = { first: n.at, last: n.at, reason, score: m.score, role };
    }
    const p = this.pending;
    if (!p) return null;
    // 古くなりすぎた（バッファーから落ちる）場面は捨てる
    if (programTime - p.last > this.maxWaitSec) { this.pending = null; return null; }
    if (p.score <= 0) return null; // キルだけ（流す理由になる出来事がまだ無い）
    const quiet = personal ? (this.opts.povQuietSec ?? HL_POV_QUIET_SEC) : (this.opts.quietSec ?? 4);
    // 流さないとき: 決着の保留中・すでにリプレイ中・間隔が短い・最後の出来事からまだ静かになっていない
    if (scene !== "live" && scene !== "objective") return null;
    if (programTime - this.lastPlayedAt < (this.opts.cooldownSec ?? 75)) return null;
    if (programTime - p.last < quiet) return null;
    // 観戦: 別の場所のキルでも交戦中とみなす（本人視点では、本人の画面に関わらない遠くのキルは待つ理由にしない）
    if (!personal && (programTime - this.lastAnyKillAt < quiet || (lastKillAt != null && programTime - lastKillAt < quiet))) return null;
    const leadSec = personal ? (this.opts.povLeadSec ?? HL_POV_LEAD_SEC) : this.opts.leadSec;
    const tailSec = personal ? (this.opts.povTailSec ?? HL_POV_TAIL_SEC) : this.opts.tailSec;
    const w = planWindow(p.first, p.last, programTime, { bufferSec: this.opts.bufferSec, leadSec, tailSec, minLenSec: this.opts.minLenSec, maxLenSec: this.opts.lenSec ?? HL_MAX_LEN_SEC });
    this.pending = null;
    this.prevPlayedAt = this.lastPlayedAt;
    this.lastPlayedAt = programTime;
    return { decidedAt: programTime, role: p.role, at: p.first, lastAt: p.last, reason: p.reason, len: w.lenSec, back: w.backSec, clipped: w.clipped, generation };
  }
}

/** obs-websocket-js の必要な所だけ（テストで偽物に差し替える） */
export interface ObsLike {
  call(req: string, data?: any): Promise<any>;
  on(ev: string, fn: (d: any) => void): void;
  off(ev: string, fn: (d: any) => void): void;
}

export type ReplayState = { /** 最後に流したリプレイの経路: source-record=ゲーム映像だけ / program=標準のバッファー（HUD 込み） */ route?: "source-record" | "program"; /** ゲーム映像だけのリプレイが使えない理由（使えるなら null） */ clean?: string | null; cleanError?: string | null; bufferSec?: number; ready: boolean; why: string | null; playing: boolean; lastFile: string | null; lastError: string | null; played: number; lastSeek?: { wantMs: number; gotMs: number; durMs: number }; /** 今回の再生で実際に保存したファイル（保存前に止まったら null） */ savedFile?: string | null; /** 保存を頼んでからファイルができるまで（秒） */ saveLatencySec?: number };
type PlaybackGuard = { stillValid?: () => boolean; liveScenes?: readonly string[]; /** 保存を頼んでからファイルができるまでの経過秒を、頭出しに足す（今から back 秒前＝保存の瞬間から back 秒前ではない） */ compensateSaveLatency?: boolean };

/** OBS でリプレイを流す。準備が整っていない（バッファー無効・シーン無し）ときは何もしない。 */
export class ObsReplay {
  state: ReplayState = { ready: false, why: "未接続", playing: false, lastFile: null, lastError: null, played: 0 };
  private prevScene: string | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private stopResolve: (() => void) | null = null;
  private pendingSwitch: Promise<unknown> | null = null;
  private saving = false;
  private checking: Promise<boolean> | null = null;
  private onEnd: ((why: string) => void) | null = null;
  private token = 0;
  get busy() { return this.state.playing || this.saving; }

  constructor(
    private obs: ObsLike | null,
    private sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
    private duration = replayDurationMs,
    /** 場面の切り替え（HUD のスティンガー）が画面を暗くしきるまでの待ち（ミリ秒）。0 なら待たずに切り替える */
    private cutDelayMs = 0,
    /** 流し終えて生へ戻すときの待ち（ミリ秒）。戻りの切り替えは入りより軽く短い。省略時は cutDelayMs と同じ */
    private cutBackMs: number | undefined = undefined,
    /** 経過時間の時計（ミリ秒）。テストで差し替える */
    private clock: () => number = () => performance.now(),
  ) {}

  /** ゲーム映像だけのリプレイ（Source Record）。無ければ標準のバッファーだけを使う */
  private clean: CleanReplay | null = null;
  setClean(c: CleanReplay | null) { this.clean = c; }

  setObs(obs: ObsLike | null) {
    this.obs = obs;
    if (!obs) {
      this.token++;
      this.stopResolve?.();
      this.pendingSwitch = null;
      this.prevScene = null;
      this.onEnd?.("obs-disconnected");
      this.onEnd = null;
      this.state = { ...this.state, ready: false, why: "未接続", playing: false };
    }
  }

  /** OBS のリプレイバッファーをこちらで開始したか（試合が終わったら、こちらで開始した分だけ止める） */
  startedByUs = false;

  /**
   * 準備を確かめる。allowStart なら、止まっているリプレイバッファーを開始する（保存はしない。メモリーに直近を持つだけ）。
   * 試合中だけ開始する: 試合の外で動かしたままだと、OBS を閉じるときに「出力が動いている」確認が出る。
   */
  check(allowStart = true): Promise<boolean> {
    return this.checking ??= this.checkReady(allowStart).finally(() => { this.checking = null; });
  }

  private async checkReady(allowStart: boolean): Promise<boolean> {
    const obs = this.obs;
    if (!obs) return this.notReady("未接続");
    try {
      const { scenes } = await obs.call("GetSceneList");
      if (!(scenes as any[]).some((s) => s.sceneName === REPLAY_SCENE)) return this.notReady(`シーン「${REPLAY_SCENE}」が無い（npm run obs:add-caster）`);
      const { inputs } = await obs.call("GetInputList");
      if (!(inputs as any[]).some((i) => i.inputName === REPLAY_INPUT)) return this.notReady(`ソース「${REPLAY_INPUT}」が無い`);
      let rb = await obs.call("GetReplayBufferStatus").catch((e: any) => ({ err: String(e?.message ?? e) }));
      if (rb.err) return this.notReady(`リプレイバッファーが使えない（今のプロファイルで無効。LoL JP Broadcast に切り替える）: ${rb.err}`);
      if (!rb.outputActive) {
        if (!allowStart) {
          if (this.clean) { await this.clean.ensure(obs, false, 40); this.state.clean = this.clean.why; } // 試合の外ではゲーム映像の録画も切る（前回の異常終了で有効のまま残っていても）
          return this.notReady("リプレイバッファーは試合が始まったら開始する");
        }
        await obs.call("StartReplayBuffer");
        this.startedByUs = true;
        await this.sleep(800);
        rb = await obs.call("GetReplayBufferStatus");
        if (!rb.outputActive) return this.notReady("リプレイバッファーを開始できない");
      }
      // 実際のバッファーの長さ（プロファイルの RecRBTime）。設定を変えたのに OBS を再起動していないときの食い違いを、窓の計画に反映するため読む
      let bufferSec: number | undefined;
      for (const cat of ["AdvOut", "SimpleOutput"]) {
        const r = await obs.call("GetProfileParameter", { parameterCategory: cat, parameterName: "RecRBTime" }).catch(() => null);
        const v = Number(r?.parameterValue ?? r?.defaultParameterValue);
        if (cat === "AdvOut" && Number.isFinite(v) && v > 0) { bufferSec = v; break; }
      }
      if (this.obs !== obs) return false;
      // ゲーム映像だけのリプレイ: 標準のバッファーと同じ長さで持つ（窓の計画は bufferSec 1つで済む）
      if (this.clean) await this.clean.ensure(obs, allowStart, bufferSec ?? 40);
      if (this.obs !== obs) return false;
      this.state = { ...this.state, ready: true, why: null, bufferSec, clean: this.clean ? this.clean.why : "未設定" };
      return true;
    } catch (e: any) { return this.notReady(String(e?.message ?? e)); }
  }
  /** こちらで開始したリプレイバッファーだけを止める（本人が自分で開始したものは止めない） */
  async stopIfOurs(): Promise<void> {
    if (this.obs && this.clean && !this.state.playing) await this.clean.disable(this.obs);
    if (!this.obs || !this.startedByUs || this.state.playing) return;
    try { await this.obs.call("StopReplayBuffer"); } catch {}
    this.startedByUs = false;
    this.state = { ...this.state, ready: false, why: "試合の外（リプレイバッファーを止めた）" };
  }
  private notReady(why: string) { this.state = { ...this.state, ready: false, why }; return false; }

  private async saveFresh(obs: ObsLike): Promise<string> {
    const lastPath = async () => {
      const result = await obs.call("GetLastReplayBufferReplay").catch(() => null);
      return String(result?.savedReplayPath ?? "");
    };
    const previous = await lastPath();
    const signal = new AbortController();
    let onSaved: (d: any) => void = () => {};
    const saved = new Promise<string>((resolve) => {
      onSaved = (d) => {
        const file = String(d?.savedReplayPath ?? "");
        if (file && file !== previous) resolve(file);
      };
      obs.on("ReplayBufferSaved", onSaved);
    });
    try {
      await obs.call("SaveReplayBuffer");
      const file = await Promise.race([saved, delay(5000, "", { signal: signal.signal })]);
      if (file) return file;
      const current = await lastPath();
      if (current && current !== previous) return current;
      throw new Error("今回のリプレイの保存を確認できませんでした");
    } finally {
      signal.abort();
      obs.off("ReplayBufferSaved", onSaved);
    }
  }

  /**
   * 場面を流す。backSec: 今からどれだけ前から流すか。len: 流す秒数（窓の終わり＝頭出しの位置＋len で止める。手前のキーフレームに止まっても終わりは動かさない）。
   * onStart/onEnd: 番組の場面（HUD のリプレイ表示）を合わせる。onStart の第2引数は、保存を頼んでからファイルができるまでの経過秒。
   * 失敗したら元のシーンに戻して false。
   */
  async play(backSec: number, len: number, onStart: (actualBackSec: number, saveLatencySec: number) => void, onEnd: (why: string) => void, guard: PlaybackGuard = {}): Promise<boolean> {
    const obs = this.obs;
    if (!obs || !this.state.ready || this.busy) return false;
    const my = ++this.token;
    this.state.playing = true;
    this.onEnd = onEnd;
    this.state.lastError = null;
    this.state.lastSeek = undefined;
    this.state.savedFile = null;
    this.state.saveLatencySec = undefined;
    try {
      const programScene = async () => {
        const cur = await obs.call("GetCurrentProgramScene");
        return (cur.currentProgramSceneName ?? cur.sceneName) as string | undefined;
      };
      const name = await programScene();
      if (!name || name === REPLAY_SCENE || (guard.liveScenes && !guard.liveScenes.includes(name))) throw new Error("OBS に試合の生画面が出ていない");
      if (my !== this.token) return false;
      if (guard.stillValid && !guard.stillValid()) throw new Error("試合・場面が変わったためリプレイを中断");
      this.saving = true;
      const t0 = this.clock();
      // まずゲーム映像だけのリプレイを保存し、できなければ標準のバッファー（HUD 込み）へ戻す
      let route: "source-record" | "program" = "program";
      let file = "";
      this.state.cleanError = null;
      try {
        if (this.clean?.available && this.clean.enabledByUs) {
          try { file = await this.clean.save(obs); route = "source-record"; }
          catch (e: any) { this.state.cleanError = String(e?.message ?? e).slice(0, 160); }
        }
        if (my !== this.token) return false;
        if (!file) file = await this.saveFresh(obs);
      } finally { this.saving = false; }
      this.state.route = route;
      this.state.savedFile = file;
      const saveSec = Math.max(0, (this.clock() - t0) / 1000);
      this.state.saveLatencySec = +saveSec.toFixed(2);
      // ファイルの終わりがどの瞬間かは経路で違う（11/27 実試合の録画で、ファイル末尾のゲーム時計を読んで確かめた）:
      //  - ゲーム映像だけ（Source Record）: 保存を頼んだ瞬間で終わる（保存に 2 秒かかっても 26 秒かかっても）。遅れを足すと、窓が丸ごと前へずれ、
      //    キルがリプレイの最後の 1〜2 秒（LIVE の切り替えの下）にしか映らなかった。足さない
      //  - 標準のバッファー: 頼んだ瞬間の約 3 秒後で終わる（書き終わりが 8 秒後・35 秒後でも 3.1〜3.4 秒）。遅れを足すが、3.5 秒までにする
      const latencySec = guard.compensateSaveLatency && route === "program" ? Math.min(saveSec, 3.5) : 0;
      if (my !== this.token) return false;
      const fileDuration = await this.duration(file);
      if (my !== this.token) return false;
      // 場面を切り替えたときに頭から再生し直さないよう restart_on_activate を切る（2026-11-20 実機: 切り替えで頭出しが消え、録画の最初から流れた）
      await obs.call("SetInputSettings", { inputName: REPLAY_INPUT, inputSettings: { local_file: file, is_local_file: true, looping: false, restart_on_activate: false, close_when_inactive: false }, overlay: true });
      // 読み込みを待つ
      let dur = 0;
      for (let i = 0; i < 30 && my === this.token; i++) {
        const st = await obs.call("GetMediaInputStatus", { inputName: REPLAY_INPUT });
        const reported = Number(st.mediaDuration ?? 0);
        if (reported > 0 && Math.abs(reported - fileDuration) <= 250) { dur = reported; break; }
        await this.sleep(100);
      }
      if (my !== this.token) return false;
      if (!(dur > 0)) throw new Error("OBS に新しいリプレイが読み込まれなかった");
      const wantStartMs = dur - (backSec + latencySec) * 1000;
      const startMs = Math.max(0, wantStartMs);
      // 終わり（窓の終わり）は、バッファーの頭を削って始まりを動かしても変えない
      const endMs = Math.min(dur, wantStartMs + len * 1000);
      // 切り替える前に一度頭出しし、切り替えの演出（フェード）が終わったら、位置を確かめてずれていれば頭出しし直す
      await obs.call("SetMediaInputCursor", { inputName: REPLAY_INPUT, mediaCursor: Math.round(startMs) });
      // ゲーム映像だけの録画は 16:10 のまま。生のシーンの GAME_LIVE と同じ置き方にする（標準のバッファーなら全面＝そのまま）
      await fitReplayItem(obs, REPLAY_SCENE, REPLAY_INPUT, route === "source-record" && this.clean ? { scene: name, source: this.clean.source } : null)
        .catch((e: any) => { this.state.cleanError = `置き方を合わせられない: ${String(e?.message ?? e).slice(0, 100)}`; });
      const currentScene = await programScene();
      if (my !== this.token) return false;
      if (currentScene !== name || (guard.stillValid && !guard.stillValid())) throw new Error("試合・場面が変わったためリプレイを中断");
      this.prevScene = name;
      onStart((dur - startMs) / 1000, latencySec); // HUD の切り替え演出を先に始める
      if (this.cutDelayMs > 0) { await this.sleep(this.cutDelayMs); if (my !== this.token) return false; } // 暗転しきったところで映像を替える
      this.pendingSwitch = obs.call("SetCurrentProgramScene", { sceneName: REPLAY_SCENE });
      await this.pendingSwitch;
      const tr = await obs.call("GetCurrentSceneTransition").catch(() => ({}));
      await this.sleep(Math.min(1000, Number(tr.transitionDuration ?? 300)) + 120);
      let pos = -1;
      // OBS may land on an earlier keyframe when seeking in the replay buffer.
      // 手前のキーフレームに止まるのは場面の少し前から流れるだけなので許す（2026-11-21 実測: 1.7秒手前）。後ろへのずれは場面を飛ばすので狭く見る。
      const nearStart = (cursor: number) => cursor >= 0 && cursor < dur && cursor - startMs > -KEYFRAME_SLACK_MS && cursor - startMs < 1500;
      for (let i = 0; i < 3 && my === this.token; i++) {
        pos = Number((await obs.call("GetMediaInputStatus", { inputName: REPLAY_INPUT })).mediaCursor ?? -1);
        if (nearStart(pos)) break;
        await obs.call("SetMediaInputCursor", { inputName: REPLAY_INPUT, mediaCursor: Math.round(startMs) });
        await this.sleep(150);
      }
      if (my !== this.token) return false;
      this.state.lastSeek = { wantMs: Math.round(startMs), gotMs: pos, durMs: dur };
      if (!nearStart(pos)) throw new Error("リプレイを目的の位置から再生できない");
      const playMs = Math.max(100, Math.min(endMs, dur) - Math.max(pos, 0));
      this.state.lastFile = file;
      this.state.played++;
      await new Promise<void>((r) => { this.stopResolve = r; this.stopTimer = setTimeout(r, playMs); });
      this.stopResolve = null;
      if (this.stopTimer) clearTimeout(this.stopTimer);
      this.stopTimer = null;
      if (my !== this.token) return false;
      await this.back("done");
      return true;
    } catch (e: any) {
      if (my === this.token) {
        this.state.lastError = String(e?.message ?? e);
        await this.back("error");
      }
      return false;
    }
  }

  /** 途中でやめて元のシーンへ（新しい交戦・決着・操作） */
  async abort(why: string) {
    if (!this.state.playing) return;
    this.token++;
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopResolve?.(); // 待っている play() を終わらせる（戻すのはここで1回だけ）
    await this.back(why);
  }

  private async back(why: string) {
    const obs = this.obs;
    // 普通に終わるときは、先に HUD のスティンガーを始め、暗くなりきったところで映像を元のシーンへ戻す
    let ended = this.onEnd;
    const backDelay = this.cutBackMs ?? this.cutDelayMs;
    if (why === "done" && backDelay > 0 && ended) { this.onEnd = null; ended(why); ended = null; await this.sleep(backDelay); }
    try {
      await this.pendingSwitch?.catch(() => {});
      if (obs && this.prevScene) {
        const cur = await obs.call("GetCurrentProgramScene");
        if ((cur.currentProgramSceneName ?? cur.sceneName) === REPLAY_SCENE) await obs.call("SetCurrentProgramScene", { sceneName: this.prevScene });
      }
    }
    catch (e: any) { this.state.lastError = String(e?.message ?? e); }
    this.state.playing = false;
    this.prevScene = null;
    this.pendingSwitch = null;
    ended = ended ?? null;
    this.onEnd = null;
    ended?.(why);
  }
}
