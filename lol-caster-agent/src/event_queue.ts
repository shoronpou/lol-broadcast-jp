import { normalizeEvent, priorities, priorityOf, type EventKind, type MatchEvent, type Source } from "./schemas.js";

export class EventQueue {
  private readonly pending: MatchEvent[] = [];
  private readonly seen = new Set<string>();

  add(events: MatchEvent[]) {
    for (const event of events) {
      if (this.seen.has(event.id)) continue;
      this.seen.add(event.id);
      this.pending.push(event);
    }
  }

  pull(at: number) {
    // Preserve FIFO for equal priorities, including events with identical timestamps.
    let best = -1;
    for (const [index, event] of this.pending.entries()) {
      if (event.at > at) continue;
      const current = this.pending[best];
      if (!current || priorities[priorityOf(event)] > priorities[priorityOf(current)]
        || (priorityOf(event) === priorityOf(current) && event.at < current.at)) best = index;
    }
    return best < 0 ? undefined : this.pending.splice(best, 1)[0];
  }

  reset() { this.pending.length = 0; this.seen.clear(); }

  clearSetup(at: number) {
    for (let index = this.pending.length - 1; index >= 0; index--) {
      const event = this.pending[index];
      if (event.at <= at && priorities[priorityOf(event)] <= priorities.MEDIUM && event.kind !== "reset") this.pending.splice(index, 1);
    }
  }

  discardBefore(at: number) {
    for (let index = this.pending.length - 1; index >= 0; index--) {
      const event = this.pending[index];
      if (event.at < at && priorityOf(event) !== "CRITICAL") this.pending.splice(index, 1);
    }
  }
}

export function needsPreemption(event: MatchEvent) {
  return priorityOf(event) === "CRITICAL";
}

export function jsonEvents(payload: unknown, source: Source = "operator"): MatchEvent[] {
  const container = payload && typeof payload === "object" ? payload as { events?: unknown } : undefined;
  const input = Array.isArray(payload) ? payload : container?.events;
  if (!Array.isArray(input)) throw new TypeError("expected an events array");
  return input.map((item) => normalizeEvent(item, source));
}

/** VLM callers must timestamp what is visible on Program, and supply explicit confidence/corroboration. */
export function vlmEvents(payload: unknown, shownAt: number, maximumAge = 2): MatchEvent[] {
  if (!Number.isFinite(shownAt) || !Number.isFinite(maximumAge) || maximumAge < 0 || shownAt < 0)
    throw new TypeError("invalid Program clock");
  if (!Array.isArray(payload)) throw new TypeError("expected VLM observations");
  return payload.flatMap((row: unknown) => {
    if (!row || typeof row !== "object") return [];
    const value = row as Record<string, unknown>;
    if (typeof value.confidence !== "number" || !Number.isFinite(value.confidence) || value.confidence > 1 || value.confidence < 0.85 || value.visible !== true) return [];
    const event = normalizeEvent({ ...value, source: "vlm" });
    if (event.at > shownAt || shownAt - event.at > maximumAge) return [];
    if (needsPreemption(event) && value.corroborated !== true) return [];
    return [event];
  });
}

const riotTypes: Record<string, EventKind> = {
  GameStart: "draft", ChampionKill: "kill", FirstBlood: "kill", Multikill: "kill", Ace: "ace", TurretKilled: "tower",
  InhibKilled: "tower", DragonKill: "objective", BaronKill: "objective",
  HeraldKill: "objective", HordeKill: "objective", AtakhanKill: "objective", GameEnd: "game_end",
};
const objectives: Record<string, string> = {
  DragonKill: "ドラゴン", BaronKill: "バロン", HeraldKill: "ヘラルド", HordeKill: "ヴォイドグラブ", AtakhanKill: "アタカン",
};

export function riotEvents(payload: unknown, shownAt: number): MatchEvent[] {
  if (!Number.isFinite(shownAt) || shownAt < 0) throw new TypeError("invalid Program clock");
  if (!payload || typeof payload !== "object") return [];
  const data = payload as { events?: { Events?: unknown }; allPlayers?: unknown };
  const roster = new Map<string, { champion: string; team?: string }>();
  for (const p of Array.isArray(data.allPlayers) ? data.allPlayers : []) {
    if (!p || typeof p !== "object" || typeof p.championName !== "string") continue;
    for (const key of [p.summonerName, p.riotId, p.riotIdGameName]) {
      if (typeof key === "string") roster.set(key, { champion: p.championName, team: p.team });
    }
  }
  const events = Array.isArray(data.events?.Events) ? data.events.Events : [];
  const lookup = (value: unknown) => typeof value === "string" ? roster.get(value) : undefined;
  return events.flatMap((e: unknown) => {
    if (!e || typeof e !== "object") return [];
    const row = e as Record<string, unknown>;
    const name = row.EventName;
    const at = row.EventTime;
    if (typeof name !== "string" || !Object.hasOwn(riotTypes, name) || typeof at !== "number"
      || !Number.isFinite(at) || at < 0 || at > shownAt || !Number.isSafeInteger(row.EventID)) return [];
    const objective = objectives[name];
    const stolen = objective && (row.Stolen === "True" || row.Stolen === true);
    const streak = name === "Multikill" ? Number(row.KillStreak) : 0;
    const multikill = ["", "", "ダブルキル", "トリプルキル", "クアドラキル", "ペンタキル"][streak];
    if (name === "Multikill" && !multikill) return [];
    const kind = stolen ? "objective_steal" : streak >= 3 ? "teamfight" : riotTypes[name];
    const actor = lookup(row.KillerName ?? row.Acer ?? row.Recipient);
    const killer = actor?.champion;
    const victim = lookup(row.VictimName)?.champion;
    const side = row.AcingTeam ?? actor?.team;
    const team = side === "ORDER" ? "ブルー" : side === "CHAOS" ? "レッド" : undefined;
    const summary = name === "GameStart" ? "試合が始まりました。"
      : name === "ChampionKill" ? killer && victim ? killer + "が" + victim + "を倒した！" : "キルが発生！"
      : name === "FirstBlood" ? (team ? team + "が先制、" : "") + "ファーストブラッド！"
      : multikill ? (killer ? killer + "、" : "") + multikill + "！"
      : name === "GameEnd" ? "試合終了です！"
      : name === "Ace" ? (team ? team + "が" : "") + "エースを取りました！"
      : objective ? (killer ? killer + "が" : "") + objective + (stolen ? "をスティール！" : "を獲得！")
      : name === "InhibKilled" ? "インヒビターが落ちました！" : "タワーが落ちました！";
    return [{ id: "riot:" + row.EventID, at, game_time: at, kind, summary, team,
      actors: [killer, victim].filter((x): x is string => Boolean(x)),
      tags: objective ? [objective] : [], source: "riot" }];
  });
}
