// Discord を別端末で受けた映像（その端末で録画したファイル）を読み、番号セルから固有フレーム数を数える。
// 合格: 1920x1080、連続した60秒窓3つがそれぞれ固有3564/3600以上。終了コード 0 合格 / 1 失敗 / 2 未検証（ファイルなし）。
// 使い方: npm run verify:receiver -- <受信側で録画した動画> [--start=秒]
// 送る側: OBS の「検証 テストパターン」を Program に出し、ウィンドウ プロジェクターを Discord の Go Live で共有する（共有の開始は本人）。
// 数えないもの: 送る側の OBS の録画（受信ではない）、縮小して読めたフレーム（1920x1080 でなければ失敗）、重複フレーム（固有番号だけ数える）。
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "../src/server/paths.js";
import { decode, probe } from "./framecode.js";
import { writeRun, sha256File } from "./runlog.js";
import { readFileSync } from "node:fs";
import { PATTERN_FILE } from "./obs-setup.js";

const stamp = () => { const d = new Date(); const p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
const runId = `receiver-${stamp()}`;
const outDir = join(ROOT, "evidence", "runs", runId);
// v5 の書式 `-- --run evidence/runs/<id>/run.json <受信録画>` と `--run=<path>` の両方を受ける。--run は送る側（verify:obs）の記録
const argv = process.argv.slice(2);
const runIdx = argv.indexOf("--run");
const senderRun = runIdx >= 0 ? argv[runIdx + 1] : argv.find((a) => a.startsWith("--run="))?.split("=").slice(1).join("=");
const file = argv.find((a, i) => !a.startsWith("--") && !(runIdx >= 0 && i === runIdx + 1));
const startSec = Number(process.argv.find((a) => a.startsWith("--start="))?.split("=")[1] ?? 0);
const NEED = 3564, WIN = 60, WINDOWS = 3;

type Check = { id: string; status: "pass" | "fail" | "unverified"; detail: any };
const checks: Check[] = [];
const add = (id: string, ok: boolean | null, detail: any) => checks.push({ id, status: ok == null ? "unverified" : ok ? "pass" : "fail", detail });

async function main(): Promise<0 | 1 | 2> {
  if (!file || !existsSync(file)) {
    add("receiver.capture-file", null, "受信側の録画ファイルがない。別端末で Discord の配信を 3分以上録画し、そのファイルを渡す");
    return 2;
  }
  if (senderRun && existsSync(senderRun)) {
    const s = JSON.parse(readFileSync(senderRun, "utf8"));
    const pat = (s.evidence ?? []).find((e: any) => String(e.file).endsWith(".mp4") && String(e.file).includes("testpattern"));
    const same = pat && existsSync(PATTERN_FILE) ? pat.sha256 === sha256File(PATTERN_FILE) : null;
    add("receiver.sender-run-linked", s.kind !== "verify:obs" || same === false || s.exit === 1 ? false : same == null ? null : true, { senderRunId: s.runId, senderCommit: s.build?.commit, senderExit: s.exit, samePattern: same });
  } else add("receiver.sender-run-linked", null, senderRun ? `送る側の記録がない: ${senderRun}` : "送る側の verify:obs の run.json（--run）が未指定");
  // 送る側の録画やテストパターンの原本を渡されたら、受信の証拠に数えない
  const abs = resolve(file);
  const fromSender = /[\\/]evidence[\\/]obs-rec[\\/]/i.test(abs) || (existsSync(PATTERN_FILE) && sha256File(abs) === sha256File(PATTERN_FILE));
  add("receiver.not-sender-material", !fromSender, { file: abs, fromSender });
  const info = probe(resolve(file));
  add("receiver.resolution-1920x1080", info.width === 1920 && info.height === 1080, info);
  add("receiver.duration-covers-3-windows", info.durationSec - startSec >= WIN * WINDOWS, { durationSec: info.durationSec, needSec: WIN * WINDOWS + startSec });
  const dec = await decode(resolve(file), { windowSec: WIN, startSec, maxSec: WIN * WINDOWS });
  const full = dec.windows.filter((w) => w.frames > 0).slice(0, WINDOWS);
  // 受信映像が 60fps より低い公称値だと窓の区切りがずれるので、公称 fps も残す
  for (const w of full) add(`receiver.window-${w.index + 1}.distinct>=${NEED}`, w.distinct >= NEED, { ...w, nominalFps: info.fps });
  if (full.length < WINDOWS) add("receiver.three-windows", false, { got: full.length });
  // 番号が増え続けていること（止まった画の繰り返しを合格にしない）
  const span = full.map((w) => (w.maxN != null && w.minN != null ? w.maxN - w.minN : 0));
  add("receiver.frames-advance", span.every((s) => s >= NEED - 1), { span });
  if (checks.some((c) => c.status === "fail")) return 1;
  if (checks.some((c) => c.status === "unverified")) return 2;
  return 0;
}

const code = await main();
mkdirSync(outDir, { recursive: true });
writeRun(outDir, { kind: "verify:receiver", runId, exit: code, inputType: file ? "real-receiver" : "none", checks, evidence: file ? [resolve(file)] : [], extra: { senderRun: senderRun ?? null, note: "受信端末で録画したファイルだけを数える。送る側の録画は受信の合格に数えない" } });
for (const c of checks) console.log(`${c.status.padEnd(10)} ${c.id}  ${JSON.stringify(c.detail).slice(0, 160)}`);
console.log(`exit ${code}  →  ${join(outDir, "run.json")}`);
process.exit(code);
