// 「LoL を開くだけで中継が全自動で動く」の端から端までの試験（lolwatch.ts + 本物の番組サーバーのコード）。
// 本物のサーバーのコード（src/server/main.ts）を、試験用ポート 47829 で「手動中継モード・本番と同じ --source=live」で起動し、
// 偽の LCU（自己署名 https）・偽の OBS（obs-websocket）・偽の OBS 起動役へ向ける。lockfile の出現・消滅は、試験用の別パスへの書き込み・改名で作る（削除しない）。
//   1 lockfile が無い間は enabled:false
//   2 lockfile を書くと6秒以内に enabled:true（OBS へつながる・声の経路の確認 route=ok・autopilot が動き出す）
//   3 偽の LCU の ChampSelect → InProgress → EndOfGame を autopilot が進む（プロファイルは LoL 用・ピック画面→待機カード）
//   4 LoL を開いている間に画面からオフにすると、閉じて開き直すまでオンにならない（suppressedByUser）。閉じて開き直すと6秒以内にオン
//   5 lockfile を消すと、猶予（LOLB_AUTO_OFF_SEC）の間はオンのまま、猶予を過ぎたらオフ
// 終了値: 0＝全部合格、1＝反例あり、2＝検証用の部品（openssl）が無く測れない／47829 が塞がっている。
// 試験で足した環境変数: LOLB_VOICE_SYNC=0（Irodori の起動・停止をしない。本番サーバーが使う 18088 に触れない）、LOLB_LOL_GAME_PROCESS（試験では存在しない名前）。
// 数えないもの: 偽の LCU・偽の OBS での合格を、本物の LoL・OBS で動いた証拠にはしない。本物の LoL・OBS・47820 には触れない。
//   試験中に 47829 の Live Client 読み取りだけは本物の 127.0.0.1:2999 へ向かう（読むだけ。LoL が動いていなければつながらない）。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { ROOT } from "../src/server/paths.js";
import { stamp } from "./obs-common.js";
import { writeRun, type Check } from "./runlog.js";
import { FakeLcu, FakeObs, champSelectSession, findOpenssl } from "./autopilot-fakes.js";

