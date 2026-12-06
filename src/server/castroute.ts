// CASTER と BGM は OBS の音声ミキサーへ。Discord 用のモニターは実際に適用された VB-CABLE だけ許す。
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type OBSWebSocket from "obs-websocket-js";
import { ROOT } from "./paths.js";

export const LOL_PROFILE = "LoL JP Broadcast";
export const CAST_MONITOR_OFF = "OBS_MONITORING_TYPE_NONE";
export const CAST_MONITOR_AND_OUTPUT = "OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT";

const execute = promisify(execFile);
const idPattern = /^\{0\.0\.0\.00000000\}\.\{[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\}$/i;
interface VirtualCable {
  renderId: string;
  captureId: string;
  name: string;
  listen: boolean | null;
}

/** 参照だけ行う。Windows の実デバイスと「このデバイスを聴く」の状態を確認する。 */
export async function readDiscordCable(): Promise<VirtualCable | null> {
  if (process.platform !== "win32") return null;
  try {
    const { stdout } = await execute("py", ["-3", "-I", join(ROOT, "tools", "default_render.py"), "--cable"],
      { timeout: 1300, windowsHide: true });
    const cable = JSON.parse(stdout) as VirtualCable | null;
    return cable && idPattern.test(cable.renderId) && typeof cable.name === "string" ? cable : null;
  } catch { return null; }
}

/** 設定ファイルではなく、OBS が実際に適用したモニター先の記録を読む。 */
export async function appliedMonitorId(): Promise<string | null> {
  try {
    const dir = join(process.env.APPDATA ?? "", "obs-studio", "logs");
    const current = (await readdir(dir)).filter((name) => /^\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.txt$/.test(name)).sort().at(-1);
    if (!current) return null;
    const log = await readFile(join(dir, current), "utf8");
    const device = [...log.matchAll(/Audio monitoring device:\r?\n[^\r\n]*\bname: [^\r\n]*\r?\n[^\r\n]*\bid: (\S+)/g)].at(-1);
    return device?.[1].toLowerCase() ?? null;
  } catch { return null; }
}

/**
 * OBS を起動する前に（OBS が閉じている間だけ呼ぶ）、LoL 用プロファイルのモニター先を今の VB-CABLE の ID へ合わせる。
 * VB-CABLE を入れ直すと ID が変わり、古い ID のままだと安全の門番が声を止め続ける（11/25 の実戦で実況が全部止まった）。
 * 書き換えるのは、今のモニター先の名前が VB-CABLE の「CABLE Input」のときだけ。元の ini は隣に控えを残す。
 */
export async function syncMonitorToCable(iniPath = join(process.env.APPDATA ?? "", "obs-studio", "basic", "profiles", LOL_PROFILE, "basic.ini")): Promise<string> {
  const { writeFile, copyFile } = await import("node:fs/promises");
  let ini: string;
  try { ini = await readFile(iniPath, "utf8"); } catch { return "プロファイルの ini が読めない"; }
  const name = /^MonitoringDeviceName=(.*)$/m.exec(ini)?.[1]?.trim() ?? "";
  const id = /^MonitoringDeviceId=(.*)$/m.exec(ini)?.[1]?.trim() ?? "";
  if (!/^CABLE Input \(VB-Audio Virtual Cable\)$/.test(name)) return "モニター先が VB-CABLE ではないので触らない";
  const cable = await readDiscordCable();
  if (!cable) return "VB-CABLE を確かめられない";
  if (cable.renderId.toLowerCase() === id.toLowerCase()) return "一致";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 15);
  await copyFile(iniPath, `${iniPath}.${stamp}.bak`);
  await writeFile(iniPath, ini.replace(/^MonitoringDeviceId=.*$/m, `MonitoringDeviceId=${cable.renderId}`), "utf8");
  return `モニター先の ID を今の VB-CABLE へ更新した`;
}

