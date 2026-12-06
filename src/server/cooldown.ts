// 本人のスキル欄（Q/W/E/R）とサモナースペル（D/F）のクールダウンを、OBS の GAME_LIVE の画面から読む純粋な部品。
// 入力は 1920x1080 の RGBA（OBS の GetSourceScreenshot で取れる画像）。入出力・時計・ネットワークは持たない。
//
// 規約上の線引き:
//  - 読むのは「本人のゲーム画面の、固定された自分のスキル欄」だけ。注目選手の枠・敵・味方のフレーム・スコアボード・ミニマップの画素は一切読まない
//    （tests/cooldown.test.ts が、欄の外の画素を壊しても結果が変わらないことで確かめる）。
//  - 読めたときだけ値を返す。自信が低いとき・欄が見つからないとき・数字が読めないときは unknown / null（推定しない）。
//
// 見え方の前提（2026-11-25 の実測。game.cfg: 2560x1440・GlobalScale 0.14 を 1920x1080 に縮めた映像）:
//  - 各スキルの絵は外枠 42x42、ピッチ 47px、上端 y=986。Q・W・E・R の x（797・844・891・938）は、素の GAME_LIVE の実機画像（evidence/cooldown/live/、中身のある 2 枚）の枠の線で実測した（evidence/cooldown/calib/）。
//  - D・F（サモナー）の絵は外枠 31x31（上端 y=987）、x=991・1027（ピッチ 36px）。左の絵が D、右の絵が F（キー割り当てを変えていても、左から 1 つ目・2 つ目）。
//  - 枠の色: 発動できる＝金色の枠、クールダウン中・未習得＝灰色の枠。
//  - クールダウン中は絵の中央に白い太字の残り秒数（NumericCooldownFormat=2: 60秒以上は「1:44」、10秒未満の整数は「5」、1秒未満は「0.7」）。
//  - D/F は金枠・数字なし＝ready だけを答える。クールダウン中の数字（小さい絵の字形）は実機の見本が 1 枚も無いので読まない（灰枠は unknown）。
import { CD_GLYPHS, GLYPH_H, GLYPH_W, type GlyphTemplate } from "./cooldown-glyphs.js";

export type CdSlot = "Q" | "W" | "E" | "R" | "D" | "F";
export const CD_SLOTS: CdSlot[] = ["Q", "W", "E", "R", "D", "F"];
export type CdState = "ready" | "cooldown" | "unknown";
export interface CdReading { state: CdState; remaining: number | null; why: string }
export interface CdPixels { width: number; height: number; data: Uint8Array | Buffer | Uint8ClampedArray }
/** size を省くと layout.size。digits=false の欄は数字を読まない（字形の見本が無い欄。灰枠は unknown、金枠・数字なしは ready） */
export interface CdSlotPos { x: number; y: number; size?: number; digits?: boolean }
export interface CdLayout { width: number; height: number; size: number; slots: Partial<Record<CdSlot, CdSlotPos>> }

/** 実測した配置（1920x1080）。Q・W・E・R は 42px の枠（実機 2 枚で測定）、D・F は 31px の枠。 */
export const CD_LAYOUT_1920: CdLayout = {
  width: 1920, height: 1080, size: 42,
  slots: {
    Q: { x: 797, y: 986 }, W: { x: 844, y: 986 }, E: { x: 891, y: 986 }, R: { x: 938, y: 986 },
    D: { x: 991, y: 987, size: 31, digits: false }, F: { x: 1027, y: 987, size: 31, digits: false },
  },
};

// 数字の読み取り範囲（外枠の左上からの相対）。文字は枠の中央、上端から約17〜26px（絵の右上の消費マナ「70」「100」は 3〜12px、除く）
const TEXT_Y0 = 15, TEXT_Y1 = 28; // 14 行
const TEXT_X0 = 3, TEXT_X1 = 39;
const ON_TOPHAT = 0.5;            // 文字らしさ（0..1）がこれ以上の画素がある列を「文字の列」とみなす
const MIN_RUN_PIXELS = 3;
const MAX_RUN_WIDTH = 8;
export const SCORE_MIN = 0.78;
export const MARGIN_MIN = 0.06;

