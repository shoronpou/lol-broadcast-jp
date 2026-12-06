# 運用メモ（日本語）

`lol-broadcast-jp` の運用の詳細。概要と導入は [README.ja.md](../README.ja.md) を参照。

## URL（この PC からだけ開ける）

| 用途 | URL |
|---|---|
| OBS のブラウザソース（1920×1080・60fps） | http://127.0.0.1:47820/overlay |
| 操作画面（場面・リプレイ・決着・注目選手） | http://127.0.0.1:47820/control |
| 状態（JSON） | http://127.0.0.1:47820/api/status |
| 自動実況の声（OBS のブラウザソース `CASTER`） | http://127.0.0.1:47820/caster （配信では音声のみ。試聴・検証用の字幕は `?captions=1`） |
| 自分の耳で試聴（模擬試合・OBS を使わない） | http://127.0.0.1:47833/preview （音声試聴を別に起動したときに使う） |
| 自動実況の状態（JSON） | http://127.0.0.1:47820/api/cast |
| 自動ハイライトの状態（JSON） | http://127.0.0.1:47820/api/highlight |

操作画面の上部の **LoL 中継** ボタンで、中継のオン・オフを切り替える。`LOLB_MANUAL_BROADCAST=1`（本番ポート 47820 の既定）で起動すると、中継はオフで始まる。**LoL を開くと自動でオンになる**（下の「LoL を開くだけで中継をオン」）ので、ボタンを押す必要はない。オンにすると実況・解説、待機 BGM と OBS の自動進行が使える。オフにすると現在の台詞と再生待ちを止める。実際の配信開始・終了は OBS で操作する。

`--source=fixture` で起動すると模擬データ（練習・確認用）になる。操作画面からも切り替えられる。

- 本人視点の左下は、肖像、HP・リソースのバー、戦闘ステータス、パッシブとスキル、サモナースペルをアイコンと数値で表示する。習得ランクは Live Client Data API の取得値。スペルの残り秒数は観戦で確認できた値だけを表示する。装備は下段のチーム表と交戦カードに表示する。観戦では注目選手を指定しない間、ゲーム側の左下の情報を活かす。
- 交戦の小型カードは全員の装備・トリンケット・R を表示する。リフトの出現タイマーはパッチとイベント履歴を確認できる範囲で表示する。練習ツール、別ルールのマップ、データが止まった場面、リプレイでは現在時刻のタイマーを出さない。
- 上段のスコア帯の中央にある「+5.7K」のような金額は、両チームの装備価値（所持金ではなく、装備の合計価値）の差。

## OBS の構成

普段使いの構成（既定のプロファイル・シーンコレクション。名前は `LOLB_ORIGINAL_PROFILE`・`LOLB_ORIGINAL_COLLECTION`、既定は「Untitled」）とは別に「LoL JP Broadcast」を作る。復元の確認で元の名前のまま起動し直すと OBS が設定ファイルを書き直すので、その後に元の控え（`backup/`）から7ファイル（.bak を含む）を戻し、元と一致することを確かめる。

- シーン: `LoL 観戦` ／ `LoL 本人視点` ／ `LoL ピック`（ピックとロード）／ `検証 テストパターン` ／ `LoL リプレイ`（自動ハイライト用）
- ソース:
  - `GAME_LIVE`: LoL のウィンドウの Game Capture。ゲーム音も取り込む。
  - `HUD`: 上のオーバーレイ。
  - `CASTER`: 自動実況・解説の声（`/caster`）。トラック 1 MIX ＋ 4 CAST。画面共有（Discord など）用に設定した PC では、VB-CABLE にも出力する。
  - `DRAFT`: ピックとロードの画面。自動切り替え時に既存の `CASTER` を同じシーンに追加し、試合中と同じ音声トラックへ出す。
  - `CAST`: 人のマイク。作成時は消音。
  - `REPLAY`: 自動ハイライトで、リプレイバッファーに保存した映像を流すメディアソース。音は配信に出さない（過去の実況が二重に鳴るため）。`LoL リプレイ` では右上に生の試合の小窓を置き、生のゲーム音を続ける。
  - `TESTPATTERN`: 検証用。
