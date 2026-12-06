// 待機画面の通し検証。常駐のサーバー・本物の OBS・LoL には触らない。
// 番組サーバーを別ポートで立て、偽の LCU（自己署名 https・試合履歴・ランク・マスタリー・マッチング）と偽の obs-websocket へ向ける。
//   shots   : 各区間の頭へ時計を進めて 1 枚ずつ撮る（見た目の確認用）
//   record  : 実時間で --sec 秒（既定 600）、1 秒ごとに 1920x1080 で撮り、画面の状態（区間・文字・書体）と描画の間隔（requestAnimationFrame）を記録する
//   empty   : 新しいアカウント（試合 0・ランク無し・マスタリー無し・ハイライト無し）で 2 周を早送りし、空の枠・「–」だけの画面が無いかを見る
//   flow    : 偽の LCU の段階 Lobby→Matchmaking→ReadyCheck→ChampSelect→InProgress→EndOfGame→Lobby を人の操作なしで流し、
//             待機の時計（経過・推定・マッチが見つかりました）→ピック画面→生→戦績→実況席→待機 の順を確かめる
//   obs     : 持ち運び版の OBS（cache/obs-portable・別の設定フォルダー・ws 4466・--multi）を立て、待機画面（HUD）と BGM のブラウザーソースを 1080p60 で載せる。
//             本人の OBS（本番のシーン・設定）には触らない。声の経路が分からない間は BGM が鳴らないこと、安全なら SoundCloud の曲が実際に鳴る（音量の針）こと、
//             Program の画像に覆いの目印が出ること、描画の遅れ・落ちたフレーム（GetStats・30 秒の録画）を測る。音はモニターへ出さない（本人の耳へ返さない）。
// 終了値: 0＝全部合格、1＝反例あり、2＝測れない。
// 数えないもの: Chromium の描画の間隔は OBS の出力の落ちたフレームではない（OBS の数値は obs で別に測る）。偽の LCU の応答の形は実クライアントでは未測定。
//   持ち運び版の OBS での合格は、本人の OBS（LoL JP Broadcast のコレクション）に BGM が入ったことではない（それは obs:add-bgm）。
import { chromium, type Page } from "playwright";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { OBSWebSocket, EventSubscription } from "obs-websocket-js";
import { PNG } from "pngjs";
import { readCoverMark } from "../src/server/obs.js";
import { ROOT } from "../src/server/paths.js";
import { FakeLcu, FakeObs, champSelectSession, findOpenssl } from "./autopilot-fakes.js";
import { FX_END } from "../src/server/fixture.js";
import { stamp } from "./obs-common.js";

