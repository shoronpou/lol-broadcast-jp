import { describe, it, expect } from "vitest";
import { LolWatch, LolWatchMachine, autoOffSecFromEnv, fileHoldStore, lockfileOpen, lolWatchEnabledByEnv } from "../src/server/lolwatch.js";
import { lockfileCandidates } from "../src/server/lcu.js";

const SEC = 1000;
const CLOSED = { lockfile: false, game: false };
const OPEN = { lockfile: true, game: false };
const GAME = { lockfile: false, game: true };

/** 機械を、中継の状態つきで動かす小さな台。on / off の行動を中継の状態へ反映する */
function rig(autoOffSec = 90) {
  const m = new LolWatchMachine(autoOffSec * SEC);
  let on = false; let t = 0;
  const acts: string[] = [];
  const step = (dtSec: number, input: { lockfile: boolean; game: boolean }) => {
    t += dtSec * SEC;
    const a = m.step(t, input, on);
    if (a) { acts.push(`${a}@${t / SEC}`); on = a === "on"; }
    return a;
  };
  return { m, step, acts, isOn: () => on, userSet: (v: boolean) => { on = v; if (v) m.noteUserOn(); else m.noteUserOff(); } };
}

describe("lolwatch 状態機械", () => {
  it("閉じている間は何もしない", () => {
    const r = rig();
    for (let i = 0; i < 10; i++) expect(r.step(2, CLOSED)).toBeNull();
    expect(r.acts).toEqual([]);
  });

  it("閉→開でオンにする（LoL が最初から開いていても、閉→開として扱う）", () => {
    const r = rig();
    r.step(2, CLOSED);
    expect(r.step(2, OPEN)).toBe("on");
    expect(r.step(2, OPEN)).toBeNull(); // 二度は押さない
    const r2 = rig();
    expect(r2.step(2, OPEN)).toBe("on"); // 初期状態は「閉」
  });

  it("ゲームのプロセスだけが動いていても「開いている」", () => {
    const r = rig();
    expect(r.step(2, GAME)).toBe("on");
    expect(r.m.lolOpen).toBe(true);
  });

  it("開いている間に本人がオフにしたら、閉じて開き直すまでオンにしない", () => {
    const r = rig();
    r.step(2, OPEN); // on
    r.userSet(false);
    expect(r.m.suppressedByUser).toBe(true);
    for (let i = 0; i < 100; i++) expect(r.step(2, OPEN)).toBeNull();
    expect(r.isOn()).toBe(false);
    r.step(2, CLOSED); // 閉じた
    expect(r.m.suppressedByUser).toBe(false);
    expect(r.step(2, OPEN)).toBe("on"); // 開き直し
  });

  it("閉じて猶予（90秒）未満ならオンのまま", () => {
    const r = rig(90);
    r.step(2, OPEN); // on
    expect(r.step(2, CLOSED)).toBeNull(); // 閉を見た（猶予の起点）
    expect(r.step(80, CLOSED)).toBeNull(); // 80秒後
    expect(r.step(9, CLOSED)).toBeNull(); // 89秒後
    expect(r.isOn()).toBe(true);
  });

  it("閉じて90秒以上でオフにする（1回だけ）", () => {
    const r = rig(90);
    r.step(2, OPEN);
    r.step(2, CLOSED); // 起点
    expect(r.step(89, CLOSED)).toBeNull();
    expect(r.step(1, CLOSED)).toBe("off"); // ちょうど90秒
    expect(r.isOn()).toBe(false);
    expect(r.step(30, CLOSED)).toBeNull();
    expect(r.acts.filter((a) => a.startsWith("off")).length).toBe(1);
  });

  it("猶予の途中で開き直したら、猶予は消えてオンのまま", () => {
    const r = rig(90);
    r.step(2, OPEN);
    r.step(2, CLOSED);
    r.step(60, CLOSED);
    expect(r.step(2, OPEN)).toBeNull(); // すでにオンなので押さない
    expect(r.m.offInSec(0)).toBeNull();
    expect(r.step(200, OPEN)).toBeNull();
    expect(r.isOn()).toBe(true);
  });

  it("ゲームのプロセスが動いている間は、何時間でも絶対にオフにならない", () => {
    const r = rig(90);
    r.step(2, OPEN); // on（lockfile）
    r.step(2, GAME); // クライアントは閉じたがゲームは動いている
    for (let i = 0; i < 5000; i++) expect(r.step(10, GAME)).toBeNull(); // 約14時間
    expect(r.isOn()).toBe(true);
    expect(r.step(2, CLOSED)).toBeNull(); // ゲームが終わって初めて猶予が始まる
    expect(r.step(90, CLOSED)).toBe("off");
  });

  it("開→閉を見ていない中継（本人が手動でオン）は、自動ではオフにしない", () => {
    const r = rig(90);
    r.userSet(true);
    for (let i = 0; i < 100; i++) expect(r.step(10, CLOSED)).toBeNull();
    expect(r.isOn()).toBe(true);
  });

  it("猶予の最中に本人が手動でオンにしたら、自動オフは取り消す", () => {
    const r = rig(90);
    r.step(2, OPEN);
    r.step(2, CLOSED);
    r.userSet(false);
    r.userSet(true);
    expect(r.step(200, CLOSED)).toBeNull();
    expect(r.isOn()).toBe(true);
  });

  it("閉じているときの手動オフは抑止にならない（次に LoL を開けばオンになる）", () => {
    const r = rig();
    r.userSet(false);
    expect(r.m.suppressedByUser).toBe(false);
    expect(r.step(2, OPEN)).toBe("on");
  });

  it("開いている間に本人がオンにし直したら抑止は解ける", () => {
    const r = rig();
    r.step(2, OPEN);
    r.userSet(false);
    r.userSet(true);
    expect(r.m.suppressedByUser).toBe(false);
  });

  it("残り秒の表示", () => {
    const r = rig(90);
    r.step(2, OPEN);
    r.step(2, CLOSED);
    expect(r.m.offInSec(4 * SEC + 30 * SEC)).toBe(60);
  });
});

