// OBS のプロジェクター（Discord の Go Live で共有するウィンドウ）が、今開いているかを調べる。読むだけ。
// Discord は「ウィンドウ共有＋アプリ音声」で OBS のプロセスの音を拾う。共有先に OBS のウィンドウが無いと、実況の声は友達へ届かない。
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "./paths.js";

export interface ObsWindow { title: string; visible?: boolean }

/** OBS のプロジェクターのウィンドウ名。日本語は「プロジェクター - プレビュー」「プロジェクター - シーン: …」、英語は「Projector - …」（OBS 32 の ja-JP.ini・en-US.ini の Projector.Title） */
export const isProjectorTitle = (title: string) => /^(プロジェクター|projector)/i.test(title.trim());

/**
 * obs64.exe のトップレベルウィンドウ一覧。読めなければ null（「開いていない」と取り違えて二重に開かないため、空の一覧と区別する）。
 * LOLB_OBS_WINDOWS_FILE があれば、その JSON（[{"title": "..."}]）を読む（試験用。無ければ空の一覧）。
 * 偽の OBS へ向けた試験（LOLB_AUTOPILOT_FIXTURE=1 かつ LOLB_OBS_WS_CONFIG）では、本物の OBS のウィンドウを見ないよう null。本番は LOLB_OBS_WS_CONFIG が付いていても止めない。
 */
export async function listObsWindows(env: NodeJS.ProcessEnv = process.env): Promise<ObsWindow[] | null> {
  if (env.LOLB_OBS_WINDOWS_FILE) {
    try { return JSON.parse((await readFile(env.LOLB_OBS_WINDOWS_FILE, "utf8")).replace(/^﻿/, "")) as ObsWindow[]; }
    catch (e: any) { return e?.code === "ENOENT" ? [] : null; }
  }
  if (env.LOLB_AUTOPILOT_FIXTURE === "1" && env.LOLB_OBS_WS_CONFIG) return null; // 偽の OBS へ向けた試験（本番は LOLB_AUTOPILOT_FIXTURE を持たない）
  if (process.platform !== "win32") return null;
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "tools", "obs_windows.ps1")],
      { timeout: 12_000, windowsHide: true, encoding: "buffer", maxBuffer: 1 << 20 }, (err, stdout) => {
        if (err) { resolve(null); return; }
        try {
          const text = Buffer.from(stdout).toString("utf8").replace(/^﻿/, "").trim();
          const list = JSON.parse(text || "[]");
          resolve(Array.isArray(list) ? list.map((w: any) => ({ title: String(w.title ?? ""), visible: w.visible === true })) : null);
        } catch { resolve(null); }
      });
  });
}
