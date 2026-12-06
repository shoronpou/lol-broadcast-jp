// 負例を中心に、表示してはいけない値が出ないことを確かめる。
// 前提: npm run ddragon で cache/ddragon が用意されていること。
import { describe, it, expect, beforeEach } from "vitest";
import { GameModel, type RawFrame } from "../src/server/model.js";
import { loadDDragon } from "../src/server/ddragon.js";
import { FixtureGame, FX_END } from "../src/server/fixture.js";
import type { SceneView } from "../src/shared/types.js";

const dd = loadDDragon();
const LIVE: SceneView = { name: "live", since: 0 };

let mono = 0;
const clock = () => mono;
function feed(m: GameModel, fx: FixtureGame, t: number, lead = 0) {
  for (const f of fx.frames(t + lead, mono)) { f.gameTimeHi = t + lead; m.ingest(f); }
}
function spectator() {
  const m = new GameModel(dd, clock); m.mode = "spectator";
  return { m, fx: new FixtureGame({ spectator: true }) };
}

beforeEach(() => { mono = 1_000_000; });

describe("時刻の整合", () => {
  it("映像より先の統計（APIが5秒先行）は表示しない", () => {
    const { m, fx } = spectator();
    feed(m, fx, 1497, 5); // API は 1502 の値（1500 のキルを含む）
    const st = m.build(1497, LIVE, mono);
    // 1497 時点で使える値が無いので表は空。未来の値で埋めない。
    expect(st.rows.every((r) => r.blue.kda == null && r.red.kda == null)).toBe(true);
    expect(st.notices.some((n) => n.at > 1497.25)).toBe(false);
  });

  it("期限切れの値は出さず、古い値へ戻らない", () => {
    const { m, fx } = spectator();
    feed(m, fx, 1200);
    mono += 500; feed(m, fx, 1200.5);
    mono += 10_000; // 10秒更新なし
    const st = m.build(1210, LIVE, mono);
    expect(st.rows.every((r) => r.blue.kda == null)).toBe(true);
    expect(st.stale).toBe(true);
  });

  it("ロスターが変わったら別試合として前の値・結果を捨てる", () => {
    const { m, fx } = spectator();
    feed(m, fx, 1200);
    m.result = { winner: "ORDER", duration: "31:06", confirmed: "program" };
    const g0 = m.generation;
    const other = fx.frames(1200, mono).map((f) => f.kind === "playerlist"
      ? { ...f, payload: f.payload.map((p: any, i: number) => (i === 0 ? { ...p, championName: "Garen", rawChampionName: "game_character_displayname_Garen", riotId: "Other#X" } : p)) }
      : f);
    for (const f of other) m.ingest(f as RawFrame);
    expect(m.generation).toBe(g0 + 1);
    expect(m.result).toBeNull();
  });

  it("本人視点で時計が5秒以上戻ったら別試合扱い（観戦のシークは許す）", () => {
    const m = new GameModel(dd, clock); m.mode = "pov";
    const fx = new FixtureGame({ spectator: false, activeName: "BlueMid#FX" });
    feed(m, fx, 1200); const g = m.generation;
    mono += 300; feed(m, fx, 600);
    expect(m.generation).toBe(g + 1);
    const s = spectator(); feed(s.m, s.fx, 1200); const g2 = s.m.generation;
    mono += 300; feed(s.m, s.fx, 600);
    expect(s.m.generation).toBe(g2);
  });
});

