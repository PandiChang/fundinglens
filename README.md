# FundingLens

**FundingLens scans Drift perpetual funding rates on Solana, ranks delta-neutral carry opportunities by their 24-hour average funding, and flags the risks before you trade.**

## The problem

Funding rates on Solana perps change every hour and differ widely between markets. A trader who wants to earn funding (instead of paying it) has to open several exchange tabs, annualize each rate by hand, and still has no quick read on whether an extreme rate is a real opportunity or a trap — extreme funding often reverses within the hour, and thin markets eat the edge in slippage. FundingLens puts the scan, the ranking, and the risk flags on one page.

## What it does

- **Market table** — for each tracked perp market: mark price, the latest funding rate (annualized), the 24-hour average funding rate (annualized), open interest when the source provides it, and the 1-hour change in funding (in percentage points, shown only when a print from about an hour earlier exists).
- **Carry opportunity ranking** — markets sorted by absolute 24-hour average annualized funding (falling back to the latest print when the feed gives no history), because a single hourly print is noisy and often reverses. For each one it states the delta-neutral direction (short perp / long spot when funding is positive, long perp / short spot when negative), an estimated annualized yield net of an assumed 0.20% round-trip cost (the one-off cost is charged once against the annualized figure, i.e. assuming a one-year hold), and per-market risk flags.
- **Risk notes** — funding reversal, liquidity, basis, and execution risks are spelled out next to the numbers, not buried in fine print.

FundingLens is a read-only information tool: it does not execute trades, connect to a wallet, or hold funds.

## Data source

- Live mode: the Drift public data API (`https://data.api.drift.trade/fundingRates`), fetched directly from the browser. Hourly funding is computed as `fundingRate / oraclePriceTwap` and annualized as hourly × 24 × 365.
- Fallback: if the API cannot be reached, the page runs on a built-in sample snapshot and labels itself **"Demo data"** in the header, with a note that the numbers are a sample snapshot, not live market data. The badge always shows which mode you are looking at (loading, live, partial live, or demo), and live mode shows the timestamp of the newest funding record it received.
- Open interest is part of the sample snapshot; the Drift funding feed used here does not include open interest, so the open-interest column is hidden in live mode rather than shown as a column of `n/a`.

## How it differs

- **Versus a trading terminal:** terminals are built for placing orders on one venue. FundingLens is built for one decision — *where is funding mispriced right now, and what can go wrong if I collect it?* — and deliberately stops before execution.

## Run it locally

No build step, no dependencies. From this directory:

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000 in a browser. The three files (`index.html`, `app.js`, `style.css`) can also be deployed as-is to GitHub Pages or any static host.

## Status

Hackathon demo build for the Solana Perps & Prediction Markets Hackathon. Single-venue live feed (Drift) with sample-data fallback; multi-venue feeds are future work, not a current feature.
