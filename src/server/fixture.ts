// 版を固定した模擬試合。Riot公式サンプル（fixtures/riot_liveclientdata_sample.json）と同じ形の応答を、
// ゲーム時刻 t ごとに決定的に作る。模擬データであることは provenance=fixture で区別する。
import type { RawFrame } from "./model.js";
import type { SpectatorHudPlayer } from "./model.js";

type Pos = "TOP" | "JUNGLE" | "MIDDLE" | "BOTTOM" | "UTILITY";
interface FxPlayer { name: string; ign: string; champ: string; team: "ORDER" | "CHAOS"; pos: Pos; spells: [string, string]; keystone: number; build: number[]; boots: number; trinket: number; csRate: number; partype: string }

const SPELL: Record<string, string> = { Flash: "SummonerFlash", Teleport: "SummonerTeleport", Smite: "SummonerSmite", Ignite: "SummonerDot", Heal: "SummonerHeal", Exhaust: "SummonerExhaust", Barrier: "SummonerBarrier" };

export const FX_PLAYERS: FxPlayer[] = [
  { name: "BlueTop#FX", ign: "Kaede", champ: "Ambessa", team: "ORDER", pos: "TOP", spells: ["Teleport", "Flash"], keystone: 8010, build: [3071, 3053, 3161, 3026], boots: 3047, trinket: 3340, csRate: 8.1, partype: "Energy" },
  { name: "BlueJng#FX", ign: "Rook", champ: "XinZhao", team: "ORDER", pos: "JUNGLE", spells: ["Smite", "Flash"], keystone: 8010, build: [3078, 3053, 6333, 3026], boots: 3047, trinket: 3364, csRate: 6.4, partype: "Mana" },
  { name: "BlueMid#FX", ign: "Sorano", champ: "Taliyah", team: "ORDER", pos: "MIDDLE", spells: ["Flash", "Teleport"], keystone: 8112, build: [6655, 3020, 3089, 3135], boots: 0, trinket: 3340, csRate: 8.6, partype: "Mana" },
  { name: "BlueBot#FX", ign: "Hibiki", champ: "Ezreal", team: "ORDER", pos: "BOTTOM", spells: ["Flash", "Heal"], keystone: 8369, build: [3508, 3078, 3036, 3026], boots: 3158, trinket: 3340, csRate: 9.2, partype: "Mana" },
  { name: "BlueSup#FX", ign: "Mochi", champ: "Rell", team: "ORDER", pos: "UTILITY", spells: ["Flash", "Ignite"], keystone: 8439, build: [3190, 3050, 3109], boots: 3111, trinket: 3364, csRate: 1.2, partype: "Mana" },
  { name: "RedTop#FX", ign: "Garnet", champ: "KSante", team: "CHAOS", pos: "TOP", spells: ["Teleport", "Flash"], keystone: 8437, build: [3068, 3075, 3143, 3065], boots: 3047, trinket: 3340, csRate: 7.6, partype: "Mana" },
  { name: "RedJng#FX", ign: "Vesper", champ: "Viego", team: "CHAOS", pos: "JUNGLE", spells: ["Smite", "Flash"], keystone: 8010, build: [3153, 3071, 3026], boots: 3047, trinket: 3364, csRate: 6.1, partype: "None" },
  { name: "RedMid#FX", ign: "Lumen", champ: "Ahri", team: "CHAOS", pos: "MIDDLE", spells: ["Flash", "Ignite"], keystone: 8112, build: [6655, 3020, 3157, 3089], boots: 0, trinket: 3340, csRate: 8.3, partype: "Mana" },
  { name: "RedBot#FX", ign: "Arrowz", champ: "Varus", team: "CHAOS", pos: "BOTTOM", spells: ["Flash", "Heal"], keystone: 8005, build: [3124, 3091, 3006, 3302], boots: 0, trinket: 3340, csRate: 8.9, partype: "Mana" },
  { name: "RedSup#FX", ign: "Tetsu", champ: "Nautilus", team: "CHAOS", pos: "UTILITY", spells: ["Flash", "Ignite"], keystone: 8439, build: [3190, 3109, 3050], boots: 3111, trinket: 3364, csRate: 1.1, partype: "Mana" },
];

