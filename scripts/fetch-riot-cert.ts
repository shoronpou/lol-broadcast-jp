// Riot の公開ルート証明書を certs/riotgames.pem へ取得する。Live Client Data API（https://127.0.0.1:2999）の TLS の検証に使う。
// 配布元: Riot Developer Portal の公式ドキュメントが案内している PEM。このリポジトリには含めず、実行時に取得する。
// 使い方: npm run cert
import { mkdir, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "../src/server/paths.js";

const URL_PEM = "https://static.developer.riotgames.com/docs/lol/riotgames.pem";
const dest = join(ROOT, "certs", "riotgames.pem");
try { await access(dest); console.log("certs/riotgames.pem は取得済み"); process.exit(0); } catch { /* 無ければ取得 */ }
const r = await fetch(URL_PEM);
if (!r.ok) { console.error(`取得に失敗: ${r.status} ${URL_PEM}`); process.exit(1); }
const text = await r.text();
if (!text.includes("BEGIN CERTIFICATE")) { console.error("証明書ではない応答だった"); process.exit(1); }
await mkdir(join(ROOT, "certs"), { recursive: true });
await writeFile(dest, text);
console.log("certs/riotgames.pem を保存した");
