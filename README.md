# lol-broadcast-jp

> A local-only Japanese broadcast kit for League of Legends and OBS: a 1920x1080 overlay, a control panel, automatic play-by-play and color commentary with local TTS, and automatic highlight replays. Nothing leaves your PC.

[日本語版 / Japanese](README.ja.md)

![The overlay rendered from the bundled fixture match](docs/overlay.png)

*The overlay at 25:06 of the bundled fixture match (fake players, fake names), rendered by `npm run render` over a synthetic backdrop.*

## What and why

If you stream your own LoL games to friends, or spectate a custom game, you either show the raw game or you build a broadcast package by hand.
`lol-broadcast-jp` builds the package from what the game already exposes on your machine: the Riot Live Client Data API (`https://127.0.0.1:2999`), the League client (read-only), and Data Dragon.
It draws the on-air graphics, writes Japanese commentary from the events, speaks it through a local text-to-speech engine, cuts replays, and drives OBS through obs-websocket.

Privacy is the point. The server listens on `127.0.0.1` only, there is no account and no telemetry, and match data is never uploaded.
The commentary is template-based by default. An LLM is used only if you point it at an endpoint yourself (local or hosted), and then it is sent the match context you configured it for.

## Features

- **Overlay** (`/overlay`, 1920x1080 at 60 fps, transparent): score band, objective timers, gold lead, ten-player table, kill feed, fight cards, post-fight graphs, replay bar, result and post-game stats. Spectator and own-view (POV) layouts.
- **Draft screen** (`/draft`): ban/pick board driven by the League client, with a scripted fixture for testing.
- **Control panel** (`/control`): scene buttons with keyboard shortcuts, replay, split view, focus player, result confirmation, voice test.
- **Automatic commentary**: a play-by-play voice and a color voice take turns. Kills, multi-kills, first blood, aces, dragons, baron, heralds, turrets, inhibitors, item completions, level 6, gold swings and quiet-time talking points. Every line is grounded in what is on the program feed at that moment, and the voices never read player names aloud.
- **Local TTS**: Irodori-TTS (GPU, caption-driven synthetic voices; a reference WAV is optional and bring-your-own), VOICEVOX Nemo, or the Windows Japanese voice. If synthesis is too slow, the line is shown as a caption instead.
- **Auto highlights**: after multi-kills, aces, baron, stolen dragons or inhibitors, it saves the OBS replay buffer, plays a short clip of the fight on a replay scene, then returns to the live scene (at most one every 75 seconds).
- **OBS autopilot** (obs-websocket): switches profile and scene by champion select, loading screen, in-game and post-game state; opens the program projector; covers the lobby before the client returns to it.
- **Standby screen and BGM**: card rotation between games from your own recent results, plus an optional BGM source.
- **Offline fixture mode**: a complete simulated match, so everything above except the live game and OBS runs without League installed.

![The control panel in fixture mode](docs/control.png)

## Quick start

Requirements: Windows 10/11, Node.js 24 or newer. For live use: League of Legends, OBS Studio 30 or newer with the built-in obs-websocket server enabled, and optionally an Irodori-TTS environment (CUDA GPU) for the default voice.

```
git clone https://github.com/shoronpou/lol-broadcast-jp.git
cd lol-broadcast-jp
npm ci
npm run setup        # downloads Data Dragon (patch data and images) and Riot's public root certificate
npm run build
npm run dev -- --source=fixture
```

Open <http://127.0.0.1:47820/control>, then <http://127.0.0.1:47820/overlay> in another tab. Press the scene buttons or `L`, `F`, `R`, `W` to see the overlay change. The fixture match plays in real time.

The commentary voice is deliberately held back until OBS reports a safe audio route, so with no OBS you hear nothing. To hear it on a single PC, start the server in dry-run mode and open the caster page in a browser:

```
$env:LOLB_CAST_ROUTE = "test"        # PowerShell; bash: LOLB_CAST_ROUTE=test npm run dev -- ...
npm run dev -- --source=fixture
# then open http://127.0.0.1:47820/caster?captions=1
```

With nothing else configured the voice is the Windows Japanese voice (VOICEVOX Nemo or Irodori are used when they are running).

For a live game, start without `--source=fixture` (`npm start` after building), add a Browser Source of 1920x1080 at 60 fps pointing at `/overlay` and another named `CASTER` pointing at `/caster`.
`npm run obs:setup` can create the OBS profile and scenes for you (close OBS first).

## URLs

All on `127.0.0.1`, default port `47820` (`--port=` or `LOLB_PORT`).

