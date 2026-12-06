// ドラフトの台本（模擬。実ゲームの結果ではない）。大会形式1回分＝バン10（うち1回パス）・ピック10・交換1回・ロール設定1回。
// チャンピオン名は cache/ddragon/16.23.1 の en_US_champion.json にある英語名。
import type { Cmd, CmdMeta } from "./draft.js";

export interface DraftStep { t: number; cmd: Cmd & CmdMeta; note: string; shot?: string; shotMode?: "mid-animation" }

const TEAMS = { blue: { name: "青チーム", tag: "BLU" }, red: { name: "赤チーム", tag: "RED" } };
export const DRAFT_START: Cmd & CmdMeta = { cmd: "start", mode: "tournament", teams: TEAMS, gameNo: 3, seriesScore: { blue: 1, red: 1 }, commandId: "fx-start" };

let n = 0; let t = 0;
const S = (cmd: Cmd, note: string, extra: Partial<DraftStep> = {}, dt = 900): DraftStep => ({ t: (t += dt), cmd: { ...cmd, commandId: `fx-${++n}` } as Cmd & CmdMeta, note, ...extra });
const hover = (side: "blue" | "red", champ: string, extra: Partial<DraftStep> = {}) => S({ cmd: "hover", side, champ }, `${side} が ${champ} を仮選択`, extra, 700);
const lock = (side: "blue" | "red", champ?: string, extra: Partial<DraftStep> = {}) => S({ cmd: "lock", side, champ }, `${side} が ${champ ?? "仮選択"} を確定`, extra, 500);
const ban = (side: "blue" | "red", champ: string | null) => S({ cmd: "ban", side, champ }, champ ? `${side} が ${champ} をバン` : `${side} がバンをパス`);

/** 台本。start の後に流す（INTRO の画面は start 直後） */
export const DRAFT_SCRIPT: DraftStep[] = [
  S({ cmd: "next" }, "紹介 → バン1回目", {}, 2000),
  // BAN_1: B R B R B R（赤の3回目はパス）
  hover("blue", "Azir"), lock("blue"),
  ban("red", "Lux"),
  lock("blue", "Akali"),
  hover("red", "Vex", { shot: "BAN_1" }), lock("red"),
  ban("blue", "Hwei"),
  ban("red", null),
  // PICK_1: B1 R1 R2 B2 B3 R3
  hover("blue", "Ornn"), lock("blue"),
  lock("red", "Zaahen"),
  hover("red", "Viego", { shot: "PICK_1" }), lock("red"),
  lock("blue", "Ahri"),
  lock("blue", "Sejuani"),
  lock("red", "Aurelion Sol"),
  // BAN_2: R B R B（最初の手番だけ本当の締切を置く）
  S({ cmd: "deadline", sec: 30 }, "赤の手番に締切30秒（模擬）", {}, 300),
  hover("red", "Taliyah", { shot: "BAN_2" }), lock("red"),
  ban("blue", "Corki"),
  ban("red", "Wukong"),
  ban("blue", "Orianna"),
  // PICK_2: R4 B4 B5 R5
  lock("red", "Jhin"),
  hover("blue", "Kai'Sa", { shot: "PICK_2" }), lock("blue"),
  lock("blue", "Renata Glasc"),
  lock("red", "Nautilus"),
  // FINAL: 青の2番目（アーリ）と3番目（セジュアニ）を交換し、アーリにミッドを付ける
  S({ cmd: "swap", side: "blue", a: 1, b: 2 }, "青の枠1と枠2を同時に交換", { shot: "SWAP", shotMode: "mid-animation" }, 1500),
  S({ cmd: "setRole", side: "blue", slot: 2, role: "MID" }, "青の枠2にミッドを設定", { shot: "FINAL" }, 400),
  S({ cmd: "next" }, "FINAL → LOADING", { shot: "LOADING" }, 3000),
];

/** 期待する手番の順（仕様: B R B R B R / B R R B B R / R B R B / R B B R） */
export const EXPECTED_ORDER = "B R B R B R B R R B B R R B R B R B B R".split(" ");

export interface NegativeCase {
  id: string; mode: "tournament" | "normal"; ownSide?: "blue" | "red";
  prelude: Cmd[]; probe: (revision: number) => Cmd & CmdMeta;
  expect: { refused: RegExp } | { accepted: true; hiddenChamp: string };
}
const start = (mode: "tournament" | "normal"): Cmd => ({ cmd: "start", mode, teams: TEAMS, ownSide: "blue" });
export const NEGATIVES: NegativeCase[] = [
  { id: "相手の手番でのロック", mode: "tournament", prelude: [start("tournament"), { cmd: "next" }], probe: () => ({ cmd: "lock", side: "red", champ: "Ahri" }), expect: { refused: /手番/ } },
  { id: "チャンピオンの重複（バン済みをピック枠で）", mode: "tournament",
    prelude: [start("tournament"), { cmd: "next" }, { cmd: "ban", side: "blue", champ: "Azir" }, { cmd: "ban", side: "red", champ: "Lux" }, { cmd: "ban", side: "blue", champ: "Akali" }, { cmd: "ban", side: "red", champ: "Vex" }, { cmd: "ban", side: "blue", champ: "Hwei" }, { cmd: "ban", side: "red", champ: null }],
    probe: () => ({ cmd: "lock", side: "blue", champ: "Azir" }), expect: { refused: /すでに/ } },
  { id: "知らないチャンピオン", mode: "tournament", prelude: [start("tournament"), { cmd: "next" }], probe: () => ({ cmd: "hover", side: "blue", champ: "NoSuchChampion" }), expect: { refused: /知らない/ } },
  { id: "古い revision", mode: "tournament", prelude: [start("tournament"), { cmd: "next" }, { cmd: "ban", side: "blue", champ: "Azir" }], probe: (rev) => ({ cmd: "ban", side: "red", champ: "Lux", expectedRevision: rev - 1 }), expect: { refused: /古い revision/ } },
  { id: "通常戦での敵の hover は画面に出さない", mode: "normal", ownSide: "blue",
    prelude: [start("normal"), { cmd: "next" }, { cmd: "ban", side: "blue", champ: "Azir" }], probe: () => ({ cmd: "hover", side: "red", champ: "Lux" }), expect: { accepted: true, hiddenChamp: "Lux" } },
];
