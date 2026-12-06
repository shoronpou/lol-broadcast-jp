// 自動実況・解説の台詞づくり（声の合成とは分ける）。v8 V4・v7「日本語キャスターの比較と今回の会話設計」・v6 H3。
// 入力は Program の時刻までに確定した表示用状態だけ（model.build の結果と、件数制限前の出来事）。API が先に知っていても、映像に出る前の出来事は話さない。
// 役割: pbp = 実況（誰が・どこで・どう動いたかを1〜3秒の短い句で。結果をすぐ言う→短い反応→次へ）
//       color = 解説（根拠を1つ→判断→次に見る点。4〜9秒を1文ずつに分ける。確定していないことは条件形）
// 会話: どちらからでも話題を始められる。返しは replyTo で前の台詞に結び、前の台詞が捨てられたら返しも捨てる。
// v9: ほぼ途切れず話す。静かな時間は、Live Client／LCU の値に紐づく話題（装備差・CS・視界・レベル・コア数・復活・オブジェクト・タワー・ドラゴン）を、
//   自分の台詞の読み終わり見込み（freeAt）に合わせて次々に出す。実況が事実、解説が意味（数字は「コア何個分」「何キルリード」に直す）。
//   交戦（10秒以内に2キル以上）は実況の短文連鎖だけ。6秒途切れたら実況が「N対M」で締め→約1秒あけて実況が問い→解説が原因1〜2個。
// 話さないもの: 確定していない獲得側・数、欠測の値（0 として扱わない）、10刻みの CS の差、古い出来事、映像より先の出来事、
//               根拠のない予測・選手の経歴・映像でしか分からないこと（視線・位置取り）。話題が尽きたらゲーム音を聞かせる。
// 台詞に選手名（Riot ID）は出さない。呼び方はチャンピオン名とチーム名（ブルー/レッド）。
// 実在の配信者の決まり文句は使わない（許諾の対象外）。話し方の型（順序・長さ・条件の挟み方）だけを使う。
import type { Notice, PlayerView, PublicState, SceneName, Side } from "../shared/types.js";
import { hypeOf, irodoriSeconds, IRODORI_VOICES } from "./irodori.js";
import { CLASSIC_OBJECTIVE_TIMING } from "./objective-timers.js";

export type Role = "pbp" | "color";
export type Move = "call" | "react" | "ask" | "answer" | "explain" | "bridge" | "wrap";
/** observed = 画面で確かめられる事実／derived = 確かめた値から計算した事実／conditional = 条件つきの見立て */
export type Basis = "observed" | "derived" | "conditional";
export interface CueLine {
  id: string;
  role: Role;
  /** 字幕に出す文 */
  text: string;
  /** 読み上げる文（数字・略語を読み方に直したもの）。無ければ text */
  speech?: string;
  /** 根拠の出来事のゲーム時刻 */
  at: number;
  /** これより前のゲーム時刻には読まない（前の台詞が読み終わる見込み） */
  notBefore?: number;
  /** これより後のゲーム時刻になったら読まずに捨てる */
  expiresAt: number;
  /** 大きいほど先に読む（8 以上は重要な実況。3 以下は静かな時間の話題で、重要な実況が来たら捨てる） */
  priority: number;
  generation: number;
  move?: Move;
  topicId?: string;
  /** この台詞への返しなら、元の台詞の id。元が読まれなかったら、この台詞も読まない */
  replyTo?: string | null;
  evidenceIds?: string[];
  basis?: Basis;
  /** 作ったときの番組の場面 */
  viewMode?: SceneName;
  critical?: boolean;
}

const TEAM: Record<Side, string> = { ORDER: "ブルー", CHAOS: "レッド" };
const OTHER: Record<Side, Side> = { ORDER: "CHAOS", CHAOS: "ORDER" };
const MULTI = ["", "", "ダブルキル", "トリプルキル", "クアドラキル", "ペンタキル"];
const LEGENDARY_MIN = 2200; // これ以上の価格の装備を「完成」として話す
const CALM_SCENES: SceneName[] = ["live", "objective", "split-live"];

// ---------- 読み（字幕と読み上げを分ける。v8 V3.5） ----------
const DIG = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
/** 0〜99999999 の整数を漢数字の読みにする（例 1700 → 千七百、12400 → 一万二千四百） */
export function yomi(n: number): string {
  n = Math.round(Math.abs(n));
  if (n === 0) return "ゼロ";
  const under = (x: number) => {
    let s = "";
    const parts: [number, string][] = [[1000, "千"], [100, "百"], [10, "十"]];
    for (const [u, k] of parts) { const d = Math.floor(x / u); if (d) s += (d === 1 ? "" : DIG[d]) + k; x %= u; }
    return s + (x ? DIG[x] : "");
  };
  const man = Math.floor(n / 10000), rest = n % 10000;
  return (man ? under(man) + "万" : "") + (rest ? under(rest) : "");
}
/** 金額を百の位で丸めた読み（約千七百）と字幕（1.7K） */
export function goldWords(v: number): { text: string; speech: string } {
  const r = Math.round(v / 100) * 100;
  return { text: r >= 1000 ? `${(r / 1000).toFixed(1)}K` : String(r), speech: `約${yomi(r)}` };
}
/** 字幕の略語を読み方へ（CS・KDA・K 表記の数） */
export function toSpeech(s: string): string {
  return s.replace(/([ァ-ヶー]) (?=[ァ-ヶー])/g, "$1").replace(/CS/g, "シーエス").replace(/KDA/g, "ケーディーエー").replace(/(\d+(?:\.\d)?)K/g, (_m, x) => `約${yomi(Number(x) * 1000)}`)
    .replace(/(\d+)/g, (_m, x) => yomi(Number(x)));
}

/** 同じ型の台詞が続かないよう、候補を順に回す */
class Pool {
  private i = new Map<string, number>();
  pick<T>(key: string, arr: T[]): T { const k = this.i.get(key) ?? 0; this.i.set(key, k + 1); return arr[k % arr.length]; }
  reset() { this.i.clear(); }
}

// ---------- 数字を「意味」に直す（v9。生の数字をそのまま読まず、試合での意味にして言う） ----------
/** 完成品1つの値段の目安（これで割って「コア何個分」と言う） */
const CORE_GOLD = 3000;
/** 装備・ゴールドの差を、コア何個分かの言い方に（使うときは「〜の差で」と続ける） */
export function coreWords(d: number): string {
  const n = Math.abs(d) / CORE_GOLD;
  return n < 0.5 ? "コア半個分に届かない" : n < 0.85 ? "コア半個分ほど" : n < 1.5 ? "コア1個分ほど" : `コア${Math.round(n)}個分ほど`;
}
/** 復活までの残りを、戻ってくる目安の言い方に */
export function waitWords(left: number): string {
  return left >= 25 ? "30秒近く" : left >= 15 ? `あと${Math.round(left / 5) * 5}秒ほど` : "もうすぐ";
}
/** 残り秒を、カウントダウンの言い方に（1分・30秒・10秒の前後） */
function countWords(left: number): string {
  return left >= 50 ? "1分" : left > 12 ? `${Math.max(15, Math.round(left / 5) * 5)}秒` : `${Math.max(1, Math.round(left))}秒`;
}
/** 装備名のカタカナの間の空白を詰める（字幕でも） */
const tight = (s: string) => s.replace(/([ァ-ヶー]) (?=[ァ-ヶー])/g, "$1").replace(/([ァ-ヶー]) (?=[ァ-ヶー])/g, "$1");

interface TopicSeen { fp: string; at: number }
interface KillRec { at: number; side: Side | null; killer: string; victim: string; id: string }
interface Cluster { ks: KillRec[]; lastAt: number; wrapped: boolean }
/** 台詞の1行分（chain で つなぐ） */
interface U { role: Role; text: string; speech?: string; basis?: Basis; ev?: string[]; p?: number; move?: Move }

const OBJ_RULES = [["dragon", "ドラゴン", CLASSIC_OBJECTIVE_TIMING.dragon.interval], ["baron", "バロン", CLASSIC_OBJECTIVE_TIMING.baron.interval]] as const;
/** 交戦の決着・バロン・ドラゴンの直後、一般の話題（ゴールド差・キル数・KDA・視界など）を出さずに、その出来事の意味を話す時間（秒） */
const AFTER_BIG = 20;
/** 大きな出来事の直後に話してよい話題（意味の話題）。これ以外は一般の話題として止める */
const MEANING_TOPIC = /^(fcast:|dead$|baron:|after:|obj:|dragons$)/;
/** 同じ事実・同じ型の解説を言い直さない時間（秒）。状況が変われば（事実の指紋が変われば）すぐ言える */
const FACT_TTL = 90;
/** 交戦の3本目以降のキルを集める時間（秒）。この間に続いたキルは1回の台詞にまとめて言う */
const KILL_GATHER = 2.2;
/** 言い回しの型。静かな時間の話題（交戦・オブジェクトの流れを除く）で、同じ型を FACT_TTL 秒以内に2回言わない */
export const PHRASE_FAMILIES: ReadonlyArray<readonly [string, RegExp]> = [
  ["initiative", /主導権を握/],
  ["engage", /仕掛けやすい|仕掛け方を選べ|押し合いに勝ちやすい|正面から戦いやすい|仕掛けどころ|仕掛けたい|狙われると厳しい/],
  // 視界の話は、実況の事実でも解説の意味でも、どの話題から出ても90秒に1回まで（11/25: 視界の話題の言い直しが重大指摘だった）
  ["vision", /視界/],
];
/** 型ごとの言い直さない時間（秒）。視界の話は話題が少ないので60秒、ほかは FACT_TTL */
export const familyTtl = (family: string) => family === "vision" ? 60 : FACT_TTL;
const FAMILY_EXEMPT = /^(fcast:|dead$|after:|wrap|rp:|lv\d)/;

export class Commentator {
  private gen = -1;
  private spoken = new Set<string>();
  private killsBy = new Map<string, number[]>();
  private multiSaid = new Map<string, number>();
  private items = new Map<string, Set<number>>();
  private levels = new Map<string, number>();
  private lastTopicEval = -1;
  private topics = new Map<string, TopicSeen>();
  /** 記録で見たオブジェクトの討伐時刻（復活の時刻を言うため。見ていないものは言わない） */
  private objAt: { dragon?: number; baron?: number; elder?: boolean } = {};
  private recentKills: KillRec[] = [];
  private cluster: Cluster | null = null;
  private lastScene: SceneName | null = null;
  private resultSaid = false;
  private replaySaidFor: string | null = null;
  private primed = false;
  private pool = new Pool();
  private seq = 0;
  /** 二人の声が空く見込みのゲーム時刻（自分が出した台詞の長さから見積もる。静かな時間に間を空けず次の話題を出すため） */
  private freeAt = 0;
  /** 実況の出来事（割り込みで先に読まれる）の読み終わり見込み */
  private urgentEnd = 0;
  /** 交戦の3本目以降のキル。KILL_GATHER 秒たまるまで待って、1回の台詞にまとめる */
  private batch: { n: Notice; K: string; V: string; text: string; multi: string; pri: number }[] = [];
  /** 台詞の読み始め見込み（返しの notBefore に使う） */
  private estStart = new Map<string, number>();
  /** 交戦の締め・問い・原因が終わる見込みまで、静かな時間の話題を出さない */
  private holdUntil = 0;
  private lastSpikeAt = -1e9;
  private lvSeen = new Map<string, number>();
  /** そのレベルに上がったのを最初に見た時刻（待っている間に古くなったら捨てるため） */
  private firstSeenLv(id: string, lv: number, t: number): number { const k = `${id}:${lv}`; if (!this.lvSeen.has(k)) this.lvSeen.set(k, t); return this.lvSeen.get(k)!; }
  private lastAckAt = -1e9;
  private saidText = new Map<string, number>();
  /** 言った事実（キー＋その時の状況の指紋）。同じ指紋のまま FACT_TTL 秒以内に言い直さない。状況が変われば（指紋が変われば）すぐ言える */
  private facts = new Map<string, { fp: string; at: number }>();
  private factOk(key: string, fp: string, t: number): boolean { const s = this.facts.get(key); return !s || s.fp !== fp || t - s.at >= FACT_TTL; }
  private factSaid(key: string, fp: string, t: number) { this.facts.set(key, { fp, at: t }); }
  /** 同じ型の解説（言い回しの型）を続けて出さない。型ごとに最後に言った時刻 */
  private famAt = new Map<string, number>();
  private famBlocked(text: string, topicId: string | undefined, t: number): boolean {
    const fam = topicId && !FAMILY_EXEMPT.test(topicId) ? PHRASE_FAMILIES.find(([, re]) => re.test(text))?.[0] : undefined;
    return !!fam && t - (this.famAt.get(fam) ?? -1e9) < familyTtl(fam);
  }
  private goldHist: { t: number; d: number }[] = [];
  private lastTopicKey = "";
  /** 直前に解説が言った意味（次の実況の事実が「〜に加えて」と受けるため） */
  private prevMeaning: { key: string; group: string; anchor: string; side: Side | null; t: number } | null = null;
  /** 最初のドラゴンが出ていると言った時点で優勢だった側（取られたときに、その前振りと見比べて言う） */
  private dragonSetup: { side: Side; why: string; at: number } | null = null;
  /** 次のカウントダウンの時刻。その直前（6秒以内）は新しい話題を始めない（読み終わらないうちに数えどきが来て、声を切ることになるため） */
  private nextMarkAt: number | null = null;
  private lastCauseAt = -1e9;
  /** 直近の交戦の勝者（バロン・ドラゴンの前振りに使う）。前振りは1勝につき1回 */
  private lastWin: { side: Side; at: number; target?: "dragon" | "baron"; followed: boolean } | null = null;
  /** この時刻まで、一般の話題を出さずに出来事の意味を話す（交戦の決着・バロン・ドラゴン・エースの直後） */
  private bigUntil = -1e9;
  /** 最後に言ったキル数（広がった・縮まった・逆転で言い方を変える） */
  private lastScore: { b: number; r: number } | null = null;
  /** いま観測している画面の状態（橋渡しの台詞が、次のオブジェクトや復活待ちを確かめるため） */
  private curSt: PublicState | null = null;
  private curPlayers: PlayerView[] = [];
  /** 直前に言った、片方のチームの先行（装備・ゴールド・アルティメット）。交戦の解説が「先ほどの差が効きました」と結ぶため */
  private lastLead: { side: Side; kind: "gold" | "ult"; at: number } | null = null;
  /** 直近に出した「行けるか」の問い（リプレイの解説が、その問いに答えてから場面を説明する） */
  private lastForecast: { key: "dragon" | "baron"; at: number } | null = null;

