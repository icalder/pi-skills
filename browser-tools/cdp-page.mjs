// cdp-page.mjs — drive a browser page directly over its own CDP WebSocket.
//
// WHY THIS EXISTS (read before "simplifying" back to puppeteer):
// On Edge 158 (and recent Chromium with nested tab targets),
// puppeteer.connect({browserURL}) does NOT finish when the WebSocket opens.
// Its target manager waits until every existing *page-type* target has
// reported Target.attachedToTarget under the browser session. Edge does not
// fire that event for pre-existing pages in several states (extra tabs open,
// a page whose navigation never committed, a sleeping tab), so connect()
// hangs forever — no error, no timeout. protocolTimeout cannot help: it
// bounds CDP *commands*, and no command is in flight while puppeteer waits
// on a JS deferred. The browser itself stays healthy: raw CDP commands
// (including to the page's own WebSocket) answer in single-digit ms.
//
// Driving the page target's WebSocket directly (/devtools/page/<id>)
// bypasses the browser-level target manager entirely. That is what this
// module does. Verified to work in every browser state observed, including
// the ones where puppeteer.connect() hangs.
//
// Diagnostic signature of the wedge (see browser-doctor.js):
//   - http://localhost:9222/json answers
//   - raw CDP Browser.getVersion answers in <100 ms
//   - puppeteer.connect({targetFilter: () => false}) succeeds in <200 ms
//   - full puppeteer.connect() never resolves
//
// Usage:
//   import { openPageSession } from "/home/sandbox/.pi/agent/skills/browser-tools/cdp-page.mjs";
//   const page = await openPageSession({ urlIncludes: "ebay.co.uk" });
//   await page.navigate("https://www.ebay.co.uk/mys/sold");
//   const html = await page.evaluate(() => document.title);
//   const data = await page.evaluate(async (opts) => { /* fetch() in page context */ }, { a: 1 });
//   page.close();
//
// Every operation has a hard timeout; nothing in this module can hang
// indefinitely.

import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const NodeWebSocket = require("ws");

export const CDP_HTTP = process.env.CDP_HTTP || "http://localhost:9222";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// Target discovery over the plain-HTTP endpoints (no CDP session needed)
// ---------------------------------------------------------------------------

export async function listTargets() {
  const r = await fetch(`${CDP_HTTP}/json`);
  if (!r.ok) throw new Error(`CDP /json failed: http ${r.status}`);
  return r.json();
}

export async function browserWsUrl() {
  const r = await fetch(`${CDP_HTTP}/json/version`);
  if (!r.ok) throw new Error(`CDP /json/version failed: http ${r.status}`);
  const v = await r.json();
  if (!v.webSocketDebuggerUrl) throw new Error("no webSocketDebuggerUrl in /json/version");
  return v.webSocketDebuggerUrl;
}

// ---------------------------------------------------------------------------
// PageSession — a single page target, driven over its own WebSocket
// ---------------------------------------------------------------------------

export class PageSession {
  #idc = 0;
  #pending = new Map(); // id -> resolve
  #listeners = new Map(); // method -> Set<fn>
  #closed = false;

