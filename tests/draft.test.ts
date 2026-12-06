// ドラフトの状態機械の検査。台本どおりに進めたときの正例と、断るべき操作・隠すべき値の負例。
// 前提: npm run ddragon で cache/ddragon が用意されていること。
import { describe, it, expect } from "vitest";
import { DraftController, buildTurns, MODE_TABLE, type Cmd, type CmdMeta, type DraftView } from "../src/server/draft.js";
import { DraftCastPlanner } from "../src/server/draftcast.js";
import { DRAFT_SCRIPT, DRAFT_START, EXPECTED_ORDER, NEGATIVES } from "../src/server/draft-fixture.js";
import { loadDDragon } from "../src/server/ddragon.js";

const dd = loadDDragon();
function make() { let mono = 100_000; const c = new DraftController(dd, () => mono); return { c, adv: (ms: number) => { mono += ms; }, get now() { return mono; } }; }
const ok = (r: any) => { expect(r.ok, JSON.stringify(r)).toBe(true); return r; };
const sideOf = (c: string) => (c === "B" ? "blue" : "red");

/** 台本を最初の FINAL 到達（またはまで）流す。各手の直前の手番を記録する */
function runScript(h: ReturnType<typeof make>, stopAfter?: (v: DraftView) => boolean) {
  ok(h.c.apply(DRAFT_START));
  const turns: { phase: string; side: string; kind: string }[] = []; let prevT = 0;
  for (const s of DRAFT_SCRIPT) {
    h.adv(s.t - prevT); prevT = s.t;
    const before = h.c.publicView();
    const r = h.c.apply(s.cmd);
    ok(r);
    if (before.turn && ["lock", "ban", "skip"].includes(s.cmd.cmd) && h.c.publicView().revision > before.revision) turns.push({ phase: before.phase, side: before.turn.side, kind: before.turn.kind });
    if (stopAfter?.(h.c.publicView())) break;
  }
  return turns;
}

it("retries an unpublished draft call and keeps a confirmed ban valid when picks start", () => {
  const h = make();
  const caster = new DraftCastPlanner();
  ok(h.c.apply(DRAFT_START));
  ok(h.c.apply({ cmd: "next" }));
  ok(h.c.apply({ cmd: "ban", side: "blue", champ: "Azir" }));
  const interrupted = caster.next(h.c.publicView(), h.now, "draft")!;
  expect(interrupted.actions).toHaveLength(1);
  h.adv(5600);
  const cue = caster.next(h.c.publicView(), h.now, "draft")!;
  expect(cue).toMatchObject({ actions: interrupted.actions, role: "pbp" });
  expect(cue.id).not.toBe(interrupted.id);
  for (const [side, champ] of [
    ["red", "Lux"], ["blue", "Akali"], ["red", "Vex"], ["blue", "Hwei"], ["red", null],
  ] as const) ok(h.c.apply({ cmd: "ban", side, champ }));
  const picking = h.c.publicView();
  expect(picking.phase).toBe("PICK_1");
  expect(caster.valid(cue, picking, h.now, "draft")).toBe(true);
  expect(caster.valid(cue, picking, h.now, "loading")).toBe(false);
  caster.played(cue);
  h.adv(5600);
  const next = caster.next(picking, h.now, "draft")!;
  expect(next.role).toBe("color");
  expect(next.actions).not.toContain(cue.actions[0]);
});

