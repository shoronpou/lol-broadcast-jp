// 自動ハイライト: いつ流すか（交戦中・決着の保留中・間隔が短いときは流さない）と、OBS への呼び方（偽の OBS で）。
import { describe, it, expect } from "vitest";
import { HighlightPlanner, ObsReplay, REPLAY_SCENE, REPLAY_INPUT, momentOf, localRole, planWindow, HL_LEAD_SEC, HL_TAIL_SEC, type ObsLike } from "../src/server/highlights.js";
import type { Notice } from "../src/shared/types.js";

const N = (id: string, kind: Notice["kind"], at: number, o: Partial<Notice> = {}): Notice => ({ id, kind, side: "ORDER", title: kind, at, until: at + 7, ...o });

describe("ハイライトを流す時", () => {
  it("最初の観測の出来事は流さない（途中参加）", () => {
    const p = new HighlightPlanner();
    expect(p.observe([N("b", "baron", 95)], 100, "live", 1, null)).toBeNull();
    expect(p.observe([N("b", "baron", 95)], 110, "live", 1, null)).toBeNull();
  });
  it("バロンのあと、交戦が落ち着いてから1回だけ流す", () => {
    const p = new HighlightPlanner();
    p.observe([], 100, "live", 1, null);
    expect(p.observe([N("b", "baron", 101)], 101.5, "live", 1, 101)).toBeNull(); // まだ直後
    expect(p.observe([N("b", "baron", 101)], 104, "fight", 1, 103)).toBeNull(); // 交戦中
    const c = p.observe([N("b", "baron", 101)], 108, "live", 1, 103);
    expect(c?.at).toBe(101);
    expect(p.observe([N("b", "baron", 101)], 112, "live", 1, 103)).toBeNull(); // 2回流さない
  });
  it("ファーストブラッドと対ボット練習の通常キルにも反応する", () => {
    const p = new HighlightPlanner();
    p.observe([], 100, "live", 1, null);
    p.observe([N("f", "firstblood", 101)], 102, "live", 1, 101);
    expect(p.observe([], 106, "live", 1, 101)?.reason).toBe("firstblood");
    expect(p.observe([N("k", "kill", 200, { localId: "ORDER-2", killerId: "ORDER-2", assistIds: [] })], 207.5, "live", 1, 200, true)?.at).toBe(200); // 本人視点の既定の待ちは 7 秒
  });
  it("ただのキル・タワーでは流さず、決着の保留中・待機中も流さない", () => {
    const p = new HighlightPlanner();
    p.observe([], 100, "live", 1, null);
    expect(p.observe([N("k", "kill", 101), N("t", "tower", 102)], 110, "live", 1, 101)).toBeNull();
    p.observe([N("a", "ace", 111)], 111.2, "live", 1, 111);
    expect(p.observe([], 120, "ending", 1, 111)).toBeNull();
    expect(p.observe([], 121, "waiting", 1, 111)).toBeNull();
  });
  it("前のハイライトから間隔が短ければ流さず、古くなった場面は捨てる", () => {
    const p = new HighlightPlanner({ cooldownSec: 60, maxWaitSec: 20 });
    p.observe([], 100, "live", 1, null);
    p.observe([N("b", "baron", 101)], 101.2, "live", 1, 101);
    expect(p.observe([], 106, "live", 1, 101)).not.toBeNull();
    p.observe([N("m", "multikill", 120, { streak: 3, killer: "アーリ" })], 120.2, "live", 1, 120);
    expect(p.observe([], 126, "live", 1, 120)).toBeNull(); // 間隔 20 秒 < 60 秒
    expect(p.observe([], 170, "live", 1, 120)).toBeNull(); // 50 秒たって古い → 捨てる
  });
  it("別の試合になったら持ち越さない", () => {
    const p = new HighlightPlanner();
    p.observe([], 100, "live", 1, null);
    p.observe([N("b", "baron", 101)], 101.2, "live", 1, 101);
    expect(p.observe([N("x", "ace", 5)], 6, "live", 2, null)).toBeNull();
    expect(p.observe([], 20, "live", 2, null)).toBeNull();
  });
});

