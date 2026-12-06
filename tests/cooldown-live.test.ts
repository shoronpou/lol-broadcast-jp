// 実機（OBS の GetSourceScreenshot・GAME_LIVE・1920x1080）の素の画像から読む検査。
// 正解は、拡大した切り出し（evidence/cooldown/calib/band_*_x5.png・ds_*_x12.png）を目で見て決めた値（2026-11-25）。
// 切り出し（g3_*_band_1to1.png ほか）は元画像の (750,975) から 320x65 を拡大せずに切ったもの。元の画像が手元にあれば、全画面で読んでも同じになることも確かめる。
// 数えないもの: 合成の色替え（下の「絵の色」）は枠の判定が絵の色に左右されないことの確認で、実物の読みではない。
//   D・F のクールダウン中の数字・Q の習得前後・別のチャンピオン・別のスキンの実物は 0 件（実機の画像が 2 枚しか無い）。
import { describe as describeAlways, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { decodeShot } from "../src/server/cooldown-image.js";
import { CD_LAYOUT_1920, CD_SLOTS, frameEdges, readCooldowns, type CdPixels, type CdSlot, type CdState } from "../src/server/cooldown.js";
import { COOLDOWN_DIR } from "../tools/cooldown/lib.js";

const CALIB = join(COOLDOWN_DIR, "calib"), LIVE = join(COOLDOWN_DIR, "live");
// 実機の画像はこのリポジトリに含めない。evidence/cooldown/calib が無ければ、この検査は飛ばす。
const HAVE_CALIB = existsSync(CALIB);
const describe = describeAlways.skipIf(!HAVE_CALIB);
const CROP = { x: 750, y: 975 };
function fromCrop(file: string): CdPixels {
  const png = PNG.sync.read(readFileSync(join(CALIB, file)));
  const W = 1920, H = 1080, data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) data[i * 4 + 3] = 255;
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    const s = (y * png.width + x) * 4, d = ((CROP.y + y) * W + CROP.x + x) * 4;
    data[d] = png.data[s]; data[d + 1] = png.data[s + 1]; data[d + 2] = png.data[s + 2];
  }
  return { width: W, height: H, data };
}
type Exp = { state: CdState; remaining: number | null };
const cd = (n: number): Exp => ({ state: "cooldown", remaining: n });
const READY: Exp = { state: "ready", remaining: null }, UNK: Exp = { state: "unknown", remaining: null };

interface Case { name: string; crop: string; live: string; expect: Record<CdSlot, Exp>; look: string }
const CASES: Case[] = [
  {
    name: "g3 10:27（0:46・Q 2 秒・W 3 秒・E 金枠・R 未習得・D/F 金枠）", crop: "g3_102714_band_1to1.png", live: "20261125_102714_g3_cooldown.png",
    look: "band_102714_x5.png: Q の中央に白い「2」、W に「3」、E は金枠で数字なし、R は灰枠で暗く数字なし（右上に消費 100）、右の小さい 2 つは金枠で明るい",
    expect: { Q: cd(2), W: cd(3), E: READY, R: UNK, D: READY, F: READY },
  },
  {
    name: "g5 10:59（5:22・W 15・E 6・R 11・Q とD/F は暗い灰枠で数字なし）", crop: "g5_105903_band_1to1.png", live: "20261125_105903_g5_cooldown.png",
    look: "band_105903_x5.png: Q は暗い灰枠で数字なし（右上に消費 80）、W「15」・E「6」・R「11」、右の小さい 2 つは暗い灰枠で数字なし（ds_105903_x12.png）",
    expect: { Q: UNK, W: cd(15), E: cd(6), R: cd(11), D: UNK, F: UNK },
  },
  {
    name: "g4 11:33（GAME_LIVE が真っ黒＝試合の画面ではない）", crop: "g4_113310_band_1to1.png", live: "20261125_113310_g4_first.bmp",
    look: "band_113310_x5.png・full_113310.png: 全面が黒",
    expect: { Q: UNK, W: UNK, E: UNK, R: UNK, D: UNK, F: UNK },
  },
];

