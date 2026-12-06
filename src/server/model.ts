// 取得値 → 正規化 → 公開可否の判定 → 表示用状態。
// ブラウザーへは build() が返す PublicState だけを渡す（表示名＝Riot ID のゲーム名だけ。タグ・召喚者名・生データは渡さない）。
import {
  ABILITY_SLOTS, type CdState, type FocusSkill, type FocusStats, type ItemView, type LaneRow, type Mode, type Notice,
  type PlayerView, type Provenance, type PublicState, type SceneView, type Side, type Sourced,
  type StatsView, type TeamView, type ResultView,
} from "../shared/types.js";
import { cooldownUseAllowed } from "./cooldown-gate.js";
import { toFocusPatch, type CdReading, type CdSlot } from "./cooldown.js";
import type { DDragon } from "./ddragon.js";
import { objectiveTimers } from "./objective-timers.js";

export type RawKind = "gamestats" | "playerlist" | "playerscores" | "eventdata" | "activeplayer" | "spectatorHud" | "teamHud" | "povCooldowns";

export interface RawFrame {
  sourceId: string;
  kind: RawKind;
  payload: any;
  /** 要求開始・終了の単調時刻(ms) */
  reqStartMono: number;
  reqEndMono: number;
  /** この値が当てはまるゲーム時刻の上端（秒）。前後の時計の読みから決める。 */
  gameTimeHi: number;
  provenance: Provenance;
}

interface Held<T> { v: T; at: number; obsMono: number; validUntilMono: number; src: Provenance; seq: number }

export interface SpectatorHudPlayer {
  /** side+order で選手枠を特定（読み取りの枠位置と一致させる） */
  id: string;
  hp?: number | null; // 0..1
  resource?: number | null;
  ult?: CdState | null;
  ultRemaining?: number | null;
  spells?: (CdState | null)[];
  spellRemaining?: (number | null)[];
}

// povCd: 試合中は OBS の画像取得が 0.5〜2 秒かかり、1.5 秒では次の読みが届く前に消える（11/25 実戦）。残り秒は読んだ時刻からの経過で減らして出す
export const TTL = { clock: 2000, table: 3000, hud: 1500, events: 3000, povCd: 4000 } as const;
const ROLE_ORDER = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
const sideOfTeam = (t: string): Side => (t === "CHAOS" ? "CHAOS" : "ORDER");
function playerRole(position: unknown): string | null {
  const role = typeof position === "string" ? position.trim().toUpperCase() : "";
  return ROLE_ORDER.includes(role) ? role : null;
}

