import { describe, it, expect } from "vitest";
import { Autopilot, readConfig, autopilotEnabledByEnv, resolveWinner, sceneFor, stageOf, draftSnapshot, SCENE_DRAFT, SCENE_POV, SCENE_SPECTATOR, LOL_COLLECTION, type AutopilotDeps, type GameFacts, type Winner } from "../src/server/autopilot.js";
import { LOL_PROFILE } from "../src/server/castroute.js";
import { probeObsProcess } from "../src/server/obsproc.js";
import { FakeProcessList } from "../scripts/autopilot-fakes.js";
import { isProjectorTitle, listObsWindows, type ObsWindow } from "../src/server/projector.js";
import { LcuReader, eogWinner, parseCommandLine, parseLockfile, summarizeChampSelect, type LcuReading } from "../src/server/lcu.js";
import { hasPicture } from "../src/server/obs.js";
import { DraftController } from "../src/server/draft.js";
import { loadDDragon } from "../src/server/ddragon.js";

// ---------------------------------------------------------------- 偽物
class FakeObs {
  profile = "Untitled"; collection = "Untitled"; scene = "Untitled Scene";
  profiles = ["Untitled", LOL_PROFILE]; collections = ["Untitled", LOL_COLLECTION];
  scenes = ["Untitled Scene"] as string[];
  stream = false; record = false; replayBuf = false; vcam = false;
  /** 切替を断る（OBS が出力中を理由に断る場合の模擬） */
  refuse = false;
  /** OpenVideoMixProjector を断る／開いたときに窓の一覧へ足す */
  refuseProjector = false; onProjector: (() => void) | null = null;
  log: { req: string; data?: any }[] = [];
  draftItems: { sourceName: string; sceneItemId: number; sceneItemEnabled: boolean }[] = [];
  async call(req: string, data?: any): Promise<any> {
    this.log.push({ req, data });
    switch (req) {
      case "GetProfileList": return { currentProfileName: this.profile, profiles: this.profiles };
      case "GetSceneCollectionList": return { currentSceneCollectionName: this.collection, sceneCollections: this.collections };
      case "GetStreamStatus": return { outputActive: this.stream };
      case "GetRecordStatus": return { outputActive: this.record };
      case "GetReplayBufferStatus": return { outputActive: this.replayBuf };
      case "GetVirtualCamStatus": return { outputActive: this.vcam };
      case "SetCurrentProfile":
        if (this.refuse) throw new Error("プロファイルを切り替えられない（出力が動いている）");
        this.profile = data.profileName;
        if (this.profile === LOL_PROFILE) this.scenes = [SCENE_POV, SCENE_SPECTATOR, "LoL リプレイ"];
        return {};
      case "SetCurrentSceneCollection":
        this.collection = data.sceneCollectionName;
        if (this.collection === LOL_COLLECTION) { this.scenes = [SCENE_POV, SCENE_SPECTATOR, "LoL リプレイ"]; this.scene = SCENE_SPECTATOR; }
        return {};
      case "GetCurrentProgramScene": return { currentProgramSceneName: this.scene };
      case "GetSceneList": return { scenes: this.scenes.map((sceneName) => ({ sceneName })) };
      case "SetCurrentProgramScene": this.scene = data.sceneName; return {};
      case "CreateScene": this.scenes.push(data.sceneName); return {};
      case "GetInputList": return { inputs: [{ inputName: "CASTER" }] };
      case "CreateInput": return {};
      case "GetSceneItemList": return { sceneItems: this.draftItems };
      case "CreateSceneItem": this.draftItems.push({ ...data, sceneItemId: this.draftItems.length + 1 }); return {};
      case "OpenVideoMixProjector": if (this.refuseProjector) throw new Error("プロジェクターを開けない"); this.onProjector?.(); return {};
      default: return {};
    }
  }
  count(req: string, pred?: (d: any) => boolean) { return this.log.filter((l) => l.req === req && (!pred || pred(l.data))).length; }
}

const reading = (phase: string | null, extra: Partial<LcuReading> = {}): LcuReading => ({ connected: phase != null, phase, champSelect: null, eogWinner: null, error: null, tls: null, ...extra });
const game = (o: Partial<GameFacts> = {}): GameFacts => ({ hasVideo: false, liveReachable: false, mode: "idle", scene: "waiting", locked: false, holding: false, resultShown: false, outcome: null, localSide: null, replayPlaying: false, replayReady: false, ...o });

function harness(opts: { obs?: FakeObs | null; env?: Record<string, string>; enabled?: boolean; stored?: any; postGame?: boolean | "next-game" | "changed"; cover?: boolean; plist?: FakeProcessList; launchSkipped?: boolean } = {}) {
  let t = 0;
  const obs = opts.obs === undefined ? new FakeObs() : opts.obs;
  const h = {
    obs, g: game(), rd: reading(null), enabled: opts.enabled ?? true, running: true as boolean | null,
    launched: 0, shownResults: [] as { w: Winner; how: string }[], leaves: 0, sceneAtLeave: [] as (string | null)[], ops: [] as string[], gens: [] as string[], drafts: [] as any[], stored: (opts.stored ?? null) as any,
    route: { state: "blocked", why: "既定" }, replayChecks: 0, stopReplay: 0, covers: [] as boolean[], gameReady: false,
    /** OBS のウィンドウ一覧（null＝読めない）。obsGate があれば、列挙はその解放まで待つ */
    windows: [{ title: "OBS 32.1.2 - プロファイル: LoL JP Broadcast" }] as ObsWindow[] | null, windowReads: 0, obsGate: null as Promise<void> | null,
    adv(ms: number) { t += ms; },
  };
  const cfg = { ...readConfig({ LOLB_RESULT_DELAY_SEC: "4", LOLB_RESULT_HOLD_SEC: "10", LOLB_AUTO_RESTORE_AFTER_SEC: "30", ...opts.env } as any), pollMs: 1000 };
  const deps: AutopilotDeps = {
    now: () => t, wall: () => `T+${t}`, cfg, baseUrl: "http://127.0.0.1:47820", enabled: () => h.enabled,
    lcu: async () => h.rd, game: () => h.g,
    obs: () => h.obs as any, connectObs: async () => {},
    // plist があれば、本物と同じ probeObsProcess（偽の tasklist）を通す。起動すると偽の一覧へ obs64.exe が現れる
    obsRunning: async () => { if (!opts.plist) return h.running; const r = await probeObsProcess({ exec: opts.plist.exec }); return r === "running" ? true : r === "absent" ? false : null; },
    launchObs: () => { if (opts.launchSkipped) return { ok: false, skipped: true, why: "OBS のプロセスがある" }; h.launched++; opts.plist?.add("obs64.exe"); return { ok: true, why: "起動した" }; },
    route: () => h.route,
    refreshRoute: async () => { h.route = h.obs && h.obs.profile === LOL_PROFILE ? { state: "ok", why: "Speakers" } : { state: "blocked", why: "既定" }; },
    afterProfileSwitch: async () => { h.replayChecks++; },
    stopReplayIfOurs: async () => { h.stopReplay++; if (h.obs) h.obs.replayBuf = false; },
    newGeneration: (w) => { h.gens.push(w); },
    directorOp: (c) => { h.ops.push(c); },
    draft: (c) => { h.drafts.push(c); return { ok: true, noop: false }; },
    draftPhase: () => "BAN_1",
    champKey: (n) => ({ 103: "Ahri", 266: "Aatrox", 1: "Annie" } as Record<number, string>)[n] ?? null,
    confirmResult: (w, how) => { h.shownResults.push({ w, how }); h.g = { ...h.g, resultShown: true }; },
    prepareLeave: async () => { h.leaves++; h.sceneAtLeave.push(h.obs?.scene ?? null); h.ops.push("waiting"); return { covered: true, why: "待機カード" }; },
    postGame: opts.postGame === true ? async () => { h.ops.push("stats", "desk"); return { steps: ["stats", "desk"] }; }
      : opts.postGame ? async () => { h.ops.push("stats"); return { steps: ["stats", opts.postGame as string], stop: opts.postGame as "next-game" | "changed" }; } : undefined,
    store: { load: () => h.stored, save: (o) => { h.stored = o; } },
    obsWindows: async () => { h.windowReads++; if (h.obsGate) await h.obsGate; return h.windows; },
    sleep: async () => {},
    ...(opts.cover ? { holdCover: (on: boolean) => { h.covers.push(on); }, gameVideoReady: async () => h.gameReady } : {}),
  };
  if (obs) obs.onProjector = () => { h.windows?.push({ title: "プロジェクター - プレビュー" }); };
  const ap = new Autopilot(deps);
  return { ap, h, steps: () => ap.view().actions.map((a) => a.step), tick: async (ms = 1000) => { h.adv(ms); await ap.tick(); await ap.settle(); } };
}

