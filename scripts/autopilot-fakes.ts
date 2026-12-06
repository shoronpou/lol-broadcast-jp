// verify:autopilot が使う偽物: obs-websocket v5 のサーバー・LoL クライアント（LCU）の https サーバー・OBS の起動役。
// 本物の OBS・LoL には触れない（番組サーバーの環境変数でここへ向ける）。パスワードは検証のたびに乱数で作る偽物。
import { WebSocketServer, type WebSocket } from "ws";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { PNG } from "pngjs";
import { COVER_MARK } from "../src/server/obs.js";
import { encodeBmp } from "../src/server/cooldown-image.js";
import { encode as msgpackEncode, decode as msgpackDecode } from "@msgpack/msgpack";
import type { ExecFn } from "../src/server/obsproc.js";

export const MONITOR_ID = "{0.0.0.00000000}.{00000000-0000-0000-0000-000000000001}";
const LOL = "LoL JP Broadcast";

// ---------------------------------------------------------------- OBS
export interface ObsLogEntry { t: number; req: string; data: any; ok: boolean; note?: string }

/** プロファイルとコレクションを持つ偽の OBS（Untitled: モニター先＝既定・リプレイバッファー無し・LoL のシーン無し／LoL: Speakers・リプレイバッファー可・4シーン） */
export class FakeObs {
  private wss: WebSocketServer | null = null;
  port = 0;
  profile: string; collection: string;
  stream = false; record = false;
  /** true なら Program の画面に覆いの目印を出さない（覆い切れていない負例） */
  uncovered = false;
  /** 試合のシーン（本人視点・観戦）へ替えてから GAME_LIVE に最初の絵が来るまでの ms（ゲームキャプチャは見えるようになってからフックされる模擬）。0 なら替えた直後から絵あり */
  gameBlackMs = 0;
  /** 1920x1080 の GAME_LIVE の撮影に返す PNG（base64。data: 接頭辞なし）。null なら従来の模様。192x108 の絵の有無の確認（gameVideoPresent）には影響しない */
  gameFrame1080: string | null = null;
  /** 1920x1080 の GAME_LIVE の撮影を受けた回数と、直近の受信時刻 */
  gameShots = 0;
  /** 1920x1080 の GAME_LIVE の撮影で要求された形式ごとの回数（bmp を要求すれば bmp の無圧縮を返す＝本物の OBS と同じ。読み取り役が BMP で動くことの確認用） */
  gameShotFormats: Record<string, number> = {};
  private bmpCache: { src: string; bmp: string } | null = null;
  private gameFirstFrameAt = 0;
  replayBuf = false;
  identified = 0;
  /** 番組サーバーが読む「OBS のウィンドウ一覧」の置き場所（LOLB_OBS_WINDOWS_FILE）。null なら書かない（その場合の番組サーバーは窓を確かめられず、プロジェクターを開かない） */
  windowsFile: string | null = null;
  projectorTitles: string[] = [];
  writeWindows() { if (this.windowsFile) writeFileSync(this.windowsFile, JSON.stringify([{ title: "OBS 32.1.2 - プロファイル: LoL JP Broadcast", visible: true }, ...this.projectorTitles.map((title) => ({ title, visible: true }))]), "utf8"); }
  log: ObsLogEntry[] = [];
  private scenesByColl: Record<string, string[]> = {
    "Untitled": ["Untitled Scene"],
    [LOL]: ["LoL 観戦", "LoL 本人視点", "検証 テストパターン", "LoL リプレイ"],
  };
  private inputsByColl: Record<string, { inputName: string; settings?: any }[]> = { "Untitled": [], [LOL]: [{ inputName: "GAME_LIVE" }, { inputName: "HUD" }, { inputName: "REPLAY" }, { inputName: "CASTER" }, { inputName: "BGM" }] };
  private sceneItems = new Map<string, { sourceName: string; sceneItemId: number; sceneItemEnabled: boolean }[]>();
  private scene: Record<string, string> = { "Untitled": "Untitled Scene", [LOL]: "LoL 観戦" };
  private clients = new Set<WebSocket>();
  constructor(start: { profile: string; collection: string }) { this.profile = start.profile; this.collection = start.collection; }

