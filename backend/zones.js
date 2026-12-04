// zones.js: the logic behind the Zones tab. No network and no files in here, so it can be tested on its own.
//
// YOU mark a zone (direction, top, bottom). The software watches the 5-minute candles and walks it through:
//   WAITING -> TOUCHED (first touch of the zone) -> MSS (5m close beyond the last 5m swing) -> ENTRY (retest of the broken level)
// A zone is used once ("fresh only"). It can also end as CANCELLED (a 5m candle closed through it),
// NO_SETUP (no MSS within 6 hours of the touch), MISSED (no retest within 1 hour of the MSS), EXPIRED (30 days) or REMOVED (you deleted it).
//
// At ENTRY it gives: entry = the broken swing level, stop = beyond the highest high / lowest low since the touch
// (and beyond the zone edge) plus a small pad, target = the next untaken liquidity level 2R to 12R away
// (or your own target if you typed one, or 3R if no level is found). It then follows the trade to target or stop.

const D = 86400000;

const DEFAULTS = {
  maxAgeDays: 30,
  mssWindowMs: 6 * 3600000,      // MSS must come within 6 hours of the first touch
  entryWindowMs: 60 * 60000,     // retest entry must come within 1 hour of the MSS
  swingBackMs: 30 * 60000,       // the broken swing may be formed up to 30 minutes before the touch
  stopPadATR5: 0.5,              // stop pad = 0.5 x ATR of the 5m candles
  minR: 2, maxR: 12, fallbackR: 3,
  maxHold5m: 1440,               // 5 days of 5m candles
  levelMaxAgeDays: 30,
};

const FINAL = new Set(["ENTRY", "CANCELLED", "EXPIRED", "NO_SETUP", "MISSED", "REMOVED"]);

function atrAt(c, k, p = 14) {
  if (k < p) return null;
  let sum = 0;
  for (let i = k - p + 1; i <= k; i++) {
    sum += Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
  }
  return sum / p;
}

// latest swing (2 candles each side) that was already confirmed before candle k opened and formed after minTs
function lastConfirmedSwing(c, k, type, minTs) {
  for (let m = k - 3; m >= 2; m--) {
    if (c[m].ts < minTs) return null;
    if (type === "LOW") {
      if (c[m].low < c[m - 1].low && c[m].low < c[m - 2].low && c[m].low <= c[m + 1].low && c[m].low <= c[m + 2].low) return { idx: m, price: c[m].low };
    } else {
      if (c[m].high > c[m - 1].high && c[m].high > c[m - 2].high && c[m].high >= c[m + 1].high && c[m].high >= c[m + 2].high) return { idx: m, price: c[m].high };
    }
  }
  return null;
}