  constructor(private opts: { maxAge?: number; /** 静かな時間に話題を探す最短の間隔（秒） */ topicEvery?: number; /** 同じ話題を再び出すまでの最短（秒） */ topicCooldown?: number } = {}) {}

  /** 状態の変化から新しい台詞を作る。programTime は Program に出ている時刻。 */
  observe(st: PublicState, notices: Notice[], programTime: number | null): CueLine[] {
    if (programTime == null || st.stale || !st.rows.length) return [];
    if (st.generation !== this.gen) this.reset(st.generation);
    const out: CueLine[] = [];
    const maxAge = this.opts.maxAge ?? 6;
    const scene = st.scene?.name ?? "live";
    const players = st.rows.flatMap((r) => [r.blue, r.red]).filter(Boolean) as PlayerView[];
    this.curSt = st; this.curPlayers = players;
    // 過去の討伐の記録（表示には出ない）から、オブジェクトの次の出現を数える。途中参加でも分かる
    for (const n of notices) if (n.id.startsWith("hist:")) {
      if (n.title === "dragon" || n.title === "elder") { this.objAt.dragon = Math.max(this.objAt.dragon ?? 0, n.at); if (n.title === "elder") this.objAt.elder = true; }
      else if (n.title === "baron") this.objAt.baron = Math.max(this.objAt.baron ?? 0, n.at);
    }
    notices = notices.filter((n) => !n.id.startsWith("hist:"));

    const add = (l: Omit<CueLine, "generation" | "expiresAt" | "viewMode"> & { ttl?: number }): CueLine | null => {
      if (this.spoken.has(l.id)) return null;
      this.spoken.add(l.id);
      if (programTime - l.at > maxAge && !l.replyTo) return null; // 古い出来事は話さない
      // 静かな時間の話題は、同じ文を2分以内に繰り返さない。
      // 同じ型の解説（「次を取った側が主導権を握る」「先に仕掛けやすい」）は FACT_TTL 秒以内に言い直さない（静かな時間の話題だけ）
      const fam = l.topicId && !FAMILY_EXEMPT.test(l.topicId) ? PHRASE_FAMILIES.find(([, re]) => re.test(l.text))?.[0] : undefined;
      if (fam && programTime - (this.famAt.get(fam) ?? -1e9) < familyTtl(fam)) return null;
      if (fam) this.famAt.set(fam, programTime);
      if (l.topicId) { const seen = this.saidText.get(l.text); if (seen != null && programTime - seen < 120) return null; this.saidText.set(l.text, programTime); }
      const { ttl, ...rest } = l;
      const notBefore = rest.notBefore ?? (rest.replyTo ? this.estStart.get(rest.replyTo) : undefined);
      const line: CueLine = { ...rest, notBefore, speech: rest.speech ?? tight(toSpeech(rest.text)), text: tight(rest.text), generation: this.gen, expiresAt: (notBefore ?? l.at) + (ttl ?? maxAge), viewMode: scene };
      this.reserve(line, programTime);
      out.push(line);
      return line;
    };
    const say: Say = (role, text, o = {}) =>
      add({ id: o.id ?? `${role}:${this.gen}:${++this.seq}`, role, text, speech: o.speech, at: o.at ?? programTime, notBefore: o.notBefore, priority: o.priority ?? 3, move: o.move, topicId: o.topicId, replyTo: o.replyTo ?? null, evidenceIds: o.evidenceIds ?? [], basis: o.basis ?? "observed", ttl: o.ttl });

    // 途中参加: 最初の観測では今の状態を覚えるだけで、過去の出来事・装備・レベルは話さない（試合の始まりの 0:15 までは開幕の話をする）
    if (!this.primed) {
      for (const n of notices) this.spoken.add(n.id);
      for (const p of players) { this.items.set(p.id, new Set((p.items?.v ?? []).map((i) => i.id))); if (p.level) this.levels.set(p.id, p.level.v); }
      this.goldSample(st, programTime);
      this.primed = true;
      this.lastScene = scene;
      this.freeAt = programTime;
      if (programTime <= 15 && CALM_SCENES.includes(scene)) this.opening(st, players, programTime, say);
      return this.finish(out);
    }
    if (this.freeAt < programTime) this.freeAt = programTime;
    this.goldSample(st, programTime);

    // --- 場面の切り替わり（リプレイ・決着） ---
    if (scene !== this.lastScene) {
      const prev = this.lastScene;
      this.lastScene = scene;
      if ((prev === "replay" || prev === "split-replay") && CALM_SCENES.includes(scene)) {
        this.freeAt = programTime; this.urgentEnd = programTime; this.holdUntil = 0;
        if (!this.lastWin || programTime - this.lastWin.at >= 45) this.backToLive(st, programTime, say);
        else {
          this.bigUntil = Math.max(this.bigUntil, programTime + 6);
          this.objectiveFollowUp(st, players, programTime, say);
        }
      }
    }
    if ((scene === "replay" || scene === "split-replay") && st.scene.replayClock && this.replaySaidFor !== `${st.scene.since}`) {
      this.replaySaidFor = `${st.scene.since}`;
      this.replayTalk(st, programTime, say);
    }
    if (scene === "result" && st.result && !this.resultSaid) { this.resultSaid = true; this.resultTalk(st, programTime, say); }
    // 決着の確認待ち・待機・戦績・デスクでは新しい試合中の実況をしない
    if (["ending", "waiting", "stats", "desk", "intro", "picks", "result"].includes(scene)) return this.finish(out);

    // --- 出来事（実況。結果をすぐ言う→短い反応） ---
    for (const n of [...notices].sort((a, b) => a.at - b.at)) {
      if (n.at > programTime + 0.25) continue; // 映像より先は話さない（念のため二重に確かめる）
      if (this.spoken.has(n.id)) continue; // 同じ出来事を2回数えない（連続キルの数え間違いを防ぐ）
      this.event(n, st, players, programTime, scene, say);
    }

    this.flushKills(programTime, say);

    // --- 交戦の締め: キルの連鎖が6秒途切れたら、実況が「N対M」で締め→問い→解説が原因 ---
    const cl = this.cluster;
    if (cl && !cl.wrapped && cl.ks.length >= 2 && programTime - cl.lastAt >= 6) {
      cl.wrapped = true;
      if (CALM_SCENES.includes(scene) || scene === "fight") { if (programTime - cl.lastAt < 20) this.fightClose(cl, st, players, programTime, say); }
    }

    const fighting = this.inFight(programTime);
    const afterBig = programTime < this.bigUntil;
    // --- 装備の完成（実況が事実、解説が意味）・レベル6/11/16 ---
    // 声がふさがっている間や、直前に話したばかりのときは見送る（記録は更新せず、空いたら次の観測で言う）。同時に何人も上がっても1本ずつ
    for (const p of players) {
      const now = new Set((p.items?.v ?? []).map((i) => i.id));
      const before = this.items.get(p.id);
      let hold = false;
      if (p.items && before && scene !== "fight" && !fighting && !afterBig) {
        const fresh = p.items.v.filter((it) => !before.has(it.id) && (it.value ?? 0) >= LEGENDARY_MIN && it.count == null);
        if (fresh.length) {
          if (this.freeAt - programTime < 4 && programTime - this.lastSpikeAt >= 8) { this.itemDone(p, fresh[0], st, players, programTime, say); this.lastSpikeAt = programTime; } else hold = true;
        }
      }
      if (p.items && !hold) this.items.set(p.id, now);
      if (p.level) {
        const lv0 = this.levels.get(p.id);
        let lvHold = false;
        if (lv0 != null && scene !== "fight" && !fighting && !afterBig) {
          const lv = [6, 11, 16].find((x) => lv0 < x && p.level!.v >= x);
          if (lv != null) {
            if (this.freeAt - programTime < 4 && programTime - this.lastSpikeAt >= 8 && programTime - this.firstSeenLv(p.id, lv, programTime) < 20) { this.levelSpike(p, lv, programTime, say); this.lastSpikeAt = programTime; }
            else if (programTime - this.firstSeenLv(p.id, lv, programTime) < 20) lvHold = true; // 20秒以内なら待つ。過ぎたら古い話なので捨てる
          }
        }
        if (!lvHold) this.levels.set(p.id, p.level.v);
      }
    }

    // --- オブジェクトのカウントダウン（60秒・30秒・10秒前）。静かな時間の間隔とは別に、その時刻を逃さず言う ---
    if (CALM_SCENES.includes(scene) && !fighting) this.countdowns(st, players, programTime, say);

    // --- 静かな時間: 二人の声が空く見込みになったら、根拠のある話題を次々に回す（途切れず話す） ---
    const every = this.opts.topicEvery ?? 0.5;
    if (CALM_SCENES.includes(scene) && !fighting && programTime >= this.holdUntil && !(this.nextMarkAt != null && this.nextMarkAt - programTime < 6) && programTime >= this.freeAt - 1.5 && programTime - this.lastTopicEval >= every) {
      this.lastTopicEval = programTime;
      if (!this.objectiveForecast(st, players, programTime, say)) this.calmTopic(st, players, programTime, say);
    }
    return this.finish(out);
  }

  private finish(out: CueLine[]): CueLine[] {
    return out.sort((a, b) => b.priority - a.priority || (a.notBefore ?? a.at) - (b.notBefore ?? b.at));
  }

  /** 10秒以内に2キル以上: 交戦中。解説の新しい話は出さない */
  private inFight(t: number): boolean {
    const c = this.cluster;
    return !!c && c.ks.length >= 2 && t - c.lastAt < 6;
  }

  /** 自分が出した台詞の読み終わりを見積もる（Irodori と同じ長さの式。合成待ちと交代の間を足す） */
  private reserve(l: CueLine, now: number) {
    const dur = irodoriSeconds(l.speech ?? l.text, IRODORI_VOICES[l.role].hype[hypeOf(l.priority)].rate) + 0.8;
    const urgent = (l.role === "pbp" && !l.replyTo && l.priority >= 6) || l.priority >= 8;
    let start: number;
    if (urgent) {
      // 優先度の高い実況は、静かな時間の台詞を押しのけて次に読まれる（CueQueue が低い優先度の待ちを捨てる）
      start = Math.max(l.notBefore ?? now, now + 0.4, this.urgentEnd);
      this.urgentEnd = start + dur;
      this.freeAt = this.urgentEnd;
    } else {
      start = Math.max(l.notBefore ?? now, now, this.freeAt);
      this.freeAt = start + dur;
    }
    this.estStart.set(l.id, start);
    if (this.estStart.size > 300) for (const k of [...this.estStart.keys()].slice(0, 100)) this.estStart.delete(k);
  }

  /** 台詞を順につなぐ（実況の事実→解説の意味→実況の相づち）。各行は前の行への返し */
  private chain(key: string, units: U[], say: Say, ttl = 10): CueLine | null {
    let prev: CueLine | null = null, first: CueLine | null = null;
    for (const u of units) {
      const l = say(u.role, u.text, { speech: u.speech, priority: u.p ?? 3, move: u.move ?? (u.role === "pbp" ? (prev ? "react" : "call") : "explain"), topicId: key, replyTo: prev?.id ?? null, basis: u.basis ?? "derived", evidenceIds: u.ev ?? [], ttl: prev ? ttl + 6 : ttl });
      if (!l) break;
      first ??= l; prev = l;
    }
    return first;
  }

  /** 解説の長い説明（25字以上）のあとの実況の短い相づち。20秒に1回まで */
  private ack(parent: CueLine, focus: string, t: number, say: Say, important = false): CueLine | null {
    // 静かな時間の相づちは30秒に1回まで。交戦の原因・バロンなど大きな出来事のあとの相づちのために、20秒分を空けておく
    // （静かな話題の相づちは、出来事が来ると読まれずに捨てられるのに待ちだけ進めてしまい、肝心の相づちが出なかった）
    if (parent.role !== "color" || parent.text.length < 25 || t - this.lastAckAt < (important ? 20 : 30)) return null;
    void focus;
    // 中身のない定型の相づち（「〜にも目を配りたい」「〜が次の焦点」）は出さない。前の話を受けて、画面で確かめられる次の出来事へ橋渡しできるときだけ言う（v11）
    const text = important ? this.afterFightBridge(t) : this.nextObjectiveBridge(t);
    if (!text) return null;
    const a = say("pbp", text, { replyTo: parent.id, priority: 2, move: "react", basis: "conditional", topicId: parent.topicId ?? "ack", ttl: 12 });
    if (a) this.lastAckAt = t;
    return a;
  }

  /** 次のドラゴン・バロンまでの時間（記録で見た討伐時刻＋復活規則から）。20秒〜5分半先のものだけ */
  private nextObjectiveBridge(t: number): string | null {
    const st = this.curSt;
    if (!st) return null;
    let best: { name: string; left: number } | null = null;
    for (const [key, name, respawn] of OBJ_RULES) {
      const next = this.nextObjective(st, key, respawn);
      if (next == null) continue;
      const left = next - t;
      if (left > 20 && left <= 330 && (!best || left < best.left)) best = { name, left };
    }
    if (!best) return null;
    const when = best.left >= 90 ? `あと${Math.round(best.left / 60)}分ほど` : `あと${Math.max(30, Math.round(best.left / 10) * 10)}秒ほど`;
    return this.pool.pick("bridgeObj", [`次の${best.name}は${when}。それまでに動ける側が主導権を握ります。`, `次の${best.name}まで${when}です。その前にどちらが準備を整えるか。`]);
  }

  /** 交戦の勝者がいて、負けた側が2人以上復活待ちなら、その時間をどう使うかへつなぐ */
  private afterFightBridge(t: number): string | null {
    const w = this.lastWin;
    if (!w) return null;
    const loser = OTHER[w.side];
    const waiting = this.curPlayers.filter((p) => p.side === loser && p.dead?.v.isDead && p.dead.v.respawnAt != null && p.dead.v.respawnAt - t >= 8).length;
    if (waiting < 2) return null;
    return `${TEAM[loser]}が戻るまでの時間を、${TEAM[w.side]}がどこで使うか。`;
  }

