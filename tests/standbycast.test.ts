import { describe, it, expect } from "vitest";
import { standbyLines, standbyCueKey } from "../src/server/standbycast.js";
import { readCoverMark, COVER_MARK } from "../src/server/obs.js";
import type { StandbyPublic } from "../src/shared/types.js";

const champ = { key: "Ahri", name: "アーリ", title: "九尾の狐", img: "", art: "" };
const base: StandbyPublic = {
  layer: "sequence", cycle: 0, stage: "RANKED SOLO/DUO", clock: null, left: "program", card: null, seq: null, now: 0, t: 0, self: "Me",
  today: [], record: null, last: null, rank: null, lpTrail: [], mastery: [], spotlight: null, patch: "16.22.1", clip: null, promo: [],
  bgm: { on: false, duck: false, now: null }, caption: null,
};
const g = { champ, win: true, kda: [5, 2, 7] as [number, number, number], cs: 190, dur: "31:05", ago: "12分前" };

describe("待機の実況の台詞", () => {
  it("2回目の待機の同じ区間でも台詞の id（cueId）が前の待機と重ならない（caster.html は同じ cueId を読まない）", () => {
    const a = standbyLines("format", base, 160, standbyCueKey(1, 630)).map((l) => l.id);
    const b = standbyLines("format", base, 160, standbyCueKey(2, 630)).map((l) => l.id);
    expect(a.length).toBeGreaterThan(0);
    for (const id of b) expect(a).not.toContain(id);
  });

  it("前の試合が無い実況席は、画面に出ていないもの（チャンピオンの紹介）を話さない", () => {
    const sp = { ...champ, blurb: "", tags: [] };
    const ls = standbyLines("desk", { ...base, spotlight: sp }, 124, "d").map((l) => l.text).join("");
    expect(ls).not.toContain("紹介");
    expect(ls).not.toContain("アーリ");
    expect(ls).not.toContain("振り返る試合がありません");
  });

  it("区間の中に収まり（始め3秒・終わり8秒を空ける）、順に話す", () => {
    const ls = standbyLines("format", { ...base, record: { w: 2, l: 1 } }, 160, "k");
    expect(ls.length).toBeGreaterThanOrEqual(3);
    for (const l of ls) { expect(l.at).toBeGreaterThanOrEqual(3); expect(l.at).toBeLessThanOrEqual(160 - 8); }
    expect(ls.map((l) => l.at)).toEqual([...ls.map((l) => l.at)].sort((a, b) => a - b));
    expect(ls.some((l) => l.text.includes("2勝1敗"))).toBe(true);
  });

  it("実況席は前の試合の事実（チャンピオン・KDA・時間）だけ。前の試合が無ければ番組と Data Dragon の事実だけ", () => {
    const ls = standbyLines("desk", { ...base, last: g }, 124, "d").map((l) => l.text).join("");
    expect(ls).toContain("アーリ"); expect(ls).toContain("キル5"); expect(ls).toContain("31分05秒");
    const none = standbyLines("desk", base, 124, "d").map((l) => l.text).join("");
    expect(none).toContain("次の試合を待っています");
    expect(none).toContain("16.22");
  });

  it("データの無い区間（今日の試合・ランク）は話さない。他人の名前・推測の言葉を入れない", () => {
    expect(standbyLines("schedule", base, 155, "s")).toEqual([]);
    expect(standbyLines("standings", base, 105, "r")).toEqual([]);
    const all = [
      ...standbyLines("schedule", { ...base, today: [g, { ...g, win: false }] }, 155, "s"),
      ...standbyLines("standings", { ...base, rank: { queue: "SOLO/DUO", tier: "ゴールド", division: "II", lp: 40, wins: 3, losses: 2 }, lpTrail: [{ at: 0, label: "", score: 1240 }, { at: 1, label: "", score: 1262 }] }, 105, "r"),
    ].map((l) => l.text).join("");
    expect(all).toContain("ゴールド II、40LP");
    expect(all).toContain("22ポイント上がって");
    expect(all).not.toMatch(/でしょう|かもしれ|おそらく/);
  });
});

describe("覆いの目印（Program が全面の画面で覆われたか）", () => {
  function frame(w: number, h: number, fill: [number, number, number], mark: boolean) {
    const data = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) { data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = 255; }
    if (mark) for (let k = 0; k < 8; k++) {
      const v = COVER_MARK.bits[k] ? COVER_MARK.hi : COVER_MARK.lo;
      for (let y = Math.floor((COVER_MARK.y * h) / 1080); y < Math.ceil(((COVER_MARK.y + COVER_MARK.h) * h) / 1080); y++)
        for (let x = Math.floor(((COVER_MARK.x + COVER_MARK.w * k) * w) / 1920); x < Math.ceil(((COVER_MARK.x + COVER_MARK.w * (k + 1)) * w) / 1920); x++) { const i = (y * w + x) * 4; data[i] = data[i + 1] = data[i + 2] = v; }
    }
    return { width: w, height: h, data };
  }
  it("明るい待機画面でも、目印があれば覆われている", () => {
    expect(readCoverMark(frame(1920, 1080, [40, 200, 250], true)).mark).toBe(true);
  });
  it("ゲーム・ロビー（目印なし）は覆われていない。暗い画面でも目印が無ければ覆われていない", () => {
    expect(readCoverMark(frame(1920, 1080, [120, 140, 90], false)).mark).toBe(false);
    expect(readCoverMark(frame(1920, 1080, [0, 0, 0], false)).mark).toBe(false);
    expect(readCoverMark(frame(1920, 1080, [12, 12, 12], false)).mark).toBe(false); // 一色の暗い画面は並びが合わない
  });
});
