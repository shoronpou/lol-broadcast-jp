// v9の検査: 静かな時間を埋める・カウントダウン・交戦の締め→問い→原因・相づちの上限・優先度の段・
// 選手名を出さない・配信者の言い回しを丸写ししない。模擬試合を実時間なしで流す castsim も使う。
import { describe, it, expect, vi } from "vitest";
vi.setConfig({ testTimeout: 60000 });
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Commentator, CueQueue, coreWords, waitWords, type CueLine } from "../src/server/commentary.js";
import { simulate } from "../scripts/castsim.js";
import { GameModel } from "../src/server/model.js";
import { FixtureGame } from "../src/server/fixture.js";
import { loadDDragon } from "../src/server/ddragon.js";
import type { Notice, PublicState } from "../src/shared/types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");

// ---------- 作り物の状態 ----------
const SENTINEL = "ZZ選手名ZZ#JP1";
function pv(id: string, side: "ORDER" | "CHAOS", champ: string, o: any = {}): any {
  return { id, side, order: 0, role: o.role ?? null, player: SENTINEL, champ: { key: "", name: champ, en: champ, img: "", loading: "", ultImg: "" },
    level: o.level != null ? { v: o.level, src: "liveclient", at: 0 } : null, kda: null, cs: null, csPrecision: 1,
    vision: o.vision != null ? { v: o.vision, src: "liveclient", at: 0 } : null, wards: null, items: null, trinket: null,
    itemValue: null, gold: null, spells: [], keystone: null, ult: null, hp: null, resource: null, resourceless: false,
    dead: o.dead ? { v: o.dead, src: "liveclient", at: 0 } : null, focused: false };
}
const team = (side: "ORDER" | "CHAOS", o: any = {}) => ({ side, name: side, tag: "", kills: o.kills != null ? { v: o.kills, src: "liveclient", at: 0 } : null, towers: null, grubs: null,
  dragons: null, barons: null, gold: o.gold != null ? { v: o.gold, kind: "itemValue", precision: 1, src: "liveclient", at: 0 } : null, baronBuff: null, elderBuff: null });
