// バン・ピック・確定・入場までの状態機械（I/O なし。仕様 v8 の H4）。
// 画面へ出すのは publicView() だけ。通常戦では敵の未確定（hover）を出さない。
import type { DDragon } from "./ddragon.js";

export type Side = "blue" | "red";
export type Phase = "IDLE" | "INTRO" | "BAN_1" | "PICK_1" | "BAN_2" | "PICK_2" | "FINAL" | "LOADING" | "LIVE";
export type Role = "TOP" | "JUNGLE" | "MID" | "BOT" | "SUPPORT";
export type ModeId = "tournament" | "custom" | "normal";
export const ROLES: Role[] = ["TOP", "JUNGLE", "MID", "BOT", "SUPPORT"];
export const SIDES: Side[] = ["blue", "red"];
const ROLE_JA: Record<Role, string> = { TOP: "トップ", JUNGLE: "ジャングル", MID: "ミッド", BOT: "ボット", SUPPORT: "サポート" };

// ---- 順番の設定表（B=青 R=赤）。ほかのモードはここへ足す ----
export interface ModeConfig {
  label: string;
  sequence: { phase: "BAN_1" | "PICK_1" | "BAN_2" | "PICK_2"; kind: "ban" | "pick"; order: string }[];
  /** 自分（ownSide）以外の未確定を見せるか。通常戦は false */
  showEnemyHover: boolean;
}
const TOURNAMENT_SEQ: ModeConfig["sequence"] = [
  { phase: "BAN_1", kind: "ban", order: "B R B R B R" },
  { phase: "PICK_1", kind: "pick", order: "B R R B B R" },
  { phase: "BAN_2", kind: "ban", order: "R B R B" },
  { phase: "PICK_2", kind: "pick", order: "R B B R" },
];
export const MODE_TABLE: Record<ModeId, ModeConfig> = {
  tournament: { label: "大会形式", sequence: TOURNAMENT_SEQ, showEnemyHover: true },
  custom: { label: "カスタム", sequence: TOURNAMENT_SEQ, showEnemyHover: true },
  normal: { label: "通常戦", sequence: TOURNAMENT_SEQ, showEnemyHover: false },
};

export interface Turn { id: number; phase: "BAN_1" | "PICK_1" | "BAN_2" | "PICK_2"; side: Side; kind: "ban" | "pick"; idx: number; label: string }
export function buildTurns(mode: ModeId): Turn[] {
  const turns: Turn[] = [];
  const cnt = { ban: { blue: 0, red: 0 }, pick: { blue: 0, red: 0 } };
  for (const seg of MODE_TABLE[mode].sequence) {
    for (const c of seg.order.split(/\s+/)) {
      const side: Side = c === "B" ? "blue" : "red";
      const idx = cnt[seg.kind][side]++;
      turns.push({ id: turns.length, phase: seg.phase, side, kind: seg.kind, idx, label: `${c}${idx + 1}` });
    }
  }
  return turns;
}

export interface TeamInfo { name: string; tag?: string; players?: string[] }
export interface Slot { key: string | null; hover: string | null; pass: boolean; pending: boolean; role: Role | null }
interface Core {
  mode: ModeId; ownSide: Side; gameNo: number; phase: Phase; turnId: number | null; deadlineMonotonic: number | null;
  seriesScore: { blue: number; red: number }; teams: Record<Side, TeamInfo>;
  bans: Record<Side, Slot[]>; picks: Record<Side, Slot[]>; assign: Record<Side, number[]>; visibleAt: number;
}

export type Cmd =
  | { cmd: "start"; mode: ModeId; teams?: Partial<Record<Side, TeamInfo>>; gameNo?: number; seriesScore?: { blue: number; red: number }; ownSide?: Side }
  | { cmd: "hover"; side: Side; champ: string | null }
  | { cmd: "lock"; side: Side; champ?: string }
  | { cmd: "ban"; side: Side; champ: string | null }
  | { cmd: "undo" } | { cmd: "skip" } | { cmd: "next" } | { cmd: "reset" }
  | { cmd: "swap"; side: Side; a: number; b?: number }
  | { cmd: "setRole"; side: Side; slot: number; role: Role | null }
  | { cmd: "deadline"; sec: number | null }
  /** 外部（LCU の champ-select）が持つ確定済みのバン・ピックを丸ごと反映する。手番の順序は問わない（ランクのバンは同時）。null はバンなし。 */
  | { cmd: "snapshot"; bans: Record<Side, (string | null)[]>; picks: Record<Side, string[]>; noBans?: boolean };
