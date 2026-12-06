// 見本全体を読ませて、欄ごと・状態ごとの正答を数える。使い方: npx tsx tools/cooldown/eval.ts [--list]
import { readCooldowns, type CdSlot, type CdReading } from "../../src/server/cooldown.js";
import { bandToPixels, loadLabels, sampleFiles, type Expect } from "./lib.js";

export interface Row { file: string; slot: CdSlot; expect: Expect | null; got: CdReading; split: string }
export function evaluate(): Row[] {
  const labels = loadLabels();
  const rows: Row[] = [];
  for (const file of sampleFiles()) {
    const res = readCooldowns(bandToPixels(file));
    // 帯に入る 4 欄（Q W E R）。D・F は帯の外（位置未測定）なので数えない
    for (const slot of ["Q", "W", "E", "R"] as CdSlot[]) {
      const e = labels[file]?.slots[slot] ?? null;
      rows.push({ file, slot, expect: e, got: res.slots[slot], split: e?.split ?? "hidden" });
    }
  }
  return rows;
}
export const expectedOf = (r: Row): Expect => r.expect ?? { state: "unknown", remaining: null, note: "隠れている（番組のカード）" };
export const isCorrect = (r: Row) => { const e = expectedOf(r); return r.got.state === e.state && (e.state !== "cooldown" || r.got.remaining === e.remaining); };

if (process.argv[1]?.endsWith("eval.ts")) {
  const rows = evaluate();
  const group = new Map<string, { n: number; ok: number; wrongNum: number }>();
  for (const r of rows) {
    const e = expectedOf(r);
    const k = `${r.slot} ${e.state}${e.split ? "/" + e.split : "/hidden"}`;
    const g = group.get(k) ?? { n: 0, ok: 0, wrongNum: 0 }; g.n++;
    if (isCorrect(r)) g.ok++;
    if (r.got.state === "cooldown" && (e.state !== "cooldown" || r.got.remaining !== e.remaining)) g.wrongNum++;
    group.set(k, g);
  }
  for (const [k, g] of [...group.entries()].sort()) console.log(k.padEnd(28), `n=${g.n} ok=${g.ok} wrongNumber=${g.wrongNum}`);
  if (process.argv.includes("--list")) for (const r of rows) if (!isCorrect(r)) console.log("MISS", r.file, r.slot, "expect", JSON.stringify(expectedOf(r)), "got", r.got.state, r.got.remaining, r.got.why);
}
