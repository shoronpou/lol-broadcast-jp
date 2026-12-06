// Riot Live Client Data API（https://127.0.0.1:2999）のポーリング。
// TLS は Riot の公開ルート証明書だけを信頼し、OS全体の検証は無効化しない。
import https from "node:https";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./paths.js";
import type { RawFrame, RawKind } from "./model.js";

/** Riot の公開ルート証明書（certs/riotgames.pem）。`npm run setup` が Riot の開発者サイトから取得する。実際に Live Client へ接続するまで読まない（模擬データだけなら不要）。 */
let agentCache: https.Agent | null = null;
function agent(): https.Agent {
  if (!agentCache) {
    let ca: Buffer;
    try { ca = readFileSync(join(ROOT, "certs", "riotgames.pem")); }
    catch { throw new Error("certs/riotgames.pem が無い。npm run setup を実行する"); }
    agentCache = new https.Agent({
      ca,
      keepAlive: true,
      maxSockets: 4,
      // 証明書の CN は "rclient"。ホスト名ではなく発行元で照合する（接続先は 127.0.0.1 に固定）。
      checkServerIdentity: (_host, cert) => (cert.subject?.CN === "rclient" ? undefined : new Error(`unexpected CN ${cert.subject?.CN}`)),
    });
  }
  return agentCache;
}

export function getJson(path: string, port = 2999, timeoutMs = 800): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path, method: "GET", agent: agent(), timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: any = text;
        try { body = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

export function postJson(path: string, data: unknown, port = 2999, timeoutMs = 800): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(data));
    const req = https.request({ host: "127.0.0.1", port, path, method: "POST", agent: agent(), timeout: timeoutMs,
      headers: { "content-type": "application/json", "content-length": payload.length } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { let body: any = Buffer.concat(chunks).toString("utf8"); try { body = JSON.parse(body); } catch {} resolve({ status: res.statusCode ?? 0, body }); });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(payload);
  });
}

interface Task { kind: RawKind; path: string; everyMs: number; next: number; inflight: boolean; fails: number }

export interface PollerStatus { connected: boolean; spectator: boolean | null; lastOkMono: number; lastError: string | null; counts: Record<string, number> }

/**
 * 同じ種類の要求は重ねない（inflight）。失敗時は種類ごとに指数バックオフ。
 * 時刻を持たない応答（playerlist 等）は、直前と直後の gamestats の読みで観測時刻を挟む。
 */
export class LiveClientPoller {
  status: PollerStatus = { connected: false, spectator: null, lastOkMono: 0, lastError: null, counts: {} };
  private tasks: Task[];
  private lastClock: { gameTime: number; mono: number } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private scorePollInFlight = false;
  private nextScorePoll = 0;
  private clockGeneration = 0;

  constructor(private onFrame: (f: RawFrame) => void, private sourceId = "liveclient:local", opts: { clockMs?: number; playersMs?: number; activeMs?: number } = {}) {
    const now = performance.now();
    this.tasks = [
      { kind: "gamestats", path: "/liveclientdata/gamestats", everyMs: opts.clockMs ?? 250, next: now, inflight: false, fails: 0 },
      { kind: "eventdata", path: "/liveclientdata/eventdata", everyMs: 500, next: now, inflight: false, fails: 0 },
      { kind: "playerlist", path: "/liveclientdata/playerlist", everyMs: opts.playersMs ?? 750, next: now, inflight: false, fails: 0 },
      { kind: "activeplayer", path: "/liveclientdata/activeplayer", everyMs: opts.activeMs ?? 400, next: now, inflight: false, fails: 0 },
    ];
  }

  start() { if (!this.timer) this.timer = setInterval(() => this.loop(), 50); }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  private loop() {
    const now = performance.now();
    for (const t of this.tasks) {
      if (t.inflight || now < t.next) continue;
      t.inflight = true;
      void this.run(t, now);
    }
  }

