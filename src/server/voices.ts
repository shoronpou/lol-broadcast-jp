// 役ごとの「名前付きの声」（持ち込み。本人が許諾した声だけ。このリポジトリは声の素材を含まない）の登録と許諾の照合（v8 V1.2・V1.4・V2・V6.2）。
// 名前付きの声は、許諾の記録（config/rights.local.json）と声の割当（config/voices.local.json）の両方が揃い、
// エンジンの /speakers に同じ話者 UUID・スタイル名・スタイル ID が実在するときだけ、その役で使う。どれかが欠ければその役は汎用の声に戻り、名前を出さない。
// 2つのファイルは Git に入れない（*.local.json）。素材・モデル・生の音声も Git に入れない。
// 自動の補完はしない: 名前や順番から ID を推測しない／片方の役のモデルを他方へ回さない。
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve, isAbsolute } from "node:path";
import type { Role } from "./commentary.js";
import { ROOT } from "./paths.js";

export interface RightsRecord {
  rightsId: string;
  /** 誰の声か（表示名） */
  speaker: string;
  /** 素材の提供元（本人・事務所など）と、許諾を受けた日 */
  provider: string;
  grantedAt: string;
  /** 許諾の範囲。どれも明示の true だけを許可と数える */
  scopes: { train?: boolean; generate?: boolean; localStore?: boolean; broadcast?: boolean; credit?: string };
  revoked?: boolean;
  note?: string;
}

export interface NamedVoice {
  role: Role;
  engine: "aivis";
  url?: string;
  speakerUuid: string;
  styleName: string;
  styleId: number;
  /** AIVMX のファイルのハッシュ（差し替えの照合用） */
  modelHash: string;
  rightsId: string;
  /** 画面と字幕に出す名前。例「実況 話者名（許諾済み合成音声）」 */
  display: string;
}

export interface RoleVoicePlan {
  role: Role;
  /** named = 許諾済みの名前付きの声を使う／generic = 汎用の声（Windows・Nemo）／off = 名前付きを止めた理由がある */
  state: "named" | "generic";
  voice: NamedVoice | null;
  rights: RightsRecord | null;
  why: string;
}

const CONFIG_DIR = process.env.LOLB_CONFIG_DIR ?? join(ROOT, "config");

function readJson(p: string): any {
  try { return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null; } catch { return null; }
}
const rightsRecords = (json: any): any[] => Array.isArray(json?.records) ? json.records : Array.isArray(json) ? json : [];

export interface SpeakerProfile {
  speakerId: string;
  refWav: string;
  caption: string;
  rate: number;
  num_steps: number;
  rightsId: string;
}

type SpeakerProfiles = Partial<Record<Role, SpeakerProfile>>;
const roles: Role[] = ["pbp", "color"];
const hasText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const realFile = (path: string): string | null => {
  try { const info = statSync(path); return info.isFile() && info.size > 0 ? realpathSync(path) : null; } catch { return null; }
};

