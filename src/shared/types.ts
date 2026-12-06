// ブラウザー（OBS Browser Source）へ渡す「表示してよい状態」だけの型。
// 生のゲーム応答・選手名・秘密はここに入れない。

export type Side = "ORDER" | "CHAOS"; // ORDER=青（左）, CHAOS=赤（右）
export type Mode = "pov" | "ally" | "spectator" | "postgame" | "fixture" | "idle";
export type Provenance =
  | "liveclient" // Riot Live Client Data API（127.0.0.1:2999）
  | "spectator-hud" // 合成前の観戦フレームの読み取り
  | "activeplayer" // 本人の activePlayer（本人視点のみ）
  | "pov-screen" // 本人視点の自分のスキル欄を OBS の GAME_LIVE の画素から読んだ値（cooldown.ts。本人視点・本人の枠だけ）
  | "match-v5" // 試合後の確定値
  | "fixture" // 模擬データ
  | "operator"; // 操作者の手動入力

/** 値・出典・観測時刻をまとめて持つ。未取得は null（0で埋めない）。 */
export interface Sourced<T> {
  v: T;
  src: Provenance;
  /** 観測したゲーム時刻（秒）。 */
  at: number;
}

export interface ItemView {
  slot: number;
  id: number;
  img: string;
  name: string;
  count: number | null; // スタック数（確認できた値だけ。1は表示しない）
  value: number | null; // Data Dragon の合計価格 × 数
}

export type CdState = "ready" | "cooldown" | "unknown";

export interface SpellView {
  key: string; // SummonerFlash など
  img: string;
  name: string;
  state: Sourced<CdState> | null;
  /** 残り秒数は取得元で確認できたときだけ。 */
  remaining: Sourced<number> | null;
}

export interface PlayerView {
  /** 試合内の安定ID（side+順番）。表示名はチャンピオン名。 */
  id: string;
  side: Side;
  order: number; // チーム内の並び 0..4（ロール未確定でも固定）
  role: string | null; // TOP/JUNGLE/MIDDLE/BOTTOM/UTILITY（確定時のみ）
  /** 選手名（Riot ID のゲーム名。API と観戦画面の両方に出る）。 */
  player: string;
  champ: { key: string; name: string; en: string; img: string; loading: string; ultImg: string };
  level: Sourced<number> | null;
  kda: Sourced<[number, number, number]> | null;
  cs: Sourced<number> | null;
  /** 観戦APIのCSは10刻み。表示で1体刻みに見せない。 */
  csPrecision: number;
  vision: Sourced<number> | null; // 視界スコア
  wards: Sourced<number> | null; // ワード所持数（アイテムcount）
  items: Sourced<ItemView[]> | null;
  trinket: ItemView | null;
  itemValue: Sourced<number> | null; // 装備価値
  /** 所持金（使っていない現金）。Live Client API が返すのは本人（activeplayer）の分だけ。他の9人は取れないので null のまま。 */
  gold: Sourced<number> | null;
  spells: SpellView[];
  keystone: { id: number; img: string; name: string } | null;
  /** 副ルーンのパス（Live Client API の secondaryRuneTree）。API が返さなければ無い・null。 */
  secondary?: { id: number; img: string; name: string } | null;
  ult: { state: Sourced<CdState> | null; remaining: Sourced<number> | null } | null;
  hp: Sourced<{ ratio: number; cur: number | null; max: number | null }> | null;
  resource: Sourced<{ type: string; ratio: number; cur: number | null; max: number | null }> | null;
  /** リソースが無いチャンピオン（バーを畳む） */
  resourceless: boolean;
  dead: Sourced<{ isDead: boolean; respawnAt: number | null }> | null;
  focused: boolean;
}

export const ABILITY_SLOTS = ["Passive", "Q", "W", "E", "R"] as const;
export type AbilitySlot = typeof ABILITY_SLOTS[number];

