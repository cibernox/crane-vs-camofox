# crane-vs-camofox

A small, reproducible benchmark comparing **[Crane](https://zig-whatwg.github.io/crane-www/)**
(a headless web-platform engine written in Zig on V8 — no layout, no paint, no
screenshots) against **[CamoFox](https://github.com/redf0x1/camofox-browser)**
(a Camoufox/Firefox anti-detection browser driven over HTTP) as **page crawlers**.

Both engines are pointed at the same 100 URLs across 100 distinct domains
(JS-heavy: SPA docs, news, media, SaaS marketing), fetched with concurrency 10
and a 30 s per-page timeout, sequentially, while a second-granularity RSS
sampler watches the browser process tree.

## Results (2026-12-04, Apple Silicon MacBook, macOS 27.2)

`crane-nightly 2026-12-04 (11515eab1)` · CamoFox via camofox-browser REST API ·
`results/` has every raw datapoint.

| | Crane (c=10) | Crane (c=5 control) | CamoFox (c=10) |
|---|---|---|---|
| Pages loaded | 34/100 | 44/100 | **64/100** |
| Wall time | 214 s | 389 s | **150 s** |
| Throughput | 28 pg/min | 15 pg/min | **40 pg/min** |
| Per-page median | 11.5 s | 7.1 s | **7.2 s** |
| Memory mean | 0.9 GB | 0.7 GB | 4.2 GB |
| Memory peak | **1.4 GB** | **1.5 GB** | 7.9 GB |

**Winner for crawling today: CamoFox** (~1.7× throughput, 2× pages loaded, doesn't
wedge). **Winner on memory: Crane, by ~5×** — and on the 41 pages both managed to
load, per-page times were effectively a tie (median 6.9 s vs 6.5 s, head-to-head
wins 22–19).

### The real finding: both degrade, for different reasons

Success rate per quarter of the run:

| | pages 1–25 | 26–50 | 51–75 | 76–100 |
|---|---|---|---|---|
| Crane (c=10) | 24/25 | 9/25 | 1/25 | 0/25 |
| CamoFox | 25/25 | 24/25 | 15/25 | 0/25 |

- **Crane's CDP daemon wedges** after ~25–30 pages: later pages die in
  `Target.createTarget` timeouts (38×) with RSS flat at ~1 GB — a
  target/session leak, not resource pressure. Halving concurrency only delays
  it. Crane's *healthy* pages are fast (first 25 pages averaged **4.1 s** at
  c=5) and it never OOMs. Filed-worthy upstream; until fixed, restart the
  daemon every ~25 pages.
- **CamoFox collapses from resource exhaustion**: RSS peaks at **7.9 GB**, then
  a chain of 27 timeouts across ~25 *different, healthy* domains plus
  `Browser session expired` errors. A mid-crawl browser restart would likely
  let it finish.
- CamoFox loaded everything Crane did, plus 30 more URLs. Zero URLs loaded by
  Crane failed under CamoFox.

Caveats: Crane ran first (CamoFox got a warm OS DNS cache); CamoFox does full
layout/paint/images while Crane renders nothing, so per-page times are not
identical workloads; ~19 of the URLs bot-wall plain curl (both browsers saw the
identical list, and each failed fast on 403s).

## Layout

```
run.sh          # orchestrates the sequential benchmark (crane → cooldown → camofox)
bench.mjs       # one harness, two engines: Crane over raw CDP, CamoFox over REST
sampler.sh      # RSS sampler (explicit PIDs + children + pgrep pattern), CSV out
check.sh        # curl reachability sanity check (used to curate the URL list)
urls.txt        # the 100 URLs, one per line, one per domain
results/        # raw output of this run: *-results.jsonl, *-mem.csv, *-summary.json, logs
```

## Reproduce

Requirements:

- macOS or Linux (arm64/x86_64)
- **Crane nightly**: `curl -fsSL https://raw.githubusercontent.com/zig-whatwg/crane/main/install | bash`
- **Node ≥ 21** (uses the global `WebSocket`)
- A running **camofox-browser** server (`CAMOFOX_URL` env var, default
  `http://localhost:9377`). If it runs on another host, the memory sampler
  obviously only sees the local server process — sample remotely for honest
  memory numbers.

```bash
bash run.sh                      # full sequential benchmark -> results/ + summary on stdout
node bench.mjs crane  --out results/crane    # one engine only
node bench.mjs camofox --concurrency 5 --limit 20   # knobs
bash sampler.sh out.csv 2 "" 'crane-nightly'        # standalone sampler
```

Scoring rules (`bench.mjs`): a page counts as loaded when the load event fires
(Crane: `Page.loadEventFired` via CDP; CamoFox: the navigate call, which waits
for load); 30 s timeout; fresh target/tab per URL; per-page time = create
target/tab → load (→ close is outside the timer). Crane needs
`--accept-insecure-certs` (its bundled CA store currently rejects every HTTPS
certificate; tracked on the Crane repo).

## Use for your own comparison

Edit `urls.txt` (keep one domain per URL if bot-walls are a concern) and
`run.sh`'s patterns if you swap engines. Everything else is flags.

MIT licensed. Data is from one machine on one day — re-run before quoting.
