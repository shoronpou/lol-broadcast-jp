// 番組の場面を、試合状態と映像上の出来事（Programに出た時刻まで）で切り替える。
// 優先: 安全な映像確保 → 手動の待機/生/撤回 → 決着保護 → 新しい交戦 → 予定の再生/カード → 既定の生
import type { SceneName, SceneView } from "../shared/types.js";
import { fmtClock } from "./model.js";

export type DirectorInput =
  | { t: "video"; ok: boolean } // 試合映像が来ているか（鮮度）
  | { t: "kill"; gameTime: number }
  | { t: "objective"; gameTime: number }
  | { t: "gameEnd"; gameTime: number }
  | { t: "nexusSeen" } // Programで決着映像を確認（操作者 or 検出）
  | { t: "resultVerified" } // 同じ試合の確定結果を確認
  | { t: "op"; cmd: OpCmd; arg?: any }
  | { t: "newGeneration" };

export type OpCmd =
  | "waiting" | "intro" | "picks" | "live" | "fight" | "replay" | "split-live" | "split-replay"
  | "stats" | "desk" | "emergency-live" | "lock" | "unlock" | "replay-end";

export class Director {
  scene: SceneView = { name: "waiting", since: 0 };
  locked = false;
  /** リプレイ映像・味方映像の入力が本当にあるか。無いのに「リプレイ」「分割」の表示を出すと、生の映像に嘘の表記が乗る。 */
  sources = { replay: false, ally: false };
  /** 直近に断った操作と理由（操作画面に出す）。 */
  refused: { cmd: string; why: string; mono: number } | null = null;
  private lastKillTimes: number[] = [];
  private endHold = false;
  /** GameEnd を受けて決着確認を待っている（または結果を出している）あいだ true */
  get holding(): boolean { return this.endHold; }
  private fightUntil = 0;
  private replayStartedMono = 0;
  private replayMaxMs = 25_000;
  /** 自動ハイライトのリプレイ（arg.protect）: 生の側の新しい交戦・映像の途切れで中断しない（11/25 の実戦: 流し始めて約6秒で打ち切られた）。決着・手動の操作・上限（replayMaxMs）では終わる */
  private replayProtected = false;
  get replayIsProtected(): boolean { return this.replayProtected && ["replay", "split-replay"].includes(this.scene.name); }
  /** 操作者が待機を選んだら、映像が来ても自動で生へ戻さない。 */
  private manualWaiting = false;
  /** 試合が続いているか（LCU の gameflow が InProgress で、まだ決着待ちでない）。main.ts が autopilot から答える。 */
  gameOngoing: () => boolean = () => false;
  /** 映像が途切れ続けて「ゲームが終わった・抜けた」と数えるまでの猶予。Live Client の1回の取りこぼし（0.8秒の timeout で時計が null になる）や
   *  リプレイ保存の瞬間の途切れで、全面の待機カードを出さない。試合が続いている間はもっと長い（ゲームの読み込み・一時停止の固まり）。 */
  videoLostGraceMs = 3_000;
  videoLostOngoingGraceMs = 30_000;
  private videoLostSince: number | null = null;
  /** この時刻（単調時計）まで、映像が来ても待機（覆い）から生へ自動で上げない。ゲーム映像が OBS へ届くまで覆いを保つため（autopilot が開閉。期限で自然に外れる）。 */
  private coverUntil = 0;
  holdCover(ms: number): void { this.coverUntil = ms > 0 ? this.now() + ms : 0; }
  log: { mono: number; from: SceneName; to: SceneName; why: string }[] = [];

  constructor(private now: () => number = () => performance.now()) {}

  private go(name: SceneName, why: string, extra: Partial<SceneView> = {}) {
    if (this.scene.name === name && !extra.replayClock && !extra.card) return;
    if (name !== "replay" && name !== "split-replay") this.replayProtected = false;
    this.log.push({ mono: this.now(), from: this.scene.name, to: name, why });
    if (this.log.length > 200) this.log.shift();
    this.scene = { name, since: this.now(), ...extra };
  }

