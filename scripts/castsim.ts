// 実況の台詞を、実時間を待たずに模擬試合で流す（開発用・単体テスト用）。声は合成せず、Irodori と同じ長さの式で読み終わりを見積もる。
// main.ts と同じ順序（model.build → director → Commentator → CueQueue、割り込みあり）で動かす。
import { loadDDragon } from "../src/server/ddragon.js";
import { GameModel } from "../src/server/model.js";
import { Director } from "../src/server/director.js";
import { FixtureGame, FX_EVENTS } from "../src/server/fixture.js";
import { Commentator, CueQueue, type CueLine } from "../src/server/commentary.js";
import { hypeOf, irodoriSeconds, IRODORI_VOICES } from "../src/server/irodori.js";
import { BroadcastDuo } from "../lol-caster-agent/src/broadcast.js";

export interface SimPlayed { start: number; end: number; l: CueLine }
export interface SimResult { played: SimPlayed[]; maxGap: number; maxGapAt: number; talk: number; ratio: number; start: number; dur: number }

/** start 秒から dur 秒を流す。replay を指定すると、そのゲーム時刻から8秒リプレイにする（終わったら main と同じく待ちを捨てる）。
 *  duo: true で main.ts と同じく BroadcastDuo（静かな時間の見張り・割り込みの引き継ぎ）も通す。既定は従来どおり Commentator と CueQueue だけ */
export function simulate(o: { start: number; dur?: number; replay?: number; replayLen?: number; duo?: boolean }): SimResult {
  const START = o.start, DUR = o.dur ?? 95, REPLAY = o.replay ?? 0, REPLAY_LEN = o.replayLen ?? 8;
  let mono = 0;
  const model = new GameModel(loadDDragon(), () => mono);
  const director = new Director(() => mono);
  const fx = new FixtureGame({ spectator: true, activeName: null });
  model.newGeneration("sim"); model.mode = "spectator"; model.layout = "broadcast";
  director.input({ t: "newGeneration" }, null); director.sources = { replay: true, ally: true };
  const cm = new Commentator(), q = new CueQueue();
  const duo = o.duo ? new BroadcastDuo() : null;
  if (duo) duo.reset(START);
  let lastEventCount = FX_EVENTS.filter((e) => e[0] <= START).length;
  const played: SimPlayed[] = [];
  let busy = -1, last: CueLine | null = null, replayOn = false;
  for (let t = START; t <= START + DUR; t += 0.25) {
    mono = (t - START) * 1000;
    for (const f of fx.frames(t, mono)) { f.gameTimeHi = t; model.ingest(f); }
    if (REPLAY && !replayOn && t >= REPLAY && t < REPLAY + 0.3) { director.input({ t: "op", cmd: "replay", arg: { gameTime: 1498, durationSec: 15 } }, t); replayOn = true; }
    if (replayOn && t >= REPLAY + REPLAY_LEN) { director.input({ t: "op", cmd: "replay-end" }, t); replayOn = false; q.clear(); busy = -1; duo?.reset(t); }
    const evs = FX_EVENTS.filter((e) => e[0] <= t);
    for (const e of evs.slice(lastEventCount)) {
      if (e[1] === "ChampionKill") director.input({ t: "kill", gameTime: e[0] }, t);
      if (["BaronKill", "DragonKill"].includes(e[1])) director.input({ t: "objective", gameTime: e[0] }, t);
    }
    lastEventCount = evs.length;
    director.input({ t: "video", ok: true }, t);
    director.tick(t);
    const st = model.build(t, director.scene, mono);
    const obs = cm.observe(st, model.lastNotices, t);
    if (process.env.SIMDBG) for (const l of obs) console.log("  +", t.toFixed(2), l.id, l.priority, l.text);
    q.push(duo ? duo.observe(st, model.lastNotices, t, obs) : obs);
    const np = played.at(-1);
    if (np && t >= np.start && t < np.end && q.shouldInterrupt(t, model.generation, np.l.priority, (t - np.start) * 1000, np.l.role)) { np.end = t; busy = (t + 0.18) * 1000; q.busyUntilMono = busy; } // main.ts と共通の割り込み条件
    if (t * 1000 >= busy) {
      let l: CueLine | null | undefined = q.next(t, model.generation, t * 1000);
      if (!l && duo) l = duo.idle(t, 0); // main.ts と同じ: 順番待ちが空のときだけ見張りが話題を出す
      if (l) {
        const sec = irodoriSeconds(l.speech ?? l.text, IRODORI_VOICES[l.role].hype[hypeOf(l.priority)].rate);
        const start = t + 0.5; // 合成の待ち
        played.push({ start, end: start + sec, l });
        duo?.played(l as any, start + sec);
        const gap = last && last.role !== l.role ? 0.35 : 0.15; last = l;
        q.busyUntilMono = (start + sec + gap) * 1000; busy = q.busyUntilMono;
      }
    }
  }
  const t0 = START;
  let prev = t0, maxGap = 0, at = 0, talk = 0;
  for (const p of played) { const s = Math.max(p.start, t0), e = Math.min(p.end, t0 + DUR); if (s - prev > maxGap) { maxGap = s - prev; at = prev - t0; } talk += Math.max(0, e - s); prev = Math.max(prev, p.end); }
  if (t0 + DUR - prev > maxGap) { maxGap = t0 + DUR - prev; at = prev - t0; }
  const rp = REPLAY ? Math.min(REPLAY_LEN, START + DUR - REPLAY) : 0;
  return { played, maxGap, maxGapAt: at, talk, ratio: talk / (DUR - rp), start: START, dur: DUR };
}