export type CmdMeta = { commandId?: string; expectedRevision?: number; generation?: number };
export type ApplyResult = { ok: true; revision: number; generation: number; dup?: boolean; noop?: boolean } | { ok: false; why: string };

export interface ChampView { key: string; name: string; en: string; img: string; loading: string }
export interface SlotView {
  state: "empty" | "hover" | "locked" | "pass" | "swapPending";
  active: boolean; champ: ChampView | null; label: string; role: Role | null; roleJa: string | null; player: string | null;
}
export interface DraftView {
  generation: number; revision: number; draftId: string; mode: ModeId; modeLabel: string; phase: Phase; phaseJa: string;
  turn: { id: number; side: Side; sideName: string; kind: "ban" | "pick"; label: string; text: string } | null;
  turnText: string; remainingSec: number | null; holdMs: number; phaseAgeMs: number;
  game: { no: number; seriesScore: { blue: number; red: number }; patch: string };
  teams: Record<Side, TeamInfo>;
  bans: Record<Side, SlotView[]>; picks: Record<Side, SlotView[]>;
  timeline: { id: number; side: Side; kind: "ban" | "pick"; phase: Phase; label: string; state: "done" | "active" | "todo" }[];
  summary: { bansDone: number; bansTotal: number; picksLocked: Record<Side, number>; picksTotal: number; bansRemaining: number; picksRemaining: number; text: string };
}

const PHASE_JA: Record<Phase, string> = { IDLE: "待機", INTRO: "紹介", BAN_1: "バン 1回目", PICK_1: "ピック 1回目", BAN_2: "バン 2回目", PICK_2: "ピック 2回目", FINAL: "最終確認", LOADING: "ロード", LIVE: "ゲーム中" };
const emptySlot = (): Slot => ({ key: null, hover: null, pass: false, pending: false, role: null });
const five = () => Array.from({ length: 5 }, emptySlot);

export const FINAL_HOLD_MS = 2500;

export class DraftController {
  private generation = 0; private revision = 0; private core: Core;
  private turns: Turn[] = []; private undoStack: Core[] = [];
  private subs = new Set<(v: DraftView) => void>();
  private seen = new Map<string, ApplyResult>();
  private cache = new Map<string, ChampView | null>();

  constructor(private dd: Pick<DDragon, "champByName" | "version">, private now: () => number = () => performance.now()) {
    this.core = this.blank("tournament");
  }

  private blank(mode: ModeId, prev?: Core): Core {
    return {
      mode, ownSide: prev?.ownSide ?? "blue", gameNo: prev?.gameNo ?? 1, phase: "IDLE", turnId: null, deadlineMonotonic: null,
      seriesScore: prev?.seriesScore ?? { blue: 0, red: 0 },
      teams: prev?.teams ?? { blue: { name: "青チーム", tag: "BLU" }, red: { name: "赤チーム", tag: "RED" } },
      bans: { blue: five(), red: five() }, picks: { blue: five(), red: five() },
      assign: { blue: [0, 1, 2, 3, 4], red: [0, 1, 2, 3, 4] }, visibleAt: this.now(),
    };
  }

  onChange(cb: (v: DraftView) => void): () => void { this.subs.add(cb); return () => { this.subs.delete(cb); }; }

  private champ(name: unknown): ChampView | null {
    if (typeof name !== "string" || !name || name.length > 40) return null;
    if (this.cache.has(name)) return this.cache.get(name)!;
    const c = this.dd.champByName(name);
    const v = c ? { key: c.key, name: c.name, en: c.en, img: c.img, loading: c.loading } : null;
    this.cache.set(name, v);
    return v;
  }

  private used(): Set<string> {
    const s = new Set<string>();
    for (const side of SIDES) {
      for (const b of this.core.bans[side]) if (b.key) s.add(b.key);
      for (const p of this.core.picks[side]) if (p.key) s.add(p.key);
    }
    return s;
  }
  private turn(): Turn | null { return this.core.turnId == null ? null : this.turns[this.core.turnId] ?? null; }
  private slotOf(t: Turn): Slot { return (t.kind === "ban" ? this.core.bans : this.core.picks)[t.side][t.idx]; }
  private sideName(s: Side) { return this.core.teams[s].name; }

