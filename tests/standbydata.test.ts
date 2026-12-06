import { describe, it, expect } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LpStore, StandbyReader, nyDay, sessionDay, summarizeHistory, summarizeMastery, summarizeQueue, summarizeRank } from "../src/server/standbydata.js";

const game = (o: Partial<{ id: number; start: number; dur: number; champ: number; win: boolean; k: number; d: number; a: number }>) => ({
  gameId: o.id ?? 1, gameCreation: o.start ?? Date.parse("2026-11-20T20:00:00-05:00"), gameDuration: o.dur ?? 1800, queueId: 420,
  participants: [{ championId: o.champ ?? 103, stats: { win: o.win ?? true, kills: o.k ?? 5, deaths: o.d ?? 2, assists: o.a ?? 7, totalMinionsKilled: 180, neutralMinionsKilled: 12 } }],
  participantIdentities: [{ player: { gameName: "他人に見える名前は使わない" } }],
});

describe("待機画面のデータ: マッチング", () => {
  it("マッチング中は経過と推定待ち時間、0以下の推定は出さない", () => {
    expect(summarizeQueue("Matchmaking", { searchState: "Searching", timeInQueue: 83.4, estimatedQueueTime: 120 })).toMatchObject({ state: "searching", elapsed: 83.4, estimate: 120 });
    expect(summarizeQueue("Matchmaking", { searchState: "Searching", timeInQueue: 5, estimatedQueueTime: 0 })?.estimate).toBeNull();
  });
  it("承認中は found、押したあとは accepted", () => {
    expect(summarizeQueue("ReadyCheck", { readyCheck: { state: "InProgress", playerResponse: "None", timer: 7 } })).toMatchObject({ state: "found", readyLeft: 7 });
    expect(summarizeQueue("ReadyCheck", { readyCheck: { state: "InProgress", playerResponse: "Accepted", timer: 4 } })?.state).toBe("accepted");
  });
  it("ロビーは lobby、それ以外の段階は null", () => {
    expect(summarizeQueue("Lobby", null)?.state).toBe("lobby");
    expect(summarizeQueue("None", null)).toBeNull();
  });
});

describe("待機画面のデータ: 試合履歴・ランク・マスタリー", () => {
  it("本人の行だけを取り、他人の名前を持たない・新しい順・CS はミニオン＋中立", () => {
    const rows = summarizeHistory({ games: { games: [game({ id: 1, start: 1000 }), game({ id: 2, start: 2000, win: false })] } });
    expect(rows.map((r) => r.gameId)).toEqual([2, 1]);
    expect(rows[0]).toMatchObject({ win: false, cs: 192, k: 5, d: 2, a: 7 });
    expect(JSON.stringify(rows)).not.toContain("他人");
  });
  it("5分未満はリメイク扱い、ms の試合時間は秒に直す", () => {
    const [r] = summarizeHistory({ games: { games: [game({ dur: 200 })] } });
    expect(r.remake).toBe(true);
    expect(summarizeHistory({ games: { games: [game({ dur: 1_800_000 })] } })[0].duration).toBe(1800);
  });
  it("壊れた応答・空の履歴は空配列（例外にしない）", () => {
    expect(summarizeHistory(null)).toEqual([]);
    expect(summarizeHistory({ games: { games: [{ gameId: 1 }] } })).toEqual([]);
  });
  it("ランク: ソロ優先、無ければフレックス、どちらも無ければ null。マスター以上は区分なし", () => {
    expect(summarizeRank({ queueMap: { RANKED_SOLO_5x5: { tier: "GOLD", division: "II", leaguePoints: 47, wins: 10, losses: 8 } } })).toMatchObject({ queue: "RANKED_SOLO_5x5", tier: "GOLD", division: "II", lp: 47 });
    expect(summarizeRank({ queueMap: { RANKED_SOLO_5x5: { tier: "" }, RANKED_FLEX_SR: { tier: "SILVER", division: "I", leaguePoints: 3 } } })?.queue).toBe("RANKED_FLEX_SR");
    expect(summarizeRank({ queueMap: { RANKED_SOLO_5x5: { tier: "NONE", division: "NA" } } })).toBeNull();
    expect(summarizeRank({ queueMap: { RANKED_SOLO_5x5: { tier: "MASTER", division: "I", leaguePoints: 120 } } })?.division).toBeNull();
  });
  it("マスタリー: ポイントの多い順に上位5", () => {
    const m = summarizeMastery([1, 2, 3, 4, 5, 6].map((i) => ({ championId: i, championLevel: 5, championPoints: i * 1000 })));
    expect(m.map((x) => x.championId)).toEqual([6, 5, 4, 3, 2]);
    expect(summarizeMastery({})).toEqual([]);
  });
  it("暦日は America/New_York で数える（UTC の日付ではない）", () => {
    expect(nyDay(Date.parse("2026-11-21T03:00:00Z"))).toBe("2026-11-20");
    // 今日の試合の1日は朝5時で切り替わる: 0時20分（ET）は前の晩の続き、5時以降は新しい日
    expect(sessionDay(Date.parse("2026-11-21T05:20:00Z"))).toBe(sessionDay(Date.parse("2026-11-21T04:00:00Z")));
    expect(sessionDay(Date.parse("2026-11-21T10:30:00Z"))).toBe("2026-11-21");
  });
});

