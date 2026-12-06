import type { Role } from "./commentary.js";
import { SIDES, type DraftView, type Phase, type Side } from "./draft.js";

export type DraftCastStage = "draft" | "loading";

type DraftAction = { id: string; side: Side; kind: "pick" | "ban"; name: string };

export interface DraftCastCue {
  id: string;
  draftId: string;
  role: Role;
  text: string;
  expiresAt: number;
  scope: string;
  actions: string[];
  announced: string[];
}

const PHASE_LINES: Partial<Record<Phase, readonly [string, string]>> = {
  INTRO: ["チャンピオン選択が始まりました。", "確定したバンとピックから見ていきます。"],
  BAN_1: ["最初のバンです。", "使えなくなる候補が決まります。"],
  PICK_1: ["最初のピックに移ります。", "ここから両チームの構成が見えてきます。"],
  BAN_2: ["続いて、残りのバンです。", "追加のバンで、残りのピックの選択肢が変わります。"],
  PICK_2: ["残りのピックが始まりました。", "ここから両チームの構成が揃っていきます。"],
  FINAL: ["最終確認に入りました。", "確定したチャンピオンで試合を迎えます。"],
  LOADING: ["ロード画面に入りました。", "確定した構成が試合でどう噛み合うかを見ていきます。"],
};

const sideJa = (side: Side) => side === "blue" ? "青" : "赤";

function confirmedActions(view: DraftView): DraftAction[] {
  const actions: DraftAction[] = [];
  for (const [kind, sides] of [["pick", view.picks], ["ban", view.bans]] as const) {
    for (const side of SIDES) {
      for (const slot of sides[side]) {
        if (slot.state === "locked" && slot.champ) {
          actions.push({ id: `${kind}:${side}:${slot.champ.key}`, side, kind, name: slot.champ.name });
        }
      }
    }
  }
  return actions;
}

function scope(view: DraftView, stage: DraftCastStage | null, action = false): string | null {
  if (!stage || view.phase === "IDLE" || view.phase === "LIVE") return null;
  return action ? `${view.draftId}:${stage}` : `${view.draftId}:${stage}:${view.phase}`;
}

/** 番組に出た確定枠だけを読む。確定後の並べ替えや同じスナップショットは再読しない。 */
export class DraftCastPlanner {
  private draftId: string | null = null;
  private called = new Set<string>();
  private retry = new Set<string>();
  private nextAt = 0;
  private role: Role = "pbp";
  private sequence = 0;

  reset() {
    this.draftId = null;
    this.called.clear();
    this.retry.clear();
    this.nextAt = 0;
    this.role = "pbp";
    this.sequence = 0;
  }

  next(view: DraftView, now: number, stage: DraftCastStage | null): DraftCastCue | null {
    const current = scope(view, stage);
    if (!current) return null;
    if (view.draftId !== this.draftId) { this.reset(); this.draftId = view.draftId; }
    if (now < this.nextAt) return null;

    const actions = confirmedActions(view);
    const loading = stage === "loading" || view.phase === "LOADING";
    const first = loading ? undefined : actions.find((action) => !this.called.has(action.id));
    const role = this.role;
    let cited: DraftAction[] = [];
    let announced: string[];
    let text: string;
    if (first) {
      cited = actions.filter((a) => a.kind === first.kind && a.side === first.side && !this.called.has(a.id)).slice(0, 2);
      const names = cited.map((a) => a.name).join("、");
      const kind = first.kind === "pick" ? "ピック" : "バン";
      text = role === "pbp" ? `${sideJa(first.side)}、${names}を${kind}。` : `${sideJa(first.side)}の${kind}は${names}で確定です。`;
      announced = cited.map((action) => action.id);
    } else {
      const phase = loading ? "LOADING" : view.phase;
      const line = PHASE_LINES[phase];
      if (!line) return null;
      const key = `phase:${phase}:${role}`;
      if (this.called.has(key)) return null;
      announced = [key];
      text = line[role === "pbp" ? 0 : 1];
    }
    this.nextAt = now + 5500;
    return { id: `draft:${view.draftId}:${++this.sequence}`, draftId: view.draftId, role, text, expiresAt: now + 10000,
      scope: cited.length ? scope(view, stage, true)! : current, actions: cited.map((a) => a.id), announced };
  }

  valid(cue: DraftCastCue, view: DraftView, now: number, stage: DraftCastStage | null): boolean {
    return now <= cue.expiresAt && scope(view, stage, cue.actions.length > 0) === cue.scope
      && cue.actions.every((id) => confirmedActions(view).some((action) => action.id === id));
  }

  played(cue: DraftCastCue, voiced = true): boolean {
    if (cue.draftId !== this.draftId) return false;
    if (!voiced && cue.announced.some((key) => !this.retry.has(key))) {
      for (const key of cue.announced) this.retry.add(key);
      return false;
    }
    for (const key of cue.announced) this.called.add(key);
    this.role = cue.role === "pbp" ? "color" : "pbp";
    return true;
  }
}
