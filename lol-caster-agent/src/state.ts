import { priorityOf, type CasterUtterance, type GamePhase, type HypeLevel, type MatchEvent, type MatchSnapshot } from "./schemas.js";

export interface Topic { id: string; stack: 1 | 2 | 3 | 4; event?: MatchEvent; text?: string }
const fightKinds = new Set(["engage", "teamfight", "kill", "key_ultimate", "ace", "objective_steal"]);

export class MatchState {
  private readonly seen = new Set<string>();
  private recent: MatchEvent[] = [];
  readonly history: CasterUtterance[] = [];
  readonly goldTrend: { at: number; diff: number }[] = [];
  readonly objectives: Record<string, number> = {};
  readonly draftThreads: string[] = [];
  readonly winConditions: Record<string, string> = {};
  readonly deferred: Topic[] = [];
  private lastFight = -Infinity;
  private lastSetup = -Infinity;
  private lastDraft = -Infinity;
  private lastReset = -Infinity;
  private lastEndgame = -Infinity;
  private lastKey?: MatchEvent;
  private latestClock?: number;
  private goldTopic?: Topic;
  ended = false;

  ingest(event: MatchEvent) {
    if (this.seen.has(event.id)) return;
    this.seen.add(event.id);
    this.recent.push(event);
    if (event.game_time !== undefined) this.latestClock = event.game_time;
    if (event.kind === "draft") {
      this.lastDraft = event.at;
      if (event.analysis) this.draftThreads.push(event.analysis);
    }
    if (event.kind === "objective_setup") this.lastSetup = event.at;
    if (event.kind === "reset") this.lastReset = event.at;
    if (event.kind === "nexus") this.lastEndgame = event.at;
    if (event.kind === "game_end") this.ended = true;
    if (fightKinds.has(event.kind) && (this.phase(event.at) === "SKIRMISH_TEAMFIGHT"
      || priorityOf(event) === "CRITICAL" || this.recent.filter((x) => x.kind === "kill" && event.at - x.at <= 8).length >= 2)) {
      this.lastFight = event.at;
    }
    if (event.kind === "objective" || event.kind === "objective_steal") {
      const key = [event.team, event.tags?.[0]].filter(Boolean).join(":");
      if (key && event.tags?.length) this.objectives[key] = (this.objectives[key] ?? 0) + 1;
    }
    if (priorityOf(event) === "CRITICAL" || event.kind === "reset" || event.kind === "objective") this.lastKey = event;
    if (event.team && event.analysis && event.tags?.includes("win_condition")) this.winConditions[event.team] = event.analysis;
  }

  update(snapshot: MatchSnapshot) {
    this.latestClock = snapshot.game_time ?? this.latestClock;
    const diff = snapshot.gold_diff;
    if (diff !== undefined && Number.isFinite(diff) && diff !== this.goldTrend.at(-1)?.diff) {
      this.goldTrend.push({ at: snapshot.at, diff });
      if (this.goldTrend.length > 60) this.goldTrend.shift();
      const previous = this.goldTrend.at(-2);
      if (previous && Math.abs(diff - previous.diff) >= 450) {
        const team = diff > previous.diff ? "ブルー" : "レッド";
        this.goldTopic = { id: "gold:" + snapshot.at, stack: 3,
          text: "ここは" + team + "側にゴールド差が動きました。次の買い物で、その差を試合に持ち込めるか。" };
      }
    }
    Object.assign(this.objectives, snapshot.objective_counts);
    Object.assign(this.winConditions, snapshot.win_conditions);
    for (const thread of snapshot.draft_threads ?? []) if (!this.draftThreads.includes(thread)) this.draftThreads.push(thread);
  }

  phase(at: number): GamePhase {
    if (this.ended || at - this.lastEndgame < 14) return "LATE_ENDGAME";
    if (this.lastFight > this.lastReset && at - this.lastFight <= 7) return "SKIRMISH_TEAMFIGHT";
    if (at - Math.max(this.lastReset, this.lastFight) <= 16 && (this.lastFight > -Infinity || this.lastReset > -Infinity)) return "POST_FIGHT_RESET";
    if (at - this.lastSetup <= 14) return "OBJECTIVE_SETUP";
    if (this.latestClock === undefined && at - this.lastDraft <= 12) return "DRAFT";
    return (this.latestClock ?? 0) >= 1500 ? "LATE_ENDGAME" : "EARLY_LANING";
  }

  hype(at: number, event?: MatchEvent): HypeLevel {
    if (event && priorityOf(event) === "CRITICAL") return ["ace", "objective_steal", "nexus", "game_end"].includes(event.kind) ? 5 : 4;
    const phase = this.phase(at);
    if (phase === "SKIRMISH_TEAMFIGHT") return 4;
    if (event && priorityOf(event) === "HIGH") return 3;
    return phase === "OBJECTIVE_SETUP" || phase === "LATE_ENDGAME" ? 3 : phase === "DRAFT" ? 1 : 2;
  }

  recentEvents(at: number) {
    this.recent = this.recent.filter((event) => at - event.at <= 30);
    return this.recent.filter((event) => event.at <= at);
  }

  topicOptions(at: number): Topic[] {
    const events = this.recentEvents(at).slice().reverse();
    const stack: Topic[] = [];
    const add = (tier: Topic["stack"], event?: MatchEvent) => {
      if (event?.analysis) stack.push({ id: event.id + ":angle", stack: tier, event });
    };
    const recap = this.lastKey && at - this.lastKey.at <= 30 ? this.lastKey : undefined;
    add(1, recap);
    for (const event of events) {
      if (["objective_setup", "vision", "recall", "teleport"].includes(event.kind)) add(2, event);
      if (["item_spike", "draft", "lane_trade"].includes(event.kind)) add(3, event);
      if (event.kind === "match_note") add(4, event);
    }
    if (this.goldTopic) stack.push(this.goldTopic);
    for (const [team, text] of Object.entries(this.winConditions)) stack.push({ id: "win:" + team, stack: 3, text });
    return stack.sort((a, b) => a.stack - b.stack);
  }

  remember(utterance: CasterUtterance) {
    this.history.push(utterance);
    if (this.history.length > 4) this.history.shift();
  }
}
