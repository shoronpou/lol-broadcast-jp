// v11（11/22 実況の重大指摘の修正）の検査: 他社レビュー round5 の重大 a〜e に対応する。
//   a 同じ役が言い終わる前に次を話さない（優先度9以上の決着級だけが割り込む）／b 生の数字を読まない／c 中身のない定型相づちを出さない／
//   d 静かな時間は一往復（実況の事実→解説の意味）で埋める／e リプレイは直前の問いに答えてから入る。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { simulate } from "../scripts/castsim.js";
import { CueQueue, type CueLine } from "../src/server/commentary.js";
import { hypeOf, irodoriSeconds, IRODORI_VOICES } from "../src/server/irodori.js";
import { BroadcastDuo } from "../lol-caster-agent/src/broadcast.js";
import type { PlayerView, PublicState } from "../src/shared/types.js";

vi.setConfig({ testTimeout: 60000 });
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCENES = [{ start: 580 }, { start: 1470, replay: 1534 }, { start: 1690 }] as const;

const event = (priority: number, role: "pbp" | "color" = "pbp"): CueLine => ({ id: `event:${priority}`, role, text: "実況", priority, at: 100, generation: 1, expiresAt: 105 });

describe("a: 同じ役が言い終わる前に次を話さない", () => {
  it("実況（pbp）の平時の台詞は、優先度6〜8の出来事では切らず、9以上だけがすぐ割り込む", () => {
    for (const priority of [6, 7, 8]) {
      const q = new CueQueue();
      q.push([event(priority)]);
      expect(q.shouldInterrupt(101, 1, 3, 600, "pbp")).toBe(false);
      expect(q.shouldInterrupt(101, 1, 3, 4000, "pbp")).toBe(false); // 長く読んでいても、同じ役は読み終わりを待つ
    }
    const q = new CueQueue();
    q.push([event(9)]);
    expect(q.shouldInterrupt(101, 1, 3, 300, "pbp")).toBe(true);
  });
  it("解説（color）の最中は、これまでどおり1.5秒たてば6以上の実況が割り込む", () => {
    const q = new CueQueue();
    q.push([event(7)]);
    expect(q.shouldInterrupt(101, 1, 3, 1499, "color")).toBe(false);
    expect(q.shouldInterrupt(101, 1, 3, 1500, "color")).toBe(true);
  });
  it("模擬試合の3区間で、実況が実況を途中で切った回数は0（9以上の決着級を除く）", () => {
    for (const o of SCENES) {
      const r = simulate(o);
      for (let i = 1; i < r.played.length; i++) {
        const prev = r.played[i - 1], cur = r.played[i];
        const full = irodoriSeconds(prev.l.speech ?? prev.l.text, IRODORI_VOICES[prev.l.role].hype[hypeOf(prev.l.priority)].rate);
        const cut = prev.end < prev.start + full - 0.05; // 読み終わる前に止められた
        if (prev.l.role === "pbp" && cur.l.role === "pbp" && cur.l.priority < 9) expect(cut).toBe(false);
      }
    }
  });
});

const texts = (): { text: string; topic?: string; role: string; replyTo?: string | null }[] =>
  SCENES.flatMap((o) => simulate(o).played.map((p) => ({ text: p.l.text, topic: p.l.topicId, role: p.l.role, replyTo: p.l.replyTo })));

describe("b: 生の数字を読み上げず、意味に直す", () => {
  it("静かな時間の話題に「ブルー4、レッド2」「ブルーが1体、レッドが2体」型の読み上げがない", () => {
    for (const t of texts().filter((x) => x.topic && !/^(wrap)/.test(x.topic))) {
      expect(t.text).not.toMatch(/ブルー\d+、レッド\d+/);
      expect(t.text).not.toMatch(/ブルーが\d+体、レッドが\d+体/);
      expect(t.text).not.toMatch(/（\d+分\d+秒）/);
      expect(t.text).not.toMatch(/キルは\d+対\d+/);
    }
  });
  it("キル差の話題は、誰が何キル先行か（または並び）を言う", () => {
    const score = texts().filter((x) => x.topic === "score" && x.role === "pbp" && !x.replyTo);
    expect(score.length).toBeGreaterThan(0);
    for (const s of score) expect(s.text).toMatch(/先行|リード|並んで|追いつ|詰め|逆転|広げ/);
  });
});