  // ---------- 出来事 ----------
  private event(n: Notice, st: PublicState, players: PlayerView[], t: number, scene: SceneName, say: Say) {
    const side = n.side ? TEAM[n.side] : null;
    const fight = scene === "fight";
    switch (n.kind) {
      case "kill": {
        if (!n.killer || !n.victim) { this.spoken.add(n.id); break; }
        const rec: KillRec = { at: n.at, side: n.side, killer: n.killer, victim: n.victim, id: n.id };
        this.recentKills.push(rec);
        this.holdUntil = Math.max(this.holdUntil, n.at + 6); // 続けて起きるかもしれないので、6秒は静かな時間の話題を出さない
        this.recentKills = this.recentKills.filter((k) => t - k.at < 60);
        if (this.cluster && !this.cluster.wrapped && n.at - this.cluster.lastAt <= 10) { this.cluster.ks.push(rec); this.cluster.lastAt = Math.max(this.cluster.lastAt, n.at); }
        else this.cluster = { ks: [rec], lastAt: n.at, wrapped: false };
        const nth = this.cluster.ks.length;
        const arr = (this.killsBy.get(n.killer) ?? []).filter((x) => n.at - x <= 10);
        arr.push(n.at); this.killsBy.set(n.killer, arr);
        // Multikill が同じ時刻のキルより先に来て、もう同じ数以上を言っていれば、ここではキルだけを言う
        const multi = arr.length >= 2 && (this.multiSaid.get(n.killer) ?? 0) < arr.length ? MULTI[Math.min(5, arr.length)] : "";
        if (arr.length === 1) this.multiSaid.set(n.killer, 0);
        else if (multi) this.multiSaid.set(n.killer, Math.max(this.multiSaid.get(n.killer) ?? 0, arr.length));
        const prevK = this.recentKills.filter((k) => k.id !== n.id && n.at - k.at <= 8 && n.at >= k.at).at(-1);
        const trade = !!(prevK && prevK.side && n.side && prevK.side !== n.side);
        const K = n.killer, V = n.victim;
        // 交戦中は、同じ「〜を倒した」が続かないよう、語尾と接続を変える（実況の短文連鎖）
        const text = multi ? this.pool.pick("mk", [`${K}、${V}まで取って${multi}！`, `${K}、${V}も落として${multi}！`])
          : trade ? (nth >= 3 ? this.pool.pick("tr3", [`${side}が返す！${K}が${V}を仕留めた！`, `${side}が取り返す、${K}が${V}を落とした！`]) : this.pool.pick("tr2", [`ただ${side}も返す、${K}が${V}を仕留めた！`, `${side}が返す！${K}が${V}を落とす！`]))
          : prevK ? (nth >= 3 ? this.pool.pick("fk3", [`まだ止まらない、${K}が${V}を落とす！`, `${K}、${V}までいった！`, `流れは${side}、${V}が落ちる！`]) : this.pool.pick("fk2", [`${K}、続けて${V}も落とす！`, `${K}がさらに${V}を仕留める！`, `続けて${V}まで！${K}！`]))
          : fight ? this.pool.pick("fk1", [`${K}が${V}を落とす！`, `${K}、${V}を取った！`])
          : this.pool.pick("k", [`${K}が${V}を倒した！`, `${V}を落とした、${K}！`, `${K}、${V}を仕留めた！`]);
        // 段: 単独キル=3（6〜）、交戦のキル連鎖=3（7）、ダブル以上=4（8）、ペンタ=5（10）
        const pri = arr.length >= 5 ? 10 : multi ? 8 : prevK ? 7 : 6;
        // 交戦の3本目以降は続けざまに起きるので、1本ずつ読まず、短い間に集まったぶんを1回の台詞にまとめて言う（フラッシュはまとめ側 flushKills）
        if (nth >= 3) {
          this.spoken.add(n.id);
          this.batch.push({ n, K, V, text, multi, pri });
          break;
        }
        const call = say("pbp", text, { id: n.id, at: n.at, priority: pri, move: "call", evidenceIds: [n.id], ttl: fight ? 5 : 6 });
        // 交戦でない単独のキルは、解説が「確かめられる影響」を1つ足す（復活までの時間と人数差）
        if (call && !fight && !multi && !prevK) {
          const victim = players.find((p) => p.champ.name === n.victim && p.dead?.v.isDead && p.dead.v.respawnAt != null);
          const left = victim?.dead?.v.respawnAt != null ? Math.round(victim.dead.v.respawnAt - t) : null;
          if (victim && left != null && left >= 8) {
            const s = OTHER[victim.side];
            const wait = left >= 25 ? "30秒近く戻れません" : `約${left}秒は戻れません`;
            say("color", `${n.victim}は${wait}。その間、${TEAM[s]}が一人多い状況です。`, { id: `${n.id}:c`, at: n.at, notBefore: n.at + 3, replyTo: call.id, priority: 5, move: "explain", basis: "derived", evidenceIds: [n.id, `dead:${victim.id}`], ttl: 4,
              speech: `${n.victim}は${left >= 25 ? "三十秒近く戻れません" : `約${yomi(left)}秒は戻れません`}。その間、${TEAM[s]}が一人多い状況です。` });
          }
        }
        break;
      }
      case "multikill": {
        if (!n.killer || !n.streak) { this.spoken.add(n.id); break; }
        // 同じ選手の連続キルを、キルの数から既に同じ数以上で言っていれば重ねない
        const said = this.multiSaid.get(n.killer) ?? 0;
        const backed = (this.killsBy.get(n.killer) ?? []).filter((x) => n.at - x <= 10 && x <= n.at + 0.5).length >= n.streak - 1; // 取得の競合で2キル目が後から来る分は許す。1件も裏付けが無い通知は言わない
        if (!backed) { this.spoken.add(n.id); break; }
        if (n.streak > said) { this.multiSaid.set(n.killer, n.streak); say("pbp", `${n.killer}、${MULTI[Math.min(5, n.streak)]}！`, { id: n.id, at: n.at, priority: n.streak >= 5 ? 10 : 8, move: "call", evidenceIds: [n.id] }); }
        else this.spoken.add(n.id);
        break;
      }
      case "firstblood": say("pbp", side ? `${side}が先制、ファーストブラッド！` : "ファーストブラッド！", { id: n.id, at: n.at, priority: 7, move: "call", evidenceIds: [n.id] }); break;
      case "ace": {
        this.bigUntil = Math.max(this.bigUntil, n.at + AFTER_BIG);
        this.lastWin = null;
        const late = n.at >= 1500; // 25分以降のエースは試合を決めかねない（段5）
        const a = say("pbp", side ? `エース！${side}が相手を全滅させた！` : "エース！", { id: n.id, at: n.at, priority: late ? 9 : 8, move: "call", evidenceIds: [n.id] });
        if (a && n.side) {
          const c = say("color", `相手が誰もいない時間です。${side}はここでオブジェクトかタワーを取りに行けるかどうか。`, { id: `${n.id}:c`, at: n.at, notBefore: n.at + 2.5, replyTo: a.id, priority: 6, move: "explain", basis: "conditional", ttl: 12 });
          if (c) this.ack(c, "全滅の時間の使い方", t, say, true);
        }
        break;
      }
      case "dragon": {
        this.objAt.dragon = Math.max(this.objAt.dragon ?? 0, n.at);
        if (!n.side) { this.spoken.add(n.id); break; }
        this.bigUntil = Math.max(this.bigUntil, n.at + AFTER_BIG);
        if (this.lastWin?.target === "dragon") this.lastWin = null;
        const steal = n.sub === "スティール";
        // 取る前に言った前振り（ドラゴンが出ている・どちらが優勢）を回収する: 読み通りなら「狙い通り」、逆なら「おっと」と、前振りと見比べて言う
        const setup = this.dragonSetup && t - this.dragonSetup.at < 240 ? this.dragonSetup : null;
        this.dragonSetup = null;
        const against = !!setup && setup.side !== n.side;
        const a = say("pbp", `${steal ? "" : against ? "おっと、" : setup ? "狙い通り、" : ""}${side}、${n.title}を${steal ? "スティール！" : "確保！"}`, { id: n.id, at: n.at, priority: steal ? 8 : 6, move: "call", evidenceIds: [n.id] });
        // 「数でリード」は、同じ時刻の両チームの確定数があるときだけ（v6 の負例）
        const counts = this.dragonCounts(st);
        if (a && counts) {
          const mine = counts[n.side], theirs = counts[OTHER[n.side]];
          const rel = mine > theirs ? `${side}が${mine}対${theirs}でリード` : mine === theirs ? `${mine}対${theirs}で並びました` : `${side}が${mine}対${theirs}と追い上げます`;
          const consequence = mine >= 4 ? "ソウルを確保しました。ここからはエルダーの争いです。"
            : mine === 3 ? "これで次を取ればソウル。相手は次の出現までに位置を取りたいですね。"
            : mine + theirs === 1 && n.title.includes("オーシャン") ? "最初の1体ですね。回復を活かして、削られたあともレーンに残りやすくなります。"
            : `ドラゴンはこれで${rel}。次の取り合いまでに、ボット側を押せるかですね。`;
          const callback = !setup ? "" : against ? `${setup.why}では${TEAM[setup.side]}が上でしたが、先に取ったのは${side}です。` : `${setup.why}で先行していた${side}が、そのまま取りました。`;
          const c = say("color", callback + consequence, { id: `${n.id}:c`, at: n.at, notBefore: n.at + 2, replyTo: a.id, priority: 5, move: "explain", basis: "conditional", evidenceIds: [n.id, "teams.dragons"], ttl: 10 });
          if (c) this.topics.set("dragons", { fp: `${counts.ORDER}-${counts.CHAOS}`, at: t });
        }
        break;
      }
      case "baron": {
        this.objAt.baron = Math.max(this.objAt.baron ?? 0, n.at);
        if (!n.side) { this.spoken.add(n.id); break; }
        this.bigUntil = Math.max(this.bigUntil, n.at + AFTER_BIG);
        if (this.lastWin?.target === "baron") this.lastWin = null;
        const dB = this.deadBySide(players), opp = OTHER[n.side as Side];
        const usedNumbers = n.sub !== "スティール" && dB[opp] >= 2;
        const a = say("pbp", n.sub === "スティール" ? `${side}、バロンをスティール！` : `取り切った！${side}、バロンを獲得！`, { id: n.id, at: n.at, priority: 8, move: "call", evidenceIds: [n.id] });
        if (a) {
          const c = say("color", usedNumbers ? `人数差を使い切りましたね。バフの3分で、${side}はタワーを折りたいところです。` : `ここから3分間のバロンバフ。${side}がどのタワーから攻めるかが次の見どころです。`, { id: `${n.id}:c`, at: n.at, notBefore: n.at + 2, replyTo: a.id, priority: 6, move: "explain", basis: "conditional", ttl: 12 });
          if (c && t - this.lastAckAt >= 20) {
            const a = say("pbp", "ミニオンを連れて、まずどこを押すかですね。", { replyTo: c.id, priority: 2, move: "react", basis: "conditional", ttl: 12 });
            if (a) {
              this.lastAckAt = t;
              // 同じ「バフを連れてどこから押すか」を、静かな時間の話題（after:baron）がすぐ言い直さない
              this.topics.set(`after:baron:${n.side}`, { fp: "", at: t });
            }
          }
        }
        break;
      }
      case "herald": if (n.side) say("pbp", `${side}がヘラルドを確保。`, { id: n.id, at: n.at, priority: 5, move: "call" }); else this.spoken.add(n.id); break;
      case "grubs": if (n.side) say("pbp", `${side}がヴォイドグラブを取りました。`, { id: n.id, at: n.at, priority: 4, move: "call" }); else this.spoken.add(n.id); break;
      case "tower": {
        if (!n.side) { this.spoken.add(n.id); break; }
        const a = say("pbp", this.pool.pick("tw", [`${side}がタワーを折りました。`, `タワーが落ちる、${side}です。`]), { id: n.id, at: n.at, priority: 5, move: "call" });
        const [B, R] = st.teams ?? [];
        if (a && B?.towers && R?.towers && B.towers.src === R.towers.src && Math.abs(B.towers.at - R.towers.at) <= 1) {
          const mine = n.side === "ORDER" ? B.towers.v : R.towers.v, theirs = n.side === "ORDER" ? R.towers.v : B.towers.v;
          if (mine > 0) say("color", `これでタワーは${side}が${mine}本、相手が${theirs}本。${n.at < 840 ? "序盤の主導権が、そのままマップの広がりになります。" : "視界を取れる場所が広がって、次のオブジェクトを動きやすくなります。"}`, { id: `${n.id}:c`, at: n.at, notBefore: n.at + 2, replyTo: a.id, priority: 4, move: "explain", basis: "derived", evidenceIds: [n.id, "teams.towers"], ttl: 10 });
        }
        break;
      }
      case "inhib": if (n.side) say("pbp", `インヒビター破壊！${side}が押し込んでいます！`, { id: n.id, at: n.at, priority: 8, move: "call" }); else this.spoken.add(n.id); break;
      default: this.spoken.add(n.id);
    }
  }

  /** 交戦の連鎖（3本目以降）を1回の台詞にまとめる。最初のキルから KILL_GATHER 秒たったら、それまでに集まったぶんを1つにつなげて言う */
  private flushKills(t: number, say: Say) {
    const b = this.batch;
    if (!b.length || t < b[0].n.at + KILL_GATHER) return;
    this.batch = [];
    const tail = b.slice(1).map((x) => x.multi ? x.text : this.pool.pick("chainTail", [`続けて${x.K}が${x.V}を落とす！`, `${x.K}が${x.V}も取った！`, `そこへ${x.K}、${x.V}まで！`]));
    const text = b.length === 1 ? b[0].text : b[0].text + tail.join("");
    say("pbp", text, { id: `chain:${this.gen}:${b[0].n.id}`, at: b[0].n.at, priority: Math.max(...b.map((x) => x.pri)), move: "call", evidenceIds: b.map((x) => x.n.id), ttl: 6 });
  }

