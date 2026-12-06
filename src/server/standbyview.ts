// 待機画面の中身を、画面に出す形（StandbyPublic）へ整える。チャンピオンの ID を Data Dragon の名前・絵へ引き、
// 時計の区画・段階名・告知・BGM の状態を決める。他人の名前・生の応答・ファイルのパスは出さない。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./paths.js";
import type { DDragon } from "./ddragon.js";
import type { StandbyChamp, StandbyGame, StandbyPublic } from "../shared/types.js";
import type { GameRow, StandbyData } from "./standbydata.js";
import { leftColumn, queueClock, type StandbyView } from "./standby.js";

const QUEUE_NAME: Record<number, string> = { 420: "RANKED SOLO/DUO", 440: "RANKED FLEX", 400: "NORMAL DRAFT", 430: "NORMAL BLIND", 490: "QUICKPLAY", 450: "ARAM", 1700: "ARENA", 0: "CUSTOM" };
const TIER_JA: Record<string, string> = { IRON: "アイアン", BRONZE: "ブロンズ", SILVER: "シルバー", GOLD: "ゴールド", PLATINUM: "プラチナ", EMERALD: "エメラルド", DIAMOND: "ダイヤモンド", MASTER: "マスター", GRANDMASTER: "グランドマスター", CHALLENGER: "チャレンジャー" };
const TIER_I = ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER"];
const DIV_I: Record<string, number> = { IV: 0, III: 1, II: 2, I: 3 };

/** 番組の告知（独自）。告知の枠をこれで埋める */
export const PROMOS: { head: string; body: string }[] = [
  { head: "LOL 日本語中継", body: "本人の試合を、AI の実況・解説つきでお届けします" },
  { head: "AI 実況つき配信", body: "この配信は、ローカルで動く AI の実況・解説でお届けしています" },
  { head: "番組の流れ", body: "マッチング → バン・ピック → 試合 → ハイライト → 戦績" },
  { head: "実況席", body: "実況と解説は AI の音声です。試合の画面に出たことだけを話します" },
  { head: "次の試合まで", body: "マッチングが始まると、この画面の時計が待ち時間に変わります" },
];

type ChampJa = { id: string; key: string; name: string; title: string; blurb: string; tags: string[] };

export class StandbyComposer {
  private champs: ChampJa[] = [];
  private byNum = new Map<number, ChampJa>();
  constructor(private dd: DDragon | null) {
    try {
      const data = JSON.parse(readFileSync(join(ROOT, "cache", "ddragon", dd!.version, "data", "ja_JP_champion.json"), "utf8")).data;
      this.champs = Object.values<any>(data).map((c) => ({ id: c.id, key: c.key, name: c.name, title: c.title, blurb: c.blurb, tags: c.tags ?? [] })).sort((a, b) => a.id.localeCompare(b.id));
      for (const c of this.champs) this.byNum.set(Number(c.key), c);
    } catch { this.champs = []; }
  }
  get ddragonOk() { return this.champs.length > 0; }
  /** マスタリーのうち、Data Dragon でチャンピオンを引けた数（画面に出せる数） */
  masteryCount(d: StandbyData) { return d.mastery.filter((m) => this.champ(m.championId) != null).length; }
  get patch(): string | null { return this.dd?.version ?? null; }

  champ(num: number): StandbyChamp | null {
    const c = this.byNum.get(num);
    if (!c || !this.dd) return null;
    return { key: c.id, name: c.name, title: c.title, img: `/ddragon/${this.dd.version}/champion/${c.id}.png`, art: `/ddragon-centered/${c.id}_0.jpg` };
  }