const lum = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;
const px = (p: CdPixels, x: number, y: number): [number, number, number] => {
  const i = (y * p.width + x) * 4; return [p.data[i], p.data[i + 1], p.data[i + 2]];
};

export type FrameKind = "gold" | "neutral" | "none";

// 枠の判定は、4 辺の「線」だけを見る（絵の中身は読まない。絵が青・白・暗いなどどんな色でも変わらない）。
// 各辺の線は 1〜2px。線の画素（内側の 2 列のどちらか）が金色か灰色か、外側（上・左は 2px 外、右は 1px 外、下は 1px 外）より明るいか、を辺ごとに数え、4 辺とも 75% 以上同じ種類なら枠とみなす。
//  金: 明るさ 85 以上・R-B が 35 以上・外側より 25 以上明るい（金の枠は外側に光がにじむので差は小さめ。一様な黄色い面を枠と誤らないための下限）
//  灰: 明るさ 50〜170・R と B の差が 22 以下・外側より 25 以上明るい
const EDGE_RATIO = 0.75;
type EdgeSample = { gold: boolean; neutral: boolean };
function edgeSample(p: CdPixels, ax: number, ay: number, bx: number, by: number, ox: number, oy: number): EdgeSample {
  // 線の画素の候補は内側の 2 画素。どちらか一方が条件を満たせばよい（内側の絵が白・青・暗いなど何色でも、線そのものの画素で判定できる）
  const o = lum(...px(p, ox, oy));
  let gold = false, neutral = false;
  for (const c of [px(p, ax, ay), px(p, bx, by)]) {
    const l = lum(...c);
    if (l >= 85 && c[0] - c[2] >= 35 && l - o >= 25) gold = true;
    if (l >= 50 && l <= 170 && Math.abs(c[0] - c[2]) <= 22 && l - o >= 25) neutral = true;
  }
  return { gold, neutral };
}

/** 4 辺（上・左・右・下）ごとの、金の線・灰の線とみなせた画素の割合 */
export function frameEdges(p: CdPixels, pos: CdSlotPos, size = pos.size ?? 42): { gold: number[]; neutral: number[] } {
  const { x, y } = pos, S = size, e = S - 1;
  const bot0 = Math.round(S * 0.5); // 下の辺は、左下に出るキー文字（Q・W・MB4 など）を避けて右半分だけ見る
  const edges: EdgeSample[][] = [[], [], [], []];
  for (let i = 6; i < S - 6; i++) {
    edges[0].push(edgeSample(p, x + i, y, x + i, y + 1, x + i, y - 2));         // 上
    edges[1].push(edgeSample(p, x, y + i, x + 1, y + i, x - 2, y + i));         // 左
    edges[2].push(edgeSample(p, x + e - 1, y + i, x + e, y + i, x + S, y + i)); // 右（すぐ外。さらに外には隣の欄のキー文字 MB4 が出ることがある）
    if (i >= bot0) edges[3].push(edgeSample(p, x + i, y + e - 1, x + i, y + e, x + i, y + S + 1)); // 下
  }
  const ratio = (k: "gold" | "neutral") => edges.map((es) => es.filter((s) => s[k]).length / es.length);
  return { gold: ratio("gold"), neutral: ratio("neutral") };
}