  /** 交戦が6秒途切れた: 実況が「N対M」で締め → 約1秒あけて実況が解説へ問い → 解説が出来事から導ける原因を1〜2個 */
  private fightClose(cl: Cluster, st: PublicState, players: PlayerView[], t: number, say: Say) {
    const ks = cl.ks;
    const by = { ORDER: ks.filter((k) => k.side === "ORDER").length, CHAOS: ks.filter((k) => k.side === "CHAOS").length };
    const win: Side | null = by.ORDER > by.CHAOS ? "ORDER" : by.CHAOS > by.ORDER ? "CHAOS" : null;
    const a = win ? by[win] : by.ORDER, b = win ? by[OTHER[win]] : by.CHAOS;
    const text = win ? this.pool.pick("wrap", [`${a}対${b}のトレード！${TEAM[win]}が上回りました！`, `${a}対${b}！この交戦は${TEAM[win]}です！`, `${TEAM[win]}が${a}対${b}で取り切りました！`])
      : this.pool.pick("wrapT", [`${a}対${b}、五分の取り合いでした！`, `互いに譲らず${a}対${b}！`]);
    const id = `wrap:${this.gen}:${Math.floor(ks[0].at)}`;
    const w = say("pbp", text, { id, at: t, priority: win && a - b >= 3 ? 7 : 6, move: "wrap", topicId: "wrap", basis: "derived", evidenceIds: ks.map((k) => k.id), ttl: 8 });
    if (!w) return;
    this.bigUntil = Math.max(this.bigUntil, t + AFTER_BIG);
    this.lastWin = win ? { side: win, at: t, followed: false } : null;
    // 約1秒あけて、実況から解説へ短い口語の振り（締めへの返しではなく別の台詞。同じ役どうしの返しにしない）。台本調の司会の問いにしない（v10）
    // 定型の司会の問い（「どう見ました？」）はやめ、この交戦の結果そのもの（取り切り方・取り返し方）に触れて振る。原因（誰が先に落ちたか）は言わず、解説に任せる
    const asks = win ? (a - b >= 2
      ? [`${TEAM[win]}、一気に畳みましたね。`, `これは${TEAM[win]}の完勝に近い交戦ですね。`]
      : [`${TEAM[win]}が制しましたが、きわどい交戦でした。`, `${TEAM[win]}が何とか上回りましたね。`])
      : [`互いに取り合いましたね。得をしたのはどちらでしょう？`, `どちらも譲りませんでしたね。`];
    const q = say("pbp", this.pool.pick("ask", asks), { id: `${id}:q`, at: t, notBefore: this.freeAt - 0.8, priority: 5, move: "ask", topicId: "wrap", ttl: 12 });
    if (!q) return;
    const why = this.cause(ks, win, st, players, t);
    const c = say("color", this.pool.pick("ansLead", ["ええ、", "そうですね、"]) + why.text, { id: `${id}:c`, at: t, replyTo: q.id, priority: 5, move: "answer", topicId: "wrap", basis: why.basis, evidenceIds: why.ev, ttl: 16 });
    if (c) {
      this.lastCauseAt = t;
      if (!this.objectiveForecast(st, players, t, say, c)) this.ack(c, "人数と装備", t, say, true);
    }
    // 「行けるか」と問うたときは、その答えが出るまでの保留（objectiveForecast が伸ばした分）を縮めない
    this.holdUntil = this.lastForecast?.at === t ? Math.max(this.holdUntil, this.freeAt - 1) : this.freeAt - 1;
  }

  /** 交戦の原因を、出来事から導ける範囲で1〜2個（先に落ちた側・人数・装備・復活時間・次のオブジェクト） */
  private cause(ks: KillRec[], win: Side | null, st: PublicState, players: PlayerView[], t: number): { text: string; basis: Basis; ev: string[] } {
    const first = ks[0];
    const reasons: string[] = [];
    let basis: Basis = "derived";
    let lead: typeof this.lastLead = null;
    let tie2 = false;
    if (win) {
      // 少し前に実況が言った先行（アルティメット・装備）が勝った側なら、それが効いたと結ぶ（言っていない差は足さない）
      lead = this.lastLead && this.lastLead.side === win && t - this.lastLead.at < 150 ? this.lastLead : null;
      const tie = lead ? (lead.kind === "ult" ? "ウルトの差も効いて、" : "装備の差も効いて、") : "";
      tie2 = !!tie && first.side === win;
      if (first.side === win) reasons.push(`${tie}${first.killer}が先に${first.victim}を落として、${TEAM[win]}が人数有利を作りました。`);
      else reasons.push(`${first.side ? TEAM[first.side] : "相手"}に先手を取られましたが、${TEAM[win]}がすぐ取り返して流れを変えました。`);
    } else reasons.push(`先に${first.victim}が落ちましたが、すぐ取り返されて五分の結果になりました。`);
    const cnt = new Map<string, number>(); for (const k of ks) if (win && k.side === win) cnt.set(k.killer, (cnt.get(k.killer) ?? 0) + 1);
    const star = [...cnt].find(([, c]) => c >= 2)?.[0];
    const extra: string[] = [];
    if (star) {
      const victims = ks.filter((k) => k.side === win && k.killer === star).slice(0, 2).map((k) => k.victim);
      const stronger = st.rows.some((row) => row.diff?.leader === win && row.diff.value >= 2200 && [row.blue, row.red].some((p) => p?.side === win && p.champ.name === star));
      extra.push(`${stronger && !(lead && lead.kind !== "ult") ? "装備で先行した" : "そこから"}${star}が${victims.join("と")}を取り切りました。`);
    }
    const loser = win ? OTHER[win] : null;
    const deadL = loser ? players.filter((p) => p.side === loser && p.dead?.v.isDead && p.dead.v.respawnAt != null).map((p) => p.dead!.v.respawnAt! - t).filter((x) => x >= 15) : [];
    if (loser && deadL.length) extra.push(`${TEAM[loser]}は戻るまで${waitWords(Math.max(...deadL))}かかる選手がいて、しばらく人数で不利です。`);
    const [B, R] = st.teams ?? [];
    if (win && B?.gold && R?.gold && B.gold.kind === R.gold.kind) {
      const d = (win === "ORDER" ? 1 : -1) * (B.gold.v - R.gold.v);
      if (d >= 1500) extra.push(`装備でも${coreWords(d)}の差で上回っていたので、押し合いで有利でした。`);
    }
    for (const [key, name, respawn] of OBJ_RULES) {
      const at = this.objAt[key]; if (at == null) continue;
      const left = at + respawn - t;
      if (win && left <= 75 && left > -60) { extra.push(`この人数差を、${name}に使えるかどうかが次の焦点です。`); basis = "conditional"; break; }
    }
    // 直前に言った先行（ウルト・装備）で原因を結んだときは、それ以上足さない（長いと次の実況が押され、前の話の言い直しにもなる）
    if (extra.length && !tie2) reasons.push(extra[0]);
    return { text: reasons.join(""), basis, ev: ks.map((k) => k.id) };
  }

  /** リプレイ: 解説が1本で、映った場面の原因を話す（当時のキルの記録だけで話す） */
  private replayTalk(st: PublicState, t: number, say: Say) {
    const ks = this.recentKills.filter((k) => t - k.at < 40);
    const first = ks[0];
    // リプレイは数秒しかない。前置きと説明の2本は収まらない（録画の検証で解説が一度も聞こえなかった）ので、解説が1本で語る。
    // v10: 「もう一度見てみましょう」と振るだけで誰も話さないことはしない。説明できる当時のキルが無ければ、振りも言わない
    if (!first) return;
    // 交戦の原因を今さっき話したばかりなら、同じ文は繰り返さず、流れの締め（人数差と最後に取った選手）を言う
    const recentCause = t - this.lastCauseAt < 45;
    const n: Record<Side, number> = { ORDER: 0, CHAOS: 0 };
    for (const k of ks) if (k.side) n[k.side as Side]++;
    const w: Side = n.ORDER >= n.CHAOS ? "ORDER" : "CHAOS";
    const by = new Map<string, number>(); for (const k of ks) if (k.side === w) by.set(k.killer!, (by.get(k.killer!) ?? 0) + 1);
    const star = [...by].find(([, c]) => c >= 2)?.[0];
    // 尺に収める（約4秒）: 原因 → 交換の数。複数キルの選手がいれば締めに名前
    let c = ks.length === 1 ? `${first.killer}が${first.victim}を落とした場面です。`
      : n[w] === n[OTHER[w]] ? `先に${first.victim}が落ちても、${TEAM[OTHER[w]]}がすぐ返して${n[w]}対${n[w]}。`
      : `先に${first.victim}が落ちて人数有利、${TEAM[w]}が${n[w]}対${n[OTHER[w]]}です。`;
    if (star && ks.length > 1 && n[w] !== n[OTHER[w]]) c = `先に${first.victim}が落ちて人数有利、最後は${star}で${n[w]}対${n[OTHER[w]]}。`;
    const reply = ks.find((k) => k.side && k.side !== first.side);
    const target = recentCause && this.lastWin?.side === w ? this.lastWin.target : undefined;
    if (target) {
      // 直前の実況の「バロン行けるか！」に、理由つきで答えてから場面へ入る（問いを受けずに「リプレイです」と言わない）
      const name = target === "baron" ? "バロン" : "ドラゴン";
      const asked = !!this.lastForecast && this.lastForecast.key === target && t - this.lastForecast.at < 45;
      const waiting = this.curPlayers.filter((p) => p.side === OTHER[w] && p.dead?.v.isDead && p.dead.v.respawnAt != null && p.dead.v.respawnAt - t >= 5).length;
      const held = n[OTHER[w]];
      // 画面の事実（復活待ち）を理由にし、直後の実況（あと◯秒）に切られないよう5秒以内に言い切る
      // 実況が言った事実（復活待ち）は繰り返さず、そこから言える根拠（止められる人数）を足す
      const teamL = this.curPlayers.filter((p) => p.side === OTHER[w]);
      const aliveL = teamL.length === 5 ? 5 - teamL.filter((p) => p.dead?.v.isDead).length : -1;
      const why = waiting >= 2 && aliveL >= 0 ? `止められる${TEAM[OTHER[w]]}は${aliveL}人だけです。` : `${held === 0 ? "反撃を許さなかった" : `反撃を${held}キルに抑えた`}${TEAM[w]}が人数で上回っています。`;
      c = asked ? `${name}、行けますね。${why}` : `${why}${name}を狙えます。`;
    } else if (recentCause && reply) c = `リプレイです。${reply.killer}が${reply.victim}を取り返した場面です。`;
    say("color", c, { id: `rp:${this.gen}:${st.scene.since}`, at: t, priority: 8, move: "explain", basis: target ? "conditional" : "observed", evidenceIds: ks.map((k) => k.id), ttl: 6 });
  }

  /** リプレイから生へ戻った: 過去の台詞は捨て（main が停止の合図を出す）、今の画面の事実から始める */
  private backToLive(st: PublicState, t: number, say: Say) {
    const [b, r] = st.teams ?? [];
    if (!b?.kills || !r?.kills) return;
    const d = b.kills.v - r.kills.v;
    const lead = d === 0 ? "五分です" : `${TEAM[d > 0 ? "ORDER" : "CHAOS"]}が${Math.abs(d)}キルリードです`;
    const a = say("pbp", `${b.kills.v}対${r.kills.v}、${lead}。`, { id: `live:${this.gen}:${Math.floor(t)}`, at: t, priority: 6, move: "bridge", ttl: 5 });
    // 同じキル数を静かな時間の話題ですぐ繰り返さない
    if (a) this.topics.set("score", { fp: `${b.kills.v}-${r.kills.v}`, at: t });
  }

  /** 試合の始まり（0:00〜0:15）: 実況が開幕を告げ、解説が最初の注目点を1つ */
  private opening(st: PublicState, players: PlayerView[], t: number, say: Say) {
    const a = say("pbp", "さあ、試合が始まりました。", { id: `open:${this.gen}`, at: t, priority: 4, move: "call", topicId: "open", ttl: 10 });
    if (!a) return;
    const mid = st.rows.find((r) => r.blue?.role === "MIDDLE" && r.red?.role === "MIDDLE");
    const text = mid?.blue && mid.red ? `最初の注目は、ミッドの${mid.blue.champ.name}対${mid.red.champ.name}と、ジャングルの動きです。` : "序盤は、レーンの対面とジャングルの動き出しが見どころです。";
    say("color", text, { replyTo: a.id, priority: 4, move: "explain", topicId: "open", basis: "observed", evidenceIds: mid?.blue && mid.red ? [`row:${mid.blue.id}`] : [], ttl: 12 });
  }

  /** 決着（Program で決着を見た後だけ main から result の場面になる）: 実況が宣言 → 一拍おいて解説が最終差と決め手 */
  private resultTalk(st: PublicState, t: number, say: Say) {
    const res = st.result!;
    const [m, s] = res.duration.split(":").map(Number);
    const dur = Number.isFinite(m) && Number.isFinite(s) ? `試合時間は${m}分${s}秒。` : "";
    const a = say("pbp", `${TEAM[res.winner]}の勝利！${dur}`, { id: `result:${this.gen}`, at: t, priority: 10, move: "call", ttl: 15, speech: `${TEAM[res.winner]}の勝利！${Number.isFinite(m) ? `試合時間は${yomi(m)}分${yomi(s)}秒。` : ""}` });
    if (!a || !st.teams) return;
    const [b, r] = st.teams;
    const w = res.winner === "ORDER" ? b : r, l = res.winner === "ORDER" ? r : b;
    const facts: string[] = [];
    let reason = "";
    if (w.kills && l.kills) { facts.push(`キルは${w.kills.v}対${l.kills.v}`); if (w.kills.v - l.kills.v >= 3) reason = "キル差で押し切ったこと"; }
    if (w.towers && l.towers && w.towers.src === l.towers.src) { facts.push(`タワーは${w.towers.v}対${l.towers.v}`); if (!reason && w.towers.v - l.towers.v >= 3) reason = "タワーを先に折り続けたこと"; }
    if (w.gold && l.gold && w.gold.kind === l.gold.kind && w.gold.v > l.gold.v) { facts.push(`${w.gold.kind === "itemValue" ? "装備" : "ゴールド"}で${coreWords(w.gold.v - l.gold.v)}の差`); if (!reason && w.gold.v - l.gold.v >= 3000) reason = "装備の差を最後まで保ったこと"; }
    if (facts.length) say("color", `最終は${facts.join("、")}で${TEAM[res.winner]}が上回りました。${reason ? `決め手は、${reason}ですね。` : "全体で少しずつ上回った試合でした。"}`, { id: `result:${this.gen}:c`, at: t, notBefore: t + 3, replyTo: a.id, priority: 7, move: "wrap", basis: "derived", ttl: 20 });
  }

