// 検証の前後で、常駐サーバーのデータ元（live / fixture）を元に戻す。
// 検証のあとに模擬データのまま残ると、本人が LoL を起動したとき架空の10人が実試合の上に出るため。
const BASE = process.env.LOLB_BASE ?? "http://127.0.0.1:47820";

export async function currentSource(base = BASE): Promise<string | null> {
  try { return (await (await fetch(base + "/api/status")).json())?.source ?? null; } catch { return null; }
}

/** fn を実行し、例外でも終了時に元のデータ元へ戻す。戻した結果を返す。 */
export async function withSourceRestored<T>(fn: () => Promise<T>, base = BASE): Promise<{ value: T; before: string | null; after: string | null }> {
  const before = await currentSource(base);
  let value: T;
  try {
    value = await fn();
  } finally {
    if (before === "live") {
      await fetch(base + "/api/source", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "live" }) }).catch(() => {});
    }
  }
  return { value, before, after: await currentSource(base) };
}