// ---- 11/25 の実戦で「適切な場面のリプレイになっていない」原因への対策（本人視点の場面選び・窓・打ち切り） ----
const ME = "ORDER-2";
/** 本人視点のキル（role: 本人が倒した・倒された・アシスト・無関係） */
const K = (id: string, at: number, role: "killer" | "victim" | "assist" | "none") => N(id, "kill", at, {
  localId: ME,
  killerId: role === "killer" ? ME : "ORDER-0", victimId: role === "victim" ? ME : "CHAOS-1", assistIds: role === "assist" ? [ME, "ORDER-3"] : ["ORDER-3"],
});

describe("本人視点で流す場面（遠くのキルは流さない）", () => {
  it("momentOf: 本人が倒した・倒された・アシストしたキルだけが場面。遠くのキルは数えない", () => {
    expect(momentOf(K("a", 1, "killer"), true)).toEqual({ relevant: true, score: 2 });
    expect(momentOf(K("v", 1, "victim"), true).score).toBe(2);
    expect(momentOf(K("s", 1, "assist"), true).score).toBe(1);
    expect(momentOf(K("b", 1, "victim"), true).relevant).toBe(true);
    expect(momentOf(K("c", 1, "assist"), true).relevant).toBe(true);
    expect(momentOf(K("d", 1, "none"), true).relevant).toBe(false);
    // 本人を特定できない（localId なし）なら、観戦と同じ扱いにはせず何も流さない
    expect(momentOf(N("e", "kill", 1), true).relevant).toBe(false);
    expect(localRole(K("a", 1, "killer"))).toBe("killer");
    expect(localRole(K("b", 1, "victim"))).toBe("victim");
    expect(localRole(K("c", 1, "assist"))).toBe("assist");
    expect(localRole(K("d", 1, "none"))).toBeNull();
  });
  it("momentOf: ドラゴン・ヘラルド・バロンは本人が倒した・アシストしたときだけ。エース・タワー・遠くの連続キルは本人視点では数えない", () => {
    const obj = (kind: Notice["kind"], role: "killer" | "assist" | "none", o: Partial<Notice> = {}) => N("o", kind, 1, { localId: ME, killerId: role === "killer" ? ME : "ORDER-0", assistIds: role === "assist" ? [ME] : [], ...o });
    for (const kind of ["dragon", "herald", "baron"] as const) {
      expect(momentOf(obj(kind, "killer"), true).relevant).toBe(true);
      expect(momentOf(obj(kind, "assist"), true).relevant).toBe(true);
      expect(momentOf(obj(kind, "none"), true).relevant).toBe(false);
    }
    expect(momentOf(obj("baron", "killer"), true).score).toBe(3);
    expect(momentOf(obj("dragon", "killer", { sub: "スティール" }), true).score).toBe(3);
    expect(momentOf(obj("ace", "killer"), true).relevant).toBe(false);
    expect(momentOf(obj("inhib", "killer"), true).relevant).toBe(false);
    expect(momentOf(obj("multikill", "none", { streak: 3 }), true).relevant).toBe(false);
    expect(momentOf(obj("multikill", "killer", { streak: 3 }), true)).toEqual({ relevant: true, score: 3 });
  });
  it("観戦は従来どおり: バロン・エースは流す理由、キルは交戦の長さだけに数える（score 0）", () => {
    expect(momentOf(N("b", "baron", 1), false)).toEqual({ relevant: true, score: 3 });
    expect(momentOf(N("k", "kill", 1), false)).toEqual({ relevant: true, score: 0 });
    expect(momentOf(N("t", "tower", 1), false).relevant).toBe(false);
    expect(momentOf(N("h", "herald", 1), false).relevant).toBe(false);
  });
  it("本人視点: 遠くのキルでは流さず、本人のキル・アシスト・デスで流す", () => {
    const p = new HighlightPlanner({ quietSec: 17, povQuietSec: 17, bufferSec: 60, cooldownSec: 0 });
    p.observe([], 100, "live", 1, null, true);
    expect(p.observe([K("far", 105, "none")], 123, "live", 1, 105, true)).toBeNull(); // 17秒たっても流さない
    expect(p.observe([K("far", 105, "none"), K("mine", 200, "killer")], 216, "live", 1, 200, true)).toBeNull(); // まだ16秒
    const c = p.observe([K("far", 105, "none"), K("mine", 200, "killer")], 217.1, "live", 1, 200, true);
    expect(c?.at).toBe(200);
    const q = new HighlightPlanner({ quietSec: 17, povQuietSec: 17, bufferSec: 60, cooldownSec: 0 });
    q.observe([], 100, "live", 1, null, true);
    expect(q.observe([K("as", 150, "assist")], 167.5, "live", 1, 150, true)?.at).toBe(150);
    const r = new HighlightPlanner({ quietSec: 17, povQuietSec: 17, bufferSec: 60, cooldownSec: 0 });
    r.observe([], 100, "live", 1, null, true);
    expect(r.observe([K("dead", 150, "victim")], 167.5, "live", 1, 150, true)?.at).toBe(150);
  });
  it("本人視点: 同じ交戦の最初から最後まで流し、最後のキルから静かになるまで待つ（最初のキルから数えない）", () => {
    const p = new HighlightPlanner({ quietSec: 17, povQuietSec: 17, bufferSec: 60, cooldownSec: 0 });
    p.observe([], 100, "live", 1, null, true);
    const fight = [K("k1", 200, "killer"), K("k2", 208, "assist"), K("k3", 215, "killer")];
    expect(p.observe(fight, 217.5, "live", 1, 215, true)).toBeNull();
    expect(p.observe(fight, 220, "live", 1, 215, true)).toBeNull(); // 最初のキルから 17 秒たったが、最後のキルからはまだ
    const c = p.observe(fight, 232.5, "live", 1, 215, true)!;
    expect(c.at).toBe(200); expect(c.lastAt).toBe(215);
    // 本人視点の窓: [200-5, 215+4.5] = 195..219.5 → 今 232.5 から見て 37.5 秒前から、24.5 秒流す
    expect(c.back).toBeCloseTo(232.5 - 195, 5);
    expect(c.len).toBeCloseTo(24.5, 5);
    expect(c.clipped).toBe(false);
  });
  it("12秒より空いた別の交戦はまとめない（重いほうを残す）", () => {
    const p = new HighlightPlanner({ quietSec: 17, povQuietSec: 17, bufferSec: 60, cooldownSec: 0 });
    p.observe([], 100, "live", 1, null, true);
    p.observe([K("a", 200, "killer")], 201, "live", 1, 200, true);
    p.observe([K("a", 200, "killer"), K("b", 215, "killer")], 216, "live", 1, 215, true); // 15秒空いた
    const c = p.observe([K("a", 200, "killer"), K("b", 215, "killer")], 233, "live", 1, 215, true)!;
    expect(c.at).toBe(215); // 同じ重さなら新しいほうに差し替わる
    expect(c.lastAt).toBe(215);
  });
});

