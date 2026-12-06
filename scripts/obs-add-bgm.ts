// 今の「LoL JP Broadcast」シーンコレクションに、待機画面の BGM（ブラウザーソース BGM = /overlay/standby-bgm.html）だけを足す。
// obs:add-caster と同じ手順: OBS が閉じていることを確かめる → 設定とコレクションを控える → LoL のプロファイルで OBS を起動 → BGM を観戦・本人視点の2シーンに足す
//   → OBS を閉じる → 本人の既定（user.ini・global.ini など）を控えから戻す → BGM 以外の全ソース・全シーンの並びが前と同じかを照合する。
// 音: BGM は CASTER と同じ行き先（配信ミックス 1 と CAST 4 のトラック・モニターにも出す＝Speakers へ出て Discord に届き、あなたの耳には届かない）。
//     鳴るのは番組の待機（waiting）の間で、castroute の門番が「声の経路が安全」と判定したときだけ（src/server/main.ts の standbyPublic の bgm.on）。
// 戻し方: npm run obs:restore（控えから戻す）。BGM のソースだけを外すなら OBS で BGM を削除する（本人の判断）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, launchObs, closeObs, obsPids, sentinelFiles, stamp, compareProtected, OBS_DIR, LOL_NAME } from "./obs-common.js";
import { backupNow, restoreProtected, SCENES, TRACKS, LOL_ARGS, assertLolLoaded } from "./obs-setup.js";
import { writeRun, type Check } from "./runlog.js";

export const BGM_URL = "http://127.0.0.1:47820/overlay/standby-bgm.html";
const ROOT = process.cwd();
const runId = `bgm-obs-${stamp()}`;
const out = join(ROOT, "evidence", "runs", runId);
mkdirSync(out, { recursive: true });
const checks: Check[] = [];
const ck = (id: string, pass: boolean, detail: any = null) => checks.push({ id, status: pass ? "pass" : "fail", detail });
const collFile = join(OBS_DIR, "basic", "scenes", `${LOL_NAME}.json`);

type Coll = { sources: any[]; current_scene?: string; current_program_scene?: string };
const ADDED = new Set(["BGM"]);
const read = (): Coll => JSON.parse(readFileSync(collFile, "utf8"));
/** BGM 以外の、比べるべき中身（設定・トラック・モニター・音量・ミュート・シーンの並び） */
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
  const pre = backupNow("before obs:add-bgm");
  const collBackup = join(ROOT, "backup", `lol-collection-${stamp()}.json`);
  copyFileSync(collFile, collBackup);
  const before = read();
  const pid = launchObs(LOL_ARGS);
  let built: any = null, error: string | null = null;
  const obs = await connect(90_000).catch((e) => { error = String(e?.message ?? e); return null; });
  try {
    if (obs) {
      await assertLolLoaded(obs);
      const settings = { url: BGM_URL, width: 400, height: 300, fps_custom: true, fps: 30, reroute_audio: true, shutdown: false, restart_when_active: false, css: "body{background:transparent!important;margin:0;overflow:hidden}" };
      const { inputs } = await obs.call("GetInputList");
      if (!(inputs as any[]).some((i) => i.inputName === "BGM")) await obs.call("CreateInput", { sceneName: SCENES.spectator, inputName: "BGM", inputKind: "browser_source", inputSettings: settings });
      else await obs.call("SetInputSettings", { inputName: "BGM", inputSettings: settings, overlay: true });
      for (const sc of [SCENES.spectator, SCENES.pov]) {
        const items = (await obs.call("GetSceneItemList", { sceneName: sc })).sceneItems as any[];
        const it = items.find((i) => i.sourceName === "BGM");
        const id = it ? it.sceneItemId : (await obs.call("CreateSceneItem", { sceneName: sc, sourceName: "BGM" })).sceneItemId;
        // 音だけのソース。画面の外（右下の外）に置き、絵には出さない。並びは一番下（ほかのソースの重なりを変えない）
        await obs.call("SetSceneItemTransform", { sceneName: sc, sceneItemId: id, sceneItemTransform: { positionX: 1920, positionY: 1080, alignment: 5, scaleX: 1, scaleY: 1 } as any });
        await obs.call("SetSceneItemIndex", { sceneName: sc, sceneItemId: id, sceneItemIndex: 0 });
      }
      const tr = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [String(n), n === TRACKS.mix || n === TRACKS.cast]));
      await obs.call("SetInputAudioTracks", { inputName: "BGM", inputAudioTracks: tr as any });
      await obs.call("SetInputAudioMonitorType", { inputName: "BGM", monitorType: "OBS_MONITORING_TYPE_NONE" });
      built = {
        tracks: (await obs.call("GetInputAudioTracks", { inputName: "BGM" })).inputAudioTracks,
        monitor: (await obs.call("GetInputAudioMonitorType", { inputName: "BGM" })).monitorType,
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
  const bs = after.sources.find((s) => s.name === "BGM");
  ck("bgm.saved", !!bs && bs.settings?.url === BGM_URL && bs.settings?.reroute_audio === true, bs ? { url: bs.settings?.url, reroute: bs.settings?.reroute_audio, mixers: bs.mixers, monitoring_type: bs.monitoring_type } : null);
  ck("bgm.tracks-mix-and-cast", (bs?.mixers & 63) === ((1 << (TRACKS.mix - 1)) | (1 << (TRACKS.cast - 1))), bs?.mixers);
  // CASTER と同じモニターの扱い（モニター先は LoL のプロファイルの Speakers。あなたの耳かどうかは castroute が毎回判定し、危なければ BGM を鳴らさない）
  ck("bgm.monitor-same-as-caster", bs?.monitoring_type === 0 && bs?.monitoring_type === after.sources.find((s) => s.name === "CASTER")?.monitoring_type, { bgm: bs?.monitoring_type, caster: after.sources.find((s) => s.name === "CASTER")?.monitoring_type });
  for (const sc of [SCENES.spectator, SCENES.pov]) {
    const s = after.sources.find((x) => x.name === sc);
    const names = (s?.settings?.items ?? []).map((i: any) => i.name);
    ck(`bgm.in:${sc}`, names.includes("BGM"), names);
  }
  ck("collection.program-scene-unchanged", before.current_program_scene === after.current_program_scene && before.current_scene === after.current_scene, { before: [before.current_scene, before.current_program_scene], after: [after.current_scene, after.current_program_scene] });
  writeFileSync(join(out, "detail.json"), JSON.stringify({ pre, collBackup, built, changed }, null, 1));
  return checks.every((c) => c.status === "pass") ? 0 : 1;
}

const code = await main().catch((e) => { ck("fatal", false, String(e?.stack ?? e)); return 1; });
writeRun(out, { kind: "obs-add-bgm", runId, exit: code, inputType: "none", checks });
console.log(JSON.stringify({ code, out, checks: checks.map((c) => `${c.status.toUpperCase()} ${c.id}`) }, null, 1));
process.exit(code);