  /** 検証の初期状態: 指定のコレクションの Program のシーンを決め、そのコレクションを現在にする */
  setProgram(collection: string, scene: string) { this.scene[collection] = scene; this.collection = collection; }
  get currentScene() { return this.scene[this.collection]; }
  get scenes() { return this.scenesByColl[this.collection]; }
  get inputs() { return this.inputsByColl[this.collection]; }

  async listen(port = 0): Promise<void> {
    this.wss = new WebSocketServer({ host: "127.0.0.1", port, handleProtocols: (p: Set<string>) => (p.has("obswebsocket.msgpack") ? "obswebsocket.msgpack" : p.has("obswebsocket.json") ? "obswebsocket.json" : false) });
    await new Promise<void>((r) => this.wss!.on("listening", () => r()));
    this.port = (this.wss.address() as any).port;
    this.wss.on("connection", (ws) => {
      this.clients.add(ws);
      ws.on("close", () => this.clients.delete(ws));
      // obs-websocket-js は既定で msgpack を申し出る（本物の OBS は json・msgpack の両方に応じる）
      const packed = ws.protocol === "obswebsocket.msgpack";
      const send = (o: unknown) => ws.send(packed ? msgpackEncode(o) : JSON.stringify(o));
      send({ op: 0, d: { obsWebSocketVersion: "5.5.0-fake", rpcVersion: 1 } });
      ws.on("message", (raw: any) => {
        let m: any; try { m = packed ? msgpackDecode(raw as Buffer) : JSON.parse(String(raw)); } catch { return; }
        if (m.op === 1) { this.identified++; send({ op: 2, d: { negotiatedRpcVersion: 1 } }); return; }
        if (m.op === 6) {
          const { requestType: req, requestId, requestData } = m.d;
          const r = this.handle(req, requestData ?? {});
          const ok = !("error" in r);
          this.log.push({ t: Date.now(), req, data: requestData ?? null, ok, note: ok ? undefined : (r as any).error });
          send({ op: 7, d: { requestType: req, requestId, requestStatus: ok ? { result: true, code: 100 } : { result: false, code: (r as any).code ?? 600, comment: (r as any).error }, responseData: ok ? r : undefined } });
          if (ok && req === "SetCurrentProfile") this.event("CurrentProfileChanged", { profileName: this.profile });
        }
      });
    });
  }
  private event(eventType: string, eventData: any) { for (const c of this.clients) c.send(c.protocol === "obswebsocket.msgpack" ? msgpackEncode({ op: 5, d: { eventType, eventIntent: 1, eventData } }) : JSON.stringify({ op: 5, d: { eventType, eventIntent: 1, eventData } })); }
  async close(): Promise<void> {
    for (const c of this.clients) c.terminate();
    await new Promise<void>((r) => this.wss ? this.wss.close(() => r()) : r());
    this.wss = null;
  }
  /** OBS の WebSocket 設定ファイル（番組サーバーの LOLB_OBS_WS_CONFIG が指す先）。認証なし */
  writeConfig(path: string) { writeFileSync(path, JSON.stringify({ server_enabled: true, server_port: this.port, auth_required: false }), "utf8"); }
  count(req: string, pred?: (d: any) => boolean) { return this.log.filter((l) => l.req === req && l.ok && (!pred || pred(l.data))).length; }
  firstAt(req: string, pred?: (d: any) => boolean): number | null { return this.log.find((l) => l.req === req && l.ok && (!pred || pred(l.data)))?.t ?? null; }