  /** 状態の全体（テストと診断用。画面へは publicView を使う） */
  getState() {
    const c = structuredClone(this.core);
    const confirms = {} as Record<Side, { bans: number; picks: number }>;
    for (const s of SIDES) confirms[s] = { bans: c.bans[s].filter((b) => b.key || b.pass).length, picks: c.picks[s].filter((p) => p.key).length };
    return {
      generation: this.generation, revision: this.revision, draftId: `g${c.gameNo}-gen${this.generation}`, mode: c.mode, phase: c.phase,
      turnId: c.turnId, activeSide: this.turn()?.side ?? null, deadlineMonotonic: c.deadlineMonotonic, seriesScore: c.seriesScore,
      patch: this.dd.version, teams: c.teams, bans: c.bans, picks: c.picks, assign: c.assign, confirms, visibleAt: c.visibleAt,
    };
  }

  // ---------------------------------------------------------------- 操作
  apply(input: Cmd & CmdMeta): ApplyResult {
    // start / reset は新しい generation を始める操作なので commandId では重複扱いにしない（再送の防止は generation で行う）。
    // 同じ台本を同じ controller で流し直しても進むように、履歴もここで捨てる。成功した結果だけを覚える（断られた操作は直して再送できる）。
    const fresh = !!input && typeof input === "object" && ((input as any).cmd === "start" || (input as any).cmd === "reset");
    const id = input && typeof input === "object" && !fresh ? (input as CmdMeta).commandId : undefined;
    if (id != null && this.seen.has(String(id))) { const r = this.seen.get(String(id))!; return r.ok ? { ...r, dup: true } : r; }
    const done = (r: ApplyResult) => { if (id != null && r.ok) { this.seen.set(String(id), r); if (this.seen.size > 500) this.seen.delete(this.seen.keys().next().value!); } return r; };
    if (!input || typeof input !== "object" || typeof (input as any).cmd !== "string") return { ok: false, why: "操作の形式が不正です（cmd が必要）" };
    if (input.generation != null && input.generation !== this.generation) return done({ ok: false, why: `古い generation の操作です（現在 ${this.generation}、受信 ${input.generation}）` });
    if (input.expectedRevision != null && input.expectedRevision !== this.revision) return done({ ok: false, why: `古い revision の操作です（現在 ${this.revision}、受信 ${input.expectedRevision}）` });
    const r = this.exec(input);
    if (r === "noop") return done({ ok: true, revision: this.revision, generation: this.generation, noop: true });
    if (typeof r === "string") return done({ ok: false, why: r });
    this.revision++;
    if (fresh) this.seen.clear();
    const out = done({ ok: true, revision: this.revision, generation: this.generation });
    const view = this.publicView();
    for (const cb of [...this.subs]) { try { cb(view); } catch { /* 購読側の失敗で状態機械を止めない */ } }
    return out;
  }

