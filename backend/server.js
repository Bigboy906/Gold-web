const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { Resend } = require("resend");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// CONFIG
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const TWELVE_KEY = process.env.TWELVE_KEY || "865285eec7c449129e724b96f92c56d4"; // .env overrides this if you set TWELVE_KEY there
const resend = new Resend(process.env.RESEND_KEY);
const ALERT_EMAIL = process.env.ALERT_EMAIL || "samwelkimani659@gmail.com";

const DATA_DIR = process.env.DATA_DIR || __dirname;
const SIGNALS_FILE = path.join(DATA_DIR, "signals.json");

const CANDLE_CACHE_TTL = 60 * 1000;      // candles: 60s
const PRICE_CACHE_TTL = 20 * 1000;       // price: 20s
const EXPIRE_CANDLES = 60;               // an open signal is closed as EXPIRED after 60 LTF candles
const COOLDOWN_CANDLES = 6;              // no repeat signal in same direction for 6 LTF candles

// Fixed on the server. Nothing in a URL can change it. Set SIGNAL_RR in .env to change it (1.5 to 5).
const SIGNAL_RR = parseRR(process.env.SIGNAL_RR || "3");

// Scanner settings. SCAN_TFS example: "15m" or "15m,1H"
const SCAN_PAIR = process.env.SCAN_PAIR || "XAU/USD";

const TF_MAP = {
  "5m":  { htf: "5m",  ltf: "5m" },
  "15m": { htf: "15m", ltf: "5m" },
  "30m": { htf: "30m", ltf: "15m" },
  "1H":  { htf: "1H",  ltf: "15m" },
  "4H":  { htf: "4H",  ltf: "1H" },
};
const SCAN_TFS = (process.env.SCAN_TFS || "15m").split(",").map(s => s.trim()).filter(t => TF_MAP[t]);

// A pending limit order is cancelled if not filled after this many LTF candles
const LIMIT_EXPIRE_CANDLES = parseInt(process.env.LIMIT_EXPIRE_CANDLES || "12", 10);

// Session filter (UTC hours). Signals outside it are NOT logged or emailed. Weekends are blocked too.
// Only applies to the pairs listed in SESSION_FILTER_PAIRS (BTC trades 24/7, so it is left out).
const SESSION_START_UTC = parseFloat(process.env.SESSION_START_UTC || "7");
const SESSION_END_UTC = parseFloat(process.env.SESSION_END_UTC || "20");
const SESSION_FILTER_PAIRS = (process.env.SESSION_FILTER_PAIRS || "XAU/USD").split(",").map(s => s.trim());

// News blackout, typed by hand in .env as UTC ranges, comma separated:
// NEWS_BLOCKS=2026-12-04T13:00/2026-12-04T14:30,2026-12-10T13:00/2026-12-10T14:00
const NEWS_BLOCKS = (process.env.NEWS_BLOCKS || "")
  .split(",").map(s => s.trim()).filter(Boolean)
  .map(r => {
    const [a, b] = r.split("/");
    const p = x => Date.parse(x && x.endsWith("Z") ? x : x + "Z");
    return { from: p(a), to: p(b) };
  })
  .filter(w => isFinite(w.from) && isFinite(w.to));

// Cost per trade in PRICE units (spread + slippage). Subtracted from every trade in the R stats.
// LOOSE_CANDLE=1 accepts a "near engulfing" candle (its body covers all but the last 25% of the previous body).
// Default is OFF, so the live bot behaves exactly as before. Only the backtest turns it on (node backtest.js --loose).
const LOOSE_CANDLE = process.env.LOOSE_CANDLE === "1";

const COSTS = {
  "XAU/USD": parseFloat(process.env.COST_XAU || "0.5"),
  "BTC/USD": parseFloat(process.env.COST_BTC || "40"),
};

const INTERVAL_MIN = { "5m": 5, "15m": 15, "30m": 30, "1H": 60, "4H": 240 };
const INTERVAL_API = { "5m": "5min", "15m": "15min", "30m": "30min", "1H": "1h", "4H": "4h" };

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// CACHE + HTTP
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const cache = {};

function getCached(key) {
  const entry = cache[key];
  if (!entry) return null;
  if (Date.now() - entry.time > entry.ttl) { delete cache[key]; return null; }
  return entry.data;
}

function setCache(key, data, ttl = CANDLE_CACHE_TTL) {
  cache[key] = { data, time: Date.now(), ttl };
}

// remove old entries so the cache does not grow forever
setInterval(() => {
  const now = Date.now();
  for (const k of Object.keys(cache)) {
    if (now - cache[k].time > cache[k].ttl) delete cache[k];
  }
}, 10 * 60 * 1000).unref();

async function getJson(url) {
  const f = globalThis.fetch || (await import("node-fetch")).default;
  const res = await f(url);
  return res.json();
}

function validPair(p) {
  return /^[A-Z]{3,6}\/[A-Z]{3,6}$/.test(p);
}

function parseTime(str) {
  // Twelve Data time (requested in UTC) -> ms
  return new Date(str.replace(" ", "T") + "Z").getTime();
}

// Only CLOSED candles are returned. The forming candle is removed.
async function fetchCandles(pair, interval, outputsize = 100) {
  const cacheKey = `${pair}_${interval}_${outputsize}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(pair)}&interval=${INTERVAL_API[interval]}&outputsize=${outputsize}&timezone=UTC&apikey=${TWELVE_KEY}`;
  const data = await getJson(url);
  if (data.status === "error" || !data.values) {
    console.error("Twelve Data error:", data.message || "no values");
    return null;
  }

  const intervalMs = INTERVAL_MIN[interval] * 60 * 1000;
  const now = Date.now();
  const candles = data.values
    .map(v => ({
      time: v.datetime,
      ts: parseTime(v.datetime),
      open: parseFloat(v.open),
      high: parseFloat(v.high),
      low: parseFloat(v.low),
      close: parseFloat(v.close),
    }))
    .reverse()
    .filter(c => c.ts + intervalMs <= now); // drop the candle that is still forming

  // Cache until the next candle closes, so the scanner does not waste API calls.
  let ttl = CANDLE_CACHE_TTL;
  if (candles.length) {
    const expectedLast = Math.floor(now / intervalMs) * intervalMs - intervalMs; // start of the newest candle that should be closed
    const lag = expectedLast - candles[candles.length - 1].ts;
    if (lag <= 0) ttl = Math.min(15 * 60 * 1000, (Math.floor(now / intervalMs) + 1) * intervalMs - now + 8000);
    else if (lag <= intervalMs) ttl = 20 * 1000;   // provider is a little late, look again soon
    else ttl = 5 * 60 * 1000;                      // market closed or data stale
  }
  setCache(cacheKey, candles, ttl);
  return candles;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// SIGNAL LOG (outcome tracking)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function loadSignals() {
  try { return JSON.parse(fs.readFileSync(SIGNALS_FILE, "utf8")); }
  catch { return []; }
}

let signals = loadSignals();
let latestSignal = signals.length ? signals[signals.length - 1].display : null;

function saveSignals() {
  try { fs.writeFileSync(SIGNALS_FILE, JSON.stringify(signals, null, 2)); }
  catch (err) { console.error("Could not save signals:", err.message); }
}

