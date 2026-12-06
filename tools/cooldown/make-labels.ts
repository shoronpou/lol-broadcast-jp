// 見本の正解ラベル（目視）を labels.json に書く。区間の番号は sampleFiles() の並び（rec1 が 0〜229、rp3 が 230〜249）。
// 目視の根拠: evidence/cooldown/README.md。W・R 以外（Q・E は常に番組のカードで隠れている、D・F は位置未測定）は書かない。
// 書かれていない欄・書かれていない見本の欄は「隠れている → unknown が正解」と数える（欄が見えないときに値を返したら誤り）。
// 使い方: npx tsx tools/cooldown/make-labels.ts
import { writeFileSync } from "node:fs";
import { LABELS_PATH, sampleFiles, type Labels, type Expect } from "./lib.js";

const files = sampleFiles();
const labels: Labels = {};
for (const f of files) labels[f] = { slots: {} };

const cd = (n: number): Expect => ({ state: "cooldown", remaining: n });
const READY: Expect = { state: "ready", remaining: null, note: "金枠・明るい絵（発動できる）" };
const DIM: Expect = { state: "unknown", remaining: null, note: "灰枠・暗い絵・数字なし（未習得）" };
// 見本は「タグ・開始秒・コマ番号」で指す（並びの位置では指さない。見本を足しても番号がずれない）
const name = (tag: string, ss: number, n: number) => {
  const f = `${tag}_s${ss}_${String(n).padStart(3, "0")}.png`;
  if (!labels[f]) throw new Error(`見本が無い: ${f}`);
  return f;
};
function set(tag: string, ss: number, from: number, slot: "W" | "R", vals: Expect[], split: "train" | "test") {
  vals.forEach((e, i) => { labels[name(tag, ss, from + i)].slots[slot] = { ...e, split }; });
}
function setRange(tag: string, ss: number, from: number, to: number, slot: "W" | "R", e: Expect, split: "train" | "test") {
  for (let n = from; n <= to; n++) labels[name(tag, ss, n)].slots[slot] = { ...e, split };
}

// --- rec1（2026-11-24_23-55-49.mkv。2コマ/秒。ss=切り出しの開始秒、番号は 1 始まり）---
// 268〜278 秒（本人の死亡中）: W は 12→0.7 秒のクールダウン（0.5 秒おきに2枚ずつ）。R は未習得（暗い絵）
set("rec1", 268, 1, "W", [12, 11, 11, 10, 10, 9, 9, 8, 8, 7, 7, 6, 6, 5, 5, 4, 4, 3, 3, 2, 2, 0.7].map(cd), "train");
setRange("rec1", 268, 1, 22, "R", DIM, "train");
// 352〜357 秒: W が金枠（発動できる）→ 使って 20 秒のクールダウンへ。R は未習得
setRange("rec1", 352, 2, 4, "W", READY, "test");
set("rec1", 352, 5, "W", [20, 20, 19, 19, 18, 18, 17].map(cd), "test");
setRange("rec1", 352, 2, 11, "R", DIM, "test");
// 528〜533 秒: W は 5→0.4 秒のあと金枠（発動できる）。R は 1:48→1:43（108→103 秒）
set("rec1", 528, 1, "W", [5, 4, 4, 3, 3, 2, 2, 1, 0.4].map(cd), "test");
setRange("rec1", 528, 10, 12, "W", READY, "test");
set("rec1", 528, 1, "R", [108, 108, 107, 107, 106, 106].map(cd), "train"); // 1:48 1:47 1:46（':' の字形を作る）
set("rec1", 528, 7, "R", [105, 105, 104, 104, 103, 103].map(cd), "test");

// --- rp3（Replay_2026-11-25_00-01-10.mkv の 23〜33 秒）---
setRange("rp3", 23, 2, 18, "W", READY, "test");
setRange("rp3", 23, 2, 18, "R", DIM, "test");

writeFileSync(LABELS_PATH, JSON.stringify(labels, null, 1));
const count: Record<string, number> = {};
for (const l of Object.values(labels)) for (const [slot, e] of Object.entries(l.slots)) { const k = `${slot}:${e.state}`; count[k] = (count[k] ?? 0) + 1; }
console.log("labels:", files.length, "files", count);
