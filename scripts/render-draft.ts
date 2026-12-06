// ドラフト画面を台本どおりに進め、8場面を 1920x1080 の PNG に描画して検査する（模擬データ。実ゲームの合格には数えない）。
// 使い方: npm run render:draft   （使い捨てのサーバーを空きポートに立てる。常駐しない）
// 出力: evidence/runs/draft-<YYYYMMDD_HHMMSS>/renders/*.png と run.json。終了値 0=合格 1=不一致
import http from "node:http";
import { chromium, type Page } from "playwright";
import { mkdirSync, existsSync, statSync, createReadStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, normalize, extname } from "node:path";
import { PNG } from "pngjs";
import { readFileSync } from "node:fs";
import { ROOT } from "../src/server/paths.js";
import { ddragonFile, loadDDragon } from "../src/server/ddragon.js";
import { DraftController } from "../src/server/draft.js";
import { handleDraft, disposeDraft } from "../src/server/draft-http.js";
import { DRAFT_SCRIPT, DRAFT_START, NEGATIVES } from "../src/server/draft-fixture.js";
import { writeRun, type Check } from "./runlog.js";

const pad = (n: number) => String(n).padStart(2, "0");
const d = new Date();
const runId = `draft-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const outDir = join(ROOT, "evidence", "runs", runId);
const rendersDir = join(outDir, "renders");
mkdirSync(rendersDir, { recursive: true });

// ---- 使い捨てサーバー（draft-http と、/overlay・/ddragon・/ddragon-loading を配る静的ハンドラーだけ） ----
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".ttf": "font/ttf", ".json": "application/json" };
function serveFile(res: http.ServerResponse, p: string) {
  let ok = false; try { ok = statSync(p).isFile(); } catch { /* なし */ }
  if (!ok) { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": MIME[extname(p)] ?? "application/octet-stream", "cache-control": "no-cache" });
  createReadStream(p).on("error", () => res.destroy()).pipe(res);
}
const ctrl = new DraftController(loadDDragon());
const loadingFetched: string[] = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1"); const p = url.pathname;
  try {
    if (await handleDraft(req, res, url, ctrl)) return;
    if (p.startsWith("/overlay/")) {
      const safe = normalize(p).replace(/^([/\\])+/, "");
      if (safe.includes("..")) { res.writeHead(400).end(); return; }
      return serveFile(res, join(ROOT, safe));
    }
    if (p.startsWith("/ddragon/")) {
      const [, , ver, sub, file] = p.split("/");
      const f = ddragonFile(ver, sub, decodeURIComponent(file ?? ""));
      if (!f) { res.writeHead(404).end(); return; }
      return serveFile(res, f);
    }
    if (p.startsWith("/ddragon-loading/")) {
      // main.ts と同じ: 無ければ公式 CDN から取って cache/ddragon/loading に置く
      const file = decodeURIComponent(p.split("/")[2] ?? "").replace(/[^\w.]/g, "");
      const dir = join(ROOT, "cache", "ddragon", "loading"); const dest = join(dir, file);
      if (!existsSync(dest)) {
        const r = await fetch(`https://ddragon.leagueoflegends.com/cdn/img/champion/loading/${file}`);
        if (!r.ok) { res.writeHead(404).end(); return; }
        await mkdir(dir, { recursive: true }); await writeFile(dest, Buffer.from(await r.arrayBuffer())); loadingFetched.push(file);
      }
      return serveFile(res, dest);
    }
    res.writeHead(404).end();
  } catch (e) { res.writeHead(500).end(); console.error("[render-draft server]", String((e as any)?.message ?? e)); }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${(server.address() as any).port}`;

async function post(body: any, headers: Record<string, string> = {}) {
  const r = await fetch(BASE + "/api/draft", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => null)) as any };
}

const checks: Check[] = [];
const add = (id: string, pass: boolean, detail: any) => { checks.push({ id, status: pass ? "pass" : "fail", detail }); console.log(pass ? "ok  " : "FAIL", id, pass ? "" : JSON.stringify(detail).slice(0, 300)); };

// ---- ブラウザー側の読み取り（文字列で渡す。tsx が関数に __name を差し込むため） ----
const READ_FRAME = `(() => {
  const st = document.getElementById("stage");
  const vis = (sel) => { const e = document.querySelector(sel); if (!e) return ""; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).display !== "none" ? e.innerText.replace(/\\s+/g, " ").trim() : ""; };
  const over = []; const clipped = [];
  for (const e of st.querySelectorAll("*")) {
    const cs = getComputedStyle(e); if (cs.display === "none" || cs.visibility === "hidden") continue;
    if (e.closest("#bg")) continue;
    const r = e.getBoundingClientRect(); if (r.width === 0 && r.height === 0) continue;
    if (r.left < -1 || r.top < -1 || r.right > 1921 || r.bottom > 1081) over.push((e.className || e.tagName) + ":" + [r.left, r.top, r.right, r.bottom].map(Math.round).join(","));
    if (/(^| )(pname|bn|tt|pstat|phase|tn|cl1|cl2)( |$)/.test(String(e.className)) && e.textContent) {
      const rg = document.createRange(); rg.selectNodeContents(e); const tr = rg.getBoundingClientRect();
      const vert = cs.writingMode.indexOf(\"vertical\") === 0 || cs.writingMode.indexOf(\"sideways\") === 0;
      if (vert ? (tr.height > r.height + 1) : (tr.width > r.width + 1 || tr.bottom > r.bottom + 8 || tr.right > r.right + 1)) clipped.push(String(e.className) + ":" + e.textContent);
    }
  }
  const grid = []; for (const side of ["blue", "red"]) { const box = document.getElementById("picks-" + side).getBoundingClientRect(); [...document.querySelectorAll("#picks-" + side + " .pick")].forEach((c, i) => { const b = c.getBoundingClientRect(); grid.push({ side, i, dx: Math.round(b.left - box.left - i * 160), dy: Math.round(b.top - box.top), w: Math.round(b.width) }); }); }
  const imgs = [...st.querySelectorAll("img[src]")].map((i) => ({ src: i.getAttribute("src"), loaded: i.complete && i.naturalWidth > 0, fallback: i.dataset.fallback || "" }));
  const timerEl = document.getElementById("timer");
  const all = st.innerText;
  const chars = [...new Set([...all].filter((c) => c.codePointAt(0) > 0x2fff))];
  return {
    phase: st.dataset.phase, rev: +st.dataset.rev, gen: +st.dataset.gen,
    turn: vis("#turn"), headline: vis("#head .phase"), chip: vis("#center .phasechip"), counters: vis("#center .pips"), remain: vis("#center .remain"),
    timerVisible: timerEl.classList.contains("on") && getComputedStyle(timerEl).display !== "none", timerText: vis("#timer"),
    timerPatternInText: /\\d+\\s*秒|\\b\\d{1,2}:\\d{2}\\b/.test(all),
    over, clipped, grid, imgs, fonts: { loadedFaces: [...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/"/g, "") + " " + f.weight), jp: document.fonts.check('16px "Yu Gothic UI"') },
    anims: document.getAnimations().length, chars,
  };
})()`;
const IMAGES_READY = `[...document.querySelectorAll("#stage img[src]")].every((i) => i.complete && (i.naturalWidth > 0 || i.dataset.fallback === "x"))`;
const TOFU = (chars: string[]) => `(() => {
  const cv = document.createElement("canvas"); cv.width = 48; cv.height = 48; const g = cv.getContext("2d");
  const font = '32px "Yu Gothic UI", "Meiryo", "BW", sans-serif';
  const bits = (c) => { g.clearRect(0, 0, 48, 48); g.font = font; g.fillStyle = "#000"; g.fillText(c, 4, 36); return g.getImageData(0, 0, 48, 48).data.join(","); };
  const ref = bits("\\u{3FFFD}"), blank = bits(" "), a = bits("A");
  const missing = ${JSON.stringify(chars)}.filter((c) => bits(c) === ref);
  return { refDistinct: ref !== a && ref !== blank, missing };
})()`;

const browser = await chromium.launch();
const page: Page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
const pageErrors: string[] = [];
page.on("pageerror", (e) => pageErrors.push(String(e.message).slice(0, 200)));
await page.goto(BASE + "/draft");
await page.waitForFunction(`document.getElementById("stage").dataset.rev !== undefined`);

interface Frame { name: string; file: string; step: string; dom: any; view: any }
const frames: Frame[] = [];
const FRAME_ORDER = ["INTRO", "BAN_1", "PICK_1", "BAN_2", "PICK_2", "SWAP", "FINAL", "LOADING"];

async function waitRev(rev: number, gen: number) {
  await page.waitForFunction(`+document.getElementById("stage").dataset.rev >= ${rev} && +document.getElementById("stage").dataset.gen >= ${gen}`, null, { timeout: 10000 });
}
async function shoot(name: string, step: string, midAnim: boolean) {
  await page.evaluate(`document.fonts.ready.then(() => true)`);
  await page.waitForFunction(IMAGES_READY, null, { timeout: 20000 });
  if (midAnim) { await page.evaluate(`document.getAnimations().forEach((a) => { a.pause(); a.currentTime = 150; })`); }
  else await page.waitForTimeout(600); // ロック・交換の演出（280〜300ms）が終わるのを待つ
  const file = join(rendersDir, `${String(frames.length + 1).padStart(2, "0")}_${name}.png`);
  await page.screenshot({ path: file });
  const dom = await page.evaluate(READ_FRAME) as any;
  if (midAnim) await page.evaluate(`document.getAnimations().forEach((a) => a.play())`); // 止めた演出を最後まで進める（次の場面に途中の位置を持ち越さない）
  const view = (await (await fetch(BASE + "/api/draft")).json()).view;
  frames.push({ name, file, step, dom: { ...dom, midAnimation: midAnim }, view: { phase: view.phase, revision: view.revision, remainingSec: view.remainingSec, turn: view.turn } });
  console.log("frame", name, "phase=" + dom.phase, "turn=" + (dom.turn || dom.headline));
}

// ---- 台本を1手ずつ進める ----
let r = await post(DRAFT_START);
add("start が通る", r.status === 200 && r.json.ok, r.json);
await waitRev(r.json.revision, 1);
await shoot("INTRO", "start 直後", false);
for (const s of DRAFT_SCRIPT) {
  r = await post(s.cmd);
  if (r.status !== 200) { add(`台本: ${s.note}`, false, r.json); continue; }
  await waitRev(r.json.revision, 1);
  if (s.shot) await shoot(s.shot, s.note, s.shotMode === "mid-animation");
}
// 本当の締切が無い手番ではタイマーを出さない。締切を置いた BAN_2 の手番では出る
const finalView = (await (await fetch(BASE + "/api/draft")).json()).view;

// ---- 検査 ----
add("8枚の PNG ができる", frames.length === 8 && FRAME_ORDER.every((n) => frames.some((f) => f.name === n)), frames.map((f) => f.name));
const pngInfo = frames.map((f) => { const p = PNG.sync.read(readFileSync(f.file)); return { name: f.name, w: p.width, h: p.height }; });
add("PNG はすべて 1920x1080", pngInfo.every((p) => p.w === 1920 && p.h === 1080), pngInfo);
add("最後の状態は LOADING", finalView.phase === "LOADING", finalView.phase);
add("1920x1080 からはみ出す物がない（全要素の矩形）", frames.every((f) => f.dom.over.length === 0), frames.map((f) => ({ n: f.name, over: f.dom.over })).filter((x) => x.over.length));
const offGrid = (f: Frame) => f.dom.grid.filter((g: any) => g.dx !== 0 || g.dy !== 0 || g.w !== 160);
console.log("SWAP のずれた枠:", JSON.stringify(offGrid(frames.find((f) => f.name === "SWAP")!)));
add("ピックの10枠が所定の位置にある（演出の途中位置を持ち越していない）。SWAP は動いている最中なので枠がずれて撮れている", frames.filter((f) => f.name !== "SWAP").every((f) => offGrid(f).length === 0) && offGrid(frames.find((f) => f.name === "SWAP")!).length >= 2, frames.map((f) => ({ n: f.name, off: offGrid(f).length })));
add("名前・手番の文字が枠から切れていない", frames.every((f) => f.dom.clipped.length === 0), frames.map((f) => ({ n: f.name, clipped: f.dom.clipped })).filter((x) => x.clipped.length));
const noTimer = frames.filter((f) => f.view.remainingSec == null);
add("締切を設定していないフレームにタイマーが出ない（要素・文字・秒/時刻の書式のどれも）", noTimer.length >= 6 && noTimer.every((f) => !f.dom.timerVisible && f.dom.timerText === "" && !f.dom.timerPatternInText), noTimer.map((f) => ({ n: f.name, v: f.dom.timerVisible, t: f.dom.timerText, p: f.dom.timerPatternInText })));
const withTimer = frames.filter((f) => f.view.remainingSec != null);
add("締切を置いた手番（BAN_2）だけタイマーが出る", withTimer.length === 1 && withTimer[0].name === "BAN_2" && withTimer[0].dom.timerVisible && /^\d+ 秒$/.test(withTimer[0].dom.timerText), withTimer.map((f) => ({ n: f.name, t: f.dom.timerText })));
const turnFrames = frames.filter((f) => f.view.turn);
add("手番の枠は、見えている文字にチーム名と手番の種類が入る", turnFrames.length === 4 && turnFrames.every((f) => f.dom.turn.includes(`${f.view.turn.sideName}の手番`) && f.dom.turn.includes(f.view.turn.kind === "ban" ? "バンを選択中" : "ピックを選択中") && f.dom.turn.includes(f.view.turn.label)), turnFrames.map((f) => f.dom.turn));
// 最終確認の中央は勝敗の枠・サイド・エンブレム・チーム名・パッチだけ。10枠が埋まった FINAL では確定数と残りを出さない（それ以外のフレームは従来どおり）
add("5秒で読める要素: 確定数と残りが（最終確認以外の）毎フレームに出る", frames.filter((f) => f.dom.phase !== "FINAL").every((f) => /\d\/5/.test(f.dom.counters) && /残り|すべて完了/.test(f.dom.remain)), frames.map((f) => ({ n: f.name, c: f.dom.counters, r: f.dom.remain })));
add("SWAP は演出の途中（150ms）で止めて撮った", frames.find((f) => f.name === "SWAP")!.dom.midAnimation === true && frames.find((f) => f.name === "SWAP")!.dom.anims > 0, frames.find((f) => f.name === "SWAP")!.dom.anims);
const allImgs = frames.flatMap((f) => f.dom.imgs);
add("画像: 読めなかったものがない（縦長の絵が無ければ正方形の肖像に落ちる）", allImgs.every((i: any) => i.loaded), { total: allImgs.length, failed: allImgs.filter((i: any) => !i.loaded).length, fallbackToIcon: allImgs.filter((i: any) => i.fallback === "1").length, loadingFetchedFromCdn: loadingFetched });
add("フォント: Barlow / 日本語フォントが使える", frames.every((f) => f.dom.fonts.loadedFaces.some((x: string) => x.startsWith("BC")) && f.dom.fonts.loadedFaces.some((x: string) => x.startsWith("BW")) && f.dom.fonts.jp), frames.at(-1)!.dom.fonts);
const chars = [...new Set(frames.flatMap((f) => f.dom.chars as string[]))];
const tofu = await page.evaluate(TOFU(chars)) as any;
add("日本語の文字に豆腐が無い（欠け字の見本と同じ描画になる文字が0）", tofu.refDistinct && tofu.missing.length === 0, { chars: chars.length, ...tofu });
add("ページのスクリプト例外が無い", pageErrors.length === 0, pageErrors);

// ---- 通信の検査 ----
const evil = await post({ cmd: "next" }, { origin: "http://evil.example" });
add("ローカルでない Origin の POST は 403", evil.status === 403, evil.status);
const bad = await fetch(BASE + "/api/draft", { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
add("壊れた JSON は 400", bad.status === 400, bad.status);
const refused = await post({ cmd: "lock", side: "red", champ: "Ahri" });
add("相手の手番でない状態の操作は 409 と理由", refused.status === 409 && refused.json.ok === false && typeof refused.json.why === "string", refused.json);
const sse = await new Promise<{ data: boolean; hb: boolean }>((resolve) => {
  let buf = "";
  const q = http.get(BASE + "/draft-sse", (res) => { res.setEncoding("utf8"); res.on("data", (c) => { buf += c; }); setTimeout(() => { q.destroy(); resolve({ data: /\ndata: \{/.test("\n" + buf), hb: /event: hb/.test(buf) }); }, 1500); });
});
add("/draft-sse は接続時に状態を送り、1秒ごとに hb を送る", sse.data && sse.hb, sse);
// LIVE ではドラフトを降ろし、html/body/stage が下のゲーム映像を隠さない（透明）こと
const live = await post({ cmd: "next" });
add("LOADING → LIVE に進む", live.status === 200 && live.json.view.phase === "LIVE", live.json?.view?.phase);
await waitRev(live.json.revision, 1);
await page.waitForTimeout(300);
const liveDom = await page.evaluate(`(() => { const a = (e) => getComputedStyle(e).backgroundColor; return { html: a(document.documentElement), body: a(document.body), stageVis: getComputedStyle(document.getElementById("stage")).visibility }; })()`) as any;
const alpha = (c: string) => { const m = c.match(/rgba?(([^)]+))/); if (!m) return 1; const p = m[1].split(",").map((x) => parseFloat(x)); return p.length === 4 ? p[3] : 1; };
const liveShot = PNG.sync.read(await page.screenshot({ omitBackground: true }));
const px = (x: number, y: number) => liveShot.data[(y * liveShot.width + x) * 4 + 3];
add("LIVE: html・body が透明で、ステージも隠れ、画面のどの位置も透明（alpha 0）", alpha(liveDom.html) === 0 && alpha(liveDom.body) === 0 && liveDom.stageVis === "hidden" && [[10, 10], [960, 540], [960, 900], [1900, 1060]].every(([x, y]) => px(x, y) === 0), { liveDom, alphaSamples: [[10, 10], [960, 540], [960, 900], [1900, 1060]].map(([x, y]) => px(x, y)) });
const reset = await post({ cmd: "reset" });
add("reset で新しい generation になり、画面も追従する", reset.json.ok && reset.json.view.generation === 2, reset.json?.view?.generation);
await waitRev(reset.json.revision, 2);
const afterReset = await page.evaluate(READ_FRAME) as any;
add("reset 後の画面は INTRO で確定0", afterReset.phase === "INTRO" && afterReset.counters.includes("0/5"), { phase: afterReset.phase, counters: afterReset.counters });

// 通常戦の負例（敵の hover が画面の DOM に出ない）
const nc = NEGATIVES.find((x) => "hiddenChamp" in x.expect)!;
for (const c of nc.prelude) await post(c);
await post(nc.probe(0));
await page.waitForTimeout(400);
const normalText = await page.evaluate(`document.getElementById("stage").innerText + [...document.querySelectorAll("#stage img")].map((i) => i.getAttribute("src")).join(" ")`) as string;
add("通常戦: 敵の仮選択（Lux/ラックス）が DOM の文字にも画像にも出ない", !/ラックス|Lux/.test(normalText), normalText.slice(0, 200));

await browser.close();
disposeDraft(ctrl);
server.closeAllConnections(); await new Promise<void>((res) => server.close(() => res()));

const failed = checks.filter((c) => c.status !== "pass");
const exit = failed.length ? 1 : 0;
writeRun(outDir, {
  kind: "draft-render", runId, exit, inputType: "fixture", checks,
  evidence: frames.map((f) => f.file),
  env: { chromium: "playwright", viewport: "1920x1080" },
  configExtra: ["overlay/draft.html", "overlay/draft.css", "overlay/draft.js", "src/server/draft.ts", "src/server/draft-http.ts", "src/server/draft-fixture.ts"],
  extra: {
    note: "模擬の台本（実ゲームの結果ではない）。静止画の描画検査であり、OBS Program・実ゲーム映像の合格には数えない。",
    frames: frames.map((f) => ({ name: f.name, step: f.step, file: f.file.replace(/\\/g, "/").replace(ROOT.replace(/\\/g, "/") + "/", ""), phase: f.dom.phase, revision: f.dom.rev, midAnimation: f.dom.midAnimation,
      turnDisplay: f.dom.turn || null, headline: f.dom.headline, chip: f.dom.chip, counters: f.dom.counters, remain: f.dom.remain, timerVisible: f.dom.timerVisible, timerText: f.dom.timerText,
      imagesLoaded: f.dom.imgs.filter((i: any) => i.loaded).length, imagesFallbackToIcon: f.dom.imgs.filter((i: any) => i.fallback === "1").map((i: any) => i.src), overflow: f.dom.over, clipped: f.dom.clipped })),
  },
});
console.log(exit === 0 ? "PASS" : "FAIL", runId, "out", outDir);
process.exit(exit);
