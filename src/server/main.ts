// ローカル専用サーバー: /overlay（OBS Browser Source）, /control（操作画面）, /sse（表示用状態）, /api/*（操作）
// 待受は 127.0.0.1 のみ。秘密・生のゲームデータ・選手名はブラウザーへ出さない。
import http from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync, createReadStream, statSync, readFileSync, writeFileSync, mkdirSync, renameSync, appendFileSync } from "node:fs";
import { join, extname, normalize, dirname, basename } from "node:path";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { ROOT } from "./paths.js";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { cooldownCaptureAllowed } from "./cooldown-gate.js";
import { CooldownReader, WorkerDecoder } from "./cooldown-reader.js";
import { loadDDragon, ddragonFile } from "./ddragon.js";
import { GameModel } from "./model.js";
import { Director, type OpCmd } from "./director.js";
import { LiveClientPoller, postJson, getJson } from "./liveclient.js";
import { FixtureGame, FX_END, FX_EVENTS, type FixtureOptions } from "./fixture.js";
import type { PublicState } from "../shared/types.js";
import { Commentator, CueQueue } from "./commentary.js";
import { BroadcastDuo, type DuoCue } from "../../lol-caster-agent/src/broadcast.js";
import { ChatCompletionsGenerator } from "../../lol-caster-agent/src/orchestrator.js";
import { jsonEvents, riotEvents, vlmEvents } from "../../lol-caster-agent/src/event_queue.js";
import { AivisNamed, Tts, TtsChain, WinTts } from "./tts.js";
import { IrodoriTts } from "./irodori.js";
import { CAST_MONITOR_OFF, LOL_PROFILE, judgeRoute, readCastRoute, syncMonitorToCable } from "./castroute.js";
import { probeObsProcess } from "./obsproc.js";
import { HighlightPlanner, ObsReplay, type HighlightCue } from "./highlights.js";
import { CleanReplay } from "./clean-replay.js";
import { ObsLink, programCovered, gameVideoPresent } from "./obs.js";
import { DraftController } from "./draft.js";
import { DraftCastPlanner, type DraftCastStage } from "./draftcast.js";
import { handleDraft } from "./draft-http.js";
import { Autopilot, SCENE_DRAFT, SCENE_POV, SCENE_SPECTATOR, autopilotEnabledByEnv, readConfig as readAutopilotConfig } from "./autopilot.js";
import { CredsFinder, LcuClient, LcuReader } from "./lcu.js";
import { LolWatch, autoOffSecFromEnv, fileHoldStore, lolWatchEnabledByEnv } from "./lolwatch.js";
import { StandbyPlanner, cardHasData, fullHasData, type Rundown, type StandbyView } from "./standby.js";
import { EMPTY_STANDBY, LpStore, StandbyReader, type StandbyData } from "./standbydata.js";
import { StandbyComposer } from "./standbyview.js";
import { standbyLines, standbyCueKey, type SpeechKind } from "./standbycast.js";
import { createTestVoice, type TestVoiceMsg } from "./testvoice.js";
import type { StandbyPublic } from "../shared/types.js";

const args = new Map<string, string>();
for (const a of process.argv.slice(2)) {
  // --key=value 形式のみ
  const m = a.match(/^--([\w-]+)(?:=(.*))?$/);
  if (m) args.set(m[1], m[2] ?? "1");
}
const PORT = Number(args.get("port") ?? process.env.LOLB_PORT ?? 47820);
const SOURCE = (args.get("source") ?? process.env.LOLB_SOURCE ?? "auto") as "auto" | "live" | "fixture";
const manualBroadcast = (process.env.LOLB_MANUAL_BROADCAST === "1" || (PORT === 47820 && SOURCE !== "fixture"));
let broadcastEnabled = !manualBroadcast;
const dd = loadDDragon();
/** バン・ピック画面（/draft）。手入力の台本で進める（v6 H4）。番組の場面「ピック」とは別のページで、OBS では別のブラウザーソースとして重ねる */
const draftCtrl = new DraftController(dd);
const draftCast = new DraftCastPlanner();
const model = new GameModel(dd);
const director = new Director();
/** LoL クライアント（LCU。読むだけ）。autopilot と待機画面で共有する */
const lcuClient = new LcuClient(new CredsFinder());
// 自動実況: 台詞づくり（Program の時刻までの状態だけ）→ 順番待ち → 声の合成 → /caster（OBS の音声トラック CAST）
const commentator = new Commentator();
const cueQ = new CueQueue();
const llmEndpoint = process.env.LOLB_CAST_LLM_ENDPOINT;
const llmModel = process.env.LOLB_CAST_LLM_MODEL;
const duo = new BroadcastDuo(llmEndpoint && llmModel ? new ChatCompletionsGenerator({
  endpoint: llmEndpoint, model: llmModel, key: process.env.LOLB_CAST_LLM_KEY,
  promptDirectory: join(ROOT, "lol-caster-agent", "prompts"),
}) : undefined);
const duoEnabled = process.env.LOLB_CAST_ENGINE !== "legacy";
const irodori = new IrodoriTts();
const tts = new TtsChain(process.env.LOLB_TTS === "voicevox" ? [new Tts()] : process.env.LOLB_TTS === "windows" ? [new WinTts()] : process.env.LOLB_TTS === "irodori" ? [irodori]
    : [irodori, new Tts(), new WinTts()], new AivisNamed());
let castEnabled = process.env.LOLB_CAST !== "0";
const casting = () => broadcastEnabled && castEnabled;
type CastMsg = { id: string; cueId: string; role: string; text: string; audio: string | null; sec: number; voice: string | null; backend?: string; display: string | null; named: boolean; credit: string | null;
  at: number; gen: number; epoch: number; playBy: number; wall: string; caster?: DuoCue["caster"]; critical?: boolean; topicId?: string; replyTo?: string | null; move?: string; basis?: string; synthMs?: number; route: string; pt?: number };
const castLog: CastMsg[] = [];
/** 合成した音。停止の世代（epoch）と「この時刻までに鳴らす」を持ち、過ぎたら 410 で返さない */
const castAudio = new Map<string, { wav: Buffer; epoch: number; playBy: number }>();
const castClients = new Set<http.ServerResponse>();
let castSeq = 0, speaking = false;
/** 停止の世代。リプレイ→生・緊急の生・試合の切替・声の経路の遮断・実況の停止で 1 増やし、それより前の音を全部無効にする */
let audioEpoch = 1;
let castAbort = new AbortController();
let pendingSynth: { cue: DuoCue; aborter: AbortController } | undefined;
let obsProgramScene: string | null = null;
/** 声の経路（本人の耳へ返らないか）。安全と分かるまで声は出さず字幕にする */
let castRoute = judgeRoute(null);
const castStops: { wall: string; epoch: number; why: string }[] = [];
function stopCast(why: string, keepQueued = false) {
  audioEpoch++;
  nowPlaying = null;
  castAbort.abort(); castAbort = new AbortController();
  if (keepQueued) cueQ.busyUntilMono = 0;
  else cueQ.clear();
  for (const [k, v] of castAudio) if (v.epoch < audioEpoch) castAudio.delete(k);
  castStops.push({ wall: new Date().toISOString(), epoch: audioEpoch, why }); if (castStops.length > 30) castStops.shift();
  const data = `event: stop\ndata: ${JSON.stringify({ epoch: audioEpoch, why })}\n\n`;
  for (const c of castClients) c.write(data);
}
/** いま鳴っている台詞（割り込みの判定用） */
let nowPlaying: { id: string; cue: DuoCue; startedMono: number; untilMono: number } | null = null;
const castCuts: { wall: string; cut: string; why: string }[] = [];
/** 声を送ってから、聞こえ始めるまでの遅れ（実測 0.9〜1.3 秒: 取得と復号。余裕を足して1.3秒）。割り込みの「1.5秒は聞かせてから切る」の数え始めに足す（足さないと、聞こえて0.7秒で切れた） */
const PLAY_LATENCY_MS = 1300;
const eventCall = (cue: DuoCue) => cue.role === "pbp" && cue.move === "call" && !cue.replyTo && cue.priority >= 6;
const castVoiceOk = () => castRoute.state === "ok" || castRoute.state === "test";
async function speakLoop() {
  if (!casting() || draftOnProgram()) return;
  const pt = programTime();
  if (pt == null || (duoEnabled && (model.generation !== lastGen || current?.stale || current?.clock?.paused))) return;
  // 実況の割り込み: 解説・静かな時間の話（優先度5以下）の最中に、キルなど優先度6以上の実況が来たら、今の声を短く切って実況を先に読む
  const mono = performance.now();
  const critical = duoEnabled && cueQ.hasCritical(pt, model.generation);
  const urgent = duoEnabled && cueQ.urgent(pt, model.generation, 6);
  if ((critical || urgent) && pendingSynth && !eventCall(pendingSynth.cue) && !pendingSynth.cue.critical && !pendingSynth.aborter.signal.aborted) {
    duo.onCut(pendingSynth.cue, true);
    pendingSynth.aborter.abort();
  }
  const heardMs = nowPlaying ? mono - nowPlaying.startedMono - PLAY_LATENCY_MS : 0;
  // 順番待ちから取り出して合成中の実況（先行合成）は、順番待ちに残っていないので shouldInterrupt には映らない。同じ規則で、鳴っている解説を切る
  const pendingEvent = pendingSynth && eventCall(pendingSynth.cue) && !pendingSynth.aborter.signal.aborted ? pendingSynth.cue.priority : -1;
  if (nowPlaying && mono < nowPlaying.untilMono && ((critical && nowPlaying.cue.role === "color")
    || cueQ.shouldInterrupt(pt, model.generation, nowPlaying.cue.priority, heardMs, nowPlaying.cue.role)
    || (pendingEvent >= 0 && pendingSynth!.cue !== nowPlaying.cue && cueQ.interruptedBy(pendingEvent, nowPlaying.cue.priority, heardMs, nowPlaying.cue.role)))) {
    const data = `event: cut\ndata: ${JSON.stringify({ id: nowPlaying.id, epoch: audioEpoch })}\n\n`;
    for (const c of castClients) c.write(data);
    castCuts.push({ wall: new Date().toISOString(), cut: nowPlaying.id, why: critical ? "critical" : "urgent-call" }); if (castCuts.length > 30) castCuts.shift();
    if (duoEnabled && critical) duo.onCut(nowPlaying.cue);
    nowPlaying = null;
    cueQ.busyUntilMono = mono + 120;
  }
  if (speaking) return;
  const prefetch = duoEnabled && castVoiceOk();
  let l: DuoCue | undefined | null = cueQ.next(pt, model.generation, mono, prefetch, duoEnabled ? duo.requiredRole() : undefined);
  const busySec = Math.max(0, (cueQ.busyUntilMono - mono) / 1000);
  if (!l && duoEnabled && (busySec === 0 || (prefetch && busySec <= 3 && cueQ.size === 0))) {
    l = duo.idle(pt, prefetch ? 5 : 0);
  }
  if (!l && process.env.LOLB_CUE_DEBUG === "1" && cueQ.size && Math.floor(pt) !== (globalThis as any).__dbgT) {
    (globalThis as any).__dbgT = Math.floor(pt);
    console.log(`[next-null] pt=${pt.toFixed(1)} gen=${model.generation} busy=${Math.round(cueQ.busyUntilMono - performance.now())} last=${(cueQ as any).lastId} q=` + JSON.stringify((cueQ as any).q.map((x: any) => [x.id, x.role, x.priority, x.generation, x.notBefore?.toFixed?.(1), x.replyTo, x.expiresAt.toFixed(1)])));
  }
  if (!l) return;
  speaking = true;
  if (process.env.LOLB_CUE_DEBUG === "1") console.log(`[take] ${l.id} pt=${pt.toFixed(1)}`);
  const epoch = audioEpoch;
  const aborter = new AbortController();
  pendingSynth = { cue: l, aborter };
  const signal = AbortSignal.any([castAbort.signal, aborter.signal]);
  const drop = (cue: DuoCue) => { if (epoch === audioEpoch && cue.generation === model.generation) cueQ.drop(cue.id); };
  try {
    // 期限から合成の待ち時間を配る（期限を過ぎてまで待たない）。経路が安全でなければ声を作らず字幕だけ
    const expiresAt = l.expiresAt;
    const budgetMs = (time: number) => Math.max(0, Math.min(6000, (expiresAt - time) * 1000 - 300));
    const voiceOk = castVoiceOk();
    if (budgetMs(pt) < 250) { drop(l); return; }
    if (duoEnabled && !l.id.startsWith("duo:watch:")) l = await duo.refine(l, signal);
    const synthAt = programTime();
    if (signal.aborted || synthAt == null || synthAt >= l.expiresAt) { drop(l); return; }
    const budget = budgetMs(synthAt);
    const s = voiceOk && budget >= 250 ? await tts.synth(l.speech ?? l.text, l.role, { budgetMs: budget, signal, priority: l.priority }) : null;
    if (process.env.LOLB_CUE_DEBUG === "1") console.log(`[speak] ${l.id} budget=${budget} voiceOk=${voiceOk} got=${s ? s.backend + " " + s.sec.toFixed(2) + "s " + s.synthMs + "ms" : "null " + JSON.stringify(tts.errors())}`);
    // 先行合成の WAV は前の声が終わるまで出さない。割り込みで待ち時間が変わる。
    while (!signal.aborted && performance.now() < cueQ.busyUntilMono) {
      await sleep(Math.min(50, Math.max(1, cueQ.busyUntilMono - performance.now())), undefined, { signal });
    }
    // 合成を待つ間に試合が変わった・停止の合図が出た・期限が過ぎた台詞は読まない
    const pt2 = programTime();
    if (signal.aborted || l.generation !== model.generation || epoch !== audioEpoch || pt2 == null || pt2 > l.expiresAt
      || (duoEnabled && (current?.stale || current?.clock?.paused || (!l.critical && !eventCall(l) && cueQ.hasCritical(pt2, model.generation))))) { drop(l); return; }
    const id = `c${++castSeq}`;
    const playBy = Date.now() + Math.max(0, (l.expiresAt - pt2) * 1000);
    if (s) { castAudio.set(id, { wav: s.wav, epoch, playBy }); if (castAudio.size > 24) castAudio.delete(castAudio.keys().next().value!); }
    const msg: CastMsg = { id, cueId: l.id, role: l.role, text: l.text, audio: s ? `/cast/audio/${id}.wav` : null, sec: s?.sec ?? 0, voice: s?.voice.label ?? null, backend: s?.backend, display: s?.display ?? null, named: s?.named ?? false, credit: s?.credit ?? null,
      at: l.at, gen: l.generation, epoch, playBy, wall: new Date().toISOString(), topicId: l.topicId, replyTo: l.replyTo ?? null, move: l.move, basis: l.basis, synthMs: s?.synthMs, route: castRoute.state, pt: Math.round(pt2 * 100) / 100, caster: l.caster, critical: l.critical };
    castLog.push(msg); if (castLog.length > 200) castLog.shift();
    const data = `data: ${JSON.stringify(msg)}\n\n`;
    for (const c of castClients) c.write(data);
    // 次の台詞まで: 読み終わり＋交代の間（同じ役なら 0.15 秒、交代なら 0.35 秒。v8 V4 の 0.2〜0.7 秒の範囲）
    const gap = cueQ.lastRole && cueQ.lastRole !== l.role ? 350 : 150;
    cueQ.lastRole = l.role;
    const startedMono = performance.now();
    const holdSec = s?.sec ?? (voiceOk ? 0 : Math.min(4, l.text.length * 0.11));
    cueQ.busyUntilMono = startedMono + holdSec * 1000 + gap;
    nowPlaying = s ? { id, cue: l, startedMono, untilMono: cueQ.busyUntilMono - gap } : null;
    if (duoEnabled) duo.played(l, pt2 + (cueQ.busyUntilMono - startedMono) / 1000);
  } catch (e: any) {
    if (process.env.LOLB_CUE_DEBUG === "1") console.log("[speak]", l?.id, e?.message);
    if (l) drop(l);
  } finally {
    pendingSynth = undefined;
    speaking = false;
    const now = programTime();
    if (duoEnabled && now != null && cueQ.urgent(now, model.generation, 6)) queueMicrotask(() => void speakLoop());
  }
}
setInterval(() => { void speakLoop(); }, 100);

