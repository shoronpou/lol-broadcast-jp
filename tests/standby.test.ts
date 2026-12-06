import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { StandbyPlanner, cardHasData, fullHasData, leftColumn, queueClock, CARD_FILL, type Rundown, type CardKind, type FullKind } from "../src/server/standby.js";
import { EMPTY_STANDBY, type StandbyData } from "../src/server/standbydata.js";

const RD: Rundown = JSON.parse(readFileSync(new URL("../config/standby-rundown.json", import.meta.url), "utf8"));

const game = { gameId: 1, start: 0, duration: 1800, queueId: 420, win: true, championId: 103, k: 5, d: 2, a: 7, cs: 190, remake: false };
const full: StandbyData = {
  ...EMPTY_STANDBY, connected: true, self: "Me", today: [game], last: game,
  rank: { queue: "RANKED_SOLO_5x5", tier: "GOLD", division: "II", lp: 40, wins: 3, losses: 2 },
  mastery: [1, 2, 3, 4, 5].map((i) => ({ championId: i, level: 7, points: 10000 * i, lastPlay: null })),
};
const ALL = { highlightClip: true, ddragon: true };
const NONE = { highlightClip: false, ddragon: false };

function run(p: StandbyPlanner, d: StandbyData, a: typeof ALL, secs: number, from = 0) {
  const views = [];
  for (let t = from; t < from + secs; t++) views.push(p.at(t, (k: CardKind) => cardHasData(k, d, a), (k: FullKind) => fullHasData(k, d, a)));
  return views;
}

describe("待機画面の回し方（実測の rundown.json）", () => {
  it("1周は 1179 秒。枠A 0-235 → 差し込み 236-297 → 枠B 298-595 → 流れ 596-", () => {
    const p = new StandbyPlanner(RD); p.reset(0);
    expect(p.period).toBe(1179);
    expect(p.blockStarts).toEqual([0, 236, 298, 596]);
    const v = run(p, full, ALL, 1179 + 5);
    expect(v[0].layer).toBe("frame");
    expect(v[235].layer).toBe("frame");
    expect(v[236]).toMatchObject({ layer: "full", block: 1 });
    expect(v[298]).toMatchObject({ layer: "frame", block: 2 });
    expect(v[596]).toMatchObject({ layer: "full", block: 3 });
    expect(v[1179]).toMatchObject({ layer: "frame", block: 0, cycle: 1 });
  });

  it("データが全部あれば、設定の並びのまま流れる（繰り返し間隔で埋めるもの以外）", () => {
    const p = new StandbyPlanner(RD); p.reset(0);
    run(p, full, ALL, 1179);
    const kinds = p.cardHistory().map((c) => c.kind);
    expect(kinds.slice(0, 4)).toEqual(["key", "highlight", "recap", "today"]);
    expect(p.fullHistory().map((s) => s.kind)).toEqual(["sting", "spot", "hype", "format", "sting", "desk", "schedule", "standings"]);
  });

  it("新規アカウント（試合0・ハイライト0・ランク無し・Data Dragon 無し）でも、空の区間を出さず周期は縮めない", () => {
    const p = new StandbyPlanner(RD); p.reset(0);
    const v = run(p, EMPTY_STANDBY, NONE, 1179 * 2);
    for (const x of v) {
      if (x.card) expect(cardHasData(x.card.kind, EMPTY_STANDBY, NONE)).toBe(true);
      if (x.full) expect(fullHasData(x.full.kind, EMPTY_STANDBY, NONE)).toBe(true);
    }
    expect(v[1179]).toMatchObject({ layer: "frame", cycle: 1, block: 0 });
    // 埋めた区間は元の区間の尺のまま
    const durs = p.history().slice(0, 4 + 2 + 11 + 6).map((s) => s.dur);
    expect(durs).toEqual(RD.blocks.flatMap((b) => (b.layer === "frame" ? b.cards : b.items).map((s) => s.dur)));
  });

  it("データ型のカードは、同じ種類が戻る間隔（180 秒）より早く再登場しない。続けて同じカードも出さない", () => {
    const p = new StandbyPlanner(RD); p.reset(0);
    run(p, full, ALL, 1179 * 3);
    const cs = p.cardHistory();
    const last = new Map<string, number>();
    for (let i = 0; i < cs.length; i++) {
      const c = cs[i];
      if (!CARD_FILL.includes(c.kind)) {
        const l = last.get(c.kind);
        if (l != null) expect(c.start - l).toBeGreaterThanOrEqual(180);
        last.set(c.kind, c.start);
      }
      if (i > 0) expect(c.kind).not.toBe(cs[i - 1].kind);
    }
  });

  it("埋め草のカードは中身（variant）を替えて出す", () => {
    const p = new StandbyPlanner(RD); p.reset(0);
    run(p, EMPTY_STANDBY, { highlightClip: false, ddragon: true }, 1179);
    for (const k of ["champion", "promo", "key"]) {
      const vs = p.cardHistory().filter((c) => c.kind === k).map((c) => c.variant);
      expect(new Set(vs).size).toBe(vs.length);
    }
  });

  it("実況が話すのは、speech 指定の区間を本来の位置で出したときだけ", () => {
    const p = new StandbyPlanner(RD); p.reset(0);
    run(p, EMPTY_STANDBY, NONE, 1179);
    const sp = p.fullHistory().filter((s) => s.speech).map((s) => s.kind);
    expect(sp).toEqual(["format", "desk"]); // schedule・standings はデータが無く埋めたので話さない
    const q = new StandbyPlanner(RD); q.reset(0);
    run(q, full, ALL, 1179);
    expect(q.fullHistory().filter((s) => s.speech).map((s) => s.kind)).toEqual(["format", "desk", "schedule", "standings"]);
  });

  it("途中の時刻から呼んでも、同じ時刻には同じ答え（手前のブロックから順に決める）", () => {
    const a = new StandbyPlanner(RD); a.reset(0);
    const b = new StandbyPlanner(RD); b.reset(0);
    run(a, full, ALL, 1179);
    const vb = run(b, full, ALL, 10, 700);
    const va = run(a, full, ALL, 10, 700);
    expect(vb.map((x) => x.full?.kind)).toEqual(va.map((x) => x.full?.kind));
  });
});

