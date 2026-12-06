'use strict';

/*
 * FundingLens — Solana perp funding-rate scanner.
 *
 * Data strategy:
 *  1. Try the Drift public data API from the browser
 *     (GET https://data.api.drift.trade/fundingRates?marketSymbol=<SYM>-PERP).
 *     The endpoint returns hourly funding records; the hourly funding % is
 *     fundingRate / oraclePriceTwap (both fields share the same 1e6 scale,
 *     so the ratio is scale-free). Records are sorted by timestamp, checked
 *     to belong to the requested market, and used for three figures: the
 *     latest hourly rate, the 1-hour change (only when a record ~1h older
 *     exists), and the 24-hour average rate, which is the primary ranking
 *     signal for carry opportunities (a single hourly print is noisy).
 *  2. If no market can be loaded (offline, API down, CORS, ...), fall back to
 *     the built-in sample snapshot below and label the page accordingly.
 *
 * Note (2026-12-06): the Drift data API could not be reached from the build
 * sandbox (connection failures on every candidate endpoint), so the live
 * parsing path is written defensively against the documented response shape
 * and is exercised end-to-end via the fallback path. See PROGRESS.md.
 */

var DRIFT_FUNDING_URL = 'https://data.api.drift.trade/fundingRates';
var SYMBOLS = ['SOL', 'BTC', 'ETH', 'JUP', 'WIF', 'PYTH', 'JTO', 'HYPE'];
var FETCH_TIMEOUT_MS = 6000;
var ROUND_TRIP_COST_PCT = 0.20; // assumed combined fees for both legs, in %

// Built-in sample snapshot (clearly labeled in the UI when used).
// hourlyRatePct / avg24hRatePct: funding per hour, in percent.
// oiUsd: open interest in USD (sample snapshot only; the live feed has none).
var SAMPLE_MARKETS = [
  { symbol: 'SOL-PERP',  markPrice: 138.42, hourlyRatePct:  0.0142, avg24hRatePct:  0.0119, oiUsd: 48200000, prevHourlyRatePct:  0.0118 },
  { symbol: 'BTC-PERP',  markPrice: 97410,  hourlyRatePct:  0.0091, avg24hRatePct:  0.0093, oiUsd: 61500000, prevHourlyRatePct:  0.0095 },
  { symbol: 'ETH-PERP',  markPrice: 3412.5, hourlyRatePct:  0.0104, avg24hRatePct:  0.0097, oiUsd: 39800000, prevHourlyRatePct:  0.0089 },
  { symbol: 'JUP-PERP',  markPrice: 0.5123, hourlyRatePct: -0.0215, avg24hRatePct: -0.0189, oiUsd:  6400000, prevHourlyRatePct: -0.0170 },
  { symbol: 'WIF-PERP',  markPrice: 1.842,  hourlyRatePct:  0.0278, avg24hRatePct:  0.0196, oiUsd:  9100000, prevHourlyRatePct:  0.0312 },
  { symbol: 'PYTH-PERP', markPrice: 0.1642, hourlyRatePct:  0.0063, avg24hRatePct:  0.0062, oiUsd: 2800000,  prevHourlyRatePct:  0.0061 },
  { symbol: 'JTO-PERP',  markPrice: 2.914,  hourlyRatePct: -0.0084, avg24hRatePct: -0.0075, oiUsd: 3600000,  prevHourlyRatePct: -0.0066 },
  { symbol: 'HYPE-PERP', markPrice: 34.27,  hourlyRatePct:  0.0189, avg24hRatePct:  0.0168, oiUsd: 12700000, prevHourlyRatePct:  0.0155 }
];

function annualizedPct(hourlyRatePct) {
  return hourlyRatePct * 24 * 365;
}

// The rate an opportunity is ranked and sized by: the 24h average when the
// feed provides enough history, otherwise the latest hourly print.
function basisRatePct(m) {
  return (m.avg24hRatePct != null && isFinite(m.avg24hRatePct)) ? m.avg24hRatePct : m.hourlyRatePct;
}

