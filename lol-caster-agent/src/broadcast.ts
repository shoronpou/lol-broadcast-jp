import { PHRASE_FAMILIES, familyTtl, type CueLine, type Role } from "../../src/server/commentary.js";
import type { Notice, PublicState } from "../../src/shared/types.js";
import { candidateClauses, candidatesFor, chooseUtterance, type GenerationContext, type Generator } from "./orchestrator.js";
import { banned, pacing, priorityOf, type CasterUtterance, type EventKind, type HypeLevel, type MatchEvent, type Speaker } from "./schemas.js";
import { MatchState } from "./state.js";
import { needsPreemption } from "./event_queue.js";
import { TurnManager } from "./turn_manager.js";
import { normalizeSpeech } from "./text_normalizer.js";

const who: Record<Role, Speaker> = { pbp: "play_by_play", color: "color_caster" };
const roleOf: Record<Speaker, Role> = { play_by_play: "pbp", color_caster: "color" };
const stage: Partial<Record<Notice["kind"], EventKind>> = {
  kill: "kill", firstblood: "kill", multikill: "kill", ace: "ace",
  baron: "objective", dragon: "objective", grubs: "objective", herald: "objective", atakhan: "objective",
  tower: "tower", inhib: "tower",
};
const objectiveKinds = new Set<Notice["kind"]>(["baron", "dragon", "grubs", "herald", "atakhan"]);
const pauseScenes = new Set(["waiting", "intro", "picks", "ending", "result", "stats", "desk", "replay", "split-replay"]);
const moveByIntent = { describe: "call", analyze: "explain", handoff: "ask", interrupt: "call", react: "react", filler: "bridge" } as const;
const strength = (hype: HypeLevel) => [0, 2, 3, 5, 8, 10][hype];
const laneName: Record<string, string> = { TOP: "トップ", JUNGLE: "ジャングル", MIDDLE: "ミッド", BOTTOM: "ボット", UTILITY: "サポート" };

/** reply があるときは、実況が事実を言い、解説がその意味を一言で返す（静かな時間に一往復の掛け合いを作る） */
type BoardAngle = { topicId: string; text: string; evidenceIds: string[]; reply?: string; /** ほかに話題が無いときだけ使う */ fallback?: boolean; /** 事実の指紋。同じ指紋は90秒以内に言い直さない（状況が変われば変わる） */ fact?: string };
const laneTail: Record<string, string> = {
  TOP: "ウェーブを押し込みやすくなります", JUNGLE: "オブジェクトへ動きやすくなります", MIDDLE: "仕掛けを選びやすくなります",
  BOTTOM: "ウェーブを押し込みやすくなります", UTILITY: "視界を取りに動きやすくなります",
};

/** 並んだレベルへの解説。同じ型を使い回さない（レベル6・11・16は意味のある節目の話、それ以外は言い方を順に変える） */
function levelReply(level: number, lane: string, tail: string, said: number): string {
  if (level === 6) return "レベル6で両者のアルティメットが解禁です。先に仕掛けるきっかけを作った側が有利になります。";
  if (level === 11 || level === 16) return "アルティメットが一段強くなる節目で、集団戦の決め手になります。";
  return [
    `レベル${level}で並んでいる間は、先に次のレベルへ上がった側が${tail}。`,
    `${lane}は差がつかないぶん、スキルを先に当てた側が有利になります。`,
    `この並びが崩れるのは次のレベルアップです。そこで先に上がった側が${tail}。`,
  ][said % 3];
}

