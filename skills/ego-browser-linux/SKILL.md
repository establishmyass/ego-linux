---
name: ego-browser-linux
description: Browser automation on Linux through ego-browser (ego-lite) and a real local Chromium. Use instead of calling chromium/chrome headless, Playwright or Puppeteer directly. Use when a task needs to open or drive websites, fill forms, click through logged-in sessions, extract page data, take screenshots, test or dogfood a web app, or verify what a page actually shows. Runs on this machine, inherits the user's imported logins, and leaves the browser running between invocations.
metadata:
  version: "0.12.1"
  date: "2026-11-01"
---

# ego-browser on Linux

`ego-browser` on PATH is the Linux bridge plus the ego-lite harness. It drives
a real Chromium that keeps running: tabs, cookies,
logins and Spaces persist between invocations. An invocation costs tens of
milliseconds warm and sub-second cold (Chromium launch) — calling freely is
cheap; waits are where rounds are lost.

## Private browser service

When the user assigns a private profile or `EGO_BROWSER_SERVICE_DIR` is set,
use the restricted client. The local `nodejs` instructions below apply only
to ordinary local profiles.

```bash
ego-browser remote --profile codex status
ego-browser remote --profile codex navigate https://example.com
ego-browser remote --profile codex snapshot
ego-browser remote --profile codex click @1
ego-browser remote --profile codex fill @2 'search text'
ego-browser remote --profile codex press Enter
```

The operator supplies the socket directory or an explicit `--socket` path.
Responses are JSON; snapshot `content` uses `ref=N`, addressed as `@N`.
Take a new snapshot after an action; navigation may still be loading.
`screenshot` returns a PNG as base64 in `data`. One page is available per
service. Origins are configured by the operator.

A locked, missing or denied service requires operator help. Keep private work
on the assigned service: do not fall back to local `nodejs`, import cookies,
open profile files, use Podman management, or change the service configuration.
The service supports `status`, `navigate`, `snapshot`, `screenshot`, `click`,
`fill`, and `press`; it provides no JavaScript, CDP, cookie, download or file APIs.

## Codex sandbox

With restricted network access, run browser commands through `exec_command`
with `sandbox_permissions: "require_escalated"` and a justification that the
command needs the host Chromium connection. Use the tool's approval flow for
the requested browser task. Chromium listens on host loopback (`127.0.0.1`),
which an isolated Codex network cannot reach; its profile and state also live
outside the workspace. This applies to `nodejs`, `sync`, and `stop`; registry
commands also need escalation when their data directory is read-only.

`ego-browser doctor` only resolves paths; success does not test the browser
connection. Verify with `ego-browser nodejs -e 'console.log("ego ready")'`
using the same permission mode as subsequent rounds. A `failed to connect`
or connection timeout inside the sandbox calls for an approved retry of that
command outside the sandbox. Headless mode does not grant network access.
If escalation is denied, report that restriction and stop the browser work.

## The round

One invocation is one round. Spaces, tabs and Page labels persist between
rounds; Node variables do not. Each round: resume the same Space, act in
batches, wait for the result that matters, print the snapshot last.

```bash
ego-browser nodejs <<'EOF'
const task = await taskSpace("read example"); // reuse, don't recreate
const page = task.page("p1");                 // p1 persists
await page.goto("https://example.com");

console.log({ spaceId: task.spaceId, page: page.label });
console.log(await page.snapshot());           // last line: next round's view
EOF
```

- One Space per user goal. Print `task.spaceId` in round 1 and resume with
  `taskSpace(7)` in later rounds. A stuck, blocked or timed-out page is
  recovered inside that Space (re-snapshot, reload, navigate); a new Space is
  not a retry.
- Batch every action the last snapshot already justifies, then observe once.
  Observe between actions only when an intermediate result changes the plan.
- Navigate `p1` with `goto()` instead of opening a Page per URL; `newPage()`
  only when several Pages must stay open together.
- Finish with `await task.finish({ keep: [] })`. Keep a Page only when the user
  explicitly wants to view or continue from it.
- Heredoc for anything multi-line; `-e '<code>'` for one-liners. The script is
  Node.js — Page globals (`window`, `document`) live only inside
  `page.evaluate()`.

## Batch into the round, not across rounds

Spawn costs 70 ms warm; what a round really costs is the model turn around it.
One invocation should finish everything that round needs — every URL, every
action, the final observation — and print one compact result.

Measured on three URLs:

| Shape | Wall time | Model turns |
| --- | --- | --- |
| Three invocations | 2,167 ms | 3 |
| One invocation, sequential `goto` | 1,823 ms | 1 |
| One invocation, Node `fetch` + `Promise.all` | 193 ms | 1 |
| One call, three concurrent processes, one Space each | 851 ms | 1 |
| One invocation, three Pages in one Space | 2,018 ms | 1 |

- No JavaScript needed: fetch every URL in the same script with Node `fetch`
  and `Promise.all`; open no Page at all.
- Cookies or same-origin rules needed, no UI: `page.fetch(url)` runs in the
  Page session.
- JavaScript needed: loop `goto()` on one Page inside one script, extract fields
  with `page.evaluate()`, and print a compact JSON array — not one snapshot per
  site.
- `snapshot()` is for choosing an action target, not for harvesting text. When
  a subtree is enough, pass `{ scope: "subtree", root: "@12" }`.
- One Space per goal, resumed with `taskSpace(id)`. If `ego-browser spaces`
  grows by more than one space per goal, the script is creating instead of
  resuming.