describe("c: 中身のない定型の相づちを出さない", () => {
  it("定型句（目を配りたい・次の焦点・次も見ておきたい・気になるのは・目が離せません・逆転の余地・なるほど）が出ない", () => {
    for (const t of texts()) expect(t.text).not.toMatch(/目を配り|次の焦点|は次も見ておきたい|続いて気になるのは|目が離せません|逆転の余地|押し返す余地|なるほど|どう見ました/);
  });
  it("解説に返す実況の相づちは、次のオブジェクトか復活待ちという画面の事実につながるものだけ", () => {
    const acks = texts().filter((x) => x.role === "pbp" && x.replyTo && x.topic && !/^(wrap|cd:|open|item|lv|after:|fcast)/.test(x.topic) && /次の(ドラゴン|バロン)/.test(x.text));
    for (const a of acks) expect(a.text).toMatch(/あと\d+(分|秒)ほど/);
  });
});

describe("e: リプレイは直前の問い（バロン行けるか）に理由つきで答える", () => {
  it("リプレイの解説は「リプレイです」から始まらず、答え（行けます）と理由（復活待ち・反撃を抑えた）を言う", () => {
    const r = simulate({ start: 1470, replay: 1534 });
    const rp = r.played.find((p) => p.l.id.startsWith("rp:"));
    expect(rp).toBeDefined();
    expect(rp!.l.role).toBe("color");
    expect(rp!.l.text.startsWith("リプレイ")).toBe(false);
    expect(rp!.l.text).toMatch(/行けます|狙えます/);
    expect(rp!.l.text).toMatch(/止められる|抑えた|許さなかった/); // 根拠（止められる人数）を足す
    expect(rp!.l.text).not.toMatch(/復活待ち/); // 実況が言った事実（3人が復活待ち）を繰り返さない
  });
});

describe("f: カウントダウンは何の残り秒かを言う（11/23）", () => {
  it("「あと◯秒」の台詞には、誰の復帰までかの主語が付く", () => {
    const r = simulate({ start: 1470, replay: 1534 });
    const lines = r.played.filter((p) => /あと\d+秒|まもなく.*戻る/.test(p.l.text) && /間に合う/.test(p.l.text));
    expect(lines.length).toBeGreaterThan(0);
    for (const p of lines) expect(p.l.text).toMatch(/(ブルー|レッド)(の復帰まで|が戻る)/);
  });
});

describe("g: 同じ事実・同じ型の解説を90秒以内に言い直さない（11/23）", () => {
  const FAMILIES: [string, RegExp][] = [["initiative", /主導権を握/], ["engage", /仕掛けやすい|仕掛け方を選べ|押し合いに勝ちやすい|正面から戦いやすい/]];
  const FACTS: [string, RegExp][] = [["lead", /キル(は|でも)?.*(先行|リード)|(先行|リード).*キル|1つ先行/], ["gear", /装備(は|で).*(先行|先に進んで)/]];
  it("解説の型・キル差・装備先行は、模擬試合の3区間とも90秒以内に2回出ない", () => {
    for (const o of SCENES) {
      const played = simulate(o).played.filter((p) => p.l.topicId && !/^(wrap|fcast|dead|after|rp:|lv\d)/.test(p.l.topicId));
      for (const [name, re] of [...FAMILIES, ...FACTS]) {
        const at = played.filter((p) => re.test(p.l.text)).map((p) => p.start);
        for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1], `${name} @${o.start}`).toBeGreaterThanOrEqual(90 - 8); // 8秒は読み上げの待ち（台詞の時刻は出した時刻より遅れる）
      }
    }
  });
  it("平時の掛け合い: レベルが変わらない間は「レベルNで並び」を言い直さず、レベルが上がれば言う", () => {
    const duo = new BroadcastDuo();
    const said: { at: number; text: string }[] = [];
    for (let at = 0; at <= 100; at += 0.5) {
      duo.observe(board(at, () => (at < 60 ? 7 : 8)), [], at, []);
      const line = duo.idle(at);
      if (!line) continue;
      if (/レベル\d+/.test(line.text) && !line.replyTo) said.push({ at, text: line.text });
      duo.played(line, at + 2);
    }
    expect(said.filter((x) => x.at < 60).length).toBeLessThanOrEqual(1); // 7 のまま 60 秒: 1回だけ
    expect(said.filter((x) => x.at >= 60).length).toBeGreaterThanOrEqual(1); // 8 に上がったら言える
  });
});

