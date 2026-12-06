// ゲーム映像だけのリプレイ（OBS プラグイン Source Record 0.5.0 のフィルター）。
// 標準のリプレイバッファーは Program（HUD・実況の字幕込み）を録るので、リプレイに当時の HUD が焼き込まれる。
// GAME_LIVE にこのフィルターを付けると、ゲーム映像だけを別にメモリーへ持ち、保存できる（任意のプラグイン）。
// 使えないとき（プラグインが無い・映像がまだ来ていない・保存に失敗）は、呼び出し側（ObsReplay）が標準のリプレイバッファーへ戻す。
// プラグインの仕様は公式ソース（exeldro/obs-source-record 0.5.0 の source-record.c）で確かめた:
//  - 設定 replay_buffer（真で有効）・replay_duration（既定は 5 秒なので必ず渡す）・path・rec_format
//  - 保存: CallVendorRequest vendorName=source-record requestType=replay_buffer_save {source, filter}。filter を省くと一時フィルターを作り得るので必ず渡す
//  - 保存の完了: VendorEvent eventType=replay_buffer_saved {path, filter, source}（標準の ReplayBufferSaved は出ない）
//  - フィルターが有効な間はずっと符号化する。試合中だけ有効にし、試合の外では切る
//  - 親（GAME_LIVE）が 0x0（ゲームを掴んでいない）の間は出力が始まらず、保存は失敗する
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ObsLike } from "./highlights.js";

export const CLEAN_FILTER = "LOLB ゲーム映像リプレイ";
export const CLEAN_FILTER_KIND = "source_record_filter";

export interface CleanReplayOpts { source: string; filter?: string; dir: string; keepGames?: number; now?: () => Date }

