// 「テスト音声」を実ブラウザーで確かめる: /caster を開き、POST /api/cast/test-voice を送り、CASTER の再生記録（window.__castQueue）に
// "test-voice:*" が音声つきで入ることを見る。偽の声（scripts/fake-voicevox.mjs）か本物の声かは、サーバーを起動した側の設定で決まる。
// 使い方: npx tsx scripts/verify-test-voice.ts <番組サーバーのポート>
// 前提: サーバーは LOLB_CAST_ROUTE=test（試験の経路）で起動してある。本番の 47820 には使わない。
import { chromium } from "playwright";

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port === 47820) { console.error("試験用のポートを指定してください（本番の 47820 は不可）"); process.exit(2); }
const B = `http://127.0.0.1:${port}`;
const post = async () => { const r = await fetch(`${B}/api/cast/test-voice`, { method: "POST", headers: { "content-type": "application/json", origin: B }, body: "{}" }); return { status: r.status, body: await r.json() as any }; };
const checks: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => { checks.push({ name, ok, detail: detail === undefined ? undefined : JSON.stringify(detail) }); };

// 1) CASTER が接続していない間は 409（聞こえない最大の原因を押した時点で出す）
const before = await post();
check("CASTER 未接続 → 409 で理由を返す", before.status === 409 && before.body.ok === false && /CASTER/.test(before.body.why), before);

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required", "--disable-features=HardwareMediaKeyHandling"] }); // OBS のブラウザーソースと同じく自動再生を許す
let q: any = null, res: { status: number; body: any } | null = null;
try {
  const page = await browser.newPage();
  await page.goto(`${B}/caster`);
  // 2) 接続できたら送る（SSE の接続待ち・実況の発話中は少し待って再試行）
  for (let i = 0; i < 40; i++) {
    res = await post();
    if (res.status === 200) break;
    await page.waitForTimeout(500);
  }
  check("接続後の POST → 200 ok", res?.status === 200 && res.body.ok === true, res);
  // 3) CASTER ページが "test-voice:*" を音声つきで再生したか（POST の 200 ≠ 再生）
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    q = await page.evaluate(() => (window as any).__castQueue());
    if (q.played.some((p: any) => /^test-voice:/.test(p.cueId) && p.audio === true && !p.error && p.endedAt)) break;
    await page.waitForTimeout(250);
  }
  const hit = q?.played.find((p: any) => /^test-voice:/.test(p.cueId));
  check("CASTER が test-voice を音声つきで再生した（played に入った）", !!hit && hit.audio === true && !hit.error, hit);
  check("再生位置が進んだ（playedSec > 0）", !!hit && hit.playedSec > 0, hit && { playedSec: hit.playedSec, sec: hit.sec });
  check("捨てられていない（dropped に test-voice が無い）", !(q?.dropped ?? []).some((d: any) => /^test-voice:/.test(d.cueId)), q?.dropped);
  // 4) 直後の連打は 409（自分の声の占有）か 429
  const again = await post();
  check("直後の連打 → 409 か 429", again.status === 409 || again.status === 429, again);
} finally { await browser.close(); }
for (const c of checks) console.log(`${c.ok ? "OK  " : "FAIL"} ${c.name}${c.detail ? "  " + c.detail.slice(0, 300) : ""}`);
process.exit(checks.every((c) => c.ok) ? 0 : 1);
