# ego-linux gap map

The Linux bridge runs the open-source ego-lite SDK on stock Chromium. It is not
the closed-source ego lite browser app, so app-only UI and patched-engine features
need Linux equivalents or an explicit limitation.

## Current baseline (2026-09-23)

- `npm test`: Linux unit and browser checks pass with loopback sockets available.
  Public CLI checks now cover dialog prompts, popups, downloads, and storage
  deletion across a browser restart.
- Upstream real-browser E2E: 66/69 pass, 1,173 assertions. Failures are the
  page-wheel fixture hit point, Chromium PDF viewer toolbar selector, and the
  SDK's macOS-only `keyboard.paste()` implementation.
- `ego-browser doctor` resolves Chromium and the built SDK. The CLI on PATH is
  this repo's bridge; the browser and task spaces persist across invocations.
- Isolated benchmark on Node 26.8.2 / Chromium 153.0.8010.52, 20 successful
  runs per scenario: empty invocation 61/62 ms p50/p95, taskSpace + snapshot
  77/81 ms, navigation + snapshot 140/143 ms, verified click workflow 233/235
  ms, and cold launch + navigation + snapshot 386/399 ms. These are local
  script timings, not agent task success or a comparison with another tool.

## Stage 1: reliable native Linux use

Follow-up (2026-10-08): Space checkpoints now preserve agent-created login
cookies across restart, retain HttpOnly attributes and forget deleted cookies
that are not supplied again by the profile. Registry writes use private atomic
temporary files and publish mode 0600 files; public listings omit cookie values.
The session fallback for cookie writes now uses the returned CDP session ID.
Snapshot collection also releases its opened sessions if frame collection fails.
The Linux suite passes 42/42. These are checkpoint guarantees, not crash-time
durability for changes made after a checkpoint.

Frame-discovery follow-up: optional frame-parent metadata is now resolved without
admitting orphan or foreign-context frames, and deep reversed frame chains no
longer stop after four passes. The latest Linux suite passes 44/44; the seven
upstream snapshot/ref cases pass with 130 assertions.

1. **Space IDs and writes:** A shared allocator and lock now reserve unique IDs
   across profiles and processes. Saves merge changed fields, preserving a
   handoff made during an agent's tab update. A browser-backed check resumes
   both profiles across separate CLI runs and browser restarts. Existing
   duplicate IDs are detected rather than silently routed; migrate them only
   after backing up their registries and harness page ledgers.
2. **Make Linux setup self-contained.** `scripts/install.sh` now fetches a
   pinned SDK, installs the bridge and skill, and checks Chromium without a
   sibling checkout. The isolated-home install test covers the installed
   command, bundled SDK and guide. A fresh copy in an isolated home also built
   the pinned SDK from a local git mirror and resolved it without any sibling
   checkout. Installation on a separate Linux machine remains the release gate.
3. **Keep profile setup safe.** `create-profile` now rejects `.` and `..` so a
   profile cannot resolve to the profiles directory or its parent. Extend
   profile import only when a concrete non-Default source profile is needed.

## Stage 2: complete browser behavior

Snapshot subtree requests now honor their `frameId`, preventing a backend-node
ID from resolving in another document. Unit coverage uses duplicate IDs across
frames and nested iframe owners; browser coverage verifies a child-frame
subtree and a missing frame. Invalid native snapshot scopes/roots/frameIds are
rejected. The seven upstream snapshot/ref cases pass with 130 assertions.

Native root-selection behavior is now reflected in Linux: prefer the main
document for unqualified IDs, require frame qualification for ambiguous child
matches, and return EGO_INVALID_ARGUMENT for absent roots or unknown frames.
The latest Linux suite passes 45/45; targeted upstream cases remain 7/7.

`REVERSE-ENGINEERING.md` records the official browser artifact, recovered native
helper evidence and byte-identical embedded SDK. Snapshot extraction/serialization
and concrete CDP ownership boundaries are now traced. The native source uses AI
Page Content; Linux currently uses AX. Exact extraction parity remains unverified.

1. Make `keyboard.paste()` portable in the SDK or provide a Linux adapter;
   `insertText()` works for text today but does not cover clipboard semantics.
2. Resolve the page-wheel and PDF viewer cases against stock Chromium without
   depending on version-specific hit points or toolbar markup.
3. Public CLI tests now cover storage deletion across restart,
   popup/dialog/download flows, cross-profile routing, browser restart, and a
   handoff while another CLI process is running. IndexedDB and browser
   permission prompts remain explicit limitations until implemented.
   Gate: every supported API passes the upstream real-browser suite on Linux;
   platform-specific exclusions have a documented reason and replacement.

## Decision gate before speed work

Run the same login, multi-page, form, download, and recovery tasks with
ego-linux and a Linux-native browser baseline. Record task success, elapsed
time, agent rounds, and the cause of each failure. Keep the ego-lite SDK if its
agent workflow value outweighs compatibility upkeep; otherwise retain the
working Linux browser bridge while replacing the SDK-dependent layer. Scripted
API tests and microbenchmarks are supporting evidence, not task-success scores.

First scripted comparison (`npm run compare`, Node 26.8.2, Chromium 153.0.8010.52,
Playwright Core 1.63.0): both completed 20/20 login → form → popup → download
runs. With a warm browser and a fresh Node process and isolated context per run,
ego-linux measured 915/929 ms p50/p95; Playwright measured 466/474 ms. The
runs were interleaved against one local fixture. This shows a latency gap for
this scripted flow; it does not measure agent success, account continuity, or
recovery, so it does not settle the architecture decision.

## Stage 3: speed and delay

After cookie checkpointing, the 2026-10-08 isolated cold/warm run completed
20/20 per scenario on Node 26.8.2 / Chromium 153.0.8010.52. Snapshot invocation
measured 77/79 ms p50/p95, navigation plus snapshot 139/146 ms, click workflow
233/234 ms, and cold launch plus navigation and snapshot 389/399 ms. These are
comparable to the earlier local baseline; they do not establish a speed gain.

`npm run bench -- --cold` now isolates browser data and records p50/p95 for
warm invocation, navigation, a verified click workflow, and cold launch on one
local fixture. Next, profile slow stages before changing them; keep the Stage 2
compatibility gate green.

## Stage 4: harness quality

Track upstream SDK/API changes, keep the Linux skill aligned with the canonical
API guide, and test full agent workflows (login, multi-page research, forms,
downloads, recovery). Judge improvements by task success, elapsed time, and
agent round count rather than feature count.