- 録画の音声トラック: 1 MIX ／ 2 GAME_LIVE ／ 3 GAME_REPLAY ／ 4 CAST ／ 5 CUE
- `CASTER` と `BGM` は OBS の配信・録画用ミックスに入る。画面共有（Discord の Go Live など）へ出す場合は LoL 用プロファイルのモニター先を `CABLE Input (VB-Audio Virtual Cable)` に設定し、この2つのソースを「モニターと出力」にする。Windows の既定入出力とは分け、`CABLE Output` の「このデバイスを聴く」はオフにする。
- Discord Go Live は OBS の「プロジェクター（ウィンドウ）→ プログラム」をアプリ音声付きで共有する。音声は OBS のプロセスから取り込まれるので、Discord のマイクは普段使うマイクを選べる。
  - autopilot はチャンピオン選択で、OBS に「プロジェクター」のウィンドウが無ければ1回だけ開く（試合中は開かない・二重に開かない）。画面共有では、ゲームや画面全体ではなくこの窓を選ぶ。
- モニター先の適用ログと Windows の実デバイスが一致しているときだけ、OBS の仮想モニター経路で声を出す。本来の配信・録画だけに出すときは2つのソースを「モニターオフ」にする。
- **今のシーンを作り直さずに足す:** `npm run obs:add-caster`（OBS を閉じてから）。`CASTER` と `LoL リプレイ` だけを足し、ほかの全ソース・並び・選択中のシーンが変わっていないことを照合する。`npm run obs:setup` はコレクションを白紙から作り直すので、作り込んだ後は使わない。

### 自動実況・解説

局面制御、普通の実況から重大イベントへの切り替え、ウォッチドッグ、評価の使い方は [キャスターの実行設計](../lol-caster-agent/docs/architecture_harness.md) と [ローカル配信の検証](../lol-caster-agent/docs/runtime_verification.md) を参照。

- 台詞は Program に映った出来事から作る（キル・連続キル・ファーストブラッド・エース・ドラゴン・バロン・ヘラルド・タワー・インヒビター・装備の完成・レベル6・装備価値の差・静かな時間の CS 差）。各台詞の期限内に、その試合の画面に出た情報を読む。
- ピックでは画面に出た確定バンと確定ピックを読み、ロードへの移行も伝える。試合中に出来事が少ない時間は、表示中のスコア・レベル・装備価値・出現タイマーを使って話題を補う。
- 声は、ローカルの Irodori（説明文だけで作る合成音声。参照音声は持ち込み）が既定で、VOICEVOX Nemo（127.0.0.1:50121）と Windows 標準日本語音声にも対応する。合成が間に合わない台詞は字幕で伝える。`LOLB_TTS=irodori|voicevox|windows` で音声を選ぶ。`LOLB_CAST=0` で止める。声の設定と測定は [Voice Lab](../tools/voicelab/README.md) を参照。
- VOICEVOX Nemo を使うときは、規約によりクレジット「VOICEVOX Nemo」が要る。声が鳴っている間は画面右下に小さく出る。
- 実在の人の声を、その人の許可なく学習・再現した声はつながない。このリポジトリは声の録音を含まない。

### 自動ハイライト（リプレイ）

- 連続キル・エース・バロン・ドラゴンのスティール・インヒビターのあと、交戦が4秒落ち着いたら、OBS のリプレイバッファーを保存し、場面の約4秒前から9秒だけ `LoL リプレイ` で流して元のシーンへ戻す。前のハイライトから75秒以内は流さない。新しい交戦・決着・操作が入ったら、すぐ元へ戻す。
- 本人視点でも使える（Program に映っていた映像を流し直す）。全体マップを別のカメラで映すわけではない。
- 前提: プロファイル「LoL JP Broadcast」（リプレイバッファー 40 秒）。リプレイバッファーは試合中だけ、サーバーが開始した分だけ止める。保存したファイルは `evidence/obs-rec/`（git 管理外）（1本 数十〜百数十 MB。自動では消さない）。
- 止める: `curl -X POST http://127.0.0.1:47820/api/highlight -H "content-type: application/json" -d "{\"enabled\":false}"` か、`LOLB_HIGHLIGHTS=0` で起動。

LoL 用の構成で OBS を開くには、OBS を閉じてから、OBS のインストール先の `obs64.exe` に `--profile "LoL JP Broadcast" --collection "LoL JP Broadcast"` を付けて起動する（作業フォルダーは `obs64.exe` のあるフォルダー）。

**元に戻す:** `npm run obs:restore -- --from=original`
控えからファイルを戻し、OBS を起動し直して元のプロファイル・コレクションが読み込まれることを確かめてから閉じる。

## 試合に応じた OBS の全自動（autopilot）