// OBS が別の経路に切り替わったら、検証中も声を止める。
let routeRevision = 0;
let refreshBrowserSources = manualBroadcast;
function invalidateRoute() {
  routeRevision++;
  if (castVoiceOk() && castRoute.state !== "test") stopCast("route-changed");
  castRoute = judgeRoute(null);
}
async function refreshRoute() {
  const revision = ++routeRevision;
  const obs = obsLink.obs;
  const next = obs ? await Promise.race([readCastRoute(obs), sleep(2500).then(() => judgeRoute(null))]) : judgeRoute(null);
  if (revision !== routeRevision || obs !== obsLink.obs) return;
  const wasOk = castVoiceOk();
  castRoute = next;
  if (wasOk && !castVoiceOk()) stopCast(`route:${next.state}`);
  if (obs && broadcastEnabled && refreshBrowserSources && next.state === "ok") {
    // 注（11/25 の調査・原因は推定）: OBS のログに出る「Identifier 'obsCSS' has already been declared」は、obs-browser が「カスタム CSS」を注入するスクリプト（const obsCSS）が
    // 同じページで二度走ったときのもの。ページの読み込み中に再読み込みが重なったことが引き金と推定（この refreshnocache は候補の一つ。呼び出しは記録していないので未証明）。
    // 表示への影響は無い見込み: 各ページ（hud.css・caster.html・standby-bgm.html）が同じ CSS（透明・margin 0・overflow hidden）を自分で持つ。
    refreshBrowserSources = false;
    for (const inputName of ["CASTER", "HUD", "BGM"]) {
      if (!broadcastEnabled || obs !== obsLink.obs) break;
      try {
        const input = await obs.call("GetInputSettings", { inputName });
        if (broadcastEnabled && obs === obsLink.obs && input.inputKind === "browser_source" &&
            String(input.inputSettings.url).startsWith(`http://127.0.0.1:${PORT}/`)) {
          await obs.call("PressInputPropertiesButton", { inputName, propertyName: "refreshnocache" });
        }
      } catch { /* このコレクションに無いソースは飛ばす */ }
    }
  }
}
setInterval(() => { void obsLink.ensure().then(refreshRoute); }, 5_000);

// 自動ハイライト: 大事な場面のあと、OBS のリプレイバッファーから場面の少し前を流して元のシーンへ戻す（実機のときだけ。模擬では ?fixture 許可時のみ）
let hlEnabled = process.env.LOLB_HIGHLIGHTS !== "0";
let hlInFixture = false;
// リプレイは最後のキルの約17秒後に入り、全体は30〜36秒（ゲーム映像 25.6〜27.7秒）。
// 窓は「最初の出来事の約9秒前〜最後の出来事の約3.5秒後」（上限 HL_LEN_SEC）。OBS のリプレイバッファー（プロファイル LoL JP Broadcast の RecRBTime。既定 40 秒。変更は OBS を閉じたときだけ可能。実行時に OBS から読む）に収める。
const HL_QUIET_SEC = Number(process.env.LOLB_HL_QUIET_SEC ?? 17), HL_LEN_SEC = Number(process.env.LOLB_HL_LEN_SEC ?? 36);
const HL_BUFFER_SEC = Number(process.env.LOLB_HL_BUFFER_SEC ?? 0); // 0 = OBS のプロファイルから読む（読めなければ 40 秒とみなす）
const HL_MIN_SEC = Number(process.env.LOLB_HL_MIN_SEC ?? 0); // 0 = 短い場面に助走を足さない（足すなら 20 など）
// 本人視点（POV）は別の待ち・助走・余韻（highlights.ts の HL_POV_*）。試すときは環境変数で上書きできる
const envSec = (k: string) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? n : undefined; };
const planner = new HighlightPlanner({ quietSec: HL_QUIET_SEC, lenSec: HL_LEN_SEC, bufferSec: HL_BUFFER_SEC > 0 ? HL_BUFFER_SEC : 40, minLenSec: HL_MIN_SEC > 0 ? HL_MIN_SEC : undefined,
  povQuietSec: envSec("LOLB_HL_POV_QUIET_SEC"), povLeadSec: envSec("LOLB_HL_POV_LEAD_SEC"), povTailSec: envSec("LOLB_HL_POV_TAIL_SEC") });
// HUD のリプレイ入り（1.2秒・暗くなりきるのは 0.30 秒後から 0.86 秒後まで）と戻り（1.0秒・0.25〜0.80 秒）。映像の切り替えは、覆いの中（hud.js の REPLAY_IN / REPLAY_OUT の cut × sec）に合わせる。
// OBS の場面の切り替えは「フェード 300ms」なので、切り替えてから 0.4 秒ほどは下の映像が混ざる。覆いが開くまでにその分を残す
const replay = new ObsReplay(null, undefined, undefined, Number(process.env.LOLB_STINGER_CUT_MS ?? 430), Number(process.env.LOLB_STINGER_CUT_BACK_MS ?? 360));
// ゲーム映像だけのリプレイ（Source Record プラグイン。使えなければ標準のバッファーへ戻す）。LOLB_CLEAN_REPLAY=0 で切る
if (process.env.LOLB_CLEAN_REPLAY !== "0") replay.setClean(new CleanReplay({ source: process.env.LOLB_CLEAN_SOURCE ?? "GAME_LIVE", dir: process.env.LOLB_CLEAN_REPLAY_DIR ?? join(ROOT, "evidence", "obs-rec", "clean-replay"),
  keepGames: Number(process.env.LOLB_CLEAN_KEEP_GAMES ?? 3) || 3 }));
