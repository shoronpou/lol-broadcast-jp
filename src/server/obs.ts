// 番組サーバーから、本人が動かしている OBS へ WebSocket でつなぐ（自動ハイライト用）。
// 接続先とパスワードは OBS 自身の設定ファイルから読み、ログ・画面には出さない。OBS が閉じていれば静かに待つ。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import OBSWebSocket, { EventSubscription } from "obs-websocket-js";

// 検証用に差し替えられる（verify:autopilot は偽の obs-websocket を指す。本物の OBS を動かさないため）
const CONFIG = process.env.LOLB_OBS_WS_CONFIG ?? join(process.env.APPDATA ?? "", "obs-studio", "plugin_config", "obs-websocket", "config.json");

export class ObsLink {
  obs: OBSWebSocket | null = null;
  lastError: string | null = null;
  private connecting = false;
  constructor(private onChange: (obs: OBSWebSocket | null) => void) {}

  async ensure(): Promise<void> {
    if (this.obs || this.connecting) return;
    this.connecting = true;
    try {
      const c = JSON.parse(readFileSync(CONFIG, "utf8"));
      if (c.server_enabled === false) throw new Error("OBS WebSocket が無効");
      const o = new OBSWebSocket();
      await o.connect(`ws://127.0.0.1:${Number(c.server_port ?? 4455)}`, c.auth_required ? String(c.server_password) : undefined,
        { eventSubscriptions: EventSubscription.Outputs | EventSubscription.Scenes | EventSubscription.MediaInputs | EventSubscription.Config | EventSubscription.Inputs | EventSubscription.Vendors });
      o.on("ConnectionClosed", () => { this.obs = null; this.onChange(null); });
      this.obs = o;
      this.lastError = null;
      this.onChange(o);
    } catch (e: any) {
      // パスワードを含む可能性のある詳細は残さない
      this.lastError = /ECONNREFUSED|connect/i.test(String(e?.message)) ? "OBS が起動していない" : String(e?.code ?? e?.message ?? e).slice(0, 80);
    } finally { this.connecting = false; }
  }
}

/**
 * 覆いの目印（overlay/index.html の #covermark・hud.css と同じ）。全画面で覆う場面（待機・戦績・実況席・紹介・ピック）だけ、
 * 1920x1080 の右下 x=1728〜1920・y=1068〜1080 に 24x12 の8マスを暗い2色で出す。0＝rgb(12)、1＝rgb(76)。
 */
export const COVER_MARK = { x: 1728, y: 1068, w: 24, h: 12, bits: [0, 1, 0, 0, 1, 1, 0, 1], lo: 12, hi: 76, tol: 14 };

/** 1920x1080 に揃えた RGBA から、目印の8マスの中心を読み、全部合えば true。明るさの割合はログ用に返す */
export function readCoverMark(px: { width: number; height: number; data: Uint8Array | Buffer }): { mark: boolean; bright: number; cells: number[] } {
  const sx = px.width / 1920, sy = px.height / 1080;
  const at = (x: number, y: number) => { const i = (Math.min(px.height - 1, Math.floor(y * sy)) * px.width + Math.min(px.width - 1, Math.floor(x * sx))) * 4; return [px.data[i], px.data[i + 1], px.data[i + 2]]; };
  const m = COVER_MARK;
  const cells: number[] = [];
  let ok = true;
  for (let k = 0; k < m.bits.length; k++) {
    // マスの中心と、その左右上下の4点（縮小のにじみに強くする）。全点が同じ色の範囲に入ること
    const cx = m.x + m.w * k + m.w / 2, cy = m.y + m.h / 2;
    const want = m.bits[k] ? m.hi : m.lo;
    let v = 0;
    for (const [dx, dy] of [[0, 0], [-5, 0], [5, 0], [0, -2], [0, 2]]) {
      const [r, g, b] = at(cx + dx, cy + dy);
      v = Math.max(v, Math.abs(r - want), Math.abs(g - want), Math.abs(b - want));
    }
    cells.push(v);
    if (v > m.tol) ok = false;
  }
  let bright = 0; const n = px.width * px.height;
  for (let i = 0; i < n; i++) { const r = px.data[i * 4], g = px.data[i * 4 + 1], b = px.data[i * 4 + 2]; if (0.2126 * r + 0.7152 * g + 0.0722 * b > 90) bright++; }
  return { mark: ok, bright: Math.round((bright / n) * 1000) / 1000, cells };
}

/**
 * 観戦を抜ける前の確認: いま Program に出ている画面が、こちらの全面の画面（待機・戦績・実況席）で覆われているか。
 * 待機画面は明るい（映像の窓・水色の帯）ため、明るさではなく、覆う場面だけが出す右下の目印を Program の画面で探す。
 * 目印が無ければ（ゲーム・ロビーが見えている、オーバーレイが外れている）「抜けないで」と返す（クライアントのロビー・名前を配信に出さない。v7）。
 */
export async function programCovered(obs: OBSWebSocket): Promise<{ covered: boolean; scene: string | null; bright: number; why: string }> {
  const { PNG } = await import("pngjs");
  const cur = await obs.call("GetCurrentProgramScene");
  const scene = (cur as any).currentProgramSceneName ?? (cur as any).sceneName ?? null;
  if (!scene) return { covered: false, scene: null, bright: 1, why: "Program のシーン名が読めない" };
  const shot = await obs.call("GetSourceScreenshot", { sourceName: scene, imageFormat: "png", imageWidth: 1920, imageHeight: 1080 });
  const b64 = String((shot as any).imageData).replace(/^data:image\/png;base64,/, "");
  const png = PNG.sync.read(Buffer.from(b64, "base64"));
  const r = readCoverMark(png);
  return { covered: r.mark, scene, bright: r.bright, why: r.mark ? "覆う画面の目印が Program に出ている" : `覆う画面の目印が Program に無い（ずれ ${r.cells.join(",")}。ゲームかロビーが見えている）` };
}

/** 絵が来ているか: 画素のうち明るさ 24 を超えるものが 2% 以上（真っ黒・ほぼ黒のゲームキャプチャ＝まだ映像が来ていない、と区別する）。 */
export function hasPicture(px: { width: number; height: number; data: Uint8Array | Buffer }): { ok: boolean; ratio: number } {
  const n = px.width * px.height; let lit = 0;
  for (let i = 0; i < n; i++) { const r = px.data[i * 4], g = px.data[i * 4 + 1], b = px.data[i * 4 + 2]; if (0.2126 * r + 0.7152 * g + 0.0722 * b > 24) lit++; }
  const ratio = n ? lit / n : 0;
  return { ok: ratio >= 0.02, ratio: Math.round(ratio * 1000) / 1000 };
}

/**
 * OBS のゲームキャプチャ（GAME_LIVE）に絵が来ているか。シーンに載って見えるようになってからフックされるので、
 * 試合のシーンへ替えた「あと」に見る。ソースが無い・読めない（旧い OBS・別名）ときは true（番組を覆いで止めない）。
 */
export async function gameVideoPresent(obs: OBSWebSocket, sourceName = "GAME_LIVE"): Promise<boolean> {
  try {
    const { PNG } = await import("pngjs");
    const shot = await obs.call("GetSourceScreenshot", { sourceName, imageFormat: "png", imageWidth: 192, imageHeight: 108 });
    const b64 = String((shot as any).imageData ?? "").replace(/^data:image\/png;base64,/, "");
    if (!b64) return true;
    return hasPicture(PNG.sync.read(Buffer.from(b64, "base64"))).ok;
  } catch { return true; }
}
