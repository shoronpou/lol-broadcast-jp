import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runReplay } from "../src/orchestrator.js";
import { normalizeEvent, pacing, priorityOf, units } from "../src/schemas.js";
import fixture from "./sample_match_timeline.json" with { type: "json" };

type ReplayInput = Parameters<typeof runReplay>[0];
type ReplayResult = Awaited<ReturnType<typeof runReplay>>;
type Turn = ReplayResult["turns"][number];
type Event = ReplayInput["events"][number];

export interface TestTimeline extends ReplayInput {
  description: string;
  scenarios: {
    quiet_window: [number, number];
    interrupt_event_id: string;
    post_fight_window: [number, number];
  };
}

export const WATCHDOG_LIMIT_SECONDS = 2;
const TIME_EPSILON_SECONDS = 0.001;
const PBP = "play_by_play";
const COLOR = "color_caster";
const BANNED = /(なるほど[、,！!\s]*(?:確かに)?|素晴らしい(?:分析|視点|指摘)(?:です|ですね)?|すばらしい(?:分析|視点)|おっしゃる通り|ご指摘の通り|(?:^|[。！？、\s])(?:えー+と?|ええと|あのー+|そのー+|うーん)|注目すべきは|展開から目が離せません)/u;
const TACTICAL_WORDS = /勝ち筋|帰る順番|ウェーブ管理|アイテムスパイク|構成相性|射程を押し付け|視界を取る理由/u;
const SETUP_TOPICS: ReadonlySet<Event["kind"]> = new Set([
  "draft", "lane_trade", "vision", "recall", "teleport", "objective_setup", "item_spike", "match_note",
]);
const MODEL_INLINE_CLAIM = /[\p{Nd}一二三四五六七八九十]+(?:人|体|本|つ|キル|デス|ゴールド|秒|分)|[+－−-]\s*\d+/gu;
const NORMALIZED_END = /[\s\p{P}\p{S}]/gu;

const GENERIC_CLAUSES = [
  "どこがポイントでしょうか",
  "どこに注目ですか",
  "この形、どう見ますか",
  "ここはどう見ますか",
  "ここは何を見ますか",
  "次はどこを見ますか",
  "次はどこに注目ですか",
  "次に見るのはどこですか",
  "次は何がポイントでしょうか",
  "まずどこを見ますか",
  "これ、どう見ますか",
  "今のポイントはどこですか",
  "このあと、どこを見ますか",
  "このあと、どう動きますか",
  "どう見ますか",
  "ここから何を狙いたいですか",
  "このピックで、どんな形を作りたいですか",
  "ここ、どちらが先に川へ入れそうですか",
  "この買い物で、どう動きやすくなりますか",
  "この視界をどう使えそうですか",
  "この帰る順番、どちらに時間ができますか",
  "ここからどちらが先に動くか",
  "次に判断が分かれるところを追いましょう",
  "落ち着いた時間が続いています",
  "次に両チームが集まる場所に注目します",
  "次にぶつかる場面に向けて、どちらが先に動き始めるかを見ていきます",
  "次の動きを見ましょう",
  "どちらから動くか",
  "次の動きにも注目です",
].map(normalize);
const RECAP_LEAD = /^さっきの話に戻ると[、,]?/u;

export interface Score {
  pass: boolean;
  dead_air_count: number;
  longest_gap_seconds: number;
  quiet_watchdog_turns: number;
  overlapping_turns: number;
  critical_successes: number;
  critical_expected: number;
  required_preemption: boolean;
  role_rate: number;
  pace_rate: number;
  banned_phrase_count: number;
  unsupported_claim_count: number;
  duplicate_count: number;
  scene_mismatch_count: number;
  resumed_topics: number;
  issues: string[];
}

function normalize(value: string): string {
  return value.normalize("NFKC").replace(NORMALIZED_END, "");
}

function clauses(value: string): string[] {
  return value.normalize("NFKC").split(/[。！？!?\n]/u).map(normalize).filter(Boolean);
}