const GAME_DIR = /^\d{8}_\d{6}$/;
const stamp = (d: Date) => { const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

export class CleanReplay {
  readonly source: string;
  readonly filter: string;
  readonly dir: string;
  /** プラグインが入っていてフィルターを用意できた */
  available = false;
  why: string | null = "未確認";
  /** こちらで有効にした（試合が終わったら切る） */
  enabledByUs = false;
  /** 残す試合の数。それより古い試合のフォルダは .trash/ へ移す（完全には消さない） */
  readonly keepGames: number;
  /** 今の試合の保存先（試合ごとに dir の下へ YYYYMMDD_HHMMSS のフォルダを作る）。試合の外では null */
  gameDir: string | null = null;
  private now: () => Date;
  constructor(o: CleanReplayOpts) {
    this.source = o.source; this.filter = o.filter ?? CLEAN_FILTER; this.dir = o.dir;
    this.keepGames = Math.max(1, Math.floor(o.keepGames ?? 3)); this.now = o.now ?? (() => new Date());
  }

  private no(why: string) { this.available = false; this.why = why; return false; }

  /** フィルターを用意し、enable なら有効にする。enable=false なら（試合の外なので）切る。何度呼んでもよい */
  async ensure(obs: ObsLike, enable: boolean, durationSec: number): Promise<boolean> {
    try {
      const kinds = (await obs.call("GetSourceFilterKindList").catch(() => null))?.sourceFilterKinds;
      if (!Array.isArray(kinds) || !kinds.includes(CLEAN_FILTER_KIND)) return this.no("Source Record プラグインが無い");
      const list = (await obs.call("GetSourceFilterList", { sourceName: this.source }))?.filters as any[] | undefined;
      if (!Array.isArray(list)) return this.no(`ソース「${this.source}」のフィルターを読めない`);
      const mine = list.find((f) => f.filterName === this.filter);
      if (enable && !this.gameDir) this.gameDir = join(this.dir, stamp(this.now()));
      const target: string = enable ? this.gameDir! : (mine?.filterSettings?.path ?? this.dir);
      try { mkdirSync(target, { recursive: true }); } catch { /* OBS 側で作れなければ保存で分かる */ }
      const size = enable ? await this.sourceSize(obs) : null;
      const settings: Record<string, unknown> = { record_mode: 0, stream_mode: 0, replay_buffer: true, replay_duration: Math.max(5, Math.round(durationSec)), path: target.replace(/\\/g, "/"), rec_format: "mkv",
        // エンコーダーの設定もフィルターの設定から読まれる。既定のままだとキーフレームが約4.2秒おき（11/25 実測）で、頭出しの許容（4秒）を超える。
        // CQP 18 は本人の録画設定（recordEncoder.json）に合わせる。キーフレームは 1 秒おき: 2 秒だと頭出しが最大 3.2 秒手前に止まり（11/27 実測）、助走が延びた
        rate_control: "CQP", cqp: 18, keyint_sec: 1 };
      // 番組（Program）は 1920x1080 なので、ゲーム映像を 2560 幅のまま符号化しても画面では縮むだけ。幅 1920 へ縮めて GPU の符号化の負担を減らす
      // （11/27 の試合で「符号化の遅れで飛ばしたフレーム」17〜18%。11/25 の Source Record 導入前にも 20〜30% の回があり、これだけが原因ではない）
      if (size && size.w > 1920) Object.assign(settings, { scale: true, resolution: `1920x${Math.round((1920 * size.h) / size.w / 2) * 2}` });
      if (mine && mine.filterKind !== CLEAN_FILTER_KIND) return this.no(`「${this.filter}」という別の種類のフィルターがある`);
      if (!mine) {
        await obs.call("CreateSourceFilter", { sourceName: this.source, filterName: this.filter, filterKind: CLEAN_FILTER_KIND, filterSettings: settings });
        // 作った直後は有効。試合の外なら下で切る
      } else {
        const cur = mine.filterSettings ?? {};
        if (Object.entries(settings).some(([k, v]) => cur[k] !== v)) await obs.call("SetSourceFilterSettings", { sourceName: this.source, filterName: this.filter, filterSettings: settings, overlay: true });
      }
      const st = await obs.call("GetSourceFilter", { sourceName: this.source, filterName: this.filter });
      const on = st?.filterEnabled === true;
      // このフィルターはこちら専用（名前で区別）。試合中は有効にし、終わったら切る
      if (enable) { if (!on) await obs.call("SetSourceFilterEnabled", { sourceName: this.source, filterName: this.filter, filterEnabled: true }); this.enabledByUs = true; }
      if (!enable && on) { await obs.call("SetSourceFilterEnabled", { sourceName: this.source, filterName: this.filter, filterEnabled: false }); this.enabledByUs = false; }
      if (!enable) this.endGame();
      this.available = true; this.why = null;
      return true;
    } catch (e: any) { return this.no(String(e?.message ?? e).slice(0, 120)); }
  }

  /** ゲーム映像（source）の大きさ。掴む前（0x0）・読めないときは null。分かったら覚える（ゲームの解像度は試合中に変わらない） */
  private size: { w: number; h: number } | null = null;
  private async sourceSize(obs: ObsLike): Promise<{ w: number; h: number } | null> {
    if (this.size) return this.size;
    try {
      const scenes = ((await obs.call("GetSceneList"))?.scenes ?? []) as any[];
      for (const s of scenes) {
        const it = ((await obs.call("GetSceneItemList", { sceneName: s.sceneName }))?.sceneItems as any[] | undefined)?.find((i) => i.sourceName === this.source);
        if (!it) continue;
        const t = (await obs.call("GetSceneItemTransform", { sceneName: s.sceneName, sceneItemId: it.sceneItemId }))?.sceneItemTransform;
        const w = Number(t?.sourceWidth), h = Number(t?.sourceHeight);
        if (w > 0 && h > 0) return (this.size = { w, h });
      }
    } catch { /* 縮めずに録る */ }
    return null;
  }

  /** こちらで有効にした分だけ切る */
  async disable(obs: ObsLike) {
    if (!this.enabledByUs) return;
    await obs.call("SetSourceFilterEnabled", { sourceName: this.source, filterName: this.filter, filterEnabled: false }).catch(() => {});
    this.enabledByUs = false;
    this.endGame();
  }

  /** 試合の外になった: 今の試合のフォルダを閉じ、古い試合を .trash/ へ移す */
  private endGame() { this.gameDir = null; this.size = null; try { this.rotate(); this.purgeTrash(); } catch { /* 整理に失敗しても録画は止めない */ } }

  /** 新しい順に keepGames 試合を残し、それより古い試合のフォルダ（と、フォルダ分けの前の直下のファイルをまとめて1試合分）を
   *  dir/.trash/<YYYYMMDD_HHMMSS>_<元の名前> へ移す。今の試合のフォルダには触れない。移したものを返す */
  rotate(): string[] {
    if (!existsSync(this.dir)) return [];
    type G = { t: number; paths: string[] };
    const groups: G[] = [];
    const loose: G = { t: 0, paths: [] };
    for (const n of readdirSync(this.dir)) {
      if (n === ".trash") continue;
      const f = join(this.dir, n);
      let st; try { st = statSync(f); } catch { continue; }
      if (st.isDirectory()) { if (GAME_DIR.test(n) && f !== this.gameDir) groups.push({ t: st.mtimeMs, paths: [f] }); }
      else if (/\.(mkv|mp4|mov|flv|ts)$/i.test(n)) { loose.paths.push(f); loose.t = Math.max(loose.t, st.mtimeMs); }
    }
    if (loose.paths.length) groups.push(loose);
    groups.sort((a, b) => b.t - a.t);
    const keep = this.gameDir ? this.keepGames - 1 : this.keepGames;
    const old = groups.slice(Math.max(0, keep));
    if (!old.length) return [];
    const trash = join(this.dir, ".trash");
    mkdirSync(trash, { recursive: true });
    const ts = stamp(this.now());
    const moved: string[] = [];
    for (const g of old) for (const f of g.paths) {
      const base = f.split(/[\\/]/).pop()!;
      try { renameSync(f, join(trash, `${ts}_${base}`)); moved.push(f); } catch { /* 使用中なら次の回 */ }
    }
    return moved;
  }

  /** このフォルダの .trash/ の中身だけを完全に消す（この録画フォルダの .trash だけ。
   *  ほかの場所の .trash には使わない）。消した数を返す */
  purgeTrash(): number {
    const trash = join(this.dir, ".trash");
    if (!existsSync(trash)) return 0;
    let n = 0;
    for (const name of readdirSync(trash)) {
      try { rmSync(join(trash, name), { recursive: true, force: true }); n++; } catch { /* 使用中なら次の回 */ }
    }
    return n;
  }

  /** 保存して、できたファイルの場所を返す。失敗したら投げる（呼び出し側が標準のバッファーへ戻す） */
  async save(obs: ObsLike, timeoutMs = 5000): Promise<string> {
    const t0 = Date.now();
    let onEv: (d: any) => void = () => {};
    const saved = new Promise<string>((resolve) => {
      onEv = (d) => {
        if (d?.vendorName !== "source-record" || d?.eventType !== "replay_buffer_saved") return;
        const e = d.eventData ?? {};
        if (e.filter && e.filter !== this.filter) return;
        if (e.path) resolve(String(e.path));
      };
      obs.on("VendorEvent", onEv);
    });
    const signal = new AbortController();
    try {
      const r = await obs.call("CallVendorRequest", { vendorName: "source-record", requestType: "replay_buffer_save", requestData: { source: this.source, filter: this.filter } });
      const rd = r?.responseData ?? {};
      if (rd.success === false) throw new Error(`ゲーム映像のリプレイを保存できない（${rd.error ?? "出力が動いていない"}）`);
      const file = await Promise.race([saved, delay(timeoutMs, "", { signal: signal.signal })]);
      if (file) return file;
      const newest = this.newestSince(t0 - 500); // イベントを取り逃したとき: 保存先の、頼んだ後にできた一番新しいファイル
      if (newest) return newest;
      throw new Error("ゲーム映像のリプレイの保存を確認できない");
    } finally { signal.abort(); obs.off("VendorEvent", onEv); }
  }

  private newestSince(sinceMs: number): string | null {
    const dir = this.gameDir ?? this.dir;
    if (!existsSync(dir)) return null;
    let best: { f: string; t: number } | null = null;
    for (const n of readdirSync(dir)) {
      const f = join(dir, n);
      try { const t = statSync(f).mtimeMs; if (t >= sinceMs && (!best || t > best.t)) best = { f, t }; } catch {}
    }
    return best?.f ?? null;
  }
}

/** REPLAY の置き方を、そのとき生で映っていたシーンの GAME_LIVE と同じにする（ゲーム映像は 16:10。観戦は上下を切り、本人視点は左右に帯）。
 *  標準のバッファー（Program は 1920x1080）に戻すときは全面に引き伸ばす（＝そのまま） */
export async function fitReplayItem(obs: ObsLike, replayScene: string, replayInput: string, like: { scene: string; source: string } | null) {
  const items = (await obs.call("GetSceneItemList", { sceneName: replayScene }))?.sceneItems as any[] | undefined;
  const it = items?.find((i) => i.sourceName === replayInput);
  if (!it) return;
  let boundsType = "OBS_BOUNDS_STRETCH";
  if (like) {
    const src = ((await obs.call("GetSceneItemList", { sceneName: like.scene }))?.sceneItems as any[] | undefined)?.find((i) => i.sourceName === like.source);
    const bt = src ? (await obs.call("GetSceneItemTransform", { sceneName: like.scene, sceneItemId: src.sceneItemId }))?.sceneItemTransform?.boundsType : null;
    if (typeof bt === "string" && bt !== "OBS_BOUNDS_NONE") boundsType = bt;
  }
  const cur = (await obs.call("GetSceneItemTransform", { sceneName: replayScene, sceneItemId: it.sceneItemId }))?.sceneItemTransform;
  if (cur?.boundsType === boundsType) return;
  await obs.call("SetSceneItemTransform", { sceneName: replayScene, sceneItemId: it.sceneItemId, sceneItemTransform: { positionX: 960, positionY: 540, alignment: 0, boundsType, boundsAlignment: 0, boundsWidth: 1920, boundsHeight: 1080 } });
}