// Walks the candles after a trade idea and records what happened.
// MARKET trade: filled at once. LIMIT order: waits for price to touch the entry first.
// Rules when the order inside one candle is unknown:
//   - SL and a TP in the same candle  -> SL (pessimistic)
//   - the candle that fills a limit   -> only the SL is checked, TPs are not counted on it
//   - price reaches TP1 before the limit fills -> MISSED (the move left without us)
function evaluateTrade(s, candles) {
  const buy = s.direction === "BUY";
  const isLimit = s.type === "LIMIT";
  const intervalMs = INTERVAL_MIN[s.ltf] * 60 * 1000;

  if (candles.length && candles[0].ts > s.createdTs + intervalMs) {
    // candle history no longer reaches back to the entry, can't judge it honestly
    if (s.status !== "UNKNOWN") { s.status = "UNKNOWN"; s.closedAt = new Date().toISOString(); return true; }
    return false;
  }

  const after = candles.filter(c => c.ts > s.createdTs);
  let filled = !isLimit;
  let filledTs = filled ? s.createdTs : null;
  let tpReached = 0, result = null, sinceFill = 0, waited = 0, lastClose = null;

  for (const c of after) {
    lastClose = c.close;

    if (!filled) {
      waited++;
      const touched = buy ? c.low <= s.entry : c.high >= s.entry;
      if (touched) {
        filled = true; filledTs = c.ts;
        if (buy ? c.low <= s.stopLoss : c.high >= s.stopLoss) { result = "SL"; break; }
        continue;
      }
      if (buy ? c.high >= s.tp1 : c.low <= s.tp1) { result = "MISSED"; break; }
      if (waited >= LIMIT_EXPIRE_CANDLES) { result = "EXPIRED_UNFILLED"; break; }
      continue;
    }

    sinceFill++;
    const slHit = buy ? c.low <= s.stopLoss : c.high >= s.stopLoss;
    if (slHit) { result = tpReached === 0 ? "SL" : `TP${tpReached}_THEN_SL`; break; }
    for (let n = tpReached + 1; n <= 3; n++) {
      const tp = s["tp" + n];
      if (buy ? c.high >= tp : c.low <= tp) tpReached = n; else break;
    }
    if (tpReached === 3) { result = "TP3"; break; }
  }

  let status;
  if (result) status = result;
  else if (!filled) status = "PENDING";
  else if (sinceFill >= EXPIRE_CANDLES) status = tpReached ? `TP${tpReached}_EXPIRED` : "EXPIRED";
  else status = "OPEN";

  let markPrice = s.markPrice ?? null;
  if (/EXPIRED$/.test(status)) markPrice = lastClose; // unfinished part is valued at the last close

  const changed =
    status !== s.status || tpReached !== s.tpReached ||
    filledTs !== (s.filledTs ?? null) || markPrice !== (s.markPrice ?? null);
  if (!changed) return false;

  s.status = status;
  s.tpReached = tpReached;
  s.filledTs = filledTs;
  s.markPrice = markPrice;
  if (status !== "OPEN" && status !== "PENDING") s.closedAt = new Date().toISOString();
  return true;
}

