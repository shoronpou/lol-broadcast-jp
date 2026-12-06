import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTasklistCsv, probeObsProcess } from "../src/server/obsproc.js";
import { FakeProcessList } from "../scripts/autopilot-fakes.js";

describe("obsproc: OBS のプロセス確認（3値）", () => {
  it("tasklist /FO CSV の行から、イメージ名が一致するものだけを見つける（部分一致・他のプロセスは数えない）", () => {
    expect(parseTasklistCsv('"obs64.exe","45272","Console","1","700,000 K"\r\n', "obs64.exe")).toBe(true);
    expect(parseTasklistCsv('"OBS64.EXE","1","Console","1","1 K"', "obs64.exe")).toBe(true);
    expect(parseTasklistCsv('"obs-ffmpeg-mux.exe","1","Console","1","1 K"', "obs64.exe")).toBe(false);
    expect(parseTasklistCsv("INFO: 指定された条件に一致するタスクは実行されていません。\r\n", "obs64.exe")).toBe(false);
    expect(parseTasklistCsv("INFO: obs64.exe という文字を含むだけの行", "obs64.exe")).toBe(false);
    expect(parseTasklistCsv("", "obs64.exe")).toBe(false);
  });

  it("running / absent / unknown を分ける。失敗・時間切れは「無い」と数えない", async () => {
    const p = new FakeProcessList(null, ["obs64.exe"]);
    expect(await probeObsProcess({ exec: p.exec })).toBe("running");
    p.remove("obs64.exe");
    expect(await probeObsProcess({ exec: p.exec })).toBe("absent");
    p.failing = true;
    expect(await probeObsProcess({ exec: p.exec })).toBe("unknown");
  });

  it("一度の失敗は読み直す（2回目で読めれば結果を返す）。窓を出さない（windowsHide）", async () => {
    let n = 0; const seen: any[] = [];
    const exec = ((_f: string, _a: string[], o: any, cb: any) => { seen.push(o); n++; n === 1 ? cb(new Error("timeout"), "") : cb(null, '"obs64.exe","1","Console","1","1 K"\r\n'); }) as any;
    expect(await probeObsProcess({ exec })).toBe("running");
    expect(n).toBe(2);
    expect(seen.every((o) => o.windowsHide === true && o.timeout >= 10_000)).toBe(true);
  });

  it("tasklist が読めなくても、自分が起動した PID が生きていれば running（Node だけの別経路）。死んでいれば unknown", async () => {
    const p = new FakeProcessList(); p.failing = true;
    expect(await probeObsProcess({ exec: p.exec, pid: 4242, alive: (pid) => pid === 4242 })).toBe("running");
    expect(await probeObsProcess({ exec: p.exec, pid: 4242, alive: () => false })).toBe("unknown");
    expect(await probeObsProcess({ exec: p.exec, pid: null })).toBe("unknown");
  });

  it("exec が例外を投げても unknown（落ちない）", async () => {
    const exec = (() => { throw new Error("spawn EPERM"); }) as any;
    expect(await probeObsProcess({ exec })).toBe("unknown");
  });

  it("LOLB_OBS_PROCESS_LIST_FILE（試験用の偽の一覧）を読む。読めなければ unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "obsproc-"));
    const f = join(dir, "list.json");
    writeFileSync(f, JSON.stringify({ names: ["node.exe", "OBS64.exe"] }));
    expect(await probeObsProcess({ env: { LOLB_OBS_PROCESS_LIST_FILE: f } as any })).toBe("running");
    writeFileSync(f, JSON.stringify(["node.exe"]));
    expect(await probeObsProcess({ env: { LOLB_OBS_PROCESS_LIST_FILE: f } as any })).toBe("absent");
    expect(await probeObsProcess({ env: { LOLB_OBS_PROCESS_LIST_FILE: join(dir, "none.json") } as any })).toBe("unknown");
  });
});