const obsLink = new ObsLink((o) => {
  replay.setObs(o as any);
  if (o && broadcastEnabled && hlEnabled) void replay.check(inGame());
  // プロファイルを切り替えたら、声の経路をすぐ確かめ直す（モニター先が変わる）
  obsProgramScene = null;
  if (manualBroadcast) refreshBrowserSources = true;
  invalidateRoute();
  if (o) {
    const setScene = (name: string) => {
      if (obsLink.obs !== o || name === obsProgramScene) return;
      const draftChanged = (obsProgramScene === SCENE_DRAFT) !== (name === SCENE_DRAFT);
      obsProgramScene = name;
      if (draftChanged) stopCast(name === SCENE_DRAFT ? "draft-enter" : "draft-exit", name !== SCENE_DRAFT);
    };
    o.on("CurrentProgramSceneChanged", ({ sceneName }) => setScene(sceneName));
    void o.call("GetCurrentProgramScene").then(({ currentProgramSceneName }) => {
      if (obsProgramScene == null) setScene(currentProgramSceneName);
    }).catch(() => {});
    const changedRoute = () => { invalidateRoute(); void refreshRoute(); };
    o.on("CurrentProfileChanging", invalidateRoute);
    o.on("CurrentProfileChanged", changedRoute);
    o.on("CurrentSceneCollectionChanging", invalidateRoute);
    o.on("CurrentSceneCollectionChanged", changedRoute);
    for (const event of ["InputSettingsChanged", "InputAudioTracksChanged"] as const) {
      o.on(event, ({ inputName }) => {
        if (inputName === "CASTER" || inputName === "BGM") changedRoute();
      });
    }
    o.on("InputAudioMonitorTypeChanged", ({ inputName, monitorType }) => {
      if (inputName === "CASTER" || inputName === "BGM") {
        if (monitorType !== CAST_MONITOR_OFF) invalidateRoute();
        void refreshRoute();
      }
    });
  }
  void refreshRoute();
});
/** 試合の映像が出ているか（リプレイバッファーは試合中だけ動かす） */
let noGameSince = performance.now();
function inGame() { return hlActive() && programTime() != null; }
const hlLog: { wall: string; at: number; reason: string; ok: boolean | null; why?: string }[] = [];
// 止めている間は OBS に触らない（リプレイバッファーも開始しない）
setInterval(() => {
  if (!broadcastEnabled || !hlEnabled) return;
  void obsLink.ensure();
  if (!obsLink.obs || replay.state.playing) return;
  if (inGame()) { noGameSince = performance.now(); void replay.check(true); }
  else if (performance.now() - noGameSince > 60_000) void replay.stopIfOurs(); // 試合が終わって1分たったら、こちらで開始した分を止める
}, 5_000);
if (broadcastEnabled && hlEnabled) void obsLink.ensure();
function hlActive() { return broadcastEnabled && hlEnabled && (!usingFixture || hlInFixture); }
function replayCanStart() {
  return inGame() && !director.locked && !director.holding && (director.scene.name === "live" || director.scene.name === "objective");
}
function highlightTick(pt: number | null, state: PublicState) {
  // 番組の場面がリプレイ以外へ移った（新しい交戦・決着・操作）なら、OBS もすぐ元へ戻す
  if (replay.state.playing && !["replay", "split-replay"].includes(director.scene.name) && hlStarted) void replay.abort(`scene:${director.scene.name}`);
  if (!hlActive() || !replay.state.ready || replay.busy || director.locked || director.holding) return;
  const kills = model.lastNotices.filter((n) => n.kind === "kill" && pt != null && n.at <= pt);
  const lastKillAt = kills.length ? Math.max(...kills.map((n) => n.at)) : null;
  // 本人視点（練習・ボット戦を含む）では単独キルも見どころとして流す。間隔は planner の cooldown が守る
  const personal = state.mode === "pov";
  if (!(HL_BUFFER_SEC > 0)) planner.setBuffer(replay.state.bufferSec);
  const cue = planner.observe(model.lastNotices, pt, director.scene.name, model.generation, lastKillAt, personal);
  if (!cue || pt == null) return;
  void playHighlight(pt, cue.back, cue.len, cue.reason, cue.at, cue.lastAt, cue.clipped, cue);
}
const HL_LOG_FILE = process.env.LOLB_HL_LOG ?? join(ROOT, "evidence", "runs", "highlight-log.jsonl");
function playHighlight(pt: number, back: number, len: number, reason: string, at = pt - back, lastAt = at, clipped = false, cue?: HighlightCue) {
  const generation = model.generation;
  const rec: { wall: string; at: number; reason: string; ok: boolean | null; why?: string; [k: string]: unknown } = { wall: new Date().toISOString(), at, lastAt, reason, role: cue?.role ?? null, localId: model.lastNotices.find((n) => n.localId)?.localId ?? null, planned: { decidedAt: pt, back: +back.toFixed(2), len: +len.toFixed(2), clipped }, ok: null };
  hlLog.push(rec as any); if (hlLog.length > 30) hlLog.shift();
  hlStarted = false;
  let startedWall = 0;
  return replay.play(back, len, (actualBack, latency) => {
    hlStarted = true; startedWall = Date.now();
    director.sources.replay = true;
    // protect: 生の側の新しい交戦・映像の途切れで中断しない。slackMs: 切り替え・頭出し・手前のキーフレームの余裕（止めるのは ObsReplay）
    director.input({ t: "op", cmd: "replay", arg: { gameTime: Math.max(0, pt + latency - actualBack), durationSec: len, protect: true, slackMs: 8000 } }, programTime());
  }, (why) => { rec.why = why; hlEnd(why); }, {
    stillValid: () => generation === model.generation && replayCanStart(),
    liveScenes: usingFixture && hlInFixture ? undefined : [SCENE_POV, SCENE_SPECTATOR],
    compensateSaveLatency: true,
  }).then((ok) => {
    rec.ok = ok;
    if (!ok && (!rec.why || rec.why === "error")) rec.why = replay.state.lastError ?? rec.why;
    // 映像に切り替わる前に止まった（保存の失敗・場面の変化）なら、間隔（75 秒）を使ったことにしない（11/27: 中断が2回続き、本人のキル2つが流れなかった）
    if (!ok && !startedWall && cue) planner.release(cue);
    // 打ち切られた原因をあとから読めるように、番組の場面の移り変わり（理由つき）と流れた長さをファイルに残す（11/25 の「6秒で切れた」は記録が無く原因を特定できなかった）
    const nowMono = performance.now();
    rec.playedSec = startedWall ? +((Date.now() - startedWall) / 1000).toFixed(2) : 0;
    // file は今回保存したもの（前回の lastFile を書くと、中断した回に別のファイル名が残った）
    rec.seek = replay.state.lastSeek; rec.file = replay.state.savedFile ?? null; rec.saveLatencySec = replay.state.saveLatencySec; rec.route = replay.state.route; rec.cleanError = replay.state.cleanError;
    rec.sceneTail = director.log.slice(-8).map((l) => ({ agoSec: +((nowMono - l.mono) / 1000).toFixed(1), from: l.from, to: l.to, why: l.why }));
    try { mkdirSync(dirname(HL_LOG_FILE), { recursive: true }); appendFileSync(HL_LOG_FILE, JSON.stringify({ ...rec, port: PORT, fixture: usingFixture }) + "\n"); } catch { /* 記録できなくても放送は続ける */ }
  });
}
let hlStarted = false;
function hlEnd(_why: string) {
  hlStarted = false;
  if (director.scene.name === "replay" || director.scene.name === "split-replay") director.input({ t: "op", cmd: "replay-end" }, programTime());
}

// ---------- 入力源 ----------
let fixture: FixtureGame | null = null;
let fxClock = { t: Number(args.get("fx-start") ?? 0), speed: Number(args.get("fx-speed") ?? 1), lastMono: performance.now(), paused: false };
let fxApiLead = 0; // 模擬: API が映像より先行する秒数（負例試験用）
const poller = new LiveClientPoller((f) => model.ingest(f));
let usingFixture = SOURCE === "fixture";
const CAPTURE_LATENCY_SEC = Number(process.env.LOLB_CAPTURE_LATENCY ?? 0.05);

function startFixture(spectator: boolean, layout: "broadcast" | "pov", drop?: FixtureOptions["drop"]) {
  usingFixture = true;
  poller.stop();
  fixture = new FixtureGame({ spectator, activeName: spectator ? null : "BlueMid#FX", drop });
  model.newGeneration("fixture-start");
  model.mode = spectator ? "spectator" : "pov";
  model.layout = layout;
  director.input({ t: "newGeneration" }, null);
  // 模擬では場面の描画を確かめるためだけに入力ありとみなす（実映像の切替の合格には数えない）
  director.sources = { replay: true, ally: true };
}
function startLive() {
  usingFixture = false;
  fixture = null;
  hlInFixture = false;
  director.sources = { replay: replay.state.ready, ally: false };
  model.newGeneration("live-start");
  model.mode = "idle";
  if (broadcastEnabled) poller.start();
}
if (usingFixture) startFixture(args.get("fx-mode") !== "pov", args.get("fx-mode") === "pov" ? "pov" : "broadcast");
else { model.mode = "idle"; if (broadcastEnabled) poller.start(); }

/** Program に出ているゲーム時刻。fixture では模擬映像の時計、実機では API 時計から取り込み遅延を引いた値。 */
function programTime(now = performance.now()): number | null {
  if (usingFixture) return fxClock.t;
  const t = poller.apiGameTime(now);
  return t == null ? null : Math.max(0, t - CAPTURE_LATENCY_SEC);
}

