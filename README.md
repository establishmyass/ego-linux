# ego-linux

A Linux plugin for the [ego-browser](https://github.com/citrolabs/ego-lite)
agent automation harness.

`ego-lite` is the open-source Node.js half of ego lite: a CDP automation
harness plus the `ego-browser` skill. On macOS the closed-source ego lite app
injects a native `globalThis.ego` object into `ego-browser nodejs`, and that
object is the only thing the harness cannot supply itself. This package
reverse-engineers that native surface on top of a stock Chromium, so
`ego-browser` runs on Linux against a real, persistent, logged-in browser.

No dependencies. Node 22+, any Chromium-based browser (`chromium`,
`google-chrome`, `brave-browser`, …).

```bash
# 1. build the open-source SDK bundle once
cd ../ego-lite/package/ego-browser && npm ci && npm run build

# 2. run an agent script on Linux
cd ../ego-linux
./bin/ego-browser nodejs <<'JS'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot())
JS
```

The browser is launched detached and keeps running between invocations, so
parallel agent processes share the same Spaces, logins and tabs.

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
ego-browser nodejs [--sdk-path <bundle>] [--profile <id>] [--headless] <<'JS' … JS
ego-browser profiles                     list profiles
ego-browser import-chrome [profileId]    copy Chrome cookies/logins/bookmarks/localStorage
ego-browser create-profile <name>        add a profile
ego-browser stop [profileId]             close the browser for a profile
ego-browser doctor                       resolved browser, data dir, profiles
```

Environment: `EGO_LINUX_HOME`, `EGO_LINUX_PROFILE`, `EGO_LINUX_CHROMIUM`,
`EGO_LINUX_HEADLESS=1`, `EGO_BROWSER_SDK`, `EGO_LINUX_CHROME_DIR` (source for
`import-chrome`).

### Installing for agents

```bash
ln -sf "$PWD/bin/ego-browser" ~/.local/bin/ego-browser   # `ego-browser` on PATH
```

The pi skill at `~/.agents/skills/ego-browser-linux/SKILL.md` makes agents reach
for the browser on their own and points them at the canonical ego-browser API
guide bundled in `dist/out/ego-browser/`. Any other skill or agent that expects
`ego-browser nodejs` works unchanged once the symlink is in place.

`nodejs --sdk-path` is the same contract the macOS launcher exposes, so the
upstream real-browser E2E suite runs against this bridge:

```bash
cd ../ego-lite/package/ego-browser
EGO_BROWSER_REAL_E2E_CLI=../../ego-linux/bin/ego-browser \
EGO_LINUX_HEADLESS=1 npm run e2e
```

## Verification

`npm test` runs 7 unit tests over the snapshot renderer and one real-Chromium
smoke test (skipped when Chromium or the SDK bundle is missing).

Against the upstream suite on Chromium 153 / Node 26:

```text
Passed: 66/69 (96%)   Failed: 3/69   Assertions: 1173
```

The three failures are environment-specific, not bridge defects:

- **pointer and scroll helpers** — the fixture clamps its wheel point to the
  viewport bottom, which on Linux font metrics lands on the nested
  `#inner-scroll` container, so the wheel scrolls that container instead of the
  page. A wheel at any other point scrolls the page correctly.
- **Page Chromium PDF viewer download** — the case waits for
  `cr-icon-button#save[iron-icon='cr:file-download']`, the toolbar markup of the
  Chromium version ego lite bundles. Chrome 153's rebuilt PDF viewer no longer
  has that element; the viewer itself is fully reachable (its Download button
  appears in snapshots).
- **Page keyboard interface** — `page.keyboard.paste()` in the harness is
  macOS-only (`clipboard.ts` spawns JXA's NSPasteboard host and throws on other
  platforms). Use `page.keyboard.insertText()` on Linux.

## Files

```text
src/cdp.js        WebSocket CDP transport (public + internal connections)
src/chromium.js   browser discovery/launch/profile handling/Chrome import
src/spaces.js     Space registry, browser contexts, tab inventory
src/snapshot.js   AX-tree collection + native snapshot rendering
src/native.js     globalThis.ego implementation
src/cli.js        ego-browser CLI
```

The SDK's raw CDP traffic and the bridge's own CDP calls use **separate
browser-level connections**, so request ids and flatten sessions can never
collide or leak between them.

## Limitations

- A Space copies the profile's cookies when it is created. Logins added to the
  profile afterwards need a new Space (or a future live-cookie sync).
- Browser contexts do not survive a browser restart; a Space keeps its id and
  name and comes back as a fresh workspace.
- `import-chrome` is a manual, explicit command: it copies cookies, login data,
  preferences, bookmarks and localStorage, and never uploads anything.
- No macOS `upgrade`/autostart commands: this is the browser bridge, not an
  application.
