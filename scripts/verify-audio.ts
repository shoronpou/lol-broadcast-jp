// 音の二重を防ぐ経路の実測。終了コード 0 合格 / 1 失敗 / 2 未検証。
// 試験音を OBS の「モニターだけ」で流し、2か所の音量計を比べる:
//   PROC = OBS のプロセスの音（Windows のプロセス単位ループバック。Discord の Go Live がウィンドウ共有で拾う側と同じ方式）
//   EAR  = 既定の出力機器のループバック（本人のヘッドホンへ出ている音）
// 合格: モニター先を稼働中の VB-CABLE にしたとき PROC に試験音が入り、EAR に入らない。
// 陽性の対照: モニター先を「既定」にした回では EAR にも入る（入らなければ EAR の測り方が壊れているので未検証）。
// 数えないもの: 設定ファイル上のモニター先（音量計の実測だけ数える）、Discord の受信（別端末の録画が要る。verify:receiver）。
import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, execFile } from "node:child_process";
import { EventSubscription } from "obs-websocket-js";
import { ROOT } from "../src/server/paths.js";
import { connect, launchObs, closeObs, obsPids, sentinelFiles, stamp, OBS_DIR, LOL_NAME } from "./obs-common.js";
import { prepareBaseline } from "./obs-setup.js";
import { readDiscordCable } from "../src/server/castroute.js";
import { restoreFlow } from "./obs-restore.js";
import { writeRun } from "./runlog.js";

type Check = { id: string; status: "pass" | "fail" | "unverified"; detail: any };
const checks: Check[] = [];
let verifiedMonitor: string | null = null;
const add = (id: string, ok: boolean | null, detail: any) => checks.push({ id, status: ok == null ? "unverified" : ok ? "pass" : "fail", detail });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const runId = `audio-${stamp()}`;
const outDir = join(ROOT, "evidence", "runs", runId);
mkdirSync(outDir, { recursive: true });
const COLLECTION = "LoL 音声検証";
const TONE = join(ROOT, "cache", "audiotest", "tone_1k_-30dB_60s.wav");
const PROFILE_INI = join(OBS_DIR, "basic", "profiles", LOL_NAME, "basic.ini");

function makeTone() {
  if (existsSync(TONE)) return;
  mkdirSync(join(ROOT, "cache", "audiotest"), { recursive: true });
  // 本人の耳に届く可能性がある回（陽性の対照）もあるので小さめ（-30 dBFS）
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=60", "-af", "volume=-24dB", "-ac", "2", TONE]);
}

function setMonitor(dev: { id: string; name: string }) {
  let s = readFileSync(PROFILE_INI, "utf8");
  s = s.replace(/^MonitoringDeviceId=.*$/m, `MonitoringDeviceId=${dev.id}`).replace(/^MonitoringDeviceName=.*$/m, `MonitoringDeviceName=${dev.name}`);
  writeFileSync(PROFILE_INI, s, "utf8");
}

/** OBS のプロセスの音を n 秒録って最大音量を返す（tools/proc_loopback.py） */
function procPeak(pid: string, sec: number): Promise<any> {
  return new Promise((res) => {
    execFile("py", ["-3", "-I", join(ROOT, "tools", "proc_loopback.py"), String(pid), String(sec)], { timeout: (sec + 15) * 1000 }, (err, out) => {
      try { res(JSON.parse(String(out).trim().split(/\r?\n/).pop() || "")); } catch { res({ error: String(err ?? out) }); }
    });
  });
}

/** 1回の起動で、試験音なし→ありの各3秒の最大音量（線形）を2か所で測る */
async function trial(label: string, dev: { id: string; name: string }) {
  setMonitor(dev);
  const pid = launchObs(["--profile", LOL_NAME, "--collection", COLLECTION, "--disable-shutdown-check", "--disable-updater", "--minimize-to-tray"]);
  const res: any = { label, monitor: dev.name };
  let obs: any = null;
  try {
    obs = await connect(90_000, EventSubscription.All | EventSubscription.InputVolumeMeters);
    const scene = (await obs.call("GetCurrentProgramScene")).currentProgramSceneName;
    const mk = async (name: string, kind: string, settings: any) => {
      try { await obs.call("RemoveInput", { inputName: name }); await sleep(300); } catch {}
      await obs.call("CreateInput", { sceneName: scene, inputName: name, inputKind: kind, inputSettings: settings });
    };
    await mk("T_TONE", "ffmpeg_source", { local_file: TONE, looping: true, restart_on_activate: true });
    await obs.call("SetInputMute", { inputName: "T_TONE", inputMuted: true });
    await obs.call("SetInputAudioMonitorType", { inputName: "T_TONE", monitorType: "OBS_MONITORING_TYPE_MONITOR_ONLY" });
    await mk("T_EAR", "wasapi_output_capture", { device_id: "default" });
    for (const n of ["T_EAR"]) {
      await obs.call("SetInputAudioMonitorType", { inputName: n, monitorType: "OBS_MONITORING_TYPE_NONE" });
      await obs.call("SetInputAudioTracks", { inputName: n, inputAudioTracks: { 1: false, 2: false, 3: false, 4: false, 5: false, 6: false } });
    }
    await obs.call("SetInputAudioTracks", { inputName: "T_TONE", inputAudioTracks: { 1: false, 2: false, 3: false, 4: false, 5: false, 6: false } });
    const peaks: Record<string, number> = {};
    const onMeter = (d: any) => {
      for (const i of d.inputs) {
        const lv = (i.inputLevelsMul as number[][]) ?? [];
        const p = Math.max(0, ...lv.map((c) => c[1] ?? 0)); // [magnitude, peak, inputPeak]
        peaks[i.inputName] = Math.max(peaks[i.inputName] ?? 0, p);
      }
    };
    obs.on("InputVolumeMeters", onMeter);
    await sleep(2500);
    for (const k of Object.keys(peaks)) delete peaks[k];
    [res.procOff, res.earOff] = await Promise.all([procPeak(String(pid), 3), procPeak("default", 3)]);
    res.off = { ...peaks };
    await obs.call("SetInputMute", { inputName: "T_TONE", inputMuted: false });
    await sleep(800);
    for (const k of Object.keys(peaks)) delete peaks[k];
    [res.procOn, res.earOn] = await Promise.all([procPeak(String(pid), 3), procPeak("default", 3)]);
    res.on = { ...peaks };
    await obs.call("SetInputMute", { inputName: "T_TONE", inputMuted: true });
    obs.off("InputVolumeMeters", onMeter);
    for (const n of ["T_TONE", "T_EAR"]) { try { await obs.call("RemoveInput", { inputName: n }); } catch {} }
  } catch (e: any) {
    res.error = String(e?.message ?? e);
  } finally {
    try { await obs?.disconnect(); } catch {}
    res.closed = await closeObs(pid, 90_000);
  }
  const db = (x: number | undefined) => (x && x > 0 ? 20 * Math.log10(x) : -120);
  res.db = {
    // 1 kHz の成分だけを比べる（本人が別の音を流していても区別できる）
    procOff: res.procOff?.tone1k_dbfs ?? -120, procOn: res.procOn?.tone1k_dbfs ?? -120,
    earOff: res.earOff?.tone1k_dbfs ?? -120, earOn: res.earOn?.tone1k_dbfs ?? -120, toneOn: db(res.on?.T_TONE),
  };
  return res;
}

