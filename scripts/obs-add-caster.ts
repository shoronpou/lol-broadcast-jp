// 今の「LoL JP Broadcast」シーンコレクションに、実況の声（ブラウザーソース CASTER = /caster）と、自動ハイライト用の「LoL リプレイ」シーンだけを足す。
// あなたが作り込んだ今のシーンは作り直さない（obs:setup はコレクションを白紙から作るので使わない）。
// 手順: OBS が閉じていることを確かめる → 設定とコレクションを控える → LoL のプロファイルで OBS を起動 → CASTER を観戦・本人視点の2シーンの最前面に足す
//       → OBS を閉じる → 本人の既定（user.ini・global.ini など）を控えから戻す → CASTER 以外の全ソース・全シーンの並びが前と同じかを照合する。
// 音: CASTER は配信ミックス（1）と CAST（4）トラックへ。スピーカーへのモニターはオフ。
// リプレイ: REPLAY（保存したリプレイを流すメディアソース）を全面に、右上に生の試合（GAME_LIVE）を小さく。リプレイの音は配信に出さない（過去の実況が二重に鳴るため）。生の試合音は小窓から続く。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, launchObs, closeObs, obsPids, sentinelFiles, stamp, compareProtected, OBS_DIR, LOL_NAME } from "./obs-common.js";
import { backupNow, restoreProtected, SCENES, TRACKS, LOL_ARGS, assertLolLoaded } from "./obs-setup.js";
import { writeRun, type Check } from "./runlog.js";
import { REPLAY_SCENE, REPLAY_INPUT } from "../src/server/highlights.js";

export const CASTER_URL = "http://127.0.0.1:47820/caster";
const ROOT = process.cwd();
const runId = `caster-obs-${stamp()}`;
const out = join(ROOT, "evidence", "runs", runId);
mkdirSync(out, { recursive: true });
const checks: Check[] = [];
const ck = (id: string, pass: boolean, detail: any = null) => checks.push({ id, status: pass ? "pass" : "fail", detail });
const collFile = join(OBS_DIR, "basic", "scenes", `${LOL_NAME}.json`);

type Coll = { sources: any[]; current_scene?: string; current_program_scene?: string };
const ADDED = new Set(["CASTER", REPLAY_INPUT, REPLAY_SCENE]);
const read = (): Coll => JSON.parse(readFileSync(collFile, "utf8"));
/** CASTER 以外の、比べるべき中身（設定・トラック・モニター・音量・ミュート・シーンの並び） */
function essence(c: Coll) {
  const m: Record<string, any> = {};
  for (const s of c.sources) {
    if (ADDED.has(s.name)) continue;
    const items = s.id === "scene" ? (s.settings?.items ?? []).filter((i: any) => !ADDED.has(i.name)).map((i: any) => ({ name: i.name, visible: i.visible, pos: i.pos, scale: i.scale, bounds: i.bounds, bounds_type: i.bounds_type, crop_left: i.crop_left, crop_top: i.crop_top, crop_right: i.crop_right, crop_bottom: i.crop_bottom })) : null;
    m[s.name] = { id: s.id, settings: s.id === "scene" ? null : s.settings, items, mixers: s.mixers, monitoring_type: s.monitoring_type, volume: s.volume, muted: s.muted, filters: (s.filters ?? []).map((f: any) => [f.name, f.settings]) };
  }
  return m;
}