describe("待機画面: 左列と時計", () => {
  it("マスタリーが3未満の流れでも、同じ全画面（番組の流れ）を続けて出さない", () => {
    const p = new StandbyPlanner(RD); p.reset(0);
    const d = { ...full, mastery: full.mastery.slice(0, 1) };
    run(p, d, ALL, 1179);
    const seq = p.fullHistory().filter((s) => s.start < 1179);
    expect(seq.length).toBeGreaterThan(3);
    for (let i = 1; i < seq.length; i++) expect([seq[i - 1].start, seq[i].kind]).not.toEqual([seq[i - 1].start, seq[i - 1].kind]);
  });

  it("Data Dragon で引けないマスタリーは数えない（引けた数で、得意チャンピオンの区間を出すか決める）", () => {
    expect(cardHasData("mastery", full, { ...ALL, mastery: 0 })).toBe(false);
    expect(fullHasData("hype", full, { ...ALL, mastery: 2 })).toBe(false);
    expect(fullHasData("hype", full, { ...ALL, mastery: 3 })).toBe(true);
    expect(leftColumn({ ...full, today: [] }, 0)).toBe("program");
  });

  it("左列は今日の試合→得意チャンピオン→番組の流れの順で、空にしない", () => {
    expect(leftColumn(full)).toBe("today");
    expect(leftColumn({ ...full, today: [] })).toBe("mastery");
    expect(leftColumn(EMPTY_STANDBY)).toBe("program");
  });
  it("偽のカウントダウンは出さない（ロビー・不明は時計なし）", () => {
    expect(queueClock(EMPTY_STANDBY)).toBeNull();
    expect(queueClock({ ...EMPTY_STANDBY, queue: { state: "lobby", elapsed: null, estimate: null, readyLeft: null, queueId: 420 } })).toBeNull();
    expect(queueClock({ ...EMPTY_STANDBY, queue: { state: "searching", elapsed: 42, estimate: 120, readyLeft: null, queueId: 420 } })).toMatchObject({ kind: "searching", elapsed: 42, estimate: 120 });
  });
});
