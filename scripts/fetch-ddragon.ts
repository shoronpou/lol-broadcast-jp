// Data Dragon をゲームと同じパッチでローカルに保存する。
// Data Dragon は Riot が配るゲームの画像・名前のデータ。このリポジトリには含めず、実行時に cache/ddragon へ取得する。
// 使い方: npm run ddragon -- [version]
// 版の決め方: 引数 → 環境変数 LOLB_DDRAGON_VERSION → インストール済みの League of Legends（LOL_EXE または既定の場所）の版に合う最新
//             → 模擬データ（fixtures/）を記録したパッチ 16.23.1。
import { mkdir, writeFile, access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1");
const CACHE = join(ROOT, "cache", "ddragon");
const CDN = "https://ddragon.leagueoflegends.com/cdn";
/** fixtures/ と tests/ が前提にしているパッチ。ゲームが見つからないときの既定 */
const FIXTURE_VERSION = "16.23.1";

function gameVersion(): string | null {
  try {
    if (process.platform !== "win32") return null;
    const exe = process.env.LOL_EXE ?? "C:/Riot Games/League of Legends/Game/League of Legends.exe";
    if (!existsSync(exe)) return null;
    const out = execFileSync("powershell", [
      "-NoProfile",
      "-Command",
      `(Get-Item '${exe.replace(/'/g, "''")}').VersionInfo.FileVersion`,
    ], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return out || null;
  } catch {
    return null;
  }
}

async function exists(p: string) {
  try { await access(p); return true; } catch { return false; }
}

async function getJson(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

async function getFile(url: string, dest: string) {
  if (await exists(dest)) return false;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  await writeFile(dest, Buffer.from(await r.arrayBuffer()));
  return true;
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<unknown>) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

const versions: string[] = await getJson("https://ddragon.leagueoflegends.com/api/versions.json");
const gv = gameVersion();
let version = process.argv[2] ?? process.env.LOLB_DDRAGON_VERSION;
if (!version) {
  const mm = gv ? gv.split(".").slice(0, 2).join(".") : null;
  version = (mm && versions.find((v) => v.startsWith(mm + "."))) || (versions.includes(FIXTURE_VERSION) ? FIXTURE_VERSION : versions[0]);
}
console.log(`game exe ${gv ?? "unknown"} -> ddragon ${version}`);

const dir = join(CACHE, version);
for (const sub of ["champion", "item", "spell", "perk", "data", "ability", "passive"]) await mkdir(join(dir, sub), { recursive: true });

const files = ["champion.json", "item.json", "summoner.json", "runesReforged.json"];
for (const lang of ["ja_JP", "en_US"]) {
  for (const f of files) {
    const dest = join(dir, "data", `${lang}_${f}`);
    if (!(await exists(dest))) await writeFile(dest, JSON.stringify(await getJson(`${CDN}/${version}/data/${lang}/${f}`)));
  }
}
const champs = JSON.parse(await readFile(join(dir, "data", "en_US_champion.json"), "utf8"));
const items = JSON.parse(await readFile(join(dir, "data", "en_US_item.json"), "utf8"));
const spells = JSON.parse(await readFile(join(dir, "data", "en_US_summoner.json"), "utf8"));
const runes = JSON.parse(await readFile(join(dir, "data", "en_US_runesReforged.json"), "utf8"));

const jobs: [string, string][] = [];
for (const c of Object.values<any>(champs.data)) jobs.push([`${CDN}/${version}/img/champion/${c.image.full}`, join(dir, "champion", c.image.full)]);
for (const [id] of Object.entries<any>(items.data)) jobs.push([`${CDN}/${version}/img/item/${id}.png`, join(dir, "item", `${id}.png`)]);
for (const s of Object.values<any>(spells.data)) jobs.push([`${CDN}/${version}/img/spell/${s.image.full}`, join(dir, "spell", s.image.full)]);
for (const tree of runes) {
  jobs.push([`${CDN}/img/${tree.icon}`, join(dir, "perk", `${tree.id}.png`)]);
  for (const slot of tree.slots) for (const r of slot.runes) jobs.push([`${CDN}/img/${r.icon}`, join(dir, "perk", `${r.id}.png`)]);
}
let fetched = 0, failed = 0;
await pool(jobs, 12, async ([u, d]) => {
  try { if (await getFile(u, d)) fetched++; } catch (e) { failed++; console.warn(String(e)); }
});
await writeFile(join(CACHE, "current.json"), JSON.stringify({ version, gameExe: gv, fetchedAt: new Date().toISOString(), assets: jobs.length, failed }, null, 1));
console.log(`assets ${jobs.length}, newly fetched ${fetched}, failed ${failed}`);

// チャンピオン詳細と、詳細パネルに表示するパッシブ・Q/W/E/Rの公式アイコン
await mkdir(join(dir, "data", "champion"), { recursive: true });
const abilityJobs = new Map<string, string>();
await pool(Object.keys(champs.data), 8, async (key: string) => {
  const dest = join(dir, "data", "champion", `${key}.json`);
  if (!(await exists(dest))) await writeFile(dest, JSON.stringify(await getJson(`${CDN}/${version}/data/en_US/champion/${key}.json`)));
  const d = JSON.parse(await readFile(dest, "utf8")).data[key];
  for (const skill of [d.passive, ...(d.spells ?? [])]) {
    const img = skill?.image;
    if (!img?.full || (img.group !== "passive" && img.group !== "spell")) continue;
    const folder = img.group === "passive" ? "passive" : "ability";
    abilityJobs.set(join(dir, folder, img.full), `${CDN}/${version}/img/${img.group}/${img.full}`);
  }
});
let abilityFetched = 0, abilityFailed = 0;
await pool([...abilityJobs], 12, async ([dest, url]) => {
  try { if (await getFile(url, dest)) abilityFetched++; } catch (e) { abilityFailed++; console.warn(String(e)); }
});
console.log(`champion ability icons ${abilityJobs.size}, newly fetched ${abilityFetched}, failed ${abilityFailed}`);