  // ---------- 装備・レベル（実況が事実、解説が意味） ----------
  private itemDone(p: PlayerView, it: { id: number; name: string }, st: PublicState, players: PlayerView[], t: number, say: Say) {
    const cores = (q: PlayerView) => (q.items?.v ?? []).filter((i) => (i.value ?? 0) >= LEGENDARY_MIN && i.count == null).length;
    const mine = cores(p);
    const opp = st.rows.map((r) => (r.blue?.id === p.id ? r.red : r.red?.id === p.id ? r.blue : null)).find(Boolean) ?? null;
    const oc = opp?.items ? cores(opp) : null;
    const name = tight(it.name);
    const buff = st.teams?.find((T) => T.side === p.side)?.baronBuff;
    const withBuff = buff && buff.until > t;
    const meaning = withBuff ? `バロンバフと合わせて、${TEAM[p.side]}は押し込みやすくなります。`
      : oc == null ? `これでコアは${mine}個。次の交戦で効いてきそうです。`
      : mine > oc ? `これでコアは${mine}個、対面の${opp!.champ.name}は${oc}個。先に出ました。`
      : mine === oc ? `これでコアは${mine}個ずつ。対面と並びました。`
      : `コアは${mine}個、対面の${opp!.champ.name}は${oc}個。まだ追いかける側です。`;
    const key = `item:${p.id}`;
    this.chain(key, [
      { role: "pbp", text: this.pool.pick("item", [`${p.champ.name}の${name}、ここで完成です。`, `${p.champ.name}、${name}が仕上がりました。`]), p: 3, basis: "observed", ev: [`item:${p.id}:${it.id}`] },
      { role: "color", text: meaning, p: 3, basis: oc != null ? "derived" : "conditional", ev: [`item:${p.id}:${it.id}`] },
    ], say, 15);
    void players; void t;
  }

  private levelSpike(p: PlayerView, lv: number, t: number, say: Say) {
    const meaning = lv === 6 ? "アルティメットが解禁されて、集団戦の仕掛け方を選べるようになります。" : "アルティメットが一段強くなって、集団戦での決め手になります。";
    this.chain(`lv${lv}:${p.id}`, [
      { role: "pbp", text: `${p.champ.name}がレベル${lv}に到達しました。`, p: 2, basis: "observed", ev: [`lv:${p.id}`] },
      { role: "color", text: meaning, p: 2, basis: "conditional" },
    ], say, 10);
    void t;
  }

  // ---------- オブジェクトのカウントダウン ----------
  private nextObjective(st: PublicState, key: "dragon" | "baron", respawn: number): number | null {
    if (key === "dragon" && (this.objAt.elder || (st.teams ?? []).some((team) => (team.dragons?.v.length ?? 0) >= 4))) return null;
    const last = this.objAt[key];
    if (last != null) return last + respawn;
    if (key === "baron") {
      const buff = st.teams?.find((team) => team.baronBuff)?.baronBuff;
      if (buff) return buff.until - 180 + respawn;
    }
    if (key === "dragon" && (st.teams ?? []).some((team) => (team.dragons?.v.length ?? 0) > 0)) return null;
    return CLASSIC_OBJECTIVE_TIMING[key].first;
  }

  private objectiveForecast(st: PublicState, players: PlayerView[], t: number, say: Say, parent?: CueLine): boolean {
    const win = this.lastWin;
    if (!win || win.target || t - win.at >= 45) return false;
    const opponent = OTHER[win.side];
    const when = Math.max(t, this.freeAt - 1);
    const dead = players.filter((p) => p.side === opponent && p.dead?.v.isDead);
    const waiting = dead.filter((p) => (p.dead?.v.respawnAt ?? 0) - when >= 5)
      .sort((a, b) => b.dead!.v.respawnAt! - a.dead!.v.respawnAt!);
    const alliesOut = players.filter((p) => p.side === win.side && p.dead?.v.isDead).length;
    if (waiting.length < 2 || waiting.length <= alliesOut) return false;
    const target = [...OBJ_RULES].reverse().find(([key, , respawn]) => {
      const next = this.nextObjective(st, key, respawn);
      return next != null && next <= t;
    });
    if (!target) return false;
    const [key, name] = target;
    const earliest = Math.min(...dead.map((p) => (p.dead?.v.respawnAt ?? 0) - when));
    const seconds = Math.floor((waiting[1].dead!.v.respawnAt! - when) / 5) * 5;
    const situation = earliest > 4 ? `${TEAM[opponent]}は${dead.length}人が復活待ち。` : `${TEAM[opponent]}はまだ復活待ち。`;
    const line = say("pbp", `${situation}二人はあと${seconds}秒以上戻れない。${name}行けるか！`, {
      priority: 4, topicId: `fcast:${key}`, move: "bridge", basis: "conditional", evidenceIds: ["dead", `obj:${key}`], replyTo: parent?.id, notBefore: parent ? when : undefined, ttl: Math.min(5, seconds - 2),
    });
    if (line) {
      win.target = key;
      this.lastForecast = { key, at: t };
      this.holdUntil = Math.max(this.holdUntil, Math.max(t, this.freeAt) + 14); // 「行けるか」の問いに答える（解説・リプレイ）まで、別の話題を挟まない
    }
    return !!line;
  }

  private objectiveFollowUp(st: PublicState, players: PlayerView[], t: number, say: Say): void {
    const win = this.lastWin;
    if (!win?.target || win.followed || t - win.at >= 45) return;
    const rule = OBJ_RULES.find(([key]) => key === win.target)!;
    const next = this.nextObjective(st, rule[0], rule[2]);
    if (next == null || next > t) return;
    const out = players.filter((p) => p.side === OTHER[win.side] && p.dead?.v.isDead && (p.dead.v.respawnAt ?? 0) > t);
    if (out.length < 2) return;
    const left = Math.floor(Math.min(...out.map((p) => p.dead!.v.respawnAt! - t)));
    // 何の残り秒かを必ず言う（誰の復帰までか）。主語がないと、バロンまでの秒数に聞こえる
    const loser = TEAM[OTHER[win.side]];
    const timer = left >= 5 ? `${loser}の復帰まであと${left}秒、` : `まもなく${loser}が戻る、`;
    const cue = say("pbp", `${timer}${rule[1]}は間に合うか！`, { topicId: `fcast:follow:${rule[0]}`, move: "bridge", priority: 5, basis: "conditional", evidenceIds: ["dead", `obj:${rule[0]}`], ttl: 4 }); // 優先度5: 解説の答えを切らない（6以上は割り込む）
    if (cue) win.followed = true;
  }

  /** ドラゴン・バロンの出現 60秒・30秒・10秒前を、記録で見た討伐時刻＋復活規則から言う（60秒前は解説が準備を1文） */
  private countdowns(st: PublicState, players: PlayerView[], t: number, say: Say) {
    this.nextMarkAt = null;
    for (const [key, name, respawn] of OBJ_RULES) {
      const next = this.nextObjective(st, key, respawn);
      if (next == null) continue;
      const left = next - t;
      for (const s of [60, 30, 10] as const) { const m = next - s; if (m > t && (this.nextMarkAt == null || m < this.nextMarkAt) && !this.spoken.has(`cd:${key}:${Math.round(next)}:${s}`)) this.nextMarkAt = m; }
      for (const s of [60, 30, 10] as const) {
        const lo = s === 10 ? 2 : s - 14;
        if (!(left <= s && left > lo)) continue;
        const id = `cd:${key}:${Math.round(next)}:${s}`;
        if (this.spoken.has(id)) break;
        this.spoken.add(id);
        this.topics.set(`obj:${key}`, { fp: `${Math.round(next)}:cd`, at: t });
        if (s === 60) {
          const prep = this.prep(st, players);
          this.chain(`cd:${key}`, [
            { role: "pbp", text: `${name}が出るまで、残り${countWords(left)}です。`, p: 4, basis: "derived", ev: [`obj:${key}`] },
            ...(prep ? [{ role: "color" as Role, text: prep.text, p: 4, basis: prep.basis, ev: prep.ev }] : []),
          ], say, 10);
        } else if (s === 30) {
          const deadSide = (["ORDER", "CHAOS"] as Side[]).map((sd) => ({ sd, n: players.filter((p) => p.side === sd && p.dead?.v.isDead && p.dead.v.respawnAt != null && p.dead.v.respawnAt > next).length })).filter((x) => x.n >= 1).sort((a, b) => b.n - a.n)[0];
          const extra = deadSide ? `${TEAM[deadSide.sd]}は${deadSide.n}人が間に合いません。` : "";
          this.chain(`cd:${key}`, [{ role: "pbp", text: `${name}の出現は${countWords(left)}後。${extra}`, p: 6, basis: "derived", ev: [`obj:${key}`] }], say, 8);
        } else {
          this.chain(`cd:${key}`, [{ role: "pbp", text: `${name}の出現は${countWords(left)}後！`, p: 6, basis: "derived", ev: [`obj:${key}`] }], say, 6);
        }
        break;
      }
    }
  }

  /** オブジェクト前の準備（装備の差と視界の差）を1文に */
  private prep(st: PublicState, players: PlayerView[]): { text: string; basis: Basis; ev: string[] } | null {
    const [B, R] = st.teams ?? [];
    let gl: Side | null = null, d = 0;
    if (B?.gold && R?.gold && B.gold.kind === R.gold.kind && Math.abs(B.gold.v - R.gold.v) >= Math.max(1000, B.gold.precision)) { gl = B.gold.v > R.gold.v ? "ORDER" : "CHAOS"; d = Math.abs(B.gold.v - R.gold.v); }
    const sum = (side: Side) => { const ps = players.filter((x) => x.side === side); return ps.length === 5 && ps.every((x) => x.vision) ? ps.reduce((n, x) => n + x.vision!.v, 0) : null; };
    const vb = sum("ORDER"), vr = sum("CHAOS");
    const vl: Side | null = vb != null && vr != null && Math.abs(vb - vr) >= 0.1 * Math.max(vb, vr) ? (vb > vr ? "ORDER" : "CHAOS") : null;
    const kind = B?.gold?.kind === "itemValue" ? "装備" : "ゴールド";
    if (gl && vl && gl === vl) return { text: `${kind}は${TEAM[gl]}が${coreWords(d)}の差で上回り、視界も${TEAM[gl]}が上です。先に動けるのはこちらでしょう。`, basis: "conditional", ev: ["teams.gold", "vision"] };
    if (gl && vl) return { text: `${kind}は${TEAM[gl]}が${coreWords(d)}の差、視界は${TEAM[vl]}が上。ここの取り合いが鍵です。`, basis: "conditional", ev: ["teams.gold", "vision"] };
    if (gl) return { text: `${kind}は${TEAM[gl]}が${coreWords(d)}の差で上回っています。この時間に正面から戦えるのは${TEAM[gl]}です。`, basis: "conditional", ev: ["teams.gold"] };
    if (vl) return { text: `視界は${TEAM[vl]}が上回っています。先に位置を取れるかどうかです。`, basis: "conditional", ev: ["vision"] };
    return null;
  }

  /** いま優勢な側とその理由（視界・装備）。ドラゴンの前振りに使う。差が小さければ null */
  private edge(st: PublicState, players: PlayerView[]): { side: Side; why: string } | null {
    const [B, R] = st.teams ?? [];
    const sum = (side: Side) => { const ps = players.filter((x) => x.side === side); return ps.length === 5 && ps.every((x) => x.vision) ? ps.reduce((n, x) => n + x.vision!.v, 0) : null; };
    const vb = sum("ORDER"), vr = sum("CHAOS");
    if (vb != null && vr != null && Math.abs(vb - vr) >= 0.1 * Math.max(vb, vr)) return { side: vb > vr ? "ORDER" : "CHAOS", why: "視界" };
    if (B?.gold && R?.gold && B.gold.kind === R.gold.kind && Math.abs(B.gold.v - R.gold.v) >= Math.max(1000, B.gold.precision)) return { side: B.gold.v > R.gold.v ? "ORDER" : "CHAOS", why: B.gold.kind === "itemValue" ? "装備" : "ゴールド" };
    return null;
  }

  private goldSample(st: PublicState, t: number) {
    const [b, r] = st.teams ?? [];
    if (b?.gold && r?.gold && b.gold.kind === r.gold.kind) {
      const last = this.goldHist.at(-1);
      if (!last || t - last.t >= 5) { this.goldHist.push({ t, d: b.gold.v - r.gold.v }); if (this.goldHist.length > 400) this.goldHist.splice(0, 100); }
    }
  }