  /** 失敗は理由の文字列、変化なしは "noop"、成功は null */
  private exec(c: Cmd): string | null | "noop" {
    const k = this.core;
    const side = (c as any).side as Side | undefined;
    const needSide = () => (side === "blue" || side === "red" ? null : "side は blue か red です");
    switch (c.cmd) {
      case "start": {
        if (!(c.mode in MODE_TABLE)) return `知らないモードです: ${String(c.mode)}`;
        const own = c.ownSide ?? "blue";
        if (own !== "blue" && own !== "red") return "ownSide は blue か red です";
        const n = this.blank(c.mode, undefined);
        n.ownSide = own; n.phase = "INTRO";
        n.gameNo = Number.isInteger(c.gameNo) && c.gameNo! > 0 ? c.gameNo! : 1;
        const sc = c.seriesScore;
        n.seriesScore = sc && Number.isInteger(sc.blue) && Number.isInteger(sc.red) ? { blue: sc.blue, red: sc.red } : { blue: 0, red: 0 };
        for (const s of SIDES) { const t = c.teams?.[s]; if (t) n.teams[s] = { name: String(t.name ?? n.teams[s].name).slice(0, 24), tag: t.tag ? String(t.tag).slice(0, 5) : undefined, players: Array.isArray(t.players) ? t.players.slice(0, 5).map((x) => String(x).slice(0, 20)) : undefined }; }
        this.generation++; this.undoStack = []; this.core = n; this.turns = buildTurns(c.mode);
        return null;
      }
      case "reset": {
        const prev = this.core;
        this.generation++; this.undoStack = [];
        const n = this.blank(prev.mode, prev);
        n.ownSide = prev.ownSide;
        if (prev.phase !== "IDLE") n.phase = "INTRO";
        this.core = n; this.turns = prev.phase !== "IDLE" ? buildTurns(prev.mode) : [];
        return null;
      }
      case "hover": {
        const e = needSide(); if (e) return e;
        const t = this.turn(); if (!t) return "バン・ピックの最中ではありません";
        if (side !== t.side) return `いまは${this.sideName(t.side)}の手番です（相手の手番では仮選択できません）`;
        const slot = this.slotOf(t);
        if (c.champ == null) { if (slot.hover == null) return "noop"; slot.hover = null; return null; }
        const ch = this.champ(c.champ); if (!ch) return `知らないチャンピオンです: ${String(c.champ).slice(0, 20)}`;
        if (this.used().has(ch.key)) return `${ch.name}はすでにバンまたはピックされています`;
        if (slot.hover === ch.key) return "noop";
        slot.hover = ch.key; return null;
      }
      case "lock": case "ban": {
        const e = needSide(); if (e) return e;
        const t = this.turn(); if (!t) return "バン・ピックの最中ではありません";
        if (side !== t.side) return `いまは${this.sideName(t.side)}の手番です（相手の手番では確定できません）`;
        const slot = this.slotOf(t);
        if (c.cmd === "ban") {
          if (t.kind !== "ban") return "いまはバンの手番ではありません（ピックの手番です）";
          if (c.champ === null) { this.snap(); slot.pass = true; slot.hover = null; this.advance(); return null; }
        }
        const name = c.champ;
        const key = name != null ? this.champ(name)?.key : slot.hover;
        if (name != null && !key) return `知らないチャンピオンです: ${String(name).slice(0, 20)}`;
        if (!key) return "仮選択もチャンピオン指定もありません";
        if (this.used().has(key)) return `${this.champ(key)?.name ?? key}はすでにバンまたはピックされています`;
        this.snap(); slot.key = key; slot.hover = null; this.advance(); return null;
      }
      case "skip": {
        const t = this.turn(); if (!t) return "バン・ピックの最中ではありません";
        this.snap(); this.slotOf(t).hover = null; this.advance(); return null;
      }
      case "undo": {
        const prev = this.undoStack.pop(); if (!prev) return "戻せる操作がありません";
        this.core = prev; return null;
      }
      case "deadline": {
        if (!this.turn()) return "締切は手番の最中にだけ設定できます";
        if (c.sec == null) { if (k.deadlineMonotonic == null) return "noop"; k.deadlineMonotonic = null; return null; }
        if (typeof c.sec !== "number" || !Number.isFinite(c.sec) || c.sec <= 0 || c.sec > 600) return "締切は 0 より大きく 600 秒以下で指定します";
        k.deadlineMonotonic = this.now() + c.sec * 1000; return null;
      }
      case "next": {
        if (k.phase === "INTRO") { this.snap(); this.enter(0); return null; }
        if (k.phase === "FINAL") { this.snap(); k.phase = "LOADING"; k.visibleAt = this.now(); return null; }
        if (k.phase === "LOADING") { this.snap(); k.phase = "LIVE"; k.visibleAt = this.now(); return null; }
        return k.phase === "LIVE" ? "すでにゲーム中です" : k.phase === "IDLE" ? "先に start が必要です" : "バン・ピックの最中です（skip か確定で進めます）";
      }
      case "swap": {
        const e = needSide(); if (e) return e;
        if (k.phase !== "FINAL" && k.phase !== "LOADING") return "交換は最終確認（FINAL）の間だけできます";
        const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < 5;
        if (!ok(c.a)) return "a は 0〜4 の枠番号です";
        const as = k.assign[side!];
        if (c.b === undefined) { const p = k.picks[side!][as[c.a]]; this.snap(); p.pending = !p.pending; return null; }
        if (!ok(c.b) || c.a === c.b) return "a と b は異なる 0〜4 の枠番号です";
        this.snap();
        [as[c.a], as[c.b]] = [as[c.b], as[c.a]];
        for (const i of as) k.picks[side!][i].pending = false;
        return null;
      }
      case "setRole": {
        const e = needSide(); if (e) return e;
        if (!this.turns.length || k.phase === "IDLE" || k.phase === "INTRO" || k.phase === "BAN_1" || k.phase === "BAN_2") return "ロールはピックの後で設定します";
        if (!Number.isInteger(c.slot) || c.slot < 0 || c.slot > 4) return "slot は 0〜4 の枠番号です";
        if (c.role !== null && !ROLES.includes(c.role)) return `知らないロールです: ${String(c.role)}`;
        const p = k.picks[side!][k.assign[side!][c.slot]];
        if (!p.key) return "ロックされていない枠にはロールを付けられません";
        if (c.role && k.picks[side!].some((q) => q !== p && q.role === c.role)) return `${ROLE_JA[c.role]}はこのチームで設定済みです`;
        this.snap(); p.role = c.role; return null;
      }
      case "snapshot": {
        if (!this.turns.length || k.phase === "IDLE") return "先に start が必要です";
        const nb = { blue: [] as Slot[], red: [] as Slot[] }, np = { blue: [] as Slot[], red: [] as Slot[] };
        const seen = new Set<string>();
        for (const s of SIDES) {
          const bl = c.bans?.[s] ?? [], pl = c.picks?.[s] ?? [];
          if (!Array.isArray(bl) || !Array.isArray(pl) || bl.length > 5 || pl.length > 5) return "バン・ピックは各チーム5件までの配列です";
          for (const name of bl) {
            if (name == null) { nb[s].push({ ...emptySlot(), pass: true }); continue; }
            const ch = this.champ(name); if (!ch) return `知らないチャンピオンです: ${String(name).slice(0, 20)}`;
            if (seen.has(ch.key)) return `${ch.name}が重複しています`;
            seen.add(ch.key); nb[s].push({ ...emptySlot(), key: ch.key });
          }
          for (const name of pl) {
            const ch = this.champ(name); if (!ch) return `知らないチャンピオンです: ${String(name).slice(0, 20)}`;
            if (seen.has(ch.key)) return `${ch.name}が重複しています`;
            seen.add(ch.key); np[s].push({ ...emptySlot(), key: ch.key });
          }
        }
        // 既存の役割は枠ごとに引き継ぐ。バンなしのモードは全バン枠を「なし」にする
        for (const s of SIDES) {
          while (nb[s].length < 5) nb[s].push(c.noBans ? { ...emptySlot(), pass: true } : emptySlot());
          while (np[s].length < 5) np[s].push(emptySlot());
          np[s].forEach((p, i) => { if (p.key && k.picks[s][i]?.key === p.key) p.role = k.picks[s][i].role; });
        }
        const same = JSON.stringify([nb, np]) === JSON.stringify([k.bans, k.picks]);
        let next = this.turns.findIndex((t) => { const sl = (t.kind === "ban" ? nb : np)[t.side][t.idx]; return !(sl.key || sl.pass); });
        if (next < 0) next = this.turns.length; // 全部そろった → FINAL
        const late = k.phase === "LOADING" || k.phase === "LIVE"; // ロード以降は画面の段階を後戻りさせない（中身だけ直す）
        if (same && (late || (k.turnId ?? this.turns.length) === next)) return "noop";
        this.snap();
        k.bans = nb; k.picks = np;
        if (!late) this.enter(next);
        return null;
      }
      default: return `知らない操作です: ${String((c as any).cmd)}`;
    }
  }

