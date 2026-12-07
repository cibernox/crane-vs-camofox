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
