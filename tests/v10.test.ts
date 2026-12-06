import { describe, expect, it } from "vitest";
import { simulate } from "../scripts/castsim.js";
import { CueQueue, type CueLine } from "../src/server/commentary.js";

describe("実況 v10", () => {
  it("交戦の解説から人数と復活秒数でバロンへつなぎ、獲得後もバフの使い道を話す", () => {
    const lines = simulate({ start: 1470, replay: 1534 }).played.map(({ l }) => l);
    const forecast = lines.findIndex((line) => line.topicId === "fcast:baron");
    const capture = lines.findIndex((line) => line.move === "call" && /バロンを獲得/.test(line.text));
    expect(forecast).toBeGreaterThan(0);
    expect(capture).toBeGreaterThan(forecast);
    expect(lines[forecast].text).toMatch(/あと\d+秒以上/);
    expect(lines[forecast].basis).toBe("conditional");
    expect(lines[forecast].replyTo).toBe(lines[forecast - 1].id);
    expect(lines.filter((line) => line.topicId === "fcast:baron")).toHaveLength(1);
    expect(lines.slice(capture + 1).some((line) => line.topicId?.startsWith("after:baron:") && /ミニオン/.test(line.text))).toBe(true);
    expect(lines.some((line) => line.at >= 1545 && line.at < 1565 && ["gold", "score"].includes(line.topicId ?? ""))).toBe(false);
  });

  it("平時の読み始めは保護し、決着級の実況は直ちに割り込める", () => {
    const event = (priority: number): CueLine => ({ id: `event:${priority}`, role: "pbp", text: "実況", priority, at: 100, generation: 1, expiresAt: 105 });
    const queue = new CueQueue();
    queue.push([event(7)]);
    expect(queue.shouldInterrupt(101, 1, 3, 1499)).toBe(false);
    expect(queue.shouldInterrupt(101, 1, 3, 1500)).toBe(true);
    queue.push([event(9)]);
    expect(queue.shouldInterrupt(101, 1, 3, 500)).toBe(true);
    expect(queue.shouldInterrupt(101, 2, 3, 500)).toBe(false);
    expect(queue.shouldInterrupt(101, 1, 7, 500)).toBe(false);
  });
});