function boardAngles(state: PublicState, at: number, levelSaid = 0): BoardAngle[] {
  const angles: BoardAngle[] = [];
  for (const timer of state.objectiveTimers ?? []) {
    const remaining = timer.spawnAt - at;
    if (remaining < 12 || remaining > 65) continue;
    const name = { baron: "バロン", dragon: "ドラゴン", elder: "エルダー" }[timer.kind];
    const seconds = Math.round(remaining / 5) * 5;
    angles.push({ topicId: `watch:objective:${timer.kind}`, text: `${name}の出現まで約${seconds}秒です。`, evidenceIds: [`obj:${timer.kind}`],
      reply: `${name}の前は、周りの視界を先に取った側が安全に動けます。` });
  }
  for (const { blue, red } of state.rows) {
    if (!blue?.role || blue.role !== red?.role || !blue.level || !red.level || !blue.champ.key || !red.champ.key) continue;
    const lane = laneName[blue.role];
    if (!lane) continue;
    const b = blue.level.v, r = red.level.v;
    const lead = b > r ? blue.champ.name : red.champ.name;
    angles.push({ topicId: `watch:level:${blue.role}`,
      // 同じ型の文を続けない: 3レーン目からは「もう言った並び」の続きとして短く言う
      text: b === r ? (levelSaid === 0 ? `${lane}の${blue.champ.name}と${red.champ.name}は、どちらもレベル${b}です。`
        : levelSaid === 1 ? `${lane}も${blue.champ.name}と${red.champ.name}が同じレベル${b}で並びました。`
        : `${lane}は${blue.champ.name}と${red.champ.name}がレベル${b}の横並びです。`)
        : `${lane}は${blue.champ.name}がレベル${b}、${red.champ.name}は${r}です。`,
      evidenceIds: [`lv:${blue.id}`, `lv:${red.id}`],
      fact: b === r ? `eq:${b}` : `${blue.role}:${b}-${r}`,
      reply: b === r ? levelReply(b, lane, laneTail[blue.role] ?? "動きやすくなります", levelSaid)
        : `${lead}が先に上がっているぶん、${lane}では${lead}が${laneTail[blue.role] ?? "動きやすくなります"}。` });
  }
  // 試合時間だけを告げる話題は、ほかに話せる話題が無いときの最後の手段（解説の返しが無く、時報だけが浮くので）。5分ごとの節目は Commentator が流れとあわせて言う
  const minute = Math.floor(at / 60);
  if (state.clock && minute > 0 && !(minute >= 5 && minute % 5 === 0)) angles.push({ topicId: "watch:clock", text: `試合時間は${minute}分を過ぎました。`, evidenceIds: ["clock"], fallback: true });
  return angles;
}

export type DuoCue = CueLine & { caster?: CasterUtterance; critical?: boolean };
export class BroadcastDuo {
  private state = new MatchState();
  private turns = new TurnManager();
  private seen = new Set<string>();
  private heard = new Set<string>();
  private stored = new Map<string, DuoCue>();
  private idleTried = new Map<string, number>();
  private board: PublicState | null = null;
  private deferred?: DuoCue;
  private generation = -1;
  private sequence = 0;
  private scene: PublicState["scene"]["name"] = "waiting";
  private lastGenerated = -Infinity;
  private lastWatchdogAt: number | null = null;
  private lastKill?: { at: number; id: string };
  private interruptions = 0;
  private clock = 0;
  /** 静かな時間の一往復の後半（解説の返し）。前半の実況が読まれたあとにだけ出す */
  private factAt = new Map<string, number>();
  private followUp?: { parent: string; cue: DuoCue; until: number };
  /** 交戦・大きな出来事の直後は、見張りが無関係な平時の話題（レベル・時計）を挟まない。この時刻まで待つ（Commentator が意味の話をする時間） */
  private quietUntil = -Infinity;
  /** 言い回しの型（視界・主導権・仕掛け）を最後に言った時刻。Commentator の台詞も含めて、同じ型を90秒以内に言い直さない */
  private famAt = new Map<string, number>();

  constructor(private readonly generator?: Generator) {}

  reset(at = 0) {
    this.generation = -1;
    this.scene = "waiting";
    this.clock = at;
    this.state = new MatchState();
    this.turns = new TurnManager(2, at);
    this.seen.clear();
    this.heard.clear();
    this.stored.clear();
    this.idleTried.clear();
    this.board = null;
    this.deferred = undefined;
    this.lastGenerated = -Infinity;
    this.lastWatchdogAt = null;
    this.lastKill = undefined;
    this.interruptions = 0;
    this.followUp = undefined;
    this.factAt.clear();
    this.quietUntil = -Infinity;
    this.famAt.clear();
  }

