// ドラフト画面の HTTP 窓口。/draft（画面）・/draft-sse（表示用状態）・/api/draft（操作）。
// main.ts からは handleDraft(req, res, url, ctrl) を呼び、true なら処理済み。
import type http from "node:http";
import { createReadStream, statSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./paths.js";
import type { DraftController, DraftView } from "./draft.js";

const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;
const MAX_BODY = 64 * 1024;

interface Hub { clients: Set<http.ServerResponse>; off: () => void; timer: NodeJS.Timeout }
const hubs = new WeakMap<DraftController, Hub>();
const hubSet = new Set<Hub>();

function hubFor(ctrl: DraftController): Hub {
  let h = hubs.get(ctrl);
  if (h) return h;
  const clients = new Set<http.ServerResponse>();
  const send = (res: http.ServerResponse, chunk: string) => { try { res.write(chunk); } catch { clients.delete(res); } };
  const off = ctrl.onChange((v) => { const s = `data: ${JSON.stringify(v)}\n\n`; for (const c of clients) send(c, s); });
  // 1秒ごとの心拍。プロセスの終了を妨げない
  const timer = setInterval(() => { for (const c of clients) send(c, `event: hb\ndata: ${Date.now()}\n\n`); }, 1000);
  timer.unref();
  h = { clients, off, timer }; hubs.set(ctrl, h); hubSet.add(h);
  return h;
}

/** テストや使い捨てサーバーの後始末（SSE をすべて閉じ、心拍と購読を止める） */
export function disposeDraft(ctrl: DraftController) {
  const h = hubs.get(ctrl); if (!h) return;
  clearInterval(h.timer); h.off();
  for (const c of h.clients) { try { c.end(); } catch { /* 切断済み */ } }
  h.clients.clear(); hubs.delete(ctrl); hubSet.delete(h);
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<{ ok: true; value: any } | { ok: false; why: string }> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return { ok: false, why: "本文が大きすぎます" };
    chunks.push(c as Buffer);
  }
  try { return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") }; } catch { return { ok: false, why: "JSON として読めません" }; }
}

export async function handleDraft(req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctrl: DraftController): Promise<boolean> {
  const p = url.pathname;
  const isPage = p === "/draft" || p === "/draft/";
  if (!isPage && p !== "/draft-sse" && p !== "/api/draft") return false;

  if (req.method === "POST" && req.headers.origin && !LOCAL_ORIGIN.test(req.headers.origin)) { res.writeHead(403).end(); return true; }

  if (isPage && req.method === "GET") {
    const f = join(ROOT, "overlay", "draft.html");
    let ok = false; try { ok = statSync(f).isFile(); } catch { /* なし */ }
    if (!ok) { res.writeHead(404).end(); return true; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    createReadStream(f).on("error", () => res.destroy()).pipe(res);
    return true;
  }

  if (p === "/draft-sse" && req.method === "GET") {
    const h = hubFor(ctrl);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write("retry: 1000\n\n");
    res.write(`data: ${JSON.stringify(ctrl.publicView() satisfies DraftView)}\n\n`);
    h.clients.add(res);
    req.on("close", () => h.clients.delete(res));
    return true;
  }

  if (p === "/api/draft" && req.method === "GET") { json(res, 200, { ok: true, view: ctrl.publicView() }); return true; }

  if (p === "/api/draft" && req.method === "POST") {
    const b = await readBody(req);
    if (!b.ok) { json(res, 400, { ok: false, why: b.why }); return true; }
    const r = ctrl.apply(b.value);
    if (r.ok) json(res, 200, { ok: true, view: ctrl.publicView(), revision: r.revision, dup: r.dup ?? false });
    else json(res, 409, { ok: false, why: r.why });
    return true;
  }

  res.writeHead(405, { allow: "GET, POST" }).end();
  return true;
}
