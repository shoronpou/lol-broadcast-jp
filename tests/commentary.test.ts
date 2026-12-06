// 自動実況の負例を中心に: 過去・未来・別試合・欠測を話さないこと。声の選び方と合成 API の流れ。
import { describe, it, expect } from "vitest";
import http from "node:http";
import { Commentator, CueQueue, type CueLine } from "../src/server/commentary.js";
import { Tts, TtsChain, pickVoices, wavSeconds, type TtsBackend } from "../src/server/tts.js";
import type { Notice, PublicState } from "../src/shared/types.js";

function pv(id: string, side: "ORDER" | "CHAOS", champ: string, o: any = {}): any {
  return { id, side, order: 0, role: null, player: id, champ: { key: "", name: champ, en: champ, img: "", loading: "", ultImg: "" },
    level: o.level != null ? { v: o.level, src: "liveclient", at: 0 } : null, kda: null, cs: o.cs != null ? { v: o.cs, src: "liveclient", at: 0 } : null,
    csPrecision: o.csPrecision ?? 1, vision: null, wards: null, items: o.items ? { v: o.items, src: "liveclient", at: 0 } : null, trinket: null,
    itemValue: null, gold: null, spells: [], keystone: null, ult: null, hp: null, resource: null, resourceless: false, dead: null, focused: false };
}
function state(gen: number, o: { b?: any; r?: any; gold?: [number, number] } = {}): PublicState {
  const teams: any = o.gold ? [
    { side: "ORDER", gold: { v: o.gold[0], kind: "itemValue", precision: 1 } },
    { side: "CHAOS", gold: { v: o.gold[1], kind: "itemValue", precision: 1 } }] : null;
  return { v: 1, generation: gen, seq: 1, mode: "pov", layout: "pov", showName: "", stale: false, clock: null, teams,
    rows: [{ blue: o.b ?? pv("ORDER-0", "ORDER", "アーリ"), red: o.r ?? pv("CHAOS-0", "CHAOS", "アニー"), diff: null }],
    focus: null, notices: [], scene: { name: "live", since: 0 }, result: null, stats: null, ddragon: "" } as any;
}
const kill = (id: string, at: number, killer = "アーリ", victim = "アニー"): Notice => ({ id, kind: "kill", side: "ORDER", title: "", at, until: at + 5, killer, victim });

