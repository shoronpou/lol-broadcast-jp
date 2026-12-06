// verify:autopilot 用の偽の obs64.exe。呼ばれた引数と作業フォルダーだけを記録して終わる（本物の OBS は起動しない）。
import { writeFileSync } from "node:fs";
const mark = process.env.LOLB_FAKE_LAUNCH_MARK;
if (mark) writeFileSync(mark, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), at: Date.now() }), "utf8");
// 起動した OBS が「プロセス一覧にいる」状態を真似る（番組サーバーは LOLB_OBS_PROCESS_LIST_FILE を tasklist の代わりに読む）。終了しても一覧には残す＝OBS がまだ立ち上がっている最中。
const list = process.env.LOLB_OBS_PROCESS_LIST_FILE;
if (list) writeFileSync(list, JSON.stringify({ names: [process.env.LOLB_OBS_PROCESS ?? "obs64.exe"] }), "utf8");
