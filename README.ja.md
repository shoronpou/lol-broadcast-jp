# lol-broadcast-jp

> OBS 用の、LoL 日本語中継キット。1920x1080 のオーバーレイ、操作画面、ローカル TTS による自動の実況・解説、自動ハイライトを、すべて自分の PC の中だけで動かします。

[English](README.md)

![同梱の模擬試合から描いたオーバーレイ](docs/overlay.png)

*同梱の模擬試合（架空の選手名）の 25:06。`npm run render` が合成の背景の上に描いたものです。*

## 何をするものか

自分の LoL を友達へ中継したり、カスタムゲームを観戦して配信したりするとき、素のゲーム画面を出すか、中継用の画面を自分で作るかになります。
このキットは、PC の中でゲームが出す情報（Riot の Live Client Data API `https://127.0.0.1:2999`、League クライアント〈読むだけ〉、Data Dragon）から、中継の画面を作ります。
画面の表示、出来事から日本語の実況・解説を作ること、ローカルの音声合成で読み上げること、リプレイを切ること、obs-websocket で OBS を動かすことまでを担います。

外へは何も送りません。サーバーは `127.0.0.1` だけで待ち受け、アカウントもテレメトリーもありません。
実況の台詞は既定ではテンプレートから作ります。LLM を使うのは、自分で接続先（ローカルでも外部でも）を指定したときだけです。

## 機能

- **オーバーレイ**（`/overlay`、1920x1080・60fps・透過）: スコア帯、オブジェクトのタイマー、ゴールド差、10人の表、キルフィード、交戦カード、交戦後のグラフ、リプレイ、決着、試合後の統計。観戦用と本人視点用のレイアウト。
- **ピック画面**（`/draft`）: League クライアントの進行に合わせたバン・ピック画面。試験用の台本つき。
- **操作画面**（`/control`）: 場面の切り替え（キー操作つき）、リプレイ、分割、注目選手、勝敗の確認、テスト音声。
- **自動の実況・解説**: 実況と解説が交代で話します。キル、連続キル、ファーストブラッド、エース、ドラゴン、バロン、ヘラルド、タワー、インヒビター、装備の完成、レベル6、ゴールド差、静かな時間の話題。台詞はその時点で配信画面に出ている情報だけを根拠にし、選手名は読み上げません。
- **ローカル TTS**: Irodori-TTS（GPU・説明文で作る合成音声。参照音声は任意で持ち込み）、VOICEVOX Nemo、Windows 標準の日本語音声。合成が間に合わない台詞は字幕で伝えます。
- **自動ハイライト**: 連続キル・エース・バロン・ドラゴンのスティール・インヒビターのあと、OBS のリプレイバッファーを保存してリプレイ用のシーンで流し、生の場面へ戻します（前回から75秒以内は流しません）。
- **OBS の自動進行**（obs-websocket）: チャンピオン選択・ロード・試合中・試合後に合わせてプロファイルとシーンを切り替え、プロジェクターの窓を開き、クライアントがロビーへ戻る前に待機画面で覆います。
- **待機画面と BGM**: 試合の合間に、自分の直近の戦績などのカードを回します。BGM は任意。
- **模擬データのモード**: 模擬試合を一通り再生できるので、実際の LoL と OBS が要る部分以外は、League を入れなくても動かせます。

![模擬データの操作画面](docs/control.png)

## 動かし方

必要なもの: Windows 10/11、Node.js 24 以上。実際の配信には、League of Legends、obs-websocket が有効な OBS Studio 30 以上、既定の声用に（任意）CUDA 対応 GPU と Irodori-TTS の環境。

```
git clone https://github.com/shoronpou/lol-broadcast-jp.git
cd lol-broadcast-jp
npm ci
npm run setup        # Data Dragon（パッチのデータと画像）と、Riot の公開ルート証明書を取得
npm run build
npm run dev -- --source=fixture
```

<http://127.0.0.1:47820/control> を開き、別のタブで <http://127.0.0.1:47820/overlay> を開きます。場面のボタンか `L`・`F`・`R`・`W` キーで、オーバーレイが切り替わります。模擬試合は実時間で進みます。

実況の声は、OBS が安全な音声経路を報告するまで意図して止めてあります。OBS が無いと何も聞こえません。1台の PC で聞くには、動作確認用のモードで起動し、ブラウザーで実況のページを開きます。

```
$env:LOLB_CAST_ROUTE = "test"        # PowerShell。bash なら LOLB_CAST_ROUTE=test npm run dev -- ...
npm run dev -- --source=fixture
# 続けて http://127.0.0.1:47820/caster?captions=1 を開く
```

何も設定していなければ、声は Windows 標準の日本語音声です（VOICEVOX Nemo や Irodori が動いていればそちらを使います）。

実際の試合では `--source=fixture` を付けずに起動し（ビルド後は `npm start`）、OBS に 1920x1080・60fps のブラウザーソースで `/overlay` を、`CASTER` という名前で `/caster` を追加します。
`npm run obs:setup` で OBS のプロファイルとシーンを作れます（先に OBS を閉じてください）。

## URL

すべて `127.0.0.1`、既定のポートは `47820`（`--port=` か `LOLB_PORT` で変更）。

| パス | 内容 |
|---|---|
| `/overlay` | OBS のブラウザーソース（1920x1080・透過） |
| `/draft` | バン・ピック画面（2つ目のブラウザーソース） |
| `/control` | 操作画面 |
| `/caster` | 実況・解説の声（音声のみ。`?captions=1` で字幕） |
| `/api/status` | 場面・時計・取得状況・クールダウン読み取りの状態（JSON） |
| `/api/cast` | 実況の状態（JSON） |
| `/api/highlight` | 自動ハイライトの状態（JSON） |
| `/api/autopilot` | OBS 自動進行の状態（JSON） |
| `/api/broadcast` | 中継のオン・オフと「LoL を開くと自動でオン」の状態（実際の試合を既定ポートで動かすときだけ） |

