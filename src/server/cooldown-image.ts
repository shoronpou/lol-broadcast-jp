// OBS の GetSourceScreenshot の応答（base64。data: 接頭辞つきでもよい）を、RGBA の画素へ戻す。
// 既定は BMP（無圧縮・24bit）。PNG は OBS 側の圧縮が絵の複雑さで重くなり（実測 p95 約1秒・実戦では約2秒）、BMP は圧縮が無く、取得も復号も軽い。
// 形式は要求した形式ではなく、中身の先頭（PNG の署名・"BM"）で見分ける（旧い OBS・偽の OBS が PNG を返しても読める）。
import { PNG } from "pngjs";

export interface DecodedPixels { width: number; height: number; data: Buffer }
export type ShotFormat = "bmp" | "png";

/** "data:image/xxx;base64," の接頭辞を外して Buffer にする（どの形式の接頭辞でも外す） */
export function shotToBuffer(b64: string): Buffer {
  const i = b64.startsWith("data:") ? b64.indexOf(",") : -1;
  return Buffer.from(i >= 0 ? b64.slice(i + 1) : b64, "base64");
}

export function sniffFormat(buf: Uint8Array): ShotFormat | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "bmp";
  return null;
}

/** BMP（BITMAPINFOHEADER・無圧縮・24/32bit・上下どちらの向きも）を RGBA にする。それ以外は例外（黙って誤読しない） */
export function decodeBmp(buf: Buffer): DecodedPixels {
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) throw new Error("BMP ではない");
  const off = buf.readUInt32LE(10), hdr = buf.readUInt32LE(14);
  if (hdr < 40) throw new Error(`BMP のヘッダが未対応（${hdr}）`);
  const w = buf.readInt32LE(18), h0 = buf.readInt32LE(22), bpp = buf.readUInt16LE(28), comp = buf.readUInt32LE(30);
  if (comp !== 0) throw new Error(`BMP の圧縮が未対応（${comp}）`);
  if (bpp !== 24 && bpp !== 32) throw new Error(`BMP の bit 数が未対応（${bpp}）`);
  const h = Math.abs(h0), topDown = h0 < 0;
  if (w <= 0 || h <= 0 || w > 8192 || h > 8192) throw new Error(`BMP の大きさが不正（${w}x${h}）`);
  const bytes = bpp / 8, stride = Math.ceil((w * bpp) / 32) * 4;
  if (off + stride * h > buf.length) throw new Error("BMP が途中で切れている");
  const out = Buffer.allocUnsafe(w * h * 4);
  for (let y = 0; y < h; y++) {
    let s = off + (topDown ? y : h - 1 - y) * stride, d = y * w * 4;
    for (let x = 0; x < w; x++, s += bytes, d += 4) { out[d] = buf[s + 2]; out[d + 1] = buf[s + 1]; out[d + 2] = buf[s]; out[d + 3] = 255; }
  }
  return { width: w, height: h, data: out };
}

/** OBS の応答（base64）→ 画素。BMP でも PNG でも読む */
export function decodeShot(b64: string): DecodedPixels {
  const buf = shotToBuffer(b64);
  const f = sniffFormat(buf);
  if (f === "bmp") return decodeBmp(buf);
  if (f === "png") { const p = PNG.sync.read(buf); return { width: p.width, height: p.height, data: p.data }; }
  throw new Error("画像の形式が分からない（BMP でも PNG でもない）");
}

/** 24bit・下から上の BMP を作る（OBS＝Qt が出す形と同じ。検査と偽の OBS 用） */
export function encodeBmp(px: { width: number; height: number; data: Uint8Array | Buffer }): Buffer {
  const { width: w, height: h } = px, stride = Math.ceil((w * 24) / 32) * 4, size = 54 + stride * h;
  const b = Buffer.alloc(size);
  b.write("BM", 0, "latin1"); b.writeUInt32LE(size, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28); b.writeUInt32LE(stride * h, 34);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = (y * w + x) * 4, d = 54 + (h - 1 - y) * stride + x * 3;
    b[d] = px.data[s + 2]; b[d + 1] = px.data[s + 1]; b[d + 2] = px.data[s];
  }
  return b;
}