/** Irodori のローカル設定。記録が不完全な役は、エンジンへ参照ファイル名を送る前に外す。 */
export function planIrodoriProfiles(
  voicesJson = readJson(join(CONFIG_DIR, "voices.local.json")),
  rightsJson = readJson(join(CONFIG_DIR, "rights.local.json")),
  options: { configDir?: string; voiceDir?: string; localTest?: boolean; file?: (path: string) => string | null } = {},
): SpeakerProfiles {
  const configDir = options.configDir ?? CONFIG_DIR;
  const voiceDir = resolve(options.voiceDir ?? process.env.IRODORI_VOICES ?? "voices");
  const localTest = options.localTest ?? process.env.LOLB_CAST_ROUTE === "test";
  const file = options.file ?? realFile;
  const records = rightsRecords(rightsJson);
  const result: SpeakerProfiles = {};
  for (const role of roles) {
    const p = voicesJson?.irodori?.[role];
    if (!p || !hasText(p.speakerId) || !hasText(p.rightsId) || !hasText(p.refWav) || !hasText(p.caption)) continue;
    if (!Number.isFinite(p.rate) || p.rate <= 0 || !Number.isInteger(p.num_steps) || p.num_steps < 1) continue;
    const grants = records.filter((r: any) => r?.rightsId === p.rightsId);
    if (grants.length !== 1) continue;
    const grant = grants[0];
    if (!hasText(grant.speaker) || grant.granted_by !== grant.speaker || grant.revoked) continue; // 声の持ち主本人が許諾したものだけ
    if (!hasText(grant.date) || !/^\d{4}-\d{2}-\d{2}$/.test(grant.date) || !Number.isFinite(Date.parse(grant.date))) continue;
    if (!hasText(grant.evidence) || !file(resolve(configDir, grant.evidence))) continue;
    if (grant.scope?.generate !== true || grant.scope?.localUse !== true || (!localTest && grant.scope?.broadcast !== true)) continue;
    if (!Array.isArray(grant.source_clips) || !grant.source_clips.length || !grant.source_clips.every((clip: any) =>
      typeof clip?.url === "string" && /^https:\/\//i.test(clip.url) && Number.isFinite(clip.start) && Number.isFinite(clip.end) && clip.start >= 0 && clip.end > clip.start)) continue;

    const requested = resolve(voiceDir, p.refWav);
    const rel = relative(voiceDir, requested);
    if (rel !== basename(requested) || isAbsolute(rel) || !/\.wav$/i.test(rel)) continue;
    const voiceFile = file(requested);
    if (!voiceFile || relative(voiceDir, voiceFile) !== rel) continue;
    result[role] = { speakerId: p.speakerId, refWav: rel, caption: p.caption, rate: p.rate, num_steps: p.num_steps, rightsId: p.rightsId };
  }
  if (result.pbp && result.color && (result.pbp.speakerId === result.color.speakerId || result.pbp.refWav.toLowerCase() === result.color.refWav.toLowerCase())) return {};
  return result;
}

/** 設定ファイルから、役ごとの計画を作る（エンジンの照合の前の段）。 */
export function planVoices(voicesJson = readJson(join(CONFIG_DIR, "voices.local.json")), rightsJson = readJson(join(CONFIG_DIR, "rights.local.json"))): Record<Role, RoleVoicePlan> {
  const rights = new Map<string, RightsRecord>();
  for (const r of rightsRecords(rightsJson) as RightsRecord[]) if (r?.rightsId) rights.set(r.rightsId, r);
  const out = {} as Record<Role, RoleVoicePlan>;
  for (const role of ["pbp", "color"] as Role[]) {
    const v: NamedVoice | null = voicesJson?.[role] ?? null;
    const generic = (why: string): RoleVoicePlan => ({ role, state: "generic", voice: null, rights: null, why });
    if (!v) { out[role] = generic("名前付きの声の割当なし（汎用の声）"); continue; }
    if (v.role && v.role !== role) { out[role] = generic(`割当の役が食い違う（${v.role}）。取り違えを防ぐため止めた`); continue; }
    if (!v.speakerUuid || !v.styleName || !Number.isInteger(v.styleId)) { out[role] = generic("話者 UUID・スタイル名・スタイル ID のどれかが無い"); continue; }
    const r = rights.get(v.rightsId);
    if (!r) { out[role] = generic(`許諾の記録 ${v.rightsId ?? "(なし)"} が無い`); continue; }
    if (r.revoked) { out[role] = generic(`許諾 ${r.rightsId} は撤回済み`); continue; }
    if (r.scopes?.generate !== true) { out[role] = generic(`許諾 ${r.rightsId} に「生成」が含まれていない`); continue; }
    if (r.scopes?.broadcast !== true) { out[role] = generic(`許諾 ${r.rightsId} に「配信への送出」が含まれていない`); continue; }
    out[role] = { role, state: "named", voice: { ...v, role }, rights: r, why: "許諾と割当が揃っている（エンジンの照合待ち）" };
  }
  // 2役に同じ話者を割り当てていたら、どちらも止める（取り違えの負例）
  const a = out.pbp.voice, b = out.color.voice;
  if (a && b && a.speakerUuid === b.speakerUuid) {
    for (const role of ["pbp", "color"] as Role[]) out[role] = { role, state: "generic", voice: null, rights: null, why: "実況と解説に同じ話者が割り当てられている。取り違えを防ぐため両方止めた" };
  }
  return out;
}

/** エンジンの /speakers の一覧と照合する。UUID・スタイル名・スタイル ID が全部一致しなければ、その役は汎用へ戻す。 */
export function verifyAgainstSpeakers(plan: RoleVoicePlan, speakers: any[]): RoleVoicePlan {
  if (plan.state !== "named" || !plan.voice) return plan;
  const v = plan.voice;
  const sp = (speakers ?? []).find((s: any) => s?.speaker_uuid === v.speakerUuid);
  if (!sp) return { ...plan, state: "generic", voice: null, why: `エンジンに話者 ${v.speakerUuid.slice(0, 8)}… が無い` };
  const st = (sp.styles ?? []).find((s: any) => s?.name === v.styleName);
  if (!st) return { ...plan, state: "generic", voice: null, why: `話者にスタイル「${v.styleName}」が無い` };
  if (st.id !== v.styleId) return { ...plan, state: "generic", voice: null, why: `スタイル ID が違う（設定 ${v.styleId}／実際 ${st.id}）。再出力で変わった可能性。照合し直すまで止める` };
  return { ...plan, why: "許諾・割当・エンジンの話者が一致" };
}