LoL クライアント（LCU）の状態と Live Client を見て、サーバーが OBS を自動で動かす。無効にするなら `LOLB_AUTOPILOT=0`。状態は `GET /api/autopilot`（段階・直近の行動と理由・再試行待ち・まだ手動のもの）と操作画面の1行表示。

| 段階 | 自動で行うこと |
|---|---|
| OBS が動いていない | `obs64.exe --profile "LoL JP Broadcast" --collection "LoL JP Broadcast"` で起動（`LOLB_AUTO_LAUNCH_OBS=0` で止める。配信・Go Live は始めない） |
| チャンピオン選択・試合 | プロファイルとシーンコレクションを「LoL JP Broadcast」へ切り替える。配信・録画・リプレイバッファー・仮想カメラが動いている間は切り替えず、理由を残して再試行する。実況の経路を取り直す。切替後にリプレイバッファーを確かめる |
| チャンピオン選択・ロード | 「LoL ピック」シーン（/draft）を Program に出す。LCU で確定したピック・バンと進行を、共有の CASTER から実況・解説する |
| 試合中 | 本人視点（activeplayer あり）→ 本人視点、観戦 → 観戦 |
| 試合の終わり | 決着の約4秒後に勝者を出す。Live Client と LCU が食い違えば出さない |
| ロビーへ戻る前 | 待機カードに切り替え、Program が覆われたのを確かめる（ロビー・名前を配信に出さない） |
| 試合の外が続く | 既定では LoL 用のまま（友達への中継を壊さない）。`LOLB_AUTO_RESTORE=1` のときだけ、元のプロファイルへ戻す |

環境変数: `LOLB_AUTOPILOT`（0 で無効）・`LOLB_AUTO_LAUNCH_OBS`（既定 on）・`LOLB_AUTO_RESTORE`（既定 off）・`LOLB_AUTO_RESTORE_AFTER_SEC`（180）・`LOLB_RESULT_DELAY_SEC`（4）・`LOLB_RESULT_HOLD_SEC`（10）・`LOLB_NO_RESULT_LEAVE_SEC`（20）・`LOLB_AUTOPILOT_POLL_MS`（1000）・`LOLB_OBS_EXE`・`LOLB_OBS_CWD`。模擬データのときは動かない（`LOLB_AUTOPILOT_FIXTURE=1` を除く）。

## LoL を開くだけで中継をオン（lolwatch）

手動中継モード（本番サーバー 47820）では、サーバーが2秒ごとに「LoL が開いているか」を見て、中継のオン・オフを自動で行う（`src/server/lolwatch.ts`）。「開いている」= LCU の lockfile が存在して読める、または `League of Legends.exe` が動いている。

| 状況 | 動作 |
|---|---|
| 閉→開 | `setBroadcast(true)`（OBS の音声経路の確認をやり直す既存の門番を通る）。今回の LoL の間に本人が画面でオフにしていたら、LoL を閉じて開き直すまでオフのまま |
| 開→閉が `LOLB_AUTO_OFF_SEC`（既定 90）秒続く | `setBroadcast(false)`。ゲームのプロセスが動いている間は「開いている」ので、絶対にオフにしない |
| 本人が手動でオンにした中継（LoL を開いていない） | 自動ではオフにしない（開→閉を見たときだけ猶予が動く） |

`GET /api/broadcast` に `auto: { enabled, lolOpen, suppressedByUser, offInSec }` を返し、操作画面の1行（「LoL を開くと自動でオン」「LoL 検出中: 自動でオン」「手動でオフ（LoL を閉じるまで）」）に出す。環境変数: `LOLB_AUTO_ON_LOL`（0 で無効。既定 on）・`LOLB_AUTO_OFF_SEC`・`LOLB_LOL_GAME_PROCESS`（試験用）・`LOLB_VOICE_SYNC=0`（試験用: Irodori の起動・停止をしない）。fixture モードと preview workspace では動かない。`LOLB_LCU_LOCKFILE` を指すと、lockfile の探し先はそこだけになる（検証用）。

## 操作画面のキー

| キー | 動作 |
|---|---|
| Esc | 生へ戻す（緊急） |
| L | 生 |
| F | 交戦 |
| R / S | リプレイ／生＋リプレイの分割（リプレイ映像の入力があるときだけ） |
| E | リプレイを終える |
| W | 待機 |
| 1〜0 | 注目する選手 |

試合が終わると（GameEnd）、勝敗は自動で出る（本人視点は Live Client の Result＋自分のチーム、観戦は LoL クライアントの試合後統計。ネクサスの爆発の約4秒後）。2つの信号が食い違うときと、観戦で LoL クライアントの結果が取れないときだけ出さない。そのときは Program でネクサスの破壊を見てから「青／赤の勝利を確認」を押す。

