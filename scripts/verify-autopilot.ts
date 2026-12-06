// 試合に応じた OBS の全自動（autopilot）を、人の入力ゼロの通し試験で確かめる。
// 本物の OBS・LoL には触れない。番組サーバー（--source=fixture）を環境変数で「偽の obs-websocket」「偽の LCU（自己署名の https）」「偽の OBS 起動役」へ向け、
// 偽の LCU の段階列 None→ChampSelect→GameStart→InProgress→EndOfGame→Lobby を流す。確かめる順序は、番組サーバーの自己申告（/api/autopilot）だけでなく、
// 偽の OBS が受けた要求の時刻（外から見た証拠）でも照合する。
//   A: 本人視点。配信中の延期→プロファイル切替（LoL 用）→経路 ok→ピック画面→本人視点→リプレイバッファー→勝敗（青）→待機カード→元へ戻す（LOLB_AUTO_RESTORE=1）
//   B: 観戦。OBS が動いていない→自動起動（引数・作業フォルダー）→観戦シーン→勝者は LCU の結果から（模擬の Live Client の Win は使わない）→既定では元へ戻さない
//   C: 本人視点で、Live Client（青の勝ち）と LCU の結果（赤の勝ち）が食い違う→自動では出さず手動を残す
//   D: 試合のシーンへ替えても GAME_LIVE がしばらく黒い（11/25 の実戦の黒）→ 絵が来るまで待機の覆いを保ち、来てから生へ
// 終了値: 0＝全部合格、1＝反例あり、2＝検証用の部品（openssl など）が無く測れない。
// 数えないもの: 偽の OBS・偽の LCU での通し。本物の OBS・LoL クライアントでの動作は、ここでは何も言えない。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/server/paths.js";
import { stamp } from "./obs-common.js";
import { writeRun, type Check } from "./runlog.js";
import { FakeLcu, FakeObs, FakeProcessList, champSelectSession, findOpenssl } from "./autopilot-fakes.js";

