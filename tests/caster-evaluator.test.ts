import { once } from "node:events";
import { createServer } from "node:http";
import { beforeAll, describe, expect, it } from "vitest";
import { runReplay } from "../lol-caster-agent/src/orchestrator.js";
import { judgeTranscript, loadTimeline, scoreReplay } from "../lol-caster-agent/eval/evaluator.js";

describe("caster replay acceptance tests", () => {
  let timeline: Awaited<ReturnType<typeof loadTimeline>>;
  let replay: Awaited<ReturnType<typeof runReplay>>;

  beforeAll(async () => {
    timeline = await loadTimeline();
    replay = await runReplay(timeline);
  });

  it("fills the quiet interval, immediately interrupts live Color, and recovers its topic", () => {
    expect(timeline.events.length).toBeGreaterThanOrEqual(25);
    const score = scoreReplay(timeline, replay);
    expect(score.issues).toEqual([]);
    expect(score.pass).toBe(true);
    expect(score.critical_successes).toBe(score.critical_expected);
    expect(score.required_preemption).toBe(true);
    expect(score.resumed_topics).toBeGreaterThan(0);
  });

  it("fails an actual silence regression with a slower watchdog", async () => {
    const slower = await runReplay(timeline, { watchdogSeconds: 3 });
    const score = scoreReplay(timeline, slower);
    expect(score.dead_air_count).toBeGreaterThan(0);
    expect(score.pass).toBe(false);
  });

  it("rejects a critical log that claims an instant switch without an actual cut", () => {
    const tampered = structuredClone(replay);
    const event = timeline.events.find((candidate) => candidate.id === timeline.scenarios.interrupt_event_id)!;
    const cut = tampered.turns.find((turn) => turn.preempted && turn.ended_at === event.at)!;
    cut.ended_at += 0.5;
    const score = scoreReplay(timeline, tampered);
    expect(score.required_preemption).toBe(false);
    expect(score.overlapping_turns).toBeGreaterThan(0);
    expect(score.pass).toBe(false);
  });

  it("rejects banned language and invented claims even with valid reference IDs", () => {
    const tampered = structuredClone(replay);
    const turn = tampered.turns.find((candidate) => candidate.utterance.referenced_event_ids.length > 0)!;
    turn.utterance.text = "なるほど、確かに。赤が27キル目を取りました。";
    const score = scoreReplay(timeline, tampered);
    expect(score.banned_phrase_count).toBe(1);
    expect(score.unsupported_claim_count).toBe(1);
    expect(score.pass).toBe(false);
  });

  it("rejects future references and detects repeated text despite punctuation changes", () => {
    const tampered = structuredClone(replay);
    tampered.turns[1].utterance.text = tampered.turns[0].utterance.text.replaceAll("。", "！");
    tampered.turns[1].utterance.referenced_event_ids = [timeline.events.at(-1)!.id];
    const score = scoreReplay(timeline, tampered);
    expect(score.unsupported_claim_count).toBe(1);
    expect(score.duplicate_count).toBe(1);
    expect(score.pass).toBe(false);
  });

  it("fails calm chatter over combat even if it contains no invented entities", () => {
    const tampered = structuredClone(replay);
    const turn = tampered.turns.find((candidate) => candidate.phase === "SKIRMISH_TEAMFIGHT")!;
    turn.utterance = { ...turn.utterance, intent: "filler", referenced_event_ids: [],
      text: "落ち着いた時間が続いています。次に両チームが集まる場所に注目します。" };
    const score = scoreReplay(timeline, tampered);
    expect(score.scene_mismatch_count).toBe(1);
    expect(score.pass).toBe(false);
  });

  it("sends only replay data to the configured OpenAI-compatible judge and parses its rubric", async () => {
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      const evidence = JSON.parse(payload.messages[1].content);
      if (payload.model !== "local-fixture-judge" || evidence.events.length !== timeline.events.length
        || evidence.turns.length !== replay.turns.length || request.url !== "/v1/chat/completions") {
        response.writeHead(400).end();
        return;
      }
      const rubric = {
        naturalness: 3, handoff: 4, factual_accuracy: 5,
        unsupported_claims: [], comment: "Local protocol fixture.",
      };
      response.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(rubric) } }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No loopback judge port");
      const endpoint = new URL(`http://127.0.0.1:${address.port}/v1/chat/completions`);
      const rubric = await judgeTranscript(timeline, replay, { endpoint, model: "local-fixture-judge" });
      expect(rubric).toMatchObject({ factual_accuracy: 5, unsupported_claims: [] });
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  });
});
