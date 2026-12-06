// 本人視点の自分のスキル欄のクールダウン（OBS の GAME_LIVE の画素から読む）を、偽の OBS で通しで確かめる。
// 偽の obs-websocket（scripts/autopilot-fakes.ts）の GAME_LIVE に evidence/cooldown/samples の見本（番組の重ね絵つきの録画から切り出した帯）を 1920x1080 に貼って返し、
// 番組サーバー（--source=fixture --fx-mode=pov。検証用の空きポート）が 取得 → 別スレッドで復号・読み取り → model → SSE → オーバーレイ の全経路で枠に出すことを描画して確かめる。
// 本物の OBS・LoL・本番(47820)には触れない（サーバーは LOLB_OBS_WS_CONFIG で偽の OBS へ向け、LOLB_COOLDOWN_FIXTURE=1 のときだけ模擬データでも読む）。
// 終了値: 0＝全部合格、1＝反例あり。
// 数えないもの: 偽の OBS・録画の切り出し見本での表示。本物の OBS が PNG を作る負荷、本物の試合での動作は何も言えない。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConnection } from "node:net";
import { PNG } from "pngjs";
import { chromium } from "playwright";
import { ROOT } from "../src/server/paths.js";
import { stamp } from "./obs-common.js";
import { writeRun, type Check } from "./runlog.js";
import { FakeObs } from "./autopilot-fakes.js";
import { decodeShot } from "../src/server/cooldown-image.js";
import { bandToPixels } from "../tools/cooldown/lib.js";

