// 本人視点の自分のスキル欄のクールダウン（画面から読む）の結び: 入口の条件（ゲート）・model での使い方・読み取り役の振る舞い。
// 前提: npm run ddragon で cache/ddragon が用意されていること（model.test.ts と同じ）。
// 数えないもの: 偽の OBS・見本画像での通し（scripts/verify-cooldown.ts）と、本物の試合での動作。
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameModel, TTL, type RawFrame } from "../src/server/model.js";
import { loadDDragon } from "../src/server/ddragon.js";
import { FixtureGame } from "../src/server/fixture.js";
import type { Mode, SceneView } from "../src/shared/types.js";
import { cooldownCaptureAllowed, cooldownUseAllowed, type CdCaptureInput } from "../src/server/cooldown-gate.js";
import { CooldownReader, type CdDecoded } from "../src/server/cooldown-reader.js";

const dd = loadDDragon();
const LIVE: SceneView = { name: "live", since: 0 };
let mono = 0;
const clock = () => mono;
beforeEach(() => { mono = 1_000_000; });

const OPEN: CdCaptureInput = {
  mode: "pov", focusIsLocal: true, sceneName: "live",
  enabled: true, broadcastEnabled: true, obsConnected: true, obsProgramScene: "LoL 本人視点", povScene: "LoL 本人視点",
  hasClock: true, replayPlaying: false, usingFixture: false, fixtureAllowed: false,
};

describe("ゲート（読む側・使う側が同じ条件）", () => {
  it("本人視点・注目選手が本人・リプレイでない場面のときだけ使える", () => {
    expect(cooldownUseAllowed({ mode: "pov", focusIsLocal: true, sceneName: "live" })).toBe(true);
    expect(cooldownUseAllowed({ mode: "pov", focusIsLocal: true, sceneName: "fight" })).toBe(true);
  });
  it.each(["spectator", "ally", "postgame", "fixture", "idle"] as Mode[])("モードが %s のときは使えない（pov 以外）", (mode) => {
    expect(cooldownUseAllowed({ mode, focusIsLocal: true, sceneName: "live" })).toBe(false);
  });
  it("注目選手が本人でなければ使えない", () => {
    expect(cooldownUseAllowed({ mode: "pov", focusIsLocal: false, sceneName: "live" })).toBe(false);
  });
  it.each(["replay", "split-replay"])("%s の場面では使えない", (sceneName) => {
    expect(cooldownUseAllowed({ mode: "pov", focusIsLocal: true, sceneName })).toBe(false);
  });
  it("全部そろえば取れる（基準）", () => { expect(cooldownCaptureAllowed(OPEN)).toBe(true); });
  it.each<[string, Partial<CdCaptureInput>]>([
    ["LOLB_COOLDOWN=0（無効）", { enabled: false }],
    ["中継オフ", { broadcastEnabled: false }],
    ["OBS 未接続", { obsConnected: false }],
    ["OBS の Program が観戦シーン", { obsProgramScene: "LoL 観戦" }],
    ["OBS の Program がリプレイシーン", { obsProgramScene: "LoL リプレイ" }],
    ["OBS の Program が不明", { obsProgramScene: null }],
    ["ライブの時計が無い", { hasClock: false }],
    ["OBS のリプレイ再生中", { replayPlaying: true }],
    ["模擬データ（許可なし）", { usingFixture: true, fixtureAllowed: false }],
    ["観戦モード", { mode: "spectator" }],
    ["注目選手が本人でない", { focusIsLocal: false }],
    ["番組の場面が replay", { sceneName: "replay" }],
    ["番組の場面が split-replay", { sceneName: "split-replay" }],
  ])("取らない: %s", (_name, patch) => { expect(cooldownCaptureAllowed({ ...OPEN, ...patch })).toBe(false); });
  it("模擬データでも、明示の許可があれば取れる（検証用）", () => {
    expect(cooldownCaptureAllowed({ ...OPEN, usingFixture: true, fixtureAllowed: true })).toBe(true);
  });
});

// ---- model での結び ----
type Slots = Partial<Record<"Q" | "W" | "E" | "R" | "D" | "F", { state: "ready" | "cooldown" | "unknown"; remaining: number | null; why: string }>>;
const rd = (state: "ready" | "cooldown" | "unknown", remaining: number | null = null) => ({ state, remaining, why: "t" });
function cdFrame(slots: Slots, at: number, endMono = mono): RawFrame {
  return { sourceId: "obs-game-live", kind: "povCooldowns", payload: { slots }, reqStartMono: endMono - 50, reqEndMono: endMono, gameTimeHi: at, provenance: "pov-screen" };
}
function povModel(t = 100) {
  const m = new GameModel(dd, clock); m.mode = "pov";
  const fx = new FixtureGame({ spectator: false, activeName: "BlueMid#FX" });
  for (const f of fx.frames(t, mono)) { f.gameTimeHi = t; m.ingest(f); }
  return m;
}
const skillOf = (m: GameModel, slot: string, pt = 100, at = mono, scene: SceneView = LIVE) => m.build(pt, scene, at).focus!.skills.find((s) => s.slot === slot)!;