  observe(st: PublicState, notices: Notice[], at: number, lines: CueLine[]): DuoCue[] {
    if (this.generation !== st.generation) { this.reset(at); this.generation = st.generation; }
    this.scene = st.scene.name;
    this.clock = at;
    this.board = st.stale || st.clock?.paused || !st.clock ? null : st;
    if (st.stale || st.clock?.paused) { this.turns.progress(at); return []; }
    const [blue, red] = st.teams ?? [];
    const gold = blue?.gold?.kind === "gold" && red?.gold?.kind === "gold" ? blue.gold.v - red.gold.v : undefined;
    this.state.update({ match_id: String(st.generation), at, game_time: at, gold_diff: gold });
    const criticals = new Set<string>();
    const byId = new Map(notices.map((notice) => [notice.id, notice]));
    for (const notice of notices) {
      if (["kill", "firstblood", "multikill"].includes(notice.kind)) this.quietUntil = Math.max(this.quietUntil, notice.at + 8);
      else if (objectiveKinds.has(notice.kind) || ["ace", "tower", "inhib"].includes(notice.kind)) this.quietUntil = Math.max(this.quietUntil, notice.at + 10);
    }
    for (const line of lines) {
      if (line.move === "wrap" && !line.replyTo) this.quietUntil = Math.max(this.quietUntil, at + 20);
      if (line.topicId?.startsWith("fcast:")) this.quietUntil = Math.max(this.quietUntil, Math.max(at, line.notBefore ?? at) + 20); // 「行けるか」の問いに答える（解説・リプレイ）まで、見張りも別の話題を挟まない
      for (const [family, pattern] of PHRASE_FAMILIES) if (pattern.test(line.text)) this.famAt.set(family, at);
    }
    // まとめた台詞（交戦の連鎖）は、根拠のキル通知をすべて状態へ入れる
    const noticed = [...lines].sort((a, b) => a.at - b.at).flatMap((line) => line.role !== "pbp" || line.replyTo ? []
      : [...new Set([line.id, ...(line.evidenceIds ?? [])])].map((id) => ({ line, notice: byId.get(id) })));
    for (const { line, notice } of noticed) {
      if (!notice || this.seen.has(notice.id)) continue;
      this.seen.add(notice.id);
      let kind = stage[notice.kind];
      if (notice.kind === "kill" || notice.kind === "firstblood") {
        if (this.lastKill && notice.id !== this.lastKill.id && notice.at > this.lastKill.at && notice.at - this.lastKill.at <= 8
          && this.state.phase(at) !== "SKIRMISH_TEAMFIGHT") {
          kind = "teamfight";
          criticals.add(notice.id);
        }
        this.lastKill = { at: notice.at, id: notice.id };
      }
      if (objectiveKinds.has(notice.kind) && notice.sub === "スティール") kind = "objective_steal";
      if (kind === "objective_steal" || notice.kind === "ace" || (notice.kind === "multikill" && (notice.streak ?? 0) >= 3)) criticals.add(notice.id);
      if (kind) this.state.ingest({ id: notice.id, at: notice.at, game_time: notice.at, kind,
        summary: line.text, team: notice.side ?? undefined,
        tags: objectiveKinds.has(notice.kind) ? [notice.kind] : undefined, source: "riot" });
    }
    const prepared: DuoCue[] = [];
    for (const line of lines) {
      if (banned.test(line.text)) continue;
      const onAir = !pauseScenes.has(this.scene) || this.scene === "result";
      const critical = onAir && line.role === "pbp" && (criticals.has(line.id) || line.id.startsWith("result:"));
      if (line.move === "wrap" && !line.replyTo) {
        this.state.ingest({ id: line.id, at, kind: "reset", summary: line.text });
      }
      const hype = critical ? line.id.startsWith("result:") || line.priority >= 9 ? 5 : 4
        : Math.max(1, Math.min(4, line.priority >= 8 ? 4 : line.priority >= 5 ? 3 : line.priority >= 3 ? 2 : 1)) as HypeLevel;
      const intent: CasterUtterance["intent"] = critical ? "interrupt" : line.move === "ask" ? "handoff"
        : line.role === "color" ? "analyze" : line.move === "react" ? "react" : "describe";
      const cue: DuoCue = { ...line, critical, priority: critical ? 10 : line.priority,
        notBefore: byId.has(line.id) ? Math.max(line.at, line.notBefore ?? line.at) : line.notBefore,
        caster: { speaker: who[line.role], text: line.text, hype_level: hype, pace: pacing[hype].pace, intent,
          handoff_target: line.role === "color" ? "play_by_play" : intent === "handoff" ? "color_caster" : null,
          interruptible: !critical, referenced_event_ids: line.evidenceIds?.slice(0, 3) ?? (byId.has(line.id) ? [line.id] : []) } };
      if (cue.role === "color" && cue.topicId && cue.basis !== "conditional" && cue.text.length >= 20) {
        const facts = { id: cue.id, at, kind: cue.topicId.startsWith("obj:") ? "objective_setup" : cue.topicId === "wrap" ? "reset" : "item_spike",
          summary: cue.text, analysis: cue.text } satisfies MatchEvent;
        this.state.ingest(facts);
      }
      this.stored.set(cue.id, cue);
      prepared.push(cue);
    }
    while (this.stored.size > 150) this.stored.delete(this.stored.keys().next().value!);
    return prepared;
  }

