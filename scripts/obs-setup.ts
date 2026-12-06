// 独立した LoL 用の OBS 構成（プロファイルとシーンコレクション「LoL JP Broadcast」）を作る。
// LoL 用の構成の作業中は本人の「Untitled」を読み込まない。ただし最後の復元確認では「Untitled」で起動し直すので、OBS が書き直したファイル（.bak を含む）を元の控えから戻す。
// 流れ: 起動していないことを確認 → 元の設定がバックアップと一致するか確認（違えば取り直す）
//      → LoL 用のファイルを先に置く → LoL 用を指定して起動 → 名前を確かめてからシーンを作る → 終了 → 元の設定を照合・復元
// 使い方: npm run obs:setup        終了コード 0 合格 / 1 失敗 / 2 未検証（OBS が起動中など）
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { OBSWebSocket } from "obs-websocket-js";
import { ROOT } from "../src/server/paths.js";
import { OBS_DIR, LOL_NAME, ORIGINAL, PROTECTED, compareProtected, connect, launchObs, closeObs, obsPids, latestBackup, sha256File, stamp, sentinelFiles } from "./obs-common.js";

export const HUD_URL = "http://127.0.0.1:47820/overlay";
export const PATTERN_FILE = join(ROOT, "cache", "testpattern", "numbered_1080p60_200s.mp4");
export const REC_DIR = join(ROOT, "evidence", "obs-rec");
export const LOL_WINDOW = "League of Legends (TM) Client:RiotWindowClass:League of Legends.exe";
export const SCENES = { spectator: "LoL 観戦", pov: "LoL 本人視点", test: "検証 テストパターン" } as const;
/** 音声トラック: 1=配信ミックス 2=GAME_LIVE 3=GAME_REPLAY 4=CAST 5=CUE */
/**
 * OBS の音声モニターの出力先。Discord の Go Live は OBS のプロセスの音を拾うので、本人が聞いていない出力へモニターを送れば
 * 受信側には届き、本人には二重に聞こえない。既定は OBS の「既定」のデバイス（id=default）。仮想ケーブルへ送るなら、値は verify:audio で実測して決める。
 * 環境変数 LOL_MONITOR_ID / LOL_MONITOR_NAME で上書きできる。
 */
export const MONITOR_DEVICE = {
  id: process.env.LOL_MONITOR_ID ?? "default",
  name: process.env.LOL_MONITOR_NAME ?? "Default",
};
export const TRACKS = { mix: 1, gameLive: 2, gameReplay: 3, cast: 4, cue: 5 } as const;


