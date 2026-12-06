// 待機画面で実況・解説が話す台詞。実況席・本日の予定・順位表などの区間
// だけで話し、ほかの区間は BGM だけにする。中身は画面に出ている本人のデータだけ。他人の名前・推測は言わない。
import type { StandbyPublic } from "../shared/types.js";

export type SpeechKind = "format" | "desk" | "schedule" | "standings";
export interface StandbyLine { id: string; role: "pbp" | "color"; text: string; /** 区間の始まりから何秒で話し始めてよいか */ at: number }

const n = (x: number) => String(x);

/** 台詞の key。待機に入るごと（session）に替える。前の待機と同じ区間（同じ start）でも cueId が重ならない（caster.html は同じ cueId を2回読まない） */
export function standbyCueKey(session: number, start: number) { return `sb${session}-${start}`; }

/** 区間の台詞。区間の長さ（dur）の中に、始め 3 秒・終わり 8 秒を空けて均等に置く。データが無ければ空（その区間は話さない） */
export function standbyLines(kind: SpeechKind, s: StandbyPublic, dur: number, key: string): StandbyLine[] {
  const t: { role: "pbp" | "color"; text: string }[] = [];
  const rec = s.record;
  if (kind === "format") {
    t.push({ role: "pbp", text: "LoL 日本語中継、待機中です。次の試合まで、もうしばらくお待ちください。" });
    t.push({ role: "color", text: "この番組は、マッチング、バン・ピック、試合、ハイライト、戦績の順に進みます。" });
    if (s.clock?.kind === "searching" && s.clock.elapsed != null) t.push({ role: "pbp", text: `いまマッチングの最中です。待ち時間は${Math.floor(s.clock.elapsed / 60)}分${s.clock.elapsed % 60}秒。` });
    else t.push({ role: "pbp", text: "マッチングが始まると、画面左上の時計が待ち時間に変わります。" });
    if (rec) t.push({ role: "color", text: `今日はここまで${rec.w}勝${rec.l}敗です。` });
    t.push({ role: "color", text: "実況と解説は AI の音声で、試合の画面に出たことだけをお伝えします。" });
  } else if (kind === "desk") {
    const g = s.last;
    if (!g || !g.champ) {
      // 前の試合が読めない（新しいアカウント・LoL が閉じている）: 実況席は番組と Data Dragon の事実だけを話す
      // 画面（実況席の2席だけ）に出ていないものは話さない
      t.push({ role: "pbp", text: "実況席です。次の試合を待っています。" });
      if (s.patch) t.push({ role: "color", text: `いまのパッチは${s.patch.split(".").slice(0, 2).join(".")}です。` });
    } else {
    t.push({ role: "pbp", text: `ここからは前の試合を振り返ります。${g.ago}の試合、${g.champ.name}で${g.win === true ? "勝利" : g.win === false ? "敗北" : "決着"}でした。` });
    t.push({ role: "color", text: `キル${n(g.kda[0])}、デス${n(g.kda[1])}、アシスト${n(g.kda[2])}。試合時間は${g.dur.replace(":", "分")}秒です。` });
    if (g.cs != null && g.cs > 0) t.push({ role: "color", text: `ミニオンなどを倒した数、CS は${g.cs}でした。` });
    if (rec && rec.w + rec.l > 1) t.push({ role: "pbp", text: `今日の通算は${rec.w}勝${rec.l}敗です。` });
    }
  } else if (kind === "schedule") {
    if (!s.today.length) return [];
    t.push({ role: "pbp", text: `今日の試合を振り返ります。ここまで${s.today.length}試合です。` });
    for (const [i, g] of s.today.slice(0, 4).entries()) {
      if (!g.champ) continue;
      t.push({ role: i % 2 ? "pbp" : "color", text: `${g.ago}、${g.champ.name}で${g.win === true ? "勝ち" : g.win === false ? "負け" : "決着"}。${g.kda.join("、")}。` });
    }
  } else if (kind === "standings") {
    const r = s.rank;
    if (!r) return [];
    t.push({ role: "pbp", text: `ランクの状況です。${r.queue === "FLEX" ? "フレックス" : "ソロ・デュオ"}は${r.tier}${r.division ? " " + r.division : ""}、${r.lp}LP。` });
    if (r.wins + r.losses > 0) t.push({ role: "color", text: `今シーズンは${r.wins}勝${r.losses}敗、勝率${Math.round((r.wins / (r.wins + r.losses)) * 100)}パーセントです。` });
    const tr = s.lpTrail;
    if (tr.length >= 2) {
      const d = tr[tr.length - 1].score - tr[0].score;
      t.push({ role: "color", text: d > 0 ? `記録を取り始めてから${d}ポイント上がっています。` : d < 0 ? `記録を取り始めてから${-d}ポイント下がっています。` : "記録を取り始めてから、ポイントは変わっていません。" });
    }
  }
  const span = Math.max(4, dur - 11);
  return t.map((x, i) => ({ id: `${key}:${i}`, role: x.role, text: x.text, at: 3 + Math.round((span * i) / Math.max(1, t.length)) }));
}