// ---------------------------------------------------------------- 純粋な判断
describe("autopilot: 段階・シーン・勝者の判断", () => {
  it("gameflow の段階を番組の段へ（映像が消えた終了直後を「ロード中」にしない）", () => {
    const f = { hasVideo: false, sawGame: false, holding: false };
    expect(stageOf("ChampSelect", f)).toBe("champselect");
    expect(stageOf("GameStart", f)).toBe("loading");
    expect(stageOf("InProgress", f)).toBe("loading");
    expect(stageOf("InProgress", { ...f, hasVideo: true })).toBe("ingame");
    expect(stageOf("InProgress", { ...f, sawGame: true })).toBe("after");
    expect(stageOf("InProgress", { ...f, holding: true })).toBe("after");
    for (const p of ["WaitingForStats", "PreEndOfGame", "EndOfGame"]) expect(stageOf(p, f)).toBe("after");
    for (const p of [null, "None", "Lobby", "Matchmaking", "ReadyCheck", "TerminatedInError"]) expect(stageOf(p, f)).toBe("idle");
  });

  it("段階ごとのシーン: ピック画面・本人視点・観戦。観戦か本人視点か分かる前の試合中は決めない", () => {
    expect(sceneFor("champselect", "idle")).toBe(SCENE_DRAFT);
    expect(sceneFor("loading", "idle")).toBe(SCENE_DRAFT);
    expect(sceneFor("ingame", "pov")).toBe(SCENE_POV);
    expect(sceneFor("ingame", "spectator")).toBe(SCENE_SPECTATOR);
    expect(sceneFor("ingame", "idle")).toBeNull();
    expect(sceneFor("idle", "pov")).toBeNull();
    expect(sceneFor("after", "pov")).toBeNull();
  });

  it("本人視点: GameEnd の Win/Lose と本人のチームから青赤を決める", () => {
    const ok = (outcome: "Win" | "Lose", localSide: Winner) => { const r = resolveWinner({ mode: "pov", outcome, localSide, eog: null }); return r.kind === "ok" ? r.winner : r.kind; };
    expect(ok("Win", "ORDER")).toBe("ORDER");
    expect(ok("Lose", "ORDER")).toBe("CHAOS");
    expect(ok("Win", "CHAOS")).toBe("CHAOS");
    expect(ok("Lose", "CHAOS")).toBe("ORDER");
  });

  it("信号が食い違えば自動では出さない／足りなければ出さない／観戦は Live Client の Result を使わない", () => {
    const c = resolveWinner({ mode: "pov", outcome: "Win", localSide: "ORDER", eog: "CHAOS" });
    expect(c.kind).toBe("conflict");
    expect(resolveWinner({ mode: "pov", outcome: "Win", localSide: "ORDER", eog: "ORDER" })).toMatchObject({ kind: "ok", winner: "ORDER", verified: true });
    expect(resolveWinner({ mode: "pov", outcome: "Win", localSide: null, eog: null }).kind).toBe("none"); // 本人のチームが不明なら出さない
    expect(resolveWinner({ mode: "pov", outcome: null, localSide: "ORDER", eog: null }).kind).toBe("none");
    expect(resolveWinner({ mode: "spectator", outcome: "Win", localSide: "ORDER", eog: null }).kind).toBe("none");
    expect(resolveWinner({ mode: "spectator", outcome: "Win", localSide: null, eog: "CHAOS" })).toMatchObject({ kind: "ok", winner: "CHAOS" });
  });

  it("環境変数: LOLB_AUTOPILOT=0 で無効、既定の設定値", () => {
    expect(autopilotEnabledByEnv({} as any)).toBe(true);
    expect(autopilotEnabledByEnv({ LOLB_AUTOPILOT: "0" } as any)).toBe(false);
    const c = readConfig({} as any);
    expect(c).toMatchObject({ autoLaunchObs: true, autoRestore: false, resultDelaySec: 4 });
    expect(readConfig({ LOLB_AUTO_RESTORE: "1", LOLB_AUTO_LAUNCH_OBS: "0" } as any)).toMatchObject({ autoLaunchObs: false, autoRestore: true });
  });
});

// ---------------------------------------------------------------- 流れ
describe("autopilot: OBS のプロファイル切替", () => {
  it("出力が止まっているとき ChampSelect でプロファイルとコレクションを LoL 用へ切り替え、元の名前を記憶し、経路を確かめ直す", async () => {
    const { ap, h, tick, steps } = harness();
    h.rd = reading("ChampSelect");
    await tick();
    expect(h.obs!.profile).toBe(LOL_PROFILE);
    expect(h.obs!.collection).toBe(LOL_COLLECTION);
    expect(h.stored).toMatchObject({ profile: "Untitled", collection: "Untitled" });
    expect(h.route.state).toBe("ok");
    expect(h.replayChecks).toBeGreaterThan(0);
    const s = steps();
    expect(s.indexOf("profile-switch-requested")).toBeLessThan(s.indexOf("profile-switched"));
    expect(s.indexOf("profile-switched")).toBeLessThan(s.indexOf("route-ok"));
    expect(ap.view().obs.original).toEqual({ profile: "Untitled", collection: "Untitled" });
    // 2回目以降は切り替えない
    await tick();
    expect(h.obs!.count("SetCurrentProfile")).toBe(1);
  });

  it("配信・録画・リプレイバッファーが動いている間は延期し、理由を残して、止まったら次の回で切り替える", async () => {
    for (const k of ["stream", "record", "replayBuf"] as const) {
      const { ap, h, tick } = harness();
      (h.obs as any)[k] = true;
      h.rd = reading("ChampSelect");
      await tick(); await tick(2000);
      expect(h.obs!.count("SetCurrentProfile"), k).toBe(0);
      expect(h.obs!.count("SetCurrentSceneCollection"), k).toBe(0);
      const p = ap.view().pending.find((x) => x.what === "profile");
      expect(p?.reason, k).toMatch(/配信|録画|リプレイバッファー/);
      (h.obs as any)[k] = false;
      await tick(6000);
      expect(h.obs!.profile, k).toBe(LOL_PROFILE);
      expect(ap.view().pending.find((x) => x.what === "profile")).toBeUndefined();
    }
  });

  it("OBS が切替を断ったら理由を残して再試行する（失敗を成功に数えない）", async () => {
    const { ap, h, tick, steps } = harness();
    h.obs!.refuse = true;
    h.rd = reading("ChampSelect");
    await tick();
    expect(steps()).toContain("profile-switch");
    expect(ap.view().last.find((a) => a.step === "profile-switch")?.ok).toBe(false);
    expect(h.route.state).toBe("blocked");
    h.obs!.refuse = false;
    await tick(6000);
    expect(h.obs!.profile).toBe(LOL_PROFILE);
  });

  it("すでに LoL 用なら切り替えず、元の名前も記録しない", async () => {
    const o = new FakeObs(); o.profile = LOL_PROFILE; o.collection = LOL_COLLECTION; o.scenes = [SCENE_POV, SCENE_SPECTATOR, "LoL リプレイ"];
    const { h, tick } = harness({ obs: o });
    h.rd = reading("ChampSelect");
    await tick();
    expect(o.count("SetCurrentProfile") + o.count("SetCurrentSceneCollection")).toBe(0);
    expect(h.stored).toBeNull();
  });

  it("LoL 用のプロファイルが OBS に無ければ切り替えず、本人の作業として残す", async () => {
    const o = new FakeObs(); o.profiles = ["Untitled"];
    const { ap, h, tick } = harness({ obs: o });
    h.rd = reading("ChampSelect");
    await tick();
    expect(o.count("SetCurrentProfile")).toBe(0);
    expect(ap.view().manual.join("|")).toContain(LOL_PROFILE);
  });

  it("試合の外（Lobby）では OBS に何も送らない", async () => {
    const { h, tick } = harness();
    h.rd = reading("Lobby");
    await tick(); await tick();
    expect(h.obs!.log.map((l) => l.req).filter((r) => r.startsWith("Set") || r.startsWith("Create"))).toEqual([]);
    expect(h.launched).toBe(0);
  });
});

