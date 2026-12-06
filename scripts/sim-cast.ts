// 使い方: npx tsx scripts/sim-cast.ts --start=580 [--dur=95] [--replay=1534] [--duo=1（BroadcastDuo の見張りも通す）]
// 台詞の時刻つき一覧、最長の沈黙、話している割合を出す（実時間を待たない。声の長さは Irodori と同じ式の見積もり）。本番の確認は npm run verify:cast-seq。
import { simulate } from "./castsim.js";
const arg = (k: string, d: number) => Number(process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1] ?? d);
const r = simulate({ start: arg("start", 1470), dur: arg("dur", 95), replay: arg("replay", 0), duo: arg("duo", 0) === 1 });
for (const p of r.played) console.log(`${(p.start - r.start).toFixed(1).padStart(5)}s ${p.l.role === "pbp" ? "実況" : "解説"}${p.l.replyTo ? "↳" : " "} p${p.l.priority} ${p.l.text}`);
console.log(`最長の沈黙 ${r.maxGap.toFixed(1)}秒（${r.maxGapAt.toFixed(0)}秒から）／話している割合 ${r.ratio.toFixed(3)}／声 ${r.talk.toFixed(1)}秒／${r.played.length}本`);