export function fmtClock(t: number): string {
  const s = Math.max(0, Math.floor(t));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export class GameModel {
  generation = 0;
  seq = 0;
  mode: Mode = "idle";
  layout: "broadcast" | "pov" = "broadcast";
  private goldDiffHist: { t: number; diff: number; kind: string; precision: number }[] = [];
  showName = "LoL 日本語中継";
  teamNames: Record<Side, { name: string; tag: string }> = {
    ORDER: { name: "BLUE", tag: "" },
    CHAOS: { name: "RED", tag: "" },
  };

  /** 選手ごとの CS の増え方。2回以上増えて、すべて10の倍数・10刻みなら「10単位の値しか来ない」と判断する（本人視点で実測して決める） */
  private csSeen = new Map<string, { last: number; steps: number; allTen: boolean }>();
  private exactPlayerScores = new Set<string>();
  private rosterSig = "";
  private lastGameTime = -1;
  private hist: Partial<Record<RawKind, Held<any>[]>> = {};
  private ledger = new Map<string, { name: string; time: number; sig: string }>();
  readonly conflicts: string[] = [];
  private gameEndSeenAt: number | null = null;
  /** Live Client の GameEnd の Result（本人のチームから見た勝敗）。自動の勝敗表示に使う（autopilot.ts） */
  private gameEndResult: "Win" | "Lose" | null = null;
  /** 本人視点で、activeplayer が playerlist の誰かと一致したときの本人のチーム。観戦・未確認は null */
  private localSideSeen: Side | null = null;
  /** 直近の build で、本人視点・注目選手が本人だったか。main.ts の画面の読み取りの入口が見る（cooldown-gate.ts の入力） */
  cooldownFocusLocal = false;
  /** 直近の build で、読んだ値を枠に使ってよかったか（本人視点・注目選手が本人・リプレイ場面でない。テスト・状態表示用） */
  cooldownGateOpen = false;
  result: ResultView | null = null;
  stats: StatsView | null = null;
  /** ピックの確定バン（番組サーバーが DraftController から渡す。画像 URL の並び）。試合後のスタッツの BAN 行に使う */
  bansView: { blue: string[]; red: string[] } | null = null;
  focusId: string | null = null;
  /** 直近の build で映像の時刻までに起きた出来事（表示の件数制限なし）。実況が使う。 */
  lastNotices: Notice[] = [];
  operatorNotices: Notice[] = [];

  /** 試合が続いているか（LCU の gameflow が InProgress で、まだ決着待ちでない）。main.ts が autopilot から答える。
   *  続いている間は、名簿の変化（練習ツールのボット追加など）・時計の巻き戻しを「同じ試合の中の出来事」として扱い、世代を進めない。
   *  本物の別試合は gameflow の段が変わるので autopilot の新しい流れ（newGeneration）で世代が進む。 */
  gameOngoing: () => boolean = () => false;

  constructor(private dd: DDragon, private now: () => number = () => performance.now()) {}

  // ---------- 取り込み ----------
  ingest(f: RawFrame): void {
    // 画面から読んだ自分のスキル欄の値は、本人視点のときだけ受ける（観戦・リプレイ・待機では捨てる。cooldown-gate.ts）
    if (f.kind === "povCooldowns" && this.mode !== "pov") return;
    if (f.kind === "playerlist") {
      const sig = rosterSignature(f.payload);
      if (sig && sig !== this.rosterSig) {
        // 試合の最中（LCU が InProgress）の名簿の変化は同じ試合のまま。履歴・結果・世代は保ち、表示だけ新しい名簿へ合わせる
        if (this.rosterSig && this.gameOngoing()) { /* 世代を進めない */ }
        else if (this.rosterSig) this.newGeneration("roster-changed");
        else {
          const clock = this.hist.gamestats;
          this.newGeneration("first-roster");
          this.hist.gamestats = clock;
        }
        this.rosterSig = sig;
      }
    }
    if (f.kind === "gamestats") {
      const t = Number(f.payload?.gameTime);
      if (Number.isFinite(t)) {
        // 同じロスターでも時計が大きく戻ったら別試合の可能性。リプレイのシークは spectator モードでのみ許す。
        // 試合の最中（LCU が InProgress）の巻き戻しは練習ツールの時間操作などで、同じ試合のまま（時計だけ新しい値へ合わせる）
        if (this.lastGameTime >= 0 && t + 5 < this.lastGameTime && this.mode !== "spectator" && !this.gameOngoing()) {
          this.newGeneration("clock-rewind");
        }
        this.lastGameTime = t;
      }
    }
    const ttl = f.kind === "gamestats" ? TTL.clock : f.kind === "povCooldowns" ? TTL.povCd : f.kind === "spectatorHud" ? TTL.hud : f.kind === "eventdata" ? TTL.events : TTL.table;
    const h: Held<any> = {
      v: f.payload,
      at: f.gameTimeHi,
      obsMono: f.reqEndMono,
      validUntilMono: f.reqEndMono + ttl,
      src: f.provenance,
      seq: ++this.seq,
    };
    const arr = (this.hist[f.kind] ??= []);
    arr.push(h);
    if (arr.length > 64) arr.splice(0, arr.length - 64);
  }

  newGeneration(why: string): void {
    this.generation++;
    this.goldDiffHist = [];
    this.hist = {};
    this.ledger.clear();
    this.csSeen.clear();
    this.exactPlayerScores.clear();
    this.gameEndSeenAt = null;
    this.gameEndResult = null;
    this.localSideSeen = null;
    this.result = null;
    this.stats = null;
    // 初回のロスター確定は同じ試合の続き。直前に読んだ時計を捨てると巻き戻しを検出できない。
    if (why !== "first-roster") this.lastGameTime = -1;
    this.operatorNotices = [];
    this.focusId = null;
  }

  /** Programに出ている時刻以前に観測された最新の値。未来値・期限切れは返さない。 */
  private pick<T>(kind: RawKind, programTime: number, nowMono: number, tol = 0.25): Held<T> | null {
    const arr = this.hist[kind];
    if (!arr) return null;
    for (let i = arr.length - 1; i >= 0; i--) {
      const h = arr[i];
      if (h.at <= programTime + tol) return h.validUntilMono >= nowMono ? h : null;
    }
    return null;
  }

  /** 公開前のイベント台帳：(generation, EventID) で重複排除し、同じIDで中身が違えば保留。 */
  private eventsUpTo(programTime: number, nowMono: number): any[] {
    const h = this.pick<any>("eventdata", programTime, nowMono, 0.25);
    if (!h) return [];
    const out: any[] = [];
    for (const e of h.v?.Events ?? []) {
      if (typeof e?.EventTime !== "number" || e.EventTime > programTime + 0.25) continue; // 映像より先の出来事は出さない
      const key = `${this.generation}:${e.EventID}:${e.EventName}`;
      const sig = JSON.stringify(e);
      const prev = this.ledger.get(key);
      if (prev && prev.sig !== sig) {
        if (Math.abs(prev.time - e.EventTime) > 0.01) {
          if (!this.conflicts.includes(key)) this.conflicts.push(key);
          continue; // 同じIDで別の内容 → 保留
        }
      }
      if (!prev) this.ledger.set(key, { name: e.EventName, time: e.EventTime, sig });
      out.push(e);
    }
    return out;
  }

  // ---------- 表示用状態 ----------
  build(programTime: number | null, scene: SceneView, nowMono = this.now()): PublicState {
    // 画面の読み取りの入口の旗は、この build で本人視点・本人の枠と確かめられたときだけ立てる（時計が無い・名簿が無い回で前の試合の値を残さない）
    this.cooldownFocusLocal = false; this.cooldownGateOpen = false;
    const base: PublicState = {
      v: 1, generation: this.generation, seq: this.seq, mode: this.mode, layout: this.layout, showName: this.showName,
      stale: true, clock: null, teams: null, rows: [], focus: null, pov: null, notices: [], scene,
      result: this.result, stats: this.stats, ddragon: this.dd.version,
    };
    if (programTime == null) return base;
    const clock = this.pick<any>("gamestats", programTime, nowMono, 0.5);
    const pl = this.pick<any[]>("playerlist", programTime, nowMono);
    const scores = this.pick<Record<string, number>>("playerscores", programTime, nowMono);
    const ap = this.pick<any>("activeplayer", programTime, nowMono);
    const hud = this.pick<SpectatorHudPlayer[]>("spectatorHud", programTime, nowMono, 0.1);
    const teamHud = this.pick<any>("teamHud", programTime, nowMono, 0.1);
    const povCd = this.pick<{ slots: Partial<Record<CdSlot, CdReading>> }>("povCooldowns", programTime, nowMono, 0.1);
    const events = this.eventsUpTo(programTime, nowMono);

    if (clock) {
      base.clock = { gameTime: programTime, serverMono: nowMono, validUntilMono: clock.validUntilMono, paused: !!clock.v?.paused };
      base.stale = false;
    }
    if (!pl || !Array.isArray(pl.v)) return base;

    const nameToId = new Map<string, string | null>();
    const players: PlayerView[] = [];
    const perSide: Record<Side, any[]> = { ORDER: [], CHAOS: [] };
    for (const p of pl.v) if (p?.team === "ORDER" || p?.team === "CHAOS") perSide[p.team as Side].push(p);
    for (const side of ["ORDER", "CHAOS"] as Side[]) {
      const list = perSide[side];
      const withRoles = list.map((p) => ({ p, role: playerRole(p.position) }));
      if (withRoles.every(({ role }) => role != null) && new Set(withRoles.map(({ role }) => role)).size === list.length) {
        withRoles.sort((a, b) => ROLE_ORDER.indexOf(a.role!) - ROLE_ORDER.indexOf(b.role!));
      }
      withRoles.forEach(({ p, role }, i) => {
        const id = `${side}-${i}`;
        for (const name of [p.riotId, p.summonerName, p.riotIdGameName]) {
          if (typeof name !== "string" || !name) continue;
          nameToId.set(name, nameToId.has(name) && nameToId.get(name) !== id ? null : id);
        }
        const player = this.player(p, id, side, i, role, pl);
        const riotId = p.riotId;
        const cs = scores?.v[riotId];
        if (scores && typeof riotId === "string" && typeof cs === "number") {
          if (cs % 10 !== 0) this.exactPlayerScores.add(riotId);
          const precision = this.exactPlayerScores.has(riotId) ? 1 : 10;
          const current = player.cs?.v ?? -1;
          if (cs > current || (cs === current && precision < player.csPrecision)) {
            player.cs = { v: cs, src: scores.src, at: scores.at };
            player.csPrecision = precision;
          }
        }
        players.push(player);
      });
    }

    const byId = new Map(players.map((p) => [p.id, p]));
    const byName = (name: string) => byId.get(nameToId.get(name) ?? "");
    let localPlayer: PlayerView | undefined;
    // 本人視点: activePlayer の HP・リソースは本人の枠にだけ付ける
    if (ap && this.mode !== "spectator") {
      const pv = byName(ap.v?.riotId) ?? byName(ap.v?.summonerName);
      localPlayer = pv;
      if (pv) {
        this.localSideSeen = pv.side;
        if (!this.focusId) this.focusId = pv.id;
      }
      if (pv) {
        const cs = ap.v?.championStats;
        const hp = observedBar(cs?.currentHealth, cs?.maxHealth);
        if (hp) pv.hp = { v: hp, src: "activeplayer", at: ap.at };
        const resource = observedBar(cs?.resourceValue, cs?.resourceMax);
        if (resource) {
          pv.resource = { v: { ...resource, type: typeof cs.resourceType === "string" ? cs.resourceType : "" }, src: "activeplayer", at: ap.at };
          pv.resourceless = false;
        } else if (cs?.resourceMax === 0) pv.resourceless = true;
        const cg = finiteNumber(ap.v?.currentGold);
        if (cg != null && cg >= 0) pv.gold = { v: Math.floor(cg), src: "activeplayer", at: ap.at };
      }
    }
    // 観戦: 合成前の観戦フレームから読んだ値を、枠IDで一致する選手にだけ付ける
    if (hud && Array.isArray(hud.v)) {
      for (const r of hud.v) {
        const pv = players.find((x) => x.id === r.id);
        if (!pv) continue;
        if (r.hp != null && clamp01(Number(r.hp)) != null) pv.hp = { v: { ratio: clamp01(Number(r.hp))!, cur: null, max: null }, src: "spectator-hud", at: hud.at };
        if (r.resource != null && clamp01(Number(r.resource)) != null && !pv.resourceless) pv.resource = { v: { type: "", ratio: clamp01(Number(r.resource))!, cur: null, max: null }, src: "spectator-hud", at: hud.at };
        if (r.ult) pv.ult = { state: { v: r.ult, src: "spectator-hud", at: hud.at }, remaining: typeof r.ultRemaining === "number" ? { v: r.ultRemaining, src: "spectator-hud", at: hud.at } : null };
        r.spells?.forEach((st, i) => {
          if (st && pv.spells[i]) pv.spells[i].state = { v: st, src: "spectator-hud", at: hud.at };
          const rem = r.spellRemaining?.[i];
          if (typeof rem === "number" && pv.spells[i]) pv.spells[i].remaining = { v: rem, src: "spectator-hud", at: hud.at };
        });
      }
    }

    // チーム集計
    const tv = (side: Side): TeamView => {
      const mine = players.filter((p) => p.side === side);
      const kills = mine.every((p) => p.kda) ? mine.reduce((s, p) => s + p.kda!.v[0], 0) : null;
      const values = mine.map((p) => p.itemValue?.v);
      const allValues = values.every((x) => typeof x === "number") && mine.length > 0;
      return {
        side, name: this.teamNames[side].name, tag: this.teamNames[side].tag,
        kills: kills == null ? null : { v: kills, src: pl.src, at: pl.at },
        towers: null, grubs: null, dragons: null, barons: null,
        gold: allValues ? { v: values.reduce((s, x) => s + (x as number), 0), kind: "itemValue", precision: 1, src: pl.src, at: pl.at } : null,
        baronBuff: null, elderBuff: null,
      };
    };
    const teams: [TeamView, TeamView] = [tv("ORDER"), tv("CHAOS")];
    // 観戦HUDの丸め値（読めた場合だけ。精度はそのまま）
    if (teamHud?.v) {
      for (const t of teams) {
        const g = teamHud.v[t.side]?.gold;
        if (typeof g === "number") t.gold = { v: g, kind: "gold", precision: teamHud.v.precision ?? 100, src: "spectator-hud", at: teamHud.at };
      }
    }

    // オブジェクトとお知らせ（イベント台帳から。映像より先の出来事は eventsUpTo で落としてある）
    const notices: Notice[] = [];
    const evOk = !!this.pick("eventdata", programTime, nowMono);
    const towers: Record<Side, number> = { ORDER: 0, CHAOS: 0 };
    const grubs: Record<Side, number> = { ORDER: 0, CHAOS: 0 };
    const barons: Record<Side, number> = { ORDER: 0, CHAOS: 0 };
    const heralds: Record<Side, number> = { ORDER: 0, CHAOS: 0 };
    const drakes: Record<Side, string[]> = { ORDER: [], CHAOS: [] };
    let unknownObjective = false;
    const other = (s: Side): Side => (s === "ORDER" ? "CHAOS" : "ORDER");
    const keep = 7; // お知らせの表示秒
    // 本人視点: 出来事の当事者の選手ID（自動ハイライトが「本人が映していた場面か」を決める。観戦・本人不明のときは付けない）
    const localId = localPlayer?.id;
    const who = (e: any): Partial<Notice> => !localId ? {} : {
      localId, killerId: byName(e.KillerName)?.id,
      assistIds: (Array.isArray(e.Assisters) ? e.Assisters : []).map((n: string) => byName(n)?.id).filter((x: unknown): x is string => !!x),
    };
    for (const e of events) {
      const t = e.EventTime as number;
      const killerSide = byName(e.KillerName)?.side ?? (e.KillerName?.startsWith?.("Minion_T100") ? "ORDER" : e.KillerName?.startsWith?.("Minion_T200") ? "CHAOS" : undefined);
      const recent = programTime - t <= keep;
      switch (e.EventName) {
        case "TurretKilled": {
          const m = String(e.TurretKilled).match(/Turret_T(1|2)_/);
          if (m) {
            const owner: Side = m[1] === "1" ? "ORDER" : "CHAOS";
            towers[other(owner)]++;
            if (recent) notices.push({ id: `t${e.EventID}`, kind: "tower", side: other(owner), title: "タワー破壊", at: t, until: t + keep });
          } else unknownObjective = true;
          break;
        }
        case "InhibKilled": {
          const m = String(e.InhibKilled).match(/Barracks_T(1|2)_/);
          if (m && recent) { const owner: Side = m[1] === "1" ? "ORDER" : "CHAOS"; notices.push({ id: `i${e.EventID}`, kind: "inhib", side: other(owner), title: "インヒビター破壊", at: t, until: t + keep }); }
          break;
        }
        case "DragonKill":
          // 実況が「次の出現まで」を数えるための過去の討伐の記録（表示には出さない。id が hist: の出来事は表示用の notices から外す）
          notices.push({ id: `hist:d${e.EventID}`, kind: "info", side: killerSide ?? null, title: e.DragonType === "Elder" ? "elder" : "dragon", at: t, until: t });
          if (killerSide) {
            if (e.DragonType !== "Elder") drakes[killerSide].push(String(e.DragonType));
            if (e.DragonType === "Elder") teams[killerSide === "ORDER" ? 0 : 1].elderBuff = { until: t + 150, src: pl.src };
            if (recent) notices.push({ id: `d${e.EventID}`, kind: "dragon", side: killerSide, title: dragonJa(e.DragonType), sub: e.Stolen === "True" ? "スティール" : undefined, at: t, until: t + keep, ...who(e) });
          } else unknownObjective = true;
          break;
        case "BaronKill":
          notices.push({ id: `hist:b${e.EventID}`, kind: "info", side: killerSide ?? null, title: "baron", at: t, until: t });
          if (killerSide) {
            barons[killerSide]++;
            teams[killerSide === "ORDER" ? 0 : 1].baronBuff = { until: t + 180, src: pl.src };
            if (recent) notices.push({ id: `b${e.EventID}`, kind: "baron", side: killerSide, title: "バロン獲得", sub: e.Stolen === "True" ? "スティール" : undefined, at: t, until: t + keep, ...who(e) });
          } else unknownObjective = true;
          break;
        case "HordeKill":
          if (killerSide) grubs[killerSide]++; else unknownObjective = true;
          break;
        case "HeraldKill":
          if (killerSide) heralds[killerSide]++;
          if (killerSide && recent) notices.push({ id: `h${e.EventID}`, kind: "herald", side: killerSide, title: "ヘラルド獲得", at: t, until: t + keep, ...who(e) });
          break;
        case "ChampionKill":
          if (killerSide && recent) {
            const vp = byName(e.VictimName); const kp = byName(e.KillerName);
            notices.push({ id: `k${e.EventID}`, kind: "kill", side: killerSide, title: `${kp?.champ.name ?? "?"} → ${vp?.champ.name ?? "?"}`, icon: kp?.champ.img, at: t, until: t + 5, killer: kp?.champ.name, victim: vp?.champ.name, victimIcon: vp?.champ.img, assistIcons: (Array.isArray(e.Assisters) ? e.Assisters : []).map((n: string) => byName(n)?.champ.img).filter((x: unknown): x is string => !!x), ...who(e), ...(localId ? { victimId: vp?.id } : {}) });
          }
          break;
        case "Multikill": {
          // API が確定した連続キル（KillStreak 2〜5）。実況はこれを優先して使う
          const kp = byName(e.KillerName);
          const n = Number(e.KillStreak);
          if (killerSide && recent && n >= 2) notices.push({ id: `m${e.EventID}`, kind: "multikill", side: killerSide, title: `${kp?.champ.name ?? "?"} ${["", "", "ダブル", "トリプル", "クアドラ", "ペンタ"][Math.min(5, n)]}キル`, icon: kp?.champ.img, at: t, until: t + keep, killer: kp?.champ.name, streak: n, ...who(e) });
          break;
        }
        case "FirstBlood":
          if (recent) notices.push({ id: `fb${e.EventID}`, kind: "firstblood", side: byName(e.Recipient)?.side ?? null, title: "ファーストブラッド", at: t, until: t + keep, ...(localId ? { localId, killerId: byName(e.Recipient)?.id, assistIds: [] } : {}) });
          break;
        case "Ace":
          if (recent) notices.push({ id: `a${e.EventID}`, kind: "ace", side: e.AcingTeam ? sideOfTeam(e.AcingTeam) : null, title: "エース", at: t, until: t + keep });
          break;
        case "GameEnd":
          this.gameEndSeenAt ??= t;
          if (this.gameEndResult == null && (e.Result === "Win" || e.Result === "Lose")) this.gameEndResult = e.Result;
          break;
      }
    }
    if (evOk) {
      for (const [i, s] of (["ORDER", "CHAOS"] as Side[]).entries()) {
        // 観戦の eventdata に塔の出来事が全部出るかは未実測。観戦では塔数も観戦HUDの読取値だけを使う
        if (this.mode !== "spectator") teams[i].towers = { v: towers[s], src: pl.src, at: programTime };
        // ドラゴン・バロン・グラブは、取得側を一意に照合できない出来事が1件でもあれば数を出さない
        // 観戦の eventdata にはドラゴン・バロン・グラブが出ない（OpenForestUI docs/api 実測 16.12）。0 を作らず観戦HUDの読取値だけを使う。
        if (!unknownObjective && this.mode !== "spectator") {
          teams[i].dragons = { v: drakes[s], src: pl.src, at: programTime };
          teams[i].barons = { v: barons[s], src: pl.src, at: programTime };
          teams[i].grubs = { v: grubs[s], src: pl.src, at: programTime };
        }
      }
    }
    if (teamHud?.v && this.mode === "spectator") {
      for (const t of teams) {
        const o = teamHud.v[t.side];
        if (typeof o?.towers === "number") t.towers = { v: o.towers, src: "spectator-hud", at: teamHud.at };
        if (typeof o?.grubs === "number") t.grubs = { v: o.grubs, src: "spectator-hud", at: teamHud.at };
        if (typeof o?.barons === "number") t.barons = { v: o.barons, src: "spectator-hud", at: teamHud.at };
        if (Array.isArray(o?.dragons)) t.dragons = { v: o.dragons, src: "spectator-hud", at: teamHud.at };
      }
    }
    // パワープレイ: バロン獲得時点と今のチームゴールド差の変化。同じ種類・精度の測定どうしでだけ比べる。
    const gb = teams[0].gold, gr = teams[1].gold;
    if (gb && gr && gb.kind === gr.kind) {
      const prec = Math.max(gb.precision ?? 1, gr.precision ?? 1);
      const last = this.goldDiffHist[this.goldDiffHist.length - 1];
      if (!last || programTime > last.t) this.goldDiffHist.push({ t: programTime, diff: gb.v - gr.v, kind: gb.kind, precision: prec });
      else if (programTime < last.t - 1) this.goldDiffHist = this.goldDiffHist.filter((h) => h.t <= programTime).concat({ t: programTime, diff: gb.v - gr.v, kind: gb.kind, precision: prec });
      if (this.goldDiffHist.length > 4000) this.goldDiffHist.splice(0, 1000);
      for (const [i, t] of teams.entries()) {
        if (!t.baronBuff) continue;
        const t0 = t.baronBuff.until - 180;
        // 獲得時刻の前後3秒以内の測定だけを基準にする（無ければ出さない）
        const base = [...this.goldDiffHist].reverse().find((h) => h.t <= t0 + 1 && h.t >= t0 - 3 && h.kind === gb.kind);
        if (base) {
          const sign = i === 0 ? 1 : -1;
          t.baronBuff.powerplay = { v: sign * ((gb.v - gr.v) - base.diff), precision: Math.max(prec, base.precision) };
        } else t.baronBuff.powerplay = null;
      }
    }
    // バロン効果: 期限か、獲得チームの全員が倒れたら消す
    for (const t of teams) {
      if (t.baronBuff && (programTime >= t.baronBuff.until)) t.baronBuff = null;
      if (t.elderBuff && programTime >= t.elderBuff.until) t.elderBuff = null;
    }

    const onRift = Number(clock?.v?.mapNumber) === 11;
    const uniqueRole = (p: PlayerView) => onRift && p.role != null &&
      players.filter((x) => x.side === p.side && x.role === p.role).length === 1;
    let soleOpponent: PlayerView | undefined;
    if (localPlayer) {
      const local = localPlayer;
      const enemies = players.filter((p) => p.side !== local.side);
      soleOpponent = enemies.length === 1 ? enemies[0] : undefined;
      const sameRole = uniqueRole(local) ? enemies.find((p) => p.role === local.role && uniqueRole(p)) : undefined;
      let lastCombat: { opponentId: string; at: number } | null = null;
      for (const e of events) {
        // ポジションが空のボット戦では役割で相手を決められない。最後に戦った相手を次の交戦まで対面として持ち続ける
        if (e.EventName !== "ChampionKill" || e.EventTime > programTime) continue;
        const killer = byName(e.KillerName), victim = byName(e.VictimName);
        const assists = Array.isArray(e.Assisters) && e.Assisters.some((name: string) => byName(name)?.id === local.id);
        const opponent = victim?.id === local.id ? killer : (killer?.id === local.id || assists) ? victim : undefined;
        if (opponent && opponent.side !== local.side && (!lastCombat || e.EventTime >= lastCombat.at)) {
          lastCombat = { opponentId: opponent.id, at: e.EventTime };
        }
      }
      const matchup = sameRole ? { opponentId: sameRole.id, basis: "role" as const }
        : soleOpponent ? { opponentId: soleOpponent.id, basis: "only-opponent" as const }
        : lastCombat ? { opponentId: lastCombat.opponentId, basis: "recent-combat" as const }
        : null;
      base.pov = { playerId: local.id, matchup, lastCombatAt: lastCombat?.at ?? null };
    }

    // 順番しか分からない相手同士の差は、対面の差として表示しない。
    const rows: LaneRow[] = [];
    for (let i = 0; i < 5; i++) {
      const b = byId.get(`ORDER-${i}`) ?? null;
      const r = byId.get(`CHAOS-${i}`) ?? null;
      let diff: LaneRow["diff"] = null;
      const paired = b && r && ((b.role === r.role && uniqueRole(b) && uniqueRole(r)) ||
        (soleOpponent && players.length === 2));
      if (paired && b?.itemValue && r?.itemValue && Math.abs(b.itemValue.at - r.itemValue.at) < 0.01) {
        const d = b.itemValue.v - r.itemValue.v;
        diff = { value: Math.abs(d), leader: d > 0 ? "ORDER" : d < 0 ? "CHAOS" : null, kind: "itemValue", precision: 1 };
      }
      rows.push({ blue: b, red: r, diff });
    }

    const focus = players.find((p) => p.id === this.focusId) ?? (this.mode === "spectator" ? players.find((p) => p.id === "ORDER-2") ?? null : null);
    let focusStats: FocusStats | null = null;
    let focusSkills: FocusSkill[] = [];
    if (focus) {
      const isLocal = !!ap && focus === localPlayer;
      // 画面から読んだ自分のスキル欄の値を使ってよいか（本人視点・注目選手が本人・リプレイ場面でない）。使うのは本人の枠のこの値だけ
      this.cooldownFocusLocal = isLocal && this.mode === "pov";
      this.cooldownGateOpen = cooldownUseAllowed({ mode: this.mode, focusIsLocal: isLocal, sceneName: scene.name });
      // 数値・習得ランクは本人（activeplayer）の分だけ。観戦の注目選手はスキル絵（Data Dragon）の同定だけで、ランクは出さない（null）
      if (isLocal) {
        const cs = ap!.v?.championStats;
        const values: FocusStats = {
          ad: finiteNumber(cs?.attackDamage), ap: finiteNumber(cs?.abilityPower), armor: finiteNumber(cs?.armor),
          mr: finiteNumber(cs?.magicResist), as: finiteNumber(cs?.attackSpeed), ms: finiteNumber(cs?.moveSpeed),
        };
        if (Object.values(values).some((value) => value != null)) focusStats = values;
      }
      const assets = this.dd.abilities(focus.champ.key);
      focusSkills = ABILITY_SLOTS.map((slot) => {
        const live = isLocal ? ap!.v?.abilities?.[slot] : undefined, asset = assets[slot];
        const rank = finiteNumber(live?.abilityLevel);
        const activeId = typeof live?.id === "string" ? live.id : "";
        const sameAbility = !activeId || !asset?.id || activeId.toLowerCase() === asset.id.toLowerCase();
        const observedName = typeof live?.displayName === "string" ? live.displayName : "";
        // クールダウンは Live Client に無い。取得元は2つだけ。
        // (1) 本人視点で注目選手が本人のとき: OBS の GAME_LIVE の自分のスキル欄の読み取り（pov-screen。Q/W/E/R）。期限切れ（TTL.hud）・習得ランク 0・読めない欄は null
        // (2) それ以外: 観戦画面の読み取り（spectator-hud）が R に付けた値だけ（Q/W/E・パッシブは取得元が無いので null）
        let cdState: CdState | null; let remaining: number | null;
        if (this.cooldownGateOpen) {
          const rd = slot !== "Passive" && povCd && rank !== 0 ? povCd.v?.slots?.[slot as CdSlot] : undefined;
          const patch = rd ? toFocusPatch(rd) : { state: null, remaining: null };
          cdState = patch.state; remaining = patch.remaining;
          // 読んだ時刻から進んだ分だけ残り秒を減らす。0 以下になったら次の読みまで不明（ready と決めつけない）
          if (cdState === "cooldown" && remaining != null && povCd) {
            const left = remaining - Math.max(0, programTime - povCd.at);
            if (left > 0.05) remaining = Math.round(left * 10) / 10; else { cdState = null; remaining = null; }
          }
        } else {
          const cd = slot === "R" ? focus.ult : null;
          cdState = cd?.state?.v ?? null;
          remaining = cd?.state?.v === "cooldown" && cd.remaining ? cd.remaining.v : null;
        }
        return {
          slot, name: observedName || (sameAbility ? asset?.name : undefined) || "",
          img: sameAbility ? asset?.img ?? "" : "",
          rank: slot !== "Passive" && rank != null && Number.isInteger(rank) && rank >= 0 && rank <= 18 ? rank : null,
          state: cdState, remaining,
        };
      });
    }
    for (const p of players) p.focused = !!focus && p.id === focus.id;

    base.teams = teams;
    // 試合後のスタッツ用の測定値（ダメージの値は Live Client に無いので作らない。ゴールド差の推移は測定点だけ・間引いて渡す）
    {
      const h = this.goldDiffHist; const step = Math.max(1, Math.ceil(h.length / 90));
      const pts = h.filter((_, i) => i % step === 0 || i === h.length - 1).map((x) => ({ t: x.t, diff: x.diff }));
      const kind = h.length ? h[h.length - 1].kind : null;
      const herOk = !unknownObjective && this.mode !== "spectator" && evOk;
      base.stats = {
        winner: this.result?.winner ?? null, duration: this.result?.duration ?? "", rows: [], damage: null,
        goldDiff: pts.length > 1 ? pts : null, goldDiffSrc: null, goldDiffKind: kind === "itemValue" || kind === "gold" ? kind : null,
        bans: this.bansView, heralds: herOk ? { blue: heralds.ORDER, red: heralds.CHAOS } : null,
      };
    }
    base.rows = rows;
    const patch = /^16\.(\d+)\./.exec(this.dd.version);
    const classicTimerRulesKnown = clock?.src === "fixture" || (patch != null && Number(patch[1]) >= 1 && Number(patch[1]) <= 23);
    if (clock?.v?.mapNumber === 11 && clock.v.gameMode === "CLASSIC" && !base.clock?.paused && evOk && classicTimerRulesKnown) {
      const simulated = clock.src === "fixture";
      base.objectiveTimers = objectiveTimers(
        programTime, events, (name) => name == null ? undefined : byName(name)?.side,
        simulated ? "observer" : localPlayer?.side ?? null,
        simulated || this.mode !== "spectator",
      );
    }
    base.focus = focus ? { ...focus, stats: focusStats, skills: focusSkills, selected: focus.id === this.focusId } : null;
    this.lastNotices = notices; // 実況は表示の4件制限の前の全件を見る（集団戦の連続キルを落とさない）
    base.notices = [...notices.filter((n) => !n.id.startsWith("hist:")), ...this.operatorNotices.filter((n) => n.until > programTime)].sort((a, b) => a.at - b.at).slice(-4);
    base.stale = !clock;
    return base;
  }

  get gameEndAt(): number | null { return this.gameEndSeenAt; }
  get gameEndOutcome(): "Win" | "Lose" | null { return this.gameEndResult; }
  get localSide(): Side | null { return this.localSideSeen; }

  /**
   * CS の刻み。Live Client API の playerlist の creepScore は、11/20 の録画（18-03-00.mp4）の同じフレームで
   * Tab の値 33→30・9→0・35→30・44→40 のように、全員が10の位で切り捨てた値で届いていた（v7 の表）。
   * そのため、10の倍数でない値をその選手で一度でも見るまでは「10刻み」として扱う。
   * （旧版は +10 の変化を2回見るまで「正確」と扱い、0・10・20 を正確な値として出していた＝録画の 3→0・9→0 の原因）
   */
  private csStep(id: string, v: unknown): number {
    const n = Number(v);
    if (!Number.isFinite(n)) return 10;
    const c = this.csSeen.get(id);
    if (!c) { this.csSeen.set(id, { last: n, steps: 0, allTen: n % 10 === 0 }); return n % 10 === 0 ? 10 : 1; }
    if (n !== c.last) { c.steps++; c.last = n; }
    if (n % 10 !== 0) c.allTen = false;
    return c.allTen ? 10 : 1;
  }

  private player(p: any, id: string, side: Side, order: number, role: string | null, pl: Held<any[]>): PlayerView {
    const c = this.dd.champByName(String(p.championName ?? ""), p.rawChampionName);
    const at = pl.at; const src = pl.src;
    const items: ItemView[] = [];
    let trinket: ItemView | null = null;
    let wards: number | null = null;
    let value = 0; let valueKnown = Array.isArray(p.items);
    for (const it of p.items ?? []) {
      const d = this.dd.item(Number(it.itemID));
      if (!d) { valueKnown = false; continue; }
      const count = Number(it.count ?? 1);
      const view: ItemView = { slot: Number(it.slot), id: Number(it.itemID), img: d.img, name: d.name, count: count > 1 ? count : null, value: d.total * count };
      value += d.total * count;
      if (Number(it.slot) === 6 || d.tags.includes("Trinket")) trinket = view;
      else items.push(view);
      if (d.tags.includes("Vision") && !d.tags.includes("Trinket")) wards = (wards ?? 0) + count;
    }
    items.sort((a, b) => a.slot - b.slot);
    const spells = ["summonerSpellOne", "summonerSpellTwo"].map((k) => {
      const s = p.summonerSpells?.[k];
      const d = s ? this.dd.spell(String(s.displayName ?? ""), s.rawDisplayName) : null;
      return d ? { key: d.key, img: d.img, name: d.name, state: null, remaining: null } : { key: "", img: "", name: "", state: null, remaining: null };
    });
    const ks = p.runes?.keystone?.id ? this.dd.rune(Number(p.runes.keystone.id)) : null;
    const sec = p.runes?.secondaryRuneTree?.id ? this.dd.rune(Number(p.runes.secondaryRuneTree.id)) : null;
    const sc = p.scores;
    const resourceless = !!c && ["None", "", "Blood Well", "Courage", "Rage", "Fury", "Heat", "Ferocity", "Grit", "Shield", "Flow"].includes(c.partype) && c.partype !== "Mana" && c.partype !== "Energy";
    return {
      id, side, order, role,
      player: String(p.riotIdGameName ?? (p.riotId ? String(p.riotId).split("#")[0] : p.summonerName ?? "")),
      champ: c ? { key: c.key, name: c.name, en: c.en, img: c.img, loading: c.loading, ultImg: c.ultImg } : { key: "", name: String(p.championName ?? "?"), en: String(p.championName ?? "?"), img: "", loading: "", ultImg: "" },
      level: typeof p.level === "number" ? { v: p.level, src, at } : null,
      kda: sc ? { v: [sc.kills, sc.deaths, sc.assists], src, at } : null,
      cs: sc && typeof sc.creepScore === "number" ? { v: sc.creepScore, src, at } : null,
      csPrecision: this.mode === "spectator" ? 10 : this.csStep(id, sc?.creepScore),
      vision: sc && typeof sc.wardScore === "number" ? { v: Math.floor(sc.wardScore), src, at } : null,
      wards: wards == null ? null : { v: wards, src, at },
      items: Array.isArray(p.items) ? { v: items, src, at } : null,
      trinket,
      itemValue: valueKnown ? { v: value, src, at } : null,
      gold: null,
      spells,
      keystone: ks ? { id: Number(p.runes.keystone.id), img: ks.img, name: ks.name } : null,
      secondary: sec ? { id: Number(p.runes.secondaryRuneTree.id), img: sec.img, name: sec.name } : null,
      ult: null,
      hp: null,
      resource: null,
      resourceless,
      dead: typeof p.isDead === "boolean" ? { v: { isDead: p.isDead, respawnAt: p.isDead && typeof p.respawnTimer === "number" ? at + p.respawnTimer : null }, src, at } : null,
      focused: false,
    };
  }
}

/** 0〜1 に収める。数でない値は 0 にせず null（欠測）にする */
function clamp01(x: number): number | null { return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : null; }

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function observedBar(current: unknown, maximum: unknown) {
  const cur = finiteNumber(current), max = finiteNumber(maximum);
  if (cur == null || max == null || cur < 0 || max <= 0) return null;
  return { ratio: Math.min(1, cur / max), cur: Math.round(cur), max: Math.round(max) };
}

export function rosterSignature(list: any): string {
  if (!Array.isArray(list) || list.length === 0) return "";
  return list.map((p) => `${p.team}:${p.championName}:${p.riotId ?? p.summonerName ?? ""}`).sort().join("|");
}

function dragonJa(t: string): string {
  const m: Record<string, string> = { Fire: "インファーナル", Earth: "マウンテン", Water: "オーシャン", Air: "クラウド", Hextech: "ヘクステック", Chemtech: "ケミテック", Elder: "エルダー" };
  return `${m[t] ?? t}ドラゴン`;
}

export function sourced<T>(v: T, src: Provenance, at: number): Sourced<T> { return { v, src, at }; }