describe("autopilot: OBS の起動", () => {
  it("試合の流れが始まって OBS が動いていなければ起動する。つながるまで二重に起動しない", async () => {
    const { ap, h, tick, steps } = harness({ obs: null });
    h.running = false;
    h.rd = reading("ChampSelect");
    await tick(); await tick(); await tick();
    expect(h.launched).toBe(1);
    expect(steps()).toContain("obs-launch");
    expect(ap.view().pending.find((p) => p.what === "obs")).toBeTruthy();
    expect(ap.view().manual.join("|")).toContain("Go Live");
  });
  it("プロセスは動いているが WebSocket につながらないときは起動しない（二重起動の防止）", async () => {
    const { ap, h, tick } = harness({ obs: null });
    h.running = true;
    h.rd = reading("ChampSelect");
    await tick();
    expect(h.launched).toBe(0);
    expect(ap.view().pending.find((p) => p.what === "obs")?.reason).toMatch(/obs-websocket/);
  });
  it("LOLB_AUTO_LAUNCH_OBS=0 なら起動しない（プロセスが無いと確かめられても）", async () => {
    const { h, tick } = harness({ obs: null, env: { LOLB_AUTO_LAUNCH_OBS: "0" } });
    h.running = false;
    h.rd = reading("ChampSelect");
    await tick();
    expect(h.launched).toBe(0);
  });
});

describe("autopilot: OBS の二重起動の防止（11/25 の実例: 起動に2.5分かかる OBS の最中に二つ目を起動した）", () => {
  const obsPending = (ap: Autopilot) => ap.view().pending.find((p) => p.what === "obs")?.reason ?? "";

  it("既存の OBS プロセスがあれば、WebSocket につながらなくても、いつまでも起動しない（起動の猶予を過ぎても）", async () => {
    const plist = new FakeProcessList(null, ["obs64.exe"]);
    const { ap, h, tick, steps } = harness({ obs: null, plist });
    h.rd = reading("ChampSelect");
    for (let i = 0; i < 40; i++) await tick(10_000); // 400 秒
    expect(h.launched).toBe(0);
    expect(steps()).not.toContain("obs-launch");
    expect(obsPending(ap)).toMatch(/obs-websocket/); // 起動の猶予（自分で起動していないので無し）を過ぎた通常の案内
  });

  it("起動した OBS の立ち上がりが遅くても（170秒）二つ目を起動しない。「OBS の起動を待っています」を出し、つながったら進む", async () => {
    const plist = new FakeProcessList();
    const { ap, h, tick, steps } = harness({ obs: null, plist });
    h.rd = reading("ChampSelect");
    await tick(); // 起動する
    expect(h.launched).toBe(1);
    expect(plist.has("obs64.exe")).toBe(true);
    for (let i = 0; i < 17; i++) await tick(10_000); // 約170秒、つながらない
    expect(h.launched).toBe(1);
    expect(steps().filter((s) => s === "obs-launch")).toHaveLength(1);
    expect(obsPending(ap)).toMatch(/OBS の起動を待っています/);
    expect(obsPending(ap)).toMatch(/最大 180 秒/);
    h.obs = new FakeObs(); // 2.5分後にやっとつながる
    await tick(5000);
    expect(obsPending(ap)).toBe("");
    expect(h.launched).toBe(1);
  });

  it("プロセス一覧が読めない（tasklist の失敗・時間切れ）間は、猶予の内外を問わず起動しない（実例の再現）", async () => {
    const plist = new FakeProcessList();
    const { ap, h, tick } = harness({ obs: null, plist });
    h.rd = reading("ChampSelect");
    await tick(); // 1つ目を起動
    expect(h.launched).toBe(1);
    plist.failing = true; // 重くなって tasklist が失敗する
    for (let i = 0; i < 6; i++) await tick(10_000); // 60 秒（まだ猶予の中）
    expect(obsPending(ap)).toMatch(/OBS の起動を待っています/);
    for (let i = 0; i < 20; i++) await tick(10_000); // 猶予（180秒）を過ぎる
    expect(h.launched).toBe(1);
    expect(obsPending(ap)).toMatch(/読めない/);
    plist.failing = false; // 読めるようになり、OBS はまだ動いている
    await tick(10_000);
    expect(h.launched).toBe(1);
  });

  it("OBS が終了してプロセスが無いと確かめられれば、再び起動してよい（落ちた・閉じられた）", async () => {
    const plist = new FakeProcessList();
    const { h, tick, steps } = harness({ obs: null, plist });
    h.rd = reading("ChampSelect");
    await tick();
    expect(h.launched).toBe(1);
    plist.remove("obs64.exe"); // 起動の直後に落ちた
    await tick(5000); // 起動から数秒: プロセスが一覧に現れるまでの間は、まだ起動しない
    expect(h.launched).toBe(1);
    await tick(20_000); // 15 秒を過ぎても無い
    expect(h.launched).toBe(2);
    expect(plist.has("obs64.exe")).toBe(true);
    expect(steps().filter((s) => s === "obs-launch")).toHaveLength(2);
  });

  it("つながっていた OBS が閉じられ、プロセスも無ければ、次の回で起動する", async () => {
    const plist = new FakeProcessList(null, ["obs64.exe"]);
    const { h, tick } = harness({ plist });
    h.rd = reading("ChampSelect");
    await tick(); await tick();
    expect(h.launched).toBe(0);
    h.obs = null; plist.remove("obs64.exe"); // 本人が OBS を閉じた
    await tick(); await tick();
    expect(h.launched).toBe(1);
  });

  it("起動の直前の再確認でプロセスが見つかったとき（skipped）は、起動と数えず、記録せず、次の回でまた確かめる", async () => {
    const { ap, h, tick, steps } = harness({ obs: null, launchSkipped: true });
    h.running = false;
    h.rd = reading("ChampSelect");
    for (let i = 0; i < 5; i++) await tick(10_000);
    expect(steps()).not.toContain("obs-launch");
    expect(ap.view().manual.join("|")).not.toContain("3回");
    expect(obsPending(ap)).toMatch(/OBS の起動を待っています/);
  });

  it("起動の猶予は LOLB_OBS_START_GRACE_SEC で変えられる（既定 180 秒）", () => {
    expect(readConfig({} as any).obsStartGraceSec).toBe(180);
    expect(readConfig({ LOLB_OBS_START_GRACE_SEC: "240" } as any).obsStartGraceSec).toBe(240);
  });

  it("running が null（読めない）の素の注入でも、起動しない", async () => {
    const { h, tick } = harness({ obs: null });
    h.running = null;
    h.rd = reading("ChampSelect");
    for (let i = 0; i < 5; i++) await tick(10_000);
    expect(h.launched).toBe(0);
  });
});

