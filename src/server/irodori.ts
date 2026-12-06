// Irodori-TTS（MIT・ローカル GPU）。既定は説明文（caption）だけで作る2つの声（実況・解説）。
// 話者プロファイルは本人の許諾とエンジンに登録された参照 WAV が揃った役に限る。
// 声の作り方: 説明文（caption）と seed で決まる声を、盛り上がりの段（1〜5）ごとに説明文と話す速さだけ変える。
// 参照音声（IRODORI_VOICES に置いた WAV。このリポジトリには含めない。持ち込み）があれば、それを付けて段を変えても同じ声に近づける
// （話者埋め込みの類似度は参照ありで 0.89〜0.92、なしで 0.78〜0.84。測定: tools/voicelab/README.md）。参照が無くても動く。
// 長さ: 参照音声つきだと、モデルが予測する長さが台詞によらず約4秒になり、短い台詞の余りに意味のない声が入る（「ダブルキル！」が
// 4.2秒の別の言葉になった。r4）。そこで長さを台詞の量と段の速さから計算して seconds で渡す（日本語の実況の話速に合わせた値）。
// サーバー: tools/voicelab/irodori_local_server.py（127.0.0.1:8088、POST /speak）。LOLB_IRODORI_SERVER と LOLB_IRODORI_PY を設定したときだけ、止まっていれば1回だけ切り離して起動する。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Role } from "./commentary.js";
import { wavSeconds, type Synth, type SynthOpts, type TtsBackend, type Voice } from "./tts.js";
import { planIrodoriProfiles } from "./voices.js";

/** 台詞の優先度（commentary.ts の 1〜10）→ 盛り上がりの段（1〜5）。優先度から段を決める */
export function hypeOf(priority: number | undefined): 1 | 2 | 3 | 4 | 5 {
  const p = priority ?? 3;
  return p >= 9 ? 5 : p >= 8 ? 4 : p >= 6 ? 3 : p >= 4 ? 2 : 1;
}

/** 読む量の目安（かな=1・漢字=1.6・英数字=0.8。記号と空白は0）。音の拍の数に近づけるための粗い値 */
export function speechUnits(text: string): number {
  let u = 0;
  for (const ch of text) {
    if (/[ぁ-ヿ]/.test(ch)) u += /[ゃゅょャュョァィゥェォぁぃぅぇぉ]/.test(ch) ? 0.3 : 1;
    else if (/[一-鿿々]/.test(ch)) u += 1.6;
    else if (/[0-9A-Za-z０-９Ａ-Ｚａ-ｚ]/.test(ch)) u += 0.8;
  }
  return u;
}

/** 台詞の長さ（秒）。rate は1秒に読む量（speechUnits の単位）。最短 1.1秒（それより短いと「キル」が「チル」になる） */
export function irodoriSeconds(text: string, rate: number): number {
  return Math.round(Math.min(20, Math.max(1.1, speechUnits(text) / rate + 0.3)) * 100) / 100;
}

/** 段4以上の台詞の書き方: 文末の「！」を「っ！」にして勢いでつなぐ。読点は消さない（消すと読み崩れた。声の聞き比べ v1・v2） */
export function spokenText(text: string, hype: number): string {
  return hype < 4 ? text : text.replace(/([^っッー！!])([！!])/g, "$1っ$2");
}

/** 役ごとの声の設計。基準の声（ref）と seed は固定し、段で変えるのは説明文の後半・話す速さ（rate）と、段4〜5の参照音声（叫んでいる同じ声）。
 *  参照音声（ref）は持ち込み。既定の名前だけを置き、ファイルは同梱しない。サーバーの voices/ に同名の WAV があれば使い、無ければ参照なしで合成する。 */
