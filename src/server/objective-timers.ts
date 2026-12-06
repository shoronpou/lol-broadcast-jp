import type { PublicState, Side } from "../shared/types.js";

// Riot 26.1: 標準 Rift の Baron 初回は 20:00。26.23 まで変更なし。
// Riot 8.23: Baron 6 分、初回ドレイク 5:00、再出現 5 分。9.23: Soul 後は Elder 6 分。
export const CLASSIC_OBJECTIVE_TIMING = {
  baron: { first: 1200, interval: 360 },
  dragon: { first: 300, interval: 300 },
  elder: { interval: 360 },
} as const;

const ELEMENTAL = new Set(["Air", "Chemtech", "Earth", "Fire", "Hextech", "Water"]);
type Event = { EventID: number; EventTime: number; EventName: string; KillerName?: string; DragonType?: string };
type Timers = NonNullable<PublicState["objectiveTimers"]>;

export function objectiveTimers(
  programTime: number,
  events: Event[],
  sideOf: (name: string | undefined) => Side | undefined,
  viewer: "observer" | Side | null,
  hasObjectiveEvents: boolean,
): Timers {
  const visible = events.filter((event) => Number.isFinite(event.EventTime) && event.EventTime >= 0 && event.EventTime <= programTime);
  const ids = new Set(visible.map((event) => event.EventID));
  if (ids.size !== visible.length || !visible.some((event) => event.EventID === 0 && event.EventName === "GameStart") ||
      [...ids].some((id) => !Number.isSafeInteger(id) || id < 0 || id >= ids.size) ||
      visible.some((event) => event.EventName === "GameEnd")) return [];

  const timers: Timers = [];
  const baron = CLASSIC_OBJECTIVE_TIMING.baron;
  const dragon = CLASSIC_OBJECTIVE_TIMING.dragon;
  const elder = CLASSIC_OBJECTIVE_TIMING.elder;
  let baronAt: number = baron.first;
  let dragonAt: number = dragon.first;
  let dragonKind: "dragon" | "elder" = "dragon";
  let dragonVisible = true;
  const kills: Record<Side, number> = { ORDER: 0, CHAOS: 0 };
  // 観戦の eventdata は討伐通知を省く場合がある。初回時刻の後はこの入力に頼らない。
  if (hasObjectiveEvents) for (const event of visible.sort((a, b) => a.EventTime - b.EventTime || a.EventID - b.EventID)) {
    if (event.EventName === "BaronKill") {
      baronAt = event.EventTime + 0.25 >= baronAt ? event.EventTime + baron.interval : NaN;
    } else if (event.EventName === "DragonKill") {
      if (!Number.isFinite(dragonAt)) continue;
      const side = sideOf(event.KillerName);
      const actualKind = event.DragonType === "Elder" ? "elder" : "dragon";
      if (!side || (actualKind === "dragon" && !ELEMENTAL.has(event.DragonType ?? "")) ||
          actualKind !== dragonKind || event.EventTime + 0.25 < dragonAt) {
        dragonAt = NaN;
        continue;
      }
      dragonVisible = viewer === "observer" || viewer === side;
      if (actualKind === "dragon" && ++kills[side] === 4) dragonKind = "elder";
      dragonAt = event.EventTime + CLASSIC_OBJECTIVE_TIMING[dragonKind].interval;
    }
  }
  if (baronAt > programTime) timers.push({ kind: "baron", spawnAt: baronAt });
  if (dragonVisible && dragonAt > programTime) timers.push({ kind: dragonKind, spawnAt: dragonAt });
  return timers;
}