describe("model での使い方（本人視点・本人の枠）", () => {
  it("TTL 内の読みは state / remaining が出る（習得ランクが 1 以上の欄）", () => {
    const m = povModel();
    expect(skillOf(m, "Q").rank).toBe(1); // fixture: Q だけ習得済み（W・E・R は 0）
    m.ingest(cdFrame({ Q: rd("cooldown", 8) }, 99.9));
    const q = skillOf(m, "Q", 100, mono + 100);
    expect({ state: q.state, remaining: q.remaining }).toEqual({ state: "cooldown", remaining: 7.9 }); // 99.9 に読んだ 8 秒は 100 では 7.9
    expect(m.cooldownGateOpen).toBe(true);
    m.ingest(cdFrame({ Q: rd("ready") }, 99.95, mono + 100));
    const q2 = skillOf(m, "Q", 100, mono + 200);
    expect({ state: q2.state, remaining: q2.remaining }).toEqual({ state: "ready", remaining: null });
  });
  it("unknown の欄は null（光らせない・数字を出さない）", () => {
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("unknown") }, 99.9));
    const q = skillOf(m, "Q", 100, mono + 100);
    expect({ state: q.state, remaining: q.remaining }).toEqual({ state: null, remaining: null });
  });
  it("習得ランク 0 の欄は、読みがあっても null（未習得を cooldown と言わない）", () => {
    const m = povModel();
    m.ingest(cdFrame({ W: rd("cooldown", 12), E: rd("ready"), R: rd("cooldown", 104) }, 99.9));
    for (const slot of ["W", "E", "R"]) {
      const s = skillOf(m, slot, 100, mono + 100);
      expect([slot, s.rank, s.state, s.remaining]).toEqual([slot, 0, null, null]);
    }
  });
  it("パッシブには使わない", () => {
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("cooldown", 5) }, 99.9));
    const p = skillOf(m, "Passive", 100, mono + 100);
    expect([p.state, p.remaining]).toEqual([null, null]);
  });
  it("TTL.povCd（4000ms）を過ぎた読みは使わない（3.9 秒は出る・4.1 秒は null）。残り秒は経過分だけ減り、0 で null", () => {
    expect(TTL.povCd).toBe(4000);
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("cooldown", 8) }, 99.9));
    expect(skillOf(m, "Q", 100, mono + 1400).state).toBe("cooldown");
    expect(skillOf(m, "Q", 102, mono + 2000).remaining).toBe(5.9);
    expect(skillOf(m, "Q", 100, mono + 2900).state).toBe("cooldown");
    expect(skillOf(m, "Q", 108.0, mono + 2900).state).toBeNull(); // 残り 0 になったら次の読みまで不明
    // 本人の activeplayer（TTL 3000）が生きている間でも、画面の読みだけが切れる
    const s = skillOf(m, "Q", 100, mono + 1600);
    expect(s.rank).toBe(1);
    expect(m.cooldownFocusLocal).toBe(true);
    // 3.1 秒後は選手表（TTL 3000）も切れて枠ごと出ない
    expect(m.build(100, LIVE, mono + 3100).focus?.skills.find((x) => x.slot === "Q")?.state ?? null).toBeNull();
  });
  it("映像より先の時刻の読みは出さない（未来の読みを使わない）", () => {
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("cooldown", 8) }, 100.6)); // programTime 100 より 0.6 秒先
    expect(skillOf(m, "Q", 100, mono + 100).state).toBeNull();
    expect(skillOf(m, "Q", 100.7, mono + 100).state).toBe("cooldown");
  });
  it("注目選手が本人でなければ使わない（敵・味方の枠に本人の値を付けない）", () => {
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("cooldown", 8), W: rd("cooldown", 9), E: rd("cooldown", 7), R: rd("cooldown", 100) }, 99.9));
    m.focusId = "CHAOS-2";
    const f = m.build(100, LIVE, mono + 100).focus!;
    expect(f.skills.every((s) => s.state == null && s.remaining == null)).toBe(true);
    expect(m.cooldownFocusLocal).toBe(false);
    expect(m.cooldownGateOpen).toBe(false);
  });
  it.each(["replay", "split-replay"] as const)("%s の場面では使わない", (name) => {
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("cooldown", 8) }, 99.9));
    const q = skillOf(m, "Q", 100, mono + 100, { name, since: 0 });
    expect([q.state, q.remaining]).toEqual([null, null]);
    expect(m.cooldownGateOpen).toBe(false);
    expect(skillOf(m, "Q", 100, mono + 100).state).toBe("cooldown"); // ライブへ戻れば（TTL 内なら）また使える
  });
  it("観戦モードでは使わない（取り込み後にモードが変わっても使わない）", () => {
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("cooldown", 8) }, 99.9));
    m.mode = "spectator";
    const f = m.build(100, LIVE, mono + 100).focus;
    expect(f == null || f.skills.every((s) => s.state == null && s.remaining == null)).toBe(true);
    expect(m.cooldownGateOpen).toBe(false);
    m.mode = "ally";
    expect(m.build(100, LIVE, mono + 100).focus?.skills.every((s) => s.state == null) ?? true).toBe(true);
    expect(m.cooldownGateOpen).toBe(false);
  });
  it("本人視点でないあいだに来た読みは取り込まない（pov へ戻っても出ない）", () => {
    const m = povModel();
    m.mode = "spectator";
    m.ingest(cdFrame({ Q: rd("cooldown", 8) }, 99.9));
    m.mode = "pov";
    expect(skillOf(m, "Q", 100, mono + 100).state).toBeNull();
  });
  it("activeplayer が古くなったら（本人と確認できない）使わない", () => {
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("cooldown", 8) }, 99.9, mono + 3000)); // 読みは新しい（mono+3000 に取得）が、本人の activeplayer は mono の分で TTL 3000 を過ぎる
    const f = m.build(100, LIVE, mono + 3100).focus;
    expect(m.cooldownFocusLocal).toBe(false);
    expect(f == null || f.skills.every((s) => s.state == null)).toBe(true);
  });
  it("時計や名簿が無い回（build(null)）では、前の旗を残さない（前の試合の本人視点が次の試合へ漏れない）", () => {
    const m = povModel();
    m.ingest(cdFrame({ Q: rd("cooldown", 8) }, 99.9));
    expect(skillOf(m, "Q", 100, mono + 100).state).toBe("cooldown");
    expect(m.cooldownFocusLocal).toBe(true); expect(m.cooldownGateOpen).toBe(true);
    m.build(null, LIVE, mono + 200);
    expect(m.cooldownFocusLocal).toBe(false); expect(m.cooldownGateOpen).toBe(false);
    // 名簿が無い（選手表の期限切れ）回でも同じ
    skillOf(m, "Q", 100, mono + 100);
    m.build(100, LIVE, mono + 10_000);
    expect(m.cooldownFocusLocal).toBe(false); expect(m.cooldownGateOpen).toBe(false);
  });
  it("観戦の R（spectator-hud）は従来どおり出る（本人の枠でないときの経路を壊していない）", () => {
    const m = new GameModel(dd, clock); m.mode = "spectator";
    const fx = new FixtureGame({ spectator: true });
    for (const f of fx.frames(1200, mono)) { f.gameTimeHi = 1200; m.ingest(f); }
    const r = m.build(1200, LIVE, mono).focus!.skills.find((s) => s.slot === "R")!;
    expect(r.state).toBe(m.build(1200, LIVE, mono).focus!.ult?.state?.v ?? null);
  });
});