describe("autopilot: シーンの選択", () => {
  async function toLol(h: ReturnType<typeof harness>["h"], tick: () => Promise<void>) { h.rd = reading("ChampSelect"); await tick(); }

  it("ChampSelect→ピック画面（無ければ /draft のシーンを足す）、InProgress の本人視点→本人視点、観戦→観戦。同じ段では何度も切り替えない", async () => {
    const { ap, h, tick, steps } = harness();
    h.rd = reading("ChampSelect", { champSelect: { ownSide: "blue", bans: { blue: [103], red: [null] }, picks: { blue: [266], red: [] }, hasBans: true, finalization: false } });
    await tick();
    expect(h.obs!.scene).toBe(SCENE_DRAFT);
    expect(steps()).toContain("draft-scene-created");
    expect(h.drafts[0]).toMatchObject({ cmd: "start", mode: "normal", ownSide: "blue" });
    const snap = h.drafts.find((d) => d.cmd === "snapshot");
    expect(snap).toMatchObject({ bans: { blue: ["Ahri"], red: [null] }, picks: { blue: ["Aatrox"], red: [] }, noBans: false });
    await tick();
    expect(h.obs!.count("SetCurrentProgramScene", (d) => d.sceneName === SCENE_DRAFT)).toBe(1);

    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "pov", scene: "waiting" });
    await tick();
    expect(h.obs!.scene).toBe(SCENE_POV);
    expect(h.ops).toContain("live");
    await tick(); await tick();
    expect(h.obs!.count("SetCurrentProgramScene", (d) => d.sceneName === SCENE_POV)).toBe(1);
    expect(ap.view().stage).toBe("ingame");
  });

  it("観戦（activeplayer なし）は LoL 観戦。判定前は待つ", async () => {
    const { ap, h, tick, steps } = harness();
    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "idle" });
    await tick();
    expect(steps().some((s) => s.startsWith("scene:"))).toBe(false);
    expect(ap.view().pending.find((p) => p.what === "scene")).toBeTruthy();
    h.g = game({ hasVideo: true, mode: "spectator" });
    await tick();
    expect(steps()).toContain(`scene:${SCENE_SPECTATOR}`);
    expect(h.obs!.scene).toBe(SCENE_SPECTATOR);
    expect(ap.view().pending.find((p) => p.what === "scene")).toBeUndefined();
  });

  it("自動ハイライトのリプレイ中・本人が場面を固定している間は切り替えず、終わったら切り替える", async () => {
    const { ap, h, tick } = harness();
    await toLol(h, tick);
    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "pov", replayPlaying: true, scene: "replay" });
    await tick();
    expect(h.obs!.scene).not.toBe(SCENE_POV);
    expect(ap.view().pending.find((p) => p.what === "scene")?.reason).toMatch(/リプレイ/);
    h.g = game({ hasVideo: true, mode: "pov", locked: true });
    await tick();
    expect(h.obs!.scene).not.toBe(SCENE_POV);
    h.g = game({ hasVideo: true, mode: "pov" });
    await tick();
    expect(h.obs!.scene).toBe(SCENE_POV);
  });

  it("手で替えたシーンは、同じ段のあいだ戻さない（段の変わり目でだけ動く）", async () => {
    const { h, tick } = harness();
    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "pov" });
    await tick(); await tick();
    expect(h.obs!.scene).toBe(SCENE_POV);
    h.obs!.scene = SCENE_SPECTATOR; // 本人が手で替えた
    await tick(); await tick();
    expect(h.obs!.scene).toBe(SCENE_SPECTATOR);
  });

  it("再起動後や戻り損ねたリプレイシーンから生の本人視点へ戻す", async () => {
    const { h, tick } = harness();
    await toLol(h, tick);
    h.rd = reading("InProgress");
    h.g = game({ hasVideo: true, mode: "pov", scene: "live" });
    h.obs!.scene = "LoL リプレイ";
    await tick();
    expect(h.obs!.scene).toBe(SCENE_POV);

    h.obs!.scene = "LoL リプレイ";
    h.g.replayPlaying = true;
    await tick();
    expect(h.obs!.scene).toBe("LoL リプレイ");
    h.g.replayPlaying = false;
    await tick();
    expect(h.obs!.scene).toBe(SCENE_POV);
  });

  it("新しい試合の流れの始まりで世代を進める（同じ顔ぶれの練習試合でも古い結果・決着待ちを持ち越さない）", async () => {
    const { h, tick } = harness();
    h.rd = reading("ChampSelect"); await tick();
    expect(h.gens).toEqual(["autopilot:champselect"]);
    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "pov" }); await tick();
    expect(h.gens.length).toBe(1);
    h.rd = reading("Lobby"); h.g = game(); await tick();
    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "pov" }); await tick(); // 練習ツール: ロビーからいきなり試合
    expect(h.gens.length).toBe(2);
  });
});