const board = (at: number, level: (side: "ORDER" | "CHAOS", role: string) => number): PublicState => {
  const roles = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
  const player = (role: string, side: "ORDER" | "CHAOS"): PlayerView => ({ id: side + role, role, side, champ: { key: side, name: side === "ORDER" ? "メル" : "アーリ" }, level: { v: level(side, role), src: "fixture", at } } as PlayerView);
  return { v: 1, generation: 1, seq: 1, mode: "fixture", layout: "broadcast", showName: "fixture", stale: false,
    clock: { gameTime: at, serverMono: 0, validUntilMono: 1, paused: false }, teams: null,
    rows: roles.map((role) => ({ blue: player(role, "ORDER"), red: player(role, "CHAOS"), diff: null })), focus: null,
    notices: [], scene: { name: "live", since: 0 } as PublicState["scene"], result: null, stats: null, ddragon: "fixture" };
};

describe("d: 静かな時間は一往復（実況の事実→解説の意味）で埋める", () => {
  it("平時の盤面の話題は実況が事実を言い、読まれた直後に解説が返す。読まれなければ返しは出ない", () => {
    const duo = new BroadcastDuo();
    duo.observe(board(100, () => 7), [], 100, []);
    duo.observe(board(103, () => 7), [], 103, []);
    const first = duo.idle(103);
    expect(first).toBeDefined();
    expect(first!.role).toBe("pbp");
    duo.observe(board(103.5, () => 7), [], 103.5, []);
    expect(duo.idle(103.5)).toBeUndefined(); // 前半が読まれる前に返しは出ない
    duo.played(first!, 107);
    duo.observe(board(104, () => 7), [], 104, []);
    const answer = duo.idle(104);
    expect(answer).toMatchObject({ role: "color", replyTo: first!.id, basis: "conditional" });
    expect(answer!.text).not.toBe(first!.text);
    expect(answer!.text.length).toBeGreaterThan(15);
    // 読まれなかった場合は捨てる（古い返しを後から出さない）
    const lost = new BroadcastDuo();
    lost.observe(board(200, () => 8), [], 200, []);
    lost.observe(board(203, () => 8), [], 203, []);
    expect(lost.idle(203)).toBeDefined();
    lost.observe(board(215, () => 8), [], 215, []);
    expect(lost.idle(215)?.replyTo).toBeUndefined();
  });
  it("前半の合成と再生待ちに4秒以上かかっても（実機の流れ）、読まれた後に解説の返しが出る。前半が切られたら出ない", () => {
    const duo = new BroadcastDuo();
    duo.observe(board(100, () => 7), [], 100, []);
    duo.observe(board(103, () => 7), [], 103, []);
    const first = duo.idle(103);
    expect(first?.role).toBe("pbp");
    // 実機: 前半は 5.4 秒後に鳴り始め（合成 2 秒＋前の声の再生待ち）、3.9 秒の長さで、次の確認は読み終わりの 3 秒前から
    duo.observe(board(108.4, () => 7), [], 108.4, []);
    duo.played(first!, 108.4 + 3.9);
    duo.observe(board(109.3, () => 7), [], 109.3, []);
    expect(duo.idle(109.3, 5)).toMatchObject({ role: "color", replyTo: first!.id });
    // 前半が切られたら、返しは捨てる
    const cut = new BroadcastDuo();
    cut.observe(board(200, () => 7), [], 200, []);
    cut.observe(board(203, () => 7), [], 203, []);
    const parent = cut.idle(203)!;
    cut.onCut(parent, true);
    cut.observe(board(204, () => 7), [], 204, []);
    expect(cut.idle(204)?.replyTo).toBeUndefined();
  });
  it("「どちらもレベルN」を3つ続けて読まない（レベルの話題は15秒以上あける）", () => {
    const duo = new BroadcastDuo();
    const level: number[] = [];
    for (let at = 0; at <= 60; at++) {
      duo.observe(board(at, () => 7), [], at, []);
      const line = duo.idle(at);
      if (!line) continue;
      if (/どちらもレベル/.test(line.text)) level.push(at);
      duo.played(line, at + 3);
    }
    for (let i = 1; i < level.length; i++) expect(level[i] - level[i - 1]).toBeGreaterThanOrEqual(15);
  });
  it("生のキル数（ここまでのキル数は4対2）や時計の読み上げは、平時の掛け合いに出さない", () => {
    const duo = new BroadcastDuo();
    const out: string[] = [];
    for (let at = 70; at <= 130; at++) {
      const b = board(at, () => 7);
      b.teams = [{ side: "ORDER", kills: { v: 4, src: "fixture", at }, gold: null }, { side: "CHAOS", kills: { v: 2, src: "fixture", at }, gold: null }] as unknown as PublicState["teams"];
      duo.observe(b, [], at, []);
      const line = duo.idle(at);
      if (line) { out.push(line.text); duo.played(line, at + 3); }
    }
    expect(out.some((t) => /キル数は\d+対\d+/.test(t))).toBe(false);
  });
});