  /** 埋め草のチャンピオン紹介。variant ごとに別のチャンピオン（日替わりの並び。同じ日に同じ並び） */
  spotlight(variant: number, day: string): (StandbyChamp & { blurb: string; tags: string[] }) | null {
    if (!this.champs.length) return null;
    let h = 2166136261; for (const ch of day) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    const n = this.champs.length;
    // n と互いに素な歩幅で巡回（variant が n を超えるまで同じチャンピオンは出ない）
    let step = 7 + (h % 97); while (gcd(step, n) !== 1) step++;
    const c = this.champs[(h + variant * step) % n];
    const base = this.champ(Number(c.key))!;
    return { ...base, blurb: c.blurb.length > 120 ? c.blurb.slice(0, 118) + "…" : c.blurb, tags: c.tags };
  }

  game(g: GameRow, now: number): StandbyGame {
    const m = Math.floor(g.duration / 60), s = g.duration % 60;
    const agoMin = Math.max(0, Math.round((now - (g.start + g.duration * 1000)) / 60000));
    return { champ: this.champ(g.championId), win: g.win, kda: [g.k, g.d, g.a], cs: g.cs, dur: `${m}:${String(s).padStart(2, "0")}`, ago: agoMin < 60 ? `${agoMin}分前` : `${Math.floor(agoMin / 60)}時間前` };
  }

  compose(o: {
    view: StandbyView; data: StandbyData; now: number; day: string;
    /** 待機の相対秒（回しの時計。区間の start と同じ単位） */
    t: number;
    showName: string; clip: string | null;
    bgm: { on: boolean; duck: boolean; now: { title: string; artist: string } | null };
    caption: { role: string; text: string } | null;
  }): StandbyPublic {
    const { view, data: d, now } = o;
    const today = d.today.filter((g) => !g.remake);
    const w = today.filter((g) => g.win === true).length, l = today.filter((g) => g.win === false).length;
    const qid = d.last?.queueId ?? today[0]?.queueId;
    const stage = qid != null && QUEUE_NAME[qid] ? QUEUE_NAME[qid] : "LOL 日本語中継";
    const card = view.card ? { kind: view.card.kind, variant: view.card.variant, start: view.card.start, dur: view.card.dur, fills: view.card.fills } : null;
    const full = view.full ? { kind: view.full.kind, variant: view.full.variant, start: view.full.start, dur: view.full.dur, fills: view.full.fills, speech: view.full.speech } : null;
    const spotVariant = view.card?.kind === "champion" ? view.card.variant * 2 : view.full?.kind === "spot" ? view.full.variant * 2 + 1 : 0;
    return {
      layer: view.layer === "frame" ? "frame" : "sequence",
      cycle: view.cycle,
      stage,
      clock: queueClock(d),
      left: leftColumn(d, this.masteryCount(d)),
      card,
      seq: full,
      now,
      t: o.t,
      self: d.self,
      today: today.slice(0, 6).map((g) => this.game(g, now)),
      record: w + l > 0 ? { w, l } : null,
      last: d.last && !d.last.remake ? this.game(d.last, now) : null,
      rank: d.rank ? { queue: d.rank.queue === "RANKED_SOLO_5x5" ? "SOLO/DUO" : "FLEX", tier: TIER_JA[d.rank.tier] ?? d.rank.tier, division: d.rank.division, lp: d.rank.lp, wins: d.rank.wins, losses: d.rank.losses } : null,
      lpTrail: d.lpTrail.slice(-12).map((p) => ({ at: p.at, label: `${TIER_JA[p.tier] ?? p.tier}${p.division ? " " + p.division : ""} ${p.lp}LP`, score: TIER_I.indexOf(p.tier) * 400 + (p.division ? DIV_I[p.division] ?? 0 : 0) * 100 + p.lp })),
      mastery: d.mastery.map((m) => ({ champ: this.champ(m.championId), level: m.level, points: m.points })).filter((m): m is { champ: StandbyChamp; level: number; points: number } => m.champ != null),
      spotlight: this.spotlight(spotVariant, o.day),
      patch: this.patch,
      clip: o.clip,
      promo: PROMOS,
      bgm: o.bgm,
      caption: o.caption,
    };
  }
}

function gcd(a: number, b: number): number { return b ? gcd(b, a % b) : a; }