  private async run(t: Task, start: number) {
    const clockBefore = this.lastClock;
    try {
      const r = await getJson(t.path);
      const end = performance.now();
      if (t.kind === "activeplayer" && r.status === 400) {
        // 観戦中は間引く。試合の読み込み中も一時的に 400 になるため、再確認を続ける。
        this.status.spectator = true;
        t.fails = 0;
        t.next = end + 5000;
        return;
      }
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
      if (t.kind === "activeplayer") this.status.spectator = false;
      let gameTimeHi: number;
      if (t.kind === "gamestats") {
        const gt = Number(r.body?.gameTime);
        if (this.lastClock && gt + 5 < this.lastClock.gameTime) this.clockGeneration++;
        this.lastClock = { gameTime: gt, mono: end };
        gameTimeHi = gt;
      } else {
        // 観測時刻の上端: 応答終了時点の推定ゲーム時刻（直前の時計＋経過）。時計が無ければ公開しない（Infinity）。
        const c = this.lastClock ?? clockBefore;
        gameTimeHi = c ? c.gameTime + (end - c.mono) / 1000 : Number.POSITIVE_INFINITY;
      }
      this.status.connected = true;
      this.status.lastOkMono = end;
      this.status.lastError = null;
      this.status.counts[t.kind] = (this.status.counts[t.kind] ?? 0) + 1;
      t.fails = 0;
      t.next = start + t.everyMs;
      this.onFrame({ sourceId: this.sourceId, kind: t.kind, payload: r.body, reqStartMono: start, reqEndMono: end, gameTimeHi, provenance: t.kind === "activeplayer" ? "activeplayer" : "liveclient" });
      if (t.kind === "playerlist" && Array.isArray(r.body)) void this.pollPlayerScores(r.body);
    } catch (e: any) {
      t.fails++;
      this.status.lastError = `${t.kind}: ${e?.code ?? e?.message ?? e}`;
      if (t.kind === "gamestats") {
        this.status.connected = false;
        this.lastClock = null;
        this.clockGeneration++;
      }
      t.next = performance.now() + Math.min(8000, t.everyMs * 2 ** Math.min(t.fails, 5));
    } finally {
      t.inflight = false;
    }
  }

  private async pollPlayerScores(roster: { riotId?: unknown }[]) {
    const start = performance.now();
    if (this.scorePollInFlight || start < this.nextScorePoll || !this.lastClock) return;
    const ids = [...new Set(roster.map(p => p.riotId).filter((id): id is string => typeof id === "string" && id.includes("#")))].slice(0, 10);
    if (!ids.length) return;
    const generation = this.clockGeneration;
    this.scorePollInFlight = true;
    this.nextScorePoll = start + 1000;
    const scores: [string, number][] = [];
    try {
      // Keep sockets available for the game clock and regular roster.
      for (let i = 0; i < ids.length && generation === this.clockGeneration; i += 2) {
        await Promise.all(ids.slice(i, i + 2).map(async id => {
          const r = await getJson(`/liveclientdata/playerscores?riotId=${encodeURIComponent(id)}`).catch(() => null);
          const cs = r?.body?.creepScore;
          if (r?.status === 200 && Number.isSafeInteger(cs) && cs >= 0) scores.push([id, cs]);
        }));
      }
      const clock = this.lastClock;
      const end = performance.now();
      if (!clock || !this.timer || generation !== this.clockGeneration || !scores.length || end - start > 2000) return;
      const gameTimeHi = clock.gameTime + (end - clock.mono) / 1000;
      this.status.counts.playerscores = (this.status.counts.playerscores ?? 0) + scores.length;
      this.onFrame({ sourceId: this.sourceId, kind: "playerscores", payload: Object.fromEntries(scores),
        reqStartMono: start, reqEndMono: end, gameTimeHi, provenance: "liveclient" });
    } finally {
      this.scorePollInFlight = false;
    }
  }

  /** API が報告する現在のゲーム時刻（外挿は最大1.5秒まで）。 */
  apiGameTime(nowMono = performance.now()): number | null {
    if (!this.lastClock) return null;
    const dt = (nowMono - this.lastClock.mono) / 1000;
    if (dt > 1.5) return null;
    return this.lastClock.gameTime + dt;
  }
}
