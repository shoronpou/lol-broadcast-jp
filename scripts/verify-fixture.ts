// 模擬データで、型・単体試験・全22場面の描画・10人分の表示項目を確かめる。終了コード 0 合格 / 1 失敗 / 2 未検証あり。
// 数えないもの: 模擬データでの合格を実機（本人視点・観戦）の合格に流用すること。実機が要る項目は必ず unverified に残す。
// 前提: 番組サーバーが 127.0.0.1:47828（LOLB_URL）で起動していること（例: npm run dev -- --source=fixture --port=47828）。
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { chromium, type Page } from "playwright";
import { ROOT } from "../src/server/paths.js";
import { SHOTS } from "./render-scenes-shots.js";
import { writeRun } from "./runlog.js";
import { withSourceRestored } from "./server-source.js";
let ddVersion: string | null = null;

type Check = { id: string; status: "pass" | "fail" | "unverified"; detail: any };
const checks: Check[] = [];
const add = (id: string, ok: boolean | null, detail: any) => checks.push({ id, status: ok == null ? "unverified" : ok ? "pass" : "fail", detail });
// 既定は検証用の 47828（--source=fixture）。本番 47820 へ向けると本番の source・場面・ピックを書き換えるので、LOLB_ALLOW_PROD=1 のときだけ許す（11/24 の事故）
const BASE = process.env.LOLB_URL ?? "http://127.0.0.1:47828";
if (/:47820(?!\d)/.test(BASE) && process.env.LOLB_ALLOW_PROD !== "1") { console.error("本番(47820)には向けない。検証用サーバー（例: 47828 の --source=fixture）を LOLB_URL で指す"); process.exit(3); }
const stamp = () => { const d = new Date(); const p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
const runId = `fixture-${stamp()}`;
const outDir = join(ROOT, "evidence", "runs", runId);
mkdirSync(outDir, { recursive: true });
const post = (path: string, body: any) => fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const npx = (args: string[]) => spawnSync(process.platform === "win32" ? `npx ${args.map((a) => JSON.stringify(a)).join(" ")}` : "npx", process.platform === "win32" ? [] : args, { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32" });
const commandError = (result: ReturnType<typeof npx>) =>
  result.error?.message ?? [result.stderr, result.stdout].filter(Boolean).join("\n").trim();

// 期待する場面（絵コンテとの対応は render-scenes-shots.ts の story）
const EXPECT: Record<string, string> = {
  "01_waiting": "waiting", "02_intro": "intro", "03_picks": "picks", "04_live_early": "live", "05_live_mid": "live", "06_fight": "fight",
  "07_objective_dragon": "live", "08_baron_powerplay": "live", "09_postfight": "live", "10_replay_full": "replay", "11_split_live_replay": "split-replay",
  "12_split_live_live": "split-live", "13_live_return": "live", "14_ace_late": "fight", "15_ending_hold": "ending", "16_result": "result",
  "03b_draft_page": "draft-page", "17_stats": "stats", "18_desk": "desk", "19_pov_live": "live", "20_pov_fight": "fight", "21_dead_respawn": "live", "22_future_stats_negative": "live",
};

/** ページの中で /sse の最新状態を持ち、DOM と突き合わせる。 */
async function setFixture(page: Page, mode: "spectator" | "pov", t: number, ops: any[] = [{ cmd: "live" }], extra: any = {}) {
  await post("/api/source", { source: "fixture", mode, start: t, paused: true, apiLead: 0, layout: mode === "pov" ? "pov" : "broadcast", ...extra });
  for (const op of ops) await post("/api/op", op);
  await page.waitForTimeout(1200);
  return page.evaluate(() => (window as any).__vfState);
}

async function domPlayers(page: Page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll("#table .row")];
    return rows.flatMap((r) => [...r.querySelectorAll(".half")].map((h) => ({
      side: h.classList.contains("L") ? "ORDER" : "CHAOS",
      empty: !h.querySelector(".por"),
      portrait: (h.querySelector(".por img") as HTMLImageElement | null)?.src ?? null,
      level: h.querySelector(".por .lv")?.textContent ?? null,
      isDead: !!h.querySelector(".por.isdead"),
      respawn: h.querySelector(".por .dead")?.textContent ?? null,
      name: h.querySelector(".pn")?.textContent ?? null,
      items: [...h.querySelectorAll(".items .it")].map((c) => ({ img: (c.querySelector("img") as HTMLImageElement | null)?.src ?? null, n: c.querySelector(".n")?.textContent ?? null })),
      spells: [...h.querySelectorAll(".sp .s")].map((c) => ({ img: !!c.querySelector("img"), cls: c.className, r: c.querySelector(".r")?.textContent ?? null })),
      keystone: !!h.querySelector(".tk img.ks"),
      ult: h.querySelector(".ult")?.className ?? null,
      hp: (h.querySelector(".bar-h i") as HTMLElement | null)?.style.width ?? null,
      res: !!h.querySelector(".bar-r"),
      kda: h.querySelector(".kda")?.textContent ?? null,
      cs: h.querySelector(".cs")?.textContent ?? null,
      csLow: !!h.querySelector(".cs .prec"), // 10刻みの印（数字の隣の「+」。v7: 精度を数字の隣で明記）
      vis: h.querySelector(".vis b")?.textContent ?? null,
    })));
  });
}

