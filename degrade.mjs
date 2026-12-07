#!/usr/bin/env node
// degrade.mjs — stress the Crane CDP daemon's degradation under repeated navigation.
//
// The 2026-12-06 nightly no longer hard-wedges (Target.createTarget keeps working
// for 100+ pages), but pages that load in 1-8s on a fresh daemon stall until the
// deadline when the same daemon has serviced a batch. This harness isolates that:
//
//   --mode shared  one daemon, cycle the URL list repeatedly at concurrency C,
//                  record time-to-loadEventFired per page. Degradation shows up
//                  as per-page load times creeping toward the timeout.
//   --mode fresh   control: fresh daemon per page, serial. Measures what Crane
//                  can do when daemon state can't accumulate.
//
// Usage: node degrade.mjs [--mode shared|fresh] [--pages N] [--concurrency C]
//                         [--timeout MS] [--urls file] [--out prefix]
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const flag = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i === -1 ? dflt : argv[i + 1]; };
const MODE = flag("mode", "shared");
const PAGES = Number(flag("pages", 60));
const CONC = Number(flag("concurrency", 5));
const TIMEOUT = Number(flag("timeout", 30000));
const OUT = flag("out", `degrade-${MODE}`);
// Default list: URLs that load fast on a fresh daemon (<10s), so any stall in
// shared mode is daemon-state, not page complexity.
const DEFAULT_URLS = [
  "https://bandcamp.com/",
  "https://old.reddit.com/r/gardening/",
  "https://www.goodreads.com/",
  "https://pixabay.com/",
  "https://caniuse.com/",
  "https://codepen.io/",
  "https://www.netlify.com/",
  "https://ghost.org/",
  "https://sentry.io/",
  "https://redis.io/",
  "https://store.steampowered.com/",
  "https://www.pexels.com/",
];
let urls;
try {
  urls = readFileSync(flag("urls", "urls-degrade.txt"), "utf8").split("\n").map(s => s.trim()).filter(Boolean);
} catch {
  urls = DEFAULT_URLS;
}
const log = (...a) => console.error("[degrade]", ...a);

class CraneClient {
  constructor(port) { this.port = port; this.nextId = 1; this.pending = new Map(); }
  async start() {
    this.proc = spawn("crane-nightly", [
      "--accept-insecure-certs", `--remote-debugging-port=${this.port}`, "--mcp-port=off",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let wsUrl;
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`http://127.0.0.1:${this.port}/json/version`); if (r.ok) { wsUrl = (await r.json()).webSocketDebuggerUrl; break; } } catch {}
      await new Promise(r => setTimeout(r, 500));
    }
    if (!wsUrl) throw new Error("crane CDP endpoint never came up");
    this.ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = () => rej(new Error("ws error")); });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) { this.pending.delete(msg.id); msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result); }
      } else if (msg.method) {
        for (const h of this.eventHandlers) h(msg);
      }
    };
    this.eventHandlers = new Set();
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); } }, 20000);
    });
  }
  async fetchPage(url) {
    const t0 = performance.now();
    let targetId, sessionId;
    try {
      ({ targetId } = await this.send("Target.createTarget", { url: "about:blank" }));
      ({ sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true }));
      await this.send("Page.enable", {}, sessionId);
      let loadEvent = null;
      const h = (msg) => { if (msg.sessionId === sessionId && msg.method === "Page.loadEventFired" && loadEvent === null) loadEvent = Math.round(performance.now() - t0); };
      this.eventHandlers.add(h);
      await this.send("Page.navigate", { url }, sessionId);
      let complete = null, title = "";
      while (performance.now() - t0 < TIMEOUT) {
        await new Promise(r => setTimeout(r, 500));
        try {
          const v = await this.send("Runtime.evaluate", { expression: "[document.readyState, document.title]", returnByValue: true }, sessionId);
          const val = v?.result?.value;
          if (val?.[0] === "complete") { complete = Math.round(performance.now() - t0); title = val[1]; break; }
        } catch {}
      }
      this.eventHandlers.delete(h);
      const ok = loadEvent !== null || complete !== null;
      return { url, ok, ms: Math.round(performance.now() - t0), loadEventMs: loadEvent, completeMs: complete, title: title.slice(0, 80) };
    } catch (e) {
      return { url, ok: false, ms: Math.round(performance.now() - t0), err: String(e.message || e).slice(0, 120) };
    } finally {
      if (targetId) this.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }
  async stop() {
    try { this.ws?.close(); } catch {}
    if (this.proc) { this.proc.kill("SIGKILL"); }
  }
}

