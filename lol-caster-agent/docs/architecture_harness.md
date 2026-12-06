# LoL キャスター実行設計

## 実行経路

```text
Riot のイベント・観戦 HUD → GameModel（Program 時刻まで）→ Commentator の根拠付き台詞
                                                     ↓
                   BroadcastDuo（局面・話者・記憶）→ CueQueue → 音声合成 → OBS の /caster
                                                     ↓
汎用 JSON / VLM / allgamedata アダプタ → runReplay → 発話・割り込み・沈黙の監査 → evaluator
```

既存システムと同じ TypeScript、Node.js、OBS Browser Source を使う。ファイル名は依頼文の責務に対応し、拡張子は `.ts`。OBS の接続と自動リプレイ、音声経路の検査は既存処理を使う。二つのランナーはスキーマ、発話候補選択、局面状態、無音監視を共有する。実再生とオフライン評価の時間は別々に測る。

| 入力 | 取り扱い |
|---|---|
| Riot | `riotEvents(payload, shownAt)` が `allgamedata` を扱う。本番では既存の安定した LiveClientPoller と公開用 GameModel の通知を取り込み、配信画面より先の情報は発話しない |
| 汎用 JSON | `jsonEvents` がスキーマを検証。種類から優先度を計算し、重複 ID を抑止する |
| VLM | `vlmEvents` が時刻・可視性・信頼度を検査。Critical は入力側の照合結果も必須。入力が持つ照合済みフラグをアダプタが再観測するわけではない。画面取得モデルは同梱していない |
| 生成 | 既定は資格情報不要のローカル選択。Chat Completions クライアントは `LOLB_CAST_LLM_ENDPOINT` と `LOLB_CAST_LLM_MODEL` を指定したときだけ使用し、キーは `LOLB_CAST_LLM_KEY`。本番では一部の解説を根拠付きの候補から選び、Critical の順番に影響しない |

本番サーバーの任意入力は `LOLB_CAST_INPUT=1` で有効になる。ローカルの `POST /api/cast/input` に `application/json` で `{source, generation, payload}` を送る。generation は `GET /api/status` の現行値。source は `riot`（allgamedata）、`operator`（イベント配列）、`vlm`（イベント配列に `visible`、`confidence`、Critical なら `corroborated`）のいずれか。時刻は配信画面の試合秒。2 秒より古い観測、未来の観測、前試合の世代、重複IDは採用しない。

## 状態と優先度

- `DRAFT` と `EARLY_LANING` は情報提示、`OBJECTIVE_SETUP` は集まり始めと準備。交戦または根拠を伴うスティールで `SKIRMISH_TEAMFIGHT` に遷移し、実況へ。最後の交戦から7秒、または明示的なリセットで `POST_FIGHT_RESET`。ネクサス攻防や25分以降の平時は `LATE_ENDGAME`。
- Critical は交戦開始、スティール、エース、ネクサス、確定した決着。キル、ガンク、タワー、重要アルティメットは High。目標準備、リコール、テレポート、装備は Medium。視界やレーンは Low。正規化されたイベントのルールと、既存の本番 Cue の優先度スケールは別で、Critical には明示フラグを立てる。
- 1〜2 は平時、3 は警戒、4〜5 は短い強い実況。高テンション時の25字という例は、実際の短い確定コールを許容するため 8〜55 字に調整した。長さのために事実を足さない。
- 短期記憶は30秒のイベントと4発話。長期記憶は、入力にある勝利条件・ドラフトの伏線、ゴールドの変化、目標カウント、キープレー。本番のゴールド推移は観戦 HUD が確認できたときに記録する。
- Critical が来た時点で古い準備項目を排除し、解説の待機中の生成を中止、再生中なら `cut` を送る。BGM と録画から音声の割り込みを推測する必要はなく、受信側のログに残る。冷静な時間に戻ったらまだ有効な論点を回収する。同時に複数の重大イベントが来た場合は、実況が進行中なら次の実況に並べ、確定した決着を優先する。
- 2秒待っても次の発話が無いと監視が働く。観測が古い、入力が停止、試合中のシーンから離れた場合は発話を抑制する。読み終わりの予定は実 WAV の長さを使う。再生中の先行合成で待ち時間を短縮し、WAV は前の音が終わってから出す。音声の再生開始には別途合成・転送時間が掛かる。
- ローカルの Irodori 推論は音声の参照を二役別に設定している。字幕やログに話者の固有名、参照 WAV のパスは含めない。声質の差し替えにはローカル設定を使い、合成音声の表示を維持する。

## 検証方法

`npm run build`、`npm test`、`npm run eval:duo`。評価は架空試合の仮想時計を使う。設定比較、失敗例の検出、実際の発話抜粋は [評価結果](../eval/evaluation_report.md) に記録する。LLM 評価は任意で、合否はローカルの検証を基準にする。実再生は `npm run verify:cast-seq` を使い、声が実際に進んだ時間をブラウザーで確認する。合成の性能と許諾の扱いは既存の [Voice Lab](../../tools/voicelab/README.md) にある。

ローカルの確認先は [番組操作](http://127.0.0.1:47820/control/)。