describe("流す窓（最初の約9秒前〜最後の約3.5秒後・上限36秒・バッファーに収める）", () => {
  it("窓は [最初-8..10, 最後+3..4] を含み、今を超えない", () => {
    const w = planWindow(200, 215, 232.5, { bufferSec: 60 });
    expect(w.startAt).toBeGreaterThanOrEqual(200 - 10); expect(w.startAt).toBeLessThanOrEqual(200 - 8);
    expect(w.endAt).toBeGreaterThanOrEqual(215 + 3); expect(w.endAt).toBeLessThanOrEqual(215 + 4);
    expect(w.lenSec).toBeCloseTo(w.endAt - w.startAt, 6);
    expect(w.backSec).toBeCloseTo(232.5 - w.startAt, 6);
    expect(w.clipped).toBe(false);
    expect(HL_LEAD_SEC).toBeGreaterThanOrEqual(8); expect(HL_LEAD_SEC).toBeLessThanOrEqual(10);
    expect(HL_TAIL_SEC).toBeGreaterThanOrEqual(3); expect(HL_TAIL_SEC).toBeLessThanOrEqual(4);
    // 今が最後の出来事の直後なら、終わりは今を超えない
    expect(planWindow(200, 215, 216, { bufferSec: 60 }).endAt).toBe(216);
  });
  it("単独のキルの窓は 12.5 秒（最後の出来事より後ろ＝歩く・買い物の映像は入れない）", () => {
    const w = planWindow(300, 300, 317.3, { bufferSec: 60 });
    expect(w.lenSec).toBeCloseTo(HL_LEAD_SEC + HL_TAIL_SEC, 6);
    expect(w.endAt).toBeLessThan(300 + 4.01);
  });
  it("長さは 36 秒まで。超えるときは頭を削り、最後のキルと終わりは残す", () => {
    const w = planWindow(100, 140, 158, { bufferSec: 60 });
    expect(w.lenSec).toBeCloseTo(36, 6);
    expect(w.endAt).toBeCloseTo(143.5, 6);
    expect(w.startAt).toBeCloseTo(107.5, 6);
  });
  it("バッファー（40秒）に収まらなければ頭の助走だけ削る。終わりは動かさず、保存の余裕 2 秒を残す", () => {
    const w = planWindow(200, 215, 232.5, { bufferSec: 40 });
    expect(w.clipped).toBe(true);
    expect(w.backSec).toBeCloseTo(38, 6);
    expect(w.endAt).toBeCloseTo(218.5, 6);
    expect(w.startAt).toBeCloseTo(232.5 - 38, 6);
    // 60 秒なら収まる
    expect(planWindow(200, 215, 232.5, { bufferSec: 60 }).clipped).toBe(false);
    // 40 秒でも、短い交戦（単独キル）は収まる
    const s = planWindow(300, 300, 317.3, { bufferSec: 40 });
    expect(s.clipped).toBe(false); expect(s.backSec).toBeLessThanOrEqual(38);
  });
  it("minLenSec を指定すると短い場面は頭の助走を足す（既定は足さない）", () => {
    expect(planWindow(300, 300, 317.3, { bufferSec: 60, minLenSec: 20 }).lenSec).toBeCloseTo(20, 6);
  });
  it("プランナーの窓: 最後のキルの 17 秒後に出す窓が、40秒バッファーにも収まる（単独キル）", () => {
    const p = new HighlightPlanner({ quietSec: 17, povQuietSec: 17, bufferSec: 40, cooldownSec: 0 });
    p.observe([], 100, "live", 1, null, true);
    const c = p.observe([K("a", 200, "killer")], 217.2, "live", 1, 200, true)!;
    expect(c.back).toBeLessThanOrEqual(38); expect(c.clipped).toBe(false);
    expect(c.back - c.len).toBeCloseTo(217.2 - 204.5, 5); // 本人視点: 終わりは最後のキルの 4.5 秒後
  });
  it("本人視点の既定（11/27 実試合）: キルの 7 秒後に流し、キルの 5 秒前〜4.5 秒後（キルが真ん中）", () => {
    const p = new HighlightPlanner({ quietSec: 17, bufferSec: 40, cooldownSec: 0 });
    p.observe([], 100, "live", 1, null, true);
    expect(p.observe([K("a", 200, "victim")], 206.9, "live", 1, 200, true)).toBeNull();
    const c = p.observe([K("a", 200, "victim")], 207.1, "live", 1, 200, true)!;
    expect(c.role).toBe("victim"); expect(c.reason).toBe("デス（本人）");
    expect(c.len).toBeCloseTo(9.5, 5);
    expect(c.back).toBeCloseTo(207.1 - 195, 5);
    // 観戦は従来どおり 17 秒待つ
    const s = new HighlightPlanner({ quietSec: 17, bufferSec: 40, cooldownSec: 0 });
    s.observe([], 100, "live", 1, null, false);
    expect(s.observe([N("b", "baron", 200)], 207.1, "live", 1, null, false)).toBeNull();
  });
  it("本人のキル・デスはアシストより優先（待っているキルをアシストで上書きしない）", () => {
    const p = new HighlightPlanner({ bufferSec: 60, cooldownSec: 0, povQuietSec: 7 });
    p.observe([], 100, "live", 1, null, true);
    const ev = [K("mine", 200, "killer"), K("as", 213, "assist")];
    const c = p.observe(ev, 221, "live", 1, 213, true)!;
    expect(c.at).toBe(200); expect(c.role).toBe("killer");
  });
  it("流せなかった場面は間隔（cooldown）を使わない: release で次の場面をすぐ流せる", () => {
    const p = new HighlightPlanner({ bufferSec: 60, cooldownSec: 75, povQuietSec: 7 });
    p.observe([], 100, "live", 1, null, true);
    const c = p.observe([K("a", 200, "killer")], 208, "live", 1, 200, true)!;
    expect(c).not.toBeNull();
    const ev = [K("a", 200, "killer"), K("b", 220, "victim")];
    expect(p.observe(ev, 228, "live", 1, 220, true)).toBeNull(); // 間隔の内
    p.release(c);
    expect(p.observe(ev, 228.5, "live", 1, 220, true)?.at).toBe(220);
  });
  it("待ちの上限: バッファー 40 秒なら最後の出来事から 34 秒で捨てる（終わりが落ちる前）", () => {
    const p = new HighlightPlanner({ quietSec: 17, povQuietSec: 17, bufferSec: 40, cooldownSec: 1000 });
    p.observe([], 100, "live", 1, null, true);
    p.observe([K("a", 200, "killer")], 200.5, "live", 1, 200, true);
    expect(p.maxWaitSec).toBe(34);
    expect(p.observe([], 240, "live", 1, 200, true)).toBeNull();
  });
});