// ───────── move one zone forward through new candles ─────────
// candles: closed 5m candles in time order {ts, end, open, high, low, close}
// ctx.levels: liquidity levels [{price, side:"HIGH"|"LOW", tag}] used only when an entry forms
// Returns the list of NEW events. The zone object is updated in place.
function advanceZone(z, candles, ctx = {}, cfg = DEFAULTS) {
  const events = [];
  const sell = z.dir === "SELL";
  z.events = z.events || [];
  const ev = (type, c, extra = {}) => { const e = { type, ts: c.end, ...extra }; z.events.push(e); events.push(e); return e; };

  for (let k = 0; k < candles.length; k++) {
    const c = candles[k];
    if (FINAL.has(z.state)) break;
    if (z.lastTs !== undefined && c.ts <= z.lastTs) continue;       // already processed
    if (c.ts < z.createdTs) continue;                                // before the zone existed
    z.lastTs = c.ts;

    if (c.end - z.createdTs > cfg.maxAgeDays * D) { z.state = "EXPIRED"; ev("EXPIRED", c); break; }
    const through = sell ? c.close > z.top : c.close < z.bottom;
    const touches = sell ? c.high >= z.bottom : c.low <= z.top;

    if (z.state === "WAITING") {
      if (!touches) continue;
      if (through) { z.state = "CANCELLED"; ev("CANCELLED", c, { text: "price closed through the zone on the first touch" }); break; }
      z.state = "TOUCHED"; z.touchTs = c.ts;
      ev("TOUCH", c, { price: sell ? c.high : c.low });
    }

    if (z.state === "TOUCHED") {
      if (c.end - z.touchTs > cfg.mssWindowMs) { z.state = "NO_SETUP"; ev("NO_SETUP", c, { text: "no 5m MSS within 6 hours of the touch" }); break; }
      if (through) { z.state = "CANCELLED"; ev("CANCELLED", c, { text: "a 5m candle closed through the zone" }); break; }
      const sw = lastConfirmedSwing(candles, k, sell ? "LOW" : "HIGH", z.touchTs - cfg.swingBackMs);
      if (sw && (sell ? c.close < sw.price : c.close > sw.price)) {
        z.state = "MSS"; z.broken = sw.price; z.mssTs = c.ts;
        ev("MSS", c, { level: sw.price });
      }
      continue;
    }

    if (z.state === "MSS") {
      if (c.ts - z.mssTs > cfg.entryWindowMs) { z.state = "MISSED"; ev("MISSED", c, { text: "no retest of the broken level within 1 hour" }); break; }
      if (through) { z.state = "CANCELLED"; ev("CANCELLED", c, { text: "a 5m candle closed through the zone" }); break; }
      if (!(sell ? c.high >= z.broken : c.low <= z.broken)) continue;

      const entry = z.broken;
      let ext = sell ? -Infinity : Infinity;
      for (let q = 0; q <= k; q++) {
        if (candles[q].ts < z.touchTs) continue;
        ext = sell ? Math.max(ext, candles[q].high) : Math.min(ext, candles[q].low);
      }
      const pad = cfg.stopPadATR5 * (atrAt(candles, k) || 0);
      const stop = sell ? Math.max(ext, z.top) + pad : Math.min(ext, z.bottom) - pad;
      const risk = Math.abs(entry - stop);
      if (!(risk > 0) || (sell ? stop <= entry : stop >= entry)) { z.state = "CANCELLED"; ev("CANCELLED", c, { text: "stop would sit on the wrong side of the entry" }); break; }

      let target = null, targetTag = null;
      if (z.target && (sell ? z.target < entry : z.target > entry)) { target = z.target; targetTag = "your target"; }
      else {
        const cands = (ctx.levels || [])
          .filter(L => (sell ? L.side === "LOW" : L.side === "HIGH"))
          .map(L => ({ ...L, dist: sell ? entry - L.price : L.price - entry }))
          .filter(L => L.dist >= cfg.minR * risk && L.dist <= cfg.maxR * risk)
          .sort((a, b) => a.dist - b.dist);
        if (cands.length) { target = cands[0].price; targetTag = cands[0].tag; }
      }
      if (target === null) { target = sell ? entry - cfg.fallbackR * risk : entry + cfg.fallbackR * risk; targetTag = `${cfg.fallbackR}R (no level found)`; }

      z.trade = { entry, stop, target, risk, plannedR: Math.abs(target - entry) / risk, targetTag, ts: c.end, lastTs: c.ts, status: "OPEN" };
      z.state = "ENTRY";
      ev("ENTRY", c, { entry, stop, target, plannedR: z.trade.plannedR, targetTag });
      break;
    }
  }
  return events;
}

// ───────── follow an open trade to its target or stop ─────────
// Same candle hits both = stop. A gap through the stop fills at the open.
function evaluateZoneTrade(z, candles, cost = 0, cfg = DEFAULTS) {
  const t = z.trade;
  if (!t || t.status !== "OPEN") return null;
  const buy = z.dir === "BUY";
  let result = null;
  for (const c of candles) {
    if (c.ts <= t.lastTs) continue;
    t.lastTs = c.ts;
    t.held = (t.held || 0) + 1;
    const slHit = buy ? c.low <= t.stop : c.high >= t.stop;
    const tpHit = buy ? c.high >= t.target : c.low <= t.target;
    let exit = null;
    if (slHit) exit = { price: buy ? Math.min(t.stop, c.open) : Math.max(t.stop, c.open), status: "SL" };
    else if (tpHit) exit = { price: t.target, status: "TP" };
    else if (t.held >= cfg.maxHold5m) exit = { price: c.close, status: "EXPIRED" };
    if (exit) {
      const sign = buy ? 1 : -1;
      t.status = exit.status; t.exitPrice = exit.price; t.exitTs = c.end;
      t.grossR = (sign * (exit.price - t.entry)) / t.risk;
      t.netR = t.grossR - cost / t.risk;
      z.events.push({ type: "RESULT", ts: c.end, status: t.status, netR: t.netR });
      result = z.events[z.events.length - 1];
      break;
    }
  }
  return result;
}