// ---- 読み取り役 ----
const okDecoded = (over: Partial<Record<string, any>> = {}): CdDecoded => ({
  slots: { Q: rd("unknown"), W: rd("unknown"), E: rd("unknown"), R: rd("unknown"), D: rd("unknown"), F: rd("unknown"), ...over }, width: 1920, height: 1080, decodeMs: 40, readMs: 1,
});
function mkReader(over: Partial<ConstructorParameters<typeof CooldownReader>[0]> = {}) {
  const frames: RawFrame[] = [];
  const calls = { shoot: 0, decode: 0 };
  const deps = {
    allowed: () => true,
    shoot: async () => { calls.shoot++; return "AAAA"; },
    gameTime: () => 100,
    decode: async () => { calls.decode++; return okDecoded(); },
    onFrame: (f: RawFrame) => { frames.push(f); },
    generation: () => 1,
    captureDir: null as string | null,
    now: () => performance.now(),
    ...over,
  };
  return { r: new CooldownReader(deps), frames, calls, deps };
}

describe("読み取り役（CooldownReader）", () => {
  it("ゲートが閉じている間は OBS へ要求を出さない", async () => {
    const { r, calls, frames } = mkReader({ allowed: () => false });
    await r.step(); await r.step();
    expect(calls.shoot).toBe(0); expect(frames.length).toBe(0);
    expect(r.counts.skippedGate).toBe(2);
    r.stop();
  });
  it("開いていれば povCooldowns の刻印つきの値を渡す（出典 pov-screen・時刻は gameTime()・TTL の起点は取得の完了）", async () => {
    const { r, frames } = mkReader({ gameTime: () => 123.4, decode: async () => okDecoded({ W: rd("cooldown", 12) }) });
    await r.step();
    expect(frames.length).toBe(1);
    const f = frames[0];
    expect([f.kind, f.provenance, f.gameTimeHi]).toEqual(["povCooldowns", "pov-screen", 123.4]);
    expect(f.payload.slots.W).toMatchObject({ state: "cooldown", remaining: 12 });
    r.stop();
  });
  it("取っている間にゲートが閉じたら、その画像は使わない・保存しない", async () => {
    let open = true;
    const dir = mkdtempSync(join(tmpdir(), "lolb-cd-"));
    const { r, frames, calls } = mkReader({ allowed: () => open, shoot: async () => { open = false; return "AAAA"; }, captureDir: dir });
    await r.step();
    expect(frames.length).toBe(0); expect(calls.decode).toBe(0); expect(r.counts.droppedGate).toBe(1);
    expect(readdirSync(dir).length).toBe(0);
    r.stop();
  });
  it("復号のあいだにゲートが閉じても（リプレイへ移った）捨てる", async () => {
    let open = true;
    const { r, frames } = mkReader({ allowed: () => open, decode: async () => { open = false; return okDecoded({ W: rd("cooldown", 3) }); } });
    await r.step();
    expect(frames.length).toBe(0); expect(r.counts.droppedGate).toBe(1);
    r.stop();
  });
  it("ゲーム時刻が分からなければ捨てる", async () => {
    const { r, frames } = mkReader({ gameTime: () => null });
    await r.step();
    expect(frames.length).toBe(0);
    r.stop();
  });
  it("前の回が終わっていないときは重ねて取らない", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const { r, calls } = mkReader({ shoot: async () => { calls.shoot++; await gate; return "AAAA"; } });
    const p1 = r.step(); const p2 = r.step();
    release(); await Promise.all([p1, p2]);
    expect(calls.shoot).toBe(1);
    r.stop();
  });
  it("失敗しても落ちず、失敗を数える（間隔を延ばす）", async () => {
    const { r, frames } = mkReader({ shoot: async () => { throw new Error("OBS が応答しない"); } });
    await r.step();
    expect(frames.length).toBe(0);
    expect(r.counts.errors).toBe(1);
    expect(r.status().lastError).toContain("OBS");
    expect(r.status().intervalMs).toBeGreaterThan(500);
    r.stop();
  });
  it("1回が重いほど次までの間隔を延ばす（所要の3倍・上限 5 秒）", async () => {
    let t = 0;
    const { r } = mkReader({ now: () => t, shoot: async () => { t += 300; return "AAAA"; }, decode: async () => { t += 400; return okDecoded(); }, baseMs: 500 });
    await r.step();
    expect(r.status().intervalMs).toBe(2100); // (300+400)*3
    t = 0;
    const slow = mkReader({ now: () => t, shoot: async () => { t += 3000; return "AAAA"; }, baseMs: 500 });
    await slow.r.step();
    expect(slow.r.status().intervalMs).toBe(5000);
    r.stop(); slow.r.stop();
  });
  it("較正用の保存は 1 試合 2 枚まで（最初の1枚＋cooldown を含む最初の1枚）。無効なら保存しない", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lolb-cd-"));
    let gen = 1; let n = 0;
    const png = "iVBORw0KGgo="; // PNG の署名だけ（保存の確認用）
    const { r } = mkReader({
      captureDir: dir, generation: () => gen, shoot: async () => png,
      decode: async () => { n++; return okDecoded(n >= 3 ? { W: rd("cooldown", 9) } : {}); },
    });
    for (let i = 0; i < 6; i++) await r.step();
    await new Promise((res) => setTimeout(res, 50));
    const files = readdirSync(dir).sort();
    expect(files.length).toBe(2);
    expect(files.some((f) => f.endsWith("_first.png"))).toBe(true);
    expect(files.some((f) => f.endsWith("_cooldown.png"))).toBe(true);
    gen = 2; await r.step(); await r.step();
    await new Promise((res) => setTimeout(res, 50));
    expect(readdirSync(dir).length).toBeGreaterThanOrEqual(3); // 次の試合は、また最初の1枚から（cooldown 付きの枠が出れば2枚目）
    expect(readdirSync(dir).length).toBeLessThanOrEqual(4);
    r.stop();
    const off = mkReader({ captureDir: null });
    await off.r.step(); await off.r.step();
    expect(off.r.counts.saved).toBe(0);
    off.r.stop();
  });
});
