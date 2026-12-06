// 操作画面（/control）を模擬データで描画して PNG に保存する。README の画像用。
// 使い方: npm run render:control -- [--out=docs/control.png]
// 前提: npm run dev -- --source=fixture --port=47828 が起動していること（LOLB_URL で変えられる）。
import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ROOT } from "../src/server/paths.js";

const BASE = process.env.LOLB_URL ?? "http://127.0.0.1:47828";
if (/:47820(?!\d)/.test(BASE) && process.env.LOLB_ALLOW_PROD !== "1") { console.error("本番(47820)には向けない。検証用サーバーを LOLB_URL で指す"); process.exit(3); }
const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
const out = arg("out") ?? join(ROOT, "docs", "control.png");

const post = (path: string, body: unknown) => fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
await post("/api/source", { source: "fixture", mode: "spectator", start: 1505, paused: true, apiLead: 0, layout: "broadcast" });
await mkdir(dirname(out), { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
await page.goto(BASE + "/control");
await page.waitForTimeout(1800);
await page.screenshot({ path: out, fullPage: true });
await browser.close();
console.log("saved", out);