describe("実況の台詞", () => {
  it("最初の観測では過去の出来事を話さない（途中参加）", () => {
    const c = new Commentator();
    expect(c.observe(state(1), [kill("k1", 95)], 100)).toEqual([]);
    expect(c.observe(state(1), [kill("k1", 95)], 101)).toEqual([]);
  });
  it("映像に出た新しいキルを実況し、映像より先・6秒より古い出来事は話さない", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    const lines = c.observe(state(1), [kill("k2", 101), kill("k3", 120), kill("k4", 90)], 102);
    expect(lines.map((l) => l.id)).toEqual(["k2"]);
    expect(lines[0].role).toBe("pbp");
    expect(lines[0].text).toContain("アーリ");
  });
  it("同じ選手の10秒以内の2キルはダブルキル", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    c.observe(state(1), [kill("a", 101)], 101.5);
    const l = c.observe(state(1), [kill("a", 101), kill("b", 104, "アーリ", "ジンクス")], 104.5);
    expect(l[0].text).toContain("ダブルキル");
  });
  it("API の Multikill を実況し、キル数から既に言った連続キルは重ねない", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    const mk = (id: string, at: number, streak: number): Notice => ({ id, kind: "multikill", side: "ORDER", title: "", at, until: at + 7, killer: "エズリアル", streak });
    const l1 = c.observe(state(1), [kill("e1", 101, "エズリアル")], 101.2);
    expect(l1[0].text).not.toContain("ダブル");
    const l2 = c.observe(state(1), [kill("e1", 101, "エズリアル"), mk("m1", 104, 2)], 104.2);
    expect(l2.map((l) => l.text)).toEqual(["エズリアル、ダブルキル！"]);
    // キル2本目から先にダブルキルを言った場合、後から来た Multikill(2) は黙る
    const c2 = new Commentator();
    c2.observe(state(1), [], 100);
    c2.observe(state(1), [kill("a", 101)], 101.2);
    expect(c2.observe(state(1), [kill("a", 101), kill("b", 103, "アーリ", "ジンクス")], 103.2)[0].text).toContain("ダブルキル");
    expect(c2.observe(state(1), [kill("a", 101), kill("b", 103, "アーリ", "ジンクス"), { ...mk("m2", 103.5, 2), killer: "アーリ" }], 104)).toEqual([]);
  });
  it("Multikill が同じ時刻の2キル目より先に並んでも、ダブルキルを2回言わない", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    c.observe(state(1), [kill("a", 101)], 101.2);
    const mk: Notice = { id: "m", kind: "multikill", side: "ORDER", title: "", at: 103, until: 110, killer: "アーリ", streak: 2 };
    // 同じ時刻なので並べ替えても順は入力のまま（Multikill が先）
    const l = c.observe(state(1), [kill("a", 101), mk, kill("b", 103, "アーリ", "ジンクス")], 103.2);
    expect(l.filter((x) => x.text.includes("ダブルキル")).length).toBe(1);
    expect(l.some((x) => x.text.includes("ジンクス"))).toBe(true);
  });
  it("試合が変わったら前の試合の出来事を持ち越さない", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    c.observe(state(1), [kill("x", 101)], 101.2);
    // 新しい試合の最初の観測は覚えるだけ
    // （試合の始まり 0:15 までは開幕の話をするが、前の試合のキルは持ち越さない）
    expect(c.observe(state(2), [kill("x", 5)], 6).every((l) => l.topicId === "open")).toBe(true);
  });
  it("10単位の CS や欠測の CS で差を話さない", () => {
    const c = new Commentator({ calmEvery: 5 });
    const s = state(1, { b: pv("ORDER-0", "ORDER", "アーリ", { cs: 120, csPrecision: 10 }), r: pv("CHAOS-0", "CHAOS", "アニー", { cs: 60, csPrecision: 10 }) });
    c.observe(s, [], 100);
    expect(c.observe(s, [], 110)).toEqual([]);
    const s2 = state(1, { b: pv("ORDER-0", "ORDER", "アーリ", { cs: 120 }), r: pv("CHAOS-0", "CHAOS", "アニー") });
    expect(c.observe(s2, [], 120)).toEqual([]);
  });
  it("1体刻みの CS で差が15以上なら静かな時間に解説する", () => {
    const c = new Commentator({ topicEvery: 5 });
    const s = state(1, { b: pv("ORDER-0", "ORDER", "アーリ", { cs: 120 }), r: pv("CHAOS-0", "CHAOS", "アニー", { cs: 90 }) });
    c.observe(s, [], 100);
    const l = c.observe(s, [], 106);
    // 実況が事実（CS の差）を言い、解説がその台詞への返しで意味を言う（返しは元の台詞に結ぶ）
    expect(l[0].role).toBe("pbp");
    expect(l[0].text).toContain("30");
    expect(l[1].role).toBe("color");
    expect(l[1].replyTo).toBe(l[0].id);
    expect(l.slice(1).every((x, i) => x.replyTo === l[i].id)).toBe(true);
  });
  it("装備価値の差が 2K を超えたら解説する（同じ種類の値どうし）", () => {
    const c = new Commentator();
    c.observe(state(1, { gold: [10000, 9500] }), [], 100);
    const l = c.observe(state(1, { gold: [12500, 10000] }), [], 101);
    expect(l.some((x) => x.role === "color" && x.text.includes("ブルー"))).toBe(true);
  });
});

