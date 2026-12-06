// OBS の構成・起動・終了・照合の共通処理。
// 秘密（WebSocket のパスワード・配信キー）は実行時にファイルから読むだけで、表示・保存・ログ出力しない。
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { OBSWebSocket } from "obs-websocket-js";
import { ROOT } from "../src/server/paths.js";

export const OBS_DIR = join(process.env.APPDATA ?? "", "obs-studio");
export const OBS_BIN_DIR = "C:\\Program Files\\obs-studio\\bin\\64bit";
export const OBS_EXE = join(OBS_BIN_DIR, "obs64.exe");
export const LOL_NAME = "LoL JP Broadcast";
/** OBS を元の構成へ戻すときの行き先（既定は OBS の新規プロファイル名 Untitled）。環境変数で替えられる */
export const ORIGINAL = { profile: process.env.LOLB_ORIGINAL_PROFILE ?? "Untitled", collection: process.env.LOLB_ORIGINAL_COLLECTION ?? "Untitled" };

/** 本人の元の構成として、変わってはいけないファイル（相対パスは OBS_DIR 基準）。 */
export const PROTECTED = ["user.ini", "global.ini", `basic/profiles/${ORIGINAL.profile}/basic.ini`, `basic/profiles/${ORIGINAL.profile}/service.json`, `basic/profiles/${ORIGINAL.profile}/streamEncoder.json`, `basic/scenes/${ORIGINAL.collection}.json`,
  // 起動確認で OBS が書き直す控え（.bak）も、元の内容へ戻す対象にする
  `basic/scenes/${ORIGINAL.collection}.json.bak`];

export function sha256File(p: string): string | null {
  return existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null;
}

/** 本人の元の OBS 設定の控え。最初に取ったものに固定する（backup/ORIGINAL.txt）。後から取り直した控えを基準にしない。 */
export function latestBackup(): string {
  const dir = join(ROOT, "backup");
  const pin = join(dir, "ORIGINAL.txt");
  if (!existsSync(pin)) throw new Error("backup/ORIGINAL.txt がありません（元の設定の控えを固定していない）");
  const d = join(dir, readFileSync(pin, "utf8").trim());
  if (!existsSync(join(d, "SHA256SUMS"))) throw new Error(`元の控えが見つかりません: ${d}`);
  return d;
}
export const originalBackup = latestBackup;

export function stamp(): string {
  const d = new Date(); const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 前回の異常終了の印。残っていると次の起動で「セーフモード」確認が出て、本人の画面に出る。 */
export function sentinelFiles(): string[] {
  const d = join(OBS_DIR, ".sentinel");
  return existsSync(d) ? readdirSync(d) : [];
}

/** 保護対象の現在のハッシュとバックアップのハッシュを比べる。 */
export function compareProtected(backupDir: string): { file: string; now: string | null; backup: string | null; same: boolean }[] {
  const map: Record<string, string> = { "user.ini": "user.ini", "global.ini": "global.ini" };
  return PROTECTED.map((rel) => {
    const b = join(backupDir, map[rel] ?? rel);
    const now = sha256File(join(OBS_DIR, rel));
    const backup = sha256File(b);
    return { file: rel, now, backup, same: now != null && now === backup };
  });
}

export function obsPids(): number[] {
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq obs64.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" });
    return out.split(/\r?\n/).map((l) => l.split('","')).filter((c) => c[0]?.includes("obs64.exe")).map((c) => Number(c[1]));
  } catch { return []; }
}

function wsConfig(): { port: number; password: string | undefined } {
  const p = join(OBS_DIR, "plugin_config", "obs-websocket", "config.json");
  const c = JSON.parse(readFileSync(p, "utf8"));
  if (c.server_enabled === false) throw new Error("OBS WebSocket が無効です");
  return { port: Number(c.server_port ?? 4455), password: c.auth_required ? String(c.server_password) : undefined };
}

