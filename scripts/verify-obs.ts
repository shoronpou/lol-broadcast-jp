// LoL 用 OBS 構成を実際に起動して確かめる。終了コード 0 合格 / 1 失敗 / 2 未検証あり（ゲーム未起動など）。
// 数えないもの: 設定ファイル上の値（OBS が実際に返した値だけ数える）、ゲームの代わりのテストパターンでの合格をゲーム取り込みの合格に流用すること。
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { PNG } from "pngjs";
import { ROOT } from "../src/server/paths.js";
import { connect, launchObs, closeObs, obsPids, sentinelFiles, stamp, secretLeakCheck, OBS_DIR } from "./obs-common.js";
import { LOL_ARGS, SCENES, PATTERN_FILE, prepareBaseline, assertLolLoaded, TRACKS } from "./obs-setup.js";
import { restoreFlow } from "./obs-restore.js";
import { decode, probe } from "./framecode.js";
import { PATTERN } from "./make-testpattern-const.js";
import { writeRun } from "./runlog.js";
import { withSourceRestored } from "./server-source.js";

type Check = { id: string; status: "pass" | "fail" | "unverified"; detail: any };
const checks: Check[] = [];
const add = (id: string, ok: boolean | null, detail: any) => checks.push({ id, status: ok == null ? "unverified" : ok ? "pass" : "fail", detail });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const runId = `obs-${stamp()}`;
const outDir = join(ROOT, "evidence", "runs", runId);
mkdirSync(outDir, { recursive: true });
const HUD = "http://127.0.0.1:47820";
let recPath: string | null = null;
let obsVersion: string | null = null;

function decodePngBits(png: PNG): number | null {
  const W = png.width; let n = 0;
  for (let b = 0; b < PATTERN.bits; b++) {
    const x = Math.round((b + 0.5) * PATTERN.cellW * (W / 1920));
    const lum = (y: number) => { const i = (Math.round(y * (png.height / 1080)) * W + x) * 4; return 0.299 * png.data[i] + 0.587 * png.data[i + 1] + 0.114 * png.data[i + 2]; };
    const a = lum(PATTERN.y0 + 30), c = lum(PATTERN.y0 + 90);
    if (Math.abs(a - c) < 60) return null;
    n = n * 2 + (a > c ? 1 : 0);
  }
  return n;
}
const px = (png: PNG, x: number, y: number) => { const i = (y * png.width + x) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]]; };

