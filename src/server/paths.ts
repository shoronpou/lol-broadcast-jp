import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
// src/server または dist/src/server のどちらから動いてもリポジトリ直下を指す
export const ROOT = resolve(here, here.includes(`${"dist"}`) ? "../../.." : "../..");
