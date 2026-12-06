// 声の合成。役（実況 pbp／解説 color）ごとに、どのエンジン・どの声・どの名前で読んだかを発話ごとに返す（v8 V1）。
// エンジン:
//   - AivisNamed: 許諾の揃った「名前付きの声」（Style-Bert-VITS2 → AIVMX → AivisSpeech Engine、既定 127.0.0.1:10101）。voices.ts の照合を通った役だけ
//   - Tts: VOICEVOX 互換（VOICEVOX Nemo、既定 127.0.0.1:50121）。汎用の声。規約のクレジットを出す
//   - WinTts: Windows 標準の日本語音声（Ayumi＝実況・Ichiro＝解説）。汎用の声
// 期限: 各発話は「読める最後の時刻」から HTTP の待ち時間を配る（固定の 4秒・8秒を直列に待たない）。期限を過ぎた要求は捨てる。
// 実在の人の声は、本人（または権利者）の許諾の記録が揃ったときだけ voices.ts 経由で使う。名前や順番から推測して割り当てない。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Role } from "./commentary.js";
import { ROOT } from "./paths.js";
import { planVoices, verifyAgainstSpeakers, type RoleVoicePlan, type SpeakerProfile } from "./voices.js";

export interface Voice { id: number; label: string }
export interface Synth { wav: Buffer; sec: number; voice: Voice; display?: string }
export interface SynthOpts { signal?: AbortSignal; /** この発話に使ってよい合成の待ち時間（ms） */ budgetMs?: number; /** 台詞の優先度（1〜10）。盛り上がりの段に使う（Irodori だけ） */ priority?: number }
/** 声のエンジン。どれも同じ形で呼ぶ。 */
export interface TtsBackend {
  readonly name: string;
  readonly speakerProfiles?: Readonly<Partial<Record<Role, SpeakerProfile>>>;
  /** 画面に出すクレジット（規約で要るもの）。無ければ null */
  readonly credit: string | null;
  lastError: string | null;
  /** 役ごとの使える声。片方の役だけ使える場合もある */
  ready(): Promise<Partial<Record<Role, Voice>> | null>;
  synth(text: string, role: Role, opts?: SynthOpts): Promise<Synth | null>;
}
/** 1回の発話の記録。表示と証拠は、この発話ごとの値から作る（全体の「今のエンジン」からは作らない） */
export interface Utterance extends Synth {
  backend: string;
  credit: string | null;
  /** 字幕・操作画面に出す声の名前。汎用の声のときは人名を出さない */
  display: string;
  named: boolean;
  modelHash?: string;
  rightsId?: string;
  synthMs: number;
}

const ROLE_JA: Record<Role, string> = { pbp: "実況", color: "解説" };
// AbortSignal.timeout は整数でないと RangeError を投げる（期限から配る待ち時間は小数になる）ので丸める
const timeout = (ms: number, outer?: AbortSignal) => { const t = AbortSignal.timeout(Math.max(1, Math.round(ms))); return outer ? AbortSignal.any([outer, t]) : t; };

/** VOICEVOX 互換のエンジン（Nemo）。汎用の声。 */
export class Tts implements TtsBackend {
  readonly name = "voicevox";
  readonly credit = "音声: VOICEVOX Nemo"; // Nemo の規約でクレジット表記が必要
  private voices: Record<Role, Voice> | null = null;
  private triedAt = 0;
  lastError: string | null = null;

  constructor(readonly base = process.env.LOLB_TTS_URL ?? "http://127.0.0.1:50121") {}

  async ready(): Promise<Record<Role, Voice> | null> {
    if (this.voices) return this.voices;
    if (Date.now() - this.triedAt < 30_000) return null;
    this.triedAt = Date.now();
    try {
      const r = await fetch(`${this.base}/speakers`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) throw new Error(`speakers ${r.status}`);
      this.voices = pickVoices(await r.json());
      this.lastError = this.voices ? null : "役割に合う声が無い";
      return this.voices;
    } catch (e: any) {
      this.lastError = String(e?.message ?? e);
      return null;
    }
  }

