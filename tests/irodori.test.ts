import http from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hypeOf, irodoriSeconds, spokenText, IRODORI_VOICES, IrodoriTts, speechUnits } from "../src/server/irodori.js";
import { TtsChain, type TtsBackend } from "../src/server/tts.js";
import { planIrodoriProfiles } from "../src/server/voices.js";

const profile = { speakerId: "speaker-a", refWav: "fixture-approved.wav", caption: "検証用の説明。", rate: 7.3, num_steps: 8, rightsId: "fixture-rights" };
const assignment = { irodori: { color: profile } };
const grant = { rightsId: profile.rightsId, speaker: "speaker-a", granted_by: "speaker-a", date: "2026-11-21", evidence: "fixture-evidence.txt", scope: { generate: true, localUse: true, broadcast: false }, source_clips: [{ url: "https://example.com/fixture", start: 5, end: 12 }] };
const voiceDir = resolve("cache/fixture-voices"), configDir = resolve("cache/fixture-consent");
const approvedFiles = new Set([resolve(voiceDir, profile.refWav), resolve(configDir, grant.evidence)]);
const files = { voiceDir, configDir, file: (path: string) => approvedFiles.has(path) ? path : null };

describe("Irodori の話者プロファイルの許諾", () => {
  it("本人の記録とローカル用途が揃った役だけを検証用に使う", () => {
    expect(planIrodoriProfiles(assignment, { records: [grant] }, { ...files, localTest: true })).toEqual({ color: profile });
    expect(planIrodoriProfiles(assignment, { records: [grant] }, { ...files, localTest: false })).toEqual({});
    expect(planIrodoriProfiles(assignment, { records: [{ ...grant, scope: { ...grant.scope, broadcast: true } }] }, { ...files, localTest: false })).toEqual({ color: profile });
  });

  it("同意の欠落・他人による許可・撤回・証拠ファイルの欠落・範囲不明で外す", () => {
    const invalid = [{ ...grant, granted_by: null }, { ...grant, granted_by: "依頼者" }, { ...grant, speaker: "speaker-b" }, { ...grant, revoked: true }, { ...grant, evidence: "missing.txt" }, { ...grant, source_clips: [] }];
    for (const records of [[], ...invalid.map((record) => [record]), [grant, grant]]) {
      expect(planIrodoriProfiles(assignment, { records }, { ...files, localTest: true })).toEqual({});
    }
    const externalWav = { irodori: { color: { ...profile, refWav: "../fixture-approved.wav" } } };
    expect(planIrodoriProfiles(externalWav, { records: [grant] }, { ...files, localTest: true, file: (path) => path })).toEqual({});
  });
});

function wav(sec = 0.5, sr = 48000): Buffer {
  const n = Math.round(sec * sr), b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(n * 2, 40);
  return b;
}

describe("hypeOf", () => {
  it("優先度 1〜10 を段 1〜5 に写す", () => {
    expect([1, 3, 4, 5, 6, 7, 8, 9, 10].map(hypeOf)).toEqual([1, 1, 2, 2, 3, 3, 4, 5, 5]);
    expect(hypeOf(undefined)).toBe(1);
  });
  it("段が上がるほど速く読む（rate が大きくなる）", () => {
    for (const r of ["pbp", "color"] as const) {
      const rate = [1, 2, 3, 4, 5].map((h) => IRODORI_VOICES[r].hype[h as 1].rate);
      expect([...rate].sort((a, b) => a - b)).toEqual(rate);
    }
  });
  it("長さは台詞の量から決め、短い台詞を約4秒に伸ばさない", () => {
    expect(speechUnits("ダブルキル！")).toBe(5);
    expect(irodoriSeconds("ダブルキル！", 8.6)).toBe(1.1);
    expect(irodoriSeconds("エズリアルが落とす！", 7.8)).toBeLessThan(2);
    expect(irodoriSeconds("今のはミッドが先にプッシュしていたので、ジャングルが自由に動けたんですよね。", 6.2)).toBeGreaterThan(4);
  });
});

