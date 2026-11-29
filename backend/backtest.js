// BACKTEST: replays past candles through the SAME analyze() code the live scanner uses.
// Same session filter, same one-trade-per-pair rule, same limit-order rules, same costs.
// It never sends emails and never touches your real signals.json.
//
// Run from the backend folder:
//   node backtest.js                      (90 days of XAU/USD, 15m setup, downloads data from Twelve Data)
//   node backtest.js --days 60 --tf 15m
//   node backtest.js --csv gold5m.csv     (use your own 5-minute candles instead; times must be UTC)
//   node backtest.js --csv gold5m.csv --tz-offset 3   (CSV is in UTC+3, subtract 3 hours)
//   node backtest.js --refresh            (download fresh data even if a saved copy exists)

const fs = require("fs");
const os = require("os");
const path = require("path");

// keep the backtest away from the real signal log
process.env.DATA_DIR = path.join(os.tmpdir(), "goldsignal_backtest");
fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
require("dotenv").config();
process.env.RESEND_KEY = process.env.RESEND_KEY || "re_backtest_placeholder"; // never used, only stops a startup error

const S = require("./server.js");
const { INTERVAL_MIN, TF_MAP, config: CFG } = S;

// ── arguments ──
const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf("--" + name);
  if (i === -1) return def;
  return args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true;
};
const PAIR = arg("pair", "XAU/USD");
const TF = arg("tf", "15m");
const DAYS = parseInt(arg("days", "90"), 10);
const CSV = arg("csv", null);
const REFRESH = arg("refresh", false) === true;
const TZ_OFFSET = parseFloat(arg("tz-offset", "0"));
const DAYS_GIVEN = args.includes("--days");