/** 旧方式（上の 2 行の平均と左の線）。録画の見本（線がにじむ）用。絵の色に左右されやすいので、4 辺の判定が通らないときの補助 */
function frameKindTopRows(p: CdPixels, pos: CdSlotPos, size: number): FrameKind {
  const x0 = pos.x + 4, x1 = pos.x + 30;
  const row = (y: number) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (let x = x0; x < x1; x++) { const [pr, pg, pb] = px(p, x, y); r += pr; g += pg; b += pb; n++; }
    return [r / n, g / n, b / n] as const;
  };
  const top = row(pos.y), second = row(pos.y + 1);
  const lTop = lum(...top), lSecond = lum(...second);
  // 左の縁（金・灰とも x のところが明るい）。枠の線は縮小で 1px ずれることがあるので x と x+1 の明るいほうを見る
  let leftBright = 0, leftN = 0;
  for (let y = pos.y + 8; y < pos.y + size - 8; y++) {
    const [r, g, b] = px(p, pos.x, y), [r1, g1, b1] = px(p, pos.x + 1, y), [ro, go, bo] = px(p, pos.x - 2, y);
    const edge = Math.max(lum(r, g, b), lum(r1, g1, b1));
    if (edge >= 55 && edge - lum(ro, go, bo) > 25) leftBright++; // 灰枠の左の線は 62〜95 まで下がる（実機・青い絵の Q）ので 70 では取りこぼす
    leftN++;
  }
  const leftOk = leftBright / leftN >= 0.8;
  if (lSecond >= 125 && second[0] - second[2] >= 30 && lTop < lSecond && leftOk) return "gold";
  if (lTop >= 60 && lTop <= 160 && Math.abs(top[0] - top[2]) < 25 && lSecond >= 30 && lSecond <= 110 && lTop > lSecond + 15 && leftOk) return "neutral";
  return "none";
}

/** 枠の種類。金＝発動できる、灰＝クールダウン中・未習得。どちらでもなければ none（欄が見えない・覆われている）。4 辺の線で判定し、通らなければ旧方式。 */
export function frameKind(p: CdPixels, pos: CdSlotPos, size = pos.size ?? 42): FrameKind {
  const r = frameEdges(p, pos, size);
  if (r.gold.every((v) => v >= EDGE_RATIO)) return "gold";
  if (r.neutral.every((v) => v >= EDGE_RATIO)) return "neutral";
  return frameKindTopRows(p, pos, size);
}

export interface Glyph { cols: [number, number]; map: Float32Array } // GLYPH_W x GLYPH_H の 0..1

/** 欄の中央帯から、文字らしい列のかたまり（グリフ）を切り出す。幅が 8px を超えるものがあれば null（くっついている・絵の模様） */
export function extractGlyphs(p: CdPixels, pos: CdSlotPos): Glyph[] | null {
  const xa = pos.x + TEXT_X0, xb = pos.x + TEXT_X1, ya = pos.y + TEXT_Y0, yb = pos.y + TEXT_Y1;
  const w = xb - xa, h = yb - ya + 1;
  // 文字は白＋黒の縁取り。絵（灰色の星など）の上では、白の強さだけだと絵と区別できないので、
  // 「まわり（7x7 の平均）より明るい分」で文字らしさを測る。絵の中の平らな明るさは差が小さい
  const R = 3, pw = w + 2 * R, ph = h + 2 * R;
  const m = new Float32Array(pw * ph);
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const sx = Math.min(p.width - 1, Math.max(0, xa - R + x)), sy = Math.min(p.height - 1, Math.max(0, ya - R + y));
    const [r, g, b] = px(p, sx, sy); m[y * pw + x] = Math.min(r, g, b);
  }
  const s = new Float32Array(w * h);
  const colCount = new Int32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) sum += m[(y + R + dy) * pw + (x + R + dx)];
    const v = m[(y + R) * pw + (x + R)], bg = sum / ((2 * R + 1) * (2 * R + 1));
    const top = (v - bg - 30) / 70;
    s[y * w + x] = v >= 120 ? Math.max(0, Math.min(1, top)) : 0; // 暗い画素は文字ではない
    if (s[y * w + x] >= ON_TOPHAT) colCount[x]++;
  }
  const runs: [number, number][] = [];
  let start = -1;
  for (let x = 0; x <= w; x++) {
    const on = x < w && colCount[x] > 0;
    if (on && start < 0) start = x;
    if (!on && start >= 0) { runs.push([start, x - 1]); start = -1; }
  }
  const out: Glyph[] = [];
  for (const [a, b] of runs) {
    let pixels = 0; for (let x = a; x <= b; x++) pixels += colCount[x];
    if (pixels < MIN_RUN_PIXELS) continue; // 1〜2 個の点は雑音
    if (b - a + 1 > MAX_RUN_WIDTH) return null;
    // 重心の列が箱の中央（GLYPH_W/2）に来るように置く（拡大縮小はしない）。最初の列で揃えると薄い縁で 1px ずれて字形が合わないため
    let sw = 0, sx = 0;
    for (let y = 0; y < h; y++) for (let x = Math.max(0, a - 1); x <= Math.min(w - 1, b + 1); x++) { const v = s[y * w + x]; sw += v; sx += v * x; }
    const cx = sw > 0 ? Math.round(sx / sw) : Math.round((a + b) / 2);
    const map = new Float32Array(GLYPH_W * GLYPH_H);
    for (let y = 0; y < GLYPH_H && y < h; y++) for (let k = 0; k < GLYPH_W; k++) {
      const x0 = cx - Math.floor(GLYPH_W / 2) + k;
      if (x0 >= Math.max(0, a - 1) && x0 <= Math.min(w - 1, b + 1)) map[y * GLYPH_W + k] = s[y * w + x0];
    }
    out.push({ cols: [xa + a, xa + b], map });
  }
  return out;
}

