// 実ゲーム（練習モードで可）の計測。本人がゲームを始める前に起動しておけば、ゲーム開始を待って自動で記録する。
// 調べること:
//  1) 他の選手の CS（playerlist[].scores.creepScore）が1体ずつ増えるか、10 刻みか
//  2) playerlist に他の選手の所持金・HP・マナの項目があるか（無ければ「取れない」の証拠）
//  3) 本人の所持金（activeplayer.currentGold）が増減するか
//  4) OBS が起動していれば、GAME_LIVE の生フレームを数枚保存（味方の枠の HP バーの位置合わせ用。Git には入れない）
// 使い方: npm run probe:live [-- --minutes=8]
// 終了コード: 0 計測できた / 2 ゲームが始まらなかった
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getJson } from "../src/server/liveclient.js";
import { ROOT } from "../src/server/paths.js";
import { connect, obsPids, stamp } from "./obs-common.js";
import { writeRun } from "./runlog.js";

const minutes = Number(process.argv.find((a) => a.startsWith("--minutes="))?.split("=")[1] ?? 8);
const runId = `probe-${stamp()}`;
const outDir = join(ROOT, "evidence", "runs", runId);
const frameDir = join(ROOT, "evidence", "obs-rec", runId); // 生のゲーム画面は Git に入れない
mkdirSync(outDir, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log("ゲームの開始を待っています（最大30分）…");
const waitUntil = Date.now() + 30 * 60_000;
for (;;) {
  const r = await getJson("/liveclientdata/gamestats").catch(() => null);
  if (r?.status === 200 && Number(r.body?.gameTime) > 0) break;
  if (Date.now() > waitUntil) { console.log("ゲームが始まらなかった"); process.exit(2); }
  await sleep(2000);
}
console.log("記録開始");

const cs: Record<string, { t: number; v: number }[]> = {};
const keysSeen = new Set<string>();
const scoreKeys = new Set<string>();
const gold: { t: number; v: number }[] = [];
let samples = 0, spectator = false, gameMode = "";
let obs: any = null;
if (obsPids().length) { try { obs = await connect(5000); } catch { obs = null; } }
const frames: string[] = [];
let nextShot = 0;
const end = Date.now() + minutes * 60_000;
while (Date.now() < end) {
  const [gs, pl, ap] = await Promise.all([
    getJson("/liveclientdata/gamestats").catch(() => null),
    getJson("/liveclientdata/playerlist").catch(() => null),
    getJson("/liveclientdata/activeplayer").catch(() => null),
  ]);
  if (!gs || gs.status !== 200) { console.log("ゲームが終わった"); break; }
  const t = Number(gs.body.gameTime); gameMode = String(gs.body.gameMode ?? "");
  if (ap?.status === 400) spectator = true;
  if (pl?.status === 200 && Array.isArray(pl.body)) {
    for (const p of pl.body) {
      Object.keys(p).forEach((k) => keysSeen.add(k));
      Object.keys(p.scores ?? {}).forEach((k) => scoreKeys.add(k));
      const id = `${p.team}:${p.championName}`;
      const v = Number(p.scores?.creepScore);
      const arr = (cs[id] ??= []);
      if (Number.isFinite(v) && (!arr.length || arr[arr.length - 1].v !== v)) arr.push({ t, v });
    }
  }
  if (ap?.status === 200) {
    const g = Number(ap.body?.currentGold);
    if (Number.isFinite(g) && (!gold.length || Math.abs(gold[gold.length - 1].v - g) >= 1)) gold.push({ t, v: Math.round(g) });
  }
  if (obs && Date.now() >= nextShot && frames.length < 40) {
    nextShot = Date.now() + 8000;
    try {
      const shot = await obs.call("GetSourceScreenshot", { sourceName: "GAME_LIVE", imageFormat: "png" });
      mkdirSync(frameDir, { recursive: true });
      const p = join(frameDir, `t${Math.round(t)}.png`);
      writeFileSync(p, Buffer.from(String(shot.imageData).split(",")[1], "base64"));
      frames.push(p);
    } catch { /* GAME_LIVE が無い構成など */ }
  }
  samples++;
  await sleep(250);
}
try { await obs?.disconnect(); } catch {}

// 判定
const players = Object.entries(cs).map(([id, arr]) => {
  const steps = arr.slice(1).map((x, i) => x.v - arr[i].v).filter((d) => d > 0);
  return { id, changes: arr.length - 1, values: arr.map((x) => x.v).slice(0, 30), minStep: steps.length ? Math.min(...steps) : null, allMultiplesOf10: arr.every((x) => x.v % 10 === 0) };
});
const moving = players.filter((p) => p.changes >= 2);
const csStep10 = moving.length ? moving.every((p) => p.allMultiplesOf10 && (p.minStep ?? 0) >= 10) : null;
const otherGoldField = [...keysSeen, ...scoreKeys].filter((k) => /gold|health|mana|resource/i.test(k));
const result = {
  samples, gameMode, spectator, minutes,
  csStepIs10: csStep10, csPlayers: players,
  playerlistKeys: [...keysSeen].sort(), scoreKeys: [...scoreKeys].sort(), otherPlayersGoldOrHpFields: otherGoldField,
  ownGold: { changes: gold.length - 1, first: gold.slice(0, 20) },
  frames: frames.length,
};
writeFileSync(join(outDir, "probe.json"), JSON.stringify(result, null, 1));
const checks = [
  { id: "probe.cs-step", status: csStep10 == null ? "unverified" : "pass", detail: csStep10 == null ? "CS が2回以上動いた選手がいない" : csStep10 ? "10刻み" : "1刻みあり" },
  { id: "probe.other-players-gold-hp-fields", status: "pass", detail: otherGoldField.length ? otherGoldField : "playerlist に所持金・HP・マナの項目は無い" },
  { id: "probe.own-gold-moves", status: gold.length > 1 ? "pass" : "unverified", detail: gold.length - 1 },
  { id: "probe.frames", status: frames.length ? "pass" : "unverified", detail: frames.length ? `${frames.length} 枚（${frameDir}）` : "OBS が起動していないか GAME_LIVE が無い" },
] as any[];
writeRun(outDir, { kind: "probe:live", runId, exit: 0, inputType: "real-game-capture", checks, evidence: [join(outDir, "probe.json")] });
console.log(JSON.stringify({ csStepIs10: csStep10, otherPlayersGoldOrHpFields: otherGoldField, ownGoldChanges: gold.length - 1, frames: frames.length }, null, 1));
console.log(`→ ${join(outDir, "probe.json")}`);
process.exit(0);