const argv = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1];
const MODES = (argv("mode") ?? "shots,empty,flow,record,obs").split(",");
const REC_SEC = Number(argv("sec") ?? 600);
/** record の始まり（待機の時計の秒）。--from=596 で周期の後半（全画面の流れ）を録る */
const REC_FROM = Number(argv("from") ?? 0) || 0;
const runId = stamp();
const out = join(ROOT, "evidence", "runs", `standby-${runId}`);
const shotsDir = join(out, "renders");
mkdirSync(shotsDir, { recursive: true });
const tmp = join(out, "tmp"); mkdirSync(tmp, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOL = "LoL JP Broadcast";

type Check = { id: string; ok: boolean; detail: unknown };
const checks: Check[] = [];
let part = "";
const ck = (id: string, ok: boolean, detail: unknown = null) => { checks.push({ id: `${part}.${id}`, ok, detail }); console.log(`${ok ? "OK " : "NG "} ${part}.${id}${detail != null ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 220)}` : ""}`); };
const get = async (u: string) => (await fetch(u)).json() as Promise<any>;
const post = (u: string, b: unknown) => fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json()).catch(() => null);
async function waitFor(fn: () => boolean | Promise<boolean>, ms: number, every = 200): Promise<number | null> {
  const until = Date.now() + ms;
  while (Date.now() < until) { try { if (await fn()) return Date.now(); } catch {} await sleep(every); }
  return null;
}

function startServer(tag: string, port: number, env: Record<string, string>, extraArgs: string[] = []): ChildProcess {
  const tsx = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const fd = openSync(join(out, `server-${tag}.log`), "w");
  return spawn(process.execPath, [tsx, join(ROOT, "src", "server", "main.ts"), `--port=${port}`, "--source=fixture", "--fx-start=0", ...extraArgs], {
    cwd: ROOT, stdio: ["ignore", fd, fd], windowsHide: true,
    env: { ...process.env, LOLB_HIGHLIGHTS: "0", LOLB_AUTOPILOT: "0", LOLB_OBS_PROCESS: "no-such-obs-process.exe", LOLB_OBS_EXE: join(ROOT, "scripts", "fake-obs-launcher.mjs"), LOLB_OBS_CWD: tmp,
      LOLB_STANDBY_LP: join(tmp, `lp-${tag}.json`), ...env },
  });
}
async function waitUp(B: string) { return (await waitFor(async () => (await fetch(`${B}/api/status`)).ok, 30_000, 300)) != null; }

// ---------------------------------------------------------------- 偽の LCU の中身
const DAY = Date.now();
const hist = (n: number) => ({ games: { games: Array.from({ length: n }, (_, i) => ({
  gameId: 100 + i, gameCreation: DAY - (i + 1) * 45 * 60_000, gameDuration: 1500 + i * 97, queueId: 420,
  participants: [{ championId: [103, 64, 157, 222, 412, 51][i % 6], stats: { win: i % 3 !== 1, kills: 4 + i, deaths: 2 + (i % 3), assists: 6 + i, totalMinionsKilled: 170 + i * 9, neutralMinionsKilled: 8 } }],
})) } });
function fullData(l: FakeLcu) {
  l.routes = {
    "/lol-summoner/v1/current-summoner": { gameName: "Tester", summonerLevel: 214 },
    "/lol-match-history/v1/products/lol/current-summoner/matches": hist(4),
    "/lol-ranked/v1/current-ranked-stats": { queueMap: { RANKED_SOLO_5x5: { tier: "GOLD", division: "II", leaguePoints: 47, wins: 31, losses: 27 } } },
    "/lol-champion-mastery/v1/local-player/champion-mastery": [103, 64, 157, 222, 412].map((c, i) => ({ championId: c, championLevel: 7 - i, championPoints: 210000 - i * 31000, lastPlayTime: DAY - i * 86400000 })),
  };
}
function emptyData(l: FakeLcu) {
  l.routes = {
    "/lol-summoner/v1/current-summoner": { gameName: "Newbie", summonerLevel: 1 },
    "/lol-match-history/v1/products/lol/current-summoner/matches": { games: { games: [] } },
    "/lol-ranked/v1/current-ranked-stats": { queueMap: {} },
    "/lol-champion-mastery/v1/local-player/champion-mastery": [],
  };
}

// ---------------------------------------------------------------- ページの中で読むもの
async function pageState(p: Page) {
  return p.evaluate(() => {
    const sb = document.querySelector("#standby") as HTMLElement | null;
    const vis = (el: Element) => { const r = (el as HTMLElement).getBoundingClientRect(); const cs = getComputedStyle(el as HTMLElement); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05; };
    // 画面に出ている文字のうち「–」「-」「null」「undefined」だけのもの（空の枠）
    const bad: string[] = [];
    if (sb) for (const el of Array.from(sb.querySelectorAll("*"))) {
      if (el.children.length) continue;
      const t = (el.textContent ?? "").trim();
      if (!t) continue;
      if (/^(–|-|—|null|undefined|NaN)$/.test(t) && vis(el)) bad.push(`${(el as HTMLElement).className || el.tagName}:${t}`);
      if (/undefined|NaN|\[object/.test(t) && vis(el)) bad.push(`${(el as HTMLElement).className || el.tagName}:${t.slice(0, 30)}`);
    }
    // 見えている枠・箱の中身が空（文字も絵も無い）
    if (sb) for (const sel of ["#sb-win", ".sb-full", "#sb-win .cd", ".sb-full .fs", ".fs .games", ".fs .cap", "#sb-left", "#sb-roster .track", ".cd .rows"]) for (const el of Array.from(sb.querySelectorAll(sel))) {
      const h = el as HTMLElement;
      if (vis(h) && !(h.textContent ?? "").trim() && !h.querySelector("img,video,svg,.art") && !h.style.backgroundImage) bad.push(`empty:${sel}`);
    }
    const stage = document.querySelector("#stage") as HTMLElement;
    return { scene: (stage.className.match(/scene-(\w[\w-]*)/) ?? [])[1] ?? null, layer: sb?.dataset.layer ?? null, card: sb?.dataset.card ?? null, seq: sb?.dataset.seq ?? null,
      shown: sb ? vis(sb) : false, clock: (document.querySelector("#sb-clock") as HTMLElement | null)?.innerText ?? null, bad, video: !!sb?.querySelector("video") };
  });
}
async function fontsCheck(p: Page) {
  return p.evaluate(async () => {
    await (document as any).fonts.ready;
    const loaded = Array.from((document as any).fonts as Set<FontFace>).filter((f: any) => f.status === "loaded").map((f: any) => `${f.family}/${f.weight}`);
    const c = document.createElement("canvas").getContext("2d")!;
    const w = (font: string) => { c.font = font; return c.measureText("STANDBY 0123456789 STAGE").width; };
    // 指定の書体で測った幅が、代わりの書体と違えば、その書体で描かれている
    const bc = w('700 100px "BC"'), bw = w('600 100px "BW"'), fb = w("700 100px monospace"), sf = w("700 100px serif");
    const jp = (() => { c.font = '700 60px "Yu Gothic UI"'; const a = c.measureText("待機中の実況席").width; c.font = "700 60px serif"; const b = c.measureText("待機中の実況席").width; return { yu: a, serif: b }; })();
    const used = Array.from(new Set(Array.from(document.querySelectorAll("#standby *")).filter((e) => (e.textContent ?? "").trim() && !e.children.length).map((e) => getComputedStyle(e).fontFamily.split(",")[0].replace(/"/g, "").trim())));
    return { loaded, bc, bw, fb, sf, jp, used };
  });
}
async function rafStart(p: Page) {
  await p.evaluate(() => {
    const w = window as any; w.__raf = { n: 0, long: 0, worst: 0, deltas: [] as number[] };
    let last = performance.now();
    const f = (t: number) => { const d = t - last; last = t; const r = w.__raf; r.n++; if (d > 25) r.long++; if (d > r.worst) r.worst = d; if (r.deltas.length < 200000) r.deltas.push(Math.round(d * 10) / 10); requestAnimationFrame(f); };
    requestAnimationFrame(f);
  });
}
async function rafRead(p: Page) { return p.evaluate(() => { const r = (window as any).__raf; const s = [...r.deltas].sort((a: number, b: number) => a - b); return { frames: r.n, over25ms: r.long, worstMs: r.worst, p50: s[Math.floor(s.length * 0.5)], p99: s[Math.floor(s.length * 0.99)] }; }); }

// ---------------------------------------------------------------- 本体
const openssl = findOpenssl();
if (!openssl) { console.log("openssl が無く、偽の LCU の証明書を作れない（測れない）"); process.exit(2); }
// --gpu: OBS の内蔵ブラウザー（CEF）と同じく GPU で描く。既定のヘッドレスはソフトウェア描画（SwiftShader）で、描画の間隔は OBS より遅く出る
const GPU = process.argv.includes("--gpu");
const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required", "--disable-features=HardwareMediaKeyHandling", "--mute-audio", ...(GPU ? ["--enable-gpu", "--ignore-gpu-blocklist", "--use-angle=d3d11"] : [])] });
// tsx（esbuild）が関数名を保つために入れる __name をページの中にも置く（page.evaluate に渡す関数が動くように）
async function newPage() { const p = await browser.newPage({ viewport: { width: 1920, height: 1080 } }); await p.addInitScript({ content: "window.__name = (f) => f;" }); return p; }
/** 待機に入れて、そのまま留まるのを確かめる。模擬の試合は起動直後に世代を進め（手動の待機が外れる）、映像ありで生へ行くので、落ち着くまで入れ直す */
async function holdWaiting(B: string) {
  for (let i = 0; i < 10; i++) {
    await post(`${B}/api/op`, { cmd: "waiting" });
    await sleep(1500);
    if ((await get(`${B}/api/standby`)).scene === "waiting") { await sleep(1500); if ((await get(`${B}/api/standby`)).scene === "waiting") return true; }
  }
  return false;
}
const procs: ChildProcess[] = [];
const fakes: { close(): Promise<void> }[] = [];
const summary: any = { runId, modes: MODES };
let code = 0;
try {
  // ------------------------------------------------ shots / record（データあり）
  if (MODES.includes("shots") || MODES.includes("record") || MODES.includes("perf")) {
    part = "full";
    const lcu = new FakeLcu(join(tmp, "lcu-full"), openssl); const lock = await lcu.listen(); fakes.push(lcu);
    lcu.phase = "Lobby"; fullData(lcu);
    const clip = argv("clip") ?? join(ROOT, "evidence", "obs-rec", "Replay_2026-11-20_17-40-32.mkv");
    const PORT = 47861, B = `http://127.0.0.1:${PORT}`;
    procs.push(startServer("full", PORT, { LOLB_LCU_LOCKFILE: lock, LOLB_CAST_ROUTE: "test", LOLB_STANDBY_CLIP: existsSync(clip) ? clip : "", LOLB_OBS_WS_CONFIG: join(tmp, "no-obs.json") }));
    if (!(await waitUp(B))) { ck("server-up", false, "番組サーバーが起動しない"); code = 2; throw new Error("server"); }
    await post(`${B}/api/fixture`, { paused: true, t: 0 });
    if (!(await holdWaiting(B))) { ck("hold-waiting", false, "待機に留まらない"); code = 2; throw new Error("waiting"); }
    await waitFor(async () => (await get(`${B}/api/standby`)).data.today > 0, 15_000);
    // mkv の詰め替えを待つ
    const tClip = await waitFor(async () => (await get(`${B}/api/standby`)).clip === "あり", 30_000, 500);
    ck("clip-ready", tClip != null, tClip ? "リプレイ保存（mkv）を mp4 へ詰め替えて待機の大窓で流せる" : "ハイライトの写しが用意できない（ハイライトの区間は埋め草）");
    const page = await newPage();
    await page.goto(`${B}/overlay`);
    await page.waitForTimeout(1500);
    const f = await fontsCheck(page);
    summary.fonts = f;
    ck("fonts-barlow", f.loaded.some((x: string) => x.startsWith("BC/")) && f.loaded.some((x: string) => x.startsWith("BW/")) && Math.abs(f.bc - f.fb) > 5 && Math.abs(f.bc - f.sf) > 5, { loaded: f.loaded.length, bc: Math.round(f.bc), mono: Math.round(f.fb), serif: Math.round(f.sf) });
    ck("fonts-japanese", Math.abs(f.jp.yu - f.jp.serif) > 1 || f.used.includes("Yu Gothic UI"), { yu: Math.round(f.jp.yu), serif: Math.round(f.jp.serif), used: f.used });

    if (MODES.includes("shots")) {
      const rd = (await get(`${B}/api/standby`));
      const starts: { at: number; label: string }[] = [];
      let t = 0;
      const RD = JSON.parse((await import("node:fs")).readFileSync(join(ROOT, "evidence", "standby-reference", "rundown.json"), "utf8"));
      for (const b of RD.blocks) for (const s of (b.layer === "frame" ? b.cards : b.items)) { starts.push({ at: t + Math.min(6, Math.floor(s.dur / 2)), label: `${String(t).padStart(4, "0")}_${b.layer}_${s.kind}` }); t += s.dur; }
      summary.period = rd.period;
      // 模擬の試合は起動の直後に世代を進め（手動の待機が外れる）、映像ありで生へ行くことがある。撮る前に毎回待機を確かめる
      const offScene: string[] = [];
      for (const s of starts) {
        if ((await get(`${B}/api/standby`)).scene !== "waiting") { await post(`${B}/api/op`, { cmd: "waiting" }); offScene.push(s.label); }
        await post(`${B}/api/standby`, { reset: true, offset: s.at });
        await page.waitForTimeout(1600);
        const st = await pageState(page);
        if (st.scene !== "waiting" || !st.shown) offScene.push(`${s.label}:${st.scene}`);
        await page.screenshot({ path: join(shotsDir, `shot_${s.label}.png`) });
      }
      ck("shots-scene", offScene.every((x) => !x.includes(":")), offScene.length ? `撮る前に待機へ戻した ${offScene.length}（撮った時に待機でない: ${offScene.filter((x) => x.includes(":")).length}）` : "全て待機のまま撮れた");
      // 番組の流れ（format・630 秒から 160 秒）の今の段が区間の中で進む（635 秒で 01、735 秒で 04）
      const stepAt = async (off: number) => { await post(`${B}/api/standby`, { reset: true, offset: off }); await page.waitForTimeout(1600); return page.evaluate(() => (document.querySelector(".fs.format .st.cur") as HTMLElement | null)?.dataset.i ?? null); };
      const st1 = await stepAt(635), st2 = await stepAt(735);
      ck("format-progress", st1 === "0" && st2 === "3", { at635: st1, at735: st2, want: ["0", "3"] });
      // 区画の実寸（描画後の getBoundingClientRect）。区画の IoU 比較は行わない
      await post(`${B}/api/standby`, { reset: true, offset: 5 }); await page.waitForTimeout(1600);
      summary.rects = await page.evaluate(() => Object.fromEntries(["sb-top", "sb-mark", "sb-clock", "sb-stage", "sb-sub", "sb-left", "sb-win", "sb-roster", "sb-sponsor", "sb-ticker"].map((id) => {
        const e = document.getElementById(id); if (!e) return [id, null];
        const r = e.getBoundingClientRect(); return [id, [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]];
      })));
      // マッチング中・承認の時計
      lcu.phase = "Matchmaking"; lcu.routes["/lol-matchmaking/v1/search"] = () => ({ searchState: "Searching", timeInQueue: 83, estimatedQueueTime: 126, queueId: 420 });
      await post(`${B}/api/standby`, { reset: true, offset: 10 });
      const tS = await waitFor(async () => /1:2\d/.test((await pageState(page)).clock ?? ""), 6000);
      const sS = await pageState(page);
      ck("clock-searching", tS != null && sS.scene === "waiting", { scene: sS.scene, clock: sS.clock });
      await page.screenshot({ path: join(shotsDir, `shot_clock_searching.png`) });
      lcu.phase = "ReadyCheck"; lcu.routes["/lol-matchmaking/v1/search"] = () => ({ searchState: "Found", timeInQueue: 131, estimatedQueueTime: 126, queueId: 420, readyCheck: { state: "InProgress", playerResponse: "None", timer: 8 } });
      const tF = await waitFor(async () => /マッチが\s*見つかりました/.test((await pageState(page)).clock ?? ""), 6000);
      const sF = await pageState(page);
      ck("clock-found", tF != null && sF.scene === "waiting", { scene: sF.scene, clock: sF.clock });
      await page.screenshot({ path: join(shotsDir, `shot_clock_found.png`) });
      lcu.phase = "Lobby"; delete lcu.routes["/lol-matchmaking/v1/search"];
      ck("shots", true, `${starts.length + 2} 枚 → ${shotsDir}`);
    }

    if (MODES.includes("perf")) {
      // 撮影なしで描画の間隔だけを測る（record は毎秒 1080p を撮るので、撮影そのものが描画を止める）。枠の層と全面の層を半分ずつ
      part = "perf";
      const res: any[] = [];
      const hide = argv("hide"); // 切り分け用: 指定したセレクターを隠して測る
      for (const off of [0, 596]) {
        await post(`${B}/api/standby`, { reset: true, offset: off });
        await page.reload(); await page.waitForTimeout(1500);
        if (hide) await page.addStyleTag({ content: `${hide} { display: none !important; }` });
        await rafStart(page);
        await page.waitForTimeout(45_000);
        res.push({ off, ...(await rafRead(page)) });
      }
      summary.perf = { gpu: GPU, hide: hide ?? null, res };
      ck("raf-60-no-capture", res.every((r) => r.p50 != null && r.p50 < 18 && r.over25ms / Math.max(1, r.frames) < 0.01), res);
      part = "full";
    }

    if (MODES.includes("record")) {
      part = "record";
      await post(`${B}/api/standby`, { reset: true, offset: REC_FROM });
      await page.reload(); await page.waitForTimeout(800);
      await post(`${B}/api/standby`, { reset: true, offset: REC_FROM });
      await rafStart(page);
      const rows: any[] = [];
      const t0 = Date.now();
      for (let i = 0; i < REC_SEC; i++) {
        const due = t0 + i * 1000;
        while (Date.now() < due) await sleep(5);
        const st = await pageState(page);
        const sv = await get(`${B}/api/standby`);
        rows.push({ i, t: sv.t, ...st, view: { layer: sv.view?.layer, card: sv.view?.card?.kind, full: sv.view?.full?.kind, fills: sv.view?.card?.fills ?? sv.view?.full?.fills ?? null } });
        await page.screenshot({ path: join(shotsDir, `rec_${String(i).padStart(4, "0")}.jpg`), type: "jpeg", quality: 70 });
      }
      const raf = await rafRead(page);
      summary.record = { sec: REC_SEC, from: REC_FROM, raf };
      writeFileSync(join(out, "record.json"), JSON.stringify(rows), "utf8");
      const bad = rows.filter((r) => r.bad.length);
      ck("no-empty-text", bad.length === 0, bad.length ? bad.slice(0, 5).map((r) => `${r.i}s ${r.bad.join("|")}`) : `${REC_SEC} 秒の間「–」・null だけの表示なし`);
      ck("shown-all", rows.every((r) => r.shown && r.scene === "waiting"), `待機画面が出ていた秒 ${rows.filter((r) => r.shown).length}/${rows.length}`);
      ck("raf-60", raf.p50 != null && raf.p50 < 18 && raf.over25ms / Math.max(1, raf.frames) < 0.01, raf);
    }
    await page.close();
  }

  // ------------------------------------------------ empty（新しいアカウント）
  if (MODES.includes("empty")) {
    part = "empty";
    const lcu = new FakeLcu(join(tmp, "lcu-empty"), openssl); const lock = await lcu.listen(); fakes.push(lcu);
    lcu.phase = "Lobby"; emptyData(lcu);
    const PORT = 47862, B = `http://127.0.0.1:${PORT}`;
    const SPEED = 12;
    procs.push(startServer("empty", PORT, { LOLB_LCU_LOCKFILE: lock, LOLB_CAST_ROUTE: "test", LOLB_STANDBY_CLIP: "", LOLB_STANDBY_SPEED: String(SPEED), LOLB_OBS_WS_CONFIG: join(tmp, "no-obs.json") }));
    if (!(await waitUp(B))) { ck("server-up", false, "番組サーバーが起動しない"); code = 2; throw new Error("server"); }
    await post(`${B}/api/fixture`, { paused: true, t: 0 });
    if (!(await holdWaiting(B))) { ck("hold-waiting", false, "待機に留まらない"); code = 2; throw new Error("waiting"); }
    await waitFor(async () => (await get(`${B}/api/standby`)).data.connected === true, 15_000);
    const page = await newPage();
    await page.goto(`${B}/overlay`); await page.waitForTimeout(1000);
    await post(`${B}/api/standby`, { reset: true, offset: 0 });
    const seen = new Map<string, number>();
    const bad: string[] = [];
    const until = Date.now() + Math.ceil((1179 * 2) / SPEED) * 1000;
    let shots = 0, samples = 0, shownN = 0;
    while (Date.now() < until) {
      const st = await pageState(page);
      samples++; if (st.scene === "waiting" && st.shown) shownN++;
      const key = `${st.layer}:${st.card ?? ""}:${st.seq ?? ""}`;
      if (st.bad.length) bad.push(`${key} ${st.bad.join("|")}`);
      if (!seen.has(key)) { seen.set(key, Date.now()); if (shots < 40) { await page.screenshot({ path: join(shotsDir, `empty_${String(shots++).padStart(2, "0")}_${key.replace(/[:]/g, "_")}.png`) }); } }
      await sleep(250);
    }
    const sv = await get(`${B}/api/standby`);
    const hist = sv.history as any[];
    ck("empty-shown", samples > 0 && shownN === samples && hist.length > 0, `待機画面が出ていた ${shownN}/${samples} 回・回しの記録 ${hist.length} 区間`);
    ck("empty-variety", seen.size >= 8, `出た画面の種類 ${seen.size}（埋め草でも中身が替わり続ける）`);
    ck("no-empty-text", bad.length === 0, bad.length ? bad.slice(0, 6) : `2 周（早送り ${SPEED} 倍）で「–」・null だけの表示なし。出た区間の種類 ${seen.size}`);
    const dataKinds = hist.filter((h) => ["highlight", "recap", "today", "rank", "mastery", "schedule", "standings", "hype"].includes(h.kind));
    ck("no-data-kinds", dataKinds.length === 0, dataKinds.length ? dataKinds.slice(0, 5) : "データの要る区間（ハイライト・戦績・ランク等）は1つも出さず、埋め草に替えた");
    const per = (await get(`${B}/api/standby`)).period;
    ck("period-kept", per === 1179, `周期 ${per} 秒（データが無くても縮めない）`);
    summary.empty = { kinds: [...seen.keys()], history: hist.slice(0, 30) };
    await page.close();
  }

  // ------------------------------------------------ flow（段階の通し）
  if (MODES.includes("flow")) {
    part = "flow";
    const lcu = new FakeLcu(join(tmp, "lcu-flow"), openssl); const lock = await lcu.listen(); fakes.push(lcu);
    lcu.phase = "Lobby"; fullData(lcu);
    const obs = new FakeObs({ profile: LOL, collection: LOL }); await obs.listen(); fakes.push({ close: async () => (obs as any).close?.() });
    const cfg = join(tmp, "obs-flow.json"); obs.writeConfig(cfg);
    const PORT = 47863, B = `http://127.0.0.1:${PORT}`;
    procs.push(startServer("flow", PORT, { LOLB_LCU_LOCKFILE: lock, LOLB_OBS_WS_CONFIG: cfg, LOLB_AUTOPILOT: "1", LOLB_AUTOPILOT_FIXTURE: "1", LOLB_AUTOPILOT_POLL_MS: "500", LOLB_CAST: "1", LOLB_CAST_ROUTE: "test", LOLB_TTS: "windows",
      LOLB_AUTOPILOT_STATE: join(tmp, "ap-flow.json"), LOLB_RESULT_DELAY_SEC: "3", LOLB_RESULT_HOLD_SEC: "3", LOLB_STATS_SEC: "4", LOLB_DESK_SEC: "4" }, ["--fx-mode=pov"]));
    if (!(await waitUp(B))) { ck("server-up", false, "番組サーバーが起動しない"); code = 2; throw new Error("server"); }
    await post(`${B}/api/fixture`, { paused: true, t: 0 });
    if (!(await holdWaiting(B))) { ck("hold-waiting", false, "待機に留まらない"); code = 2; throw new Error("waiting"); }
    const page = await newPage();
    await page.goto(`${B}/overlay`); await page.waitForTimeout(1500);
    const tl: { t: number; what: string }[] = [];
    const T0 = Date.now(); const mark = (w: string) => { tl.push({ t: Math.round((Date.now() - T0) / 100) / 10, what: w }); };
    // Lobby: 時計は現在時刻（偽のカウントダウンなし）
    const s0 = await pageState(page);
    ck("lobby-standby", s0.scene === "waiting" && s0.shown, { scene: s0.scene, clock: s0.clock });
    mark(`Lobby: ${s0.clock?.replace(/\s+/g, " ")}`);
    // Matchmaking
    let tiq = 40;
    lcu.routes["/lol-matchmaking/v1/search"] = () => ({ searchState: lcu.phase === "Matchmaking" ? "Searching" : "Found", timeInQueue: tiq++, estimatedQueueTime: 95, queueId: 420, readyCheck: lcu.phase === "ReadyCheck" ? { state: "InProgress", playerResponse: "None", timer: 9 } : { state: "Invalid" } });
    lcu.phase = "Matchmaking";
    const tMm = await waitFor(async () => /目安|0:4\d|0:5\d/.test((await pageState(page)).clock ?? ""), 8000);
    const s1 = await pageState(page); mark(`Matchmaking: ${s1.clock?.replace(/\s+/g, " ")}`);
    ck("matchmaking-clock", tMm != null, s1.clock);
    await page.screenshot({ path: join(shotsDir, "flow_1_matchmaking.png") });
    lcu.phase = "ReadyCheck";
    const tRc = await waitFor(async () => /マッチが\s*見つかりました/.test((await pageState(page)).clock ?? ""), 8000);
    mark("ReadyCheck: マッチが見つかりました");
    ck("readycheck-found", tRc != null, (await pageState(page)).clock);
    await page.screenshot({ path: join(shotsDir, "flow_2_readycheck.png") });
    const sQueue = await get(`${B}/api/standby`);
    ck("bgm-on-before-pick", sQueue.bgm?.on === true && sQueue.pickPhase === false, { bgmOn: sQueue.bgm?.on, pickPhase: sQueue.pickPhase });
    // 本番と同じく、ピック中は試合のデータが来ない（live の取り込み。InProgress で模擬試合へ切り替える）
    await post(`${B}/api/source`, { source: "live" });
    // ChampSelect → ピック画面（OBS の Program を LoL ピックへ）
    lcu.phase = "ChampSelect"; lcu.session = champSelectSession({ bans: [[0, 103], [5, 266]], picks: [[0, 1]] });
    const tDraft = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL ピック") > 0, 10_000);
    mark("ChampSelect: OBS → LoL ピック");
    ck("champselect-draft", tDraft != null, `OBS の Program → LoL ピック（${tDraft ? ((tDraft - T0) / 1000).toFixed(1) + " 秒" : "来ない"}）`);
    // ピック中は待機の BGM・実況を止める（bgm.on は「声の経路が安全」かつ「ピック中でない」）
    const sPick = await get(`${B}/api/standby`);
    ck("pick-silences-standby", sPick.scene === "waiting" && sPick.pickPhase === true && sPick.bgm != null && sPick.bgm.on !== true, { pickPhase: sPick.pickPhase, bgmOn: sPick.bgm?.on, scene: sPick.scene });
    // ドッジ（ChampSelect → Lobby）: Program をピックの前のシーンへ戻し、待機で覆う。もう一度 ChampSelect でピックへ
    const nBack0 = obs.count("SetCurrentProgramScene", (d) => d.sceneName !== "LoL ピック");
    lcu.phase = "Lobby"; lcu.session = null as any;
    const tBack = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName !== "LoL ピック") > nBack0, 10_000);
    const backTo = (obs as any).log?.filter?.((l: any) => l.req === "SetCurrentProgramScene").slice(-1)[0]?.data?.sceneName ?? null;
    const sDodge = await get(`${B}/api/standby`);
    mark(`ドッジ: OBS → ${backTo}`);
    const tBgmBack = await waitFor(async () => (await get(`${B}/api/standby`)).bgm?.on === true, 5000);
    ck("dodge-returns", tBack != null && sDodge.scene === "waiting" && tBgmBack != null, { backTo, scene: sDodge.scene, bgmBackOn: tBgmBack != null });
    const nDraft0 = obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL ピック");
    lcu.phase = "ChampSelect"; lcu.session = champSelectSession({ bans: [[0, 103], [5, 266]], picks: [[0, 1]] });
    const tDraft2 = await waitFor(() => obs.count("SetCurrentProgramScene", (d) => d.sceneName === "LoL ピック") > nDraft0, 10_000);
    ck("champselect-draft-again", tDraft2 != null, tDraft2 ? "ドッジの後のピックでも LoL ピックへ" : "来ない");
    // InProgress → 生（ここまでの退出の準備の件数を控える。1試合目の後は、これより増えたものを見る）
    const nLeaveG1 = (await get(`${B}/api/autopilot`)).actions.filter((a: any) => a.step === "leave-prepared").length;
    lcu.phase = "GameStart"; await sleep(1200); lcu.phase = "InProgress";
    await post(`${B}/api/source`, { source: "fixture", mode: "pov", start: FX_END - 16, speed: 1, layout: "pov" });
    const tLive = await waitFor(async () => ["live", "fight", "objective"].includes((await get(`${B}/api/status`)).scene?.name), 10_000);
    mark(`InProgress: 番組 ${(await get(`${B}/api/status`)).scene?.name}`);
    ck("inprogress-live", tLive != null, (await get(`${B}/api/status`)).scene?.name);
    // EndOfGame → 勝敗 → 戦績 → 実況席 → 待機
    const seenScenes: string[] = [];
    const tEnd = Date.now() + 70_000;
    let eogSet = false;
    while (Date.now() < tEnd) {
      const s = (await get(`${B}/api/status`)).scene?.name;
      if (s && seenScenes[seenScenes.length - 1] !== s) { seenScenes.push(s); mark(`番組 ${s}`); if (["stats", "desk"].includes(s)) await page.screenshot({ path: join(shotsDir, `flow_3_${s}.png`) }); }
      if (!eogSet && (s === "ending" || s === "result")) { lcu.phase = "EndOfGame"; lcu.eog = { teams: [{ teamId: 100, isWinningTeam: true }, { teamId: 200, isWinningTeam: false }] }; eogSet = true; mark("LCU EndOfGame"); }
      if (s === "waiting" && seenScenes.includes("desk")) break;
      await sleep(150);
    }
    const order = ["result", "stats", "desk", "waiting"];
    let at = -1, ok = true; for (const o of order) { const i = seenScenes.findIndex((x, k) => k > at && x === o); if (i < 0) { ok = false; break; } at = i; }
    ck("post-game-order", ok, seenScenes.join(" → "));
    // 試合後の場面（戦績・実況席）が終わってから、autopilot が退出の準備（Program を覆ったまま試合のシーンを外す）をする
    await waitFor(async () => (await get(`${B}/api/autopilot`)).actions.filter((a: any) => a.step === "leave-prepared").length > nLeaveG1, 15_000);
    const ap = await get(`${B}/api/autopilot`);
    const leaves1 = ap.actions.filter((a: any) => a.step === "leave-prepared");
    const leave = leaves1.length > nLeaveG1 ? leaves1[leaves1.length - 1] : null;
    ck("covered", !!leave?.ok, leave?.detail ?? "leave-prepared が無い");
    await page.waitForTimeout(1500);
    const s9 = await pageState(page);
    ck("standby-again", s9.scene === "waiting" && s9.shown, s9);
    await page.screenshot({ path: join(shotsDir, "flow_4_waiting.png") });
    // 2試合目: 戦績の最中に「もう一度プレイ」でマッチングへ → 実況席を飛ばして待機（マッチングの時計）へ。戦績のまま張り付かない
    const nLeave0 = (await get(`${B}/api/autopilot`)).actions.filter((a: any) => a.step === "leave-prepared").length;
    lcu.phase = "ChampSelect"; lcu.session = champSelectSession({ bans: [[0, 103]], picks: [[0, 1]] }); await sleep(2500);
    lcu.phase = "GameStart"; await sleep(1200); lcu.phase = "InProgress"; lcu.eog = null as any;
    await post(`${B}/api/source`, { source: "fixture", mode: "pov", start: FX_END - 16, speed: 1, layout: "pov" });
    let eog2 = false;
    const tStats2 = await waitFor(async () => {
      const s = (await get(`${B}/api/status`)).scene?.name;
      if (!eog2 && (s === "ending" || s === "result")) { lcu.phase = "EndOfGame"; lcu.eog = { teams: [{ teamId: 100, isWinningTeam: false }, { teamId: 200, isWinningTeam: true }] }; eog2 = true; }
      return s === "stats";
    }, 70_000);
    lcu.phase = "Matchmaking";
    const tQ2 = await waitFor(async () => (await get(`${B}/api/status`)).scene?.name === "waiting", 8000);
    // 待機で覆ったのを確かめてから退出の準備を記録する（1試合目と同じく 15 秒まで待つ）
    await waitFor(async () => (await get(`${B}/api/autopilot`)).actions.filter((a: any) => a.step === "leave-prepared").length > nLeave0, 15_000);
    const ap2 = await get(`${B}/api/autopilot`);
    const nLeave1 = ap2.actions.filter((a: any) => a.step === "leave-prepared").length;
    const pg2 = ap2.actions.filter((a: any) => a.step === "post-game").slice(-1)[0]?.detail ?? null;
    await page.waitForTimeout(1500);
    const s10 = await pageState(page);
    mark(`2試合目: 戦績中にマッチング → ${s10.scene}（${(s10.clock ?? "").replace(/\s+/g, " ")}）`);
    ck("requeue-during-stats", tStats2 != null && tQ2 != null && nLeave1 > nLeave0 && /マッチング/.test(s10.clock ?? ""), { stats: tStats2 != null, waiting: tQ2 != null, leaves: [nLeave0, nLeave1], postGame: pg2, clock: s10.clock });
    lcu.phase = "Lobby";
    summary.flow = { timeline: tl, scenes: seenScenes, autopilot: ap.actions.map((a: any) => `${a.step}:${a.ok ? "ok" : "ng"}`) };
    await page.close();
  }
  // ------------------------------------------------ obs（持ち運び版の OBS で、本物の描画・音・落ちたフレーム）
  if (MODES.includes("obs")) {
    part = "obs";
    const exe = join(ROOT, "cache", "obs-portable", "bin", "64bit", "obs64.exe");
    if (!existsSync(exe)) { ck("portable", false, "cache/obs-portable に OBS が無い（測れない）"); code = 2; throw new Error("portable"); }
    // 初回の自動構成ウィザードを出さない（持ち運び版の設定フォルダーだけ。本人の %APPDATA%\obs-studio には触らない）
    const pcfg = join(ROOT, "cache", "obs-portable", "config", "obs-studio");
    if (!existsSync(join(pcfg, "user.ini"))) writeFileSync(join(pcfg, "user.ini"), "[General]\r\nFirstRun=false\r\n[BasicWindow]\r\nSysTrayMinimizeToTray=true\r\n", "utf8");
    const lcu = new FakeLcu(join(tmp, "lcu-obs"), openssl); const lock = await lcu.listen(); fakes.push(lcu);
    lcu.phase = "Lobby"; fullData(lcu);
    const clip = argv("clip") ?? join(ROOT, "evidence", "obs-rec", "Replay_2026-11-20_17-40-32.mkv");
    const PORT = 47864, B = `http://127.0.0.1:${PORT}`;
    const env = { LOLB_LCU_LOCKFILE: lock, LOLB_STANDBY_CLIP: existsSync(clip) ? clip : "", LOLB_OBS_WS_CONFIG: join(tmp, "no-obs.json") };
    // A: 声の経路が分からない（番組サーバーは OBS へつながっていない）→ castroute は unknown → BGM は鳴らない
    let srv = startServer("obs-unsafe", PORT, env); procs.push(srv);
    if (!(await waitUp(B))) { ck("server-up", false, "番組サーバーが起動しない"); code = 2; throw new Error("server"); }
    await post(`${B}/api/fixture`, { paused: true, t: 0 });
    if (!(await holdWaiting(B))) { ck("hold-waiting", false, "待機に留まらない"); code = 2; throw new Error("waiting"); }
    const op = spawn(exe, ["--portable", "--multi", "--minimize-to-tray", "--disable-updater", "--disable-shutdown-check", "--profile", "StandbyTest", "--collection", "StandbyTest"], { cwd: dirname(exe), stdio: "ignore", windowsHide: true });
    const opPid = op.pid!;
    const obs = new OBSWebSocket();
    const peak: Record<string, number> = {};
    const meter: Record<string, [number, number][]> = {};
    obs.on("InputVolumeMeters", (d: any) => { const tm = Date.now(); for (const i of d.inputs ?? []) { const m = Math.max(0, ...((i.inputLevelsMul ?? []) as number[][]).map((c) => c[1] ?? 0)); peak[i.inputName] = Math.max(peak[i.inputName] ?? 0, m); (meter[i.inputName] ??= []).push([tm, m]); if (meter[i.inputName].length > 400) meter[i.inputName].shift(); } });
    const tConn = await waitFor(async () => { try { await obs.connect("ws://127.0.0.1:4466", undefined, { eventSubscriptions: EventSubscription.All | EventSubscription.InputVolumeMeters }); return true; } catch { return false; } }, 60_000, 1000);
    if (tConn == null) { ck("portable-connect", false, "持ち運び版の OBS（ws 4466）へつながらない"); spawn("taskkill", ["/PID", String(opPid), "/F"], { stdio: "ignore", windowsHide: true }); code = 2; throw new Error("obs"); }
    try {
      const ver = await obs.call("GetVersion");
      ck("portable-connect", true, { obs: ver.obsVersion, ws: ver.obsWebSocketVersion, pid: opPid });
      await obs.call("SetVideoSettings", { fpsNumerator: 60, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 });
      const SC = "STANDBY_TEST";
      const scenes = ((await obs.call("GetSceneList")).scenes as any[]).map((x) => x.sceneName);
      if (!scenes.includes(SC)) await obs.call("CreateScene", { sceneName: SC });
      const inputs = ((await obs.call("GetInputList")).inputs as any[]).map((i) => i.inputName);
      const hud = { url: `${B}/overlay`, width: 1920, height: 1080, fps_custom: true, fps: 60, reroute_audio: true, shutdown: false, restart_when_active: false };
      const bgm = { url: `${B}/overlay/standby-bgm.html`, width: 400, height: 300, fps_custom: true, fps: 30, reroute_audio: true, shutdown: false, restart_when_active: false };
      for (const [name, st] of [["HUD", hud], ["BGM", bgm]] as const) {
        if (!inputs.includes(name)) await obs.call("CreateInput", { sceneName: SC, inputName: name, inputKind: "browser_source", inputSettings: st as any });
        else await obs.call("SetInputSettings", { inputName: name, inputSettings: st as any, overlay: true });
        // 検証の音は本人の耳へ出さない（持ち運び版のモニター先は既定の機器なので、モニターは切る）。本番の BGM は CASTER と同じ（obs:add-bgm）
        await obs.call("SetInputAudioMonitorType", { inputName: name, monitorType: "OBS_MONITORING_TYPE_NONE" });
      }
      const items = (await obs.call("GetSceneItemList", { sceneName: SC })).sceneItems as any[];
      const hudItem = items.find((i) => i.sourceName === "HUD");
      await obs.call("SetSceneItemTransform", { sceneName: SC, sceneItemId: hudItem.sceneItemId, sceneItemTransform: { positionX: 0, positionY: 0, scaleX: 1, scaleY: 1 } as any });
      const bgmItem = items.find((i) => i.sourceName === "BGM");
      await obs.call("SetSceneItemTransform", { sceneName: SC, sceneItemId: bgmItem.sceneItemId, sceneItemTransform: { positionX: 1920, positionY: 1080 } as any }); // 画面の外（音だけ）
      await obs.call("SetCurrentProgramScene", { sceneName: SC });
      await sleep(12_000);
      // A の判定: 待機は出ているが BGM は鳴らない
      const sA = await get(`${B}/api/standby`);
      ck("bgm-gated-when-route-unknown", sA.bgm?.on === false && (peak["BGM"] ?? 0) < 0.003, { route: "unknown", bgmOn: sA.bgm?.on, peak: Math.round((peak["BGM"] ?? 0) * 1000) / 1000 });
      // B: 声の経路が安全（検証用の test）→ BGM が実際に鳴る・下帯に曲名
      srv.kill(); await sleep(1500);
      srv = startServer("obs-safe", PORT, { ...env, LOLB_CAST_ROUTE: "test" }); procs.push(srv);
      if (!(await waitUp(B))) { ck("server-up-b", false, "番組サーバーが起動しない"); code = 2; throw new Error("server"); }
      await post(`${B}/api/fixture`, { paused: true, t: 0 });
      if (!(await holdWaiting(B))) { ck("hold-waiting-b", false, "待機に留まらない"); code = 2; throw new Error("waiting"); }
      for (const n of ["HUD", "BGM"]) await obs.call("PressInputPropertiesButton", { inputName: n, propertyName: "refreshnocache" });
      peak["BGM"] = 0;
      const tNow = await waitFor(async () => (await get(`${B}/api/standby`)).bgm?.now != null && (peak["BGM"] ?? 0) > 0.01, 60_000, 1000);
      const sB = await get(`${B}/api/standby`);
      ck("bgm-plays-in-obs", tNow != null, { bgmOn: sB.bgm?.on, now: sB.bgm?.now, peak: Math.round((peak["BGM"] ?? 0) * 1000) / 1000 });
      const mon = (await obs.call("GetInputAudioMonitorType", { inputName: "BGM" })).monitorType;
      ck("bgm-not-on-monitor", mon === "OBS_MONITORING_TYPE_NONE", mon);
      // 止める指示（待機を出る＝bgm.on が false）で、フェードせずその場で無音になる（声の経路が危なくなったときと同じ止め方）
      {
        await waitFor(async () => { const m = meter["BGM"] ?? []; return m.length > 5 && m.slice(-5).every((x) => x[1] > 0.005); }, 20_000, 200);
        const t0 = Date.now();
        await post(`${B}/api/op`, { cmd: "live" });
        await sleep(3000);
        const after = (meter["BGM"] ?? []).filter((x) => x[0] >= t0);
        const firstSilent = after.findIndex((x, i) => after.slice(i).every((y) => y[1] < 0.003));
        const ms = firstSilent >= 0 ? after[firstSilent][0] - t0 : null;
        ck("bgm-stops-immediately", ms != null && ms <= 600, { msToSilence: ms, samples: after.length, limitMs: 600, before: "フェード 1.5 秒" });
        if (!(await holdWaiting(B))) { ck("hold-waiting-b2", false, "待機に留まらない"); code = 2; throw new Error("waiting"); }
      }
      // Program の画像（区間ごと）と覆いの目印
      const progShots: any[] = [];
      for (const off of [5, 150, 250, 300, 640, 800, 930]) {
        await post(`${B}/api/standby`, { reset: true, offset: off }); await sleep(2500);
        const r = await obs.call("GetSourceScreenshot", { sourceName: SC, imageFormat: "png", imageWidth: 1920, imageHeight: 1080 });
        const buf = Buffer.from(String(r.imageData).split(",")[1], "base64");
        writeFileSync(join(shotsDir, `obs_program_${String(off).padStart(4, "0")}.png`), buf);
        const png = PNG.sync.read(buf);
        const cm = readCoverMark({ width: png.width, height: png.height, data: png.data });
        progShots.push({ off, mark: cm.mark });
      }
      ck("program-cover-mark", progShots.every((x) => x.mark), progShots);
      // 描画の遅れ・落ちたフレーム: 30 秒の描画のあと、30 秒の録画（持ち運び版の設定で一時フォルダーへ）
      try {
      await post(`${B}/api/standby`, { reset: true, offset: 0 });
      await sleep(3000); // 区間の頭へ戻した直後の読み込みを除く
      const s0 = await obs.call("GetStats");
      await sleep(30_000);
      const sm = await obs.call("GetStats");
      await obs.call("SetProfileParameter", { parameterCategory: "SimpleOutput", parameterName: "FilePath", parameterValue: tmp });
      await obs.call("StartRecord");
      await sleep(30_000);
      const s1 = await obs.call("GetStats");
      const rec = await obs.call("StopRecord");
      // 待機画面だけの 30 秒（録画なし）と、録画中の 30 秒を分けて数える（録画の始まりは符号化の準備で取りこぼしが出ることがある）
      const dRender = (sm.renderTotalFrames as number) - (s0.renderTotalFrames as number), dSkip = (sm.renderSkippedFrames as number) - (s0.renderSkippedFrames as number);
      const dRenderRec = (s1.renderTotalFrames as number) - (sm.renderTotalFrames as number), dSkipRec = (s1.renderSkippedFrames as number) - (sm.renderSkippedFrames as number);
      const stats = { activeFps: Math.round((s1.activeFps as number) * 10) / 10, avgRenderMs: Math.round((s1.averageFrameRenderTime as number) * 100) / 100, renderFrames: dRender, renderSkipped: dSkip, renderFramesRec: dRenderRec, renderSkippedRec: dSkipRec, otherObsRunning: true,
        outputFrames: s1.outputTotalFrames as number, outputSkipped: s1.outputSkippedFrames as number, cpu: Math.round(s1.cpuUsage as number), recording: (rec as any).outputPath ?? null };
      summary.obs = { stats, progShots, peak };
      ck("obs-1080p60", stats.activeFps >= 59 && dSkip / Math.max(1, dRender) < 0.005, stats);
      ck("obs-render-lag", stats.avgRenderMs < 8, `平均の描画 ${stats.avgRenderMs} ms（60fps の 1 フレームは 16.7 ms）`);
      ck("obs-output-dropped", stats.outputFrames > 0 && stats.outputSkipped / stats.outputFrames < 0.005, `録画 30 秒: 出力 ${stats.outputFrames} フレーム中 落ち ${stats.outputSkipped}`);
      } catch (e: any) { ck("obs-stats", false, `測定の途中で失敗: ${e?.code ?? ""} ${String(e?.message ?? e).slice(0, 200)}`); try { await obs.call("StopRecord"); } catch {} }
    } finally {
      try { await obs.disconnect(); } catch {}
      // 自分で立てた持ち運び版の OBS だけを閉じる（本人の OBS の pid には触れない）
      spawn("taskkill", ["/PID", String(opPid)], { stdio: "ignore", windowsHide: true });
      const gone = await waitFor(() => { try { process.kill(opPid, 0); return false; } catch { return true; } }, 20_000, 500);
      if (gone == null) spawn("taskkill", ["/PID", String(opPid), "/F"], { stdio: "ignore", windowsHide: true });
      ck("portable-closed", true, gone != null ? "閉じた" : "強制終了");
    }
  }
} catch (e: any) {
  if (code === 0) { code = 2; console.log(String(e?.stack ?? e).slice(0, 400)); }
} finally {
  await browser.close();
  for (const p of procs) p.kill();
  for (const f of fakes) await f.close().catch(() => {});
}
if (code === 0 && checks.some((c) => !c.ok)) code = 1;
summary.checks = checks;
summary.notCounted = "Chromium の requestAnimationFrame の間隔は OBS の出力の落ちたフレームではない。偽の LCU・偽の OBS での通しは、実クライアント・実 OBS での動作の証拠ではない。";
writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 1), "utf8");
console.log(`\n${checks.filter((c) => c.ok).length}/${checks.length} 合格 → ${join(out, "summary.json")}`);
process.exit(code);