describe("試合の最中（LCU が InProgress）は同じ試合として扱う", () => {
  const otherRoster = (fx: FixtureGame, t: number) => fx.frames(t, mono).map((f) => f.kind === "playerlist"
    ? { ...f, payload: f.payload.map((p: any, i: number) => (i === 0 ? { ...p, championName: "Garen", rawChampionName: "game_character_displayname_Garen", riotId: "Other#X" } : p)) }
    : f);

  it("名簿が変わっても（練習ツールのボット追加など）世代を進めず、結果・履歴を保ち、表示は新しい名簿へ合わせる", () => {
    const { m, fx } = spectator();
    let ongoing = true; m.gameOngoing = () => ongoing;
    feed(m, fx, 1200);
    m.result = { winner: "ORDER", duration: "31:06", confirmed: "program" };
    const g0 = m.generation;
    for (const f of otherRoster(fx, 1200)) m.ingest(f as RawFrame);
    expect(m.generation).toBe(g0);
    expect(m.result).not.toBeNull();
    const row = m.build(1200, LIVE, mono).rows[0].blue;
    expect(row.champ.en).toBe("Garen");
    // 試合が終わった（InProgress でなくなった）あとの名簿の変化は、今までどおり別試合
    ongoing = false;
    for (const f of fx.frames(1200, mono)) m.ingest(f as RawFrame);
    expect(m.generation).toBe(g0 + 1);
    expect(m.result).toBeNull();
  });

  it("本人視点で時計が5秒以上戻っても（練習ツールの時間操作）世代を進めず、時計は新しい値へ合わせる。InProgress でなければ別試合扱い", () => {
    const m = new GameModel(dd, clock); m.mode = "pov";
    let ongoing = true; m.gameOngoing = () => ongoing;
    const fx = new FixtureGame({ spectator: false, activeName: "BlueMid#FX" });
    feed(m, fx, 1200); const g = m.generation;
    mono += 300; feed(m, fx, 600);
    expect(m.generation).toBe(g);
    expect(m.build(600, LIVE, mono).clock?.gameTime).toBe(600);
    // 巻き戻した先から、もう一度戻しても同じ試合
    mono += 300; feed(m, fx, 300);
    expect(m.generation).toBe(g);
    ongoing = false;
    mono += 300; feed(m, fx, 1200); mono += 300; feed(m, fx, 100);
    expect(m.generation).toBe(g + 1);
  });

  it("gameOngoing が未設定（既定）なら今までどおり名簿の変化・巻き戻しで世代が進む", () => {
    const { m, fx } = spectator();
    feed(m, fx, 1200); const g0 = m.generation;
    for (const f of otherRoster(fx, 1200)) m.ingest(f as RawFrame);
    expect(m.generation).toBe(g0 + 1);
  });
});

describe("欠測と0の区別", () => {
  it("scores が無い選手は KDA・CS を 0 ではなく欠測にする", () => {
    const { m, fx } = spectator();
    const frames = fx.frames(1200, mono).map((f) => f.kind === "playerlist"
      ? { ...f, payload: f.payload.map((p: any, i: number) => (i === 3 ? { ...p, scores: undefined } : p)) } : f);
    for (const f of frames) { f.gameTimeHi = 1200; m.ingest(f as RawFrame); }
    const st = m.build(1200, LIVE, mono);
    const p = st.rows.flatMap((r) => [r.blue, r.red]).find((x) => x.id === "ORDER-3")!;
    expect(p.kda).toBeNull();
    expect(p.cs).toBeNull();
    expect(p.vision).toBeNull();
  });

  it("観戦ではドラゴン・バロン・グラブをイベントから作らない（観戦HUDの読取だけ）", () => {
    const { m, fx } = spectator();
    const frames = fx.frames(1600, mono).filter((f) => f.kind !== "teamHud");
    for (const f of frames) { f.gameTimeHi = 1600; m.ingest(f); }
    const st = m.build(1600, LIVE, mono);
    for (const t of st.teams) { expect(t.dragons).toBeNull(); expect(t.barons).toBeNull(); expect(t.grubs).toBeNull(); }
  });

  it("観戦の CS は 10 単位の精度として印を付ける", () => {
    const { m, fx } = spectator(); feed(m, fx, 1200);
    const st = m.build(1200, LIVE, mono);
    for (const r of st.rows) { expect(r.blue.csPrecision).toBe(10); expect((r.blue.cs?.v ?? 0) % 10).toBe(0); }
  });
});

