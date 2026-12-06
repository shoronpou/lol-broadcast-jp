import { opposite, type CasterUtterance, type Speaker } from "./schemas.js";
import type { MatchState, Topic } from "./state.js";

export class TurnManager {
  private last?: Speaker;
  private owed?: Speaker;
  private consecutive = 0;
  private readonly usedTopics = new Map<string, number>();
  private lastProgress: number;

  constructor(readonly watchdogSeconds = 2, startedAt = 0, readonly maxConsecutive = 2) {
    if (!Number.isFinite(watchdogSeconds) || watchdogSeconds <= 0 || maxConsecutive < 1) throw new RangeError("invalid turn settings");
    this.lastProgress = startedAt;
  }

  speaker(preferred: Speaker, forced = false): { speaker: Speaker; handoff_required: boolean } {
    if (forced) return { speaker: preferred, handoff_required: false };
    const handoff_required = !!this.last && this.consecutive >= this.maxConsecutive;
    return { speaker: handoff_required && this.last ? opposite(this.last) : this.owed ?? preferred, handoff_required };
  }

  fallbackSpeaker(): Speaker { return this.last ? opposite(this.last) : "play_by_play"; }
  speak(utterance: CasterUtterance, at: number, topic?: Topic) {
    this.consecutive = this.last === utterance.speaker ? this.consecutive + 1 : 1;
    this.last = utterance.speaker;
    this.owed = utterance.handoff_target ?? undefined;
    this.lastProgress = at;
    if (topic) this.usedTopics.set(topic.id, at);
  }

  available(at: number, busy: boolean) { return !busy && at + 1e-6 >= this.deadline(); }
  deadline() { return this.lastProgress + this.watchdogSeconds; }
  progress(at: number) { this.lastProgress = at; }

  topic(state: MatchState, at: number, resume = false): Topic | undefined {
    if (resume) {
      while (state.deferred.length) {
        const topic = state.deferred.pop()!;
        if (!topic.event || at - topic.event.at <= 35) return topic;
      }
    }
    return state.topicOptions(at).find((topic) => !this.usedTopics.has(topic.id));
  }
}
