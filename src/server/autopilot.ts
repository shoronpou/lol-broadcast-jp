// 試合に応じて OBS を全自動で動かす（本人はプレイに集中し、操作画面に触れない）。
// LoL クライアントの試合の流れ（LCU の gameflow）と Live Client の状態を見て、次を人の入力なしで行う:
//   OBS の起動 → LoL 用プロファイルとコレクションへの切替（配信・録画中は延期）→ チャンピオン選択のピック画面 → 本人視点／観戦のシーン →
//   試合の終わりの勝敗表示（信号が食い違えば出さない）→ 待機カード（ロビーを映さない）→（LOLB_AUTO_RESTORE=1 のときだけ）元のプロファイルへ戻す。
// 外へ出る操作（Discord の Go Live・配信の開始）はしない。リプレイバッファーは既存の highlights が動かす。
// 共有する窓だけは用意する: チャンピオン選択で OBS の「プロジェクター」ウィンドウが無ければ、1回だけ開く（Discord の共有先に OBS の窓が無いと、実況の声が友達へ届かない）。
// 入出力はすべて deps で受け取る（OBS・LCU・Live Client・番組サーバーを偽物へ差し替えて試験できる）。
import { LOL_PROFILE } from "./castroute.js";
import type { ChampSelectView, LcuReading } from "./lcu.js";
import { isProjectorTitle, listObsWindows, type ObsWindow } from "./projector.js";

export const LOL_COLLECTION = LOL_PROFILE;
export const SCENE_SPECTATOR = "LoL 観戦";
export const SCENE_POV = "LoL 本人視点";
export const SCENE_REPLAY = "LoL リプレイ";
export const SCENE_DRAFT = "LoL ピック";
export const DRAFT_INPUT = "DRAFT";

/** ピックとロードは同じシーン。生中継と同じミキサー設定の CASTER を共有する。 */
export async function ensureDraftCaster(obs: ObsApi) {
  const { sceneItems } = await obs.call("GetSceneItemList", { sceneName: SCENE_DRAFT });
  const existing = sceneItems.find((item: any) => item.sourceName === "CASTER");
  if (existing) {
    if (!existing.sceneItemEnabled) await obs.call("SetSceneItemEnabled", {
      sceneName: SCENE_DRAFT, sceneItemId: existing.sceneItemId, sceneItemEnabled: true,
    });
    return;
  }
  const { inputs } = await obs.call("GetInputList");
  if (!inputs.some((input: any) => input.inputName === "CASTER")) return;
  await obs.call("CreateSceneItem", { sceneName: SCENE_DRAFT, sourceName: "CASTER", sceneItemEnabled: true });
}

/** プロセスが無いと確かめられても、起動した直後は（プロセスが一覧に出るまで）この間だけ待って、起動の二重呼び出しを避ける */
export const OBS_SPAWN_SETTLE_MS = 15_000;

export type Winner = "ORDER" | "CHAOS";
export type Stage = "off" | "idle" | "champselect" | "loading" | "ingame" | "after";
export const STAGE_JA: Record<Stage, string> = { off: "停止中", idle: "待機（試合の外）", champselect: "チャンピオン選択", loading: "ロード中", ingame: "試合中", after: "試合の終わり" };

export interface AutopilotConfig {
  autoLaunchObs: boolean;
  /** 起動した OBS がつながるまで待つ最長の秒数（既定180）。OBS は起動に2.5分かかることがある（11/25）。この間、OBS のプロセスが無いと確かめられるまで二つ目を起動しない */
  obsStartGraceSec: number;
  autoRestore: boolean;
  /** 元へ戻すまでに、試合の外（None/Lobby）が続く秒数 */
  restoreAfterSec: number;
  /** GameEnd を Program で見てから勝敗を出すまでの秒数（ネクサスの爆発を見せる） */
  resultDelaySec: number;
  /** 勝敗を出してから待機カードへ切り替えるまでの秒数 */
  resultHoldSec: number;
  /** 勝者が分からない（出していない）まま決着待ちが続いたとき、待機カードへ切り替えるまでの秒数 */
  noResultLeaveSec: number;
  /** 試合中（gameflow=InProgress、決着待ちでない）に Live Client の映像が途切れ続けても「試合が終わった」と数えない秒数。
   *  ゲームの読み込み・一時停止・練習ツールの時間操作で時計が10秒ほど止まっても試合後の処理（戦績・実況席）へ入らない。本当の終了は LCU の段階（WaitingForStats 等）か GameEnd で分かる */
  videoLostGraceSec: number;
  /** ゲーム映像が OBS へ届くまで、試合のシーンの上で待機の覆いを保つ最長の秒数。過ぎたら映像が黒でも生へ（黒い画面で永遠に待たない） */
  coverMaxSec: number;
  pollMs: number;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AutopilotConfig {
  const num = (v: string | undefined, d: number) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    autoLaunchObs: env.LOLB_AUTO_LAUNCH_OBS !== "0",
    obsStartGraceSec: num(env.LOLB_OBS_START_GRACE_SEC, 180),
    autoRestore: env.LOLB_AUTO_RESTORE === "1",
    restoreAfterSec: num(env.LOLB_AUTO_RESTORE_AFTER_SEC, 180),
    resultDelaySec: num(env.LOLB_RESULT_DELAY_SEC, 4),
    resultHoldSec: num(env.LOLB_RESULT_HOLD_SEC, 13),
    noResultLeaveSec: num(env.LOLB_NO_RESULT_LEAVE_SEC, 20),
    videoLostGraceSec: num(env.LOLB_VIDEO_LOST_GRACE_SEC, 45),
    coverMaxSec: num(env.LOLB_COVER_MAX_SEC, 15),
    pollMs: num(env.LOLB_AUTOPILOT_POLL_MS, 1000),
  };
}
export const autopilotEnabledByEnv = (env: NodeJS.ProcessEnv = process.env) => env.LOLB_AUTOPILOT !== "0";

