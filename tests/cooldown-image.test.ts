// OBS の画像（BMP・PNG）の復号（src/server/cooldown-image.ts）の検査。
// 目的: 取得を PNG から BMP（無圧縮）に替えても、読み取りの結果が 1 つも変わらないこと。
// 数えないもの: 偽の OBS の速さ（本物の OBS の BMP 取得の速さは evidence/cooldown/tmp の実測で見る）。
import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { readCooldowns } from "../src/server/cooldown.js";
import { decodeBmp, decodeShot, encodeBmp, shotToBuffer, sniffFormat } from "../src/server/cooldown-image.js";
import { bandToPixels, COOLDOWN_DIR, sampleFiles } from "../tools/cooldown/lib.js";

const toB64 = (b: Buffer, mime: string) => `data:image/${mime};base64,${b.toString("base64")}`;

describe("BMP の復号", () => {
  it("encodeBmp → decodeBmp で、画素が 1 つも変わらない（幅が 4 の倍数でなくても）", () => {
    const w = 7, h = 5, data = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) { data[i * 4] = i * 7 % 256; data[i * 4 + 1] = i * 13 % 256; data[i * 4 + 2] = i * 29 % 256; data[i * 4 + 3] = 255; }
    const back = decodeBmp(encodeBmp({ width: w, height: h, data }));
    expect([back.width, back.height]).toEqual([w, h]);
    expect(Buffer.compare(back.data, data)).toBe(0);
  });
  it("OBS（Qt）が出す BMP の形: 54 バイトのヘッダ・24bit・下の行から・無圧縮", () => {
    const b = encodeBmp({ width: 1920, height: 1080, data: Buffer.alloc(1920 * 1080 * 4) });
    expect(b.length).toBe(6220854); // 実機の OBS 32.1 の 1920x1080 の BMP と同じ大きさ
    expect([b.readUInt32LE(10), b.readUInt32LE(14), b.readInt32LE(22), b.readUInt16LE(28), b.readUInt32LE(30)]).toEqual([54, 40, 1080, 24, 0]);
  });
  it("上から下の向き（高さが負）・32bit も読める", () => {
    const w = 3, h = 2, px = Buffer.from([10, 20, 30, 255, 11, 21, 31, 255, 12, 22, 32, 255, 40, 50, 60, 255, 41, 51, 61, 255, 42, 52, 62, 255]);
    const b = encodeBmp({ width: w, height: h, data: px });
    // 24bit・下から上 → 上から下へ書き直した BMP（高さ -2）
    const stride = 12, td = Buffer.from(b); td.writeInt32LE(-h, 22);
    for (let y = 0; y < h; y++) b.copy(td, 54 + y * stride, 54 + (h - 1 - y) * stride, 54 + (h - y) * stride);
    expect(Buffer.compare(decodeBmp(td).data, px)).toBe(0);
    // 32bit
    const b32 = Buffer.alloc(54 + w * h * 4); b.copy(b32, 0, 0, 54); b32.writeUInt16LE(32, 28); b32.writeUInt32LE(w * h * 4, 34);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const s = (y * w + x) * 4, d = 54 + (h - 1 - y) * w * 4 + x * 4; b32[d] = px[s + 2]; b32[d + 1] = px[s + 1]; b32[d + 2] = px[s]; b32[d + 3] = 0; }
    expect(Buffer.compare(decodeBmp(b32).data, px)).toBe(0); // 透明度は 255 に揃える（0 を返さない）
  });
  it("未対応・壊れた BMP は黙って誤読せず例外にする", () => {
    const ok = encodeBmp({ width: 4, height: 4, data: Buffer.alloc(64, 255) });
    const comp = Buffer.from(ok); comp.writeUInt32LE(1, 30);
    const bpp8 = Buffer.from(ok); bpp8.writeUInt16LE(8, 28);
    expect(() => decodeBmp(comp)).toThrow(/圧縮/);
    expect(() => decodeBmp(bpp8)).toThrow(/bit/);
    expect(() => decodeBmp(ok.subarray(0, 60))).toThrow(/切れて/);
    expect(() => decodeBmp(Buffer.from("not a bmp, not a bmp, not a bmp, not a bmp, not a bmp, not a bmp"))).toThrow();
  });
});