describe("autopilot: 勝敗の自動表示", () => {
  async function playUntilEnd(opts: { mode?: string; outcome?: "Win" | "Lose" | null; localSide?: Winner | null; env?: Record<string, string> } = {}) {
    const x = harness({ env: opts.env });
    x.h.rd = reading("InProgress");
    x.h.g = game({ hasVideo: true, mode: opts.mode ?? "pov", localSide: opts.localSide === undefined ? "ORDER" : opts.localSide });
    await x.tick(); await x.tick();
    x.h.g = { ...x.h.g, holding: true, scene: "ending", outcome: opts.outcome === undefined ? "Win" : opts.outcome };
    return x;
  }

  it("GameEnd の Win/Lose と本人のチームから、ネクサス爆発の後 4〜5秒で正しい青赤を出す", async () => {
    for (const [outcome, side, want] of [["Win", "ORDER", "ORDER"], ["Lose", "ORDER", "CHAOS"], ["Win", "CHAOS", "CHAOS"], ["Lose", "CHAOS", "ORDER"]] as const) {
      const { h, tick } = await playUntilEnd({ outcome, localSide: side });
      await tick(0); // GameEnd を最初に見た回
      await tick(3000);
      expect(h.shownResults, `${outcome}/${side} 3秒では出さない`).toEqual([]);
      await tick(1500);
      expect(h.shownResults, `${outcome}/${side}`).toEqual([{ w: want, how: "program" }]);
    }
  });

  it("GameEnd 後に Live Client が止まって映像が消えても、単調時計で数えて勝敗を出す（Program の時刻に頼らない）", async () => {
    const { h, tick } = await playUntilEnd({ outcome: "Win" });
    await tick(0);
    h.g = { ...h.g, hasVideo: false, liveReachable: false }; // API が止まった
    h.rd = reading("InProgress");
    await tick(2000); await tick(2500);
    expect(h.shownResults).toEqual([{ w: "ORDER", how: "program" }]);
  });

  it("LCU の確定結果と一致すれば verified、食い違えば自動では出さず手動を残す", async () => {
    const a = await playUntilEnd({ outcome: "Win", localSide: "ORDER" });
    a.h.rd = reading("EndOfGame", { eogWinner: "ORDER" });
    await a.tick(0); await a.tick(4500);
    expect(a.h.shownResults).toEqual([{ w: "ORDER", how: "verified" }]);

    const b = await playUntilEnd({ outcome: "Win", localSide: "ORDER" });
    b.h.rd = reading("EndOfGame", { eogWinner: "CHAOS" });
    await b.tick(0); await b.tick(4500); await b.tick(5000);
    expect(b.h.shownResults).toEqual([]);
    expect(b.ap.view().result.withheld).toBe(true);
    expect(b.ap.view().manual.join("|")).toMatch(/食い違/);
    expect(b.steps()).toContain("result-withheld");
  });

  it("本人のチームが分からない・観戦で勝者の信号が無いときは出さず、30秒後に手動が要ると記録する", async () => {
    const a = await playUntilEnd({ outcome: "Win", localSide: null });
    await a.tick(0); await a.tick(5000);
    expect(a.h.shownResults).toEqual([]);
    const b = await playUntilEnd({ mode: "spectator", outcome: "Win" });
    await b.tick(0); await b.tick(5000);
    expect(b.h.shownResults).toEqual([]);
    for (let i = 0; i < 6; i++) await b.tick(5000);
    expect(b.steps()).toContain("result-no-signal");
    expect(b.ap.view().manual.join("|")).toContain("手動");
  });

  it("本人が先に手動で出したら、自動では上書きしない", async () => {
    const { h, tick } = await playUntilEnd({ outcome: "Win" });
    h.g = { ...h.g, resultShown: true };
    await tick(0); await tick(5000);
    expect(h.shownResults).toEqual([]);
  });

  it("出したあとで LCU の確定結果が違うと分かったら、確定結果へ直す", async () => {
    const { h, tick, steps } = await playUntilEnd({ outcome: "Win" });
    await tick(0); await tick(4500);
    expect(h.shownResults).toEqual([{ w: "ORDER", how: "program" }]);
    h.rd = reading("EndOfGame", { eogWinner: "CHAOS" });
    await tick(1000);
    expect(h.shownResults.at(-1)).toEqual({ w: "CHAOS", how: "verified" });
    expect(steps()).toContain("result-corrected");
  });
});

describe("autopilot: 試合のあと（待機カード・元へ戻す）", () => {
  it("結果を出して10秒後、クライアントがロビーへ戻る前に待機カードを出し、Program が覆われたのを確かめる", async () => {
    const { h, tick, steps } = harness();
    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "pov", localSide: "ORDER" });
    await tick(); await tick();
    h.g = { ...h.g, holding: true, scene: "ending", outcome: "Win" };
    await tick(0); await tick(4500);
    expect(h.shownResults.length).toBe(1);
    h.rd = reading("EndOfGame", { eogWinner: "ORDER" });
    await tick(3000);
    expect(h.leaves).toBe(0); // 結果を見せている間は待つ
    await tick(8000);
    expect(h.leaves).toBe(1);
    await tick(); await tick();
    expect(h.leaves).toBe(1); // 1回だけ
    const s = steps();
    expect(s.indexOf("result-auto")).toBeLessThan(s.indexOf("leave-prepared"));
  });

  it("試合の画面が出ているうちは 戦績 → 実況席 → 待機 の順。ロビーへ戻った後はすぐ待機", async () => {
    const a = harness({ postGame: true });
    a.h.rd = reading("InProgress"); a.h.g = game({ hasVideo: true, mode: "pov", localSide: "ORDER" });
    await a.tick(); await a.tick();
    a.h.g = { ...a.h.g, holding: true, scene: "ending", outcome: "Win" };
    await a.tick(0); await a.tick(4500);
    a.h.rd = reading("EndOfGame", { eogWinner: "ORDER" });
    await a.tick(3000); await a.tick(8000);
    expect(a.h.ops.filter((o) => ["stats", "desk", "waiting"].includes(o))).toEqual(["stats", "desk", "waiting"]);
    expect(a.steps().indexOf("post-game")).toBeLessThan(a.steps().indexOf("leave-prepared"));
    // ロビーへ戻った（idle）なら挟まない
    const b = harness({ postGame: true });
    b.h.rd = reading("InProgress"); b.h.g = game({ hasVideo: true, mode: "pov", localSide: "ORDER" });
    await b.tick(); await b.tick();
    b.h.rd = reading("Lobby"); b.h.g = game();
    await b.tick(); await b.tick();
    expect(b.h.ops).not.toContain("stats");
    expect(b.h.leaves).toBe(1);
  });

  it("試合後の流れが途中で止まった（次の試合へ・本人が別の場面へ）ら、待機で上書きしない", async () => {
    for (const stop of ["next-game", "changed"] as const) {
      const a = harness({ postGame: stop });
      a.h.rd = reading("InProgress"); a.h.g = game({ hasVideo: true, mode: "pov", localSide: "ORDER" });
      await a.tick(); await a.tick();
      a.h.g = { ...a.h.g, holding: true, scene: "ending", outcome: "Win" };
      await a.tick(0); await a.tick(4500);
      a.h.rd = reading("EndOfGame", { eogWinner: "ORDER" });
      await a.tick(3000); await a.tick(8000);
      expect(a.h.ops).toContain("stats");
      expect(a.h.leaves).toBe(0);
      expect(a.steps()).toContain("post-game");
    }
  });

  it("ピックのドッジ（ChampSelect → Lobby）で、Program をピックの前のシーンへ戻してから待機で覆う", async () => {
    const { h, tick } = harness();
    h.rd = reading("ChampSelect");
    await tick(); await tick();
    expect(h.obs!.scene).toBe(SCENE_DRAFT);
    h.rd = reading("Lobby"); h.g = game();
    await tick(); await tick();
    expect(h.obs!.scene).toBe(SCENE_SPECTATOR);
    expect(h.leaves).toBe(1);
    expect(h.sceneAtLeave).toEqual([SCENE_SPECTATOR]);
  });

  it("ドッジの瞬間に OBS がピックのシーンから戻せなくても、試合の外のあいだ次の tick で戻し直す", async () => {
    const { h, tick } = harness();
    h.rd = reading("ChampSelect");
    await tick(); await tick();
    expect(h.obs!.scene).toBe(SCENE_DRAFT);
    const o = h.obs!; const call = o.call.bind(o); let fails = 1;
    (o as any).call = async (req: string, data?: any) => { if (req === "SetCurrentProgramScene" && data?.sceneName !== SCENE_DRAFT && fails-- > 0) throw new Error("一時的に切り替えられない"); return call(req, data); };
    h.rd = reading("Lobby"); h.g = game();
    await tick();
    expect(o.scene).toBe(SCENE_DRAFT);
    await tick();
    expect(o.scene).toBe(SCENE_SPECTATOR);
  });

  it("勝者が分からない観戦でも、20秒たてば待機カードへ（ロビーを映さない）", async () => {
    const { h, tick } = harness();
    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "spectator" });
    await tick(); await tick();
    h.g = { ...h.g, holding: true, scene: "ending" };
    h.rd = reading("EndOfGame");
    await tick(0); await tick(10000);
    expect(h.leaves).toBe(0);
    await tick(11000);
    expect(h.leaves).toBe(1);
  });

  it("既定では元のプロファイルへ戻さない（友達への中継を壊さない）", async () => {
    const { h, tick } = harness();
    h.rd = reading("ChampSelect"); await tick();
    expect(h.obs!.profile).toBe(LOL_PROFILE);
    h.rd = reading("Lobby"); h.g = game();
    await tick(); await tick(40_000); await tick(40_000);
    expect(h.obs!.profile).toBe(LOL_PROFILE);
    expect(h.obs!.count("SetCurrentProfile", (d) => d.profileName === "Untitled")).toBe(0);
  });

  it("LOLB_AUTO_RESTORE=1 のときだけ、試合の外が続いた後に元の名前へ戻す。リプレイバッファーはこちらの分を先に止める", async () => {
    const { ap, h, tick, steps } = harness({ env: { LOLB_AUTO_RESTORE: "1" } });
    h.rd = reading("ChampSelect"); await tick();
    h.obs!.replayBuf = true; // 試合中にこちらが開始したバッファー
    h.rd = reading("Lobby"); h.g = game();
    await tick(); await tick(10_000);
    expect(h.obs!.profile).toBe(LOL_PROFILE); // まだ（30秒未満）
    await tick(30_000);
    expect(h.stopReplay).toBeGreaterThan(0);
    expect(h.obs!.profile).toBe("Untitled");
    expect(h.obs!.collection).toBe("Untitled");
    expect(steps()).toContain("restore");
    expect(ap.view().obs.original).toBeNull();
  });

  it("元へ戻すのも、配信・録画が動いていれば延期する／試合の流れが再開したら戻さない", async () => {
    const { ap, h, tick } = harness({ env: { LOLB_AUTO_RESTORE: "1" } });
    h.rd = reading("ChampSelect"); await tick();
    h.rd = reading("Lobby"); h.g = game(); h.obs!.record = true;
    await tick(); await tick(40_000); await tick(40_000);
    expect(h.obs!.profile).toBe(LOL_PROFILE);
    expect(ap.view().pending.find((p) => p.what === "restore")).toBeTruthy();
    h.rd = reading("ChampSelect"); await tick(); await tick(60_000);
    expect(h.obs!.profile).toBe(LOL_PROFILE);
  });

  it("再起動しても元の名前を覚えている（記憶ファイル）ので、元へ戻せる", async () => {
    const stored = { profile: "仕事用", collection: "仕事用", savedAt: "x" };
    const o = new FakeObs(); o.profiles = ["仕事用", LOL_PROFILE]; o.collections = ["仕事用", LOL_COLLECTION];
    o.profile = LOL_PROFILE; o.collection = LOL_COLLECTION; o.scenes = [SCENE_POV, SCENE_SPECTATOR, "LoL リプレイ"];
    const { h, tick } = harness({ obs: o, stored, env: { LOLB_AUTO_RESTORE: "1" } });
    h.rd = reading("Lobby");
    await tick(); await tick(40_000);
    // 試合の流れが一度も無いので leave は走らないが、restore は記憶から動く
    expect(o.profile).toBe("仕事用");
    expect(h.stored).toBeNull();
  });
});

