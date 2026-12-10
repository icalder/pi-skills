---
name: browser-tools
description: Interactive browser automation via Chrome DevTools Protocol. Use when you need to interact with web pages, test frontends, or when user interaction with a visible browser is required.
---

# Browser Tools

Chrome DevTools Protocol tools for agent-assisted web automation. These tools connect to Edge running on `:9222` with remote debugging enabled.  Thery work in WSL and the sandbox, and can be used to navigate pages, evaluate JavaScript, take screenshots, pick elements, inspect cookies, and extract page content.

## Setup

Run once before first use:

```bash
cd {baseDir}/browser-tools
npm install
```

## Start Edge

Use this command to launch Edge. It works everywhere, _even in the sandbox_. Do not attempt to install or run Chrome directly. Always use `browser-start.js` to launch Edge with remote debugging enabled.

```bash
{baseDir}/browser-start.js              # Fresh profile
{baseDir}/browser-start.js --profile    # Copy your Edge profile first
```

Launch Edge with remote debugging on `:9222`. It runs on the Windows side
through WSL interop and works from any working directory (every Windows exec
pins its cwd to `/tmp`, since interop rejects a cwd that only exists in a
private mount namespace, as in the agent sandbox). Overrides: `WIN_USER`,
`BROWSER_PROFILE_DIR` (skips profile discovery), `EDGE_EXE`, `WSL_CMD_EXE`,
`WIN_USERS_DIR`, `BROWSER_TOOLS_DEBUG=1`.

## Edge 158 connect wedge — read this before debugging "nothing happens"

On Edge 158, `puppeteer.connect({browserURL})` can **hang forever** (no
error, no timeout) while the browser itself is perfectly healthy. Symptom:
a script appears to do nothing for minutes.

Cause: Edge exposes each tab as a non-standard `type:"tab"` wrapper target
plus the content target (`type:"page"` / `type:"other"`). Puppeteer's
browser-level session waits for `Target.attachedToTarget` on every
pre-existing page target; in several states (extra `edge://newtab` internal
target present, a page whose navigation never committed, asleep tabs) Edge
never fires that event for the pre-existing page target, so the wait never
completes. `protocolTimeout` does not apply — no CDP command is in flight.

Diagnostic signature (all four):

1. `curl http://localhost:9222/json/version` answers
2. raw CDP `Browser.getVersion` answers <100 ms
3. `puppeteer.connect({browserURL, targetFilter: () => false})` succeeds <200 ms
4. full `puppeteer.connect()` never resolves

Remedies:

- **Best: bypass.** Use `cdp-page.mjs` (below) — it drives the page target's
  own WebSocket and is immune to the wedge in every state observed.
- `node {baseDir}/browser-doctor.js --fix` — closes blank/internal targets
  (often clears it).
- `node {baseDir}/browser-doctor.js --restart` — `Browser.close` over CDP +
  relaunch via `browser-start.js`. Always clears it; the profile and logged-in
  sessions survive the restart. (No PowerShell/taskkill in the WSL sandbox
  view — CDP `Browser.close` is the shutdown path.)
- It can also clear spontaneously when the target tree stabilises (e.g. a
  page finishes loading with its iframes).

## Direct Page Control (Node) — `cdp-page.mjs`

For Node scripts that drive a page (extraction, testing), import
`cdp-page.mjs` instead of calling `puppeteer.connect()` — see the wedge
section above for why.

```js
import { openPageSession } from "{baseDir}/cdp-page.mjs";

const page = await openPageSession({ urlIncludes: "ebay.co.uk" }); // or {} for any page tab
await page.navigate("https://example.com", { timeoutMs: 60000 });
await page.waitForFunction(() => document.querySelector("h1"), { timeoutMs: 15000 });
const title = await page.evaluate(() => document.title);
const data = await page.evaluate(async (opts) => {
  const r = await fetch(opts.path, { credentials: "include" }); // runs in page context
  return r.json();
}, { path: "/api/thing" });
page.onResponse(/\/api\/thing/, (res) => console.log(res.url, res.status));
page.close();
```

Everything is hard-timeout-bounded; nothing can hang indefinitely.
Also exported: `listTargets()`, `browserWsUrl()`, `createPage(url)` (new tab
via browser-level `Target.createTarget` — safe even while a full puppeteer
connect is wedged), `closeTarget(id)`, `closeBrowser()`.

### Batching — one process, one evaluate per step

For any multi-step flow (form fills, assertions, screenshots of one flow),
use this path — not the puppeteer-based scripts. Each puppeteer-based call
spawns a fresh process plus a `puppeteer.connect()` handshake over the WSL
boundary (~5s per call); the raw page path answers the same interactions in
~160ms total, with individual `page.evaluate()` calls at ~1ms.

The pattern that makes it fast:

- One node process per verification, not one process per step or per
  interaction — `openPageSession()` once, `page.evaluate()` for every
  step, `page.close()` at the end.
- One evaluate per step: click → type → wait → assert inside one body.
  Multiple small `page.evaluate()` calls are still fast individually, but
  the round trip (Node → CDP → Edge) per call adds up.
