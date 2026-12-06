// 「テスト音声」: 試合の前に、実況の声が CASTER（OBS）→ Discord へ届くかを確かめるため、固定の 1 行だけを実況席の声で出す。
// 声の門番（castroute）は迂回しない。門番が通らなければ声を作らず、理由を返す。新しい音の経路は作らず、本番の /cast-sse へ流す。
// 判定と配信の組み立てだけをここに置き（main.ts の状態は依存として受ける）、偽の tts で試験できるようにする。
import type { Synth, SynthOpts } from "./tts.js";

export const TEST_VOICE_TEXT = "テスト音声です。実況の声が聞こえていたら、友達はスタンプで教えてください。";
export const TEST_VOICE_REPEAT_MS = 5000;

export type TestVoiceRole = "pbp" | "color";
export interface TestVoiceMsg {
  id: string; cueId: string; role: string; text: string; audio: string | null; sec: number; voice: string | null; backend?: string;
  display: string | null; named: boolean; credit: string | null; at: number; gen: number; epoch: number; playBy: number; wall: string;
  move: string; basis: string; synthMs?: number; route: string;
}
export interface TestVoiceResult {
  status: number;
  body: { ok: boolean; why?: string; route: string; sec?: number; backend?: string; id?: string; cueId?: string };
}
export interface TestVoiceDeps {
  casting(): boolean;
  voiceOk(): boolean;
  route(): { state: string; why: string };
  gameOngoing(): boolean;
  speaking(): boolean;
  setSpeaking(v: boolean): void;
  /** 単調時計（performance.now）。実況の順番待ちが空く時刻 busyUntil と同じ時計 */
  mono(): number;
  busyUntil(): number;
  setBusyUntil(mono: number): void;
  casterClients(): number;
  epoch(): number;
  generation(): number;
  /** 声の合成。失敗は null */
  synth(text: string, role: TestVoiceRole, opts: SynthOpts): Promise<(Synth & { backend?: string; synthMs?: number; display?: string; named?: boolean; credit?: string | null }) | null>;
  signal(): AbortSignal;
  /** id（"c" + 連番）を 1 つ進めて、その連番を返す。cueId の重複を避ける */
  nextSeq(): number;
  /** 合成した音を保存して CASTER へ配る（音の保存・ログ・SSE は main.ts の既存の仕組み） */
  publish(msg: TestVoiceMsg, wav: Buffer): void;
  now(): number;
}

export function createTestVoice(d: TestVoiceDeps) {
  let lastAt = -Infinity;
  const refuse = (status: number, why: string): TestVoiceResult => ({ status, body: { ok: false, why, route: d.route().state } });
  return async function testVoice(role: TestVoiceRole = "pbp"): Promise<TestVoiceResult> {
    // 判定の順は固定（先に当たった条件で止める）。声を作る前に全部確かめる
    if (!d.casting()) return refuse(409, "実況・解説が停止中");
    if (!d.voiceOk()) return refuse(409, d.route().why);
    if (d.gameOngoing()) return refuse(409, "試合中は本物の実況と重なるので出さない");
    if (d.speaking() || d.mono() < d.busyUntil()) return refuse(409, "実況の発話中");
    if (d.now() - lastAt < TEST_VOICE_REPEAT_MS) return refuse(429, "直前に出したばかり（5 秒あけてください）");
    if (d.casterClients() === 0) return refuse(409, "OBS の CASTER ブラウザーソースが /cast-sse に接続していない（OBS の CASTER を更新）");
    lastAt = d.now();
    const epoch = d.epoch();
    d.setSpeaking(true);
    try {
      const s = await d.synth(TEST_VOICE_TEXT, role, { budgetMs: 6000, signal: d.signal(), priority: 9 });
      // 字幕だけにして ok を返さない（声が出ていないのに成功に見せない）
      if (!s) return refuse(502, "音声の合成に失敗（tts.errors() を参照）");
      // 合成の最中に停止（stopCast）が入ったら、その音はもう鳴らせない
      if (epoch !== d.epoch() || d.signal().aborted) return refuse(409, "合成の途中で実況が停止された");
      const seq = d.nextSeq();
      const id = `c${seq}`;
      const msg: TestVoiceMsg = {
        id, cueId: `test-voice:${seq}`, role, text: TEST_VOICE_TEXT, audio: `/cast/audio/${id}.wav`, sec: s.sec, voice: s.voice.label,
        backend: s.backend, display: s.display ?? null, named: s.named ?? false, credit: s.credit ?? null, at: 0, gen: d.generation(), epoch,
        playBy: d.now() + 5000, wall: new Date(d.now()).toISOString(), move: "test-voice", basis: "observed", synthMs: s.synthMs, route: d.route().state,
      };
      d.setBusyUntil(d.mono() + s.sec * 1000 + 350); // 直後の実況と重ねない
      d.publish(msg, s.wav);
      return { status: 200, body: { ok: true, route: msg.route, sec: s.sec, backend: s.backend, id, cueId: msg.cueId } };
    } catch (e: any) {
      return refuse(502, `音声の合成で例外: ${String(e?.message ?? e).slice(0, 80)}`);
    } finally { d.setSpeaking(false); }
  };
}