function fakeObs(o: { rb?: boolean; scene?: boolean; dur?: number; staleDuration?: number; saveEvent?: boolean; newSavedPath?: boolean; resetOnSwitch?: boolean; switchDelay?: number; keyframeMs?: number } = {}) {
  const calls: [string, any][] = [];
  const handlers = new Map<string, Set<(d: any) => void>>();
  let program = "LoL 本人視点";
  let rbActive = false;
  let cursor = 0;
  let lastReplay = "C:/rec/Replay 0.mkv";
  const obs: ObsLike = {
    async call(req, data) {
      calls.push([req, data]);
      switch (req) {
        case "GetSceneList": return { scenes: [{ sceneName: "LoL 本人視点" }, ...(o.scene === false ? [] : [{ sceneName: REPLAY_SCENE }])] };
        case "GetInputList": return { inputs: [{ inputName: REPLAY_INPUT }] };
        case "GetReplayBufferStatus": if (o.rb === false) throw new Error("replay buffer not configured"); return { outputActive: rbActive };
        case "StartReplayBuffer": rbActive = true; return {};
        case "SaveReplayBuffer":
          if (o.newSavedPath !== false && (o.saveEvent !== false || o.newSavedPath)) lastReplay = "C:/rec/Replay 1.mkv";
          if (o.saveEvent !== false) setTimeout(() => handlers.get("ReplayBufferSaved")?.forEach((h) => h({ savedReplayPath: lastReplay })), 5);
          return {};
        case "GetLastReplayBufferReplay": return { savedReplayPath: lastReplay };
        case "GetCurrentProgramScene": return { currentProgramSceneName: program };
        case "SetCurrentProgramScene":
          if (o.switchDelay) await new Promise((r) => setTimeout(r, o.switchDelay));
          program = data.sceneName;
          if (o.resetOnSwitch) { cursor = 0; o.resetOnSwitch = false; }
          return {};
        case "GetMediaInputStatus": {
          const duration = o.staleDuration ?? o.dur ?? 40000;
          o.staleDuration = undefined;
          return { mediaState: "OBS_MEDIA_STATE_PLAYING", mediaDuration: duration, mediaCursor: cursor };
        }
        case "SetMediaInputCursor": cursor = o.resetOnSwitch ? cursor : o.keyframeMs ? Math.floor(data.mediaCursor / o.keyframeMs) * o.keyframeMs : data.mediaCursor; return {};
        case "GetCurrentSceneTransition": return { transitionDuration: 0 };
        default: return {};
      }
    },
    on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, new Set()); handlers.get(ev)!.add(fn); },
    off(ev, fn) { handlers.get(ev)?.delete(fn); },
  };
  return { obs, calls, program: () => program };
}
const fast = () => Promise.resolve();
const measuredDuration = async () => 40000;