/** [時刻, 種類, 引数] の決定的な試合の流れ。 */
export const FX_EVENTS: any[] = [
  [0, "GameStart", {}],
  [65, "MinionsSpawning", {}],
  [412, "ChampionKill", { KillerName: "BlueJng#FX", VictimName: "RedTop#FX", Assisters: ["BlueTop#FX"] }],
  [412.5, "FirstBlood", { Recipient: "BlueJng#FX" }],
  [323, "HordeKill", { KillerName: "BlueJng#FX", Stolen: "False" }],
  [601, "DragonKill", { KillerName: "RedJng#FX", DragonType: "Water", Stolen: "False" }],
  [700, "ChampionKill", { KillerName: "RedMid#FX", VictimName: "BlueMid#FX", Assisters: ["RedJng#FX"] }],
  [811, "TurretKilled", { KillerName: "BlueBot#FX", TurretKilled: "Turret_T2_R_03_A" }],
  [905, "ChampionKill", { KillerName: "BlueBot#FX", VictimName: "RedBot#FX", Assisters: ["BlueSup#FX"] }],
  [908, "ChampionKill", { KillerName: "RedSup#FX", VictimName: "BlueSup#FX", Assisters: ["RedBot#FX"] }],
  [910, "ChampionKill", { KillerName: "BlueMid#FX", VictimName: "RedSup#FX", Assisters: ["BlueBot#FX", "BlueJng#FX"] }],
  [1012, "DragonKill", { KillerName: "RedJng#FX", DragonType: "Hextech", Stolen: "False" }],
  [1100, "TurretKilled", { KillerName: "RedTop#FX", TurretKilled: "Turret_T1_L_03_A" }],
  [1290, "ChampionKill", { KillerName: "BlueTop#FX", VictimName: "RedJng#FX", Assisters: [] }],
  [1420, "DragonKill", { KillerName: "BlueJng#FX", DragonType: "Fire", Stolen: "False" }],
  [1500, "ChampionKill", { KillerName: "BlueMid#FX", VictimName: "RedMid#FX", Assisters: ["BlueJng#FX"] }],
  [1503, "ChampionKill", { KillerName: "BlueBot#FX", VictimName: "RedBot#FX", Assisters: ["BlueSup#FX"] }],
  [1506, "ChampionKill", { KillerName: "RedTop#FX", VictimName: "BlueTop#FX", Assisters: [] }],
  [1508, "ChampionKill", { KillerName: "BlueBot#FX", VictimName: "RedSup#FX", Assisters: ["BlueSup#FX"] }],
  [1508, "Multikill", { KillerName: "BlueBot#FX", KillStreak: 2 }], // 実 API と同じく2キル目と同時刻
  [1545, "BaronKill", { KillerName: "BlueJng#FX", Stolen: "False", Assisters: ["BlueTop#FX", "BlueMid#FX"] }],
  [1610, "TurretKilled", { KillerName: "BlueTop#FX", TurretKilled: "Turret_T2_C_05_A" }],
  [1690, "TurretKilled", { KillerName: "BlueBot#FX", TurretKilled: "Turret_T2_C_04_A" }],
  [1702, "InhibKilled", { KillerName: "BlueMid#FX", InhibKilled: "Barracks_T2_C1" }],
  [1820, "ChampionKill", { KillerName: "BlueJng#FX", VictimName: "RedSup#FX", Assisters: ["BlueSup#FX"] }],
  [1822, "ChampionKill", { KillerName: "BlueMid#FX", VictimName: "RedMid#FX", Assisters: [] }],
  [1824, "ChampionKill", { KillerName: "BlueBot#FX", VictimName: "RedBot#FX", Assisters: [] }],
  [1826, "ChampionKill", { KillerName: "BlueTop#FX", VictimName: "RedTop#FX", Assisters: ["BlueJng#FX"] }],
  [1828, "ChampionKill", { KillerName: "BlueBot#FX", VictimName: "RedJng#FX", Assisters: [] }],
  [1828.5, "Ace", { Acer: "BlueBot#FX", AcingTeam: "ORDER" }],
  [1855, "TurretKilled", { KillerName: "BlueBot#FX", TurretKilled: "Turret_T2_C_01_A" }],
  [1866, "GameEnd", { Result: "Win" }],
].sort((a: any, b: any) => a[0] - b[0]);
export const FX_END = 1866;

function rng(seed: number) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; }; }

export interface FixtureOptions { activeName?: string | null; spectator?: boolean; /** 負例試験用: 指定した選手の値を欠測にする（idx は 0〜9） */ drop?: { idx: number; scores?: boolean; items?: boolean; hud?: boolean }[] }

export class FixtureGame {
  constructor(private opt: FixtureOptions = {}) {}