async function main(): Promise<number> {
  if (obsPids().length) { ck("gate.obs-closed", false, "OBS が起動中。閉じてから実行する（運用中の OBS は切り替えない）"); return 2; }
  if (sentinelFiles().length) { ck("gate.no-crash-marker", false, sentinelFiles()); return 2; }
  if (!existsSync(collFile)) { ck("gate.collection-exists", false, collFile); return 2; }
  const pre = backupNow("before obs:add-caster");
  const collBackup = join(ROOT, "backup", `lol-collection-${stamp()}.json`);
  copyFileSync(collFile, collBackup);
  const before = read();
  const pid = launchObs(LOL_ARGS);
  let built: any = null, error: string | null = null;
  const obs = await connect(90_000).catch((e) => { error = String(e?.message ?? e); return null; });
  try {
    if (obs) {
      await assertLolLoaded(obs);
      const settings = { url: CASTER_URL, width: 1920, height: 1080, fps_custom: true, fps: 30, reroute_audio: true, shutdown: false, restart_when_active: false, css: "body{background:transparent!important;margin:0;overflow:hidden}" };
      const { inputs } = await obs.call("GetInputList");
      if (!(inputs as any[]).some((i) => i.inputName === "CASTER")) await obs.call("CreateInput", { sceneName: SCENES.spectator, inputName: "CASTER", inputKind: "browser_source", inputSettings: settings });
      else await obs.call("SetInputSettings", { inputName: "CASTER", inputSettings: settings, overlay: true });
      for (const sc of [SCENES.spectator, SCENES.pov]) {
        let items = (await obs.call("GetSceneItemList", { sceneName: sc })).sceneItems as any[];
        let it = items.find((i) => i.sourceName === "CASTER");
        const id = it ? it.sceneItemId : (await obs.call("CreateSceneItem", { sceneName: sc, sourceName: "CASTER" })).sceneItemId;
        await obs.call("SetSceneItemTransform", { sceneName: sc, sceneItemId: id, sceneItemTransform: { positionX: 960, positionY: 540, alignment: 0, boundsType: "OBS_BOUNDS_STRETCH", boundsAlignment: 0, boundsWidth: 1920, boundsHeight: 1080 } as any });
        items = (await obs.call("GetSceneItemList", { sceneName: sc })).sceneItems as any[];
        await obs.call("SetSceneItemIndex", { sceneName: sc, sceneItemId: id, sceneItemIndex: items.length - 1 });
      }
      const tr = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [String(n), n === TRACKS.mix || n === TRACKS.cast]));
      await obs.call("SetInputAudioTracks", { inputName: "CASTER", inputAudioTracks: tr as any });
      await obs.call("SetInputAudioMonitorType", { inputName: "CASTER", monitorType: "OBS_MONITORING_TYPE_NONE" });
      // 自動ハイライト用のシーン
      const { scenes } = await obs.call("GetSceneList");
      if (!(scenes as any[]).some((x) => x.sceneName === REPLAY_SCENE)) await obs.call("CreateScene", { sceneName: REPLAY_SCENE });
      const inputs2 = (await obs.call("GetInputList")).inputs as any[];
      const media = { local_file: "", is_local_file: true, looping: false, restart_on_activate: true, close_when_inactive: true, hw_decode: true };
      if (!inputs2.some((i) => i.inputName === REPLAY_INPUT)) await obs.call("CreateInput", { sceneName: REPLAY_SCENE, inputName: REPLAY_INPUT, inputKind: "ffmpeg_source", inputSettings: media });
      const place = async (name: string, t: any) => {
        const items = (await obs.call("GetSceneItemList", { sceneName: REPLAY_SCENE })).sceneItems as any[];
        const it = items.find((i) => i.sourceName === name);
        const id = it ? it.sceneItemId : (await obs.call("CreateSceneItem", { sceneName: REPLAY_SCENE, sourceName: name })).sceneItemId;
        await obs.call("SetSceneItemTransform", { sceneName: REPLAY_SCENE, sceneItemId: id, sceneItemTransform: t });
        const n = ((await obs.call("GetSceneItemList", { sceneName: REPLAY_SCENE })).sceneItems as any[]).length;
        await obs.call("SetSceneItemIndex", { sceneName: REPLAY_SCENE, sceneItemId: id, sceneItemIndex: n - 1 });
      };
      const full = { positionX: 960, positionY: 540, alignment: 0, boundsType: "OBS_BOUNDS_STRETCH", boundsAlignment: 0, boundsWidth: 1920, boundsHeight: 1080 };
      await place(REPLAY_INPUT, full);
      await place("GAME_LIVE", { positionX: 1904, positionY: 112, alignment: 4 | 2 /* 上・右 */, boundsType: "OBS_BOUNDS_SCALE_INNER", boundsAlignment: 0, boundsWidth: 416, boundsHeight: 234 });
      await place("HUD", full);
      await place("CASTER", full);
      const tr3 = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [String(n), n === TRACKS.gameReplay]));
      await obs.call("SetInputAudioTracks", { inputName: REPLAY_INPUT, inputAudioTracks: tr3 as any });
      await obs.call("SetInputAudioMonitorType", { inputName: REPLAY_INPUT, monitorType: "OBS_MONITORING_TYPE_NONE" });
      built = {
        replayScene: ((await obs.call("GetSceneItemList", { sceneName: REPLAY_SCENE })).sceneItems as any[]).map((i) => i.sourceName),
        tracks: (await obs.call("GetInputAudioTracks", { inputName: "CASTER" })).inputAudioTracks,
        monitor: (await obs.call("GetInputAudioMonitorType", { inputName: "CASTER" })).monitorType,
        scenes: Object.fromEntries(await Promise.all([SCENES.spectator, SCENES.pov].map(async (sc) => [sc, ((await obs.call("GetSceneItemList", { sceneName: sc })).sceneItems as any[]).map((i) => i.sourceName)]))),
      };
    }
  } catch (e: any) { error = String(e?.message ?? e); }
  try { await obs?.disconnect(); } catch {}
  const closed = await closeObs(pid, 90_000);
  ck("obs.closed", closed !== "still-running", closed);
  if (closed === "still-running") { ck("restore.skipped", false, "OBS を閉じられない。閉じてから npm run obs:restore -- --from=prerun"); return 1; }
  const restored = restoreProtected(pre);
  const cmp = compareProtected(pre);
  ck("restore.user-defaults-match-prerun", cmp.every((c) => c.same || c.backup == null), { restored, cmp: cmp.filter((c) => !c.same) });
  ck("build.no-error", !error, error);
  const after = read();
  const e0 = essence(before), e1 = essence(after);
  const changed = Object.keys({ ...e0, ...e1 }).filter((k) => JSON.stringify(e0[k]) !== JSON.stringify(e1[k]));
  ck("collection.others-unchanged", changed.length === 0, changed);
  const cs = after.sources.find((s) => s.name === "CASTER");
  ck("caster.saved", !!cs && cs.settings?.url === CASTER_URL && cs.settings?.reroute_audio === true, cs ? { url: cs.settings?.url, reroute: cs.settings?.reroute_audio, mixers: cs.mixers, monitoring_type: cs.monitoring_type } : null);
  // mixers の 7・8 ビットは OBS が常に立てる（GAME_LIVE も 195）。1〜6 番だけ比べる
  ck("caster.tracks-mix-and-cast", (cs?.mixers & 63) === ((1 << (TRACKS.mix - 1)) | (1 << (TRACKS.cast - 1))), cs?.mixers);
  ck("caster.monitor-off", cs?.monitoring_type === 0, cs?.monitoring_type);
  for (const sc of [SCENES.spectator, SCENES.pov]) {
    const s = after.sources.find((x) => x.name === sc);
    const names = (s?.settings?.items ?? []).map((i: any) => i.name);
    ck(`caster.top-of:${sc}`, names[names.length - 1] === "CASTER", names);
  }
  const rs = after.sources.find((x) => x.name === REPLAY_SCENE);
  const rItems = (rs?.settings?.items ?? []).map((i: any) => i.name);
  ck("replay.scene-order", JSON.stringify(rItems) === JSON.stringify([REPLAY_INPUT, "GAME_LIVE", "HUD", "CASTER"]), rItems);
  const ri = after.sources.find((x) => x.name === REPLAY_INPUT);
  ck("replay.audio-not-on-air", !!ri && (ri.mixers & 63) === (1 << (TRACKS.gameReplay - 1)) && (ri.monitoring_type ?? 0) === 0, ri ? { mixers: ri.mixers, monitoring_type: ri.monitoring_type } : null);
  // 番組で今出しているシーン（Program）を勝手に変えていない
  ck("collection.program-scene-unchanged", before.current_program_scene === after.current_program_scene && before.current_scene === after.current_scene, { before: [before.current_scene, before.current_program_scene], after: [after.current_scene, after.current_program_scene] });
  writeFileSync(join(out, "detail.json"), JSON.stringify({ pre, collBackup, built, changed }, null, 1));
  return checks.every((c) => c.status === "pass") ? 0 : 1;
}

const code = await main().catch((e) => { ck("fatal", false, String(e?.stack ?? e)); return 1; });
writeRun(out, { kind: "obs-add-caster", runId, exit: code, inputType: "none", checks });
console.log(JSON.stringify({ code, out, checks: checks.map((c) => `${c.status.toUpperCase()} ${c.id}`) }, null, 1));
process.exit(code);