  accept(events: MatchEvent[], at: number, generation: number): DuoCue[] {
    if (generation !== this.generation || pauseScenes.has(this.scene) || this.state.ended) return [];
    const output: DuoCue[] = [];
    for (const event of events) {
      if (event.at > at || at - event.at > 2 || this.seen.has(event.id)) continue;
      this.seen.add(event.id);
      this.state.ingest(event);
      const critical = needsPreemption(event);
      const hype = this.state.hype(at, event);
      const speaker = critical || !event.analysis ? "play_by_play" : this.turns.speaker("color_caster").speaker;
      const utterance = candidatesFor(speaker, hype, event, undefined, critical, this.requiredRole() === roleOf[speaker], false)
        .find((candidate) => candidate.referenced_event_ids.length > 0 && !this.heard.has(candidate.text));
      if (!utterance) continue;
      output.push({ id: event.id, role: roleOf[speaker], text: utterance.text, speech: normalizeSpeech(utterance.text),
        at: event.at, notBefore: event.at, expiresAt: event.at + 6,
        priority: critical ? 10 : priorityOf(event) === "HIGH" ? Math.max(6, strength(hype)) : strength(hype),
        generation, move: moveByIntent[utterance.intent], basis: speaker === "color_caster" ? "conditional" : "observed",
        evidenceIds: utterance.referenced_event_ids, caster: utterance, critical });
    }
    return output;
  }

  onCut(cue: DuoCue, promised = false) {
    this.interruptions++;
    if (this.followUp && cue.text === this.followUp.parent) this.followUp = undefined; // 前半が切られたら返しは言わない
    if (cue.role !== "color" || !cue.caster || pauseScenes.has(this.scene)) return;
    const prefix = "さっきの話に戻ると、";
    const original = cue.text.startsWith(prefix) ? cue.text.slice(prefix.length) : cue.text;
    const continuation = promised ? original : candidateClauses(original).slice(1).join("");
    if (!continuation) return;
    const text = promised ? continuation : prefix + continuation;
    const id = "duo:return:" + ++this.sequence;
    this.deferred = { ...cue, id, text, speech: normalizeSpeech(text), replyTo: null,
      caster: { ...cue.caster, text, hype_level: 2, pace: "normal" }, notBefore: undefined,
      priority: 3, expiresAt: cue.at + 35 };
  }

