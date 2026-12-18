# ego-linux

A Linux plugin for the [ego-browser](https://github.com/citrolabs/ego-lite)
agent automation harness.

`ego-lite` is the open-source Node.js half of ego lite: a CDP automation
harness plus the `ego-browser` skill. On macOS the closed-source ego lite app
injects a native `globalThis.ego` object into `ego-browser nodejs`, and that
object is the only thing the harness cannot supply itself. This package
reverse-engineers that native surface on top of a stock Chromium, so
`ego-browser` runs on Linux against a real, persistent, logged-in browser.

Node 22+, npm, git, and a Chromium-based browser (`chromium`, `google-chrome`,
`brave-browser`, …) are required for installation. The bridge has no runtime
Node dependencies.

```bash
git clone https://github.com/establishmyass/ego-linux.git
cd ego-linux
bash scripts/install.sh
~/.local/bin/ego-browser nodejs <<'JS'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot())
JS
```

The browser is launched detached and keeps running between invocations, so
parallel agent processes share the same Spaces, logins and tabs.

For browser-only containers with encrypted profiles and a restricted agent
client, see [private browser services](deploy/private-browser/README.md).
This opt-in mode keeps agents outside the containers and exposes browser
actions over a Unix socket. It does not expose the local SDK or raw CDP.

## What was reverse-engineered

The native contract is documented in
`ego-lite/docs/native-bindings-api.md`; this package implements it:

| `globalThis.ego` | Behavior on Linux |
| --- | --- |
| `listProfiles()` | Profiles are private `--user-data-dir`s under `~/.local/share/ego-linux/profiles/<id>/chrome-data` |
| `createTaskSpace(name, profileId?)` | Creates a browser context (isolated cookies/storage/window), seeds it with the profile's cookie jar, opens one default tab |
| `listTaskSpaces()` | Registry persisted at `<profile>/spaces.json`; reconciles dead contexts after a browser restart |
| `claimTaskSpace(id, name?)` / `useTaskSpace(id)` / `closeTaskSpace()` / `completeTaskSpace()` | Ownership + registry semantics, incl. `agent` / `agentDelegatedToUser` / `user` |
| `handOffTaskSpace()` / `takeOverTaskSpace()` | Toggles ownership; mutating calls then answer `{ error: "manual_takeover", error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" }` and `snapshot()` rejects with the same code |
| `createTab(url)` / `listTabs()` | `Target.createTarget` / `Target.getTargets` scoped to the Space's browser context; the tab activated by `Target.activateTarget` is reported as `active` |
| `snapshot(options)` | `Accessibility.getFullAXTree` per frame (OOPIFs included) rendered into the native text format |
| `sendCDPMessage(json)` / `onCDPMessage` / `onSendCDPMessageError` | Browser-level WebSocket, verbatim forwarding, with no-selection / not-found / user-control failures reported through `onSendCDPMessageError` |
| `setAgentTaskState` / `animationHighlightMouseToPosition` | Status strings (the harness's user-control probe uses them) |
| `getBrowserVersion()` | `{ currentVersion, updateAvailable: false }` |

Error objects use the stable codes the harness branches on
(`EGO_TASK_SPACE_NOT_SELECTED`, `EGO_TASK_SPACE_NOT_FOUND`,
`EGO_TASK_SPACE_USER_IN_CONTROL`, `EGO_SNAPSHOT_FAILED`,
`EGO_PROFILE_NOT_FOUND`, `EGO_CDP_CHANNEL_UNAVAILABLE`, …).

### Snapshot format

`ego.snapshot()` returns `{ content, refs }` where `refs[i]` is
`{ refId, backendNodeId, role, name, href?, loc?, frameId? }` and `content` is
a two-space indented tree:

```text
root
  heading "Example Domain"
    text "This domain is for use in examples."
  link "Learn more" [ref=1, href=/domains/example, loc=href:/domains/example]
  iframe "Embedded" [ref=2, loc=role:iframe[name="Embedded"]]
    root
      button "Run" [ref=3, loc=role:button[name="Run"]]
```

Rules derived from the harness parsers (`snapshot-result.ts`,
`element-resolver.ts`, `page-ref-registry.ts`):

- only child-frame refs carry `frameId`; the page document is the default, and
  the harness verifies ref document identity against `Page.getFrameTree`.
- refs are handles for action: actionable ARIA roles plus every **focusable**
  AX node (that is why a `tabindex` dialog gets a ref while a heading does not).
- links render their href path; `loc=href:<path>` is only published when that
  href is unique inside its frame, otherwise only the `href=` field remains.
- other stable locators are `loc=role:<role>[name="<name>"]`; the harness
  re-validates every locator and drops non-unique ones, so ambiguous output is
  self-healing.
- `scope: "only_within_viewport"` filters nodes whose `DOMSnapshot` layout
  bounds do not intersect the viewport (offscreen iframes take their whole
  subtree with them); `"subtree"` re-renders from one `backendNodeId`; and a
  tiny `maxResultLength` short-circuits so the user-control probe stays cheap.

## CLI

```text
ego-browser nodejs [--sdk-path <bundle>] [--profile <id>] [--headless]
                   [--sync-storage] [--permissions <policy>] <<'JS' … JS
  -e '<js>'                              run a script without a heredoc
ego-browser profiles                     list profiles
ego-browser import-chrome [profileId]    copy Chrome cookies/logins/bookmarks/localStorage
ego-browser create-profile <name>        add a profile
ego-browser spaces                       list Spaces, ownership and recorded tabs
ego-browser handoff <name|id>            reserve a Space for the user; the agent pauses
ego-browser takeover <name|id>           return a Space to the agent
ego-browser sync                         push the profile's cookies into every Space
ego-browser stop [profileId]             record tabs, then close the browser
ego-browser doctor                       resolved browser, data dir, profiles
ego-browser skill                        print the selected SDK's usage guide
```

`handoff` / `takeover` are the Linux stand-in for ego lite's control UI: they
edit the registry only, so they work while an agent process is running, and the
agent observes the change on its next call (a hand-off makes mutating bindings
answer `EGO_TASK_SPACE_USER_IN_CONTROL`, exactly like the native boundary).

Environment: `EGO_LINUX_HOME`, `EGO_LINUX_PROFILE`, `EGO_LINUX_CHROMIUM`,
`EGO_LINUX_HEADLESS=1`, `EGO_LINUX_SYNC_STORAGE=1`, `EGO_LINUX_PERMISSIONS`,
`EGO_LINUX_UNSAFE_CDP=1`,
`EGO_BROWSER_SDK`, `EGO_LINUX_CHROME_DIR` (source for `import-chrome`).

### Installing for agents

`scripts/install.sh` fetches and builds the pinned compatible ego-lite SDK,
copies the bridge and bundle into `~/.local/share/ego-linux/runtime`, and links
the CLI into `~/.local/bin`. It links the Linux skill into both
`~/.agents/skills` and `~/.codex/skills`. Browser profiles remain outside the
runtime directory, so rerunning the installer updates code without replacing
profiles. The installer checks Node and Chromium before changing the runtime.
It leaves existing non-symlink CLI and skill paths alone. Set
`EGO_LINUX_SDK_OUT=/path/to/ego-browser/dist/out` to install an already-built
SDK without downloading it. Set `EGO_LINUX_HOME` to change the data location.
Run `ego-browser doctor` to see the installed SDK and its canonical API guide.

In Codex with restricted network access, browser commands need
`exec_command` with `sandbox_permissions: "require_escalated"`: Chromium's
host-loopback CDP endpoint and profile state are outside the workspace sandbox.
A successful `doctor` checks paths only. Verify the connection with
`ego-browser nodejs -e 'console.log("ego ready")'` through the normal approval
flow, then use that permission mode for subsequent browser commands. See
[Codex sandboxing](https://learn.chatgpt.com/docs/sandboxing).

`nodejs --sdk-path` is the same contract the macOS launcher exposes, so the
upstream real-browser E2E suite runs against this bridge:

```bash
cd ../ego-lite/package/ego-browser
EGO_BROWSER_REAL_E2E_CLI=../../../ego-linux/bin/ego-browser \
EGO_LINUX_HEADLESS=1 npm run e2e
```

## Space lifecycle

- **Logins flow into a Space, not just once.** A Space merges the profile's
  current cookies at creation and again every time it opens a new tab, so a
  login the user made afterwards still reaches it. Cookies already inside the
  Space always win; nothing is copied back into the profile.
- **Spaces survive a browser restart.** Every snapshot records the Space's
  cookie jar and the active tab's localStorage and sessionStorage; `stop`
  records every tab's storage, plus the tab URLs. Agent-created login cookies
  are restored before the profile's current cookies are merged in. These
  checkpoints are stored in owner-only `spaces.json` files and are not included
  in public Space listings. When the next run reopens the Space, its tabs,
  active tab and page storage
  come back through a bootstrap script that runs before the page's own scripts,
  so no reload is needed. localStorage is kept per origin, sessionStorage per
  tab; the snapshot is capped at 50 origins, 200 entries per origin and 4 KB per
  value. IndexedDB is not covered: dumping and replaying arbitrary structured
  clones is a different feature with a much worse size profile.
  Changes after the last successful snapshot or `stop` checkpoint can be lost
  if the browser crashes.
- **Form state is in the snapshot.** Textboxes, comboboxes, sliders and
  checkboxes print `value=` / `checked=` metadata, so reading a filled form
  does not cost an extra `page.evaluate()`. Chromium masks password values.
- **SPA logins can be seeded on request.** With `--sync-storage` (or
  `EGO_LINUX_SYNC_STORAGE=1`), a new tab whose origin has no Space storage yet
  gets the profile's localStorage through a bootstrap script that runs before
  the page's own scripts — no extra load and no reload. Reading it means loading
  that origin in the profile context, which is why this is off by default and
  cached per process.
- **Permission prompts can be pre-answered.** `--permissions deny` (or
  `grant:geolocation,camera`, `deny:notifications`, `grant-all`) sets the
  policy on every Space context through `Browser.setPermission`, so an agent
  never stalls on a geolocation/notifications/camera prompt. The descriptors
  CDP can set are the kebab-case browser permissions; device choosers
  (USB/serial/HID/Bluetooth) have no CDP setter and are reported when asked for.
  Detecting a prompt (or a manual takeover) is not possible over CDP at all —
  that is what `handoff`/`takeover` and this policy are for.
- **A Space revives into the harness unchanged.** After a browser restart the
  restored tabs are written back into the harness page ledger, so
  `taskSpace(name).page('p1')` still resolves instead of failing with "page
  label not found". The ledger lives under `<data dir>/harness-state/<profile>`
  so two profiles cannot collide on `space-<id>.json`.
- **Page labels survive CLI runs.** The harness scopes its page ledger to a
  browser instance derived from `process.ppid` (macOS's long-lived launcher);
  the CLI points that at the Chromium instance instead, so
  `taskSpace("name")` in a later run resolves the same `p1` and its tab, while a
  browser restart starts a fresh ledger as it should.
- **The Space registry survives concurrent writers.** A shared allocator gives
  Spaces unique ids across profiles, and a registry lock serializes writes.
  Saves merge changed fields into the latest record, so a tab update does not
  undo a handoff. Existing duplicate ids are reported rather than routed to
  an arbitrary profile.
- **Raw CDP is scoped to the selected Space.** Session commands must belong to
  it, `Target.createTarget` gets its browser context injected,
  `Target.getTargets` and target lifecycle events are filtered to it,
  `Storage.*` cookie calls default to its jar, and context creation/disposal and
  `Browser.close` are refused with a protocol error. `EGO_LINUX_UNSAFE_CDP=1`
  turns the policy off for debugging.

## Verification

`npm test` runs unit tests over the snapshot renderer and the Space registry, a
real-Chromium smoke test, and an integration suite covering cookie seeding and
late sync, localStorage/sessionStorage capture and opt-in seeding, per-Space CDP
scoping, Space restore after a browser restart, profile/Chrome-import handling,
public CLI dialog/popup/download flows, storage deletion through restart,
and cross-process user-control handoff/takeover (the browser-backed tests skip when Chromium
or the SDK bundle is missing). CI uses the installer's SDK revision and runs
the upstream pending-navigation test for evaluation and screenshots on both
Node 22 and 24. [SDK revision](scripts/ego-lite-revision)

On November 21, 2026, all 48 Linux tests passed on Node 22, 24 and 26 with
headless Chromium 158. The unmodified upstream v2.2.1 suite passed **79 of 83**
cases on Node 26.8.2, including PDF viewer downloads, iframe actions and
pending-navigation recovery. Four cases failed. [Upstream release](https://github.com/citrolabs/ego-lite/releases/tag/v2.2.1)

- **Pointer and scroll helpers.** The fixture's wheel point landed inside
  `#inner-scroll-content`. The nested container scrolled 300 px. Moving the
  wheel over the page scrolled the document 300 px.
- **Page load states** and **Page automation hooks.** These cases call
  `egoAutomated.disable` and `egoAutomated.ping` from Ego's patched browser.
  Stock Chromium reports both commands as unavailable.
- **Page keyboard interface.** The upstream clipboard supports macOS and
  Windows. On Linux, use `page.keyboard.insertText()` to enter plain text.

## Performance

Measured warm, headless, on Chromium 153 (the CLI round trip is extra):

| page | snapshot |
|---|---|
| fixture page, 104 tree lines | 15–30 ms |
| 500 buttons, 503 lines | ≈110 ms (≈0.2 ms/node) |
| 8 same-process iframes, 339 lines | ≈45 ms |
| cross-origin OOPIF host | ≈13 ms |
| page holding 2.8 MB of localStorage | ≈15 ms first, ≈5 ms after |
| per-invocation fixed cost (`ego-browser -e 0`) | ≈61 ms p50 |
| cold launch + navigation + snapshot | ≈386 ms p50 |

Run `npm run bench -- --cold` for an isolated 20-run p50/p95 baseline of warm
invocation, a verified click workflow, and cold launch. The snapshot-shape rows
above are separate profiling measurements. The storage capture reads at most 200 entries per store and skips values over
4 KB **inside the page**, and repeats are throttled to once per 5 s per tab
(`stop`/`sync` always capture), so a storage-heavy SPA cannot tax every
snapshot. Every snapshot re-reads the accessibility tree from the live document — one
parallel fetch per frame, then owner and viewport lookups in parallel — so there
is no cache to invalidate. A viewport snapshot additionally asks `DOMSnapshot`
for layout bounds, and each snapshot folds the active tab's storage into the
Space registry.

`npm run compare` runs a separate scripted login → form → popup → download
fixture against ego-linux and Playwright Core on the same installed Chromium.
It uses fresh Node processes and isolated browser contexts, checks the saved
download, and reports p50/p95 over 20 interleaved runs. It measures API
workflow latency, not agent task success.

## Files

```text
src/cdp.js        WebSocket CDP transport (public + internal connections)
src/chromium.js   browser discovery/launch/profile handling/Chrome import
src/spaces.js     Space registry, browser contexts, tab inventory
src/snapshot.js   AX-tree collection + native snapshot rendering
src/native.js     globalThis.ego implementation
src/cli.js        ego-browser CLI
bench/            latency baseline (`npm run bench`)
test/             unit + real-Chromium integration tests
.github/          CI: build the SDK bundle, run the suite on Node 22 and 24
```

The SDK's raw CDP traffic and the bridge's own CDP calls use **separate
browser-level connections**, so request ids and flatten sessions can never
collide or leak between them.

## Limitations

- Browser contexts are not durable: a restored Space brings back cookie state,
  tab URLs, localStorage and sessionStorage, but not IndexedDB.
- Only cookies sync from the profile into a Space by default. localStorage
  seeding needs `--sync-storage`, because reading it loads the origin in the
  profile context (with that site's real side effects).
- User control is registry state. There is no in-browser overlay. Chromium
  exposes no CDP event for permission prompts or a manual takeover, so the
  bridge cannot auto-pause the agent the way the patched engine does; it offers
  a permission policy (`--permissions`) and explicit `handoff`/`takeover`
  instead.
- The snapshot is an AX-tree reconstruction: stable locators are `role+name`
  and `href` (CSS paths built from DOMSnapshot attributes would add a second,
  less stable locator family), and `includeActionMarks` is a locator hint rather
  than the native mark. There is no snapshot cache by design: every call reads
  the live tree at roughly 0.2 ms per node.
- `import-chrome` is a manual, explicit command: it copies cookies, login data,
  preferences, bookmarks and localStorage, and never uploads anything.
- No macOS `upgrade`/autostart commands: this is the browser bridge, not an
  application.
