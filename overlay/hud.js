// OBS Browser Source 用。/sse の表示用状態だけを描く（生データは来ない）。
(() => {
  const stage = document.getElementById("stage");
  const $ = (s) => stage.querySelector(s);
  const q = new URLSearchParams(location.search);
  if (q.has("preview")) document.body.classList.add("preview");
  // ?review=1: 画面の点検・採点用の描画。模擬データの札だけを消す（本番の表示は変えない）
  if (q.has("review")) document.body.classList.add("review");

  // 1920x1080 以外のビューポートでは等比で収める
  // ドラゴンの種類は小さな線画（独自作画）。色はゲーム内の属性色に寄せる。
  const SVG = (p) => `<svg viewBox="0 0 20 20" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">${p}</svg>`;
  const DRG = {
    Fire: SVG('<path d="M10 2c1 4 5 5 5 10a5 5 0 0 1-10 0c0-3 2-4 2-6 2 1 2 3 3 3 0-3-1-5 0-7z"/>'),
    Water: SVG('<path d="M10 2.5c3 4.2 5.2 7 5.2 10a5.2 5.2 0 0 1-10.4 0c0-3 2.2-5.8 5.2-10z"/><path d="M7.6 13.2a2.6 2.6 0 0 0 2.4 2.2"/>'),
    Earth: SVG('<path d="M2 16.5 7.5 6l3.2 5.4L13 8l5 8.5z"/>'),
    Air: SVG('<path d="M3 7.5h9.5a2.5 2.5 0 1 0-2.4-3.2"/><path d="M3 11h13a2.5 2.5 0 1 1-2.4 3.2"/><path d="M3 14.5h6"/>'),
    Hextech: SVG('<path d="M10 2.2 16.8 6v8L10 17.8 3.2 14V6z"/><path d="M10 6.4 13.2 8.2v3.6L10 13.6 6.8 11.8V8.2z"/>'),
    Chemtech: SVG('<path d="M7.5 2.5h5M8.5 2.5v5L4 16a1.4 1.4 0 0 0 1.2 2h9.6A1.4 1.4 0 0 0 16 16l-4.5-8.5v-5"/><path d="M6 13h8"/>'),
    Elder: SVG('<path d="M10 2.5 12.2 7.6 17.5 8 13.4 11.4 14.7 16.8 10 13.9 5.3 16.8 6.6 11.4 2.5 8 7.8 7.6z"/>'),
  };
  function fit() {
    const k = Math.min(innerWidth / 1920, innerHeight / 1080);
    stage.style.transform = k === 1 ? "" : `scale(${k})`;
  }
  addEventListener("resize", fit); fit();

  let st = null;
  let recvAt = 0;
  // サーバーが落ちた・止まったとき、最後の値を現在値のまま出し続けない（心拍が3秒途切れたら鮮度切れ）
  let beatAt = performance.now(), sseDown = false;
  let lastScene = "";
  const SIDES = ["ORDER", "CHAOS"];

  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const k = (key) => stage.querySelector(`[data-k="${key}"]`);
  const set = (key, html) => { const el = k(key); if (el && el.innerHTML !== html) el.innerHTML = html; };
  const fmtK = (v) => (v >= 1000 ? (Math.round(v / 100) / 10).toFixed(1) + "K" : String(Math.round(v)));
  const fmtClock = (t) => { const s = Math.max(0, Math.floor(t)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  // 上の時計は「分:秒」の2桁（01:37）
  const fmtClockMM = (t) => { const s = Math.max(0, Math.floor(t)); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
  const EMPTY = '<span class="empty">–</span>';
  // CS: 10刻みでしか届かない値は「30+」（30以上・40未満）と出す。薄い末尾だけに頼らない（v7）。未取得は「—」
  const csText = (p) => (!p.cs ? '<span class="empty">—</span>' : p.csPrecision > 1 ? `${p.cs.v}<span class="prec" title="${p.csPrecision}刻み">+</span>` : String(p.cs.v));

  /** 今のゲーム時刻（鮮度が切れたら進めない） */
  function nowGame() {
    if (!st || !st.clock) return null;
    const elapsed = (performance.now() - recvAt) / 1000;
    const life = (st.clock.validUntilMono - st.clock.serverMono) / 1000;
    if (st.clock.paused) return st.clock.gameTime;
    return st.clock.gameTime + Math.min(elapsed, Math.max(0, life));
  }

  function teamTop(t) {
    const s = t.side;
    set(`name-${s}`, esc(t.name));
    set(`tag-${s}`, esc(t.tag));
    set(`kills-${s}`, t.kills ? String(t.kills.v) : EMPTY);
    set(`towers-${s}`, t.towers ? String(t.towers.v) : EMPTY);
    set(`grubs-${s}`, t.grubs ? String(t.grubs.v) : EMPTY);
    set(`gold-${s}`, t.gold ? fmtK(t.gold.v) : EMPTY);
    const dr = t.dragons ? t.dragons.v.map((d) => `<i class="dr ${esc(d)}">${DRG[d] || DRG.Elder}</i>`).join("") : "";
    set(`drakes-${s}`, dr);
  }

  function goldDiff(teams) {
    const [b, r] = teams;
    for (const s of SIDES) { const el = k(`gdiff-${s}`); el.classList.remove("on"); }
    if (b.gold && r.gold && b.gold.kind === r.gold.kind) {
      const d = b.gold.v - r.gold.v;
      const lead = d > 0 ? "ORDER" : d < 0 ? "CHAOS" : null;
      if (lead && Math.abs(d) >= Math.max(100, b.gold.precision)) {
        const el = k(`gdiff-${lead}`);
        el.textContent = "+" + (Math.abs(d) / 1000).toFixed(1) + "K"; // 「+5.7K」の書式
        el.classList.add("on");
      }
    }
  }

  function itemCell(it) {
    if (!it) return '<div class="it e"></div>';
    return `<div class="it"><img src="${esc(it.img)}" alt="" title="${esc(it.name)}">${it.count ? `<span class="n">${it.count}</span>` : ""}</div>`;
  }

  function cdState(sp) {
    const st = sp && sp.state ? sp.state.v : null;
    return st === "cooldown" ? "cd" : st === "ready" ? "" : "unk";
  }

  function half(p, side, g) {
    if (!p) return `<div class="half ${side === "ORDER" ? "L" : "R"}"></div>`;
    const L = side === "ORDER";
    const items = [];
    const list = p.items ? p.items.v : null;
    for (let i = 0; i < 6; i++) items.push(itemCell(list ? list[i] : null));
    // 外側の列: 視界スコアの数字、その下にトリンケット
    const vis = `<div class="vis"><b>${p.vision ? p.vision.v : ""}</b>${p.trinket ? `<img src="${esc(p.trinket.img)}" alt="">` : ""}</div>`;
    const it = `<div class="items">${items.join("")}</div>`;
    // ルーンの列: 上=キーストーン、下=副ルーンの位置（副ルーンのデータは取っていないので枠だけ。点灯しない）
    const tk = `<div class="tk">${p.keystone ? `<img class="ks" src="${esc(p.keystone.img)}" alt="">` : "<span></span>"}<span class="ks2">${p.secondary ? `<img src="${esc(p.secondary.img)}" alt="">` : ""}</span></div>`;
    const sep = '<div class="sep"></div>';
    const sp = `<div class="sp">${p.spells.map((s) => `<div class="s ${cdState(s)}">${s.img ? `<img src="${esc(s.img)}" alt="">` : ""}${s.remaining ? `<span class="r">${Math.ceil(s.remaining.v)}</span>` : ""}</div>`).join("")}</div>`;
    const dead = p.dead && p.dead.v.isDead;
    const respawn = dead && p.dead.v.respawnAt != null && g != null ? Math.max(0, Math.ceil(p.dead.v.respawnAt - g)) : null;
    const por = `<div class="por${dead ? " isdead" : ""}${p.focused ? " focus" : ""}"><img src="${esc(p.champ.img)}" alt=""><span class="lv">${p.level ? p.level.v : ""}</span><div class="dead">${respawn != null && respawn > 0 ? respawn : ""}</div></div>`;
    const ult = !(p.ult && p.ult.state) ? '<span class="ultx"></span>' : `<span class="ult${p.level && p.level.v < 6 ? " unl" : ""} ${p.ult.state.v === "cooldown" ? "cd" : p.ult.state.v === "unknown" ? "unk" : ""}"><img src="${esc(p.champ.ultImg || p.champ.img)}" alt="">${p.ult.remaining ? `<span class="r">${Math.ceil(p.ult.remaining.v)}</span>` : ""}</span>`;
    const nm = `<span class="pn">${esc(p.player || p.champ.en || p.champ.name)}</span>`;
    const hp = p.hp ? `<div class="bar-h"><i style="width:${(p.hp.v.ratio * 100).toFixed(1)}%"></i></div>` : '<div class="na"></div>';
    const rs0 = p.resourceless ? "" : p.resource ? `<div class="bar-r ${p.resource.v.type === "ENERGY" ? "Energy" : ""}"><i style="width:${(p.resource.v.ratio * 100).toFixed(1)}%"></i></div>` : "";
    // 名前の下の3本: 経験値の枠（データが無いので空）・HP・リソース
    const who = `<div class="who"><div class="nm">${L ? ult + nm : nm + ult}</div><div class="bars${p.hp ? "" : " none"}"><div class="bar-x"></div>${hp}${rs0}</div></div>`;
    const cs = csText(p);
    // 本人視点の表: 装備価値（全員・購入で増える）と所持金（本人だけ。他の9人は API に無いので出さない）
    const gv = `<div class="gv">${p.itemValue ? fmtK(p.itemValue.v) : ""}</div>`;
    const cg = p.gold ? `<div class="cg"><em>所持</em>${p.gold.v.toLocaleString("en-US")}</div>` : "";
    const nums = `<div class="nums">${cg}${gv}<div class="cs">${cs}</div><div class="kda">${p.kda ? p.kda.v.join("/") : ""}</div></div>`;
    const cells = [vis, it, tk, sep, sp, "<span></span>", por, "<span></span>", who, nums];
    if (!L) cells.reverse();
    return `<div class="half ${L ? "L" : "R"}">${cells.join("")}</div>`;
  }

  // 交戦中は表が「ウルトの丸・スペル2つ・顔（死亡中は復活秒）・レベルとHP/リソース」の1行バーに縮む。10人を表と同じ順に並べる。
  function card(p, side, g) {
    if (!p) return `<div class="card empty ${side}"></div>`;
    const dead = p.dead && p.dead.v.isDead;
    const respawn = dead && p.dead.v.respawnAt != null && g != null ? Math.max(0, Math.ceil(p.dead.v.respawnAt - g)) : null;
    const sp = (s) => s ? `<div class="s ${cdState(s)}">${s.img ? `<img src="${esc(s.img)}" alt="">` : ""}${s.remaining ? `<span class="r">${Math.ceil(s.remaining.v)}</span>` : ""}</div>` : `<div class="s"></div>`;
    const ultState = p.ult?.state?.v;
    const ult = `<div class="u${p.level && p.level.v < 6 ? " unl" : ""} ${ultState === "ready" ? "up" : cdState(p.ult)}">${p.champ.ultImg ? `<img src="${esc(p.champ.ultImg)}" alt="R">` : ""}${ultState === "cooldown" && p.ult.remaining ? `<span class="r">${Math.ceil(p.ult.remaining.v)}</span>` : ""}</div>`;
    const hp = p.hp ? `<div class="bar-h"><i style="width:${(p.hp.v.ratio * 100).toFixed(1)}%"></i></div>` : '<div class="bar-h na"></div>';
    const rs = p.resourceless ? "" : p.resource ? `<div class="bar-r ${p.resource.v.type === "ENERGY" ? "Energy" : ""}"><i style="width:${(p.resource.v.ratio * 100).toFixed(1)}%"></i></div>` : "";
    const list = p.items ? p.items.v.filter(Boolean).slice(0, 2) : [];
    const tile = (x) => x ? `<i><img src="${esc(x.img)}" alt="">${x.count > 1 ? `<b>${x.count}</b>` : ""}</i>` : "<i></i>";
    const cx = `<div class="cx">${tile(list[0])}${tile(list[1])}${tile(p.trinket)}</div>`;
    return `<div class="card ${side}">${cx}${ult}<div class="spl">${sp(p.spells[0])}${sp(p.spells[1])}</div>`
      + `<div class="por${dead ? " isdead" : ""}${p.focused ? " focus" : ""}"><img src="${esc(p.champ.img)}" alt=""><span class="lv">${p.level ? p.level.v : ""}</span><div class="dead">${respawn != null && respawn > 0 ? respawn : ""}</div></div>`
      + `<div class="lvl">${p.level ? p.level.v : ""}</div><div class="bars">${hp}${rs}</div></div>`;
  }
  function renderStrip(rows, g) {
    const el = $("#strip");
    const html = `<div class="team blue">${rows.map((r) => card(r.blue, "b", g)).join("")}</div><div class="mid"><i class="ic ic-emblem"></i></div><div class="team red">${rows.map((r) => card(r.red, "r", g)).join("")}</div>`;
    if (el.innerHTML !== html) el.innerHTML = html;
  }

  function renderTable(rows, g) {
    const html = rows.map((r) => {
      let c = "";
      if (r.diff) c = r.diff.value > 0 ? `<span class="br ${r.diff.leader}"></span>${fmtK(r.diff.value)}` : "0";
      return `<div class="row">${half(r.blue, "ORDER", g)}<div class="center">${c}</div>${half(r.red, "CHAOS", g)}</div>`;
    }).join("");
    const t = $("#table");
    if (t.innerHTML !== html) t.innerHTML = html;
  }

  // 左の枠（x0..288・y820..）: 上=パッチの帯、中=注目選手の詳細（本人視点は本人、観戦は選択した選手）、下=番組告知の枠（独自）
  const PROMOS = [
    ["LOL 日本語中継", "AI の実況・解説つきでお届けします"],
    ["AI 実況つき配信", "ローカルで動く AI の実況・解説でお届けします"],
    ["実況席", "実況と解説は AI の音声です"],
    ["番組の流れ", "マッチング → ピック → 試合 → ハイライト → 戦績"],
  ];
  function renderFocus(f) {
    const root = $("#focus");
    root.classList.toggle("has-player", !!f);
    // パッチの帯: Data Dragon の版（16.23.1 → PATCH 16.23）。版が無ければ空
    const pv = /^(\d+)\.(\d+)/.exec(st?.ddragon ?? "");
    const pvEl = root.querySelector(".fpatch .pv"), pvText = pv ? `PATCH ${pv[1]}.${pv[2]}` : "";
    if (pvEl.textContent !== pvText) pvEl.textContent = pvText;
    const gt = nowGame(), pr = PROMOS[Math.floor((gt ?? 0) / 12) % PROMOS.length];
    const promo = `<div class="h">${esc(pr[0])}</div><div class="b">${esc(pr[1])}</div>`;
    const promoEl = root.querySelector(".fpromo");
    if (promoEl.dataset.html !== promo) { promoEl.dataset.html = promo; promoEl.innerHTML = promo; }
    const el = root.querySelector(".fpanel");
    const STATS = [["ad", "攻撃力"], ["ap", "魔力"], ["armor", "防具"], ["mr", "魔法防御"], ["as", "攻撃速度"], ["ms", "移動速度"]];
    const statImg = (key) => `<img class="si" src="/overlay/img/stat-${key}.svg" alt="">`;
    const emptyGrid = `<div class="grid empty">${STATS.map(([key]) => `<span>${statImg(key)}<b>–</b></span>`).join("")}</div>`;
    if (!f) {
      const sk = `<div class="body skel"><div class="pp"></div><div class="vitals"><div class="fbar h"></div><div class="fbar r"></div></div>${emptyGrid}`
        + `<div class="fskills">${"<span class=\"fs\"></span>".repeat(7)}</div></div>`;
      if (el.innerHTML !== sk) el.innerHTML = sk;
      return;
    }
    const hp = f.hp ? `<div class="fbar h" aria-label="HP"><i style="width:${(f.hp.v.ratio * 100).toFixed(1)}%"></i><span>${f.hp.v.max != null ? `${f.hp.v.cur} / ${f.hp.v.max}` : ""}</span></div>` : "";
    const resource = !f.resourceless && f.resource ? `<div class="fbar r ${f.resource.v.type === "ENERGY" ? "Energy" : ""}" aria-label="リソース"><i style="width:${(f.resource.v.ratio * 100).toFixed(1)}%"></i><span>${f.resource.v.max != null ? `${f.resource.v.cur} / ${f.resource.v.max}` : ""}</span></div>` : "";
    // 並び: 攻撃力・魔力／防具・魔法防御／攻撃速度・移動速度（絵は overlay/img/stat-*.svg）
    const grid = f.stats ? `<div class="grid">${STATS.map(([key, label]) => {
      const value = f.stats[key];
      return `<span aria-label="${label}">${statImg(key)}<b>${Number.isFinite(value) ? (key === "as" ? value.toFixed(2) : Math.round(value)) : "—"}</b></span>`;
    }).join("")}</div>` : emptyGrid;
    // クールダウンの残り秒数は観戦画面の読み取りで取れたときだけ。1秒未満は小数1桁
    const cdText = (sec) => Number.isFinite(sec) && sec > 0 ? (sec < 1 ? sec.toFixed(1) : String(Math.ceil(sec))) : null;
    const tile = (img, name, style, number, remaining) => {
      const t = cdText(remaining);
      return `<span class="fs ${style}" aria-label="${esc(name)}">${img ? `<img src="${esc(img)}" alt="">` : ""}${t != null ? `<i class="cdn">${t}</i>` : ""}${number != null ? `<b>${number}</b>` : ""}</span>`;
    };
    // パッシブ・Q・W・E・R の5枠（パッシブにはランクを出さない）。R の状態・残りは読み取りがあるときだけ
    const skills = (f.skills ?? []).map((a) => tile(a.img, a.name, [a.rank === 0 ? "unlearned" : "", a.state === "cooldown" ? "cd" : ""].join(" "), a.slot === "Passive" ? null : a.rank, a.remaining));
    const spells = f.spells.map((spell) => tile(spell.img, spell.name, "summoner " + cdState(spell), null, spell?.state?.v === "cooldown" && spell.remaining ? spell.remaining.v : null));
    if (!skills.length && f.champ.ultImg && f.ult?.state) skills.push(tile(f.champ.ultImg, "アルティメット", cdState(f.ult), null, f.ult.state.v === "cooldown" && f.ult.remaining ? f.ult.remaining.v : null));
    // 取れた分だけ。取れないときは空の枠（点灯なし）で 5＋2 の並びを保つ
    const skillTiles = skills.length >= 5 ? skills : [...skills, ...Array(5 - skills.length).fill('<span class="fs"></span>')];
    const abilities = `<div class="fskills">${skillTiles.join("")}${spells.join("")}</div>`;
    const dead = f.dead?.v?.isDead ? " dead" : "";
    const html = `<div class="body${dead}"><div class="pp" aria-label="${esc(f.champ.name)}">${f.champ.img ? `<img src="${esc(f.champ.img)}" alt="">` : ""}<span class="lv">${f.level?.v ?? ""}</span></div><div class="vitals">${hp}${resource}</div>${grid}${abilities}</div>`;
    if (el.innerHTML !== html) el.innerHTML = html;
  }

  function renderCams({ rows, pov, mode }) {
    const players = rows.flatMap((r) => [r.blue, r.red]).filter(Boolean);
    const self = players.find((p) => p.id === pov?.playerId);
    const opponent = players.find((p) => p.id === pov?.matchup?.opponentId);
    const basis = { role: "同じポジション", "only-opponent": "唯一の相手", "recent-combat": "最後に戦った相手" };
    for (const [i, s] of SIDES.entries()) {
      const list = players.filter((p) => p.side === s);
      const ownSide = self?.side === s;
      const p = mode === "pov" ? (ownSide ? self : opponent) : list.find((x) => x.focused) || list[2] || list[0];
      const cam = $(`#cam-${s}`);
      const unknown = mode === "pov" && !!self && !ownSide && !opponent;
      cam.classList.toggle("hidden", !p && !unknown);
      cam.classList.toggle("cam-unknown", unknown);
      const art = cam.querySelector(".art");
      const url = p?.champ.loading ? `url("${p.champ.loading}")` : "";
      if (art.dataset.url !== url) { art.dataset.url = url; art.style.backgroundImage = url; }
      const label = mode === "pov" ? (ownSide ? "本人" : basis[pov?.matchup?.basis] ?? "") : "";
      const name = mode === "pov" ? p?.champ.name ?? (unknown ? "対面未確認" : "") : (p?.player || p?.champ.en || p?.champ.name || "").toUpperCase();
      const labelEl = cam.querySelector(".basis"), nameEl = cam.querySelector(".lbl");
      if (labelEl.textContent !== label) labelEl.textContent = label;
      if (nameEl.textContent !== name) nameEl.textContent = name;
    }
  }

  // 右上のキルフィード: 直近のキル（Live Client API の ChampionKill。アシストした選手・倒した人・倒された人の絵）。新しい順に下へ。7秒で消える
  const SWORDS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/><path d="M3 8l5-5M21 8l-5-5"/></svg>';
  function renderKillfeed(ns, g) {
    const el = $("#killfeed");
    const on = !!st && ["live", "fight", "objective"].includes(st.scene.name) && !(st.stale || sseDown);
    const rows = on ? ns.filter((n) => n.kind === "kill" && n.victimIcon && (g == null || (n.at <= g + 0.3 && g < n.at + 7))).slice(-3) : [];
    const key = rows.map((n) => n.id).join(",");
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    el.innerHTML = rows.map((n) => `<div class="kf ${n.side === "CHAOS" ? "red" : "blue"}"><span class="as">${(n.assistIcons ?? []).map((u) => `<img src="${esc(u)}" alt="">`).join("")}</span><img class="kr" src="${esc(n.icon)}" alt=""><span class="sw">${SWORDS}</span><img class="vc" src="${esc(n.victimIcon)}" alt=""><i class="bd"></i></div>`).join("");
  }

  function renderNotices(ns, g) {
    renderKillfeed(ns, g);
    const el = $("#notices");
    const live = ns.filter((n) => g == null || (n.at <= g + 0.3 && n.until > g)).filter((n) => n.kind !== "kill");
    // 各サイド最新1件（同じ獲得を繰り返さない）
    const pick = {};
    for (const n of live) pick[n.side || "none"] = n;
    const html = Object.values(pick).map((n) => `<div class="note ${n.side || "none"}" data-kind="${esc(n.kind)}" data-id="${esc(n.id)}">${esc(n.title)}${n.sub ? ` <span class="s">${esc(n.sub)}</span>` : ""}</div>`).join("");
    const key = Object.values(pick).map((n) => n.id).join(",");
    if (el.dataset.key !== key) { el.dataset.key = key; el.innerHTML = html; }
  }

  function renderBuffs(teams, g) {
    for (const t of teams) {
      const el = $(`#buff-${t.side}`);
      if (t.baronBuff && g != null && g < t.baronBuff.until) {
        el.classList.add("on");
        const left = t.baronBuff.until - g;
        el.querySelector(".t").textContent = fmtClock(left);
        el.querySelector(".prog i").style.width = `${Math.max(0, Math.min(100, (left / 180) * 100))}%`;
        const pp = t.baronBuff.powerplay;
        el.querySelector(".pp").textContent = pp ? `${pp.v >= 0 ? "+" : "−"}${Math.abs(pp.v)}${pp.precision > 1 ? "" : ""} G` : "";
        el.querySelector(".tagline").textContent = pp ? "BARON POWERPLAY" : "BARON";
      } else el.classList.remove("on");
    }
  }

  // 左上の2枠: 左=バロン側のピット（バロン）、右=ドラゴン（エルダー出現中はエルダー）。出現までの残り時間があるときだけ数字を出し、無い枠は消灯のまま
  const TIMER_ICON = { baron: '<i class="ic ic-baron"></i>', dragon: DRG.Air, elder: DRG.Elder };
  function renderObjectiveTimers(s, gameTime, stale) {
    const el = $("#objective-timers");
    const live = ["live", "fight", "objective"].includes(s.scene.name);
    const timers = !stale && live && gameTime != null ? (s.objectiveTimers ?? []) : [];
    const pick = (kinds) => timers.find((timer) => kinds.includes(timer.kind) && timer.spawnAt > gameTime);
    const slot = (cls, timer, fallbackKind) => {
      const kind = timer ? timer.kind : fallbackKind;
      return `<div class="timer ${kind === "elder" ? "elder" : cls}${timer ? "" : " off"}"><span class="tile">${TIMER_ICON[kind]}</span><b${timer && timer.spawnAt - gameTime >= 600 ? ' class="long"' : ""}>${timer ? fmtClock(Math.ceil(timer.spawnAt - gameTime)) : "–"}</b></div>`;
    };
    const html = live && !stale && gameTime != null ? slot("baron", pick(["baron"]), "baron") + slot("dragon", pick(["dragon", "elder"]), "dragon") : "";
    el.hidden = !html;
    if (el.innerHTML !== html) el.innerHTML = html;
  }

  // ロールの丸い枠: 左右5つ。同じ並びの選手が死亡中（p.dead.v.isDead）のときだけ点灯。dead のデータが無い選手は点灯しない
  function renderSlots(rows) {
    for (const [side, key] of [["ORDER", "blue"], ["CHAOS", "red"]]) {
      const kids = k(`slots-${side}`).children;
      for (let i = 0; i < kids.length; i++) kids[i].classList.toggle("on", !!rows[i]?.[key]?.dead?.v.isDead);
    }
  }

  // 序盤のチーム別ルーン一覧: ゲーム時計 19〜24.3秒に青、24.3〜29.6秒に赤（各5.3秒）。左から0.4秒でスライド。
  // 中身: 選手の絵・キーストーン（取れた選手だけ点灯）。小さなルーンの丸5つは、選択ルーンのデータを取っていないので点灯しない枠のまま
  const RUNES_AT = 19, RUNES_DUR = 5.3;
  const isStale = () => !!st && (st.stale || sseDown || performance.now() - beatAt > 3000);
  function renderRunes(s, g) {
    const el = $("#runes");
    const liveNow = ["live", "objective"].includes(s.scene.name) && !isStale() && g != null;
    const side = !liveNow ? null : g >= RUNES_AT && g < RUNES_AT + RUNES_DUR ? "ORDER" : g >= RUNES_AT + RUNES_DUR && g < RUNES_AT + 2 * RUNES_DUR ? "CHAOS" : null;
    if (side) {
      const t = s.teams?.find((x) => x.side === side);
      const html = `<div class="rh">TEAM RUNES</div><div class="rt"><span>${esc(t ? t.name : "")}</span></div>`
        + s.rows.map((r, i) => {
          const p = side === "ORDER" ? r.blue : r.red;
          const top = 151 + i * 81.4;
          const mn = [[178, 20], [211, 20], [244, 20], [178, 51], [211, 51]].map(([x, y]) => `<i class="mn" style="left:${x - 14 - 12}px;top:${y - 14}px"></i>`).join("");
          return `<div class="rr" style="top:${top.toFixed(1)}px">${p ? `<img class="pt" src="${esc(p.champ.img)}" alt="">` : ""}${p?.keystone ? `<img class="ks" src="${esc(p.keystone.img)}" alt="">` : '<i class="ks none"></i>'}${mn}</div>`;
        }).join("") + `<div class="rf">${esc(s.showName || "")}</div>`;
      el.style.setProperty("--c", side === "ORDER" ? "var(--blue)" : "var(--red)");
      const key = side + ":" + html;
      if (el.dataset.key !== key) { el.dataset.key = key; el.innerHTML = html; }
    }
    el.classList.toggle("on", !!side);
  }

  function renderCard(s) {
    const el = $("#card");
    const sc = s.scene;
    let title = s.showName, jp = "まもなく開始", meta = "";
    if (sc.name === "intro") { title = sc.card?.title || "MATCH"; jp = sc.card?.sub || "まもなく試合開始"; }
    if (sc.name === "picks") { title = "PICKS"; jp = "ピック結果"; }
    let vs = "";
    if ((sc.name === "intro" || sc.name === "picks") && s.rows.length) {
      const b = s.rows.map((r) => r.blue).filter(Boolean).map((p) => `<img src="${esc(p.champ.img)}" alt="">`).join("");
      const r = s.rows.map((r) => r.red).filter(Boolean).map((p) => `<img src="${esc(p.champ.img)}" alt="">`).join("");
      vs = `<div class="vs"><div class="t blue">${b}</div><div class="x">VS</div><div class="t red">${r}</div></div>`;
    }
    const html = `<div class="bg"></div><div class="rule"></div><div class="title">${esc(title)}</div><div class="jp">${esc(jp)}</div><div class="meta">${esc(meta)}</div>${vs}`;
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }

  function renderResult(s) {
    const r = s.result; const el = $("#result");
    // 消すときは描いた内容の控えも消す（同じ結果をもう一度出したときに描き直すため）
    if (!r || !s.teams) { if (el.innerHTML) el.innerHTML = ""; delete el.dataset.html; return; }
    const t = s.teams.find((x) => x.side === r.winner);
    const bl = s.teams.find((x) => x.side === "ORDER"), rd = s.teams.find((x) => x.side === "CHAOS");
    const html = `<div class="hd">${esc(t ? t.name : "")} VICTORY!</div><div class="bd"><span class="tn b${r.winner === "ORDER" ? " win" : ""}">${esc(bl ? bl.name : "")}</span><span class="du">${r.duration ? esc(r.duration) : ""}</span><span class="tn r${r.winner === "CHAOS" ? " win" : ""}">${esc(rd ? rd.name : "")}</span></div>${r.confirmed === "verified" ? '<div class="cf">確認済み結果</div>' : ""}`;
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }

  // 試合後の戦績（区画: 上に勝敗・キル・時間、左に9行の表（BAN の行つき）、右に K/D/A の棒と ゴールド差の推移）。
  // ダメージの値は Live Client に無いので出さない（代わりに取れる K/D/A）。ヘラルドは観戦では取れないので「–」
  function renderStats(s) {
    const el = $("#stats");
    if (s.scene.name !== "stats" || !s.teams) { if (el.innerHTML) el.innerHTML = ""; delete el.dataset.html; return; }
    const [b, r] = s.teams;
    const win = s.result ? s.result.winner : null;
    const stt = s.stats || {};
    const nmCls = (n) => (n.length > 6 ? "long" : n.length > 3 ? "mid" : "");
    const wl = (t) => `<div class="wl${win && win !== t.side ? " loss" : ""}">${win ? (win === t.side ? "WIN" : "LOSS") : ""}</div>`;
    const kk = (t) => `<div class="k">${t.kills ? t.kills.v : "–"}</div>`;
    const nmw = (t) => `<div class="nmw"><div class="sub">${esc(t.tag)}</div><div class="nm ${nmCls(t.name)}">${esc(t.name)}</div></div>`;
    const badge = () => `<i class="ic ic-badge badge"></i>`;
    const dur = s.result && s.result.duration ? s.result.duration : s.clock ? fmtClock(s.clock.gameTime) : "–";
    const players = (side) => s.rows.map((x) => (side === "ORDER" ? x.blue : x.red));
    const sum = (side, f) => players(side).filter(Boolean).reduce((a, p) => a + f(p), 0);
    // 5人全員の値が揃うまで合計を出さない（欠測を0として足さない）
    const kda = (side) => { const ps = players(side); return ps.length === 5 && ps.every((p) => p && p.kda) ? ["0", "1", "2"].map((i) => sum(side, (p) => p.kda.v[+i])).join("/") : "–"; };
    const v = (x) => (x == null ? "–" : String(x));
    const goldLbl = b.gold ? (b.gold.kind === "itemValue" ? "装備価値" : "総獲得ゴールド") : "";
    const nElder = (t) => (t.dragons ? t.dragons.v.filter((d) => d === "Elder").length : null);
    const nDrake = (t) => (t.dragons ? t.dragons.v.filter((d) => d !== "Elder").length : null);
    const her = stt.heralds;
    const rows = [
      ["KDA", kda("ORDER"), kda("CHAOS"), ""],
      ["GOLD", b.gold ? fmtK(b.gold.v) : "–", r.gold ? fmtK(r.gold.v) : "–", goldLbl],
      ["TURRETS", v(b.towers?.v), v(r.towers?.v), ""],
      ["DRAKES", v(nDrake(b)), v(nDrake(r)), ""],
      ["ELDER DRAGONS", v(nElder(b)), v(nElder(r)), ""],
      ["BARONS", v(b.barons?.v), v(r.barons?.v), ""],
      ["RIFT HERALDS", her ? v(her.blue) : "–", her ? v(her.red) : "–", ""],
      ["VOIDGRUBS", v(b.grubs?.v), v(r.grubs?.v), ""],
    ];
    const tbl = rows.map(([l, x, y, e]) => `<div class="tr"><b class="${win === "CHAOS" ? "dim" : ""}">${esc(x)}</b><span>${l}${e ? `<em>${e}</em>` : ""}</span><b class="${win === "ORDER" ? "dim" : ""}">${esc(y)}</b></div>`).join("");
    const banIcons = (arr) => Array.from({ length: 5 }, (_, i) => (arr && arr[i] ? `<img src="${esc(arr[i])}" alt="">` : "<i></i>")).join("");
    const banRow = `<div class="tr ban"><div>${banIcons(stt.bans?.blue)}</div><span>BAN</span><div>${banIcons(stt.bans?.red)}</div></div>`;
    // 右上: 選手ごとの K/D/A（棒はキル数）
    const bl = players("ORDER"), rd = players("CHAOS");
    const maxK = Math.max(1, ...s.rows.flatMap((x) => [x.blue, x.red]).map((p) => (p && p.kda ? p.kda.v[0] : 0)));
    const bar = (p) => (p && p.kda ? `<div class="v">${p.kda.v.join("/")}</div><div class="b" style="width:${(p.kda.v[0] / maxK) * 100}%"></div>` : '<div class="v">–</div><div class="b" style="width:0"></div>');
    const dmg = `<div class="dmg">${Array.from({ length: 5 }, (_, i) => `<div class="d">${bl[i] ? `<img src="${esc(bl[i].champ.img)}" alt="">` : "<i></i>"}<div>${bar(bl[i])}</div></div><div class="d red"><div>${bar(rd[i])}</div>${rd[i] ? `<img src="${esc(rd[i].champ.img)}" alt="">` : "<i></i>"}</div>`).join("")}</div>`;
    // 右下: ゴールド差の推移（測定点だけ。青が先行なら上）
    const gd = stt.goldDiff;
    let gbox = '<div class="none">ゴールド差の測定点がありません</div>', ylab = "", xlab = "";
    if (gd && gd.length > 1) {
      const W = 840, H = 153, maxT = Math.max(gd[gd.length - 1].t, 60);
      const hi = Math.max(0, ...gd.map((p) => p.diff)), lo = Math.min(0, ...gd.map((p) => p.diff)), span = Math.max(hi - lo, 1);
      const x = (t) => (t / maxT) * W, y = (d) => 6 + (1 - (d - lo) / span) * (H - 12);
      const pts = gd.map((p) => `${x(p.t).toFixed(1)},${y(p.diff).toFixed(1)}`).join(" ");
      const y0 = y(0).toFixed(1);
      const vgrid = []; for (let m = 5; m * 60 < maxT; m += 5) vgrid.push(`<line x1="${x(m * 60)}" x2="${x(m * 60)}" y1="0" y2="${H}" stroke="rgba(255,255,255,.14)"/>`);
      gbox = `<svg viewBox="0 0 ${W} ${H}">${vgrid.join("")}<line x1="0" x2="${W}" y1="${y0}" y2="${y0}" stroke="rgba(255,255,255,.35)"/><polygon points="0,${y0} ${pts} ${W},${y0}" fill="rgba(232,200,164,.35)"/><polyline points="${pts}" fill="none" stroke="#e8c8a4" stroke-width="2.5"/></svg>`;
      const sgn = (d) => (d > 0 ? "+" : d < 0 ? "−" : "") + Math.round(Math.abs(d)).toLocaleString("en-US");
      ylab = `<div class="gy" style="top:${393 + 2}px">${sgn(hi)}</div><div class="gy" style="top:${393 + 153 - 22}px">${sgn(lo)}</div>`;
      for (let m = 0; m * 60 <= maxT; m += 10) xlab += `<div class="gx" style="left:${105 + x(m * 60)}px">${m}</div>`;
    }
    const gdKind = stt.goldDiffKind === "gold" ? "総獲得ゴールドの差" : "装備価値の差";
    const html = `<div class="hdr"><div class="tm blue">${nmw(b)}${badge()}${wl(b)}${kk(b)}</div><div class="gt"><b>${esc(dur)}</b><span>GAMETIME</span></div><div class="tm red">${kk(r)}${wl(r)}${badge()}${nmw(r)}</div></div>`
      + `<div class="strip">${esc(s.showName)}</div><div class="tbl">${tbl}${banRow}</div>`
      + `<div class="right"><h3 style="top:2px">KILLS / DEATHS / ASSISTS<em>試合開始からの合計</em></h3>${dmg}`
      + `<h3 class="gdt">GOLD DIFFERENCE OVER TIME<em>${gdKind}（青−赤）</em></h3><div class="gbox">${gbox}</div>${ylab}${xlab}`
      + `<div class="brand"><i class="ic ic-emblem"></i><b>${esc(s.showName)}</b></div></div>`;
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }

  // 実況席: 2人の枠（実況・解説は AI の音声）・流れる文字の帯・番組名の帯
  function renderDesk(s) {
    const el = $("#desk");
    if (s.scene.name !== "desk") return;
    const html = `${esc(s.showName)}|${esc(s.mode)}`;
    if (el.dataset.html === html) return;
    el.dataset.html = html;
    const ws = el.querySelectorAll(".who span"); ws[0].textContent = "実況（AI）"; ws[1].textContent = "解説（AI）";
    el.querySelector(".run").innerHTML = Array.from({ length: 5 }, () => "<b>ご視聴ありがとうございました</b>").join("");
    el.querySelector(".name b").textContent = s.showName;
  }

  // 交戦後のデータのグラフ（リプレイ明けの約7秒、下の表の代わり）。キルの数を棒にし、数字は K/D/A（試合の累計）
  function renderFightGraph(s) {
    const el = $("#fightgraph");
    if (!stage.classList.contains("fg") && !el.innerHTML) return;
    if (!s.rows.length || !s.teams) return;
    const maxK = Math.max(1, ...s.rows.flatMap((x) => [x.blue, x.red]).map((p) => (p && p.kda ? p.kda.v[0] : 0)));
    const half = (p, side) => { const k = p && p.kda ? p.kda.v : null; const w = k ? (k[0] / maxK) * 80 : 0; return `<div class="half ${side}">${p ? `<img src="${esc(p.champ.img)}" alt="">` : ""}<div class="tr"><i class="fill" style="width:${w}%"></i><span class="val" style="${side === "r" ? "right" : "left"}:calc(${w}% + 8px)">${k ? k.join("/") : "–"}</span></div></div>`; };
    const rows = s.rows.map((x, i) => `<div class="row" style="top:${14 + i * 37}px">${half(x.blue, "b")}${half(x.red, "r")}</div>`).join("");
    const pv = /^(\d+)\.(\d+)/.exec(s.ddragon ?? "");
    const html = `<div class="lp"><div class="pv">${pv ? `PATCH ${pv[1]}.${pv[2]}` : ""}</div><div class="ti">ここまでの K/D/A<em>試合開始からの合計</em></div><div class="ps">${esc(s.showName)}</div></div>`
      + `<div class="lg b"><i class="ic ic-badge"></i></div><div class="bd">${rows}<div class="legend">バーの長さ = キル数 ・ 数字 = キル / デス / アシスト</div></div><div class="lg r"><i class="ic ic-badge"></i></div>`;
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
  }

  function frame() {
    requestAnimationFrame(frame);
    if (!st) return;
    if (stage.classList.contains("fg") && performance.now() >= fgUntil) stage.classList.remove("fg");
    const deadNow = sseDown || performance.now() - beatAt > 3000;
    const connectionChanged = deadNow !== stage.classList.contains("is-dead");
    if (connectionChanged) { stage.classList.toggle("is-dead", deadNow); if (deadNow) stage.classList.add("is-stale"); }
    const g = nowGame();
    const fixed = st.result && st.result.duration && ["result", "stats", "desk"].includes(st.scene.name) ? st.result.duration : null;
    set("clock", fixed ? fixed : g != null ? fmtClockMM(g) : EMPTY);
    if (st.rows.length) renderRunes(st, g);
    if (st.teams) renderBuffs(st.teams, g);
    // 復活の秒数は表の再描画で更新（1秒ごと）
    const sec = g != null ? Math.floor(g) : -1;
    if (sec !== frame.lastSec || connectionChanged) renderObjectiveTimers(st, g, st.stale || deadNow);
    if (sec !== frame.lastSec) {
      frame.lastSec = sec;
      if (st.rows.length) { renderTable(st.rows, g); renderStrip(st.rows, g); renderSlots(st.rows); }
      renderNotices(st.notices, g);
    }
  }

  // 場面の切り替え（暗転＋中央の印＋頭だけの効果音）。見えている場面は、暗くなりきったところ（長さの約42%）で入れ替える。
  // データ（st・__lastState）は受け取った時点で更新し、入れ替えだけを遅らせる。秒数: リプレイ前後 1.0〜1.1・戦績/実況席 1.3〜1.5・試合開始 2.1
  const STINGER_SEC = { intro: 2.1, stats: 1.4, desk: 1.4, replay: 1.2, "split-replay": 1.2 };
  // リプレイへ入る・生へ戻る切り替え（#rsw）。cut＝覆いの中で見える場面を入れ替える長さの割合。番組サーバーの ObsReplay が OBS の映像を替える時刻（LOLB_STINGER_CUT_MS 430・LOLB_STINGER_CUT_BACK_MS 360）は sec×cut に合わせる。
  // 覆い（全面が隠れる区間）: 入り 0.30〜0.86 秒・戻り 0.25〜0.80 秒（scenes.css の keyframes）。OBS の場面切り替えは「フェード 300ms」で、切り替えの約0.4秒後まで下の映像が混ざる
  const REPLAY_IN = { sec: 1.2, cut: 0.36, sfx: "replay-in" }, REPLAY_OUT = { sec: 1.0, cut: 0.36, sfx: "replay-out" };
  window.__replayStinger = { in: REPLAY_IN, out: REPLAY_OUT };
  const LIVEISH = ["live", "fight", "ending", "objective"];
  let shownScene = "", holding = false, pendingCls = null, fgUntil = 0;
  window.__stingerBusy = false; window.__sfx = [];
  const sfxAudio = new Audio("/overlay/sfx/stinger.wav"); sfxAudio.preload = "auto"; sfxAudio.volume = 0.85;
  const sfxReplay = { "replay-in": new Audio("/overlay/sfx/replay-in.wav"), "replay-out": new Audio("/overlay/sfx/replay-out.wav") };
  for (const a of Object.values(sfxReplay)) { a.preload = "auto"; a.volume = 0.85; }
  const isReplayScene = (n) => n === "replay" || n === "split-replay";
  /** 切り替えの種類: 入り（リプレイへ）・戻り（生へ）・それ以外（従来の暗転）は null */
  function stingerKind(prev, next) {
    if (!prev || prev === next) return null;
    if (isReplayScene(next) && !isReplayScene(prev)) return REPLAY_IN;
    if (isReplayScene(prev) && LIVEISH.includes(next)) return REPLAY_OUT;
    return null;
  }
  function stingerSec(prev, next) {
    if (!prev || prev === next) return 0;
    const k = stingerKind(prev, next);
    if (k) return k.sec;
    return STINGER_SEC[next] ?? 0;
  }
  function commit(cls, want) {
    if (["replay", "split-replay"].includes(shownScene) && ["live", "fight", "objective"].includes(want)) fgUntil = performance.now() + 8300;
    const live = ["live", "fight", "objective"].includes(want);
    const list = cls.slice(); if (live && performance.now() < fgUntil) list.push("fg");
    stage.className = list.join(" ");
    shownScene = want;
    if (st) renderFightGraph(st); // 新しいデータが来なくても、グラフを出す場面になったら描く
  }
  function startStinger(sec, kind) {
    const w = $("#wipe"), rsw = $("#rsw");
    const rs = kind ? (kind === REPLAY_IN ? "in" : "out") : null;
    w.style.setProperty("--sd", sec + "s");
    w.classList.remove("go", "rs", "in", "out"); if (rs) w.classList.add("rs", rs);
    void w.offsetWidth; w.classList.add("go");
    rsw.classList.remove("go", "in", "out");
    if (rs) {
      rsw.style.setProperty("--sd", sec + "s");
      rsw.querySelector(".w").textContent = rs === "in" ? "REPLAY" : "LIVE";
      rsw.querySelector(".jp").textContent = rs === "in" ? "リプレイ" : "ライブ";
      void rsw.offsetWidth; rsw.classList.add("go", rs);
    }
    window.__stingerBusy = true;
    const sfxName = kind ? kind.sfx : "stinger";
    window.__sfx.push({ at: performance.now(), name: sfxName, file: "/overlay/sfx/" + sfxName + ".wav", sec });
    if (!q.has("mute")) { try { const a = kind ? sfxReplay[kind.sfx] : sfxAudio; a.currentTime = 0; const pr = a.play(); if (pr && pr.catch) pr.catch(() => {}); } catch { /* 自動再生が許されない画面では鳴らさない */ } }
    holding = true;
    setTimeout(() => { holding = false; if (pendingCls) { const c = pendingCls; pendingCls = null; commit(c.cls, c.want); } }, sec * 1000 * (kind ? kind.cut : 0.42));
    setTimeout(() => { window.__stingerBusy = false; if (rs) rsw.classList.remove("go", "in", "out"); }, sec * 1000 + 60);
  }

  function apply(s) {
    st = s; recvAt = performance.now();
    const liveScene = ["live", "fight", "objective", "ending"].includes(s.scene.name);
    const layout = liveScene ? "broadcast" : s.layout;
    const cls = [`scene-${s.scene.name}`, `layout-${layout}`, `mode-${s.mode}`];
    const gameTime = s.clock?.gameTime;
    const personalCombat = s.pov?.lastCombatAt;
    // 本人が死亡中は、10人の表を出したままにする（1行バーへ縮めない）。死亡は交戦の最中に起きるので、縮めると復活までの間ずっとバーになる
    const selfDead = !!s.pov && s.rows.some((r) => [r.blue, r.red].some((p) => p && p.id === s.pov.playerId && p.dead && p.dead.v.isDead));
    if (!selfDead && (s.scene.name === "fight" || (s.scene.name === "live" && personalCombat != null && gameTime != null && gameTime >= personalCombat && gameTime - personalCombat < 9))) cls.push("fight");
    if (["live", "objective", "fight"].includes(s.scene.name) && gameTime != null && s.notices.some((n) =>
      ["dragon", "baron", "herald", "ace"].includes(n.kind) && n.at <= gameTime && n.until > gameTime)) cls.push("hud-objective");
    if (gameTime != null && gameTime >= 840) cls.push("late"); // 14:00 以降はヴォイドグラブの丸を消す（もう居ない）
    if (s.stale || sseDown || performance.now() - beatAt > 3000) cls.push("is-stale");
    if (s.sim) cls.push("is-sim");
    const want = s.scene.name;
    if (holding) pendingCls = { cls, want };
    else {
      const sec = stingerSec(shownScene, want);
      if (sec > 0) { pendingCls = { cls, want }; startStinger(sec, stingerKind(shownScene, want)); }
      else commit(cls, want);
    }
    if (s.teams) { for (const t of s.teams) teamTop(t); goldDiff(s.teams); }
    renderObjectiveTimers(s, nowGame(), stage.classList.contains("is-stale"));
    renderTable(s.rows, nowGame());
    renderStrip(s.rows, nowGame());
    renderSlots(s.rows);
    renderRunes(s, nowGame());
    renderFocus(s.mode === "spectator" && !s.focus?.selected ? null : s.focus);
    renderCams(s);
    renderCard(s);
    renderResult(s);
    renderStats(s);
    renderDesk(s);
    renderFightGraph(s);
    renderNotices(s.notices, nowGame());
    const replayClock = $("#replay .clk");
    if (replayClock.textContent !== (s.scene.replayClock ?? "")) replayClock.textContent = s.scene.replayClock ?? "";
    if (window.__renderStandby) window.__renderStandby(s);
    if (s.scene.split) {
      const L = $("#split .left"), R = $("#split .right");
      L.querySelector(".lbl").textContent = s.scene.split.leftLabel; R.querySelector(".lbl").textContent = s.scene.split.rightLabel;
      L.classList.toggle("live", s.scene.split.liveSide === "left"); R.classList.toggle("live", s.scene.split.liveSide === "right");
      const now = s.clock ? fmtClock(s.clock.gameTime) : "";
      (s.scene.split.liveSide === "left" ? L : R).querySelector(".now").textContent = now;
      (s.scene.split.liveSide === "left" ? R : L).querySelector(".now").textContent = s.scene.replayClock ? `リプレイ ${s.scene.replayClock}` : "";
    }
    window.__lastState = { seq: s.seq, gen: s.generation, scene: s.scene.name };
  }

  // テスト用: ?state= で静的な状態を描く（OBS本番では使わない）
  window.__applyState = apply;
  if (!q.has("static")) {
    const es = new EventSource("/sse");
    es.onmessage = (ev) => { beatAt = performance.now(); sseDown = false; try { apply(JSON.parse(ev.data)); } catch (e) { console.error(e); } };
    es.addEventListener("hb", () => { beatAt = performance.now(); sseDown = false; });
    es.onerror = () => { sseDown = true; };
  }
  requestAnimationFrame(frame);
})();
