// 見本（録画から切り出した帯 200x60、元画像の (790,980) の位置）を、1920x1080 の RGBA へ貼り戻す共通部品。
// 帯の外は 0（真っ黒）のまま。cooldown.ts は固定の欄の外を読まないので、結果は変わらないはず（tests/cooldown.test.ts で確かめる）。
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import type { CdPixels, CdSlot, CdState } from "../../src/server/cooldown.js";

export const BAND = { x: 790, y: 980, w: 200, h: 60 };
const here = dirname(fileURLToPath(import.meta.url));
export const COOLDOWN_DIR = join(here, "..", "..", "evidence", "cooldown");
export const SAMPLES_DIR = join(COOLDOWN_DIR, "samples");
export const LABELS_PATH = join(COOLDOWN_DIR, "labels.json");

export function bandToPixels(file: string, fill: [number, number, number] = [0, 0, 0]): CdPixels {
  const png = PNG.sync.read(readFileSync(join(SAMPLES_DIR, file)));
  const W = 1920, H = 1080;
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = 255; }
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    const si = (y * png.width + x) * 4, di = ((BAND.y + y) * W + BAND.x + x) * 4;
    data[di] = png.data[si]; data[di + 1] = png.data[si + 1]; data[di + 2] = png.data[si + 2]; data[di + 3] = 255;
  }
  return { width: W, height: H, data };
}

export function sampleFiles(): string[] { return readdirSync(SAMPLES_DIR).filter((f) => f.endsWith(".png")).sort(); }

export interface Expect { state: CdState; remaining: number | null; split?: "train" | "test"; note?: string }
export interface SampleLabel { slots: Partial<Record<CdSlot, Expect>> }
export type Labels = Record<string, SampleLabel>;
export function loadLabels(): Labels { return JSON.parse(readFileSync(LABELS_PATH, "utf8")); }

/** 残り秒を、ゲームの表記（NumericCooldownFormat=2）の文字列へ */
export function fmtCooldown(sec: number): string {
  if (sec < 1) return sec.toFixed(1);
  if (sec >= 60) return `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, "0")}`;
  return String(Math.round(sec));
}