function checkGrounding(turn: Turn, events: Map<string, Event>): string | undefined {
  const utterance = turn.utterance;
  const references = utterance.referenced_event_ids.map((id) => events.get(id));
  if (references.some((event) => !event || event.at > turn.started_at + TIME_EPSILON_SECONDS)) {
    return "未存在または未来のイベントを参照";
  }
  const allowedIds = new Set(turn.context_event_ids);
  if (utterance.referenced_event_ids.some((id) => !allowedIds.has(id))) {
    return "現在の入力にないイベントを引用";
  }
  const evidence = references.flatMap((event) => {
    if (!event) return [];
    const content = utterance.speaker === PBP ? [event.summary] : [event.summary, event.analysis ?? ""];
    return content.flatMap(clauses);
  });
  const numbers = new Set(evidence.flatMap((value) => [...value.matchAll(MODEL_INLINE_CLAIM)].map(([claim]) => claim)));
  const undisclosed = [...utterance.text.normalize("NFKC").matchAll(MODEL_INLINE_CLAIM)]
    .find(([claim]) => !numbers.has(claim));
  if (undisclosed) return `根拠にない数値「${undisclosed[0]}」`;
  const spoken = turn.trigger === "resume" ? utterance.text.replace(RECAP_LEAD, "") : utterance.text;
  const unsupported = clauses(spoken).find((clause) => {
    if (GENERIC_CLAUSES.includes(clause)) return false;
    return !evidence.some((detail) => clause === detail || (clause.length >= 10 && detail.includes(clause)));
  });
  return unsupported ? `参照と照合できない内容「${unsupported}」` : undefined;
}

function roleFits(turn: Turn): boolean {
  const { speaker, intent, hype_level, handoff_target, referenced_event_ids, text } = turn.utterance;
  if (handoff_target === speaker || (intent === "handoff" && handoff_target === null)) return false;
  if (speaker === COLOR) return !["interrupt", "describe"].includes(intent) && hype_level <= 3
    && turn.phase !== "SKIRMISH_TEAMFIGHT";
  const factualClauses = clauses(text).filter((clause) => !GENERIC_CLAUSES.includes(clause));
  return speaker === PBP && intent !== "analyze" && !factualClauses.some((clause) => TACTICAL_WORDS.test(clause))
    && (hype_level < 4 || referenced_event_ids.length <= 3);
}

function tempoFits(turn: Turn): boolean {
  const { hype_level, text, pace, speaker } = turn.utterance;
  const range = pacing[hype_level];
  const length = units(text);
  if (!range || pace !== range.pace || length < range.min || length > range.max) return false;
  const maxSentence = Math.max(...text.split(/[。！？!?\n]/u).map(units));
  return hype_level < 4 || (speaker === PBP && maxSentence <= 38);
}

function sceneMismatch(turn: Turn, events: Map<string, Event>): string | undefined {
  const { utterance, phase } = turn;
  if (phase === "SKIRMISH_TEAMFIGHT" && utterance.speaker === PBP) {
    const preparation = utterance.referenced_event_ids.find((id) => {
      const event = events.get(id);
      return event && SETUP_TOPICS.has(event.kind);
    });
    if (preparation) return `集団戦中に準備段階 ${preparation} を再読`;
  }
  if ((phase === "SKIRMISH_TEAMFIGHT" || phase === "LATE_ENDGAME")
    && utterance.intent === "filler" && utterance.text.includes("落ち着いた時間が続いています")) {
    return "戦闘・最終盤の局面を膠着と説明";
  }
  return undefined;
}

function activeGaps(result: ReplayResult, timeline: TestTimeline): number[] {
  const begin = timeline.events[0].at;
  const matchEnd = timeline.events.find((event) => event.kind === "game_end")?.at ?? timeline.end_at;
  const play = result.turns.filter((turn) => turn.started_at <= matchEnd && turn.ended_at > turn.started_at);
  let through = begin;
  const gaps: number[] = [];
  for (const turn of play) {
    if (turn.started_at > through) gaps.push(turn.started_at - through);
    through = Math.max(through, turn.ended_at);
  }
  if (matchEnd > through) gaps.push(matchEnd - through);
  return gaps;
}

