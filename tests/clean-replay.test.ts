// ゲーム映像だけのリプレイ（Source Record）: フィルターの用意・試合の内外での入り切り・保存・失敗時に標準のバッファーへ戻ること・置き方。
import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObsReplay, REPLAY_SCENE, REPLAY_INPUT, type ObsLike } from "../src/server/highlights.js";
import { CleanReplay, CLEAN_FILTER, CLEAN_FILTER_KIND } from "../src/server/clean-replay.js";

function fake(o: { plugin?: boolean; saveOk?: boolean; vendorEvent?: boolean; liveBounds?: string } = {}) {
  const calls: [string, any][] = [];
  const handlers = new Map<string, Set<(d: any) => void>>();
  const filters: any[] = [];
  let program = "LoL 本人視点";
  let rbActive = false;
  let cursor = 0;
  let last = "C:/rec/Replay 0.mkv";
  let replayBounds = "OBS_BOUNDS_STRETCH";
  const emit = (ev: string, d: any) => handlers.get(ev)?.forEach((h) => h(d));
  const obs: ObsLike = {
    async call(req, data) {
      calls.push([req, data]);
      switch (req) {
        case "GetSceneList": return { scenes: [{ sceneName: "LoL 本人視点" }, { sceneName: REPLAY_SCENE }] };
        case "GetInputList": return { inputs: [{ inputName: REPLAY_INPUT }] };
        case "GetReplayBufferStatus": return { outputActive: rbActive };
        case "StartReplayBuffer": rbActive = true; return {};
        case "SaveReplayBuffer": last = "C:/rec/Replay 1.mkv"; setTimeout(() => emit("ReplayBufferSaved", { savedReplayPath: last }), 5); return {};
        case "GetLastReplayBufferReplay": return { savedReplayPath: last };
        case "GetSourceFilterKindList": return { sourceFilterKinds: o.plugin === false ? ["color_filter"] : ["color_filter", CLEAN_FILTER_KIND] };
        case "GetSourceFilterList": return { filters: filters.map((f) => ({ ...f })) };
        case "CreateSourceFilter": filters.push({ filterName: data.filterName, filterKind: data.filterKind, filterSettings: data.filterSettings, filterEnabled: true }); return {};
        case "SetSourceFilterSettings": Object.assign(filters.find((f) => f.filterName === data.filterName).filterSettings, data.filterSettings); return {};
        case "GetSourceFilter": return { ...filters.find((f) => f.filterName === data.filterName) };
        case "SetSourceFilterEnabled": filters.find((f) => f.filterName === data.filterName).filterEnabled = data.filterEnabled; return {};
        case "CallVendorRequest":
          if (o.saveOk === false) return { responseData: { success: false, error: "replay output is not active" } };
          if (o.vendorEvent !== false) setTimeout(() => emit("VendorEvent", { vendorName: "source-record", eventType: "replay_buffer_saved", eventData: { path: "C:/rec/clean/Clean 1.mkv", filter: data.requestData.filter, source: data.requestData.source } }), 5);
          return { responseData: { success: true } };
        case "GetCurrentProgramScene": return { currentProgramSceneName: program };
        case "SetCurrentProgramScene": program = data.sceneName; return {};
        case "GetMediaInputStatus": return { mediaState: "OBS_MEDIA_STATE_PLAYING", mediaDuration: 40000, mediaCursor: cursor };
        case "SetMediaInputCursor": cursor = data.mediaCursor; return {};
        case "GetSceneItemList":
          if (data.sceneName === REPLAY_SCENE) return { sceneItems: [{ sourceName: REPLAY_INPUT, sceneItemId: 7 }, { sourceName: "GAME_LIVE", sceneItemId: 8 }] };
          return { sceneItems: [{ sourceName: "GAME_LIVE", sceneItemId: 3 }] };
        case "GetSceneItemTransform":
          if (data.sceneName === REPLAY_SCENE) return { sceneItemTransform: { boundsType: replayBounds } };
          return { sceneItemTransform: { boundsType: o.liveBounds ?? "OBS_BOUNDS_SCALE_INNER" } };
        case "SetSceneItemTransform": if (data.sceneName === REPLAY_SCENE && data.sceneItemId === 7) replayBounds = data.sceneItemTransform.boundsType; return {};
        default: return {};
      }
    },
    on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, new Set()); handlers.get(ev)!.add(fn); },
    off(ev, fn) { handlers.get(ev)?.delete(fn); },
  };
  return { obs, calls, filters, replayBounds: () => replayBounds, program: () => program };
}
const fast = () => Promise.resolve();
const dur = async () => 40000;
const dir = () => mkdtempSync(join(tmpdir(), "clean-replay-"));