  /**
   * @param {NodeWebSocket} ws  open WebSocket to /devtools/page/<id>
   * @param {object} target      the /json target entry
   */
  constructor(ws, target) {
    this.ws = ws;
    this.target = target;
    ws.on("message", (d) => this.#onMessage(d));
    ws.on("close", () => {
      this.#closed = true;
      for (const [id, res] of this.#pending) res({ __aborted: true });
      this.#pending.clear();
    });
    ws.on("error", () => {}); // surface via close/timeout, not unhandled
  }

  #onMessage(data) {
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (m.id !== undefined && this.#pending.has(m.id)) {
      this.#pending.get(m.id)(m);
      this.#pending.delete(m.id);
      return;
    }
    if (m.method) {
      const fns = this.#listeners.get(m.method);
      if (fns) for (const fn of [...fns]) { try { fn(m.params); } catch {} }
    }
  }

  /**
   * Send a CDP command. Resolves with the raw CDP response object.
   * Never hangs: wrapperMs caps the wait (resolves {__timeout: true}), and
   * CDP-level `timeout` (when the command supports it) cancels the call.
   */
  send(method, params = {}, { wrapperMs = 30000, cdpTimeoutMs = null } = {}) {
    if (this.#closed) return Promise.resolve({ __closed: true });
    return new Promise((resolve) => {
      const id = ++this.#idc;
      this.#pending.set(id, resolve);
      const p = { ...params };
      if (cdpTimeoutMs) p.timeout = cdpTimeoutMs;
      try {
        this.ws.send(JSON.stringify({ id, method, params: p }));
      } catch (e) {
        this.#pending.delete(id);
        resolve({ __error: e.message });
        return;
      }
      setTimeout(() => {
        if (this.#pending.has(id)) {
          this.#pending.delete(id);
          resolve({ __timeout: true, method });
        }
      }, wrapperMs).unref?.();
    });
  }

  /** Subscribe to a CDP event. Returns an unsubscribe function. */
  on(method, fn) {
    if (!this.#listeners.has(method)) this.#listeners.set(method, new Set());
    this.#listeners.get(method).add(fn);
    return () => this.#listeners.get(method)?.delete(fn);
  }

  /** Wait for one CDP event. Resolves params, or null on timeout. */
  waitForEvent(method, ms) {
    return new Promise((resolve) => {
      let timer = null;
      const off = this.on(method, (params) => {
        off();
        clearTimeout(timer);
        resolve(params);
      });
      timer = setTimeout(() => { off(); resolve(null); }, ms);
    });
  }

  async url() {
    const r = await this.send("Runtime.evaluate", {
      expression: "location.href", returnByValue: true,
    }, { wrapperMs: 10000 });
    return r.result?.result?.value ?? this.target.url;
  }

  /**
   * Navigate and wait for the document to commit. Throws a clear error if
   * the navigation never commits (the stalled-load case that poisons
   // puppeteer's connect) instead of hanging.
   */
  async navigate(url, { timeoutMs = 60000 } = {}) {
    await this.send("Page.enable", {}, { wrapperMs: 10000 });
    const loadP = this.waitForEvent("Page.loadEventFired", timeoutMs);
    const nav = await this.send("Page.navigate", { url }, { wrapperMs: 15000 });
    if (nav.__timeout || nav.__error || nav.error) {
      throw new Error(`Page.navigate to ${url} failed: ${nav.error?.message || nav.__error || "timeout"}`);
    }
    const load = await loadP;
    if (!load) {
      // No load event in time — check whether the document at least
      // committed; if not, this is a stalled navigation.
      const committed = await this.evaluate("document.readyState === 'complete'", undefined, { timeoutMs: 15000 }).catch(() => false);
      if (!committed) {
        throw new Error(`navigation to ${url} did not commit within ${timeoutMs}ms — page stuck loading (reload the tab or restart the browser)`);
      }
    }
  }

  /**
   * Evaluate a function (called with `arg`, like puppeteer's page.evaluate)
   * or a raw expression string. Async functions are awaited (awaitPromise).
   * Throws on in-page exceptions, mirroring puppeteer's semantics closely
   * enough for these scripts.
   */
  async evaluate(fnOrExpression, arg = undefined, { timeoutMs = 120000 } = {}) {
    // Functions are injected as expressions (awaitPromise awaits the
    // returned promise) — avoids Runtime.callFunctionOn's execution-
    // context bookkeeping, which goes stale across navigations.
    const expression =
      typeof fnOrExpression === "function"
        ? `(() => { const __fn = (${fnOrExpression.toString()}); return ${arg === undefined ? "__fn()" : `__fn(${JSON.stringify(arg)})`}; })()`
        : fnOrExpression;
    const r = await this.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      { wrapperMs: timeoutMs + 15000, cdpTimeoutMs: timeoutMs }
    );
    if (r.__timeout || r.__closed || r.__error) {
      throw new Error(`evaluate ${r.__timeout ? `timed out after ${timeoutMs}ms` : r.__error || "failed (socket closed)"}`);
    }
    if (r.error) throw new Error(`evaluate failed: ${r.error.message}`);
    if (r.result?.exceptionDetails) {
      const d = r.result.exceptionDetails;
      const msg = d.exception?.description || d.exception?.value || d.text || "in-page exception";
      throw new Error(String(msg).slice(0, 500));
    }
    return r.result?.result?.value;
  }

  /**
   * Poll fn/expression until truthy (puppeteer waitForFunction stand-in;
   * polling is sufficient for DOM-readiness checks).
   */
  async waitForFunction(fnOrExpression, { timeoutMs = 15000, pollMs = 250 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const v = await this.evaluate(fnOrExpression, undefined, { timeoutMs: 10000 }).catch(() => null);
      if (v) return v;
      if (Date.now() >= deadline) {
        throw new Error(`waitForFunction timed out after ${timeoutMs}ms`);
      }
      await sleep(pollMs);
    }
  }

  /**
   * Call handler({url, status}) for each Network.responseReceived whose URL
   * matches pattern (RegExp or function). Mirrors page.on("response") for
   * the URL-only use case.
   */
  onResponse(pattern, handler) {
    this.send("Network.enable", {}, { wrapperMs: 10000 }).catch(() => {});
    return this.on("Network.responseReceived", (params) => {
      try {
        const url = params.response?.url || "";
        const matches = typeof pattern === "function" ? pattern(url) : pattern.test(url);
        if (matches) handler({ url, status: params.response?.status });
      } catch {}
    });
  }

  close() {
    this.#closed = true;
    try { this.ws.close(); } catch {}
  }
}

// ---------------------------------------------------------------------------
// Open a session on an existing page target
// ---------------------------------------------------------------------------

/**
 * Find a page target (preferring one whose URL contains urlIncludes) and
 * open its WebSocket. Retries; every step is bounded.
 */
export async function openPageSession({ urlIncludes = null, attempts = 5, delayMs = 1500 } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      const targets = await withTimeout(listTargets(), 5000, "CDP /json timeout");
      let t = urlIncludes
        ? targets.find((x) => x.type === "page" && x.url.includes(urlIncludes))
        : null;
      if (!t) t = targets.find((x) => x.type === "page");
      if (!t) throw new Error("no page-type target found — is the browser open with at least one tab?");
      const ws = new NodeWebSocket(t.webSocketDebuggerUrl);
      await withTimeout(
        new Promise((res, rej) => { ws.on("open", res); ws.on("error", (e) => rej(new Error(`page WS error: ${e.message}`))); }),
        10000,
        "page WS open timeout"
      );
      const session = new PageSession(ws, t);
      await session.send("Runtime.enable", {}, { wrapperMs: 10000 });
      return session;
    } catch (e) {
      lastErr = e;
      if (i < attempts) await sleep(delayMs);
    }
  }
  throw lastErr;
}