const DIRECTOR_OPS = new Set<string>(["waiting", "intro", "picks", "live", "fight", "replay", "split-live", "split-replay", "stats", "desk", "emergency-live", "lock", "unlock", "replay-end"]);
let lastEventCount = 0;
let lastGen = -1;
function tick() {
  const now = performance.now();
  if (usingFixture && fixture) {
    if (!fxClock.paused) fxClock.t = Math.min(FX_END + 40, fxClock.t + ((now - fxClock.lastMono) / 1000) * fxClock.speed);
    fxClock.lastMono = now;
    for (const f of fixture.frames(fxClock.t + fxApiLead, now)) {
      f.gameTimeHi = fxClock.t + fxApiLead;
      model.ingest(f);
    }
  } else if (!usingFixture) {
    const sp = poller.status.spectator;
    if (sp != null && sp !== lastSpectator) { if (lastSpectator != null && layoutPinned) layoutPinned = false; lastSpectator = sp; }
    if (sp != null) model.mode = sp ? "spectator" : "pov";
    if (sp != null && model.layout !== (sp ? "broadcast" : "pov") && !layoutPinned) model.layout = sp ? "broadcast" : "pov";
  }
  const pt = programTime(now);
  if (model.generation !== lastGen) {
    lastGen = model.generation;
    // 途中参加: 既に起きた出来事を進行・実況に流さない（現在値から始める）
    lastEventCount = usingFixture && pt != null ? FX_EVENTS.filter((e) => e[0] <= pt).length : 0;
    seenNotice.clear();
    stopCast("new-generation");
    cueQ.reset();
    duo.reset(pt ?? 0);
    director.input({ t: "newGeneration" }, pt);
    // 途中参加でも、試合が既に終わっていれば決着保護に入る（過去の交戦は流さないが終了は流す）
    if (usingFixture && pt != null && FX_EVENTS.some((e) => e[1] === "GameEnd" && e[0] <= pt)) director.input({ t: "gameEnd", gameTime: FX_END }, pt);
  }
  director.input({ t: "video", ok: pt != null }, pt);
  // 映像に出た出来事だけを進行に使う
  { const dv = draftCtrl.publicView(); const ic = (side: "blue" | "red") => dv.bans[side].filter((b) => b.state === "locked" && b.champ).map((b) => b.champ!.img); const bb = { blue: ic("blue"), red: ic("red") }; model.bansView = bb.blue.length || bb.red.length ? bb : null; }
  const st = model.build(pt, director.scene, now);
  const evs = pt == null ? [] : (usingFixture ? FX_EVENTS.filter((e) => e[0] <= pt).map((e) => ({ EventName: e[1], EventTime: e[0] })) : []);
  if (usingFixture && evs.length > lastEventCount) {
    for (const e of evs.slice(lastEventCount)) {
      if (e.EventName === "ChampionKill") director.input({ t: "kill", gameTime: e.EventTime }, pt);
      if (["BaronKill", "DragonKill"].includes(e.EventName)) director.input({ t: "objective", gameTime: e.EventTime }, pt);
      if (e.EventName === "GameEnd") director.input({ t: "gameEnd", gameTime: e.EventTime }, pt);
    }
    lastEventCount = evs.length;
  }
  if (!usingFixture && st.notices.length) {
    for (const n of st.notices) if (!seenNotice.has(n.id)) {
      seenNotice.add(n.id);
      if (pt != null && pt - n.at > 3) continue; // 途中参加で見えた過去の出来事は進行に使わない
      if (n.kind === "kill") director.input({ t: "kill", gameTime: n.at }, pt);
      if (n.kind === "baron" || n.kind === "dragon") director.input({ t: "objective", gameTime: n.at }, pt);
    }
  }
  if (!usingFixture && model.gameEndAt != null && pt != null && pt >= model.gameEndAt) director.input({ t: "gameEnd", gameTime: model.gameEndAt }, pt);
  director.tick(pt);
  // リプレイから出た・緊急で生へ戻った: 当時の話の続きと鳴っている声を止める（古い音を復活させない）
  const sceneNow = director.scene.name;
  if (lastSceneName && (lastSceneName === "replay" || lastSceneName === "split-replay") && sceneNow !== "replay" && sceneNow !== "split-replay") stopCast(`replay-exit:${sceneNow}`);
  const prevScene = lastSceneName;
  lastSceneName = sceneNow;
  const fin = model.build(pt, director.scene, now);
  if (prevScene !== sceneNow && (prevScene === "waiting" || sceneNow === "waiting")) standbyScene(sceneNow);
  fin.standby = sceneNow === "waiting" ? standbyPublic() : null;
  publish(fin);
  if (casting()) {
    const ls = commentator.observe(fin, model.lastNotices, pt);
    if (process.env.LOLB_CUE_DEBUG === "1") for (const l of ls) console.log(`[cue] +${l.id} p${l.priority} pt=${pt?.toFixed(1)} exp=${l.expiresAt.toFixed(1)} q=${cueQ.size} busy=${Math.round(cueQ.busyUntilMono - performance.now())} ${l.text.slice(0, 18)}`);
    cueQ.push(duoEnabled && pt != null ? duo.observe(fin, model.lastNotices, pt, ls) : ls);
    if (duoEnabled && pt != null && cueQ.urgent(pt, model.generation, 6)) void speakLoop();
  }
  if (!usingFixture) director.sources.replay = replay.state.ready;
  highlightTick(pt, fin);
}
const seenNotice = new Set<string>();
const leaveLog: any[] = [];
let lastSceneName: string | null = null;
let layoutPinned = false;
let lastSpectator: boolean | null = null;

// ---------- SSE ----------
const clients = new Set<http.ServerResponse>();
let lastJson = "";
let current: PublicState | null = null;
function publish(st: PublicState) {
  st.sim = usingFixture; // 模擬データのあいだは画面に印を出す
  current = st;
  const { seq, ...rest } = st;
  const key = JSON.stringify({ ...rest, clock: st.clock ? { ...st.clock, serverMono: 0, validUntilMono: 0, gameTime: Math.floor(st.clock.gameTime) } : null });
  if (key === lastJson) return;
  lastJson = key;
  const data = `data: ${JSON.stringify(st)}\n\n`;
  for (const c of clients) c.write(data);
}
// 1回の例外で番組を落とさない（実機の想定外の値でもサーバーは生き続け、表示は鮮度切れで「データ停止中」へ移る）
const tickErrors = { count: 0, last: null as string | null, at: null as string | null };
setInterval(() => {
  try { tick(); } catch (e: any) {
    // 失敗した回は最後の値を現在値のまま残さず、鮮度切れの状態を流す
    try { publish(model.build(null, director.scene, performance.now())); } catch {}
    tickErrors.count++;
    const msg = String(e?.message ?? e).slice(0, 200);
    if (msg !== tickErrors.last || tickErrors.count % 600 === 1) console.error(`[tick] ${msg}`);
    tickErrors.last = msg; tickErrors.at = new Date().toISOString();
  }
}, 100);

// ---------- 本人視点の自分のスキル欄のクールダウン（OBS の GAME_LIVE の画素から読む） ----------
// 読むのは「本人視点・注目選手が本人・OBS が本人視点のライブのシーン・リプレイでない」ときだけ（cooldown-gate.ts。使う側 model.ts と同じ関数）。
// 観戦・リプレイ・他の選手の枠・敵味方の欄は読まない。枠に出すだけで、警告・音声・実況には使わない。LOLB_COOLDOWN=0 で止める。
const cdEnabled = process.env.LOLB_COOLDOWN !== "0";
const cdDecoder = new WorkerDecoder();
// 取得の形式。既定は BMP（無圧縮）。PNG は OBS 側の圧縮が重く（実測 p95 約1秒・実戦で約2秒）、BMP は p95 約0.2秒。JPG は文字の縁が崩れるので使わない。
// OBS が BMP を断ったとき（旧い OBS: 要求エラー 400）だけ PNG へ戻す。LOLB_COOLDOWN_FMT=png で最初から PNG。
let cdFmt: "bmp" | "png" = process.env.LOLB_COOLDOWN_FMT === "png" ? "png" : "bmp";
const cdReader = new CooldownReader({
  allowed: () => cooldownCaptureAllowed({
    mode: model.mode, focusIsLocal: model.cooldownFocusLocal, sceneName: director.scene.name,
    enabled: cdEnabled, broadcastEnabled, obsConnected: !!obsLink.obs, obsProgramScene, povScene: SCENE_POV,
    hasClock: programTime() != null, replayPlaying: replay.state.playing, usingFixture, fixtureAllowed: process.env.LOLB_COOLDOWN_FIXTURE === "1",
  }),
  shoot: async () => {
    const o = obsLink.obs; if (!o) throw new Error("OBS 未接続");
    // 1920x1080 の BMP（既定。上の cdFmt）。OBS 側の取得が3秒を超えたらその回は捨てる（次の回は前の回が終わってから）
    let to: NodeJS.Timeout | undefined;
    try {
      const shot = await Promise.race([
        o.call("GetSourceScreenshot", { sourceName: "GAME_LIVE", imageFormat: cdFmt, imageWidth: 1920, imageHeight: 1080 }),
        new Promise<never>((_, rej) => { to = setTimeout(() => rej(new Error("GetSourceScreenshot が3秒で返らない")), 3000); }),
      ]);
      return String((shot as any).imageData ?? "");
    } catch (e: any) {
      if (cdFmt === "bmp" && e?.code === 400) { cdFmt = "png"; console.log("[cooldown] この OBS は BMP を返せない（要求エラー 400）。PNG へ戻す"); }
      throw e;
    } finally { clearTimeout(to); }
  },
  // 応答が返った時点のゲーム時刻（映像より先の時刻にしない）。模擬では模擬の時計
  gameTime: () => usingFixture ? fxClock.t : poller.apiGameTime(),
  decode: cdDecoder.decode,
  onFrame: (f) => model.ingest(f),
  generation: () => model.generation,
  captureDir: process.env.LOLB_COOLDOWN_CAPTURE === "0" ? null : (process.env.LOLB_COOLDOWN_LIVE_DIR ?? join(ROOT, "evidence", "cooldown", "live")),
  baseMs: Number(process.env.LOLB_COOLDOWN_MS ?? 500),
  log: (m) => console.log(m),
});
if (cdEnabled) cdReader.start();
const loopDelay = monitorEventLoopDelay({ resolution: 10 }); loopDelay.enable();

// 1秒ごとの心拍。届かなくなったらオーバーレイは「データ更新待ち」に切り替える
setInterval(() => { for (const c of clients) c.write(`event: hb\ndata: ${Date.now()}\n\n`); }, 1000);
process.on("uncaughtException", (e) => { console.error("[uncaught]", String((e as any)?.stack ?? e).slice(0, 400)); });
process.on("unhandledRejection", (e) => { console.error("[unhandled]", String((e as any)?.stack ?? e).slice(0, 400)); });

// ---------- HTTP ----------
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ttf": "font/ttf", ".woff2": "font/woff2", ".json": "application/json", ".wav": "audio/wav" };

async function serveFile(res: http.ServerResponse, p: string) {
  // ディレクトリや読めないファイルで Node ごと落ちないようにする（GET 1回で番組が止まるのを防ぐ）
  let isFile = false; try { isFile = statSync(p).isFile(); } catch {}
  if (!isFile) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": MIME[extname(p)] ?? "application/octet-stream", "cache-control": "no-cache" });
  createReadStream(p).on("error", () => res.destroy()).pipe(res);
}

