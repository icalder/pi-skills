#!/usr/bin/env node
// browser-doctor.js — diagnose (and optionally fix) the remote-debugging
// browser used by the browser-tools skill.
//
// Usage:
//   node browser-doctor.js             # diagnose only
//   node browser-doctor.js --fix       # also close blank/internal tabs, then re-check
//   node browser-doctor.js --restart   # CDP Browser.close + relaunch + wait for ready
//   node browser-doctor.js --cdp-url http://localhost:9222
//
// Why this exists: on Edge 158, puppeteer.connect() can hang forever (the
// browser-level target manager waits for a Target.attachedToTarget event
// that Edge never fires for pre-existing page targets). Meanwhile the
// browser itself is perfectly healthy — raw CDP answers in single-digit ms.
// The classic symptom is "the script does nothing for 2+ minutes".
//
// This tool separates the three layers with hard timeouts:
//   1. CDP HTTP endpoints   (/json/version, /json)
//   2. Browser-level CDP    (filtered connect — skips the target wait)
//   3. Full puppeteer connect (the layer that hangs)
// plus a direct page-WebSocket probe (the layer the scripts actually use).

import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import NodeWebSocket from "ws";

const require = createRequire(import.meta.url);
const puppeteer = require("puppeteer-core");
const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const has = (n) => args.includes(n);
const flagVal = (n) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : null; };
const CDP_HTTP = flagVal("--cdp-url") || process.env.CDP_HTTP || "http://localhost:9222";
const FIX = has("--fix");
const RESTART = has("--restart");

const timed = (p, ms, label) => {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(label)), ms); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
};
const ms = (fn) => timed(fn, 30000, "probe timeout");

function report(name, ok, detail) {
  const mark = ok === true ? "OK  " : ok === false ? "FAIL" : "WARN";
  console.log(`  [${mark}] ${name.padEnd(20)} ${detail}`);
}

async function probe1_cdpHttp() {
  try {
    const t0 = Date.now();
    const r = await timed(fetch(`${CDP_HTTP}/json/version`), 5000, "http timeout");
    const v = await r.json();
    const products = (v.Browser || "?").split("/").slice(0, 3).join("/");
    return { up: r.ok, products, ms: Date.now() - t0, webSocketDebuggerUrl: v.webSocketDebuggerUrl };
  } catch (e) {
    return { up: false, error: e.message };
  }
}

async function probe2_browserLevel() {
  try {
    const t0 = Date.now();
    const b = await ms(puppeteer.connect({
      browserURL: CDP_HTTP,
      defaultViewport: null,
      targetFilter: () => false, // skip the target-attach wait entirely
    }));
    const d = Date.now() - t0;
    b.disconnect();
    return { ok: true, ms: d };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function probe3_fullConnect() {
  try {
    const t0 = Date.now();
    const b = await timed(puppeteer.connect({ browserURL: CDP_HTTP, defaultViewport: null }), 20000, "connect hang");
    const d = Date.now() - t0;
    b.disconnect();
    return { ok: true, ms: d };
  } catch (e) {
    return { ok: false, error: /connect hang/.test(e.message) ? "HUNG 20s (target-attach wait — known Edge 158 wedge)" : e.message };
  }
}

async function probe4_pageWs() {
  try {
    const r = await timed(fetch(`${CDP_HTTP}/json`), 5000, "http timeout");
    const targets = await r.json();
    const page = targets.find((t) => t.type === "page");
    if (!page) return { ok: false, error: "no page-type target", targets };
    const ws = new NodeWebSocket(page.webSocketDebuggerUrl);
    const result = await timed(new Promise((resolve, reject) => {
      ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "1+1", returnByValue: true } })));
      ws.on("message", (d) => { const m = JSON.parse(d.toString()); if (m.id === 1) resolve(m); });
      ws.on("error", (e) => reject(new Error(e.message)));
    }), 10000, "page WS timeout");
    const msTaken = result.result?.result?.value === 2 ? "answered" : `answered ${JSON.stringify(result.result ?? result.error)}`;
    ws.close();
    return { ok: result.result?.result?.value === 2, detail: msTaken, pageUrl: page.url, targets };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function browserWsCommand(method, params = {}) {
  const v = await (await fetch(`${CDP_HTTP}/json/version`)).json();
  const ws = new NodeWebSocket(v.webSocketDebuggerUrl);
  try {
    await timed(new Promise((res, rej) => { ws.on("open", res); ws.on("error", rej); }), 10000, "ws open");
    return await timed(new Promise((resolve) => {
      ws.on("message", (d) => { const m = JSON.parse(d.toString()); if (m.id === 1) resolve(m); });
      ws.send(JSON.stringify({ id: 1, method, params }));
    }), 10000, "command timeout");
  } finally { ws.close(); }
}

