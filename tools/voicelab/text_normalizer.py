"""Prepare Japanese commentary text for Irodori, one phrase at a time."""

import argparse
import json
import re
import sys
import unicodedata
from collections import Counter
from pathlib import Path

READINGS = {
    "LoL": "リーグ・オブ・レジェンド", "VALORANT": "ヴァロラント", "ULT": "アルティメット",
    "CS": "シーエス", "HP": "エイチピー", "MP": "エムピー", "ADC": "エーディーシー",
    "AP": "エーピー", "AD": "エーディー", "CC": "シーシー", "DPS": "ディーピーエス",
    "JG": "ジャングル", "MID": "ミッド", "TOP": "トップ", "BOT": "ボット", "SUP": "サポート",
    "TP": "テレポート", "CD": "クールダウン", "GG": "ジージー", "PBE": "ピービーイー",
    "R": "アール", "flash": "フラッシュ", "smite": "スマイト", "baron": "バロン",
    "dragon": "ドラゴン", "herald": "ヘラルド", "atakhan": "アタカン", "gank": "ガンク",
    "ward": "ワード", "recall": "リコール", "push": "プッシュ", "siege": "シージ",
    "clutch": "クラッチ", "reload": "リロード", "engage": "エンゲージ", "peel": "ピール",
    "carry": "キャリー", "ace": "エース", "focus": "フォーカス",
    "damage": "ダメージ", "kill": "キル", "pick": "ピック", "objective": "オブジェクト",
    "Varus": "ヴァルス", "Ahri": "アーリ", "Vi": "ヴァイ", "Gwen": "グウェン",
    "Orianna": "オリアナ", "Jinx": "ジンクス", "Lee Sin": "リー・シン", "Kai'Sa": "カイサ",
    "K'Sante": "カ・サンテ", "Yone": "ヨネ", "Yasuo": "ヤスオ", "Akali": "アカリ",
    "Ezreal": "エズリアル", "Sylas": "サイラス", "Caitlyn": "ケイトリン", "Leona": "レオナ",
}
LETTERS = dict(zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (
    "エー", "ビー", "シー", "ディー", "イー", "エフ", "ジー", "エイチ", "アイ",
    "ジェイ", "ケー", "エル", "エム", "エヌ", "オー", "ピー", "キュー",
    "アール", "エス", "ティー", "ユー", "ブイ", "ダブリュー", "エックス", "ワイ", "ゼット",
)))
WORD = re.compile(r"[A-Za-z]+(?:['’][A-Za-z]+)*")


def normalize(text, readings=None):
    text = unicodedata.normalize("NFKC", text).replace("...", "…")
    text = re.sub(r"https?://\S+|\[([^\]]+)\]\([^)]*\)", lambda m: m[1] or "", text)
    text = re.sub(r"[<>`*_#]", "", text)
    text = re.sub(r"(?<=\d)\s*[vV][sS]?\s*(?=\d)", "対", text)
    names = {key.casefold(): value for key, value in READINGS.items()}
    names.update({key.casefold(): value for key, value in (readings or {}).items()})
    pattern = re.compile(
        r"(?<![A-Za-z])(" + "|".join(re.escape(key) for key in sorted(names, key=len, reverse=True))
        + r")(?![A-Za-z])", re.IGNORECASE,
    )
    text = pattern.sub(lambda m: names[m[1].casefold()], text)
    text = WORD.sub(lambda m: "".join(LETTERS.get(ch, "") for ch in m[0].upper()), text)
    return re.sub(r"\s+", " ", text).strip()


def chunks(text, *, minimum=15, maximum=50, readings=None):
    if not 2 <= minimum <= maximum:
        raise ValueError("Expected 2 <= minimum <= maximum.")
    rest = normalize(text, readings)
    while rest:
        # Count emoji annotations as one unit and keep ZWJ/variation sequences intact.
        units = [match.start() for match in re.finditer(r".(?:\ufe0f|\u200d.)*", rest)]
        sentences = list(re.finditer(r"[。！？!?]+", rest))
        sentence_count = len(sentences) + int(not sentences or bool(rest[sentences[-1].end():].strip()))
        if len(units) <= maximum and sentence_count <= 2:
            yield rest
            return
        limit = units[maximum] if len(units) > maximum else len(rest)
        if sentence_count > 2 and sentences[1].end() <= limit:
            end = sentences[1].end()
            yield rest[:end].strip()
            rest = rest[end:].strip()
            continue
        within = rest[:limit]
        start = units[minimum - 1]
        end = 0
        for delimiters in ("。！？!?", "、，,…", " はがをにでと"):
            choices = [i + 1 for i in range(start, len(within)) if within[i] in delimiters]
            if choices:
                end = choices[-1]
                break
        if not end:
            end = limit
        yield rest[:end].strip()
        rest = rest[end:].strip()


FILLERS = ("えっと", "まあ", "ちょっと", "いや", "ええ", "あの", "あっ", "おっと", "その", "なんか", "えー", "うん")
ENDINGS = ("ですよね", "ですね", "だよね", "なんですよ", "ですよ", "だね", "だな", "でした", "でしょう", "かな", "かも", "なのか")


def style_summary(transcripts):
    fillers, endings = Counter(), Counter()
    rates = []
    count = 0
    for row in transcripts:
        text = str(row.get("text") or "").strip()
        if not text:
            continue
        count += 1
        opening = text.lstrip("「『（ ")
        closing = text.rstrip("。！？!?…、」』） ")
        for word in sorted(FILLERS, key=len, reverse=True):
            if opening.startswith(word):
                fillers[word] += 1
                break
        for word in sorted(ENDINGS, key=len, reverse=True):
            if closing.endswith(word):
                endings[word] += 1
                break
        duration = row.get("duration", row.get("seconds"))
        if isinstance(duration, (int, float)) and duration > 0:
            rates.append(round(len(re.sub(r"[\s。、！？…]", "", text)) / duration, 2))
    return dict(clips=count, fillers=dict(fillers.most_common(5)), endings=dict(endings.most_common(5)),
                median_chars_per_second=sorted(rates)[len(rates) // 2] if rates else None)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("text", nargs="?")
    parser.add_argument("--style", type=Path, help="Summarize patterns in a local UTF-8 JSONL manifest.")
    parser.add_argument("--readings", type=Path, help="Extra English-to-katakana mappings in UTF-8 JSON.")
    args = parser.parse_args()
    if args.style:
        with args.style.open(encoding="utf-8") as source:
            value = style_summary(json.loads(line) for line in source if line.strip())
    else:
        extra = json.loads(args.readings.read_text(encoding="utf-8")) if args.readings else None
        value = list(chunks(args.text if args.text is not None else sys.stdin.read(), readings=extra))
    print(json.dumps(value, ensure_ascii=False))


if __name__ == "__main__":
    main()