  private handle(req: string, d: any): any {
    const monId = this.profile === LOL ? MONITOR_ID : "default";
    switch (req) {
      case "GetProfileList": return { currentProfileName: this.profile, profiles: ["Untitled", LOL] };
      case "GetSceneCollectionList": return { currentSceneCollectionName: this.collection, sceneCollections: ["Untitled", LOL] };
      case "GetProfileParameter":
        if (d.parameterCategory === "Audio" && d.parameterName === "MonitoringDeviceId") return this.profile === LOL ? { parameterValue: monId, defaultParameterValue: "default" } : { parameterValue: null, defaultParameterValue: "default" };
        if (d.parameterCategory === "Audio" && d.parameterName === "MonitoringDeviceName") return { parameterValue: this.profile === LOL ? "Speakers (Fake Audio Device)" : null, defaultParameterValue: null };
        return { parameterValue: null, defaultParameterValue: null };
      case "GetStreamStatus": return { outputActive: this.stream };
      case "GetRecordStatus": return { outputActive: this.record };
      case "GetVirtualCamStatus": return { outputActive: false };
      case "GetReplayBufferStatus":
        if (this.profile !== LOL) return { error: "リプレイバッファーが有効でない", code: 604 };
        return { outputActive: this.replayBuf };
      case "StartReplayBuffer": if (this.profile !== LOL) return { error: "リプレイバッファーが有効でない", code: 604 }; this.replayBuf = true; return {};
      case "StopReplayBuffer": this.replayBuf = false; return {};
      case "SetCurrentProfile":
        if (this.stream || this.record || this.replayBuf) return { error: "出力が動いているのでプロファイルを切り替えられない", code: 600 };
        if (!["Untitled", LOL].includes(d.profileName)) return { error: "プロファイルが無い", code: 600 };
        this.profile = d.profileName; return {};
      case "SetCurrentSceneCollection":
        if (!["Untitled", LOL].includes(d.sceneCollectionName)) return { error: "コレクションが無い", code: 600 };
        this.collection = d.sceneCollectionName; return {};
      case "GetCurrentProgramScene": return { currentProgramSceneName: this.currentScene, sceneName: this.currentScene };
      case "SetCurrentProgramScene":
        if (!this.scenes.includes(d.sceneName)) return { error: `シーン ${d.sceneName} が無い`, code: 600 };
        if (d.sceneName === "LoL 本人視点" || d.sceneName === "LoL 観戦") { if (this.scene[this.collection] !== d.sceneName) this.gameFirstFrameAt = Date.now() + this.gameBlackMs; }
        this.scene[this.collection] = d.sceneName; return {};
      case "GetSceneList": return { currentProgramSceneName: this.currentScene, scenes: this.scenes.map((sceneName) => ({ sceneName })) };
      case "GetInputSettings": return this.inputs.some((i) => i.inputName === d.inputName)
        ? { inputKind: "browser_source", inputSettings: { reroute_audio: true } } : { error: "入力が無い", code: 600 };
      case "GetInputAudioMonitorType": return { monitorType: "OBS_MONITORING_TYPE_NONE" };
      case "GetInputAudioTracks": return { inputAudioTracks: { "1": true } };
      case "GetInputList": return { inputs: this.inputs.map((i) => ({ inputName: i.inputName })) };
      case "CreateScene": if (this.scenes.includes(d.sceneName)) return { error: "同名のシーンがある", code: 601 }; this.scenes.push(d.sceneName); return {};
      case "CreateInput": this.inputs.push({ inputName: d.inputName, settings: d.inputSettings }); return { sceneItemId: 1 };
      case "GetSceneItemList": return { sceneItems: this.sceneItems.get(d.sceneName) ?? [] };
      case "CreateSceneItem": {
        const items = this.sceneItems.get(d.sceneName) ?? [];
        const sceneItemId = items.length + 2;
        items.push({ sourceName: d.sourceName, sceneItemId, sceneItemEnabled: d.sceneItemEnabled ?? true });
        this.sceneItems.set(d.sceneName, items);
        return { sceneItemId };
      }
      case "GetCurrentSceneTransition": return { transitionDuration: 300 };
      case "OpenVideoMixProjector": {
        // 窓（monitorIndex なし）のプロジェクターを開いたことにする。windowsFile があれば、番組サーバーが読む「OBS のウィンドウ一覧」（LOLB_OBS_WINDOWS_FILE）へ足す
        if (d.monitorIndex != null && d.monitorIndex >= 0) return { error: "この偽の OBS は全画面の投影を開かない", code: 600 };
        this.projectorTitles.push("プロジェクター - プレビュー");
        this.writeWindows();
        return {};
      }
      case "GetSourceScreenshot": {
        // 覆う画面の模擬: 黒の全面に、右下の覆いの目印（src/server/obs.ts の COVER_MARK）。uncovered のときは目印なし（ゲームが見えている模擬）
        const W = Number(d.imageWidth ?? 320), H = Number(d.imageHeight ?? 180);
        const png = new PNG({ width: W, height: H });
        for (let i = 0; i < png.data.length; i += 4) { png.data[i] = 0; png.data[i + 1] = 0; png.data[i + 2] = 0; png.data[i + 3] = 255; }
        if (d.sourceName === "GAME_LIVE") {
          if (W === 1920 && H === 1080) {
            this.gameShots++;
            const fmt = String(d.imageFormat ?? "png");
            this.gameShotFormats[fmt] = (this.gameShotFormats[fmt] ?? 0) + 1;
            if (this.gameFrame1080) {
              if (fmt !== "bmp") return { imageData: `data:image/png;base64,${this.gameFrame1080}` };
              if (this.bmpCache?.src !== this.gameFrame1080) {
                const p = PNG.sync.read(Buffer.from(this.gameFrame1080, "base64"));
                this.bmpCache = { src: this.gameFrame1080, bmp: encodeBmp(p).toString("base64") };
              }
              return { imageData: `data:image/bmp;base64,${this.bmpCache.bmp}` };
            }
          }
          // ゲームキャプチャ: 最初の絵が来るまで真っ黒、来たらゲームらしい模様
          if (Date.now() >= this.gameFirstFrameAt) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; png.data[i] = 40 + ((x * 3) % 120); png.data[i + 1] = 60 + ((y * 5) % 100); png.data[i + 2] = 90; }
          return { imageData: `data:image/png;base64,${PNG.sync.write(png).toString("base64")}` };
        }
        if (!this.uncovered) for (let k = 0; k < COVER_MARK.bits.length; k++) {
          const v = COVER_MARK.bits[k] ? COVER_MARK.hi : COVER_MARK.lo;
          for (let y = Math.floor((COVER_MARK.y * H) / 1080); y < Math.floor(((COVER_MARK.y + COVER_MARK.h) * H) / 1080); y++)
            for (let x = Math.floor(((COVER_MARK.x + COVER_MARK.w * k) * W) / 1920); x < Math.floor(((COVER_MARK.x + COVER_MARK.w * (k + 1)) * W) / 1920); x++) { const i = (y * W + x) * 4; png.data[i] = png.data[i + 1] = png.data[i + 2] = v; }
        }
        return { imageData: `data:image/png;base64,${PNG.sync.write(png).toString("base64")}` };
      }
      default: return { error: `この偽の OBS は ${req} を知らない`, code: 204 };
    }
  }
}