  played(cue: DuoCue, endAt: number) {
    this.heard.add(cue.text);
    // 前半が実際に鳴った（合成と再生待ちで数秒かかる）。返しは、前半の読み終わりの近くまで待てる
    if (this.followUp && cue.text === this.followUp.parent) this.followUp.until = Math.max(this.followUp.until, endAt + 3);
    if (this.heard.size > 300) this.heard.delete(this.heard.keys().next().value!);
    if (!cue.caster) { this.turns.progress(endAt); return; }
    this.state.remember(cue.caster);
    this.turns.speak(cue.caster, endAt);
  }

  idle(at: number, leadSec = 0): DuoCue | undefined {
    if (!this.board || at - this.clock > 2 || pauseScenes.has(this.scene) || this.state.ended || this.generation < 0) return;
    // 前半（実況の事実）が読まれたら、間を空けず解説が意味を返す。読まれないまま時間が過ぎたら捨てる
    if (this.followUp) {
      const { parent, cue, until } = this.followUp;
      if (at > until) this.followUp = undefined;
      else if (this.heard.has(parent)) { this.followUp = undefined; this.lastGenerated = at; this.lastWatchdogAt = at; return { ...cue, at, expiresAt: at + 6 }; }
      else return;
    }
    if (!this.turns.available(at + leadSec, false) || at - this.lastGenerated < 2) return;
    this.lastGenerated = at;
    const phase = this.state.phase(at);
    if (phase === "SKIRMISH_TEAMFIGHT") return;
    if (phase === "POST_FIGHT_RESET" && this.deferred) {
      const cue = this.deferred;
      this.deferred = undefined;
      if (at < cue.expiresAt && !this.heard.has(cue.text)) return { ...cue, at, expiresAt: at + 6 };
    }
    const speaker = this.turns.fallbackSpeaker();
    const hype = this.state.hype(at);
    const canSay = (text: string) => !this.heard.has(text) && !banned.test(text);
    const available = (key: string, seconds: number) => at - (this.idleTried.get(key) ?? -Infinity) >= seconds;
    let line: CasterUtterance | undefined;
    let topicId: string | undefined;
    for (const topic of this.state.topicOptions(at)) {
      const original = topic.event ? this.stored.get(topic.event.id)?.text ?? topic.event.summary : topic.text;
      if (!original || !canSay(original) || !available(topic.id, 12)) continue;
      line = candidatesFor(speaker, hype, undefined, topic, false, false, false)
        .find((candidate) => candidate.intent !== "filler" && canSay(candidate.text));
      if (line) { topicId = topic.id; break; }
    }
    let reply: BoardAngle["reply"];
    // 交戦・大きな出来事の直後は、無関係な平時の話題（レベル・時計・オブジェクトの予告）を挟まない
    const famBlocked = (text: string) => PHRASE_FAMILIES.some(([family, pattern]) => pattern.test(text) && at - (this.famAt.get(family) ?? -Infinity) < familyTtl(family));
    if (!line && at >= this.quietUntil) {
      // 同じ型の「どちらもレベルN」を続けて読まない（レベルの話題は全体で15秒以上あけ、同じ型の文を続けない）
      const levelAt = Math.max(-Infinity, ...[...this.idleTried].filter(([key]) => key.startsWith("watch:level:")).map(([, time]) => time));
      const levelSaid = [...this.idleTried.keys()].filter((key) => key.startsWith("watch:level:")).length;
      const angle = boardAngles(this.board, at, levelSaid)
        .filter((value) => canSay(value.text) && available(value.topicId, 40) && !(value.topicId.startsWith("watch:level:") && at - levelAt < 15)
          && !(value.fact && at - (this.factAt.get(value.fact) ?? -Infinity) < 90) && !famBlocked(value.text + (value.reply ?? "")))
        .sort((a, b) => Number(a.fallback ?? false) - Number(b.fallback ?? false) || (this.idleTried.get(a.topicId) ?? -1) - (this.idleTried.get(b.topicId) ?? -1))[0];
      if (angle) {
        if (angle.fact) this.factAt.set(angle.fact, at);
        for (const [family, pattern] of PHRASE_FAMILIES) if (pattern.test(angle.text + (angle.reply ?? ""))) this.famAt.set(family, at);
        topicId = angle.topicId;
        reply = angle.reply;
        const paired = Boolean(angle.reply) && canSay(angle.reply!);
        const who: Speaker = paired ? "play_by_play" : speaker;
        line = { speaker: who, text: angle.text, hype_level: hype, pace: pacing[hype].pace,
          intent: who === "play_by_play" ? "describe" : "analyze",
          handoff_target: paired ? "color_caster" : null, interruptible: true, referenced_event_ids: angle.evidenceIds };
        if (!paired) reply = undefined;
      }
    }
    if (!line || !topicId) return;
    this.idleTried.set(topicId, at);
    if (this.idleTried.size > 100) this.idleTried.delete(this.idleTried.keys().next().value!);
    this.lastWatchdogAt = at;
    const id = "duo:watch:" + this.generation + ":" + ++this.sequence;
    const first: DuoCue = { id, role: roleOf[line.speaker], text: line.text,
      speech: normalizeSpeech(line.text), at, expiresAt: at + 6, generation: this.generation, priority: strength(hype),
      move: moveByIntent[line.intent], basis: "derived", caster: line,
      evidenceIds: line.referenced_event_ids, topicId };
    if (reply) {
      const answer: CasterUtterance = { speaker: "color_caster", text: reply, hype_level: hype, pace: pacing[hype].pace, intent: "analyze",
        handoff_target: null, interruptible: true, referenced_event_ids: line.referenced_event_ids };
      this.followUp = { parent: line.text, until: at + 8, cue: { id: "duo:watch:" + this.generation + ":" + ++this.sequence, role: "color", text: reply,
        speech: normalizeSpeech(reply), at, expiresAt: at + 6, generation: this.generation, priority: strength(hype), move: "explain", basis: "conditional",
        replyTo: id, caster: answer, evidenceIds: line.referenced_event_ids, topicId } };
    }
    return first;
  }