- Pick the tab with `{ urlIncludes: "..." }` — never `pages().at(-1)`,
  which reads a stale tab and costs a clear-and-reopen.
- Freshly spawned Node processes pay ~0.2s import+connect overhead — that
  is the floor for one call, and it is why a whole flow should live in
  one process.

## Browser Doctor — `browser-doctor.js`

```bash
node {baseDir}/browser-doctor.js           # 4-layer health report + verdict
node {baseDir}/browser-doctor.js --fix     # + close blank/internal targets, re-check
node {baseDir}/browser-doctor.js --restart # CDP Browser.close + relaunch + wait for ready
node {baseDir}/browser-doctor.js --cdp-url http://localhost:9222
```

Layers: CDP HTTP endpoints → browser-level CDP (filtered connect) → full
puppeteer connect → direct page-WebSocket evaluate. Prints the target list
(tabs/iframes) and a verdict naming the broken layer and the fix.
Run it first whenever a browser script appears stuck.

## Navigate

```bash
{baseDir}/browser-nav.js https://example.com
{baseDir}/browser-nav.js https://example.com --new
```

Navigate to URLs. Use `--new` flag to open in a new tab instead of reusing current tab.

## Evaluate JavaScript

```bash
{baseDir}/browser-eval.js 'document.title'
{baseDir}/browser-eval.js 'document.querySelectorAll("a").length'
```

Execute JavaScript in the active tab. Code runs in async context. Use this to extract data, inspect page state, or perform DOM operations programmatically.

## Screenshot

```bash
{baseDir}/browser-screenshot.js
```

Capture current viewport and return temporary file path. Use this to visually inspect page state or verify UI changes.

## Pick Elements

```bash
{baseDir}/browser-pick.js "Click the submit button"
```

**IMPORTANT**: Use this tool when the user wants to select specific DOM elements on the page. This launches an interactive picker that lets the user click elements to select them. The user can select multiple elements (Cmd/Ctrl+Click) and press Enter when done. The tool returns CSS selectors for the selected elements.

Common use cases:
- User says "I want to click that button" → Use this tool to let them select it
- User says "extract data from these items" → Use this tool to let them select the elements
- When you need specific selectors but the page structure is complex or ambiguous

## Cookies

```bash
{baseDir}/browser-cookies.js
```

Display all cookies for the current tab including domain, path, httpOnly, and secure flags. Use this to debug authentication issues or inspect session state.

## Extract Page Content

```bash
{baseDir}/browser-content.js https://example.com
```

Navigate to a URL and extract readable content as markdown. Uses Mozilla Readability for article extraction and Turndown for HTML-to-markdown conversion. Works on pages with JavaScript content (waits for page to load).

## When to Use

- Testing frontend code in a real browser
- Interacting with pages that require JavaScript
- When user needs to visually see or interact with a page
- Debugging authentication or session issues
- Scraping dynamic content that requires JS execution

---

## Efficiency Guide

### DOM Inspection Over Screenshots

**Don't** take screenshots to see page state. **Do** parse the DOM directly:

```javascript
// Get page structure
document.body.innerHTML.slice(0, 5000)

// Find interactive elements
Array.from(document.querySelectorAll('button, input, [role="button"]')).map(e => ({
  id: e.id,
  text: e.textContent.trim(),
  class: e.className
}))
```

### Complex Scripts in Single Calls

Wrap everything in an IIFE to run multi-statement code:

```javascript
(function() {
  // Multiple operations
  const data = document.querySelector('#target').textContent;
  const buttons = document.querySelectorAll('button');
  
  // Interactions
  buttons[0].click();
  
  // Return results
  return JSON.stringify({ data, buttonCount: buttons.length });
})()
```

### Batch Interactions

**Don't** make separate calls for each click. **Do** batch them:

```javascript
(function() {
  const actions = ["btn1", "btn2", "btn3"];
  actions.forEach(id => document.getElementById(id).click());
  return "Done";
})()
```

### Typing/Input Sequences

```javascript
(function() {
  const text = "HELLO";
  for (const char of text) {
    document.getElementById("key-" + char).click();
  }
  document.getElementById("submit").click();
  return "Submitted: " + text;
})()
```

### Reading App/Game State

Extract structured state in one call:

```javascript
(function() {
  const state = {
    score: document.querySelector('.score')?.textContent,
    status: document.querySelector('.status')?.className,
    items: Array.from(document.querySelectorAll('.item')).map(el => ({
      text: el.textContent,
      active: el.classList.contains('active')
    }))
  };
  return JSON.stringify(state, null, 2);
})()
```

### Waiting for Updates

If DOM updates after actions, add a small delay with bash:

```bash
sleep 0.5 && {baseDir}/browser-eval.js '...'
```

### Investigate Before Interacting

Always start by understanding the page structure:

```javascript
(function() {
  return {
    title: document.title,
    forms: document.forms.length,
    buttons: document.querySelectorAll('button').length,
    inputs: document.querySelectorAll('input').length,
    mainContent: document.body.innerHTML.slice(0, 3000)
  };
})()
```

Then target specific elements based on what you find.