/**
 * Create a brand-new tab via the browser-level session (a single CDP command —
 * safe even when the full puppeteer connect is wedged). Returns the new
 * target's id.
 */
export async function createPage(url = "about:blank") {
  const wsUrl = await browserWsUrl();
  const ws = new NodeWebSocket(wsUrl);
  try {
    await withTimeout(new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); }), 10000, "browser WS open timeout");
    const r = await new Promise((resolve) => {
      let timer = null;
      ws.on("message", (d) => {
        const m = JSON.parse(d.toString());
        if (m.id === 1) { clearTimeout(timer); resolve(m); }
      });
      ws.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url } }));
      timer = setTimeout(() => resolve({ __timeout: true }), 10000);
    });
    if (r.error) throw new Error(`Target.createTarget: ${r.error.message}`);
    return r.result?.targetId;
  } finally {
    try { ws.close(); } catch {}
  }
}

/** Close a target (tab) via the browser-level session. */
export async function closeTarget(targetId) {
  const wsUrl = await browserWsUrl();
  const ws = new NodeWebSocket(wsUrl);
  try {
    await withTimeout(new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); }), 10000, "browser WS open timeout");
    const r = await new Promise((resolve) => {
      let timer = null;
      ws.on("message", (d) => {
        const m = JSON.parse(d.toString());
        if (m.id === 1) { clearTimeout(timer); resolve(m); }
      });
      ws.send(JSON.stringify({ id: 1, method: "Target.closeTarget", params: { targetId } }));
      timer = setTimeout(() => resolve({ __timeout: true }), 10000);
    });
    return r.result?.success === true;
  } finally {
    try { ws.close(); } catch {}
  }
}

/**
 * Gracefully shut the whole browser down via CDP (Browser.close). Used by
 * browser-doctor.js for the nuclear restart path.
 */
export async function closeBrowser() {
  const wsUrl = await browserWsUrl();
  const ws = new NodeWebSocket(wsUrl);
  try {
    await withTimeout(new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); }), 10000, "browser WS open timeout");
    ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    await sleep(500);
    return true;
  } finally {
    try { ws.close(); } catch {}
  }
}