describe("待機画面のデータ: LP の推移と読み取り", () => {
  it("値が変わったときだけ記録する", () => {
    const s = new LpStore(join(mkdtempSync(join(tmpdir(), "lp-")), "lp.json"));
    const r = { queue: "RANKED_SOLO_5x5" as const, tier: "GOLD", division: "II", lp: 40, wins: 1, losses: 0 };
    s.push(r, 1); s.push(r, 2); s.push({ ...r, lp: 58 }, 3);
    expect(s.load().map((p) => p.lp)).toEqual([40, 58]);
    expect(s.push(null, 4).length).toBe(2);
  });
  it("新規アカウント（履歴0・ランク無し・マスタリー無し）でも例外にならず空で返す", async () => {
    const get = async (p: string) => (p.includes("match-history") ? { status: 200, body: { games: { games: [] } } } : p.includes("summoner") ? { status: 200, body: { gameName: "Me", summonerLevel: 3 } } : p.includes("ranked") ? { status: 200, body: { queueMap: {} } } : { status: 200, body: [] });
    const r = await new StandbyReader(get, new LpStore(join(mkdtempSync(join(tmpdir(), "lp-")), "lp.json")), () => Date.parse("2026-11-20T21:00:00-05:00")).read("Lobby");
    expect(r).toMatchObject({ connected: true, self: "Me", today: [], last: null, rank: null, mastery: [], queue: { state: "lobby" } });
  });
  it("クライアントが無ければ connected=false で空", async () => {
    const r = await new StandbyReader(async () => { throw new Error("no-client"); }, new LpStore(join(mkdtempSync(join(tmpdir(), "lp-")), "lp.json"))).read(null);
    expect(r.connected).toBe(false);
    expect(r.today).toEqual([]);
  });
  it("今日の試合だけを today に入れ、直近は last に残す", async () => {
    const now = Date.parse("2026-11-20T21:00:00-05:00");
    const hist = { games: { games: [game({ id: 9, start: Date.parse("2026-11-19T22:00:00-05:00") }), game({ id: 10, start: Date.parse("2026-11-20T19:00:00-05:00") })] } };
    const get = async (p: string) => (p.includes("match-history") ? { status: 200, body: hist } : p.includes("summoner") ? { status: 200, body: { gameName: "Me" } } : { status: 404, body: {} });
    const r = await new StandbyReader(get, new LpStore(join(mkdtempSync(join(tmpdir(), "lp-")), "lp.json")), () => now).read(null);
    expect(r.today.map((x) => x.gameId)).toEqual([10]);
    expect(r.last?.gameId).toBe(10);
  });
  it("読み直しで一部の読みが失敗しても、前に読めた試合・マスタリー・名前を消さない（待機の途中で空の枠にしない）", async () => {
    let now = Date.parse("2026-11-20T21:00:00-05:00"), broken = false;
    const hist = { games: { games: [game({ id: 10, start: Date.parse("2026-11-20T19:00:00-05:00") })] } };
    const mast = [{ championId: 103, championLevel: 7, championPoints: 120000 }];
    const get = async (p: string) => {
      if (broken && (p.includes("match-history") || p.includes("mastery"))) throw new Error("timeout");
      if (p.includes("current-summoner") && !p.includes("match-history")) return broken ? { status: 404, body: {} } : { status: 200, body: { gameName: "Me" } };
      return p.includes("match-history") ? { status: 200, body: hist } : p.includes("mastery") ? { status: 200, body: mast } : { status: 404, body: {} };
    };
    const rd = new StandbyReader(get, new LpStore(join(mkdtempSync(join(tmpdir(), "lp-")), "lp.json")), () => now);
    const a = await rd.read(null);
    expect(a.today.length).toBe(1); expect(a.mastery.length).toBe(1); expect(a.self).toBe("Me");
    broken = true; now += 60_000;
    const b = await rd.read(null);
    expect(b.today.map((x) => x.gameId)).toEqual([10]);
    expect(b.last?.gameId).toBe(10);
    expect(b.mastery.length).toBe(1);
    expect(b.self).toBe("Me");
  });
});
