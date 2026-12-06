// 自動ハイライトを本物の OBS で確かめる（OBS が閉じているときだけ）。
// 番号つきテストパターンを Program に出し、模擬試合のバロン（1545）で、番組サーバーが自動で
//   リプレイバッファー保存 → 「LoL リプレイ」へ切り替え → 場面の少し前から流す → 元のシーンへ戻す
// をするかを見る。流れたリプレイの絵が「過去のフレーム番号」かも、OBS のスクリーンショットで残す。
// 終わったら: 模擬を止める → リプレイバッファーを止める → Program を元に戻す → OBS を閉じる → 本人の既定を控えから戻す。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, launchObs, closeObs, obsPids, sentinelFiles, stamp, compareProtected, OBS_DIR, LOL_NAME } from "./obs-common.js";
import { backupNow, restoreProtected, SCENES, LOL_ARGS, assertLolLoaded } from "./obs-setup.js";
import { writeRun, type Check } from "./runlog.js";
import { REPLAY_SCENE } from "../src/server/highlights.js";
import { CLEAN_FILTER } from "../src/server/clean-replay.js";
import { execFileSync } from "node:child_process";

// LOLB_VERIFY_BASE: 本番を替える前に、新しいコードの番組サーバーを別のポートで試すとき（そのサーバーで中継をオンにして試し、終わったらオフに戻す）
const B = process.env.LOLB_VERIFY_BASE ?? "http://127.0.0.1:47820";
// LOLB_VERIFY_EXPECT_CLEAN=1: ゲーム映像だけのリプレイ（Source Record）で流れたことまで確かめる。フィルターは LOLB_CLEAN_SOURCE（既定 GAME_LIVE）に付く
const EXPECT_CLEAN = process.env.LOLB_VERIFY_EXPECT_CLEAN === "1";
const CLEAN_SOURCE = process.env.LOLB_CLEAN_SOURCE ?? "GAME_LIVE";
const runId = `highlight-${stamp()}`;
const out = join(process.cwd(), "evidence", "runs", runId);
mkdirSync(out, { recursive: true });
const checks: Check[] = [];
const ck = (id: string, pass: boolean, detail: any = null) => checks.push({ id, status: pass ? "pass" : "fail", detail });
const post = (p: string, b: unknown) => fetch(B + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const collFile = join(OBS_DIR, "basic", "scenes", `${LOL_NAME}.json`);

async function main(): Promise<number> {
  if (obsPids().length) { ck("gate.obs-closed", false, "OBS が起動中"); return 2; }
  // 前回の異常終了の印が残っていると、起動時に「セーフモードで起動しますか」が出る。LOL_ARGS は --disable-shutdown-check 付きなので、
  // --allow-stale-sentinel のときだけ印があっても進め、終わった後に印が OBS 自身の正常終了で消えたかを記録する（AI は印を消さない）
  const stale = sentinelFiles();
  if (stale.length && !process.argv.includes("--allow-stale-sentinel")) { ck("gate.no-crash-marker", false, stale); return 2; }
  if (stale.length) ck("gate.stale-sentinel-allowed", true, stale);
  const before = JSON.parse(readFileSync(collFile, "utf8"));
  const pre = backupNow("before verify:highlight");
  const pid = launchObs(LOL_ARGS);
  const obs = await connect(90_000, 0xffff);
  const switches: { t: number; scene: string }[] = [];
  const t0 = Date.now();
  let shots: Record<string, string> = {};
  let hl: any = null;
  try {
    await assertLolLoaded(obs);
    const orig = (await obs.call("GetCurrentProgramScene")).currentProgramSceneName;
    obs.on("CurrentProgramSceneChanged", (d: any) => switches.push({ t: (Date.now() - t0) / 1000, scene: d.sceneName }));
    await obs.call("SetCurrentProgramScene", { sceneName: SCENES.test });
    // 番組サーバーを OBS につなぎ、リプレイバッファーが埋まるのを待つ
    if (B !== "http://127.0.0.1:47820") ck("isolated.broadcast-on", (await post("/api/broadcast", { enabled: true }))?.enabled === true);
    const stats0 = await obs.call("GetStats").catch(() => null);
    await post("/api/highlight", { enabled: true });
    await post("/api/source", { source: "fixture", mode: "spectator", start: 1536, speed: 1, layout: "broadcast", highlights: true });
    for (let i = 0; i < 30; i++) { hl = await post("/api/highlight", { check: true }); if (hl.replay?.ready) break; await sleep(1000); }
    ck("server.replay-ready", !!hl.replay?.ready, hl.replay);
    // バロン（1545）→ 4秒静か → 1549 前後で流れるはず。最大 45 秒待つ
    const until = Date.now() + 45_000;
    let sawReplay = false;
    let replayAtMs = 0, backTo: { scene: string; afterSec: number } | null = null;
    while (Date.now() < until) {
      const cur = (await obs.call("GetCurrentProgramScene")).currentProgramSceneName;
      if (cur === REPLAY_SCENE && !sawReplay) {
        sawReplay = true;
        replayAtMs = Date.now();
        await sleep(1500);
        const img = await obs.call("GetSourceScreenshot", { sourceName: REPLAY_SCENE, imageFormat: "jpg", imageWidth: 960, imageHeight: 540 });
        const p = join(out, "replay-program.jpg"); writeFileSync(p, Buffer.from(String(img.imageData).split(",")[1], "base64")); shots.replay = p;
        const st = await obs.call("GetMediaInputStatus", { inputName: "REPLAY" });
        shots.media = JSON.stringify(st);
      }
      if (sawReplay && cur !== REPLAY_SCENE) { backTo = { scene: cur, afterSec: (Date.now() - replayAtMs) / 1000 }; break; }
      await sleep(250);
    }
    hl = await (await fetch(B + "/api/highlight")).json();
    const st = await (await fetch(B + "/api/status")).json().catch(() => null);
    ck("obs.switched-to-replay", switches.some((s) => s.scene === REPLAY_SCENE), switches);
    // 切り替えの知らせ（イベント）は取りこぼすことがある（2026-11-20 実測）。Program を直接見て確かめる
    ck("obs.returned-to-previous-scene", backTo?.scene === SCENES.test && backTo.afterSec < 14, backTo);
    ck("replay.started-before-the-moment", !!hl.replay?.lastSeek && Math.abs(hl.replay.lastSeek.gotMs - hl.replay.lastSeek.wantMs) < 1500, hl.replay?.lastSeek);
    ck("server.highlight-logged-ok", (hl.log as any[]).some((x) => x.ok === true), hl.log);
    ck("replay.file-saved", !!hl.replay?.lastFile, hl.replay?.lastFile);
    const m = shots.media ? JSON.parse(shots.media) : null;
    ck("replay.cursor-near-end-not-start", !!m && m.mediaDuration > 0 && m.mediaCursor > 1000, m);
    // HUD 側（番組の場面）もリプレイ表示に入って戻った
    ck("hud.scene-went-replay-and-back", (st?.sceneLog ?? []).some((x: any) => x.to === "replay") && (st?.sceneLog ?? []).some((x: any) => x.from === "replay"), st?.sceneLog);
    if (EXPECT_CLEAN) {
      ck("clean.route-source-record", hl.replay?.route === "source-record", { route: hl.replay?.route, cleanError: hl.replay?.cleanError, clean: hl.replay?.clean });
      const f = String(hl.replay?.lastFile ?? "");
      let probe: any = null;
      try { probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", f], { encoding: "utf8", windowsHide: true })); } catch (e: any) { probe = { err: String(e?.message ?? e).slice(0, 200) }; }
      const v = probe?.streams?.find((x: any) => x.codec_type === "video");
      ck("clean.file-probed", !!v && Number(probe.format?.duration) > 5, { f, v, duration: probe?.format?.duration, err: probe?.err });
      // 保存したファイルの1コマ（HUD が焼き込まれていないかを目で見る）と、比べるための同じ時刻の Program
      try { execFileSync("ffmpeg", ["-v", "error", "-y", "-sseof", "-3", "-i", f, "-frames:v", "1", "-vf", "scale=960:-2", join(out, "clean-frame.jpg")], { windowsHide: true }); shots.cleanFrame = join(out, "clean-frame.jpg"); } catch {}
      const stats1 = await obs.call("GetStats").catch(() => null);
      ck("clean.no-extra-dropped-frames", !!stats0 && !!stats1 && (stats1.outputSkippedFrames - stats0.outputSkippedFrames) <= 5 && (stats1.renderSkippedFrames - stats0.renderSkippedFrames) <= 30, { before: stats0 && { o: stats0.outputSkippedFrames, r: stats0.renderSkippedFrames }, after: stats1 && { o: stats1.outputSkippedFrames, r: stats1.renderSkippedFrames } });
    }
    // 片付け
    await post("/api/source", { source: "live" });
    await post("/api/highlight", { stop: true });
    if (EXPECT_CLEAN) {
      const fs = await obs.call("GetSourceFilter", { sourceName: CLEAN_SOURCE, filterName: CLEAN_FILTER }).catch(() => null);
      ck("clean.filter-disabled-after-stop", fs?.filterEnabled === false, fs && { enabled: fs.filterEnabled, duration: fs.filterSettings?.replay_duration });
      // 試験用に TESTPATTERN へ付けたフィルターは外す（GAME_LIVE のものは番組サーバーが毎回用意する）
      if (CLEAN_SOURCE !== "GAME_LIVE") await obs.call("RemoveSourceFilter", { sourceName: CLEAN_SOURCE, filterName: CLEAN_FILTER }).catch(() => {});
    }
    if (B !== "http://127.0.0.1:47820") await post("/api/broadcast", { enabled: false }).catch(() => {});
    await obs.call("StopReplayBuffer").catch(() => {});
    await obs.call("SetCurrentProgramScene", { sceneName: orig });
    await sleep(1500);
  } finally {
    try { await obs.disconnect(); } catch {}
  }
  const closed = await closeObs(pid, 90_000);
  ck("obs.closed", closed !== "still-running", closed);
  if (closed === "still-running") return 1;
  restoreProtected(pre);
  ck("restore.user-defaults-match-prerun", compareProtected(pre).every((c) => c.same || c.backup == null));
  ck("obs.no-sentinel-left", sentinelFiles().length === 0, sentinelFiles());
  const after = JSON.parse(readFileSync(collFile, "utf8"));
  ck("collection.program-scene-unchanged", before.current_program_scene === after.current_program_scene, [before.current_program_scene, after.current_program_scene]);
  writeFileSync(join(out, "detail.json"), JSON.stringify({ switches, shots, hl }, null, 1));
  return checks.every((c) => c.status === "pass") ? 0 : 1;
}

const code = await main().catch((e) => { ck("fatal", false, String(e?.stack ?? e)); return 1; });
writeRun(out, { kind: "verify-highlight", runId, exit: code, inputType: "synthetic-pattern", checks });
console.log(JSON.stringify({ code, out, checks: checks.map((c) => `${c.status.toUpperCase()} ${c.id}`) }, null, 1));
process.exit(code);