  deathsOf(name: string, t: number) { return FX_EVENTS.filter((e) => e[1] === "ChampionKill" && e[0] <= t && e[2].VictimName === name); }

  playerlist(t: number): any[] {
    return FX_PLAYERS.map((p, idx) => {
      const level = Math.min(18, 1 + Math.floor(Math.max(0, t - 15) / (p.pos === "UTILITY" ? 115 : 92)));
      const csRaw = Math.max(0, Math.floor(((t - 90) / 60) * p.csRate));
      const kills = FX_EVENTS.filter((e) => e[1] === "ChampionKill" && e[0] <= t && e[2].KillerName === p.name).length;
      const deaths = this.deathsOf(p.name, t);
      const assists = FX_EVENTS.filter((e) => e[1] === "ChampionKill" && e[0] <= t && e[2].Assisters?.includes(p.name)).length;
      const lastDeath = deaths.at(-1)?.[0] ?? -999;
      const respawnLen = 6 + level * 2.2 + Math.max(0, t - 900) / 120;
      const isDead = t - lastDeath < respawnLen;
      const items: any[] = [];
      // 購入: 4分ごとに完成品1つ（決定的）。ブーツは5分。
      const done = Math.min(p.build.length, Math.floor(Math.max(0, t - 240) / 330));
      let slot = 0;
      for (let i = 0; i < done; i++) items.push({ itemID: p.build[i], slot: slot++, count: 1 });
      if (p.boots && t > 300) items.push({ itemID: p.boots, slot: slot++, count: 1 });
      if (t > 60) items.push({ itemID: 2055, slot: slot++, count: t > 900 ? 2 : 1 });
      if (t < 420) items.push({ itemID: 2003, slot: slot++, count: Math.max(1, 3 - Math.floor(t / 140)) });
      items.push({ itemID: p.trinket, slot: 6, count: 1 });
      return {
        championName: p.champ, rawChampionName: `game_character_displayname_${p.champ}`,
        isBot: false, isDead, items, level, position: p.pos,
        respawnTimer: isDead ? Math.max(0, lastDeath + respawnLen - t) : 0,
        riotId: `${p.ign}#FX`, riotIdGameName: p.ign, summonerName: p.name,
        runes: { keystone: { id: p.keystone, displayName: "" }, secondaryRuneTree: { id: ({ 8005: 8300, 8010: 8400, 8112: 8200, 8369: 8000, 8437: 8000, 8439: 8100 } as Record<number, number>)[p.keystone] ?? 8300, displayName: "" } },
        scores: { assists, creepScore: this.opt.spectator ? Math.floor(csRaw / 10) * 10 : csRaw, deaths: deaths.length, kills, wardScore: Math.max(0, (t / 60) * ({ TOP: 0.62, JUNGLE: 1.25, MIDDLE: 0.81, BOTTOM: 0.55, UTILITY: 2.7 } as any)[p.pos] * (p.team === "ORDER" ? 1.06 : 0.94)) },
        skinID: 0,
        summonerSpells: {
          summonerSpellOne: { displayName: p.spells[0], rawDisplayName: `GeneratedTip_SummonerSpell_${SPELL[p.spells[0]]}_DisplayName` },
          summonerSpellTwo: { displayName: p.spells[1], rawDisplayName: `GeneratedTip_SummonerSpell_${SPELL[p.spells[1]]}_DisplayName` },
        },
        team: p.team,
        _idx: idx,
      };
    }).map(({ _idx, ...rest }) => {
      const d = this.opt.drop?.find((x) => x.idx === _idx);
      if (d?.scores) delete (rest as any).scores;
      if (d?.items) delete (rest as any).items;
      return rest;
    });
  }

  events(t: number) {
    return { Events: FX_EVENTS.filter((e) => e[0] <= t).map((e, i) => ({ EventID: i, EventName: e[1], EventTime: e[0], ...e[2] })) };
  }

