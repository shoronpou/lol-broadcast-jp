import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EventQueue, jsonEvents, riotEvents, vlmEvents } from "../lol-caster-agent/src/event_queue.js";
import { chooseUtterance, runReplay, type GenerationContext } from "../lol-caster-agent/src/orchestrator.js";
import { MatchState } from "../lol-caster-agent/src/state.js";
import { normalizeSpeech, speechChunks } from "../lol-caster-agent/src/text_normalizer.js";
import { BroadcastDuo } from "../lol-caster-agent/src/broadcast.js";
import { CueQueue, type CueLine } from "../src/server/commentary.js";
import type { Notice, PlayerView, PublicState } from "../src/shared/types.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/riot_liveclientdata_sample.json", import.meta.url), "utf8"));
const critical = { id: "team-fight", at: 10, kind: "engage", summary: "オーンが仕掛けた！" };
const cue = (id: string, at: number): CueLine => ({ id, at, generation: 1, expiresAt: at + 4, priority: 6, role: "pbp", text: "キルが決まりました！" });
const notice = (id: string, at: number): Notice => ({ id, kind: "kill", at, side: "ORDER", title: "キル", until: at + 4 });
const snapshot = (gameTime: number): PublicState => ({
  v: 1, generation: 1, seq: 1, mode: "fixture", layout: "broadcast", showName: "fixture", stale: false,
  clock: { gameTime, serverMono: 0, validUntilMono: 1, paused: false }, teams: null, rows: [], focus: null,
  notices: [], scene: { name: "live", since: 0 } as PublicState["scene"], result: null, stats: null, ddragon: "fixture",
});

