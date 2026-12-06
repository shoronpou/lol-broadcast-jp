// v8 で足した要件の負例を中心に: CS の精度、声の経路の門番、名前付きの声の許諾照合、会話の受け渡し、読み、言ってはいけない台詞。
import { describe, it, expect } from "vitest";
import { Commentator, CueQueue, yomi, goldWords, toSpeech, type CueLine } from "../src/server/commentary.js";
import { CAST_MONITOR_AND_OUTPUT, CAST_MONITOR_OFF, LOL_PROFILE, judgeRoute } from "../src/server/castroute.js";
import { planVoices, verifyAgainstSpeakers } from "../src/server/voices.js";
import { GameModel } from "../src/server/model.js";
import { loadDDragon } from "../src/server/ddragon.js";
import type { Notice, PublicState } from "../src/shared/types.js";

function pv(id: string, side: "ORDER" | "CHAOS", champ: string, o: any = {}): any {
  return { id, side, order: 0, role: null, player: id, champ: { key: "", name: champ, en: champ, img: "", loading: "", ultImg: "" },
    level: o.level != null ? { v: o.level, src: "liveclient", at: 0 } : null, kda: null, cs: o.cs != null ? { v: o.cs, src: "liveclient", at: 0 } : null,
    csPrecision: o.csPrecision ?? 1, vision: null, wards: null, items: null, trinket: null,
    itemValue: null, gold: null, spells: [], keystone: null, ult: null, hp: null, resource: null, resourceless: false,
    dead: o.dead ? { v: o.dead, src: "liveclient", at: 0 } : null, focused: false };
}
function state(gen: number, o: { b?: any; r?: any; teams?: any; scene?: string; result?: any } = {}): PublicState {
  return { v: 1, generation: gen, seq: 1, mode: "pov", layout: "pov", showName: "", stale: false, clock: null, teams: o.teams ?? null,
    rows: [{ blue: o.b ?? pv("ORDER-0", "ORDER", "アーリ"), red: o.r ?? pv("CHAOS-0", "CHAOS", "アニー"), diff: null }],
    focus: null, notices: [], scene: { name: o.scene ?? "live", since: 0 }, result: o.result ?? null, stats: null, ddragon: "" } as any;
}
const team = (side: "ORDER" | "CHAOS", o: any = {}) => ({ side, name: side, tag: "", kills: o.kills != null ? { v: o.kills, src: "liveclient", at: 0 } : null, towers: null, grubs: null,
  dragons: o.dragons ? { v: o.dragons, src: o.dsrc ?? "spectator-hud", at: o.dat ?? 0 } : null, barons: null,
  gold: o.gold != null ? { v: o.gold, kind: "itemValue", precision: 1, src: "liveclient", at: 0 } : null, baronBuff: null, elderBuff: null });

describe("CS の精度（v7 の録画の値）", () => {
  const roster = (cs: number[]) => cs.map((c, i) => ({ team: i < 5 ? "ORDER" : "CHAOS", championName: ["Ahri", "Annie", "Ashe", "Garen", "Lux", "Jinx", "Zed", "Yasuo", "Lee Sin", "Thresh"][i], riotId: `P${i}#1`, position: "", level: 3,
    scores: { kills: 0, deaths: 0, assists: 0, creepScore: c, wardScore: 0 }, items: [], summonerSpells: {}, runes: {} }));
  it("最初の 0・10・30 を「正確」と扱わない（録画の 3→0・9→0・33→30 は、10刻みと表示されるべきだった）", () => {
    const m = new GameModel(loadDDragon());
    m.mode = "pov";
    let mono = 1000;
    const base = { sourceId: "t", reqStartMono: mono - 1, reqEndMono: mono, gameTimeHi: 89, provenance: "liveclient" as const };
    m.ingest({ ...base, kind: "gamestats", payload: { gameTime: 89 } });
    m.ingest({ ...base, kind: "playerlist", payload: roster([0, 0, 30, 10, 0, 30, 30, 40, 0, 0]) });
    const st = m.build(89, { name: "live", since: 0 } as any, mono);
    const all = st.rows.flatMap((r: any) => [r.blue, r.red]).filter(Boolean);
    expect(all.length).toBe(10);
    for (const p of all) expect(p.csPrecision).toBe(10);
  });
  it("10の倍数でない値を一度見たら、その選手だけ1体刻み", () => {
    const m = new GameModel(loadDDragon());
    m.mode = "pov";
    const base = { sourceId: "t", reqStartMono: 999, reqEndMono: 1000, gameTimeHi: 100, provenance: "liveclient" as const };
    m.ingest({ ...base, kind: "gamestats", payload: { gameTime: 100 } });
    m.ingest({ ...base, kind: "playerlist", payload: roster([33, 30, 30, 30, 30, 30, 30, 30, 30, 30]) });
    const all = m.build(100, { name: "live", since: 0 } as any, 1000).rows.flatMap((r: any) => [r.blue, r.red]).filter(Boolean);
    expect(all.filter((p: any) => p.csPrecision === 1).length).toBe(1);
  });
});