async function body(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const p = url.pathname;
  // 同じPCのブラウザー以外からのフォーム送信を防ぐ（Origin が他サイトなら拒否）
  const origin = req.headers.origin;
  if (req.method === "POST" && origin && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) { res.writeHead(403).end(); return; }
  try {
    if (p === "/" ) { res.writeHead(302, { location: "/control" }).end(); return; }
    if (p === "/overlay" || p === "/overlay/") return serveFile(res, join(ROOT, "overlay", "index.html"));
    if (p === "/control" || p === "/control/") return serveFile(res, join(ROOT, "control", "index.html"));
    if (p.startsWith("/overlay/") || p.startsWith("/control/")) {
      const safe = normalize(p).replace(/^([/\\])+/, "");
      if (safe.includes("..")) { res.writeHead(400).end(); return; }
      return serveFile(res, join(ROOT, safe));
    }
    if (p.startsWith("/ddragon/")) {
      const [, , ver, sub, file] = p.split("/");
      const f = ddragonFile(ver, sub, decodeURIComponent(file ?? ""));
      if (!f) { res.writeHead(404).end(); return; }
      return serveFile(res, f);
    }
    if (p.startsWith("/ddragon-loading/")) {
      const file = decodeURIComponent(p.split("/")[2] ?? "").replace(/[^\w.]/g, "");
      const dir = join(ROOT, "cache", "ddragon", "loading");
      const dest = join(dir, file);
      if (!existsSync(dest)) {
        await mkdir(dir, { recursive: true });
        const r = await fetch(`https://ddragon.leagueoflegends.com/cdn/img/champion/loading/${file}`);
        if (!r.ok) { res.writeHead(404).end(); return; }
        await writeFile(dest, Buffer.from(await r.arrayBuffer()));
      }
      return serveFile(res, dest);
    }
    if (p.startsWith("/ddragon-centered/")) {
      // 待機画面のチャンピオンの絵（Data Dragon の centered。Riot の公開素材）。初回だけ CDN から取って cache/ に置く
      const file = decodeURIComponent(p.split("/")[2] ?? "").replace(/[^\w.]/g, "");
      if (!/^\w+_\d+\.jpg$/.test(file)) { res.writeHead(400).end(); return; }
      const dir = join(ROOT, "cache", "ddragon", "centered");
      const dest = join(dir, file);
      if (!existsSync(dest)) {
        await mkdir(dir, { recursive: true });
        const r = await fetch(`https://ddragon.leagueoflegends.com/cdn/img/champion/centered/${file}`);
        if (!r.ok) { res.writeHead(404).end(); return; }
        await writeFile(dest, Buffer.from(await r.arrayBuffer()));
      }
      return serveFile(res, dest);
    }
    if (p === "/standby/clip") {
      // 直前の試合のハイライト（今の OBS のリプレイ保存だけ。パスは受け取らない）。動画の窓が途中から読めるよう Range に答える
      const f = clipFile();
      if (!f) { res.writeHead(404).end(); return; }
      const size = statSync(f).size;
      const type = extname(f).toLowerCase() === ".webm" ? "video/webm" : "video/mp4";
      const m = String(req.headers.range ?? "").match(/^bytes=(\d*)-(\d*)$/);
      if (m && (m[1] || m[2])) {
        const a = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), b = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
        if (a > b || a >= size) { res.writeHead(416, { "content-range": `bytes */${size}` }).end(); return; }
        res.writeHead(206, { "content-type": type, "content-range": `bytes ${a}-${b}/${size}`, "accept-ranges": "bytes", "content-length": b - a + 1, "cache-control": "no-cache" });
        createReadStream(f, { start: a, end: b }).on("error", () => res.destroy()).pipe(res);
        return;
      }
      res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size, "cache-control": "no-cache" });
      createReadStream(f).on("error", () => res.destroy()).pipe(res);
      return;
    }
    if (p === "/api/bgm-now" && req.method === "POST") {
      // 待機の BGM のページ（OBS の別のブラウザーソース）が、いま流している曲を知らせる。下の帯の「♪ 曲名」に使う
      const b = await body(req);
      sbBgmNow = typeof b.title === "string" && b.title ? { title: b.title.slice(0, 60), artist: String(b.artist ?? "").slice(0, 40) } : null;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (p === "/api/standby") {
      if (req.method === "POST") {
        // 検証用: 待機の時計を offset 秒から始め直す・データを読み直す。操作画面の手動の「待機」は /api/op の waiting
        const b = await body(req);
        if (b.reset === true) { sbT0 = Date.now(); sbOffset = Number(b.offset ?? 0) || 0; sbSession++; sbPlanner.reset(0); sbSpoken.clear(); sbCache = null; }
        if (b.invalidate === true) { standbyReader.invalidate(); await readStandby(); }
      }
      // 待機のあいだは今の状態で組み直して返す（直前の tick の控えだと、ピックに入った直後の BGM の止まりを取り逃す）
      if (director.scene.name === "waiting") standbyPublic();
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify({
        scene: director.scene.name, t: sbT(), period: sbPlanner.period, view: sbLastView, phase: sbPhase, pickPhase: sbPickPhase(),
        data: { connected: sbData.connected, error: sbData.error, at: sbData.at, today: sbData.today.length, last: !!sbData.last, rank: !!sbData.rank, lpTrail: sbData.lpTrail.length, mastery: sbData.mastery.length, queue: sbData.queue },
        clip: clipFile() ? "あり" : null, bgm: director.scene.name === "waiting" ? sbLastPub?.bgm ?? null : null, caption: director.scene.name === "waiting" ? sbLastPub?.caption ?? null : null, speech: sbSpeechLog.slice(-20),
        history: sbPlanner.history().slice(-60).map((x) => ({ kind: x.kind, start: x.start, dur: x.dur, fills: x.fills ?? null, variant: x.variant })),
      }));
      return;
    }
    if (p === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(`retry: 1000\n\n`);
      if (current) res.write(`data: ${JSON.stringify(current)}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (p === "/api/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        source: usingFixture ? "fixture" : "live", mode: model.mode, layout: model.layout, generation: model.generation,
        scene: director.scene, locked: director.locked, programTime: programTime(), fixture: usingFixture ? { t: fxClock.t, speed: fxClock.speed, paused: fxClock.paused, apiLead: fxApiLead } : null,
        poller: { connected: poller.status.connected, spectator: poller.status.spectator, lastError: poller.status.lastError, counts: poller.status.counts },
        conflicts: model.conflicts.length, tickErrors,
        cooldown: { enabled: cdEnabled, gateOpen: model.cooldownGateOpen, ...cdReader.status() },
        eventLoopDelayMs: (() => { const o = { p50: Math.round(loopDelay.percentile(50) / 1e4) / 100, p99: Math.round(loopDelay.percentile(99) / 1e4) / 100, max: Math.round(loopDelay.max / 1e4) / 100 }; loopDelay.reset(); return o; })(), sources: { ...director.sources, replay: usingFixture && !hlInFixture || replay.state.ready && replayCanStart(), replayPlaying: replay.busy, note: usingFixture ? "模擬（描画確認用。実映像の切替ではない）" : "実機" }, sceneLog: director.log.slice(-12), ddragon: dd.version,
      }));
      return;
    }
    if (p === "/api/op" && req.method === "POST") {
      const b = await body(req);
      if ((b.cmd === "replay" || b.cmd === "split-replay") && (!usingFixture || hlInFixture)) {
        const pt = programTime();
        const fail = b.cmd === "split-replay" ? "split-replay-source-unavailable"
          : replay.busy ? "replay-busy"
          : pt == null || !replayCanStart() ? "replay-not-live"
          : !replay.state.ready ? "replay-source-unavailable" : null;
        if (fail || pt == null) { res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, why: fail, scene: director.scene.name })); return; }
        const desired = Number.isFinite(b.arg?.backSec) ? b.arg.backSec : Number.isFinite(b.arg?.gameTime) ? pt - b.arg.gameTime : 8;
        const back = Math.min(30, Math.max(2, desired));
        const len = Math.min(back, Math.max(2, Number.isFinite(b.arg?.durationSec) ? b.arg.durationSec : back));
        void playHighlight(pt, back, len, "手動リプレイ");
        res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, pending: true, scene: director.scene.name }));
        return;
      }
      if (b.cmd === "result" || b.cmd === "nexus" || b.cmd === "result-verified") {
        // 勝者の指定が無い・不正なら既定で青にせず拒否する。決着保護の外では結果を作らない
        if (b.arg?.winner !== "ORDER" && b.arg?.winner !== "CHAOS") { res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, why: "winner-required" })); return; }
        if (!director.holding) { res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, why: "not-in-end-hold", scene: director.scene.name })); return; }
      }
      director.refused = null;
      if (DIRECTOR_OPS.has(b.cmd)) director.input({ t: "op", cmd: b.cmd as OpCmd, arg: b.arg }, programTime());
      if (replay.state.playing && ["replay-end", "emergency-live", "waiting", "live"].includes(b.cmd)) await replay.abort(`op:${b.cmd}`);
      if (b.cmd === "emergency-live" || b.cmd === "waiting") stopCast(`op:${b.cmd}`);
      const rf = director.refused as { why: string } | null; if (rf) { res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, why: rf.why, scene: director.scene.name })); return; }
      if (b.cmd === "result" || b.cmd === "nexus" || b.cmd === "result-verified") applyResult(b.cmd, b.arg.winner as "ORDER" | "CHAOS");
      if (b.cmd === "leave-spectate") {
        // 観戦を抜ける前: 待機画面へ切り替え、Program が実際に覆われたのを OBS の画面で確かめてから「抜けてよい」と返す
        const check = await leavePrep();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: check.covered, scene: director.scene.name, program: check }));
        return;
      }
      if (b.cmd === "focus") model.focusId = typeof b.arg?.id === "string" ? b.arg.id : null;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, scene: director.scene.name }));
      return;
    }
    if (p === "/api/source" && req.method === "POST") {
      const b = await body(req);
      if (b.source === "fixture") {
        startFixture(b.mode !== "pov", b.mode === "pov" ? "pov" : "broadcast", Array.isArray(b.drop) ? b.drop.slice(0, 10).map((x: any) => ({ idx: Number(x.idx), scores: !!x.scores, items: !!x.items, hud: !!x.hud })) : undefined);
        fxClock = { t: Number(b.start ?? 0), speed: Number(b.speed ?? 1), lastMono: performance.now(), paused: !!b.paused };
        fxApiLead = Number(b.apiLead ?? 0);
        hlInFixture = b.highlights === true; // 模擬で本物の OBS を切り替えるのは明示したときだけ
      } else if (b.source === "live") startLive();
      if (b.layout === "broadcast" || b.layout === "pov") { model.layout = b.layout; layoutPinned = true; }
      if (b.teamNames) for (const s of ["ORDER", "CHAOS"] as const) if (b.teamNames[s]) model.teamNames[s] = { name: String(b.teamNames[s].name).slice(0, 12), tag: String(b.teamNames[s].tag ?? "").slice(0, 8) };
      if (typeof b.showName === "string") model.showName = b.showName.slice(0, 40);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (p === "/api/fixture" && req.method === "POST") {
      const b = await body(req);
      if (typeof b.t === "number") fxClock.t = b.t;
      if (typeof b.speed === "number") fxClock.speed = b.speed;
      if (typeof b.paused === "boolean") fxClock.paused = b.paused;
      if (typeof b.apiLead === "number") fxApiLead = b.apiLead;
      fxClock.lastMono = performance.now();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, t: fxClock.t }));
      return;
    }
    if (p === "/api/replay-render" && req.method === "POST") {
      // 観戦クライアントの表示要素（Replay API）。EnableReplayApi=1 のときだけ効く。
      const b = await body(req);
      const allowed = ["interfaceScore", "interfaceScoreboard", "interfaceFrames", "interfaceMinimap", "interfaceTimeline", "interfaceKillCallouts", "interfaceChat", "interfaceNeutralTimers", "interfaceAnnounce", "interfaceTarget", "interfaceReplay", "interfaceAll"];
      const payload = Object.fromEntries(Object.entries(b).filter(([k, v]) => allowed.includes(k) && typeof v === "boolean"));
      const r = await postJson("/replay/render", payload).catch((e) => ({ status: 0, body: String(e) }));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: r.status }));
      return;
    }
    if (p === "/api/replay-state") {
      const g = await getJson("/replay/playback").catch(() => null);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(g ? { status: g.status, time: g.body?.time, paused: g.body?.paused, speed: g.body?.speed } : { status: 0 }));
      return;
    }
    if (await handleDraft(req, res, url, draftCtrl)) return;
    if (p === "/caster" || p === "/caster/") return serveFile(res, join(ROOT, "overlay", "caster.html"));
    if (p === "/cast-sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(": ok\n\n");
      castClients.add(res);
      const hb = setInterval(() => res.write("event: hb\ndata: 1\n\n"), 5000);
      req.on("close", () => { clearInterval(hb); castClients.delete(res); });
      return;
    }
    const ca = p.match(/^\/cast\/audio\/(c\d+)\.wav$/);
    if (ca) {
      const e = castAudio.get(ca[1]);
      if (!e) { res.writeHead(404).end(); return; }
      // 停止の合図より前の音・期限を過ぎた音は返さない（古い URL から音が復活しないように）
      if (e.epoch < audioEpoch || Date.now() > e.playBy + 1500) { res.writeHead(410).end(); return; }
      res.writeHead(200, { "content-type": "audio/wav", "content-length": e.wav.length, "cache-control": "no-store" }).end(e.wav);
      return;
    }
    if (p === "/api/cast/input" && process.env.LOLB_CAST_INPUT === "1") {
      if (req.method !== "POST" || !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")
        || (req.headers.origin && !["http://127.0.0.1:" + PORT, "http://localhost:" + PORT].includes(req.headers.origin))) {
        res.writeHead(403).end(); return;
      }
      const pt = programTime();
      if (!duoEnabled || !casting() || pt == null || current?.stale || current?.clock?.paused || (usingFixture && fxClock.paused)) { res.writeHead(409).end(); return; }
      const headers = { "content-type": "application/json", "cache-control": "no-store" };
      try {
        const parts: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 65_536) { res.writeHead(413).end(); return; }
          parts.push(chunk);
        }
        const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
        if (data.generation !== model.generation) { res.writeHead(409).end(); return; }
        const shownAt = programTime();
        if (shownAt == null) { res.writeHead(409).end(); return; }
        const incoming = data.source === "vlm" ? vlmEvents(data.payload, shownAt)
          : data.source === "riot" ? riotEvents(data.payload, shownAt)
          : data.source === "operator" ? jsonEvents(data.payload, "operator") : null;
        if (!incoming || incoming.length > 50) { res.writeHead(400).end(); return; }
        const cues = duo.accept(incoming.map((e) => ({ ...e, id: "input:" + data.source + ":" + e.id, source: data.source })), shownAt, model.generation);
        cueQ.push(cues);
        if (cues.some((cue) => cue.critical)) void speakLoop();
        res.writeHead(200, headers).end(JSON.stringify({ accepted: cues.length, ids: cues.map((cue) => cue.id) }));
      } catch { res.writeHead(400, headers).end(JSON.stringify({ reason: "invalid event input" })); }
      return;
    }
    if (p === "/api/broadcast" && manualBroadcast) {
      const reply = (status: number, error?: string) => {
        res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ enabled: broadcastEnabled, voice: broadcastEnabled ? voiceStatus : "実況・解説は停止中", error,
          auto: lolWatch ? lolWatch.status() : { enabled: false, lolOpen: false, suppressedByUser: false, offInSec: null, held: false } }));
      };
      if (req.method === "GET") return reply(200);
      if (req.method !== "POST") return reply(405, "操作に対応していません");
      const hosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
      if (!hosts.includes(req.headers.host ?? "") ||
          (origin && origin !== `http://${req.headers.host}`) ||
          !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) return reply(403, "この操作画面から実行してください");
      const b = await body(req);
      if (typeof b?.autoHold === "boolean" && typeof b?.enabled !== "boolean") { // 自動オンの停止・再開（ファイルに残る）
        if (!lolWatch) return reply(409, "自動オンは使われていません");
        try { lolWatch.setHold(b.autoHold); } catch { return reply(500, "設定を保存できませんでした"); }
        return reply(200);
      }
      if (typeof b?.enabled !== "boolean") return reply(400, "オン・オフを指定してください");
      // 主ボタンは「配信する／しない」の設定（11/27 本人「オフにしても LoL を起動したら OBS が強制的に立ち上がる」）。
      // 以前のオフはメモリーだけで、LoL を閉じると忘れ、次に LoL を開くと自動でオン→OBS が起動していた。
      // オフ＝自動オンも止める（ファイルに残り、LoL の開き直し・PC の再起動をまたぐ）。オン＝自動オンも再開
      if (lolWatch) { try { lolWatch.setHold(!b.enabled); } catch { return reply(500, "設定を保存できませんでした"); } }
      lolWatch?.noteUserToggle(b.enabled); // 本人の操作は、LoL を開いている間の自動オンを抑える（lolwatch.ts）
      setBroadcast(b.enabled);
      return reply(200);
    }
    if (p === "/api/cast/test-voice") {
      if (req.method !== "POST") { res.writeHead(405, { allow: "POST" }).end(); return; }
      const b = await body(req);
      const r = await testVoice(b?.role === "color" ? "color" : "pbp");
      res.writeHead(r.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(r.body));
      return;
    }
    if (p === "/api/cast") {
      if (req.method === "POST") {
        const b = await body(req);
        if (typeof b.enabled === "boolean") { castEnabled = b.enabled; if (!castEnabled) stopCast("cast-disabled"); }
        if (b.stop === true) stopCast("op:stop");
        if (b.recheck === true) { if (casting()) await tts.named?.refresh(true); await refreshRoute(); }
        // 操作画面で押した場合だけ OBS のプロファイルを切り替える。
        if (b.useLolProfile === true) {
          const o = obsLink.obs;
          if (!o) { res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, why: "OBS に接続していない" })); return; }
          try { await (o as any).call("SetCurrentProfile", { profileName: LOL_PROFILE }); await new Promise((r) => setTimeout(r, 800)); await refreshRoute(); }
          catch (e: any) { res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, why: `OBS が切替を断った: ${String(e?.message ?? e).slice(0, 80)}` })); return; }
        }
      }
      const v = casting() || !manualBroadcast ? await tts.ready() : null;
      const n = Math.min(200, Math.max(1, Number(url.searchParams.get("log") ?? 20)));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ enabled: casting(), route: castRoute, epoch: audioEpoch, stops: castStops.slice(-10), cuts: castCuts.slice(-10), leave: leaveLog.slice(-3),
        tts: { backend: v?.backend ?? null, credit: v?.credit ?? null, voices: v?.voices ?? null, roles: tts.roleStatus(), errors: tts.errors() }, queue: cueQ.size, duo: duoEnabled ? duo.status() : null, log: castLog.slice(-n) }));
      return;
    }
    if (p === "/api/autopilot") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(autopilot.view()));
      return;
    }
    if (p === "/api/highlight") {
      if (req.method === "POST") {
        const b = await body(req);
        if (typeof b.enabled === "boolean") { hlEnabled = b.enabled; if (!hlEnabled) { await replay.abort("disabled"); await replay.stopIfOurs(); } }
        if (b.check && hlEnabled) { await obsLink.ensure(); await replay.check(inGame()); }
        if (b.stop) await replay.stopIfOurs();
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ enabled: hlEnabled, active: hlActive(), obs: obsLink.obs ? "connected" : obsLink.lastError, replay: replay.state, log: hlLog.slice(-10) }));
      return;
    }
    if (p === "/health") { res.writeHead(200).end("ok"); return; }
    res.writeHead(404).end();
  } catch (e) {
    if (!res.headersSent) res.writeHead(500).end();
  }
});

