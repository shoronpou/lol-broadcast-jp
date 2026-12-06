// OBS のプロセスがあるかを調べる（二重起動の防止。11/25 の実例: 起動に2.5分かかる OBS の最中に、
// プロセス確認が失敗して「無い」と数えられ、2つ目の OBS が起動して「OBSは既に実行中です」が出た）。
// 答えは3値: "running"（ある）／"absent"（tasklist が正常に終わり、行が無い）／"unknown"（tasklist の失敗・時間切れ。読めなかったものを「無い」と数えない）。
// 読めなかったとき（unknown）は、自分が起動した PID が生きているかも見る（Node だけで確かめられる別経路）。それでも決まらなければ unknown。
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

export type ObsProc = "running" | "absent" | "unknown";

/** tasklist /FO CSV /NH の出力から、イメージ名が name の行があるか。行の形は "obs64.exe","1234","Console","1","123,456 K" */
export function parseTasklistCsv(out: string, name: string): boolean {
  const want = name.toLowerCase();
  for (const line of String(out).split(/\r?\n/)) {
    const m = /^"([^"]*)"/.exec(line.trim());
    if (m && m[1].toLowerCase() === want) return true;
  }
  return false;
}

export type ExecFn = (file: string, args: string[], opts: { timeout: number; windowsHide: boolean }, cb: (err: Error | null, stdout: string) => void) => void;

export interface ProbeOptions {
  name?: string;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  /** 自分が起動した OBS の PID（tasklist が読めなかったときの別経路） */
  pid?: number | null;
  /** 生死を調べる関数（試験用。既定は process.kill(pid, 0)） */
  alive?: (pid: number) => boolean;
  timeoutMs?: number;
}

const defaultExec: ExecFn = (file, args, opts, cb) => { execFile(file, args, opts, (err, out) => cb(err, String(out ?? ""))); };
const defaultAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };

/**
 * OBS のプロセスの有無。
 * LOLB_OBS_PROCESS_LIST_FILE があれば、その JSON（["obs64.exe", ...] または {"names": [...]}）を一覧として読む（試験用。読めなければ unknown）。
 */
export async function probeObsProcess(o: ProbeOptions = {}): Promise<ObsProc> {
  const env = o.env ?? process.env;
  const name = o.name ?? env.LOLB_OBS_PROCESS ?? "obs64.exe";
  if (env.LOLB_OBS_PROCESS_LIST_FILE) {
    try {
      const j = JSON.parse((await readFile(env.LOLB_OBS_PROCESS_LIST_FILE, "utf8")).replace(/^﻿/, ""));
      const names: string[] = Array.isArray(j) ? j : Array.isArray(j?.names) ? j.names : [];
      return names.some((n) => String(n).toLowerCase() === name.toLowerCase()) ? "running" : "absent";
    } catch { return "unknown"; }
  }
  const exec = o.exec ?? defaultExec;
  const timeout = o.timeoutMs ?? 10_000;
  // 重いとき（OBS の起動中は CPU・ディスクが詰まる）の一時的な失敗は、もう1回だけ読み直す
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await new Promise<{ ok: boolean; out: string }>((res) => {
      try { exec("tasklist", ["/FI", `IMAGENAME eq ${name}`, "/FO", "CSV", "/NH"], { timeout, windowsHide: true }, (err, out) => res({ ok: !err, out })); }
      catch { res({ ok: false, out: "" }); }
    });
    if (r.ok) return parseTasklistCsv(r.out, name) ? "running" : "absent";
  }
  const pid = o.pid;
  if (pid && (o.alive ?? defaultAlive)(pid)) return "running";
  return "unknown";
}