## しくみ

```
 League クライアント（読むだけ） Live Client Data API（127.0.0.1:2999）  Data Dragon（setup で取得）
          \                              |                                    /
           +----------------------  GameModel  ----------------------------+
                                         |
          Director（場面）--- SSE で表示の状態 ---> /overlay, /control
                                         |
          Commentator -> CueQueue -> TTS（Irodori / VOICEVOX / Windows）-> /caster（OBS の音声トラック）
                                         |
          Highlights + Autopilot -> obs-websocket -> OBS（シーン・リプレイバッファー・プロファイル）
```

- `src/server/model.ts` が API の生の応答を1つの試合状態にまとめ、`director.ts` がその状態と配信画面に出ている内容から場面を決めます。
- `commentary.ts` が優先度と期限つきの台詞を作ります。`lol-caster-agent/` は2人のキャスターの進行（発話権の交代、割り込み、無音を埋めるウォッチドッグ、オフライン評価）です。
- `irodori.ts` が台詞の優先度を盛り上がりの段（1〜5）に写し、段ごとに説明文・速さ・長さを変えます。
- `castroute.ts` は、OBS の音声経路が安全だと確認できたときだけ声を配信へ流します。設定を誤っても、大きな音ではなく無音になります。
- テストと `verify:*` は、偽の OBS（obs-websocket）・偽の League クライアント・偽の TTS サーバーを相手に動きます。

## 設定

任意の環境変数は [`.env.example`](.env.example) にまとめています。サーバーが読むのはプロセスの環境変数で、このファイルではありません。
git 管理外のローカル設定: `config/voices.local.json`・`config/rights.local.json`（書式は `*.example.json`）は、書面で許可を得た第三者の参照音声を使うときだけ使います。`config/standby-rundown.json` は待機画面のカードの並びです。

実況の LLM（任意）は、OpenAI 互換の chat completions の接続先なら使えます。

```
LOLB_CAST_LLM_ENDPOINT=http://127.0.0.1:11434/v1/chat/completions
LOLB_CAST_LLM_MODEL=your-model
```

設定しなければテンプレートだけで実況し、どこへも送りません。

| コマンド | 内容 |
|---|---|
| `npm run setup` | Data Dragon と Riot の公開ルート証明書を `cache/`・`certs/` へ取得（コミットしない） |
| `npm run build` / `npm test` | 型の確認とコンパイル／単体テスト |
| `npm run render`・`render:draft`・`render:control` | 模擬データから場面を PNG に描く（`npm run backdrop` が合成の背景を作る） |
| `npm run verify:fixture`・`verify:autopilot`・`verify:open-lol` など | 偽の相手に対する通し検証（[docs/operation.ja.md](docs/operation.ja.md)） |

## 制限

- OBS の自動進行・音声経路の検査・プロセス単位の音声取得は Windows 専用です。模擬データのモードとテストは Node 24 が動く環境なら動きます。
- 日本語専用です。画面の文字も実況も日本語です。
- 既定の声には CUDA 対応 GPU と、別途入れる Irodori-TTS が要ります（同梱しません）。声の録音は一切含みません。[tools/voicelab/README.md](tools/voicelab/README.md) を参照してください。
- カスタムゲームの観戦では、取れる情報が本人視点より少なく、API が出さない値は「-」になります。
- 本人視点では、OBS のゲームキャプチャから自分のスキル欄のクールダウンの数字を読み取れます（自分の画面だけ。敵や観戦中の選手は読みません）。画面の読み取りを一切したくなければ `LOLB_COOLDOWN=0` にしてください。Riot の最新のサードパーティ規約は各自で確認してください。
- テストは、模擬データを記録したパッチ（16.23.1）の Data Dragon を前提にします。ゲームが見つからないとき、`npm run setup` はそのパッチを取得します。
- OBS・Irodori・実際の試合の経路は、テストでは偽の相手で確かめています。このリリースのために、まっさらな別の PC で通したものではありません。
- 運用の詳細（日本語）は [docs/operation.ja.md](docs/operation.ja.md)。

## Riot Games について

lol-broadcast-jp isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

（訳）lol-broadcast-jp は Riot Games の承認を受けたものではなく、Riot Games や Riot Games の資産の制作・運営に公式に関わる人の見解や意見を反映するものではありません。Riot Games および関連するすべての資産は、Riot Games, Inc. の商標または登録商標です。

スクリーンショットに写るチャンピオン・アイテム・スペルの画像は Data Dragon のものです。このリポジトリには含めず、セットアップのスクリプトが手元へ取得します。

## 第三者の素材とライセンス

| 項目 | ライセンス |
|---|---|
| Barlow フォント（`overlay/fonts/`） | SIL Open Font License 1.1。[overlay/fonts/OFL.txt](overlay/fonts/OFL.txt) |
| 効果音（`overlay/sfx/`） | `tools/sfx/*.mjs` がこのリポジトリで合成（再生成すると同じファイルになる） |
| ステータスのアイコン（`overlay/img/*.svg`） | このプロジェクトのために描いたもの |
| Irodori-TTS（任意・同梱しない） | MIT |
| 待機 BGM（任意） | Riot の Creator-Safe プレイリストを SoundCloud の埋め込みで流すだけ。取得・再配布はしない |

## ライセンス

[MIT](LICENSE) (c) 2026 shoronpou
