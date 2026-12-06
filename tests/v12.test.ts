// v12の検査: 実況の重大な指摘4件への対応。
//   a 交戦の3本目以降のキルは1回の台詞にまとめる／b 前の解説の中身を受けてつなぐ（相づち）／c 平時の同じ事実・型の言い直しを減らす
//   （レベルの返しの型・視界の話題・交戦直後に無関係な平時の話題を挟まない）／d ドラゴンの前振りと、取られたときの回収。
// duo の見張りは castsim の duo: true で通す（main.ts と同じ順序。これを通さない検査は cast-seq で出る台詞とずれる）。
import { describe, expect, it, vi } from "vitest";
import { simulate } from "../scripts/castsim.js";
import { BroadcastDuo } from "../lol-caster-agent/src/broadcast.js";
import type { Notice, PlayerView, PublicState } from "../src/shared/types.js";
import type { CueLine } from "../src/server/commentary.js";

vi.setConfig({ testTimeout: 60000 });
const SCENES = [{ start: 580 }, { start: 1470, replay: 1534 }, { start: 1690 }] as const;
const all = () => SCENES.flatMap((o) => simulate({ ...o, duo: true }).played);

describe("a: 交戦のキルの連鎖は1回の台詞にまとめる", () => {
  it("1470〜 の交戦の4キルは、3本目・4本目を1本の台詞で言い（根拠の通知は両方）、1本ずつの読み上げにならない", () => {
    for (const duo of [false, true]) {
      const r = simulate({ start: 1470, replay: 1534, duo });
      const fight = r.played.filter((p) => p.l.role === "pbp" && p.l.move === "call" && !p.l.topicId && p.l.at >= 1499 && p.l.at <= 1509);
      const chain = fight.find((p) => (p.l.evidenceIds?.length ?? 0) >= 2);
      expect(chain, `duo=${duo}`).toBeDefined();
      expect(chain!.l.text).toMatch(/返す/);
      expect(chain!.l.text).toMatch(/ダブルキル/);
      expect(fight.length).toBe(3); // 4キル→3本（1本目・2本目・まとめた3〜4本目）
      expect(new Set(fight.flatMap((p) => p.l.evidenceIds ?? [])).size).toBe(4); // どのキルも落ちていない
      // 読み上げの間隔が全部同じにならない（キルログの等間隔読み上げを避ける）
      const lens = fight.map((p) => p.end - p.start);
      expect(Math.max(...lens) - Math.min(...lens)).toBeGreaterThan(1.5);
    }
  });
  it("まとめた台詞の id は重ならず、同じ台詞を二重に読まない", () => {
    for (const o of SCENES) {
      const ids = simulate({ ...o, duo: true }).played.map((p) => p.l.id);
      expect(new Set(ids).size, `@${o.start}`).toBe(ids.length);
    }
  });
});

describe("b: 前の解説の中身を受けてつなぐ（定型の相づちではなく、誰の何の話かを言う）", () => {
  it("事実の台詞が「〜に加えて」「〜ですが、一方で」「そのうえ」で始まるとき、受けている話が直前の台詞にある", () => {
    const linked: { text: string; before: string }[] = [];
    for (const o of SCENES) {
      const played = simulate({ ...o, duo: true }).played;
      played.forEach((p, i) => {
        const m = p.l.text.match(/^(.+?)(に加えて、|ですが、一方で)/);
        if (p.l.role === "pbp" && (m || p.l.text.startsWith("そのうえ、"))) linked.push({ text: p.l.text, before: played.slice(Math.max(0, i - 3), i).map((x) => x.l.text).join("") });
        if (m) {
          const token = m[1].match(/ブルー|レッド|[ァ-ヶー]{2,}/)?.[0];
          expect(token, p.l.text).toBeDefined();
          expect(played.slice(Math.max(0, i - 3), i).map((x) => x.l.text).join(""), p.l.text).toContain(token!);
        }
      });
    }
    expect(linked.length).toBeGreaterThan(0);
  });
  it("交戦の問いは、先に落ちた選手の名前（原因）を言わず、解説が原因を答える", () => {
    const r = simulate({ start: 1470, replay: 1534, duo: true });
    const ask = r.played.find((p) => p.l.move === "ask");
    expect(ask).toBeDefined();
    expect(ask!.l.text).not.toContain("アーリ");
    const answer = r.played.find((p) => p.l.replyTo === ask!.l.id);
    expect(answer?.l.role).toBe("color");
    expect(answer!.l.text).toMatch(/^(ええ|そうですね)、/);
    expect(answer!.l.text).toContain("タリヤが先にアーリを落として"); // 原因は解説が言う（実況が先に言い切らない）
  });
});