  async synth(text: string, role: Role, opts: SynthOpts = {}): Promise<Synth | null> {
    const v = await this.ready();
    if (!v) return null;
    const voice = v[role];
    const budget = Math.max(300, Math.min(6000, opts.budgetMs ?? 6000));
    const t0 = Date.now();
    try {
      const q = await fetch(`${this.base}/audio_query?speaker=${voice.id}&text=${encodeURIComponent(text)}`, { method: "POST", signal: timeout(budget, opts.signal) });
      if (!q.ok) throw new Error(`audio_query ${q.status}`);
      const query = await q.json();
      // Nemo 用の調整（Aivis では意味が違うので使わない）。実況は速く高めに、解説は落ち着いて
      if (role === "pbp") { query.speedScale = 1.18; query.pitchScale = 0.02; query.intonationScale = 1.25; }
      else { query.speedScale = 1.05; query.intonationScale = 1.05; }
      query.prePhonemeLength = 0.05; query.postPhonemeLength = 0.08;
      const left = budget - (Date.now() - t0);
      if (left < 150) throw new Error("budget");
      const s = await fetch(`${this.base}/synthesis?speaker=${voice.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(query), signal: timeout(left, opts.signal) });
      if (!s.ok) throw new Error(`synthesis ${s.status}`);
      const wav = Buffer.from(await s.arrayBuffer());
      return { wav, sec: wavSeconds(wav), voice };
    } catch (e: any) {
      this.lastError = String(e?.message ?? e);
      if (!/budget|abort|timeout/i.test(this.lastError)) this.voices = null; // エンジンが止まったら次は確かめ直す
      return null;
    }
  }
}

/**
 * 許諾の揃った名前付きの声（AivisSpeech Engine）。役ごとに voices.ts の計画と /speakers を照合し、一致した役だけ使う。
 * AudioQuery はエンジンが返したまま使う（v8 V3.4: まず変更せずに合成し、調整は一項目ずつ測ってから）。
 */
export class AivisNamed implements TtsBackend {
  readonly name = "aivis";
  credit: string | null = null;
  lastError: string | null = null;
  plans: Record<Role, RoleVoicePlan> = planVoices();
  private checkedAt = 0;
  constructor(readonly base = process.env.LOLB_AIVIS_URL ?? "http://127.0.0.1:10101") {}

  /** 設定を読み直し、エンジンの話者と照合する（60秒に1回まで。force で即時） */
  async refresh(force = false): Promise<void> {
    if (!force && Date.now() - this.checkedAt < 60_000) return;
    this.checkedAt = Date.now();
    const plans = planVoices();
    if (plans.pbp.state === "generic" && plans.color.state === "generic") { this.plans = plans; return; }
    try {
      const r = await fetch(`${this.base}/speakers`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) throw new Error(`speakers ${r.status}`);
      const sp = await r.json();
      this.plans = { pbp: verifyAgainstSpeakers(plans.pbp, sp), color: verifyAgainstSpeakers(plans.color, sp) };
      this.lastError = null;
    } catch (e: any) {
      this.lastError = `AivisSpeech Engine に届かない: ${String(e?.message ?? e).slice(0, 80)}`;
      this.plans = Object.fromEntries((["pbp", "color"] as Role[]).map((ro) => [ro, plans[ro].state === "named" ? { ...plans[ro], state: "generic", voice: null, why: this.lastError } : plans[ro]])) as any;
    }
  }

  async ready(): Promise<Partial<Record<Role, Voice>> | null> {
    await this.refresh();
    const out: Partial<Record<Role, Voice>> = {};
    for (const ro of ["pbp", "color"] as Role[]) { const p = this.plans[ro]; if (p.state === "named" && p.voice) out[ro] = { id: p.voice.styleId, label: p.voice.display }; }
    return Object.keys(out).length ? out : null;
  }

  async synth(text: string, role: Role, opts: SynthOpts = {}): Promise<Synth | null> {
    const p = this.plans[role];
    if (p.state !== "named" || !p.voice) return null;
    const id = p.voice.styleId;
    const budget = Math.max(300, Math.min(6000, opts.budgetMs ?? 6000));
    const t0 = Date.now();
    try {
      const q = await fetch(`${this.base}/audio_query?speaker=${id}&text=${encodeURIComponent(text)}`, { method: "POST", signal: timeout(budget, opts.signal) });
      if (!q.ok) throw new Error(`audio_query ${q.status}`);
      const query = await q.json();
      const left = budget - (Date.now() - t0);
      if (left < 150) throw new Error("budget");
      const s = await fetch(`${this.base}/synthesis?speaker=${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(query), signal: timeout(left, opts.signal) });
      if (!s.ok) throw new Error(`synthesis ${s.status}`);
      const wav = Buffer.from(await s.arrayBuffer());
      return { wav, sec: wavSeconds(wav), voice: { id, label: p.voice.display } };
    } catch (e: any) {
      this.lastError = String(e?.message ?? e);
      return null;
    }
  }

