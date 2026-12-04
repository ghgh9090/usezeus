/* ZEUS Autopilot — the live paper-trading loop and its UI.
   Prices: Hyperliquid public info API (read-only). Orders: simulated in this browser tab. No keys, no real money. */
(() => {
  const Z = window.ZeusCore, API = "https://api.hyperliquid.xyz/info", KEY = "zeus.autopilot.v1";
  const ALL = ["BTC", "ETH", "SOL", "HYPE"], BAR = Z.TF_MIN * 60e3;
  const post = b => fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) })
    .then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
  const D = { bars: {}, ind: {}, mids: {}, fund: {}, maxLev: {}, lastEval: {}, scan: {}, online: false, lastBars: 0 };
  let acc, run = false, view = "live", rep = null, lastEqPush = 0, lastLogN = -1;

  /* ---------- state ---------- */
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY));
      if (s && s.acc) { acc = s.acc; acc.cfg = { ...Z.DEFAULTS, ...acc.cfg }; run = !!s.run; D.lastEval = s.lastEval || {}; return; }
    } catch (e) {}
    fresh();
  }
  function fresh() {
    acc = Z.newAccount({ balance: num("apBal") || 10000 });
    acc.cfg = { ...acc.cfg, ...readCfg(acc.cfg) };
    D.lastEval = {}; acc.lastTick = 0;
    const t = Date.now();
    Z.say(acc, t, "SYS", `Paper account opened with $${acc.cash.toLocaleString("en-US")}. Real Hyperliquid prices, simulated orders.`);
    Z.say(acc, t, "SYS", `Rules loaded: risk ${acc.cfg.risk}% per trade, max ${acc.cfg.maxPos} positions, x${acc.cfg.levCap} cap, stop for the day at −${acc.cfg.dayLoss}%.`);
  }
  const save = () => { try { if (acc.eq.length > 3000) acc.eq.splice(0, acc.eq.length - 3000); localStorage.setItem(KEY, JSON.stringify({ acc, run, lastEval: D.lastEval })); } catch (e) {} };
  const say = (tag, msg) => Z.say(acc, Date.now(), tag, msg);
  const today = () => new Date().toISOString().slice(0, 10);
  const eqNow = () => Z.equity(acc, D.mids);

  /* ---------- settings ---------- */
  function readCfg(base) {
    const coins = [...document.querySelectorAll("#apCoins .chip.on")].map(b => b.dataset.c);
    return {
      risk: clamp(num("apRiskIn"), .1, 3, base.risk), maxPos: Math.round(clamp(num("apMax"), 1, 4, base.maxPos)),
      levCap: Math.round(clamp(num("apLev"), 1, 20, base.levCap)), dayLoss: clamp(num("apDayL"), .5, 20, base.dayLoss),
      maxLosses: Math.round(clamp(num("apStreak"), 1, 10, base.maxLosses)), coins: coins.length ? coins : base.coins
    };
  }
  function clamp(v, a, b, d) { return isFinite(v) ? Math.max(a, Math.min(b, v)) : d; }
  function writeCfg() {
    $("apRiskIn").value = acc.cfg.risk; $("apMax").value = acc.cfg.maxPos; $("apLev").value = acc.cfg.levCap;
    $("apDayL").value = acc.cfg.dayLoss; $("apStreak").value = acc.cfg.maxLosses; $("apBal").value = acc.cfg.balance;
    $("apCoins").innerHTML = ALL.map(c => `<button class="chip${acc.cfg.coins.includes(c) ? " on" : ""}" data-c="${c}">${c}</button>`).join("") +
      `<span class="mstatus" style="margin:0 0 0 10px">markets the robot may trade</span>`;
  }
  function onCfg() {
    const c = readCfg(acc.cfg), ch = Object.keys(c).filter(k => String(c[k]) !== String(acc.cfg[k]));
    if (!ch.length) return;
    acc.cfg = { ...acc.cfg, ...c };
    say("SYS", `Settings changed: risk ${c.risk}%, max ${c.maxPos} positions, x${c.levCap} cap, daily stop −${c.dayLoss}%, cooldown after ${c.maxLosses} losses, markets ${c.coins.join(" ")}.`);
    save(); render();
  }

  /* ---------- market data ---------- */
  async function refreshMeta() {
    try {
      const [meta, ctxs] = await post({ type: "metaAndAssetCtxs" });
      meta.universe.forEach((u, i) => { if (ALL.includes(u.name)) { D.fund[u.name] = +ctxs[i].funding; D.maxLev[u.name] = u.maxLeverage; if (!D.mids[u.name]) D.mids[u.name] = +ctxs[i].markPx; } });
      D.online = true;
    } catch (e) { D.online = false; }
  }
  async function refreshMids() {
    try { const m = await post({ type: "allMids" }); ALL.forEach(c => { if (m[c]) D.mids[c] = +m[c]; }); D.online = true; }
    catch (e) { D.online = false; }
  }
  async function fetchBars(coin, days) {
    const now = Date.now();
    const r = await post({ type: "candleSnapshot", req: { coin, interval: "15m", startTime: now - days * 864e5, endTime: now } });
    return r.map(k => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c })).filter(b => b.t + BAR <= now);   // closed candles only
  }
  async function refreshBars() {
    for (const c of ALL) {
      try { D.bars[c] = await fetchBars(c, 3.6); D.ind[c] = Z.indicators(D.bars[c]); evaluate(c); } catch (e) {}
    }
    D.lastBars = Date.now();
  }

  /* ---------- the brain ---------- */
  function evaluate(coin) {
    const b = D.bars[coin]; if (!b || b.length < 2) return;
    const i = b.length - 1, sig = Z.signalAt(D.ind[coin], i, acc.cfg, D.fund[coin]);
    D.scan[coin] = sig;
    if (D.lastEval[coin] === b[i].t) return;           // already thought about this candle
    D.lastEval[coin] = b[i].t;
    if (!run || !acc.cfg.coins.includes(coin)) return;
    const now = Date.now(), px = D.mids[coin] || sig.price;
    if (!sig.side) { say("SCAN", `${coin} ${price(sig.price || px)}: ${sig.wait}.`); return; }
    const g = Z.canEnter(acc, coin, now, D.mids);
    if (!g.ok) { say("SKIP", `${coin}: signal (${sig.why}), but ${g.no}.`); return; }
    const pl = Z.plan({ ...sig, price: px }, g.eq, eqNow() - Z.usedMargin(acc), acc.cfg, D.fund[coin], D.maxLev[coin]);
    if (!pl) { say("SKIP", `${coin}: signal, but the safe size is too small or liquidation would sit before the stop.`); return; }
    const pos = Z.open(acc, coin, pl, now, sig.why); pos.atr = sig.atr;
    toast(`⚡ Robot opened ${pl.side > 0 ? "LONG" : "SHORT"} ${coin}`);
    save();
  }
  function tick() {
    const now = Date.now(), mins = acc.lastTick ? Math.min(5, (now - acc.lastTick) / 60e3) : 0;
    acc.lastTick = now;
    for (const pos of [...acc.positions]) {
      const m = D.mids[pos.coin]; if (!m) continue;
      const n = acc.trades.length;
      const atrNow = D.ind[pos.coin] ? D.ind[pos.coin].atr.at(-1) : null;
      Z.manage(acc, pos, m, m, m, now, atrNow, D.fund[pos.coin] || 0, mins);
      if (acc.trades.length > n) { const t = acc.trades.at(-1); toast(`${t.pnl >= 0 ? "✓" : "✕"} ${t.coin} closed ${money(t.pnl, true)}`); }
    }
    if (!acc.day || acc.day.date !== today()) acc.day = { date: today(), start: eqNow() };
    if (now - lastEqPush > 60e3) { acc.eq.push({ t: now, v: eqNow() }); lastEqPush = now; save(); }
    render();
  }

  /* ---------- replay ---------- */
  async function replay() {
    const btn = $("apReplay"); btn.disabled = true; btn.textContent = "Fetching candles…";
    try {
      const bars = {};
      for (const c of acc.cfg.coins) bars[c] = await fetchBars(c, 10);
      btn.textContent = "Replaying…";
      const t0 = Date.now() - 7 * 864e5;
      const r = Z.replay(bars, { ...acc.cfg }, D.fund, D.maxLev, t0), st = Z.stats(r);
      rep = { acc: r, st, start: acc.cfg.balance };
      setView("replay");
      const end = r.eq.length ? r.eq.at(-1).v : acc.cfg.balance;
      $("apRepTxt").innerHTML = `Replay of the last 7 days on real 15m candles, same rules, $${acc.cfg.balance.toLocaleString("en-US")} start: ` +
        `<b style="color:${end >= acc.cfg.balance ? "var(--green)" : "var(--red)"}">${money(end - acc.cfg.balance, true)}</b> · ${st.n} trades · ` +
        `${(st.winRate * 100).toFixed(0)}% wins · profit factor ${isFinite(st.pf) ? st.pf.toFixed(2) : "∞"} · max drawdown ${(st.maxDD * 100).toFixed(1)}%. ` +
        `A replay is not a promise: one week is a small sample.`;
    } catch (e) { toast("Replay needs a connection to Hyperliquid"); }
    btn.disabled = false; btn.textContent = "↺ Replay last 7 days";
  }
  function setView(v) {
    view = v; document.querySelectorAll("#apView button").forEach(b => b.classList.toggle("on", b.dataset.v === v));
    $("apCurveT").textContent = v === "live" ? "live paper account" : "replay · last 7 days";
    render(true);
  }

  /* ---------- render ---------- */
  const fmtT = t => { const d = new Date(t); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const money = (v, sign) => { const a = Math.abs(v) < .005 ? 0 : v, d = Math.abs(a) >= 1000 ? 0 : 2;
    return (a < 0 ? "−$" : sign && a > 0 ? "+$" : "$") + Math.abs(a).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }); };
  const col = v => v > 0 ? "var(--green)" : v < 0 ? "var(--red)" : "var(--text)";
  const esc = s => String(s).replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  function render(force) {
    const eq = eqNow(), bal = acc.cfg.balance, now = Date.now();
    // status
    const halted = acc.haltedDay === today(), cool = now < acc.pauseUntil;
    const st = !run ? ["", "PAUSED"] : halted ? ["halt", "HALTED · DAILY LIMIT"] : cool ? ["cool", "COOLDOWN"] : ["run", D.online ? "RUNNING" : "RECONNECTING"];
    $("apPill").className = "pill " + st[0]; $("apPillT").textContent = st[1];
    $("apStart").textContent = run ? "❚❚ Pause robot" : "▶ Start robot";
    $("apStart").classList.toggle("solid", !run);
    // kpis
    $("apEq").textContent = money(eq); $("apEq").style.color = col(eq - bal);
    const day = acc.day && acc.day.date === today() ? eq - acc.day.start : 0;
    $("apDay").textContent = money(day, true); $("apDay").style.color = col(day);
    $("apDayS").textContent = acc.day ? pctS(day / acc.day.start) + " · limit −" + acc.cfg.dayLoss + "%" : "UTC day";
    $("apTot").textContent = money(eq - bal, true); $("apTot").style.color = col(eq - bal); $("apTotS").textContent = pctS((eq - bal) / bal) + " since reset";
    const tr = acc.trades, w = tr.filter(t => t.pnl > 0).length;
    $("apWr").textContent = tr.length ? (w / tr.length * 100).toFixed(0) + "%" : "—"; $("apWrS").textContent = `${w} of ${tr.length} closed`;
    const avgR = tr.length ? tr.reduce((a, t) => a + t.R, 0) / tr.length : 0;
    $("apAvg").textContent = tr.length ? (avgR >= 0 ? "+" : "−") + Math.abs(avgR).toFixed(2) + "R" : "—"; $("apAvg").style.color = col(avgR);
    const risk = acc.positions.reduce((a, p) => a + Math.max(0, p.side * (p.entry - p.stop) * p.qty), 0);
    $("apRisk").textContent = money(risk); $("apRiskS").textContent = (risk / eq * 100).toFixed(2) + "% of equity";
    $("apClock").textContent = new Date().toISOString().slice(11, 19) + " UTC";
    // mind
    if (acc.log.length !== lastLogN || force) {
      const fresh = lastLogN < 0 ? 0 : Math.max(0, acc.log.length - lastLogN);
      lastLogN = acc.log.length;
      $("apLog").innerHTML = acc.log.slice(-120).reverse().map((l, i) =>
        `<div class="ln${i < fresh ? " new" : ""}"><span class="tm">${fmtT(l.t)}</span><span class="tg ${l.tag}">${l.tag}</span><span class="msg">${esc(l.msg)}${i === 0 && run ? '<span class="caret"></span>' : ""}</span></div>`).join("");
    }
    // scanner
    $("apScan").innerHTML = ALL.map(c => {
      const s = D.scan[c], m = D.mids[c], on = acc.cfg.coins.includes(c);
      if (!s) return `<tr><td>${c}</td><td>${m ? price(m) : "—"}</td><td colspan="4" class="why">loading candles…</td></tr>`;
      const trend = s.trend > 0 ? `<span style="color:var(--green)">▲ up</span>` : s.trend < 0 ? `<span style="color:var(--red)">▼ down</span>` : `<span style="color:var(--dim)">— flat</span>`;
      const lvl = s.trend > 0 ? s.hh : s.ll, dist = lvl && m ? Math.abs(lvl - m) / m : null;
      const near = dist != null ? Math.max(0, 1 - dist / .03) : 0;
      const inPos = acc.positions.find(p => p.coin === c);
      const state = !on ? `<span style="color:var(--dim)">off</span>` : inPos ? `<span class="tag ${inPos.side > 0 ? "l" : "s"}">IN ${inPos.side > 0 ? "LONG" : "SHORT"}</span>`
        : s.side ? `<span style="color:var(--acc)">signal</span>` : `<span class="why">${s.trend ? `breakout ${(dist * 100).toFixed(2)}% away` : "waiting"}</span><div class="scan-bar"><i style="width:${(near * 100).toFixed(0)}%"></i></div>`;
      const atrP = s.atrPct ? (s.atrPct * 100).toFixed(2) + "%" : "—";
      const f = D.fund[c]; return `<tr><td>${c}</td><td>${price(m || s.price)}</td><td>${trend}</td><td>ATR ${atrP}</td><td style="color:${f > 0 ? "var(--green)" : f < 0 ? "var(--red)" : "inherit"}">${f != null ? (f * 100).toFixed(4) + "%" : "—"}</td><td>${state}</td></tr>`;
    }).join("");
    $("apScanT").textContent = D.online ? (D.lastBars ? "candles " + fmtT(D.lastBars) : "connecting…") : "offline";
    // positions
    $("apPosN").textContent = `${acc.positions.length} / ${acc.cfg.maxPos}`;
    $("apPos").innerHTML = acc.positions.length ? acc.positions.map(p => {
      const m = D.mids[p.coin] || p.last, u = p.side * (m - p.entry) * p.qty + p.pnl, r = u / p.risk;
      return `<tr><td>${p.coin} <span class="tag ${p.side > 0 ? "l" : "s"}">${p.side > 0 ? "LONG" : "SHORT"}</span></td><td>${money(p.qty * p.entry)} <span style="color:var(--dim)">x${p.lev}</span></td>
        <td>${price(p.entry)} → ${price(m)}</td><td>${price(p.stop)}${p.be ? ' <span style="color:var(--green)">BE</span>' : ""}</td>
        <td style="color:${col(u)}">${money(u, true)}</td><td style="color:${col(r)}">${r >= 0 ? "+" : "−"}${Math.abs(r).toFixed(2)}R</td></tr>`;
    }).join("") : `<tr><td colspan="6" class="empty">${run ? "No position. The robot is waiting for its setup, and that is the job." : "Robot paused. Press Start."}</td></tr>`;
    // trades + curve
    const src = view === "replay" && rep ? rep.acc : acc;
    const list = src.trades.slice().reverse();
    $("apTrN").textContent = src.trades.length + (view === "replay" ? " in replay" : "");
    $("apTr").innerHTML = list.length ? list.slice(0, 40).map(t => `<tr><td style="color:var(--dim)">${(d => `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${fmtT(t.closeT)}`)(new Date(t.closeT))}</td>
      <td>${t.coin} <span class="tag ${t.side > 0 ? "l" : "s"}">${t.side > 0 ? "L" : "S"}</span></td><td>${price(t.entry)} → ${price(t.exit)}</td>
      <td style="color:${col(t.pnl)}">${money(t.pnl, true)}</td><td style="color:${col(t.R)}">${t.R >= 0 ? "+" : "−"}${Math.abs(t.R).toFixed(2)}R</td><td class="why">${t.why}</td></tr>`).join("")
      : `<tr><td colspan="6" class="empty">No closed trades yet.</td></tr>`;
    drawCurve(view === "replay" && rep ? rep.acc.eq : acc.eq.concat([{ t: now, v: eq }]), view === "replay" && rep ? rep.start : bal);
  }

  function drawCurve(pts, start) {
    const cv = $("apCurve"), dpr = Math.max(2, devicePixelRatio || 1), W = cv.clientWidth, H = cv.clientHeight;
    if (!W) return;
    if (cv.width !== W * dpr) { cv.width = W * dpr; cv.height = H * dpr; }
    const x = cv.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, H);
    x.font = "11px 'JetBrains Mono', monospace";
    if (pts.length < 2) { x.fillStyle = "rgba(139,143,151,.7)"; x.fillText("The curve draws itself as the robot runs.", 16, H / 2); return; }
    const vs = pts.map(p => p.v), lo = Math.min(start, ...vs), hi = Math.max(start, ...vs), pad = (hi - lo) * .15 || start * .002;
    const t0 = pts[0].t, t1 = pts.at(-1).t || t0 + 1, L = 8, R = W - 112;
    const X = t => L + (R - L) * (t - t0) / Math.max(1, t1 - t0), Y = v => 12 + (H - 34) * (1 - (v - lo + pad) / (hi - lo + 2 * pad));
    // start line
    x.setLineDash([3, 5]); x.strokeStyle = "rgba(255,255,255,.18)"; x.beginPath(); x.moveTo(L, Y(start)); x.lineTo(R, Y(start)); x.stroke(); x.setLineDash([]);
    x.fillStyle = "rgba(139,143,151,.8)"; x.fillText("start " + money(start), R + 8, Y(start) + 4);
    const end = vs.at(-1), up = end >= start, c = up ? "95,212,154" : "255,90,78";
    // fill
    const g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, `rgba(${c},.18)`); g.addColorStop(1, `rgba(${c},0)`);
    x.beginPath(); pts.forEach((p, i) => i ? x.lineTo(X(p.t), Y(p.v)) : x.moveTo(X(p.t), Y(p.v)));
    x.lineTo(X(t1), Y(start)); x.lineTo(X(t0), Y(start)); x.closePath(); x.fillStyle = g; x.fill();
    // line
    x.shadowColor = `rgba(${c},.8)`; x.shadowBlur = 10; x.strokeStyle = `rgb(${c})`; x.lineWidth = 1.6; x.lineJoin = "round";
    x.beginPath(); pts.forEach((p, i) => i ? x.lineTo(X(p.t), Y(p.v)) : x.moveTo(X(p.t), Y(p.v))); x.stroke(); x.shadowBlur = 0;
    // trade marks (replay/live)
    const src = view === "replay" && rep ? rep.acc.trades : acc.trades;
    src.forEach(t => {
      if (t.closeT < t0 || t.closeT > t1) return;
      const i = pts.findIndex(p => p.t >= t.closeT), p = pts[i < 0 ? pts.length - 1 : i];
      x.fillStyle = t.pnl >= 0 ? "#5fd49a" : "#ff5a4e"; x.beginPath(); x.arc(X(p.t), Y(p.v), 2.4, 0, 7); x.fill();
    });
    // now dot + label
    const ex = X(t1), ey = Y(end);
    x.fillStyle = "#fff"; x.beginPath(); x.arc(ex, ey, 3, 0, 7); x.fill();
    x.fillStyle = `rgb(${c})`; x.fillText(money(end), R + 8, Math.max(12, Math.min(H - 6, ey + 4 + (Math.abs(ey - Y(start)) < 14 ? (ey < Y(start) ? -10 : 10) : 0))));
  }

  /* ---------- controls ---------- */
  function wire() {
    $("apStart").onclick = () => {
      run = !run;
      say("SYS", run ? "Robot started. Scanning on every closed 15m candle. Stops are watched every 5 seconds." : "Robot paused. No new entries. Open positions keep their stops and targets.");
      if (run) { D.lastEval = {}; ALL.forEach(evaluate); }
      save(); render();
    };
    $("apReplay").onclick = replay;
    $("apFlat").onclick = () => {
      if (!acc.positions.length) return toast("No open positions");
      [...acc.positions].forEach(p => Z.fill(acc, p, p.qty, (D.mids[p.coin] || p.last) * (1 - p.side * Z.SLIP), Z.FEE.taker, Date.now(), "closed by you"));
      save(); render();
    };
    $("apReset").onclick = () => {
      if (!confirm("Reset the paper account? Trades and history will be cleared.")) return;
      const was = run; acc.cfg.balance = clamp(num("apBal"), 100, 1e8, 10000);
      const cfg = readCfg(acc.cfg); fresh(); acc.cfg = { ...acc.cfg, ...cfg, balance: acc.cash }; run = was; rep = null;
      setView("live"); save(); render(true);
    };
    document.querySelectorAll("#apView button").forEach(b => b.onclick = () => {
      if (b.dataset.v === "replay" && !rep) return replay();
      setView(b.dataset.v);
    });
    ["apRiskIn", "apMax", "apLev", "apDayL", "apStreak"].forEach(id => $(id).addEventListener("change", onCfg));
    $("apCoins").addEventListener("click", e => { const b = e.target.closest(".chip"); if (!b) return; b.classList.toggle("on"); onCfg(); });
    addEventListener("resize", () => render(true));
  }

  /* ---------- boot ---------- */
  load(); writeCfg(); wire(); render(true);
  (async () => {
    await refreshMeta(); await refreshMids(); await refreshBars(); tick();
    setInterval(async () => { await refreshMids(); tick(); }, 5000);
    setInterval(refreshBars, 60e3);
    setInterval(refreshMeta, 120e3);
  })();
})();