function fmtPct(x, digits) {
  if (typeof x !== 'number' || !isFinite(x)) return 'n/a';
  var sign = x > 0 ? '+' : '';
  return sign + x.toFixed(digits) + '%';
}

// A difference of two percentages is percentage points, not a percent.
function fmtPts(x, digits) {
  if (typeof x !== 'number' || !isFinite(x)) return 'n/a';
  var sign = x > 0 ? '+' : '';
  return sign + x.toFixed(digits) + ' pts';
}

function fmtUsd(x) {
  if (typeof x !== 'number' || !isFinite(x)) return 'n/a';
  if (x >= 1e6) return '$' + (x / 1e6).toFixed(1) + 'M';
  if (x >= 1e3) {
    if ((x / 1e3).toFixed(1) === '1000.0') return '$1.0M';
    return '$' + (x / 1e3).toFixed(1) + 'K';
  }
  return '$' + x.toFixed(2);
}

function fmtPrice(x) {
  if (typeof x !== 'number' || !isFinite(x)) return 'n/a';
  if (x >= 1000) return x.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (x >= 1) return x.toFixed(2);
  if (x >= 0.01) return x.toFixed(4);
  // Tiny prices: fixed 8 decimals with trailing zeros trimmed, so a real
  // price like 0.0000123 never renders as "0.0000".
  return x.toFixed(8).replace(/0+$/, '').replace(/\.$/, '.0');
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function riskFlags(m) {
  var flags = [];
  var ann = Math.abs(annualizedPct(basisRatePct(m)));
  if (ann > 150) flags.push('High reversal risk: extreme funding rarely persists');
  else if (ann > 60) flags.push('Elevated reversal risk');
  if (m.extremeRate) flags.push('Latest print beyond ±1%/h — outside the normal range, verify before acting');
  if (m.oiUsd != null && m.oiUsd < 5000000) flags.push('Thin liquidity (low open interest)');
  if (m.prevHourlyRatePct != null && Math.abs(m.hourlyRatePct - m.prevHourlyRatePct) > 0.005) {
    flags.push('Rate moving fast in the last hour');
  }
  flags.push('Basis risk on the spot hedge');
  return flags;
}

function render(markets, mode, dataTs) {
  // mode: 'live' | 'partial' | 'demo'
  var badge = document.getElementById('data-status');
  var updated = document.getElementById('last-updated');
  if (mode === 'demo') {
    badge.textContent = 'Demo data';
    badge.className = 'badge badge-demo';
    updated.textContent = 'Sample snapshot — illustrative numbers, not live market data';
  } else {
    badge.textContent = mode === 'partial'
      ? 'Live data — Drift (partial: ' + markets.length + '/' + SYMBOLS.length + ' markets)'
      : 'Live data — Drift';
    badge.className = 'badge badge-live';
    updated.textContent = dataTs
      ? 'Data as of ' + new Date(dataTs * 1000).toLocaleTimeString('en-US')
      : 'Fetched at ' + new Date().toLocaleTimeString('en-US');
  }

  // The live feed carries no open interest; hide that column rather than
  // showing a full column of n/a. It is shown in demo mode (sample data).
  var showOi = markets.some(function (m) { return m.oiUsd != null; });
  document.getElementById('oi-th').style.display = showOi ? '' : 'none';

  var mtbody = document.querySelector('#market-table tbody');
  mtbody.innerHTML = '';
  markets.forEach(function (m) {
    var change = (m.prevHourlyRatePct != null)
      ? (m.hourlyRatePct - m.prevHourlyRatePct) * 24 * 365 // percentage points of the annualized rate
      : null;
    var tr = document.createElement('tr');
    tr.innerHTML =
      '<td>' + esc(m.symbol) + '</td>' +
      '<td>' + fmtPrice(m.markPrice) + '</td>' +
      '<td class="' + (m.hourlyRatePct >= 0 ? 'pos' : 'neg') + '">' + fmtPct(annualizedPct(m.hourlyRatePct), 1) + '</td>' +
      '<td>' + fmtPct(m.avg24hRatePct != null ? annualizedPct(m.avg24hRatePct) : null, 1) + '</td>' +
      (showOi ? '<td>' + fmtUsd(m.oiUsd) + '</td>' : '') +
      '<td' + (change === null ? '' : ' class="' + (change >= 0 ? 'pos' : 'neg') + '"') + '>' + fmtPts(change, 1) + '</td>';
    mtbody.appendChild(tr);
  });

  var opps = markets.slice().sort(function (a, b) {
    var d = Math.abs(annualizedPct(basisRatePct(b))) - Math.abs(annualizedPct(basisRatePct(a)));
    if (d !== 0) return d;
    var oiA = a.oiUsd == null ? -1 : a.oiUsd;
    var oiB = b.oiUsd == null ? -1 : b.oiUsd;
    if (oiB !== oiA) return oiB - oiA;
    return a.symbol < b.symbol ? -1 : 1;
  });
  var otbody = document.querySelector('#opp-table tbody');
  otbody.innerHTML = '';
  opps.forEach(function (m, i) {
    var basis = basisRatePct(m);
    var gross = Math.abs(annualizedPct(basis));
    // The round-trip cost is one-off; deducting it once from the annualized
    // figure implicitly assumes a one-year hold (stated in the page copy).
    var net = gross - ROUND_TRIP_COST_PCT;
    var direction = !isFinite(basis)
      ? 'Direction unavailable — funding data missing'
      : basis > 0
        ? 'Short perp / long spot (collect funding from longs)'
        : basis < 0
          ? 'Long perp / short spot (collect funding from shorts)'
          : 'No carry — funding is zero, neither side collects';
    var tr = document.createElement('tr');
    if (net <= 0) tr.className = 'dim';
    tr.innerHTML =
      '<td>' + (i + 1) + '</td>' +
      '<td>' + esc(m.symbol) + '</td>' +
      '<td>' + direction + '</td>' +
      '<td>' + fmtPct(m.avg24hRatePct != null ? annualizedPct(m.avg24hRatePct) : null, 1) + '</td>' +
      '<td class="' + (net >= 0 ? 'pos' : 'neg') + '">net ' + fmtPct(net, 1) + ' (gross ' + fmtPct(gross, 1) + ')</td>' +
      '<td>' + riskFlags(m).join('; ') + '</td>';
    otbody.appendChild(tr);
  });
}

function fetchWithTimeout(url) {
  // One budget covers headers AND body parsing: if the body stalls, the
  // abort still fires and the caller falls back instead of hanging forever.
  var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, FETCH_TIMEOUT_MS);
  return fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (data) {
    clearTimeout(timer);
    return data;
  }, function (e) {
    clearTimeout(timer);
    throw e;
  });
}