/** 勝敗を番組へ出す。nexus＝Program で決着を見た・result-verified＝確定結果を確認・result＝結果だけ（操作画面のボタンと autopilot が共通で使う） */
function applyResult(cmd: "result" | "nexus" | "result-verified", winner: "ORDER" | "CHAOS") {
  if (cmd === "nexus") director.input({ t: "nexusSeen" }, programTime());
  if (cmd === "result-verified") director.input({ t: "resultVerified" }, programTime());
  const endT = model.gameEndAt ?? programTime();
  model.result = { winner, duration: endT != null ? fmt(endT) : "", confirmed: cmd === "result-verified" ? "verified" : "program" };
}

/** 待機画面へ切り替え、OBS の Program が覆われたのを確かめる（観戦を終える準備・autopilot の試合終了処理が共通で使う） */
async function leavePrep(): Promise<{ covered: boolean; scene: string | null; bright: number | null; why: string }> {
  director.input({ t: "op", cmd: "waiting" }, programTime());
  stopCast("op:leave-spectate");
  const o = obsLink.obs;
  let check: any = { covered: false, scene: null, bright: null, why: "OBS に接続していない（Program を確かめられない。抜けないで）" };
  if (o) for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 300));
    try { check = await programCovered(o as any); } catch (e: any) { check = { covered: false, scene: null, bright: null, why: `Program を撮れない: ${String(e?.message ?? e).slice(0, 60)}` }; }
    if (check.covered) break;
  }
  leaveLog.push({ wall: new Date().toISOString(), ...check }); if (leaveLog.length > 20) leaveLog.shift();
  return check;
}