describe("autopilot: 無効", () => {
  it("無効のあいだは何もしない（OBS にも LCU 起点の動作にも触れない）", async () => {
    const { ap, h, tick } = harness({ enabled: false });
    h.rd = reading("ChampSelect");
    await tick(); await tick();
    expect(h.obs!.log).toEqual([]);
    expect(h.launched).toBe(0);
    expect(ap.view().stage).toBe("off");
    expect(ap.view().enabled).toBe(false);
  });
});

// ---------------------------------------------------------------- LCU の読み取り
describe("lcu: lockfile・チャンピオン選択・勝者の読み取り", () => {
  it("lockfile と LeagueClientUx のコマンドラインから接続情報を取る（https 以外は拒否）", () => {
    expect(parseLockfile("LeagueClient:1234:50321:abc-DEF_9:https\n")).toEqual({ port: 50321, password: "abc-DEF_9", source: "lockfile" });
    expect(parseLockfile("LeagueClient:1234:50321:pw:http")).toBeNull();
    expect(parseLockfile("broken")).toBeNull();
    expect(parseCommandLine(`"C:\\x\\LeagueClientUx.exe" "--app-port=51000" "--remoting-auth-token=Tok_en-1" --riotclient-port=1`)).toEqual({ port: 51000, password: "Tok_en-1", source: "process" });
    expect(parseCommandLine("nothing")).toBeNull();
  });

  it("gameflow-phase は引用符つきの文字列。ChampSelect なら session、終了なら eog を読み、パスワードは結果に出ない", async () => {
    const calls: string[] = [];
    const client: any = { tls: "loopback-unverified", lastError: null, get: async (p: string) => { calls.push(p);
      if (p.endsWith("gameflow-phase")) return { status: 200, body: "ChampSelect" };
      if (p.endsWith("session")) return { status: 200, body: { localPlayerCellId: 1, myTeam: [{ cellId: 1, team: 1 }], actions: [[{ id: 1, type: "ban", actorCellId: 1, championId: 103, completed: true }, { id: 2, type: "ban", actorCellId: 6, championId: 0, completed: true }], [{ id: 5, type: "pick", actorCellId: 0, championId: 266, completed: true }, { id: 6, type: "pick", actorCellId: 5, championId: 1, completed: false }]], timer: { phase: "BAN_PICK" } } };
      return { status: 404, body: {} }; } };
    const r = await new LcuReader(client).read();
    expect(r.phase).toBe("ChampSelect");
    expect(r.champSelect).toEqual({ ownSide: "blue", bans: { blue: [103], red: [null] }, picks: { blue: [266], red: [] }, hasBans: true, finalization: false });
    expect(JSON.stringify(r)).not.toMatch(/password|riot:/i);
    const c2: any = { tls: null, lastError: "no-client", get: async () => { throw new Error("no-client"); } };
    expect(await new LcuReader(c2).read()).toMatchObject({ connected: false, phase: null, error: "no-client" });
    const c3: any = { tls: null, lastError: null, get: async (p: string) => p.endsWith("gameflow-phase") ? { status: 200, body: "EndOfGame" } : { status: 200, body: { teams: [{ teamId: 100, isWinningTeam: false }, { teamId: 200, isWinningTeam: true }] } } };
    expect(await new LcuReader(c3).read()).toMatchObject({ phase: "EndOfGame", eogWinner: "CHAOS" });
  });

  it("手番の無いモードは確定した選択から、勝者は teams か本人の勝敗から", () => {
    const s = summarizeChampSelect({ myTeam: [{ cellId: 0, team: 2, championId: 103 }], theirTeam: [{ cellId: 5, championId: 0 }], actions: [] });
    expect(s).toMatchObject({ ownSide: "red", hasBans: false });
    expect(s!.picks.red).toEqual([103]);
    expect(eogWinner({ teams: [{ teamId: 100, isWinningTeam: true }, { teamId: 200, isWinningTeam: false }] })).toBe("ORDER");
    expect(eogWinner({ teams: [], localPlayer: { teamId: 200, stats: { WIN: 1 } } })).toBe("CHAOS");
    expect(eogWinner({ localPlayer: { teamId: 100, stats: { LOSE: 1 } } })).toBeNull();
    expect(eogWinner(null)).toBeNull();
  });
});

