# Bug report draft: hung navigations = browser thread pinned in style recalculation

**crane-nightly 2026-12-06 (462dfd2c2)** · macOS 27.2.1, Apple Silicon (arm64)

## Symptom

Under a batch crawl (one shared daemon, 5 concurrent tabs, 21 ordinary
mainstream URLs), 14/21 navigations hang until the harness kills them at 30–34 s.
The daemon itself stays responsive the whole time: `Target.createTarget`,
`Target.attachToTarget`, `Page.navigate` all return promptly — it's the *pages*
that never reach the load event. On a **fresh daemon, serial**, the same 21 URLs
load 18/21 in ≤40 s (the rest in 40–65 s). Chrome 158 loads all 21 in 13 s.
So this is daemon-state-dependent, not page complexity.

- Batch (shared daemon, c=5): `run-summary.json` → 7/21 ok
- Fresh (daemon per page): `../crane-fresh.jsonl` → 18/21 ok

## What the daemon is doing while "hung"

7 native stack samples of the daemon taken ~15 s apart during the batch
(`sample-1..7-*.txt`, `sample <pid> 3`):

- **Main thread**: idle in `read()` at `crane.zig:624` (`crane.serveDaemon`) —
  the CDP front end is fine, nothing is wedged.
- **`crane-browser` thread**: pinned for the entire window in

  ```
  Context.spinEventLoopUntil          Context.zig:1564
  event_loop.EventLoop.runOnceBlocking  event_loop.zig:785
  rendering.updateTheRendering        rendering.zig:1013
  update_the_rendering.recalculateStyles  update_the_rendering.zig:354
  style.engine.recalculateStyles      engine.zig:3963
  style.engine.updateSubtree → UpdateWalk.update → resolvedStyle → resolveOne
  style.engine.collectMatched → matchContents
  selector_matching.Matcher.matchCombinators → matchesCompound
  selector_matching.Matcher.hasClassBytes → mem.findPos   mem.zig:1618-1623
  ```

  In sample 4, 1170 of 2318 sampled ms (~50%) sit in this one
  `updateTheRendering` call; `selector_matching` frames appear in **all 7
  samples** (39–509 frames each). The browser thread never returns control to
  the event loop for long enough to fire `Page.loadEventFired` or service
  `Runtime.evaluate`, which is exactly what the harness waits on.

## Likely trigger

`bench.log` (Crane's own stderr) shows the hung tabs streaming **React
hydration errors** (minified #418 "Hydration failed", #423, #425 — e.g.
elastic.co, datadoghq.com, sentry.io, posthog.com). React's recovery from a
hydration failure re-renders and churns `class` attributes; every class
mutation trips `updateTheRendering` → a full-tree `recalculateStyles`, whose
selector matching is expensive enough (see `hasClassBytes` → `mem.findPos`
dominating) that a mutation storm keeps the browser thread inside
`runOnceBlocking` effectively indefinitely. The same pages pass on a fresh
daemon because a single page's recalc cost fits within the loop budget;
concurrent tabs' mutation storms compound.

## Minimal-ish repro

```
crane-nightly --remote-debugging-port=9400 --mcp-port=off &
# over CDP: create 5 targets, navigate these concurrently, wait 30s:
#   https://www.elastic.co/  https://www.datadoghq.com/  https://sentry.io/
#   https://posthog.com/     https://www.mongodb.com/
# expected: loadEventFired never fires for most; sample the process and see
# crane-browser in updateTheRendering/recalculateStyles
```

Harness + full evidence: https://github.com/cibernox/crane-vs-camofox/tree/degrade-stress
(`degrade.mjs` is a paired shared-vs-fresh-daemon stress test; `bench.mjs`
reproduces this exact run with `node bench.mjs crane --urls candidates.txt
--concurrency 5`).

Files in this directory:
- `run-results.jsonl` / `run-summary.json` — per-page outcome, batch run
- `bench.log` — Crane stderr for the whole run (hydration errors, navigations)
- `sample-1..7-*.txt` — native stacks of the daemon during the hangs

## Concurrency-scaling finding (12-12)

Re-ran the full 100-URL suite against the local build (Fix A, ReleaseSafe) at
concurrency 10 and concurrency 1 (`results/crane-c10-full.jsonl`,
`results/crane-c1-full.jsonl`).

| | conc 10 | conc 1 |
|---|---|---|
| failures | 40 / 100 (23 timeouts + 17 hard-deadlines) | 4 / 100 |
| median / page | 15.6 s | 1.48 s |

At concurrency 1 crane's median page is **faster than camofox's own
concurrency-10 numbers** (1.36 s vs 7.1 s on the both-ok subset). The earlier
"crane is 2–6.5× slower" headline is therefore **not a per-page problem**: the
daemon runs all tabs' event loops on one shared browser thread
(`crane-browser` thread in `sample` output), so 10 concurrent heavy pages
serialize (~8–10× effective slowdown) and later pages time out. Chromium pays
for its process-per-site architecture and parallelizes; a single-threaded
engine cannot, at any per-page speed.

Evidence trail:
- Progressive degradation over the run (first ~20 pages 2–6 s, then 31–34 s),
  RSS growth to ~1.3 GB, daemon CPU pegged at ~100% (one core).
- No single page wedges the daemon alone (all 72 slow/failed pages loaded
  solo complete or keep JS alive).
- Disabling rAF via injected script does not change CPU → rAF/`gBCR` forced
  recalcs (visible in samples) are a slice, not the driver.
- Remaining genuine per-page items: 4 solo load-stalls
  (mapbox, nbcnews, apnews, rottentomatoes) and 3 pages >1.5× slower solo
  (letterboxd 2.3×, nytimes 2.1×, techcrunch 1.9×) — upstream-issue material,
  not benchmark-wide.

Consequence: benchmark comparisons should either run both engines at
concurrency 1 (per-page latency), or treat concurrency scaling as its own
(metric: pages/min at conc 10). The engine-level fix is per-page threading —
an architecture project, not a PR.
