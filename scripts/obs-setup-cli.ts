// npm run obs:setup の入口。obs-setup.ts 自体に top-level await を置くと、obs-restore.ts との循環 import で
// 動的 import が終わらず（unsettled top-level await・exit 13）、LoL 用の設定のまま止まるので入口を分けた。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../src/server/paths.js";
import { stamp } from "./obs-common.js";
import { runSetup } from "./obs-setup.js";

const { code, log } = await runSetup();
const dir = join(ROOT, "evidence", "runs", `obs-setup-${stamp()}`);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "run.json"), JSON.stringify({ kind: "obs-setup", exit: code, ...log }, null, 1));
console.log(JSON.stringify({ exit: code, ...log }, null, 1));
process.exit(code);
