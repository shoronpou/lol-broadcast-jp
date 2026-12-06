// LoL クライアント（LCU）の読み取り専用の窓口。試合の流れ（ロビー→チャンピオン選択→ロード→試合中→終了）と、
// チャンピオン選択の確定済みバン・ピック、試合後の勝者を読む。書き込み（POST/PUT/DELETE）はしない。
// 接続先とパスワードは lockfile（無ければ LeagueClientUx.exe のコマンドライン）から実行時に読み、ログ・画面・記録には出さない。
// 数えないもの: ここの経路はクライアントが動いていないと確かめられない。実クライアントでの応答の形は「未測定」（偽の LCU での通しは verify:autopilot）。
import https from "node:https";
import { existsSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { ROOT } from "./paths.js";

export interface LcuCreds { port: number; password: string; source: "lockfile" | "process" }

/** lockfile は `LeagueClient:<pid>:<port>:<password>:<https>` の1行 */
export function parseLockfile(text: string): LcuCreds | null {
  const f = text.trim().split(":");
  if (f.length < 5) return null;
  const port = Number(f[2]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !f[3]) return null;
  if (f[4] !== "https") return null; // http の LCU は想定しない（偽装されたローカルサーバーへパスワードを送らない）
  return { port, password: f[3], source: "lockfile" };
}

/** LeagueClientUx.exe のコマンドラインから接続情報を取り出す（lockfile が読めないとき） */
export function parseCommandLine(cmd: string): LcuCreds | null {
  const port = cmd.match(/--app-port=["']?(\d+)/)?.[1];
  const token = cmd.match(/--remoting-auth-token=["']?([\w-]+)/)?.[1];
  if (!port || !token) return null;
  return { port: Number(port), password: token, source: "process" };
}

/** lockfile の探し方: LOLB_LCU_LOCKFILE → LOLB_LOL_DIR → 既定のインストール先 → 各ドライブの Riot Games。
 *  LOLB_LCU_LOCKFILE は検証用の固定: 指したときはそこだけを見る（本物のクライアントの lockfile を試験が拾わない） */
export function lockfileCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const c: string[] = [];
  if (env.LOLB_LCU_LOCKFILE) return [env.LOLB_LCU_LOCKFILE];
  if (env.LOLB_LOL_DIR) c.push(join(env.LOLB_LOL_DIR, "lockfile"));
  for (const d of ["C", "D", "E"]) c.push(`${d}:/Riot Games/League of Legends/lockfile`);
  return c;
}

function processCommandLine(): Promise<string | null> {
  return new Promise((res) => {
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='LeagueClientUx.exe'\" | Select-Object -First 1 -ExpandProperty CommandLine";
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 6000, windowsHide: true }, (err, out) => res(err ? null : String(out).trim() || null));
  });
}

/** 接続情報の探し方。プロセスの検索は重いので間隔を空ける */
export class CredsFinder {
  private lastProc = 0;
  private cached: LcuCreds | null = null;
  constructor(private env: NodeJS.ProcessEnv = process.env, private procCmd: () => Promise<string | null> = processCommandLine, private now: () => number = () => Date.now()) {}
  async find(): Promise<LcuCreds | null> {
    for (const f of lockfileCandidates(this.env)) {
      try { if (existsSync(f)) { const c = parseLockfile(readFileSync(f, "utf8")); if (c) return (this.cached = c); } } catch { /* 読めなければ次へ */ }
    }
    // lockfile が無い（クライアントが閉じている）なら、プロセスも無いはず。念のため 20 秒に1回だけ確かめる
    if (this.env.LOLB_LCU_LOCKFILE) return null; // 検証用に lockfile を固定しているときはプロセスを探さない
    if (this.now() - this.lastProc < 20_000) return this.cached;
    this.lastProc = this.now();
    const cmd = await this.procCmd();
    this.cached = cmd ? parseCommandLine(cmd) : null;
    return this.cached;
  }
}

const RIOT_CA = (() => { try { return readFileSync(join(ROOT, "certs", "riotgames.pem")); } catch { return null; } })();
// 1つ目: Riot の公開ルート証明書だけを信頼（Live Client と同じ）。2つ目: 127.0.0.1 固定でのみ検証を省く（LCU の証明書は版により Riot ルートで検証できないことがある）
const strictAgent = RIOT_CA ? new https.Agent({ ca: RIOT_CA, keepAlive: false, checkServerIdentity: () => undefined }) : null;
const loopbackAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: false });

