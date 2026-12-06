import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { EventQueue, jsonEvents, needsPreemption } from "./event_queue.js";
import { MatchState, type Topic } from "./state.js";
import { TurnManager } from "./turn_manager.js";
import {
  banned, matchesUtterance, opposite, pacing, priorityOf, units,
  type CasterUtterance, type GamePhase, type HypeLevel, type MatchEvent, type Speaker, type Timeline,
} from "./schemas.js";

export interface GenerationContext {
  GamePhase: GamePhase;
  HypeLevel: HypeLevel;
  MatchState: {
    recent_events: MatchEvent[];
    recent_turns: CasterUtterance[];
    gold_trend: MatchState["goldTrend"];
    objective_counts: Record<string, number>;
    win_conditions: Record<string, string>;
    draft_threads: string[];
  };
  HandoffFlag: boolean;
  InterruptFlag: boolean;
  FallbackTopic: Topic | null;
  speaker: Speaker;
  event: MatchEvent | null;
  candidates: CasterUtterance[];
}
export interface Generator {
  generate(context: GenerationContext, signal?: AbortSignal): Promise<unknown>;
}
export interface ReplayTurn {
  started_at: number;
  ended_at: number;
  utterance: CasterUtterance;
  trigger: "event" | "watchdog" | "resume";
  phase: GamePhase;
  topic_id?: string;
  preempted?: boolean;
  context_event_ids: string[];
}
export interface ReplayResult {
  turns: ReplayTurn[];
  interruptions: { at: number; event_id: string; interrupted_speaker: Speaker; play_by_play_turn_index: number }[];
  triggers: { at: number; event_id: string; play_by_play_turn_index: number }[];
  watchdogs: { at: number; topic_id?: string }[];
  generator_fallbacks: number;
}

export const neutralLines = [
  "ここからどちらが先に動くか。次に判断が分かれるところを追いましょう。",
  "落ち着いた時間が続いています。次に両チームが集まる場所に注目します。",
  "次にぶつかる場面に向けて、どちらが先に動き始めるかを見ていきます。",
  "次の動きを見ましょう。",
  "どちらから動くか。",
];
export const recapLead = "さっきの話に戻ると、";
export const handoffTail = "ここから何を狙いたいですか？";
export const handoffAlternatives = {
  draft: "このピックで、どんな形を作りたいですか？",
  objective_setup: "ここ、どちらが先に川へ入れそうですか？",
  item_spike: "この買い物で、どう動きやすくなりますか？",
  vision: "この視界をどう使えそうですか？",
  recall: "この帰る順番、どちらに時間ができますか？",
} as const;
export const colorTail = "次の動きにも注目です。";
const urgentFallback: Partial<Record<MatchEvent["kind"], string>> = {
  engage: "ここで一気に仕掛けた！", teamfight: "ここで交戦が始まった！", objective_steal: "オブジェクトを奪った！",
  ace: "エースです！", nexus: "ネクサスの攻防です！", game_end: "試合終了です！",
};
export const candidateClauses = (text: string) => text.match(/[^。！？!?]+[。！？!?]*/gu)?.map((x) => x.trim()).filter(Boolean) ?? [];

function fits(line: string, h: HypeLevel, min = true) {
  return units(line) <= pacing[h].max && (!min || units(line) >= pacing[h].min) && !banned.test(line);
}