describe("実況の配信トラックと物理スピーカーの分離", () => {
  const source = { browserAudio: true, monitoring: CAST_MONITOR_OFF, mixTrack: true };
  const route = { profile: LOL_PROFILE, collection: LOL_PROFILE, sources: [source, source] };
  it("LoL のプロファイルとコレクションで、両方のソースがトラック 1 のみへ出れば通す", () => {
    expect(judgeRoute(route).state).toBe("ok");
  });
  it("OBS 未接続・別プロファイル・別コレクションでは声を出さない", () => {
    expect(judgeRoute(null).state).toBe("unknown");
    expect(judgeRoute({ ...route, profile: "Untitled" }).state).toBe("blocked");
    expect(judgeRoute({ ...route, collection: "Untitled" }).state).toBe("blocked");
  });
  it("Discord 用に実際に適用された VB-CABLE だけ通す", () => {
    const renderId = "{0.0.0.00000000}.{00000000-0000-0000-0000-000000000002}";
    const cable = { renderId, captureId: "capture", name: "CABLE Input", listen: false };
    const monitor = { ...route, sources: [{ ...source, monitoring: CAST_MONITOR_AND_OUTPUT }, source],
      cable, configuredMonitorId: renderId, appliedMonitorId: renderId };
    expect(judgeRoute(monitor).state).toBe("ok");
    expect(judgeRoute({ ...monitor, configuredMonitorId: "default" }).state).toBe("blocked");
    expect(judgeRoute({ ...monitor, appliedMonitorId: "default" }).state).toBe("blocked");
    expect(judgeRoute({ ...monitor, cable: { ...cable, listen: true } }).state).toBe("blocked");
    expect(judgeRoute({ ...monitor, cable: { ...cable, listen: null } }).state).toBe("blocked");
  });
  it("物理機器へのモニター、OBS 音声制御なし、または配信トラックなしでは声を出さない", () => {
    for (const unsafe of [{ monitoring: "OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT" }, { browserAudio: false }, { mixTrack: false }]) {
      expect(judgeRoute({ ...route, sources: [source, { ...source, ...unsafe }] }).state).toBe("blocked");
    }
  });
});

describe("名前付きの声（許諾が揃った役だけ）", () => {
  const voice = (role: string, uuid: string, rightsId = "r-1") => ({ role, engine: "aivis", speakerUuid: uuid, styleName: "ノーマル", styleId: 888, modelHash: "abc", rightsId, display: "実況 X（許諾済み合成音声）" });
  const rights = (o: any = {}) => [{ rightsId: "r-1", speaker: "X", provider: "本人", grantedAt: "2026-11-20", scopes: { train: true, generate: true, broadcast: true, ...o.scopes }, revoked: o.revoked }];
  it("割当も許諾も無ければ両役とも汎用", () => {
    const p = planVoices(null, null);
    expect(p.pbp.state).toBe("generic"); expect(p.color.state).toBe("generic");
  });
  it("許諾が撤回済み・Discord 送出が範囲外なら使わない", () => {
    expect(planVoices({ pbp: voice("pbp", "u1") }, rights({ revoked: true })).pbp.state).toBe("generic");
    expect(planVoices({ pbp: voice("pbp", "u1") }, rights({ scopes: { broadcast: false } })).pbp.state).toBe("generic");
  });
  it("片方の役だけ揃っていれば、その役だけ名前付き（他方へ回さない）", () => {
    const p = planVoices({ pbp: voice("pbp", "u1") }, rights());
    expect(p.pbp.state).toBe("named"); expect(p.color.state).toBe("generic");
  });
  it("役の取り違え（解説の欄に実況の割当）・2役に同じ話者は止める", () => {
    expect(planVoices({ color: voice("pbp", "u1") }, rights()).color.state).toBe("generic");
    const both = planVoices({ pbp: voice("pbp", "u1"), color: voice("color", "u1") }, rights());
    expect(both.pbp.state).toBe("generic"); expect(both.color.state).toBe("generic");
  });
  it("エンジンの /speakers と UUID・スタイル名・ID が全部一致しなければ汎用へ戻す", () => {
    const p = planVoices({ pbp: voice("pbp", "u1") }, rights()).pbp;
    expect(verifyAgainstSpeakers(p, [{ speaker_uuid: "u1", styles: [{ name: "ノーマル", id: 888 }] }]).state).toBe("named");
    expect(verifyAgainstSpeakers(p, [{ speaker_uuid: "u2", styles: [{ name: "ノーマル", id: 888 }] }]).state).toBe("generic");
    expect(verifyAgainstSpeakers(p, [{ speaker_uuid: "u1", styles: [{ name: "ノーマル", id: 999 }] }]).state).toBe("generic");
  });
});