  requiredRole(): Role | undefined {
    const next = this.turns.speaker("play_by_play");
    return next.handoff_required ? roleOf[next.speaker] : undefined;
  }

  async refine(cue: DuoCue, signal: AbortSignal): Promise<DuoCue> {
    if (!this.generator || !cue.caster || cue.critical || cue.role !== "color" || !cue.caster.referenced_event_ids.length) return cue;
    const original = cue.caster;
    const sentences = candidateClauses(cue.text);
    if (sentences.length < 2 || sentences[0].length < 20) return cue;
    const shorter = { ...original, text: sentences[0] };
    const context: GenerationContext = { GamePhase: this.state.phase(this.clock), HypeLevel: original.hype_level,
      MatchState: { recent_events: this.state.recentEvents(this.clock), recent_turns: this.state.history.slice(), gold_trend: this.state.goldTrend,
        objective_counts: this.state.objectives, win_conditions: this.state.winConditions, draft_threads: this.state.draftThreads },
      HandoffFlag: this.requiredRole() === cue.role, InterruptFlag: false, FallbackTopic: null, speaker: original.speaker, event: null,
      candidates: [original, shorter] };
    const selected = await chooseUtterance(context, this.generator, signal, 250);
    if (selected.utterance === shorter) return { ...cue, text: shorter.text, speech: normalizeSpeech(shorter.text), caster: shorter };
    return cue;
  }

  status() {
    return { phase: this.state.phase(this.clock), hype_level: this.state.hype(this.clock),
      lastWatchdogAt: this.lastWatchdogAt, interruptions: this.interruptions, deferred: Boolean(this.deferred),
      generator: this.generator ? "chat-completions" : "grounded-local" };
  }
}
