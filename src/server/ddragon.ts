// パッチを固定した Data Dragon のローカルキャッシュから、肖像・アイコン・日本語名・価格を引く。
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./paths.js";
import { ABILITY_SLOTS, type AbilitySlot } from "../shared/types.js";

type AbilityAsset = { id?: string; name: string; img: string };

export interface DDragon {
  version: string;
  champByName(name: string, raw?: string): { key: string; name: string; en: string; img: string; loading: string; partype: string; ultImg: string } | null;
  /** LCU の championId（数値）から Data Dragon の英語キー（"Ahri" など）を引く。無ければ null */
  champKeyByNumber?(n: number): string | null;
  abilities(key: string): Partial<Record<AbilitySlot, AbilityAsset>>;
  item(id: number): { name: string; img: string; total: number; tags: string[] } | null;
  spell(displayName: string, raw?: string): { key: string; name: string; img: string } | null;
  rune(id: number): { name: string; img: string } | null;
}

export function loadDDragon(version?: string): DDragon {
  const base = join(ROOT, "cache", "ddragon");
  const v = version ?? JSON.parse(readFileSync(join(base, "current.json"), "utf8")).version;
  const dir = join(base, v, "data");
  const load = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8"));
  const champJa = load("ja_JP_champion.json").data;
  const champEn = load("en_US_champion.json").data;
  const itemJa = load("ja_JP_item.json").data;
  const spellJa = load("ja_JP_summoner.json").data;
  const spellEn = load("en_US_summoner.json").data;
  const runesJa = load("ja_JP_runesReforged.json");

  // championName（英語表示名）と rawChampionName（game_character_displayname_<Key>）の両方で引く
  const byEnName = new Map<string, string>();
  for (const [key, c] of Object.entries<any>(champEn)) {
    byEnName.set(c.name.toLowerCase(), key);
    byEnName.set(key.toLowerCase(), key);
  }
  const keyByNum = new Map<number, string>();
  for (const [key, c] of Object.entries<any>(champEn)) if (Number.isFinite(Number(c.key))) keyByNum.set(Number(c.key), key);
  const jaByName = new Map<string, string>();
  for (const [key, c] of Object.entries<any>(champJa)) jaByName.set(c.name, key);

  const spellByEn = new Map<string, string>();
  for (const [key, s] of Object.entries<any>(spellEn)) spellByEn.set(s.name.toLowerCase(), key);

  const runeById = new Map<number, { name: string; icon: string }>();
  for (const tree of runesJa) {
    runeById.set(tree.id, { name: tree.name, icon: `${tree.id}.png` });
    for (const slot of tree.slots) for (const r of slot.runes) runeById.set(r.id, { name: r.name, icon: `${r.id}.png` });
  }
  const url = (sub: string, f: string) => `/ddragon/${v}/${sub}/${f}`;
  const cachedAbilities = new Map<string, Partial<Record<AbilitySlot, AbilityAsset>>>();
  function abilities(key: string) {
    const cached = cachedAbilities.get(key);
    if (cached) return cached;
    const icons: Partial<Record<AbilitySlot, AbilityAsset>> = {};
    if (!Object.hasOwn(champJa, key)) return icons;
    try {
      const details = JSON.parse(readFileSync(join(dir, "champion", `${key}.json`), "utf8")).data[key];
      for (const [index, slot] of ABILITY_SLOTS.entries()) {
        const skill = index === 0 ? details.passive : details.spells?.[index - 1];
        const filename = skill?.image?.full;
        if (typeof skill?.name !== "string" || typeof filename !== "string") continue;
        const folder = index === 0 ? "passive" : "ability";
        const img = existsSync(join(base, v, folder, filename)) ? url(folder, filename) : "";
        icons[slot] = { id: typeof skill.id === "string" ? skill.id : undefined, name: skill.name, img };
      }
    } catch {}
    cachedAbilities.set(key, icons);
    return icons;
  }

  return {
    version: v,
    champKeyByNumber(n) { return keyByNum.get(Number(n)) ?? null; },
    champByName(name, raw) {
      let key: string | undefined;
      const m = raw?.match(/game_character_displayname_(\w+)/);
      if (m && champJa[m[1]]) key = m[1];
      key ??= byEnName.get(name.toLowerCase()) ?? jaByName.get(name);
      if (!key) return null;
      const c = champJa[key];
      const ultImg = abilities(key).R?.img ?? "";
      return { key, name: c.name, en: champEn[key]?.name ?? key, img: url("champion", c.image.full), loading: `/ddragon-loading/${key}_0.jpg`, partype: champEn[key]?.partype ?? "", ultImg };
    },
    abilities,
    item(id) {
      const it = itemJa[String(id)];
      if (!it) return null;
      return { name: it.name, img: url("item", `${id}.png`), total: it.gold?.total ?? 0, tags: it.tags ?? [] };
    },
    spell(displayName, raw) {
      // rawDisplayName: GeneratedTip_SummonerSpell_SummonerFlash_DisplayName
      let key = raw?.match(/SummonerSpell_(\w+?)_DisplayName/)?.[1];
      if (!key || !spellJa[key]) key = spellByEn.get(displayName.toLowerCase());
      if (!key || !spellJa[key]) return null;
      const s = spellJa[key];
      return { key, name: s.name, img: url("spell", s.image.full) };
    },
    rune(id) {
      const r = runeById.get(id);
      return r ? { name: r.name, img: url("perk", r.icon) } : null;
    },
  };
}

export function ddragonFile(version: string, sub: string, file: string): string | null {
  const p = join(ROOT, "cache", "ddragon", version, sub, file);
  return existsSync(p) ? p : null;
}
