// verify:* の run.json を同じ形で書く（v5「実装係のハーネスと受け渡す証拠」）。
// 版（コミット・未コミットの有無）・構成ID・環境の版・入力種別・実行コマンド・証拠ファイルの hash と観察時刻を残す。
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ROOT } from "../src/server/paths.js";

export type InputType = "synthetic-tone" | "fixture" | "synthetic-pattern" | "real-game-capture" | "real-receiver" | "none";
export type Check = { id: string; status: "pass" | "fail" | "unverified"; detail: any };

const sh = (cmd: string, args: string[]) => { try { return execFileSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
export const sha256File = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

export function build() {
  const dirty = sh("git", ["status", "--porcelain", "--untracked-files=no"]);
  return { commit: sh("git", ["rev-parse", "HEAD"]), dirty: dirty == null ? null : dirty.length > 0 };
}

/** 構成ID: 表示と判定に効くファイルの hash をまとめたもの。同じIDなら同じ構成で測った。 */
export function configId(extra: string[] = []): { id: string; files: Record<string, string> } {
  const files = ["overlay/hud.js", "overlay/hud.css", "overlay/index.html", "src/server/model.ts", "src/server/director.ts", "src/server/fixture.ts", "scripts/obs-setup.ts", ...extra];
  const map: Record<string, string> = {};
  for (const f of files) { const p = join(ROOT, f); if (existsSync(p)) map[f.replace(/\\/g, "/")] = sha256File(p).slice(0, 16); }
  return { id: createHash("sha256").update(JSON.stringify(map)).digest("hex").slice(0, 16), files: map };
}

export function env(extra: Record<string, any> = {}) {
  return { node: process.version, platform: `${process.platform} ${process.arch}`, ffmpeg: sh("ffmpeg", ["-version"])?.split("\n")[0] ?? null, ...extra };
}

export function evidence(paths: string[]) {
  return paths.filter((p) => p && existsSync(p)).map((p) => {
    const st = statSync(p);
    return { file: relative(ROOT, p).replace(/\\/g, "/"), bytes: st.size, sha256: st.isFile() ? sha256File(p) : null, observedAt: st.mtime.toISOString() };
  });
}

export function writeRun(outDir: string, o: { kind: string; runId: string; exit: number; inputType: InputType; checks: Check[]; evidence?: string[]; env?: Record<string, any>; extra?: Record<string, any>; configExtra?: string[] }) {
  const doc = {
    kind: o.kind, runId: o.runId, exit: o.exit, at: new Date().toISOString(),
    build: build(), config: configId(o.configExtra), env: env(o.env), inputType: o.inputType,
    command: process.argv.slice(1).map((a) => a.replace(/\\/g, "/").replace(ROOT.replace(/\\/g, "/") + "/", "")).join(" "),
    evidence: evidence(o.evidence ?? []), ...o.extra, checks: o.checks,
  };
  writeFileSync(join(outDir, "run.json"), JSON.stringify(doc, null, 1));
  return doc;
}
