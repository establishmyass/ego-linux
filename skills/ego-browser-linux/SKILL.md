---
name: ego-browser-linux
description: Browser automation on Linux through ego-browser (ego-lite) and a real local Chromium. Use when a task needs to open or drive websites, fill forms, click through logged-in sessions, extract page data, take screenshots, test or dogfood a web app, or verify what a page actually shows. Runs on this machine, inherits the user's imported logins, and leaves the browser running between invocations.
metadata:
  version: "0.10.0"
  date: "2026-09-18"
---

# ego-browser on Linux

`ego-browser` on PATH is the Linux bridge (`~/Developments/ego-linux`) plus the
ego-lite harness. It drives a real Chromium; the browser outlives the script, so
tabs, cookies and Spaces persist between invocations.

## Run a browser script

```bash
ego-browser nodejs <<'EOF'
const task = await taskSpace("read example");
const page = task.page("p1");
await page.goto("https://example.com");
console.log(await page.snapshot());
await task.finish({ keep: [] });
EOF
```

`ego-browser nodejs -e '<code>'` works when a heredoc is awkward. The script is
Node.js, not page JavaScript: `window` and `document` belong inside
`page.evaluate()`. Helpers (`taskSpace`, `js`, `wait`, …) are injected globals,
not imports.

## Read the API guide before a non-trivial task

The canonical ego-browser skill ships next to the SDK bundle the bridge drives.
`ego-browser doctor` prints both paths (`sdkBundle`, `apiGuide`); the guide is
`<sdkBundle dir>/ego-browser/SKILL.md` (in this workspace:
`~/Developments/ego-lite/package/ego-browser/dist/out/ego-browser/SKILL.md`).

That file is the single source of truth for the TaskSpace/Page/mouse/keyboard
API, `@ref` and `loc=` selector rules, waits, screenshots, and the deliberate
"this is not Playwright" limits. Read it with the `read` tool before writing
anything beyond the snippet above; use `references/api.md` in the same directory
for signatures and uncommon options.

## Spaces, logins and control

- A Space is an isolated browser context; reuse its name and its tabs come back.
  Refs are short-lived: re-snapshot after navigation or DOM changes.
- Logins: `ego-browser import-chrome` copies the user's Chrome cookies/logins
  once. A Space merges the profile jar when it is created and again on every new
  tab, so a login the user makes later still arrives; `ego-browser sync` pushes
  the current jar into every Space. A login you make inside a Space stays there
  and never flows back into the user's profile.
- A browser restart does not erase a Space: `stop` records the tab URLs, and the
  next run reopens them and merges cookies again. Each tab's localStorage (by
  origin) and sessionStorage (per tab) are captured and re-seeded before the
  page boots; IndexedDB is not covered.
- SPA logins that live in localStorage need the opt-in seeding:
  `ego-browser nodejs --sync-storage …` (or `EGO_LINUX_SYNC_STORAGE=1`) copies
  the profile's localStorage for an origin into a new tab before the page boots.
  Off by default because reading it loads that origin in the profile context.
- Permission prompts can be pre-answered for the whole run: `ego-browser nodejs
  --permissions deny …` (or `grant:geolocation,camera`, or `EGO_LINUX_PERMISSIONS`).
  The bridge cannot *detect* a prompt or a manual takeover — that is what
  `handoff`/`takeover` and the permission policy are for.
- Raw CDP (`page.cdp()`, `task.cdp()`) stays inside the current Space: other
  Spaces and the user's own context are invisible and cannot be driven.
- The user can pause you: `ego-browser handoff <name|id>` gives a Space back,
  and mutating helpers then fail with `EGO_TASK_SPACE_USER_IN_CONTROL` until
  `ego-browser takeover <name|id>`. That failure is a hard stop — report it and
  wait. `ego-browser spaces` shows ids, ownership and recorded tabs.

## Operating notes

- One script per round: act, wait for the observable result, print the final
  snapshot so the next round starts from it.
- Snapshots already include form state (`value=`, `checked=`) on fields, so read
  the snapshot before spending a `page.evaluate()` on what a form contains.
- Screenshots: `await page.screenshot({ path: "/tmp/shot.png" })`, then read the
  image if the task is visual.
- The browser is shared: parallel invocations are fine when each uses its own
  Space; do not drive one Page from two processes at once.
- Headed or headless is decided by the launch, not by each call: a running
  profile keeps its mode, and switching requires `ego-browser stop [profile]`
  first. `EGO_LINUX_HEADLESS=1` runs without a display; a visible window is the
  default. `--profile <id>` picks a profile per invocation.
- Admin commands: `spaces`, `handoff`, `takeover`, `sync`, `stop`, `profiles`,
  `import-chrome [profileId]`, `create-profile <name>`, `doctor`.

## When the browser misbehaves

Run `ego-browser doctor` first. If Chromium is missing, set
`EGO_LINUX_CHROMIUM` to the binary; if the SDK bundle is missing, build it with
`cd ~/Developments/ego-lite/package/ego-browser && npm ci && npm run build`, or
point `--sdk-path` / `EGO_BROWSER_SDK` at another bundle. A "no display
detected" error means the machine has no graphical session: add
`EGO_LINUX_HEADLESS=1`.
