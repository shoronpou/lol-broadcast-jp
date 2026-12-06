// 待機画面の「回し方」。試合の合間に流すカードの並びと尺（config/standby-rundown.json）を既定にして、
// 本人の配信で出せるデータがある区間だけを流す。
//
// 待機の時間帯は「層」でできている:
//   frame … 「カウントダウンの枠」。上帯（時計・段階名）／テーマの帯／左列（本日の対戦）／右の大窓（カードが替わる）／下帯。
//   full  … 枠を外した全画面（枠の途中の差し込みと、枠が明けた後の流れ）。
// 1周＝ブロックの並び（枠A → 差し込み → 枠B → 流れ）。本人の配信は試合の合間に何周でも回す。
//
// 規則:
// - データの無い区間・カードは飛ばす。ただし尺は縮めない（同じ尺の、データ不要の区間・カードで埋める）。
// - 同じ中身は、cardRepeatSec より早く繰り返さない。埋め草は中身（variant）を替える。
// - 偽のカウントダウンは出さない（時計の区画は queueClock と現在時刻。standbyview.ts）。
// ここは純粋な判断だけ（時刻と入力から今の画面を返す）。描画は overlay/standby.js、データは standbydata.ts。
import type { StandbyData } from "./standbydata.js";

/** 右の大窓のカード */
export type CardKind =
  | "key"       // 番組のキービジュアル（独自・データ不要）
  | "highlight" // 直前の試合のハイライト（OBS のリプレイバッファーの保存）
  | "recap"     // 直前の試合の要約（勝敗・KDA・CS・時間）
  | "today"     // 今日の本人の戦績
  | "mastery"   // 本人の得意チャンピオン（マスタリー）
  | "rank"      // 本人のランクと LP
  | "champion"  // Data Dragon のチャンピオン紹介（データ不要の埋め草）
  | "patch"     // 今のパッチ番号（Data Dragon）
  | "promo";    // 番組の告知（独自・データ不要）

/** 全画面の区間 */
export type FullKind =
  | "sting"     // 独自のジングル（CSS の動き）
  | "spot"      // チャンピオン紹介の全画面（Data Dragon）
  | "hype"      // 本人の得意チャンピオンの絵を流す煽り
  | "format"    // この番組の流れ（ピック→試合→結果）
  | "desk"      // 独自の AI 実況・解説の席（ここで話す）
  | "schedule"  // 今日の本人の試合一覧
  | "standings"; // ランクと LP の推移

export type Block =
  | { layer: "frame"; cards: { kind: CardKind; dur: number }[] }
  | { layer: "full"; items: { kind: FullKind; dur: number; speech?: boolean }[] };

export interface Rundown {
  blocks: Block[];
  /** 同じ中身のカードが再び出るまでの最短の間隔（秒） */
  cardRepeatSec: number;
}

/** データが無くても出せるカード・区間（埋め草） */
export const CARD_FILL: readonly CardKind[] = ["champion", "promo", "key", "patch"];
export const FULL_FILL: readonly FullKind[] = ["spot", "format", "sting"];

export interface Avail {
  /** 今の世代の OBS のリプレイ保存があるか（ObsReplay.lastFile） */
  highlightClip: boolean;
  /** Data Dragon（パッチ番号とチャンピオンの一覧）が読めたか */
  ddragon: boolean;
  /** マスタリーのうち、Data Dragon でチャンピオンを引けた数（画面に出せる数）。省略時は読めた行数 */
  mastery?: number;
}
const masteryN = (d: StandbyData, a?: Avail) => a?.mastery ?? d.mastery.length;

export function cardHasData(kind: CardKind, d: StandbyData, a: Avail): boolean {
  switch (kind) {
    case "promo": case "key": return true;
    case "champion": case "patch": return a.ddragon;
    case "highlight": return a.highlightClip;
    case "recap": return d.last != null && !d.last.remake;
    case "mastery": return masteryN(d, a) >= 1;
    case "rank": return d.rank != null;
    case "today": return d.today.filter((g) => !g.remake).length > 0;
  }
}