| Path | What |
|---|---|
| `/overlay` | OBS browser source, 1920x1080, transparent |
| `/draft` | Ban/pick screen as a second browser source |
| `/control` | Control panel |
| `/caster` | The voice of the commentators (audio only; `?captions=1` shows subtitles) |
| `/api/status` | Scene, clock, poller and cooldown state (JSON) |
| `/api/cast` | Commentary state (JSON) |
| `/api/highlight` | Auto-highlight state (JSON) |
| `/api/autopilot` | OBS autopilot state (JSON) |
| `/api/broadcast` | Broadcast on/off and the "turn on when LoL opens" watcher (live source on the default port only) |

## How it works

```
 League client (read-only)      Live Client Data API (127.0.0.1:2999)      Data Dragon (cached at setup)
          \                              |                                       /
           +----------------------  GameModel  -------------------------------+
                                         |
          Director (scenes) ------ overlay state over SSE -----> /overlay, /control
                                         |
          Commentator -> CueQueue -> TTS (Irodori / VOICEVOX / Windows) -> /caster (OBS audio track)
                                         |
          Highlights + Autopilot -> obs-websocket -> OBS (scenes, replay buffer, profile)
```

- `src/server/model.ts` turns raw API frames into one game state; `director.ts` picks the scene from that state and from what is visible on the program feed.
- `commentary.ts` creates lines with priorities and deadlines; `lol-caster-agent/` is the two-caster harness (turn taking, interruptions, a watchdog that fills dead air, an offline evaluator).
- `irodori.ts` maps priority to a hype level 1 to 5 that changes the caption, speed and length of each line.
- `castroute.ts` only lets the voice reach the stream when OBS reports a safe audio route, so a misconfiguration is silent rather than loud.
- The tests and `verify:*` scripts run against fakes: a fake OBS (obs-websocket), a fake League client and a fake TTS server.

## Configuration

Optional environment variables are listed in [`.env.example`](.env.example). The server reads the process environment, not the file.
Examples of local-only files (git-ignored): `config/voices.local.json` and `config/rights.local.json` (see the `*.example.json` files) for third-party reference voices you have written permission to use; `config/standby-rundown.json` is the card order for the standby screen.

The optional caster LLM works with any OpenAI-compatible chat completions endpoint:

```
LOLB_CAST_LLM_ENDPOINT=http://127.0.0.1:11434/v1/chat/completions
LOLB_CAST_LLM_MODEL=your-model
```

Without it, the commentary comes from templates and nothing is sent anywhere.

| Command | What |
|---|---|
| `npm run setup` | Fetch Data Dragon and Riot's public root certificate into `cache/` and `certs/` (not committed) |
| `npm run build` / `npm test` | Type-check and compile / unit tests |
| `npm run render`, `render:draft`, `render:control` | Render scenes to PNG from fixture data (`npm run backdrop` makes the synthetic background) |
| `npm run verify:fixture`, `verify:autopilot`, `verify:open-lol`, ... | End-to-end checks against fakes (see [docs/operation.ja.md](docs/operation.ja.md)) |

## Limitations

- Windows only for the OBS autopilot, audio-route checks and process-level audio capture. The fixture mode and tests run wherever Node 24 runs.
- Japanese only. The overlay text and the commentary are in Japanese.
- The default voice needs a CUDA GPU and a separate Irodori-TTS installation that is not bundled. No voice recordings are shipped; see [tools/voicelab/README.md](tools/voicelab/README.md).
- The spectator HUD of a custom game exposes less data than a player HUD; some tables show "-" for values the API does not provide.
- Own-view mode can read the cooldown numbers of your own ability bar from the OBS game capture (your own screen only, never enemies or spectated players). Turn it off with `LOLB_COOLDOWN=0` if you want no screen reading at all, and check Riot's current third-party policy yourself.
- The test suite expects the Data Dragon patch that the fixtures were recorded on (16.23.1). `npm run setup` fetches it when no installed game is found.
- The OBS, Irodori and live-game paths are covered by fakes in tests; they have not been exercised on a fresh machine for this release.
- The detailed operating notes are in Japanese: [docs/operation.ja.md](docs/operation.ja.md).

## Riot Games notice

lol-broadcast-jp isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.

League of Legends champion, item and spell images shown in the screenshots come from Data Dragon. They are not stored in this repository; the setup script downloads them for local use.

## Third-party assets and licenses

| Item | License |
|---|---|
| Barlow fonts (`overlay/fonts/`) | SIL Open Font License 1.1, see [overlay/fonts/OFL.txt](overlay/fonts/OFL.txt) |
| Sound effects (`overlay/sfx/`) | Synthesized by `tools/sfx/*.mjs` in this repository (regenerating gives identical files) |
| Stat icons (`overlay/img/*.svg`) | Drawn for this project |
| Irodori-TTS (optional, not bundled) | MIT |
| Standby BGM (optional) | Riot's Creator-Safe playlist played through the SoundCloud embed; not downloaded or redistributed |

## License

[MIT](LICENSE) (c) 2026 shoronpou