  /** 許諾の撤回など: その役の名前付きの声を即時に止める */
  disable(role: Role, why: string) { this.plans[role] = { ...this.plans[role], state: "generic", voice: null, why }; }
}

/** /speakers の一覧から、実況=女声・解説=男声のスタイルを選ぶ。環境変数の指定が先。 */
export function pickVoices(speakers: any[]): Record<Role, Voice> | null {
  const styles: Voice[] = [];
  for (const sp of speakers ?? []) for (const st of sp.styles ?? []) if (typeof st.id === "number") styles.push({ id: st.id, label: `${sp.name}（${st.name}）` });
  if (!styles.length) return null;
  const env = (k: string) => { const n = Number(process.env[k]); return Number.isInteger(n) ? styles.find((s) => s.id === n) ?? null : null; };
  const female = styles.find((s) => /女/.test(s.label)) ?? styles[0];
  const male = styles.find((s) => /男/.test(s.label)) ?? styles.find((s) => s.id !== female.id) ?? female;
  return { pbp: env("LOLB_VOICE_PBP") ?? female, color: env("LOLB_VOICE_COLOR") ?? male };
}

/** WAV（PCM）の長さ（秒）。読めなければ 0。 */
export function wavSeconds(b: Buffer): number {
  if (b.length < 44 || b.toString("ascii", 0, 4) !== "RIFF") return 0;
  let off = 12, byteRate = 0;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4), size = b.readUInt32LE(off + 4);
    if (id === "fmt ") byteRate = b.readUInt32LE(off + 16);
    if (id === "data") return byteRate ? size / byteRate : 0;
    off += 8 + size + (size % 2);
  }
  return 0;
}

/**
 * Windows 標準の日本語音声（OneCore）。tools/wintts.ps1 を1本だけ常駐させ、1行ずつ頼む（毎回の起動待ちを避ける）。
 * 実況=女声（Ayumi→Haruka→Sayaka の順で入っているもの）、解説=男声（Ichiro）。LOLB_WIN_VOICE_PBP / LOLB_WIN_VOICE_COLOR で名前を指定できる。
 */
export class WinTts implements TtsBackend {
  readonly name = "windows";
  readonly credit = null;
  lastError: string | null = null;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private waiters = new Map<string, (m: any) => void>();
  private voices: Record<Role, Voice> | null = null;
  private names: Record<Role, string> | null = null;
  private seq = 0;
  private triedAt = 0;
  constructor(private script = join(ROOT, "tools", "wintts.ps1")) {}

  private start(): boolean {
    if (this.proc && this.proc.exitCode == null) return true;
    if (process.platform !== "win32") { this.lastError = "Windows 以外"; return false; }
    try {
      const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", this.script], { windowsHide: true });
      p.on("exit", () => { for (const w of this.waiters.values()) w({ ok: false, error: "worker exited" }); this.waiters.clear(); this.proc = null; this.voices = null; });
      p.on("error", (e) => { this.lastError = String(e.message); });
      p.stderr.on("data", (d) => { this.lastError = String(d).slice(0, 200); });
      createInterface({ input: p.stdout }).on("line", (l) => {
        try { const m = JSON.parse(l); const w = m.id != null ? this.waiters.get(String(m.id)) : null; if (w) { this.waiters.delete(String(m.id)); w(m); } } catch {}
      });
      this.proc = p;
      return true;
    } catch (e: any) { this.lastError = String(e?.message ?? e); return false; }
  }

  private ask(req: Record<string, any>, ms: number, signal?: AbortSignal): Promise<any> {
    if (!this.start()) return Promise.resolve({ ok: false, error: this.lastError });
    const id = `w${++this.seq}`;
    return new Promise((res) => {
      const done = (m: any) => { clearTimeout(t); signal?.removeEventListener("abort", onAbort); this.waiters.delete(id); res(m); };
      const t = setTimeout(() => done({ ok: false, error: `timeout ${ms}ms` }), ms);
      const onAbort = () => done({ ok: false, error: "aborted" });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.set(id, done);
      this.proc!.stdin.write(JSON.stringify({ ...req, id }) + "\n");
    });
  }