export const IRODORI_VOICES: Record<Role, { ref: string; seed: number; base: string; hype: Record<1 | 2 | 3 | 4 | 5, { cap: string; rate: number; ref?: string; emoji?: string }> }> = {
  pbp: {
    ref: "caster_pbp_v0.wav", seed: 101,
    base: "若い男性のeスポーツ実況アナウンサー。明るく張りのある声で、文節で切らずに一息で滑らかにつなぎ、キーワードに向けて音程を上下させる生放送の実況。",
    hype: {
      1: { cap: "力みを抜いた明瞭な声で、隣の解説者に話しかけるような自然な会話のテンポ。", rate: 7.4 },
      2: { cap: "少し前のめりに、はきはきと流れるように話す。", rate: 8.0 },
      3: { cap: "緊張感が高まり、前のめりに声を張り始めて早口になる。", rate: 8.8, emoji: "💪" },
      4: { cap: "一気に声の音程を跳ね上げ、喉を開いた大声で、興奮して畳みかけるように早口で叫ぶ。", rate: 9.4, ref: "caster_pbp_hot_v1.wav", emoji: "💥⏩" },
      // 速すぎる（v1 の 10.4）と読み崩れが増えた（一致率 0.915）。9.8 で一致率 0.96〜0.97
      5: { cap: "声が裏返る寸前まで音程が高く跳ね上がり、絶叫に近い大声で、息をつく間もなく早口でまくし立てる。息遣いが荒い。", rate: 9.8, ref: "caster_pbp_hot_v1.wav", emoji: "😱⏩" },
    },
  },
  color: {
    // v0（低く落ち着いた声）は「予告編のナレーターのように重く遅い」と毎回言われたので、明るめの中音域の声（v1、seed 202）に替えた（聞き比べ v11）
    ref: "caster_color_v1.wav", seed: 202,
    base: "30代の男性のeスポーツ解説者。明るめの中音域の声で、隣の実況と気さくに会話するように、テンポよく要点を話す。生放送の解説らしい自然な口調。",
    hype: {
      // 8.0 以上にすると読み崩れた（v3: 一致率 0.894）
      1: { cap: "穏やかだがテンポよく説明する。", rate: 7.0 },
      2: { cap: "要点をはっきり、テンポよく説明する。", rate: 7.2 },
      3: { cap: "少し熱が入り、感心したように話す。", rate: 7.6 },
      4: { cap: "熱が入って声が大きくなり、早口で話す。", rate: 8.2, emoji: "😲" },
      5: { cap: "思わず声が高く大きくなり、興奮して早口で感嘆する。", rate: 8.6, emoji: "😲" },
    },
  },
};

export class IrodoriTts implements TtsBackend {
  /** 次の声に残す持ち時間（ミリ秒）。Windows の声は 1文 1秒未満で読める */
  static FALLBACK_MS = 1200;
  /** 続けて何回間に合わなければ飛ばすか・何ミリ秒飛ばすか */
  static SLOW_LIMIT = 2;
  static SLOW_SKIP_MS = 30_000;
  readonly name = "irodori";
  readonly credit = null; // MIT。出力音声にクレジットの義務は無い（モデルの出典は README に記載）
  lastError: string | null = null;
  private ok = false;
  private triedAt = 0;
  private launched = false;
  private have = new Set<string>();
  private slowCount = 0;
  private slowUntil = 0;
  constructor(
    readonly base = process.env.LOLB_IRODORI_URL ?? "http://127.0.0.1:8088",
    private server = process.env.LOLB_IRODORI_SERVER ?? "",
    private python = process.env.LOLB_IRODORI_PY ?? "",
    readonly speakerProfiles = planIrodoriProfiles(),
  ) {}

  private voices(): Record<Role, Voice> {
    return { pbp: { id: -101, label: "Irodori（独自の実況の声）" }, color: { id: -202, label: "Irodori（独自の解説の声）" } };
  }