describe("LoL caster bridge", () => {
  it("only normalizes Riot events visible on Program and omits raw roster names", () => {
    const all = riotEvents(fixture, 10_000);
    expect(all.length).toBeGreaterThan(0);
    expect(riotEvents(fixture, 1).every((e) => e.at <= 1)).toBe(true);
    const rawName = "fixture-private-riotid#NA";
    const [kill] = riotEvents({ events: { Events: [
      { EventID: 23, EventTime: 8, EventName: "ChampionKill", KillerName: rawName, VictimName: "another-name" },
    ] } }, 8);
    expect(kill.summary).not.toContain(rawName);
    expect(kill.kind).toBe("kill");
  });

  it("rejects uncorroborated, hidden, stale and future VLM observations", () => {
    const frame = { ...critical, confidence: 0.95, visible: true, corroborated: true };
    expect(vlmEvents([frame, { ...frame, corroborated: false }, { ...frame, visible: false },
      { ...frame, at: 2 }, { ...frame, at: 12 }, { ...frame, confidence: 0.4 }], 11)).toHaveLength(1);
    expect(() => jsonEvents([{ ...critical, at: Infinity }])).toThrow();
  });

  it("prioritizes eligible events and deduplicates without losing a fight reset", () => {
    const q = new EventQueue();
    q.add(jsonEvents([
      { id: "setup", at: 8, kind: "objective_setup", summary: "ドラゴンが近い。" },
      { ...critical }, { ...critical },
      { id: "recap", at: 11, kind: "reset", summary: "戦闘が終わりました。" },
    ]));
    q.clearSetup(10);
    expect(q.pull(10)?.id).toBe(critical.id);
    expect(q.pull(10)).toBeUndefined();
    expect(q.pull(11)?.id).toBe("recap");
  });

  it("allows pre-synthesis of an eligible call without taking a speculative future call", () => {
    const q = new CueQueue();
    q.busyUntilMono = 8000;
    q.push([cue("early", 10), { ...cue("urgent", 10.1), critical: true, notBefore: 10.1 }]);
    expect(q.hasCritical(10, 1)).toBe(false);
    expect(q.next(10, 1, 10)).toBeNull();
    expect(q.next(10.1, 1, 10, true)?.id).toBe("urgent");
    expect(q.next(10.1, 1, 10, true)?.id).toBe("early");
  });

  it("clears retired game IDs from both queues before the next game", () => {
    const queue = new CueQueue();
    queue.push([cue("1", 0)]);
    expect(queue.next(0, 1, 1)?.id).toBe("1");
    queue.reset();
    queue.push([{ ...cue("1", 0), generation: 2 }]);
    expect(queue.next(0, 2, 2)?.id).toBe("1");
    const events = new EventQueue();
    events.add(jsonEvents([critical]));
    expect(events.pull(10)?.id).toBe(critical.id);
    events.reset();
    events.add(jsonEvents([critical]));
    expect(events.pull(10)?.id).toBe(critical.id);
  });

  it("maps verified Riot steals and roster sides to Critical without using Riot IDs in speech", () => {
    const [event] = riotEvents({
      allPlayers: [{ riotId: "player#NA", championName: "リー・シン", team: "ORDER" }],
      events: { Events: [{ EventID: 42, EventName: "BaronKill", EventTime: 12, KillerName: "player#NA", Stolen: "True" }] }
    }, 12);
    expect(event).toMatchObject({ kind: "objective_steal", team: "ブルー", summary: "リー・シンがバロンをスティール！" });
  });

  it("keeps simultaneous urgent calls audible and handles an overlong event", async () => {
    const events = jsonEvents([
      { ...critical, at: 1, summary: "長い説明".repeat(50) },
      { ...critical, at: 1, id: "objective", kind: "objective_steal", summary: "バロンが奪われた！" },
    ]);
    const replay = await runReplay({ match_id: "simultaneous", end_at: 5, events });
    expect(replay.triggers.map((event) => event.event_id)).toEqual(["team-fight", "objective"]);
    expect(replay.turns.slice(0, 2).every((turn) => turn.ended_at > turn.started_at)).toBe(true);
    expect(replay.turns[0].utterance.text).toBe("ここで一気に仕掛けた！");
    expect(replay.interruptions).toHaveLength(0);
  });

  it("marks the second distinct visible kill as the live Critical transition", () => {
    const bridge = new BroadcastDuo();
    bridge.observe(snapshot(100), [notice("first", 100)], 100, [cue("first", 100)]);
    const [line] = bridge.observe(snapshot(102), [notice("second", 102.4)], 102, [cue("second", 102.4)]);
    expect(line).toMatchObject({ id: "second", critical: true, notBefore: 102.4,
      caster: { speaker: "play_by_play", intent: "interrupt", referenced_event_ids: ["second"] } });
  });

  it("keeps rotating grounded live topics through a quiet opening longer than a minute", () => {
    const bridge = new BroadcastDuo();
    const roles = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
    const player = (role: string, side: PlayerView["side"], at: number): PlayerView => ({
      id: side + role, role, side, champ: { key: side, name: side === "ORDER" ? "メル" : "アーリ" },
      level: { v: 1 + Math.floor(at / 16), src: "fixture", at },
    } as PlayerView);
    const spoken: { at: number; text: string }[] = [];
    for (let at = 0; at <= 95; at++) {
      const board = snapshot(at);
      board.rows = roles.map((role) => ({ blue: player(role, "ORDER", at), red: player(role, "CHAOS", at), diff: null }));
      bridge.observe(board, [], at, []);
      const line = bridge.idle(at);
      if (!line) continue;
      expect(line.basis).toBe(line.replyTo ? "conditional" : "derived"); // 解説の返しは見立て（条件つき）
      expect(line.evidenceIds?.length).toBeGreaterThan(0);
      expect(line.caster?.intent).not.toBe("filler");
      expect(spoken.some((last) => last.text === line.text)).toBe(false);
      if (spoken.length) expect(at - spoken.at(-1)!.at).toBeLessThan(24);
      spoken.push({ at, text: line.text });
      bridge.played(line, at + 3);
    }
    expect(spoken.length).toBeGreaterThan(12);
    expect(spoken.at(-1)?.at).toBeGreaterThan(80);
  });

  it("uses current clock facts when the corpus is empty and never prefetches a future claim", () => {
    const bridge = new BroadcastDuo();
    bridge.observe(snapshot(59), [], 59, []);
    expect(bridge.idle(59, 5)).toBeUndefined();
    bridge.observe(snapshot(61), [], 61, []);
    const line = bridge.idle(61, 5);
    expect(line).toMatchObject({ at: 61, expiresAt: 67, evidenceIds: ["clock"], text: "試合時間は1分を過ぎました。" });
    bridge.played(line!, 64);
    bridge.observe(snapshot(68), [], 68, []);
    expect(bridge.idle(68)).toBeUndefined();
    const paused = snapshot(120);
    paused.clock!.paused = true;
    bridge.observe(paused, [], 120, []);
    expect(bridge.idle(120, 10)).toBeUndefined();
    bridge.observe(snapshot(121), [], 121, []);
    expect(bridge.idle(121)).toBeUndefined();
    expect(bridge.idle(121, 4)).toMatchObject({ at: 121, expiresAt: 127, text: "試合時間は2分を過ぎました。" });
  });

  it("stores explicit draft/clock updates, objective counts and recent events", () => {
    const state = new MatchState();
    for (const event of jsonEvents([
      { id: "draft", at: 0, kind: "draft", summary: "青がオーンを選択。", analysis: "正面戦が条件です。", team: "blue", tags: ["win_condition"] },
      { id: "objective", at: 8, kind: "objective", summary: "青がドラゴンを確保。", team: "blue", tags: ["dragon"] },
    ])) state.ingest(event);
    expect(state.winConditions.blue).toBe("正面戦が条件です。");
    expect(state.objectives["blue:dragon"]).toBe(1);
    expect(state.recentEvents(39)).toEqual([]);
  });

  it("falls back when an LLM changes who spoke or adds unstated facts", async () => {
    const line = { speaker: "play_by_play", text: "青側は川の入口に先回りしました。", hype_level: 2,
      pace: "normal", intent: "describe", handoff_target: null, interruptible: true, referenced_event_ids: ["a"] } as const;
    const context = { candidates: [{ ...line, referenced_event_ids: ["a"] }] } as GenerationContext;
    const response = await chooseUtterance(context, { async generate() { return { ...line, text: "バロンがスティールされた！" }; } });
    expect(response).toMatchObject({ utterance: { text: line.text }, fallback: true });
    const timeout = await chooseUtterance(context, { async generate() { await new Promise((r) => setTimeout(r, 80)); return line; } }, undefined, 10);
    expect(timeout.fallback).toBe(true);
  });

  it("converts game terms and splits Japanese without losing characters", () => {
    expect(normalizeSpeech("ADCのHP、TPで合流", { Ahri: "アーリ" })).toBe("エーディーシーの体力、テレポートで合流");
    const raw = "バロン前の視界を取り直す。後ろで待つジンが川を渡れる位置を作りたい。相手の動きにも注意。";
    const chunks = speechChunks(raw, 5, 22);
    expect(chunks.join("")).toBe(raw);
    expect(chunks.every((part) => [...part].length <= 22)).toBe(true);
  });
});