const notice = (id: string, kind: Notice["kind"], at: number): Notice => ({ id, kind, side: "ORDER", title: "", at, until: at + 6, killer: "メル", victim: "アーリ" });
const level = (at: number, lv: (side: "ORDER" | "CHAOS") => number): PublicState => {
  const roles = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];
  const player = (role: string, side: "ORDER" | "CHAOS"): PlayerView => ({ id: side + role, role, side, champ: { key: side, name: side === "ORDER" ? "メル" : "アーリ" }, level: { v: lv(side), src: "fixture", at } } as PlayerView);
  return { v: 1, generation: 1, seq: 1, mode: "fixture", layout: "broadcast", showName: "fixture", stale: false,
    clock: { gameTime: at, serverMono: 0, validUntilMono: 1, paused: false }, teams: null,
    rows: roles.map((role) => ({ blue: player(role, "ORDER"), red: player(role, "CHAOS"), diff: null })), focus: null,
    notices: [], scene: { name: "live", since: 0 } as PublicState["scene"], result: null, stats: null, ddragon: "fixture" };
};
const run = (duo: BroadcastDuo, from: number, to: number, lv: (side: "ORDER" | "CHAOS") => number, notices: (at: number) => Notice[] = () => [], lines: (at: number) => CueLine[] = () => [], board = (b: PublicState) => b) => {
  const out: { at: number; role: string; text: string; replyTo?: string | null }[] = [];
  for (let at = from; at <= to; at += 0.5) {
    for (const given of duo.observe(board(level(at, lv)), notices(at), at, lines(at))) duo.played(given, at + 1); // 渡した台詞は、Commentator が読み終えたものとして扱う
    const cue = duo.idle(at);
    if (cue) { out.push({ at, role: cue.role, text: cue.text, replyTo: cue.replyTo }); duo.played(cue, at + 2.5); }
  }
  return out;
};

describe("c: 平時の同じ事実・同じ型を言い直さず、交戦の直後に無関係な話題を挟まない", () => {
  it("キルの直後8秒は、見張りがレベルなどの平時の話題を挟まない。過ぎれば話せる", () => {
    const duo = new BroadcastDuo();
    const kill = notice("k1", "kill", 100);
    const out = run(duo, 100, 120, () => 7, (at) => (at === 100 ? [kill] : []));
    expect(out.length).toBeGreaterThan(0);
    expect(out[0].at).toBeGreaterThanOrEqual(108);
  });
  it("交戦の締め（wrap）の直後20秒も、見張りは平時の話題を出さない", () => {
    const duo = new BroadcastDuo();
    const wrap: CueLine = { id: "wrap:1:1500", role: "pbp", text: "3対1のトレード！ブルーが上回りました！", priority: 7, at: 100, generation: 1, expiresAt: 108, move: "wrap" };
    const out = run(duo, 100, 130, () => 7, () => [], (at) => (at === 100 ? [wrap] : []));
    expect(out[0].at).toBeGreaterThanOrEqual(120);
  });
  it("並んだレベルへの返しは、同じ型を2回使わない（数字を伏せても全部違う）。レベル6はアルティメットの話をする", () => {
    const duo = new BroadcastDuo();
    const out = run(duo, 0, 400, () => 7);
    const replies = out.filter((x) => x.replyTo && /レベル|並び|スキル/.test(x.text)).map((x) => x.text.replace(/\d+/g, "N"));
    expect(replies.length).toBeGreaterThanOrEqual(3);
    expect(new Set(replies).size).toBe(replies.length);
    const six = run(new BroadcastDuo(), 0, 60, () => 6).find((x) => x.replyTo);
    expect(six?.text).toMatch(/アルティメット/);
  });
  it("Commentator が言った視界の話の直後は、見張りの返しも視界の話を言い直さない", () => {
    const vision: CueLine = { id: "vision:1", role: "color", text: "視界はブルーが上回っています。先に位置を取れるかどうかです。", priority: 3, at: 100, generation: 1, expiresAt: 106, topicId: "obj:dragon" };
    const duo = new BroadcastDuo();
    const out = run(duo, 100, 150, () => 7, () => [], (at) => (at === 100 ? [vision] : []), (b) => ({ ...b, objectiveTimers: [{ kind: "dragon", spawnAt: b.clock!.gameTime + 30 }] } as unknown as PublicState));
    for (const x of out) expect(x.text, `${x.at}`).not.toMatch(/視界/);
  });
});

