// 実況ページ（/caster?captions=1）を実ブラウザで開き、模擬試合の台詞が字幕として順に出るかを確かめる。
// 声が出せるときは、音声が実際に再生された（再生位置が進んだ）かも確かめる。声が無いときは字幕が自動で出ること。終わったら取得元を live に戻す。
// 使い方: npm run verify:caster            （字幕を常に出して読む）
//         npm run verify:caster -- --default （OBS と同じ URL。声があれば字幕なし・無ければ字幕）
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { stamp } from "./obs-common.js";

const B = process.env.LOLB_URL ?? "http://127.0.0.1:47820";
const runId = stamp();
const out = path.join("evidence", "runs", `caster-${runId}`);
fs.mkdirSync(out, { recursive: true });
const post = (p: string, b: unknown) => fetch(B + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

const asObs = process.argv.includes("--default");
const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required", "--disable-features=HardwareMediaKeyHandling"] }); // OBS のブラウザーソースと同じく自動再生を許す
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.goto(`${B}/caster${asObs ? "" : "?captions=1"}`);
await page.evaluate(() => { document.body.style.background = "#203040"; });
await post("/api/source", { source: "fixture", mode: "spectator", start: 1496, speed: 2, layout: "broadcast" });
const seen: string[] = [];
let shots = 0;
const t0 = Date.now();
let q: any = { played: [] }, cast: any = {};
try {
  while (Date.now() - t0 < 30_000) {
    // 画面に実際に見えている字幕だけ数える（display:none の要素は数えない）
    const vis = await page.locator("#cap.on").isVisible().catch(() => false);
    const txt = vis ? await page.locator("#cap.on span").textContent({ timeout: 500 }).catch(() => null) : null;
    if (txt && seen[seen.length - 1] !== txt) {
      seen.push(txt);
      if (shots < 3) await page.screenshot({ path: path.join(out, `cap-${++shots}.png`) });
    }
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(4000); // 最後の台詞を読み終えるまで
  q = await page.evaluate(() => (window as any).__castQueue());
  cast = await (await fetch(`${B}/api/cast`)).json();
} finally {
  await post("/api/source", { source: "live" });
  await browser.close();
}
const played = q.played as any[];
const voiced = played.filter((p) => p.audio);
const voiceOk = cast.tts?.backend ? voiced.length >= 3 && voiced.every((p) => p.playedSec > 0.3) : true;
// OBS と同じ URL で声があるときは字幕を出さない（番組画面に文字を重ねない）。声が無いときは字幕が出る
const capOk = asObs && cast.tts?.backend ? seen.length === 0 : seen.length >= 3;
const ok = played.length >= 3 && played.some((p) => /ダブルキル|倒した|落とす|取り切った/.test(p.text)) && voiceOk && capOk; // キルの台詞（言い回しは版で変わる）が読まれたこと
const res = { ok, asObs, capOk, voiceOk, backend: cast.tts?.backend ?? null, credit: cast.tts?.credit ?? null, voices: cast.tts?.voices ?? null, seen, played };
fs.writeFileSync(path.join(out, "result.json"), JSON.stringify(res, null, 2));
console.log(JSON.stringify({ ...res, out }, null, 1));
process.exit(ok ? 0 : 1);