function ncc(a: Float32Array, b: Float32Array, dx: number): number {
  // b を dx だけ横にずらして a と比べる（0 平均の正規化相関）
  let sa = 0, sb = 0, n = 0;
  const get = (m: Float32Array, x: number, y: number) => (x < 0 || x >= GLYPH_W ? 0 : m[y * GLYPH_W + x]);
  for (let y = 0; y < GLYPH_H; y++) for (let x = 0; x < GLYPH_W; x++) { sa += a[y * GLYPH_W + x]; sb += get(b, x + dx, y); n++; }
  const ma = sa / n, mb = sb / n;
  let num = 0, da = 0, db = 0;
  for (let y = 0; y < GLYPH_H; y++) for (let x = 0; x < GLYPH_W; x++) {
    const va = a[y * GLYPH_W + x] - ma, vb = get(b, x + dx, y) - mb;
    num += va * vb; da += va * va; db += vb * vb;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

export interface GlyphMatch { ch: string; score: number; margin: number }
/** 1 つのグリフを、持っている字形（0〜9・:・.）と照合する。字形が無い文字は答えに出ない（読めないときは null） */
export function matchGlyph(g: Glyph, glyphs: GlyphTemplate[] = CD_GLYPHS): GlyphMatch | null {
  const best = new Map<string, number>();
  for (const t of glyphs) {
    let sc = -1;
    for (const dx of [-1, 0, 1]) sc = Math.max(sc, ncc(g.map, t.map, dx));
    if (sc > (best.get(t.ch) ?? -1)) best.set(t.ch, sc);
  }
  const ranked = [...best.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return null;
  const [ch, score] = ranked[0];
  const margin = ranked.length > 1 ? score - ranked[1][1] : score;
  if (score < SCORE_MIN || margin < MARGIN_MIN) return null;
  return { ch, score, margin };
}

/** 読めた文字列を秒へ。「1:44」「12」「5」「0.7」だけを受け付ける（それ以外は null） */
export function parseCooldownText(t: string): number | null {
  let m = /^([1-9])\d?$/.exec(t); // 1〜99
  if (m) return Number(t);
  m = /^(\d{1,2}):([0-5]\d)$/.exec(t); // 1:44（1〜9分台）
  if (m && Number(m[1]) >= 1) return Number(m[1]) * 60 + Number(m[2]);
  m = /^0\.([1-9])$/.exec(t);
  if (m) return Number(t);
  return null;
}

export function readCellText(p: CdPixels, pos: CdSlotPos, glyphs: GlyphTemplate[] = CD_GLYPHS): { text: string | null; why: string } {
  const gs = extractGlyphs(p, pos);
  if (gs == null) return { text: null, why: "文字がくっついている・模様" };
  if (gs.length === 0) return { text: null, why: "数字なし" };
  if (gs.length > 4) return { text: null, why: "文字が多すぎる" };
  // 中央付近にある（欄の中心 ±9px）
  const mid = (gs[0].cols[0] + gs[gs.length - 1].cols[1]) / 2, cx = pos.x + 21;
  if (Math.abs(mid - cx) > 9) return { text: null, why: "文字が欄の中央にない" };
  let text = "";
  for (const g of gs) { const m = matchGlyph(g, glyphs); if (!m) return { text: null, why: "字形が合わない" }; text += m.ch; }
  return { text, why: "ok" };
}

const ALIGN: [number, number][] = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]];
const U = (why: string): CdReading => ({ state: "unknown", remaining: null, why });

/** 1 つの欄を読む。枠が見えない・数字が読めない・金枠と数字の矛盾は unknown */
export function readSlot(p: CdPixels, pos: CdSlotPos | undefined, defSize = 42, glyphs: GlyphTemplate[] = CD_GLYPHS): CdReading {
  if (!pos) return U("位置が未測定");
  const size = pos.size ?? defSize;
  if (pos.x < 3 || pos.y < 3 || pos.x + size >= p.width || pos.y + size >= p.height) return U("画面の外");
  // 縮小の違いで 1px ずれても読めるよう、枠が見つかる位置を ±1px で探す（見つからなければ覆いか別の画面）
  let frame: FrameKind = "none";
  // 録画（再圧縮・再縮小）では枠が 1px 大きく出るので、枠の大きさも size と size+1 の両方を試す（実機の素の画像は size）
  search: for (const ds of [0, 1]) for (const [dx, dy] of ALIGN) {
    const q = { ...pos, x: pos.x + dx, y: pos.y + dy };
    if (q.x < 3 || q.y < 3 || q.x + size + ds >= p.width || q.y + size + ds >= p.height) continue;
    const k = frameKind(p, q, size + ds);
    if (k !== "none") { frame = k; pos = q; break search; }
  }
  if (frame === "none") return U(pos.digits === false ? "枠が見えない（覆い・別の画面・暗い灰枠）" : "枠が見えない（覆い・別の画面）");
  if (pos.digits === false) {
    // 数字の字形の見本が無い欄（D・F）。金枠＝ready だけを答え、灰枠は数字の有無を問わず unknown（読めたふりをしない）
    return frame === "gold" ? { state: "ready", remaining: null, why: "金枠（数字は読まない欄）" } : U("灰枠（数字の字形が未測定の欄）");
  }
  const { text, why } = readCellText(p, pos, glyphs);
  if (text != null) {
    const sec = parseCooldownText(text);
    if (sec == null) return U(`数字の形が合わない「${text}」`);
    if (frame === "gold") return U("金枠なのに数字（チャージ式など）");
    return { state: "cooldown", remaining: sec, why: `数字「${text}」` };
  }
  if (frame === "gold") return { state: "ready", remaining: null, why: "金枠・数字なし" };
  return U(`灰枠で数字なし（未習得・マナ不足・読めない）: ${why}`);
}

export interface CdResult { ok: boolean; slots: Record<CdSlot, CdReading> }

/** 1920x1080 の RGBA から 6 つの欄を読む。大きさが違う画像は全部 unknown（OBS に 1920x1080 を指定して撮る） */
export function readCooldowns(p: CdPixels, layout: CdLayout = CD_LAYOUT_1920, glyphs: GlyphTemplate[] = CD_GLYPHS): CdResult {
  const slots = {} as Record<CdSlot, CdReading>;
  if (p.width !== layout.width || p.height !== layout.height) {
    for (const s of CD_SLOTS) slots[s] = U(`画像が ${layout.width}x${layout.height} でない`);
    return { ok: false, slots };
  }
  let any = false;
  for (const s of CD_SLOTS) { slots[s] = readSlot(p, layout.slots[s], layout.size, glyphs); if (slots[s].state !== "unknown") any = true; }
  return { ok: any, slots };
}

/** 読み取りの結果を、枠に渡す形（hud.js の FocusSkill.state / remaining）へ。cooldown 以外は remaining を渡さない */
export function toFocusPatch(r: CdReading): { state: "cooldown" | "ready" | null; remaining: number | null } {
  if (r.state === "cooldown") return { state: "cooldown", remaining: r.remaining };
  if (r.state === "ready") return { state: "ready", remaining: null };
  return { state: null, remaining: null };
}