export interface FocusSkill {
  slot: AbilitySlot;
  name: string;
  img: string;
  /** 本人の Live Client Data API が返した習得ランク。0は未習得、nullは未取得またはパッシブ。 */
  rank: number | null;
  /** クールダウンの状態。Live Client Data API には無い。取得元は2つだけ: (1) 本人視点で注目選手が本人のとき、OBS の GAME_LIVE の自分のスキル欄の画素から読んだ値（pov-screen。Q/W/E/R。読めない・習得0・期限切れは null）、(2) 観戦画面の読み取り（spectator-hud）が R に付けた値。パッシブは常に null（光らせない）。 */
  state: CdState | null;
  /** 残り秒数。読み取りで確認できたときだけ。値が無い間は覆いも数字も出さない。 */
  remaining: number | null;
}

export type FocusStats = Record<"ad" | "ap" | "armor" | "mr" | "as" | "ms", number | null>;

export interface LaneRow {
  blue: PlayerView | null;
  red: PlayerView | null;
  /** 対面比較。両者の同時点の値が揃うときだけ。 */
  diff: { value: number; leader: Side | null; kind: "itemValue" | "gold"; precision: number } | null;
}

export interface TeamView {
  side: Side;
  name: string; // 表示名（独自）
  tag: string;
  kills: Sourced<number> | null;
  towers: Sourced<number> | null;
  grubs: Sourced<number> | null;
  dragons: Sourced<string[]> | null;
  barons: Sourced<number> | null;
  /** 装備価値の合計（通常対戦）／観戦HUDの丸め値（観戦）。kindで区別。 */
  gold: { v: number; kind: "itemValue" | "gold"; precision: number; src: Provenance; at: number } | null;
  baronBuff: { until: number; src: Provenance; /** 獲得時からのゴールド差の伸び（同じ種類・精度の値どうしで比べられたときだけ）。 */ powerplay?: { v: number; precision: number } | null } | null;
  elderBuff: { until: number; src: Provenance } | null;
}

export interface Notice {
  id: string;
  kind: "kill" | "multikill" | "ace" | "firstblood" | "tower" | "inhib" | "dragon" | "baron" | "herald" | "grubs" | "atakhan" | "info";
  side: Side | null;
  title: string;
  sub?: string;
  icon?: string;
  /** 表示開始と期限（ゲーム時刻） */
  at: number;
  until: number;
  /** 実況用: キルの当事者（チャンピオン名。表示名ではない） */
  killer?: string;
  /** multikill の連続数（2〜5） */
  streak?: number;
  victim?: string;
  /** キルフィード用: 倒された側の絵・アシストした選手の絵（チャンピオンの絵。API のイベントから引いたものだけ） */
  victimIcon?: string;
  assistIcons?: string[];
  /** 本人視点（pov）だけ。選手ID（model の PlayerView.id）で本人との関わりを照合する（チャンピオン名は同じ英雄の対戦で区別できない）。
   *  キル: killerId・victimId・assistIds。ドラゴン・バロン・ヘラルド・ファーストブラッド・連続キル: killerId・assistIds。観戦では入らない */
  killerId?: string;
  victimId?: string;
  assistIds?: string[];
  /** 本人視点のとき、本人の選手ID（state.pov.playerId と同じ）。観戦・本人を特定できないときは無い */
  localId?: string;
}

export type SceneName =
  | "waiting"
  | "intro"
  | "picks"
  | "live"
  | "fight"
  | "objective"
  | "replay"
  | "split-live"
  | "split-replay"
  | "ending"
  | "result"
  | "stats"
  | "desk";

export interface SceneView {
  name: SceneName;
  since: number; // performance.now 相当のサーバー単調時刻
  /** リプレイ中なら当時の時計。 */
  replayClock?: string;
  replayLabel?: string;
  /** 2画面: 左右の視点名とどちらが現在か */
  split?: { leftLabel: string; rightLabel: string; liveSide: "left" | "right" };
  card?: { title: string; sub?: string };
}

export interface ResultView {
  winner: Side;
  duration: string;
  confirmed: "program" | "verified"; // Programで決着を見た／確認済み結果
}