  // ---------- 静かな時間の話題 ----------
  /** 話題の候補を作り、新しい根拠があるものを1つ、実況の事実→解説の意味→相づちの順で出す。何も無ければ黙る（ゲーム音を聞かせる） */
  private calmTopic(st: PublicState, players: PlayerView[], t: number, say: Say): boolean {
    const cool = this.opts.topicCooldown ?? 40;
    type Topic = { key: string; fp: string; score: number; run: () => boolean };
    const cands: Topic[] = [];
    const fresh = (key: string, fp: string, minGap = cool * 0.5) => { const s = this.topics.get(key); return !s || (s.fp !== fp && t - s.at >= minGap) || t - s.at >= cool * 3; };
    const [B, R] = st.teams ?? [];
    const kind = B?.gold?.kind === "itemValue" ? "装備" : "ゴールド";
    const ultReady = (side: Side) => {
      const team = players.filter((player) => player.side === side);
      return team.length === 5 && team.every((p) => p.ult?.state?.v && p.ult.state.v !== "unknown")
        ? team.filter((p) => p.ult?.state?.v === "ready").length : null;
    };
    const ub = ultReady("ORDER"), ur = ultReady("CHAOS");
    /** 事実（実況）→ 意味（解説）→ 相づち（実況）の並びを作る */
    const run3 = (key: string, fact: U, meaning: U | null, focus: string, ttl = 10, info?: { side?: Side | null; anchor?: string; group?: string; /** 事実の文がすでに前の話を受けているときは、つなぎを足さない */ noLead?: boolean }): boolean => {
      // 解説の型が最近使われていれば、その話題ごと見送る（事実だけの棒読みを残さない）。別の話題が選ばれる
      if (meaning && this.famBlocked(meaning.text, key, t)) return false;
      // 直前の解説の中身（誰が何で先行しているか）を受けて、次の事実を「〜に加えて」「〜ですが、一方で」とつなぐ（定型の相づちではなく、前の話に触れる）
      let lead = "";
      const pm = this.prevMeaning;
      if (pm && fact.role === "pbp" && t - pm.t < 25 && pm.key !== key && info?.side && pm.side && !info.noLead && (!info.group || info.group !== pm.group)) {
        lead = pm.side === info.side ? this.pool.pick("link", [`${pm.anchor}に加えて、`, "そのうえ、"]) : `${TEAM[pm.side]}の${pm.anchor}はあるものの、`;
      }
      const factText = lead + fact.text, factSpeech = lead ? lead + (fact.speech ?? tight(toSpeech(fact.text))) : fact.speech;
      const a = say(fact.role, factText, { speech: factSpeech, priority: fact.p ?? 3, move: "call", topicId: key, basis: fact.basis ?? "derived", evidenceIds: fact.ev ?? [], ttl });
      if (!a) return false;
      if (meaning) {
        const c = say(meaning.role, meaning.text, { speech: meaning.speech, replyTo: a.id, priority: meaning.p ?? 3, move: "explain", topicId: key, basis: meaning.basis ?? "conditional", evidenceIds: meaning.ev ?? [], ttl: ttl + 6 });
        if (c) { this.ack(c, focus, t, say); this.prevMeaning = info?.anchor ? { key, group: info.group ?? key, anchor: info.anchor, side: info.side ?? null, t } : null; }
      }
      return true;
    };

    // 0) チームの装備差・ゴールド差（コア何個分か、広がっているか縮まっているか）
    if (B?.gold && R?.gold && B.gold.kind === R.gold.kind) {
      const d = Math.abs(B.gold.v - R.gold.v);
      if (d >= Math.max(1500, B.gold.precision)) {
        const lead: Side = B.gold.v > R.gold.v ? "ORDER" : "CHAOS";
        const sign = lead === "ORDER" ? 1 : -1;
        const past = [...this.goldHist].reverse().find((h) => t - h.t >= 30);
        const trend = past ? sign * ((B.gold.v - R.gold.v) - past.d) : 0;
        const fp = `${lead}:${Math.floor(d / 1500)}:${trend >= 1000 ? "up" : trend <= -1000 ? "down" : "flat"}`;
        if (fresh("gold", fp)) cands.push({ key: "gold", fp, score: 3.4, run: () => { const said = run3("gold",
          { role: "pbp", text: `${kind}は${TEAM[lead]}が${coreWords(d)}の差で先行しています。`, speech: `${kind}は${TEAM[lead]}が${tight(toSpeech(coreWords(d)))}の差で先行しています。`, ev: ["teams.gold"], basis: "derived" },
          { role: "color", text: trend >= 1000 ? `さっきより差が広がっていて、${TEAM[lead]}は正面から戦いやすい状況です。` : trend <= -1000 ? `さっきより差が縮まっていて、${TEAM[OTHER[lead]]}が追い上げています。ここからの戦いが分かれ目です。` : `この差があると、${TEAM[lead]}は集団戦で押し合いに勝ちやすくなります。`, ev: ["teams.gold"], basis: "conditional" },
          "装備の差", 10, { side: lead, anchor: `${kind}の差`, group: "gear" }); if (said) this.lastLead = { side: lead, kind: "gold", at: t }; return said; } });
      }
    }
    // 1) キルの差と装備: 「結果の数」と「次の戦いに持ち込める装備」を分けて言う
    if (B?.kills && R?.kills && (B.kills.v + R.kills.v) > 0) {
      const b = B.kills.v, r = R.kills.v;
      const fp = `${b}-${r}`;
      if (fresh("score", fp)) cands.push({ key: "score", fp, score: 3, run: () => {
        const previous = this.lastScore;
        if (previous?.b === b && previous.r === r) return false;
        const kd = b - r;
        const before = previous ? previous.b - previous.r : 0;
        const kl: Side | null = kd > 0 ? "ORDER" : kd < 0 ? "CHAOS" : null;
        if (kl && !this.factOk("lead", `${kl}:${Math.abs(kd)}`, t)) return false; // 5分ごとの流れの話で先に言ったキル差は、ここでは言い直さない
        // 生のスコア（「ブルー4、レッド2」）は読まず、リードの意味（誰が何キル先行か・広がったか・縮んだか）で言う
        const gap = Math.abs(kd);
        const linked = !!kl && !previous && this.lastLead?.side === kl && t - this.lastLead.at < 90 && (this.lastTopicKey === "gold" || this.lastTopicKey.startsWith("lane:"));
        let trend = !kl ? "キルは並んでいます。" : linked ? `装備だけでなく、キルでも${TEAM[kl]}が${gap}キル先行しています。` : `ここまでは${TEAM[kl]}が${gap}キル先行しています。`;
        if (!kl && before) trend = "ここで追いつきました。キルは並んでいます。";
        else if (kl && before * kd < 0) trend = `${TEAM[kl]}が逆転、${gap}キルのリードです。`;
        else if (kl && previous && Math.abs(kd) > Math.abs(before)) trend = `${TEAM[kl]}がリードを${gap}キルに広げました。`;
        else if (kl && Math.abs(kd) < Math.abs(before)) trend = `${TEAM[OTHER[kl]]}が詰めて、差は${gap}キルです。`;
        const gl = B.gold && R.gold && B.gold.kind === R.gold.kind && Math.abs(B.gold.v - R.gold.v) >= Math.max(300, B.gold.precision)
          ? (B.gold.v > R.gold.v ? "ORDER" : "CHAOS") : null;
        const focus = bestRow;
        let meaning: U | null = null;
        let usedGear = "";
        if (gl && kl && gl !== kl) meaning = { role: "color", text: `キルでは${TEAM[kl]}が上、${kind}は${TEAM[gl]}が上です。次の交戦に持ち込める装備も見たいですね。`, ev: ["teams.kills", "teams.gold"] };
        else if (focus && t - (this.topics.get(`lane:${focus.w.id}`)?.at ?? -Infinity) >= 40 && this.factOk("gear", `${focus.w.id}:${Math.floor(focus.v / 1500)}`, t)) { usedGear = `${focus.w.id}:${Math.floor(focus.v / 1500)}`; meaning = { role: "color", text: `装備は${focus.w.champ.name}が先に進んでいます。${focus.l.champ.name}は味方と合わせて仕掛けたいですね。`, ev: [`row:${focus.w.id}`] }; }
        else if (gl) meaning = { role: "color", text: `${kind}は${TEAM[gl]}が上です。${TEAM[OTHER[gl]]}は人数をそろえて仕掛けたいですね。`, ev: ["teams.gold"] };
        else if (kl) meaning = { role: "color", text: `この差を押し込みに変えられるか。${TEAM[OTHER[kl]]}が守る場所も見ておきたいです。`, ev: ["teams.kills"] };
        const ultGap = ub != null && ur != null ? ub - ur : 0;
        const useUlt = !previous && !!kl && kd * ultGap > 0 && fresh("ult", `${ub}-${ur}`);
        if (useUlt) {
          // 実況の1文は短く保つ（長いと、直後の出来事の実況が読み終わりを待たされる）。アルティメットの差は解説が言う
          meaning = { role: "color", text: `使えるアルティメットも${TEAM[kl]}が${Math.abs(ultGap)}枚多く、仕掛け方を選べます。${TEAM[OTHER[kl]]}がどこで返すかですね。`, ev: ["ult"] };
        }
        const ok = run3("score", { role: "pbp", text: trend, ev: useUlt ? ["teams.kills", "ult"] : ["teams.kills"], basis: "derived" }, meaning, "合わせるタイミング", 10, kl ? { side: kl, anchor: "キルの差", group: "kills", noLead: linked } : undefined);
        if (ok) {
          this.lastScore = { b, r };
          if (kl) this.factSaid("lead", `${kl}:${gap}`, t);
          if (usedGear) this.factSaid("gear", usedGear, t);
          if (useUlt) { this.topics.set("ult", { fp: `${ub}-${ur}`, at: t }); if (kl) this.lastLead = { side: kl, kind: "ult", at: t }; }
        }
        return ok;
      } });
    }
    // 2) 対面の装備の差（同じ時点・同じ種類の値どうし）
    let bestRow: { w: PlayerView; l: PlayerView; v: number } | null = null;
    for (const row of st.rows) if (row.blue && row.red && row.diff && row.diff.value >= 800 && row.diff.leader) {
      const w = row.diff.leader === "ORDER" ? row.blue : row.red, l = row.diff.leader === "ORDER" ? row.red : row.blue;
      if (!bestRow || row.diff.value > bestRow.v) bestRow = { w, l, v: row.diff.value };
    }
    if (bestRow) {
      const fp = `${bestRow.w.id}:${Math.round(bestRow.v / 500)}`;
      const br = bestRow;
      const gearFp = `${br.w.id}:${Math.floor(br.v / 1500)}`;
      if (fresh(`lane:${br.w.id}`, fp) && this.factOk("gear", gearFp, t)) cands.push({ key: `lane:${br.w.id}`, fp, score: 2 + br.v / 1500, run: () => { const said = run3("lane",
        { role: "pbp", text: br.v < 1500 ? `${br.w.champ.name}と${br.l.champ.name}の対面は、${br.w.champ.name}が装備でわずかに先行しています。` : `${br.w.champ.name}と${br.l.champ.name}の対面は、${br.w.champ.name}が装備で先行。差は${coreWords(br.v)}です。`, ev: [`row:${br.w.id}`], basis: "derived" },
        { role: "color", text: br.v < 1500 ? `この程度の差なら、${br.l.champ.name}が次のコアをそろえれば並べます。` : this.pool.pick("laneA", [`ここまで開くと、${br.l.champ.name}は一人では返しにくい。味方と近い位置で戦いたいですね。`, `${br.l.champ.name}は正面からだと分が悪いです。味方と近い位置で勝負したいところですね。`]), ev: [`row:${br.w.id}`], basis: "conditional" },
        "味方の寄り", 10, { side: br.w.side, anchor: `${br.w.champ.name}の装備差`, group: "gear" }); if (said) this.factSaid("gear", gearFp, t); return said; } });
    }
    // 3) CS の差（両者とも1体刻みの値のときだけ。10刻みでは差を言わない）
    for (const row of st.rows) {
      const b = row.blue, r = row.red;
      if (!b || !r || !b.cs || !r.cs || b.csPrecision !== 1 || r.csPrecision !== 1) continue;
      const d = b.cs.v - r.cs.v;
      if (Math.abs(d) < 15) continue;
      const w = d > 0 ? b : r, l = d > 0 ? r : b;
      const fp = `${w.id}:${Math.floor(Math.abs(d) / 10)}`;
      if (fresh(`cs:${w.id}`, fp)) cands.push({ key: `cs:${w.id}`, fp, score: 2 + Math.abs(d) / 20, run: () => run3("cs",
        { role: "pbp", text: `CSは${w.champ.name}が${l.champ.name}に${Math.abs(d)}差をつけています。`, ev: [`cs:${w.id}`, `cs:${l.id}`], basis: "derived" },
        { role: "color", text: `目安として、約${Math.max(1, Math.round(Math.abs(d) / 6))}ウェーブ分のミニオンの差です。このレーンは${w.champ.name}が優位に運んでいます。`, ev: [`cs:${w.id}`], basis: "conditional" },
        "ミニオンの差") });
    }
    // 4) レベル差（同じ行の2人とも値があるとき）
    for (const row of st.rows) {
      const b = row.blue, r = row.red;
      if (!b?.level || !r?.level) continue;
      const d = b.level.v - r.level.v;
      if (Math.abs(d) < 2) continue;
      const w = d > 0 ? b : r, l = d > 0 ? r : b;
      const fp = `${w.level!.v}-${l.level!.v}`;
      if (fresh(`lv:${w.id}`, fp)) cands.push({ key: `lv:${w.id}`, fp, score: 2.5, run: () => run3("lv",
        { role: "pbp", text: `${w.champ.name}がレベル${w.level!.v}、${l.champ.name}は${l.level!.v}。`, ev: [`lv:${w.id}`, `lv:${l.id}`], basis: "observed" },
        { role: "color", text: `${Math.abs(d)}レベル違うと、スキルの強さが一段違います。正面からぶつかると${w.champ.name}が有利です。`, ev: [`lv:${w.id}`], basis: "derived" },
        "レベルの差") });
    }
    // 5) 復活待ち: 言った秒数を引き継いで、残りを刻む（同じ「3人が復活待ち」を繰り返さない）
    const dead = players.filter((p) => p.dead?.v.isDead && p.dead.v.respawnAt != null && p.dead.v.respawnAt - t >= 3);
    if (dead.length) {
      const bySide = { ORDER: dead.filter((p) => p.side === "ORDER"), CHAOS: dead.filter((p) => p.side === "CHAOS") };
      const s: Side = bySide.ORDER.length >= bySide.CHAOS.length ? "ORDER" : "CHAOS";
      const longest = Math.max(...bySide[s].map((p) => p.dead!.v.respawnAt! - t));
      const fp = `${dead.map((p) => p.id).sort().join(",")}:${Math.floor(longest / 10)}`;
      // 「行けるか」の前振りで同じ復活待ちを言った直後は、言い直さない
      const forecastAt = this.lastForecast?.at ?? -1e9;
      if (bySide[s].length > bySide[OTHER[s]].length && fresh("dead", fp, 8) && t - forecastAt > 75) cands.push({ key: "dead", fp, score: 4.5, run: () => {
        const n = bySide[s].length, other = bySide[OTHER[s]].length;
        const rest = Math.round(longest / 5) * 5;
        const when = longest >= 25 ? "30秒近く戻れません" : longest >= 12 ? `全員が戻るまで残り${Math.max(5, rest)}秒ほど` : "もうすぐ戻ってきます";
        return run3("dead",
          { role: "pbp", text: `${TEAM[s]}は${n}人が復活待ち。${when}。`, speech: `${TEAM[s]}は${yomi(n)}人が復活待ち。${longest >= 25 ? "三十秒近く戻れません" : longest >= 12 ? `全員が戻るまで残り${yomi(Math.max(5, rest))}秒ほど` : "もうすぐ戻ってきます"}。`, p: 4, ev: ["dead"], basis: "derived" },
          { role: "color", text: other ? `${TEAM[OTHER[s]]}も${other}人抜けていますが、人数では${TEAM[OTHER[s]]}が上です。この間にタワーかオブジェクトに触れるかどうか。` : `${TEAM[OTHER[s]]}はこの時間に、タワーかオブジェクトに触れるかどうかです。`, p: 4, ev: ["dead"], basis: "conditional" },
          "人数で有利な時間");
      } });
    }
    // 6) バロンバフの残り
    for (const T of st.teams ?? []) if (T.baronBuff && T.baronBuff.until > t + 100 && t < this.bigUntil) {
      const key = `after:baron:${T.side}`, fp = `${Math.round(T.baronBuff.until)}`;
      if (fresh(key, fp)) cands.push({ key, fp, score: 5, run: () => run3(key,
        { role: "pbp", text: `${TEAM[T.side]}は強化ミニオンを連れて、どこから押し込むか。`, p: 4, ev: ["teams.baronBuff"] },
        { role: "color", text: `${TEAM[OTHER[T.side]]}はミニオンの処理が追いつかなければ、一気にタワーを失います。`, p: 3, ev: ["teams.baronBuff"] },
        "ミニオンの処理") });
    }
    for (const T of st.teams ?? []) if (T.baronBuff && T.baronBuff.until - t >= 30 && T.baronBuff.until - t <= 100) {
      const left = Math.round(T.baronBuff.until - t);
      const fp = `${Math.round(T.baronBuff.until)}`;
      if (fresh(`baron:${T.side}`, fp)) cands.push({ key: `baron:${T.side}`, fp, score: 4.5, run: () => run3("baron",
        { role: "pbp", text: `${TEAM[T.side]}のバロンバフは、あと${left >= 80 ? "1分半ほど" : left >= 50 ? "1分ほど" : "30秒ほど"}です。`, p: 4, basis: "derived", ev: ["teams.baronBuff"] },
        { role: "color", text: `効果が切れる前に、どこまで押し込めるか。タワーを何本折れるかが勝負です。`, p: 3, basis: "conditional" },
        "バフの時間") });
    }
    // 8) KDA が目立つ選手（キル＋アシスト5以上・デス0〜1）
    for (const p of players) {
      if (!p.kda) continue;
      const [k, d, a2] = p.kda.v;
      if (k + a2 < 5 || d > 1) continue;
      const fp = `${k}-${d}-${a2}`;
      if (!fresh(`kda:${p.id}`, fp)) continue;
      cands.push({ key: `kda:${p.id}`, fp, score: 1.8 + (k + a2) / 10, run: () => run3("kda",
        { role: "pbp", text: `${p.champ.name}は${k}キル${d}デス${a2}アシスト。`, speech: `${p.champ.name}は${yomi(k)}キル${yomi(d)}デス${yomi(a2)}アシスト。`, basis: "observed", ev: [`kda:${p.id}`] },
        { role: "color", text: d === 0 ? "ここまで一度も落ちていません。相手からすると、真っ先に止めたい選手です。" : "ほとんど落ちずに試合に絡み続けています。相手が一番警戒する選手ですね。", basis: "conditional" },
        "キャリーの勢い") });
    }
    // 9) 視界スコアの差（両チーム5人とも値があり、差が1割以上）
    {
      const sum = (side: Side) => { const ps = players.filter((x) => x.side === side); return ps.length === 5 && ps.every((x) => x.vision) ? ps.reduce((n, x) => n + x.vision!.v, 0) : null; };
      const vb = sum("ORDER"), vr = sum("CHAOS");
      if (vb != null && vr != null && Math.max(vb, vr) >= 20 && Math.abs(vb - vr) >= 0.1 * Math.max(vb, vr)) {
        const w: Side = vb > vr ? "ORDER" : "CHAOS";
        const hi = Math.round(Math.max(vb, vr)), lo = Math.round(Math.min(vb, vr));
        const fp = `${w}:${Math.round(((hi - lo) / hi) * 10)}`; // 同じチームが同じくらいの比率で上回っている間は繰り返さない
        if (fresh("vision", fp)) cands.push({ key: "vision", fp, score: 2, run: () => run3("vision",
          // 生の割合は読まず、差の大きさを言葉に直す（11/25）。差が4割を超えたら「大きく」
          { role: "pbp", text: `視界は${TEAM[w]}が${(hi - lo) / lo >= 0.4 ? "大きく" : "一歩"}リードしています。`, basis: "derived", ev: ["vision"] },
          { role: "color", text: this.pool.pick("visA", ["オブジェクトの前に、どこまで見えているかの差がそのまま出やすいところです。", "見えている範囲が広い側は、先に位置を取って仕掛けを選べます。"]), basis: "conditional" },
          "視界の差", 10, { side: w, anchor: "視界の差", group: "vision" }) });
      }
    }
    // 7) 次のオブジェクトの時刻（討伐を記録で見たものだけ。復活はドラゴン5分・バロン6分）。ソウルが出たら次はエルダーで規則が変わるのでドラゴンは言わない
    for (const [key, name, respawn] of OBJ_RULES) {
      const at = this.objAt[key];
      const next = this.nextObjective(st, key, respawn);
      if (next == null) continue;
      const left = next - t;
      const minutes = Math.floor(left / 60);
      const timeToSpawn = left >= 180 ? `あと${minutes}分ほど` : "あと2分あまり";
      // 討伐の20秒後から残り2分までに1回（次の時刻）、湧いてから90秒まで1回（もう出ている）。残り60秒からはカウントダウンが言う
      const firstDragonUp = key === "dragon" && at == null && left <= 0 && left >= -360 && this.dragonCounts(st) != null;
      const phase = left > 120 && at != null && t - at >= 20 ? "when" : left <= 0 && (left > -90 || firstDragonUp) ? "up" : null;
      if (!phase) continue;
      const fp = `${Math.round(next)}:${phase}`;
      // ドラゴンが出ていると言ったあと、まだ誰も取っていなければ、優勢な側を挙げて「先に動くのはどちらか」と前振りする（取られたら、その前振りと見比べて言う）
      const setup = this.dragonSetup;
      if (key === "dragon" && phase === "up" && setup && t - setup.at >= 5 && t - setup.at < 200 && fresh("objwatch:dragon", `${Math.round(next)}:watch`, 1e9)) {
        cands.push({ key: "objwatch:dragon", fp: `${Math.round(next)}:watch`, score: 5.2, run: () => run3("objwatch:dragon",
          { role: "pbp", text: `ドラゴンはまだ残っています。先に動くのは${TEAM[setup.side]}か、${TEAM[OTHER[setup.side]]}が奪いに来るか。`, p: 4, basis: "derived", ev: ["obj:dragon"] },
          { role: "color", text: `ここを取った側は、そのあとのボット側のタワー攻めも楽になります。`, p: 3, basis: "conditional" }, "ドラゴンの争い") });
      }
      if (!fresh(`obj:${key}`, fp)) continue;
      cands.push({ key: `obj:${key}`, fp, score: phase === "when" ? 2.2 : firstDragonUp ? 4.5 : 3.5, run: () => phase === "when"
        ? run3(`obj:${key}`, { role: "pbp", text: `次の${name}は${timeToSpawn}、${Math.floor(next / 60)}分すぎに出ます。`, speech: toSpeech(`次の${name}は${timeToSpawn}、${Math.floor(next / 60)}分すぎに出ます。`), basis: "derived", ev: [`obj:${key}`] },
          { role: "color", text: key === "dragon" ? "それまでにどちらがボット側の主導権を握るか、ですね。" : "そこまでにどれだけタワーを削れるかが、次の勝負になります。", basis: "conditional" }, "次のオブジェクト")
        : (() => {
          const ok = run3(`obj:${key}`, { role: "pbp", text: firstDragonUp ? "最初のドラゴンはまだ残っています。" : `${name}はもう出ています。`, p: 4, basis: "derived", ev: [`obj:${key}`] },
            { role: "color", text: this.prep(st, players)?.text ?? `${name}は、先に周りの視界を押さえた側が安全に触れます。`, p: 3, basis: "conditional" }, "オブジェクトの争い");
          if (ok && key === "dragon") { const e = this.edge(st, players); this.dragonSetup = e ? { ...e, at: t } : null; }
          return ok;
        })() });
    }
    // 10) タワーの本数（両チームの値が同じ出典で揃うとき）
    if (B?.towers && R?.towers && B.towers.src === R.towers.src && B.towers.v + R.towers.v > 0) {
      const fp = `${B.towers.v}-${R.towers.v}`;
      if (fresh("towers", fp)) cands.push({ key: "towers", fp, score: 2.6, run: () => {
        const td = B.towers!.v - R.towers!.v, tl: Side | null = td > 0 ? "ORDER" : td < 0 ? "CHAOS" : null;
        return run3("towers",
          { role: "pbp", text: tl ? `タワーは${TEAM[tl]}が${Math.abs(td)}本多く折っています。` : `タワーは${B.towers!.v}本ずつで並んでいます。`, basis: "derived", ev: ["teams.towers"], speech: tl ? `タワーは${TEAM[tl]}が${yomi(Math.abs(td))}本多く折っています。` : `タワーは${yomi(B.towers!.v)}本ずつで並んでいます。` },
          { role: "color", text: tl ? `この差は、${TEAM[tl]}が動ける範囲の広さの差になります。${TEAM[OTHER[tl]]}は守りを固めたいところです。` : "ここから先に折った側が、マップの主導権を握ります。", basis: "conditional" }, "タワーの差", 10, tl ? { side: tl, anchor: "タワーの差", group: "towers" } : undefined);
      } });
    }
    // 11) ドラゴンの数とソウルまで（両チーム分が同じ出典・同じ時刻で揃うとき）
    const dc = this.dragonCounts(st);
    if (dc && dc.ORDER + dc.CHAOS > 0) {
      const fp = `${dc.ORDER}-${dc.CHAOS}`;
      if (fresh("dragons", fp)) cands.push({ key: "dragons", fp, score: 2.4, run: () => {
        const top: Side = dc.ORDER >= dc.CHAOS ? "ORDER" : "CHAOS", mx = dc[top];
        return run3("dragons",
          { role: "pbp", text: dc.ORDER === dc.CHAOS ? `ドラゴンは${dc.ORDER}体ずつで並んでいます。` : `ドラゴンは${TEAM[top]}が${dc[top] - dc[OTHER[top]]}体リードしています。`, speech: dc.ORDER === dc.CHAOS ? `ドラゴンは${yomi(dc.ORDER)}体ずつで並んでいます。` : `ドラゴンは${TEAM[top]}が${yomi(dc[top] - dc[OTHER[top]])}体リードしています。`, basis: "derived", ev: ["teams.dragons"] },
          { role: "color", text: mx >= 3 ? `${TEAM[top]}はあと1体でソウルです。次のドラゴンは、そのまま試合を決める一戦になります。` : `ソウルは4体そろえた側のものです。${dc.ORDER === dc.CHAOS ? "並んでいるので、次を取った側が一歩前に出ます" : `${TEAM[top]}はあと${4 - mx}体で届くので、${TEAM[OTHER[top]]}は次を渡したくないところです`}。`, basis: "derived", ev: ["teams.dragons"] },
          "ソウルの行方");
      } });
    }
    // 12) 完成品の数（両チーム5人全員の装備が読めるとき）
    {
      const cores = (side: Side) => { const ps = players.filter((x) => x.side === side); return ps.length === 5 && ps.every((x) => x.items) ? ps.reduce((n, x) => n + (x.items!.v.filter((i) => (i.value ?? 0) >= LEGENDARY_MIN && i.count == null).length), 0) : null; };
      const cb = cores("ORDER"), cr = cores("CHAOS");
      if (cb != null && cr != null && cb + cr >= 4) {
        const fp = `${cb}-${cr}`;
        if (fresh("cores", fp)) cands.push({ key: "cores", fp, score: 2.3, run: () => run3("cores",
          { role: "pbp", text: cb === cr ? `コアはチームで${cb}個ずつです。` : `コアは${TEAM[cb > cr ? "ORDER" : "CHAOS"]}が${Math.abs(cb - cr)}個先行です。`, basis: "derived", ev: ["items"] },
          { role: "color", text: cb === cr ? "数では互角なので、次にコアを足した側が戦いの主導権を握ります。" : `その差は次の集団戦で出やすいです。${TEAM[cb > cr ? "CHAOS" : "ORDER"]}は無理に正面から戦いたくないですね。`, basis: "derived", ev: ["items"] },
          "コアの数", 10, cb !== cr ? { side: cb > cr ? "ORDER" : "CHAOS", anchor: "コアの差", group: "gear" } : undefined) });
      }
    }
    // 13) アルティメットとフラッシュ（観戦画面の読み取りがあるときだけ）
    {
      if (ub != null && ur != null && ub !== ur) {
        const fp = `${ub}-${ur}`, ul: Side = ub > ur ? "ORDER" : "CHAOS";
        if (fresh("ult", fp)) cands.push({ key: "ult", fp, score: 2.8, run: () => { const said = run3("ult",
          { role: "pbp", text: `使えるアルティメットは${TEAM[ul]}が${Math.abs(ub - ur)}枚多いです。`, basis: "derived", ev: ["ult"] },
          { role: "color", text: `いま集団戦になれば、${TEAM[ul]}が先に仕掛けやすい状況です。${TEAM[OTHER[ul]]}は無理に戦いたくないですね。`, basis: "conditional", ev: ["ult"] },
          "アルティメットの数", 10, { side: ul, anchor: "ウルトの差", group: "ult" }); if (said) this.lastLead = { side: ul, kind: "ult", at: t }; return said; } });
      }
      const fl = (side: Side) => players.filter((x) => x.side === side).filter((x) => x.spells.some((sp) => /Flash/.test(sp.key) && sp.state?.v === "cooldown")).length;
      const fb = fl("ORDER"), fr = fl("CHAOS");
      if (fb + fr > 0 && players.every((x) => x.spells.length >= 2 && x.spells.every((sp) => sp.state))) {
        const fp = `${fb}-${fr}`;
        if (fresh("flash", fp)) cands.push({ key: "flash", fp, score: 2.2, run: () => run3("flash",
          { role: "pbp", text: fb === fr ? `両チームとも${fb}人がフラッシュを使用中で、逃げ道が減っています。` : `${TEAM[fb > fr ? "ORDER" : "CHAOS"]}は${Math.max(fb, fr)}人がフラッシュを使用中で、逃げ道が少なくなっています。`, speech: fb === fr ? `両チームとも${yomi(fb)}人がフラッシュを使用中で、逃げ道が減っています。` : `${TEAM[fb > fr ? "ORDER" : "CHAOS"]}は${yomi(Math.max(fb, fr))}人がフラッシュを使用中で、逃げ道が少なくなっています。`, basis: "observed", ev: ["flash"] },
          { role: "color", text: fb === fr ? "ここで先に仕掛けた側が、一気に有利になります。" : `この状況で狙われると厳しいですね。${TEAM[fb > fr ? "CHAOS" : "ORDER"]}は仕掛けどころです。`, basis: "conditional", ev: ["flash"] },
          "フラッシュの状況") });
      }
    }
    // 14) 試合時間の節目（5分ごと）: ここまでの流れを数字でまとめる
    {
      const m = Math.floor(t / 300) * 5;
      if (m >= 10 && t - m * 60 < 60) {
        const fp = `${m}`;
        if (fresh(`ms:${m}`, fp, 1e9)) cands.push({ key: `ms:${m}`, fp, score: 3.6, run: () => {
          const bits: string[] = [];
          const msLead = B?.kills && R?.kills && B.kills.v !== R.kills.v ? `${B.kills.v > R.kills.v ? "ORDER" : "CHAOS"}:${Math.abs(B.kills.v - R.kills.v)}` : "tie";
          // 少し前に言ったのと同じキル差は、ここでは繰り返さない（差が変わっていれば言う）
          if (B?.kills && R?.kills && this.factOk("lead", msLead, t)) { bits.push(B.kills.v === R.kills.v ? "キルは並んでいて" : `キルは${TEAM[B.kills.v > R.kills.v ? "ORDER" : "CHAOS"]}が${Math.abs(B.kills.v - R.kills.v)}つ先行`); this.factSaid("lead", msLead, t); }
          if (B?.gold && R?.gold && B.gold.kind === R.gold.kind && Math.abs(B.gold.v - R.gold.v) >= 1000) bits.push(`${kind}は${TEAM[B.gold.v > R.gold.v ? "ORDER" : "CHAOS"]}が${coreWords(B.gold.v - R.gold.v)}の差で先行`);
          return run3(`ms:${m}`,
            { role: "pbp", text: `${m}分を回って、${m >= 20 ? "ここからは勝負どころの時間帯です。" : "序盤から中盤への折り返しです。"}`, speech: `${yomi(m)}分を回って、${m >= 20 ? "ここからは勝負どころの時間帯です。" : "序盤から中盤への折り返しです。"}`, basis: "observed", ev: ["clock"] },
            bits.length ? { role: "color", text: `${bits.join("、")}という流れです。${m >= 20 ? "ここからは一つの集団戦が試合を決めます。" : "最初の大きな集団戦に向けて、どちらが準備を整えるかですね。"}`, basis: "derived", ev: ["teams.kills", "teams.gold"] } : null, "ここまでの流れ");
        } });
      }
    }
    if (!cands.length) return false;
    // 最近言っていない種類を優先する（同じ種類を続けず、広く回す）
    const bonus = (k: string) => { const s = this.topics.get(k); return s ? Math.min(2, (t - s.at) / 40) : 2; };
    cands.sort((a, b) => b.score + bonus(b.key) - (a.score + bonus(a.key)));
    for (const pick of cands.filter((c) => c.key !== this.lastTopicKey).concat(cands.filter((c) => c.key === this.lastTopicKey))) {
      if (t < this.bigUntil && !MEANING_TOPIC.test(pick.key)) continue;
      if (pick.run()) { this.topics.set(pick.key, { fp: pick.fp, at: t }); this.lastTopicKey = pick.key; return true; }
    }
    return false;
  }