export type RouteState ="ok" | "blocked" | "unknown" | "test";
export interface CastRoute {
  state: RouteState;
  why: string;
  profile: string | null;
  monitorName: string | null;
  checkedAt: string;
}

interface RouteFacts {
  profile: string | null;
  collection: string | null;
  sources: { browserAudio: boolean; monitoring: string; mixTrack: boolean }[];
  configuredMonitorId?: string | null;
  appliedMonitorId?: string | null;
  cable?: VirtualCable | null;
}

export function judgeRoute(facts: RouteFacts | null): CastRoute {
  const base = { profile: facts?.profile ?? null, monitorName: null, checkedAt: new Date().toISOString() };
  if (process.env.LOLB_CAST_ROUTE === "test") return { ...base, state: "test", why: "検証用の再生経路" };
  if (!facts) return { ...base, state: "unknown", why: "OBS の音声設定を確認できるまで声を止めています" };
  if (facts.profile !== LOL_PROFILE || facts.collection !== LOL_PROFILE) {
    return { ...base, state: "blocked", why: "OBS で LoL JP Broadcast のプロファイルとシーンコレクションを選んでください" };
  }
  if (facts.sources.length !== 2 || facts.sources.some((s) => !s.browserAudio || !s.mixTrack)) {
    return { ...base, state: "blocked", why: "OBS の CASTER と BGM に OBS 音声制御とトラック 1 が必要です" };
  }
  if (facts.sources.every((s) => s.monitoring === CAST_MONITOR_OFF)) {
    return { ...base, state: "ok", why: "OBS の配信・録画向け。スピーカーへのモニター出力はオフ" };
  }
  const cableId = facts.cable?.renderId.toLowerCase();
  if (cableId && facts.cable?.listen === false && cableId === facts.configuredMonitorId?.toLowerCase() &&
      cableId === facts.appliedMonitorId?.toLowerCase() &&
      facts.sources.every((s) => s.monitoring === CAST_MONITOR_OFF || s.monitoring === CAST_MONITOR_AND_OUTPUT)) {
    return { ...base, state: "ok", monitorName: facts.cable.name, why: "OBS の配信・録画と Discord 向けの仮想音声出力" };
  }
  return { ...base, state: "blocked", why: "OBS のモニター先が安全な VB-CABLE だと確認できるまで声を止めています" };
}

export async function readCastRoute(obs: Pick<OBSWebSocket, "call">): Promise<CastRoute> {
  try {
    const [{ currentProfileName: profile }, { currentSceneCollectionName: collection }] = await Promise.all([
      obs.call("GetProfileList"), obs.call("GetSceneCollectionList"),
    ]);
    const sources = profile === LOL_PROFILE && collection === LOL_PROFILE ? await Promise.all(["CASTER", "BGM"].map(async (inputName) => {
      const [input, monitoring, tracks] = await Promise.all([
        obs.call("GetInputSettings", { inputName }),
        obs.call("GetInputAudioMonitorType", { inputName }),
        obs.call("GetInputAudioTracks", { inputName }),
      ]);
      return { browserAudio: input.inputKind === "browser_source" && input.inputSettings.reroute_audio === true,
        monitoring: monitoring.monitorType, mixTrack: tracks.inputAudioTracks["1"] === true };
    })) : [];
    const facts: RouteFacts = { profile, collection, sources };
    if (sources.some((source) => source.monitoring === CAST_MONITOR_AND_OUTPUT)) {
      const [configured, applied, cable] = await Promise.all([
        obs.call("GetProfileParameter", { parameterCategory: "Audio", parameterName: "MonitoringDeviceId" }),
        appliedMonitorId(), readDiscordCable(),
      ]);
      facts.configuredMonitorId = configured.parameterValue;
      facts.appliedMonitorId = applied;
      facts.cable = cable;
    }
    return judgeRoute(facts);
  } catch {
    return judgeRoute(null);
  }
}