  input(i: DirectorInput, programTime: number | null): void {
    switch (i.t) {
      case "newGeneration":
        // 次の試合へ古い値・クリップ・結果を持ち越さない
        this.lastKillTimes = []; this.endHold = false; this.fightUntil = 0; this.locked = false; this.manualWaiting = false;
        this.go("waiting", "new-generation");
        return;
      case "video":
        if (i.ok) this.videoLostSince = null;
        else this.videoLostSince ??= this.now();
        if (!i.ok && this.replayIsProtected) return; // リプレイの映像は録画。生の API が途切れても流している最中は切らない（終わった時点でまだ途切れていれば、すぐ待機へ）
        if (!i.ok && !["waiting", "result", "stats", "desk", "intro", "picks"].includes(this.scene.name)) {
          const grace = this.gameOngoing() ? this.videoLostOngoingGraceMs : this.videoLostGraceMs;
          if (this.now() - (this.videoLostSince ?? this.now()) >= grace) this.go("waiting", "video-lost");
        }
        else if (i.ok && this.scene.name === "waiting" && !this.endHold && !this.locked && !this.manualWaiting && this.now() >= this.coverUntil) this.go("live", "video-ok");
        return;
      case "op":
        return this.op(i.cmd, i.arg, programTime);
      case "gameEnd":
        // GameEnd は終了待ちの合図。勝敗はまだ出さない。実機では決着後も毎 tick 届くので、2回目以降は場面を動かさない
        //（結果・戦績・実況席・待機を ending へ巻き戻さない）。次の試合の世代（newGeneration）で endHold は外れる
        if (this.endHold) return;
        this.endHold = true;
        if (!["replay", "split-replay"].includes(this.scene.name)) this.go("ending", "game-end-hold");
        else this.go("ending", "game-end-abort-replay");
        return;
      case "nexusSeen":
        if (this.endHold) this.go("result", "nexus-on-program");
        return;
      case "resultVerified":
        if (this.endHold && this.scene.name !== "result") this.go("result", "verified-result");
        return;
      case "kill": {
        if (this.endHold || this.locked) return;
        this.lastKillTimes = this.lastKillTimes.filter((t) => i.gameTime - t < 12).concat(i.gameTime);
        // 交戦: 12秒以内に2キル以上。リプレイ中なら中断して生へ。
        if (this.lastKillTimes.length >= 2) {
          this.fightUntil = i.gameTime + 9;
          if (this.replayIsProtected) return;
          if (["replay", "split-replay"].includes(this.scene.name)) this.go("fight", "new-fight-abort-replay");
          else if (["live", "objective", "split-live"].includes(this.scene.name)) this.go("fight", "fight");
        }
        return;
      }
      case "objective":
        if (!this.endHold && !this.locked && this.scene.name === "live") this.go("objective", "objective");
        return;
    }
  }

  tick(programTime: number | null): void {
    if (programTime == null) return;
    const n = this.scene.name;
    if (n === "fight" && programTime > this.fightUntil && !this.locked) this.go("live", "fight-over");
    if (n === "objective" && this.now() - this.scene.since > 8000) this.go("live", "objective-over");
    if ((n === "replay" || n === "split-replay") && this.now() - this.replayStartedMono > this.replayMaxMs) this.go("live", "replay-timeout");
  }

  private op(cmd: OpCmd, arg: any, programTime: number | null) {
    if (cmd !== "lock" && cmd !== "unlock") this.manualWaiting = cmd === "waiting";
    switch (cmd) {
      case "emergency-live":
        this.locked = false;
        this.go(this.endHold ? "ending" : "live", "emergency-live");
        return;
      case "lock": this.locked = true; return;
      case "unlock": this.locked = false; return;
      case "replay":
      case "split-replay": {
        if (this.endHold) return; // 決着保護中はリプレイしない
        if (!this.sources.replay) { this.refused = { cmd, why: "replay-source-unavailable", mono: this.now() }; return; }
        const when = typeof arg?.gameTime === "number" ? arg.gameTime : null;
        this.replayStartedMono = this.now();
        // 上限は、流す長さ＋切り替え・頭出し・手前のキーフレームの余裕。OBS が実際に止める（ObsReplay）より先に切ると、暗転なしで生へ落ちる
        this.replayMaxMs = (arg?.durationSec ?? 20) * 1000 + (arg?.slackMs ?? 1500);
        this.replayProtected = arg?.protect === true;
        this.go(cmd, "op-replay", { replayClock: when != null ? fmtClock(when) : undefined, replayLabel: "リプレイ",
          split: cmd === "split-replay" ? { leftLabel: "LIVE", rightLabel: "リプレイ", liveSide: "left" } : undefined });
        return;
      }
      case "replay-end":
        if (this.scene.name === "replay" || this.scene.name === "split-replay") this.go("live", "replay-end");
        return;
      case "split-live":
        if (!this.sources.ally) { this.refused = { cmd, why: "ally-source-unavailable", mono: this.now() }; return; }
        this.go("split-live", "op", { split: { leftLabel: arg?.left ?? "本人", rightLabel: arg?.right ?? "味方", liveSide: "left" } });
        return;
      case "intro":
        this.go("intro", "op", { card: { title: arg?.title ?? "まもなく試合開始", sub: arg?.sub } });
        return;
      case "stats":
        this.go("stats", "op"); return;
      case "fight":
        if (this.endHold) return;
        this.fightUntil = (programTime ?? 0) + 9;
        this.go("fight", "op"); return;
      default:
        if (this.endHold && cmd === "live") return;
        this.go(cmd as SceneName, "op");
    }
  }
}