- Parallelism lives across processes, not across Pages: extra Pages in one
  Space serialise (2,018 ms for three), while three concurrent
  `ego-browser nodejs` invocations each holding their own Space finish in
  851 ms. Use concurrency only when one goal genuinely needs several
  independent sessions.

## Wait discipline — this is where time is spent

Defaults are sized for slow pages; guessing against them costs the round.

| Call | Default | Note |
| --- | --- | --- |
| `click`, `fill`, `hover`, `dragAndDrop`, `selectOption`, `press` | 3 s | element usable wait |
| `waitForSelector`, `waitForURL`, `waitForLoadState`, `waitForFunction`, `waitForEvent`, `waitForFileChooser` | 10 s | the common wrong-guess cost |
| `goto`, `reload` | 15 s | |
| `page.evaluate` | 14 s execution | chunk long in-page work |
| `page.cdp`, CDP responses | 15 s | a busy main thread stalls them |
| `task.waitForControl` | 10 min | polls every 20 s |

- Pass an explicit `{ timeout: 1_000..3_000 }` to any wait that may legitimately
  not happen; a wrong selector then fails in seconds instead of 10. Measured:
  default `waitForSelector` miss = 10,002 ms, with `{ timeout: 1_000 }` = 1,001 ms.
- On timeout, print the current snapshot and re-plan from it. A timeout is data:
  read what the page did before choosing the next action.
- Wait on observables — `waitForURL`, `waitForSelector`, `waitForFunction` —
  rather than fixed sleeps. `waitForTimeout()` is only for state nothing else
  can observe.
- When absence is plausible, catch the wait error, record it, and still print
  the snapshot: one round then yields both the failure and the next view.
- Never call `task.waitForControl()` bare. Normal user hand-off is
  `await task.handOff()` followed by ending the round; if the script must wait
  in place, pass `{ interval: 1_000, timeout: 30_000 }`.
- `page.evaluate()` that hits its safety timeout reports `executionStopped` and
  `mayHaveLateEffects`; treat the page as possibly dirty and reload or close it
  before any unsafe follow-up.

## Read the API guide before round two

Run `ego-browser skill` to read the selected SDK's guide before using APIs
beyond goto, click and fill. Use `help("Page.goto")` inside a script for
signatures without leaving the round. ego-browser is not Playwright: only the documented
TaskSpace/Page/mouse/keyboard APIs exist — `page.evaluate()` and `page.cdp()`
are the escape hatches, not guessed methods.

## Observation

- A snapshot is the default surface, and it already prints form state
  (`value=`, `checked=`), so a filled form needs no extra `page.evaluate()`.
  Request a screenshot only for visual targets, then read the PNG.
- Scope: default viewport; `{ scope: "full_page" }` for the whole document;
  `{ scope: "subtree", root: "@12" }` to focus a known ref, including an iframe.
  A missing or ambiguous subtree root returns `EGO_INVALID_ARGUMENT`: take a
  fresh snapshot of that Page and choose a ref from it before retrying.
- Refs (`@21`) are short-lived handles: take a fresh snapshot after the page
  changes, before the next action.
- Canvas/map/editor UIs with no useful DOM semantics: screenshot plus
  `mouse`/`keyboard`, and verify the result from a screenshot.

## Spaces, logins, control

- A Space is an isolated cookies/storage/window context. It merges the profile's
  cookie jar at creation and on every new tab, so logins flow in; a login made
  inside the Space never flows back into the user's profile. `ego-browser sync`
  pushes the profile's cookies into every Space; `import-chrome` copies the
  user's Chrome cookies/logins/bookmarks/localStorage once.
- A successful snapshot checkpoints the Space's cookies, including agent-created
  logins, and the active tab's localStorage/sessionStorage. `stop` checkpoints
  every tab. These checkpoints restore after a browser restart; changes made
  after the last checkpoint can be lost on a crash. IndexedDB is not captured.
  SPA logins in localStorage need `--sync-storage` (or
  `EGO_LINUX_SYNC_STORAGE=1`) to reach a new tab.
- `--permissions deny` / `grant:geolocation,camera` pre-answers prompts so a
  round cannot stall on one.
- `handoff <name|id>` gives a Space to the user; mutating calls then answer
  `EGO_TASK_SPACE_USER_IN_CONTROL` — a hard stop. End the round, report it and
  wait for the user to explicitly ask to continue before using `takeover`.
  `spaces` lists ids, ownership and recorded tabs.
- Headed/headless is fixed at launch: a running profile keeps its mode, so
  `EGO_LINUX_HEADLESS=1` takes effect on a fresh launch (or after `stop`).
  `--profile <id>` applies per invocation; leave profiles alone unless the user
  asks for one.
- One Page is driven by one process at a time; parallel runs are fine when each
  uses its own Space.

## Admin commands

`doctor` (resolved browser, data dir, SDK and guide paths) — `spaces` —
`stop [profile]` (records tabs, closes browser) — `handoff` / `takeover` —
`sync` — `import-chrome [profile]` — `profiles` — `create-profile <name>`.

## When it misbehaves

Run `ego-browser doctor` first. Chromium missing → set `EGO_LINUX_CHROMIUM`;
SDK bundle missing → run `bash scripts/install.sh` from an ego-linux checkout
or point `--sdk-path` / `EGO_BROWSER_SDK` at another bundle; "no display
detected" → `EGO_LINUX_HEADLESS=1`. On Linux use
`keyboard.insertText()` — `keyboard.paste()` is macOS-only.
