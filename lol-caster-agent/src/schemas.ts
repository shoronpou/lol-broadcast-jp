export const priorities = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 } as const;
export type Priority = keyof typeof priorities;
export type HypeLevel = 1 | 2 | 3 | 4 | 5;
export type Speaker = "play_by_play" | "color_caster";
export type GamePhase = "DRAFT" | "EARLY_LANING" | "OBJECTIVE_SETUP" | "SKIRMISH_TEAMFIGHT" | "POST_FIGHT_RESET" | "LATE_ENDGAME";
export type Source = "riot" | "vlm" | "fixture" | "operator";
export const eventPriority = {
  draft: "LOW", lane_trade: "LOW", vision: "LOW", match_note: "LOW",
  recall: "MEDIUM", teleport: "MEDIUM", item_spike: "MEDIUM", objective_setup: "MEDIUM",
  reset: "MEDIUM", objective: "HIGH", kill: "HIGH", solo_kill: "HIGH", gank: "HIGH",
  tower: "HIGH", key_ultimate: "HIGH", engage: "CRITICAL", teamfight: "CRITICAL",
  objective_steal: "CRITICAL", ace: "CRITICAL", nexus: "CRITICAL", game_end: "CRITICAL",
} as const satisfies Record<string, Priority>;
export type EventKind = keyof typeof eventPriority;
export interface MatchEvent {
  id: string;
  /** Time on the input/playback timeline. */
  at: number;
  game_time?: number;
  kind: EventKind;
  summary: string;
  analysis?: string;
  actors?: string[];
  tags?: string[];
  team?: string;
  source?: Source;
}
export interface MatchSnapshot {
  match_id: string;
  at: number;
  game_time?: number;
  gold_diff?: number;
  objective_counts?: Record<string, number>;
  win_conditions?: Record<string, string>;
  draft_threads?: string[];
}
export interface CasterUtterance {
  speaker: Speaker;
  text: string;
  hype_level: HypeLevel;
  pace: "slow" | "normal" | "fast" | "rapid";
  intent: "describe" | "analyze" | "handoff" | "interrupt" | "react" | "filler";
  handoff_target: Speaker | null;
  interruptible: boolean;
  referenced_event_ids: string[];
}
export interface Timeline { match_id: string; end_at: number; events: MatchEvent[] }
export const banned = /(?:なるほど[、, ！!。]*(?:確かに)?|素晴らしい(?:分析|視点)|さすがですね|おっしゃる通り|(?:^|[、。\s])(?:えー+[っと]*|あのー+)(?:[、。\s]|$))/u;
export const pacing = {
  1: { min: 28, max: 100, pace: "slow" },
  2: { min: 28, max: 100, pace: "normal" },
  3: { min: 18, max: 75, pace: "normal" },
  4: { min: 10, max: 55, pace: "fast" },
  5: { min: 8, max: 55, pace: "rapid" },
} as const;
export const opposite = (role: Speaker): Speaker => role === "play_by_play" ? "color_caster" : "play_by_play";
export const units = (text: string) => [...text.replace(/\s/gu, "")].length;
export const priorityOf = (event: MatchEvent): Priority => eventPriority[event.kind];

export function normalizeEvent(input: unknown, source: Source = "fixture"): MatchEvent {
  if (!input || typeof input !== "object") throw new TypeError("event must be an object");
  const value = input as Record<string, unknown>;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > 160
    || typeof value.at !== "number" || !Number.isFinite(value.at) || value.at < 0
    || typeof value.kind !== "string" || !Object.hasOwn(eventPriority, value.kind)
    || typeof value.summary !== "string" || !value.summary.trim() || value.summary.length > 300) {
    throw new TypeError("invalid event ID, time, kind or summary");
  }
  const optionalText = (key: string) => {
    const item = value[key];
    if (item == null) return undefined;
    if (typeof item !== "string" || !item.trim() || item.length > 300) throw new TypeError("invalid " + key);
    return item.trim();
  };
  const optionalList = (key: string) => {
    const item = value[key];
    if (item == null) return undefined;
    if (!Array.isArray(item) || item.length > 12 || item.some((part) => typeof part !== "string" || part.length > 120)) throw new TypeError("invalid " + key);
    return item as string[];
  };
  const gameTime = value.game_time;
  if (gameTime != null && (typeof gameTime !== "number" || !Number.isFinite(gameTime) || gameTime < 0)) throw new TypeError("invalid game_time");
  const origin = value.source ?? source;
  if (origin !== "riot" && origin !== "vlm" && origin !== "fixture" && origin !== "operator") throw new TypeError("invalid event source");
  return { id: value.id, at: value.at, kind: value.kind as EventKind, summary: value.summary.trim(),
    analysis: optionalText("analysis"), team: optionalText("team"), actors: optionalList("actors"), tags: optionalList("tags"),
    source: origin, game_time: typeof gameTime === "number" ? gameTime : undefined };
}

export function matchesUtterance(input: unknown): input is CasterUtterance {
  if (!input || typeof input !== "object") return false;
  const value = input as Record<string, unknown>;
  const roles = ["play_by_play", "color_caster"];
  return roles.includes(String(value.speaker)) && typeof value.text === "string" && value.text.trim().length > 0
    && Number.isInteger(value.hype_level) && Number(value.hype_level) >= 1 && Number(value.hype_level) <= 5
    && ["slow", "normal", "fast", "rapid"].includes(String(value.pace))
    && ["describe", "analyze", "handoff", "interrupt", "react", "filler"].includes(String(value.intent))
    && (value.handoff_target === null || roles.includes(String(value.handoff_target)))
    && typeof value.interruptible === "boolean" && Array.isArray(value.referenced_event_ids)
    && value.referenced_event_ids.length <= 3 && value.referenced_event_ids.every((id) => typeof id === "string");
}