describe("読み（字幕と読み上げを分ける）", () => {
  it("数字を漢数字の読みに、金額は百の位で丸めて「約」を付ける", () => {
    expect(yomi(1700)).toBe("千七百");
    expect(yomi(12400)).toBe("一万二千四百");
    expect(yomi(31)).toBe("三十一");
    expect(goldWords(1734)).toEqual({ text: "1.7K", speech: "約千七百" });
    expect(toSpeech("CSを見ると30差")).toBe("シーエスを見ると三十差");
  });
});

describe("会話の受け渡しと言ってはいけない台詞", () => {
  const dragon = (id: string, at: number): Notice => ({ id, kind: "dragon", side: "ORDER", title: "インファーナルドラゴン", at, until: at + 8 });
  it("ドラゴンの数が両チーム分そろっていないとき「リード」と言わない（v6 の負例）", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    const l = c.observe(state(1), [dragon("d1", 101)], 101.5);
    expect(l.some((x) => x.role === "pbp")).toBe(true);
    expect(l.some((x) => /リード|一歩/.test(x.text))).toBe(false);
  });
  it("両チームのドラゴン数が同じ出典・同じ時刻で揃っていれば、数を比べる（同数なら「並び」）", () => {
    const c = new Commentator();
    const teams = [team("ORDER", { dragons: ["a", "b"] }), team("CHAOS", { dragons: ["c", "d"] })];
    c.observe(state(1, { teams }), [], 100);
    const l = c.observe(state(1, { teams }), [dragon("d1", 101)], 101.5);
    expect(l.find((x) => x.role === "color")?.text).toContain("並び");
  });
  it("決着の確認待ち（ending）では、キルが来ても話さない", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    expect(c.observe(state(1, { scene: "ending" }), [{ id: "k", kind: "kill", side: "ORDER", title: "", at: 101, until: 106, killer: "アーリ", victim: "アニー" }], 101.2)).toEqual([]);
  });
  it("静かな時間は、実況→解説のように二人で受け渡す（キルと装備の価値の食い違い）", () => {
    const c = new Commentator({ topicEvery: 5 });
    const teams = [team("ORDER", { kills: 3, gold: 9800 }), team("CHAOS", { kills: 4, gold: 9000 })];
    c.observe(state(1, { teams }), [], 100);
    const l = c.observe(state(1, { teams }), [], 106);
    // 実況が事実、解説が意味、長い解説のあとは実況の短い相づち（v9）
    expect(l.map((x) => x.role)).toEqual(["pbp", "color", "pbp"]);
    expect(l[1].replyTo).toBe(l[0].id);
    expect(l[2].replyTo).toBe(l[1].id);
    expect(l[1].text).toContain("キルではレッドが上");
    expect(l[1].text).toContain("ブルーが上");
  });
  it("同じ話題・同じ数字をすぐには繰り返さない", () => {
    const c = new Commentator({ topicEvery: 5 });
    const teams = [team("ORDER", { kills: 3, gold: 9800 }), team("CHAOS", { kills: 4, gold: 9000 })];
    c.observe(state(1, { teams }), [], 100);
    c.observe(state(1, { teams }), [], 106);
    expect(c.observe(state(1, { teams }), [], 112)).toEqual([]);
  });
  it("交戦中の単独キルでない普通のキルには、復活までの秒数と人数差を解説が足す（確かめた値だけ）", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    const r = pv("CHAOS-0", "CHAOS", "アニー", { dead: { isDead: true, respawnAt: 122 } });
    const l = c.observe(state(1, { r }), [{ id: "k1", kind: "kill", side: "ORDER", title: "", at: 101, until: 106, killer: "アーリ", victim: "アニー" }], 101.2);
    expect(l[0].role).toBe("pbp");
    const col = l.find((x) => x.role === "color")!;
    expect(col.text).toContain("約21秒");
    expect(col.text).toContain("ブルーが一人多い");
    expect(col.replyTo).toBe(l[0].id);
  });
  it("リプレイから生へ戻ったら、今の画面の事実から再開する", () => {
    const c = new Commentator();
    const teams = [team("ORDER", { kills: 5 }), team("CHAOS", { kills: 2 })];
    c.observe(state(1, { teams }), [], 100);
    c.observe(state(1, { teams, scene: "replay" }), [], 101);
    const l = c.observe(state(1, { teams, scene: "live" }), [], 110);
    expect(l[0].text).not.toContain("ライブに戻ります");
    expect(l[0].text).toContain("5対2");
    expect(l[0].text).toContain("ブルーが3キルリード");
  });
});