export function candidatesFor(
  speaker: Speaker, hype: HypeLevel, event: MatchEvent | undefined, topic: Topic | undefined,
  interrupt: boolean, handoff: boolean, resume: boolean,
): CasterUtterance[] {
  const source = topic?.event ?? event;
  const analysis = topic?.text ?? source?.analysis;
  const normalIntent = speaker === "color_caster" ? "analyze" : "describe";
  const utterances: CasterUtterance[] = [];
  const short = (text: string) => fits(text, hype, false);
  const add = (text: string, intent: CasterUtterance["intent"], grounded: boolean, pass = false) => {
    if (!text || !short(text) || utterances.some((u) => u.text === text)) return;
    utterances.push({ speaker, text, hype_level: hype, pace: pacing[hype].pace, intent,
      handoff_target: pass || handoff ? opposite(speaker) : null,
      interruptible: speaker === "color_caster" || !interrupt,
      referenced_event_ids: grounded && source ? [source.id] : [] });
  };
  const sourceText = speaker === "color_caster" ? analysis : source?.summary;
  if (sourceText && (!interrupt || speaker === "play_by_play")) {
    for (const count of [3, 2, 1]) {
      const text = candidateClauses(sourceText).slice(0, Math.min(count, hype >= 4 ? 2 : 3)).join("");
      if (!text) continue;
      const toss = !interrupt && hype <= 3 && speaker === "play_by_play" && Boolean(analysis);
      const targeted = source?.kind && handoffAlternatives[source.kind as keyof typeof handoffAlternatives];
      const tail = toss ? targeted || handoffTail : speaker === "color_caster" && hype <= 3 ? colorTail : "";
      const lead = resume && speaker === "color_caster" ? recapLead : "";
      const base = lead + text;
      if (toss && fits(base + tail, hype)) add(base + tail, "handoff", true, true);
      if (fits(base, hype)) add(base, interrupt ? "interrupt" : normalIntent, true, speaker === "color_caster");
      if (tail && fits(base + tail, hype)) add(base + tail, normalIntent, true, speaker === "color_caster");
      add(text, interrupt ? "interrupt" : normalIntent, true, speaker === "color_caster");
    }
  }
  if (interrupt && utterances.length === 0 && source) {
    add(urgentFallback[source.kind] ?? "ここで大きな動きです！", "interrupt", true);
  }
  if (!interrupt) {
    for (const line of neutralLines) if (fits(line, hype)) add(line, "filler", false, true);
  }
  return utterances.sort((a, b) => Number(fits(b.text, hype)) - Number(fits(a.text, hype)));
}

function sameDraft(a: CasterUtterance, b: CasterUtterance) {
  return a.text === b.text && a.speaker === b.speaker && a.hype_level === b.hype_level && a.pace === b.pace
    && a.intent === b.intent && a.handoff_target === b.handoff_target && a.interruptible === b.interruptible
    && a.referenced_event_ids.join("\u0000") === b.referenced_event_ids.join("\u0000");
}

export const defaultGenerator: Generator = { async generate({ candidates }) { return candidates[0]; } };

export class ChatCompletionsGenerator implements Generator {
  constructor(private readonly options: { endpoint: string; model: string; key?: string; promptDirectory: string }) {}

  async generate(context: GenerationContext, signal?: AbortSignal): Promise<unknown> {
    const role = context.speaker;
    const files = ["common", role];
    const prompts = await Promise.all(files.map((f) => readFile(join(this.options.promptDirectory, f + ".md"), "utf8")));
    const response = await fetch(this.options.endpoint, {
      method: "POST", signal, headers: { "Content-Type": "application/json", ...(this.options.key ? { Authorization: "Bearer " + this.options.key } : {}) },
      body: JSON.stringify({ model: this.options.model, messages: [
        { role: "system", content: prompts.join("\n\n") },
        { role: "user", content: JSON.stringify(context) },
      ], temperature: 0.2, max_tokens: 300 }),
    });
    if (!response.ok) throw new Error("generator HTTP " + response.status);
    const body = await response.json() as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content?.trim();
    return content ? JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/gu, "")) : undefined;
  }
}

