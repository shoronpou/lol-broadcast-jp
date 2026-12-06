import { describe, it, expect } from "vitest";
import { Director } from "../src/server/director.js";

function mk() { let t = 0; const d = new Director(() => t); d.sources = { replay: true, ally: true }; return { d, adv: (ms: number) => { t += ms; } }; }

describe("番組進行", () => {
  it("リプレイ・味方の映像が無いときは、リプレイ・分割の表示を出さず生のまま（生の映像に嘘の表記を乗せない）", () => {
    let t = 0; const d = new Director(() => t);
    d.input({ t: "video", ok: true }, 100);
    expect(d.scene.name).toBe("live");
    d.input({ t: "op", cmd: "replay", arg: { gameTime: 90 } }, 100);
    expect(d.scene.name).toBe("live");
    expect(d.refused?.why).toBe("replay-source-unavailable");
    d.input({ t: "op", cmd: "split-replay", arg: { gameTime: 90 } }, 100);
    expect(d.scene.name).toBe("live");
    d.input({ t: "op", cmd: "split-live" }, 100);
    expect(d.scene.name).toBe("live");
    expect(d.refused?.why).toBe("ally-source-unavailable");
    d.sources = { replay: true, ally: false };
    d.input({ t: "op", cmd: "replay", arg: { gameTime: 90 } }, 100);
    expect(d.scene.name).toBe("replay");
  });

  it("GameEnd では結果を出さず保留し、決着を Program で確認してから結果へ", () => {
    const { d } = mk();
    d.input({ t: "video", ok: true }, 100);
    d.input({ t: "gameEnd", gameTime: 1866 }, 1866);
    expect(d.scene.name).toBe("ending");
    d.input({ t: "op", cmd: "live" }, 1866);
    expect(d.scene.name).toBe("ending");
    d.input({ t: "nexusSeen" }, 1867);
    expect(d.scene.name).toBe("result");
  });

  it("実機では GameEnd が毎 tick 届く。決着待ちの後の 結果・戦績・実況席・待機 を ending へ巻き戻さない", () => {
    const { d } = mk();
    d.input({ t: "video", ok: true }, 100);
    d.input({ t: "gameEnd", gameTime: 1866 }, 1866);
    expect(d.scene.name).toBe("ending");
    d.input({ t: "resultVerified" } as any, 1867);
    expect(d.scene.name).toBe("result");
    d.input({ t: "gameEnd", gameTime: 1866 }, 1867.1);
    expect(d.scene.name).toBe("result");
    for (const op of ["stats", "desk", "waiting"] as const) {
      d.input({ t: "op", cmd: op }, 1868);
      expect(d.scene.name).toBe(op);
      d.input({ t: "gameEnd", gameTime: 1866 }, 1868.1);
      expect(d.scene.name).toBe(op);
    }
  });

  it("決着前の nexus 合図は無視する", () => {
    const { d } = mk();
    d.input({ t: "video", ok: true }, 100);
    d.input({ t: "nexusSeen" }, 100);
    expect(d.scene.name).toBe("live");
  });

  it("決着保護中はリプレイを始めず、リプレイ中の GameEnd はリプレイを打ち切る", () => {
    const { d } = mk();
    d.input({ t: "video", ok: true }, 100);
    d.input({ t: "op", cmd: "replay", arg: { gameTime: 90 } }, 100);
    expect(d.scene.name).toBe("replay");
    expect(d.scene.replayClock).toBe("1:30");
    d.input({ t: "gameEnd", gameTime: 120 }, 120);
    expect(d.scene.name).toBe("ending");
    d.input({ t: "op", cmd: "replay", arg: { gameTime: 110 } }, 121);
    expect(d.scene.name).toBe("ending");
  });

  it("12秒以内の2キルで交戦、9秒後に生へ戻る", () => {
    const { d } = mk();
    d.input({ t: "video", ok: true }, 0);
    d.input({ t: "kill", gameTime: 100 }, 100);
    expect(d.scene.name).toBe("live");
    d.input({ t: "kill", gameTime: 108 }, 108);
    expect(d.scene.name).toBe("fight");
    d.tick(116); expect(d.scene.name).toBe("fight");
    d.tick(118); expect(d.scene.name).toBe("live");
  });

  it("操作者の交戦切替は即座に戻らない", () => {
    const { d } = mk();
    d.input({ t: "video", ok: true }, 500);
    d.input({ t: "op", cmd: "fight" }, 500);
    d.tick(500.1);
    expect(d.scene.name).toBe("fight");
  });

  it("操作者が待機を選んだら映像が来ても生に戻さない", () => {
    const { d } = mk();
    d.input({ t: "op", cmd: "waiting" }, 0);
    d.input({ t: "video", ok: true }, 0);
    expect(d.scene.name).toBe("waiting");
    d.input({ t: "op", cmd: "live" }, 0);
    expect(d.scene.name).toBe("live");
  });

  it("映像が止まり続けたら（猶予3秒）生・交戦から待機へ退避し、緊急復帰で生へ", () => {
    const { d, adv } = mk();
    d.input({ t: "video", ok: true }, 10);
    d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("live"); // 1回の取りこぼしでは待機へ行かない（0.8秒 timeout で時計が null になる）
    adv(3_000); d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("waiting");
    d.input({ t: "op", cmd: "replay", arg: { gameTime: 5 } }, 10);
    d.input({ t: "op", cmd: "emergency-live" }, 10);
    expect(d.scene.name).toBe("live");
  });

  it("リプレイは時間切れで生へ戻る", () => {
    const { d, adv } = mk();
    d.input({ t: "video", ok: true }, 10);
    d.input({ t: "op", cmd: "replay", arg: { gameTime: 5, durationSec: 10 } }, 10);
    adv(11_000); d.tick(21);
    expect(d.scene.name).toBe("replay");
    adv(1_000); d.tick(22);
    expect(d.scene.name).toBe("live");
  });

  it("新しい試合では保護・固定・待機を持ち越さない", () => {
    const { d } = mk();
    d.input({ t: "gameEnd", gameTime: 1 }, 1);
    d.input({ t: "op", cmd: "lock" }, 1);
    d.input({ t: "newGeneration" }, 0);
    d.input({ t: "video", ok: true }, 0);
    expect(d.scene.name).toBe("live");
  });
});