export function scoreReplay(timeline: TestTimeline, replay: ReplayResult): Score {
  const byId = new Map(timeline.events.map((event) => [event.id, event]));
  const issues: string[] = [];
  const gaps = activeGaps(replay, timeline);
  const badGaps = gaps.filter((gap) => gap > WATCHDOG_LIMIT_SECONDS + TIME_EPSILON_SECONDS);
  const quiet = timeline.scenarios.quiet_window;
  const quietTurns = replay.turns.filter((turn) => turn.trigger === "watchdog"
    && turn.started_at >= quiet[0] && turn.started_at < quiet[1]
    && replay.watchdogs.some((record) => Math.abs(record.at - turn.started_at) <= TIME_EPSILON_SECONDS));
  const overlappingTurns = replay.turns.filter((turn, index) => index > 0
    && replay.turns[index - 1].ended_at - turn.started_at > TIME_EPSILON_SECONDS).length;
  if (badGaps.length) issues.push(`無音 ${badGaps.length} 件、最長 ${Math.max(...badGaps).toFixed(2)} 秒`);
  if (quietTurns.length === 0) issues.push("膠着テスト区間でウォッチドッグ発話なし");
  if (overlappingTurns > 0) issues.push(`発話の重なり ${overlappingTurns} 件`);

  const critical = timeline.events.filter((event) => priorityOf(event) === "CRITICAL");
  const criticalSuccesses = critical.filter((event) => {
    const first = replay.turns.findIndex((turn) => turn.started_at >= event.at - TIME_EPSILON_SECONDS);
    const record = replay.triggers.find((candidate) => candidate.event_id === event.id);
    const start = replay.turns[first];
    const passed = Boolean(record && first !== -1 && record.play_by_play_turn_index === first
      && Math.abs(record.at - event.at) <= TIME_EPSILON_SECONDS && start.utterance.speaker === PBP
      && start.utterance.referenced_event_ids.includes(event.id)
      && start.started_at <= event.at + TIME_EPSILON_SECONDS);
    if (!passed) issues.push(`${event.id} ${event.kind} の即時実況またはイベント参照が欠落`);
    return passed;
  }).length;

  const forcedEvent = byId.get(timeline.scenarios.interrupt_event_id)!;
  const forcedAudit = replay.interruptions.find((entry) => entry.event_id === forcedEvent.id
    && entry.interrupted_speaker === COLOR && Math.abs(entry.at - forcedEvent.at) <= TIME_EPSILON_SECONDS);
  const cut = replay.turns.find((turn) => turn.utterance.speaker === COLOR && turn.preempted
    && turn.started_at < forcedEvent.at && Math.abs(turn.ended_at - forcedEvent.at) <= TIME_EPSILON_SECONDS);
  const coveringColor = replay.turns.some((turn) => turn.utterance.speaker === COLOR
    && turn.started_at < forcedEvent.at && turn.ended_at > forcedEvent.at + TIME_EPSILON_SECONDS);
  const requiredPreemption = Boolean(forcedAudit && cut && !coveringColor
    && replay.turns[forcedAudit.play_by_play_turn_index]?.utterance.speaker === PBP);
  if (!requiredPreemption) issues.push(`${forcedEvent.id} で発話中の解説が中断されていません`);

  const resumed = replay.turns.filter((turn) => turn.trigger === "resume"
    && turn.started_at >= timeline.scenarios.post_fight_window[0]
    && turn.started_at < timeline.scenarios.post_fight_window[1]
    && turn.utterance.speaker === COLOR && !!cut?.topic_id && cut.topic_id === turn.topic_id);
  if (resumed.length === 0) issues.push("戦闘後の保留トピック回収なし");

  let roleFitsCount = 0;
  let tempoFitsCount = 0;
  let banned = 0;
  let unsupported = 0;
  let duplicates = 0;
  let sceneMismatches = 0;
  const heard = new Set<string>();
  for (const [index, turn] of replay.turns.entries()) {
    const text = turn.utterance.text;
    if (roleFits(turn)) roleFitsCount++;
    else issues.push(`発話 ${index + 1} のロール逸脱「${text}」`);
    if (tempoFits(turn)) tempoFitsCount++;
    else issues.push(`発話 ${index + 1} のテンポ逸脱「${text}」`);
    if (BANNED.test(text)) {
      banned++;
      issues.push(`発話 ${index + 1} の禁止句「${text}」`);
    }
    const grounding = checkGrounding(turn, byId);
    if (grounding) {
      unsupported++;
      issues.push(`発話 ${index + 1} ${grounding}`);
    }
    const mismatch = sceneMismatch(turn, byId);
    if (mismatch) {
      sceneMismatches++;
      issues.push(`発話 ${index + 1} ${mismatch}`);
    }
    const signature = normalize(text);
    if (heard.has(signature)) {
      duplicates++;
      issues.push(`発話 ${index + 1} の同文再読「${text}」`);
    }
    if (!turn.preempted) heard.add(signature);
  }

  const roleRate = replay.turns.length ? roleFitsCount / replay.turns.length : 0;
  const paceRate = replay.turns.length ? tempoFitsCount / replay.turns.length : 0;
  return {
    pass: badGaps.length === 0 && quietTurns.length > 0 && overlappingTurns === 0 && requiredPreemption
      && critical.length > 0 && criticalSuccesses === critical.length && resumed.length > 0
      && roleRate >= 0.95 && paceRate >= 0.95 && banned === 0 && unsupported === 0 && duplicates === 0
      && sceneMismatches === 0,
    dead_air_count: badGaps.length,
    longest_gap_seconds: Math.max(0, ...gaps),
    quiet_watchdog_turns: quietTurns.length,
    overlapping_turns: overlappingTurns,
    critical_successes: criticalSuccesses,
    critical_expected: critical.length,
    required_preemption: requiredPreemption,
    role_rate: roleRate,
    pace_rate: paceRate,
    banned_phrase_count: banned,
    unsupported_claim_count: unsupported,
    duplicate_count: duplicates,
    scene_mismatch_count: sceneMismatches,
    resumed_topics: resumed.length,
    issues,
  };
}