describe("draft: LCU のバン・ピックを丸ごと反映（snapshot）", () => {
  const dd = loadDDragon();
  const start = () => { const c = new DraftController(dd, () => 0); c.apply({ cmd: "start", mode: "normal", ownSide: "blue" }); c.apply({ cmd: "next" }); return c; };

  it("ランクのバンは同時なので、手番の順序を問わず確定済みを入れられ、残りの手番へ進む", () => {
    const c = start();
    // 赤だけ先に3バン・青は1バン（手番の順序なら断られる並び）
    const r = c.apply({ cmd: "snapshot", bans: { blue: ["Ahri"], red: ["Annie", null, "Aatrox"] }, picks: { blue: [], red: [] } });
    expect(r.ok).toBe(true);
    const v = c.publicView();
    expect(v.phase).toBe("BAN_1");
    expect(v.bans.red[0].champ?.en).toBe("Annie");
    expect(v.bans.red[1].state).toBe("pass");
    expect(v.bans.blue[0].champ?.en).toBe("Ahri");
    // 同じ内容をもう一度送っても変化なし
    expect(c.apply({ cmd: "snapshot", bans: { blue: ["Ahri"], red: ["Annie", null, "Aatrox"] }, picks: { blue: [], red: [] } })).toMatchObject({ ok: true, noop: true });
  });

  it("全部そろえば最終確認（FINAL）へ。バンなしのモードは全バン枠を「なし」にして、ピックだけで進む。重複・知らないチャンピオンは断る", () => {
    const c = start();
    const r = c.apply({ cmd: "snapshot", bans: { blue: [], red: [] }, picks: { blue: ["Ahri"], red: [] }, noBans: true });
    expect(r.ok).toBe(true);
    expect(c.publicView().phase).toBe("PICK_1");
    expect(c.publicView().summary.bansRemaining).toBe(0);
    const names = ["Ahri", "Annie", "Aatrox", "Akali", "Alistar", "Amumu", "Anivia", "Ashe", "Azir", "Bard"];
    expect(c.apply({ cmd: "snapshot", bans: { blue: [], red: [] }, picks: { blue: names.slice(0, 5), red: names.slice(5) }, noBans: true }).ok).toBe(true);
    expect(c.publicView().phase).toBe("FINAL");
    expect(c.apply({ cmd: "snapshot", bans: { blue: ["Ahri"], red: [] }, picks: { blue: ["Ahri"], red: [] } }).ok).toBe(false);
    expect(c.apply({ cmd: "snapshot", bans: { blue: ["Nonexistent"], red: [] }, picks: { blue: [], red: [] } }).ok).toBe(false);
  });

  it("start 前は断る。championId→ddragon キーの対応（Ahri=103）を持つ", () => {
    expect(new DraftController(dd, () => 0).apply({ cmd: "snapshot", bans: { blue: [], red: [] }, picks: { blue: [], red: [] } }).ok).toBe(false);
    expect(dd.champKeyByNumber?.(103)).toBe("Ahri");
    expect(dd.champKeyByNumber?.(266)).toBe("Aatrox");
    expect(dd.champKeyByNumber?.(999999)).toBeNull();
    const s = draftSnapshot({ ownSide: "blue", bans: { blue: [103, null, 424242], red: [] }, picks: { blue: [266, 777777], red: [] }, hasBans: true, finalization: false }, (n) => dd.champKeyByNumber?.(n) ?? null);
    expect(s.bans.blue).toEqual(["Ahri", null]);
    expect(s.picks.blue).toEqual(["Aatrox"]);
    expect(s.unknown).toEqual([424242, 777777]);
  });
});

describe("autopilot: 試合のさなかの映像の途切れ（11/25 練習ツールの実戦）", () => {
  async function inGame(env: Record<string, string> = {}) {
    const x = harness({ postGame: true, env });
    x.h.rd = reading("InProgress"); x.h.g = game({ hasVideo: true, mode: "pov", localSide: "ORDER" });
    await x.tick(); await x.tick();
    return x;
  }

  it("映像が10秒止まっても（時計の固まり・練習ツールの時間操作）、試合の最中は「終わった」と数えず、戦績・実況席も世代の巻き戻しも起きない", async () => {
    const { ap, h, tick, steps } = await inGame();
    const gens = h.gens.length;
    h.g = { ...h.g, hasVideo: false, liveReachable: false }; // gameflow は InProgress のまま
    for (let i = 0; i < 10; i++) await tick(1000);
    expect(ap.view().stage).toBe("ingame");
    expect(h.ops).not.toContain("stats");
    expect(steps()).not.toContain("post-game");
    h.g = { ...h.g, hasVideo: true, liveReachable: true }; // 映像が戻る
    await tick(); await tick();
    expect(ap.view().session).toBe(1); // 新しい試合の流れ（#2）にならない
    expect(h.gens.length).toBe(gens);
    expect(steps()).not.toContain("leave-prepared");
  });

  it("猶予（既定45秒）を過ぎても InProgress のまま映像が戻らなければ、ゲームの異常終了等として待機カードで覆う（戦績・実況席は出さない）", async () => {
    const { ap, h, tick } = await inGame();
    h.g = { ...h.g, hasVideo: false, liveReachable: false };
    for (let i = 0; i < 44; i++) await tick(1000);
    expect(ap.view().stage).toBe("ingame");
    for (let i = 0; i < 3; i++) await tick(1000);
    expect(ap.view().stage).toBe("after");
    expect(h.ops).not.toContain("stats");
    expect(h.leaves).toBe(1); // 待機カードで覆う（leave-prepared）
  });

  it("本当の終わり（決着待ち・LCU が試合後の段階）は今までどおり早く試合後へ", async () => {
    const a = await inGame();
    a.h.g = { ...a.h.g, hasVideo: false, holding: true, scene: "ending" };
    await a.tick(0); await a.tick(7000);
    expect(a.ap.view().stage).toBe("after");
    const b = await inGame();
    b.h.g = { ...b.h.g, hasVideo: false };
    b.h.rd = reading("WaitingForStats");
    await b.tick(1000);
    expect(b.ap.view().stage).toBe("after");
  });

  it("Reconnect（試合を抜けた・落ちた）は猶予を延ばさない（6秒）", async () => {
    const { ap, h, tick } = await inGame();
    h.rd = reading("Reconnect"); h.g = { ...h.g, hasVideo: false, liveReachable: false };
    await tick(1000); await tick(7000);
    expect(ap.view().stage).toBe("after");
  });
});

describe("autopilot: ゲーム映像が届くまで待機の覆いを保つ（11/25 試合開始直後の黒）", () => {
  async function toGame(cover = true) {
    const x = harness({ cover });
    x.h.rd = reading("ChampSelect"); await x.tick();
    x.h.rd = reading("InProgress"); x.h.g = game({ hasVideo: true, mode: "pov" });
    return x;
  }

  it("試合のシーンへ替えても、GAME_LIVE が黒い間は生へ上げない。絵が来たら生へ", async () => {
    const { ap, h, tick, steps } = await toGame();
    await tick();
    expect(h.obs!.scene).toBe(SCENE_POV);
    expect(h.covers).toEqual([false, true]); // 先頭の false は新しい試合の流れの始まりでの解除
    expect(h.ops.slice(-1)).toEqual(["waiting"]);
    expect(h.ops).not.toContain("live");
    await tick(); await tick();
    expect(h.ops).not.toContain("live"); // まだ黒い
    h.gameReady = true;
    await tick();
    expect(h.ops.slice(-1)).toEqual(["live"]);
    expect(h.covers).toEqual([false, true, false]);
    expect(steps()).toContain("cover-hold");
    expect(ap.view().last.some((a) => a.step === "director:live" && /届いた/.test(a.detail))).toBe(true);
    await tick(); await tick();
    expect(h.ops.filter((o) => o === "live").length).toBe(1); // 1回だけ
  });

  it("映像が coverMaxSec（既定15秒）たっても黒いままなら諦めて生へ（黒い画面で永遠に待たない）", async () => {
    const { ap, h, tick } = await toGame();
    await tick();
    for (let i = 0; i < 14; i++) await tick(1000);
    expect(h.ops).not.toContain("live");
    await tick(2000);
    expect(h.ops.slice(-1)).toEqual(["live"]);
    expect(ap.view().last.some((a) => a.step === "director:live" && /諦めた/.test(a.detail))).toBe(true);
  });

  it("覆いの部品が無い環境（試験・旧設定）や、すでにそのシーンだったときは、今までどおりすぐ生へ", async () => {
    const a = await toGame(false);
    await a.tick();
    expect(a.h.ops).toContain("live");
    expect(a.h.ops).not.toContain("waiting");
    const b = await toGame();
    b.h.obs!.scene = SCENE_POV; // すでに試合のシーン
    await b.tick();
    expect(b.h.ops).toContain("live");
    expect(b.h.covers.includes(true)).toBe(false);
  });
});