describe("c3: 「行けるか」の問いの後、答えが出るまで別の話題を挟まない／同じ復活待ちを言い直さない", () => {
  it("1470〜: 「バロン行けるか」から解説の答え（リプレイ）の間に、実況の平時の話題が入らない。バロンの後に復活待ちを言い直さない", () => {
    for (const duo of [false, true]) {
      const played = simulate({ start: 1470, replay: 1538, duo }).played; // リプレイが遅れても（問いから10秒ほど）、その間に平時の話題を挟まない
      const ask = played.findIndex((p) => /行けるか/.test(p.l.text));
      const answer = played.findIndex((p, i) => i > ask && p.l.role === "color" && /行けますね/.test(p.l.text));
      expect(ask, `duo=${duo}`).toBeGreaterThanOrEqual(0);
      expect(answer, `duo=${duo}`).toBeGreaterThan(ask);
      for (const p of played.slice(ask + 1, answer)) expect(p.l.topicId ?? "", `${p.l.text}`).toMatch(/^$|^fcast:/);
      expect(played.filter((p) => /復活待ち/.test(p.l.text)).length, `duo=${duo}`).toBeLessThanOrEqual(1);
    }
  });
});

describe("c4: バロン直後の「どこを押すか」を、続けて言い直さない", () => {
  it("「まずどこを押すか」を言った後15秒は、強化ミニオンを連れてどこから押すかの話題を出さない", () => {
    for (const o of SCENES) for (const duo of [false, true]) {
      const played = simulate({ ...o, duo }).played;
      const react = played.find((p) => /まずどこを押す/.test(p.l.text));
      if (!react) continue;
      for (const p of played) if (p.start > react.start && p.start - react.start < 15) expect(p.l.text).not.toMatch(/強化ミニオンを連れて/);
    }
  });
});

describe("c2: 視界の話は生の割合を読まず、90秒の型の言い直しもない", () => {
  it("模擬試合の3区間とも、「%」「パーセント」を読まない", () => {
    for (const p of all()) expect(p.l.text + (p.l.speech ?? "")).not.toMatch(/%|パーセント/);
  });
  it("視界の話題は、同じ区間で60秒以内に2回出ない", () => {
    for (const o of SCENES) {
      const at = simulate({ ...o, duo: true }).played.filter((p) => /視界/.test(p.l.text) && !p.l.id.startsWith("d")).map((p) => p.start);
      for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1], `視界 @${o.start}`).toBeGreaterThanOrEqual(60 - 8);
    }
  });
});

describe("d: ドラゴンの前振りと回収", () => {
  it("580〜: ドラゴンが残っている間に「先に動くのは」と前振りし、取られたら前振りと見比べて言う", () => {
    for (const duo of [false, true]) {
      const played = simulate({ start: 580, duo }).played;
      const take = played.find((p) => /ドラゴンを確保/.test(p.l.text));
      expect(take, `duo=${duo}`).toBeDefined();
      const lead = played.find((p) => /先に動くのは/.test(p.l.text));
      expect(lead, `duo=${duo}`).toBeDefined();
      expect(lead!.start).toBeLessThan(take!.start);
      expect(take!.l.text).toMatch(/^(おっと|狙い通り)、/);
      const color = played.find((p) => p.l.replyTo === take!.l.id);
      expect(color!.l.text).toMatch(/では.*が上でしたが、先に取ったのは|で先行していた.*が、そのまま取りました/);
    }
  });
});