const PORT = Number(process.env.LOLB_VERIFY_PORT ?? 47835), B = `http://127.0.0.1:${PORT}`;
const LOL = "LoL JP Broadcast";
const runId = `cooldown-${stamp()}`;
const out = join(ROOT, "evidence", "runs", runId);
const tmp = join(out, "tmp");
mkdirSync(tmp, { recursive: true });
const liveDir = join(tmp, "live-captures"); // evidence/runs/*/tmp は .gitignore 済み（合成の PNG は大きい）
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: Check[] = [];
function ck(id: string, ok: boolean, detail: any = null) {
  checks.push({ id, status: ok ? "pass" : "fail", detail });
  console.log(`${ok ? "OK " : "NG "} ${id}${detail != null ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 220)}` : ""}`);
}
const post = (path: string, body: unknown) => fetch(B + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json()).catch(() => null);
const get = async (path: string) => (await fetch(B + path)).json() as Promise<any>;

/** 見本の帯を 1920x1080 の「ゲームらしい乱れた背景」に貼った PNG（base64）。背景が乱れているほど圧縮しにくく、復号が重くなる（実戦に近い側） */
function gameFrame(sample: string): string {
  const px = bandToPixels(sample); const d = px.data as Uint8Array;
  let s = 987654; const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let y = 0; y < 1080; y++) for (let x = 0; x < 1920; x++) {
    if (x >= 790 && x < 990 && y >= 980 && y < 1040) continue;
    const i = (y * 1920 + x) * 4, n = Math.floor(rnd() * 24);
    d[i] = 30 + ((x >> 2) % 90) + n; d[i + 1] = 40 + ((y >> 2) % 80) + n; d[i + 2] = 60 + ((x + y) % 50) + n; d[i + 3] = 255;
  }
  const png = new PNG({ width: 1920, height: 1080 }); Buffer.from(d.buffer, d.byteOffset, d.byteLength).copy(png.data);
  return PNG.sync.write(png, { colorType: 6, deflateLevel: 1 }).toString("base64");
}

// 見本（ラベルは evidence/cooldown/labels.json と README の目視）
const SAMPLE = {
  ready: "rec1_s352_002.png", // W: ready（金枠・数字なし）。R・Q・E は隠れている
  wcd5rcd108: "rec1_s528_001.png", // W: cooldown 5・R: cooldown 108（1:48）
  wcd12: "rec1_s268_001.png", // W: cooldown 12・R: 未習得で暗い（unknown）
  rcdOnly: "rec1_s528_010.png", // W: ready・R: cooldown 104
};

let proc: ChildProcess | null = null;
function startServer(tag: string, env: Record<string, string>): ChildProcess {
  const tsx = join(ROOT, "node_modules", "tsx", "dist", "esm", "index.mjs");
  const fd = openSync(join(out, `server-${tag}.log`), "w");
  // 既定は node 1 つ（--import で tsx）。LOLB_VERIFY_LAUNCH=tsx-cli は tsx の CLI 経由（子の node を挟む）、LOLB_VERIFY_MAIN は tsc で作った .js。worker にも --import が引き継がれる
  // LOLB_VERIFY_MAIN=dist-verify/src/server/main.js のように、tsc で dist 以外へ作った .js でも確かめられる（worker の .js の経路。本番の dist は触らない）
  const mainJs = process.env.LOLB_VERIFY_MAIN ? join(ROOT, process.env.LOLB_VERIFY_MAIN) : null;
  // LOLB_VERIFY_LAUNCH=tsx-cli: `npx tsx src/server/main.ts`（npm run dev・verify:autopilot）と同じ tsx の CLI 経由で起動する（worker が .ts を読めるかの確認）
  const via = mainJs ? [] : process.env.LOLB_VERIFY_LAUNCH === "tsx-cli" ? [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs")] : ["--import", "file:///" + tsx.replace(/\\/g, "/")];
  return spawn(process.execPath, [...via, mainJs ?? join(ROOT, "src", "server", "main.ts"), `--port=${PORT}`, "--source=fixture", "--fx-mode=pov", "--fx-start=1250"], {
    cwd: ROOT, stdio: ["ignore", fd, fd], windowsHide: true,
    env: { ...process.env, LOLB_CAST: "0", LOLB_HIGHLIGHTS: "0", LOLB_AUTOPILOT: "0", LOLB_OBS_PROCESS: "no-such-obs-process.exe", LOLB_VOICE_SYNC: "0", ...env },
  });
}
/** 起動した番組サーバーを、子まで含めて止める（tsx の CLI は子の node を挟む） */
function killTree(p: ChildProcess | null) { if (!p?.pid) return; try { spawnSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); } catch { /* 止める */ } try { p.kill(); } catch { /* 止める */ } }
const portOpen = (port: number) => new Promise<boolean>((res) => { const c = createConnection({ port, host: "127.0.0.1" }); c.on("connect", () => { c.destroy(); res(true); }); c.on("error", () => res(false)); });
async function waitUp() { for (let i = 0; i < 100; i++) { if ((await fetch(`${B}/health`).then((r) => r.text()).catch(() => "")).trim() === "ok") return true; await sleep(300); } return false; }
async function waitFor(fn: () => boolean | Promise<boolean>, ms: number, every = 150) { const until = Date.now() + ms; while (Date.now() < until) { try { if (await fn()) return true; } catch { /* 次の回 */ } await sleep(every); } return false; }
async function sseState(): Promise<any> {
  const ac = new AbortController();
  try {
    const r = await fetch(`${B}/sse`, { signal: ac.signal });
    const reader = r.body!.getReader(); const dec = new TextDecoder(); let buf = "";
    for (let i = 0; i < 20; i++) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); const m = buf.match(/data: (\{.*\})\n\n/s); if (m) return JSON.parse(m[1]); }
  } catch { /* null */ } finally { ac.abort(); }
  return null;
}
const skill = (st: any, slot: string) => st?.focus?.skills?.find((s: any) => s.slot === slot);
const brief = (st: any) => Object.fromEntries(["Q", "W", "E", "R"].map((s) => [s, skill(st, s) ? `${skill(st, s).state ?? "-"}${skill(st, s).remaining != null ? ":" + skill(st, s).remaining : ""}` : "?"]));
const startFx = (mode: "pov" | "spectator", start = 1250) => post("/api/source", { source: "fixture", mode, start, paused: true, apiLead: 0, layout: mode === "pov" ? "pov" : "broadcast" });

async function main(): Promise<number> {
  const evidenceFiles: string[] = [];
  const obs = new FakeObs({ profile: "Untitled", collection: "Untitled" });
  await obs.listen();
  const cfg = join(tmp, "obs.json"); obs.writeConfig(cfg);
  obs.setProgram(LOL, "LoL 本人視点");
  obs.gameFrame1080 = gameFrame(SAMPLE.ready);
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    // 1) 読み取りあり
    proc = startServer("on", { LOLB_OBS_WS_CONFIG: cfg, LOLB_COOLDOWN_FIXTURE: "1", LOLB_COOLDOWN_LIVE_DIR: liveDir });
    if (!(await waitUp())) { ck("server-up", false, "番組サーバーが起動しない"); return 1; }
    ck("server-up", true, `ポート ${PORT}（--source=fixture --fx-mode=pov）／偽の OBS は 127.0.0.1:${obs.port}（本物の OBS の設定は使わない）`);
    await startFx("pov");
    await post("/api/op", { cmd: "live" });
    const connected = await waitFor(() => obs.identified >= 1, 12_000);
    ck("fake-obs-connected", connected, `偽の OBS が受けた接続 ${obs.identified}`);
    // 取り込みの前に、読み取りが動き出す（本人視点・本人の枠・OBS が本人視点のシーン）
    ck("reader-starts-gated-open", await waitFor(async () => (await get("/api/status")).cooldown?.counts?.frames >= 2, 12_000), (await get("/api/status")).cooldown?.counts);
    let st = await sseState();
    ck("ready-sample-W-ready", skill(st, "W")?.state === "ready" && skill(st, "W")?.remaining == null && skill(st, "Q")?.state == null, brief(st));

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
    const errs: string[] = []; page.on("pageerror", (e) => errs.push(String(e)));
    await page.goto(B + "/overlay");
    await page.waitForSelector("#focus .fs", { timeout: 8000 }).catch(() => {});

    // 2) W=5・R=108（1:48）の見本 → 枠に覆いと数字
    obs.gameFrame1080 = gameFrame(SAMPLE.wcd5rcd108);
    await waitFor(async () => { const s = await sseState(); return skill(s, "W")?.state === "cooldown"; }, 8000);
    st = await sseState();
    ck("W5-R108-state", skill(st, "W")?.state === "cooldown" && skill(st, "W")?.remaining === 5 && skill(st, "R")?.state === "cooldown" && skill(st, "R")?.remaining === 108, brief(st));
    await sleep(400);
    const dom = await page.evaluate(() => [...document.querySelectorAll("#focus .fs")].map((e) => ({ cls: e.className, label: e.getAttribute("aria-label"), cdn: e.querySelector(".cdn")?.textContent ?? null, rank: e.querySelector("b")?.textContent ?? null })));
    ck("W5-R108-dom", dom.length >= 5 && dom[2]?.cls.includes("cd") && dom[2]?.cdn === "5" && dom[4]?.cls.includes("cd") && dom[4]?.cdn === "108" && !dom[1]?.cls.includes("cd") && dom[1]?.cdn == null, dom.slice(0, 5).map((d) => `${d.label}:${d.cls.includes("cd") ? "cd" : "-"}:${d.cdn ?? "-"}`)); // 先頭5つ＝パッシブ・Q・W・E・R（残りはサモナー）
    const clip = { x: 0, y: 820, width: 340, height: 160 };
    const shot1 = join(out, "focus_W5_R108_x3.png");
    const p3 = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 3 });
    await p3.goto(B + "/overlay"); await p3.waitForSelector("#focus .fs.cd", { timeout: 8000 }).catch(() => {}); await sleep(500);
    await p3.screenshot({ path: shot1, clip }); evidenceFiles.push(shot1);
    await page.screenshot({ path: join(out, "overlay_W5_R108_full.png") }); evidenceFiles.push(join(out, "overlay_W5_R108_full.png"));

    // 3) W=12・R 未習得の暗い欄 → R は null（未習得を cooldown と言わない）。fixture の 1250 秒では R は習得済みだが、画面の R は「読めない」なので null
    obs.gameFrame1080 = gameFrame(SAMPLE.wcd12);
    await waitFor(async () => skill(await sseState(), "W")?.remaining === 12, 8000);
    st = await sseState();
    ck("W12-R-unreadable-null", skill(st, "W")?.state === "cooldown" && skill(st, "W")?.remaining === 12 && skill(st, "R")?.state == null && skill(st, "R")?.remaining == null, brief(st));
    await p3.waitForTimeout(500);
    const shot2 = join(out, "focus_W12_x3.png"); await p3.screenshot({ path: shot2, clip }); evidenceFiles.push(shot2);

    // 4) 読み取り役の状態（取得時間・間隔）
    await sleep(3000);
    const sOn = await get("/api/status");
    ck("timing-recorded", sOn.cooldown?.timing?.n >= 5 && sOn.cooldown.timing.totalMs.p50 > 0, sOn.cooldown?.timing);
    ck("no-tick-errors", (sOn.tickErrors?.count ?? 0) === 0, sOn.tickErrors);

    // 5) 閉じるべき場面では、OBS へ撮影の要求を出さず、枠にも出さない
    const shots0 = obs.gameShots;
    await startFx("spectator"); await post("/api/op", { cmd: "live" });
    await sleep(2500);
    const shotsSpec0 = obs.gameShots; await sleep(2500);
    st = await sseState();
    ck("spectator-no-capture", obs.gameShots === shotsSpec0 && shotsSpec0 - shots0 <= 2, { spectatorで増えた撮影: obs.gameShots - shotsSpec0, 切替中に入った撮影: shotsSpec0 - shots0 });
    ck("spectator-skills-null", (st?.focus?.skills ?? []).filter((s: any) => s.slot !== "R").every((s: any) => s.state == null && s.remaining == null), brief(st));

    await startFx("pov"); await post("/api/op", { cmd: "live" });
    await waitFor(async () => skill(await sseState(), "W")?.remaining === 12, 8000);
    ck("pov-again-reads", skill(await sseState(), "W")?.remaining === 12, brief(await sseState()));
    // 本人以外へ注目を替えたら読まない・枠に出さない
    await post("/api/op", { cmd: "focus", arg: { id: "CHAOS-2" } });
    await sleep(1800); const sh1 = obs.gameShots; await sleep(2500);
    st = await sseState();
    ck("other-focus-no-capture", obs.gameShots === sh1, { 増えた撮影: obs.gameShots - sh1 });
    ck("other-focus-skills-null", (st?.focus?.skills ?? []).every((s: any) => s.state == null && s.remaining == null) && st?.focus?.id === "CHAOS-2", { focus: st?.focus?.id, ...brief(st) });
    await post("/api/op", { cmd: "focus", arg: { id: null } }); // 本人へ戻す（未指定なら本人に戻る）
    await waitFor(async () => skill(await sseState(), "W")?.remaining === 12, 8000);
    ck("local-focus-again-reads", skill(await sseState(), "W")?.remaining === 12, brief(await sseState()));
    // リプレイの場面
    await post("/api/op", { cmd: "replay" });
    await sleep(1500); const sh2 = obs.gameShots; await sleep(2500);
    st = await sseState();
    ck("replay-scene-no-capture", st?.scene?.name === "replay" && obs.gameShots === sh2, { scene: st?.scene?.name, 増えた撮影: obs.gameShots - sh2 });
    ck("replay-scene-skills-null", (st?.focus?.skills ?? []).every((s: any) => s.state == null && s.remaining == null), brief(st));
    await post("/api/op", { cmd: "replay-end" });

    // 6) 1 試合 2 枚までの較正用の保存（最初の ready の絵と、cooldown を含む最初の絵）
    const files = existsSync(liveDir) ? readdirSync(liveDir) : [];
    const byGen = new Map<string, string[]>(); for (const f of files) { const g = /_g(\d+)_/.exec(f)?.[1] ?? "?"; (byGen.get(g) ?? byGen.set(g, []).get(g)!).push(f); }
    ck("capture-max-2-per-generation", files.length > 0 && [...byGen.values()].every((a) => a.length <= 2), Object.fromEntries(byGen));
    const first = [...byGen.values()][0] ?? [];
    ck("capture-first-has-first-and-cooldown", first.some((f) => /_first.(bmp|png)$/.test(f)) && first.some((f) => /_cooldown.(bmp|png)$/.test(f)), first);
    const png = files.length ? decodeShot(readFileSync(join(liveDir, files[0])).toString("base64")) : null;
    ck("capture-is-raw-1920x1080", png != null && png.width === 1920 && png.height === 1080, png ? `${png.width}x${png.height}（${files[0]}）` : "保存なし");
    // 読み取り役は BMP（無圧縮）を要求している（PNG だと OBS 側の圧縮が重い）。偽の OBS は bmp を要求されれば BMP を返す
    ck("requested-bmp-not-png", (obs.gameShotFormats.bmp ?? 0) > 0 && (obs.gameShotFormats.png ?? 0) === 0 && files.some((f) => f.endsWith(".bmp")), { 要求した形式: obs.gameShotFormats, 保存: files.slice(0, 2) });

    // 7) 重さ: 読み取りあり／なし の 12 秒の主スレッドの遅れ（perf_hooks の monitorEventLoopDelay。status を読むたびに区間がリセットされる）
    await startFx("pov"); await post("/api/op", { cmd: "live" });
    await waitFor(async () => skill(await sseState(), "W")?.remaining === 12, 8000);
    await get("/api/status"); await sleep(12_000);
    const onS = await get("/api/status");
    evidenceFiles.push(join(out, "status-on.json")); writeFileSync(join(out, "status-on.json"), JSON.stringify(onS.cooldown, null, 1));
    var loopOn = onS.eventLoopDelayMs; var timing = onS.cooldown.timing; var cdCounts = onS.cooldown.counts; var interval = onS.cooldown.intervalMs;
    await browser.close(); browser = null;
    killTree(proc); await sleep(800);
    ck("server-on-stopped", !(await portOpen(PORT)), `ポート ${PORT} が閉じた`);

    // 8) 読み取りなし（LOLB_COOLDOWN=0）で同じ区間の主スレッドの遅れ
    const shotsBeforeOff = obs.gameShots;
    proc = startServer("off", { LOLB_OBS_WS_CONFIG: cfg, LOLB_COOLDOWN_FIXTURE: "1", LOLB_COOLDOWN: "0", LOLB_COOLDOWN_LIVE_DIR: liveDir });
    if (!(await waitUp())) { ck("server-off-up", false); return 1; }
    await startFx("pov"); await post("/api/op", { cmd: "live" });
    await sleep(3000); await get("/api/status"); await sleep(12_000);
    const offS = await get("/api/status");
    ck("off-switch-no-capture", obs.gameShots === shotsBeforeOff && offS.cooldown?.enabled === false, { 増えた撮影: obs.gameShots - shotsBeforeOff, enabled: offS.cooldown?.enabled });
    killTree(proc); await sleep(800);
    ck("server-off-stopped", !(await portOpen(PORT)), `ポート ${PORT} が閉じた`);
    const loopOff = offS.eventLoopDelayMs;
    ck("event-loop-not-starved", loopOn.p99 <= Math.max(loopOff.p99 * 2, loopOff.p99 + 20), { 読み取りあり: loopOn, 読み取りなし: loopOff, 単位: "ms" });
    console.log(`\n取得+復号の時間（偽の OBS・1920x1080・乱れた背景の BMP ${timing.n} 回）: 取得 p50 ${timing.shootMs.p50}ms／復号 p50 ${timing.decodeMs.p50}ms（別スレッド）／読み取り p50 ${timing.readMs.p50}ms／合計 p50 ${timing.totalMs.p50}・p95 ${timing.totalMs.p95}・max ${timing.totalMs.max}ms／間隔 ${interval}ms／回数 ${JSON.stringify(cdCounts)}`);
    console.log(`主スレッドのイベントループ遅れ（10ms 刻み）: 読み取りあり p50 ${loopOn.p50}・p99 ${loopOn.p99}・max ${loopOn.max}ms／なし p50 ${loopOff.p50}・p99 ${loopOff.p99}・max ${loopOff.max}ms`);
    writeFileSync(join(out, "timing.json"), JSON.stringify({ timing, interval, counts: cdCounts, loopOn, loopOff, note: "偽の OBS（本物の OBS の画像作成の負荷は含まない）" }, null, 1)); evidenceFiles.push(join(out, "timing.json"));
    if (errs.length) ck("page-errors", false, errs.slice(0, 3));
    writeRun(out, { kind: "cooldown", runId, exit: checks.some((c) => c.status === "fail") ? 1 : 0, inputType: "fixture", checks, evidence: evidenceFiles,
      configExtra: ["src/server/cooldown.ts", "src/server/cooldown-gate.ts", "src/server/cooldown-reader.ts", "src/server/cooldown-worker.ts", "scripts/verify-cooldown.ts"],
      extra: { note: "偽の OBS（見本の帯を貼った 1920x1080）での通し。本物の OBS・本物の試合での動作は未測定" } });
  } finally {
    try { if (browser) await browser.close(); } catch { /* 閉じる */ }
    killTree(proc);
    await obs.close();
    await sleep(500);
  }
  const fail = checks.filter((c) => c.status === "fail");
  console.log(`\n${checks.length - fail.length}/${checks.length} 合格 → ${out}`);
  return fail.length ? 1 : 0;
}
main().then((c) => process.exit(c)).catch((e) => { console.error(e); killTree(proc); process.exit(2); });