// ---------- 試合に応じた OBS の全自動（autopilot.ts）。LOLB_AUTOPILOT=0 で無効 ----------
const OBS_EXE = process.env.LOLB_OBS_EXE ?? "C:/Program Files/obs-studio/bin/64bit/obs64.exe";
/** 自分が起動した OBS の PID（tasklist が読めないときに、プロセスが生きているかを Node だけで確かめる別経路） */
let lastObsPid: number | null = null;
const AP_STATE = process.env.LOLB_AUTOPILOT_STATE ?? join(ROOT, "cache", "autopilot-state.json");
const apCfg = readAutopilotConfig();
const lcuReader = new LcuReader(lcuClient);
const autopilot = new Autopilot({
  now: () => performance.now(), wall: () => new Date().toISOString(), cfg: apCfg, baseUrl: `http://127.0.0.1:${PORT}`,
  // 模擬データのあいだは動かさない（本物の LoL・OBS がある PC で模擬サーバーが OBS を切り替えないため）。検証は LOLB_AUTOPILOT_FIXTURE=1 で偽の LCU・OBS に向ける
  enabled: () => broadcastEnabled && autopilotEnabledByEnv() && (!usingFixture || process.env.LOLB_AUTOPILOT_FIXTURE === "1"),
  lcu: () => lcuReader.read(),
  game: () => ({
    hasVideo: programTime() != null, liveReachable: !usingFixture && poller.status.connected, mode: model.mode, scene: director.scene.name, locked: director.locked,
    holding: director.holding, resultShown: model.result != null, outcome: model.gameEndOutcome, localSide: model.localSide, replayPlaying: replay.state.playing, replayReady: replay.state.ready,
  }),
  obs: () => obsLink.obs as any,
  connectObs: () => obsLink.ensure(),
  // OBS が動いているかは WebSocket の成否ではなくプロセスで見る（WebSocket が切れているだけの OBS を二重に起動しない）。
  // 3値: true=ある／false=ないと確かめた／null=読めなかった。tasklist の失敗・時間切れを「無い」と数えない（11/25: OBS の起動中に確認が失敗して二つ目が起動した）
  obsRunning: async () => { const r = await probeObsProcess({ pid: lastObsPid }); return r === "running" ? true : r === "absent" ? false : null; },
  launchObs: async () => {
    if (!existsSync(OBS_EXE)) return { ok: false, why: `${OBS_EXE} が無い` };
    const script = /\.(mjs|js)$/i.test(OBS_EXE); // 検証用: 偽の起動役（.mjs）は node で動かす
    // OBS が閉じている今のうちに、モニター先を今の VB-CABLE へ合わせる（入れ直しで ID が変わると声が止まり続けるため。11/25）
    if (!script) { const m = await syncMonitorToCable().catch((e) => String(e?.message ?? e).slice(0, 60)); console.log(`[autopilot] OBS のモニター先: ${m}`); }
    const oargs = ["--profile", LOL_PROFILE, "--collection", LOL_PROFILE];
    const cwd = process.env.LOLB_OBS_CWD ?? dirname(OBS_EXE);
    // 起動の直前にもう一度プロセスを確かめる（上のモニター先の同期は重いときに時間がかかる。その間に OBS が現れても、二つ目を起動しない）
    const pre = await probeObsProcess({ pid: lastObsPid });
    if (pre !== "absent") return { ok: false, skipped: true, why: pre === "running" ? "OBS のプロセスがある" : "OBS のプロセス一覧を読めない" };
    try {
      const c = spawn(script ? process.execPath : OBS_EXE, script ? [OBS_EXE, ...oargs] : oargs, { cwd, detached: true, stdio: "ignore", windowsHide: script }); // 本物の OBS は窓を出す。偽の起動役（node）は窓を出さない
      c.on("error", () => {}); c.unref(); lastObsPid = c.pid ?? null;
      return { ok: true, why: `起動した（--profile / --collection に「${LOL_PROFILE}」。配信・Go Live は開始しない）` };
    } catch (e: any) { return { ok: false, why: String(e?.message ?? e).slice(0, 80) }; }
  },
  route: () => ({ state: castRoute.state, why: castRoute.why }),
  refreshRoute: async () => { await new Promise((r) => setTimeout(r, 300)); await refreshRoute(); },
  afterProfileSwitch: async () => { if (hlEnabled) await replay.check(inGame()); },
  stopReplayIfOurs: () => replay.stopIfOurs(),
  newGeneration: (why) => model.newGeneration(why),
  directorOp: (cmd) => director.input({ t: "op", cmd }, programTime()),
  draft: (cmd) => { const r = draftCtrl.apply(cmd); return r.ok ? { ok: true, noop: !!(r as any).noop } : { ok: false, why: r.why }; },
  draftPhase: () => draftCtrl.getState().phase,
  champKey: (n) => dd.champKeyByNumber?.(n) ?? null,
  confirmResult: (winner, how) => applyResult(how === "verified" ? "result-verified" : "nexus", winner),
  prepareLeave: async () => { const c = await leavePrep(); return { covered: !!c.covered, why: String(c.why) }; },
  postGame: () => postGameShow(),
  holdCover: (on) => director.holdCover(on ? (apCfg.coverMaxSec + 5) * 1000 : 0),
  gameVideoReady: async () => { const o = obsLink.obs; return o ? gameVideoPresent(o as any) : true; },
  store: {
    load: () => { try { const j = JSON.parse(readFileSync(AP_STATE, "utf8")); return j?.profile ? j : null; } catch { return null; } },
    save: (o) => { try { mkdirSync(dirname(AP_STATE), { recursive: true }); writeFileSync(AP_STATE, JSON.stringify(o ?? {}), "utf8"); } catch { /* 記憶できなくても番組は止めない */ } },
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
});
// 映像の途切れで待機へ退避するまでの猶予を、試合が続いている間だけ長くする（練習ツールの時間操作・ゲームの固まりで待機カードを出さない）
director.gameOngoing = () => autopilot.gameOngoing && !director.holding;
// 同じ試合の最中は、名簿の変化・時計の巻き戻しで世代を進めない（練習ツールのボット追加・時間操作で番組を待機へ戻さない）
model.gameOngoing = () => autopilot.gameOngoing && !director.holding;
if (autopilotEnabledByEnv()) autopilot.start();

let voiceStatus = "";
let voiceSync: Promise<void> | null = null;
const execute = promisify(execFile);

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port, timeout: 1000 });
    const finish = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** 中継のオン・オフに合わせて、音声合成の状態表示を更新する。Irodori は最初の台詞の合成で必要なら自動起動する（LOLB_IRODORI_SERVER・LOLB_IRODORI_PY を設定したときだけ）。 */
function syncVoice() {
  voiceStatus = broadcastEnabled ? "音声合成の準備完了" : "";
}

function setBroadcast(enabled: boolean) {
  if (enabled === broadcastEnabled) return;
  if (enabled) invalidateRoute();
  broadcastEnabled = enabled;
  if (enabled) {
    castEnabled = true;
    if (!usingFixture) startLive();
    voiceStatus = SOURCE === "fixture" ? "模擬モード" : "Irodori を準備中";
    void obsLink.ensure().then(refreshRoute);
  } else {
    poller.stop();
    stopCast("broadcast-off");
    void replay.abort("broadcast-off").then(() => { if (!broadcastEnabled) return replay.stopIfOurs(); }).catch(() => {});
  }
  if (SOURCE !== "fixture" && process.env.LOLB_VOICE_SYNC !== "0") syncVoice(); // LOLB_VOICE_SYNC=0 は試験用（Irodori を起動・停止しない）
}

// ---------- 待機画面（試合前・試合間の画面。src/server/standby*.ts・overlay/standby.*） ----------
// 回し方は config/standby-rundown.json。中身は LCU（読むだけ）・Data Dragon・OBS のリプレイ保存。
const sbPlanner = new StandbyPlanner(JSON.parse(readFileSync(join(ROOT, "config", "standby-rundown.json"), "utf8")) as Rundown);
const sbComposer = new StandbyComposer(dd);
const standbyReader = new StandbyReader((path) => lcuClient.get(path), new LpStore(process.env.LOLB_STANDBY_LP ?? join(ROOT, "cache", "standby-lp.json")));
let sbData: StandbyData = EMPTY_STANDBY;
let sbPhase: string | null = null;
let sbT0: number | null = null, sbOffset = 0;
/** 待機に入った回数（台詞の cueId を待機ごとに替える） */
let sbSession = 0, sbWasPick = false;
let sbBgmNow: { title: string; artist: string } | null = null;
let sbCaption: { role: string; text: string; until: number } | null = null;
let sbLastView: StandbyView | null = null, sbLastPub: StandbyPublic | null = null;
let sbCache: { key: string; pub: StandbyPublic } | null = null;
const sbSpoken = new Set<string>();
const sbSpeechLog: { wall: string; id: string; kind: string; role: string; text: string; voice: boolean; route: string }[] = [];
let sbReading = false;

/** 直前の試合のハイライト。今の OBS のリプレイ保存（検証では LOLB_STANDBY_CLIP）。OBS の既定の mkv はブラウザーで流せないので、
 *  ffmpeg で中身を作り直さずに mp4 へ詰め替えた写し（cache/standby-clip/）を使う。詰め替えが終わるまでは無い扱い（ハイライトの区間は埋め草） */
const clipRemux = new Map<string, "busy" | "done" | "fail">();
/** OBS のリプレイ保存を最後に見た試合の世代。直前の試合のものだけを待機のハイライトに使う（前々試合の映像を流し続けない） */
let clipSeen: string | null = null, clipGen = -1;
function noteClip() { const last = replay.state.lastFile; if (last !== clipSeen) { clipSeen = last; clipGen = model.generation; } }
setInterval(noteClip, 1000);
function clipFile(): string | null {
  const last = replay.state.lastFile;
  noteClip();
  const f = process.env.LOLB_STANDBY_CLIP || (last && clipGen === model.generation ? last : null);
  if (!f) return null;
  try { if (!statSync(f).isFile()) return null; } catch { return null; }
  if (/\.(mp4|webm|mov)$/i.test(f)) return f;
  if (!/\.mkv$/i.test(f)) return null;
  const out = join(ROOT, "cache", "standby-clip", basename(f).replace(/\.mkv$/i, ".mp4"));
  const st = clipRemux.get(out);
  // 詰め替えは一時ファイルへ出し、成功したときだけ本来の名前にする（途中で落ちた壊れた .mp4 を配らない）
  const okFile = (p: string) => { try { return statSync(p).size > 0; } catch { return false; } };
  if (st === "done" || (st == null && okFile(out))) return out;
  if (st == null) {
    clipRemux.set(out, "busy");
    try { mkdirSync(dirname(out), { recursive: true }); } catch {}
    const part = `${out}.part`;
    execFile(process.env.LOLB_FFMPEG ?? "ffmpeg", ["-y", "-v", "error", "-i", f, "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", part], { timeout: 60_000, windowsHide: true },
      (err) => {
        if (!err && okFile(part)) { try { renameSync(part, out); clipRemux.set(out, "done"); return; } catch {} }
        clipRemux.set(out, "fail");
      });
  }
  return null;
}
/** 待機の時計（秒）。LOLB_STANDBY_SPEED は検証で回しを早送りするときだけ（既定 1） */
const SB_SPEED = Math.max(0.1, Number(process.env.LOLB_STANDBY_SPEED ?? 1) || 1);
function sbT() { return sbT0 == null ? 0 : Math.floor(((Date.now() - sbT0) / 1000) * SB_SPEED) + sbOffset; }

/** 待機に入った／出た。入ったら回しを頭から・データを読み直す。出たら待機の実況を止める */
function standbyScene(now: string) {
  if (now === "waiting") {
    sbT0 = Date.now(); sbOffset = 0; sbSession++; sbPlanner.reset(0); sbSpoken.clear(); sbCache = null; sbCaption = null;
    standbyReader.invalidate(); void readStandby();
  } else {
    sbT0 = null; sbCaption = null; sbCache = null; sbLastPub = null;
    stopCast(`standby-exit:${now}`);
  }
}

async function readStandby() {
  if (sbReading) return;
  sbReading = true;
  try {
    let phase: string | null = null, reachable = true;
    try { const r = await lcuClient.get("/lol-gameflow/v1/gameflow-phase"); phase = r.status === 200 && typeof r.body === "string" ? r.body : null; } catch { reachable = false; }
    sbPhase = phase;
    // LoL クライアントが無い: 前に読めた試合・ランクは残し（待機の途中で消さない）、マッチングの時計だけ外す
    sbData = reachable ? await standbyReader.read(phase) : { ...sbData, queue: null, connected: false };
  } catch { /* 読めなくても待機画面は埋め草で回る */ } finally { sbReading = false; }
}
// 待機のあいだだけ 1 秒ごとに読む（重い読みは StandbyReader が 30 秒おき）
setInterval(() => { if (broadcastEnabled && director.scene.name === "waiting") void readStandby(); }, 1000);

function sbVoiceOk() {
  return casting() && castVoiceOk();
}
/** ピック・ロードの最中（autopilot の段）。番組の場面が待機のままでも、待機の BGM と実況は止める（OBS がピックのシーンへの切替を延期している間も） */
function sbPickPhase() {
  if (sbPhase === "ChampSelect" || sbPhase === "GameStart" || sbPhase === "InProgress") return true;
  // ingame: 試合のシーンへ替えた直後にゲーム映像を待って待機の覆いを保つ間・映像の途切れの猶予の間も、待機の BGM・実況は鳴らさない（試合は続いている）
  try { return autopilot.stage === "champselect" || autopilot.stage === "loading" || autopilot.stage === "ingame"; } catch { return false; }
}

