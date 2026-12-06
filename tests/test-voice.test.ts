import { describe, it, expect } from "vitest";
import { createTestVoice, TEST_VOICE_TEXT, type TestVoiceDeps, type TestVoiceMsg } from "../src/server/testvoice.js";

/** main.ts の状態の代わりになる小さな世界。tts は偽物（呼ばれた回数と台詞を数える） */
function world(over: Partial<{ casting: boolean; routeState: string; routeWhy: string; game: boolean; speaking: boolean; clients: number; ttsResult: "ok" | "null" | "throw"; sec: number }> = {}) {
  const w = {
    casting: true, routeState: "ok", routeWhy: "OBS の配信・録画と Discord 向けの仮想音声出力", game: false, speaking: false, clients: 1, ttsResult: "ok" as "ok" | "null" | "throw", sec: 4,
    mono: 10_000, wall: 1_700_000_000_000, busy: 0, epoch: 7, gen: 3, seq: 40, aborted: false,
    ttsCalls: [] as { text: string; role: string; opts: any }[],
    sse: [] as TestVoiceMsg[], audio: new Map<string, Buffer>(), speakingTrace: [] as boolean[],
    ...over,
  };
  const deps: TestVoiceDeps = {
    casting: () => w.casting, voiceOk: () => w.routeState === "ok" || w.routeState === "test", route: () => ({ state: w.routeState, why: w.routeWhy }),
    gameOngoing: () => w.game, speaking: () => w.speaking, setSpeaking: (v) => { w.speaking = v; w.speakingTrace.push(v); },
    mono: () => w.mono, busyUntil: () => w.busy, setBusyUntil: (m) => { w.busy = m; },
    casterClients: () => w.clients, epoch: () => w.epoch, generation: () => w.gen,
    synth: async (text, role, opts) => {
      w.ttsCalls.push({ text, role, opts });
      if (w.ttsResult === "throw") throw new Error("engine down");
      if (w.ttsResult === "null") return null;
      return { wav: Buffer.from("RIFFfake"), sec: w.sec, voice: { id: 1, label: "偽の声" }, backend: "fake", synthMs: 12 };
    },
    signal: () => (w.aborted ? AbortSignal.abort() : new AbortController().signal),
    nextSeq: () => ++w.seq, now: () => w.wall,
    publish: (msg, wav) => { w.audio.set(msg.id, wav); w.sse.push(msg); },
  };
  return { w, run: createTestVoice(deps) };
}