  async ready(): Promise<Record<Role, Voice> | null> {
    if (this.voices) return this.voices;
    if (Date.now() - this.triedAt < 30_000) return null;
    this.triedAt = Date.now();
    const m = await this.ask({ cmd: "voices" }, 15_000);
    if (!m.ok) { this.lastError = m.error; return null; }
    const ja = (m.voices as any[]).filter((v) => String(v.lang).startsWith("ja"));
    const pick = (env: string | undefined, gender: string, order: string[]) =>
      ja.find((v) => v.name === env) ?? order.map((n) => ja.find((v) => v.name === n)).find(Boolean) ?? ja.find((v) => v.gender === gender) ?? ja[0];
    const f = pick(process.env.LOLB_WIN_VOICE_PBP, "Female", ["Microsoft Ayumi", "Microsoft Haruka", "Microsoft Sayaka"]);
    const mm = pick(process.env.LOLB_WIN_VOICE_COLOR, "Male", ["Microsoft Ichiro"]);
    if (!f || !mm) { this.lastError = "日本語の声が入っていない"; return null; }
    this.names = { pbp: f.name, color: mm.name };
    this.voices = { pbp: { id: -1, label: `${f.name}（Windows）` }, color: { id: -2, label: `${mm.name}（Windows）` } };
    this.lastError = null;
    return this.voices;
  }

  async synth(text: string, role: Role, opts: SynthOpts = {}): Promise<Synth | null> {
    const v = await this.ready();
    if (!v || !this.names) return null;
    const ms = Math.max(300, Math.min(8000, opts.budgetMs ?? 8000));
    const m = await this.ask({ text, voice: this.names[role], rate: role === "pbp" ? 1.45 : 1.3, pitch: role === "pbp" ? 1.05 : 0.95 }, ms, opts.signal);
    if (!m.ok || !m.b64) { this.lastError = m.error ?? "no audio"; return null; }
    const wav = Buffer.from(m.b64, "base64");
    return { wav, sec: wavSeconds(wav), voice: v[role] };
  }

  stop() { try { this.proc?.stdin.end(); } catch {} }
}

/** 役ごとに: 名前付きの声（許諾と照合が揃った役だけ）→ 汎用の声の順。どの声で読んだかを発話ごとに返す。 */
export class TtsChain {
  constructor(readonly backends: TtsBackend[], readonly named: AivisNamed | null = null) {}
  /** 操作画面の表示用。発話の名前・クレジットはここではなく Utterance から取る */
  active: TtsBackend | null = null;
  async ready(): Promise<{ backend: string; credit: string | null; voices: Partial<Record<Role, Voice>>; roles: Record<Role, { state: string; why: string; display: string | null }> } | null> {
    const roles = this.roleStatus();
    for (const b of this.backends) { const v = await b.ready(); if (v) { this.active = b; return { backend: b.name, credit: b.credit, voices: v, roles }; } }
    this.active = null;
    return null;
  }
  roleStatus(): Record<Role, { state: string; why: string; display: string | null }> {
    const out = {} as Record<Role, { state: string; why: string; display: string | null }>;
    for (const ro of ["pbp", "color"] as Role[]) { const p = this.named?.plans[ro]; out[ro] = { state: p?.state ?? "generic", why: p?.why ?? "名前付きの声は未設定", display: p?.state === "named" ? p.voice?.display ?? null : null }; }
    return out;
  }
  async synth(text: string, role: Role, opts: SynthOpts = {}): Promise<Utterance | null> {
    const t0 = Date.now();
    const left = () => (opts.budgetMs ?? 8000) - (Date.now() - t0);
    if (this.named) {
      await this.named.refresh();
      const p = this.named.plans[role];
      if (p.state === "named" && p.voice) {
        const s = await this.named.synth(text, role, { signal: opts.signal, budgetMs: left() });
        if (s) return { ...s, backend: "aivis", credit: p.rights?.scopes.credit ?? null, display: p.voice.display, named: true, modelHash: p.voice.modelHash, rightsId: p.rights?.rightsId, synthMs: Date.now() - t0 };
      }
    }
    for (const b of this.backends) {
      if (opts.signal?.aborted || left() < 200) return null;
      const s = await b.synth(text, role, { signal: opts.signal, budgetMs: left(), priority: opts.priority });
      if (s) { this.active = b; return { ...s, backend: b.name, credit: b.credit, display: s.display ?? `${ROLE_JA[role]}（汎用音声）`, named: false, synthMs: Date.now() - t0 }; }
    }
    return null;
  }
  errors() { return Object.fromEntries([...(this.named ? [this.named] : []), ...this.backends].map((b) => [b.name, b.lastError])); }
}