export function backupNow(reason: string): string {
  const dir = join(ROOT, "backup", `prerun-${stamp()}`);
  const lines: string[] = [];
  for (const rel of [...PROTECTED, "plugin_config/obs-websocket/config.json"]) {
    const src = join(OBS_DIR, rel);
    if (!existsSync(src)) continue;
    const dstRel = rel.startsWith("plugin_config/") ? rel.replace("plugin_config/", "") : rel;
    const dst = join(dir, dstRel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    lines.push(`${sha256File(dst)} *./${dstRel}`);
  }
  writeFileSync(join(dir, "SHA256SUMS"), lines.join("\n") + "\n");
  writeFileSync(join(dir, "REASON.txt"), reason + "\n");
  return dir;
}

/**
 * 実行前の状態を控える（この回の復元先）。元の控え（ORIGINAL.txt）と違うファイルは、本人の変更かもしれないので
 * 黙って元へ戻さず、違いとして記録する。--accept-current を付けない限り止める。
 */
export function prepareBaseline(acceptCurrent: boolean): { original: string; preRun: string; differsFromOriginal: string[]; stop: boolean } {
  // 初回だけ: まだ元の控えが固定されていなければ、今の OBS の設定を「元」として控えて固定する（これ以降はこの控えが基準）
  const pin = join(ROOT, "backup", "ORIGINAL.txt");
  if (!existsSync(pin)) {
    const first = backupNow("first run: OBS settings before lol-broadcast-jp changed anything");
    writeFileSync(pin, `${basename(first)}\n`);
  }
  const original = latestBackup();
  const differsFromOriginal = compareProtected(original).filter((x) => !x.same && x.now != null).map((x) => x.file);
  const preRun = backupNow(`pre-run snapshot; differs from original: ${differsFromOriginal.join(", ") || "none"}`);
  return { original, preRun, differsFromOriginal, stop: differsFromOriginal.length > 0 && !acceptCurrent };
}

/** 保護対象のうちバックアップと違うものをバックアップから戻す。戻したファイル名を返す。 */
export function restoreProtected(dir: string): string[] {
  const restored: string[] = [];
  for (const c of compareProtected(dir)) {
    if (c.same || c.backup == null) continue;
    const dst = join(OBS_DIR, c.file);
    if (existsSync(dst)) {
      // 上書き前の状態も控える（消さない）
      const keep = join(ROOT, "backup", `replaced-${stamp()}`, c.file);
      mkdirSync(dirname(keep), { recursive: true });
      copyFileSync(dst, keep);
    }
    copyFileSync(join(dir, c.file), dst);
    restored.push(c.file);
  }
  return restored;
}

export function writeLolFiles(): { profileIni: string; collection: string; previousKept: string | null } {
  const profDir = join(OBS_DIR, "basic", "profiles", LOL_NAME);
  mkdirSync(profDir, { recursive: true });
  mkdirSync(REC_DIR, { recursive: true });
  const ini = [
    "[General]", `Name=${LOL_NAME}`, "",
    // 詳細モード: 録画に 1 MIX / 2 GAME_LIVE / 3 GAME_REPLAY / 4 CAST / 5 CUE の5本を別トラックで残す（簡易モードは1本に混ざる）
    "[Output]", "Mode=Advanced", "",
    "[AdvOut]", "Encoder=obs_nvenc_h264_tex", "TrackIndex=1", "RecType=Standard", `RecFilePath=${REC_DIR.replace(/\\/g, "/")}`, "RecFormat2=mkv",
    "RecUseRescale=false", "RecTracks=31", "RecEncoder=obs_nvenc_h264_tex", "RecFileNameWithoutSpace=true",
    "Track1Bitrate=160", "Track2Bitrate=160", "Track3Bitrate=160", "Track4Bitrate=160", "Track5Bitrate=160", "Track6Bitrate=160",
    "Track1Name=MIX", "Track2Name=GAME_LIVE", "Track3Name=GAME_REPLAY", "Track4Name=CAST", "Track5Name=CUE",
    "RecRB=true", "RecRBTime=40", "RecRBSize=512", "",
    "[Video]", "BaseCX=1920", "BaseCY=1080", "OutputCX=1920", "OutputCY=1080", "FPSType=2", "FPSNum=60", "FPSDen=1",
    "ScaleType=lanczos", "ColorFormat=NV12", "ColorSpace=709", "ColorRange=Partial", "",
    "[Audio]", `MonitoringDeviceId=${MONITOR_DEVICE.id}`, `MonitoringDeviceName=${MONITOR_DEVICE.name}`, "SampleRate=48000", "ChannelSetup=Stereo", "",
  ].join("\r\n");
  const profileIni = join(profDir, "basic.ini");
  writeFileSync(profileIni, "﻿" + ini, "utf8");
  // 録画の画質（NVENC・固定画質）。配信用は Discord がウィンドウを取り込むので OBS の配信出力は使わない
  writeFileSync(join(profDir, "recordEncoder.json"), JSON.stringify({ rate_control: "CQP", cqp: 18, preset2: "p5", tune: "hq", profile: "high", bf: 2, keyint_sec: 2 }));
  const collection = join(OBS_DIR, "basic", "scenes", `${LOL_NAME}.json`);
  let previousKept: string | null = null;
  if (existsSync(collection)) {
    previousKept = join(ROOT, "backup", `lol-collection-${stamp()}.json`);
    copyFileSync(collection, previousKept); // 前回の LoL 用コレクションも消さずに控える
  }
  const first = SCENES.spectator;
  writeFileSync(collection, JSON.stringify({
    name: LOL_NAME, current_scene: first, current_program_scene: first,
    scene_order: [{ name: first }],
    sources: [{ id: "scene", versioned_id: "scene", name: first, uuid: randomUUID(), settings: { items: [], id_counter: 0, custom_size: false }, mixers: 0, flags: 0, enabled: true }],
    transitions: [], current_transition: "フェード", transition_duration: 300,
  }, null, 1));
  return { profileIni, collection, previousKept };
}

export const LOL_ARGS = ["--profile", LOL_NAME, "--collection", LOL_NAME, "--disable-shutdown-check", "--disable-updater", "--minimize-to-tray"];

export async function assertLolLoaded(obs: OBSWebSocket): Promise<{ profile: string; collection: string }> {
  const p = await obs.call("GetProfileList");
  const c = await obs.call("GetSceneCollectionList");
  const r = { profile: String(p.currentProfileName), collection: String(c.currentSceneCollectionName) };
  if (r.profile !== LOL_NAME || r.collection !== LOL_NAME) throw new Error(`LoL 用の構成で起動していません（${r.profile} / ${r.collection}）。変更せずに中止します。`);
  return r;
}

async function ensureScene(obs: OBSWebSocket, name: string) {
  const { scenes } = await obs.call("GetSceneList");
  if (!(scenes as any[]).some((s) => s.sceneName === name)) await obs.call("CreateScene", { sceneName: name });
}
async function ensureInput(obs: OBSWebSocket, scene: string, name: string, kind: string, settings: Record<string, any>): Promise<number> {
  const { inputs } = await obs.call("GetInputList");
  if ((inputs as any[]).some((i) => i.inputName === name)) {
    await obs.call("SetInputSettings", { inputName: name, inputSettings: settings, overlay: true });
    const items = (await obs.call("GetSceneItemList", { sceneName: scene })).sceneItems as any[];
    const it = items.find((i) => i.sourceName === name);
    if (it) return it.sceneItemId;
    return (await obs.call("CreateSceneItem", { sceneName: scene, sourceName: name })).sceneItemId;
  }
  return (await obs.call("CreateInput", { sceneName: scene, inputName: name, inputKind: kind, inputSettings: settings })).sceneItemId;
}
async function addExisting(obs: OBSWebSocket, scene: string, name: string): Promise<number> {
  const items = (await obs.call("GetSceneItemList", { sceneName: scene })).sceneItems as any[];
  const it = items.find((i) => i.sourceName === name);
  return it ? it.sceneItemId : (await obs.call("CreateSceneItem", { sceneName: scene, sourceName: name })).sceneItemId;
}
async function fit(obs: OBSWebSocket, scene: string, id: number, bounds: "OBS_BOUNDS_SCALE_OUTER" | "OBS_BOUNDS_SCALE_INNER" | "OBS_BOUNDS_STRETCH") {
  await obs.call("SetSceneItemTransform", { sceneName: scene, sceneItemId: id, sceneItemTransform: {
    positionX: 960, positionY: 540, alignment: 0, boundsType: bounds, boundsAlignment: 0, boundsWidth: 1920, boundsHeight: 1080 } as any });
}
async function top(obs: OBSWebSocket, scene: string, id: number) {
  const items = (await obs.call("GetSceneItemList", { sceneName: scene })).sceneItems as any[];
  await obs.call("SetSceneItemIndex", { sceneName: scene, sceneItemId: id, sceneItemIndex: items.length - 1 });
}

/** シーンと入力を作る（同じ名前があれば設定を上書き）。 */
export async function buildScenes(obs: OBSWebSocket): Promise<Record<string, any>> {
  const vs = { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
  // SetVideoSettings は OBS 32.1.2 + websocket 5.7.3 で UI スレッドを止めた（2026-11-20 実測）。プロファイルの basic.ini で決め、ここでは読むだけ。
  void vs;
  for (const s of Object.values(SCENES)) await ensureScene(obs, s);
  // 試合映像（観戦は外側に合わせて全面、本人視点は内側に合わせて元のHUDを切らない）
  const game = { capture_mode: "window", window: LOL_WINDOW, priority: 2, capture_cursor: false, allow_transparency: false, capture_audio: true, anti_cheat_hook: true };
  const gS = await ensureInput(obs, SCENES.spectator, "GAME_LIVE", "game_capture", game);
  await fit(obs, SCENES.spectator, gS, "OBS_BOUNDS_SCALE_OUTER");
  const gP = await addExisting(obs, SCENES.pov, "GAME_LIVE");
  await fit(obs, SCENES.pov, gP, "OBS_BOUNDS_SCALE_INNER");
  const tp = await ensureInput(obs, SCENES.test, "TESTPATTERN", "ffmpeg_source", { local_file: PATTERN_FILE, is_local_file: true, looping: true, restart_on_activate: true, hw_decode: true, close_when_inactive: false });
  await fit(obs, SCENES.test, tp, "OBS_BOUNDS_STRETCH");
  // HUD（ブラウザー）。合図音は CUE トラックへ。
  const hud = { url: HUD_URL, width: 1920, height: 1080, fps_custom: true, fps: 60, reroute_audio: true, shutdown: false, restart_when_active: false, css: "body{background:transparent!important;margin:0;overflow:hidden}" };
  const h1 = await ensureInput(obs, SCENES.spectator, "HUD", "browser_source", hud);
  const h2 = await addExisting(obs, SCENES.pov, "HUD");
  const h3 = await addExisting(obs, SCENES.test, "HUD");
  for (const [sc, id] of [[SCENES.spectator, h1], [SCENES.pov, h2], [SCENES.test, h3]] as const) { await fit(obs, sc, id, "OBS_BOUNDS_STRETCH"); await top(obs, sc, id); }
  // 実況マイク（人の声）。検証中に部屋の音を録らないよう、作成時はミュート。本人が配信時に外す。
  const { inputs } = await obs.call("GetInputList");
  if (!(inputs as any[]).some((i) => i.inputName === "CAST")) {
    await obs.call("CreateInput", { sceneName: SCENES.spectator, inputName: "CAST", inputKind: "wasapi_input_capture", inputSettings: { device_id: "default" } });
    await addExisting(obs, SCENES.pov, "CAST");
  }
  await obs.call("SetInputMute", { inputName: "CAST", inputMuted: true });
  const tr = (on: number[]) => Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [String(n), on.includes(n)]));
  await obs.call("SetInputAudioTracks", { inputName: "GAME_LIVE", inputAudioTracks: tr([TRACKS.mix, TRACKS.gameLive]) as any });
  await obs.call("SetInputAudioTracks", { inputName: "TESTPATTERN", inputAudioTracks: tr([TRACKS.mix, TRACKS.gameLive]) as any });
  await obs.call("SetInputAudioTracks", { inputName: "CAST", inputAudioTracks: tr([TRACKS.mix, TRACKS.cast]) as any });
  await obs.call("SetInputAudioTracks", { inputName: "HUD", inputAudioTracks: tr([TRACKS.mix, TRACKS.cue]) as any });
  // Discord の Go Live は OBS のウィンドウ（プロジェクター）のプロセス音＝モニター出力を運ぶ。ゲーム音と合図音はモニターにも出す。
  for (const n of ["GAME_LIVE", "TESTPATTERN", "HUD"]) await obs.call("SetInputAudioMonitorType", { inputName: n, monitorType: "OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT" });
  await obs.call("SetInputAudioMonitorType", { inputName: "CAST", monitorType: "OBS_MONITORING_TYPE_NONE" });
  await obs.call("SetCurrentProgramScene", { sceneName: SCENES.spectator });
  const v = await obs.call("GetVideoSettings");
  return { video: v, scenes: (await obs.call("GetSceneList")).scenes, inputs: (await obs.call("GetInputList")).inputs };
}