// ---------------------------------------------------------------- LCU
export function findOpenssl(): string | null {
  for (const c of ["openssl", "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe"]) {
    try { execFileSync(c, ["version"], { stdio: "ignore", timeout: 5000 }); return c; } catch { /* 次へ */ }
  }
  return null;
}

export class FakeLcu {
  phase = "None";
  session: any = null;
  eog: any = null;
  /** 追加の GET の応答（パス→本文、または本文を返す関数）。待機画面の検証用 */
  routes: Record<string, unknown> = {};
  password = randomBytes(12).toString("hex");
  port = 0;
  requests: { t: number; method: string; path: string; authOk: boolean }[] = [];
  private server: https.Server | null = null;
  constructor(private dir: string, private openssl: string) {}

  async listen(): Promise<string> {
    mkdirSync(this.dir, { recursive: true });
    const key = join(this.dir, "lcu-key.pem"), cert = join(this.dir, "lcu-cert.pem");
    // LCU と同じ自己署名の証明書（CN=rclient）。Riot のルートでは検証できないので、番組サーバーは 127.0.0.1 固定の非検証へ切り替えるはず
    execFileSync(this.openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=rclient"], { stdio: "ignore", timeout: 30_000 });
    this.server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      const authOk = req.headers.authorization === `Basic ${Buffer.from(`riot:${this.password}`).toString("base64")}`;
      this.requests.push({ t: Date.now(), method: req.method ?? "", path: req.url ?? "", authOk });
      if (!authOk) { res.writeHead(401).end(); return; }
      const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
      const p = req.url ?? "";
      if (p === "/lol-gameflow/v1/gameflow-phase") return send(200, this.phase); // 本物と同じ引用符つきの文字列
      if (p === "/lol-champ-select/v1/session") return this.phase === "ChampSelect" && this.session ? send(200, this.session) : send(404, { message: "No active champ select" });
      if (p === "/lol-end-of-game/v1/eog-stats-block") return this.eog ? send(200, this.eog) : send(404, { message: "no eog" });
      // 待機画面の読み（verify:standby）: 試合履歴・ランク・マスタリー・マッチング。クエリは見ない
      const r = this.routes[p.split("?")[0]];
      if (r !== undefined) return typeof r === "function" ? send(200, r()) : send(200, r);
      send(404, {});
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", () => r()));
    this.port = (this.server.address() as any).port;
    const lock = join(this.dir, "lockfile");
    writeFileSync(lock, `LeagueClient:4242:${this.port}:${this.password}:https`, "utf8");
    return lock;
  }
  async close() { await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r())); this.server = null; }
}