// ───────── liquidity levels for the target (from 1H and 4H candles) ─────────
function swingsLB(c, L) {
  const out = [];
  for (let i = L; i < c.length - L; i++) {
    let isH = true, isL = true;
    for (let k = 1; k <= L; k++) {
      if (!(c[i].high > c[i - k].high && c[i].high >= c[i + k].high)) isH = false;
      if (!(c[i].low < c[i - k].low && c[i].low <= c[i + k].low)) isL = false;
    }
    if (isH) out.push({ price: c[i].high, side: "HIGH", availableAt: c[i + L].end });
    if (isL) out.push({ price: c[i].low, side: "LOW", availableAt: c[i + L].end });
  }
  return out;
}

// h1, h4: closed candles {ts, end, open, high, low, close}. Only levels nobody has traded through since they formed.
function buildTargetLevels(h1, h4, now, cfg = DEFAULTS) {
  const out = [];
  const taken = (L, from) => h1.some(c => c.ts >= from && (L.side === "LOW" ? c.low <= L.price : c.high >= L.price));
  for (const s of swingsLB(h1, 5)) if (!taken(s, s.availableAt)) out.push({ price: s.price, side: s.side, tag: "1H swing", availableAt: s.availableAt });
  for (const s of swingsLB(h4, 3)) if (!taken(s, s.availableAt)) out.push({ price: s.price, side: s.side, tag: "4H swing", availableAt: s.availableAt });
  const A = 22 * 3600000;                                          // trading day starts 22:00 UTC
  const dayStart = Math.floor((now - A) / D) * D + A;
  const prev = h1.filter(c => c.ts >= dayStart - D && c.ts < dayStart);
  if (prev.length >= 12) {
    const hi = { price: Math.max(...prev.map(c => c.high)), side: "HIGH", tag: "PDH", availableAt: dayStart };
    const lo = { price: Math.min(...prev.map(c => c.low)), side: "LOW", tag: "PDL", availableAt: dayStart };
    if (!taken(hi, dayStart)) out.push(hi);
    if (!taken(lo, dayStart)) out.push(lo);
  }
  return out.filter(L => now - L.availableAt <= cfg.levelMaxAgeDays * D);
}

// ───────── check what you typed in the form ─────────
function validateZoneInput(b) {
  const pair = String(b.pair || "XAU/USD").toUpperCase();
  if (!/^[A-Z]{3,6}\/[A-Z]{3,6}$/.test(pair)) return { error: "Invalid pair" };
  const dir = String(b.dir || "").toUpperCase();
  if (dir !== "SELL" && dir !== "BUY") return { error: "Direction must be SELL or BUY" };
  const top = Number(b.top), bottom = Number(b.bottom);
  if (!isFinite(top) || !isFinite(bottom) || top <= 0 || bottom <= 0) return { error: "Top and bottom must be prices" };
  if (top <= bottom) return { error: "Top must be higher than bottom" };
  let target = null;
  if (b.target !== undefined && b.target !== null && String(b.target).trim() !== "") {
    target = Number(b.target);
    if (!isFinite(target) || target <= 0) return { error: "Target must be a price" };
    const entryGuess = dir === "SELL" ? bottom : top;
    if (dir === "SELL" ? target >= entryGuess : target <= entryGuess) return { error: dir === "SELL" ? "A sell target must be below the zone" : "A buy target must be above the zone" };
  }
  return { value: { pair, dir, top, bottom, target, label: String(b.label || "").slice(0, 40), note: String(b.note || "").slice(0, 300) } };
}

module.exports = { DEFAULTS, FINAL, advanceZone, evaluateZoneTrade, buildTargetLevels, validateZoneInput, lastConfirmedSwing, atrAt };