  private reset(gen: number) {
    this.gen = gen; this.objAt = {}; this.spoken.clear(); this.killsBy.clear(); this.multiSaid.clear(); this.items.clear(); this.levels.clear();
    this.lastTopicEval = -1; this.topics.clear(); this.recentKills = []; this.cluster = null; this.lastScene = null;
    this.resultSaid = false; this.replaySaidFor = null; this.primed = false; this.pool.reset(); this.lastTopicKey = "";
    this.freeAt = 0; this.urgentEnd = 0; this.holdUntil = 0; this.nextMarkAt = null; this.lastCauseAt = -1e9; this.lastAckAt = -1e9; this.estStart.clear(); this.saidText.clear(); this.facts.clear(); this.famAt.clear(); this.lastSpikeAt = -1e9; this.lvSeen.clear(); this.goldHist = [];
    this.lastWin = null; this.bigUntil = -1e9; this.lastScore = null; this.lastLead = null; this.lastForecast = null; this.batch = []; this.prevMeaning = null; this.dragonSetup = null;
  }

  /** 両チームのドラゴン数。同じ出典・同じ時刻の確定値が両方あるときだけ */
  private dragonCounts(st: PublicState): Record<Side, number> | null {
    const [b, r] = st.teams ?? [];
    if (!b?.dragons || !r?.dragons || b.dragons.src !== r.dragons.src || Math.abs(b.dragons.at - r.dragons.at) > 1) return null;
    return { ORDER: b.dragons.v.length, CHAOS: r.dragons.v.length };
  }

