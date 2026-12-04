/* ZEUS Autopilot — core engine (pure logic, no DOM).
   Paper trading only: prices are real (Hyperliquid), orders are simulated.

   Strategy, in plain words:
     1. Trade only with the trend: EMA50 above EMA200 = longs only, below = shorts only.
     2. Enter on a breakout: a 15m candle closes beyond the high/low of the previous 20 candles.
     3. Skip markets that are dead (ATR < 0.15%) or wild (ATR > 3%), and skip when funding is expensive.
     4. Stop = 2 × ATR. Risk a fixed % of equity, counting fees and slippage inside that risk.
     5. TP1 at 1R closes 50% and moves the stop to breakeven. TP2 at 2.5R closes 30%.
        The last 20% rides with a trailing stop 2 × ATR behind the best price.
   Guardrails (the "cold mind"):
     daily loss limit halts trading for the day, a losing streak triggers a cooldown,
     max open positions, one position per coin, never add to a loser.
*/
(function (root) {
  const FEE = { taker: 0.00045, maker: 0.00015 };
  const SLIP = 0.0002;                       // assumed slippage on market orders
  const TF_MIN = 15;

  const DEFAULTS = {
    balance: 10000, risk: 0.5, maxPos: 3, levCap: 5, dayLoss: 3, maxLosses: 3, cooldownMin: 90,
    coins: ["BTC", "ETH", "SOL", "HYPE"],
    atrMult: 3, tp1R: 1.5, tp1Frac: .5, tp2R: 3, tp2Frac: .3, trailAtr: 3,
    breakoutN: 48, minAtrPct: .0015, maxAtrPct: .03, maxFundingAgainst: .00005   // 0.005%/h
  };

  /* ---------- indicators ---------- */
  function ema(v, n) { const k = 2 / (n + 1), o = new Array(v.length); let e = v[0]; for (let i = 0; i < v.length; i++) { e = i ? v[i] * k + e * (1 - k) : v[0]; o[i] = e; } return o; }
  function atr(b, n) {
    const o = new Array(b.length); let a = b[0].h - b[0].l;
    for (let i = 0; i < b.length; i++) {
      const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
      a = i ? (a * (n - 1) + tr) / n : tr; o[i] = a;
    }
    return o;
  }
  function indicators(bars) {
    const c = bars.map(b => b.c);
    return { bars, e50: ema(c, 50), e200: ema(c, 200), atr: atr(bars, 14) };
  }

  /* ---------- signal at a closed bar i ---------- */
  function signalAt(ind, i, cfg, funding) {
    const { bars, e50, e200, atr: A } = ind, n = cfg.breakoutN;
    if (i < 210) return { wait: "warming up indicators" };
    const c = bars[i].c, a = A[i], atrPct = a / c;
    let hh = -Infinity, ll = Infinity;
    for (let j = i - n; j < i; j++) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); }
    const up = c > e200[i] && e50[i] > e200[i], dn = c < e200[i] && e50[i] < e200[i];
    const ctx = { price: c, atr: a, atrPct, hh, ll, trend: up ? 1 : dn ? -1 : 0, e50: e50[i], e200: e200[i] };
    if (atrPct < cfg.minAtrPct) return { ...ctx, wait: `market too quiet (ATR ${(atrPct * 100).toFixed(2)}%)` };
    if (atrPct > cfg.maxAtrPct) return { ...ctx, wait: `market too wild (ATR ${(atrPct * 100).toFixed(2)}%)` };
    if (!up && !dn) return { ...ctx, wait: "no clear trend (EMAs tangled)" };
    const side = up ? 1 : -1;
    const level = up ? hh : ll;
    if (side * (c - level) <= 0) return { ...ctx, wait: `${up ? "uptrend" : "downtrend"}, waiting for a close ${up ? "above" : "below"} ${level.toPrecision(6)} (${(Math.abs(level - c) / c * 100).toFixed(2)}% away)` };
    const fAgainst = side * (funding || 0);
    if (fAgainst > cfg.maxFundingAgainst) return { ...ctx, wait: `breakout, but funding ${(funding * 100).toFixed(4)}%/h is too expensive for a ${up ? "long" : "short"}` };
    return { ...ctx, side, level, why: `${up ? "uptrend" : "downtrend"} + close ${up ? "above" : "below"} the ${n}-bar ${up ? "high" : "low"} ${level.toPrecision(6)}` };
  }

  /* ---------- sizing: the calculator, now as the robot's risk brain ---------- */
  function plan(sig, eq, freeMargin, cfg, funding, maxLev) {
    const side = sig.side, entry = sig.price * (1 + side * SLIP);
    const stop = entry - side * cfg.atrMult * sig.atr;
    const dist = Math.abs(entry - stop) / entry;
    const riskUsd = eq * cfg.risk / 100;
    const lossFrac = dist + FEE.taker + FEE.taker * (stop / entry) + SLIP + Math.max(0, side * (funding || 0) * 8);
    let N = riskUsd / lossFrac;
    const lev = Math.max(1, Math.min(cfg.levCap, maxLev || 50));
    if (N / lev > freeMargin) N = freeMargin * lev * .98;
    if (N < 10) return null;                                            // Hyperliquid minimum order ~$10
    const l = 1 / (2 * (maxLev || 50));
    const liq = entry - side * entry * (1 / lev - l) / (1 - l * side);
    if (side > 0 ? liq >= stop : liq <= stop) return null;
    const R = Math.abs(entry - stop);
    return {
      side, entry, stop, qty: N / entry, notional: N, lev, margin: N / lev, liq, riskUsd: N * lossFrac, R,
      tps: [{ p: entry + side * cfg.tp1R * R, frac: cfg.tp1Frac }, { p: entry + side * cfg.tp2R * R, frac: cfg.tp2Frac }],
    };
  }

  /* ---------- the paper account ---------- */
  function newAccount(cfg) {
    return { cfg: { ...DEFAULTS, ...(cfg || {}) }, cash: (cfg && cfg.balance) || DEFAULTS.balance, positions: [], trades: [], log: [],
             eq: [], lossStreak: 0, pauseUntil: 0, day: null, haltedDay: null, seq: 0 };
  }
  function equity(acc, px) {
    let u = 0; acc.positions.forEach(p => { const m = px[p.coin] ?? p.last; u += p.side * (m - p.entry) * p.qty; });
    return acc.cash + u;
  }
  function usedMargin(acc) { return acc.positions.reduce((a, p) => a + p.qty * p.entry / p.lev, 0); }
  function say(acc, t, tag, msg) { acc.log.push({ t, tag, msg }); if (acc.log.length > 400) acc.log.splice(0, acc.log.length - 400); }

  function open(acc, coin, pl, t, why) {
    const fee = pl.notional * FEE.taker;
    acc.cash -= fee;
    const pos = { id: ++acc.seq, coin, side: pl.side, entry: pl.entry, qty0: pl.qty, qty: pl.qty, stop: pl.stop, stop0: pl.stop, lev: pl.lev,
                  liq: pl.liq, R: pl.R, risk: pl.riskUsd, tps: pl.tps.map(x => ({ ...x, done: false })), best: pl.entry, last: pl.entry,
                  atr: null, openT: t, pnl: -fee, fees: fee, funding: 0, be: false, why };
    acc.positions.push(pos);
    say(acc, t, pl.side > 0 ? "LONG" : "SHORT",
      `${coin}: ${why}. Size ${pl.qty.toPrecision(4)} ${coin} ($${pl.notional.toFixed(0)}, x${pl.lev}), risk $${pl.riskUsd.toFixed(2)}, stop ${pl.stop.toPrecision(6)}, TP1 ${pl.tps[0].p.toPrecision(6)}.`);
    return pos;
  }
  function fill(acc, pos, q, price, feeRate, t, why) {
    q = Math.min(q, pos.qty); if (q <= 0) return;
    const fee = q * price * feeRate, pnl = pos.side * (price - pos.entry) * q - fee;
    acc.cash += pnl; pos.qty -= q; pos.pnl += pnl; pos.fees += fee;
    if (pos.qty <= pos.qty0 * 1e-9) {
      pos.qty = 0;
      acc.positions = acc.positions.filter(p => p !== pos);
      const tr = { coin: pos.coin, side: pos.side, entry: pos.entry, exit: price, pnl: pos.pnl, R: pos.pnl / pos.risk, openT: pos.openT, closeT: t, why };
      acc.trades.push(tr);
      acc.lossStreak = tr.pnl < 0 ? acc.lossStreak + 1 : 0;
      say(acc, t, tr.pnl >= 0 ? "WIN" : "LOSS", `${pos.coin} closed (${why}). ${tr.pnl >= 0 ? "+" : "−"}$${Math.abs(tr.pnl).toFixed(2)} (${tr.R >= 0 ? "+" : ""}${tr.R.toFixed(2)}R).`);
      if (acc.lossStreak >= acc.cfg.maxLosses) {
        acc.pauseUntil = t + acc.cfg.cooldownMin * 60e3;
        say(acc, t, "COOL", `${acc.lossStreak} losses in a row. Pausing new entries for ${acc.cfg.cooldownMin} min. No revenge trading.`);
        acc.lossStreak = 0;
      }
    } else {
      say(acc, t, "TP", `${pos.coin}: ${why} at ${price.toPrecision(6)}, +$${pnl.toFixed(2)}.`);
    }
  }
  // manage one position against a price range [lo, hi] (a candle, or a single tick lo = hi)
  function manage(acc, pos, hi, lo, close, t, atrNow, fundingPerHour, minutes) {
    const s = pos.side;
    if (atrNow) pos.atr = atrNow;
    if (fundingPerHour && minutes) { const f = s * fundingPerHour * pos.qty * close * minutes / 60; acc.cash -= f; pos.pnl -= f; pos.funding += f; }
    // stop first (conservative)
    if ((s > 0 && lo <= pos.stop) || (s < 0 && hi >= pos.stop)) {
      const px = pos.stop * (1 - s * SLIP);
      fill(acc, pos, pos.qty, px, FEE.taker, t, pos.be ? (pos.tps[1].done ? "trailing stop" : "breakeven stop") : "stop loss");
      return;
    }
    pos.tps.forEach((tp, i) => {
      if (tp.done || pos.qty <= 0) return;
      if ((s > 0 && hi >= tp.p) || (s < 0 && lo <= tp.p)) {
        tp.done = true;
        fill(acc, pos, pos.qty0 * tp.frac, tp.p, FEE.maker, t, `TP${i + 1}`);
        if (i === 0 && pos.qty > 0) { pos.stop = pos.entry * (1 + s * 2 * FEE.taker); pos.be = true; say(acc, t, "BE", `${pos.coin}: stop moved to breakeven. This trade can no longer lose.`); }
      }
    });
    if (pos.qty <= 0) return;
    pos.best = s > 0 ? Math.max(pos.best, hi) : Math.min(pos.best, lo);
    pos.last = close;
    if (pos.tps[1].done && pos.atr) {
      const trail = pos.best - s * acc.cfg.trailAtr * pos.atr;
      if (s * (trail - pos.stop) > 0) pos.stop = trail;
    }
  }
  // guardrails before any new entry
  function canEnter(acc, coin, t, px) {
    const eq = equity(acc, px), d = new Date(t).toISOString().slice(0, 10);
    if (!acc.day || acc.day.date !== d) acc.day = { date: d, start: eq };
    if (acc.haltedDay === d) return { no: "halted for today (daily loss limit)" };
    if ((eq - acc.day.start) / acc.day.start * 100 <= -acc.cfg.dayLoss) {
      acc.haltedDay = d; say(acc, t, "HALT", `Down ${acc.cfg.dayLoss}% today. Trading halted until tomorrow (UTC). Capital first.`);
      return { no: "halted for today (daily loss limit)" };
    }
    if (t < acc.pauseUntil) return { no: `cooling down after a losing streak (${Math.ceil((acc.pauseUntil - t) / 60e3)} min left)` };
    if (acc.positions.some(p => p.coin === coin)) return { no: "already in a trade" };
    if (acc.positions.length >= acc.cfg.maxPos) return { no: `max ${acc.cfg.maxPos} open positions` };
    return { ok: true, eq };
  }

  /* ---------- replay (backtest) over real candles ---------- */
  function replay(barsByCoin, cfg, funding, maxLev, fromT) {
    const acc = newAccount(cfg);
    const inds = {}; Object.entries(barsByCoin).forEach(([c, b]) => { inds[c] = indicators(b); });
    const times = [...new Set(Object.values(barsByCoin).flatMap(b => b.map(x => x.t)))].sort((a, b) => a - b);
    const idx = {}; Object.entries(barsByCoin).forEach(([c, b]) => { idx[c] = new Map(b.map((x, i) => [x.t, i])); });
    const px = {};
    for (const t of times) {
      if (t < fromT) { Object.keys(barsByCoin).forEach(c => { const i = idx[c].get(t); if (i !== undefined) px[c] = barsByCoin[c][i].c; }); continue; }
      const closeT = t + TF_MIN * 60e3;
      // 1) manage open positions on this bar
      for (const pos of [...acc.positions]) {
        const i = idx[pos.coin].get(t); if (i === undefined) continue;
        const b = barsByCoin[pos.coin][i];
        manage(acc, pos, b.h, b.l, b.c, closeT, inds[pos.coin].atr[i], funding[pos.coin] || 0, TF_MIN);
      }
      // 2) new signals at the bar close
      for (const c of Object.keys(barsByCoin)) {
        const i = idx[c].get(t); if (i === undefined) continue;
        px[c] = barsByCoin[c][i].c;
        const sig = signalAt(inds[c], i, acc.cfg, funding[c]);
        if (!sig.side) continue;
        const g = canEnter(acc, c, closeT, px); if (!g.ok) continue;
        const pl = plan(sig, g.eq, equity(acc, px) - usedMargin(acc), acc.cfg, funding[c], maxLev[c]);
        if (pl) { const pos = open(acc, c, pl, closeT, sig.why); pos.atr = sig.atr; }
      }
      acc.eq.push({ t: closeT, v: equity(acc, px) });
    }
    return acc;
  }

  function stats(acc) {
    const tr = acc.trades, wins = tr.filter(x => x.pnl > 0), loss = tr.filter(x => x.pnl <= 0);
    const gw = wins.reduce((a, x) => a + x.pnl, 0), gl = -loss.reduce((a, x) => a + x.pnl, 0);
    let peak = -Infinity, dd = 0; acc.eq.forEach(p => { peak = Math.max(peak, p.v); dd = Math.max(dd, 1 - p.v / peak); });
    return { n: tr.length, wins: wins.length, winRate: tr.length ? wins.length / tr.length : 0, pf: gl ? gw / gl : (gw ? Infinity : 0),
             avgR: tr.length ? tr.reduce((a, x) => a + x.R, 0) / tr.length : 0, maxDD: dd, pnl: tr.reduce((a, x) => a + x.pnl, 0) };
  }

  root.ZeusCore = { FEE, SLIP, TF_MIN, DEFAULTS, ema, atr, indicators, signalAt, plan, newAccount, equity, usedMargin, open, fill, manage, canEnter, replay, stats, say };
})(typeof window !== "undefined" ? window : globalThis);
