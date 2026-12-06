const readings: Record<string, string> = {
  ADC: "エーディーシー", AOE: "範囲攻撃", CC: "行動妨害", CD: "クールダウン",
  CS: "シーエス", HP: "体力", JG: "ジャングル", KDA: "キーディーエー",
  MID: "ミッド", TOP: "トップ", BOT: "ボット", TP: "テレポート", ULT: "アルティメット",
  Q: "キュー", W: "ダブリュー", E: "イー", R: "アール", LoL: "リーグ・オブ・レジェンド",
  Baron: "バロン", Dragon: "ドラゴン", Flash: "フラッシュ", Smite: "スマイト",
  Clutch: "クラッチ", Reload: "リロード", Valorant: "ヴァロラント",
};
const letters = ["エー", "ビー", "シー", "ディー", "イー", "エフ", "ジー", "エイチ", "アイ", "ジェー", "ケー", "エル", "エム", "エヌ", "オー", "ピー", "キュー", "アール", "エス", "ティー", "ユー", "ブイ", "ダブリュー", "エックス", "ワイ", "ゼット"];

export function normalizeSpeech(text: string, championReadings: Record<string, string> = {}) {
  const dictionary = new Map<string, string>([...Object.entries(readings), ...Object.entries(championReadings)]
    .map(([key, value]) => [key.toLowerCase(), value]));
  return text.normalize("NFKC").replace(/[A-Za-z]+/gu, (name) =>
    dictionary.get(name.toLowerCase()) ?? [...name.toUpperCase()].map((c) => letters[c.charCodeAt(0) - 65]).join(""))
    .replace(/\s+/gu, " ").trim();
}

/** Split Japanese speech without breaking surrogate pairs. Keep short tails with their clause when possible. */
export function speechChunks(text: string, min = 15, max = 50): string[] {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) throw new RangeError("invalid chunk bounds");
  const chars = [...text.trim()];
  const result: string[] = [];
  let start = 0;
  while (chars.length - start > max) {
    let end = start + max;
    for (const boundary of [/[。！？!?]/u, /[、・…\s]/u]) {
      for (let index = end - 1; index >= start + min - 1; index--) {
        if (boundary.test(chars[index])) { end = index + 1; break; }
      }
      if (end < start + max || boundary.test(chars[end - 1])) break;
    }
    if (chars.length - end < min && chars.length - start >= min * 2) end = chars.length - min;
    result.push(chars.slice(start, end).join("").trim());
    start = end;
  }
  if (start < chars.length) result.push(chars.slice(start).join("").trim());
  return result.filter(Boolean);
}
