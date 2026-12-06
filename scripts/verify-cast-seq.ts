// 実況の声を、模擬試合の連続した流れで確かめる（v8 V4・v7 音声の3条件の自動部分）。常駐のサーバーには触らず、別ポートに検証用サーバーを2つ立てる。
//   A（経路の確認を外した試験モード LOLB_CAST_ROUTE=test）: 交戦→リプレイ→生へ戻る→バロンを流し、声が実際に進んだか・重ならないか・二重に読まないか・
//     返しが元の台詞の後か・リプレイを出た後に古い音が鳴らないか・出来事から読み始めまでの遅れを測る。
//   B（通常の門番。OBS が無い／Untitledプロファイルなら声を止める）: 声が1回も鳴らず、字幕だけになること（負例）。
// ブラウザーは --mute-audio で動かす（再生位置は進むが、あなたのスピーカーには出さない）。
// 終了値: 0＝全部合格、1＝反例あり、2＝検証用サーバー・声のエンジンが動かず測れない。
// 数えないもの: これは送り手の再生の記録。OBS の Program・別端末の Discord で聞こえたこと、本人の声に近いことは、ここでは何も言えない。
import { chromium } from "playwright";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stamp } from "./obs-common.js";
import { ROOT } from "../src/server/paths.js";

const runId = stamp();
// 別の時間帯も流せる: --start=秒 --dur=秒（既定は交戦→リプレイ→バロンの 1470 から95秒。既定以外はリプレイを挟まず、交戦とリプレイの項目は数えない）
const argv = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1];
const START = Number(argv("start") ?? 1470), DUR = Number(argv("dur") ?? 95), MAIN = START === 1470;
const out = path.join(ROOT, "evidence", "runs", `castseq-${runId}${argv("start") ? `-at${argv("start")}` : ""}`);
fs.mkdirSync(out, { recursive: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startServer(port: number, env: Record<string, string>): ChildProcess {
  const tsx = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const log = fs.openSync(path.join(out, `server-${port}.log`), "w");
  return spawn(process.execPath, [tsx, path.join(ROOT, "src", "server", "main.ts"), `--port=${port}`, "--source=fixture", `--fx-start=${START}`, "--fx-speed=1"], {
    cwd: ROOT,
    env: { ...process.env, LOLB_HIGHLIGHTS: "0", LOLB_AUTOPILOT: "0", LOLB_OBS_WS_CONFIG: path.join(out, "no-obs-config.json"), ...env },
    stdio: ["ignore", log, log], windowsHide: true,
  });
}
async function waitUp(B: string, ms = 25_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { try { if ((await fetch(`${B}/api/status`)).ok) return true; } catch {} await sleep(300); }
  return false;
}
const post = (B: string, p: string, b: unknown) => fetch(B + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json()).catch(() => null);

type Check = { id: string; ok: boolean; detail: string };
const checks: Check[] = [];
const ck = (id: string, ok: boolean, detail: string) => { checks.push({ id, ok, detail }); console.log(`${ok ? "OK " : "NG "} ${id}: ${detail}`); };

const A = "http://127.0.0.1:47831", Bn = "http://127.0.0.1:47832";
const servers: ChildProcess[] = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let code = 0;
try {
  // 両方とも OBS から隔離し、B は通常の経路判定で無音になることを確かめる。
  for (const [port, env] of [[47831, { LOLB_CAST_ROUTE: "test" }], [47832, { LOLB_CAST_ROUTE: "" }]] as const) {
    const child = startServer(port, env);
    servers.push(child);
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  }
  browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required", "--disable-features=HardwareMediaKeyHandling", "--mute-audio"] });
  if (!(await waitUp(A)) || !(await waitUp(Bn))) { console.log("検証用サーバーが立たない"); code = 2; throw new Error("server"); }
  await sleep(1500);
  const cast0 = await (await fetch(`${A}/api/cast`)).json();
  if (!cast0.tts?.backend) { console.log("声のエンジンが無い（字幕だけ）ので声の順番を測れない"); code = 2; throw new Error("tts"); }
  const pa = await browser.newPage(), pb = await browser.newPage();
  await pa.goto(`${A}/caster?captions=1`); await pb.goto(`${Bn}/caster`);
  // 模擬試合を流し直す（交戦 1500〜1508、バロン 1545）
  await post(A, "/api/source", { source: "fixture", mode: "spectator", start: START, speed: 1, layout: "broadcast" });
  await post(Bn, "/api/source", { source: "fixture", mode: "spectator", start: START, speed: 1, layout: "broadcast" });
  const t0 = Date.now();
  // 1534 でリプレイ（1498 から）、8秒後に生へ戻す
  let rep: any = null, repEndWall = Infinity, repStartWall = Infinity;
  if (MAIN) {
    // 交戦（1500〜1508）の締め→問い→原因（約1514〜1527）を言い終えてから、リプレイ（実機の自動ハイライトは最後のキルの9秒後以降）。64秒＝ゲーム時刻 1534、バロン（1545）の前に戻す
    while (Date.now() - t0 < 64_000) await sleep(250);
    rep = await post(A, "/api/op", { cmd: "replay", arg: { gameTime: 1498, durationSec: 15 } });
    repStartWall = Date.now();
    await sleep(8_000);
    repEndWall = Date.now();
    await post(A, "/api/op", { cmd: "replay-end" });
  }
  while (Date.now() - t0 < DUR * 1000) await sleep(250);
  await sleep(4_000);
  const qa = await pa.evaluate(() => (window as any).__castQueue());
  const qb = await pb.evaluate(() => (window as any).__castQueue());
  const ca = await (await fetch(`${A}/api/cast?log=200`)).json();
  const cb = await (await fetch(`${Bn}/api/cast?log=200`)).json();
  fs.writeFileSync(path.join(out, "A-queue.json"), JSON.stringify({ qa, ca }, null, 1));
  fs.writeFileSync(path.join(out, "B-queue.json"), JSON.stringify({ qb, cb }, null, 1));

  const byCue = new Map<string, any>((ca.log as any[]).map((m) => [m.cueId, m]));
  const played = (qa.played as any[]).filter((p) => p.audio);
  ck("A1 声が実際に進んだ", played.length >= 6 && played.every((p) => p.playedSec > 0.3 || p.stopped || p.cut), `${played.length}件、進まなかった ${played.filter((p) => !(p.playedSec > 0.3) && !p.stopped && !p.cut).length}件・割り込みで切った ${played.filter((p) => p.cut).length}件`);
  const cues = (qa.played as any[]).map((p) => p.cueId);
  ck("A2 同じ台詞を二重に読まない", new Set(cues).size === cues.length, `${cues.length}件中 重複 ${cues.length - new Set(cues).size}`);
  let overlap = 0; for (let i = 1; i < qa.played.length; i++) if (qa.played[i].startedAt < qa.played[i - 1].endedAt - 30) overlap++;
  ck("A3 二人の声が重ならない", overlap === 0, `重なり ${overlap}回`);
  const playedAt = new Map<string, number>((qa.played as any[]).map((p) => [p.cueId, p.startedAt]));
  let badReply = 0, replies = 0;
  for (const p of qa.played as any[]) { const m = byCue.get(p.cueId); if (!m?.replyTo) continue; replies++; const par = playedAt.get(m.replyTo); if (par == null || par > p.startedAt) badReply++; }
  ck("A4 返しは元の台詞の後", replies >= (MAIN ? 2 : 1) && badReply === 0, `返し ${replies}件、順番違い・元が無い ${badReply}件`);
  const frag = (qa.played as any[]).filter((p) => p.audio && !p.error && ((p.cut && p.playedSec < 1.5) || (p.stopped && p.playedSec < 0.8 * (p.sec || 0))));
  ck("A11 言いかけ・聞こえないまま止められた台詞が無い（割り込み1.5秒未満、または停止で8割未満）", frag.length === 0, `${frag.length}件: ${frag.map((p) => `${p.text.slice(0, 16)}…(${p.playedSec.toFixed(2)}秒)`).join(" / ")}`);
  const roleOf = new Map<string, string>((ca.log as any[]).map((m) => [m.cueId, m.role]));
  const selfReply = (ca.log as any[]).filter((m) => m.replyTo && roleOf.get(m.replyTo) === m.role);
  ck("A12 自分の台詞への返し（同じ役の↳）が無い", selfReply.length === 0, `${selfReply.length}件: ${selfReply.map((m) => m.text.slice(0, 16)).join(" / ")}`);
  const meta = new Map<string, any>((ca.log as any[]).map((m) => [m.cueId, m]));
  const pl = (qa.played as any[]).filter((p) => p.audio && !p.error).map((p) => ({ ...p, replyTo: meta.get(p.cueId)?.replyTo, priority: meta.get(p.cueId)?.priority, move: meta.get(p.cueId)?.move }));
  const gaps: string[] = [];
  pl.forEach((m, i) => {
    if (!m.replyTo) return;
    const j = pl.findIndex((x) => x.cueId === m.replyTo);
    if (j < 0) return;
    const between = pl.slice(j + 1, i).filter((x) => !(x.role === "pbp" && !x.replyTo && x.move === "call"));
    const gap = (m.startedAt - pl[j].endedAt) / 1000;
    if (between.length || gap > 6) gaps.push(`${m.text.slice(0, 14)}…（間 ${gap.toFixed(1)}秒・挟まった ${between.length}件）`);
  });
  ck("A14 返しは親の直後（6秒以内・別の話題を挟まない）", gaps.length === 0, gaps.join(" / ") || "0件");
  const bad = (ca.log as any[]).filter((m) => /塔/.test(m.text) || (m.text.match(/ダブルキル/g) ?? []).length > 1);
  ck("A13 言ってはいけない語（塔）と同じ台詞内のダブルキル重複が無い", bad.length === 0, bad.map((m) => m.text).join(" / ") || "0件");
  const roles = new Set((qa.played as any[]).map((p) => p.role));
  ck("A5 実況と解説の両方が話す", roles.has("pbp") && roles.has("color"), [...roles].join(","));
  const stop = (ca.stops as any[]).find((s) => String(s.why).startsWith("replay-exit"));
  const stopEpoch = stop?.epoch ?? Infinity;
  const stale = (qa.played as any[]).filter((p) => p.startedAt > repEndWall + 200 && (byCue.get(p.cueId)?.epoch ?? 0) < stopEpoch);
  if (MAIN) ck("A6 リプレイを出た後に、それより前の音を鳴らさない", !!stop && stale.length === 0 && rep?.ok !== false, `停止 ${stop ? stop.why + " epoch " + stop.epoch : "なし"}、古い音 ${stale.length}件${rep?.ok === false ? `、リプレイが断られた: ${rep.why}` : ""}`);
  // 遅れは「出来事の実況」（返しでも静かな時間の話題でもない call）だけで測る。返しは元の台詞から、話題は今の値から話すので数えない
  // v7 の基準は「交戦の最初の実況」: 直前4秒に別の出来事の実況が無い call だけで測る。続けざまの分は参考（3.5秒以内）
  const calls = (ca.log as any[]).filter((m) => m.pt != null && m.move === "call" && !m.replyTo && !m.topicId).sort((a, b) => a.at - b.at);
  const firsts = calls.filter((m, i) => i === 0 || m.at - calls[i - 1].at >= 4);
  const lagAll = calls.map((m) => m.pt - m.at).sort((a, b) => a - b);
  const lags = firsts.map((m) => m.pt - m.at).sort((a, b) => a - b);
  ck("A7b 続けざまの実況も含めた遅れの最大が3.5秒以内（参考の上限）", (lagAll.at(-1) ?? 0) <= 3.5, `最大 ${(lagAll.at(-1) ?? 0).toFixed(2)}秒（${lagAll.length}件）`);
  const p90 = lags[Math.min(lags.length - 1, Math.floor(lags.length * 0.9))] ?? Infinity;
  const fightCalls = (ca.log as any[]).filter((m) => m.role === "pbp" && m.move === "call" && !m.topicId && m.at >= 1499 && m.at <= 1509);
  if (MAIN) ck("A9 交戦（1500・1503・1506・1508 のキル）を全部言い（3本目以降は1本の台詞にまとめてよい。根拠の通知で数える）、取り返しとダブルキルを言う", new Set(fightCalls.flatMap((m) => m.caster?.referenced_event_ids ?? [])).size >= 4 && fightCalls.some((m) => /返す/.test(m.text)) && fightCalls.some((m) => /ダブルキル/.test(m.text)), `${fightCalls.length}件: ${fightCalls.map((m) => m.text).join(" / ")}`);
  // 検証の始めに模擬試合を流し直す（新しい世代）ので、流し直す前の世代の台詞（読まれずに捨てられる）は重複の数に入れない。今の世代の台詞だけで数える
  const curGen = Math.max(...(ca.log as any[]).map((m) => m.gen ?? 0));
  const currentLog = (ca.log as any[]).filter((m) => (m.gen ?? curGen) === curGen);
  const texts = currentLog.map((m) => m.text);
  const rep2 = texts.filter((x, i) => texts.indexOf(x) !== i);
  const killsSaid = currentLog.filter((m) => /キルは.*ブルー\d+、レッド\d+/.test(m.text)).map((m) => ({ at: m.pt, k: m.text.match(/ブルー\d+、レッド\d+/)![0] }));
  let scoreRepeat = 0; for (let i = 1; i < killsSaid.length; i++) if (killsSaid[i].k === killsSaid[i - 1].k && killsSaid[i].at - killsSaid[i - 1].at < 40) scoreRepeat++;
  ck("A10 同じ文・同じキル数を40秒以内に繰り返さない", rep2.length === 0 && scoreRepeat === 0, `同じ文 ${rep2.length}件・同じキル数 ${scoreRepeat}件`);
  ck("A7 交戦の最初の実況が読み始めるまでの遅れ（90%点）が2.5秒以内", p90 <= 2.5, `中央値 ${lags[Math.floor(lags.length / 2)]?.toFixed(2)}秒・90%点 ${p90.toFixed(2)}秒（${lags.length}件）`);
  const wait = played.map((p) => p.startedAt - p.recvAt).sort((a, b) => a - b);
  ck("A8 受け取ってから鳴るまで（中央値3秒未満）", (wait[Math.floor(wait.length / 2)] ?? 1e9) < 3000, `中央値 ${wait[Math.floor(wait.length / 2)]}ms・最大 ${wait.at(-1)}ms`);
  const bAudio = (qb.played as any[]).filter((p) => p.audio).length + (cb.log as any[]).filter((m) => m.audio).length;
  ck("B1 経路が安全と分からないときは声を1回も出さない（字幕だけ）", bAudio === 0 && (cb.log as any[]).length > 0 && cb.route.state !== "ok", `声 ${bAudio}件・字幕 ${(cb.log as any[]).length}件・経路 ${cb.route.state}（${cb.route.why}）`);
  // 区間 = 模擬試合を流し始めた時刻 t0 から DUR 秒（リプレイの間は除く）。声の秒数は再生の記録（startedAt〜endedAt）から。
  const winA = t0, winB = t0 + DUR * 1000;
  const cut = (a: number, b: number): [number, number][] => { // リプレイの区間を除いて区間内に切り詰める
    a = Math.max(a, winA); b = Math.min(b, winB); if (b <= a) return [];
    if (repStartWall === Infinity || b <= repStartWall || a >= repEndWall) return [[a, b]];
    const r: [number, number][] = []; if (a < repStartWall) r.push([a, repStartWall]); if (b > repEndWall) r.push([repEndWall, b]); return r;
  };
  const spans = (qa.played as any[]).filter((p) => p.audio && !p.error).map((p) => [p.startedAt, p.endedAt] as [number, number]).sort((a, b) => a[0] - b[0]);
  // 二人とも黙る最長の時間: 区間の始め→最初の声、声と声の間、最後の声→区間の終わり。リプレイは数えるが、話している間（リプレイ内の声）は黙りではない
  let maxGap = 0, maxAt = "";
  const merged: [number, number][] = []; for (const [a, b] of spans) { const l = merged.at(-1); if (l && a <= l[1]) l[1] = Math.max(l[1], b); else merged.push([a, b]); }
  let prev = winA; for (const [a, b] of [...merged, [winB, winB] as [number, number]]) { const g = (Math.min(a, winB) - prev) / 1000; if (g > maxGap) { maxGap = g; maxAt = `t0+${((prev - t0) / 1000).toFixed(0)}秒から`; } prev = Math.max(prev, b); }
  const talk = merged.flatMap(([a, b]) => cut(a, b)).reduce((n, [a, b]) => n + (b - a), 0) / 1000;
  const denom = (DUR * 1000 - (repStartWall !== Infinity ? Math.min(repEndWall, winB) - Math.max(repStartWall, winA) : 0)) / 1000;
  const ratio = talk / denom;
  ck("A15 二人とも黙る時間が12秒を超えない", maxGap <= 12, `最長の沈黙 ${maxGap.toFixed(1)}秒（${maxAt}）`);
  ck("A16 話している割合（声の秒数÷区間の秒数・リプレイを除く）が0.6以上", ratio >= 0.6, `${ratio.toFixed(3)}（声 ${talk.toFixed(1)}秒 ÷ 区間 ${denom.toFixed(1)}秒、声の本数 ${spans.length}、声の種類 ${cast0.tts.backend}）`);
  const transcript = played.filter((p) => !p.error && p.playedSec > 0.3).map((p) => `${new Date(p.startedAt).toISOString().slice(11, 22)} ${p.role === "pbp" ? "実況" : "解説"}${byCue.get(p.cueId)?.replyTo ? "↳" : " "} ${p.text}`).join("\n");
  fs.writeFileSync(path.join(out, "transcript.txt"), transcript + "\n");
  console.log("\n" + transcript);
  code = checks.every((c) => c.ok) ? 0 : 1;
} catch (e) { if (code === 0) { code = 2; console.log(String(e)); } }
finally {
  await browser?.close().catch(() => undefined);
  for (const child of servers) child.kill();
  fs.writeFileSync(path.join(out, "run.json"), JSON.stringify({ runId, wall: new Date().toISOString(), command: "npm run verify:cast-seq", exit: code, checks,
    note: "送り手（ブラウザーの再生記録）だけ。OBS Program・Discord 受信・本人の声への近さは数えない" }, null, 1));
  console.log(`\nexit=${code} evidence=${out}`);
  process.exit(code);
}