function num(v) { var n = parseFloat(v); return isFinite(n) ? n : null; }

// Parse one market's funding-rate records into a market row, or return null.
function parseMarket(symbol, data) {
  var records = data && (data.records || data.fundingRates || data);
  if (!Array.isArray(records) || records.length === 0) return null;
  var want = symbol + '-PERP';
  var pts = [];
  records.forEach(function (rec) {
    if (!rec) return;
    // If a record names its market, it must be the one we asked for;
    // a feed that ignores the marketSymbol parameter must not let one
    // market's rates masquerade as another's.
    var name = rec.marketSymbol || rec.marketName || rec.symbol || null;
    if (name && name !== want) return;
    var fr = num(rec.fundingRate), twap = num(rec.oraclePriceTwap);
    if (fr === null || !twap) return;
    var hourlyPct = (fr / twap) * 100;
    if (Math.abs(hourlyPct) > 25) return; // garbage print, not a market signal
    var ts = num(rec.ts);
    if (ts !== null && ts > 1e12) ts = ts / 1000; // normalize ms -> s
    var mark = num(rec.markPriceTwap) || twap;
    pts.push({ ts: ts, hourlyPct: hourlyPct, mark: mark });
  });
  if (pts.length === 0) return null;

  // Never trust the feed's ordering: sort by timestamp when we have them.
  var allHaveTs = pts.every(function (p) { return p.ts !== null; });
  if (allHaveTs) pts.sort(function (a, b) { return a.ts - b.ts; });

  var latest = pts[pts.length - 1];

  // Previous print: with timestamps, require a record roughly one hour
  // older (30–90 min); otherwise the "1h change" figure would be fiction.
  var prevHourlyPct = null;
  if (latest.ts !== null) {
    for (var i = pts.length - 2; i >= 0; i--) {
      var gap = latest.ts - pts[i].ts;
      if (gap >= 1800 && gap <= 5400) { prevHourlyPct = pts[i].hourlyPct; break; }
      if (gap > 5400) break;
    }
  } else if (pts.length > 1) {
    prevHourlyPct = pts[pts.length - 2].hourlyPct;
  }

  // 24h average over the records inside the trailing 24h window.
  var avg24hPct = null;
  if (latest.ts !== null) {
    var windowPts = pts.filter(function (p) { return p.ts !== null && p.ts >= latest.ts - 86400; });
    if (windowPts.length >= 3) {
      var sum = 0;
      windowPts.forEach(function (p) { sum += p.hourlyPct; });
      avg24hPct = sum / windowPts.length;
    }
  }

  // Prices in the feed are scaled by 1e6, so always unscale: a bare
  // threshold test breaks sub-$1 markets (e.g. a $0.1642 price arrives as
  // 164200, which is below 1e6 and would otherwise be shown 1e6x too large).
  var markPrice = latest.mark / 1e6;
  if (!(markPrice > 0)) return null;
  return {
    symbol: want,
    markPrice: markPrice,
    hourlyRatePct: latest.hourlyPct,
    avg24hRatePct: avg24hPct,
    oiUsd: null, // open interest is not part of this feed; column hides in live mode
    prevHourlyRatePct: prevHourlyPct,
    extremeRate: Math.abs(latest.hourlyPct) > 1,
    dataTs: latest.ts
  };
}