const M5 = 5 * 60 * 1000;
const round = (x, d = 2) => (x === null || x === undefined || !isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseStamp(s) {
  s = String(s).trim().replace(/\./g, "-").replace(" ", "T");
  if (/T\d{2}:\d{2}$/.test(s)) s += ":00";
  if (!/Z$/.test(s)) s += "Z";
  return Date.parse(s);
}
const toTimeString = ts => new Date(ts).toISOString().slice(0, 19).replace("T", " ");

// ── data: Twelve Data download ──
async function downloadHistory() {
  const all = new Map();
  const wantFrom = Date.now() - DAYS * 86400000;
  let endDate = null;
  console.log(`Downloading ~${DAYS} days of ${PAIR} 5-minute candles from Twelve Data...`);

  for (let call = 1; call <= 40; call++) {
    const url =
      `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(PAIR)}&interval=5min&outputsize=5000&timezone=UTC&order=desc&apikey=${S.TWELVE_KEY}` +
      (endDate ? `&end_date=${encodeURIComponent(endDate)}` : "");
    let data = await (await fetch(url)).json();
    if (data.code === 429) { console.log("  rate limit reached, waiting 65 seconds..."); await sleep(65000); data = await (await fetch(url)).json(); }
    if (data.status === "error" || !data.values) {
      console.log("  Twelve Data said:", data.message || JSON.stringify(data));
      break;
    }
    let oldest = Infinity;
    for (const v of data.values) {
      const ts = parseStamp(v.datetime);
      oldest = Math.min(oldest, ts);
      all.set(ts, { ts, time: toTimeString(ts), open: +v.open, high: +v.high, low: +v.low, close: +v.close });
    }
    console.log(`  call ${call}: got ${data.values.length} candles, oldest ${toTimeString(oldest)} UTC`);
    if (oldest <= wantFrom || data.values.length < 5000) break;
    endDate = toTimeString(oldest);
    await sleep(9000); // stay under 8 calls per minute
  }
  return [...all.values()].sort((a, b) => a.ts - b.ts);
}

// ── data: CSV ──
function loadCsv(file) {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(l => l.trim());
  const split = l => l.split(/[,;\t]/).map(x => x.trim());
  const first = split(lines[0]);
  const hasHeader = first.some(x => /[a-z]/i.test(x));
  const out = new Map();

  if (hasHeader) {
    const names = first.map(x => x.toLowerCase());
    const idx = n => names.findIndex(x => x === n || x === "<" + n + ">");
    const iDt = ["datetime", "time", "date", "timestamp"].map(idx).find(i => i !== -1);
    const iDate = idx("date"), iTime = idx("time");
    const iO = idx("open"), iH = idx("high"), iL = idx("low"), iC = idx("close");
    if ([iO, iH, iL, iC].includes(-1) || (iDt === undefined && iDate === -1)) throw new Error("CSV header needs datetime/time + open, high, low, close");
    for (const l of lines.slice(1)) {
      const p = split(l);
      const stamp = iDate !== -1 && iTime !== -1 && iDate !== iTime ? `${p[iDate]} ${p[iTime]}` : p[iDt];
      const ts = parseStamp(stamp) - TZ_OFFSET * 3600000;
      if (!isFinite(ts)) continue;
      out.set(ts, { ts, time: toTimeString(ts), open: +p[iO], high: +p[iH], low: +p[iL], close: +p[iC] });
    }
  } else {
    // no header (MT4/MT5 style): date, time, open, high, low, close, ...
    for (const l of lines) {
      const p = split(l);
      const ts = parseStamp(`${p[0]} ${p[1]}`) - TZ_OFFSET * 3600000;
      if (!isFinite(ts)) continue;
      out.set(ts, { ts, time: toTimeString(ts), open: +p[2], high: +p[3], low: +p[4], close: +p[5] });
    }
  }
  return [...out.values()].sort((a, b) => a.ts - b.ts);
}

// ── 5m candles -> any bigger timeframe (only complete candles are kept) ──
function aggregate(c5, ratio) {
  if (ratio === 1) return c5;
  const bucketMs = M5 * ratio;
  const out = [];
  let cur = null;
  const flush = () => { if (cur && cur.n === ratio) { delete cur.n; out.push(cur); } };
  for (const c of c5) {
    const b = Math.floor(c.ts / bucketMs) * bucketMs;
    if (!cur || cur.ts !== b) {
      flush();
      cur = { ts: b, time: toTimeString(b), open: c.open, high: c.high, low: c.low, close: c.close, n: 1 };
    } else {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.n++;
    }
  }
  flush();
  return out;
}

function bootstrapCI(values, iters = 3000) {
  if (values.length < 5) return null;
  let seed = 12345;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const means = [];
  for (let i = 0; i < iters; i++) {
    let s = 0;
    for (let k = 0; k < values.length; k++) s += values[Math.floor(rnd() * values.length)];
    means.push(s / values.length);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(iters * 0.025)], means[Math.floor(iters * 0.975)]];
}

// ── reporting helpers ──
const R = (s, m) => S.tradeR(s, m);
function rowFor(list) {
  const r3 = list.map(s => R(s, "thirds"));
  return {
    trades: list.length,
    "avgR (1/3 at each TP)": round(mean(r3)),
    "avgR (all at TP1)": round(mean(list.map(s => R(s, "tp1")))),
    "avgR (all at TP3)": round(mean(list.map(s => R(s, "tp3")))),
    "win % (1/3 model)": list.length ? round((r3.filter(r => r > 0).length / list.length) * 100, 1) : null,
  };
}
function groupTable(title, list, keyFn) {
  const m = {};
  for (const s of list) (m[keyFn(s)] ||= []).push(s);
  const table = {};
  for (const k of Object.keys(m).sort()) table[k] = rowFor(m[k]);
  console.log("\n" + title);
  console.table(table);
}
const cat = t => (/Sweep/.test(t) ? "Sweep" : /OB|FVG/.test(t) ? "Zone" : "Candle");

