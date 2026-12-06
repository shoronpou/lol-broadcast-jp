// 学習用（split=train）の見本から、数字の字形（0〜9・:・.）を切り出して src/server/cooldown-glyphs.ts を作る。
// 学習に使うのは目視ラベルで残り秒数が分かっている欄だけ。切り出したかたまりの数が文字数と合わない欄は使わない（報告に出す）。
// 平均にせず、見本の字形をそのまま持つ（絵の上と暗い背景の上で字形の見え方が違うため）。同じ字形はまとめる。
// 使い方: npx tsx tools/cooldown/build-templates.ts
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CD_LAYOUT_1920, extractGlyphs, type CdSlot } from "../../src/server/cooldown.js";
import { GLYPH_H, GLYPH_W } from "../../src/server/cooldown-glyphs.js";
import { bandToPixels, fmtCooldown, loadLabels } from "./lib.js";

const labels = loadLabels();
const ex: { ch: string; map: Float32Array; from: string }[] = [];
let used = 0, skipped = 0;
const skippedList: string[] = [];
for (const [file, l] of Object.entries(labels)) {
  const p = bandToPixels(file);
  for (const [slot, e] of Object.entries(l.slots) as [CdSlot, { state: string; remaining: number | null; split?: string }][]) {
    if (e.split !== "train" || e.state !== "cooldown" || e.remaining == null) continue;
    const text = fmtCooldown(e.remaining);
    const gs = extractGlyphs(p, CD_LAYOUT_1920.slots[slot]!);
    if (!gs || gs.length !== text.length) { skipped++; skippedList.push(`${file}:${slot}:${text}:got${gs?.length ?? "null"}`); continue; }
    used++;
    gs.forEach((g, i) => ex.push({ ch: text[i], map: g.map, from: `${file}:${slot}` }));
  }
}
const uniq: typeof ex = [];
for (const e of ex) if (!uniq.some((u) => u.ch === e.ch && u.map.every((v, i) => Math.abs(v - e.map[i]) < 0.02))) uniq.push(e);
uniq.sort((a, b) => a.ch.localeCompare(b.ch));
const body = uniq.map((t) => `  { ch: ${JSON.stringify(t.ch)}, n: 1, map: Float32Array.from([${Array.from(t.map, (v) => Math.round(v * 100) / 100).join(",")}]) },`).join("\n");
const chars = [...new Set(uniq.map((u) => u.ch))];
const count = (c: string) => uniq.filter((u) => u.ch === c).length;
const out = [
  `// 生成物（tools/cooldown/build-templates.ts）。手で編集しない。学習: split=train の見本の字形をそのまま（${uniq.length} 個）。`,
  `export const GLYPH_W = ${GLYPH_W};`,
  `export const GLYPH_H = ${GLYPH_H};`,
  `export interface GlyphTemplate { ch: string; map: Float32Array; n: number }`,
  `export const CD_GLYPHS: GlyphTemplate[] = [`,
  body,
  `];`, ``,
].join("\n");
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "server", "cooldown-glyphs.ts"), out);
console.log("used", used, "skipped", skipped, "exemplars", uniq.length, chars.map((c) => `${c}x${count(c)}`).join(" "));
if (skippedList.length) console.log("skipped:", skippedList.slice(0, 30).join("\n  "));