export interface GameFacts {
  /** Program に試合の時刻が出ている（Live Client の時計が生きている） */
  hasVideo: boolean;
  /** Live Client（:2999）が答える。LCU が読めないときの代わりの目印（模擬では false） */
  liveReachable: boolean;
  /** model.mode: pov / spectator / idle */
  mode: string;
  scene: string;
  locked: boolean;
  /** GameEnd が Program に出て、決着待ち（または結果表示）に入っている */
  holding: boolean;
  resultShown: boolean;
  outcome: "Win" | "Lose" | null;
  localSide: Winner | null;
  replayPlaying: boolean;
  replayReady: boolean;
}

export interface ObsApi { call(req: string, data?: any): Promise<any> }
export interface OriginalConfig { profile: string; collection: string; savedAt: string }

export interface AutopilotDeps {
  now(): number;
  wall(): string;
  enabled(): boolean;
  lcu(): Promise<LcuReading>;
  game(): GameFacts;
  obs(): ObsApi | null;
  connectObs(): Promise<void>;
  /** OBS のプロセスがあるか。true=ある／false=ないと確かめた／null=読めなかった（読めないときは「ない」と数えない） */
  obsRunning(): Promise<boolean | null>;
  /** skipped=起動の直前の再確認でプロセスが見つかった（または確かめられなかった）ので起動しなかった */
  launchObs(): { ok: boolean; why: string; skipped?: boolean } | Promise<{ ok: boolean; why: string; skipped?: boolean }>;
  route(): { state: string; why: string };
  refreshRoute(): Promise<void>;
  afterProfileSwitch(): Promise<void>;
  stopReplayIfOurs(): Promise<void>;
  newGeneration(why: string): void;
  directorOp(cmd: "live" | "waiting"): void;
  draft(cmd: any): { ok: boolean; why?: string; noop?: boolean };
  draftPhase(): string;
  champKey(n: number): string | null;
  /** 勝敗を番組へ出す。program＝Program で決着を見て出した、verified＝LCU の確定結果とも一致 */
  confirmResult(winner: Winner, how: "program" | "verified"): void;
  prepareLeave(): Promise<{ covered: boolean; why: string }>;
  /** 待機の前に、戦績・実況席を見せる（無ければ飛ばす）。クライアントがロビーへ戻った後（idle）は呼ばない */
  /** 試合後の 戦績 → 実況席。stop は途中で止まった理由（次の試合へ・本人が別の場面へ）。止まったら待機で上書きしない */
  postGame?(): Promise<{ steps: string[]; stop?: "next-game" | "changed" }>;
  /** 試合のシーンへ替える間、番組の待機の覆いを保つ／外す（ゲーム映像が届く前の黒い画面に HUD だけが出ないように）。無い環境（試験）では覆わない */
  holdCover?(on: boolean): void;
  /** OBS の GAME_LIVE に絵が来ているか（黒でない）。読めない・ソースが無いなら true（覆いで止めない） */
  gameVideoReady?(): Promise<boolean>;
  /** OBS（obs64.exe）のトップレベルウィンドウ。読めなければ null。無ければ projector.ts の既定（PowerShell で列挙）を使う */
  obsWindows?(): Promise<ObsWindow[] | null>;
  baseUrl: string;
  store: { load(): OriginalConfig | null; save(o: OriginalConfig | null): void };
  sleep(ms: number): Promise<void>;
  cfg: AutopilotConfig;
}

export interface Action { wall: string; mono: number; step: string; ok: boolean; detail: string }
interface Pending { what: string; reason: string; since: string; tries: number }

// ---------------------------------------------------------------- 純粋な判断

/** gameflow の段階から、番組が今どの段にいるかを決める */
export function stageOf(phase: string | null, f: { hasVideo: boolean; sawGame: boolean; holding: boolean }): Stage {
  switch (phase) {
    case "ChampSelect": return "champselect";
    case "GameStart": return "loading";
    case "InProgress":
    case "Reconnect":
      if (f.hasVideo) return "ingame";
      // 試合の映像が消えた（終了直後に Live Client が止まる）のを「ロード中」と取り違えない
      return f.sawGame || f.holding ? "after" : "loading";
    case "WaitingForStats":
    case "PreEndOfGame":
    case "EndOfGame": return "after";
    default: return "idle";
  }
}
export const isFlow = (s: Stage) => s === "champselect" || s === "loading" || s === "ingame";

/** OBS で出すシーン。観戦かどうかが分かる前（mode=idle）の試合中は決めない（null） */
export function sceneFor(stage: Stage, mode: string): string | null {
  if (stage === "champselect" || stage === "loading") return SCENE_DRAFT;
  if (stage === "ingame") return mode === "spectator" ? SCENE_SPECTATOR : mode === "pov" ? SCENE_POV : null;
  return null;
}

export type WinnerDecision =
  | { kind: "ok"; winner: Winner; basis: string; verified: boolean }
  | { kind: "conflict"; why: string }
  | { kind: "none"; why: string };

/**
 * 勝者を出す。Live Client の Result は「本人のチームから見た勝敗」なので、本人視点のときだけ、本人のチームと組み合わせて青／赤にする。
 * LCU の試合後統計（eog）が使えて Live Client と食い違えば、自動では出さない。観戦では Live Client の Result を使わない（誰から見た勝敗か分からない）。
 */