describe("ゲーム映像だけのリプレイ（Source Record）", () => {
  it("試合中はフィルターを作って有効にし、長さはバッファーと同じ。試合の外では切る", async () => {
    const f = fake();
    const r = new ObsReplay(f.obs, fast, dur);
    const c = new CleanReplay({ source: "GAME_LIVE", dir: dir() });
    r.setClean(c);
    expect(await r.check(true)).toBe(true);
    expect(f.filters).toHaveLength(1);
    expect(f.filters[0].filterName).toBe(CLEAN_FILTER);
    expect(f.filters[0].filterSettings.replay_buffer).toBe(true);
    expect(f.filters[0].filterSettings.replay_duration).toBe(40); // 既定の 5 秒のままにしない
    expect(f.filters[0].filterEnabled).toBe(true);
    expect(r.state.clean).toBeNull();
    await r.stopIfOurs();
    expect(f.filters[0].filterEnabled).toBe(false);
    // 2回目の check でも作り直さない
    await r.check(true);
    expect(f.filters).toHaveLength(1);
    expect(f.calls.filter((x) => x[0] === "CreateSourceFilter")).toHaveLength(1);
  });

  it("試合の外の確認では、異常終了で有効のまま残ったフィルターを切る", async () => {
    const f = fake();
    f.filters.push({ filterName: CLEAN_FILTER, filterKind: CLEAN_FILTER_KIND, filterSettings: {}, filterEnabled: true });
    const r = new ObsReplay(f.obs, fast, dur);
    r.setClean(new CleanReplay({ source: "GAME_LIVE", dir: dir() }));
    expect(await r.check(false)).toBe(false);
    expect(f.filters[0].filterEnabled).toBe(false);
  });

  it("保存できたらゲーム映像のファイルを流し、REPLAY の置き方を生の GAME_LIVE と同じにする", async () => {
    const f = fake({ liveBounds: "OBS_BOUNDS_SCALE_INNER" });
    const r = new ObsReplay(f.obs, fast, dur);
    r.setClean(new CleanReplay({ source: "GAME_LIVE", dir: dir() }));
    await r.check(true);
    const ok = await r.play(12, 0.05, () => {}, () => {});
    expect(ok).toBe(true);
    expect(r.state.route).toBe("source-record");
    expect(r.state.lastFile).toBe("C:/rec/clean/Clean 1.mkv");
    const vr = f.calls.find((x) => x[0] === "CallVendorRequest")![1];
    expect(vr).toMatchObject({ vendorName: "source-record", requestType: "replay_buffer_save", requestData: { source: "GAME_LIVE", filter: CLEAN_FILTER } });
    expect(f.calls.some((x) => x[0] === "SaveReplayBuffer")).toBe(false); // 標準のバッファーは保存しない
    expect(f.replayBounds()).toBe("OBS_BOUNDS_SCALE_INNER");
    expect(f.program()).toBe("LoL 本人視点"); // 流し終えて戻った
  });

  it("ゲーム映像の保存に失敗したら、標準のバッファー（HUD 込み）で流し、置き方を全面に戻す", async () => {
    const f = fake({ saveOk: false });
    const r = new ObsReplay(f.obs, fast, dur);
    r.setClean(new CleanReplay({ source: "GAME_LIVE", dir: dir() }));
    await r.check(true);
    const ok = await r.play(12, 0.05, () => {}, () => {});
    expect(ok).toBe(true);
    expect(r.state.route).toBe("program");
    expect(r.state.cleanError).toContain("replay output is not active");
    expect(r.state.lastFile).toBe("C:/rec/Replay 1.mkv");
    expect(f.replayBounds()).toBe("OBS_BOUNDS_STRETCH");
  });

  it("プラグインが無ければフィルターを作らず、標準のバッファーだけで動く", async () => {
    const f = fake({ plugin: false });
    const r = new ObsReplay(f.obs, fast, dur);
    r.setClean(new CleanReplay({ source: "GAME_LIVE", dir: dir() }));
    expect(await r.check(true)).toBe(true);
    expect(r.state.clean).toContain("プラグイン");
    expect(f.calls.some((x) => x[0] === "CreateSourceFilter")).toBe(false);
    expect(await r.play(12, 0.05, () => {}, () => {})).toBe(true);
    expect(r.state.route).toBe("program");
    expect(f.calls.some((x) => x[0] === "CallVendorRequest")).toBe(false);
  });

  it("保存の知らせ（VendorEvent）を取り逃しても、待ち時間のあとで失敗として標準へ戻す（保存先に新しいファイルが無いとき）", async () => {
    const f = fake({ vendorEvent: false });
    const c = new CleanReplay({ source: "GAME_LIVE", dir: dir() });
    await c.ensure(f.obs, true, 40);
    await expect(c.save(f.obs, 30)).rejects.toThrow("確認できない");
  });
});