export async function chooseUtterance(
  context: GenerationContext, generator: Generator, signal?: AbortSignal, budgetMs = 450,
): Promise<{ utterance?: CasterUtterance; fallback: boolean }> {
  const fallback = context.candidates[0];
  if (!fallback || context.InterruptFlag) return { utterance: fallback, fallback: false };
  const timer = AbortSignal.timeout(budgetMs);
  try {
    const abort = signal ? AbortSignal.any([signal, timer]) : timer;
    if (abort.aborted) return { fallback: true };
    const result = await new Promise<unknown>((resolve, reject) => {
      const onAbort = () => reject(abort.reason);
      abort.addEventListener("abort", onAbort, { once: true });
      Promise.resolve().then(() => generator.generate(context, abort)).then(resolve, reject)
        .finally(() => abort.removeEventListener("abort", onAbort));
    });
    if (matchesUtterance(result)) {
      const checked = context.candidates.find((candidate) => sameDraft(candidate, result));
      if (checked) return { utterance: checked, fallback: false };
    }
  } catch {
    // A late or malformed completion never owns the floor.
  }
  return { utterance: signal?.aborted ? undefined : fallback, fallback: true };
}

function speechDuration(line: CasterUtterance) {
  const charsPerSecond = { slow: 8, normal: 10, fast: 14, rapid: 16 };
  return Math.max(0.8, units(line.text) / charsPerSecond[line.pace]) + 0.18;
}
function keyOf(text: string) { return text.normalize("NFKC").replace(/[\p{P}\p{Z}]/gu, ""); }