export function resolveWinner(i: { mode: string; outcome: "Win" | "Lose" | null; localSide: Winner | null; eog: Winner | null }): WinnerDecision {
  let live: Winner | null = null, liveWhy = "";
  if (i.mode === "pov") {
    if (!i.outcome) liveWhy = "GameEnd の Result がまだ無い";
    else if (!i.localSide) liveWhy = "本人のチームが確認できない";
    else live = (i.outcome === "Win") === (i.localSide === "ORDER") ? "ORDER" : "CHAOS";
  } else liveWhy = i.mode === "spectator" ? "観戦では Live Client の Result が誰から見た勝敗か分からない" : "視点（本人／観戦）が未確認";
  if (live && i.eog) return live === i.eog
    ? { kind: "ok", winner: live, basis: "Live Client の Result＋本人のチーム／LCU の試合後統計が一致", verified: true }
    : { kind: "conflict", why: `Live Client は${live === "ORDER" ? "青" : "赤"}の勝ち、LCU の試合後統計は${i.eog === "ORDER" ? "青" : "赤"}の勝ちで食い違う` };
  if (live) return { kind: "ok", winner: live, basis: "Live Client の Result＋本人のチーム", verified: false };
  if (i.eog) return { kind: "ok", winner: i.eog, basis: "LCU の試合後統計", verified: true };
  return { kind: "none", why: `${liveWhy}。LCU の試合後統計も取れていない` };
}

/** LCU のチャンピオン選択を、/api/draft の snapshot に直す。知らない championId（キャッシュより新しいチャンピオン）は外して unknown に残す */
export function draftSnapshot(cs: ChampSelectView, key: (n: number) => string | null) {
  const unknown: number[] = [];
  const name = (n: number): string | undefined => key(n) ?? (unknown.push(n), undefined);
  const bans = (l: (number | null)[]) => l.map((n) => (n == null ? null : name(n))).filter((x) => x !== undefined) as (string | null)[];
  const picks = (l: number[]) => l.map(name).filter((x): x is string => x !== undefined);
  return { cmd: "snapshot" as const, bans: { blue: bans(cs.bans.blue), red: bans(cs.bans.red) }, picks: { blue: picks(cs.picks.blue), red: picks(cs.picks.red) }, noBans: !cs.hasBans, unknown };
}

// ---------------------------------------------------------------- 本体

export class Autopilot {
  stage: Stage = "off";
  /** ピックのシーンへ替える前に Program に出ていたシーン（ドッジで戻すため） */
  private preDraftScene: string | null = null;
  /** ピック・ロードから試合の外へ戻ったのに、まだ Program をピックのシーンから戻せていない（OBS の一時切断など）。戻せるまで毎 tick 試す */
  private needLeaveDraft = false;
  phase: string | null = null;
  private session = 0;
  private sawGame = false;
  private prevStage: Stage = "idle";
  private busy = false;
  private actions: Action[] = [];
  private pending = new Map<string, Pending>();
  private manual = new Map<string, string>();
  private launchedAt = -Infinity;
  private launches = 0;
  private nextSwitchAt = 0;
  private original: OriginalConfig | null;
  private sceneKey: string | null = null;
  private draftStarted = false;
  private liveSent = false;
  /** 試合のシーンへ替えたあと、ゲーム映像が OBS へ届くまで待機の覆いを保ち始めた時刻（保っていなければ null） */
  private coverSince: number | null = null;
  private holdSince: number | null = null;
  private resultSeenAt: number | null = null;
  private autoShown: Winner | null = null;
  private withheld = false;
  private noSignalNoted = false;
  private leaveDone = false;
  private idleSince: number | null = null;
  private highlightNoted = false;
  private lastVideoAt = -Infinity;
  private lastDraftDetail = "";
  private lcuInfo = { connected: false, error: null as string | null, tls: null as string | null };
  private obsInfo = { connected: false, profile: null as string | null, collection: null as string | null };
  private timer: ReturnType<typeof setInterval> | null = null;
  /** プロジェクターを確かめた（開いた・すでに開いていた）試合の流れの番号。同じ番号では二度と開かない */
  private projectorSession = -1;
  private projectorJob: Promise<void> | null = null;
  private projectorTries = 0;
  private projectorNextAt = 0;

  constructor(private d: AutopilotDeps) {
    this.original = d.store.load();
    this.manual.set("go-live", "Discord の Go Live の開始。共有する画面は OBS の「プロジェクター」ウィンドウ（ゲームや画面全体を選ぶと OBS の音は載らない）。外へ出る操作なので本人が行う");
  }

  /** 試合が続いている（LCU が InProgress・映像の猶予の内側・決着待ちでない）。番組進行が映像の途切れで待機へ退避するまでの猶予を決めるのに使う */
  get gameOngoing(): boolean { return this.stage === "ingame" && this.phase === "InProgress"; }