async function resolveOpenSignals() {
  const open = signals.filter(s => s.status === "OPEN" || s.status === "PENDING");
  if (!open.length) return;
  const groups = {};
  for (const s of open) (groups[`${s.pair}|${s.ltf}`] ||= []).push(s);

  let changed = false;
  for (const key of Object.keys(groups)) {
    const [pair, ltf] = key.split("|");
    try {
      const candles = await fetchCandles(pair, ltf, 100);
      if (!candles) continue;
      for (const s of groups[key]) if (evaluateTrade(s, candles)) changed = true;
    } catch (err) {
      console.error("Outcome check failed:", err.message);
    }
  }
  if (changed) saveSignals();
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// EMAIL
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function sendSignalEmail(signal) {
  const direction = signal.direction === "BUY" ? "🟢 BUY" : "🔴 SELL";
  const html = `
    <div style="font-family: sans-serif; background: #0a0a0f; color: white; padding: 24px; border-radius: 12px; max-width: 500px;">
      <h2 style="color: #f59e0b;">⚡ GoldSignal Alert</h2>
      <h3 style="color: white;">${direction} — ${signal.pair}</h3>
      <p style="color: #9ca3af;">Timeframe: ${signal.timeframe} | Grade: ${signal.grade} (${signal.confluence}/${signal.maxConfluence} checks)</p>
      <p style="color: #9ca3af;">Market State: <strong style="color: white;">${signal.marketState}</strong></p>
      ${signal.exhaustion ? `<p style="color: #ef4444;">⚠️ Trend Exhaustion Detected</p>` : ""}
      <table style="width:100%; border-collapse: collapse; margin: 16px 0;">
        <tr><td style="padding: 8px; color: #f59e0b; border: 1px solid #333;">Entry</td><td style="padding: 8px; color: white; border: 1px solid #333;">${signal.entry}</td></tr>
        <tr><td style="padding: 8px; color: #22c55e; border: 1px solid #333;">TP1</td><td style="padding: 8px; color: white; border: 1px solid #333;">${signal.tp1}</td></tr>
        <tr><td style="padding: 8px; color: #22c55e; border: 1px solid #333;">TP2</td><td style="padding: 8px; color: white; border: 1px solid #333;">${signal.tp2}</td></tr>
        <tr><td style="padding: 8px; color: #22c55e; border: 1px solid #333;">TP3</td><td style="padding: 8px; color: white; border: 1px solid #333;">${signal.tp3}</td></tr>
        <tr><td style="padding: 8px; color: #ef4444; border: 1px solid #333;">Stop Loss</td><td style="padding: 8px; color: white; border: 1px solid #333;">${signal.stopLoss}</td></tr>
        <tr><td style="padding: 8px; color: #9ca3af; border: 1px solid #333;">Trailing Stop</td><td style="padding: 8px; color: white; border: 1px solid #333;">${signal.trailingStop}</td></tr>
      </table>
      <p style="color: #9ca3af; font-size: 13px;"><strong style="color: #a78bfa;">Bias:</strong> ${signal.trend}</p>
      <p style="color: #9ca3af; font-size: 13px;"><strong style="color: #a78bfa;">Entry Reasons:</strong> ${signal.reasons}</p>
      <p style="color: #9ca3af; font-size: 13px;"><strong style="color: #a78bfa;">Analysis:</strong> ${signal.analysis}</p>
      <p style="color: #6b7280; font-size: 11px; margin-top: 16px;">Sent at ${new Date().toUTCString()}</p>
    </div>
  `;
  try {
    await resend.emails.send({
      from: "GoldSignal <onboarding@resend.dev>",
      to: [ALERT_EMAIL],
      subject: `⚡ ${signal.direction} ${signal.pair} @ ${signal.entry} | Grade ${signal.grade} | ${signal.marketState}`,
      html,
    });
    console.log("Email sent successfully");
  } catch (err) {
    console.error("Email error:", err.message);
  }
}

async function sendLimitEmail(o) {
  const label = o.direction === "BUY" ? "🟢 BUY LIMIT" : "🔴 SELL LIMIT";
  const row = (name, color, val) => `<tr><td style="padding: 8px; color: ${color}; border: 1px solid #333;">${name}</td><td style="padding: 8px; color: white; border: 1px solid #333;">${val}</td></tr>`;
  const html = `
    <div style="font-family: sans-serif; background: #0a0a0f; color: white; padding: 24px; border-radius: 12px; max-width: 500px;">
      <h2 style="color: #f59e0b;">📍 GoldSignal Limit Order</h2>
      <h3 style="color: white;">${label} — ${o.pair}</h3>
      <p style="color: #9ca3af;">Zone: ${o.source} | Timeframe: ${o.htf}/${o.ltf}</p>
      <table style="width:100%; border-collapse: collapse; margin: 16px 0;">
        ${row("Limit Entry", "#f59e0b", o.entry.toFixed(2))}
        ${row("TP1", "#22c55e", o.tp1.toFixed(2))}
        ${row("TP2", "#22c55e", o.tp2.toFixed(2))}
        ${row("TP3", "#22c55e", o.tp3.toFixed(2))}
        ${row("Stop Loss", "#ef4444", o.stopLoss.toFixed(2))}
      </table>
      <p style="color: #9ca3af; font-size: 13px;">Cancelled automatically if not filled in ${LIMIT_EXPIRE_CANDLES} ${o.ltf} candles, or if price reaches TP1 first.</p>
      <p style="color: #6b7280; font-size: 11px; margin-top: 16px;">Sent at ${new Date().toUTCString()}</p>
    </div>
  `;
  try {
    await resend.emails.send({
      from: "GoldSignal <onboarding@resend.dev>",
      to: [ALERT_EMAIL],
      subject: `📍 ${o.direction} LIMIT ${o.pair} @ ${o.entry.toFixed(2)} | ${o.source}`,
      html,
    });
    console.log("Limit email sent");
  } catch (err) {
    console.error("Limit email error:", err.message);
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// BASICS: ATR, swings, trend, state
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// True range ATR. Returns null if there is not enough data (callers must handle it).
function calcATR(candles, period = 14) {
  if (candles.length < period + 1) return null;
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const c = candles[i];
    const prevClose = candles[i - 1].close;
    sum += Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  }
  return sum / period;
}

function detectSwings(candles, lookback = 3) {
  const swingHighs = [], swingLows = [];
  for (let i = lookback; i < candles.length - lookback; i++) {
    const slice = candles.slice(i - lookback, i + lookback + 1);
    const maxHigh = Math.max(...slice.map(c => c.high));
    const minLow = Math.min(...slice.map(c => c.low));
    if (candles[i].high === maxHigh) swingHighs.push({ index: i, price: candles[i].high });
    if (candles[i].low === minLow) swingLows.push({ index: i, price: candles[i].low });
  }
  return { swingHighs, swingLows };
}

// Trend from swing structure: HH + HL = Bullish, LH + LL = Bearish, anything else = Neutral.
function detectDominantTrend(candles) {
  const { swingHighs, swingLows } = detectSwings(candles, 3);
  if (swingHighs.length < 2 || swingLows.length < 2) return "Neutral";
  const h1 = swingHighs[swingHighs.length - 1], h0 = swingHighs[swingHighs.length - 2];
  const l1 = swingLows[swingLows.length - 1], l0 = swingLows[swingLows.length - 2];
  if (h1.price > h0.price && l1.price > l0.price) return "Bullish";
  if (h1.price < h0.price && l1.price < l0.price) return "Bearish";
  return "Neutral";
}

function lastSwings(candles) {
  const { swingHighs, swingLows } = detectSwings(candles, 3);
  return {
    high: swingHighs.length ? swingHighs[swingHighs.length - 1] : null,
    low: swingLows.length ? swingLows[swingLows.length - 1] : null,
  };
}

// BOS = break of structure IN the direction of the trend (continuation)
function detectBOS(candles, trend) {
  const s = lastSwings(candles);
  const last = candles[candles.length - 1];
  if (trend === "Bullish" && s.high && last.close > s.high.price) return "Bullish BOS";
  if (trend === "Bearish" && s.low && last.close < s.low.price) return "Bearish BOS";
  return null;
}

// CHOCH = break of structure AGAINST the trend (first sign of reversal)
function detectCHOCH(candles, trend) {
  const s = lastSwings(candles);
  const last = candles[candles.length - 1];
  if (trend === "Bullish" && s.low && last.close < s.low.price) return "Bearish CHOCH";
  if (trend === "Bearish" && s.high && last.close > s.high.price) return "Bullish CHOCH";
  return null;
}

// MSS = CHOCH that broke with a strong candle (range >= 1 ATR, body >= 60% of range)
function detectMSS(candles, trend, atr) {
  const choch = detectCHOCH(candles, trend);
  if (!choch || !atr) return null;
  const s = lastSwings(candles);
  const bullish = choch.startsWith("Bullish");
  const level = bullish ? s.high.price : s.low.price;
  for (const c of candles.slice(-3)) {
    const range = c.high - c.low;
    const body = Math.abs(c.close - c.open);
    const strong = range >= atr && body >= range * 0.6;
    if (strong && (bullish ? c.close > level : c.close < level)) {
      return bullish ? "Bullish MSS" : "Bearish MSS";
    }
  }
  return null;
}

// BREAKOUT needs a strong candle closing beyond the last 20 candles' range.
function detectMarketState(candles, atr) {
  if (candles.length < 25 || !atr) return "UNKNOWN";
  const len = candles.length;
  const prior = candles.slice(len - 21, len - 1);
  const hi = Math.max(...prior.map(c => c.high));
  const lo = Math.min(...prior.map(c => c.low));
  const last = candles[len - 1];
  const range = last.high - last.low;
  const body = Math.abs(last.close - last.open);
  const displaced = range >= atr * 1.2 && body >= range * 0.6;
  if (displaced && (last.close > hi || last.close < lo)) return "BREAKOUT";
  return detectDominantTrend(candles) !== "Neutral" ? "TREND" : "RANGE";
}

// Compares the CURRENT run of same-direction closes against COMPLETED runs only.
function detectTrendExhaustion(candles) {
  const none = { exhausted: false, direction: null };
  if (candles.length < 30) return none;
  const streaks = [];
  let dir = 0, len = 0;
  for (let i = 1; i < candles.length; i++) {
    const d = candles[i].close > candles[i - 1].close ? 1 : candles[i].close < candles[i - 1].close ? -1 : 0;
    if (d === 0) continue;
    if (d === dir) len++;
    else {
      if (dir !== 0) streaks.push(len); // a finished streak, counted once
      dir = d; len = 1;
    }
  }
  if (streaks.length < 8 || len < 5) return none;
  const avg = streaks.reduce((a, b) => a + b, 0) / streaks.length;
  const std = Math.sqrt(streaks.reduce((a, b) => a + (b - avg) ** 2, 0) / streaks.length);
  if (std === 0) return none;
  return { exhausted: (len - avg) / std > 2, direction: dir === 1 ? "BUY" : "SELL" };
}

function detectRange(candles) {
  const lookback = candles.slice(-50);
  if (lookback.length < 10) return null;
  const rangeHigh = Math.max(...lookback.map(c => c.high));
  const rangeLow = Math.min(...lookback.map(c => c.low));
  if (rangeHigh === rangeLow) return null;
  const mid = (rangeHigh + rangeLow) / 2;
  const last = candles[candles.length - 1];
  const position = last.close > mid ? "Premium" : "Discount";
  const pct = Math.round(((last.close - rangeLow) / (rangeHigh - rangeLow)) * 1000) / 10;
  return { rangeHigh, rangeLow, mid, position, pct };
}

// Swing labels in time order (before, highs and lows were mixed up by list)
function detectStructureLabels(candles) {
  if (candles.length < 10) return null;
  const { swingHighs, swingLows } = detectSwings(candles, 3);
  const items = [];
  swingHighs.forEach((sh, i) => items.push({ index: sh.index, type: i === 0 ? "H" : sh.price > swingHighs[i - 1].price ? "HH" : "LH" }));
  swingLows.forEach((sl, i) => items.push({ index: sl.index, type: i === 0 ? "L" : sl.price > swingLows[i - 1].price ? "HL" : "LL" }));
  if (!items.length) return null;
  items.sort((a, b) => a.index - b.index);
  const recent = items.slice(-4);
  return { lastStructure: recent.map(s => s.type).join(" → ") };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ENTRY MODEL: 3 groups only (each group counts ONCE)
//   1. SWEEP  - liquidity taken, price closed back inside
//   2. ZONE   - fresh (never touched) order block or FVG, being retested now
//   3. CANDLE - engulfing / rejection wick / wick cluster
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// A zone is fresh only if no candle touched it after it formed (the last candle is the retest, so it is excluded).
function isFresh(candles, zone, dir) {
  for (let j = zone.index + 1; j < candles.length - 1; j++) {
    if (dir === "BUY" && candles[j].low <= zone.top) return false;
    if (dir === "SELL" && candles[j].high >= zone.bottom) return false;
  }
  return true;
}

function retesting(last, zone, dir) {
  if (dir === "BUY") return last.low <= zone.top && last.close >= zone.bottom;
  return last.high >= zone.bottom && last.close <= zone.top;
}

// Newest fresh FVG per direction (gap must be at least 0.2 ATR)
function detectFVG(candles, atr) {
  const out = { BUY: null, SELL: null };
  const len = candles.length;
  for (let i = len - 4; i >= Math.max(0, len - 30); i--) {
    const c1 = candles[i], c3 = candles[i + 2];
    if (!out.BUY && c3.low > c1.high && c3.low - c1.high >= atr * 0.2) {
      const z = { type: "Bullish FVG", direction: "BUY", top: c3.low, bottom: c1.high, index: i + 2 };
      if (isFresh(candles, z, "BUY")) out.BUY = z;
    }
    if (!out.SELL && c3.high < c1.low && c1.low - c3.high >= atr * 0.2) {
      const z = { type: "Bearish FVG", direction: "SELL", top: c1.low, bottom: c3.high, index: i + 2 };
      if (isFresh(candles, z, "SELL")) out.SELL = z;
    }
    if (out.BUY && out.SELL) break;
  }
  return out;
}

// Newest fresh order block per direction. The move after it must be strong (body >= 0.8 ATR).
function detectOrderBlock(candles, atr) {
  const out = { BUY: null, SELL: null };
  const len = candles.length;
  for (let i = len - 4; i >= Math.max(0, len - 25); i--) {
    const c = candles[i], n = candles[i + 1];
    const nBody = Math.abs(n.close - n.open);
    if (!out.BUY && c.close < c.open && n.close > n.open && n.close > c.high && nBody >= atr * 0.8) {
      const z = { type: "Bullish OB", direction: "BUY", top: c.high, bottom: c.low, index: i + 1 };
      if (isFresh(candles, z, "BUY")) out.BUY = z;
    }
    if (!out.SELL && c.close > c.open && n.close < n.open && n.close < c.low && nBody >= atr * 0.8) {
      const z = { type: "Bearish OB", direction: "SELL", top: c.high, bottom: c.low, index: i + 1 };
      if (isFresh(candles, z, "SELL")) out.SELL = z;
    }
    if (out.BUY && out.SELL) break;
  }
  return out;
}

// One merged sweep detector (replaces liquidity sweep, SSS, trendline sweep and IDM).
// A real swing level must be taken by a wick in the last 3 candles and price must close back inside.
// "Equal" is only used if two swings sit within 0.15 ATR of each other.
function detectSweep(candles, atr) {
  const out = { BUY: null, SELL: null };
  const len = candles.length;
  if (len < 25) return out;
  const { swingHighs, swingLows } = detectSwings(candles.slice(0, len - 3), 3);
  const recent = candles.slice(len - 3);
  const last = candles[len - 1];
  const tol = atr * 0.15;

  for (const sh of swingHighs.slice(-6).reverse()) {
    const sweeper = recent.find(c => c.high > sh.price && c.close < sh.price);
    if (sweeper && last.close < sh.price) {
      const equal = swingHighs.some(o => o !== sh && Math.abs(o.price - sh.price) <= tol);
      out.SELL = { type: equal ? "Sweep of Equal Highs" : "Sweep of Swing High", level: sh.price, extreme: sweeper.high };
      break;
    }
  }
  for (const sl of swingLows.slice(-6).reverse()) {
    const sweeper = recent.find(c => c.low < sl.price && c.close > sl.price);
    if (sweeper && last.close > sl.price) {
      const equal = swingLows.some(o => o !== sl && Math.abs(o.price - sl.price) <= tol);
      out.BUY = { type: equal ? "Sweep of Equal Lows" : "Sweep of Swing Low", level: sl.price, extreme: sweeper.low };
      break;
    }
  }
  return out;
}

// Candle confirmation. Tiny bodies are floored at 0.15 ATR and wicks must be a real size.
function detectCandleConfirm(candles, atr) {
  const out = { BUY: null, SELL: null };
  const len = candles.length;
  if (len < 6) return out;
  const last = candles[len - 1], prev = candles[len - 2];
  const bodyFloor = atr * 0.15;

  const prevBody = Math.abs(prev.close - prev.open);
  if (prevBody >= atr * 0.2) {
    const slack = LOOSE_CANDLE ? 0.25 * prevBody : 0;
    if (prev.close < prev.open && last.close > last.open && last.close > prev.open - slack && last.open < prev.close + slack) out.BUY = { type: last.close > prev.open && last.open < prev.close ? "Bullish Engulfing" : "Bullish Near-Engulfing" };
    if (prev.close > prev.open && last.close < last.open && last.close < prev.open + slack && last.open > prev.close - slack) out.SELL = { type: last.close < prev.open && last.open > prev.close ? "Bearish Engulfing" : "Bearish Near-Engulfing" };
  }

  const wicks = c => ({
    body: Math.max(Math.abs(c.close - c.open), bodyFloor),
    upper: c.high - Math.max(c.open, c.close),
    lower: Math.min(c.open, c.close) - c.low,
  });

  const w = wicks(last);
  if (!out.SELL && w.upper >= atr * 0.4 && w.upper > w.body * 2 && w.upper > w.lower) out.SELL = { type: "Bearish Rejection Wick" };
  if (!out.BUY && w.lower >= atr * 0.4 && w.lower > w.body * 2 && w.lower > w.upper) out.BUY = { type: "Bullish Rejection Wick" };

  let up = 0, down = 0;
  for (const c of candles.slice(len - 5)) {
    const x = wicks(c);
    if (x.upper >= atr * 0.3 && x.upper > x.body * 1.5) up++;
    if (x.lower >= atr * 0.3 && x.lower > x.body * 1.5) down++;
  }
  if (!out.SELL && up >= 3) out.SELL = { type: "Bearish Wick Cluster" };
  if (!out.BUY && down >= 3) out.BUY = { type: "Bullish Wick Cluster" };

  return out;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// RISK: targets are tied to the stop distance (R multiples)
//   TP1 = 1R, TP3 = rr R, TP2 = halfway between
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function parseRR(raw) {
  let s = String(raw ?? "3");
  if (s.includes(":")) s = s.split(":").pop();
  const n = parseFloat(s);
  if (!isFinite(n)) return 3;
  return Math.min(5, Math.max(1.5, n));
}

function calcTPs(entry, risk, direction, rr) {
  const s = direction === "BUY" ? 1 : -1;
  return {
    tp1: entry + s * risk * 1,
    tp2: entry + s * risk * ((1 + rr) / 2),
    tp3: entry + s * risk * rr,
  };
}

function calcTrailingStop(candles, direction, atr) {
  const len = candles.length;
  if (direction === "BUY") {
    const recentLow = Math.min(...candles.slice(len - 5).map(c => c.low));
    return recentLow - atr * 0.5;
  }
  const recentHigh = Math.max(...candles.slice(len - 5).map(c => c.high));
  return recentHigh + atr * 0.5;
}

// Limit order idea at the nearest fresh zone, in the direction of the HTF bias only.
// Returns { display, raw }. display is for the website. raw is the numbers to log (null if the stop is too tight or too wide).
function buildLimitOrder(price, dir, atr, ob, fvg, rr) {
  const display = { currentPrice: price.toFixed(2), bias: dir, buyLimit: null, sellLimit: null };
  const zones = [ob[dir], fvg[dir]].filter(Boolean).filter(z => (dir === "BUY" ? z.top < price : z.bottom > price));
  if (!zones.length) return { display, raw: null };
  zones.sort((a, b) => (dir === "BUY" ? b.top - a.top : a.bottom - b.bottom));
  const z = zones[0];
  const limit = (z.top + z.bottom) / 2;
  const sl = dir === "BUY" ? z.bottom - atr * 0.3 : z.top + atr * 0.3;
  const risk = Math.abs(limit - sl);
  const tps = calcTPs(limit, risk, dir, rr);
  const order = {
    price: limit.toFixed(2), source: z.type, sl: sl.toFixed(2),
    tp1: tps.tp1.toFixed(2), tp2: tps.tp2.toFixed(2), tp3: tps.tp3.toFixed(2), rr,
  };
  if (dir === "BUY") display.buyLimit = order; else display.sellLimit = order;
  const loggable = risk >= atr * 0.5 && risk <= atr * 3;
  display.trackable = loggable; // false = shown on the website only. Stop is too tight or too wide, so it is NOT logged or emailed.
  const raw = loggable ? { price: limit, sl, tp1: tps.tp1, tp2: tps.tp2, tp3: tps.tp3, source: z.type } : null;
  return { display, raw };
}

function makeLimitRecord(raw, pair, htf, ltf, last, dir, rr) {
  return {
    id: `${pair}-${ltf}-${last.ts}-${dir}-LIMIT`,
    type: "LIMIT",
    pair, direction: dir, htf, ltf,
    entry: raw.price, stopLoss: raw.sl, tp1: raw.tp1, tp2: raw.tp2, tp3: raw.tp3, rr,
    source: raw.source, grade: null, confluence: null, groups: [raw.source],
    createdTime: last.time, createdTs: last.ts,
    status: "PENDING", tpReached: 0, filledTs: null, markPrice: null,
    loggedAt: new Date().toISOString(), closedAt: null,
  };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ANALYSIS: reads candles and returns a result. It NEVER saves or emails.
// RR is fixed on the server (SIGNAL_RR). Nothing in a URL can change it.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function analyze(pair, selectedTF) {
  const rr = SIGNAL_RR;
  const { htf, ltf } = TF_MAP[selectedTF] || TF_MAP["15m"];
  const msg = body => ({ kind: "message", body });

  const htfCandles = await fetchCandles(pair, htf, 100);
  const ltfCandles = await fetchCandles(pair, ltf, 100);
  if (!htfCandles || !ltfCandles) return { kind: "error", body: { error: "Could not fetch data. Try again in a few minutes." } };

  const htfATR = calcATR(htfCandles);
  const ltfATR = calcATR(ltfCandles);
  if (!htfATR || !ltfATR) return { kind: "error", body: { error: "Not enough candle data yet." } };

  // ── HTF: bias ──
  const dominantTrend = detectDominantTrend(htfCandles);
  const choch = detectCHOCH(htfCandles, dominantTrend);
  const mss = detectMSS(htfCandles, dominantTrend, htfATR);
  const bos = detectBOS(htfCandles, dominantTrend);
  const marketState = detectMarketState(htfCandles, htfATR);
  const htfRange = detectRange(htfCandles);
  const structureLabels = detectStructureLabels(htfCandles);

  if (choch && !mss) {
    return msg({ message: `${htf}: ${choch} seen but no strong break yet. Possible reversal. Wait for MSS.` });
  }

  const structureBias = mss || bos || (dominantTrend === "Bullish" ? "Bullish Trend" : dominantTrend === "Bearish" ? "Bearish Trend" : null);
  if (!structureBias) return msg({ message: `No clear bias on ${htf}. Market: ${marketState}. Wait for structure.` });

  const biasDirection = structureBias.includes("Bullish") ? "BUY" : "SELL";

  const ex = detectTrendExhaustion(htfCandles);
  const exhaustion = ex.exhausted && ex.direction === biasDirection;

  // ── LTF: entry model ──
  const last = ltfCandles[ltfCandles.length - 1];
  const sweep = detectSweep(ltfCandles, ltfATR)[biasDirection];
  const obs = detectOrderBlock(ltfCandles, ltfATR);
  const fvgs = detectFVG(ltfCandles, ltfATR);
  const candleConf = detectCandleConfirm(ltfCandles, ltfATR)[biasDirection];

  let zone = null;
  if (obs[biasDirection] && retesting(last, obs[biasDirection], biasDirection)) zone = obs[biasDirection];
  else if (fvgs[biasDirection] && retesting(last, fvgs[biasDirection], biasDirection)) zone = fvgs[biasDirection];

  const matched = [];
  if (sweep) matched.push({ group: "Sweep", type: sweep.type });
  if (zone) matched.push({ group: "Zone", type: zone.type });
  if (candleConf) matched.push({ group: "Candle", type: candleConf.type });

  const zoneConflict = htfRange && (
    (biasDirection === "BUY" && htfRange.pct > 70) ||
    (biasDirection === "SELL" && htfRange.pct < 30)
  );
  const needed = zoneConflict ? 3 : 2;
  const hasCore = Boolean(sweep || zone); // candle alone is never enough

  if (matched.length < needed || !hasCore) {
    const body = {
      message: zoneConflict
        ? `${pair} bias is ${biasDirection} but price is deep in ${htfRange.position} (${htfRange.pct}%). Need all 3 confirmations. Have ${matched.length}.`
        : `${pair} ${htf} bias: ${biasDirection} (${structureBias}). Market: ${marketState}. ${exhaustion ? "⚠️ Exhaustion. " : ""}Waiting for ${ltf} entry (${matched.length}/${needed} confirmations).`,
    };
    let limit = null;
    if (!zoneConflict) {
      const lo = buildLimitOrder(last.close, biasDirection, ltfATR, obs, fvgs, rr);
      body.limitOrders = lo.display;
      if (lo.raw) limit = makeLimitRecord(lo.raw, pair, htf, ltf, last, biasDirection, rr);
    }
    return { kind: "message", body, limit };
  }

  // ── Stop loss: behind the zone and/or the sweep extreme (the wider of the two) ──
  const entry = last.close; // last CLOSED candle
  let stopLoss;
  if (biasDirection === "BUY") {
    const lows = [];
    if (zone) lows.push(zone.bottom);
    if (sweep) lows.push(sweep.extreme);
    stopLoss = Math.min(...lows) - ltfATR * 0.3;
  } else {
    const highs = [];
    if (zone) highs.push(zone.top);
    if (sweep) highs.push(sweep.extreme);
    stopLoss = Math.max(...highs) + ltfATR * 0.3;
  }

  const risk = Math.abs(entry - stopLoss);
  const wrongSide = biasDirection === "BUY" ? stopLoss >= entry : stopLoss <= entry;
  if (wrongSide || risk < ltfATR * 0.5 || risk > ltfATR * 3) {
    return msg({ message: `${pair} ${biasDirection} setup found but stop distance ($${risk.toFixed(2)}) is outside 0.5 to 3 ATR. Skipped.` });
  }

  const tps = calcTPs(entry, risk, biasDirection, rr);
  const trailingStop = calcTrailingStop(ltfCandles, biasDirection, ltfATR);

  // ── Grade: a simple checklist, NOT a probability ──
  const checks = {
    entryGroups: matched.length,
    mss: mss ? 1 : 0,
    rangeAligned: htfRange && ((biasDirection === "BUY" && htfRange.pct < 50) || (biasDirection === "SELL" && htfRange.pct > 50)) ? 1 : 0,
    noExhaustion: exhaustion ? 0 : 1,
  };
  const confluence = checks.entryGroups + checks.mss + checks.rangeAligned + checks.noExhaustion;
  const maxConfluence = 6;
  const grade = confluence >= 5 ? "A" : confluence === 4 ? "B" : "C";

  const reasons = matched.map(m => m.type).join(", ");
  const analysis =
    `${pair} ${structureBias} on ${htf}. Market: ${marketState}. ` +
    (structureLabels?.lastStructure ? `Structure: ${structureLabels.lastStructure}. ` : "") +
    (htfRange ? `Price in ${htfRange.position} (${htfRange.pct}%). ` : "") +
    (exhaustion ? "⚠️ Trend exhaustion. " : "") +
    `Entry signals (${ltf}): ${reasons}. ` +
    `Entry ${entry.toFixed(2)}, SL ${stopLoss.toFixed(2)} (risk $${risk.toFixed(2)}), ` +
    `TP1 ${tps.tp1.toFixed(2)}, TP2 ${tps.tp2.toFixed(2)}, TP3 ${tps.tp3.toFixed(2)} (1R / ${((1 + rr) / 2).toFixed(1)}R / ${rr}R).`;

  const signal = {
    pair, direction: biasDirection,
    entry: entry.toFixed(2),
    takeProfit: tps.tp1.toFixed(2),
    tp1: tps.tp1.toFixed(2),
    tp2: tps.tp2.toFixed(2),
    tp3: tps.tp3.toFixed(2),
    stopLoss: stopLoss.toFixed(2),
    trailingStop: trailingStop.toFixed(2),
    riskUsd: risk.toFixed(2),
    rr,
    grade, confluence, maxConfluence,
    pattern: matched[0].type,
    trend: structureBias, dominantTrend, reasons,
    htf, ltf,
    marketState,
    structureLabels: structureLabels?.lastStructure || null,
    exhaustion,
    mss: mss || null,
    range: htfRange,
    timeframe: `${htf}/${ltf}`, analysis,
    signalCandle: last.time,
    timestamp: new Date().toISOString(),
  };

  const record = {
    id: `${pair}-${ltf}-${last.ts}-${biasDirection}`,
    type: "MARKET",
    pair, direction: biasDirection, htf, ltf,
    entry, stopLoss, tp1: tps.tp1, tp2: tps.tp2, tp3: tps.tp3, rr,
    grade, confluence,
    groups: matched.map(m => m.type),
    createdTime: last.time, createdTs: last.ts,
    status: "OPEN", tpReached: 0, filledTs: last.ts, markPrice: null,
    loggedAt: new Date().toISOString(), closedAt: null,
  };

  return { kind: "signal", body: signal, record };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// LOGGING (only the scanner calls this)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function isDuplicateSignal(pair, direction, ltf, createdTs) {
  const cooldownMs = COOLDOWN_CANDLES * INTERVAL_MIN[ltf] * 60 * 1000;
  return signals.some(s =>
    (s.type || "MARKET") === "MARKET" &&
    s.pair === pair && s.direction === direction && s.ltf === ltf &&
    createdTs - s.createdTs >= 0 && createdTs - s.createdTs < cooldownMs
  );
}

// Session, weekend and news filter. ts = the time the signal exists (candle close). Returns a reason or null.
function tradeBlockReason(pair, ts) {
  if (SESSION_FILTER_PAIRS.includes(pair)) {
    const d = new Date(ts);
    const day = d.getUTCDay();
    const h = d.getUTCHours() + d.getUTCMinutes() / 60;
    if (day === 0 || day === 6) return "WEEKEND";
    if (h < SESSION_START_UTC || h >= SESSION_END_UTC) return "OUT_OF_SESSION";
  }
  if (NEWS_BLOCKS.some(w => ts >= w.from && ts <= w.to)) return "NEWS_BLOCK";
  return null;
}

// ONE open trade per pair: a filled position blocks every new signal and limit for that pair.
function activeTrade(pair) { return signals.find(s => s.pair === pair && s.status === "OPEN"); }
function pendingLimit(pair) { return signals.find(s => s.pair === pair && s.status === "PENDING"); }
function cancelPending(pair, reason) {
  for (const s of signals) {
    if (s.pair === pair && s.status === "PENDING") { s.status = reason; s.closedAt = new Date().toISOString(); }
  }
}

// returns "LOGGED", "STALE", "WEEKEND", "OUT_OF_SESSION", "NEWS_BLOCK", "BLOCKED_OPEN_TRADE" or "DUPLICATE"
function logSignalIfNew(result, opts = {}) {
  const now = opts.now ?? Date.now();
  const r = result.record;
  const ltfMs = INTERVAL_MIN[r.ltf] * 60 * 1000;
  // Old candle = market closed or stale data. A signal from it is not tradable, so don't log it.
  if (now - r.createdTs > 3 * ltfMs) return "STALE";
  const blocked = tradeBlockReason(r.pair, r.createdTs + ltfMs);
  if (blocked) return blocked;
  if (activeTrade(r.pair)) return "BLOCKED_OPEN_TRADE";
  if (isDuplicateSignal(r.pair, r.direction, r.ltf, r.createdTs)) return "DUPLICATE";

  cancelPending(r.pair, "SUPERSEDED"); // a market entry replaces any waiting limit on this pair
  signals.push(opts.dry ? { ...r } : { ...r, display: result.body });
  if (!opts.dry) {
    saveSignals();
    latestSignal = result.body;
    sendSignalEmail(result.body).catch(err => console.error("Email error:", err));
  }
  return "LOGGED";
}

// returns "LOGGED", "STALE", "WEEKEND", "OUT_OF_SESSION", "NEWS_BLOCK", "BLOCKED_OPEN_TRADE", "PENDING_EXISTS" or "DUPLICATE"
function logLimitIfNew(result, opts = {}) {
  const now = opts.now ?? Date.now();
  const r = result.limit;
  const ltfMs = INTERVAL_MIN[r.ltf] * 60 * 1000;
  if (now - r.createdTs > 3 * ltfMs) return "STALE";
  const blocked = tradeBlockReason(r.pair, r.createdTs + ltfMs);
  if (blocked) return blocked;
  if (activeTrade(r.pair)) return "BLOCKED_OPEN_TRADE";

  const pending = pendingLimit(r.pair);
  if (pending) {
    if (pending.direction === r.direction) return "PENDING_EXISTS";
    cancelPending(r.pair, "CANCELLED_BIAS_FLIP"); // bias turned, the old limit is no longer wanted
  }

  // same zone seen again within 12 hours = same idea, don't repeat it
  const sameZone = signals.some(s =>
    s.type === "LIMIT" && s.pair === r.pair && s.ltf === r.ltf && s.direction === r.direction &&
    Math.abs(s.entry - r.entry) < 0.5 && r.createdTs - s.createdTs < 12 * 60 * 60 * 1000
  );
  if (sameZone) return "DUPLICATE";

  signals.push(opts.dry ? { ...r } : { ...r, display: result.body });
  if (!opts.dry) {
    saveSignals();
    sendLimitEmail(r).catch(err => console.error("Limit email error:", err));
  }
  return "LOGGED";
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// SCANNER: runs by itself. A new closed candle is analysed once, even if nobody opens the app.
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const lastScanned = {};
let scanning = false;

async function scanTick() {
  if (scanning) return;
  scanning = true;
  try {
    for (const tf of SCAN_TFS) {
      const { ltf } = TF_MAP[tf];
      const key = `${SCAN_PAIR}|${tf}`;
      try {
        const ltfCandles = await fetchCandles(SCAN_PAIR, ltf, 100); // cached, usually no API call
        if (!ltfCandles || !ltfCandles.length) continue;
        const lastTs = ltfCandles[ltfCandles.length - 1].ts;
        if (lastScanned[key] === lastTs) continue; // this candle was already analysed

        const result = await analyze(SCAN_PAIR, tf);
        if (result.kind === "error") continue;      // try again next tick
        lastScanned[key] = lastTs;

        if (result.kind === "signal") {
          const outcome = logSignalIfNew(result);
          console.log(`[scan] ${SCAN_PAIR} ${tf} ${result.body.direction} grade ${result.body.grade}: ${outcome}`);
        } else if (result.kind === "message" && result.limit) {
          const outcome = logLimitIfNew(result);
          console.log(`[scan] ${SCAN_PAIR} ${tf} ${result.limit.direction} LIMIT @ ${result.limit.entry.toFixed(2)}: ${outcome}`);
        }
      } catch (err) {
        console.error(`[scan] ${tf} failed:`, err.message);
      }
    }
    await resolveOpenSignals(); // check TP/SL on open signals
    await processZones();       // watch the zones you marked
  } catch (err) {
    console.error("[scan] tick failed:", err.message);
  } finally {
    scanning = false;
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ROUTES
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// Display only. It does not save or email. The :rr in the URL is ignored on purpose.
app.get("/smc/:rr", async (req, res) => {
  const pair = req.query.pair || "XAU/USD";
  const selectedTF = req.query.tf || "15m";
  if (!validPair(pair)) return res.json({ error: "Invalid pair." });

  try {
    const result = await analyze(pair, selectedTF);
    if (result.kind === "signal") {
      const r = result.record;
      result.body.alreadyLogged = isDuplicateSignal(r.pair, r.direction, r.ltf, r.createdTs);
    }
    res.json(result.body);
  } catch (err) {
    console.error(err);
    res.json({ error: "Analysis failed: " + err.message });
  }
});

app.get("/mtf/:pair", async (req, res) => {
  const pair = decodeURIComponent(req.params.pair);
  if (!validPair(pair)) return res.json({ error: "Invalid pair." });
  try {
    const timeframes = ["5m", "15m", "1H", "4H"];
    const results = [];
    for (const tf of timeframes) {
      const candles = await fetchCandles(pair, tf, 100); // same size as /smc so the cache is shared
      const atr = candles ? calcATR(candles) : null;
      if (!candles || !atr) { results.push({ tf, direction: "N/A" }); continue; }

      const trend = detectDominantTrend(candles);
      const choch = detectCHOCH(candles, trend);
      const mss = detectMSS(candles, trend, atr);
      const bos = detectBOS(candles, trend);
      const marketState = detectMarketState(candles, atr);
      const ex = detectTrendExhaustion(candles);

      const bias = mss || bos || (!choch && trend !== "Neutral" ? `${trend} Trend` : null);
      if (!bias) { results.push({ tf, direction: "NEUTRAL", marketState }); continue; }

      const direction = bias.includes("Bullish") ? "BUY" : "SELL";
      results.push({ tf, direction, bias, marketState, exhaustion: ex.exhausted && ex.direction === direction });
    }
    const buys = results.filter(r => r.direction === "BUY").length;
    const sells = results.filter(r => r.direction === "SELL").length;
    const overall = buys > sells ? "BUY" : sells > buys ? "SELL" : "NEUTRAL";
    const confluenceScore = `${Math.max(buys, sells)}/${timeframes.length}`;
    res.json({ pair, timeframes: results, overall, confluenceScore });
  } catch (err) {
    res.json({ error: err.message });
  }
});

// ━━━ STATS: average R per trade, with costs subtracted ━━━
// R = profit measured in units of the stop distance. -1R = full stop loss.
// Three exit styles are shown side by side so you can see which one actually pays:
//   tp1    = close everything at TP1
//   tp3    = close everything at TP3
//   thirds = close 1/3 at each TP, stop stays where it was (no breakeven)
// A trade that expired while open is valued at its last close.
function tradeR(s, model) {
  if (s.type === "LIMIT" && !s.filledTs) return null;      // never filled = not a trade
  const risk = Math.abs(s.entry - s.stopLoss);
  if (!risk) return null;
  const sign = s.direction === "BUY" ? 1 : -1;
  const m = [1, (1 + s.rr) / 2, s.rr];                     // R multiple of TP1, TP2, TP3
  const t = s.tpReached || 0;
  const stopped = s.status === "SL" || /_THEN_SL$/.test(s.status);
  const expired = /EXPIRED$/.test(s.status);               // "EXPIRED" or "TPn_EXPIRED"
  const markR = s.markPrice != null ? (sign * (s.markPrice - s.entry)) / risk : 0;

  let r;
  if (model === "thirds") {
    let sum = 0;
    for (let k = 1; k <= 3; k++) {
      if (t >= k) sum += m[k - 1];
      else if (stopped) sum += -1;
      else if (expired) sum += markR;
      else return null;                                    // still open
    }
    r = sum / 3;
  } else {
    const n = model === "tp1" ? 1 : 3;
    if (t >= n) r = m[n - 1];
    else if (stopped) r = -1;
    else if (expired) r = markR;
    else return null;                                      // still open
  }
  return r - (COSTS[s.pair] || 0) / risk;
}

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

function summarizeR(list) {
  const out = {};
  for (const model of ["tp1", "thirds", "tp3"]) {
    const rs = list.map(s => tradeR(s, model)).filter(r => r !== null);
    const total = rs.reduce((a, b) => a + b, 0);
    out[model] = {
      trades: rs.length,
      avgR: rs.length ? round(total / rs.length) : null,
      totalR: round(total),
      winPct: rs.length ? round((rs.filter(r => r > 0).length / rs.length) * 100, 1) : null,
    };
  }
  return out;
}

app.get("/stats", (req, res) => {
  const settled = list => list.filter(s => tradeR(s, "thirds") !== null);
  const market = signals.filter(s => (s.type || "MARKET") === "MARKET");
  const limits = signals.filter(s => s.type === "LIMIT");

  const stillPending = limits.filter(s => s.status === "PENDING").length;
  const decided = limits.length - stillPending;
  const filledN = limits.filter(s => s.filledTs).length;

  const closedTrades = settled(signals).length;
  res.json({
    note: closedTrades < 100
      ? "Sample too small. Do not trust avgR until 100+ closed trades."
      : "OK",
    openTrades: signals.filter(s => s.status === "OPEN").length,
    pendingLimits: stillPending,
    closedTrades,
    costPerTradeInPriceUnits: COSTS,
    exitModels: {
      tp1: "close everything at TP1",
      tp3: "close everything at TP3",
      thirds: "close 1/3 at each TP, stop never moved",
    },
    all: summarizeR(settled(signals)),
    market: summarizeR(settled(market)),
    limit: {
      created: limits.length,
      filled: filledN,
      fillRatePct: decided ? round((filledN / decided) * 100, 1) : null,
      missed: limits.filter(s => s.status === "MISSED").length,
      expiredUnfilled: limits.filter(s => s.status === "EXPIRED_UNFILLED").length,
      cancelled: limits.filter(s => /^(SUPERSEDED|CANCELLED)/.test(s.status)).length,
      ...summarizeR(settled(limits)),
    },
    marketByGrade: {
      A: summarizeR(settled(market.filter(s => s.grade === "A"))),
      B: summarizeR(settled(market.filter(s => s.grade === "B"))),
      C: summarizeR(settled(market.filter(s => s.grade === "C"))),
    },
  });
});

app.get("/signals", (req, res) => {
  const list = signals.slice(-50).reverse().map(({ display, ...rest }) => rest);
  res.json({ signals: list });
});

app.get("/candles", async (req, res) => {
  const pair = req.query.pair || "XAU/USD";
  const interval = req.query.interval || "15min";
  if (!validPair(pair)) return res.json({ candles: [] });
  const cacheKey = `candles_${pair}_${interval}`;
  const cached = getCached(cacheKey);
  if (cached) return res.json({ candles: cached });
  try {
    const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(pair)}&interval=${encodeURIComponent(interval)}&outputsize=100&timezone=UTC&apikey=${TWELVE_KEY}`;
    const data = await getJson(url);
    if (data.status === "error" || !data.values) return res.json({ candles: [] });
    const candles = data.values.map(v => ({
      time: Math.floor(parseTime(v.datetime) / 1000),
      open: parseFloat(v.open),
      high: parseFloat(v.high),
      low: parseFloat(v.low),
      close: parseFloat(v.close),
    })).reverse();
    setCache(cacheKey, candles);
    res.json({ candles });
  } catch (err) {
    res.json({ candles: [] });
  }
});

app.get("/price", async (req, res) => {
  try {
    const pair = req.query.pair || "XAU/USD";
    if (!validPair(pair)) return res.json({ error: "Invalid pair." });
    const cacheKey = `price_${pair}`;
    const cached = getCached(cacheKey);
    if (cached) return res.json({ price: cached, pair });
    const url = `https://api.twelvedata.com/price?symbol=${encodeURIComponent(pair)}&apikey=${TWELVE_KEY}`;
    const data = await getJson(url);
    if (data.price) setCache(cacheKey, data.price, PRICE_CACHE_TTL);
    res.json({ price: data.price, pair });
  } catch (err) {
    res.json({ error: "Price fetch failed" });
  }
});

app.post("/webhook", (req, res) => {
  latestSignal = { ...req.body, timestamp: new Date().toISOString() };
  res.json({ status: "ok" });
});

app.get("/signal", (req, res) => {
  if (latestSignal) res.json(latestSignal);
  else res.json({ message: "No signal yet" });
});

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ZONES TAB: you mark a zone, the server watches it and emails you at each step
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
const Zones = require("./zones.js");
const ZONES_FILE = path.join(DATA_DIR, "zones.json");
const MAX_LIVE_ZONES = 40;

function loadZones() {
  try { return JSON.parse(fs.readFileSync(ZONES_FILE, "utf8")); }
  catch { return []; }
}
const zones = loadZones();
function saveZones() {
  try { fs.writeFileSync(ZONES_FILE, JSON.stringify(zones, null, 2)); }
  catch (err) { console.error("Could not save zones:", err.message); }
}

// Every /zones route needs the key. Set ZONES_KEY in the server environment, and type the same key once on the site.
function zonesAuth(req, res, next) {
  const key = process.env.ZONES_KEY;
  if (!key) return res.status(503).json({ error: "Set ZONES_KEY in the server environment first." });
  if (req.headers["x-zones-key"] !== key) return res.status(401).json({ error: "Wrong or missing key." });
  next();
}

const isLiveZone = z => !Zones.FINAL.has(z.state) || (z.trade && z.trade.status === "OPEN");

app.get("/zones", zonesAuth, (req, res) => res.json({ zones: zones.slice().reverse() }));

app.post("/zones", zonesAuth, (req, res) => {
  const v = Zones.validateZoneInput(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  if (zones.filter(z => !Zones.FINAL.has(z.state)).length >= MAX_LIVE_ZONES) return res.status(400).json({ error: "Too many live zones. Remove some first." });
  const z = {
    id: `z_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ...v.value,
    state: "WAITING",
    createdTs: Math.ceil(Date.now() / 300000) * 300000,       // watching starts with the next closed 5m candle
    createdAt: new Date().toISOString(),
    events: [], trade: null, actualR: null,
  };
  zones.push(z);
  saveZones();
  res.json({ zone: z });
});

app.patch("/zones/:id", zonesAuth, (req, res) => {
  const z = zones.find(x => x.id === req.params.id);
  if (!z) return res.status(404).json({ error: "Zone not found" });
  const b = req.body || {};
  if ("actualR" in b) {
    if (b.actualR === null || b.actualR === "") z.actualR = null;
    else if (isFinite(Number(b.actualR))) z.actualR = Number(b.actualR);
    else return res.status(400).json({ error: "My result must be a number (in R)" });
  }
  if ("note" in b) z.note = String(b.note || "").slice(0, 300);
  saveZones();
  res.json({ zone: z });
});

app.delete("/zones/:id", zonesAuth, (req, res) => {
  const i = zones.findIndex(x => x.id === req.params.id);
  if (i === -1) return res.status(404).json({ error: "Zone not found" });
  const z = zones[i];
  if (!Zones.FINAL.has(z.state)) {                              // still waiting: stop watching it
    z.state = "REMOVED"; z.events.push({ type: "REMOVED", ts: Date.now() });
  } else if (z.trade && z.trade.status === "OPEN") {            // trade still being tracked: stop tracking it
    z.trade.status = "UNTRACKED"; z.events.push({ type: "UNTRACKED", ts: Date.now() });
  } else zones.splice(i, 1);                                    // finished: remove it from the list
  saveZones();
  res.json({ ok: true });
});

const r2 = x => (x === null || x === undefined || !isFinite(x) ? null : Math.round(x * 100) / 100);
app.get("/zones/stats", zonesAuth, (req, res) => {
  const states = {};
  zones.forEach(z => { states[z.state] = (states[z.state] || 0) + 1; });
  const closed = zones.filter(z => z.trade && ["TP", "SL", "EXPIRED"].includes(z.trade.status));
  const net = closed.map(z => z.trade.netR);
  const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const both = closed.filter(z => typeof z.actualR === "number");
  res.json({
    zonesMarked: zones.length,
    states,
    entriesFormed: zones.filter(z => z.trade).length,
    closedTrades: closed.length,
    avgSoftwareR: r2(avg(net)),
    winPct: closed.length ? r2((net.filter(r => r > 0).length / closed.length) * 100) : null,
    totalSoftwareR: r2(net.reduce((a, b) => a + b, 0)),
    compare: {
      setupsWithYourResult: both.length,
      avgSoftwareR: r2(avg(both.map(z => z.trade.netR))),
      avgYourR: r2(avg(both.map(z => z.actualR))),
    },
    note: closed.length < 30 ? "Fewer than 30 finished trades. Treat the averages as noise." : "OK",
  });
});

async function sendZoneEmail(z, e) {
  const dir = z.dir === "SELL" ? "🔴 SELL" : "🟢 BUY";
  const range = `${z.bottom} to ${z.top}${z.label ? " (" + z.label + ")" : ""}`;
  let subject, title, lines;
  if (e.type === "TOUCH") {
    subject = `📍 ${z.pair} price touched your ${z.dir} zone ${z.bottom}-${z.top}`;
    title = "Price touched your zone";
    lines = [`Zone: ${range}`, `Touch price: ${e.price}`, "Next: waiting for a 5m MSS. Nothing to do yet."];
  } else if (e.type === "MSS") {
    subject = `⚡ ${z.pair} 5m MSS confirmed on your ${z.dir} zone`;
    title = "5m MSS confirmed";
    lines = [`Zone: ${range}`, `Broken level: ${e.level}`, `Next: ${z.dir === "SELL" ? "sell" : "buy"} entry is on the retest of ${e.level} (within 1 hour).`];
  } else if (e.type === "ENTRY") {
    subject = `🎯 ${z.pair} ${z.dir} ENTRY at ${e.entry.toFixed(2)} | SL ${e.stop.toFixed(2)} | TP ${e.target.toFixed(2)}`;
    title = `${dir} entry: retest of the broken level`;
    lines = [`Zone: ${range}`, `Entry: ${e.entry.toFixed(2)}`, `Stop loss: ${e.stop.toFixed(2)} (risk ${Math.abs(e.entry - e.stop).toFixed(2)})`, `Target: ${e.target.toFixed(2)} (${e.targetTag}) = ${e.plannedR.toFixed(1)}R`, "Put the stop in MT5 as a real order. These numbers are a suggestion, you decide."];
  } else if (e.type === "RESULT") {
    subject = `${e.status === "TP" ? "✅" : "❌"} ${z.pair} ${z.dir} trade closed: ${e.status} (${e.netR >= 0 ? "+" : ""}${e.netR.toFixed(2)}R after cost)`;
    title = `Trade closed: ${e.status}`;
    lines = [`Zone: ${range}`, `Result: ${e.netR >= 0 ? "+" : ""}${e.netR.toFixed(2)}R after cost`, "Open the Zones tab and type your own result to compare."];
  } else return;
  const html = `<div style="font-family: sans-serif; background: #0a0a0f; color: white; padding: 24px; border-radius: 12px; max-width: 500px;">
    <h2 style="color: #f59e0b;">${title}</h2>
    <h3 style="color: white;">${dir} ${z.pair}</h3>
    ${lines.map(l => `<p style="color: #d1d5db; font-size: 14px;">${l}</p>`).join("")}
    <p style="color: #6b7280; font-size: 11px; margin-top: 16px;">Sent at ${new Date().toUTCString()}</p></div>`;
  try { await resend.emails.send({ from: "GoldSignal <onboarding@resend.dev>", to: [ALERT_EMAIL], subject, html }); }
  catch (err) { console.error("Zone email error:", err.message); }
}

// liquidity levels (1H and 4H swings, previous day high/low) used for the target when an entry forms
async function getTargetLevels(pair) {
  try {
    const h1 = await fetchCandles(pair, "1H", 100);
    const h4 = await fetchCandles(pair, "4H", 100);
    if (!h1 || !h4) return [];
    return Zones.buildTargetLevels(h1.map(c => ({ ...c, end: c.ts + 3600000 })), h4.map(c => ({ ...c, end: c.ts + 4 * 3600000 })), Date.now());
  } catch (err) {
    console.error("[zones] could not load levels for the target, using 3R:", err.message);
    return [];                                   // the zone is still processed, with a 3R target
  }
}

const SEND_FOR = new Set(["TOUCH", "MSS", "ENTRY"]);
async function processZones() {
  const live = zones.filter(isLiveZone);
  if (!live.length) return;
  const byPair = {};
  for (const z of live) (byPair[z.pair] ||= []).push(z);
  let changed = false;
  for (const pair of Object.keys(byPair)) {
    try {
      const raw = await fetchCandles(pair, "5m", 100);
      if (!raw || !raw.length) continue;
      const c5 = raw.map(c => ({ ...c, end: c.ts + 300000 }));
      let levels = null;
      for (const z of byPair[pair]) {
        if (!Zones.FINAL.has(z.state)) {
          const sell = z.dir === "SELL";
          const mayEnter = z.state !== "WAITING" || c5.some(c => c.ts >= z.createdTs && c.ts > (z.lastTs ?? 0) && (sell ? c.high >= z.bottom : c.low <= z.top));
          if (mayEnter && levels === null) levels = await getTargetLevels(pair);
          const before = z.lastTs;
          const evs = Zones.advanceZone(z, c5, { levels: levels || [] });
          if (z.lastTs !== before) changed = true;
          for (const e of evs) if (SEND_FOR.has(e.type)) sendZoneEmail(z, e).catch(() => {});
        }
        if (z.trade && z.trade.status === "OPEN") {
          const before = z.trade.lastTs;
          const res = Zones.evaluateZoneTrade(z, c5, COSTS[pair] || 0);
          if (z.trade.lastTs !== before) changed = true;
          if (res) sendZoneEmail(z, res).catch(() => {});
        }
      }
    } catch (err) {
      console.error(`[zones] ${pair} failed:`, err.message);
    }
  }
  if (changed) saveZones();
}

const PORT = process.env.PORT || 3001;
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    console.log(`Scanner: ${SCAN_PAIR} on [${SCAN_TFS.join(", ")}], fixed RR ${SIGNAL_RR}`);
    console.log(`Session filter: ${SESSION_START_UTC}:00 to ${SESSION_END_UTC}:00 UTC for [${SESSION_FILTER_PAIRS.join(", ")}], limit expiry ${LIMIT_EXPIRE_CANDLES} candles`);
    if (!SCAN_TFS.length) console.warn("⚠️ SCAN_TFS has no valid timeframe. Scanner will do nothing.");
    setInterval(scanTick, 30 * 1000);
    setTimeout(scanTick, 5 * 1000);
  });
} else {
  // loaded by a test or backtest script: do not start the server or the scanner
  module.exports = {
    analyze, evaluateTrade, tradeR, summarizeR, tradeBlockReason,
    logSignalIfNew, logLimitIfNew, signals, resend, setCache, fetchCandles,
    buildLimitOrder, makeLimitRecord, detectOrderBlock, detectFVG, calcATR,
    app, zones, processZones, saveZones,
    TWELVE_KEY, TF_MAP, INTERVAL_MIN,
    config: {
      SIGNAL_RR, COSTS, SESSION_START_UTC, SESSION_END_UTC, SESSION_FILTER_PAIRS,
      LIMIT_EXPIRE_CANDLES, COOLDOWN_CANDLES, EXPIRE_CANDLES,
    },
  };
}