describe("OBS でリプレイを流す", () => {
  it("リプレイバッファーが無いプロファイル・シーンが無いときは準備できていないと言う", async () => {
    const a = new ObsReplay(fakeObs({ rb: false }).obs, fast);
    expect(await a.check()).toBe(false);
    expect(a.state.why).toContain("プロファイル");
    const b = new ObsReplay(fakeObs({ scene: false }).obs, fast);
    expect(await b.check()).toBe(false);
    expect(b.state.why).toContain(REPLAY_SCENE);
  });
  it("試合の外ではリプレイバッファーを開始せず、こちらで開始した分だけ止める", async () => {
    const f = fakeObs();
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    expect(await r.check(false)).toBe(false);
    expect(f.calls.some((c) => c[0] === "StartReplayBuffer")).toBe(false);
    expect(await r.check(true)).toBe(true);
    await r.stopIfOurs();
    expect(f.calls.filter((c) => c[0] === "StopReplayBuffer").length).toBe(1);
    // 本人が自分で開始していたもの（こちらは開始していない）は止めない
    const g = fakeObs();
    await g.obs.call("StartReplayBuffer"); g.calls.length = 0;
    const r2 = new ObsReplay(g.obs, fast, measuredDuration);
    expect(await r2.check(true)).toBe(true);
    await r2.stopIfOurs();
    expect(g.calls.some((c) => c[0] === "StopReplayBuffer")).toBe(false);
  });
  it("保存 → 読み込み → 場面の少し前へ頭出し → 流し終えたら元のシーンへ戻す", async () => {
    const f = fakeObs();
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    expect(await r.check()).toBe(true);
    const ev: string[] = [];
    const ok = await r.play(12, 0.05, () => ev.push("start"), (w) => ev.push(`end:${w}`));
    expect(ok).toBe(true);
    expect(ev).toEqual(["start", "end:done"]);
    expect(f.program()).toBe("LoL 本人視点");
    const set = f.calls.find((c) => c[0] === "SetInputSettings")!;
    expect(set[1].inputSettings.local_file).toBe("C:/rec/Replay 1.mkv");
    const cur = f.calls.find((c) => c[0] === "SetMediaInputCursor")!;
    expect(cur[1].mediaCursor).toBe(40000 - 12000);
    const order = f.calls.map((c) => c[0]).filter((n) => ["SaveReplayBuffer", "SetInputSettings", "SetCurrentProgramScene", "SetMediaInputCursor"].includes(n));
    expect(order).toEqual(["SaveReplayBuffer", "SetInputSettings", "SetMediaInputCursor", "SetCurrentProgramScene", "SetCurrentProgramScene"]);
    expect(r.state.lastSeek).toEqual({ wantMs: 28000, gotMs: 28000, durMs: 40000 });
  });
  it("頭出しが手前のキーフレームに止まっても流す（実機では1.7秒手前に止まった）", async () => {
    const f = fakeObs({ dur: 26717, keyframeMs: 3000 });
    const r = new ObsReplay(f.obs, fast, async () => 26717);
    await r.check();
    expect(await r.play(13, 0.05, () => {}, () => {})).toBe(true);
    expect(r.state.lastSeek).toEqual({ wantMs: 13717, gotMs: 12000, durMs: 26717 });
    expect(f.program()).toBe("LoL 本人視点");
  });
  it("頭出しが場面より後ろへずれたら流さない", async () => {
    const f = fakeObs();
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    await r.check();
    const call = f.obs.call.bind(f.obs);
    f.obs.call = async (req, data) => req === "GetMediaInputStatus" ? { mediaState: "OBS_MEDIA_STATE_PLAYING", mediaDuration: 40000, mediaCursor: 31000 } : call(req, data);
    expect(await r.play(12, 0.05, () => {}, () => {})).toBe(false);
  });
  it("切り替えで頭に戻されたら、位置を確かめて頭出しし直す", async () => {
    const f = fakeObs({ resetOnSwitch: true });
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    await r.check();
    await r.play(12, 0.05, () => {}, () => {});
    expect(f.calls.filter((c) => c[0] === "SetMediaInputCursor").length).toBe(2);
    expect(r.state.lastSeek?.gotMs).toBe(28000);
  });
  it("OBS が先に前回の尺を返しても、新しいファイルの尺で頭出しする", async () => {
    const f = fakeObs({ dur: 13000, staleDuration: 39000 });
    const r = new ObsReplay(f.obs, fast, async () => 13000);
    await r.check();
    expect(await r.play(8, 0.05, () => {}, () => {})).toBe(true);
    const seek = f.calls.find(([name]) => name === "SetMediaInputCursor");
    expect(seek?.[1].mediaCursor).toBe(5000);
    expect(r.state.lastSeek).toEqual({ wantMs: 5000, gotMs: 5000, durMs: 13000 });
  });
  it("途中で新しい交戦が始まったら、すぐ元のシーンへ戻す（戻すのは1回だけ）", async () => {
    const f = fakeObs();
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    await r.check();
    const ev: string[] = [];
    const p = r.play(12, 30, () => ev.push("start"), (w) => ev.push(`end:${w}`));
    for (let i = 0; i < 50 && !f.calls.some((c) => c[0] === "SetMediaInputCursor"); i++) await new Promise((x) => setTimeout(x, 5));
    await r.abort("fight");
    await p;
    expect(ev).toEqual(["start", "end:fight"]);
    expect(f.program()).toBe("LoL 本人視点");
    expect(r.state.playing).toBe(false);
  });
  it("保存の知らせがなく、パスが更新されないなら前回の別クリップを流さない", async () => {
    const f = fakeObs({ saveEvent: false });
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    await r.check();
    const ev: string[] = [];
    const ok = await r.play(12, 0.05, () => ev.push("start"), (w) => ev.push(`end:${w}`));
    expect(ok).toBe(false);
    expect(ev).toEqual(["end:error"]); // 読めないときは切り替えもしない
    expect(f.calls.some((c) => c[0] === "SetCurrentProgramScene" && c[1].sceneName === REPLAY_SCENE)).toBe(false);
    expect(f.program()).toBe("LoL 本人視点");
    expect(r.state.lastFile).toBeNull();
    expect(r.state.lastError).toContain("今回のリプレイ");
    expect(f.calls.some(([name]) => name === "SetInputSettings")).toBe(false);
  }, 10_000);
  it("保存の知らせがなくても、パスが更新されたら今回のクリップを流す", async () => {
    const f = fakeObs({ saveEvent: false, newSavedPath: true });
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    await r.check();
    expect(await r.play(8, 0.05, () => {}, () => {})).toBe(true);
    expect(r.state.lastFile).toBe("C:/rec/Replay 1.mkv");
  }, 10_000);
  it("生画面か試合が変わったら保存・切替を行わない", async () => {
    const f = fakeObs();
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    await r.check();
    const noop = () => {};
    expect(await r.play(8, 0.05, noop, noop, { liveScenes: ["別のシーン"] })).toBe(false);
    expect(f.calls.some(([name]) => name === "SaveReplayBuffer")).toBe(false);
    let valid = true;
    const playback = r.play(8, 0.05, noop, noop, { stillValid: () => valid });
    for (let i = 0; i < 20 && !f.calls.some(([name]) => name === "SaveReplayBuffer"); i++) await Promise.resolve();
    valid = false;
    expect(await playback).toBe(false);
    expect(f.calls.some(([name]) => name === "SetCurrentProgramScene")).toBe(false);
  });
  it("OBS の切り替え途中に取り消しても最後は生画面になる", async () => {
    const f = fakeObs({ switchDelay: 20 });
    const r = new ObsReplay(f.obs, fast, measuredDuration);
    await r.check();
    let started = false;
    const playback = r.play(8, 1, () => { started = true; }, () => {});
    while (!started) await new Promise((r) => setTimeout(r, 5));
    await r.abort("fight");
    expect(await playback).toBe(false);
    expect(f.program()).toBe("LoL 本人視点");
  });
  it("終わりは窓の終わりに固定する: 頭出しが手前のキーフレームに止まった分だけ長く流し、終わりは動かさない", async () => {
    const f = fakeObs({ dur: 26717, keyframeMs: 3000 });
    const r = new ObsReplay(f.obs, fast, async () => 26717);
    await r.check();
    const t0 = Date.now();
    expect(await r.play(13, 0.05, () => {}, () => {})).toBe(true);
    // 頭出し 13717 → 止まった位置 12000。終わりは 13717+50 = 13767 なので、約 1767 ミリ秒流す（長さ 50 ミリ秒のままなら即座に終わる）
    const took = Date.now() - t0;
    expect(took).toBeGreaterThan(1500); expect(took).toBeLessThan(2600);
  });
  it("保存にかかった時間を頭出しに足す（今から back 秒前＝保存の瞬間から back+遅れ 秒前）。バッファーの頭を超えるときは頭を削り、終わりは動かさない", async () => {
    const f = fakeObs();
    let n = 0;
    const clock = () => (n++ === 0 ? 0 : 3000); // 保存に 3 秒
    const r = new ObsReplay(f.obs, fast, measuredDuration, 0, undefined, clock);
    await r.check();
    let started: [number, number] | null = null;
    expect(await r.play(12, 0.05, (a, l) => { started = [a, l]; }, () => {}, { compensateSaveLatency: true })).toBe(true);
    expect(f.calls.find((c) => c[0] === "SetMediaInputCursor")![1].mediaCursor).toBe(40000 - 15000);
    expect(started).toEqual([15, 3]);
    // 頭を超える: back 50 秒・長さ 10 秒（バッファー 40 秒）→ 頭から。終わりは「今から 40 秒前」＝ファイルの頭 → 100 ミリ秒だけ流す
    const g = fakeObs();
    const r2 = new ObsReplay(g.obs, fast, measuredDuration);
    await r2.check();
    expect(await r2.play(50, 10, () => {}, () => {})).toBe(true);
    expect(r2.state.lastSeek).toEqual({ wantMs: 0, gotMs: 0, durMs: 40000 });
  });
  it("入りと戻りの切り替えの待ちは別々（戻りは軽く短い）", async () => {
    const f = fakeObs();
    const slept: number[] = [];
    const r = new ObsReplay(f.obs, (ms) => { slept.push(ms); return Promise.resolve(); }, measuredDuration, 430, 360);
    await r.check();
    expect(await r.play(12, 0.05, () => {}, () => {})).toBe(true);
    expect(slept).toContain(430);
    expect(slept).toContain(360);
    expect(slept.indexOf(430)).toBeLessThan(slept.indexOf(360));
  });
});