describe("テスト音声（POST /api/cast/test-voice の判定）", () => {
  it("門番（castroute）が blocked なら 409 で、理由を返し、tts は 1 回も呼ばれず、何も配信されない", async () => {
    for (const state of ["blocked", "unknown"]) {
      const { w, run } = world({ routeState: state, routeWhy: "OBS のモニター先が安全な VB-CABLE だと確認できるまで声を止めています" });
      const r = await run();
      expect(r.status).toBe(409);
      expect(r.body.ok).toBe(false);
      expect(r.body.why).toBe(w.routeWhy);
      expect(r.body.route).toBe(state);
      expect(w.ttsCalls.length).toBe(0);
      expect(w.sse.length).toBe(0);
    }
  });

  it("経路が ok なら、CASTER へ音声つきの配信がちょうど 1 件。固定の台詞・今の世代と epoch・一意の cueId", async () => {
    const { w, run } = world();
    const r = await run();
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(w.ttsCalls.length).toBe(1);
    expect(w.ttsCalls[0].text).toBe(TEST_VOICE_TEXT);
    expect(w.ttsCalls[0].role).toBe("pbp");
    expect(w.sse.length).toBe(1);
    const m = w.sse[0];
    expect(m.audio).toBe(`/cast/audio/${m.id}.wav`);
    expect(w.audio.get(m.id)?.length).toBeGreaterThan(0);
    expect(m.cueId).toBe("test-voice:41");
    expect(m.gen).toBe(3);
    expect(m.epoch).toBe(7);
    expect(m.sec).toBe(4);
    expect(m.move).toBe("test-voice");
    expect(m.text).toBe(TEST_VOICE_TEXT);
    expect(w.epoch).toBe(7); // stopCast を呼ばない（epoch を増やさない）
    expect(w.speaking).toBe(false);
    expect(w.speakingTrace).toEqual([true, false]);
    expect(w.busy).toBe(w.mono + 4000 + 350); // 直後の実況と重ねない
  });

  it("試験経路（state=test）も通る。cueId は押すたびに違う（caster.html は同じ cueId を捨てる）", async () => {
    const { w, run } = world({ routeState: "test" });
    expect((await run()).status).toBe(200);
    w.mono += 10_000; w.wall += 10_000;
    expect((await run()).status).toBe(200);
    expect(w.sse.map((m) => m.cueId)).toEqual(["test-voice:41", "test-voice:42"]);
    expect(new Set(w.sse.map((m) => m.id)).size).toBe(2);
  });

  it("実況・解説が停止中なら 409（門番より先）", async () => {
    const { w, run } = world({ casting: false, routeState: "blocked" });
    const r = await run();
    expect(r.status).toBe(409);
    expect(r.body.why).toBe("実況・解説が停止中");
    expect(w.ttsCalls.length).toBe(0);
  });

  it("試合中は 409 で出さない", async () => {
    const { w, run } = world({ game: true });
    const r = await run();
    expect(r.status).toBe(409);
    expect(r.body.why).toContain("試合中");
    expect(w.ttsCalls.length).toBe(0);
    expect(w.sse.length).toBe(0);
  });

  it("実況が話している最中（speaking・順番待ちの占有）は 409 で、重ね読みしない", async () => {
    const a = world({ speaking: true });
    expect((await a.run()).status).toBe(409);
    expect(a.w.ttsCalls.length).toBe(0);
    const b = world({ busy: 10_000 + 500 });
    const r = await b.run();
    expect(r.status).toBe(409);
    expect(r.body.why).toBe("実況の発話中");
    expect(b.w.sse.length).toBe(0);
  });

  it("出した直後はまだ自分の声の占有中なので 409。占有が終わっても 5 秒以内なら 429。5 秒あけると出る", async () => {
    const { w, run } = world({ sec: 1 });
    expect((await run()).status).toBe(200);
    expect((await run()).status).toBe(409); // 直後（自分の声の占有）
    w.mono += 2000; w.wall += 2000;           // 占有（1.35 秒）は終わったが 5 秒未満
    const r = await run();
    expect(r.status).toBe(429);
    expect(w.ttsCalls.length).toBe(1);
    expect(w.sse.length).toBe(1);
    w.mono += 3500; w.wall += 3500;           // 合計 5.5 秒
    expect((await run()).status).toBe(200);
    expect(w.sse.length).toBe(2);
  });

  it("CASTER（/cast-sse）に誰も接続していなければ 409 で、声は作らない", async () => {
    const { w, run } = world({ clients: 0 });
    const r = await run();
    expect(r.status).toBe(409);
    expect(r.body.why).toContain("CASTER");
    expect(w.ttsCalls.length).toBe(0);
    expect(w.sse.length).toBe(0);
  });

  it("判定の順: 停止中 → 門番 → 試合中 → 発話中 → 連打 → 接続なし", async () => {
    const all = { casting: false, routeState: "blocked", game: true, speaking: true, clients: 0 };
    const order = [
      ["実況・解説が停止中", {}],
      ["OBS の", { casting: true }],
      ["試合中", { casting: true, routeState: "ok" }],
      ["実況の発話中", { casting: true, routeState: "ok", game: false }],
      ["CASTER", { casting: true, routeState: "ok", game: false, speaking: false }],
    ] as const;
    for (const [part, patch] of order) {
      const { run } = world({ ...all, routeWhy: "OBS の音声設定", ...patch });
      expect((await run()).body.why).toContain(part);
    }
  });

  it("声の合成が失敗（null・例外）なら 502。ok を返さず、何も配信せず、speaking を戻す", async () => {
    for (const ttsResult of ["null", "throw"] as const) {
      const { w, run } = world({ ttsResult });
      const r = await run();
      expect(r.status).toBe(502);
      expect(r.body.ok).toBe(false);
      expect(w.sse.length).toBe(0);
      expect(w.speaking).toBe(false);
    }
  });

  it("合成の最中に停止（epoch が進む）が入ったら、その声は配信しない", async () => {
    const { w, run } = world();
    const p = run();
    w.epoch++; // stopCast 相当
    const r = await p;
    expect(r.status).toBe(409);
    expect(w.sse.length).toBe(0);
  });

  it("role=color も指定できる", async () => {
    const { w, run } = world();
    await run("color");
    expect(w.ttsCalls[0].role).toBe("color");
    expect(w.sse[0].role).toBe("color");
  });
});
