// スキル欄・サモナー欄のクールダウン読み取り（src/server/cooldown.ts）の検査。
// 見本は evidence/cooldown/samples（録画から切り出した実物。番組の重ね絵の隙間から見えた W と R だけ）。正解は目視（evidence/cooldown/README.md）。
// 数えないもの: この見本（録画）では Q・E・D・F の実物は 0 件。素の GAME_LIVE の実機の画像（Q・W・E・R・D・F）の検査は tests/cooldown-live.test.ts。本物の試合での動作。
import { describe as describeAlways, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  CD_LAYOUT_1920, CD_SLOTS, parseCooldownText, readCooldowns, toFocusPatch, type CdPixels, type CdSlot,
} from "../src/server/cooldown.js";
import { evaluate, expectedOf, isCorrect } from "../tools/cooldown/eval.js";
import { SAMPLES_DIR, bandToPixels, fmtCooldown, loadLabels, sampleFiles } from "../tools/cooldown/lib.js";

// 見本（録画の切り出し）はこのリポジトリに含めない。evidence/cooldown/samples が無ければ、この検査は飛ばす。
const HAVE_SAMPLES = existsSync(SAMPLES_DIR);
const describe = describeAlways.skipIf(!HAVE_SAMPLES);

const rows = HAVE_SAMPLES ? evaluate() : [];
const visible = rows.filter((r) => r.expect != null); // 目視で状態が分かる欄（W・R のうち見えているもの）

describe("見本での判定（実物）", () => {
  it("見本の内訳が見本の主張と一致する（少なすぎるものを合格と数えない）", () => {
    const c = (slot: CdSlot, st: string, split?: string) => visible.filter((r) => r.slot === slot && r.expect!.state === st && (!split || r.expect!.split === split)).length;
    expect(sampleFiles().length).toBe(250);
    expect({ Wcd: c("W", "cooldown"), Wready: c("W", "ready"), Rcd: c("R", "cooldown"), Rdim: c("R", "unknown") }).toEqual({ Wcd: 38, Wready: 23, Rcd: 12, Rdim: 49 });
    // 学習に使った欄と、使っていない欄（検査用）が分かれている
    expect(c("W", "cooldown", "test")).toBe(16);
    expect(c("R", "cooldown", "test")).toBe(6);
    expect(c("W", "ready", "test")).toBe(23);
  });

  it("読めた数字の誤りは 0（全見本・検査用だけ、のどちらでも）", () => {
    const wrongNumber = (set: typeof rows) => set.filter((r) => r.got.state === "cooldown" && !isCorrect(r)).length;
    expect(wrongNumber(rows)).toBe(0);
    expect(wrongNumber(rows.filter((r) => r.expect?.split === "test"))).toBe(0);
  });

  it("ready / cooldown と答えたものは全部正しい（誤った状態を返さない）", () => {
    const answered = visible.filter((r) => r.got.state !== "unknown");
    expect(answered.length).toBeGreaterThan(60);
    expect(answered.every((r) => isCorrect(r))).toBe(true);
  });

  it("検査用の見本で、ready / cooldown の判定の取りこぼしは 5% 以下（取りこぼしは unknown）", () => {
    const t = visible.filter((r) => r.expect!.split === "test" && r.expect!.state !== "unknown");
    const right = t.filter((r) => isCorrect(r)).length;
    expect(t.length).toBe(45); // W cooldown 16 + R cooldown 6 + W ready 23
    expect(right / t.length).toBeGreaterThanOrEqual(0.95);
  });

  it("全体（学習に使った欄を含む）で ready / cooldown / 暗い欄の正答は 97% 以上", () => {
    const right = visible.filter((r) => isCorrect(r)).length;
    expect(right / visible.length).toBeGreaterThanOrEqual(0.97);
  });

  it("番組のカードで隠れている欄（Q・E と、W・R の一部）は、必ず unknown（読めたふりをしない）", () => {
    const hidden = rows.filter((r) => r.expect == null);
    expect(hidden.length).toBeGreaterThan(800);
    expect(hidden.every((r) => r.got.state === "unknown" && r.got.remaining === null)).toBe(true);
  });

  it("暗い欄（未習得・灰枠で数字なし）は ready にも cooldown にもしない", () => {
    const dim = visible.filter((r) => r.expect!.state === "unknown");
    expect(dim.length).toBe(49);
    expect(dim.every((r) => r.got.state === "unknown")).toBe(true);
  });
});

