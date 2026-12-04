#!/usr/bin/env node
// bench.mjs — fetch N URLs through a browser with bounded concurrency.
// Usage: node bench.mjs <crane|camofox> [--urls urls.txt] [--limit N] [--concurrency 10] [--timeout 30000] [--out results]
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const engineName = argv[0];
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? dflt : argv[i + 1];
};
const CONC = Number(flag("concurrency", 10));
const PAGE_TIMEOUT = Number(flag("timeout", 30000));
const PAGE_DEADLINE = PAGE_TIMEOUT + 4000; // hard cap on one page task incl. setup/cleanup
const OUT = flag("out", engineName);
let urls = readFileSync(flag("urls", "urls.txt"), "utf8").split("\n").map((s) => s.trim()).filter(Boolean);
const LIMIT = Number(flag("limit", urls.length));
urls = urls.slice(0, LIMIT);

const log = (...a) => console.error(`[${engineName}]`, ...a);

// ---------- Crane engine (raw CDP over the daemon's WebSocket) ----------
class CraneEngine {
  port = 9400;
  nextId = 1;
  pending = new Map(); // id -> {resolve, reject}
  eventHandlers = new Set(); // (msg) => void

  async start() {
    this.proc = spawn("crane-nightly", [
      "--accept-insecure-certs",
      `--remote-debugging-port=${this.port}`,
      "--mcp-port=off",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    this.proc.stderr.on("data", (b) => {
      const s = b.toString();
      if (process.env.CRANE_DEBUG) process.stderr.write(`  (crane) ${s}`);
    });
    // wait for /json/version to answer
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/json/version`);
        if (r.ok) { this.wsUrl = (await r.json()).webSocketDebuggerUrl; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!this.wsUrl) throw new Error("crane CDP endpoint never came up");
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = (e) => rej(new Error("ws error")); });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) { this.pending.delete(msg.id); msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result); }
      } else if (msg.method) {
        for (const h of this.eventHandlers) h(msg);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); } }, 20000);
    });
  }
  async eval3(sessionId) {
    const ev = await this.send("Runtime.evaluate", { expression: "[document.readyState, document.title, location.href]", returnByValue: true }, sessionId);
    return ev?.result?.value;
  }
  async fetchPage(url) {
    const t0 = performance.now();
    let targetId, sessionId;
    try {
      ({ targetId } = await this.send("Target.createTarget", { url: "about:blank" }));
      ({ sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true }));
      await this.send("Page.enable", {}, sessionId);
      const nav = await this.send("Page.navigate", { url }, sessionId);
      if (nav?.errorText) throw new Error(nav.errorText);
      // Wait for load: accept Page.loadEventFired for this session; the handler
      // is registered only after Page.navigate, so the initial about:blank
      // load event cannot satisfy it.
      await new Promise((resolve, reject) => {
        const handler = (msg) => {
          if (msg.sessionId !== sessionId) return;
          if (msg.method === "Page.loadEventFired") { cleanup(); resolve(); }
          else if (msg.method === "Page.didFailLoad" && msg.params?.loaderId === nav.loaderId) { cleanup(); reject(new Error(msg.params.errorText || "load failed")); }
          else if (msg.method === "Page.javascriptDialogOpening") { this.send("Page.handleJavaScriptDialog", { accept: true }, sessionId).catch(() => {}); }
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error("timeout")); }, PAGE_TIMEOUT);
        const cleanup = () => { clearTimeout(timer); this.eventHandlers.delete(handler); };
        this.eventHandlers.add(handler);
      });
      let title = "", finalUrl = url;
      try {
        let v = await this.eval3(sessionId);
        if (v && v[0] !== "complete") {
          // stale-event guard: poll until the document really is ready
          const tEnd = Date.now() + PAGE_TIMEOUT;
          while (Date.now() < tEnd) {
            await new Promise((r) => setTimeout(r, 150));
            v = (await this.eval3(sessionId).catch(() => v)) || v;
            if (v?.[0] === "complete") break;
          }
          if (v?.[0] !== "complete") throw new Error("never reached complete");
        }
        if (v) { title = v[1]; finalUrl = v[2]; }
      } catch {} // title/readyState best-effort; the load event decided success
      return { url, ok: true, ms: Math.round(performance.now() - t0), title, finalUrl };
    } catch (e) {
      return { url, ok: false, ms: Math.round(performance.now() - t0), err: String(e.message || e) };
    } finally {
      if (targetId) this.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }
  async stop() {
    try { this.ws?.close(); } catch {}
    try { this.proc?.kill("SIGINT"); } catch {}
    await new Promise((r) => { const t = setTimeout(() => { try { this.proc?.kill("SIGKILL"); } catch {} r(); }, 4000); this.proc?.on("exit", () => { clearTimeout(t); r(); }); });
  }
}
let engine; // late-bound for the event-handler closure above

// ---------- CamoFox engine (REST against the camofox-browser server) ----------
class CamofoxEngine {
  base = process.env.CAMOFOX_URL || "http://localhost:9377"; // camofox-browser server; override via CAMOFOX_URL
  userId = "bench";

  async start() {
    const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error("camofox server not healthy");
  }
  async req(path, init, ms = 60000) {
    const r = await fetch(this.base + path, { ...init, signal: AbortSignal.timeout(ms) });
    if (!r.ok && r.status !== 204) {
      const body = await r.text().catch(() => "");
      throw new Error(`HTTP ${r.status}: ${body.slice(0, 200)}`);
    }
    const ct = r.headers.get("content-type") || "";
    return ct.includes("json") ? r.json().catch(() => ({})) : {};
  }
  async fetchPage(url) {
    const t0 = performance.now();
    let tabId;
    try {
      const created = await this.req("/tabs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: this.userId, sessionKey: this.userId }) }, 30000);
      tabId = created.tabId ?? created.id ?? created.tab?.id;
      if (!tabId) throw new Error("no tabId");
      const nav = await this.req(`/tabs/${encodeURIComponent(tabId)}/navigate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, userId: this.userId }) }, PAGE_TIMEOUT + 2000);
      return { url, ok: true, ms: Math.round(performance.now() - t0), title: nav?.title || "", finalUrl: nav?.url || url };
    } catch (e) {
      return { url, ok: false, ms: Math.round(performance.now() - t0), err: String(e.message || e).slice(0, 300) };
    } finally {
      if (tabId) this.req(`/tabs/${encodeURIComponent(tabId)}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: this.userId, sessionKey: this.userId }) }, 15000).catch(() => {});
    }
  }
  async stop() { /* server is shared; leave it running */ }
}

// ---------- runner ----------
async function main() {
  engine = engineName === "crane" ? new CraneEngine() : new CamofoxEngine();
  await engine.start();
  // warm-up page (starts the browser / JIT etc.), not counted
  await Promise.race([engine.fetchPage("https://example.com/"), new Promise((r) => setTimeout(r, PAGE_DEADLINE))]);
  const resultsFile = `${OUT}-results.jsonl`;
  writeFileSync(resultsFile, "");
  const t0 = performance.now();
  let done = 0;
  const queue = urls.slice();
  const worker = async () => {
    while (queue.length) {
      const url = queue.shift();
      const res = await Promise.race([
        engine.fetchPage(url),
        new Promise((resolve) => setTimeout(() => resolve({ url, ok: false, ms: PAGE_DEADLINE, err: "hard-deadline" }), PAGE_DEADLINE)),
      ]);
      res.n = ++done;
      appendFileSync(resultsFile, JSON.stringify(res) + "\n");
      if (done % 10 === 0) log(`${done}/${urls.length} done, ${((performance.now() - t0) / 1000).toFixed(0)}s elapsed`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, urls.length) }, worker));
  const wallS = (performance.now() - t0) / 1000;
  await engine.stop();
  const rows = readFileSync(resultsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const ok = rows.filter((r) => r.ok);
  const ms = ok.map((r) => r.ms).sort((a, b) => a - b);
  const pct = (p) => ms.length ? ms[Math.min(ms.length - 1, Math.floor(ms.length * p))] : 0;
  const summary = {
    engine: engineName, pages: urls.length, concurrency: CONC, timeout_ms: PAGE_TIMEOUT,
    wall_s: Math.round(wallS * 10) / 10,
    ok: ok.length, failed: rows.length - ok.length,
    fail_reasons: rows.filter((r) => !r.ok).reduce((m, r) => { const k = (r.err || "?").slice(0, 60); m[k] = (m[k] || 0) + 1; return m; }, {}),
    per_page_ms: { avg: Math.round(ms.reduce((a, b) => a + b, 0) / (ms.length || 1)), median: pct(0.5), p95: pct(0.95), max: ms[ms.length - 1] || 0 },
    pages_per_min: Math.round((rows.length / wallS) * 60 * 10) / 10,
  };
  writeFileSync(`${OUT}-summary.json`, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}
main().catch(async (e) => { console.error("FATAL", e); try { await engine?.stop(); } catch {} process.exit(1); });