  activeplayer(t: number) {
    const me = FX_PLAYERS.find((p) => p.name === this.opt.activeName);
    if (!me || this.opt.spectator) return null;
    const r = rng(Math.floor(t * 4));
    const level = Math.min(18, 1 + Math.floor(Math.max(0, t - 15) / (me.pos === "UTILITY" ? 115 : 92)));
    const ranks = { Q: 0, W: 0, E: 0, R: 0 };
    const progression = ["Q", "E", "W", "Q", "Q", "R", "Q", "E", "Q", "E", "R", "E", "E", "W", "W", "R", "W", "W"] as const;
    for (const slot of progression.slice(0, level)) ranks[slot]++;
    const maxH = 600 + 95 * Math.min(18, 1 + t / 92);
    const dead = this.deathsOf(me.name, t).some((d) => t - d[0] < 20);
    return {
      riotId: me.name, summonerName: me.name, level, currentGold: 500,
      abilities: { Q: { abilityLevel: ranks.Q }, W: { abilityLevel: ranks.W }, E: { abilityLevel: ranks.E }, R: { abilityLevel: ranks.R } },
      championStats: { currentHealth: dead ? 0 : maxH * (0.45 + 0.5 * Math.abs(Math.sin(t / 7))), maxHealth: maxH,
        resourceType: me.partype === "None" ? "NONE" : me.partype.toUpperCase(), resourceValue: 300 + 200 * r(), resourceMax: me.partype === "None" ? 0 : 600,
        attackDamage: 60 + t / 20, abilityPower: 0, armor: 40 + t / 40, magicResist: 32 + t / 60, attackSpeed: 0.7 + t / 3000, moveSpeed: 345 + (t > 300 ? 45 : 0) },
    };
  }

  /** 観戦HUDの読取結果に相当する模擬値（全10人の HP・リソース・R・スペル）。 */
  spectatorHud(t: number): SpectatorHudPlayer[] {
    return FX_PLAYERS.map((p, i): SpectatorHudPlayer => {
      const side = p.team; const order = i % 5;
      const dead = this.playerlist(t)[i].isDead;
      const ph = (t / 9 + i) % 6.283;
      return {
        id: `${side}-${order}`,
        hp: dead ? 0 : 0.35 + 0.6 * Math.abs(Math.sin(ph)),
        resource: p.partype === "None" ? null : 0.3 + 0.6 * Math.abs(Math.cos(ph / 2)),
        ult: t < 360 ? "unknown" : Math.sin(t / 23 + i) > 0.2 ? "cooldown" : "ready",
        ultRemaining: null,
        spells: [Math.sin(t / 31 + i) > 0.5 ? "cooldown" : "ready", Math.cos(t / 41 + i) > 0.6 ? "cooldown" : "ready"],
        spellRemaining: [null, null],
      };
    }).filter((_, i) => !this.opt.drop?.some((x) => x.idx === i && x.hud));
  }

  teamHud(t: number) {
    const pl = this.playerlist(t);
    const sum = (team: string) => pl.filter((p) => p.team === team).reduce((s, p) => s + 500 + p.level * 380 + (p.scores?.creepScore ?? 0) * 21 + (p.scores?.kills ?? 0) * 300, 0);
    const ev = this.events(t).Events;
    const side = (n: string) => (n?.startsWith("Blue") ? "ORDER" : "CHAOS");
    const mk = (s: "ORDER" | "CHAOS") => ({
      gold: Math.round(sum(s === "ORDER" ? "ORDER" : "CHAOS") / 100) * 100,
      towers: ev.filter((e: any) => e.EventName === "TurretKilled" && side(e.KillerName) === s).length,
      grubs: ev.filter((e: any) => e.EventName === "HordeKill" && side(e.KillerName) === s).length,
      barons: ev.filter((e: any) => e.EventName === "BaronKill" && side(e.KillerName) === s).length,
      dragons: ev.filter((e: any) => e.EventName === "DragonKill" && side(e.KillerName) === s).map((e: any) => e.DragonType),
    });
    return { precision: 100, ORDER: mk("ORDER"), CHAOS: mk("CHAOS") };
  }

  /** 時刻 t の取得をまとめて作る（obsMono は呼び出し側の単調時刻）。 */
  frames(t: number, mono: number, sourceId = "fixture"): RawFrame[] {
    const base = { sourceId, reqStartMono: mono - 5, reqEndMono: mono, gameTimeHi: t, provenance: "fixture" as const };
    const out: RawFrame[] = [
      { ...base, kind: "gamestats", payload: { gameTime: t, gameMode: "CLASSIC", mapNumber: 11 } },
      { ...base, kind: "playerlist", payload: this.playerlist(t) },
      { ...base, kind: "eventdata", payload: this.events(t) },
    ];
    const ap = this.activeplayer(t);
    if (ap) out.push({ ...base, kind: "activeplayer", payload: ap });
    if (this.opt.spectator) {
      out.push({ ...base, kind: "spectatorHud", payload: this.spectatorHud(t) });
      out.push({ ...base, kind: "teamHud", payload: this.teamHud(t) });
    }
    return out;
  }
}