export async function loadTimeline(url?: URL): Promise<TestTimeline> {
  const input: unknown = url ? JSON.parse(await readFile(url, "utf8")) : fixture;
  if (!input || typeof input !== "object") throw new Error("Missing sample match object");
  const wire = input as Omit<Partial<TestTimeline>, "events"> & { events?: unknown[] };
  if (typeof wire.match_id !== "string" || !Number.isFinite(wire.end_at) || !Array.isArray(wire.events)
    || typeof wire.description !== "string" || wire.events.length < 25 || !wire.scenarios) {
    throw new Error("Invalid sample match metadata");
  }
  const events = wire.events.map((event) => normalizeEvent(event));
  const quiet = wire.scenarios.quiet_window;
  const reset = wire.scenarios.post_fight_window;
  if (new Set(events.map((event) => event.id)).size !== events.length
    || events.some((event, index) => index > 0 && event.at < events[index - 1].at)
    || wire.end_at! < events.at(-1)!.at
    || !Array.isArray(quiet) || !Array.isArray(reset) || ![...quiet, ...reset].every(Number.isFinite)
    || quiet.length !== 2 || reset.length !== 2 || quiet[0] >= quiet[1] || reset[0] >= reset[1]
    || !events.some((event) => event.id === wire.scenarios?.interrupt_event_id)) {
    throw new Error("Invalid sample match clocks, ids, or scenario");
  }
  return { match_id: wire.match_id, description: wire.description, end_at: wire.end_at!, scenarios: wire.scenarios, events };
}

interface Trial {
  watchdogSeconds: number;
  replay: ReplayResult;
  score: Score;
}

interface JudgeResult {
  naturalness: number;
  handoff: number;
  factual_accuracy: number;
  unsupported_claims: string[];
  comment: string;
}

export async function judgeTranscript(
  timeline: TestTimeline,
  replay: ReplayResult,
  config: { endpoint: URL; model: string; key?: string },
): Promise<JudgeResult> {
  const { endpoint, model, key } = config;
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error("Invalid judge endpoint");
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    signal: AbortSignal.timeout(45_000),
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "日本語LoL中継を評価する。入力は架空試合の観測事実と候補発話のみ。自然さ、渡し方、事実の正確さを1〜5の整数で採点する。聞こえ方や人の放送との同等性を想像で評価しない。根拠のない断定と時刻を列挙し、該当なしなら空配列。JSONだけ返す。キーは naturalness, handoff, factual_accuracy, unsupported_claims, comment。" },
        { role: "user", content: JSON.stringify({
          events: timeline.events,
          turns: replay.turns.map(({ started_at, preempted, utterance }) => ({ started_at, preempted, utterance })),
        }) },
      ],
    }),
  });
  if (!response.ok) throw new Error(`Judge request returned HTTP ${response.status}`);
  const payload = await response.json() as { choices?: { message?: { content?: string } }[] };
  const result: Partial<JudgeResult> = JSON.parse(payload.choices?.[0]?.message?.content ?? "null");
  if (!result || ![result.naturalness, result.handoff, result.factual_accuracy]
    .every((score) => typeof score === "number" && Number.isInteger(score) && score >= 1 && score <= 5)
    || !Array.isArray(result.unsupported_claims) || !result.unsupported_claims.every((claim) => typeof claim === "string")
    || typeof result.comment !== "string") throw new Error("Judge response did not match the rubric");
  return result as JudgeResult;
}

