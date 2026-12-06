// 実機の素の画像を読んで、欄ごとの結果を出す。使い方: npx tsx tools/cooldown/calib-read.ts <live のファイル名>...
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeShot } from "../../src/server/cooldown-image.js";
import { readCooldowns, CD_SLOTS } from "../../src/server/cooldown.js";
import { COOLDOWN_DIR } from "./lib.js";
for (const f of process.argv.slice(2)) {
  const img = decodeShot(readFileSync(join(COOLDOWN_DIR, "live", f)).toString("base64"));
  const r = readCooldowns(img);
  console.log(f, `ok=${r.ok}`);
  for (const s of CD_SLOTS) console.log(" ", s, r.slots[s].state, r.slots[s].remaining, r.slots[s].why);
}