describe("読み上げの順番待ち（返し・中断）", () => {
  const L = (id: string, role: "pbp" | "color", priority: number, o: Partial<CueLine> = {}): CueLine => ({ id, role, text: id, at: 100, expiresAt: 200, priority, generation: 1, ...o });
  it("返しは元の台詞が読まれてから。元が捨てられたら返しも捨てる", () => {
    const q = new CueQueue();
    q.push([L("a", "pbp", 3), L("b", "color", 3, { replyTo: "a", notBefore: 102 })]);
    expect(q.next(100, 1, 0)?.id).toBe("a");
    expect(q.next(101, 1, 0)).toBeNull(); // まだ notBefore 前
    expect(q.next(102, 1, 0)?.id).toBe("b");
    const q2 = new CueQueue();
    q2.push([L("a", "pbp", 3, { expiresAt: 100.5 }), L("b", "color", 3, { replyTo: "a" })]);
    expect(q2.next(101, 1, 0)).toBeNull();
  });
  it("重要な実況（優先度8以上）が来たら、静かな時間の話題は捨てる", () => {
    const q = new CueQueue();
    q.push([L("calm", "color", 2), L("calm2", "pbp", 2, { replyTo: "calm" })]);
    q.push([L("baron", "pbp", 10)]);
    expect(q.next(100, 1, 0)?.id).toBe("baron");
    expect(q.next(100, 1, 0)).toBeNull();
  });
});