/** 本人の元の構成で起動し直し、名前を確かめて閉じる（元の状態は「起動していない」なので最後に閉じる）。 */
export async function confirmOriginalLoads(): Promise<{ profile: string; collection: string; closed: string }> {
  if (obsPids().length) throw new Error("OBS が起動中のため、元の構成の起動確認をしない");
  if (sentinelFiles().length) throw new Error("異常終了の印が残っている（起動するとセーフモード確認が本人の画面に出る）");
  const pid = launchObs(["--disable-updater", "--minimize-to-tray"]);
  let p: any = null, c: any = null, closed = "";
  try {
    const obs = await connect(90_000);
    p = await obs.call("GetProfileList");
    c = await obs.call("GetSceneCollectionList");
    await obs.disconnect();
  } finally {
    closed = await closeObs(pid);
  }
  return { profile: String(p?.currentProfileName), collection: String(c?.currentSceneCollectionName), closed };
}

export async function runSetup(): Promise<{ code: 0 | 1 | 2; log: Record<string, any> }> {
  const log: Record<string, any> = { startedAt: new Date().toISOString() };
  if (obsPids().length) { log.blocked = "OBS が起動中。運用中の OBS は切り替えない。"; return { code: 2, log }; }
  if (sentinelFiles().length) { log.blocked = "前回の異常終了の印が残っている。起動するとセーフモード確認が本人の画面に出るので止める。"; return { code: 2, log }; }
  const base = prepareBaseline(process.argv.includes("--accept-current")); log.baseline = base;
  if (base.stop) { log.blocked = `元の控えと違うファイルがある（${base.differsFromOriginal.join(", ")}）。本人の変更か判別できないので止める。`; return { code: 2, log }; }
  const bk = { dir: base.preRun };
  log.files = writeLolFiles();
  const pid = launchObs(LOL_ARGS); log.pid = pid;
  let obs: OBSWebSocket | null = null;
  try {
    obs = await connect(90_000);
    log.loaded = await assertLolLoaded(obs);
    const built = await buildScenes(obs);
    log.video = built.video;
    log.scenes = (built.scenes as any[]).map((s) => s.sceneName);
    log.inputs = (built.inputs as any[]).map((i) => `${i.inputName}:${i.inputKind}`);
  } catch (e: any) {
    log.error = String(e?.message ?? e);
  } finally {
    try { await obs?.disconnect(); } catch {}
    log.closed = await closeObs(pid);
  }
  if (log.closed === "still-running") { log.error = (log.error ? log.error + " / " : "") + "OBS を閉じられない。復元は閉じてから npm run obs:restore"; return { code: 1, log }; }
  const { restoreFlow } = await import("./obs-restore.js");
  const r = await restoreFlow(bk.dir);
  log.restore = r.log;
  log.originalRelaunch = r.log.relaunch;
  log.compareFinal = r.log.final;
  const v = log.video;
  const ok = !log.error && log.closed !== "still-running" && v?.baseWidth === 1920 && v?.baseHeight === 1080 && v?.fpsNumerator === 60 && v?.fpsDenominator === 1
    && log.originalRelaunch?.profile === ORIGINAL.profile && log.originalRelaunch?.collection === ORIGINAL.collection
    && (log.compareFinal as any[])?.every((x) => x.same) && obsPids().length === 0 && sentinelFiles().length === 0;
  return { code: ok ? 0 : 1, log };
}