describe("番組進行: 映像の途切れの猶予と覆い（11/25 実戦）", () => {
  it("リプレイの終わりの一瞬の途切れ（約1秒）では、全面の待機カードを出さない（録画 424 秒）", () => {
    const { d, adv } = mk();
    d.input({ t: "video", ok: true }, 100);
    d.input({ t: "op", cmd: "replay", arg: { gameTime: 90, durationSec: 20 } }, 100);
    adv(20_000); d.tick(120);
    d.input({ t: "op", cmd: "replay-end" }, 120);
    expect(d.scene.name).toBe("live");
    d.input({ t: "video", ok: false }, null); adv(900); d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("live");
    d.input({ t: "video", ok: true }, 121); // 戻った: 猶予の計時は戻る
    d.input({ t: "video", ok: false }, null); adv(2_900); d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("live"); // 新しい途切れの計時は0から
    expect(d.log.some((l) => l.why === "video-lost")).toBe(false);
  });

  it("試合が続いている間（gameflow=InProgress）は途切れの猶予が長い（30秒）。過ぎたら待機へ。本当に終わったときは3秒", () => {
    const { d, adv } = mk();
    let ongoing = true; d.gameOngoing = () => ongoing;
    d.input({ t: "video", ok: true }, 100);
    d.input({ t: "video", ok: false }, null);
    adv(10_000); d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("live"); // 10秒の固まり（ロゴの黒・練習ツールの時間操作）
    adv(20_000); d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("waiting");
    d.input({ t: "op", cmd: "live" }, 0); d.input({ t: "video", ok: true }, 100);
    ongoing = false;
    d.input({ t: "video", ok: false }, null); adv(3_000); d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("waiting");
  });

  it("覆いを保つ間は、映像が来ても待機から生へ自動で上げない。期限か解除で上がる", () => {
    const { d, adv } = mk();
    d.holdCover(20_000);
    d.input({ t: "video", ok: true }, 1);
    expect(d.scene.name).toBe("waiting");
    adv(19_000); d.input({ t: "video", ok: true }, 20);
    expect(d.scene.name).toBe("waiting");
    adv(1_500); d.input({ t: "video", ok: true }, 21);
    expect(d.scene.name).toBe("live");
    d.input({ t: "newGeneration" }, 0); d.holdCover(20_000); d.holdCover(0);
    d.input({ t: "video", ok: true }, 1);
    expect(d.scene.name).toBe("live");
  });
});