async function main() {
  // 1. data
  let c5;
  if (CSV) {
    console.log(`Reading ${CSV} ...`);
    c5 = loadCsv(CSV);
  } else {
    const cacheFile = path.join(__dirname, `backtest_data_${PAIR.replace("/", "")}_5m.json`);
    if (!REFRESH && fs.existsSync(cacheFile)) {
      console.log(`Using saved data from ${path.basename(cacheFile)} (add --refresh to download again)`);
      c5 = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    } else {
      c5 = await downloadHistory();
      if (c5.length) fs.writeFileSync(cacheFile, JSON.stringify(c5));
    }
  }
  if (!CSV || DAYS_GIVEN) c5 = c5.filter(c => c.ts >= Date.now() - DAYS * 86400000);
  c5 = c5.filter(c => c.ts + M5 <= Date.now()); // closed candles only
  if (c5.length < 2000) { console.log(`Not enough candles (${c5.length}). Need at least 2000 five-minute candles.`); process.exit(1); }

  const diffs = [];
  for (let i = 1; i < Math.min(c5.length, 500); i++) diffs.push(c5[i].ts - c5[i - 1].ts);
  diffs.sort((a, b) => a - b);
  if (diffs[Math.floor(diffs.length / 2)] !== M5) { console.log("The candles are not 5-minute candles. Export 5-minute data."); process.exit(1); }

  console.log(`\nData: ${c5.length} candles, ${toTimeString(c5[0].ts)} to ${toTimeString(c5[c5.length - 1].ts)} UTC`);
  console.log(`Pair ${PAIR} | setup timeframe ${TF} | RR 1:${CFG.SIGNAL_RR} | cost per trade ${CFG.COSTS[PAIR] ?? 0} (price units)`);
  console.log(`Session ${CFG.SESSION_START_UTC}:00 to ${CFG.SESSION_END_UTC}:00 UTC (${CFG.SESSION_FILTER_PAIRS.join(", ")}) | limit expiry ${CFG.LIMIT_EXPIRE_CANDLES} candles`);

  // 2. build the two timeframes the live code looks at
  const { htf, ltf } = TF_MAP[TF] || TF_MAP["15m"];
  const ltfMs = INTERVAL_MIN[ltf] * 60000, htfMs = INTERVAL_MIN[htf] * 60000;
  const ltfC = aggregate(c5, INTERVAL_MIN[ltf] / 5);
  const htfC = aggregate(c5, INTERVAL_MIN[htf] / 5);

  // 3. replay, one closed candle at a time. Nothing after "now" is ever shown to the analysis.
  S.signals.length = 0;
  let hp = 0, steps = 0;
  const kinds = {};
  const blocked = {};
  const t0 = Date.now();

  for (let j = 0; j < ltfC.length; j++) {
    const T = ltfC[j].ts + ltfMs; // moment this candle closed
    while (hp < htfC.length && htfC[hp].ts + htfMs <= T) hp++;
    if (j < 100 || hp < 100) continue;

    const ltfWin = ltfC.slice(j - 99, j + 1);
    const htfWin = htfC.slice(hp - 100, hp);
    S.setCache(`${PAIR}_${htf}_100`, htfWin, 1e12);
    S.setCache(`${PAIR}_${ltf}_100`, ltfWin, 1e12);

    const result = await S.analyze(PAIR, TF);
    kinds[result.kind] = (kinds[result.kind] || 0) + 1;
    if (result.kind === "signal") {
      const o = S.logSignalIfNew(result, { now: T, dry: true });
      blocked["market:" + o] = (blocked["market:" + o] || 0) + 1;
    } else if (result.kind === "message" && result.limit) {
      const o = S.logLimitIfNew(result, { now: T, dry: true });
      blocked["limit:" + o] = (blocked["limit:" + o] || 0) + 1;
    }
    for (const s of S.signals) if (s.status === "OPEN" || s.status === "PENDING") S.evaluateTrade(s, ltfWin);

    if (++steps % 3000 === 0) console.log(`  replayed ${steps} candles...`);
  }
  console.log(`Replay finished: ${steps} candles in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // 4. results
  const all = S.signals.slice();
  const done = all.filter(s => R(s, "thirds") !== null).sort((a, b) => a.createdTs - b.createdTs);
  const market = done.filter(s => (s.type || "MARKET") === "MARKET");
  const limits = all.filter(s => s.type === "LIMIT");
  const limitDone = done.filter(s => s.type === "LIMIT");

  console.log("\n══════════ WHAT THE BOT DID ══════════");
  console.log("Candle checks:", JSON.stringify(kinds));
  console.log("What happened to each idea:", JSON.stringify(blocked));
  console.log(`Market signals logged: ${all.filter(s => (s.type || "MARKET") === "MARKET").length} | Limit orders logged: ${limits.length}`);
  const decided = limits.filter(s => s.status !== "PENDING");
  console.log(
    `Limit orders: filled ${limits.filter(s => s.filledTs).length}, ` +
    `missed ${limits.filter(s => s.status === "MISSED").length}, ` +
    `expired unfilled ${limits.filter(s => s.status === "EXPIRED_UNFILLED").length}, ` +
    `cancelled ${limits.filter(s => /^(SUPERSEDED|CANCELLED)/.test(s.status)).length}` +
    (decided.length ? ` | fill rate ${round((limits.filter(s => s.filledTs).length / decided.length) * 100, 1)}%` : "")
  );

  if (!done.length) {
    console.log("\nNo closed trades in this period. Nothing to measure. Try more days.");
    return;
  }

  console.log("\n══════════ RESULT (costs already subtracted) ══════════");
  console.log(`Closed trades: ${done.length}`);
  console.table({ "All trades": rowFor(done), "Market signals": rowFor(market), "Limit orders": rowFor(limitDone) });

  const rs = done.map(s => R(s, "thirds"));
  const ci = bootstrapCI(rs);
  if (ci) {
    console.log(`\nAverage R per trade (1/3 model): ${round(mean(rs), 3)}`);
    console.log(`95% range for the true average: ${round(ci[0], 3)} to ${round(ci[1], 3)}`);
    if (ci[0] > 0) console.log("Reading: the range is above zero. That is a good sign, but it is only past data.");
    else if (ci[1] < 0) console.log("Reading: the range is below zero. In this period the system lost money after costs.");
    else console.log("Reading: the range includes zero. You CANNOT tell this apart from luck yet.");
  }
  if (done.length < 100) console.log(`Warning: only ${done.length} trades. Under 100 trades the average is mostly noise.`);

  let eq = 0, peak = 0, dd = 0, streak = 0, worstStreak = 0;
  for (const r of rs) {
    eq += r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq);
    streak = r < 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak);
  }
  console.log(`Total: ${round(eq)}R | worst drop from a peak: ${round(dd)}R | longest losing streak: ${worstStreak} trades`);

  // 5. where does it work and where does it not
  groupTable("By direction", done, s => s.direction);
  groupTable("By grade (market signals only)", market, s => s.grade || "-");
  groupTable("By entry model (which groups agreed)", done, s => [...new Set((s.groups || []).map(cat))].sort().join("+"));
  groupTable("By time of day, UTC (when the signal was made)", done, s => {
    const h = new Date(s.createdTs + ltfMs).getUTCHours();
    return h < 10 ? "07-10" : h < 13 ? "10-13" : h < 16 ? "13-16" : "16-20+";
  });
  groupTable("By month", done, s => new Date(s.createdTs).toISOString().slice(0, 7));
  groupTable("How the trade ended", done, s => s.status);

  // 6. every trade to a file so you can open it in Excel
  const file = path.join(__dirname, `backtest_trades_${PAIR.replace("/", "")}_${TF}.csv`);
  const rows = ["id,type,direction,grade,groups,created_utc,filled_utc,status,tp_reached,entry,stop,tp1,tp2,tp3,R_tp1,R_thirds,R_tp3"];
  for (const s of done) {
    rows.push([
      s.id, s.type || "MARKET", s.direction, s.grade || "", `"${(s.groups || []).join(" + ")}"`,
      toTimeString(s.createdTs + ltfMs), s.filledTs ? toTimeString(s.filledTs) : "", s.status, s.tpReached,
      round(s.entry), round(s.stopLoss), round(s.tp1), round(s.tp2), round(s.tp3),
      round(R(s, "tp1"), 3), round(R(s, "thirds"), 3), round(R(s, "tp3"), 3),
    ].join(","));
  }
  fs.writeFileSync(file, rows.join("\n"));
  console.log(`\nEvery trade saved to ${path.basename(file)}`);

  console.log("\nWhat this does NOT include: real broker fills, news spikes, requotes, or a different price feed.");
  console.log("It trades at the candle close. Live entries are usually a little worse. Treat results as an upper limit.");
}

main().catch(err => { console.error("Backtest failed:", err.message); process.exit(1); });