describe("lolwatch ポーラー", () => {
  function poller(opts: { lock?: () => boolean; game?: () => Promise<boolean | null>; autoOffSec?: number } = {}) {
    let now = 0; let on = false;
    const calls: boolean[] = [];
    const w = new LolWatch({
      now: () => now, autoOffSec: opts.autoOffSec ?? 90, isBroadcastOn: () => on,
      setBroadcast: (v) => { on = v; calls.push(v); },
      lockfileOpen: opts.lock ?? (() => false), gameRunning: opts.game ?? (async () => false),
    });
    return { w, calls, advance: (s: number) => { now += s * SEC; }, isOn: () => on };
  }

  it("lockfile が現れたら setBroadcast(true)、消えて90秒後に setBroadcast(false)", async () => {
    let lock = false;
    const p = poller({ lock: () => lock });
    await p.w.tick(); expect(p.calls).toEqual([]);
    lock = true; p.advance(2); await p.w.tick(); expect(p.calls).toEqual([true]);
    lock = false; p.advance(2); await p.w.tick();
    p.advance(80); await p.w.tick(); expect(p.isOn()).toBe(true);
    p.advance(10); await p.w.tick(); expect(p.calls).toEqual([true, false]);
  });

  it("プロセスの確認に失敗（null）したら、直前の値を保つ。ゲーム中なら、ゲーム中のまま", async () => {
    let game: boolean | null = true;
    const p = poller({ game: async () => game });
    await p.w.tick(); expect(p.calls).toEqual([true]);
    game = null;
    for (let i = 0; i < 100; i++) { p.advance(10); await p.w.tick(); }
    expect(p.isOn()).toBe(true);
    game = false; p.advance(2); await p.w.tick();
    p.advance(95); await p.w.tick();
    expect(p.calls).toEqual([true, false]);
  });

  it("確認が重なったら2つ目は何もしない", async () => {
    let release!: (v: boolean) => void;
    const p = poller({ game: () => new Promise<boolean>((r) => { release = r; }) });
    const a = p.w.tick(); const b = await p.w.tick();
    expect(b).toBeNull();
    release(true); await a;
    expect(p.calls).toEqual([true]);
  });

  it("noteUserToggle は status に出る", async () => {
    const p = poller({ lock: () => true });
    await p.w.tick();
    p.w.noteUserToggle(false);
    expect(p.w.status()).toMatchObject({ enabled: true, lolOpen: true, suppressedByUser: true });
  });
});