describe("番組進行: 自動ハイライトのリプレイは生の側の出来事で打ち切らない（11/25 実戦: 約6秒で打ち切られた）", () => {
  const auto = { gameTime: 90, durationSec: 26, protect: true, slackMs: 8000 };
  it("流している最中に新しい交戦（12秒以内に2キル）が始まっても、リプレイを続ける。手動のリプレイは従来どおり中断する", () => {
    const p = mk();
    p.d.input({ t: "video", ok: true }, 100);
    p.d.input({ t: "op", cmd: "replay", arg: auto }, 100);
    p.d.input({ t: "kill", gameTime: 101 }, 101); p.d.input({ t: "kill", gameTime: 104 }, 104);
    expect(p.d.scene.name).toBe("replay");
    p.d.input({ t: "op", cmd: "replay-end" }, 110);
    expect(p.d.scene.name).toBe("live");
    // 手動（protect なし）は新しい交戦で生へ戻る
    const m = mk();
    m.d.input({ t: "video", ok: true }, 100);
    m.d.input({ t: "op", cmd: "replay", arg: { gameTime: 90, durationSec: 26 } }, 100);
    m.d.input({ t: "kill", gameTime: 101 }, 101); m.d.input({ t: "kill", gameTime: 104 }, 104);
    expect(m.d.scene.name).toBe("fight");
    expect(m.d.log[m.d.log.length - 1]?.why).toBe("new-fight-abort-replay");
  });
  it("流している最中に生の映像・API が長く途切れても待機へ行かない。終わったときまだ途切れていれば、そこで待機へ行く", () => {
    const { d, adv } = mk();
    d.gameOngoing = () => false; // 猶予 3 秒
    d.input({ t: "video", ok: true }, 100);
    d.input({ t: "op", cmd: "replay", arg: auto }, 100);
    d.input({ t: "video", ok: false }, null); adv(6_000); d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("replay");
    d.input({ t: "op", cmd: "replay-end" }, null);
    expect(d.scene.name).toBe("live");
    d.input({ t: "video", ok: false }, null);
    expect(d.scene.name).toBe("waiting");
  });
  it("決着は保護中でも中断する。上限は 長さ＋余裕（slackMs）で、OBS が止める前に生へ落ちない", () => {
    const g = mk();
    g.d.input({ t: "video", ok: true }, 100);
    g.d.input({ t: "op", cmd: "replay", arg: auto }, 100);
    g.d.input({ t: "gameEnd", gameTime: 105 }, 105);
    expect(g.d.scene.name).toBe("ending");
    const { d, adv } = mk();
    d.input({ t: "video", ok: true }, 100);
    d.input({ t: "op", cmd: "replay", arg: auto }, 100);
    adv(26_000 + 7_900); d.tick(130);
    expect(d.scene.name).toBe("replay"); // 26 秒 + 7.9 秒（従来の +1.5 秒だと、手前のキーフレームから流れ始めた分で先に落ちる）
    adv(200); d.tick(131);
    expect(d.scene.name).toBe("live");
  });
});