describe("読み上げの順番待ち", () => {
  const L = (id: string, role: "pbp" | "color", priority: number, expiresAt = 200, generation = 1): CueLine => ({ id, role, text: id, at: 100, expiresAt, priority, generation });
  it("期限切れと別試合の台詞は捨て、実況を解説より先に読む", () => {
    const q = new CueQueue();
    q.push([L("old", "pbp", 9, 101), L("other", "pbp", 9, 200, 2), L("c", "color", 5), L("p", "pbp", 6)]);
    expect(q.next(150, 1, 0)?.id).toBe("p");
    expect(q.next(150, 1, 0)?.id).toBe("c");
    expect(q.next(150, 1, 0)).toBeNull();
  });
  it("読み終わり予定までは次を返さない", () => {
    const q = new CueQueue();
    q.push([L("a", "pbp", 1), L("b", "pbp", 1)]);
    q.next(100, 1, 0); q.busyUntilMono = 5000;
    expect(q.next(100, 1, 1000)).toBeNull();
    expect(q.next(100, 1, 6000)?.id).toBe("b");
  });
});

describe("声の合成", () => {
  it("実況は女声、解説は男声のスタイルを選ぶ", () => {
    const v = pickVoices([{ name: "男声1", styles: [{ id: 10, name: "ノーマル" }] }, { name: "女声1", styles: [{ id: 3, name: "ノーマル" }] }])!;
    expect(v.pbp.id).toBe(3);
    expect(v.color.id).toBe(10);
  });
  it("声のエンジンは先頭から順に使い、止まっていれば次へ、全部止まっていれば null（字幕だけ）", async () => {
    const fake = (name: string, up: boolean): TtsBackend => ({ name, credit: up ? `音声: ${name}` : null, lastError: up ? null : "down",
      ready: async () => (up ? { pbp: { id: 1, label: "f" }, color: { id: 2, label: "m" } } : null),
      synth: async () => (up ? { wav: Buffer.alloc(0), sec: 1, voice: { id: 1, label: "f" } } : null) });
    const s = await new TtsChain([fake("voicevox", false), fake("windows", true)]).synth("テスト", "pbp");
    expect(s?.backend).toBe("windows");
    expect((await new TtsChain([fake("voicevox", true), fake("windows", true)]).ready())?.credit).toBe("音声: voicevox");
    expect(await new TtsChain([fake("a", false), fake("b", false)]).synth("テスト", "color")).toBeNull();
  });
  it("WAV の長さを読む", () => {
    const sr = 24000, n = sr; // 1秒・16bit・モノラル
    const b = Buffer.alloc(44 + n * 2);
    b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
    b.write("data", 36); b.writeUInt32LE(n * 2, 40);
    expect(wavSeconds(b)).toBeCloseTo(1, 3);
  });
  it("VOICEVOX 互換 API で audio_query → synthesis を呼び、止まっていれば null", async () => {
    const calls: string[] = [];
    const srv = http.createServer((req, res) => {
      calls.push(`${req.method} ${req.url?.split("?")[0]}`);
      if (req.url === "/speakers") return res.end(JSON.stringify([{ name: "女声1", styles: [{ id: 1, name: "n" }] }, { name: "男声1", styles: [{ id: 2, name: "n" }] }]));
      if (req.url?.startsWith("/audio_query")) return res.end(JSON.stringify({ speedScale: 1 }));
      if (req.url?.startsWith("/synthesis")) { const b = Buffer.alloc(44); b.write("RIFF", 0); res.setHeader("content-type", "audio/wav"); return res.end(b); }
      res.statusCode = 404; res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as any).port;
    const t = new Tts(`http://127.0.0.1:${port}`);
    const s = await t.synth("テスト", "pbp");
    expect(s?.voice.id).toBe(1);
    expect(calls).toEqual(["GET /speakers", "POST /audio_query", "POST /synthesis"]);
    await new Promise<void>((r) => srv.close(() => r()));
    const dead = new Tts("http://127.0.0.1:1");
    expect(await dead.synth("テスト", "color")).toBeNull();
  });
});