  private snap() { this.undoStack.push(structuredClone(this.core)); if (this.undoStack.length > 100) this.undoStack.shift(); }
  private enter(id: number) {
    const k = this.core; k.deadlineMonotonic = null;
    const before = k.phase;
    if (id >= this.turns.length) { k.turnId = null; k.phase = "FINAL"; } else { k.turnId = id; k.phase = this.turns[id].phase; }
    if (k.phase !== before) k.visibleAt = this.now();
  }
  private advance() { this.enter((this.core.turnId ?? -1) + 1); }

  // ---------------------------------------------------------------- 画面へ渡す中身
  publicView(): DraftView {
    const k = this.core, t = this.turn(), now = this.now();
    const cfg = MODE_TABLE[k.mode];
    const showHover = (s: Side) => cfg.showEnemyHover || s === k.ownSide;
    const sv = (s: Side, p: Slot, label: string, active: boolean, pos: number): SlotView => {
      const locked = p.key ? this.champ(p.key) : null;
      const hv = !locked && p.hover && showHover(s) ? this.champ(p.hover) : null;
      const state: SlotView["state"] = locked ? (p.pending ? "swapPending" : "locked") : p.pass ? "pass" : hv ? "hover" : "empty";
      return { state, active, champ: locked ?? hv, label, role: p.role, roleJa: p.role ? ROLE_JA[p.role] : null, player: k.teams[s].players?.[pos] ?? null };
    };
    const bans = { blue: [] as SlotView[], red: [] as SlotView[] }, picks = { blue: [] as SlotView[], red: [] as SlotView[] };
    const banLabel = (s: Side, i: number) => `${s === "blue" ? "B" : "R"}${i + 1}`;
    for (const s of SIDES) {
      k.bans[s].forEach((b, i) => bans[s].push(sv(s, b, `BAN ${i + 1}`, !!t && t.kind === "ban" && t.side === s && t.idx === i, i)));
      // ピックは「表示位置」順（交換後の並び）。ラベルは選んだ順（B1 など）のまま
      k.assign[s].forEach((seq, pos) => picks[s].push(sv(s, k.picks[s][seq], banLabel(s, seq), !!t && t.kind === "pick" && t.side === s && t.idx === seq, pos)));
    }
    const bansDone = SIDES.reduce((n, s) => n + k.bans[s].filter((b) => b.key || b.pass).length, 0);
    const picksLocked = { blue: k.picks.blue.filter((p) => p.key).length, red: k.picks.red.filter((p) => p.key).length };
    const bansTotal = this.turns.filter((x) => x.kind === "ban").length || 10, picksTotal = this.turns.filter((x) => x.kind === "pick").length || 10;
    const picksDone = picksLocked.blue + picksLocked.red;
    const turn = t ? { id: t.id, side: t.side, sideName: this.sideName(t.side), kind: t.kind, label: t.label, text: `${this.sideName(t.side)}が${t.kind === "ban" ? "バン" : "ピック"}を選択中（${t.label}）` } : null;
    let turnText: string;
    if (turn) turnText = turn.text;
    else turnText = ({ IDLE: "ドラフト待機中", INTRO: `ゲーム${k.gameNo} · まもなくバン開始`, FINAL: "ドラフト終了 · 最終確認", LOADING: "ロード中", LIVE: "ゲーム開始" } as Record<string, string>)[k.phase] ?? "";
    const text = `確定 ${this.sideName("blue")} ${picksLocked.blue}/5 · ${this.sideName("red")} ${picksLocked.red}/5 ／ 残り バン${bansTotal - bansDone}・ピック${picksTotal - picksDone}`;
    const over = k.phase === "FINAL" || k.phase === "LOADING" || k.phase === "LIVE";
    const timeline = this.turns.map((x) => ({ id: x.id, side: x.side, kind: x.kind, phase: x.phase as Phase, label: x.label, state: (over || (k.turnId != null && x.id < k.turnId) ? "done" : k.turnId === x.id ? "active" : "todo") as "done" | "active" | "todo" }));
    return {
      generation: this.generation, revision: this.revision, draftId: `g${k.gameNo}-gen${this.generation}`, mode: k.mode, modeLabel: cfg.label,
      phase: k.phase, phaseJa: PHASE_JA[k.phase], turn, turnText,
      remainingSec: k.deadlineMonotonic == null ? null : Math.max(0, Math.round(((k.deadlineMonotonic - now) / 1000) * 10) / 10),
      holdMs: FINAL_HOLD_MS, phaseAgeMs: Math.max(0, Math.round(now - k.visibleAt)),
      game: { no: k.gameNo, seriesScore: k.seriesScore, patch: this.dd.version }, teams: k.teams, bans, picks, timeline,
      summary: { bansDone, bansTotal, picksLocked, picksTotal, bansRemaining: bansTotal - bansDone, picksRemaining: picksTotal - picksDone, text },
    };
  }
}