const runId = `autopilot-${stamp()}`;
const out = join(ROOT, "evidence", "runs", runId);
const tmp = join(out, "tmp");
mkdirSync(tmp, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOL = "LoL JP Broadcast";

const checks: Check[] = [];
const timeline: { scenario: string; t: string; step: string; ok: boolean; detail: any }[] = [];
let scenario = "";
function ck(id: string, ok: boolean, detail: any = null) {
  checks.push({ id: `${scenario}.${id}`, status: ok ? "pass" : "fail", detail });
  timeline.push({ scenario, t: new Date().toISOString(), step: id, ok, detail });
  console.log(`${ok ? "OK " : "NG "} ${scenario}.${id}${detail != null ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 160)}` : ""}`);
}

const get = async (url: string) => (await fetch(url)).json() as Promise<any>;
const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json()).catch(() => null);
/** 条件が真になるまで待つ。成立した時刻（ms）を返す。タイムアウトなら null */
async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs: number, every = 150): Promise<number | null> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) { try { if (await fn()) return Date.now(); } catch { /* 次の回 */ } await sleep(every); }
  return null;
}
/** SSE の最初の状態を1つ読む（HUD に配られる PublicState。勝敗 result を見る） */
async function sseState(B: string): Promise<any> {
  const ac = new AbortController();
  try {
    const r = await fetch(`${B}/sse`, { signal: ac.signal });
    const reader = r.body!.getReader(); const dec = new TextDecoder(); let buf = "";
    for (let i = 0; i < 20; i++) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      const m = buf.match(/data: (\{.*\})\n\n/s);
      if (m) return JSON.parse(m[1]);
    }
  } catch { /* 読めなければ null */ } finally { ac.abort(); }
  return null;
}

function startServer(tag: string, port: number, env: Record<string, string>): { proc: ChildProcess; log: string } {
  const tsx = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const log = join(out, `server-${tag}.log`);
  const fd = openSync(log, "w");
  const proc = spawn(process.execPath, [tsx, join(ROOT, "src", "server", "main.ts"), `--port=${port}`, "--source=fixture", "--fx-mode=pov", "--fx-start=0"], {
    cwd: ROOT, stdio: ["ignore", fd, fd], windowsHide: true,
    env: { ...process.env, LOLB_CAST: "0", LOLB_AUTOPILOT_FIXTURE: "1", LOLB_AUTOPILOT_POLL_MS: "500", LOLB_OBS_PROCESS: "no-such-obs-process.exe",
      // どの場面でも、本物の obs64.exe へ行き着かないようにする（既定で偽の起動役。B だけが自分の印の置き場所を指定する）
      LOLB_OBS_EXE: join(ROOT, "scripts", "fake-obs-launcher.mjs"), LOLB_OBS_CWD: tmp, LOLB_FAKE_LAUNCH_MARK: join(tmp, `launch-mark-${tag}.json`),
      // 試合後の 戦績 → 実況席 は短くして流す（既定 15 秒・12 秒。順番だけ確かめる）
      LOLB_STATS_SEC: "1.5", LOLB_DESK_SEC: "1.5", ...env },
  });
  return { proc, log };
}
async function waitUp(B: string) { return (await waitFor(async () => (await fetch(`${B}/api/status`)).ok, 30_000, 300)) != null; }

async function lcuSet(l: FakeLcu, phase: string, extra: Partial<{ session: any; eog: any }> = {}) { l.phase = phase; if ("session" in extra) l.session = extra.session; if ("eog" in extra) l.eog = extra.eog; }
const eogBlock = (winnerTeamId: 100 | 200) => ({ teams: [{ teamId: 100, isWinningTeam: winnerTeamId === 100 }, { teamId: 200, isWinningTeam: winnerTeamId === 200 }] });
const names = (a: any[]) => a.map((x) => x.step);
function inOrder(list: string[], seq: string[]): { ok: boolean; missing?: string } {
  let at = -1;
  for (const s of seq) { const i = list.findIndex((x, k) => k > at && x === s); if (i < 0) return { ok: false, missing: s }; at = i; }
  return { ok: true };
}

/** 模擬の試合を始める（本人視点 or 観戦。GameEnd の 1866 の 18 秒前から） */
const startFixture = (B: string, mode: "pov" | "spectator") => post(`${B}/api/source`, { source: "fixture", mode, start: 1848, speed: 1, layout: mode === "pov" ? "pov" : "broadcast", highlights: true });

async function scenarioA(lock: string, lcu: FakeLcu): Promise<void> {
  scenario = "A-pov";
  const obs = new FakeObs({ profile: "Untitled", collection: "Untitled" });
  await obs.listen();
  const cfg = join(tmp, "obs-A.json"); obs.writeConfig(cfg);
  obs.windowsFile = join(tmp, "obs-windows-A.json"); obs.writeWindows(); // 番組サーバーが読む OBS の窓の一覧（本物の OBS の窓は読ませない）
  const stateFile = join(tmp, "state-A.json");
  const PORT = 47840, B = `http://127.0.0.1:${PORT}`;
  const srv = startServer("A", PORT, { LOLB_OBS_WS_CONFIG: cfg, LOLB_OBS_WINDOWS_FILE: obs.windowsFile, LOLB_LCU_LOCKFILE: lock, LOLB_AUTOPILOT_STATE: stateFile, LOLB_AUTO_RESTORE: "1", LOLB_AUTO_RESTORE_AFTER_SEC: "3", LOLB_RESULT_DELAY_SEC: "4", LOLB_RESULT_HOLD_SEC: "4" });
  const evidenceViews: any = {};
  try {
    if (!(await waitUp(B))) { ck("server-up", false, "番組サーバーが起動しない"); return; }
    ck("server-up", true, `--source=fixture --fx-mode=pov / 偽の OBS は 127.0.0.1:${obs.port}`);
    await lcuSet(lcu, "None");
    await sleep(2500);
    ck("obs-identified-fake", obs.identified >= 1, `偽の OBS が受けた接続 ${obs.identified}（本物の OBS の設定ファイルは使っていない）`);
    const writes = obs.log.filter((l) => /^(Set|Create|Start|Stop)/.test(l.req));
    ck("idle-no-obs-writes", writes.length === 0, `試合の外では OBS に書き込まない（${writes.length}件）`);
    const cast0 = await get(`${B}/api/cast`);
    ck("route-blocked-before", cast0.route?.state === "blocked", `切替前の実況の経路: ${cast0.route?.state}（プロファイル ${cast0.route?.profile}）`);

    // ChampSelect だが配信が動いている → 切り替えを延期
    obs.stream = true;
    await lcuSet(lcu, "ChampSelect", { session: champSelectSession({ bans: [[0, 103], [5, 266]], picks: [[0, 1]] }) });
    await sleep(3500);
    const ap1 = await get(`${B}/api/autopilot`);
    ck("defer-while-streaming", obs.count("SetCurrentProfile") === 0 && ap1.pending.some((p: any) => p.what === "profile" && /配信/.test(p.reason)), { setProfile: obs.count("SetCurrentProfile"), pending: ap1.pending.map((p: any) => p.reason) });
    const d1 = (await get(`${B}/api/draft`)).view;
    ck("draft-from-lcu", d1.phase === "BAN_1" && d1.bans.blue[0].champ?.en === "Ahri" && d1.bans.red[0].champ?.en === "Aatrox" && d1.picks.blue[0].champ?.en === "Annie", { phase: d1.phase, text: d1.summary.text });

    // 配信が止まった → 次の安全な時点で切り替える
    obs.stream = false;
    // プロファイルを先に、コレクションをその後に切り替える（2つ目まで待ってから確かめる）
    const tSwitch = await waitFor(() => obs.count("SetCurrentProfile", (d) => d.profileName === LOL) > 0 && obs.count("SetCurrentSceneCollection", (d) => d.sceneCollectionName === LOL) > 0, 14_000);
    ck("profile-switch-requested", tSwitch != null, "SetCurrentProfile / SetCurrentSceneCollection → LoL JP Broadcast（配信停止の後）");
    ck("obs-now-lol", obs.profile === LOL && obs.collection === LOL, `${obs.profile} / ${obs.collection}`);
    const tRoute = await waitFor(async () => (await get(`${B}/api/cast`)).route?.state === "ok", 12_000);
    const cast1 = await get(`${B}/api/cast`);
    ck("cast-route-ok", tRoute != null, `GET /api/cast の route.state = ${cast1.route?.state}（${cast1.route?.monitorName}）`);
    const tDraftScene = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL ピック") > 0, 8000);
    const di = obs.log.find((l) => l.req === "CreateInput");
    ck("draft-scene", tDraftScene != null && String(di?.data?.inputSettings?.url ?? "").endsWith(`:${PORT}/draft`), `ピック画面のシーンを作って Program へ（DRAFT の url=${di?.data?.inputSettings?.url}）`);

    // ピックが進む → 画面に反映
    await lcuSet(lcu, "ChampSelect", { session: champSelectSession({ bans: [[0, 103], [5, 266], [1, 24], [6, 36]], picks: [[0, 1], [5, 2], [6, 3], [1, 4], [2, 5]] }) });
    const tPicks = await waitFor(async () => (await get(`${B}/api/draft`)).view.summary.picksLocked.blue >= 3, 6000);
    ck("draft-updated", tPicks != null, (await get(`${B}/api/draft`)).view.summary.text);

    // ロード → 試合開始（本人視点）
    await lcuSet(lcu, "GameStart");
    await sleep(1500);
    await lcuSet(lcu, "InProgress");
    await startFixture(B, "pov");
    const tPov = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL 本人視点") > 0, 8000);
    const st1 = await get(`${B}/api/status`);
    ck("scene-pov", tPov != null, `OBS の Program → LoL 本人視点／番組の場面 ${st1.scene?.name}`);
    // 試合のシーンへ替えた直後は、ゲーム映像が届くまで待機の覆いを保つ（約1秒）。届いたら生へ
    await waitFor(async () => ["live", "fight", "objective"].includes((await get(`${B}/api/status`)).scene?.name), 6000);
    const st1b = await get(`${B}/api/status`);
    ck("director-live", ["live", "fight", "objective"].includes(st1b.scene?.name), st1b.scene?.name);
    const tRb = await waitFor(() => obs.count("StartReplayBuffer") > 0, 14_000);
    await waitFor(async () => (await get(`${B}/api/highlight`)).replay?.ready === true, 14_000);
    const hl = await get(`${B}/api/highlight`);
    ck("replay-buffer-started", tRb != null && hl.replay?.ready === true, `プロファイル切替後、試合開始でリプレイバッファーが自動で始まった（highlight.replay.ready=${hl.replay?.ready}）`);

    // 試合の終わり: 決着待ち→勝敗
    let tEnding: number | null = null, tResult: number | null = null;
    const until = Date.now() + 40_000;
    while (Date.now() < until && tResult == null) {
      const s = await get(`${B}/api/status`);
      if (s.scene?.name === "ending" && tEnding == null) tEnding = Date.now();
      if (s.scene?.name === "result") tResult = Date.now();
      await sleep(100);
    }
    const sse = await sseState(B);
    const delay = tEnding && tResult ? (tResult - tEnding) / 1000 : null;
    ck("result-winner-blue", tResult != null && sse?.result?.winner === "ORDER", { winner: sse?.result?.winner, confirmed: sse?.result?.confirmed });
    ck("result-delay-3to6s", delay != null && delay >= 3 && delay <= 6.2, `決着待ちから勝敗表示まで ${delay?.toFixed(2)} 秒（既定 4 秒＋監視間隔）`);
    await lcuSet(lcu, "EndOfGame", { eog: eogBlock(100) });
    const tLeave = await waitFor(async () => names((await get(`${B}/api/autopilot`)).actions).includes("leave-prepared"), 12_000);
    const apL = await get(`${B}/api/autopilot`);
    const leave = apL.actions.find((a: any) => a.step === "leave-prepared");
    const stW = await get(`${B}/api/status`);
    ck("leave-waiting-card", tLeave != null && leave?.ok === true && stW.scene?.name === "waiting", `待機カード: scene=${stW.scene?.name}・Program 被覆の確認 ${leave?.ok}`);
    ck("result-not-corrected", !names(apL.actions).includes("result-corrected") && !names(apL.actions).includes("result-withheld"), "LCU の結果と一致（食い違いなし）");

    // ロビー → 元へ戻す（LOLB_AUTO_RESTORE=1）
    await lcuSet(lcu, "Lobby", { eog: null });
    const tRestore = await waitFor(() => obs.count("SetCurrentProfile", (d) => d.profileName === "Untitled") > 0 && obs.count("SetCurrentSceneCollection", (d) => d.sceneCollectionName === "Untitled") > 0, 14_000);
    ck("restore-original", tRestore != null && obs.profile === "Untitled" && obs.collection === "Untitled", `${obs.profile} / ${obs.collection}`);
    const tStop = obs.firstAt("StopReplayBuffer"), tRest = obs.firstAt("SetCurrentProfile", (d) => d.profileName === "Untitled");
    ck("restore-after-replay-stop", tStop != null && tRest != null && tStop < tRest, "こちらで始めたリプレイバッファーを先に止めてから戻した（止めずに戻すと OBS が断る）");

    // 外から見た順序（偽の OBS が受けた時刻）と、番組サーバーの自己申告の順序
    await waitFor(async () => names((await get(`${B}/api/autopilot`)).actions).includes("restore"), 12_000);
    const fin = await get(`${B}/api/autopilot`);
    evidenceViews.final = fin;
    const tProf = obs.firstAt("SetCurrentProfile", (d) => d.profileName === LOL), tPick = obs.firstAt("SetCurrentProgramScene", (d) => d.sceneName === "LoL ピック"), tPv = obs.firstAt("SetCurrentProgramScene", (d) => d.sceneName === "LoL 本人視点");
    ck("order-by-obs-timestamps", !!(tProf && tPick && tPv && tRest && tProf < tPick && tPick < tPv && tPv < tRest), { profile: tProf, draftScene: tPick, povScene: tPv, restore: tRest });
    const o = inOrder(names(fin.actions), ["session-start", "profile-switch-requested", "profile-switched", "route-ok", "scene:LoL ピック", "scene:LoL 本人視点", "director:live", "result-auto", "post-game", "leave-prepared", "restore-requested", "restore"]);
    ck("order-by-autopilot-log", o.ok, o.ok ? "session-start → profile-switch → route-ok → ピック → 本人視点 → live → result-auto → leave → restore" : `欠け・順序違い: ${o.missing}`);
    ck("draft-started-in-log", names(fin.actions).includes("draft-started"), null);
    ck("lcu-self-signed-https", fin.lcu?.tls === "loopback-unverified" && lcu.requests.length > 0 && lcu.requests.every((r) => r.authOk && r.method === "GET"), { tls: fin.lcu?.tls, requests: lcu.requests.length, allGetWithAuth: lcu.requests.every((r) => r.authOk && r.method === "GET") });
    const stored = existsSync(stateFile) ? readFileSync(stateFile, "utf8") : "";
    ck("original-remembered-then-cleared", fin.obs?.original == null && !/"profile"/.test(stored), "元のプロファイル名は覚え、戻したら消した（記憶ファイル）");
    // 共有する OBS の窓（プロジェクター）: チャンピオン選択で1回だけ開く。試合が始まってからは開かない・二重に開かない
    const tProj = obs.firstAt("OpenVideoMixProjector");
    const projData = obs.log.find((l) => l.req === "OpenVideoMixProjector")?.data ?? null;
    ck("projector-opened-once-windowed", obs.count("OpenVideoMixProjector") === 1 && projData?.videoMixType === "OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM" && projData.monitorIndex == null, projData);
    ck("projector-opened-at-champselect-before-game", !!(tProj && tPick && tPv && tProj >= tPick && tProj < tPv), { projector: tProj, draftScene: tPick, povScene: tPv });
    ck("projector-logged", names(fin.actions).includes("projector-open") && fin.actions.find((a: any) => a.step === "projector-open")?.ok === true, fin.actions.find((a: any) => a.step === "projector-open")?.detail);
    ck("manual-go-live-remains", fin.manual.some((m: string) => /Go Live/.test(m)), fin.manual);
    ck("A-never-launches-obs", !existsSync(join(tmp, "launch-mark-A.json")) && !names(fin.actions).includes("obs-launch"), "偽の OBS につながっている間は、OBS を起動しない（本物の obs64.exe へも行かない）");
  } finally {
    evidenceViews.obsLog = obs.log.map((l) => ({ t: new Date(l.t).toISOString(), req: l.req, data: l.data, ok: l.ok, note: l.note })).filter((l) => !/^Get/.test(l.req));
    writeFileSync(join(out, "A-evidence.json"), JSON.stringify(evidenceViews, null, 1));
    srv.proc.kill(); await obs.close(); await sleep(300);
  }
}

async function scenarioB(lock: string, lcu: FakeLcu): Promise<void> {
  scenario = "B-spectator-launch";
  const OBS_PORT = 47851;
  const obs = new FakeObs({ profile: LOL, collection: LOL }); // 本物の OBS は --profile / --collection で起動すると LoL 用で開く
  const cfg = join(tmp, "obs-B.json");
  writeFileSync(cfg, JSON.stringify({ server_enabled: true, server_port: OBS_PORT, auth_required: false }), "utf8");
  const mark = join(tmp, "launch-mark.json");
  const cwd = join(tmp, "obs-cwd"); mkdirSync(cwd, { recursive: true });
  const PORT = 47841, B = `http://127.0.0.1:${PORT}`;
  await lcuSet(lcu, "None", { session: null, eog: null });
  // 偽のプロセス一覧（本物の tasklist・obs64.exe には触れない）。偽の起動役が起動すると、この一覧へ OBS のプロセスが現れる
  const plist = new FakeProcessList(join(tmp, "plist-B.json"), []);
  const srv = startServer("B", PORT, { LOLB_OBS_PROCESS_LIST_FILE: plist.file!, LOLB_OBS_WS_CONFIG: cfg, LOLB_LCU_LOCKFILE: lock, LOLB_AUTOPILOT_STATE: join(tmp, "state-B.json"), LOLB_OBS_EXE: join(ROOT, "scripts", "fake-obs-launcher.mjs"), LOLB_OBS_CWD: cwd, LOLB_FAKE_LAUNCH_MARK: mark, LOLB_RESULT_DELAY_SEC: "4", LOLB_RESULT_HOLD_SEC: "3", LOLB_AUTO_RESTORE_AFTER_SEC: "3" });
  const ev: any = {};
  try {
    if (!(await waitUp(B))) { ck("server-up", false); return; }
    await sleep(1500);
    ck("not-launched-while-idle", !existsSync(mark), "試合の外では OBS を起動しない");
    await lcuSet(lcu, "ChampSelect", { session: champSelectSession({ bans: [], picks: [] }) });
    const tLaunch = await waitFor(() => existsSync(mark), 12_000);
    const m = tLaunch ? JSON.parse(readFileSync(mark, "utf8")) : null;
    ck("obs-launched-with-lol-args", !!m && JSON.stringify(m.argv) === JSON.stringify(["--profile", LOL, "--collection", LOL]) && String(m.cwd).toLowerCase() === cwd.toLowerCase(), m ? { argv: m.argv, cwdOk: String(m.cwd).toLowerCase() === cwd.toLowerCase() } : "起動役が呼ばれない");
    ck("obs-launch-no-golive", !!m && !m.argv.some((a: string) => /stream|record|virtualcam|startstreaming/i.test(a)), "配信・録画の開始引数は付けない");
    await sleep(1200);
    const ap0 = await get(`${B}/api/autopilot`);
    ck("launch-once", names(ap0.actions).filter((s) => s === "obs-launch").length === 1, "つながるまで二重に起動しない");
    ck("obs-process-listed-after-launch", (JSON.parse(readFileSync(plist.file!, "utf8")).names ?? []).includes("no-such-obs-process.exe"), "偽の起動役が偽のプロセス一覧へ OBS を載せた");
    ck("waiting-text", /OBS の起動を待っています/.test(JSON.stringify(ap0.pending ?? [])), (ap0.pending ?? []).find((p: any) => p.what === "obs")?.reason);
    // 11/25 の実例: OBS の起動が遅く、つながるまで長くかかる。プロセスが一覧にある間は、起動直後の待ち（15秒）を過ぎても二つ目を起動しない
    await sleep(17_000);
    const ap1 = await get(`${B}/api/autopilot`);
    ck("slow-start-no-second-launch", names(ap1.actions).filter((s) => s === "obs-launch").length === 1, "プロセスがある間は、15秒を過ぎても二つ目を起動しない（つながるまで待つ）");
    await obs.listen(OBS_PORT); // 偽の OBS が立ち上がった
    const tConn = await waitFor(() => obs.identified >= 1, 20_000, 300);
    ck("obs-connected-after-launch", tConn != null, `起動後に自動でつながった（接続 ${obs.identified}）`);
    const tPick = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL ピック") > 0, 10_000);
    ck("draft-scene", tPick != null, "OBS を LoL 用で起動した場合も、ピック画面を出す");
    ck("no-profile-switch-needed", obs.count("SetCurrentProfile") === 0 && obs.count("SetCurrentSceneCollection") === 0, "すでに LoL 用なので切り替えない");
    const tRoute = await waitFor(async () => (await get(`${B}/api/cast`)).route?.state === "ok", 12_000);
    ck("cast-route-ok", tRoute != null, (await get(`${B}/api/cast`)).route?.state);

    await lcuSet(lcu, "InProgress");
    await startFixture(B, "spectator");
    const tSp = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL 観戦") > 0, 10_000);
    ck("scene-spectator", tSp != null, "観戦（activeplayer なし）→ LoL 観戦");
    // 観戦では Live Client の Result（模擬は Win）を使わない。決着待ちになったら LCU の結果（赤）を出す
    const tEnd = await waitFor(async () => (await get(`${B}/api/status`)).scene?.name === "ending", 40_000, 200);
    ck("ending-reached", tEnd != null);
    await sleep(5500);
    const stNo = await get(`${B}/api/status`); const sseNo = await sseState(B);
    ck("spectator-no-guess", sseNo?.result == null && stNo.scene?.name === "ending", `LCU の結果が来る前は、観戦で勝者を推測して出さない（result=${JSON.stringify(sseNo?.result)}）`);
    await lcuSet(lcu, "EndOfGame", { eog: eogBlock(200) });
    const tWin = await waitFor(async () => (await sseState(B))?.result != null, 8000, 300);
    const sse = await sseState(B);
    ck("result-from-lcu-red", tWin != null && sse?.result?.winner === "CHAOS" && sse?.result?.confirmed === "verified", { winner: sse?.result?.winner, confirmed: sse?.result?.confirmed });
    const tLeave = await waitFor(async () => names((await get(`${B}/api/autopilot`)).actions).includes("leave-prepared"), 12_000);
    ck("leave-waiting-card", tLeave != null, null);
    await lcuSet(lcu, "Lobby", { eog: null });
    await sleep(8000);
    ck("default-stays-lol", obs.count("SetCurrentProfile") === 0 && obs.profile === LOL, "LOLB_AUTO_RESTORE 未設定: 試合の外が続いても LoL 用のまま（友達への中継を壊さない）");
    ck("projector-not-opened-when-windows-unreadable", obs.count("OpenVideoMixProjector") === 0, "OBS の窓の一覧を読めない環境（B）では、二重に開かないよう開かない");
    ev.final = await get(`${B}/api/autopilot`);
  } finally {
    ev.obsLog = obs.log.map((l) => ({ t: new Date(l.t).toISOString(), req: l.req, data: l.data, ok: l.ok })).filter((l) => !/^Get/.test(l.req));
    writeFileSync(join(out, "B-evidence.json"), JSON.stringify(ev, null, 1));
    srv.proc.kill(); await obs.close(); await sleep(300);
  }
}

async function scenarioC(lock: string, lcu: FakeLcu): Promise<void> {
  scenario = "C-pov-conflict";
  const obs = new FakeObs({ profile: LOL, collection: LOL });
  await obs.listen();
  const cfg = join(tmp, "obs-C.json"); obs.writeConfig(cfg);
  const PORT = 47842, B = `http://127.0.0.1:${PORT}`;
  await lcuSet(lcu, "None", { session: null, eog: null });
  const srv = startServer("C", PORT, { LOLB_OBS_WS_CONFIG: cfg, LOLB_LCU_LOCKFILE: lock, LOLB_AUTOPILOT_STATE: join(tmp, "state-C.json"), LOLB_RESULT_DELAY_SEC: "4", LOLB_NO_RESULT_LEAVE_SEC: "7" });
  const ev: any = {};
  try {
    if (!(await waitUp(B))) { ck("server-up", false); return; }
    await sleep(1200);
    await lcuSet(lcu, "InProgress"); // 練習ツールのように、チャンピオン選択なしで試合が始まる
    await startFixture(B, "pov");
    const tPov = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL 本人視点") > 0, 10_000);
    ck("scene-pov-without-champselect", tPov != null, null);
    const tEnd = await waitFor(async () => (await get(`${B}/api/status`)).scene?.name === "ending", 40_000, 200);
    ck("ending-reached", tEnd != null);
    await lcuSet(lcu, "EndOfGame", { eog: eogBlock(200) }); // LCU は赤の勝ち、模擬の Live Client は本人（青）の Win＝食い違い
    await sleep(8000);
    const sse = await sseState(B); const ap = await get(`${B}/api/autopilot`);
    ck("conflict-not-shown", sse?.result == null && ap.result.withheld === true && names(ap.actions).includes("result-withheld"), { result: sse?.result, withheld: ap.result.withheld });
    ck("manual-button-left", ap.manual.some((m: string) => /食い違/.test(m)), ap.manual.filter((m: string) => /勝敗/.test(m)));
    const tLeave = await waitFor(async () => names((await get(`${B}/api/autopilot`)).actions).includes("leave-prepared"), 10_000);
    ck("leave-waiting-card-without-result", tLeave != null, "勝者を出せなくても、待機カードへ切り替えてロビーを映さない");
    // 手動のボタンは残っている（勝者を指定すれば出る）
    const manual = await post(`${B}/api/op`, { cmd: "nexus", arg: { winner: "ORDER" } });
    ck("manual-fallback-works", manual?.ok === true, manual);
    ck("C-never-launches-obs", !existsSync(join(tmp, "launch-mark-C.json")), "偽の OBS につながっている間は、OBS を起動しない");
    ev.final = await get(`${B}/api/autopilot`);
  } finally {
    ev.obsLog = obs.log.map((l) => ({ t: new Date(l.t).toISOString(), req: l.req, data: l.data, ok: l.ok })).filter((l) => !/^Get/.test(l.req));
    writeFileSync(join(out, "C-evidence.json"), JSON.stringify(ev, null, 1));
    srv.proc.kill(); await obs.close(); await sleep(300);
  }
}

async function scenarioD(lock: string, lcu: FakeLcu): Promise<void> {
  scenario = "D-black-until-video";
  const obs = new FakeObs({ profile: LOL, collection: LOL });
  obs.gameBlackMs = 5000;
  await obs.listen();
  const cfg = join(tmp, "obs-D.json"); obs.writeConfig(cfg);
  const PORT = 47843, B = `http://127.0.0.1:${PORT}`;
  await lcuSet(lcu, "None", { session: null, eog: null });
  const srv = startServer("D", PORT, { LOLB_OBS_WS_CONFIG: cfg, LOLB_LCU_LOCKFILE: lock, LOLB_AUTOPILOT_STATE: join(tmp, "state-D.json") });
  const ev: any = {};
  try {
    if (!(await waitUp(B))) { ck("server-up", false); return; }
    await sleep(1200);
    await lcuSet(lcu, "InProgress");
    await startFixture(B, "pov");
    const tPov = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL 本人視点") > 0, 10_000);
    ck("scene-pov", tPov != null, null);
    const tSw = obs.firstAt("SetCurrentProgramScene", (d) => d.sceneName === "LoL 本人視点") ?? Date.now();
    // 黒い間（5秒）は、番組の場面が待機（覆い）のまま。HUD だけが黒い映像の上に出ない
    const seen: { at: number; scene: string }[] = [];
    let tLive: number | null = null;
    const until = Date.now() + 14_000;
    while (Date.now() < until && tLive == null) {
      const s = await get(`${B}/api/status`); const n = s.scene?.name as string;
      seen.push({ at: Date.now() - tSw, scene: n });
      if (["live", "fight", "objective"].includes(n)) tLive = Date.now();
      await sleep(150);
    }
    const sinceSwitch = tLive ? (tLive - tSw) / 1000 : null;
    const liveWhileBlack = seen.filter((x) => x.at < 4500 && ["live", "fight", "objective"].includes(x.scene));
    ck("cover-held-while-black", liveWhileBlack.length === 0, { liveWhileBlack: liveWhileBlack.slice(0, 3), samples: seen.length });
    ck("live-after-first-frame", sinceSwitch != null && sinceSwitch >= 4.5 && sinceSwitch <= 9, `試合のシーンへ替えてから生まで ${sinceSwitch?.toFixed(2)} 秒（GAME_LIVE は5秒黒い）`);
    const ap = await get(`${B}/api/autopilot`);
    ck("cover-logged", names(ap.actions).includes("cover-hold") && ap.actions.some((a: any) => a.step === "director:live" && /届いた/.test(a.detail)), names(ap.actions).filter((s) => /cover|director/.test(s)));
    // 映像の途切れの猶予（試合のさなかの10秒の固まり）は、模擬の時計が止まらないためここでは測れない。単体（tests/autopilot.test.ts・director.test.ts）で確かめる
    const apLate = await get(`${B}/api/autopilot`);
    ev.seen = seen; ev.final = apLate;
  } finally {
    ev.obsLog = obs.log.map((l) => ({ t: new Date(l.t).toISOString(), req: l.req, data: l.data, ok: l.ok })).filter((l) => !/^Get/.test(l.req));
    writeFileSync(join(out, "D-evidence.json"), JSON.stringify(ev, null, 1));
    srv.proc.kill(); await obs.close(); await sleep(300);
  }
}

/** 本物の OBS を「読むだけ」で見る（書き込みはしない）。試験中に本人のプロファイルが替わっていないことの確認 */
async function realObsStillUntouched(before: string | null) {
  scenario = "real-obs";
  try {
    const { default: OBSWebSocket } = await import("obs-websocket-js");
    const c = JSON.parse(readFileSync(join(process.env.APPDATA ?? "", "obs-studio", "plugin_config", "obs-websocket", "config.json"), "utf8"));
    const o = new OBSWebSocket();
    await o.connect(`ws://127.0.0.1:${Number(c.server_port ?? 4455)}`, c.auth_required ? String(c.server_password) : undefined);
    const now = (await o.call("GetProfileList")).currentProfileName;
    await o.disconnect();
    ck("unchanged-read-only", before == null || now === before, `試験の前 ${before} → 後 ${now}（読み取りのみ）`);
  } catch { console.log("INFO 本物の OBS は起動していない／つながらないので、読み取りの確認は省略"); }
}
async function realObsProfile(): Promise<string | null> {
  try {
    const { default: OBSWebSocket } = await import("obs-websocket-js");
    const c = JSON.parse(readFileSync(join(process.env.APPDATA ?? "", "obs-studio", "plugin_config", "obs-websocket", "config.json"), "utf8"));
    const o = new OBSWebSocket();
    await o.connect(`ws://127.0.0.1:${Number(c.server_port ?? 4455)}`, c.auth_required ? String(c.server_password) : undefined);
    const p = (await o.call("GetProfileList")).currentProfileName; await o.disconnect(); return p;
  } catch { return null; }
}

async function main(): Promise<number> {
  const realBefore = await realObsProfile();
  const openssl = findOpenssl();
  if (!openssl) { console.log("openssl が無く、偽の LCU の証明書を作れない（測れない）"); return 2; }
  const lcu = new FakeLcu(tmp, openssl);
  const lock = await lcu.listen();
  try {
    await scenarioA(lock, lcu);
    await scenarioB(lock, lcu);
    await scenarioC(lock, lcu);
    await scenarioD(lock, lcu);
  } finally { await lcu.close(); }
  await realObsStillUntouched(realBefore);
  const fail = checks.filter((c) => c.status === "fail");
  writeFileSync(join(out, "timeline.json"), JSON.stringify(timeline, null, 1));
  const code = fail.length ? 1 : 0;
  writeRun(out, { kind: "autopilot", runId, exit: code, inputType: "fixture", checks, evidence: [join(out, "timeline.json"), join(out, "A-evidence.json"), join(out, "B-evidence.json"), join(out, "C-evidence.json"), join(out, "D-evidence.json")],
    configExtra: ["src/server/autopilot.ts", "src/server/lcu.ts", "scripts/verify-autopilot.ts"],
    extra: { note: "偽の obs-websocket・偽の LCU（自己署名 https）・偽の OBS 起動役での通し。本物の OBS・LoL クライアントでの動作は未測定" } });
  console.log(`\n${checks.length - fail.length}/${checks.length} 合格 → ${out}`);
  return code;
}
main().then((c) => process.exit(c)).catch((e) => { console.error(e); process.exit(2); });