function standbyPublic(): StandbyPublic {
  if (sbT0 == null) { sbT0 = Date.now(); sbPlanner.reset(0); }
  const t = sbT();
  const avail = { highlightClip: clipFile() != null, ddragon: sbComposer.ddragonOk, mastery: sbComposer.masteryCount(sbData) };
  const view = sbPlanner.at(t, (k) => cardHasData(k, sbData, avail), (k) => fullHasData(k, sbData, avail));
  sbLastView = view;
  // BGM は Program の待機のあいだだけ。声の経路が安全（本人の耳へ返らない）と分かるまで鳴らさない。実況が話す区間では下げる
  const pick = sbPickPhase();
  if (pick && !sbWasPick) { sbCaption = null; stopCast("standby-pick"); }
  sbWasPick = pick;
  const cap = sbCaption && Date.now() < sbCaption.until ? { role: sbCaption.role, text: sbCaption.text } : null;
  const bgmOn = sbVoiceOk() && !pick;
  // 曲名は鳴っている間だけ（止めた曲を下帯に残さない）
  const bgm = { on: bgmOn, duck: !!cap || !!view.full?.speech, now: bgmOn ? sbBgmNow : null };
  const key = `${t}|${sbData.at}|${cap?.text ?? ""}|${bgm.on}${bgm.duck}|${bgm.now?.title ?? ""}|${avail.highlightClip}`;
  if (sbCache && sbCache.key === key) return sbCache.pub;
  const nowMs = Date.now();
  const pub = sbComposer.compose({ view, data: sbData, now: Math.floor(nowMs / 1000) * 1000, t, day: new Date(nowMs).toLocaleDateString("en-CA", { timeZone: "America/New_York" }),
    showName: model.showName, clip: avail.highlightClip ? `/standby/clip?v=${clipStamp()}` : null, bgm, caption: cap });
  sbLastPub = pub; sbCache = { key, pub };
  return pub;
}
function clipStamp() { const f = clipFile(); if (!f) return "0"; try { return String(Math.floor(statSync(f).mtimeMs)); } catch { return "0"; } }

/** 待機の実況: 実況席・本日の予定・順位表などの区間を、本来の位置で出したときだけ話す */
async function standbySpeak() {
  if (speaking || !casting() || director.scene.name !== "waiting" || sbPickPhase() || draftOnProgram()) return;
  const v = sbLastView, pub = sbLastPub;
  const f = v?.full;
  if (!f || !f.speech || !pub) return;
  if (performance.now() < cueQ.busyUntilMono) return;
  const t = sbT();
  const rel = t - f.start, left = f.start + f.dur - t;
  if (left < 5) return;
  const lines = standbyLines(f.kind as SpeechKind, pub, f.dur, standbyCueKey(sbSession, f.start));
  const l = lines.find((x) => !sbSpoken.has(x.id) && rel >= x.at);
  if (!l) return;
  sbSpoken.add(l.id);
  speaking = true;
  const epoch = audioEpoch, signal = castAbort.signal;
  try {
    // 声の経路が安全でなければ声を作らず字幕だけ（castroute の門番と同じ）
    const voiceOk = sbVoiceOk();
    const s = voiceOk ? await tts.synth(l.text, l.role, { budgetMs: 6000, signal, priority: 3 }) : null;
    if (epoch !== audioEpoch || director.scene.name !== "waiting" || sbPickPhase() || sbLastView?.full?.start !== f.start) return;
    const id = `c${++castSeq}`;
    const playBy = Date.now() + Math.max(0, (f.start + f.dur - sbT() - 2) * 1000);
    if (s) { castAudio.set(id, { wav: s.wav, epoch, playBy }); if (castAudio.size > 24) castAudio.delete(castAudio.keys().next().value!); }
    const msg: CastMsg = { id, cueId: l.id, role: l.role, text: l.text, audio: s ? `/cast/audio/${id}.wav` : null, sec: s?.sec ?? 0, voice: s?.voice.label ?? null, display: s?.display ?? null, named: s?.named ?? false, credit: s?.credit ?? null,
      at: 0, gen: model.generation, epoch, playBy, wall: new Date().toISOString(), move: `standby:${f.kind}`, basis: "observed", synthMs: s?.synthMs, route: castRoute.state };
    castLog.push(msg); if (castLog.length > 200) castLog.shift();
    // 声が無い（経路が安全でない・合成の失敗）ときは CASTER へ送らない。字幕は待機画面の中だけに出す（二重の字幕にしない）
    if (s) { const data = `data: ${JSON.stringify(msg)}\n\n`; for (const c of castClients) c.write(data); }
    const sec = s ? s.sec : Math.min(6, l.text.length * 0.11);
    sbCaption = { role: l.role, text: l.text, until: Date.now() + sec * 1000 + 800 };
    sbSpeechLog.push({ wall: msg.wall, id: l.id, kind: f.kind, role: l.role, text: l.text, voice: !!s, route: castRoute.state }); if (sbSpeechLog.length > 60) sbSpeechLog.shift();
    const gap = cueQ.lastRole && cueQ.lastRole !== l.role ? 350 : 150;
    cueQ.lastRole = l.role;
    cueQ.busyUntilMono = performance.now() + sec * 1000 + gap;
  } catch { /* 合成の失敗で番組を止めない */ } finally { speaking = false; }
}
setInterval(() => { void standbySpeak(); }, 250);

function draftOnProgram() {
  return (obsProgramScene === SCENE_DRAFT ||
    (usingFixture && castRoute.state === "test" && director.scene.name === "picks"));
}

function draftStage(): DraftCastStage | null {
  if (!draftOnProgram()) return null;
  const phase = draftCtrl.getState().phase;
  if (phase === "IDLE" || phase === "LIVE") return null;
  return phase === "LOADING" || autopilot.stage === "loading" ? "loading" : "draft";
}

async function speakDraft() {
  if (speaking || !casting() || !castVoiceOk() || castClients.size === 0 ||
    performance.now() < cueQ.busyUntilMono) return;
  const stage = draftStage();
  if (!stage) return;
  const l = draftCast.next(draftCtrl.publicView(), Date.now(), stage);
  if (!l) return;
  const epoch = audioEpoch, signal = castAbort.signal;
  speaking = true;
  try {
    const s = await tts.synth(l.text, l.role, { budgetMs: 6000, signal, priority: 3 });
    if (epoch !== audioEpoch || signal.aborted || !castVoiceOk() ||
      !draftCast.valid(l, draftCtrl.publicView(), Date.now(), draftStage())) return;
    if (!draftCast.played(l, !!s)) return;
    const id = `c${++castSeq}`;
    const playBy = l.expiresAt;
    if (s) {
      castAudio.set(id, { wav: s.wav, epoch, playBy });
      if (castAudio.size > 24) castAudio.delete(castAudio.keys().next().value!);
    }
    const msg: CastMsg = { id, cueId: l.id, role: l.role, text: l.text, audio: s ? `/cast/audio/${id}.wav` : null,
      sec: s?.sec ?? 0, voice: s?.voice.label ?? null, backend: s?.backend, display: s?.display ?? null,
      named: s?.named ?? false, credit: s?.credit ?? null, at: 0, gen: model.generation, epoch, playBy,
      wall: new Date().toISOString(), move: `draft:${stage}`, basis: "observed", synthMs: s?.synthMs, route: castRoute.state };
    castLog.push(msg);
    if (castLog.length > 200) castLog.shift();
    for (const c of castClients) c.write(`data: ${JSON.stringify(msg)}\n\n`);
    cueQ.busyUntilMono = performance.now() + (s?.sec ?? 2) * 1000 + 350;
  } catch { /* 合成の失敗で番組を止めない */ } finally { speaking = false; }
}
setInterval(() => { void speakDraft(); }, 250);

/** 試合の前の「テスト音声」（POST /api/cast/test-voice）。声の門番は迂回せず、固定の 1 行を既存の /cast-sse へ流す。判定は testvoice.ts */
const testVoice = createTestVoice({
  casting, voiceOk: castVoiceOk, route: () => castRoute, gameOngoing: () => autopilot.gameOngoing,
  speaking: () => speaking, setSpeaking: (v) => { speaking = v; },
  mono: () => performance.now(), busyUntil: () => cueQ.busyUntilMono, setBusyUntil: (m) => { cueQ.busyUntilMono = m; },
  casterClients: () => castClients.size, epoch: () => audioEpoch, generation: () => model.generation,
  synth: (text, role, opts) => tts.synth(text, role, opts), signal: () => castAbort.signal, nextSeq: () => ++castSeq, now: () => Date.now(),
  publish: (msg: TestVoiceMsg, wav) => {
    castAudio.set(msg.id, { wav, epoch: msg.epoch, playBy: msg.playBy });
    if (castAudio.size > 24) castAudio.delete(castAudio.keys().next().value!);
    castLog.push(msg); if (castLog.length > 200) castLog.shift();
    const data = `data: ${JSON.stringify(msg)}\n\n`;
    for (const c of castClients) c.write(data);
  },
});

/** 試合が終わったら、戦績 → 実況席 → 待機 の順に出す（どれも全面で Program を覆う）。
 *  クライアントが次の試合へ進んだ（マッチング・承認・ピック）・誰かが場面を替えたら、残りを飛ばしてすぐ待機へ */
const POST_STATS_SEC = Number(process.env.LOLB_STATS_SEC ?? 40), POST_DESK_SEC = Number(process.env.LOLB_DESK_SEC ?? 12);
async function postGameShow(): Promise<{ steps: string[]; stop?: "next-game" | "changed" }> {
  const steps: string[] = [];
  // マッチング・承認へ進んだ: 残りを飛ばして待機（マッチングの時計）へ。ピック以降へ進んだ: 待機も飛ばす（次の tick の autopilot がピックへ）
  const phaseNow = async () => { try { const r = await lcuClient.get("/lol-gameflow/v1/gameflow-phase"); return String(r.body); } catch { return ""; } };
  for (const [op, sec] of [["stats", POST_STATS_SEC], ["desk", POST_DESK_SEC]] as const) {
    if (!(sec > 0)) continue;
    director.input({ t: "op", cmd: op }, programTime());
    if (director.scene.name !== op) { steps.push(`refused:${op}`); continue; }
    steps.push(op);
    const until = Date.now() + sec * 1000;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 500));
      const ph = await phaseNow();
      if (ph === "Matchmaking" || ph === "ReadyCheck") { steps.push(`queue:${ph}`); return { steps }; }
      if (ph === "ChampSelect" || ph === "GameStart" || ph === "InProgress") { steps.push("next-game"); return { steps, stop: "next-game" }; }
      if (director.scene.name !== op) { steps.push(`changed:${director.scene.name}`); return { steps, stop: "changed" }; }
    }
  }
  return { steps };
}

function fmt(t: number) { const s = Math.floor(t); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; }

// ---------- LoL を開くだけで中継をオン（lolwatch.ts）。手動中継モードのときだけ。起動時の source が fixture・preview workspace のときは動かさない ----------
// setBroadcast(true) の中で OBS の音声経路を無効化して確かめ直す（castroute）ので、経路が危ないときに音声を止める門番はそのまま効く。
// 試験でだけ LOLB_VOICE_SYNC=0 にして Irodori の起動・停止をしない（本番では未設定＝今までどおり）。
const lolWatch = manualBroadcast && SOURCE !== "fixture" && lolWatchEnabledByEnv()
  ? new LolWatch({ now: () => Date.now(), autoOffSec: autoOffSecFromEnv(), isBroadcastOn: () => broadcastEnabled, setBroadcast, log: (m) => console.log(m),
      hold: fileHoldStore(process.env.LOLB_AUTO_HOLD_FILE ?? join(ROOT, "cache", "auto-on-hold.json")) })
  : null;

server.listen(PORT, "127.0.0.1", () => {
  lolWatch?.start();
  console.log(`lol-live-broadcast http://127.0.0.1:${PORT}  overlay=/overlay control=/control source=${usingFixture ? "fixture" : "live"} ddragon=${dd.version}`);
});