export async function connect(retryMs = 30_000, eventSubscriptions?: number): Promise<OBSWebSocket> {
  const { port, password } = wsConfig();
  const obs = new OBSWebSocket();
  const until = Date.now() + retryMs;
  for (;;) {
    try {
      await obs.connect(`ws://127.0.0.1:${port}`, password, eventSubscriptions != null ? { eventSubscriptions } : undefined);
      // 1つの要求が返らなくても全体が止まらないよう、要求ごとに期限を付ける（SetVideoSettings で UI が止まった実例あり）
      const raw = obs.call.bind(obs);
      const once = (req: any, data?: any) => Promise.race([raw(req, data), new Promise((_, rej) => setTimeout(() => rej(new Error(`OBS 要求 ${req} が15秒で返らない`)), 15_000))]);
      // 起動直後は「not ready」（コード207）が返る。準備ができるまで最大60秒やり直す。
      (obs as any).call = async (req: any, data?: any) => {
        const until2 = Date.now() + 60_000;
        for (;;) {
          try { return await once(req, data); }
          catch (e: any) {
            if (!/not ready/i.test(String(e?.message)) || Date.now() > until2) throw e;
            await new Promise((r) => setTimeout(r, 1000));
          }
        }
      };
      return obs;
    }
    catch (e) {
      if (Date.now() > until) throw new Error("OBS WebSocket に接続できません");
      await new Promise((r) => setTimeout(r, 800));
    }
  }
}

export function launchObs(args: string[]): number {
  const child = spawn(OBS_EXE, args, { cwd: OBS_BIN_DIR, detached: true, stdio: "ignore" });
  child.unref();
  return child.pid ?? -1;
}

/**
 * 対象 PID だけを通常の手順で閉じる。この PC の OBS 32.1.2 は保存と後片付けの最後（Freeing OBS context data）の後に
 * プロセスが残ることがある（本人の 11/1 のログも同じ最終行）。異常終了の印が消えていれば保存は終わっているので、そのときだけ残ったプロセスを終わらせる。
 */
export async function closeObs(pid: number, timeoutMs = 60_000): Promise<"exited" | "ended-after-clean-shutdown" | "still-running"> {
  // トレイに隠れた OBS は WM_CLOSE を無視する（2026-11-20 実測）。最小化表示（前面に出さない）にしてから閉じる。
  try { execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "scripts", "obs-close.ps1"), "-ProcessId", String(pid)], { stdio: "ignore", timeout: 20_000 }); } catch {}
  const until = Date.now() + timeoutMs;
  let cleanSince = 0;
  while (Date.now() < until) {
    if (!obsPids().includes(pid)) return "exited";
    if (sentinelFiles().length === 0) {
      cleanSince ||= Date.now();
      if (Date.now() - cleanSince > 15_000) {
        try { execFileSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore" }); } catch {}
        await new Promise((r) => setTimeout(r, 1500));
        return obsPids().includes(pid) ? "still-running" : "ended-after-clean-shutdown";
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return "still-running";
}

export function mtime(p: string): number | null { try { return statSync(p).mtimeMs; } catch { return null; } }

/** 証拠・ログに秘密の値が出ていないかを調べる（値そのものは出さない）。 */
export function secretLeakCheck(paths: string[]): { checked: number; found: string[] } {
  const { password } = wsConfig();
  const found: string[] = []; let checked = 0;
  if (!password) return { checked, found };
  const walk = (p: string) => {
    if (!existsSync(p)) return;
    const st = statSync(p);
    if (st.isDirectory()) { for (const n of readdirSync(p)) if (n !== "node_modules" && n !== ".git") walk(join(p, n)); return; }
    if (st.size > 20_000_000 || /\.(png|jpg|mp4|mkv|ttf|webm)$/i.test(p)) return;
    checked++;
    if (readFileSync(p).includes(password)) found.push(p);
  };
  paths.forEach(walk);
  return { checked, found };
}
