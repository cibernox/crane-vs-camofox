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
degrade.mjs     # daemon-degradation stress: shared-daemon cycling vs fresh-daemon control
verify.mjs      # cross-check URLs with headless Chrome (CDP), CamoFox and plain curl
sampler.sh      # RSS sampler (explicit PIDs + children + pgrep pattern), CSV out
check.sh        # curl reachability sanity check (used to curate the URL list)
urls.txt        # the 100 URLs, one per line, one per domain
candidates.txt  # the 21 URLs no engine ever loaded (verify.mjs / degrade.mjs input)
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

## 2026-12-06 follow-up: the daemon degrades, it doesn't die

Re-running the Crane leg on `crane-nightly 2026-12-06 (462dfd2c2)`:
`Target.createTarget` no longer hard-wedges (0 timeouts vs 38 on 12-04) and the
daemon survives all 100 pages, but the failure mode shifted to **per-page
hangs**: 47/100 loaded (vs 34), with 40× hard-deadline + 11× timeout.

Cross-checking the 21 URLs no engine ever loaded, with headless Chrome 158 (CDP)
and CamoFox as controls (`verify.mjs`):

- **Chrome: 21/21 in 13 s. CamoFox: 21/21 in 15 s. Plain curl: 17/21 get 200**
  (4 are TLS-fingerprint bot-walls). **No URL in the list is genuinely down.**
- Crane, batch at c=5 against one shared daemon: **8/21**, all failures
  30-something-second hangs.
- Crane, **fresh daemon per page, serial** (`crane-fresh.jsonl`): **18/21 within
  40 s**; the other 3 complete in 40–65 s. Same pages, same network.

So the 12-06 bug is **daemon state degradation under concurrency**, not page
complexity: pages that load in 1–8 s fresh stall near the deadline once the
daemon has serviced a batch. Until fixed upstream, a shared-daemon crawl
measures time-to-degradation, not crawler capability.

## Degrade stress harness (this branch)

`degrade.mjs` isolates that failure mode with a paired design:

```bash
node degrade.mjs --mode shared --pages 60 --concurrency 5   # one daemon, cycling URL list
node degrade.mjs --mode fresh  --pages 24                    # control: fresh daemon per page
```

- `shared`: one crane daemon; cycles a 12-URL list of pages that load in <10 s
  fresh (so any stall is daemon-state, not page complexity); records
  time-to-`Page.loadEventFired` per page; stops early after 5 consecutive
  failures. Watch the per-10-page `windows` medians creep toward the timeout.
- `fresh`: a brand-new daemon per page, serial — what Crane does when daemon
  state can't accumulate.

Reference run on `crane-nightly 2026-12-06 (462dfd2c2)`, 20 s timeout
(`results/degrade-*-summary.json`):

| | shared (c=5) | fresh (c=1) |
|---|---|---|
| ok | 61/64 | 22/24 |
| median load | **8.8 s** | **1.7 s** |
| p95 load | 17.4 s | 7.3 s |

Same machine, same pages, same wall-clock budget: the shared daemon is ~5×
slower per page and drops pages the fresh daemon loads in under 2 s.

`verify.mjs` is the general "is this URL actually down?" cross-checker
(`node verify.mjs --engine chrome|camofox|curl`, reads `candidates.txt`).

## Use for your own comparison

Edit `urls.txt` (keep one domain per URL if bot-walls are a concern) and
`run.sh`'s patterns if you swap engines. Everything else is flags.

MIT licensed. Data is from one machine on one day — re-run before quoting.