const resultsFile = `results/${OUT}-results.jsonl`;
const rows = [];

async function runShared() {
  const client = new CraneClient(9410);
  await client.start();
  // warm-up, not counted
  await Promise.race([client.fetchPage("https://example.com/"), new Promise(r => setTimeout(r, TIMEOUT + 5000))]);
  writeFileSync(resultsFile, "");
  const t0 = performance.now();
  let done = 0, consecFails = 0, stopAfter = PAGES;
  const queue = [];
  const worker = async () => {
    while (done < stopAfter) {
      if (!queue.length) queue.push(...urls);
      const url = queue.shift();
      const res = await Promise.race([
        client.fetchPage(url),
        new Promise(resolve => setTimeout(() => resolve({ url, ok: false, ms: TIMEOUT + 4000, err: "hard-deadline" }), TIMEOUT + 4000)),
      ]);
      res.n = ++done;
      if (res.url !== url) res.url = url; // result always matches requested url
      rows.push(res);
      appendFileSync(resultsFile, JSON.stringify(res) + "\n");
      consecFails = res.ok ? 0 : consecFails + 1;
      if (done % 10 === 0) log(`${done}/${stopAfter} done, ${((performance.now() - t0) / 1000).toFixed(0)}s elapsed`);
      if (consecFails >= 5) { log("5 consecutive failures — stopping early"); stopAfter = done; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, urls.length) }, worker));
  const wallS = (performance.now() - t0) / 1000;
  await client.stop();
  return wallS;
}

async function runFresh() {
  writeFileSync(resultsFile, "");
  const t0 = performance.now();
  let done = 0;
  const port = 9411;
  outer: for (let cycle = 0; done < PAGES; cycle++) {
    for (const url of urls) {
      if (done >= PAGES) break outer;
      let client;
      try {
        client = new CraneClient(port);
        await client.start();
      } catch (e) { log("daemon start failed:", e.message); break outer; }
      const res = await Promise.race([
        client.fetchPage(url),
        new Promise(resolve => setTimeout(() => resolve({ url, ok: false, ms: TIMEOUT + 4000, err: "hard-deadline" }), TIMEOUT + 4000)),
      ]);
      res.n = ++done;
      rows.push(res);
      appendFileSync(resultsFile, JSON.stringify(res) + "\n");
      if (done % 10 === 0) log(`${done}/${PAGES} done, ${((performance.now() - t0) / 1000).toFixed(0)}s elapsed`);
      await client.stop();
      await new Promise(r => setTimeout(r, 500));
    }
  }
  return (performance.now() - t0) / 1000;
}

const wallS = MODE === "shared" ? await runShared() : await runFresh();
const okRows = rows.filter(r => r.ok);
const loadMs = okRows.map(r => r.loadEventMs ?? r.completeMs ?? r.ms).sort((a, b) => a - b);
const med = a => a.length ? a[Math.floor(a.length / 2)] : null;
// degradation curve: median load time per 10-page window
const windows = [];
for (let i = 0; i < rows.length; i += 10) {
  const w = rows.slice(i, i + 10);
  const wLoad = w.filter(r => r.ok).map(r => r.loadEventMs ?? r.completeMs ?? r.ms).sort((a, b) => a - b);
  windows.push({ pages: `${i + 1}-${i + w.length}`, ok: w.filter(r => r.ok).length, median_load_ms: med(wLoad) });
}
// find first window whose median doubles the first window's
const base = windows[0]?.median_load_ms;
const degradeAt = base ? windows.find(w => w.median_load_ms > 2 * base) : null;
const summary = {
  mode: MODE, pages_target: PAGES, pages_run: rows.length, concurrency: MODE === "shared" ? CONC : 1,
  timeout_ms: TIMEOUT, wall_s: Math.round(wallS * 10) / 10,
  ok: okRows.length, failed: rows.length - okRows.length,
  fail_reasons: rows.filter(r => !r.ok).reduce((m, r) => { const k = (r.err || "timeout-or-deadline").slice(0, 60); m[k] = (m[k] || 0) + 1; return m; }, {}),
  load_ms: { median: med(loadMs), p95: loadMs[Math.floor(loadMs.length * 0.95)] ?? null, max: loadMs[loadMs.length - 1] ?? null },
  windows,
  degradation_onset_window: degradeAt ? degradeAt.pages : null,
};
writeFileSync(`results/${OUT}-summary.json`, JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