export function fullHasData(kind: FullKind, d: StandbyData, a: Avail): boolean {
  switch (kind) {
    case "sting": case "format": case "desk": return true;
    case "spot": return a.ddragon;
    case "hype": return masteryN(d, a) >= 3;
    case "schedule": return d.today.filter((g) => !g.remake).length > 0;
    case "standings": return d.rank != null;
  }
}

/** 左列（本日の対戦の列）に出すもの。今日の試合が無ければ得意チャンピオン、それも無ければ番組の流れ */
export function leftColumn(d: StandbyData, mastery = d.mastery.length): "today" | "mastery" | "program" {
  if (d.today.some((g) => !g.remake)) return "today";
  if (mastery >= 2) return "mastery";
  return "program";
}

export interface CardSlot { kind: CardKind; start: number; dur: number; fills?: CardKind; variant: number }
export interface FullSlot { kind: FullKind; start: number; dur: number; fills?: FullKind; variant: number; speech: boolean }

export interface StandbyView {
  cycle: number;
  block: number;
  layer: "frame" | "full";
  /** 1周の中の秒 */
  t: number;
  card: CardSlot | null;
  full: FullSlot | null;
}

/** 埋め草の選び方: データがあり、直前と違い、繰り返しの間隔を守れるものを、最も昔に出たものから */
function pickFill<K extends string>(fills: readonly K[], has: (k: K) => boolean, last: Map<string, number>, prev: K | undefined, start: number, minGap: number): K | null {
  const cands = fills.filter((k) => has(k) && k !== prev);
  if (!cands.length) return null;
  const fresh = cands.filter((k) => { const l = last.get(k); return l == null || start - l >= minGap; });
  return (fresh.length ? fresh : cands).slice().sort((a, b) => (last.get(a) ?? -Infinity) - (last.get(b) ?? -Infinity))[0];
}

const blockDur = (b: Block) => (b.layer === "frame" ? b.cards : b.items).reduce((a, s) => a + s.dur, 0);

export class StandbyPlanner {
  private t0 = 0;
  /** 決めたブロック（cycle:block → 区間の列）。過去を保つ（同じ時刻に同じ答え） */
  private planned = new Map<string, (CardSlot | FullSlot)[]>();
  private order: string[] = [];
  private lastCard = new Map<string, number>();
  private lastFull = new Map<string, number>();
  private variants = new Map<string, number>();
  private prevCard: CardKind | undefined;
  private prevFull: FullKind | undefined;
  constructor(readonly rd: Rundown) {}

  get period(): number { return this.rd.blocks.reduce((a, b) => a + blockDur(b), 0); }
  /** 1周の中の各ブロックの始まり（秒） */
  get blockStarts(): number[] { let t = 0; return this.rd.blocks.map((b) => { const s = t; t += blockDur(b); return s; }); }

  reset(t0: number) {
    this.t0 = t0; this.planned.clear(); this.order = []; this.lastCard.clear(); this.lastFull.clear();
    this.prevCard = undefined; this.prevFull = undefined;
  }

  /** 秒 t（reset と同じ時計の秒）の画面。データの有無はブロックの始まりの時点で判断する（区間の途中で消えても最後まで出す） */
  at(t: number, cardHas: (k: CardKind) => boolean, fullHas: (k: FullKind) => boolean): StandbyView {
    const rel = Math.max(0, t - this.t0);
    const P = this.period;
    const cycle = Math.floor(rel / P);
    const inCycle = rel - cycle * P;
    const starts = this.blockStarts;
    let bi = starts.length - 1;
    while (bi > 0 && starts[bi] > inCycle) bi--;
    // 前のブロックを飛ばして計画すると繰り返しの判定が狂うので、まだ決めていない手前のブロックから順に決める
    this.ensure(cycle, bi, cardHas, fullHas);
    const slots = this.planned.get(`${cycle}:${bi}`)!;
    const abs = this.t0 + rel;
    const s = [...slots].reverse().find((x) => x.start <= abs) ?? slots[0];
    const block = this.rd.blocks[bi];
    return { cycle, block: bi, layer: block.layer, t: inCycle, card: block.layer === "frame" ? (s as CardSlot) : null, full: block.layer === "full" ? (s as FullSlot) : null };
  }

