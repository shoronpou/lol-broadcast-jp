// 本人のスキル欄のクールダウンを「画面から読む／枠に使う」ための入口の条件。純粋な関数で、読む側（main.ts）と使う側（model.ts の build）が同じものを使う。
// 規約の判断:観戦・リプレイ・本人以外の注目選手のときは、同じ画素が他の選手（敵を含む）の HUD のことがあり、
// Riot の禁止例「敵のクールダウンの追跡」に当たりうるため、読まない・使わない。警告・音声・実況には使わない（枠に出すだけ）。
import type { Mode } from "../shared/types.js";

/** リプレイ中の場面。この間は GAME_LIVE の画素を読まない・使わない */
export const REPLAY_SCENES: readonly string[] = ["replay", "split-replay"];

export interface CdUseInput {
  /** 番組の入力モード（model.mode）。"pov"（本人視点）だけが通る */
  mode: Mode;
  /** 注目選手が本人（直近の activeplayer が選手表の誰かと一致し、その選手が注目されている）か */
  focusIsLocal: boolean;
  /** 番組の場面名（director.scene.name） */
  sceneName: string | null;
}

/** 読んだ値を枠に使ってよいか。本人視点・注目選手が本人・リプレイ場面でない、の全部が要る。 */
export function cooldownUseAllowed(i: CdUseInput): boolean {
  return i.mode === "pov" && i.focusIsLocal === true && !(i.sceneName != null && REPLAY_SCENES.includes(i.sceneName));
}

export interface CdCaptureInput extends CdUseInput {
  /** LOLB_COOLDOWN=0 で止める */
  enabled: boolean;
  /** 中継オン（本番の手動中継が止まっている間は OBS に触れない） */
  broadcastEnabled: boolean;
  obsConnected: boolean;
  /** OBS の Program が出しているシーン名（GetCurrentProgramScene / CurrentProgramSceneChanged） */
  obsProgramScene: string | null;
  /** ライブの本人視点のシーン名（autopilot.ts の SCENE_POV） */
  povScene: string;
  /** Live Client の時計が生きている（試合が映っている） */
  hasClock: boolean;
  /** OBS のリプレイを流している最中 */
  replayPlaying: boolean;
  /** 番組サーバーが模擬データ（--source=fixture）で動いている。本物の OBS に触れないよう、LOLB_COOLDOWN_FIXTURE=1 のときだけ許す */
  usingFixture: boolean;
  fixtureAllowed: boolean;
}

/** OBS から GAME_LIVE の画面を取ってよいか（使う側の条件に、OBS・中継・シーンの条件を足したもの）。 */
export function cooldownCaptureAllowed(i: CdCaptureInput): boolean {
  if (!i.enabled || !i.broadcastEnabled || !i.obsConnected || !i.hasClock || i.replayPlaying) return false;
  if (i.usingFixture && !i.fixtureAllowed) return false;
  if (i.obsProgramScene !== i.povScene) return false; // ライブの本人視点のシーンだけ（リプレイ・観戦・待機・ピックでは読まない）
  return cooldownUseAllowed(i);
}