describe("他社レビュー（v8・視聴者目線）の指摘", () => {
  const K = (id: string, at: number, side: "ORDER" | "CHAOS", killer: string, victim: string): Notice => ({ id, kind: "kill", side, title: "", at, until: at + 5, killer, victim } as any);
  it("交戦の取り返しは、どちらが返したかとキルした選手を言う", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    c.observe(state(1), [K("k1", 101, "ORDER", "アーリ", "アニー")], 101.2);
    const l = c.observe(state(1), [K("k1", 101, "ORDER", "アーリ", "アニー"), K("k2", 104, "CHAOS", "ジンクス", "アーリ")], 104.2);
    const call = l.find((x) => x.role === "pbp")!;
    expect(call.text).toContain("返す");
    expect(call.text).toContain("ジンクス");
  });
  it("記録に1件もキルが無い選手の連続キル通知は言わない", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    const mk: Notice = { id: "m", kind: "multikill", side: "ORDER", title: "", at: 103, until: 110, killer: "ゼド", streak: 2 } as any;
    expect(c.observe(state(1), [mk], 103.2).some((x) => x.text.includes("ダブルキル"))).toBe(false);
  });
  it("新しいキルの実況が来たら、まだ読んでいない解説の説明は捨てる", () => {
    const q = new CueQueue();
    const L = (id: string, role: "pbp" | "color", priority: number, o: Partial<CueLine> = {}): CueLine => ({ id, role, text: id, at: 100, expiresAt: 200, priority, generation: 1, ...o });
    q.push([L("old", "color", 5, { move: "explain" })]);
    q.push([L("kill", "pbp", 7, { move: "call" })]);
    const got: string[] = [];
    for (let t = 100; t < 130; t += 1) { const n = q.next(t, 1, t * 1000); if (n) got.push(n.id); }
    expect(got).toEqual(["kill"]);
  });
  it("返しが控えている間は、別の話題を挟まない（出来事の実況だけは先に読む）", () => {
    const q = new CueQueue();
    const L = (id: string, role: "pbp" | "color", priority: number, o: Partial<CueLine> = {}): CueLine => ({ id, role, text: id, at: 100, expiresAt: 200, priority, generation: 1, ...o });
    q.push([L("dead", "pbp", 4, { move: "call", topicId: "dead" }), L("dead:c", "color", 4, { replyTo: "dead", notBefore: 102.5 })]);
    expect(q.next(100, 1, 0)?.id).toBe("dead");
    q.push([L("gold", "color", 4, { topicId: "gold", at: 101 })]);
    expect(q.next(101, 1, 0)).toBeNull();
    expect(q.next(102.6, 1, 0)?.id).toBe("dead:c");
    expect(q.next(103, 1, 0)?.id).toBe("gold");
    // 出来事の実況は待たずに読む
    const q2 = new CueQueue();
    q2.push([L("a", "pbp", 4, { move: "call", topicId: "dead" }), L("a:c", "color", 4, { replyTo: "a", notBefore: 103 })]);
    q2.next(100, 1, 0);
    q2.push([L("kill", "pbp", 7, { move: "call" })]);
    expect(q2.next(101, 1, 0)?.id).toBe("kill");
  });
  it("リプレイは解説1本で、数秒のリプレイに収まる長さ（録画の検証で2本目が一度も聞こえなかった）", () => {
    const c = new Commentator();
    c.observe(state(1), [], 100);
    const ks = [K("k1", 101, "ORDER", "アーリ", "アニー"), K("k2", 103, "ORDER", "エズリアル", "ジンクス"), K("k3", 105, "CHAOS", "ゼド", "ルクス"), K("k4", 107, "ORDER", "エズリアル", "ゼド")];
    c.observe(state(1), ks, 107.5);
    const rs = state(1, { scene: "replay" }) as any; rs.scene = { name: "replay", since: 109, replayClock: 1100 };
    const l = c.observe(rs, ks, 110);
    expect(l.length).toBe(1);
    expect(l[0].role).toBe("color");
    expect(l[0].text.length).toBeLessThanOrEqual(40);
    expect(l[0].text).toContain("3対1");
    expect(l[0].text).not.toContain("仕掛け");
    expect(l[0].text.startsWith("リプレイ")).toBe(false);
  });
  it("見たドラゴンの討伐から、次の時刻を言う（5分後）。見ていなければ言わない", () => {
    const c = new Commentator({ topicEvery: 5 });
    c.observe(state(1), [], 590);
    const d = { id: "d1", kind: "dragon", side: "CHAOS", title: "オーシャンドラゴン", at: 601, until: 606 } as any as Notice;
    c.observe(state(1), [d], 601.2);
    let said: string[] = [];
    for (let t = 606; t <= 660; t += 6) said = said.concat(c.observe(state(1), [d], t).map((y) => y.text));
    expect(said.some((y) => y.includes("15分すぎに出ます") && !/（\d+分\d+秒）/.test(y))).toBe(true);
    const c2 = new Commentator({ topicEvery: 5 });
    c2.observe(state(1), [], 590);
    let said2: string[] = [];
    for (let t = 606; t <= 660; t += 6) said2 = said2.concat(c2.observe(state(1), [], t).map((y) => y.text));
    expect(said2.some((y) => y.includes("ドラゴン"))).toBe(false);
  });
  it("アイテム名のカタカナの間の空白を読み上げでは詰める（3語以上でも）", () => {
    expect(toSpeech("インフィニティ エッジ ロング ソード")).toBe("インフィニティエッジロングソード");
  });
  it("「塔」と言わない", () => {
    const c = new Commentator();
    const fs = require("node:fs") as typeof import("node:fs");
    expect(fs.readFileSync(new URL("../src/server/commentary.ts", import.meta.url), "utf8")).not.toMatch(/[`"][^`"\n]*塔[^`"\n]*[`"]/);
    expect(c).toBeTruthy();
  });
});