describe("位置・大きさ・欄の外", () => {
  const labels = HAVE_SAMPLES ? loadLabels() : {};
  const files = HAVE_SAMPLES ? sampleFiles() : [];
  const wCd = files.find((f) => labels[f].slots.W?.state === "cooldown")!;
  const wReady = files.find((f) => labels[f].slots.W?.state === "ready")!;
  const S = CD_LAYOUT_1920.size;
  const inFootprint = (x: number, y: number) => Object.values(CD_LAYOUT_1920.slots).some((q) => x >= q.x - 3 && x <= q.x + S + 3 && y >= q.y - 3 && y <= q.y + S + 3);

  it("1920x1080 でない画像は全部 unknown", () => {
    const small: CdPixels = { width: 1280, height: 720, data: new Uint8Array(1280 * 720 * 4) };
    const tall: CdPixels = { width: 1920, height: 1081, data: new Uint8Array(1920 * 1081 * 4) };
    for (const q of [small, tall]) {
      const r = readCooldowns(q);
      expect(r.ok).toBe(false);
      expect(CD_SLOTS.every((s) => r.slots[s].state === "unknown")).toBe(true);
    }
  });

  it("D・F の場所に絵が無い（録画の帯・真っ黒）ときは unknown（読めたふりをしない）", () => {
    const r = readCooldowns(bandToPixels(wCd));
    expect(r.slots.D).toMatchObject({ state: "unknown", remaining: null });
    expect(r.slots.F).toMatchObject({ state: "unknown", remaining: null });
  });

  it("画像全体が真っ黒・真っ白・一様でも unknown", () => {
    for (const v of [0, 255, 96]) {
      const data = new Uint8Array(1920 * 1080 * 4).fill(v);
      const r = readCooldowns({ width: 1920, height: 1080, data });
      expect(CD_SLOTS.every((s) => r.slots[s].state === "unknown")).toBe(true);
    }
  });

  it("読むのは固定の欄の内側だけ: 欄の外の画素に触れない（敵・味方・スコアボード・ミニマップを読まない）", () => {
    const p = bandToPixels(wCd);
    const touched = new Set<number>();
    const proxy = new Proxy(p.data as Uint8Array, {
      get(t, k, rcv) { if (typeof k === "string" && /^\d+$/.test(k)) touched.add(Number(k)); return Reflect.get(t, k, rcv); },
    });
    readCooldowns({ width: 1920, height: 1080, data: proxy });
    expect(touched.size).toBeGreaterThan(1000);
    const outside = [...touched].filter((i) => { const px = (i / 4) | 0; return !inFootprint(px % 1920, (px / 1920) | 0); });
    expect(outside.length).toBe(0);
  });

  it("欄の外を壊しても結果は変わらない", () => {
    const base = readCooldowns(bandToPixels(wCd));
    const noisy = bandToPixels(wCd, [200, 30, 30]);
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let y = 0; y < 1080; y++) for (let x = 0; x < 1920; x++) {
      if (inFootprint(x, y)) continue;
      const i = (y * 1920 + x) * 4; noisy.data[i] = rnd() * 255; noisy.data[i + 1] = rnd() * 255; noisy.data[i + 2] = rnd() * 255;
    }
    expect(readCooldowns(noisy).slots).toEqual(base.slots);
  });

  it("1px の位置ずれ（縮小の違い）があっても、誤った値は返さない", () => {
    const shift = (p: CdPixels, dx: number, dy: number): CdPixels => {
      const out = new Uint8Array(p.data.length);
      for (let y = 0; y < p.height; y++) for (let x = 0; x < p.width; x++) {
        const sx = x - dx, sy = y - dy; if (sx < 0 || sy < 0 || sx >= p.width || sy >= p.height) continue;
        const i = (sy * p.width + sx) * 4, o = (y * p.width + x) * 4; out[o] = p.data[i]; out[o + 1] = p.data[i + 1]; out[o + 2] = p.data[i + 2]; out[o + 3] = 255;
      }
      return { width: p.width, height: p.height, data: out };
    };
    for (const f of [wCd, wReady]) {
      const e = labels[f].slots.W!;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const g = readCooldowns(shift(bandToPixels(f), dx, dy)).slots.W;
        if (g.state !== "unknown") expect({ state: g.state, remaining: g.remaining }).toEqual({ state: e.state, remaining: e.remaining });
      }
    }
  });

  it("1 回の読み取りは 30ms 以内（中央値）", () => {
    const p = bandToPixels(wCd);
    const t: number[] = [];
    for (let i = 0; i < 25; i++) { const a = performance.now(); readCooldowns(p); t.push(performance.now() - a); }
    t.sort((a, b) => a - b);
    expect(t[12]).toBeLessThan(30);
  });
});

describe("数字の解釈と枠への渡し方", () => {
  it("表記を秒に直す（1:44・12・5・0.7）。それ以外は null", () => {
    expect(parseCooldownText("1:44")).toBe(104);
    expect(parseCooldownText("12")).toBe(12);
    expect(parseCooldownText("5")).toBe(5);
    expect(parseCooldownText("0.7")).toBe(0.7);
    for (const bad of ["", "0", "00", "1:4", "0:44", "1:64", "1.5", "0.0", "100", "7:", ":5", "1::44", "a"]) expect(parseCooldownText(bad)).toBeNull();
  });

  it("fmtCooldown は parseCooldownText の逆（60秒未満と 1:xx〜）", () => {
    for (const s of [0.4, 0.7, 1, 5, 12, 20, 59, 103, 108, 125]) expect(parseCooldownText(fmtCooldown(s))).toBe(s);
  });

  it("toFocusPatch: cooldown は秒つき、ready は秒なし、unknown は何も渡さない（hud.js の FocusSkill.state / remaining）", () => {
    expect(toFocusPatch({ state: "cooldown", remaining: 5, why: "" })).toEqual({ state: "cooldown", remaining: 5 });
    expect(toFocusPatch({ state: "ready", remaining: null, why: "" })).toEqual({ state: "ready", remaining: null });
    expect(toFocusPatch({ state: "unknown", remaining: null, why: "" })).toEqual({ state: null, remaining: null });
  });
});

describe("expectedOf（目視ラベルの無い欄は『隠れている → unknown』）", () => {
  it("Q・E は見本が 1 件も見えていない", () => {
    expect(rows.filter((r) => (r.slot === "Q" || r.slot === "E") && r.expect != null).length).toBe(0);
    expect(expectedOf(rows.find((r) => r.slot === "Q")!).state).toBe("unknown");
  });
});