async function fixTabs() {
  const r = await fetch(`${CDP_HTTP}/json`);
  const targets = await r.json();
  const closable = targets.filter((t) =>
    t.type === "other" || // internal edge://newtab wrappers
    (t.type === "page" && /^(about:blank|chrome-extension:\/\/|chrome:\/\/newtab|edge:\/\/newtab)/.test(t.url || ""))
  );
  for (const t of closable) {
    const res = await browserWsCommand("Target.closeTarget", { targetId: t.id });
    console.log(`    closed ${t.type} "${(t.url || "").slice(0, 40)}" -> ${res.error ? res.error.message : "success"}`);
  }
  if (!closable.length) console.log("    no blank/internal targets to close");
}

async function waitCdpDown(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${CDP_HTTP}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) await new Promise((res) => setTimeout(res, 500));
      else return true;
    } catch { return true; }
  }
  return false;
}

async function main() {
  console.log(`browser-doctor  (CDP: ${CDP_HTTP})\n`);

  const p1 = await probe1_cdpHttp();
  if (!p1.up) {
    report("CDP HTTP", false, `unreachable (${p1.error}) — is the browser running with --remote-debugging-port?`);
    if (RESTART) {
      console.log("\nRestart requested but CDP is down — launching a fresh browser.");
      const { spawn } = await import("node:child_process");
      const child = spawn("node", [path.join(__dirname, "browser-start.js")], { stdio: "inherit", cwd: __dirname });
      await new Promise((res) => child.on("exit", res));
      // wait for CDP up
      for (let i = 0; i < 60; i++) {
        const v = await probe1_cdpHttp();
        if (v.up) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      const again = await probe1_cdcSafe();
      console.log(again ? "\nBrowser is up after restart." : "\nBrowser failed to come up.");
      return;
    }
    console.log("\nTip: node browser-start.js   (or: node browser-doctor.js --restart)");
    process.exit(1);
  }
  report("CDP HTTP", true, `${p1.products} (version answered in ${p1.ms} ms)`);

  const p2 = await probe2_browserLevel();
  report("Browser CDP", p2.ok ? true : false, p2.ok ? `filtered connect in ${p2.ms} ms` : p2.error);

  const p3 = await probe3_fullConnect();
  report("Full connect", p3.ok ? true : false, p3.ok ? `in ${p3.ms} ms` : p3.error);

  const p4 = await probe4_pageWs();
  report("Page WebSocket", p4.ok ? true : false, p4.ok ? `"${(p4.pageUrl || "").slice(0, 50)}" ${p4.detail}` : p4.error);

  const targets = p4.targets || [];
  if (targets.length) {
    console.log(`\n  Targets (${targets.length}):`);
    for (const t of targets) console.log(`    ${t.type.padEnd(6)} ${(t.url || "").slice(0, 60)}`);
  }

  console.log("");
  const verdict = !p2.ok
    ? "Browser-level CDP is broken — restart required:  node browser-doctor.js --restart"
    : !p3.ok && p4.ok
      ? "Browser is HEALTHY. puppeteer.connect() is wedged (known Edge 158 issue) — " +
        "cdp-page.mjs-based scripts work fine. To un-wedge puppeteer: close extra tabs " +
        "(node browser-doctor.js --fix) or restart."
      : p3.ok && p4.ok
        ? "Everything healthy — full puppeteer connect works."
        : "Page target unresponsive — the tab may be stuck loading. Restart is the clean fix:  node browser-doctor.js --restart";
  console.log(`  Verdict: ${verdict}`);

  if (FIX) {
    console.log("\n--fix: closing blank/internal targets…");
    await fixTabs();
    const re = await probe3_fullConnect();
    report("Full connect (re-check)", re.ok ? true : false, re.ok ? `in ${re.ms} ms — wedge cleared` : re.error);
  }

  if (RESTART) {
    console.log("\n--restart: closing browser via CDP (Browser.close)…");
    await browserWsCommand("Browser.close");
    const down = await waitCdpDown();
    console.log(down ? "CDP endpoint is down (browser closed)." : "WARNING: CDP still answering after 20s; proceeding to relaunch anyway.");
    const { spawn } = await import("node:child_process");
    const child = spawn("node", [path.join(__dirname, "browser-start.js")], { stdio: "inherit", cwd: __dirname });
    await new Promise((res) => child.on("exit", res));
    let up = false;
    for (let i = 0; i < 60; i++) {
      if ((await probe1_cdpHttp()).up) { up = true; break; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (up) {
      const re = await probe3_fullConnect();
      report("Full connect (post-restart)", re.ok ? true : false, re.ok ? `in ${re.ms} ms` : re.error);
      console.log("\nBrowser restarted. The friend's session (cookies) survives — it is stored in the browser profile.");
    } else {
      console.log("\nBrowser did not come up after restart — check browser-start.js output.");
      process.exit(1);
    }
  }
}

// tiny guard so the restart-when-down path above stays readable
async function probe1_cdcSafe() {
  return (await probe1_cdpHttp()).up;
}

main().catch((e) => { console.error("doctor error:", e.message); process.exit(1); });