async function main(): Promise<0 | 1 | 2> {
  const pre: Record<string, any> = {};
  if (obsPids().length) { add("gate.obs-not-running", false, "OBS が起動中。運用中の OBS は切り替えない"); return 2; }
  if (sentinelFiles().length) { add("gate.no-crash-marker", false, sentinelFiles()); return 2; }
  const health = await fetch(HUD + "/health").then((r) => r.text()).catch(() => "");
  if (health.trim() !== "ok") { add("gate.hud-server", false, "127.0.0.1:47820 が応答しない"); return 1; }
  if (!existsSync(PATTERN_FILE)) { add("gate.testpattern", false, PATTERN_FILE); return 1; }
  const base = prepareBaseline(false); pre.baseline = base;
  if (base.stop) { add("gate.original-unchanged", false, base.differsFromOriginal); return 2; }

  // HUD は模擬データの観戦で動かしておく（静止させず 1x で進める）
  await fetch(HUD + "/api/source", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "fixture", mode: "spectator", start: 1250, speed: 1, layout: "broadcast" }) });
  await fetch(HUD + "/api/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd: "live" }) });

  const pid = launchObs(LOL_ARGS);
  let obs: any = null;
  try {
    obs = await connect(90_000);
    const loaded = await assertLolLoaded(obs); add("obs.lol-profile-loaded", true, loaded);
    const ver = await obs.call("GetVersion"); obsVersion = `obs ${ver.obsVersion} / websocket ${ver.obsWebSocketVersion}`;
    const v = await obs.call("GetVideoSettings");
    add("obs.video-1080p60", v.baseWidth === 1920 && v.baseHeight === 1080 && v.outputWidth === 1920 && v.outputHeight === 1080 && v.fpsNumerator === 60 && v.fpsDenominator === 1, v);

    // 音声の割り当て
    const want: Record<string, number[]> = { GAME_LIVE: [TRACKS.mix, TRACKS.gameLive], CAST: [TRACKS.mix, TRACKS.cast], HUD: [TRACKS.mix, TRACKS.cue], TESTPATTERN: [TRACKS.mix, TRACKS.gameLive] };
    const audio: Record<string, any> = {}; let audioOk = true;
    for (const [name, on] of Object.entries(want)) {
      const t = (await obs.call("GetInputAudioTracks", { inputName: name })).inputAudioTracks;
      const m = (await obs.call("GetInputAudioMonitorType", { inputName: name })).monitorType;
      const mute = (await obs.call("GetInputMute", { inputName: name })).inputMuted;
      const actual = Object.entries(t).filter(([, x]) => x).map(([k]) => Number(k));
      audio[name] = { tracks: actual, monitor: m, muted: mute };
      if (JSON.stringify(actual.sort()) !== JSON.stringify([...on].sort())) audioOk = false;
    }
    add("obs.audio-tracks", audioOk, audio);
    add("obs.cast-muted-during-test", audio.CAST?.muted === true, "検証中に部屋の音を録らない");

    // ゲーム取り込みの設定（ゲームが起動していなければ未検証）
    const g = (await obs.call("GetInputSettings", { inputName: "GAME_LIVE" })).inputSettings;
    let lolRunning = false;
    try { lolRunning = execFileSync("tasklist", ["/FI", "IMAGENAME eq League of Legends.exe", "/NH"], { encoding: "utf8" }).includes("League of Legends.exe"); } catch {}
    add("obs.game-capture-configured", g.capture_mode === "window" && String(g.window).includes("League of Legends.exe"), { capture_mode: g.capture_mode, window: g.window, capture_audio: g.capture_audio });
    add("obs.game-capture-live", lolRunning ? null : null, lolRunning ? "LoL 起動中: 別の手順（本人の操作中）で確認する" : "LoL 未起動のため未検証");

    // テストパターン＋HUD を Program に出し、合成後の画を確かめる
    await obs.call("SetCurrentProgramScene", { sceneName: SCENES.test });
    await sleep(5000);
    const shot = await obs.call("GetSourceScreenshot", { sourceName: SCENES.test, imageFormat: "png", imageWidth: 1920, imageHeight: 1080 });
    const pngBuf = Buffer.from(String(shot.imageData).split(",")[1], "base64");
    writeFileSync(join(outDir, "program_test_scene.png"), pngBuf);
    const png = PNG.sync.read(pngBuf);
    const n = decodePngBits(png);
    const topBar = px(png, 700, 40), table = px(png, 800, 900), body = px(png, 960, 300);
    // パネルは不透明度 97.5%。下の色がわずかに透けるので、どの成分も 80 未満なら HUD が乗っているとみなす（下の帯は 200 以上）
    const dark = (c: number[]) => Math.max(...c) < 80;
    add("program.testpattern-visible-under-hud", n != null, { frameNumber: n });
    add("program.hud-composited", dark(topBar) && dark(table), { topBar, table });
    add("program.hud-body-transparent", !dark(body) || (body[0] + body[1] + body[2]) > 60, { body, note: "テストパターンの中央がHUDに塗られていない" });

    // 10秒録画して、固有フレーム数と落ちたフレームを数える
    const s0 = await obs.call("GetStats");
    await obs.call("StartRecord");
    await sleep(12_500);
    const stop = await obs.call("StopRecord");
    await sleep(1500);
    const s1 = await obs.call("GetStats");
    const rec = String(stop.outputPath);
    const render = { total: s1.renderTotalFrames - s0.renderTotalFrames, skipped: s1.renderSkippedFrames - s0.renderSkippedFrames };
    const output = { total: s1.outputTotalFrames - s0.outputTotalFrames, skipped: s1.outputSkippedFrames - s0.outputSkippedFrames };
    add("obs.render-no-lag", render.skipped <= Math.ceil(render.total * 0.001), { render, activeFps: s1.activeFps });
    add("obs.output-no-skip", output.skipped <= Math.ceil(output.total * 0.001), { output });
    const info = probe(rec);
    const dec = await decode(rec, { windowSec: 10, startSec: 1, maxSec: 10 });
    const w = dec.windows[0];
    add("record.1080p60", info.width === 1920 && info.height === 1080 && info.fps === "60/1", info);
    // 録画に5本の音声トラックが別々に入り、試験音は GAME_LIVE（2）に、消音中の CAST（4）は無音であること
    const streams = execFileSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index:stream_tags=title", "-of", "csv=p=0", rec], { encoding: "utf8" }).trim().split(/\r?\n/).filter(Boolean);
    // volumedetect の結果は ffmpeg の stderr に出る
    const vol = (n: number) => spawnSync("ffmpeg", ["-hide_banner", "-t", "8", "-i", rec, "-map", `0:a:${n}`, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" }).stderr ?? "";
    const maxDb = (n: number) => { const m = /max_volume: (-?[\d.]+|-inf) dB/.exec(vol(n)); return m ? (m[1] === "-inf" ? -999 : Number(m[1])) : null; };
    const levels = streams.length >= 5 ? { mix: maxDb(0), gameLive: maxDb(1), gameReplay: maxDb(2), cast: maxDb(3), cue: maxDb(4) } : null;
    add("record.five-audio-tracks", streams.length === 5, { streams });
    add("record.testtone-on-game-live-track", levels != null && levels.gameLive != null && levels.gameLive > -40, levels);
    add("record.cast-track-silent-while-muted", levels != null && levels.cast != null && levels.cast < -80, levels && { cast: levels.cast });
    pre.audioLevels = levels;
    add("record.distinct-frames-10s", !!w && w.distinct >= 594, { window: w, need: "≥594/600（受信合格基準 3564/3600 と同じ 99%）" });
    pre.recording = rec; recPath = rec;

    // Discord 用のウィンドウ プロジェクター（Program）が開けること
    await obs.call("SetCurrentProgramScene", { sceneName: SCENES.spectator });
    await obs.call("OpenVideoMixProjector", { videoMixType: "OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM", monitorIndex: -1 });
    await sleep(1500);
    const titles = execFileSync("powershell.exe", ["-NoProfile", "-Command", `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Process -Id ${pid} | ForEach-Object { $_.MainWindowTitle }; (Get-Process obs64).Id`], { encoding: "utf8" });
    // プロジェクターのウィンドウ名が取れたときだけ合格。取れなければ未検証（開く要求が通っただけでは数えない）
    add("obs.windowed-projector-opened", /プロジェクター|Projector/.test(titles) ? true : null, { requested: "OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM / windowed", note: "Discord の Go Live でこのウィンドウを共有する（共有の開始は本人）", probe: titles.trim().slice(0, 200) });
  } catch (e: any) {
    add("obs.run", false, String(e?.message ?? e));
  } finally {
    try { await obs?.disconnect(); } catch {}
    const closed = await closeObs(pid);
    // 強制終了で閉じた回は「きれいに閉じた」に数えない
    add("obs.closed-cleanly", closed === "exited" ? true : closed === "still-running" ? false : null, closed);
  }
  const r = await restoreFlow(base.preRun);
  add("restore.original-loads-and-files-match", r.code === 0, { relaunch: r.log.relaunch, final: r.log.final, finalVsOriginal: r.log.finalVsOriginal });
  const leak = secretLeakCheck([join(ROOT, "evidence"), join(ROOT, "src"), join(ROOT, "scripts"), join(ROOT, "overlay"), join(OBS_DIR, "logs")]);
  add("secret.websocket-password-not-in-evidence-or-logs", leak.found.length === 0, { checked: leak.checked, found: leak.found.length });
  writeFileSync(join(outDir, "pre.json"), JSON.stringify(pre, null, 1));
  if (checks.some((c) => c.status === "fail")) return 1;
  if (checks.some((c) => c.status === "unverified")) return 2;
  return 0;
}

const restored = await withSourceRestored(main, HUD);
let code = restored.value;
add("cleanup.server-source-restored", restored.before == null ? null : restored.after === restored.before, { before: restored.before, after: restored.after });
if (restored.before != null && restored.after !== restored.before) code = 1;
writeRun(outDir, { kind: "verify:obs", runId, exit: code, inputType: "synthetic-pattern", checks, env: { obs: obsVersion },
  evidence: [join(outDir, "program_test_scene.png"), String(recPath ?? ""), PATTERN_FILE], extra: { note: "ゲームの代わりに番号付きテストパターンを Program に出して測った。ゲーム取り込みの合格には数えない" } });
for (const c of checks) console.log(`${c.status.padEnd(10)} ${c.id}  ${JSON.stringify(c.detail).slice(0, 160)}`);
console.log(`exit ${code}  →  ${join(outDir, "run.json")}`);
process.exit(code);