  /** 止まっていれば1回だけ起動する。Node から直接切り離すと CUDA の読み込みで止まるので、PowerShell の Start-Process を使う（2026-11-20 実測） */
  private launch() {
    if (this.launched || process.platform !== "win32" || process.env.LOLB_IRODORI_AUTOSTART === "0") return;
    if (!this.server || !this.python || !existsSync(this.server) || !existsSync(this.python)) { this.lastError = "Irodori のサーバーが未設定（LOLB_IRODORI_SERVER・LOLB_IRODORI_PY）か、見つからない"; return; }
    this.launched = true;
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const cwd = this.server.replace(/[\\/][^\\/]+$/, "") + "/irodori";
    const log = this.server.replace(/\.py$/, ".log"), err = this.server.replace(/\.py$/, ".err.log");
    const cmd = `$env:PYTHONUNBUFFERED='1'; Start-Process -FilePath ${q(this.python)} -ArgumentList '-u',${q(this.server)} -WorkingDirectory ${q(cwd)} -WindowStyle Hidden -RedirectStandardOutput ${q(log)} -RedirectStandardError ${q(err)}`;
    try { spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { windowsHide: true, detached: true, stdio: "ignore" }).unref(); } catch (e: any) { this.lastError = String(e?.message ?? e); }
  }

  async ready(): Promise<Record<Role, Voice> | null> {
    if (this.ok) return this.voices();
    if (Date.now() - this.triedAt < 15_000) return null;
    this.triedAt = Date.now();
    try {
      const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(1200) });
      const j: any = r.ok ? await r.json() : null;
      if (!j?.ok) throw new Error(`health ${r.status}`);
      this.have = new Set(j.voices ?? []);
      this.ok = true; this.lastError = null;
      return this.voices();
    } catch (e: any) {
      this.lastError = String(e?.message ?? e);
      if (/fetch failed|ECONNREFUSED|abort|timeout/i.test(this.lastError)) this.launch();
      return null;
    }
  }

  async synth(text: string, role: Role, opts: SynthOpts = {}): Promise<Synth | null> {
    const v = await this.ready();
    if (!v) return null;
    const hy = hypeOf(opts.priority), spec = IRODORI_VOICES[role], h = spec.hype[hy];
    let profile = this.speakerProfiles[role];
    if (profile && !this.have.has(profile.refWav)) profile = undefined;
    const ref = profile?.refWav ?? (h.ref && this.have.has(h.ref) ? h.ref : this.have.has(spec.ref) ? spec.ref : undefined); // 参照 WAV はサーバーにあるものだけ使う（無ければ説明文だけで合成）
    const said = (h.emoji ?? "") + spokenText(text, hy); // 絵文字は話し方の指定（Irodori の ALLOWED_ANNOTATION_EMOJIS: 💪力強く・💥勢いよく・⏩早口・😱絶叫・😲驚き）。読む量には数えない
    const steps = profile?.num_steps ?? (Number(process.env.LOLB_IRODORI_STEPS) || undefined);
    // GPU が混んでいて続けて間に合わなかったら、しばらく Irodori を飛ばして次の声（Windows の声など）に読ませる。
    // 2026-11-20: 別の検証と GPU を取り合い、1文 1〜16秒かかって持ち時間を使い切り、連鎖の次の声に回る時間が残らず声が0件になった
    if (Date.now() < this.slowUntil) { this.lastError = "GPU が混んでいて間に合わないので一時的に飛ばしている"; return null; }
    // 持ち時間の一部（FALLBACK_MS）は次の声のために残す。AbortSignal.timeout は整数でないと例外を投げる
    const budget = Math.round(Math.max(300, Math.min(6000, (opts.budgetMs ?? 6000) - IrodoriTts.FALLBACK_MS)));
    const t0 = Date.now();
    const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(budget)]) : AbortSignal.timeout(budget);
    try {
      const r = await fetch(`${this.base}/speak`, {
        method: "POST", headers: { "content-type": "application/json" }, signal,
        body: JSON.stringify({ text: said, caption: (profile?.caption ?? spec.base) + h.cap, ref_wav: ref, seed: spec.seed, seconds: irodoriSeconds(said, profile?.rate ?? h.rate), ...(steps ? { num_steps: steps } : {}) }),
      });
      if (!r.ok) throw new Error(profile ? `speak ${r.status}` : `speak ${r.status} ${(await r.text()).slice(0, 120)}`);
      const wav = Buffer.from(await r.arrayBuffer());
      this.slowCount = 0;
      if (process.env.LOLB_IRODORI_DEBUG === "1") console.log(`[irodori] ok ${role} p${opts.priority} ${Date.now() - t0}ms budget=${budget} ${text.slice(0, 20)}`);
      return { wav, sec: wavSeconds(wav), voice: profile ? { id: v[role].id, label: "Irodori（許諾済み合成音声）" } : v[role] };
    } catch (e: any) {
      this.lastError = String(e?.message ?? e);
      if (process.env.LOLB_IRODORI_DEBUG === "1") console.log(`[irodori] NG ${role} p${opts.priority} ${Date.now() - t0}ms budget=${budget} ${this.lastError} ${text.slice(0, 20)}`);
      if (!/abort|timeout/i.test(this.lastError)) this.ok = false; // サーバーが止まったら次は確かめ直す
      else if (!opts.signal?.aborted && ++this.slowCount >= IrodoriTts.SLOW_LIMIT) { this.slowCount = 0; this.slowUntil = Date.now() + IrodoriTts.SLOW_SKIP_MS; }
      return null;
    }
  }
}