// ---------- 丸写し検査: broadcast.ts と orchestrator.ts の台詞（v9 は commentary.ts だけを見る） ----------
const TEXT_DIR = process.env.LOLB_REFERENCE_CORPUS ?? path.join(ROOT, "cache", "reference-text");
const HAVE_CORPUS = fs.existsSync(TEXT_DIR) && fs.readdirSync(TEXT_DIR).some((f) => f.endsWith(".txt"));
const norm = (s: string) => s.replace(/\[[^\]]*\]/g, "").replace(/[^ぁ-んァ-ヶー一-龠々a-zA-Z0-9]/g, "").toLowerCase();

describe("丸写し検査（duo の台詞のひな形も、参照の書き起こしと連続10文字以上一致しない）", () => {
  it.skipIf(!HAVE_CORPUS)("broadcast.ts・orchestrator.ts・state.ts の日本語の断片", () => {
    const docs = fs.readdirSync(TEXT_DIR).filter((f) => f.endsWith(".txt")).map((f) =>
      norm(fs.readFileSync(path.join(TEXT_DIR, f), "utf8").split("\n").map((l) => l.replace(/^\[\d\d:\d\d:\d\d\]\s*/, "")).join("")));
    const bad: string[] = [];
    let checked = 0;
    for (const file of ["broadcast.ts", "orchestrator.ts", "state.ts"]) {
      const src = fs.readFileSync(path.join(ROOT, "lol-caster-agent", "src", file), "utf8");
      for (const match of src.matchAll(/`([^`]*)`|"([^"\n]*)"/g)) {
        const body = match[1] ?? match[2] ?? "";
        if (!/[ぁ-んァ-ヶ一-龠]/.test(body)) continue;
        for (const fragment of body.split(/\$\{[^}]*\}/)) {
          const t = norm(fragment);
          if (t.length < 10) continue;
          checked++;
          for (let i = 0; i + 10 <= t.length; i++) { const g = t.slice(i, i + 10); if (docs.some((d) => d.includes(g))) { bad.push(`${fragment} ⇐ ${g}`); break; } }
        }
      }
    }
    expect(bad).toEqual([]);
    expect(checked).toBeGreaterThan(5);
  });
});
