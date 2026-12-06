// 本人の元の OBS 設定へ戻し、実際に元の構成で起動することを確かめる。
// 1) OBS が閉じていることを確認 2) 保護対象を控えと比べ、違うものを控えから戻す（上書き前は backup/replaced-* に控える）
// 3) 引数なしで起動し、プロファイル「Untitled」・コレクション「Untitled」が読み込まれたことを WebSocket で確認 4) 閉じる
// 5) 閉じたときに書き直されたものを再び比べて戻す 6) 最終の一致を記録
// 使い方: npm run obs:restore [-- --from=original|prerun]   既定は直前の実行前の控え（なければ元の控え）
import { readdirSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/server/paths.js";
import { ORIGINAL, compareProtected, latestBackup, obsPids, sentinelFiles, stamp } from "./obs-common.js";
import { restoreProtected, confirmOriginalLoads } from "./obs-setup.js";

// 既定は本人の元の控え（ORIGINAL.txt で固定）。直前の控え（prerun）は、元と違う状態を写していることがあるので明示したときだけ使う
export function restoreSource(from: "original" | "prerun" = "original"): string {
  if (from === "original") return latestBackup();
  const dir = join(ROOT, "backup");
  const pre = readdirSync(dir).filter((d) => d.startsWith("prerun-") && existsSync(join(dir, d, "SHA256SUMS"))).sort();
  return pre.length ? join(dir, pre[pre.length - 1]) : latestBackup();
}

export async function restoreFlow(src: string): Promise<{ code: 0 | 1 | 2; log: Record<string, any> }> {
  const log: Record<string, any> = { source: src, startedAt: new Date().toISOString() };
  if (obsPids().length) { log.blocked = "OBS が起動中。閉じてから戻す。"; return { code: 2, log }; }
  log.restored1 = restoreProtected(src);
  try {
    log.relaunch = await confirmOriginalLoads();
  } catch (e: any) { log.relaunchError = String(e?.message ?? e); }
  log.restored2 = obsPids().length ? "skipped (OBS still running)" : restoreProtected(src);
  log.final = compareProtected(src).map((x) => ({ file: x.file, same: x.same }));
  log.finalVsOriginal = compareProtected(latestBackup()).map((x) => ({ file: x.file, same: x.same }));
  log.obsRunning = obsPids().length > 0;
  log.sentinel = sentinelFiles();
  const ok = log.relaunch?.profile === ORIGINAL.profile && log.relaunch?.collection === ORIGINAL.collection
    && log.relaunch?.closed !== "still-running" && (log.final as any[]).every((x) => x.same) && !log.obsRunning && log.sentinel.length === 0;
  return { code: ok ? 0 : 1, log };
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/obs-restore.ts")) {
  const from = process.argv.find((a) => a.startsWith("--from="))?.split("=")[1] === "original" ? "original" : "prerun";
  const { code, log } = await restoreFlow(restoreSource(from));
  const dir = join(ROOT, "evidence", "runs", `obs-restore-${stamp()}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), JSON.stringify({ kind: "obs-restore", exit: code, ...log }, null, 1));
  console.log(JSON.stringify({ exit: code, ...log }, null, 1));
  process.exit(code);
}