describe("IrodoriTts（偽のサーバー）", () => {
  const got: any[] = [];
  let srv: http.Server, base = "";
  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      if (req.url === "/health") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ok: true, voices: ["caster_pbp_v0.wav", "caster_color_v1.wav", profile.refWav] })); }
      let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => { got.push(JSON.parse(body)); res.setHeader("content-type", "audio/wav"); res.end(wav()); });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  });
  afterAll(() => srv.close());

  it("役の基準の声・seed と、優先度に応じた説明文・速さを送る", async () => {
    const t = new IrodoriTts(base);
    const s = await t.synth("一人落ちる！", "pbp", { priority: 9, budgetMs: 3000 });
    expect(s?.sec).toBeCloseTo(0.5, 2);
    // 偽のサーバーに叫ぶ声の参照音声が無いので基準の声で読む。台詞は段5の書き方（っ！）になる
    expect(got.at(-1)).toMatchObject({ text: "😱⏩一人落ちるっ！", ref_wav: "caster_pbp_v0.wav", seed: 101, seconds: irodoriSeconds("一人落ちるっ！", 9.8) });
    expect(got.at(-1).caption).toContain("絶叫");
    await t.synth("なるほど。", "color", { priority: 2 });
    expect(got.at(-1)).toMatchObject({ ref_wav: "caster_color_v1.wav", seed: 202, seconds: 1.1 });
  });

  it("段4以上の台詞だけ「！」を「っ！」にする", () => {
    expect(spokenText("3人目！", 5)).toBe("3人目っ！");
    expect(spokenText("入った入った、止まらないっ！", 5)).toBe("入った入った、止まらないっ！");
    expect(spokenText("なるほど！", 2)).toBe("なるほど！");
  });

  it("記録無しは v11 に戻り、記録とエンジン上の WAV が揃った役だけ参照する", async () => {
    const blocked = new IrodoriTts(base, undefined, undefined, planIrodoriProfiles(assignment, null, { ...files, localTest: true }));
    await blocked.synth("合成のテストです。", "color");
    expect(got.at(-1).ref_wav).toBe(IRODORI_VOICES.color.ref);
    const allowed = new IrodoriTts(base, undefined, undefined, planIrodoriProfiles(assignment, { records: [grant] }, { ...files, localTest: true }));
    const synthesized = await allowed.synth("合成のテストです。", "color");
    expect(got.at(-1)).toMatchObject({ ref_wav: profile.refWav, num_steps: 8, seconds: irodoriSeconds("合成のテストです。", profile.rate) });
    expect(got.at(-1).caption).toContain(profile.caption);
    expect(synthesized?.voice.label).toBe("Irodori（許諾済み合成音声）");
    await allowed.synth("実況側は既定です。", "pbp");
    expect(got.at(-1).ref_wav).toBe(IRODORI_VOICES.pbp.ref);
    const unavailable = new IrodoriTts(base, undefined, undefined, { color: { ...profile, refWav: "missing-in-engine.wav" } });
    await unavailable.synth("未登録なら既定です。", "color");
    expect(got.at(-1).ref_wav).toBe(IRODORI_VOICES.color.ref);
  });

  it("サーバーが無ければ null を返し、連鎖は次の声へ落ちる", async () => {
    process.env.LOLB_IRODORI_AUTOSTART = "0";
    const dead = new IrodoriTts("http://127.0.0.1:1");
    const next: TtsBackend = { name: "fake", credit: null, lastError: null, ready: async () => ({ pbp: { id: 1, label: "f" }, color: { id: 2, label: "f" } }), synth: async () => ({ wav: wav(0.2), sec: 0.2, voice: { id: 1, label: "f" } }) };
    const u = await new TtsChain([dead, next]).synth("テスト", "pbp", { budgetMs: 3000, priority: 9 });
    expect(u?.backend).toBe("fake");
    expect(dead.lastError).toBeTruthy();
  });
});

describe("参照音声が無くても合成する（声の素材は同梱しない）", () => {
  it("サーバーの voices/ が空なら、ref_wav を送らず説明文だけで合成する", async () => {
    const seen: any[] = [];
    const srv = http.createServer((req, res) => {
      if (req.url === "/health") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ok: true, voices: [] })); }
      let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => { seen.push(JSON.parse(body)); res.setHeader("content-type", "audio/wav"); res.end(wav()); });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const t = new IrodoriTts(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
      const out = await t.synth("一人落ちる！", "pbp", { priority: 9, budgetMs: 3000 });
      expect(out).not.toBeNull();
      expect(seen).toHaveLength(1);
      expect("ref_wav" in seen[0]).toBe(false);
      expect(seen[0]).toMatchObject({ seed: 101 });
      expect(seen[0].caption).toContain("絶叫");
    } finally { srv.close(); }
  });
});

describe("待ち時間が小数でも合成する", () => {
  it("budgetMs=3987.02 で例外にならない（2026-11-20 の交戦の実況が全部消えた原因）", async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/health") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ok: true, voices: ["caster_pbp_v0.wav", "caster_color_v1.wav"] })); }
      req.resume(); req.on("end", () => { res.setHeader("content-type", "audio/wav"); res.end(wav()); });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const t = new IrodoriTts(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
    const u = await new TtsChain([t]).synth("タリヤがアーリを倒した！", "pbp", { budgetMs: 3987.0179999999655, priority: 6 });
    srv.close();
    expect(u?.backend).toBe("irodori");
  });
});

describe("GPU が混んで間に合わないとき", () => {
  it("次の声に持ち時間を残し、続けて間に合わなければしばらく Irodori を飛ばす（2026-11-20 に声が0件になった原因）", async () => {
    let calls = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === "/health") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ ok: true, voices: ["caster_pbp_v0.wav", "caster_color_v1.wav"] })); }
      calls++; req.resume(); req.on("end", () => setTimeout(() => { try { res.setHeader("content-type", "audio/wav"); res.end(wav()); } catch {} }, 5000));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const t = new IrodoriTts(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
    const next: TtsBackend = { name: "fake", credit: null, lastError: null, ready: async () => ({ pbp: { id: 1, label: "f" }, color: { id: 2, label: "f" } }), synth: async () => ({ wav: wav(0.2), sec: 0.2, voice: { id: 1, label: "f" } }) };
    const chain = new TtsChain([t, next]);
    for (let i = 0; i < 2; i++) {
      const t0 = Date.now();
      const u = await chain.synth("まず1人落ちる！", "pbp", { budgetMs: 2500, priority: 9 });
      expect(u?.backend).toBe("fake");
      expect(Date.now() - t0).toBeLessThan(2500);
    }
    const t1 = Date.now();
    expect((await chain.synth("3人目！", "pbp", { budgetMs: 2500, priority: 9 }))?.backend).toBe("fake");
    expect(Date.now() - t1).toBeLessThan(200); // 飛ばしている間は待たない
    expect(calls).toBe(2);
    srv.closeAllConnections(); srv.close();
  }, 15000);
});
