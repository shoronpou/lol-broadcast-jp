// 場面を 1920x1080 で描画して保存する（模擬データ・静止画。実ゲームの合格には数えない）。
// 使い方: npm run render -- [--only=live,fight] [--bg=path.png] [--out=evidence/renders/<id>]
//   背景は既定で cache/backdrop.png（npm run backdrop）。READMEの画像は docs/ へ --out=docs で出す。
// 前提: npm run dev -- --source=fixture が 127.0.0.1:47828（LOLB_URL）で起動していること。
import { chromium } from "playwright";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ROOT } from "../src/server/paths.js";

// 既定は検証用の 47828（--source=fixture）。本番 47820 へ向けると本番の source・場面・ピックを書き換えるので、LOLB_ALLOW_PROD=1 のときだけ許す（11/24 の事故）
const BASE = process.env.LOLB_URL ?? "http://127.0.0.1:47828";
if (/:47820(?!\d)/.test(BASE) && process.env.LOLB_ALLOW_PROD !== "1") { console.error("本番(47820)には向けない。検証用サーバー（例: 47828 の --source=fixture）を LOLB_URL で指す"); process.exit(3); }
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const out = arg("out") ?? join(ROOT, "evidence", "renders", runId);
const bgPath = arg("bg") ?? join(ROOT, "cache", "backdrop.png"); // npm run backdrop で作る合成の背景。無ければ背景なし

import { SHOTS } from "./render-scenes-shots.js";
import { DRAFT_SCRIPT, DRAFT_START } from "../src/server/draft-fixture.js";
import { currentSource } from "./server-source.js";
export type { Shot } from "./render-scenes-shots.js";

async function post(path: string, body: any) {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
}

const only = arg("only")?.split(",");
await mkdir(out, { recursive: true });
let bgData: string | null = null;
try { bgData = "data:image/png;base64," + (await readFile(bgPath)).toString("base64"); } catch { console.warn("背景なしで描画:", bgPath); }

const sourceBefore = await currentSource(BASE);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
// 既定は ?review=1（採点用: 模擬データの札を消す）。札を残したいときは --sim
await page.goto(BASE + "/overlay" + (process.argv.includes("--sim") ? "" : "?review=1"));
if (bgData) await page.addStyleTag({ content: `html,body{background:#000 url(${bgData}) 0 0/1920px 1080px no-repeat !important}` });
const manifest: any[] = [];

// 放送に出るピック画面は別ページ（/draft）。台本を FINAL まで進めて 03b_draft_page.png として撮る（hud_review の draft 場面が読む）
if (!only || only.some((o) => "03b_draft_page".includes(o) || o === "draft")) {
  const dp = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await dp.goto(BASE + "/draft");
  await dp.waitForFunction(`document.getElementById("stage").dataset.rev !== undefined`);
  await post("/api/draft", DRAFT_START);
  for (const st of DRAFT_SCRIPT) { await post("/api/draft", st.cmd); if (st.shot === "FINAL") break; }
  await dp.waitForFunction(`document.getElementById("stage").dataset.phase === "FINAL"`, null, { timeout: 10000 });
  await dp.waitForFunction(`[...document.querySelectorAll("#stage img[src]")].every((i) => i.complete && (i.naturalWidth > 0 || i.dataset.fallback === "x"))`, null, { timeout: 20000 });
  await dp.waitForTimeout(900);
  const file = join(out, "03b_draft_page.png");
  const buf = await dp.screenshot({ path: file });
  manifest.push({ name: "03b_draft_page", story: "draft (放送のピック画面 /draft・FINAL)", mode: "spectator", t: 0, file, sha256: createHash("sha256").update(buf).digest("hex"), rendered: { scene: "draft-page" } });
  console.log("03b_draft_page", "draft-page");
  await dp.close();
}
for (const s of SHOTS) {
  if (only && !only.some((o) => s.name.includes(o))) continue;
  // pre: 同じ試合のまま時計だけ進める（途中の測定を履歴に残すため）
  await post("/api/source", { source: "fixture", mode: s.mode, start: s.pre?.[0] ?? s.t, paused: true, apiLead: s.apiLead ?? 0, layout: s.mode === "pov" ? "pov" : "broadcast" });
  await page.waitForTimeout(350);
  for (const pt of [...(s.pre ?? []).slice(1), ...(s.pre?.length ? [s.t] : [])]) { await post("/api/fixture", { t: pt }); await page.waitForTimeout(350); }
  for (const op of s.ops ?? []) { const { after, ...body } = op; await post("/api/op", body); await page.waitForTimeout(after ?? 120); }
  // 場面の切り替え（暗転・約1〜2秒）が終わるのを待つ。終わった後に描き直しの時間を置く
  await page.waitForFunction("!window.__stingerBusy", null, { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(s.wait ?? 900);
  const file = join(out, `${s.name}.png`);
  const buf = await page.screenshot({ path: file });
  // 場面の名前だけでなく、画面に実際に出ている文字も残す（状態は正しいのに描かれない誤りを捕まえるため）
  // 文字列で渡す（tsx が関数に __name を差し込み、ブラウザ側で未定義になるため）
  const state = await page.evaluate(`(() => {
    const vis = (sel) => { const e = document.querySelector(sel); if (!e) return ""; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).display !== "none" ? e.innerText.replace(/\\s+/g, " ").trim() : ""; };
    const st = document.querySelector("#strip"); const stripOn = !!st && getComputedStyle(st).display !== "none";
    return { ...window.__lastState, shown: { result: vis("#result"), stats: vis("#stats"), card: vis("#card"), stripCards: stripOn ? document.querySelectorAll("#strip .card:not(.empty)").length : 0, stripValues: stripOn ? [...document.querySelectorAll("#strip .card .lvl, #strip .card .bars, #strip .card .u")].filter((e) => getComputedStyle(e).display !== "none").length : 0, tableVisible: vis("#table") !== "" } };
  })()`) as any;
  manifest.push({ ...s, file, sha256: createHash("sha256").update(buf).digest("hex"), rendered: state });
  console.log(s.name, state?.scene);
}
await writeFile(join(out, "manifest.json"), JSON.stringify({ runId, base: BASE, bg: bgPath, kind: "fixture-render", shots: manifest }, null, 1));
await browser.close();
if (sourceBefore === "live") await post("/api/source", { source: "live" });
console.log("out", out);