## コマンド

| コマンド | 内容 | 終了コード |
|---|---|---|
| `npm ci` / `npm run setup` | 依存を入れる／Data Dragon と Riot の公開ルート証明書を取得する | |
| `npm run build` / `npm test` | 型の確認／単体テスト（Windows で fork が `spawn EPERM` になるときは `npx vitest run --exclude "dist/**" --pool=threads`） | |
| `npm run verify:open-lol` | 本物のサーバーのコードを試験用ポート 47829 で手動中継モードとして起動し、偽の LCU・偽の OBS で、lockfile の出現→6秒以内にオン→autopilot が ChampSelect→InProgress→EndOfGame を進む→手動オフの抑止→閉じて開き直すとオン→lockfile 消滅で猶予の間オン・過ぎたらオフ、を確かめる。本物の LoL・OBS・47820 には触れない | 0 / 1 / 2 |
| `npm run verify:autopilot` | 偽の LoL クライアント（LCU）と偽の OBS（obs-websocket）で、チャンピオン選択→試合→終了→ロビーを無人で流し、プロファイル切替→ピック画面→本人視点→実況の経路 ok→リプレイ待機→勝者→待機カード→（任意）復元の順を確かめる。本物の OBS・LoL には触れない | 0 / 1 |
| `npm run verify:audio` | VB-CABLE への試験音が OBS のプロセスと既定の再生デバイスのどちらに入るか測り、終了時に LoL プロファイルを元に戻す | 0 / 1 / 2 |
| `npm run verify:caster` （`-- --default` で OBS と同じ URL） | 模擬試合で実況の台詞が順に出て、声が最後まで再生されるかを実ブラウザで確かめる | 0 / 1 |
| `npm run verify:highlight` | 本物の OBS で、模擬試合のバロンのあと自動でリプレイに切り替わり、場面の少し前から流れて元へ戻るかを確かめる（OBS を閉じてから） | 0 / 1 / 2 |
| `npm run obs:add-caster` | 今の LoL 用シーンに `CASTER` と `LoL リプレイ` だけを足す（OBS を閉じてから） | 0 / 1 / 2 |
| `npm run probe:live -- --minutes=8` | 実際の試合で、CS の刻み・API の項目・自分の所持ゴールドの変化を記録する（OBS が動いていれば映像も8秒ごとに保存） | |
| `npm run dev` | サーバーを手元で起動する | |
| `npm run ddragon` | Data Dragon（パッチを合わせた画像と日本語名）を取得する | |
| `npm run verify:fixture` | 模擬データで、全22場面と10人×12項目を確かめる（`npm run dev -- --source=fixture --port=47828` を起動しておく） | 0 合格 / 1 失敗 / 2 未検証あり |
| `npm run verify:obs` | LoL 用 OBS を起動し、1080p60・音声5本・合成・録画・復元を確かめる | 同上 |
| `npm run verify:receiver -- --run evidence/runs/<id>/run.json <受信録画>` | 画面共有を受けた別端末の録画で、60秒の窓3つがそれぞれ固有 3564/3600 以上か確かめる | 同上 |
| `npm run obs:setup` / `npm run obs:restore` | LoL 用の構成を作る／元へ戻す | |
| `npm run backdrop` / `npm run render` | 合成の背景を作る／22場面を PNG に描く（`evidence/renders/`。`--out=` で変更） | |
| `npm run render:control` / `npm run render:draft` | 操作画面／ピック画面を PNG に描く | |
| `npm run testpattern` | 番号付きのテストパターン（1080p60・200秒）を作る | |

実行の記録は `evidence/runs/<id>/run.json` に残る（コミット・構成ID・環境・入力の種別・証拠の hash。git 管理外）。

## 素材の出典

- `overlay/img/stat-*.svg`: このプロジェクトで描いた単純な図形。
- `overlay/fonts/`: Barlow（SIL Open Font License 1.1。[OFL.txt](../overlay/fonts/OFL.txt)）。
- `overlay/sfx/*.wav`: `tools/sfx/*.mjs` が合成した効果音（再生成すると同じバイト列になる）。
- スキル・サモナー・チャンピオンの絵と日本語名: Data Dragon（`npm run ddragon` で実行時に取得。リポジトリには含めない）。
- 待機 BGM: Riot の Creator-Safe プレイリストを SoundCloud の埋め込みプレーヤーで流すだけ（取得・再配布はしない）。