function loadLive() {
  var jobs = SYMBOLS.map(function (sym) {
    return fetchWithTimeout(DRIFT_FUNDING_URL + '?marketSymbol=' + sym + '-PERP')
      .then(function (data) { return parseMarket(sym, data); })
      .catch(function () { return null; });
  });
  return Promise.all(jobs).then(function (rows) {
    return rows.filter(function (r) { return r !== null; });
  });
}

var refreshSeq = 0;
function refresh() {
  var seq = ++refreshSeq;
  var badge = document.getElementById('data-status');
  var btn = document.getElementById('refresh-btn');
  badge.textContent = 'Loading…';
  badge.className = 'badge badge-loading';
  btn.disabled = true;
  loadLive().then(function (rows) {
    if (seq !== refreshSeq) return; // a newer refresh superseded this one
    btn.disabled = false;
    if (rows.length > 0) {
      var ts = null;
      rows.forEach(function (r) { if (r.dataTs && (ts === null || r.dataTs > ts)) ts = r.dataTs; });
      render(rows, rows.length < SYMBOLS.length ? 'partial' : 'live', ts);
    } else {
      render(SAMPLE_MARKETS, 'demo', null);
    }
  }).catch(function () {
    if (seq !== refreshSeq) return;
    btn.disabled = false;
    render(SAMPLE_MARKETS, 'demo', null);
  });
}

document.getElementById('refresh-btn').addEventListener('click', refresh);
refresh();