function five(side: "ORDER" | "CHAOS", names: string[], vis: number, dead?: Record<number, number>): any[] {
  return names.map((n, i) => pv(`${side}-${i}`, side, n, { vision: vis, role: ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"][i], dead: dead?.[i] != null ? { isDead: true, respawnAt: dead[i] } : null }));
}
const BN = ["アンベッサ", "ジン", "タリヤ", "エズリアル", "レル"], RN = ["カ・サンテ", "ヴィエゴ", "アーリ", "ヴァルス", "ノーチラス"];
function state(o: { kills?: [number, number]; gold?: [number, number]; scene?: string; blue?: any[]; red?: any[]; result?: any } = {}): PublicState {
  const blue = o.blue ?? five("ORDER", BN, 60), red = o.red ?? five("CHAOS", RN, 40);
  return { v: 1, generation: 1, seq: 1, mode: "spectator", layout: "broadcast", showName: "", stale: false, clock: null,
    teams: [team("ORDER", { kills: o.kills?.[0], gold: o.gold?.[0] }), team("CHAOS", { kills: o.kills?.[1], gold: o.gold?.[1] })],
    rows: blue.map((b, i) => ({ blue: b, red: red[i], diff: null })), focus: null, notices: [], scene: { name: o.scene ?? "live", since: 0 }, result: o.result ?? null, stats: null, ddragon: "" } as any;
}
const K = (id: string, at: number, side: "ORDER" | "CHAOS", killer: string, victim: string): Notice => ({ id, kind: "kill", side, title: "", at, until: at + 5, killer, victim } as any);
const hist = (id: string, title: "dragon" | "baron" | "elder", at: number): Notice => ({ id: `hist:${id}`, kind: "info", side: "ORDER", title, at, until: at } as any);
/** 時刻を刻みながら流して、出た台詞を全部集める */
function run(c: Commentator, mk: (t: number) => { st: PublicState; n: Notice[] }, from: number, to: number, step = 0.25): CueLine[] {
  const out: CueLine[] = [];
  for (let t = from; t <= to + 1e-9; t += step) { const { st, n } = mk(t); out.push(...c.observe(st, n, t)); }
  return out;
}

// ---------- 丸写し検査用の参照の書き起こし ----------
const TEXT_DIR = process.env.LOLB_REFERENCE_CORPUS ?? path.join(ROOT, "cache", "reference-text");
const HAVE_CORPUS = fs.existsSync(TEXT_DIR) && fs.readdirSync(TEXT_DIR).some((f) => f.endsWith(".txt"));
const norm = (s: string) => s.replace(/\[[^\]]*\]/g, "").replace(/[^ぁ-んァ-ヶー一-龠々a-zA-Z0-9]/g, "").toLowerCase();
function corpus(): string[] {
  return fs.readdirSync(TEXT_DIR).filter((f) => f.endsWith(".txt")).map((f) =>
    norm(fs.readFileSync(path.join(TEXT_DIR, f), "utf8").split("\n").map((l) => l.replace(/^\[\d\d:\d\d:\d\d\]\s*/, "")).join("")));
}
/** 連続10文字以上が参照の書き起こしと一致する部分（無ければ null） */
function overlap(text: string, docs: string[]): string | null {
  const t = norm(text);
  for (let i = 0; i + 10 <= t.length; i++) { const g = t.slice(i, i + 10); for (const d of docs) if (d.includes(g)) return g; }
  return null;
}

function captionFragments(full: string): Set<string> {
  const fragments = new Set<string>();
  for (const match of full.matchAll(/`([^`]*)`|"([^"\n]*)"/g)) {
    const body = match[1] ?? match[2] ?? "";
    if (!/[ぁ-んァ-ヶ一-龠]/.test(body)) continue;
    for (const fragment of body.split(/\$\{[^}]*\}/)) if (norm(fragment).length >= 10) fragments.add(fragment);
  }
  return fragments;
}

function vttText(vtt: string): string {
  let combined = "";
  for (const block of vtt.split(/\r?\n\s*\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const timing = lines.findIndex((line) => line.includes(" --> "));
    if (timing < 0) continue;
    const cue = norm(lines.slice(timing + 1).join(" ").replace(/<[^>]*>|&#?\w+;/g, ""));
    let shared = Math.min(combined.length, cue.length);
    while (shared && !combined.endsWith(cue.slice(0, shared))) shared--;
    combined += cue.slice(shared);
  }
  return combined;
}

describe("v9: 丸写し検査（参照の書き起こしと連続10文字以上一致しない。コーパスが無ければ飛ばす）", () => {
  it.skipIf(!HAVE_CORPUS)("ソースにある台詞のひな形（${} で区切った断片）が、参照の書き起こし（LOLB_REFERENCE_CORPUS）と連続10文字以上一致しない", () => {
    const src = fs.readFileSync(path.join(ROOT, "src", "server", "commentary.ts"), "utf8");
    const docs = corpus();
    const frags = captionFragments(src);
    const bad: string[] = [];
    for (const f of frags) { const o = overlap(f, docs); if (o) bad.push(`${f} ⇐ ${o}`); }
    expect(bad).toEqual([]);
    expect(frags.size).toBeGreaterThan(20);
  });
  it.skipIf(!HAVE_CORPUS)("模擬試合3区間で実際に出た台詞（名前・数字を入れた後の文）も一致しない", () => {
    const docs = corpus();
    const texts = new Set<string>();
    for (const r of [simulate({ start: 580 }), simulate({ start: 1470, replay: 1534 }), simulate({ start: 1690 })]) for (const p of r.played) texts.add(p.l.text);
    const bad: string[] = [];
    for (const t of texts) { const o = overlap(t.replace(/[ァ-ヶー・]{8,}/g, "／"), docs); if (o) bad.push(`${t} ⇐ ${o}`); } // 長いカタカナ（装備名などの固有名詞）は台詞の言い回しではないので除く
    expect(bad).toEqual([]);
    expect(texts.size).toBeGreaterThan(30);
  });
});

describe("v9: 選手名（Riot ID）を台詞に出さない", () => {
  it("全10人の player に目印の文字列を入れて長く流しても、字幕にも読みにも出ない", () => {
    const c = new Commentator();
    const lines: CueLine[] = [];
    const mk = (t: number) => {
      const dead = t > 130 && t < 160 ? { 0: 160, 1: 158, 2: 150 } : undefined;
      const st = state({ kills: [Math.floor(t / 20), Math.floor(t / 40)], gold: [10000 + t * 80, 9000 + t * 40], red: five("CHAOS", RN, 40, dead) });
      const n: Notice[] = [];
      if (t >= 100) n.push(K("a", 100, "ORDER", "タリヤ", "アーリ"));
      if (t >= 102) n.push(K("b", 102, "ORDER", "エズリアル", "ヴァルス"));
      if (t >= 104) n.push(K("c", 104, "CHAOS", "ノーチラス", "レル"));
      if (t >= 105) n.push({ id: "fb", kind: "firstblood", side: "ORDER", title: "", at: 105, until: 112 } as any);
      if (t >= 140) n.push({ id: "dr", kind: "dragon", side: "ORDER", title: "オーシャンドラゴン", at: 140, until: 147 } as any);
      if (t >= 170) n.push({ id: "bn", kind: "baron", side: "CHAOS", title: "バロン獲得", at: 170, until: 177 } as any);
      return { st, n };
    };
    lines.push(...run(c, mk, 90, 230));
    expect(lines.length).toBeGreaterThan(15);
    for (const l of lines) { expect(l.text).not.toContain("ZZ"); expect(l.speech ?? "").not.toContain("ZZ"); expect(l.text).not.toContain("#"); }
  });
});

describe("v9: オブジェクトのカウントダウン（60・30・10秒前）", () => {
  const mk = (t: number) => ({ st: state({ gold: [14000, 10500], blue: five("ORDER", BN, 70), red: five("CHAOS", RN, 40) }), n: [hist("d1", "dragon", 1420)] });
  it("途中参加でも、記録にある討伐から 60・30・10 秒前を1回ずつ言い、60秒前は解説が準備（装備と視界）を1文", () => {
    const c = new Commentator();
    c.observe(mk(0).st, mk(0).n, 1650); // 途中参加（記録は hist だけ）
    const lines = run(c, mk, 1650.25, 1725);
    const cd = lines.filter((l) => l.topicId === "cd:dragon");
    const texts = cd.map((l) => l.text);
    expect(texts.filter((x) => /残り1分/.test(x)).length).toBe(1);
    expect(texts.filter((x) => /30秒後/.test(x)).length).toBe(1);
    expect(texts.filter((x) => /10秒後/.test(x)).length).toBe(1);
    const prep = cd.find((l) => l.role === "color")!;
    expect(prep).toBeTruthy();
    expect(prep.text).toMatch(/装備|ゴールド/);
    expect(prep.text).toContain("視界");
    expect(prep.text).toMatch(/コア/);
    expect(prep.evidenceIds?.length).toBeGreaterThan(0);
    expect(prep.basis).not.toBe("observed");
    // 時刻: 60秒前＝1660 付近、30秒前＝1690 付近、10秒前＝1710 付近
    const at = (re: RegExp) => cd.find((l) => re.test(l.text))!.at;
    expect(at(/残り1分/)).toBeGreaterThan(1659); expect(at(/残り1分/)).toBeLessThan(1666);
    expect(at(/30秒後/)).toBeGreaterThan(1689); expect(at(/30秒後/)).toBeLessThan(1696);
    expect(at(/10秒後/)).toBeGreaterThan(1709); expect(at(/10秒後/)).toBeLessThan(1713);
  });
  it("討伐を一度も見ていないオブジェクトは数えない（作り話をしない）", () => {
    const c = new Commentator();
    const none = () => ({ st: state(), n: [] as Notice[] });
    c.observe(none().st, [], 1650);
    expect(run(c, none, 1650.25, 1725).some((l) => l.topicId === "cd:dragon")).toBe(false);
  });
  it("ソウル（4体）が出たあとのドラゴンは数えない（次はエルダーで規則が変わる）", () => {
    const c = new Commentator();
    const st = () => { const s: any = state(); s.teams[0].dragons = { v: ["a", "b", "c", "d"], src: "spectator-hud", at: 0 }; s.teams[1].dragons = { v: [], src: "spectator-hud", at: 0 }; return s as PublicState; };
    const f = () => ({ st: st(), n: [hist("d1", "dragon", 1420)] });
    c.observe(f().st, f().n, 1650);
    expect(run(c, f, 1650.25, 1725).some((l) => l.topicId === "cd:dragon")).toBe(false);
  });
  it("model は討伐の記録（hist:）を実況に渡し、表示用の notices には出さない", () => {
    let mono = 0;
    const model = new GameModel(loadDDragon(), () => mono);
    const fx = new FixtureGame({ spectator: true, activeName: null });
    model.newGeneration("t"); model.mode = "spectator"; model.layout = "broadcast";
    mono = 1000;
    for (const f of fx.frames(1550, mono)) { f.gameTimeHi = 1550; model.ingest(f); }
    const st = model.build(1550, { name: "live", since: 0 } as any, mono);
    expect(model.lastNotices.filter((n) => n.id.startsWith("hist:")).map((n) => `${n.title}@${n.at}`).sort()).toEqual(["baron@1545", "dragon@1012", "dragon@1420", "dragon@601"].sort());
    expect(st.notices.some((n) => n.id.startsWith("hist:"))).toBe(false);
  });
});

describe("v9: 交戦の型（締め → 問い → 原因）", () => {
  const ks = (t: number): Notice[] => [K("k1", 100, "ORDER", "タリヤ", "アーリ"), K("k2", 103, "ORDER", "エズリアル", "ヴァルス"), K("k3", 105, "CHAOS", "ノーチラス", "レル"), K("k4", 107.5, "ORDER", "エズリアル", "ノーチラス")].filter((k) => k.at <= t);
  const mk = (t: number) => ({ st: state({ kills: [3, 1], gold: [15000, 12000] }), n: ks(t) });
  it("交戦中（10秒以内に2キル以上）は解説の新しい話を出さず、実況の短文だけ。6秒途切れたら N対M の締め", () => {
    const c = new Commentator();
    c.observe(mk(95).st, [], 95);
    const lines = run(c, mk, 95.25, 130);
    const inFight = lines.filter((l) => l.at >= 100 && l.at < 113.4);
    expect(inFight.some((l) => l.role === "color")).toBe(false);
    const wrap = lines.find((l) => l.move === "wrap" && l.role === "pbp")!;
    expect(wrap.text).toMatch(/3対1/);
    expect(wrap.at).toBeGreaterThanOrEqual(113.5 - 0.3); expect(wrap.at).toBeLessThan(114.5); // 最後のキル 107.5 の6秒後
    const q = lines.find((l) => l.move === "ask")!;
    const ans = lines.find((l) => l.move === "answer")!;
    expect(q.role).toBe("pbp"); expect(q.replyTo ?? null).toBeNull(); // 同じ役どうしの返しにしない
    expect(ans.role).toBe("color"); expect(ans.replyTo).toBe(q.id);
    expect(lines.indexOf(wrap)).toBeLessThan(lines.indexOf(q)); expect(lines.indexOf(q)).toBeLessThan(lines.indexOf(ans));
    expect(q.notBefore!).toBeGreaterThan(wrap.at); // 約1秒あける
    expect(ans.text.startsWith("リプレイ")).toBe(false);
    expect(ans.evidenceIds!.length).toBeGreaterThanOrEqual(2);
    expect(ans.basis).not.toBe("observed");
    // 原因は出来事から導ける2つまで（先に落ちた側・続けて落とした選手）
    expect(ans.text).toContain("アーリ");
    expect(ans.text.split("。").filter(Boolean).length).toBeLessThanOrEqual(2);
  });
  it("交戦中のキルの実況は、同じ言い回しを続けない", () => {
    const c = new Commentator();
    c.observe(mk(95).st, [], 95);
    const calls = run(c, mk, 95.25, 110).filter((l) => l.move === "call" && l.role === "pbp").map((l) => l.text);
    expect(calls.length).toBeGreaterThanOrEqual(4);
    const shapes = calls.map((t) => t.replace(/[ァ-ヶー・一-龠]+/g, "X"));
    expect(new Set(shapes).size).toBeGreaterThanOrEqual(3);
    expect(calls.some((t) => /返す|取り返す/.test(t))).toBe(true);
  });
  it("リプレイに入っていれば締めは言わない（リプレイが同じ場面を映す）", () => {
    const c = new Commentator();
    c.observe(mk(95).st, [], 95);
    const lines: CueLine[] = [];
    for (let t = 95.25; t <= 125; t += 0.25) { const st = mk(t).st; if (t >= 109) (st as any).scene = { name: "replay", since: 109, replayClock: 1100 }; lines.push(...c.observe(st, ks(t), t)); }
    expect(lines.some((l) => l.move === "wrap")).toBe(false);
  });
});

describe("v9: 受け渡しと相づち", () => {
  it("解説の長い説明（25字以上）のあとの実況の相づちは20秒に1回まで", () => {
    for (const r of [simulate({ start: 580 }), simulate({ start: 1470, replay: 1534 }), simulate({ start: 1690 })]) {
      const roleOf = new Map(r.played.map((p) => [p.l.id, p.l.role]));
      const acks = r.played.filter((p) => p.l.role === "pbp" && p.l.replyTo && roleOf.get(p.l.replyTo) === "color").map((p) => p.l);
      for (let i = 1; i < acks.length; i++) expect(acks[i].at - acks[i - 1].at).toBeGreaterThanOrEqual(20 - 1e-6);
      for (const a of acks) { const parent = r.played.find((p) => p.l.id === a.replyTo)!.l; expect(parent.text.length).toBeGreaterThanOrEqual(25); expect(a.text.length).toBeLessThan(40); }
    }
  });
  it("実況が事実・解説が意味。解説が2回続けて話さない", () => {
    for (const r of [simulate({ start: 580 }), simulate({ start: 1470, replay: 1534 }), simulate({ start: 1690 })]) {
      for (let i = 1; i < r.played.length; i++) expect(r.played[i].l.role === "color" && r.played[i - 1].l.role === "color").toBe(false);
    }
  });
});

describe("v9: 試合の始まりと決着", () => {
  it("0:00〜0:15 の最初の観測では、実況が開幕を告げ、解説が最初の注目点を1つ（ミッドの対面）", () => {
    const c = new Commentator();
    const l = c.observe(state(), [], 4);
    expect(l.map((x) => x.role)).toEqual(["pbp", "color"]);
    expect(l[0].text).toContain("試合が始まりました");
    expect(l[1].text).toContain("タリヤ対アーリ");
    expect(l[1].replyTo).toBe(l[0].id);
  });
  it("15秒を過ぎた途中参加では開幕の話をしない", () => {
    expect(new Commentator().observe(state(), [], 400)).toEqual([]);
  });
  it("決着: 実況が勝者を宣言し、一拍（3秒）おいて解説が最終差と決め手", () => {
    const c = new Commentator();
    c.observe(state({ kills: [20, 8], gold: [60000, 52000] }), [], 1800);
    const r: any = { winner: "ORDER", duration: "31:10" };
    const l = c.observe(state({ kills: [20, 8], gold: [60000, 52000], scene: "result", result: r }), [], 1850);
    const a = l.find((x) => x.role === "pbp")!, b = l.find((x) => x.role === "color")!;
    expect(a.priority).toBe(10); expect(a.text).toContain("ブルーの勝利");
    expect(b.replyTo).toBe(a.id); expect(b.notBefore!).toBeGreaterThanOrEqual(1853 - 1e-6);
    expect(b.text).toContain("コア"); expect(b.text).toContain("20対8"); expect(b.text).toContain("決め手");
  });
});

describe("v9: 優先度を盛り上がりの段に合わせる", () => {
  const first = (n: Notice[], t: number, extra: Notice[] = []): CueLine => {
    const c = new Commentator();
    c.observe(state(), [], 1000);
    return c.observe(state(), [...extra, ...n], t).filter((l) => l.role === "pbp").sort((a, b) => b.priority - a.priority)[0];
  };
  it("ファーストブラッド=7、単独キル=6、ダブル=8、ペンタ=10、ドラゴン=6、スティール=8、バロン=8、エース=8（25分以降は9）", () => {
    expect(first([{ id: "fb", kind: "firstblood", side: "ORDER", title: "", at: 1001, until: 1008 } as any], 1001.2).priority).toBe(7);
    expect(first([K("s", 1001, "ORDER", "タリヤ", "アーリ")], 1001.2).priority).toBe(6);
    expect(first([K("a", 1001, "ORDER", "タリヤ", "アーリ"), K("b", 1003, "ORDER", "タリヤ", "ヴァルス")], 1003.2).priority).toBe(8);
    const pk = [1001, 1002, 1003, 1004, 1005].map((t, i) => K(`p${i}`, t, "ORDER", "タリヤ", `敵${i}`));
    const c = new Commentator(); c.observe(state(), [], 1000);
    expect(Math.max(...c.observe(state(), pk, 1005.2).map((l) => l.priority))).toBe(10);
    expect(first([{ id: "d", kind: "dragon", side: "ORDER", title: "オーシャンドラゴン", at: 1001, until: 1008 } as any], 1001.2).priority).toBe(6);
    expect(first([{ id: "d", kind: "dragon", side: "ORDER", title: "オーシャンドラゴン", sub: "スティール", at: 1001, until: 1008 } as any], 1001.2).priority).toBe(8);
    expect(first([{ id: "b", kind: "baron", side: "ORDER", title: "バロン獲得", at: 1001, until: 1008 } as any], 1001.2).priority).toBe(8);
    expect(first([{ id: "ac", kind: "ace", side: "ORDER", title: "", at: 1001, until: 1008 } as any], 1001.2).priority).toBe(8);
  });
  it("25分以降のエースは9（段5）", () => {
    const c = new Commentator();
    c.observe(state(), [], 1590);
    const l = c.observe(state(), [{ id: "ac", kind: "ace", side: "ORDER", title: "", at: 1601, until: 1608 } as any], 1601.2).find((x) => x.id === "ac")!;
    expect(l.priority).toBe(9);
  });
});

describe("v9: 数字を意味に直す", () => {
  it("装備差はコア何個分か、復活は戻る目安の言い方", () => {
    expect(coreWords(1000)).toBe("コア半個分に届かない");
    expect(coreWords(3000)).toBe("コア1個分ほど");
    expect(coreWords(9000)).toBe("コア3個分ほど");
    expect(waitWords(27)).toBe("30秒近く");
    expect(waitWords(16)).toBe("あと15秒ほど");
    expect(waitWords(8)).toBe("もうすぐ");
  });
  it("装備名のカタカナの間の空白は、字幕でも詰める", () => {
    const c = new Commentator();
    const mk = (done: boolean) => { const b = five("ORDER", BN, 60); if (done) b[0].items = { v: [{ slot: 0, id: 3026, img: "", name: "ガーディアン エンジェル", count: null, value: 3200 }], src: "liveclient", at: 0 }; else b[0].items = { v: [], src: "liveclient", at: 0 }; return state({ blue: b }); };
    c.observe(mk(false), [], 600);
    const l = c.observe(mk(true), [], 601);
    expect(l.length).toBeGreaterThanOrEqual(2);
    expect(l[0].role).toBe("pbp"); expect(l[0].text).toContain("ガーディアンエンジェル"); // 実況が事実
    expect(l[1].role).toBe("color"); expect(l[1].replyTo).toBe(l[0].id); // 解説が意味
  });
});

describe("v9: 静かな時間を埋める（模擬試合を流した結果。実時間なし・声の長さは Irodori と同じ式の見積もり）", () => {
  for (const [name, o] of [["580〜", { start: 580 }], ["1470〜（リプレイあり）", { start: 1470, replay: 1534 }], ["1690〜", { start: 1690 }]] as const) {
    it(`${name}: 二人とも黙る最長が12秒以下、話している割合が0.6以上`, () => {
      const r = simulate(o);
      expect(r.maxGap).toBeLessThanOrEqual(12);
      expect(r.ratio).toBeGreaterThanOrEqual(0.6);
    });
  }
  it("同じ文を繰り返さない・同じ話題を短い間隔で繰り返さない", () => {
    for (const o of [{ start: 580 }, { start: 1470, replay: 1534 }, { start: 1690 }]) {
      const r = simulate(o);
      const texts = r.played.map((p) => p.l.text);
      expect(texts.filter((x, i) => texts.indexOf(x) !== i)).toEqual([]);
      const topics = r.played.filter((p) => p.l.topicId && !p.l.replyTo && !/^(cd:|wrap|open|item|lv)/.test(p.l.topicId));
      for (let i = 0; i < topics.length; i++) for (let j = i + 1; j < topics.length; j++) if (topics[i].l.topicId === topics[j].l.topicId && topics[i].l.topicId !== "dead") expect(topics[j].start - topics[i].start).toBeGreaterThanOrEqual(15);
    }
  });
  it("1470〜 に、交戦の締め（N対M）→実況の問い→解説の原因 の並びがある。バロン前の復活待ちは残りを引き継いで刻む", () => {
    const r = simulate({ start: 1470, replay: 1534 });
    const idx = (f: (l: CueLine) => boolean) => r.played.findIndex((p) => f(p.l));
    const w = idx((l) => l.move === "wrap"), q = idx((l) => l.move === "ask"), a = idx((l) => l.move === "answer");
    expect(w).toBeGreaterThanOrEqual(0); expect(q).toBe(w + 1); expect(a).toBe(q + 1);
    const dead = r.played.filter((p) => /復活待ち/.test(p.l.text) && p.l.role === "pbp").map((p) => p.l.text);
    expect(new Set(dead).size).toBe(dead.length);
  });
  it("580〜 と 1690〜 のどちらかにカウントダウンがある（1690〜 はドラゴン 1720 の30秒前・10秒前）", () => {
    const r = simulate({ start: 1690 });
    const cd = r.played.filter((p) => p.l.topicId === "cd:dragon").map((p) => p.l.text);
    expect(cd.some((t) => /30秒後/.test(t))).toBe(true);
    expect(cd.some((t) => /10秒後/.test(t))).toBe(true);
  });
});

describe("v9: 続けざまのキルは起きた順に読む", () => {
  const mkLine = (id: string, at: number, priority: number): CueLine => ({ id, role: "pbp", text: id, priority, at, generation: 1, expiresAt: at + 30, move: "call", replyTo: null, topicId: null, basis: "observed", evidenceIds: [id] } as any);
  it("先のキル（優先度7）が、後のダブルキル（優先度8）に押し出されて読まれないことが無い。9以上（ペンタ・決着）は先に読む", () => {
    const q = new CueQueue();
    q.push([mkLine("k17", 1506, 7), mkLine("k18", 1508, 8)]);
    expect(q.next(1509, 1, 1e9)?.id).toBe("k17");
    expect(q.next(1509, 1, 2e9)?.id).toBe("k18");
    const q2 = new CueQueue();
    q2.push([mkLine("a", 1506, 6), mkLine("penta", 1508, 10)]);
    expect(q2.next(1509, 1, 1e9)?.id).toBe("penta");
  });
  it("1470〜 の模擬試合で、交戦の4キル（まずは・畳みかけ・取り返し・ダブル）が全部読まれる", () => {
    const r = simulate({ start: 1470, replay: 1534 });
    const played = r.played.filter((p) => p.l.move === "call" && !p.l.topicId && p.l.at >= 1499 && p.l.at <= 1509);
    const calls = played.map((p) => p.l.text);
    // 11/25: 3本目以降は1回の台詞にまとめる。4キルすべてが、どれかの台詞の根拠に入っていることを数える
    expect(new Set(played.flatMap((p) => p.l.evidenceIds ?? [])).size).toBeGreaterThanOrEqual(4);
    expect(calls.some((t) => /返す|取り返/.test(t))).toBe(true);
    expect(calls.some((t) => /ダブルキル/.test(t))).toBe(true);
  });
});