  history(): (CardSlot | FullSlot)[] { return this.order.flatMap((k) => this.planned.get(k) ?? []); }
  cardHistory(): CardSlot[] { return this.order.filter((k) => this.rd.blocks[Number(k.split(":")[1])].layer === "frame").flatMap((k) => this.planned.get(k) as CardSlot[]); }
  fullHistory(): FullSlot[] { return this.order.filter((k) => this.rd.blocks[Number(k.split(":")[1])].layer === "full").flatMap((k) => this.planned.get(k) as FullSlot[]); }

  private variant(k: string) { const v = this.variants.get(k) ?? 0; this.variants.set(k, v + 1); return v; }

  private ensure(cycle: number, bi: number, cardHas: (k: CardKind) => boolean, fullHas: (k: FullKind) => boolean) {
    const n = this.rd.blocks.length;
    // 最後に決めたブロックの次から、(cycle, bi) まで順に決める。初回は (cycle, bi) から
    let [c, b] = this.order.length ? this.order[this.order.length - 1].split(":").map(Number) : [cycle, bi - 1];
    while (c < cycle || (c === cycle && b < bi)) {
      b++; if (b >= n) { b = 0; c++; }
      this.planBlock(c, b, cardHas, fullHas);
    }
  }

  private planBlock(cycle: number, bi: number, cardHas: (k: CardKind) => boolean, fullHas: (k: FullKind) => boolean) {
    const key = `${cycle}:${bi}`;
    if (this.planned.has(key)) return;
    let t = this.t0 + cycle * this.period + this.blockStarts[bi];
    const block = this.rd.blocks[bi];
    const out: (CardSlot | FullSlot)[] = [];
    if (block.layer === "frame") {
      for (const s of block.cards) {
        const recent = (k: string) => { const l = this.lastCard.get(k); return l != null && t - l < this.rd.cardRepeatSec; };
        let kind: CardKind = s.kind, fills: CardKind | undefined;
        // データ型のカード（highlight 等）は中身が1つなので、間隔を守れなければ埋め草にする。埋め草は variant で中身を替える
        if (!cardHas(kind) || (!CARD_FILL.includes(kind) && recent(kind)) || kind === this.prevCard) {
          fills = s.kind;
          kind = pickFill(CARD_FILL, cardHas, this.lastCard, this.prevCard, t, this.rd.cardRepeatSec) ?? "promo";
          if (kind === s.kind) fills = undefined;
        }
        this.lastCard.set(kind, t); this.prevCard = kind;
        out.push({ kind, start: t, dur: s.dur, fills, variant: this.variant("card:" + kind) });
        t += s.dur;
      }
    } else {
      for (const [i, s] of block.items.entries()) {
        let kind: FullKind = s.kind, fills: FullKind | undefined;
        if (!fullHas(kind)) {
          fills = s.kind;
          // 直後の区間がそのまま出る種類なら、埋め草にその種類を選ばない（同じ全画面が続けて出ない）
          const next = block.items[i + 1]?.kind;
          const has = (k: FullKind) => fullHas(k) && !(next != null && k === next && fullHas(next));
          kind = pickFill(FULL_FILL, has, this.lastFull, this.prevFull, t, this.period) ?? (next === "format" ? "sting" : "format");
        }
        this.lastFull.set(kind, t); this.prevFull = kind;
        // 実況が話すのは、speech 指定の区間を、元の位置で出したときだけ
        out.push({ kind, start: t, dur: s.dur, fills, variant: this.variant("full:" + kind), speech: !!s.speech && kind === s.kind });
        t += s.dur;
      }
    }
    this.planned.set(key, out); this.order.push(key);
    while (this.order.length > 40) this.planned.delete(this.order.shift()!);
  }
}

/** 上帯の時計。偽のカウントダウンは出さない: マッチング中＝経過（と推定待ち）、承認中＝「マッチが見つかりました」、それ以外＝null（現在時刻を出す） */
export function queueClock(d: StandbyData): { kind: "searching" | "found" | "accepted"; elapsed: number | null; estimate: number | null; readyLeft: number | null } | null {
  const q = d.queue;
  if (!q || q.state === "lobby") return null;
  return { kind: q.state, elapsed: q.elapsed, estimate: q.estimate, readyLeft: q.readyLeft };
}