export interface StatsView {
  winner: Side | null;
  duration: string;
  rows: { label: string; blue: string; red: string }[];
  damage: { side: Side; champImg: string; value: number; label: string }[] | null;
  goldDiff: { t: number; diff: number }[] | null; // 測定点のみ
  goldDiffSrc: Provenance | null;
  bans: { blue: string[]; red: string[] } | null;
  /** ゴールド差の測定の種類（装備価値の差か、総獲得ゴールドの差か）。測定点が無ければ null */
  goldDiffKind?: "itemValue" | "gold" | null;
  /** ヘラルドの取得数（観戦では取れないので null） */
  heralds?: { blue: number; red: number } | null;
}

/** 待機画面に渡すもの。生の LCU 応答・他人の名前は入れない */
export interface StandbyChamp { key: string; name: string; title: string; img: string; art: string }
export interface StandbyGame { champ: StandbyChamp | null; win: boolean | null; kda: [number, number, number]; cs: number | null; dur: string; ago: string }
export interface StandbyPublic {
  /** 待機の層: frame＝カウントダウンの枠（上帯・左列・大窓・下帯）、sequence＝枠が明けた後の全画面の流れ */
  layer: "frame" | "sequence";
  cycle: number;
  /** 上帯の段階名 */
  stage: string;
  /** 上帯の時計。偽のカウントダウンは出さない（マッチング中の経過・推定待ち・承認だけ） */
  clock: { kind: "searching" | "found" | "accepted"; elapsed: number | null; estimate: number | null; readyLeft: number | null } | null;
  /** 左列: today＝今日の試合、mastery＝得意チャンピオン、program＝番組の流れ */
  left: "today" | "mastery" | "program";
  card: { kind: string; variant: number; start: number; dur: number; fills?: string } | null;
  seq: { kind: string; variant: number; start: number; dur: number; fills?: string; speech: boolean } | null;
  /** 秒（サーバーの壁時計 ms）。区間の残りを描くため */
  now: number;
  /** 待機の相対秒（card・seq の start と同じ単位）。区間の中の進み（番組の流れの今の段）を描くため */
  t: number;
  self: string | null;
  today: StandbyGame[];
  record: { w: number; l: number } | null;
  last: StandbyGame | null;
  rank: { queue: string; tier: string; division: string | null; lp: number; wins: number; losses: number } | null;
  lpTrail: { at: number; label: string; score: number }[];
  mastery: { champ: StandbyChamp; level: number; points: number }[];
  /** 埋め草のチャンピオン紹介（Data Dragon）。variant ごとに別のチャンピオン */
  spotlight: (StandbyChamp & { blurb: string; tags: string[] }) | null;
  patch: string | null;
  /** 直前の試合のハイライト（今の世代の OBS のリプレイ保存だけ。任意のパスは出さない） */
  clip: string | null;
  promo: { head: string; body: string }[];
  bgm: { on: boolean; duck: boolean; now: { title: string; artist: string } | null };
  /** 実況の字幕（待機の実況席の区間だけ） */
  caption: { role: string; text: string } | null;
}

export interface PublicState {
  v: 1;
  generation: number;
  seq: number;
  mode: Mode;
  layout: "broadcast" | "pov";
  showName: string;
  stale: boolean; // データ停止中
  sim?: boolean; // 模擬データ（練習・確認用）で動いている
  clock: { gameTime: number; serverMono: number; validUntilMono: number; paused: boolean } | null;
  teams: [TeamView, TeamView] | null;
  rows: LaneRow[];
  focus: (PlayerView & { stats: FocusStats | null; skills: FocusSkill[]; selected: boolean }) | null;
  pov?: {
    playerId: string;
    matchup: { opponentId: string; basis: "role" | "only-opponent" | "recent-combat" } | null;
    lastCombatAt: number | null;
  } | null;
  notices: Notice[];
  /** 次回出現の試合時計。確定できる条件と実測イベントを確認した残り時間だけ表示する。 */
  objectiveTimers?: { kind: "baron" | "dragon" | "elder"; spawnAt: number }[];
  scene: SceneView;
  result: ResultView | null;
  stats: StatsView | null;
  ddragon: string;
  /** 待機画面（scene=waiting の間だけ） */
  standby?: StandbyPublic | null;
}
