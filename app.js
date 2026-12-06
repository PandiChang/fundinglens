'use strict';

/*
 * FundingLens — Solana perp funding-rate scanner.
 *
 * Data strategy:
 *  1. Try the Drift public data API from the browser
 *     (GET https://data.api.drift.trade/fundingRates?marketSymbol=<SYM>-PERP).
 *     The endpoint returns hourly funding records; the hourly funding % is
 *     fundingRate / oraclePriceTwap (both fields share the same 1e6 scale,
 *     so the ratio is scale-free). Values that fail sanity checks are dropped.
 *  2. If no market can be loaded (offline, API down, CORS, ...), fall back to
 *     the built-in sample snapshot below and label the page "Demo data".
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
// hourlyRatePct: funding per hour, in percent. oiUsd: open interest in USD.
var SAMPLE_MARKETS = [
  { symbol: 'SOL-PERP',  markPrice: 138.42, hourlyRatePct:  0.0142, oiUsd: 48200000, prevHourlyRatePct:  0.0118 },
  { symbol: 'BTC-PERP',  markPrice: 97410,  hourlyRatePct:  0.0091, oiUsd: 61500000, prevHourlyRatePct:  0.0095 },
  { symbol: 'ETH-PERP',  markPrice: 3412.5, hourlyRatePct:  0.0104, oiUsd: 39800000, prevHourlyRatePct:  0.0089 },
  { symbol: 'JUP-PERP',  markPrice: 0.5123, hourlyRatePct: -0.0215, oiUsd:  6400000, prevHourlyRatePct: -0.0170 },
  { symbol: 'WIF-PERP',  markPrice: 1.842,  hourlyRatePct:  0.0278, oiUsd:  9100000, prevHourlyRatePct:  0.0312 },
  { symbol: 'PYTH-PERP', markPrice: 0.1642, hourlyRatePct:  0.0063, oiUsd:  2800000, prevHourlyRatePct:  0.0061 },
  { symbol: 'JTO-PERP',  markPrice: 2.914,  hourlyRatePct: -0.0084, oiUsd:  3600000, prevHourlyRatePct: -0.0066 },
  { symbol: 'HYPE-PERP', markPrice: 34.27,  hourlyRatePct:  0.0189, oiUsd: 12700000, prevHourlyRatePct:  0.0155 }
];

function annualizedPct(hourlyRatePct) {
  return hourlyRatePct * 24 * 365;
}

function fmtPct(x, digits) {
  if (typeof x !== 'number' || !isFinite(x)) return 'n/a';
  var sign = x > 0 ? '+' : '';
  return sign + x.toFixed(digits) + '%';
}

function fmtUsd(x) {
  if (typeof x !== 'number' || !isFinite(x)) return 'n/a';
  if (x >= 1e6) return '$' + (x / 1e6).toFixed(1) + 'M';
  if (x >= 1e3) return '$' + (x / 1e3).toFixed(1) + 'K';
  return '$' + x.toFixed(2);
}

function fmtPrice(x) {
  if (typeof x !== 'number' || !isFinite(x)) return 'n/a';
  if (x >= 1000) return x.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (x >= 1) return x.toFixed(3);
  return x.toFixed(4);
}

function riskFlags(m) {
  var flags = [];
  var ann = Math.abs(annualizedPct(m.hourlyRatePct));
  if (ann > 150) flags.push('High reversal risk: extreme funding rarely persists');
  else if (ann > 60) flags.push('Elevated reversal risk');
  if (m.oiUsd != null && m.oiUsd < 5000000) flags.push('Thin liquidity (low open interest)');
  if (Math.abs(m.hourlyRatePct - m.prevHourlyRatePct) > 0.005) flags.push('Rate moving fast in the last hour');
  flags.push('Basis risk on the spot hedge');
  return flags;
}

function render(markets, isLive) {
  var badge = document.getElementById('data-status');
  badge.textContent = isLive ? 'Live data — Drift' : 'Demo data';
  badge.className = 'badge ' + (isLive ? 'badge-live' : 'badge-demo');
  document.getElementById('last-updated').textContent =
    'Updated ' + new Date().toLocaleTimeString('en-US');

  var mtbody = document.querySelector('#market-table tbody');
  mtbody.innerHTML = '';
  markets.forEach(function (m) {
    var change = (m.hourlyRatePct - m.prevHourlyRatePct) * 24 * 365; // annualized pts
    var tr = document.createElement('tr');
    tr.innerHTML =
      '<td>' + m.symbol + '</td>' +
      '<td>' + fmtPrice(m.markPrice) + '</td>' +
      '<td class="' + (m.hourlyRatePct >= 0 ? 'pos' : 'neg') + '">' + fmtPct(annualizedPct(m.hourlyRatePct), 1) + '</td>' +
      '<td>' + fmtUsd(m.oiUsd) + '</td>' +
      '<td class="' + (change >= 0 ? 'pos' : 'neg') + '">' + fmtPct(change, 1) + '</td>';
    mtbody.appendChild(tr);
  });

  var opps = markets.slice().sort(function (a, b) {
    return Math.abs(annualizedPct(b.hourlyRatePct)) - Math.abs(annualizedPct(a.hourlyRatePct));
  });
  var otbody = document.querySelector('#opp-table tbody');
  otbody.innerHTML = '';
  opps.forEach(function (m, i) {
    var gross = Math.abs(annualizedPct(m.hourlyRatePct));
    // The round-trip cost is one-off; deducting it once from the annualized
    // figure implicitly assumes a one-year hold (stated in the page copy).
    var net = gross - ROUND_TRIP_COST_PCT;
    var direction = !isFinite(m.hourlyRatePct)
      ? 'Direction unavailable — funding data missing'
      : m.hourlyRatePct > 0
        ? 'Short perp / long spot (collect funding from longs)'
        : m.hourlyRatePct < 0
          ? 'Long perp / short spot (collect funding from shorts)'
          : 'No carry — funding is zero, neither side collects';
    var tr = document.createElement('tr');
    tr.innerHTML =
      '<td>' + (i + 1) + '</td>' +
      '<td>' + m.symbol + '</td>' +
      '<td>' + direction + '</td>' +
      '<td class="' + (net >= 0 ? 'pos' : 'neg') + '">' + fmtPct(net, 1) + ' gross ' + fmtPct(gross, 1) + '</td>' +
      '<td>' + riskFlags(m).join('; ') + '</td>';
    otbody.appendChild(tr);
  });
}

function fetchWithTimeout(url) {
  return new Promise(function (resolve, reject) {
    var timer = setTimeout(function () { reject(new Error('timeout')); }, FETCH_TIMEOUT_MS);
    fetch(url).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) { reject(new Error('HTTP ' + r.status)); return; }
      r.json().then(resolve, reject);
    }, function (e) { clearTimeout(timer); reject(e); });
  });
}

// Parse one market's funding-rate records into a market row, or return null.
function parseMarket(symbol, data) {
  var records = data && (data.records || data.fundingRates || data);
  if (!Array.isArray(records) || records.length === 0) return null;
  var latest = records[records.length - 1];
  if (!latest) return null;
  var prev = records.length > 1 && records[records.length - 2] ? records[records.length - 2] : latest;
  function num(v) { var n = parseFloat(v); return isFinite(n) ? n : null; }
  var fr = num(latest.fundingRate), twap = num(latest.oraclePriceTwap);
  var pfr = num(prev.fundingRate), ptwap = num(prev.oraclePriceTwap);
  var mark = num(latest.markPriceTwap) || twap;
  if (fr === null || !twap) return null;
  var hourlyPct = (fr / twap) * 100;
  var prevHourlyPct = (pfr !== null && ptwap) ? (pfr / ptwap) * 100 : hourlyPct;
  // Sanity: hourly funding beyond +/-1% is not plausible for these markets.
  if (Math.abs(hourlyPct) > 1 || Math.abs(prevHourlyPct) > 1) return null;
  // Prices in the feed are scaled by 1e6, so always unscale: a bare
  // threshold test breaks sub-$1 markets (e.g. a $0.1642 price arrives as
  // 164200, which is below 1e6 and would otherwise be shown 1e6x too large).
  var markPrice = mark / 1e6;
  if (!(markPrice > 0)) return null;
  return {
    symbol: symbol + '-PERP',
    markPrice: markPrice,
    hourlyRatePct: hourlyPct,
    oiUsd: null, // open interest is not part of this feed
    prevHourlyRatePct: prevHourlyPct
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

function refresh() {
  loadLive().then(function (rows) {
    if (rows.length > 0) render(rows, true);
    else render(SAMPLE_MARKETS, false);
  }).catch(function () {
    render(SAMPLE_MARKETS, false);
  });
}

document.getElementById('refresh-btn').addEventListener('click', refresh);
refresh();