export async function runReplay(
  timeline: Timeline,
  options: { watchdogSeconds?: number; generator?: Generator; generationBudgetMs?: number } = {},
): Promise<ReplayResult> {
  const events = jsonEvents(timeline.events, "fixture").sort((a, b) => a.at - b.at);
  if (!timeline.match_id || !Number.isFinite(timeline.end_at) || timeline.end_at < (events.at(-1)?.at ?? 0)
    || new Set(events.map((e) => e.id)).size !== events.length) throw new TypeError("invalid timeline");
  const state = new MatchState();
  const queue = new EventQueue();
  const turns = new TurnManager(options.watchdogSeconds);
  const result: ReplayResult = { turns: [], interruptions: [], triggers: [], watchdogs: [], generator_fallbacks: 0 };
  const usedText = new Set<string>();
  const urgentPending: MatchEvent[] = [];
  let now = 0;
  let index = 0;
  let playing: ReplayTurn | undefined;
  let activeTopic: Topic | undefined;
  let analysisPending: Topic | undefined;
  let guard = 0;

  const deliver = async (event: MatchEvent | undefined, topic: Topic | undefined, trigger: ReplayTurn["trigger"], forced = false) => {
    const phase = state.phase(now);
    const critical = !!event && needsPreemption(event);
    const fight = critical || phase === "SKIRMISH_TEAMFIGHT";
    const favorAnalysis = !fight && (Boolean(topic) || Boolean(event?.analysis && priorityOf(event) !== "HIGH"));
    const preferred = favorAnalysis ? "color_caster" : trigger === "watchdog" && !fight ? turns.fallbackSpeaker() : "play_by_play";
    const opening = result.turns.length === 0 && event?.kind === "draft";
    const { speaker, handoff_required } = turns.speaker(opening ? "play_by_play" : preferred, forced || fight || opening);
    const hype = state.hype(now, event);
    const candidates = candidatesFor(speaker, hype, event, topic, critical, handoff_required, trigger === "resume")
      .filter((u) => (critical || !usedText.has(keyOf(u.text))) && !(u.intent === "filler" && (fight || phase === "LATE_ENDGAME")));
    const recent = state.recentEvents(now);
    const context_event_ids = [...new Set([...recent.map((e) => e.id), ...candidates.flatMap((c) => c.referenced_event_ids)])];
    const context: GenerationContext = { GamePhase: phase, HypeLevel: hype,
      MatchState: { recent_events: recent, recent_turns: state.history.slice(), gold_trend: state.goldTrend,
        objective_counts: state.objectives, win_conditions: state.winConditions, draft_threads: state.draftThreads },
      HandoffFlag: handoff_required, InterruptFlag: critical, FallbackTopic: topic ?? null, speaker, event: event ?? null, candidates };
    const selection = await chooseUtterance(context, options.generator ?? defaultGenerator, undefined, options.generationBudgetMs);
    if (selection.fallback) result.generator_fallbacks++;
    const utterance = selection.utterance;
    if (!utterance) return undefined;
    const ended_at = now + speechDuration(utterance);
    activeTopic = topic ?? (event?.analysis && speaker === "color_caster" ? { id: event.id + ":angle", stack: 3, event } : undefined);
    const line: ReplayTurn = { started_at: now, ended_at, utterance, trigger, phase, topic_id: activeTopic?.id, context_event_ids };
    playing = line;
    if (event?.analysis && speaker === "play_by_play" && !fight)
      analysisPending = { id: event.id + ":angle", stack: 1, event };
    result.turns.push(line);
    usedText.add(keyOf(utterance.text));
    state.remember(utterance);
    turns.speak(utterance, ended_at, topic ?? activeTopic);
    return line;
  };

  while (now <= timeline.end_at && (!state.ended || urgentPending.length > 0)) {
    if (++guard > 1_000_000) throw new Error("replay scheduler could not advance");
    if (playing && playing.ended_at <= now + 1e-6) { playing = undefined; activeTopic = undefined; }
    const current: MatchEvent[] = [];
    while (index < events.length && events[index].at <= now + 1e-6) current.push(events[index++]);
    for (const event of current) state.ingest(event);
    queue.add(current.filter((event) => !needsPreemption(event)));
    const newlyUrgent = current.filter(needsPreemption);
    if (newlyUrgent.length) {
      queue.clearSetup(now);
      urgentPending.push(...newlyUrgent);
    }
    const winner = urgentPending.findIndex((event) => event.kind === "game_end");
    const nextUrgent = winner >= 0 ? winner : 0;
    if (urgentPending.length && (!playing || playing.utterance.interruptible || winner >= 0)) {
      const [event] = urgentPending.splice(nextUrgent, 1);
      if (event.kind === "game_end") urgentPending.length = 0;
      const cut = playing;
      if (cut) {
        cut.ended_at = now;
        cut.preempted = true;
        if (cut.utterance.speaker === "color_caster" && activeTopic) state.deferred.push(activeTopic);
      }
      if (analysisPending) { state.deferred.push(analysisPending); analysisPending = undefined; }
      const urgent = await deliver(event, undefined, "event", true);
      if (!urgent) throw new Error("no playable Critical line for " + event.id);
      const play_by_play_turn_index = result.turns.length - 1;
      result.triggers.push({ at: now, event_id: event.id, play_by_play_turn_index });
      if (cut) result.interruptions.push({ at: now, event_id: event.id, interrupted_speaker: cut.utterance.speaker, play_by_play_turn_index });
    }
    if (!playing && !state.ended) {
      queue.discardBefore(now - 5);
      const post = state.phase(now) === "POST_FIGHT_RESET";
      if (post && state.deferred.length > 0) {
        // When a topic starts again, use a different grounded sentence if available.
        const resumed = turns.topic(state, now, true);
        if (resumed) await deliver(undefined, resumed, "resume", true);
      }
      const event = !playing ? queue.pull(now) : undefined;
      if (event) await deliver(event, undefined, "event");
      if (!playing && analysisPending && now - analysisPending.event!.at <= 8) {
        const reply = analysisPending;
        analysisPending = undefined;
        await deliver(undefined, reply, "event");
      }
      if (!playing && turns.available(now, false)) {
        const topic = turns.topic(state, now);
        const line = await deliver(undefined, topic, "watchdog");
        result.watchdogs.push({ at: now, topic_id: line ? topic?.id : undefined });
        if (!line) turns.progress(now);
      }
    }
    const wake = Math.min(events[index]?.at ?? Infinity, playing?.ended_at ?? turns.deadline());
    if (!Number.isFinite(wake) || wake > timeline.end_at + 1e-6) break;
    now = wake > now + 1e-6 ? wake : now + 0.001;
  }
  return result;
}