export function champSelectSession(opts: { bans: [number, number][]; picks: [number, number][]; }) {
  // actions: 青 cell 0-4・赤 cell 5-9。bans は [cell, championId]、picks も同じ
  let id = 0;
  const a = (type: string, [cell, champ]: [number, number]) => ({ id: ++id, actorCellId: cell, championId: champ, completed: true, type, isAllyAction: cell < 5, isInProgress: false });
  return {
    localPlayerCellId: 1,
    myTeam: [0, 1, 2, 3, 4].map((c) => ({ cellId: c, team: 1, championId: 0 })),
    theirTeam: [5, 6, 7, 8, 9].map((c) => ({ cellId: c, team: 2, championId: 0 })),
    actions: [opts.bans.map((b) => a("ban", b)), opts.picks.map((p) => a("pick", p))],
    timer: { phase: "BAN_PICK" },
  };
}

// ---------------------------------------------------------------- プロセス一覧
/**
 * 偽のプロセス一覧（tasklist の代わり）。本物の obs64.exe にも tasklist にも触れない。
 * ・exec: probeObsProcess へ渡す tasklist 互換の実行関数（failing=true なら失敗・時間切れを真似る）
 * ・writeFile: 番組サーバーが読む一覧（LOLB_OBS_PROCESS_LIST_FILE）を書く
 */
export class FakeProcessList {
  names = new Set<string>();
  failing = false;
  calls = 0;
  constructor(public file: string | null = null, initial: string[] = []) { for (const n of initial) this.names.add(n.toLowerCase()); this.writeFile(); }
  add(n: string) { this.names.add(n.toLowerCase()); this.writeFile(); }
  remove(n: string) { this.names.delete(n.toLowerCase()); this.writeFile(); }
  has(n: string) { return this.names.has(n.toLowerCase()); }
  private writeFile() { if (this.file) writeFileSync(this.file, JSON.stringify({ names: [...this.names] }), "utf8"); }
  exec: ExecFn = (_file, args, _opts, cb) => {
    this.calls++;
    if (this.failing) { cb(new Error("tasklist が時間切れ"), ""); return; }
    const want = String(args[args.indexOf("/FI") + 1] ?? "").replace(/^IMAGENAME eq /i, "").trim().toLowerCase();
    // 本物の tasklist /FO CSV /NH と同じ形: 一致する行だけ。無ければ INFO 行（行は出さない）
    cb(null, this.names.has(want) ? `"${want}","1234","Console","1","12,345 K"\r\n` : "INFO: 指定された条件に一致するタスクは実行されていません。\r\n");
  };
}