describe("obs: ゲームキャプチャに絵が来ているかの判定", () => {
  const frame = (v: (x: number, y: number) => number) => { const w = 32, h = 18, data = new Uint8Array(w * h * 4); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; data[i] = data[i + 1] = data[i + 2] = v(x, y); data[i + 3] = 255; } return { width: w, height: h, data }; };
  it("真っ黒・ほぼ黒は絵なし、ふつうのゲーム画面（暗い場面を含む）は絵あり", () => {
    expect(hasPicture(frame(() => 0)).ok).toBe(false);
    expect(hasPicture(frame(() => 10)).ok).toBe(false);
    expect(hasPicture(frame((x, y) => (x === 3 && y === 3 ? 200 : 0))).ok).toBe(false); // 1画素だけ（2%未満）
    expect(hasPicture(frame((x) => 30 + x * 4)).ok).toBe(true);
  });
});

describe("autopilot: 共有する OBS のプロジェクター窓", () => {
  const proj = (o: FakeObs) => o.log.filter((l) => l.req === "OpenVideoMixProjector");

  it("チャンピオン選択で、窓が無ければウィンドウの Program プロジェクターを1回開く（monitorIndex なし＝窓）", async () => {
    const { h, tick, steps, ap } = harness();
    h.rd = reading("ChampSelect");
    await tick();
    expect(proj(h.obs!)).toHaveLength(1);
    expect(proj(h.obs!)[0].data).toEqual({ videoMixType: "OBS_WEBSOCKET_VIDEO_MIX_TYPE_PROGRAM" });
    expect(steps()).toContain("projector-open");
    const a = ap.view().actions.find((x) => x.step === "projector-open")!;
    expect(a.ok).toBe(true);
    expect(a.detail).toContain("プロジェクター - プレビュー"); // 開いた後の実際の窓の名前を記録して、共有の選び先を示す
    expect(ap.view().manual.join("|")).toContain("プロジェクター");
  });

  it("二度目は開かない: 同じチャンピオン選択の間も、次の試合の流れ（窓がすでに開いている）でも", async () => {
    const { h, tick } = harness();
    h.rd = reading("ChampSelect");
    await tick(); await tick(); await tick();
    expect(proj(h.obs!)).toHaveLength(1);
    // 試合の外へ出て、次のチャンピオン選択（別の世代）。窓は開いたままなので開かない
    h.rd = reading("Lobby"); await tick();
    h.rd = reading("ChampSelect"); await tick(); await tick();
    expect(proj(h.obs!)).toHaveLength(1);
    // 開いた窓が一覧に現れない環境でも、同じ試合の流れの間は開き直さない
    const u = harness(); u.h.obs!.onProjector = null;
    u.h.rd = reading("ChampSelect");
    await u.tick(); await u.tick(); await u.tick();
    expect(proj(u.h.obs!)).toHaveLength(1);
  });

  it("OBS にプロジェクターの窓がすでにあれば開かない（日本語・英語の名前、シーン用の窓も数える）", async () => {
    for (const title of ["プロジェクター - プレビュー", "プロジェクター - プログラム", "Projector - Program", "プロジェクター - シーン: LoL 観戦"]) {
      const { h, tick, ap } = harness();
      h.windows = [{ title: "OBS 32.1.2" }, { title }];
      h.rd = reading("ChampSelect");
      await tick();
      expect(proj(h.obs!), title).toHaveLength(0);
      expect(ap.view().actions.find((x) => x.step === "projector-open")?.detail).toContain("すでに開いている");
    }
    expect(isProjectorTitle("OBS 32.1.2 - プロファイル: LoL JP Broadcast - シーン: LoL JP Broadcast")).toBe(false);
    expect(isProjectorTitle("WebSocket サーバー設定")).toBe(false);
  });

  it("試合中（InProgress）・ロード中には開かない。選択中に始まった試合へも開かない", async () => {
    const { h, tick } = harness();
    h.rd = reading("InProgress"); h.g = game({ hasVideo: true, mode: "pov" });
    await tick(); await tick();
    h.rd = reading("GameStart"); h.g = game();
    await tick();
    expect(h.windowReads).toBe(0); // 窓の一覧すら読まない
    expect(proj(h.obs!)).toHaveLength(0);

    // 列挙の最中に InProgress へ進んだ: 列挙が返っても開かない
    const t = harness();
    let release!: () => void; t.h.obsGate = new Promise<void>((r) => { release = r; });
    t.h.rd = reading("ChampSelect");
    t.h.adv(1000); const pending = t.ap.tick();      // 列挙で待たされるのはシーン切替の後ろ（tick 自体は待たない）
    await pending;
    t.h.rd = reading("InProgress"); t.h.g = game({ hasVideo: true, mode: "pov" });
    t.h.adv(1000); await t.ap.tick();
    release(); await t.ap.settle();
    expect(proj(t.h.obs!)).toHaveLength(0);
  });

  it("窓の一覧が読めないときは開かない（二重に開かない）。3回試して諦め、手動の案内を記録する", async () => {
    const { h, tick, ap } = harness();
    h.windows = null;
    h.rd = reading("ChampSelect");
    await tick(); await tick(10_000); await tick(10_000); await tick(10_000);
    expect(proj(h.obs!)).toHaveLength(0);
    const fails = ap.view().actions.filter((x) => x.step === "projector-open");
    expect(fails).toHaveLength(3);
    expect(fails.every((x) => !x.ok)).toBe(true);
    expect(fails[2].detail).toContain("諦めた");
  });

  it("開く要求を OBS が断ったら失敗として記録し、再試行は間隔を空ける（連打しない）", async () => {
    const o = new FakeObs(); o.refuseProjector = true;
    const { h, tick, ap } = harness({ obs: o });
    h.rd = reading("ChampSelect");
    await tick(); await tick(1000); await tick(1000);
    expect(proj(o)).toHaveLength(1);
    expect(ap.view().actions.find((x) => x.step === "projector-open")?.ok).toBe(false);
    await tick(10_000);
    expect(proj(o)).toHaveLength(2);
  });

  it("OBS が使える状態になるまで（起動待ち・プロファイル未切替）は開かない", async () => {
    const { h, tick } = harness({ obs: null });
    h.running = false;
    h.rd = reading("ChampSelect");
    await tick(); await tick();
    expect(h.windowReads).toBe(0);
  });

  it("既定の列挙は、OBS を偽物へ向けた試験では本物の OBS の窓を読まず null（開かない）", async () => {
    expect(await listObsWindows({ LOLB_AUTOPILOT_FIXTURE: "1", LOLB_OBS_WS_CONFIG: "x.json" } as any)).toBeNull();
    expect(await listObsWindows({ LOLB_OBS_WINDOWS_FILE: "C:/no/such/file.json" } as any)).toEqual([]);
  });
});
