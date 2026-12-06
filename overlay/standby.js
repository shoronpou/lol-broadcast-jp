// 待機画面（scene=waiting）の描画。/sse の s.standby（サーバーの standbyview.ts が整えたもの）だけを描く。
// 区画は standby.css。カードの切り替えは 0.27 秒のクロスフェード、枠⇔全画面は 0.5 秒。
// 中身が無い区画は作らない（サーバーの回し方が、データの無い区間を同じ尺の埋め草に替えてから渡す）。
(() => {
  const stage = document.getElementById("stage");
  const root = document.createElement("div");
  root.id = "standby";
  root.innerHTML = `<div class="sb-bg"></div>
  <div class="sb-frame">
    <div class="sb-panel" id="sb-top"></div>
    <div id="sb-mark"><svg viewBox="0 0 100 100" fill="none" stroke="#e6e6ee" stroke-width="5" stroke-linejoin="round"><path d="M50 8 86 28v44L50 92 14 72V28z"/><path d="M50 26 70 38v24L50 74 30 62V38z"/><path d="M50 26v48M30 38l40 24M70 38 30 62" stroke-width="3" opacity=".55"/></svg></div>
    <div id="sb-clock"></div>
    <div id="sb-stage"></div>
    <div id="sb-sub"></div>
    <div class="sb-panel" id="sb-left"></div>
    <div id="sb-win"></div>
    <div id="sb-roster"></div>
    <div id="sb-sponsor"></div>
    <div id="sb-ticker"><div class="tk"></div></div>
  </div>
  <div class="sb-full"></div>`;
  stage.insertBefore(root, document.getElementById("card"));
  const $ = (s) => root.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const mmss = (t) => { const s = Math.max(0, Math.floor(t)); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
  const setH = (el, h) => { if (el.__h !== h) { el.__h = h; el.innerHTML = h; } };
  const DISCLAIMER = `LoL 日本語中継 was created under Riot Games' "Legal Jibber Jabber" policy using assets owned by Riot Games. Riot Games does not endorse or sponsor this project.`;

  let st = null, showName = "LoL 日本語中継", recvWall = 0, recvMono = 0;
  // 勝敗。読めない（null）ときは「-」や LOSE にせず END（試合は終わっている）と出す
  const WL = (w) => (w === true ? "WIN" : w === false ? "LOSE" : "END");
  const WLC = (w) => (w === true ? "w" : w === false ? "l" : "e");

  // ---------- 枠 ----------
  function clock(sb) {
    const el = $("#sb-clock");
    const c = sb.clock;
    if (c && c.kind === "searching") {
      const el2 = c.elapsed != null ? c.elapsed + (performance.now() - recvMono) / 1000 : null;
      // 経過が読めないときは「--:--」を出さず、文字で「マッチング中」
      el.className = el2 != null ? "" : "found";
      setH(el, el2 != null ? `<span class="lbl">マッチング中${c.estimate != null ? ` ・ 目安 ${mmss(c.estimate)}` : ""}</span>${mmss(el2)}` : `<span class="lbl">${c.estimate != null ? `目安 ${mmss(c.estimate)}` : "LoL クライアント"}</span><span class="big">マッチング中</span>`);
    } else if (c && (c.kind === "found" || c.kind === "accepted")) {
      el.className = "found";
      setH(el, `<span class="lbl">${c.kind === "accepted" ? "承認しました" : `承認の残り ${c.readyLeft != null ? Math.ceil(c.readyLeft) + " 秒" : ""}`}</span><span class="big">マッチが<br>見つかりました</span>`);
    } else {
      // 偽のカウントダウンは出さない。マッチングしていない間は現在時刻（ラベル付き）
      const d = new Date(Date.now());
      el.className = "";
      setH(el, `<span class="lbl">現在時刻</span>${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`);
    }
  }

  function left(sb) {
    const el = $("#sb-left");
    let h = "";
    const side = sb.left === "today" && !sb.today.length ? (sb.mastery.length >= 2 ? "mastery" : "program") : sb.left === "mastery" && !sb.mastery.length ? "program" : sb.left;
    if (side === "today") {
      const g = sb.today.slice(0, 2);
      h = g.map((x, i) => `<div class="sb-m m${i + 1}"><div class="lab">GAME ${sb.today.length - i}</div><div class="meta">${esc(sb.stage)} / ${esc(x.dur)}</div>
        ${x.champ ? `<img class="ic" src="${esc(x.champ.img)}" alt="">` : ""}<div class="vs ${x.win === true ? "win" : x.win === false ? "lose" : "end"}">${WL(x.win)}</div>
        <div class="rt">${x.kda.join("/")}<small>KDA</small></div><div class="nl">${esc(x.ago)}</div><div class="nm">${esc(x.champ ? x.champ.name : "")}</div>
        ${x.cs != null ? `<div class="nr">CS</div><div class="nm2">${x.cs}</div>` : ""}</div>`).join(g.length > 1 ? '<div class="sb-div"></div>' : "");
    } else if (side === "mastery") {
      h = sb.mastery.slice(0, 2).map((m, i) => `<div class="sb-m m${i + 1}"><div class="lab">POOL ${i + 1}</div><div class="meta">MASTERY LV.${m.level}</div>
        <img class="ic" src="${esc(m.champ.img)}" alt=""><div class="rt">${(m.points / 1000).toFixed(0)}K<small>POINTS</small></div>
        <div class="nl">${esc(m.champ.title)}</div><div class="nm">${esc(m.champ.name)}</div></div>`).join('<div class="sb-div"></div>');
    } else {
      h = `<div class="sb-m m1 step"><div class="lab">NEXT</div><div class="num">01</div><div class="ttl">マッチング</div><div class="txt">探し始めると、上の時計が待ち時間に変わります</div></div><div class="sb-div"></div>
        <div class="sb-m m2 step"><div class="lab">THEN</div><div class="num">02</div><div class="ttl">バン・ピック</div><div class="txt">ピックが始まると、自動でピックの画面へ移ります</div></div>`;
    }
    setH(el, h);
  }

  function roster(sb) {
    const el = $("#sb-roster");
    const pool = sb.mastery.slice(0, 5);
    let items, team;
    if (pool.length) { team = `POOL<small>得意チャンピオン</small>`; items = pool.map((m) => `<div class="pl"><img src="${esc(m.champ.art)}" alt=""><div><b>${esc(m.champ.name)}</b><i>Lv.${m.level}</i></div></div>`); }
    else if (sb.today.length) { team = `TODAY<small>今日の試合</small>`; items = sb.today.map((g) => `<div class="pl">${g.champ ? `<img src="${esc(g.champ.art)}" alt="">` : ""}<div><b>${esc(g.champ ? g.champ.name : "")}</b><i>${WL(g.win)} ${g.kda.join("/")}</i></div></div>`); }
    else { team = `LIVE<small>${esc(showName)}</small>`; items = ["マッチング", "バン・ピック", "試合", "ハイライト", "戦績"].map((s, i) => `<div class="pl"><div><b>${i + 1}. ${s}</b><i>番組の流れ</i></div></div>`); }
    setH(el, `<div class="team">${team}</div><div class="track">${items.join("")}</div>`);
  }

  function sponsor(sb) {
    // 8 秒ごとに替わる枠を、番組の札で埋める
    const k = Math.floor(Date.now() / 8000) % 3;
    const h = k === 0 ? `<div><small>BROADCAST</small>${esc(showName)}</div>` : k === 1 ? `<div><small>CASTERS</small>AI 実況・解説</div>` : `<div><small>DATA</small>${sb.patch ? "PATCH " + esc(sb.patch.split(".").slice(0, 2).join(".")) : "AI 実況"}</div>`;
    setH($("#sb-sponsor"), h);
  }

  // 右下の小さな表記（Riot の Creator-Safe の書き方）。流して見せると端で文字が切れるので、折り返した静止の2行を一定時間ごとに入れ替える。
  // 1ページ＝曲名・アーティスト・曲のリンク・Courtesy of Riot Games（BGM が鳴っているとき）／免責の全文。どのページも全文が枠に収まる
  const TICKER_PAGE_MS = 9000;
  function ticker(sb) {
    const pages = [];
    if (sb.bgm && sb.bgm.on && sb.bgm.now) pages.push(`♪ ${sb.bgm.now.title} / ${sb.bgm.now.artist || "Riot Games"} — soundcloud.com/leagueoflegends — Courtesy of Riot Games`);
    pages.push(DISCLAIMER);
    const i = Math.floor(Date.now() / TICKER_PAGE_MS) % pages.length;
    setH($("#sb-ticker"), `<div class="tk">${esc(pages[i])}</div>`);
  }

  function cardHtml(sb, c) {
    switch (c.kind) {
      case "key": return `<div class="cd key"><div class="big">${esc(showName)}</div><div class="small">${c.variant % 2 ? "NEXT GAME SOON" : "THIS IS OUR GAME"}</div><div class="line"></div></div>`;
      case "highlight": return sb.clip ? `<div class="cd highlight"><video src="${esc(sb.clip)}" muted loop autoplay playsinline></video><div class="tag" style="text-shadow:0 1px 4px #000">LAST GAME HIGHLIGHT</div></div>` : "";
      case "recap": { const g = sb.last; if (!g) return ""; return `<div class="cd recap">${g.champ ? `<div class="art kb" style="background-image:url('${esc(g.champ.art)}')"></div>` : ""}<div class="shade"></div><div class="tag">LAST GAME</div><div class="h1">${g.win === true ? "VICTORY" : g.win === false ? "DEFEAT" : "GAME OVER"}</div><div class="h2">${esc(g.champ ? g.champ.name : "")}</div><div class="p">KDA ${g.kda.join(" / ")}${g.cs != null ? `　CS ${g.cs}` : ""}<br>試合時間 ${esc(g.dur)}　${esc(g.ago)}</div></div>`; }
      case "today": { if (!sb.today.length) return ""; return `<div class="cd today" style="background:linear-gradient(120deg,#06104e,#0b2aa8)"><div class="tag">TODAY'S GAMES</div><div class="h1" style="font-size:72px">${sb.record ? `${sb.record.w}W ${sb.record.l}L` : `${sb.today.length} GAMES`}</div><div class="rows">${sb.today.slice(0, 6).map((g) => `<div class="row">${g.champ ? `<img src="${esc(g.champ.img)}" alt="">` : "<span></span>"}<span class="${WLC(g.win)}">${WL(g.win)}</span><span class="c">${esc(g.champ ? g.champ.name : "")}</span><span>${g.kda.join("/")}</span><span class="s">${esc(g.dur)}</span></div>`).join("")}</div></div>`; }
      case "mastery": { if (!sb.mastery.length) return ""; return `<div class="cd mastery" style="background:#06104e"><div class="tag">PLAYER</div><div class="h1 jp" style="font-size:60px;line-height:70px">${esc(sb.self || "本人")} の得意チャンピオン</div><div class="pool">${sb.mastery.slice(0, 3).map((m) => `<div class="pc" style="background-image:url('${esc(m.champ.art)}')"><b>${esc(m.champ.name)}</b><i>Lv.${m.level}・${(m.points / 1000).toFixed(0)}K</i></div>`).join("")}</div></div>`; }
      case "rank": { const r = sb.rank; if (!r) return ""; return `<div class="cd rank" style="background:linear-gradient(120deg,#06104e,#0b2aa8 70%,#0a64d8)"><div class="tag">RANKED ${esc(r.queue)}</div><div class="rk">${esc(r.tier)}${r.division ? " " + esc(r.division) : ""}</div><div class="lp">${r.lp} LP</div><div class="wl">${r.wins}勝 ${r.losses}敗${r.wins + r.losses ? `（勝率 ${Math.round((r.wins / (r.wins + r.losses)) * 100)}%）` : ""}</div>${spark(sb.lpTrail)}</div>`; }
      case "champion": { const c2 = sb.spotlight; if (!c2) return ""; return `<div class="cd champion"><div class="art kb" style="background-image:url('${esc(c2.art)}')"></div><div class="shade"></div><div class="tag">CHAMPION SPOTLIGHT</div><div class="h1 jp">${esc(c2.name)}</div><div class="h2">${esc(c2.title)}</div><div class="p">${esc(c2.blurb)}</div></div>`; }
      case "patch": return sb.patch ? `<div class="cd patch"><div class="tag">GAME DATA</div><div class="h1">PATCH ${esc(sb.patch.split(".").slice(0, 2).join("."))}</div><div class="h2">このパッチのチャンピオン・アイテムのデータで表示しています</div></div>` : "";
      default: { const p = sb.promo[c.variant % sb.promo.length]; return `<div class="cd promo"><div class="tag">INFORMATION</div><div class="h1 jp">${esc(p.head)}</div><div class="h2">${esc(p.body)}</div></div>`; }
    }
  }

  function spark(trail) {
    if (!trail || trail.length < 2) return "";
    const xs = trail.map((p) => p.score), lo = Math.min(...xs), hi = Math.max(...xs), span = Math.max(1, hi - lo);
    const pts = xs.map((v, i) => `${(i / (xs.length - 1)) * 360 + 10},${190 - ((v - lo) / span) * 170}`).join(" ");
    return `<svg class="spark" viewBox="0 0 380 200"><polyline points="${pts}" fill="none" stroke="#5ff0ff" stroke-width="4" stroke-linejoin="round"/></svg>`;
  }

  let curCardKey = "";
  function win(sb) {
    const w = $("#sb-win");
    const c = sb.card;
    if (!c) return;
    const key = `${c.kind}:${c.variant}:${c.start}`;
    if (key === curCardKey) return;
    curCardKey = key;
    // 中身が途中で消えたら、同じ尺のまま番組の告知で埋める（空の大窓を出さない）
    const html = cardHtml(sb, c) || cardHtml(sb, { ...c, kind: "promo" });
    const tmp = document.createElement("div"); tmp.innerHTML = html;
    const el = tmp.firstElementChild; if (!el) return;
    el.dataset.kind = c.kind;
    w.appendChild(el);
    void el.offsetWidth; el.classList.add("on");
    // 古いカードはクロスフェードのあと外す
    const olds = [...w.children].filter((x) => x !== el);
    setTimeout(() => olds.forEach((x) => x.remove()), 400);
  }

  // ---------- 全画面 ----------
  const STEPS = [["01", "マッチング", "探し始めると、待ち時間と目安を上帯に出します"], ["02", "バン・ピック", "ピックが始まると自動でピックの画面へ"], ["03", "試合", "画面に出たことだけを AI が実況します"], ["04", "ハイライト", "大事な場面は、少し前から振り返ります"], ["05", "戦績", "試合後はダメージや KDA をまとめて表示"], ["06", "次の試合へ", "この待機画面に戻って次を待ちます"]];
  function fullHtml(sb, f) {
    switch (f.kind) {
      case "sting": { const a = sb.spotlight; return `<div class="fs sting">${a ? `<div class="art" style="background-image:url('${esc(a.art)}')"></div>` : ""}<div class="ttl">${esc(showName)}</div><div class="sub">THIS IS OUR GAME</div></div>`; }
      case "spot": { const a = sb.spotlight; if (!a) return ""; return `<div class="fs spot"><div class="art" style="background-image:url('${esc(a.art)}')"></div><div class="shade"></div><div class="tag">CHAMPION SPOTLIGHT</div><div class="nm">${esc(a.name)}</div><div class="tt">${esc(a.title)}</div><div class="bl">${esc(a.blurb)}</div></div>`; }
      case "hype": { const m = sb.mastery[0]; if (!m) return ""; return `<div class="fs hype" data-hype="1"><div class="art" style="background-image:url('${esc(m.champ.art)}')"></div><div class="shade"></div><div class="tag">${esc(sb.self || "PLAYER")} ・ POOL</div><div class="nm">${esc(m.champ.name)}</div><div class="tt">マスタリー Lv.${m.level}・${(m.points / 1000).toFixed(0)}K</div></div>`; }
      case "format": return `<div class="fs format"><div class="hd">この番組の流れ</div><div class="steps">${STEPS.map((s, i) => `<div class="st" data-i="${i}"><b>${s[0]}</b><h3>${s[1]}</h3><p>${s[2]}</p></div>`).join("")}</div><div class="foot">${esc(showName)} ・ DISCORD</div></div>`;
      case "desk": return `<div class="fs desk"><div class="set"></div><div class="slogan">THIS IS OUR GAME</div><div class="seat a" data-role="pbp"><div class="mic"></div><div class="plate"><small>PLAY-BY-PLAY</small>実況</div></div><div class="seat b" data-role="color"><div class="mic"></div><div class="plate"><small>ANALYST</small>解説</div></div><div class="band">${esc(showName.toUpperCase())}</div></div>`;
      case "schedule": if (!sb.today.length) return ""; return `<div class="fs schedule"><div class="bigh">TODAY'S GAMES<small>${sb.record ? `${sb.record.w}勝 ${sb.record.l}敗` : `${sb.today.length} 試合`}</small></div><div class="games">${sb.today.slice(0, 5).reverse().map((g, i, a) => `<div class="g"><div class="n">GAME ${sb.today.length - a.length + i + 1}</div>${g.champ ? `<img src="${esc(g.champ.img)}" alt="">` : ""}<div class="r ${WLC(g.win)}">${WL(g.win)}</div><div class="k">${g.kda.join(" / ")}</div><div class="c">${esc(g.champ ? g.champ.name : "")} ・ ${esc(g.dur)}</div></div>`).join("")}</div></div>`;
      case "standings": { const r = sb.rank; if (!r) return ""; const t = sb.lpTrail.slice(-6).reverse(); return `<div class="fs standings"><div class="bigh">STANDINGS<small>ランクと LP の推移</small></div><div class="tbl"><div class="tr h"><span>時刻</span><span>ランク</span><span>LP</span><span>変化</span></div>${t.map((p, i) => { const prev = t[i + 1]; const dlt = prev ? p.score - prev.score : null; const d = new Date(p.at); return `<div class="tr${i === 0 ? " me" : ""}"><span>${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}</span><span>${esc(p.label.replace(/ \d+LP$/, ""))}</span><span>${esc((p.label.match(/(\d+)LP$/) || [])[1] || "")}</span><span class="${dlt == null ? "" : dlt >= 0 ? "up" : "dn"}">${dlt == null ? "" : (dlt >= 0 ? "+" : "") + dlt}</span></div>`; }).join("")}</div></div>`; }
    }
    return "";
  }

  let curFullKey = "";
  function full(sb) {
    const host = $(".sb-full");
    const f = sb.seq;
    if (!f) { curFullKey = ""; return; }
    const key = `${f.kind}:${f.variant}:${f.start}`;
    if (key !== curFullKey) {
      curFullKey = key;
      // 中身が途中で消えた（読み直しの失敗・日付の変わり目）ら、同じ尺のまま番組の流れで埋める（空の全画面を出さない）
      host.innerHTML = fullHtml(sb, f) || fullHtml(sb, { ...f, kind: "format" });
      const el = host.firstElementChild; if (el) { el.dataset.kind = f.kind; el.classList.add("on"); }
    }
    const el = host.firstElementChild;
    if (el && el.classList.contains("format")) {
      // 区間の中の経過（待機の相対秒 t と start は同じ単位）。受け取ってからの経過も足す
      const i = Math.max(0, Math.min(STEPS.length - 1, Math.floor(((sb.t ?? f.start) - f.start + (performance.now() - recvMono) / 1000) / (f.dur / STEPS.length))));
      el.querySelectorAll(".st").forEach((s, j) => s.classList.toggle("cur", j === i));
    }
    if (el && f.kind === "desk") el.querySelectorAll(".seat").forEach((s) => s.classList.toggle("talk", !!sb.caption && sb.caption.role === s.dataset.role));
  }

  function render(s) {
    if (!s || s.scene.name !== "waiting" || !s.standby) {
      if (root.classList.contains("on")) {
        root.querySelectorAll("video").forEach((v) => { try { v.pause(); v.removeAttribute("src"); v.load(); } catch {} });
        const w = $("#sb-win"), f = $(".sb-full"); if (w) w.innerHTML = ""; if (f) f.innerHTML = ""; curCardKey = ""; curFullKey = "";
      }
      root.classList.remove("on"); return;
    }
    st = s; showName = s.showName || showName; recvWall = Date.now(); recvMono = performance.now();
    const sb = s.standby;
    root.className = `on layer-${sb.layer === "frame" ? "frame" : "full"}`;
    root.dataset.layer = sb.layer;
    root.dataset.card = sb.card ? sb.card.kind : "";
    root.dataset.seq = sb.seq ? sb.seq.kind : "";
    setH($("#sb-stage"), esc(sb.stage));
    setH($("#sb-sub"), `${esc(showName)} | AI 実況つき配信${sb.self ? ` | ${esc(sb.self)}` : ""}`);
    clock(sb); left(sb); roster(sb); sponsor(sb); ticker(sb);
    if (sb.layer === "frame") win(sb);
    full(sb);
  }
  window.__renderStandby = render;
  // 時計（経過秒・現在時刻）は 1 秒ごとに描き直す
  setInterval(() => { if (st && st.standby && st.scene.name === "waiting") { clock(st.standby); sponsor(st.standby); ticker(st.standby); if (st.standby.seq) full(st.standby); } }, 500);
})();
