// OBS Browser Source 用のドラフト画面。/draft-sse の表示用状態だけを描く（生データ・未公開の仮選択は来ない）。
// 文字はすべて textContent / dataset / src で入れる（HTML 文字列を作って innerHTML に入れない）。
(() => {
  const stage = document.getElementById("stage");
  const $ = (s) => stage.querySelector(s);
  const k = (key) => stage.querySelector(`[data-k="${key}"]`);
  const setText = (el, t) => { if (el && el.textContent !== t) el.textContent = t; };
  const setK = (key, t) => setText(k(key), t);
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const SIDES = ["blue", "red"];
  const ROLE_ORDER = ["TOP", "JUNGLE", "MID", "BOT", "SUPPORT"];

  // 1920x1080 以外のビューポートでは等比で収める（overlay/index.html と同じ）
  function fit() { const s = Math.min(innerWidth / 1920, innerHeight / 1080); stage.style.transform = s === 1 ? "" : `scale(${s})`; }
  addEventListener("resize", fit); fit();

  // ---------- 骨組みを一度だけ作る ----------
  const ui = { ban: { blue: [], red: [] }, pick: { blue: [], red: [] } };
  const imgFallback = (img) => {
    img.addEventListener("error", () => {
      const fb = img.dataset.fb;
      if (fb && img.dataset.tried !== "fb") { img.dataset.tried = "fb"; img.src = fb; img.dataset.fallback = "1"; }
      else { img.removeAttribute("src"); img.dataset.fallback = "x"; }
    });
  };
  for (const s of SIDES) {
    const bans = $(`#bans-${s}`), picks = $(`#picks-${s}`);
    for (let i = 0; i < 5; i++) {
      const b = mk("div", "ban");
      const ic = mk("div", "bicon"), img = mk("img"); imgFallback(img); ic.append(img);
      const bl = mk("div", "bl"), bs = mk("div", "bs"), bn = mk("div", "bn");
      b.append(ic, bl, bs, bn); bans.append(b);
      ui.ban[s].push({ el: b, img, bl, bs, bn });
      const p = mk("div", "pick");
      const pi = mk("div", "pimg"), pimg = mk("img"); imgFallback(pimg); pi.append(pimg);
      const pnum = mk("div", "pnum"), top = mk("div", "ptop"), plab = mk("div", "plab"), prole = mk("div", "prole");
      top.append(plab, prole);
      const atab = mk("div", "atab", "▶ 選択中");
      const bot = mk("div", "pbot"), pname = mk("div", "pname"), pplayer = mk("div", "pplayer"), pstat = mk("div", "pstat");
      bot.append(pname, pplayer, pstat);
      p.append(pi, pnum, top, atab, bot, mk("div", "pbar")); picks.append(p);
      ui.pick[s].push({ el: p, img: pimg, pnum, plab, prole, pname, pplayer, pstat });
    }
  }
  const STEPS = [["INTRO", "紹介"], ["BAN_1", "バン1"], ["PICK_1", "ピック1"], ["BAN_2", "バン2"], ["PICK_2", "ピック2"], ["FINAL", "最終確認"], ["LOADING", "ロード"]];
  const stepEls = STEPS.map(([id, t]) => { const e = mk("span", "", t); e.dataset.id = id; $("#steps").append(e); return e; });
  document.querySelectorAll(".pp").forEach((pp) => { if (pp.id) for (let i = 0; i < 5; i++) pp.append(mk("i")); });

  // ---------- 画像 ----------
  function setImg(img, champ, kind) {
    if (!champ) { if (img.dataset.key) { img.removeAttribute("src"); delete img.dataset.key; delete img.dataset.tried; delete img.dataset.fallback; } return; }
    const want = `${champ.key}|${kind}`;
    if (img.dataset.key === want) return;
    img.dataset.key = want; img.dataset.tried = ""; img.dataset.fallback = "";
    img.dataset.fb = champ.img;
    img.src = kind === "load" ? champ.loading : champ.img;
  }

  // ---------- 描画 ----------
  const PICK_STAT = { locked: "✓ 確定", hover: "仮選択", swapPending: "交換待ち", pass: "", empty: "未選択" };
  const BAN_STAT = { locked: "バン済", hover: "仮選択", pass: "パス", empty: "—", swapPending: "" };
  const nameClass = (n) => (n.length <= 5 ? "pname" : n.length <= 7 ? "pname l2" : "pname l3");
  function renderPick(u, sv) {
    u.el.dataset.state = sv.state; u.el.classList.toggle("active", !!sv.active);
    setText(u.plab, sv.label); setText(u.pnum, sv.label.replace(/\D/g, ""));
    setText(u.prole, sv.roleJa || "");
    const name = sv.champ ? sv.champ.name : "";
    setText(u.pname, name); u.pname.className = nameClass(name);
    setText(u.pplayer, sv.player || "");
    setText(u.pstat, sv.state === "empty" && sv.active ? "選択中…" : PICK_STAT[sv.state]);
    setImg(u.img, sv.champ, "load");
  }
  function renderBan(u, sv) {
    u.el.dataset.state = sv.state; u.el.classList.toggle("active", !!sv.active);
    setText(u.bl, sv.label);
    setText(u.bs, sv.state === "empty" && sv.active ? "選択中" : BAN_STAT[sv.state]);
    setText(u.bn, sv.champ ? sv.champ.name : sv.state === "pass" ? "パス" : "—");
    setImg(u.img, sv.champ, "icon");
  }

  let prev = null, shown = null, finalShownAt = 0, pending = null, pendingTimer = 0;
  let timerBase = { sec: null, at: 0 };
  let lastGroupsKey = "";

  function lockFx(el) {
    el.animate([{ transform: "scale(1.08)", filter: "brightness(2.2)" }, { transform: "scale(1)", filter: "brightness(1)" }], { duration: 280, easing: "cubic-bezier(.2,.8,.2,1)" });
  }
  function swapFx(a, b) {
    const dx = b.offsetLeft - a.offsetLeft;
    a.style.zIndex = b.style.zIndex = 3;
    const o = { duration: 300, easing: "ease-in-out" };
    const done = () => { a.style.zIndex = b.style.zIndex = ""; };
    // 2枚は同時に入れ替わる。すれ違うとき重ならないよう、片方を少し持ち上げ、もう片方を少し縮める
    a.animate([{ transform: `translate(${dx}px, 0)` }, { transform: `translate(${dx / 2}px, -18px)`, offset: 0.5 }, { transform: "translate(0, 0)" }], o).finished.then(done, done);
    b.animate([{ transform: `translate(${-dx}px, 0)` }, { transform: `translate(${-dx / 2}px, 0) scale(.93)`, offset: 0.5 }, { transform: "translate(0, 0)" }], o);
  }
  const keyOf = (sv) => (sv.champ && (sv.state === "locked" || sv.state === "swapPending") ? sv.champ.key : "");

  function buildTimeline(v) {
    const key = v.generation + ":" + v.timeline.map((t) => t.label + t.side).join(",");
    const tl = $("#timeline");
    if (key !== lastGroupsKey) {
      lastGroupsKey = key; tl.replaceChildren();
      const names = { BAN_1: "バン1", PICK_1: "ピック1", BAN_2: "バン2", PICK_2: "ピック2" };
      for (const ph of ["BAN_1", "PICK_1", "BAN_2", "PICK_2"]) {
        const items = v.timeline.filter((t) => t.phase === ph); if (!items.length) continue;
        const g = mk("div", "grp"), gp = mk("div", "gp");
        g.append(mk("div", "gl", names[ph]), gp);
        for (const t of items) { const p = mk("div", `tp ${t.side}`, t.kind === "ban" ? "✕" : t.label); p.dataset.id = String(t.id); gp.append(p); }
        tl.append(g);
      }
    }
    for (const t of v.timeline) { const p = tl.querySelector(`[data-id="${t.id}"]`); if (p) { p.classList.toggle("done", t.state === "done"); p.classList.toggle("active", t.state === "active"); } }
  }

  function apply(v) {
    const sameGen = prev && prev.generation === v.generation;
    const live = v.phase === "LIVE";
    document.body.classList.toggle("live", live); document.documentElement.classList.toggle("live", live); // LIVE は html も透明にして、下のゲーム映像を隠さない
    stage.dataset.phase = v.phase;

    // 上の帯
    for (const s of SIDES) { setK(`name-${s}`, v.teams[s].name); setK(`score-${s}`, String(v.game.seriesScore[s])); setK(`th-name-${s}`, v.teams[s].name); setK(`vs-${s}`, v.teams[s].name); setK(`pl-${s}`, v.teams[s].name); }
    setK("game", `GAME ${v.game.no}`); setK("mode", v.modeLabel); setK("patch", `パッチ ${v.game.patch}`); setK("cpatch", `PATCH ${v.game.patch}`);
    for (const s of SIDES) { const w = $(`#wins-${s}`).children; for (let i = 0; i < w.length; i++) w[i].classList.toggle("f", i < v.game.seriesScore[s]); }
    setText($("#turnarrow"), v.turn ? (v.turn.side === "blue" ? "◀" : "▶") : "");

    // 見出しと進み
    setK("phase", v.phase === "INTRO" ? `ゲーム${v.game.no} ドラフト開始前` : v.phase === "IDLE" ? "ドラフト待機中" : v.phaseJa);
    setK("phasechip", v.phaseJa);
    const idx = STEPS.findIndex(([id]) => id === v.phase);
    stepEls.forEach((e, i) => { e.classList.toggle("on", i === idx); e.classList.toggle("done", idx >= 0 && i < idx); });
    buildTimeline(v);

    // バン・ピック
    for (const s of SIDES) {
      v.bans[s].forEach((sv, i) => renderBan(ui.ban[s][i], sv));
      v.picks[s].forEach((sv, i) => renderPick(ui.pick[s][i], sv));
      setK(`th-sum-${s}`, `ピック確定 ${v.summary.picksLocked[s]}/5 ・ バン ${v.bans[s].filter((b) => b.state === "locked" || b.state === "pass").length}/5`);
      const pips = $(`#pips-${s}`).children;
      for (let i = 0; i < 5; i++) pips[i].classList.toggle("f", i < v.summary.picksLocked[s]);
      setK(`pc-${s}`, `${v.summary.picksLocked[s]}/5`);
      // 背景に大きく出すのは確定済みの最新ピックだけ（仮選択は出さない）
      const locked = v.picks[s].filter((p) => p.champ && (p.state === "locked" || p.state === "swapPending")).sort((a, b) => parseInt(b.label.slice(1)) - parseInt(a.label.slice(1)));
      setImg($(`#bg .art.${s} img`), locked[0] ? locked[0].champ : null, "load");
    }

    // 背景の大きな見出し（確定済みの情報と手番だけ。仮選択は出さない）
    const co = $("#callout");
    co.className = v.turn ? v.turn.side : "";
    if (v.turn) { setText($("#cl1"), v.turn.sideName); setText($("#cl2"), `${v.turn.kind === "ban" ? "バン" : "ピック"}を選択中 ・ ${v.turn.label}`); }
    else if (v.phase === "FINAL") { setText($("#cl1"), "ドラフト終了"); setText($("#cl2"), "最終確認 ・ 全10枠 確定"); }
    else if (v.phase === "LOADING") { setText($("#cl1"), "ゲーム" + v.game.no); setText($("#cl2"), `${v.teams.blue.name} VS ${v.teams.red.name}`); }
    else if (v.phase === "INTRO") { setText($("#cl1"), "ゲーム" + v.game.no); setText($("#cl2"), `${v.teams.blue.name} VS ${v.teams.red.name} ・ まもなくバン開始`); }
    else { setText($("#cl1"), ""); setText($("#cl2"), ""); }
    // 手番
    const turn = $("#turn"), tt = $("#turntext");
    turn.className = "turn" + (v.turn ? " " + v.turn.side : "");
    if (v.turn) {
      const sig = `${v.turn.id}|${v.turn.sideName}`;
      if (tt.dataset.sig !== sig) {
        tt.replaceChildren(); tt.dataset.sig = sig;
        tt.append(mk("span", "sn", `${v.turn.sideName}の手番`), mk("small", "", `${v.turn.kind === "ban" ? "バン" : "ピック"}を選択中 ・ ${v.turn.label}`));
      }
    } else { tt.dataset.sig = ""; tt.replaceChildren(document.createTextNode(v.turnText)); }
    // 締切は本当にあるときだけ出す（無いときは要素ごと隠し、文字も空）
    timerBase = { sec: v.remainingSec, at: performance.now() };
    tickTimer();
    setK("remain", v.summary.bansRemaining === 0 && v.summary.picksRemaining === 0 ? "バン・ピック すべて完了" : `残り バン${v.summary.bansRemaining} ・ ピック${v.summary.picksRemaining}`);

    // 対面（両チームでロールが確認できた枠だけ）
    const mu = $("#matchups"); mu.replaceChildren();
    if (v.phase === "FINAL" || v.phase === "LOADING") {
      for (const r of ROLE_ORDER) {
        const a = v.picks.blue.find((p) => p.role === r && p.champ), b = v.picks.red.find((p) => p.role === r && p.champ);
        if (a && b) { const row = mk("div", "mu"); row.append(mk("span", "l", a.champ.name), mk("b", "", a.roleJa), mk("span", "r", b.champ.name)); mu.append(row); }
      }
    }

    // 演出（同じ generation の差分だけ。ロック 280ms・交換 300ms）
    if (sameGen && v.phase !== "LIVE") {
      for (const s of SIDES) {
        const was = prev.picks[s], now = v.picks[s];
        const changed = [];
        for (let i = 0; i < 5; i++) if (keyOf(was[i]) !== keyOf(now[i])) changed.push(i);
        if (changed.length === 2 && keyOf(was[changed[0]]) && keyOf(was[changed[0]]) === keyOf(now[changed[1]]) && keyOf(was[changed[1]]) === keyOf(now[changed[0]])) swapFx(ui.pick[s][changed[0]].el, ui.pick[s][changed[1]].el);
        else for (const i of changed) if (keyOf(now[i])) lockFx(ui.pick[s][i].el);
        for (let i = 0; i < 5; i++) { const a = prev.bans[s][i].state, b = v.bans[s][i].state; if (a !== b && (b === "locked" || b === "pass")) lockFx(ui.ban[s][i].el); }
      }
    }
    if (v.phase === "FINAL" && (!shown || shown.phase !== "FINAL")) finalShownAt = performance.now();
    prev = v; shown = v;
    stage.dataset.gen = String(v.generation); stage.dataset.rev = String(v.revision);
    window.__draft = { view: v };
  }

  // 最終の全体像は約2.5秒は見せてから次の段へ（サーバーの操作は止めない。表示だけ待つ）
  function onView(v) {
    const holding = shown && shown.phase === "FINAL" && prev && prev.generation === v.generation;
    const next = v.phase === "LOADING" || v.phase === "LIVE";
    const left = holding && next ? v.holdMs - (performance.now() - finalShownAt) : 0;
    if (pending || left > 0) {
      pending = v; clearTimeout(pendingTimer);
      const wait = Math.max(0, shown && shown.phase === "FINAL" ? v.holdMs - (performance.now() - finalShownAt) : 0);
      pendingTimer = setTimeout(() => { const p = pending; pending = null; if (p) apply(p); }, wait);
      return;
    }
    apply(v);
  }

  // ---------- 残り時間（受信時点の秒から数える。締切が無ければ何も出さない） ----------
  function tickTimer() {
    const el = $("#timer"), num = $("#timernum");
    $("#center").classList.toggle("hastimer", timerBase.sec != null);
    if (timerBase.sec == null) { el.classList.remove("on"); setText(num, ""); return; }
    const left = Math.max(0, timerBase.sec - (performance.now() - timerBase.at) / 1000);
    el.classList.add("on"); setText(num, String(Math.ceil(left)));
  }
  setInterval(tickTimer, 100);

  // ---------- 接続 ----------
  let beatAt = performance.now();
  const es = new EventSource("/draft-sse");
  es.onmessage = (e) => { beatAt = performance.now(); try { onView(JSON.parse(e.data)); } catch (err) { console.error(err); } };
  es.addEventListener("hb", () => { beatAt = performance.now(); });
  setInterval(() => { stage.classList.toggle("stale", performance.now() - beatAt > 3000); }, 500);
})();