describe("台本を最後まで流す", () => {
  it("FINAL に着き、ピック10枠とバン10枠が埋まる（パスは空欄ではなくパス）", () => {
    const h = make();
    runScript(h, (v) => v.phase === "FINAL");
    const v = h.c.publicView();
    expect(v.phase).toBe("FINAL");
    for (const s of ["blue", "red"] as const) {
      expect(v.picks[s].filter((p) => p.state === "locked")).toHaveLength(5);
      expect(v.bans[s].filter((b) => b.state === "locked" || b.state === "pass")).toHaveLength(5);
    }
    expect(v.bans.red.filter((b) => b.state === "pass")).toHaveLength(1);
    expect(v.bans.red.filter((b) => b.state === "empty")).toHaveLength(0);
    expect(v.bans.red.find((b) => b.state === "pass")!.champ).toBeNull();
    expect(v.summary.bansDone).toBe(10);
    expect(v.summary.picksLocked).toEqual({ blue: 5, red: 5 });
    expect(v.turn).toBeNull();
  });

  it("手番の順が表（B R B R B R / B R R B B R / R B R B / R B B R）と一致する", () => {
    const h = make();
    const turns = runScript(h, (v) => v.phase === "FINAL");
    expect(turns).toHaveLength(20);
    expect(turns.map((t) => (t.side === "blue" ? "B" : "R"))).toEqual(EXPECTED_ORDER);
    expect(turns.map((t) => t.phase)).toEqual([...Array(6).fill("BAN_1"), ...Array(6).fill("PICK_1"), ...Array(4).fill("BAN_2"), ...Array(4).fill("PICK_2")]);
    expect(turns.map((t) => t.kind)).toEqual([...Array(6).fill("ban"), ...Array(6).fill("pick"), ...Array(4).fill("ban"), ...Array(4).fill("pick")]);
    // 設定の表そのものとも一致する
    expect(buildTurns("tournament").map((t) => (t.side === "blue" ? "B" : "R"))).toEqual(EXPECTED_ORDER);
    expect(Object.keys(MODE_TABLE)).toEqual(expect.arrayContaining(["tournament", "custom", "normal"]));
  });

  it("FINAL → LOADING → LIVE と進み、LIVE は戻せる（手動訂正）", () => {
    const h = make();
    runScript(h);
    expect(h.c.publicView().phase).toBe("LOADING");
    ok(h.c.apply({ cmd: "next" }));
    expect(h.c.publicView().phase).toBe("LIVE");
    ok(h.c.apply({ cmd: "undo" }));
    expect(h.c.publicView().phase).toBe("LOADING");
  });

  it("台本のチャンピオン名はキャッシュ済みの Data Dragon に実在し、日本語名と画像が付く", () => {
    const names = new Set<string>();
    for (const s of DRAFT_SCRIPT) { const c = s.cmd as any; if (typeof c.champ === "string") names.add(c.champ); }
    expect(names.size).toBeGreaterThanOrEqual(19);
    for (const n of names) { const r = dd.champByName(n); expect(r, n).not.toBeNull(); expect(r!.name).toMatch(/[ぁ-んァ-ヶ一-龠]/); expect(r!.img).toMatch(/^\/ddragon\//); }
  });
});

describe("断るべき操作", () => {
  for (const n of NEGATIVES.filter((x) => "refused" in x.expect)) {
    it(`${n.id}は例外を投げず理由を返して断る`, () => {
      const h = make();
      for (const p of n.prelude) ok(h.c.apply(p));
      const rev = h.c.publicView().revision;
      const probe = n.probe(rev);
      let r: any;
      expect(() => { r = h.c.apply(probe); }).not.toThrow();
      expect(r.ok).toBe(false);
      expect(r.why).toMatch((n.expect as any).refused);
      expect(h.c.publicView().revision, "断った操作で revision が進まない").toBe(rev);
    });
  }
  it("ピックの手番でのバン指定・FINAL 前の交換・同じロールの重複も断る", () => {
    const h = make();
    runScript(h, (v) => v.summary.bansDone === 6 && v.phase === "PICK_1");
    expect(h.c.apply({ cmd: "ban", side: "blue", champ: "Ahri" })).toMatchObject({ ok: false });
    expect(h.c.apply({ cmd: "swap", side: "blue", a: 0, b: 1 })).toMatchObject({ ok: false });
    expect(h.c.apply({ cmd: "next" })).toMatchObject({ ok: false });
  });
  it("ピックで確定済みのチャンピオンを相手がバン手番で指定しても断る", () => {
    const h = make();
    runScript(h, (v) => v.phase === "BAN_2");
    const r = h.c.apply({ cmd: "ban", side: "red", champ: "Ornn" });
    expect(r).toMatchObject({ ok: false });
    expect((r as any).why).toMatch(/すでに/);
  });
});

describe("交換・ロール", () => {
  it("交換は集合を変えず、両方の枠を1つの revision・1回の通知で更新する", () => {
    const h = make();
    runScript(h, (v) => v.phase === "FINAL");
    const before = h.c.publicView();
    const setBefore = before.picks.blue.map((p) => p.champ!.key).sort();
    let notices = 0; h.c.onChange(() => { notices++; });
    const r = ok(h.c.apply({ cmd: "swap", side: "blue", a: 1, b: 2 }));
    const after = h.c.publicView();
    expect(after.revision).toBe(before.revision + 1);
    expect(r.revision).toBe(before.revision + 1);
    expect(notices).toBe(1);
    expect(after.picks.blue.map((p) => p.champ!.key).sort()).toEqual(setBefore);
    expect(after.picks.blue[1].champ!.key).toBe(before.picks.blue[2].champ!.key);
    expect(after.picks.blue[2].champ!.key).toBe(before.picks.blue[1].champ!.key);
    // 選んだ順のラベル（進行順）は動かない: 位置1に入ったチャンピオンは元の位置2のラベルのまま
    expect(after.picks.blue[1].label).toBe(before.picks.blue[2].label);
    expect(after.picks.red.map((p) => p.champ!.key)).toEqual(before.picks.red.map((p) => p.champ!.key));
  });
  it("交換待ちの印を付けられ、交換で外れる。ロールは同じチームで重複しない", () => {
    const h = make();
    runScript(h, (v) => v.phase === "FINAL");
    ok(h.c.apply({ cmd: "swap", side: "red", a: 0 }));
    expect(h.c.publicView().picks.red[0].state).toBe("swapPending");
    ok(h.c.apply({ cmd: "swap", side: "red", a: 0, b: 4 }));
    expect(h.c.publicView().picks.red.every((p) => p.state === "locked")).toBe(true);
    ok(h.c.apply({ cmd: "setRole", side: "red", slot: 0, role: "TOP" }));
    expect(h.c.apply({ cmd: "setRole", side: "red", slot: 1, role: "TOP" })).toMatchObject({ ok: false });
    expect(h.c.publicView().picks.red[0].roleJa).toBe("トップ");
  });
});

describe("締切", () => {
  it("締切が無いときはタイマーが出ない。設定した手番だけに出て、次の手番では消える", () => {
    const h = make();
    ok(h.c.apply({ cmd: "start", mode: "tournament" })); ok(h.c.apply({ cmd: "next" }));
    expect(h.c.publicView().remainingSec).toBeNull();
    expect(h.c.apply({ cmd: "deadline", sec: 0 })).toMatchObject({ ok: false });
    ok(h.c.apply({ cmd: "deadline", sec: 30 }));
    expect(h.c.publicView().remainingSec).toBe(30);
    h.adv(12_000);
    expect(h.c.publicView().remainingSec).toBe(18);
    ok(h.c.apply({ cmd: "ban", side: "blue", champ: "Azir" }));
    expect(h.c.publicView().remainingSec).toBeNull();
    expect(h.c.getState().deadlineMonotonic).toBeNull();
    ok(h.c.apply({ cmd: "deadline", sec: null }));
  });
  it("台本全体で、締切を置いた1手番以外ではタイマーが出ない", () => {
    const h = make(); const seen: (number | null)[] = [];
    ok(h.c.apply(DRAFT_START));
    seen.push(h.c.publicView().remainingSec);
    for (const s of DRAFT_SCRIPT) { ok(h.c.apply(s.cmd)); seen.push(h.c.publicView().remainingSec); }
    const withTimer = seen.filter((x) => x != null);
    expect(withTimer.length).toBeGreaterThan(0);
    expect(withTimer.length).toBeLessThanOrEqual(2); // deadline 設定の直後と、その手番の仮選択だけ
    expect(seen[seen.length - 1]).toBeNull();
  });
});

describe("通常戦の公開範囲", () => {
  const n = NEGATIVES.find((x) => "hiddenChamp" in x.expect)!;
  it("敵の hover は受け付けても画面用の中身に一切出ない（名前・キー・画像）", () => {
    const h = make();
    for (const p of n.prelude) ok(h.c.apply(p));
    ok(h.c.apply(n.probe(0)));
    const json = JSON.stringify(h.c.publicView());
    for (const needle of ["Lux", "ラックス"]) expect(json).not.toContain(needle);
    const v = h.c.publicView();
    expect(v.bans.red[0].state).toBe("empty"); expect(v.bans.red[0].active).toBe(true);
    // 自分の側の hover は出る
    ok(h.c.apply({ cmd: "ban", side: "red", champ: "Vex" }));
    ok(h.c.apply({ cmd: "hover", side: "blue", champ: "Ahri" }));
    expect(JSON.stringify(h.c.publicView())).toContain("Ahri");
    // 敵のロックは公開
    ok(h.c.apply({ cmd: "lock", side: "blue", champ: "Akali" }));
    ok(h.c.apply({ cmd: "lock", side: "red", champ: "Lux" }));
    expect(JSON.stringify(h.c.publicView())).toContain("Lux");
  });
  it("同じ操作を大会形式で行うと hover は出る（隠すのは通常戦だけ）", () => {
    const h = make();
    ok(h.c.apply({ cmd: "start", mode: "tournament" })); ok(h.c.apply({ cmd: "next" }));
    ok(h.c.apply({ cmd: "ban", side: "blue", champ: "Azir" }));
    ok(h.c.apply({ cmd: "hover", side: "red", champ: "Lux" }));
    expect(h.c.publicView().bans.red[0]).toMatchObject({ state: "hover", champ: { en: "Lux" } });
  });
});

describe("undo・reset・二重通知", () => {
  it("undo で直前の確定が戻り、手番も戻る", () => {
    const h = make();
    ok(h.c.apply({ cmd: "start", mode: "tournament" })); ok(h.c.apply({ cmd: "next" }));
    ok(h.c.apply({ cmd: "ban", side: "blue", champ: "Azir" }));
    expect(h.c.publicView().turn!.side).toBe("red");
    const rev = h.c.publicView().revision;
    ok(h.c.apply({ cmd: "undo" }));
    const v = h.c.publicView();
    expect(v.bans.blue[0].state).toBe("empty"); expect(v.turn).toMatchObject({ side: "blue", id: 0 });
    expect(v.revision).toBe(rev + 1); // 戻しても revision は進む（古い画面が戻りを見落とさない）
    ok(h.c.apply({ cmd: "ban", side: "blue", champ: "Azir" })); // 戻した後は同じチャンピオンを再び選べる
    ok(h.c.apply({ cmd: "undo" })); ok(h.c.apply({ cmd: "undo" })); // 開始の next まで戻る
    expect(h.c.publicView().phase).toBe("INTRO");
    expect(h.c.apply({ cmd: "undo" })).toMatchObject({ ok: false }); // 戻せる分が尽きたら断る
  });
  it("reset は新しい generation から始まり、中身が空になる", () => {
    const h = make();
    runScript(h, (v) => v.phase === "FINAL");
    const g0 = h.c.publicView().generation;
    ok(h.c.apply({ cmd: "reset" }));
    const v = h.c.publicView();
    expect(v.generation).toBe(g0 + 1);
    expect(v.phase).toBe("INTRO");
    expect(v.summary.bansDone + v.summary.picksLocked.blue + v.summary.picksLocked.red).toBe(0);
    expect(h.c.apply({ cmd: "undo" })).toMatchObject({ ok: false });
    // 旧 generation の操作は断る
    expect(h.c.apply({ cmd: "next", generation: g0 })).toMatchObject({ ok: false });
  });
  it("同じ commandId の再送は適用も通知もしない", () => {
    const h = make(); let notices = 0;
    ok(h.c.apply({ cmd: "start", mode: "tournament" })); ok(h.c.apply({ cmd: "next" }));
    h.c.onChange(() => { notices++; });
    const cmd: Cmd & CmdMeta = { cmd: "ban", side: "blue", champ: "Azir", commandId: "dup-1" };
    const a = ok(h.c.apply(cmd)); const rev = h.c.publicView().revision;
    const b = ok(h.c.apply(cmd));
    expect(b.dup).toBe(true); expect(b.revision).toBe(a.revision);
    expect(h.c.publicView().revision).toBe(rev); expect(notices).toBe(1);
    expect(h.c.publicView().bans.red[0].state).toBe("empty"); // 2回目で赤の枠が進んでいない
  });
  it("同じ台本を同じ controller で2回流しても、2回とも FINAL に着く（commandId の履歴が世代をまたがない）", () => {
    const h = make();
    runScript(h, (v) => v.phase === "FINAL"); expect(h.c.publicView().phase).toBe("FINAL");
    runScript(h, (v) => v.phase === "FINAL"); expect(h.c.publicView().phase).toBe("FINAL");
    expect(h.c.publicView().generation).toBe(2);
    expect(h.c.publicView().summary.picksLocked).toEqual({ blue: 5, red: 5 });
  });
  it("断られた操作は同じ commandId で直して再送できる（失敗は覚えない）", () => {
    const h = make();
    ok(h.c.apply({ cmd: "start", mode: "tournament" })); ok(h.c.apply({ cmd: "next" }));
    expect(h.c.apply({ cmd: "ban", side: "red", champ: "Lux", commandId: "retry-1" })).toMatchObject({ ok: false }); // 青の手番
    ok(h.c.apply({ cmd: "ban", side: "blue", champ: "Azir" }));
    ok(h.c.apply({ cmd: "ban", side: "red", champ: "Lux", commandId: "retry-1" })); // 手番が来た後は同じ id で通る
  });
  it("知らない操作や壊れた入力は例外を投げず断る", () => {
    const h = make();
    for (const bad of [null, undefined, 5, {}, { cmd: 3 }, { cmd: "explode" }, { cmd: "hover", side: "green", champ: "Ahri" }]) {
      let r: any; expect(() => { r = h.c.apply(bad as any); }).not.toThrow(); expect(r.ok).toBe(false); expect(typeof r.why).toBe("string");
    }
  });
});
