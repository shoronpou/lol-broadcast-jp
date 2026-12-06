// 待機画面に出す、本人の試合のデータを LoL クライアント（LCU）から読む。読むだけ（GET）。
// 出すもの: マッチングの状態（経過・推定待ち時間・承認）、今日の試合（勝敗・チャンピオン・KDA・時間）、ランクと LP の推移、マスタリー上位、直前の試合の要約。
// 出さないもの: 他人の名前（同意の記録が無い）・タグ・summonerId・puuid・生の応答。Riot ID はゲーム名だけ（R-PRIV）。
// 数えないもの: 応答の形は Riot の非公式 API（League Client API）で、実クライアントでは未測定。偽の LCU での通しは verify:standby。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { LcuGet } from "./lcu.js";

export interface QueueView {
  /** lobby＝ロビー（探していない）/ searching＝マッチング中 / found＝承認待ち / accepted＝承認済み */
  state: "lobby" | "searching" | "found" | "accepted";
  /** 探し始めてからの秒（LCU の timeInQueue） */
  elapsed: number | null;
  /** 推定待ち時間（LCU の estimatedQueueTime。0 以下・欠けは null） */
  estimate: number | null;
  /** 承認の残り秒（ReadyCheck の timer） */
  readyLeft: number | null;
  queueId: number | null;
}

export interface GameRow {
  gameId: number;
  /** ゲームの開始（ms, UNIX） */
  start: number;
  /** 秒 */
  duration: number;
  queueId: number;
  win: boolean | null;
  championId: number;
  k: number; d: number; a: number;
  cs: number | null;
  /** リメイク（早期終了）。勝敗に数えない */
  remake: boolean;
}

export interface RankView {
  queue: "RANKED_SOLO_5x5" | "RANKED_FLEX_SR";
  tier: string; // IRON..CHALLENGER（UNRANKED は null 扱い）
  division: string | null; // I..IV（マスター以上は null）
  lp: number;
  wins: number; losses: number;
}

export interface LpPoint { at: number; tier: string; division: string | null; lp: number }

export interface MasteryRow { championId: number; level: number; points: number; lastPlay: number | null }

export interface StandbyData {
  /** 読んだ時刻（ms） */
  at: number;
  connected: boolean;
  /** 本人のゲーム名（タグなし）。読めなければ null */
  self: string | null;
  summonerLevel: number | null;
  queue: QueueView | null;
  /** 今日（America/New_York の暦日）の試合。新しい順 */
  today: GameRow[];
  /** 直近の試合（今日に限らない。直前の試合の要約に使う） */
  last: GameRow | null;
  rank: RankView | null;
  lpTrail: LpPoint[];
  mastery: MasteryRow[];
  error: string | null;
}

export const EMPTY_STANDBY: StandbyData = { at: 0, connected: false, self: null, summonerLevel: null, queue: null, today: [], last: null, rank: null, lpTrail: [], mastery: [], error: null };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/** /lol-matchmaking/v1/search。探していない（404・Invalid）は null。gameflow が Lobby なら lobby を返す */
export function summarizeQueue(phase: string | null, search: any): QueueView | null {
  const s = search && typeof search === "object" ? search : null;
  const rc = s?.readyCheck && typeof s.readyCheck === "object" ? s.readyCheck : null;
  const est = num(s?.estimatedQueueTime);
  const base = { elapsed: num(s?.timeInQueue), estimate: est != null && est > 0 ? est : null, queueId: num(s?.queueId) };
  if (phase === "ReadyCheck" || rc?.state === "InProgress") {
    const accepted = rc?.playerResponse === "Accepted";
    return { state: accepted ? "accepted" : "found", ...base, readyLeft: num(rc?.timer) };
  }
  if (phase === "Matchmaking" || s?.searchState === "Searching") return { state: "searching", ...base, readyLeft: null };
  if (phase === "Lobby") return { state: "lobby", elapsed: null, estimate: null, readyLeft: null, queueId: base.queueId };
  return null;
}

