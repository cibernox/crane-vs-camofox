#!/usr/bin/env node
// verify.mjs — cross-check "down?" candidates with local Chrome (CDP) and CamoFox (REST).
// Usage: node verify.mjs [candidates.txt] [--concurrency 5] [--timeout 30000]
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const flag = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i === -1 ? dflt : argv[i + 1]; };
const CONC = Number(flag("concurrency", 5));
const TIMEOUT = Number(flag("timeout", 30000));
const urls = readFileSync(flag("urls", "candidates.txt"), "utf8").split("\n").map(s => s.trim()).filter(Boolean);
const log = (...a) => console.error("[verify]", ...a);

// ---------- shared CDP client (Chrome) ----------
class ChromeEngine {
  port = 9401;
  nextId = 1;
  pending = new Map();
  eventHandlers = new Set();

  async start() {
    this.proc = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
      "--headless=new", "--no-first-run", "--no-default-browser-check",
      "--disable-gpu", "--user-data-dir=/tmp/chrome-verify-profile",
      `--remote-debugging-port=${this.port}`, "about:blank",
    ], { stdio: ["ignore", "ignore", "ignore"] });
    let wsUrl;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${this.port}/json/version`);
        if (r.ok) { wsUrl = (await r.json()).webSocketDebuggerUrl; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 500));
    }
    if (!wsUrl) throw new Error("chrome CDP endpoint never came up");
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
      const nav = await this.send("Page.navigate", { url }, sessionId);
      if (nav?.errorText) throw new Error(nav.errorText);
      await new Promise((resolve, reject) => {
        const handler = (msg) => {
          if (msg.sessionId !== sessionId) return;
          if (msg.method === "Page.loadEventFired") { cleanup(); resolve(); }
          else if (msg.method === "Page.didFailLoad" && msg.params?.loaderId === nav.loaderId) { cleanup(); reject(new Error(msg.params.errorText || "load failed")); }
          else if (msg.method === "Page.javascriptDialogOpening") { this.send("Page.handleJavaScriptDialog", { accept: true }, sessionId).catch(() => {}); }
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error("timeout")); }, TIMEOUT);
        const cleanup = () => { clearTimeout(timer); this.eventHandlers.delete(handler); };
        this.eventHandlers.add(handler);
      });
      let title = "", finalUrl = url, status = nav?.response?.status;
      try {
        const ev = await this.send("Runtime.evaluate", { expression: "[document.readyState, document.title, location.href]", returnByValue: true }, sessionId);
        if (ev?.result?.value) { title = ev.result.value[1]; finalUrl = ev.result.value[2]; }
      } catch {}
      return { url, ok: true, ms: Math.round(performance.now() - t0), title, finalUrl, status };
    } catch (e) {
      return { url, ok: false, ms: Math.round(performance.now() - t0), err: String(e.message || e) };
    } finally {
      if (targetId) this.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }
  async stop() {
    try { this.ws?.close(); } catch {}
    try { this.proc?.kill(); } catch {}
  }
}

// ---------- CamoFox (REST) ----------
class CamofoxEngine {
  base = process.env.CAMOFOX_URL || "http://192.168.1.33:9377";
  userId = "verify";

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
      const nav = await this.req(`/tabs/${encodeURIComponent(tabId)}/navigate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, userId: this.userId }) }, TIMEOUT + 2000);
      return { url, ok: true, ms: Math.round(performance.now() - t0), title: nav?.title || "", finalUrl: nav?.url || url };
    } catch (e) {
      return { url, ok: false, ms: Math.round(performance.now() - t0), err: String(e.message || e).slice(0, 300) };
    } finally {
      if (tabId) this.req(`/tabs/${encodeURIComponent(tabId)}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: this.userId, sessionKey: this.userId }) }, 15000).catch(() => {});
    }
  }
  async stop() {}
}

async function runEngine(name, engine, out) {
  await engine.start();
  await Promise.race([engine.fetchPage("https://example.com/"), new Promise(r => setTimeout(r, TIMEOUT + 5000))]);
  writeFileSync(out, "");
  const t0 = performance.now();
  let done = 0;
  const queue = urls.slice();
  const worker = async () => {
    while (queue.length) {
      const url = queue.shift();
      const res = await Promise.race([
        engine.fetchPage(url),
        new Promise(resolve => setTimeout(() => resolve({ url, ok: false, ms: TIMEOUT + 4000, err: "hard-deadline" }), TIMEOUT + 4000)),
      ]);
      appendFileSync(out, JSON.stringify(res) + "\n");
      done++;
      log(`${name}: ${done}/${urls.length} ${res.ok ? "OK " : "FAIL"} ${url}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, urls.length) }, worker));
  await engine.stop();
  log(`${name} done in ${((performance.now() - t0) / 1000).toFixed(0)}s`);
}

// ---------- curl pass ----------
async function curlPass() {
  const out = "results/verify-curl.jsonl";
  writeFileSync(out, "");
  for (const url of urls) {
    try {
      const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(15000), headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" } });
      appendFileSync(out, JSON.stringify({ url, ok: r.ok, status: r.status }) + "\n");
      log(`curl: ${r.status} ${url}`);
    } catch (e) {
      appendFileSync(out, JSON.stringify({ url, ok: false, err: String(e.message || e).slice(0, 120) }) + "\n");
      log(`curl: ERR ${url}`);
    }
  }
}

const engineName = flag("engine", "both");
if (engineName === "chrome" || engineName === "both") await runEngine("chrome", new ChromeEngine(), "results/verify-chrome.jsonl");
if (engineName === "camofox" || engineName === "both") await runEngine("camofox", new CamofoxEngine(), "results/verify-camofox.jsonl");
if (engineName === "curl" || engineName === "both") await curlPass();
log("all done");