const PORT = 47829;
const B = `http://127.0.0.1:${PORT}`;
const AUTO_OFF_SEC = 8;
const LOL = "LoL JP Broadcast";
const runId = `openlol-${stamp()}`;
const out = join(ROOT, "evidence", "runs", runId);
const tmp = join(out, "tmp");
mkdirSync(tmp, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const checks: Check[] = [];
const timeline: { t: string; step: string; ok: boolean; detail: any }[] = [];
function ck(id: string, ok: boolean, detail: any = null) {
  checks.push({ id, status: ok ? "pass" : "fail", detail });
  timeline.push({ t: new Date().toISOString(), step: id, ok, detail });
  console.log(`${ok ? "OK " : "NG "} ${id}${detail != null ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 200)}` : ""}`);
}
const get = async (path: string) => (await fetch(B + path)).json() as Promise<any>;
const broadcast = () => get("/api/broadcast");
async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs: number, every = 200): Promise<number | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { try { if (await fn()) return Date.now(); } catch { /* 次の回 */ } await sleep(every); }
  return null;
}
const portBusy = (port: number) => new Promise<boolean>((res) => {
  const s = createConnection({ host: "127.0.0.1", port, timeout: 800 });
  s.once("connect", () => { s.destroy(); res(true); }); s.once("timeout", () => { s.destroy(); res(false); }); s.once("error", () => res(false));
});
const names = (a: any[]) => a.map((x) => x.step);
const eog = (winner: 100 | 200) => ({ teams: [{ teamId: 100, isWinningTeam: winner === 100 }, { teamId: 200, isWinningTeam: winner === 200 }] });

async function main(): Promise<number> {
  if (await portBusy(PORT)) { console.log(`試験用ポート ${PORT} が塞がっている（他のポートへは逃げない）`); return 2; }
  const openssl = findOpenssl();
  if (!openssl) { console.log("openssl が無く、偽の LCU の証明書を作れない（測れない）"); return 2; }

  const lcu = new FakeLcu(tmp, openssl);
  const fakeLock = await lcu.listen(); // FakeLcu 自身の lockfile（試験サーバーには渡さない。中身だけ使う）
  const lockContent = readFileSync(fakeLock, "utf8");
  const LOCK = join(tmp, "watch-lockfile"); // 試験サーバーが見る lockfile（LOLB_LCU_LOCKFILE）。最初は無い
  let closedN = 0;
  const openLol = () => writeFileSync(LOCK, lockContent, "utf8");
  const closeLol = () => { if (existsSync(LOCK)) renameSync(LOCK, join(tmp, `watch-lockfile.closed${++closedN}`)); }; // 削除でなく改名

  const obs = new FakeObs({ profile: LOL, collection: LOL }); // 本番と同じく LoL 用で開いている OBS
  await obs.listen();
  const cfg = join(tmp, "obs.json"); obs.writeConfig(cfg);

  const tsx = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const log = join(out, "server.log");
  const fd = openSync(log, "w");
  const proc: ChildProcess = spawn(process.execPath, [tsx, join(ROOT, "src", "server", "main.ts"), `--port=${PORT}`, "--source=live"], {
    cwd: ROOT, stdio: ["ignore", fd, fd], windowsHide: true,
    env: { ...process.env,
      LOLB_MANUAL_BROADCAST: "1", LOLB_IRODORI_AUTOSTART: "0", LOLB_VOICE_SYNC: "0",
      LOLB_LCU_LOCKFILE: LOCK, LOLB_AUTO_OFF_SEC: String(AUTO_OFF_SEC), LOLB_LOL_GAME_PROCESS: "no-such-lol-game-process.exe",
      LOLB_OBS_WS_CONFIG: cfg, LOLB_OBS_PROCESS: "no-such-obs-process.exe", LOLB_OBS_EXE: join(ROOT, "scripts", "fake-obs-launcher.mjs"), LOLB_OBS_CWD: tmp, LOLB_FAKE_LAUNCH_MARK: join(tmp, "launch-mark.json"),
      LOLB_AUTOPILOT_STATE: join(tmp, "autopilot-state.json"), LOLB_STANDBY_LP: join(tmp, "standby-lp.json"), LOLB_AUTOPILOT_POLL_MS: "500",
      LOLB_STATS_SEC: "1.5", LOLB_DESK_SEC: "1.5", LOLB_RESULT_DELAY_SEC: "4", LOLB_RESULT_HOLD_SEC: "4" },
  });
  const ev: any = {};
  try {
    const up = await waitFor(async () => (await fetch(`${B}/api/status`)).ok, 40_000, 300);
    ck("server-up", up != null, `${PORT}（--source=live・手動中継モード）。偽の OBS 127.0.0.1:${obs.port}・lockfile ${LOCK}（無い）`);
    if (up == null) return 1;

    // 1 lockfile が無い間はオフのまま
    await sleep(5000);
    const b0 = await broadcast();
    ck("no-lockfile-stays-off", b0.enabled === false && b0.auto?.enabled === true && b0.auto?.lolOpen === false && b0.auto?.suppressedByUser === false, b0);
    // 既存の動作: オフでも5秒ごとに OBS へつなぎに行く（main.ts の obsLink.ensure）。数えない
    console.log(`INFO オフの間の偽の OBS の接続: ${obs.identified}（既存の定期接続。合否には数えない）`);

    // 2 lockfile を書く → 6秒以内にオン
    lcu.phase = "None";
    const tOpen = Date.now();
    openLol();
    const tOn = await waitFor(async () => (await broadcast()).enabled === true, 6000, 150);
    const b1 = await broadcast();
    ck("lockfile-turns-on-within-6s", tOn != null && b1.auto?.lolOpen === true, { sec: tOn ? (tOn - tOpen) / 1000 : null, auto: b1.auto });
    // 実況の合成を試験で動かさない（本番の Irodori へ触れない）。オンになった直後に実況だけ止める
    await fetch(`${B}/api/cast`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    const tObs = await waitFor(() => obs.identified >= 1, 8000);
    ck("obs-connected-after-on", tObs != null, `オンで OBS へつながった（偽の OBS の接続 ${obs.identified}）`);
    const tRoute = await waitFor(async () => (await get("/api/cast")).route?.state === "ok", 15_000, 300);
    ck("cast-route-rechecked-ok", tRoute != null, `音声経路の確認（castroute）: ${(await get("/api/cast")).route?.state}（setBroadcast(true) が経路を無効化して確かめ直した結果）`);

    // 3 autopilot が段階を進める（人の入力ゼロ）
    lcu.phase = "ChampSelect"; lcu.session = champSelectSession({ bans: [[0, 103], [5, 266]], picks: [[0, 1]] });
    const tDraft = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL ピック") > 0, 12_000, 200);
    const d1 = (await get("/api/draft")).view;
    ck("champselect-draft-scene", tDraft != null && d1?.bans?.blue?.[0]?.champ?.en === "Ahri", { scene: "LoL ピック", ban0: d1?.bans?.blue?.[0]?.champ?.en });
    lcu.phase = "GameStart"; await sleep(1500);
    lcu.phase = "InProgress";
    const tLoading = await waitFor(async () => names((await get("/api/autopilot")).actions).includes("session-start"), 8000, 300);
    ck("inprogress-session-running", tLoading != null, names((await get("/api/autopilot")).actions));
    await sleep(2500);
    lcu.phase = "EndOfGame"; lcu.eog = eog(100);
    const tLeave = await waitFor(async () => names((await get("/api/autopilot")).actions).includes("leave-prepared"), 15_000, 300);
    const apE = await get("/api/autopilot");
    ck("endofgame-waiting-card", tLeave != null, { steps: names(apE.actions) });
    lcu.phase = "Lobby"; lcu.eog = null; lcu.session = null;
    ev.autopilotActions = apE.actions; ev.obsWrites = obs.log.filter((l) => !/^Get/.test(l.req)).map((l) => ({ t: new Date(l.t).toISOString(), req: l.req, data: l.data }));
    ck("autopilot-ran-without-clicks", names(apE.actions).includes("session-start") && obs.count("SetCurrentProgramScene") >= 1 && (await broadcast()).enabled === true, { sceneChanges: obs.count("SetCurrentProgramScene") });

    // 4 手動オフ → 閉じて開き直すまで抑止
    const postOff = await fetch(`${B}/api/broadcast`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    const b2 = await postOff.json() as any;
    ck("manual-off-while-open", postOff.ok && b2.enabled === false, b2);
    const b2b = await broadcast();
    ck("suppressed-flag", b2b.auto?.suppressedByUser === true && b2b.auto?.lolOpen === true, b2b.auto);
    await sleep(6500); // 2秒周期の確認を3回以上またぐ
    const b3 = await broadcast();
    ck("suppressed-stays-off-while-open", b3.enabled === false && b3.auto?.suppressedByUser === true, b3);
    closeLol();
    const tClosedSeen = await waitFor(async () => (await broadcast()).auto?.lolOpen === false, 6000, 150);
    const b4 = await broadcast();
    ck("close-clears-suppression", tClosedSeen != null && b4.auto?.suppressedByUser === false && b4.enabled === false, b4);
    const tReopen = Date.now();
    openLol();
    const tOn2 = await waitFor(async () => (await broadcast()).enabled === true, 6000, 150);
    ck("reopen-turns-on-again", tOn2 != null, { sec: tOn2 ? (tOn2 - tReopen) / 1000 : null });

    // 5 lockfile が消える → 猶予の間はオン、過ぎたらオフ
    const tClose = Date.now();
    closeLol();
    await sleep(3000);
    const b5 = await broadcast();
    ck("grace-keeps-on", b5.enabled === true && b5.auto?.lolOpen === false && typeof b5.auto?.offInSec === "number", { atSec: (Date.now() - tClose) / 1000, auto: b5.auto, enabled: b5.enabled });
    const tOff = await waitFor(async () => (await broadcast()).enabled === false, 14_000, 200);
    const offSec = tOff ? (tOff - tClose) / 1000 : null;
    ck("off-after-grace", offSec != null && offSec >= AUTO_OFF_SEC && offSec <= AUTO_OFF_SEC + 5, { offAfterSec: offSec, grace: AUTO_OFF_SEC });
    const b6 = await broadcast();
    ck("final-state", b6.enabled === false && b6.auto?.lolOpen === false && b6.auto?.suppressedByUser === false, b6);
    ev.final = b6;
  } finally {
    proc.kill();
    writeFileSync(join(out, "evidence.json"), JSON.stringify({ ...ev, fakeObsLog: obs.log.filter((l) => !/^Get/.test(l.req)).map((l) => ({ t: new Date(l.t).toISOString(), req: l.req, data: l.data })), lcuRequests: lcu.requests.length }, null, 1));
    await obs.close(); await lcu.close(); await sleep(300);
  }
  const fail = checks.filter((c) => c.status === "fail");
  writeFileSync(join(out, "timeline.json"), JSON.stringify(timeline, null, 1));
  const code = fail.length ? 1 : 0;
  writeRun(out, { kind: "openlol", runId, exit: code, inputType: "fixture", checks, evidence: [join(out, "timeline.json"), join(out, "evidence.json"), log],
    configExtra: ["src/server/lolwatch.ts", "src/server/lcu.ts", "src/server/main.ts", "scripts/verify-open-lol.ts"],
    extra: { note: `偽の LCU・偽の OBS・試験用ポート ${PORT} での通し。本物の LoL・OBS・本番サーバー(47820)では未測定`, env: { port: PORT, autoOffSec: AUTO_OFF_SEC } } });
  console.log(`\n${checks.length - fail.length}/${checks.length} 合格 → ${out}`);
  return code;
}
main().then((c) => process.exit(c)).catch((e) => { console.error(e); process.exit(2); });