async function serverStopCheck(): Promise<[boolean, any]> {
  const port = 47829, base = `http://127.0.0.1:${port}`;
  const tsx = join(ROOT, "node_modules", "tsx", "dist", "esm", "index.mjs");
  const child = spawn(process.execPath, ["--import", "file:///" + tsx.replace(/\\/g, "/"), join(ROOT, "src", "server", "main.ts"), "--source=fixture", `--port=${port}`], { stdio: "ignore" });
  const br = await chromium.launch();
  try {
    for (let i = 0; i < 60; i++) { if ((await fetch(base + "/health").then((r) => r.text()).catch(() => "")).trim() === "ok") break; await new Promise((r) => setTimeout(r, 250)); }
    const pg = await br.newPage({ viewport: { width: 1920, height: 1080 } });
    await pg.goto(base + "/overlay");
    await fetch(base + "/api/source", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "fixture", mode: "spectator", start: 1250, speed: 1, layout: "broadcast" }) });
    await pg.waitForTimeout(2000);
    const look = `(() => { const s = document.querySelector("#stage"); const e = document.querySelector("#stale"); return { cls: s ? s.className : "", stale: !!e && getComputedStyle(e).display !== "none" }; })()`;
    const before = await pg.evaluate(look) as any;
    child.kill();
    await pg.waitForTimeout(4500);
    const after = await pg.evaluate(look) as any;
    return [!before.stale && after.stale && /is-dead/.test(after.cls), { before, after }];
  } finally { await br.close(); if (child.exitCode == null) child.kill(); }
}