async function main(): Promise<0 | 1 | 2> {
  if (obsPids().length) { add("gate.obs-not-running", false, "OBS が起動中。運用中の OBS は切り替えない"); return 2; }
  if (sentinelFiles().length) { add("gate.no-crash-marker", false, sentinelFiles()); return 2; }
  if (!existsSync(PROFILE_INI)) { add("gate.lol-profile", false, "先に npm run obs:setup"); return 1; }
  const cable = await readDiscordCable();
  if (!cable || cable.listen !== false) { add("gate.virtual-cable", null, "有効でローカル再生オフの VB-CABLE が必要です"); return 2; }
  const monitor = { id: cable.renderId, name: cable.name };
  verifiedMonitor = monitor.name;
  const base = prepareBaseline(true);
  const iniBackup = join(outDir, "lol-basic.ini.before");
  copyFileSync(PROFILE_INI, iniBackup);
  makeTone();
  let ctl, tgt;
  try {
    ctl = await trial("control-default", { id: "default", name: "既定" });
    tgt = await trial("target", monitor);
    writeFileSync(join(outDir, "trials.json"), JSON.stringify({ ctl, tgt }, null, 1));
  } finally {
    copyFileSync(iniBackup, PROFILE_INI);
  }
  const RISE = 15; // 試験音で 15 dB 以上上がったら「入った」
  const ctlEar = ctl.db.earOn - ctl.db.earOff, ctlProc = ctl.db.procOn - ctl.db.procOff;
  const tgtEar = tgt.db.earOn - tgt.db.earOff, tgtProc = tgt.db.procOn - tgt.db.procOff;
  add("control.tone-plays", ctl.db.toneOn > -60 && !ctl.error, ctl.db);
  add("control.ear-hears-default-monitor", ctl.error ? null : ctlEar >= RISE ? true : null, { rise: ctlEar, note: "陽性の対照。上がらなければ EAR の測り方が使えない（未検証）" });
  add("control.proc-captures-monitor", ctl.error ? null : ctlProc >= RISE, { rise: ctlProc });
  add("target.proc-captures-monitor (Discord に届く側)", tgt.error ? null : tgtProc >= RISE, { rise: tgtProc, monitor: monitor.name, procOn: tgt.db.procOn });
  const earOk = tgt.error ? null : ctlEar >= RISE ? tgtEar < 6 : null;
  add("target.ear-silent (本人の既定の出力に出ない)", earOk, { rise: tgtEar, earOff: tgt.db.earOff, earOn: tgt.db.earOn });
  for (const t of [ctl, tgt]) add(`obs.closed.${t.label}`, t.closed === "exited" ? true : t.closed === "still-running" ? false : null, t.closed);
  const r = await restoreFlow(base.preRun);
  // 戻し先は実行直前の本人の状態（本人が元の控えの後に OBS を使って設定を変えているため、元の控えとは比べない）
  writeFileSync(join(outDir, "restore.json"), JSON.stringify(r.log, null, 1));
  add("restore.prerun-files-match", Array.isArray(r.log.final) && r.log.final.every((x: any) => x.same), { final: r.log.final, code: r.code });
  if (checks.some((c) => c.status === "fail")) return 1;
  if (checks.some((c) => c.status === "unverified")) return 2;
  return 0;
}

const code = await main();
writeRun(outDir, { kind: "verify:audio", runId, exit: code, inputType: "synthetic-tone", checks, env: {}, evidence: [join(outDir, "trials.json")],
  extra: { monitorDevice: verifiedMonitor, note: "PROC は Windows のプロセス単位ループバック（OBS の Application Audio Capture）。Discord 受信そのものではない" } });
for (const c of checks) console.log(`${c.status.padEnd(10)} ${c.id}  ${JSON.stringify(c.detail).slice(0, 200)}`);
console.log(`exit ${code}  →  ${join(outDir, "run.json")}`);
process.exit(code);