function request(creds: LcuCreds, path: string, agent: https.Agent, timeoutMs: number): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port: creds.port, path, method: "GET", agent, timeout: timeoutMs,
      headers: { authorization: `Basic ${Buffer.from(`riot:${creds.password}`).toString("base64")}`, accept: "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const t = Buffer.concat(chunks).toString("utf8"); let body: any = t; try { body = JSON.parse(t); } catch { /* 文字列のまま */ } resolve({ status: res.statusCode ?? 0, body }); });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

export type LcuGet = (path: string) => Promise<{ status: number; body: any }>;

/** GET だけの LCU クライアント。証明書で失敗したら 127.0.0.1 固定の非検証へ切り替え、どちらで通ったかを tls に残す */
export class LcuClient {
  tls: "riot-ca" | "loopback-unverified" | null = null;
  lastError: string | null = null;
  constructor(private finder: Pick<CredsFinder, "find">, private timeoutMs = 1500) {}
  get: LcuGet = async (path) => {
    const creds = await this.finder.find();
    if (!creds) { this.lastError = "LoL クライアントが見つからない（lockfile なし）"; throw new Error("no-client"); }
    const order = this.tls === "loopback-unverified" || !strictAgent ? [loopbackAgent] : [strictAgent, loopbackAgent];
    let last: any;
    for (const a of order) {
      try {
        const r = await request(creds, path, a, this.timeoutMs);
        this.tls = a === strictAgent ? "riot-ca" : "loopback-unverified";
        this.lastError = null;
        return r;
      } catch (e: any) {
        last = e;
        if (!/CERT|SELF.SIGNED|UNABLE_TO_VERIFY|certificate/i.test(String(e?.code ?? e?.message))) break; // 証明書以外の失敗は切り替えても同じ
      }
    }
    this.lastError = String(last?.code ?? last?.message ?? last).slice(0, 80); // パスワードを含みうる詳細は残さない
    throw last;
  };
}

// ---------------------------------------------------------------- 読み取り結果

export type Side = "blue" | "red";
export interface ChampSelectView {
  ownSide: Side;
  /** 確定済みのバン（championId。0＝バンなしは null）。完了した順 */
  bans: Record<Side, (number | null)[]>;
  picks: Record<Side, number[]>;
  hasBans: boolean;
  /** 最終確認（ピックが全部決まって交換できる時間）に入ったか */
  finalization: boolean;
}
export interface LcuReading {
  connected: boolean;
  /** gameflow-phase（None / Lobby / Matchmaking / ReadyCheck / ChampSelect / GameStart / InProgress / Reconnect / WaitingForStats / PreEndOfGame / EndOfGame ほか）。読めなければ null */
  phase: string | null;
  champSelect: ChampSelectView | null;
  /** 試合後の統計から分かった勝者。ORDER＝青、CHAOS＝赤 */
  eogWinner: "ORDER" | "CHAOS" | null;
  error: string | null;
  tls: string | null;
}

/** /lol-champ-select/v1/session を、バン・ピックの確定分だけに要約する。セルID 0〜4 が青、5〜9 が赤 */
export function summarizeChampSelect(session: any): ChampSelectView | null {
  if (!session || typeof session !== "object") return null;
  const cellSide = (cell: unknown): Side => (Number(cell) < 5 ? "blue" : "red");
  const myTeam = Array.isArray(session.myTeam) ? session.myTeam : [];
  const teamNo = Number(myTeam[0]?.team ?? myTeam[0]?.teamId);
  const ownSide: Side = teamNo === 2 || teamNo === 200 ? "red" : teamNo === 1 || teamNo === 100 ? "blue" : cellSide(session.localPlayerCellId ?? 0);
  const bans: Record<Side, (number | null)[]> = { blue: [], red: [] };
  const picks: Record<Side, number[]> = { blue: [], red: [] };
  const actions = (Array.isArray(session.actions) ? session.actions : []).flat().filter((a: any) => a && typeof a === "object");
  actions.sort((a: any, b: any) => Number(a.id) - Number(b.id));
  let hasBans = false, hasPickActions = false;
  for (const a of actions) {
    const side = cellSide(a.actorCellId);
    if (a.type === "ban") { hasBans = true; if (a.completed) bans[side].push(Number(a.championId) > 0 ? Number(a.championId) : null); }
    else if (a.type === "pick") { hasPickActions = true; if (a.completed && Number(a.championId) > 0) picks[side].push(Number(a.championId)); }
  }
  if (!hasPickActions) {
    // 手番の無いモード（ARAM など）は、確定した選択をそのまま使う
    for (const [list, side] of [[myTeam, ownSide], [Array.isArray(session.theirTeam) ? session.theirTeam : [], ownSide === "blue" ? "red" : "blue"]] as const) {
      for (const p of list) if (Number(p?.championId) > 0) picks[side].push(Number(p.championId));
    }
  }
  const phase = String(session.timer?.phase ?? "");
  return { ownSide, bans, picks, hasBans, finalization: phase === "FINALIZATION" };
}

/** /lol-end-of-game/v1/eog-stats-block から勝者を出す。teamId 100＝青（ORDER）、200＝赤（CHAOS） */
export function eogWinner(block: any): "ORDER" | "CHAOS" | null {
  const teams: any[] = Array.isArray(block?.teams) ? block.teams : [];
  const win = teams.filter((t) => t?.isWinningTeam === true);
  if (win.length === 1) { const id = Number(win[0].teamId); if (id === 100) return "ORDER"; if (id === 200) return "CHAOS"; }
  // teams が無い版: 本人のチームと勝敗から
  const lp = block?.localPlayer;
  if (lp && Number.isFinite(Number(lp.teamId)) && typeof (lp.stats?.WIN ?? lp.stats?.win) !== "undefined") {
    const won = Number(lp.stats?.WIN ?? lp.stats?.win) === 1 || lp.stats?.WIN === true;
    const mine = Number(lp.teamId) === 200 ? "CHAOS" : "ORDER";
    return won ? mine : mine === "ORDER" ? "CHAOS" : "ORDER";
  }
  return null;
}

const END_PHASES = new Set(["WaitingForStats", "PreEndOfGame", "EndOfGame"]);

export class LcuReader {
  constructor(private client: Pick<LcuClient, "get" | "tls" | "lastError">) {}
  async read(): Promise<LcuReading> {
    const out: LcuReading = { connected: false, phase: null, champSelect: null, eogWinner: null, error: null, tls: null };
    try {
      const r = await this.client.get("/lol-gameflow/v1/gameflow-phase");
      if (r.status !== 200) { out.error = `gameflow-phase HTTP ${r.status}`; return out; }
      out.connected = true;
      out.tls = this.client.tls;
      out.phase = typeof r.body === "string" ? r.body.replace(/^"|"$/g, "") : null; // 応答は引用符つきの JSON 文字列
      if (out.phase === "ChampSelect") {
        const s = await this.client.get("/lol-champ-select/v1/session").catch(() => null);
        if (s && s.status === 200) out.champSelect = summarizeChampSelect(s.body);
      } else if (out.phase && END_PHASES.has(out.phase)) {
        const e = await this.client.get("/lol-end-of-game/v1/eog-stats-block").catch(() => null);
        if (e && e.status === 200) out.eogWinner = eogWinner(e.body);
      }
    } catch (e: any) {
      out.error = this.client.lastError ?? String(e?.message ?? e).slice(0, 80);
    }
    return out;
  }
}