async function main(): Promise<0 | 1 | 2> {
  const health = await fetch(BASE + "/health").then((r) => r.text()).catch(() => "");
  if (health.trim() !== "ok") { add("gate.server", false, `${BASE} が応答しない`); return 1; }
  ddVersion = (await fetch(BASE + "/api/status").then((r) => r.json()).catch(() => null))?.ddragon ?? null;

  // 1) 型と単体試験
  const tsc = npx(["tsc", "-p", "tsconfig.json", "--noEmit"]);
  add("build.typecheck", tsc.status === 0, commandError(tsc).slice(0, 600) || (tsc.status === 0 ? "ok" : `exit ${tsc.status}`));
  const vjson = join(outDir, "vitest.json");
  const vt = npx(["vitest", "run", "--reporter=json", `--outputFile=${vjson}`]);
  let vr: any = null; try { vr = JSON.parse(readFileSync(vjson, "utf8")); } catch {}
  add("test.unit", vt.status === 0 && vr?.numFailedTests === 0, vr ? { passed: vr.numPassedTests, failed: vr.numFailedTests, total: vr.numTotalTests } : commandError(vt).slice(0, 400));

  // 2) 全22場面（＋放送のピック画面 03b_draft_page）を描画し、場面の名前と画像を残す
  const rdir = join(outDir, "renders");
  const rr = npx(["tsx", "scripts/render-scenes.ts", `--out=${rdir}`]);
  let man: any = null; try { man = JSON.parse(readFileSync(join(rdir, "manifest.json"), "utf8")); } catch {}
  if (!man) add("render.all-scenes", false, commandError(rr).slice(-600));
  else {
    const wrong = man.shots.filter((s: any) => EXPECT[s.name] !== s.rendered?.scene).map((s: any) => ({ name: s.name, want: EXPECT[s.name], got: s.rendered?.scene }));
    add("render.all-scenes", man.shots.length === SHOTS.length + 1 && wrong.length === 0, { rendered: man.shots.length, expected: SHOTS.length, wrong, dir: rdir });
    // 状態だけでなく画面の文字で: 決着前は勝敗を出さず、決着確認後は出し、試合後の表は中身がある
    const shown = (n: string) => man.shots.find((s: any) => s.name === n)?.rendered?.shown ?? {};
    add("render.result-hidden-before-nexus", !/VICTORY/.test(shown("15_ending_hold").result ?? ""), { text: shown("15_ending_hold").result });
    add("render.result-shown-after-nexus", /VICTORY/.test(shown("16_result").result ?? ""), { text: shown("16_result").result });
    // 交戦は10人の小型カード、リプレイ中は今の値を重ねない
    add("render.fight-strip-ten-players", shown("06_fight").stripCards === 10 && shown("06_fight").tableVisible === false, { strip: shown("06_fight").stripCards, table: shown("06_fight").tableVisible });
    // リプレイにも10人の1列バーがある。今の値（レベル・スペル・装備・生死）は重ねず、顔だけの列にする（11/24 round11）
    add("render.replay-shows-no-live-values", shown("10_replay_full").stripValues === 0 && shown("10_replay_full").tableVisible === false, { strip: shown("10_replay_full").stripCards, values: shown("10_replay_full").stripValues, table: shown("10_replay_full").tableVisible });
    add("render.stats-table-shown", /KDA/.test(shown("17_stats").stats ?? "") && /総獲得ゴールド/.test(shown("17_stats").stats ?? ""), { text: (shown("17_stats").stats ?? "").slice(0, 200) });
  }

  // 3) 10人の表示項目を、同じ時点のサーバー状態と DOM で突き合わせる
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errs: string[] = []; page.on("pageerror", (e) => errs.push(String(e)));
  await page.goto(BASE + "/overlay");
  await page.evaluate(() => { const es = new EventSource("/sse"); es.onmessage = (e) => { (window as any).__vfState = JSON.parse(e.data); (window as any).__vfRaw = e.data; }; });

  const st = await setFixture(page, "spectator", 1250);
  const dom = await domPlayers(page);
  const sp = (st?.rows ?? []).flatMap((r: any) => [r.blue, r.red]);
  const filled = dom.filter((d) => !d.empty);
  add("spectator.ten-players-rendered", filled.length === 10 && sp.filter(Boolean).length === 10, { dom: filled.length, state: sp.filter(Boolean).length });
  const per: Record<string, { ok: number; bad: string[] }> = {};
  const field = (k: string, ok: boolean, who: string) => { (per[k] ??= { ok: 0, bad: [] }); ok ? per[k].ok++ : per[k].bad.push(who); };
  sp.forEach((p: any, i: number) => {
    const d = dom[i]; if (!p || !d) return;
    const who = `${p.id}`;
    field("portrait", !!d.portrait && d.portrait.includes(p.champ.img.split("/").pop()), who);
    field("level", p.level ? d.level === String(p.level.v) : d.level === "", who);
    field("name", d.name === (p.player || p.champ.en || p.champ.name), who);
    const items = p.items ? p.items.v : null;
    field("items-slot-and-stack", d.items.length === 6 && d.items.every((c, j) => {
      const it = items?.[j]; if (!it) return c.img == null;
      return !!c.img && c.img.endsWith(it.img.split("/").pop()) && (it.count ? c.n === String(it.count) : c.n == null);
    }), who);
    field("summoner-spells", d.spells.length === 2 && d.spells.every((s) => s.img), who);
    field("keystone-rune", p.keystone ? d.keystone : !d.keystone, who);
    field("kda", p.kda ? d.kda === p.kda.v.join("/") : d.kda === "", who);
    field("cs-precision", p.cs ? (p.csPrecision > 1 ? d.csLow && d.cs === `${p.cs.v}+` : !d.csLow && d.cs === String(p.cs.v)) : d.cs === "—", who);
    field("vision-separate-from-wards", p.vision ? d.vis === String(p.vision.v) : d.vis === "", who);
    field("hp-bar", p.hp ? Math.abs(parseFloat(d.hp ?? "-1") - p.hp.v.ratio * 100) < 0.2 : d.hp == null, who);
    field("resource-bar-or-collapsed", p.resourceless ? !d.res : p.resource ? d.res : !d.res, who);
    field("ult-state", p.ult?.state ? !!d.ult : d.ult == null, who);
  });
  for (const [k, v] of Object.entries(per)) add(`spectator.field.${k}`, v.bad.length === 0, { ok: v.ok, bad: v.bad });
  add("spectator.cs-shown-at-api-precision-10", sp.every((p: any) => !p?.cs || p.csPrecision === 10), "観戦 API は CS を10単位に丸める");

  // 死亡と復活
  const sd = await setFixture(page, "spectator", 1830);
  const dd = await domPlayers(page);
  const deadIdx = (sd?.rows ?? []).flatMap((r: any) => [r.blue, r.red]).map((p: any, i: number) => (p?.dead?.v?.isDead ? i : -1)).filter((i: number) => i >= 0);
  add("spectator.death-darkened-with-timer", deadIdx.length > 0 && deadIdx.every((i: number) => dd[i].isDead && /^\d+$/.test(dd[i].respawn ?? "")), { dead: deadIdx.map((i: number) => ({ i, respawn: dd[i].respawn })) });
  add("spectator.alive-not-darkened", dd.every((d, i) => deadIdx.includes(i) || !d.isDead), "生存者は暗転しない");

  // 欠測を 0 で埋めない: 青トップ(0)の得点と装備、赤ミッド(7)の観戦HUD を欠測にして、空欄で出ることを見る
  const ms = await setFixture(page, "spectator", 1250, [{ cmd: "live" }], { drop: [{ idx: 0, scores: true, items: true }, { idx: 7, hud: true }] });
  const md = await domPlayers(page);
  const mp = (ms?.rows ?? []).flatMap((r: any) => [r.blue, r.red]);
  const top = mp.findIndex((p: any) => p?.id === "ORDER-0"), mid = mp.findIndex((p: any) => p?.id === "CHAOS-2");
  const a = md[top], b = md[mid];
  add("missing-never-zero.scores", !!a && mp[top]?.kda == null && a.kda === "" && a.cs === "—" && a.vis === "", { state: { kda: mp[top]?.kda ?? null, cs: mp[top]?.cs ?? null, vision: mp[top]?.vision ?? null }, dom: a && { kda: a.kda, cs: a.cs, vis: a.vis } });
  add("missing-never-zero.items", !!a && mp[top]?.items == null && a.items.every((c) => c.img == null && c.n == null), { dom: a?.items });
  add("missing-never-zero.spectator-hud", !!b && mp[mid]?.hp == null && b.hp == null && !b.res, { state: { hp: mp[mid]?.hp ?? null, ult: mp[mid]?.ult ?? null }, dom: b && { hp: b.hp, res: b.res, ult: b.ult } });
  add("missing-does-not-shift-other-players", md.filter((d) => !d.empty).length === 10 && md.every((d, i) => i === top || i === mid || d.kda !== ""), "欠測の選手があっても他の9人は自分の値を出す");

  // 公開状態に秘密・生データが出ない
  const raw = String(await page.evaluate(() => (window as any).__vfRaw ?? ""));
  // 実際のタグ（#JP1 など）も拾う: 文字列の値に「#英数字2〜5文字」で終わるものがあれば漏えいとみなす
  const tagLike = raw.match(/"[^"#]{1,40}#[A-Za-z0-9]{2,5}"/g) ?? [];
  const leaks = [...["#FX", "riotId\"", "summonerName", "password", "riotIdTagLine"].filter((x) => raw.includes(x)), ...tagLike.slice(0, 5)];
  add("privacy.public-state-has-no-tag-or-raw", raw.length > 0 && leaks.length === 0, { leaks });
  // 勝敗を出す → 試合を読み直して消える → 同じ勝敗をもう一度出す。2回目も画面に出ること（描画の控えが残って出ない誤りの再発防止）
  const resultText = () => page.evaluate(`document.querySelector("#result").innerText`) as Promise<string>;
  const seen: string[] = [];
  for (let i = 0; i < 2; i++) {
    await post("/api/source", { source: "fixture", mode: "spectator", start: 1870, paused: true, layout: "broadcast" });
    await page.waitForTimeout(600);
    seen.push(`before:${await resultText()}`);
    await post("/api/op", { cmd: "nexus", arg: { winner: "ORDER" } });
    await page.waitForTimeout(600);
    seen.push(`after:${await resultText()}`);
  }
  // 模擬データのあいだは画面に「模擬データ」の印が出る
  add("overlay.sim-badge-while-fixture", await page.evaluate(`(() => { const e = document.querySelector("#sim"); return !!e && getComputedStyle(e).display !== "none"; })()`) as boolean, "fixture のあいだ #sim が見える");
  // 勝者の指定が無い決着は拒否する（既定で青の勝ちにしない）
  const noWin = await fetch(BASE + "/api/op", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd: "nexus" }) });
  add("server.nexus-without-winner-rejected", noWin.status === 400, { status: noWin.status });
  // ディレクトリを GET してもサーバーが落ちない
  const dirGet = await fetch(BASE + "/overlay/fonts").then((r) => r.status).catch((e) => String(e));
  await page.waitForTimeout(300);
  const alive = await fetch(BASE + "/health").then((r) => r.text()).catch(() => "");
  add("server.survives-directory-get", dirGet === 404 && alive.trim() === "ok", { dirGet, alive: alive.trim() });
  // サーバーが止まったら、最後の値を現在値のまま出さず「データ更新待ち」にする。
  // 常駐サーバーは止めず、別のポートで使い捨てのサーバーを起動して、それを止めて確かめる
  add("overlay.stale-when-server-stops", ...(await serverStopCheck()));
  add("overlay.result-redrawn-after-clear", !/VICTORY/.test(seen[0]) && /VICTORY/.test(seen[1]) && !/VICTORY/.test(seen[2]) && /VICTORY/.test(seen[3]), seen);
  add("overlay.no-page-errors", errs.length === 0, errs.slice(0, 5));
  await browser.close();

  // 片付け: 1x で進む観戦へ戻す（OBS の確認と同じ状態）
  await post("/api/source", { source: "fixture", mode: "spectator", start: 1250, speed: 1, paused: false, apiLead: 0, layout: "broadcast" });
  await post("/api/op", { cmd: "live" });

  // 実機が要るもの（模擬データでは合格にしない）
  const live = [
    ["live.pov-gamecapture-and-local-api", "本人視点: 実際の試合中の Game Capture とローカル API"],
    ["live.spectator-ten-players-real", "観戦: 実観戦クライアントで10人の各項目"],
    ["live.spectator-hud-ocr", "観戦 HUD だけに出る値（R・スペルの残り秒、ゴールド）の読取は未実装（実観戦の画で座標合わせが要る）"],
    ["live.ally-view", "味方視点（同意した味方の映像）は未実装。実機が要るため"],
    ["live.replay-game-only-branch", "ゲーム映像だけのリプレイ分岐（30〜45秒）は未実装。実機が要るため"],
    ["live.discord-receiver-3x60s", "Discord 別端末で 1920x1080・3窓×3564/3600"],
  ];
  for (const [id, what] of live) add(id, null, `${what} — 実機が要るため未検証`);
  if (checks.some((c) => c.status === "fail")) return 1;
  if (checks.some((c) => c.status === "unverified")) return 2;
  return 0;
}

const restored = await withSourceRestored(async () => {
  try {
    return await main();
  } catch (error) {
    add("fixture.execution", false, error instanceof Error ? error.message.split("\n")[0] : String(error));
    return 1;
  }
}, BASE);
let code = restored.value;
// 検証の後、常駐サーバーを元のデータ元（普段は live）へ戻せたか
add("cleanup.server-source-restored", restored.before == null ? null : restored.after === restored.before, { before: restored.before, after: restored.after });
if (restored.before != null && restored.after !== restored.before) code = 1;
writeRun(outDir, { kind: "verify:fixture", runId, exit: code, inputType: "fixture", checks, env: { ddragon: ddVersion },
  evidence: [join(outDir, "renders", "manifest.json"), join(outDir, "vitest.json")], extra: { note: "模擬データ。実機（本人視点・観戦）の合格には数えない" } });
for (const c of checks) console.log(`${c.status.padEnd(10)} ${c.id}  ${JSON.stringify(c.detail).slice(0, 150)}`);
console.log(`exit ${code}  →  ${join(outDir, "run.json")}`);
process.exit(code);