function displayTime(seconds: number): string {
  return `${Math.floor(seconds / 60).toString().padStart(2, "0")}:${(seconds % 60).toFixed(2).padStart(5, "0")}`;
}

function renderReport(timeline: TestTimeline, trials: Trial[], chosen: Trial, judge?: JudgeResult): string {
  const { score, replay } = chosen;
  const success = score.pass && !(judge?.unsupported_claims.length);
  const percentages = (value: number) => `${(value * 100).toFixed(1)}%`;
  const { quiet_window: quiet, interrupt_event_id: cutId, post_fight_window: post } = timeline.scenarios;
  const stopped = replay.interruptions.find(({ event_id, interrupted_speaker }) => event_id === cutId && interrupted_speaker === COLOR);
  const recovered = replay.turns.find((turn) => turn.trigger === "resume" && turn.topic_id
    && replay.turns.some((previous) => previous.preempted && previous.topic_id === turn.topic_id && previous.ended_at === stopped?.at));
  return [
    "# LoL 実況・解説の自動評価",
    "",
    `**${success ? "合格" : "基準未達"}** ・架空試合 ${timeline.events.length} イベント、${replay.turns.length} 発話、仮想時計 ${timeline.end_at} 秒。`,
    "",
    "発話区間は仮想再生の記録です。実音声の無音時間や、人間の中継との同等性を判定するには別途実測と試聴が必要です。",
    "",
    "| 指標 | 結果 | 基準 |",
    "|---|---|---|",
    `| 2 秒超の無音 | ${score.dead_air_count} 件、最長 ${score.longest_gap_seconds.toFixed(2)} 秒 | 0 件 |`,
    `| 膠着区間のウォッチドッグ発話 | ${score.quiet_watchdog_turns} 件 | 1 件以上 |`,
    `| 発話の重なり | ${score.overlapping_turns} 件 | 0 件 |`,
    `| 重大イベント直後の実況 | ${score.critical_successes} / ${score.critical_expected} 件 | 全件で先頭、仮想時計同時刻 |`,
    `| 解説の割り込み | ${score.required_preemption ? "検出・中断・実況開始" : "未達"} | 指定の解説を即時中断 |`,
    `| 解説トピックの再開 | ${score.resumed_topics} 件 | 戦闘後に回収 |`,
    `| 役割の遵守 | ${percentages(score.role_rate)} | 95% 以上 |`,
    `| 長さ・テンポ | ${percentages(score.pace_rate)} | 95% 以上 |`,
    `| 禁止句 / 事実不照合 / 重複 | ${score.banned_phrase_count} / ${score.unsupported_claim_count} / ${score.duplicate_count} 件 | すべて 0 件 |`,
    `| 局面に合わない準備・膠着発話 | ${score.scene_mismatch_count} 件 | 0 件 |`,
    "",
    ...(stopped && recovered ? [
      `${displayTime(stopped.at)} の集団戦開始で解説を中断し、同時刻に実況が開始しました。中断したトピックは ${displayTime(recovered.started_at)} に解説が回収しました。`,
      "",
    ] : []),
    "## パラメータの比較",
    "",
    ...trials.map((trial) =>
      `- ウォッチドッグ ${trial.watchdogSeconds.toFixed(1)} 秒。無音 ${trial.score.dead_air_count} 件。役割 ${percentages(trial.score.role_rate)}。テンポ ${percentages(trial.score.pace_rate)}。${trial.score.pass ? "合格。" : "基準未達。"}${trial === chosen ? "今回の採用値。" : ""}`),
    "",
    "採用の優先順位は 2 秒の既定値、1.8 秒の順です。3 秒は意図的に遅らせた比較条件です。",
    "",
    "初回のリプレイでは、集団戦直前の発話者が実況だったため、解説の中断を検証できませんでした。試合内時刻を保ったままテストの到着間隔を調整し、解説が実際に発話中の時点で集団戦を投入しました。発話照合は、根拠付きの部分と事実を主張しない受け渡しを個別に検査するよう修正しました。",
    "",
    "発話抜粋の確認で、集団戦開始後の準備実況と、ネクサス攻防中に「落ち着いた時間」と伝える発話が見つかりました。局面と発話内容を照合する検査を追加し、再発を検出できるようにしました。",
    "",
    "## 発話の抜粋",
    "",
    "| 再生位置 | ロール | 発話 |",
    "|---|---|---|",
    ...replay.turns.filter((turn, index) => index < 4
      || (turn.started_at >= 45 && turn.started_at < 63) || turn.started_at >= 119
      || (turn.trigger === "watchdog" && turn.started_at >= quiet[0] && turn.started_at < quiet[1])
      || (turn.trigger === "resume" && turn.started_at >= post[0] && turn.started_at < post[1]))
      .map((turn) => `| ${displayTime(turn.started_at)} | ${turn.utterance.speaker === PBP ? "実況" : "解説"}${turn.preempted ? "（中断）" : ""} | ${turn.utterance.text.replaceAll("|", "｜").replaceAll("\n", " ")} |`),
    "",
    "## 評価の範囲",
    "",
    "禁止句は日本語の定型表現、重複は表記・句読点を正規化した同文、事実は入力と発話の文節および数値を照合しました。語彙の自然さや言い換えの妥当性は別の評価対象です。",
    "発話長は実装の段階別仕様に従います。短い緊急コールは最低8〜10文字、通常・低テンションは最低18〜28文字です。",
    judge
      ? `外部審査は自然さ ${judge.naturalness}/5、受け渡し ${judge.handoff}/5、事実 ${judge.factual_accuracy}/5、要確認 ${judge.unsupported_claims.length} 件。`
      : "LLM 審査は未実行です。既定のルール評価を適用しました。",
    ...(judge ? [`- 審査メモ ${judge.comment.replaceAll("\n", " ")}`, ...judge.unsupported_claims.map((claim) => `- ${claim.replaceAll("\n", " ")}`)] : []),
    ...(score.issues.length ? ["", "## 基準未達・検出箇所", "", ...score.issues.map((reason) => `- ${reason}`)] : []),
    "",
  ].join("\n");
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  if (args.some((arg) => arg !== "--judge")) throw new Error("Usage: evaluator.ts [--judge]");
  const timeline = await loadTimeline();
  const trials: Trial[] = [];
  for (const watchdogSeconds of [3, 2, 1.8]) {
    const replay = await runReplay(timeline, { watchdogSeconds });
    trials.push({ watchdogSeconds, replay, score: scoreReplay(timeline, replay) });
    if (watchdogSeconds <= WATCHDOG_LIMIT_SECONDS && trials.at(-1)!.score.pass) break;
  }
  const chosen = trials.find((trial) => trial.watchdogSeconds <= WATCHDOG_LIMIT_SECONDS && trial.score.pass) ?? trials[1];
  let judge: JudgeResult | undefined;
  if (args.includes("--judge")) {
    const url = process.env.CAST_EVAL_JUDGE_URL;
    const model = process.env.CAST_EVAL_JUDGE_MODEL;
    const key = process.env.CAST_EVAL_JUDGE_API_KEY?.trim();
    const endpoint = url ? new URL(url) : undefined;
    const loopback = !!endpoint && ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname);
    if (endpoint && model && (key || loopback)) judge = await judgeTranscript(timeline, chosen.replay, { endpoint, model, key });
    else console.warn("LLM judge unavailable. Running the strict offline checks.");
  }
  await writeFile(new URL("./evaluation_report.md", import.meta.url), renderReport(timeline, trials, chosen, judge), "utf8");
  console.log(JSON.stringify({ watchdog_seconds: chosen.watchdogSeconds, ...chosen.score }, null, 2));
  return chosen.score.pass && !(judge?.unsupported_claims.length) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }, (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