describe("実機の素の画像の切り出しから読む（正解は目視）", () => {
  for (const c of CASES) {
    it(c.name, () => {
      const r = readCooldowns(fromCrop(c.crop));
      for (const s of CD_SLOTS) expect({ slot: s, state: r.slots[s].state, remaining: r.slots[s].remaining }, `${s}: ${r.slots[s].why}`).toEqual({ slot: s, ...c.expect[s] });
    });
    it(`${c.name} — 元の全画面で読んでも同じ`, () => {
      const f = join(LIVE, c.live);
      if (!existsSync(f)) return; // 元の画像が無い環境では切り出しだけで確かめる
      const a = readCooldowns(decodeShot(readFileSync(f).toString("base64")));
      const b = readCooldowns(fromCrop(c.crop));
      expect(a.slots).toEqual(b.slots);
    });
  }

  it("実機 2 枚（中身のある画面）の読めた欄は 8 つ、誤りは 0（読めない欄は unknown）", () => {
    let answered = 0, wrong = 0;
    for (const c of CASES.slice(0, 2)) {
      const r = readCooldowns(fromCrop(c.crop));
      for (const s of CD_SLOTS) {
        const g = r.slots[s], e = c.expect[s];
        if (g.state !== "unknown") answered++;
        if (g.state !== "unknown" && (g.state !== e.state || g.remaining !== e.remaining)) wrong++;
      }
    }
    expect(answered).toBe(8); // g3: Q W E D F、g5: W E R
    expect(wrong).toBe(0);
  });

  it("配置: Q・W・E・R は 42px・ピッチ 47px、D・F は 31px・ピッチ 36px。D・F は数字を読まない欄", () => {
    const s = CD_LAYOUT_1920.slots;
    expect([s.Q!.x, s.W!.x, s.E!.x, s.R!.x]).toEqual([797, 844, 891, 938]);
    expect(CD_LAYOUT_1920.size).toBe(42);
    expect([s.D, s.F].map((p) => [p!.x, p!.y, p!.size, p!.digits])).toEqual([[991, 987, 31, false], [1027, 987, 31, false]]);
  });
});

describe("枠の判定は絵の色に左右されない（合成: 実機の画像の絵の中だけを塗り替える。実物の読みではない）", () => {
  const COLORS: [number, number, number][] = [[255, 255, 255], [0, 0, 0], [200, 30, 30], [30, 200, 30], [30, 60, 220], [220, 210, 40], [120, 120, 120]];
  const base = HAVE_CALIB ? fromCrop("g3_102714_band_1to1.png") : (null as unknown as CdPixels);
  const paint = (p: CdPixels, x: number, y: number, size: number, c: [number, number, number]): CdPixels => {
    const data = new Uint8Array(p.data); // 線から 3px 内側より内だけ塗る（線そのものは触らない）
    for (let yy = y + 3; yy < y + size - 3; yy++) for (let xx = x + 3; xx < x + size - 3; xx++) { const i = (yy * p.width + xx) * 4; data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; }
    return { ...p, data };
  };
  const slots: [CdSlot, "gold" | "neutral"][] = [["Q", "neutral"], ["W", "neutral"], ["R", "neutral"], ["E", "gold"], ["D", "gold"], ["F", "gold"]];
  for (const [slot, kind] of slots) {
    it(`${slot}（${kind === "gold" ? "金" : "灰"}枠）: 絵が ${COLORS.length} 色のどれでも、4 辺の線で枠と判定する`, () => {
      const pos = CD_LAYOUT_1920.slots[slot]!, size = pos.size ?? CD_LAYOUT_1920.size;
      for (const c of COLORS) {
        const r = frameEdges(paint(base, pos.x, pos.y, size, c), pos);
        expect(r[kind].every((v) => v >= 0.75), `${slot} ${c}: ${r[kind].map((v) => v.toFixed(2))}`).toBe(true);
      }
    });
  }
  it("金枠の絵を塗り替えても、金枠＋数字なし＝ready のまま（E・D・F）", () => {
    for (const slot of ["E", "D", "F"] as CdSlot[]) {
      const pos = CD_LAYOUT_1920.slots[slot]!, size = pos.size ?? CD_LAYOUT_1920.size;
      for (const c of COLORS.slice(0, 4)) expect(readCooldowns(paint(base, pos.x, pos.y, size, c)).slots[slot].state, `${slot} ${c}`).toBe("ready");
    }
  });
  it("絵を塗り替えたあとも、枠の無い場所（絵だけ・真っ黒）は unknown", () => {
    const blank: CdPixels = { width: 1920, height: 1080, data: new Uint8Array(1920 * 1080 * 4).fill(0) };
    for (const c of COLORS) {
      const data = new Uint8Array(blank.data); for (let i = 0; i < 1920 * 1080; i++) { data[i * 4] = c[0]; data[i * 4 + 1] = c[1]; data[i * 4 + 2] = c[2]; data[i * 4 + 3] = 255; }
      expect(CD_SLOTS.every((s) => readCooldowns({ ...blank, data }).slots[s].state === "unknown")).toBe(true);
    }
  });
});