/** America/New_York の暦日（YYYY-MM-DD） */
/** 「今日の試合」の1日は朝5時（America/New_York）に切り替える。夜遅くから続けて遊ぶと、0時で一覧が空にならない */
export const SESSION_DAY_START_MS = 5 * 3600_000;
export function sessionDay(ms: number): string { return nyDay(ms - SESSION_DAY_START_MS); }
export function nyDay(ms: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

/** /lol-match-history/v1/products/lol/current-summoner/matches。本人の行だけ（participants[0]）を使う */
export function summarizeHistory(body: any): GameRow[] {
  const games: any[] = Array.isArray(body?.games?.games) ? body.games.games : Array.isArray(body?.games) ? body.games : [];
  const rows: GameRow[] = [];
  for (const g of games) {
    const p = Array.isArray(g?.participants) ? g.participants[0] : null;
    const st = p?.stats;
    const start = num(g?.gameCreation), dur = num(g?.gameDuration), champ = num(p?.championId);
    if (start == null || dur == null || champ == null || !st) continue;
    const cs = num(st.totalMinionsKilled) != null ? (num(st.totalMinionsKilled) ?? 0) + (num(st.neutralMinionsKilled) ?? 0) : null;
    // gameDuration は秒（古い版は ms）。1日を超える値は ms とみなす
    const sec = dur > 86_400 ? Math.round(dur / 1000) : dur;
    rows.push({
      gameId: num(g.gameId) ?? 0, start, duration: sec, queueId: num(g.queueId) ?? 0,
      win: typeof st.win === "boolean" ? st.win : null, championId: champ,
      k: num(st.kills) ?? 0, d: num(st.deaths) ?? 0, a: num(st.assists) ?? 0, cs,
      remake: sec < 300 || st.gameEndedInEarlySurrender === true,
    });
  }
  return rows.sort((a, b) => b.start - a.start);
}

const TIERS = ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER"];

/** /lol-ranked/v1/current-ranked-stats。ソロ→フレックスの順で、順位の付いている方を使う */
export function summarizeRank(body: any): RankView | null {
  const qm = body?.queueMap && typeof body.queueMap === "object" ? body.queueMap : null;
  const list: any[] = qm ? Object.entries(qm).map(([k, v]: any) => ({ queueType: k, ...v })) : Array.isArray(body?.queues) ? body.queues : [];
  for (const q of ["RANKED_SOLO_5x5", "RANKED_FLEX_SR"] as const) {
    const e = list.find((x) => x?.queueType === q);
    const tier = String(e?.tier ?? "").toUpperCase();
    if (!e || !TIERS.includes(tier)) continue;
    const div = String(e.division ?? "");
    return { queue: q, tier, division: ["I", "II", "III", "IV"].includes(div) && TIERS.indexOf(tier) < 7 ? div : null, lp: num(e.leaguePoints) ?? 0, wins: num(e.wins) ?? 0, losses: num(e.losses) ?? 0 };
  }
  return null;
}

/** /lol-champion-mastery/v1/local-player/champion-mastery。ポイントの多い順に上位 n */
export function summarizeMastery(body: any, n = 5): MasteryRow[] {
  const arr: any[] = Array.isArray(body) ? body : Array.isArray(body?.mastery) ? body.mastery : [];
  return arr
    .map((m) => ({ championId: num(m?.championId) ?? 0, level: num(m?.championLevel) ?? 0, points: num(m?.championPoints) ?? 0, lastPlay: num(m?.lastPlayTime) }))
    .filter((m) => m.championId > 0 && m.points > 0)
    .sort((a, b) => b.points - a.points)
    .slice(0, n);
}

/** ランクの推移は LCU に無いので、値が変わったときだけ手元に記録する（git に入れない cache/） */
export class LpStore {
  constructor(private file: string, private max = 30) {}
  load(): LpPoint[] {
    try { const j = JSON.parse(readFileSync(this.file, "utf8")); return Array.isArray(j) ? j.filter((p) => p && typeof p.lp === "number" && typeof p.tier === "string") : []; } catch { return []; }
  }
  /** 前の点と違えば足す。返すのは足した後の一覧 */
  push(r: RankView | null, at: number): LpPoint[] {
    const list = this.load();
    if (!r) return list;
    const last = list[list.length - 1];
    if (last && last.tier === r.tier && last.division === r.division && last.lp === r.lp) return list;
    list.push({ at, tier: r.tier, division: r.division, lp: r.lp });
    while (list.length > this.max) list.shift();
    try { if (!existsSync(dirname(this.file))) mkdirSync(dirname(this.file), { recursive: true }); writeFileSync(this.file, JSON.stringify(list), "utf8"); } catch { /* 記録できなくても番組は止めない */ }
    return list;
  }
}

/** LCU から待機画面のデータを読む。重い読み（履歴・ランク・マスタリー）は間隔を空ける */
export class StandbyReader {
  private slow: Omit<StandbyData, "at" | "connected" | "queue" | "error"> & { readAt: number } = { self: null, summonerLevel: null, today: [], last: null, rank: null, lpTrail: [], mastery: [], readAt: -Infinity };
  constructor(private get: LcuGet, private lp: LpStore, private now: () => number = () => Date.now(), private slowEveryMs = 30_000) {}

  /** 試合が終わった直後などに、次の read で重い読みもやり直させる */
  invalidate() { this.slow.readAt = -Infinity; }

  async read(phase: string | null): Promise<StandbyData> {
    const at = this.now();
    const out: StandbyData = { ...EMPTY_STANDBY, at };
    const g = async (p: string) => { try { const r = await this.get(p); return r.status === 200 ? r.body : null; } catch (e: any) { out.error ??= String(e?.message ?? e).slice(0, 60); return undefined; } };
    if (phase === "Matchmaking" || phase === "ReadyCheck" || phase === "Lobby") {
      const s = await g("/lol-matchmaking/v1/search");
      out.queue = summarizeQueue(phase, s ?? null);
      if (s === undefined && out.queue == null) out.queue = summarizeQueue(phase, null);
    }
    if (at - this.slow.readAt >= this.slowEveryMs) {
      const me = await g("/lol-summoner/v1/current-summoner");
      if (me === undefined) { out.connected = false; return { ...out, ...this.pickSlow() }; }
      const hist = await g("/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=19");
      const rank = await g("/lol-ranked/v1/current-ranked-stats");
      const mastery = await g("/lol-champion-mastery/v1/local-player/champion-mastery");
      // 読めたものだけを替える。失敗（例外・200 以外）の項目は前に読めた値を残す（待機の途中で枠が空にならないように）
      const prev = this.slow;
      const rows = hist ? summarizeHistory(hist) : null;
      const day = sessionDay(at);
      const r = rank ? summarizeRank(rank) : prev.rank;
      this.slow = {
        self: typeof me?.gameName === "string" && me.gameName ? me.gameName.slice(0, 16) : prev.self,
        summonerLevel: me ? num(me?.summonerLevel) : prev.summonerLevel,
        today: (rows ?? prev.today).filter((x) => sessionDay(x.start) === day),
        last: rows ? rows[0] ?? null : prev.last,
        rank: r,
        lpTrail: rank ? this.lp.push(r, at) : prev.lpTrail,
        mastery: mastery ? summarizeMastery(mastery) : prev.mastery,
        readAt: at,
      };
    }
    out.connected = out.error == null;
    return { ...out, ...this.pickSlow() };
  }
  private pickSlow() { const { readAt, ...rest } = this.slow; return rest; }
}