describe("lolwatch の環境と lockfile", () => {
  it("LOLB_AUTO_ON_LOL が 0 のときだけ無効", () => {
    expect(lolWatchEnabledByEnv({})).toBe(true);
    expect(lolWatchEnabledByEnv({ LOLB_AUTO_ON_LOL: "1" })).toBe(true);
    expect(lolWatchEnabledByEnv({ LOLB_AUTO_ON_LOL: "0" })).toBe(false);
  });
  it("LOLB_AUTO_OFF_SEC の既定は90、不正な値も90", () => {
    expect(autoOffSecFromEnv({})).toBe(90);
    expect(autoOffSecFromEnv({ LOLB_AUTO_OFF_SEC: "5" })).toBe(5);
    expect(autoOffSecFromEnv({ LOLB_AUTO_OFF_SEC: "abc" })).toBe(90);
    expect(autoOffSecFromEnv({ LOLB_AUTO_OFF_SEC: "0" })).toBe(90);
  });
  it("LOLB_LCU_LOCKFILE を指したら、探す先はそこだけ（本物のクライアントの lockfile を拾わない）", async () => {
    expect(lockfileCandidates({ LOLB_LCU_LOCKFILE: "X:/t/lockfile", LOLB_LOL_DIR: "Y:/lol" })).toEqual(["X:/t/lockfile"]);
    expect(lockfileCandidates({}).length).toBeGreaterThan(1);
    expect(await lockfileOpen({ LOLB_LCU_LOCKFILE: "X:/no-such-dir/lockfile" })).toBe(false);
  });
  it("古い lockfile（LCU が待ち受けていない）は開いていると数えない。待ち受けていれば数える", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const net = await import("node:net");
    const dir = mkdtempSync(join(tmpdir(), "lolwatch-"));
    const f = join(dir, "lockfile");
    const srv = net.createServer(() => {});
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as any).port as number;
    writeFileSync(f, `LeagueClient:1:${port}:secret:https`);
    expect(await lockfileOpen({ LOLB_LCU_LOCKFILE: f })).toBe(true);
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await lockfileOpen({ LOLB_LCU_LOCKFILE: f })).toBe(false);
  });
});

describe("lolwatch 自動オンの停止（hold・11/25 本人「obsでのlol配信はいったん止めて」）", () => {
  it("hold 中は LoL を開いても自動でオンにしない。開き直しても同じ", () => {
    const r = rig();
    r.m.held = true;
    expect(r.step(2, OPEN)).toBeNull();
    r.step(2, CLOSED);
    expect(r.step(2, OPEN)).toBeNull();
    expect(r.step(2, GAME)).toBeNull();
    expect(r.acts).toEqual([]);
  });
  it("hold 中でも本人の手動オンはでき、LoL を閉じたら自動オフは動く", () => {
    const r = rig(10);
    r.m.held = true;
    r.step(2, OPEN);
    r.userSet(true);
    r.step(2, CLOSED);
    expect(r.step(10, CLOSED)).toBe("off");
  });
  it("hold を解くと次の閉→開でオンにする", () => {
    const r = rig();
    r.m.held = true;
    r.step(2, OPEN);
    r.step(2, CLOSED);
    r.m.held = false;
    expect(r.step(2, OPEN)).toBe("on");
  });
  it("hold はファイルに残り、新しい LolWatch（番組サーバーの再起動）でも効く。壊れたファイルは止めている扱い", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "lolhold-"));
    const store = fileHoldStore(join(dir, "sub", "hold.json"));
    expect(store.load()).toBe(false);
    let on = false;
    const mk = () => new LolWatch({ now: () => 0, autoOffSec: 90, isBroadcastOn: () => on, setBroadcast: (v) => { on = v; },
      lockfileOpen: () => true, gameRunning: async () => false, hold: store });
    mk().setHold(true);
    const w = mk();
    expect(w.status().held).toBe(true);
    expect(await w.tick()).toBeNull();
    expect(on).toBe(false);
    writeFileSync(join(dir, "sub", "hold.json"), "{broken", "utf8");
    expect(store.load()).toBe(true);
    mk().setHold(false);
    const w2 = mk();
    expect(await w2.tick()).toBe("on");
    expect(on).toBe(true);
  });
});
