import { describe, expect, it } from "vitest";
import { loadDDragon } from "../src/server/ddragon.js";
import { FixtureGame } from "../src/server/fixture.js";
import { GameModel } from "../src/server/model.js";
import { objectiveTimers } from "../src/server/objective-timers.js";

const start = { EventID: 0, EventTime: 0, EventName: "GameStart" };
const baron = { EventID: 1, EventTime: 1500, EventName: "BaronKill" };
const drake = (EventID: number, EventTime: number, DragonType = "Fire", KillerName = "Blue") =>
  ({ EventID, EventTime, EventName: "DragonKill", DragonType, KillerName });
const side = (n: string | undefined) => n === "Blue" ? "ORDER" as const : n === "Red" ? "CHAOS" as const : undefined;

describe("標準 Rift のオブジェクトタイマー", () => {
  it("初回・討伐後の出現時刻を表示し、出現時刻を過ぎたら消す", () => {
    expect(objectiveTimers(299, [start], side, "observer", true)).toEqual([
      { kind: "baron", spawnAt: 1200 }, { kind: "dragon", spawnAt: 300 },
    ]);
    expect(objectiveTimers(1501, [start, baron, drake(2, 1400)], side, "observer", true)).toEqual([
      { kind: "baron", spawnAt: 1860 }, { kind: "dragon", spawnAt: 1700 },
    ]);
    expect(objectiveTimers(1860, [start, baron, drake(2, 1400)], side, "observer", true)).toEqual([]);
  });

  it("ソウルの4体目からエルダーまで6分、討伐後も6分", () => {
    const events = [start, drake(1, 400), drake(2, 702), drake(3, 1080), drake(4, 1420)];
    expect(objectiveTimers(1421, events, side, "observer", true)).toEqual([{ kind: "elder", spawnAt: 1780 }]);
    expect(objectiveTimers(1850, [...events, drake(5, 1840, "Elder")], side, "observer", true))
      .toEqual([{ kind: "elder", spawnAt: 2200 }]);
  });

  it("敵が取ったドレイクの時間・欠落した履歴・観戦の未取得履歴を公開しない", () => {
    expect(objectiveTimers(401, [start, drake(1, 400, "Fire", "Red")], side, "ORDER", true))
      .toEqual([{ kind: "baron", spawnAt: 1200 }]);
    expect(objectiveTimers(499, [start, drake(2, 400)], side, "observer", true)).toEqual([]);
    expect(objectiveTimers(1501, [start, baron], side, null, false)).toEqual([]);
    expect(objectiveTimers(700, [start, drake(1, 500, "Unknown"), drake(2, 600)], side, "observer", true))
      .toEqual([{ kind: "baron", spawnAt: 1200 }]);
  });

  it("表示モデルは試合の巻き戻し・一時停止・別モードでタイマーを保持しない", () => {
    const model = new GameModel(loadDDragon());
    const fixture = new FixtureGame();
    model.mode = "pov";
    const scene = { name: "live", since: 0 } as const;
    const feed = (t: number, mono: number, flags = {}) => {
      for (const f of fixture.frames(t, mono)) {
        if (f.kind === "gamestats") Object.assign(f.payload, flags);
        model.ingest(f);
      }
    };
    feed(1580, 1000);
    expect(model.build(1580, scene, 1000).objectiveTimers).toEqual([
      { kind: "baron", spawnAt: 1905 }, { kind: "dragon", spawnAt: 1720 },
    ]);
    feed(1580, 1250, { paused: true });
    expect(model.build(1580, scene, 1250).objectiveTimers).toBeUndefined();
    feed(100, 1300, { gameMode: "PRACTICETOOL" });
    expect(model.build(100, scene, 1300).objectiveTimers).toBeUndefined();
    feed(100, 1400, { gameMode: "SWIFTPLAY" });
    expect(model.build(100, scene, 1400).objectiveTimers).toBeUndefined();
    feed(100, 1500);
    expect(model.build(100, scene, 1500).objectiveTimers).toEqual([
      { kind: "baron", spawnAt: 1200 }, { kind: "dragon", spawnAt: 300 },
    ]);
    expect(model.build(100, scene, 10_000).objectiveTimers).toBeUndefined();
  });
});