describe("形式の見分けと接頭辞", () => {
  it("要求ではなく中身で見分ける（PNG・BMP・どちらでもない）", () => {
    const png = PNG.sync.write(new PNG({ width: 2, height: 2 }));
    expect(sniffFormat(png)).toBe("png");
    expect(sniffFormat(encodeBmp({ width: 2, height: 2, data: Buffer.alloc(16) }))).toBe("bmp");
    expect(sniffFormat(Buffer.from("AAAA"))).toBeNull();
    expect(() => decodeShot("AAAA")).toThrow(/形式/);
  });
  it("どの data: 接頭辞でも外す（image/bmp・image/png・image/jpeg 接頭辞つき）", () => {
    const b = encodeBmp({ width: 2, height: 2, data: Buffer.alloc(16, 9) });
    for (const mime of ["bmp", "png", "x-whatever"]) expect(Buffer.compare(shotToBuffer(toB64(b, mime)), b)).toBe(0);
    expect(Buffer.compare(shotToBuffer(b.toString("base64")), b)).toBe(0);
  });
  it("PNG の応答も BMP の応答も、同じ画素に戻る", () => {
    const w = 6, h = 4, p = new PNG({ width: w, height: h });
    for (let i = 0; i < w * h; i++) { p.data[i * 4] = i * 11 % 256; p.data[i * 4 + 1] = i * 17 % 256; p.data[i * 4 + 2] = i * 23 % 256; p.data[i * 4 + 3] = 255; }
    const a = decodeShot(toB64(PNG.sync.write(p), "png")), b = decodeShot(toB64(encodeBmp(p), "bmp"));
    expect(Buffer.compare(a.data, b.data)).toBe(0);
  });
});

describe("BMP を通しても読み取り結果が変わらない（実物の見本）", () => {
  it.skipIf(!existsSync(join(COOLDOWN_DIR, "samples")))("evidence/cooldown/samples の全見本（250 枚）で、PNG の画素と BMP を通した画素の readCooldowns が完全に一致する", () => {
    const files = sampleFiles();
    expect(files.length).toBe(250);
    let different = 0, answered = 0;
    for (const f of files) {
      const px = bandToPixels(f, [40, 60, 90]);
      const direct = readCooldowns(px);
      const viaBmp = decodeShot(toB64(encodeBmp(px), "bmp"));
      expect([viaBmp.width, viaBmp.height]).toEqual([1920, 1080]);
      const r = readCooldowns({ width: viaBmp.width, height: viaBmp.height, data: viaBmp.data });
      if (JSON.stringify(r.slots) !== JSON.stringify(direct.slots)) different++;
      if (direct.slots.W.state !== "unknown" || direct.slots.R.state !== "unknown") answered++;
    }
    expect(different).toBe(0);
    expect(answered).toBeGreaterThan(60); // 読めた欄が少なすぎる（空の比較）を合格にしない
  }, 120_000);

  const live = join(COOLDOWN_DIR, "live", "20261125_102714_g3_cooldown.png"); // 本物の試合の GAME_LIVE（1920x1080）。保存されたものが残っていれば使う
  it.skipIf(!existsSync(live))("本物の試合の素の画面でも、PNG と BMP で読み取り結果が同じ（W は 3 秒・E は ready）", () => {
    const png = PNG.sync.read(readFileSync(live));
    const a = readCooldowns({ width: png.width, height: png.height, data: png.data });
    const bmp = decodeShot(toB64(encodeBmp(png), "bmp"));
    const b = readCooldowns({ width: bmp.width, height: bmp.height, data: bmp.data });
    expect(JSON.stringify(b.slots)).toBe(JSON.stringify(a.slots));
    expect(a.slots.W).toMatchObject({ state: "cooldown", remaining: 3 });
    expect(a.slots.E.state).toBe("ready");
  });
});