  private deadBySide(players: PlayerView[]): Record<Side, number> {
    return { ORDER: players.filter((p) => p.side === "ORDER" && p.dead?.v.isDead).length, CHAOS: players.filter((p) => p.side === "CHAOS" && p.dead?.v.isDead).length };
  }
}
type Say = (role: Role, text: string, o?: Partial<CueLine> & { id?: string; ttl?: number; speech?: string }) => CueLine | null;

/**
 * 読み上げの順番待ち。同時に1本だけ読み、期限を過ぎた台詞・別試合の台詞・元が読まれなかった返しは捨てる。
 * 重要な実況（優先度 8 以上）が来たら、静かな時間の話題（3 以下）は捨てる＝節の境目で交代する。
 */
export class CueQueue {
  private q: CueLine[] = [];
  private spokenIds = new Set<string>();
  private droppedIds = new Set<string>();
  busyUntilMono = 0;
  /** 最後に読んだ台詞の役（同じ役が続くときは間を詰め、交代のときは 0.2〜0.7 秒あける） */
  lastRole: Role | null = null;
  push(lines: CueLine[]) {
    // 交戦の締め（N対M）が来たら、静かな時間の話題（優先度5以下）は捨てて、締め→問い→原因を続けて読む
    if (lines.some((l) => l.role === "pbp" && l.move === "wrap" && !l.replyTo))
      this.q = this.q.filter((l) => { const keep = l.priority > 5; if (!keep) this.droppedIds.add(l.id); return keep; });
    // リプレイに入ったら、静かな時間の話題（優先度5以下）は捨てる（リプレイを出るとき待ちは捨てられるので、読み始めても途中で切れてしまう）
    if (lines.some((l) => l.id.startsWith("rp:")))
      this.q = this.q.filter((l) => { const keep = l.priority > 5; if (!keep) this.droppedIds.add(l.id); return keep; });
    if (lines.some((l) => l.role === "pbp" && l.move === "call" && !l.replyTo && !l.topicId && l.priority >= 6))
      this.q = this.q.filter((l) => { const keep = !(l.role === "color" && l.priority <= 5); if (!keep) this.droppedIds.add(l.id); return keep; });
    if (lines.some((l) => l.priority >= 8)) this.q = this.q.filter((l) => { const keep = l.priority > 3; if (!keep) this.droppedIds.add(l.id); return keep; });
    this.q.push(...lines);
    this.q.sort((a, b) => b.priority - a.priority || (a.notBefore ?? a.at) - (b.notBefore ?? b.at));
    while (this.q.length > 12) { const d = this.q.pop()!; this.droppedIds.add(d.id); } // 溜めすぎない（低い優先度から落ちる）
  }
  /** 次の台詞。先行合成の場合も、公開は前の音の後に行う。 */
  next(programTime: number, generation: number, nowMono: number, prefetch = false, requiredRole?: Role): CueLine | null {
    const remaining = this.busyUntilMono - nowMono;
    if (remaining > 0 && !prefetch) return null;
    // 期限切れ・別試合・元が捨てられた返しを捨てる（連鎖して捨てる）
    let changed = true;
    while (changed) {
      changed = false;
      this.q = this.q.filter((l) => {
        const ok = l.generation === generation && l.expiresAt >= programTime && !(l.replyTo && this.droppedIds.has(l.replyTo));
        if (!ok) { this.droppedIds.add(l.id); changed = true; }
        return ok;
      });
    }
    const ready = (l: CueLine) => (l.notBefore == null || l.notBefore <= programTime) && (!l.replyTo || this.spokenIds.has(l.replyTo));
    // 直前の台詞への返しが4秒以内に控えている間は、出来事の実況（優先度6以上）以外の新しい話題を挟まない（会話の対を崩さない）
    const owed = this.q.find((l) => l.replyTo != null && l.replyTo === this.lastId && !ready(l) && (l.notBefore ?? 0) - programTime <= 4);
    if (owed) {
      const j = this.pickEvent(ready);
      if (j < 0) return null;
      return this.take(j);
    }
    // 直前の台詞への返しが読めるなら、出来事の実況（優先度6以上）の次に最優先で読む
    const ev = this.pickEvent(ready);
    if (ev >= 0) return this.take(ev);
    if (remaining > 2100) return null;
    const rep = this.q.findIndex((l) => l.replyTo != null && l.replyTo === this.lastId && ready(l));
    if (rep >= 0) return this.take(rep);
    if (requiredRole) {
      const alternate = this.q.findIndex((l) => l.role === requiredRole && ready(l));
      if (alternate >= 0) return this.take(alternate);
    }
    // 実況の出来事（返しでないもの）を先に。解説はそれより前の実況が終わってから
    let i = this.q.findIndex((l) => l.role === "pbp" && !l.replyTo && ready(l) && l.priority >= 4);
    if (i < 0) i = this.q.findIndex(ready);
    if (i < 0) return null;
    return this.take(i);
  }
  private lastId: string | null = null;
  /** 読める出来事の実況（優先度6以上）から次を選ぶ。9以上（ペンタ・決着）は先に、それ以外は起きた順（続けざまのキルで、先のキルが後の高い優先度に押し出されて読まれないのを防ぐ） */
  private pickEvent(ready: (l: CueLine) => boolean): number {
    let best = -1;
    for (let k = 0; k < this.q.length; k++) {
      const l = this.q[k];
      if (!(l.role === "pbp" && !l.replyTo && ready(l) && l.priority >= 6)) continue;
      if (best < 0) { best = k; continue; }
      const b = this.q[best];
      if (!!l.critical !== !!b.critical) { if (l.critical) best = k; continue; }
      if (l.priority >= 9 !== b.priority >= 9) { if (l.priority >= 9) best = k; continue; }
      if (l.at < b.at) best = k;
    }
    return best;
  }
  private take(i: number): CueLine {
    const pick = this.q.splice(i, 1)[0];
    this.spokenIds.add(pick.id);
    this.lastId = pick.id;
    if (this.spokenIds.size > 400) this.spokenIds = new Set([...this.spokenIds].slice(-200));
    return pick;
  }
  /** 今すぐ割り込むべき実況（返しでない実況の出来事で、優先度が minPriority 以上・読める状態）があるか */
  urgent(programTime: number, generation: number, minPriority: number): boolean {
    return this.q.some((l) => l.role === "pbp" && !l.replyTo && l.priority >= minPriority && l.generation === generation && l.expiresAt >= programTime && (l.notBefore == null || l.notBefore <= programTime));
  }
  hasCritical(programTime: number, generation: number): boolean {
    return this.q.some((l) => l.critical && l.generation === generation && l.expiresAt >= programTime && (l.notBefore ?? l.at) <= programTime);
  }
  /** 普通の実況は、始まったばかりの平時の声が一息つくまで待つ。決着級はすぐ割り込む。 */
  shouldInterrupt(programTime: number, generation: number, playingPriority: number, elapsedMs: number, playingRole?: Role): boolean {
    // 同じ役（実況）が自分の台詞を言い終わる前に次を話さない。実況の最中に割り込めるのは決着級（9以上）だけで、6〜8の出来事は読み終わるのを待つ
    if (playingPriority > 5) return false;
    return this.urgent(programTime, generation, playingRole === "pbp" || elapsedMs < 1500 ? 9 : 6);
  }
  /** すでに順番待ちから取り出して合成中の実況（優先度 incoming）が、いま鳴っている台詞を切ってよいか。shouldInterrupt と同じ規則（順番待ちに残っていない合成中の実況も、聞こえて1.5秒たてば解説を切る） */
  interruptedBy(incoming: number, playingPriority: number, elapsedMs: number, playingRole?: Role): boolean {
    if (playingPriority > 5) return false;
    return incoming >= (playingRole === "pbp" || elapsedMs < 1500 ? 9 : 6);
  }
  /** 合成に失敗・期限切れで読まなかった台詞を「捨てた」に移す（返しも捨てる） */
  drop(id: string) { this.spokenIds.delete(id); this.droppedIds.add(id); }
  clear() { for (const l of this.q) this.droppedIds.add(l.id); this.q = []; this.busyUntilMono = 0; this.lastId = null; }
  reset() {
    this.clear();
    this.spokenIds.clear();
    this.droppedIds.clear();
    this.lastRole = null;
  }
  get size() { return this.q.length; }
}
