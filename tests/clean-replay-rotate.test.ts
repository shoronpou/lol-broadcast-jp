// ゲーム映像だけのリプレイの整理: 試合ごとのフォルダ・古い試合は .trash/ へ移す（消さない）・今の試合には触れない。
import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CleanReplay } from "../src/server/clean-replay.js";

function mkGame(dir: string, name: string, ageMin: number) {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "a.mkv"), "x");
  const t = new Date(Date.now() - ageMin * 60_000);
  utimesSync(d, t, t);
  return d;
}

describe("CleanReplay.rotate", () => {
  it("新しい3試合を残し、古い試合と直下の古いファイルを .trash へ移す", () => {
    const dir = mkdtempSync(join(tmpdir(), "clean-rot-"));
    writeFileSync(join(dir, "2026-11-26 11-17-04.mkv"), "old");
    const t = new Date(Date.now() - 500 * 60_000); utimesSync(join(dir, "2026-11-26 11-17-04.mkv"), t, t);
    mkGame(dir, "20261126_120000", 300);
    mkGame(dir, "20261126_130000", 200);
    mkGame(dir, "20261126_140000", 100);
    mkGame(dir, "20261126_150000", 10);
    const c = new CleanReplay({ source: "GAME_LIVE", dir, keepGames: 3, now: () => new Date(2026, 10, 26, 16, 0, 0) });
    const moved = c.rotate();
    expect(moved.length).toBe(2);
    const left = readdirSync(dir).filter((n) => n !== ".trash").sort();
    expect(left).toEqual(["20261126_130000", "20261126_140000", "20261126_150000"]);
    const trash = readdirSync(join(dir, ".trash")).sort();
    expect(trash).toEqual(["20261126_160000_2026-11-26 11-17-04.mkv", "20261126_160000_20261126_120000"]);
    expect(existsSync(join(dir, ".trash", "20261126_160000_20261126_120000", "a.mkv"))).toBe(true); // 中身ごと移る（消さない）
  });

  it("purgeTrash はこのフォルダの .trash の中身だけを消し、試合のフォルダには触れない", () => {
    const dir = mkdtempSync(join(tmpdir(), "clean-rot-"));
    mkGame(dir, "20261126_120000", 300);
    mkGame(join(dir, ".trash"), "20261126_160000_20261126_110000", 400);
    writeFileSync(join(dir, ".trash", "20261126_160000_old.mkv"), "x");
    const c = new CleanReplay({ source: "GAME_LIVE", dir });
    expect(c.purgeTrash()).toBe(2);
    expect(readdirSync(join(dir, ".trash"))).toEqual([]);
    expect(existsSync(join(dir, "20261126_120000", "a.mkv"))).toBe(true);
  });

  it("今の試合のフォルダは数えた上で必ず残す", () => {
    const dir = mkdtempSync(join(tmpdir(), "clean-rot-"));
    mkGame(dir, "20261126_120000", 300);
    mkGame(dir, "20261126_130000", 200);
    const cur = mkGame(dir, "20261126_140000", 500); // 古い時刻でも今の試合
    const c = new CleanReplay({ source: "GAME_LIVE", dir, keepGames: 2 });
    c.gameDir = cur;
    c.rotate();
    const left = readdirSync(dir).filter((n) => n !== ".trash").sort();
    expect(left).toEqual(["20261126_130000", "20261126_140000"]);
  });

  it("試合中は試合ごとのフォルダへ保存先を向け、試合の外で閉じる", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clean-rot-"));
    const filters: any[] = [];
    const obs: any = {
      async call(req: string, data: any) {
        switch (req) {
          case "GetSourceFilterKindList": return { sourceFilterKinds: ["source_record_filter"] };
          case "GetSourceFilterList": return { filters: filters.map((f) => ({ ...f, filterSettings: { ...f.filterSettings } })) };
          case "CreateSourceFilter": filters.push({ filterName: data.filterName, filterKind: data.filterKind, filterSettings: { ...data.filterSettings }, filterEnabled: true }); return {};
          case "SetSourceFilterSettings": Object.assign(filters[0].filterSettings, data.filterSettings); return {};
          case "GetSourceFilter": return { ...filters[0] };
          case "SetSourceFilterEnabled": filters[0].filterEnabled = data.filterEnabled; return {};
        }
        return {};
      }, on() {}, off() {},
    };
    const c = new CleanReplay({ source: "GAME_LIVE", dir, now: () => new Date(2026, 10, 26, 11, 9, 0) });
    expect(await c.ensure(obs, true, 40)).toBe(true);
    expect(c.gameDir).toBe(join(dir, "20261126_110900"));
    expect(filters[0].filterSettings.path).toBe(join(dir, "20261126_110900").replace(/\\/g, "/"));
    await c.ensure(obs, true, 40);
    expect(c.gameDir).toBe(join(dir, "20261126_110900")); // 同じ試合の間は変わらない
    await c.ensure(obs, false, 40);
    expect(c.gameDir).toBeNull();
    expect(filters[0].filterEnabled).toBe(false);
  });
});