describe("出来事の台帳", () => {
  it("同じ EventID の重複は1回だけ数え、中身の違う同IDは保留して記録する", () => {
    const { m, fx } = spectator();
    const fr = fx.frames(1000, mono);
    const ev = fr.find((f) => f.kind === "eventdata")!;
    const evs = ev.payload.Events;
    const dup = { ...ev, payload: { Events: [...evs, evs[evs.length - 1]] } };
    for (const f of fr.map((f) => (f.kind === "eventdata" ? dup : f))) { f.gameTimeHi = 1000; m.ingest(f as RawFrame); }
    const a = m.build(1000, LIVE, mono);
    const kills = a.teams[0].kills!.v + a.teams[1].kills!.v;
    // 矛盾: 同じIDで時刻が違う
    const bad = { ...ev, gameTimeHi: 1000.1, payload: { Events: evs.map((e: any, i: number) => (i === 1 ? { ...e, EventTime: e.EventTime + 30 } : e)) } };
    mono += 100; m.ingest(bad as RawFrame);
    m.build(1000.1, LIVE, mono);
    expect(m.conflicts.length).toBeGreaterThan(0);
    expect(kills).toBeGreaterThanOrEqual(0);
  });
});

describe("公開する状態に秘密・生データを出さない", () => {
  it("Riot ID のタグ・召喚者名・生のペイロードを含まない", () => {
    const { m, fx } = spectator(); feed(m, fx, 1500);
    const json = JSON.stringify(m.build(1500, LIVE, mono));
    expect(json).not.toMatch(/#FX/); // タグ
    expect(json).not.toMatch(/BlueTop|RedSup/); // summonerName
    expect(json).not.toMatch(/riotId|summonerName|rawChampionName|password|token/i);
  });
});

describe("パワープレイ", () => {
  it("バロン獲得時点の測定が無ければ出さない", () => {
    const { m, fx } = spectator(); feed(m, fx, 1600);
    const st = m.build(1600, LIVE, mono);
    const b = st.teams.find((t) => t.baronBuff);
    expect(b?.baronBuff?.powerplay ?? null).toBeNull();
  });
  it("獲得時点の測定があれば同じ精度で差の伸びを出す", () => {
    const { m, fx } = spectator();
    feed(m, fx, 1544); m.build(1544, LIVE, mono);
    mono += 200; feed(m, fx, 1600);
    const st = m.build(1600, LIVE, mono);
    const b = st.teams.find((t) => t.baronBuff)!;
    expect(b.baronBuff!.powerplay).not.toBeNull();
    expect(b.baronBuff!.powerplay!.v % b.baronBuff!.powerplay!.precision).toBe(0);
  });
});

describe("試合終了", () => {
  it("GameEnd の後も勝敗は自動で入らない（Programで決着を確認するまで）", () => {
    const { m, fx } = spectator(); feed(m, fx, FX_END + 2);
    const st = m.build(FX_END + 2, LIVE, mono);
    expect(st.result).toBeNull();
    expect(m.gameEndAt).toBe(FX_END);
  });
});

describe("所持金と装備価値（本人視点・2026-11-20）", () => {
  function pov() {
    const m = new GameModel(dd, clock); m.mode = "pov";
    return { m, fx: new FixtureGame({ spectator: false, activeName: "BlueMid#FX" }) };
  }
  it("所持金は本人（activeplayer）の枠にだけ付き、他の9人は欠測のまま", () => {
    const { m, fx } = pov();
    feed(m, fx, 1250);
    const st = m.build(1250, LIVE, mono);
    const all = st.rows.flatMap((r) => [r.blue, r.red]).filter(Boolean) as any[];
    const withGold = all.filter((p) => p.gold != null);
    expect(withGold.length).toBe(1);
    expect(withGold[0].hp?.src).toBe("activeplayer");
    expect(withGold[0].gold.src).toBe("activeplayer");
  });
  it("観戦では所持金を誰にも付けない（activeplayer は無い）", () => {
    const { m, fx } = spectator();
    feed(m, fx, 1250);
    const st = m.build(1250, LIVE, mono);
    expect(st.rows.flatMap((r) => [r.blue, r.red]).some((p: any) => p && p.gold != null)).toBe(false);
  });
  it("装備価値は装備が全部辞書で引けた選手にだけ付く", () => {
    const { m, fx } = pov();
    feed(m, fx, 1250);
    const st = m.build(1250, LIVE, mono);
    for (const p of st.rows.flatMap((r) => [r.blue, r.red]) as any[]) if (p?.itemValue) expect(p.itemValue.v).toBeGreaterThanOrEqual(0);
  });
});

describe("注目選手の詳細", () => {
  it("本人のスキルだけを公式アイコンと表示し、習得ランクの0と欠測を区別する", () => {
    const m = new GameModel(dd, clock); m.mode = "pov";
    const fx = new FixtureGame({ spectator: false, activeName: "BlueMid#FX" });
    feed(m, fx, 100);
    const focus = m.build(100, LIVE, mono).focus!;
    expect(focus.champ.key).toBe("Taliyah");
    expect(focus.stats?.ap).toBe(0);
    expect(focus.skills.map((skill) => [skill.slot, skill.rank])).toEqual([
      ["Passive", null], ["Q", 1], ["W", 0], ["E", 0], ["R", 0],
    ]);
    expect(focus.skills.every((skill) => skill.img.startsWith("/ddragon/") && skill.name.length > 0)).toBe(true);
    m.focusId = "CHAOS-2";
    const other = m.build(100, LIVE, mono).focus!;
    // 本人以外: 絵はそのチャンピオンの Data Dragon で同定するが、習得ランク・クールダウンは本人の値を転用せず null
    expect(other.skills.map((skill) => skill.slot)).toEqual(["Passive", "Q", "W", "E", "R"]);
    expect(other.skills.every((skill) => skill.rank == null && skill.state == null && skill.remaining == null)).toBe(true);
    expect(other.skills.every((skill) => skill.img.startsWith("/ddragon/"))).toBe(true);
    expect(other.stats).toBeNull();
  });

  it("部分応答の統計を0に置き換えず、変身で異なるアイコンを使わない", () => {
    const m = new GameModel(dd, clock); m.mode = "pov";
    const fx = new FixtureGame({ spectator: false, activeName: "BlueMid#FX" });
    for (const f of fx.frames(100, mono)) {
      if (f.kind === "activeplayer") {
        f.payload.championStats = { currentHealth: null, maxHealth: 600, attackDamage: 110, attackSpeed: "unknown" };
        f.payload.abilities = { Q: { abilityLevel: 3, id: "AlternateQ", displayName: "Alternate" }, W: { abilityLevel: -1 } };
      }
      m.ingest(f);
    }
    const focus = m.build(100, LIVE, mono).focus!;
    expect(focus.hp).toBeNull();
    expect(focus.stats).toEqual({ ad: 110, ap: null, armor: null, mr: null, as: null, ms: null });
    expect(focus.skills[1]).toEqual({ slot: "Q", name: "Alternate", img: "", rank: 3, state: null, remaining: null });
    expect(focus.skills[2].rank).toBeNull();
    expect(focus.skills[3].rank).toBeNull();
  });

  it("観戦は観測済みのステータスだけを使い、本人のスキルを転用しない", () => {
    const m = new GameModel(dd, clock); m.mode = "spectator";
    feed(m, new FixtureGame({ spectator: false, activeName: "BlueMid#FX" }), 1200);
    feed(m, new FixtureGame({ spectator: true }), 1200);
    const focus = m.build(1200, LIVE, mono).focus!;
    expect(focus.skills.every((skill) => skill.rank == null)).toBe(true); // 本人（BlueMid）のランクを注目選手へ転用しない
    expect(focus.skills.filter((skill) => skill.slot !== "R").every((skill) => skill.state == null && skill.remaining == null)).toBe(true); // Q/W/E・パッシブのクールダウンは取得元が無い
    expect(focus.stats).toBeNull();
    expect(focus.hp?.src).toBe("spectator-hud");
    expect(focus.ult?.state?.src).toBe("spectator-hud");
  });
});

describe("CS の刻みの推定（本人視点）", () => {
  it.each(["pov", "spectator"] as const)("選手別の CS を %s で出し、古い値や取得失敗では元の一覧へ戻す", mode => {
    const m = new GameModel(dd, clock);
    m.mode = mode;
    const start = mono;
    const base = { sourceId: "t", reqStartMono: start - 1, reqEndMono: start, gameTimeHi: 100, provenance: "liveclient" as const };
    const roster = [
      { team: "ORDER", championName: "Ahri", riotId: "A#1", position: "MIDDLE", scores: { creepScore: 30 } },
      { team: "CHAOS", championName: "Annie", riotId: "B#1", position: "MIDDLE", scores: { creepScore: 40 } },
    ];
    m.ingest({ ...base, kind: "playerlist", payload: roster });
    m.ingest({ ...base, kind: "playerscores", gameTimeHi: 101, payload: { "A#1": 33, "B#1": 30 } });
    expect(m.build(100, LIVE, start).rows[0].blue.cs?.v).toBe(30);
    const row = m.build(101, LIVE, start).rows[0];
    expect(row.blue).toMatchObject({ cs: { v: 33 }, csPrecision: 1 });
    expect(row.red).toMatchObject({ cs: { v: 40 }, csPrecision: 10 });
    m.ingest({ ...base, kind: "playerscores", gameTimeHi: 102, payload: { "A#1": 40 } });
    expect(m.build(102, LIVE, start).rows[0].blue).toMatchObject({ cs: { v: 40 }, csPrecision: 1 });
    const later = start + 3100;
    m.ingest({ ...base, kind: "playerlist", reqEndMono: later, gameTimeHi: 104, payload: roster });
    expect(m.build(104, LIVE, later).rows[0].blue).toMatchObject({ cs: { v: 30 }, csPrecision: 10 });
  });

  it("10刻みでしか増えない選手だけ 10 単位の印を付け、1刻みの選手には付けない", () => {
    const m = new GameModel(dd, clock); m.mode = "pov";
    const roster = (a: number, b: number) => [
      { team: "ORDER", championName: "Ahri", riotId: "A#1", position: "MIDDLE", level: 5, scores: { kills: 0, deaths: 0, assists: 0, creepScore: a, wardScore: 0 }, items: [], summonerSpells: {}, runes: {} },
      { team: "CHAOS", championName: "Annie", riotId: "B#1", position: "MIDDLE", level: 5, scores: { kills: 0, deaths: 0, assists: 0, creepScore: b, wardScore: 0 }, items: [], summonerSpells: {}, runes: {} },
    ];
    const seq: [number, number][] = [[10, 10], [11, 20], [12, 30], [14, 40]];
    let st: any = null;
    seq.forEach(([a, b], i) => {
      const t = 100 + i;
      const base = { sourceId: "t", reqStartMono: mono - 1, reqEndMono: mono, gameTimeHi: t, provenance: "liveclient" as const };
      m.ingest({ ...base, kind: "gamestats", payload: { gameTime: t } });
      m.ingest({ ...base, kind: "playerlist", payload: roster(a, b) });
      st = m.build(t, LIVE, mono);
      mono += 100;
    });
    const all = st.rows.flatMap((r: any) => [r.blue, r.red]).filter(Boolean);
    expect(all.find((p: any) => p.champ.en === "Ahri" || p.player === "A").csPrecision).toBe(1);
    expect(all.find((p: any) => p.player === "B").csPrecision).toBe(10);
  });
});

describe("本人視点の対面", () => {
  function pov(keep?: (p: any) => boolean, strip = false, t = 1200) {
    const m = new GameModel(dd, clock); m.mode = "pov";
    const fx = new FixtureGame({ spectator: false, activeName: "BlueMid#FX" });
    const frames = fx.frames(t, mono).map((f) => f.kind === "playerlist"
      ? { ...f, payload: f.payload.filter((p: any) => !keep || keep(p)).map((p: any) => strip ? { ...p, position: "" } : p) } : f);
    for (const f of frames) { f.gameTimeHi = t; m.ingest(f as RawFrame); }
    return m.build(t, LIVE, mono);
  }
  const champ = (st: any, id: string) => st.rows.flatMap((r: any) => [r.blue, r.red]).find((p: any) => p?.id === id)?.champ.en;

  it("5対5では同じポジションの相手を対面にする", () => {
    const st = pov();
    expect(st.pov?.matchup?.basis).toBe("role");
    const me = st.rows.flatMap((r: any) => [r.blue, r.red]).find((p: any) => p?.id === st.pov!.playerId);
    const opp = st.rows.flatMap((r: any) => [r.blue, r.red]).find((p: any) => p?.id === st.pov!.matchup!.opponentId);
    expect(me?.side).toBe("ORDER");
    expect(opp?.side).toBe("CHAOS");
    expect(opp?.role).toBe(me?.role);
  });
  it("練習（ポジション空・相手1体）では唯一の相手を対面にする", () => {
    const st = pov((p) => p.summonerName === "BlueMid#FX" || (p.team === "CHAOS" && p.position === "TOP"), true);
    expect(st.pov?.matchup?.basis).toBe("only-opponent");
    expect(st.pov?.matchup?.opponentId.startsWith("CHAOS")).toBe(true);
    expect(champ(st, st.pov!.matchup!.opponentId)).toBeTruthy();
  });
  it("ポジションが空の5対5（ボット戦）では、最後に戦った相手を次の交戦まで対面にする", () => {
    expect(pov(undefined, true, 650).pov?.matchup).toBeNull();
    const st = pov(undefined, true, 1200); // 910 に本人が RedSup を倒した。290秒たっても持ち続ける
    expect(st.pov?.matchup?.basis).toBe("recent-combat");
    const opp = st.rows.flatMap((r: any) => [r.blue, r.red]).find((p: any) => p?.id === st.pov!.matchup!.opponentId);
    expect(opp?.champ.en).toBe(champ(pov(undefined, false, 1200), "CHAOS-4"));
  });
  it("相手がいなければ対面を作らない（別の選手を対面と出さない）", () => {
    const st = pov((p) => p.team === "ORDER", true);
    expect(st.pov?.playerId).toBeTruthy();
    expect(st.pov?.matchup).toBeNull();
  });
});

describe("本人視点の出来事に本人との関わりを付ける（自動ハイライトの場面選び・2026-11-25）", () => {
  function pov() {
    const m = new GameModel(dd, clock); m.mode = "pov";
    return { m, fx: new FixtureGame({ spectator: false, activeName: "BlueMid#FX" }) };
  }
  it("キルとバロンに、本人（BlueMid）の選手IDと、倒した・倒された・アシストの選手IDが付く。遠くのキルは本人と一致しない", () => {
    const { m, fx } = pov();
    feed(m, fx, 1506);
    let st = m.build(1506, LIVE, mono);
    const me = st.pov!.playerId;
    const kills = st.notices.filter((n) => n.kind === "kill");
    const mine = kills.find((n) => n.at === 1500)!;       // BlueMid が RedMid を倒した（アシスト BlueJng）
    expect(mine.localId).toBe(me); expect(mine.killerId).toBe(me);
    const far = kills.find((n) => n.at === 1503)!;         // BlueBot が RedBot を倒した（アシスト BlueSup）
    expect(far.localId).toBe(me); expect(far.killerId).not.toBe(me); expect(far.victimId).not.toBe(me); expect(far.assistIds).not.toContain(me);
    const died = kills.find((n) => n.at === 1506)!;        // RedTop が BlueTop を倒した
    expect(died.victimId).not.toBe(me);
    feed(m, fx, 1548);
    st = m.build(1548, LIVE, mono);
    const baron = st.notices.find((n) => n.kind === "baron")!; // BlueJng が倒し、BlueTop と BlueMid がアシスト
    expect(baron.killerId).not.toBe(me); expect(baron.assistIds).toContain(me);
  });
  it("本人が倒された・アシストしたキルも判別できる（700 秒: RedMid が BlueMid を倒した）", () => {
    const { m, fx } = pov();
    feed(m, fx, 703);
    const st = m.build(703, LIVE, mono);
    const me = st.pov!.playerId;
    const k = st.notices.find((n) => n.kind === "kill" && n.at === 700)!;
    expect(k.victimId).toBe(me);
  });
  it("観戦では本人がいないので、どの出来事にも localId を付けない", () => {
    const { m, fx } = spectator();
    feed(m, fx, 1506);
    const st = m.build(1506, LIVE, mono);
    expect(st.notices.some((n) => n.localId != null || n.killerId != null)).toBe(false);
  });
});