  start() { if (!this.timer) { this.timer = setInterval(() => { void this.tick(); }, this.d.cfg.pollMs); this.timer.unref?.(); } }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  private record(step: string, ok: boolean, detail: string) {
    this.actions.push({ wall: this.d.wall(), mono: Math.round(this.d.now()), step, ok, detail: detail.slice(0, 200) });
    if (this.actions.length > 120) this.actions.shift();
  }
  private pend(what: string, reason: string) {
    const p = this.pending.get(what);
    if (p) { p.reason = reason; p.tries++; } else this.pending.set(what, { what, reason, since: this.d.wall(), tries: 1 });
  }
  private clear(what: string) { this.pending.delete(what); }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try { await this.step(); }
    catch (e: any) { this.record("error", false, String(e?.message ?? e)); }
    finally { this.busy = false; }
  }

  private async step() {
    const d = this.d;
    if (!d.enabled()) { this.stage = "off"; return; }
    const g = d.game();
    const rd = await d.lcu();
    this.lcuInfo = { connected: rd.connected, error: rd.error, tls: rd.tls };
    let phase = rd.phase;
    // LCU が読めなくても Live Client が答えるなら、試合中として扱う（観戦・クライアントの仕様差への備え）
    if (phase == null && g.liveReachable) phase = "InProgress";
    this.phase = phase;
    if (g.hasVideo) this.lastVideoAt = d.now();
    if (g.hasVideo && (phase === "InProgress" || phase === "Reconnect")) this.sawGame = true;
    // 映像の一瞬の途切れ（Live Client の応答が1〜2秒空く）で「試合が終わった」と取り違えない。6秒続いて初めて途切れとみなす
    // 試合中（InProgress・決着待ちでない）は d.cfg.videoLostGraceSec（既定45秒）まで待つ。6秒で「終わった」と数えると、練習ツールの時間操作やゲームの固まり（10秒）で
    // 試合のさなかに 戦績 → 実況席 が出て、映像が戻ると新しい試合の流れとして世代が消える（11/25 の実戦）。決着待ち・Reconnect は従来どおり6秒
    const graceMs = phase === "InProgress" && !g.holding ? d.cfg.videoLostGraceSec * 1000 : 6000;
    const videoNow = g.hasVideo || (this.prevStage === "ingame" && d.now() - this.lastVideoAt < graceMs);
    const stage = stageOf(phase, { hasVideo: videoNow, sawGame: this.sawGame, holding: g.holding });
    const prev = this.prevStage;
    // 新しい試合の流れの始まり（チャンピオン選択、またはロビー・終了画面からいきなりロード・試合）。古い結果・決着待ち・固定を持ち越さない
    if (isFlow(stage) && (!isFlow(prev) || (stage === "champselect" && prev !== "champselect"))) this.newSession(stage);
    this.stage = stage;
    this.prevStage = stage;

    if (isFlow(stage)) {
      this.idleSince = null;
      this.needLeaveDraft = false;
      const ready = await this.ensureObsReady();
      if (stage === "champselect") this.syncDraft(rd.champSelect);
      if (stage === "loading" || stage === "ingame") this.draftAdvance(stage);
      if (ready && stage === "ingame") await this.releaseCover(g);
      if (ready) await this.applyScene(stage, g);
      if (ready && stage === "champselect") this.maybeOpenProjector();
      if (ready && !this.highlightNoted && g.replayReady && stage === "ingame") { this.highlightNoted = true; this.record("highlight-ready", true, "リプレイバッファーが動いている（自動ハイライト待機）"); }
      this.tickResult(g, rd);
      return;
    }
    if (stage === "after") {
      this.idleSince = null;
      this.tickResult(g, rd);
      await this.maybeLeave(g, false);
      return;
    }
    // idle: 試合の外。ピック・ロードから外れた（ドッジ・キャンセル）なら、Program をピックの前のシーンへ戻してから待機で覆う
    if (prev === "champselect" || prev === "loading") this.needLeaveDraft = true;
    if (this.needLeaveDraft && (await this.leaveDraft())) this.needLeaveDraft = false;
    if (!this.needLeaveDraft) await this.maybeLeave(g, true);
    this.idleSince ??= d.now();
    await this.maybeRestore();
  }

  private newSession(stage: Stage) {
    this.session++;
    this.sawGame = false; this.holdSince = null; this.resultSeenAt = null; this.autoShown = null; this.withheld = false; this.noSignalNoted = false;
    this.leaveDone = false; this.draftStarted = false; this.liveSent = false; this.coverSince = null; this.d.holdCover?.(false); this.sceneKey = null; this.highlightNoted = false; this.lastDraftDetail = "";
    this.manual.delete("result"); this.clear("scene"); this.clear("result");
    // 前の試合の値（結果・決着待ち・本人のチーム）を持ち越さない。同じ顔ぶれの練習試合でも世代を進める
    this.d.newGeneration(`autopilot:${stage}`);
    this.record("session-start", true, `新しい試合の流れ #${this.session}（${STAGE_JA[stage]}から）`);
  }

  // ------------------------------------------------------------ OBS（起動・プロファイル）

  /** OBS が LoL 用プロファイル・コレクションで動いている状態にする。そうなれば true */
  private async ensureObsReady(): Promise<boolean> {
    const d = this.d;
    let obs = d.obs();
    if (!obs) { await d.connectObs(); obs = d.obs(); }
    this.obsInfo.connected = !!obs;
    if (!obs) {
      // プロセスの有無は3値。読めなかった（null）ものを「無い」と数えない: 重いときの確認の失敗で二つ目の OBS を起動した（11/25 11:31）
      const running = await d.obsRunning().catch(() => null);
      const sinceLaunch = d.now() - this.launchedAt;
      const graceMs = d.cfg.obsStartGraceSec * 1000;
      if (running === true) {
        if (sinceLaunch < graceMs) this.pend("obs", `OBS の起動を待っています（起動から ${Math.round(sinceLaunch / 1000)} 秒。最大 ${d.cfg.obsStartGraceSec} 秒）`);
        else this.pend("obs", "OBS は動いているが obs-websocket につながらない（設定の WebSocket サーバーを確認）。つながるまで再試行します");
        return false;
      }
      if (running === null) {
        this.pend("obs", sinceLaunch < graceMs ? `OBS の起動を待っています（プロセス一覧を読めない。起動から ${Math.round(sinceLaunch / 1000)} 秒）` : "OBS のプロセス一覧を読めない。二重に起動しないよう、読めるまで起動を見送ります");
        return false;
      }
      // ここから先は「OBS のプロセスが無い」と確かめられた場合だけ
      if (!d.cfg.autoLaunchObs) { this.pend("obs", "OBS が動いていない（LOLB_AUTO_LAUNCH_OBS=0 のため自動で起動しない）"); this.manual.set("obs-launch", "OBS を LoL 用プロファイルで開く"); return false; }
      if (sinceLaunch < OBS_SPAWN_SETTLE_MS) { this.pend("obs", "OBS を起動した。つながるのを待っています"); return false; }
      if (this.launches >= 3) { this.pend("obs", "OBS の自動起動を3回試してもつながらない"); this.manual.set("obs-launch", "OBS を LoL 用プロファイルで開く（自動起動が3回失敗）"); return false; }
      const r = await d.launchObs();
      if (r.skipped) { this.pend("obs", "OBS の起動を待っています（起動の直前にプロセスが見つかった）"); return false; }
      this.launchedAt = d.now(); this.launches++;
      this.record("obs-launch", r.ok, r.why);
      this.pend("obs", r.ok ? "OBS を起動した。つながるのを待っています" : `OBS を起動できない: ${r.why}`);
      return false;
    }
    this.clear("obs"); this.manual.delete("obs-launch"); this.launches = 0;

    let cur: { profile: string | null; collection: string | null };
    try { cur = await this.readCurrent(obs); } catch (e: any) { this.pend("obs", `OBS の状態を読めない: ${String(e?.message ?? e).slice(0, 60)}`); return false; }
    this.obsInfo.profile = cur.profile; this.obsInfo.collection = cur.collection;
    if (cur.profile === LOL_PROFILE && cur.collection === LOL_COLLECTION) { this.clear("profile"); return true; }

    if (d.now() < this.nextSwitchAt) return false;
    // 配信・録画・リプレイバッファー・仮想カメラが動いている間は切り替えない（友達への中継を壊さない）
    const busy = await this.activeOutputs(obs);
    if (busy.length) {
      this.pend("profile", `${busy.join("・")}が動いているので、プロファイルを切り替えません。止まったら次の回で切り替えます`);
      this.nextSwitchAt = d.now() + 5000;
      return false;
    }
    try {
      const profs = await obs.call("GetProfileList"); const cols = await obs.call("GetSceneCollectionList");
      if (!(profs.profiles ?? []).includes(LOL_PROFILE)) { this.pend("profile", `OBS にプロファイル「${LOL_PROFILE}」が無い（obs:setup が必要。コレクションを作り直すので本人が判断）`); this.manual.set("profile", `プロファイル「${LOL_PROFILE}」を作る`); this.nextSwitchAt = d.now() + 30_000; return false; }
      if (!(cols.sceneCollections ?? []).includes(LOL_COLLECTION)) { this.pend("profile", `OBS にシーンコレクション「${LOL_COLLECTION}」が無い`); this.manual.set("profile", `シーンコレクション「${LOL_COLLECTION}」を作る`); this.nextSwitchAt = d.now() + 30_000; return false; }
      this.manual.delete("profile");
      if (!this.original) { this.original = { profile: cur.profile ?? "", collection: cur.collection ?? "", savedAt: d.wall() }; d.store.save(this.original); }
      this.record("profile-switch-requested", true, `${cur.profile} / ${cur.collection} → ${LOL_PROFILE} / ${LOL_COLLECTION}`);
      if (cur.profile !== LOL_PROFILE) { await obs.call("SetCurrentProfile", { profileName: LOL_PROFILE }); await d.sleep(600); }
      if (cur.collection !== LOL_COLLECTION) { await obs.call("SetCurrentSceneCollection", { sceneCollectionName: LOL_COLLECTION }); await d.sleep(1500); }
      const after = await this.readCurrent(obs);
      this.obsInfo.profile = after.profile; this.obsInfo.collection = after.collection;
      if (after.profile !== LOL_PROFILE || after.collection !== LOL_COLLECTION) throw new Error(`切り替え後も ${after.profile} / ${after.collection} のまま`);
    } catch (e: any) {
      const why = String(e?.message ?? e).slice(0, 100);
      this.record("profile-switch", false, `OBS が切替を断った・失敗した: ${why}`);
      this.pend("profile", `切り替えに失敗: ${why}。5秒後に再試行`);
      this.nextSwitchAt = d.now() + 5000;
      return false;
    }
    this.clear("profile");
    this.sceneKey = null; // コレクションが替わると選択中のシーンも替わる
    await d.refreshRoute();
    await d.afterProfileSwitch();
    this.record("profile-switched", true, `${LOL_PROFILE} / ${LOL_COLLECTION}`);
    const r = d.route();
    this.record(r.state === "ok" ? "route-ok" : "route-not-ok", r.state === "ok", `実況の声の経路: ${r.state}（${r.why.slice(0, 80)}）`);
    return true;
  }

  private async readCurrent(obs: ObsApi) {
    const p = await obs.call("GetProfileList"); const c = await obs.call("GetSceneCollectionList");
    return { profile: (p.currentProfileName ?? null) as string | null, collection: (c.currentSceneCollectionName ?? null) as string | null };
  }

  private async activeOutputs(obs: ObsApi, includeReplayBuffer = true): Promise<string[]> {
    const out: string[] = [];
    const chk = async (label: string, req: string) => { try { const r = await obs.call(req); if (r?.outputActive) out.push(label); } catch { /* その出力が無い版は動いていないものとして扱う */ } };
    await chk("配信", "GetStreamStatus"); await chk("録画", "GetRecordStatus");
    if (includeReplayBuffer) await chk("リプレイバッファー", "GetReplayBufferStatus");
    await chk("仮想カメラ", "GetVirtualCamStatus");
    return out;
  }

  // ------------------------------------------------------------ チャンピオン選択（/draft）

  private syncDraft(cs: ChampSelectView | null) {
    const d = this.d;
    if (!this.draftStarted) {
      const r = d.draft({ cmd: "start", mode: "normal", ownSide: cs?.ownSide ?? "blue" });
      if (r.ok) { d.draft({ cmd: "next" }); this.draftStarted = true; this.record("draft-started", true, "ピック画面（/draft）を開始"); }
      else { this.record("draft-started", false, r.why ?? "start が断られた"); return; }
    }
    if (!cs) return;
    const snap = draftSnapshot(cs, d.champKey);
    const { unknown, ...cmd } = snap;
    const r = d.draft(cmd);
    if (!r.ok) { const w = `snapshot が断られた: ${r.why}`; if (w !== this.lastDraftDetail) { this.lastDraftDetail = w; this.record("draft-updated", false, w); } return; }
    if (!r.noop) {
      const detail = `バン ${cs.bans.blue.length + cs.bans.red.length}・ピック ${cs.picks.blue.length + cs.picks.red.length}${unknown.length ? `（未知の championId ${unknown.join(",")} は外した）` : ""}`;
      this.record("draft-updated", true, detail);
    }
  }
  private draftAdvance(stage: Stage) {
    const ph = this.d.draftPhase();
    if (!this.draftStarted) return;
    if (ph === "FINAL" || (stage === "ingame" && ph === "LOADING")) this.d.draft({ cmd: "next" });
  }

  // ------------------------------------------------------------ 共有する窓（OBS のプロジェクター）

  /** テスト・次の tick の前に、プロジェクターの確認が終わるのを待つ */
  async settle(): Promise<void> { await this.projectorJob; }

  /**
   * チャンピオン選択で OBS が使える状態なら、プロジェクターのウィンドウを確かめ、無ければ1回だけ開く。
   * 試合中（InProgress）・ロード中には開かない（LoL の窓から操作を奪わないため）。列挙に数秒かかるので、シーン切替の後ろで待たずに走らせる。
   */
  private maybeOpenProjector() {
    const d = this.d;
    if (this.projectorSession === this.session || this.projectorJob) return;
    if (this.phase === "InProgress" || this.stage !== "champselect") return;
    if (d.now() < this.projectorNextAt) return;
    const session = this.session;
    this.projectorJob = this.ensureProjector(session).catch((e: any) => { this.record("projector-open", false, String(e?.message ?? e)); }).finally(() => { this.projectorJob = null; });
  }

  private async ensureProjector(session: number) {
    const d = this.d;
    // 待っている間に試合の流れが変わった・試合が始まったなら何もしない（その試合の流れでは確かめ直さない）
    const stillChampSelect = () => this.session === session && this.stage === "champselect" && this.phase !== "InProgress";
    const give = (why: string) => {
      this.projectorTries++;
      if (this.projectorTries >= 3) { this.projectorSession = session; this.projectorTries = 0; this.record("projector-open", false, `${why}（3回試して諦めた。共有する OBS の窓は本人が開く: OBS で Program を右クリック→プロジェクター）`); }
      else { this.projectorNextAt = d.now() + 5_000; this.record("projector-open", false, why); }
    };
    let wins: ObsWindow[] | null;
    try { wins = await (d.obsWindows ?? listObsWindows)(); } catch { wins = null; }
    if (!stillChampSelect()) return;
    if (wins == null) { give("OBS のウィンドウ一覧を読めない（二重に開かないよう開かない）"); return; }
    const found = wins.find((w) => isProjectorTitle(w.title));
    if (found) { this.projectorSession = session; this.projectorTries = 0; this.record("projector-open", true, `すでに開いている（${found.title}）。開き直さない`); return; }
    const obs = d.obs(); if (!obs) return;
    try {
      // monitorIndex を渡さない＝ウィンドウ。全画面の投影ではなく、Discord の共有先に選べる窓
      await obs.call("OpenVideoMixProjector", { videoMixType: "OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM" });
    } catch (e: any) { give(`プロジェクターを開けない: ${String(e?.message ?? e).slice(0, 80)}`); return; }
    this.projectorSession = session; this.projectorTries = 0;
    await d.sleep(1200);
    let title = "窓の名前は未確認";
    try { const t = (await (d.obsWindows ?? listObsWindows)())?.find((w) => isProjectorTitle(w.title)); if (t) title = `「${t.title}」`; } catch { /* 名前が読めなくても開いた事実は変えない */ }
    this.record("projector-open", true, `OBS のプロジェクター（Program・ウィンドウ）を開いた: ${title}。Discord の共有ではこの窓を選ぶ`);
  }

  // ------------------------------------------------------------ シーン

  private async applyScene(stage: Stage, g: GameFacts) {
    const d = this.d;
    const obs = d.obs(); if (!obs) return;
    const target = sceneFor(stage, g.mode);
    if (!target) { this.pend("scene", "本人視点か観戦かを判定中（Live Client の activeplayer を待っています）"); return; }
    const key = `${this.session}:${target}`;
    const replayActive = (facts: GameFacts) => facts.replayPlaying || facts.scene === "replay" || facts.scene === "split-replay";
    if (replayActive(g)) { this.pend("scene", "自動ハイライトのリプレイ中。終わってから切り替えます"); return; }
    try {
      const cur = await obs.call("GetCurrentProgramScene");
      const curName = cur.currentProgramSceneName ?? cur.sceneName ?? null;
      const replayEnded = curName === SCENE_REPLAY;
      if (key === this.sceneKey && !replayEnded) { this.clear("scene"); return; }
      if (g.locked && stage === "ingame") { this.pend("scene", "場面が固定されている（本人が固定）。固定を解くまでシーンを替えません"); return; }
      const list = await obs.call("GetSceneList");
      const names: string[] = (list.scenes ?? []).map((s: any) => s.sceneName);
      if (!names.includes(target)) {
        if (target !== SCENE_DRAFT) { this.pend("scene", `OBS にシーン「${target}」が無い`); this.manual.set("scene", `シーン「${target}」を作る（npm run obs:setup は本人が判断）`); return; }
        await this.createDraftScene(obs);
      }
      if (target === SCENE_DRAFT) await ensureDraftCaster(obs);
      this.manual.delete("scene");
      if (target === SCENE_DRAFT && curName && curName !== SCENE_DRAFT) this.preDraftScene = curName;
      // OBS can keep the replay scene after a server restart or a failed return.
      if (replayActive(d.game())) return;
      if (curName !== target) await obs.call("SetCurrentProgramScene", { sceneName: target });
      this.sceneKey = key; this.clear("scene");
      this.record(`scene:${target}`, true, curName === target ? "すでにそのシーン" : `${curName ?? "?"} → ${target}`);
      if (stage === "ingame" && !this.liveSent && !g.holding && !g.locked) {
        // ゲーム映像（OBS の GAME_LIVE）は、そのシーンに替えて見えるようになってから届く。届く前に生へ上げると HUD だけが出て映像が黒い（11/25 の実戦 73〜79秒）。
        // 試合のシーンへ替わった直後は待機の覆いを保ち、絵が来てから（または coverMaxSec で諦めて）生へ。覆いを使えない環境・すでにそのシーンだった場合はすぐ生へ
        if (d.holdCover && d.gameVideoReady && curName !== target) {
          d.holdCover(true); d.directorOp("waiting"); this.coverSince = d.now();
          this.record("cover-hold", true, "試合のシーンへ替えた。ゲーム映像が届くまで待機の覆いを保つ");
        } else this.sendLive();
      }
    } catch (e: any) { this.pend("scene", `シーンを切り替えられない: ${String(e?.message ?? e).slice(0, 80)}`); }
  }

  private sendLive(detail = "番組の場面を生へ（待機カードを外す）") {
    this.d.directorOp("live"); this.liveSent = true; this.coverSince = null;
    this.record("director:live", true, detail);
  }

  /** 試合のシーンの上で待機の覆いを保っている間、ゲーム映像が届いたか（または諦める時間か）を見て生へ上げる */
  private async releaseCover(g: GameFacts) {
    const d = this.d;
    if (this.coverSince == null || this.liveSent) return;
    if (g.locked || g.holding) { d.holdCover?.(false); this.coverSince = null; return; } // 本人が固定した・決着待ち: 生へは上げない（覆いだけ外す）
    const waited = d.now() - this.coverSince;
    const ready = await (d.gameVideoReady?.() ?? Promise.resolve(true)).catch(() => true);
    if (ready || waited >= d.cfg.coverMaxSec * 1000) {
      d.holdCover?.(false);
      this.sendLive(ready ? `番組の場面を生へ（ゲーム映像が届いた。覆いは${Math.round(waited / 100) / 10}秒）` : `番組の場面を生へ（ゲーム映像が${d.cfg.coverMaxSec}秒たっても黒いまま。覆いを諦めた）`);
    }
  }

  /** LoL 用コレクションにピック画面のシーン（/draft のブラウザーソース）を足す。既存のシーン・ソースには触らない */
  private async createDraftScene(obs: ObsApi) {
    await obs.call("CreateScene", { sceneName: SCENE_DRAFT });
    const inputs = await obs.call("GetInputList").catch(() => ({ inputs: [] }));
    if ((inputs.inputs ?? []).some((i: any) => i.inputName === DRAFT_INPUT)) await obs.call("CreateSceneItem", { sceneName: SCENE_DRAFT, sourceName: DRAFT_INPUT });
    else await obs.call("CreateInput", { sceneName: SCENE_DRAFT, inputName: DRAFT_INPUT, inputKind: "browser_source", inputSettings: { url: `${this.d.baseUrl}/draft`, width: 1920, height: 1080, fps: 60, reroute_audio: false }, sceneItemEnabled: true });
    this.record("draft-scene-created", true, `シーン「${SCENE_DRAFT}」を足した（${DRAFT_INPUT}＝/draft）`);
  }

  // ------------------------------------------------------------ 勝敗

  private tickResult(g: GameFacts, rd: LcuReading) {
    const d = this.d;
    if (this.autoShown && rd.eogWinner && rd.eogWinner !== this.autoShown) {
      // 出したあとで LCU の確定結果が違うと分かった。確定結果へ直す
      d.confirmResult(rd.eogWinner, "verified");
      this.record("result-corrected", true, `自動で出した${this.autoShown === "ORDER" ? "青" : "赤"}を、LCU の確定結果の${rd.eogWinner === "ORDER" ? "青" : "赤"}へ直した`);
      this.autoShown = rd.eogWinner;
      return;
    }
    if (!g.holding) { if (!this.autoShown) this.holdSince = null; return; }
    // 経過は単調時計で数える（GameEnd 後は Live Client が止まり、Program の時刻が消えるため）
    this.holdSince ??= d.now();
    if (g.resultShown) this.resultSeenAt ??= d.now();
    if (this.autoShown || g.resultShown || this.withheld) return;
    const elapsed = d.now() - this.holdSince;
    if (elapsed < d.cfg.resultDelaySec * 1000) return;
    const r = resolveWinner({ mode: g.mode, outcome: g.outcome, localSide: g.localSide, eog: rd.eogWinner });
    if (r.kind === "ok") {
      d.confirmResult(r.winner, r.verified ? "verified" : "program");
      this.autoShown = r.winner; this.resultSeenAt = d.now();
      this.manual.delete("result"); this.clear("result");
      this.record("result-auto", true, `${r.winner === "ORDER" ? "青" : "赤"}の勝利を表示（${r.basis}）`);
    } else if (r.kind === "conflict") {
      this.withheld = true;
      this.record("result-withheld", false, `信号が食い違うので自動では出さない: ${r.why}`);
      this.manual.set("result", `勝敗: ${r.why}。Program でネクサスの破壊を見て「青／赤の勝利を確認」を押す`);
    } else if (elapsed > 30_000 && !this.noSignalNoted) {
      this.noSignalNoted = true;
      this.record("result-no-signal", false, r.why);
      this.manual.set("result", `勝敗: ${r.why}。手動の「青／赤の勝利を確認」が必要`);
      this.pend("result", r.why);
    }
  }

  // ------------------------------------------------------------ 試合のあと

  /** ピック・ロードの途中で試合の外へ戻った: Program がピックのシーンなら、前のシーン（無ければ観戦）へ戻す。待機の覆いは HUD のあるシーンでしか確かめられない */
  private async leaveDraft(): Promise<boolean> {
    const obs = this.d.obs(); if (!obs) return false;
    try {
      const cur = await obs.call("GetCurrentProgramScene");
      const curName = cur.currentProgramSceneName ?? cur.sceneName ?? null;
      if (curName !== SCENE_DRAFT) return true;
      const back = this.preDraftScene && this.preDraftScene !== SCENE_DRAFT ? this.preDraftScene : SCENE_SPECTATOR;
      await obs.call("SetCurrentProgramScene", { sceneName: back });
      this.sceneKey = null;
      this.record(`scene:${back}`, true, `ピックが終わらずに試合の外へ（ドッジ等）: ${SCENE_DRAFT} → ${back}`);
      return true;
    } catch (e: any) { this.record("scene-leave-draft", false, String(e?.message ?? e).slice(0, 100)); return false; }
  }

  /** 試合が終わったら、クライアントがロビーへ戻る前に待機カードを出し、Program が覆われたのを確かめる */
  private async maybeLeave(g: GameFacts, idle: boolean) {
    const d = this.d;
    if (this.leaveDone || this.session === 0) return;
    if (!idle) {
      // 結果を出した後は、見せる時間を置いてから。結果が出ていない（観戦で勝者が分からない等）なら 20 秒で待機へ
      if (g.holding) {
        const since = g.resultShown ? this.resultSeenAt : this.holdSince;
        if (since == null) return;
        const wait = (g.resultShown ? d.cfg.resultHoldSec : d.cfg.noResultLeaveSec) * 1000;
        if (d.now() - since < wait) return;
      }
    }
    this.leaveDone = true;
    // 試合の画面がまだ出ているあいだは 戦績 → 実況席 を挟む（どちらも全面で覆う）。ロビーへ戻った後はすぐ待機で覆う
    // 決着待ちでないのに InProgress のまま映像が猶予（既定45秒）戻らない（ゲームの異常終了など）: 試合は終わっていない。戦績・実況席は出さず、待機カードで覆うだけ
    const midGame = this.phase === "InProgress" && !g.holding;
    if (!idle && d.postGame && !midGame) {
      try {
        const p = await d.postGame();
        this.record("post-game", true, `試合後の場面: ${p.steps.join(" → ") || "なし"}`);
        // 次の試合へ進んだ・本人が別の場面を選んだ: 待機で上書きしない（次の tick がピック・本人の選んだ場面を扱う）
        if (p.stop) { this.record("leave-skipped", true, p.stop === "next-game" ? "次の試合（マッチング・ピック）に入ったので待機で覆わない" : "本人が別の場面を選んだので待機で上書きしない"); return; }
      }
      catch (e: any) { this.record("post-game", false, String(e?.message ?? e).slice(0, 100)); }
    }
    try {
      const r = await d.prepareLeave();
      this.record("leave-prepared", r.covered, r.covered ? `待機カードを出した（Program が覆われたのを確認）` : `待機カードを出したが覆い切れていない: ${r.why}`);
    } catch (e: any) { this.record("leave-prepared", false, String(e?.message ?? e).slice(0, 100)); }
  }

  /** 試合の外が続いたら、LOLB_AUTO_RESTORE=1 のときだけ元のプロファイルへ戻す */
  private async maybeRestore() {
    const d = this.d;
    if (!d.cfg.autoRestore || !this.original || this.idleSince == null) return;
    if (d.now() - this.idleSince < d.cfg.restoreAfterSec * 1000) return;
    const obs = d.obs(); if (!obs) return;
    try {
      const cur = await this.readCurrent(obs);
      if (cur.profile !== LOL_PROFILE) { this.original = null; d.store.save(null); this.record("restore", true, "すでに LoL 用ではない（本人が替えた）ので戻さない"); return; }
      await d.stopReplayIfOurs(); // こちらで開始したリプレイバッファーが残っていると OBS が切替を断る
      const busy = await this.activeOutputs(obs);
      if (busy.length) { this.pend("restore", `${busy.join("・")}が動いているので元へ戻さない。止まったら再試行`); return; }
      const o = this.original;
      this.record("restore-requested", true, `${LOL_PROFILE} → ${o.profile} / ${o.collection}`);
      if (cur.profile !== o.profile && o.profile) { await obs.call("SetCurrentProfile", { profileName: o.profile }); await d.sleep(600); }
      if (cur.collection !== o.collection && o.collection) { await obs.call("SetCurrentSceneCollection", { sceneCollectionName: o.collection }); await d.sleep(1500); }
      const after = await this.readCurrent(obs);
      this.obsInfo.profile = after.profile; this.obsInfo.collection = after.collection;
      this.original = null; d.store.save(null); this.clear("restore");
      await d.refreshRoute();
      this.record("restore", true, `${after.profile} / ${after.collection} へ戻した`);
    } catch (e: any) { this.pend("restore", `元へ戻せない: ${String(e?.message ?? e).slice(0, 80)}`); }
  }

  // ------------------------------------------------------------ 状態

  view() {
    const d = this.d;
    return {
      enabled: d.enabled(), stage: this.stage, stageJa: STAGE_JA[this.stage], phase: this.phase, session: this.session,
      lcu: this.lcuInfo, obs: { ...this.obsInfo, original: this.original ? { profile: this.original.profile, collection: this.original.collection } : null },
      route: d.route(),
      result: { auto: this.autoShown, withheld: this.withheld },
      pending: [...this.pending.values()],
      manual: [...this.manual.values()],
      last: this.actions.slice(-12),
      actions: this.actions,
      config: { autoLaunchObs: d.cfg.autoLaunchObs, autoRestore: d.cfg.autoRestore, resultDelaySec: d.cfg.resultDelaySec, restoreAfterSec: d.cfg.restoreAfterSec },
    };
  }
}
