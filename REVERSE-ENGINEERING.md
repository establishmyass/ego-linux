# ego lite artifact investigation

Initial inspection: 2026-10-08. Target is ego lite, interpreted from the user's
“Eagle Lights” in the existing ego-lite/ego-linux conversation.

## Current result

The requested helper/runtime, snapshot and ownership boundaries have now been
traced in the shipped 0.5.1.13 artifact. The helper connects through named Mojo
services to an embedded Node runtime. Native snapshots extract AI Page Content,
select frame-qualified subtree roots, format text/refs and return through the
service callback. Both snapshot and raw CDP paths enforce controller ownership;
handoff/takeover use the same controller state. This is static, source-bound
analysis; it does not reconstruct every browser feature or establish execution
on macOS. Linux acceptance uses its own Chromium fixtures.

The investigation produced Linux fixes for subtree/frame identity and errors,
deep frame discovery, failed-session cleanup and authenticated restart. Latest
verification: **45/45 Linux tests**, **7/7 targeted upstream cases, 130 assertions**.
The broader four-stage roadmap remains ongoing; native rendering equivalence,
portable paste and the other documented compatibility gaps are not claimed done.

## Source and tool identity

- `ego-lite`: fetched `origin/main`; local HEAD remains
  `dca7003349c5f7132189ba00547cbbd7ff8e597e` (2026-09-17), with no incoming
  commits and a clean checkout. The repository contains the SDK and skill;
  its AGENTS.md explicitly says the browser and native bindings are closed source.
- `ego-linux`: existing uncommitted implementation, tests, installer and
  benchmarks preserved. No runtime changes made during this inspection.
- Local REA source: `163ee09a7425479385e0ed0b5d74043e2587eab2`, 2026-10-08.
  Its recent `b9fb4388` change adds file-local projection for large ASAR analysis.
  This checkout has no built runtime or installed node_modules.
- Installed skill: version 33, catalog describes 139 tools. Published CLI
  obtained with `npx -y rea-agents@latest` reports package 5.0.0, expected
  skill version 27 and 133 MCP tools. These are different capability catalogs;
  this pass used the CLI's actual help, not unadvertised skill tools.
- No REA MCP tools are connected to this agent. Doctor reports missing Codex
  registration and no configured Hopper, Ghidra or IDA. Java is also missing
  from PATH. No client configuration or analysis-engine installation was changed.

## Artifact identity and evidence

Official Intel download linked by the repository README:
<https://cdn.ego.app/setup/macos/x64/egolite-Y7MbxKIuhzFB.dmg>.

- Size: 153,650,373 bytes.
- SHA-256: `c90bb18bbf906d9db6391dee7630ed6478d61c525e42749c47c2379bc1bf256b`.
  Downloaded bytes match the server's `x-amz-meta-sha256` header. This is an
  integrity comparison, not an independent signature verification.
- Parsed Info.plist: `com.citrolabs.ego.lite`, version `0.5.1.13`, bundle
  version `5.1.13`, minimum macOS `13.0`.
- REA `inspect-artifact` Evidence:
  `ev_38711a3151d14d14727e7d656321d03470bb8501a7d38201b8e272c6b6ef2a84`.
  Nested inventory Evidence:
  `ev_958b87c44bef3e36a4561375d3bef432322fcc3fffa7a2247b37e2babb637a79`.
  REA observes the DMG root only on this Linux host; its child inventory
  explicitly requires a macOS adapter.
- Separate 7-Zip 26.04 inventory and selective extraction succeeded on Linux.
  These observations are external-tool evidence, not REA child inventory.
  Selected contents total 287,649,637 bytes; the entire app was not extracted.

Working evidence is under `/tmp/ego-lite-re/`: DMG, `rea-dmg.json`,
`7z-inventory.txt`, `extraction.txt`, extracted files, REA failure diagnostics,
and file-offset-prefixed `helper-strings.txt` / `framework-strings.txt`.
Temporary evidence must be preserved or regenerated after cleanup/reboot.

## Findings and boundaries

| Question | Status | Evidence and meaning |
| --- | --- | --- |
| Did upstream SDK source change? | Answered for origin/main | Fetch reports zero incoming commits. This does not cover other branches or unpublished work. |
| Is the shipped skill the same guide? | Answered for this package | Shipped SKILL.md and references/api.md are byte-identical to this checkout. Installer differs only in two download URLs: shipped uses egolite.dmg, checkout uses a named package. |
| Which artifact route applies? | Initial classification answered | `file` identifies x86-64 Mach-O helper and shared framework. Complete 7-Zip inventory contains no ASAR entry. Native analysis is the appropriate next route. This does not establish every packaged resource's implementation. |
| Does the binary contain the expected native API surface? | Partially answered | Framework string offsets `0xfdeacca` onward contain createTab, listTabs, listTaskSpaces, listProfiles, createTaskSpace, claimTaskSpace, useTaskSpace, handOffTaskSpace, takeOverTaskSpace and sendCDPMessage, plus validation/error text. Presence establishes strings, not live behavior. |
| How does the helper reach Node/browser services? | Partially answered | Helper contains Mojo invitation/pipe diagnostics at `0x1d0f9e` and nodejs_repl_session.cc at `0x1d0fec`. Framework contains node_runtime_impl.cc at `0xfdebc20`, node_service_impl.cc at `0xfdebd23`, and an embedded preload resource URL at `0xfdebbc4`. An embedded Node/Mojo service architecture is inferred; call flow is unverified. |
| Is snapshot equivalent on Linux? | Unresolved | SDK driver/observe.ts delegates snapshot to browserEgo().snapshot. Linux src/native.js builds one from stock CDP accessibility data. Native strings validate scope, backend-node root and frameId, but do not establish rendering, iframe traversal or timing equivalence. |
| Are ownership guards equivalent? | Unresolved | Framework strings include “The task is under user control” at `0xfdeb9d6` and a claim-before-CDP diagnostic at `0xfdeb9f6`. Actual guard ordering, race behavior and storage are unverified. |
| Can we decompile now? | Available for focused analysis | Initial REA calls failed before prerequisites were supplied. Portable Ghidra subsequently recovered helper and selected framework functions; see the follow-ups below. |

The helper is 2,189,664 bytes, SHA-256
`492da89703b14efc7aae5760f9cc496554a9ee06c5baac8fb78941f574c4b933`.
The selected native framework is 285,295,168 bytes. Framework strings also name
deleteSpaces, markTaskSpaceError and getBrowserVersion; this is a candidate
surface to check against SDK consumers, not evidence that Linux must add them.

## Next investigation

1. Provide a native analysis engine supported by REA on Linux, then analyze the
   small ego-browser helper before the large framework. MCP registration is
   optional for CLI work; registration alone does not supply a decompiler.
2. Trace helper evaluation and Mojo connection into Node runtime bindings.
3. Trace native snapshot request handling, frame selection and serialization.
   Compare those contracts with src/native.js and src/snapshot.js before changing
   Linux behavior.
4. Trace Space claim/handoff and CDP ownership checks, then verify the required
   behavior through Linux Chromium fixtures. The shipped macOS app is a static
   reference; its runtime is not a development or acceptance prerequisite.

Any REA configuration repair must first present `setup --client codex --dry-run
--json` and obtain approval, as required by the REA skill. It is not required
for the completed CLI artifact inspection.

No target runtime execution, signature verification or performance equivalence
is claimed by this initial pass.

## Follow-up: native prerequisites and first Linux correction

Portable Ghidra 12.1.4 and Temurin JDK 21.0.12.1+1 were downloaded from their
official release endpoints, checksum-verified and extracted under
`/tmp/ego-lite-re/tooling`. Only individual analysis processes receive their
GHIDRA_INSTALL_DIR and JAVA_HOME settings; system packages and Codex registration
were not changed. The initial missing-provider condition above is historical.

REA's Ghidra helper overview succeeded:
`ev_362a04877828689f03ed009cfcf80326d7683a79323b32def7fe1c379ed013eb`.
It reports 6,064 procedures and 2,563 strings for the identified helper.
The overview and metadata snapshot are `helper-overview.json` and
`helper-snapshot.json`; that snapshot retains Evidence, not a reusable Ghidra
database. A procedure-name search for Node/REPL/connection/evaluation terms
found only `_ego_cli$cxxbridge1$197$parse_nodejs_options` at `0x1001ce490`
(`ev_11750b180e935cafe6c9b0b82334baeedc6f979f0cdbb337e139cc3245d287d8`).
This bounded name search leaves internal call flow unresolved.

The SDK's page-model.ts forwards the root ref's frameId to native snapshot.
Linux discarded it before buildSnapshot, which searched every frame. A unit
regression with duplicate backend IDs reproduced the wrong-frame result.
src/native.js now forwards frameId and src/snapshot.js restricts explicit-frame
lookup to that frame, returning an empty snapshot when no match exists. The
iframe-owner map also keys by parent frame and backend node, preventing repeated
IDs from replacing another document's owner mapping. Native snapshot validates
scope, subtree root and frameId before collecting a tree; malformed requests
raise EGO_INVALID_ARGUMENT. A real Chromium iframe check covers the binding path.
The seven upstream snapshot/ref E2E cases pass with 130 assertions, including
lazy, sibling, nested and replaced iframes. This establishes the corrected Linux
behavior; it does not prove the native renderer's full snapshot equivalence.

### Native helper tracing

A temporary MCP stdio client connected to the published REA server without
registering it with Codex. The client's initial default timeout interrupted
Ghidra startup; the corrected 400-second request timeout allowed the trace.

- Exact diagnostic references identify bootstrap function `0x100011190`.
  Its recovered pseudocode attempts to extract an invitation pipe and schedules
  another call to itself when the connection is not ready. A deadline branch
  also appears. The timer's units and full launch path are not established.
  Evidence: `ev_4327b75522a34c79ddf99209e02ee52a840cc3f7ad85b62340741cfdd5145c37`.
  Ghidra warns that type propagation did not settle; indirect flows remain
  unresolved, so this is pseudocode-based inference, not runtime observation.
- REPL cell reader `0x100014710` contains `.end` and `.cancel` handling and the
  literal 64 MiB limit diagnostic. It calls `0x100014a80` with `repl-cell`.
  Evidence: `ev_f930af13ebbd7e8bce17b76019efdccf4abebde54f6b36fc8f8530b25298277f`.
  This identifies the next evaluation entry, without establishing browser-side
  runtime lifecycle or request completion behavior.
- Querying the larger stripped command function `0x10000f130` caused the REA
  connection to close before a result was retained. The session terminated;
  that function remains unresolved. The two successful dossiers and pseudocode
  are retained separately under `/tmp/ego-lite-re/`.
- The smaller evaluation entry `0x100014a80` was recovered separately through
  the CLI (`ev_f705d043f15ab05b39a191bdcc8025b1b27ff853c00373cc3a3d20919b973e9a`).
  It assembles source/options and a completion callback and calls
  `0x1000789e0`. Pseudocode confirms an asynchronous dispatch boundary;
  its stripped callee and browser-side service implementation remain unresolved.

### Framework import status

Framework SHA-256:
`8cf9a47de5d86d46ef530bff73571417b108a09cf09c231b1bc0ac7e8418cc67`.
The published CLI's framework string search returned provider_timeout after its
fixed 330,000 ms Ghidra startup deadline. A host process check before timeout
observed Java still running, using about 8.6 GB RSS. This is not a successful
framework analysis or evidence of format incompatibility.

The existing published GhidraClient API accepts startupTimeoutMs. A temporary
driver, `/tmp/ego-lite-re/framework-native.mjs`, now uses that API with a
1,800,000 ms deadline and a 16 GiB heap. It preserves target identity and the
resolved analysis profile alongside raw queries, and closes its owned client in
finally. No REA source or client registration changes were required. Framework
The broad import was still running after 23 minutes and was deliberately stopped
after narrower candidate locations became available. Its queued string search
did not complete and supplies no framework result evidence.

Linux regression gate after all snapshot fixes: `npm test` passes 38/38, no
skips. Upstream selected E2E passes 7/7 (130 assertions); the other 62 cases were
not run in this follow-up.

### Embedded SDK identity

The complete archive has no ASAR, but its native framework resources include
JavaScript in Chromium's resources.pak. Selective extraction recovered that
pack. The official Chromium `tools/grit/grit/format/data_pack.py` format was
used to read its version-5 index; checks verified index bounds, monotonic offsets
and the terminal offset. Gzip decoding then recovered matching resources.

Resource 59390 occupies pack bytes `[34593506, 34775813)` and decompresses to
814,348 bytes. Decoded SHA-256:
`d2ec19a5776a709018bd34fe076ebb911af80d2f9b3904b82344b6004e0d56a9`.
It is byte-identical to `ego-lite/package/ego-browser/dist/out/index.js`.
Thus the open SDK explains this shipped resource exactly; native snapshot and
Space implementation still require separate evidence. In particular the shipped
SDK contains the same Darwin-only clipboard transaction, so native bridge work
alone cannot make its keyboard.paste portable.

The resource manifest records pack identity, offsets and compressed/decoded
digests in `/tmp/ego-lite-re/embedded/manifest.json`. These are external Python
parser observations, not REA-generated Evidence. No packaged JavaScript was
executed during extraction or comparison.

## Focused framework evidence

The framework's compact-unwind tables contain 514,188 function entries. Parsing
used LLVM's `libunwind/include/mach-o/compact_unwind_encoding.h` declarations,
with index/page bounds checked. RIP-relative LEA byte patterns located candidate
references to the specific diagnostics. Compact-unwind entries omit some small
callbacks: the first nearest-entry candidate recovered the binding installer,
not the snapshot callback itself. Frame-pointer prolog candidates around those
references identified the smaller callbacks for a second pass. These candidate
heuristics do not establish whole-program coverage.

An external Ghidra script, `/tmp/ego-lite-re/focused/EgoFocused.java`, disassembled
and decompiled only caller-selected ranges with global auto-analysis disabled.
It verifies 16 loaded entry bytes against the original file, reports the source
binary hash in later manifests, and saves its owned Ghidra project for reuse.
Results are external Ghidra observations, not canonical REA Evidence IDs. Raw
pseudocode, manifests and logs live under `/tmp/ego-lite-re/focused/`.
The initial callback manifest's `next_unwind_function_start` label is historical:
its second bound came from the next prolog candidate. Later script manifests
correctly call that bound `disassembly_range_end_exclusive`.

| Boundary | Observed static evidence | Remaining uncertainty |
| --- | --- | --- |
| Binding registration | `0x054b4190` calls `0x054b4760` while registering names including snapshot and task/transport methods. | Stripped C++ class and exact original types are unknown. |
| Snapshot options | Callback `0x054b6230` parses scope, root, frameId and optional flags. It validates subtree-only root/frame arguments and calls `0x04b662f0`. | Full browser-side frame traversal and rendering remain unverified. |
| Snapshot transport | Serializer `0x04b662f0` packs scope/flags, optional root and frame strings into Mojo message ordinal `0x394f820d`. | This ordinal is specific to the inspected build, not a portable API contract. |
| Snapshot dispatch | `0x04b65b50` selects validation for that ordinal; `0x04b69950` invokes slot `+0x20`, resolved to `0x05429590`. `0x04b68150` serializes the response. | Full patched extraction equivalence remains unverified. |
| Snapshot completion | Callback `0x054bae90` queues the completion back toward the Node runtime. | Delivery timing and runtime cancellation behavior are not established by this static pass. |
| Ownership errors | Formatter `0x054bcd10` maps response statuses; concrete guards are now identified in snapshot receiver `0x05429590` and CDP receiver `0x04b62fd0`. | Static checks do not establish runtime races or cancellation timing. |

The CLI service/bridge host source-path references were also followed. Their
candidate dossiers are in `focused/output-hosts/`; no complete browser-side
ownership or snapshot receiver identification is claimed from those candidates.
The user confirmed that no Mac is available and wants the Linux fork developed
on Linux. Runtime acceptance therefore uses Linux Chromium and the public SDK
contract. Exact macOS runtime parity remains unverified; it is not a gate for
improving or accepting Linux behavior.

## Additional Linux fixes from source and regression evidence

- A simulated main-frame or child-frame failure reproduced leaked CDP sessions
  in collectAccessibility. It now detaches every session it opened before
  propagating the original collection error. Normal snapshot ownership transfers
  its sessions to the existing caller cleanup path.
- A real Chromium check confirms this build excludes an out-of-process iframe
  in another Space, including no attachment to that target. A cross-Space content
  leak was not reproduced. Missing-parent metadata on other browser versions
  remains a separate uncertainty.
- An agent-created HttpOnly login cookie was lost after browser restart because
  only page storage and profile cookies were restored. Snapshot/flush checkpoints
  now capture the Space jar; rebuild restores it before merging current profile
  cookies. The regression checks retained values/HttpOnly attributes, deletion of
  an agent-only cookie and exclusion of cookie values from public listings.
  This is a verified Linux improvement, not a recovered native cookie policy.
- Cookie storage makes private checkpoint files necessary. Atomic registry writes
  now create unique, exclusive mode-0600 temporary files and publish them by
  rename. A regression replaces a previously mode-0644 registry and checks the
  saved checkpoint's permissions and cookie contents.
- The older-protocol cookie-write fallback mistakenly destructured a session ID
  from InternalCdp.attach, which returns a string. It now passes that string to
  Network.setCookies and releases the session/page. The fallback is verified
  through a protocol fixture; no older Chromium binary was tested.

The full Linux suite passed 42/42 after these changes. A later targeted run also
checks cookie deletion and public-listing privacy. Existing microbenchmarks
completed 20/20 per scenario after cookie checkpointing: snapshot invocation
77/79 ms p50/p95 and cold launch/goto/snapshot 389/399 ms. The small local fixture
does not establish large-cookie-jar performance or a speed improvement.

## Receiver and ownership follow-up

The candidate receiver vtable at `0x1053a848` has 18 entries. Its snapshot
slot `+0x20` points to `0x05429590`; constructor `0x05422570` installs this
vtable. The pointer candidates were decoded from this build's Mach-O data and
then followed through the saved Ghidra project. Receiver dossiers and a source
hash manifest are in `focused/output-receiver/`.

`0x05429590` looks up the optional selected Space ID in its registry. For a
found Space, it obtains the `ShelfController` keyed object and checks the
integer at controller offset `+0x20`. Value 2 takes an error branch that emits
`EGO_TASK_SPACE_USER_IN_CONTROL` and a reason selected by another field. The
per-Space routine `0x05426b90` is called only on the permitted branch. This is
now a recovered ownership decision, rather than only an error formatter.

The handoff/takeover messages identify shared helper `0x05427a60`: it rejects
a missing or inactive controller, calls `0x04a69530` with `mode + 1`, then
acknowledges takeover for mode 0 or handoff for mode 1. In conjunction with
the snapshot guard, this supports the inference that states 1 and 2 correspond
to agent and user control; the native runtime was not executed. Some initially
selected vtable methods were other lifecycle operations: `0x0542c310`, for
example, emits a task-completed acknowledgement. Their labels must not be
inferred solely from guessed method order.

The per-Space snapshot routine checks for active contents, validates a numeric
subtree root, retains the optional frame ID and delegates to `0x053d0990`.
That wrapper preserves the root/frame/options in a completion object and calls
`0x038ce8d0` with the contents pointer. Detailed extraction/serialization beyond
this callback remains unresolved. Dossiers: `output-page-receiver/` and
`output-renderer-request/`.

The CDP sender callback `0x054b9f00` validates a string and a channel, then
passes the selected-Space value and message to serializer `0x04b651a0`.
Its message ordinal `0x00b92d7f` is decoded by `0x04b652c0`, which invokes
the receiver's virtual slot `+0x10`. The concrete CDP receiver and its complete
guard remain unresolved. A bounded search of nearby small receiver vtables and
additional ShelfController comparison sites did not resolve it; these negative
searches are not whole-program absence claims. Linux's transport ownership and
cross-Space restrictions remain verified through its own regression tests.

## Frame discovery correction

The local Chromium protocol schema declares Target.parentId as a target ID,
Target.parentFrameId as an optional frame ID, and Page.Frame.parentId as an
optional frame ID. Linux used parent target IDs as frame IDs, admitted targets
with unknown ancestry, and stopped parent resolution after four passes.
Protocol fixtures reproduced two failures: foreign/orphan frames in the result
when parent metadata was absent, and missing depth-5/6 frames in reverse target
order. No content leak was reproduced on this Chromium build's normal metadata.

The collector now restricts fallback candidates to the selected browser context,
reads missing frame ancestry from the target's frame tree, and detaches candidates
whose ancestry cannot be connected to the selected page. Known frame-tree
descendants still identify out-of-process targets even when target context
metadata is absent. Discovery continues while it makes progress, without the
four-pass cutoff, and skips frames already collected through a parent walk.

Verification: Linux suite 44/44, no skips; the seven upstream snapshot/ref cases
pass with 130 assertions. Fixture coverage includes default-context identity,
optional parent fields and reversed deep chains, plus real Chromium Space
isolation, restart and handoff checks.

## Standard Chromium content extraction candidate

An isolated probe of Chromium 153.0.8010.52 confirmed that its protocol exposes
experimental Page.getAnnotatedPageContent and successfully returned a content
field on a synthetic data page. The response is a base64 protobuf using
AnnotatedPageContent in Chromium's common_quality_data.proto. Evidence files:
`chromium-protocol.json` and `annotated-content-probe.json`; this is local runtime
evidence, not REA Evidence. The probe retained response keys/size, not its body,
so it does not establish tree quality, frame/ref identity or compatibility with
the native serializer.

This may offer a Linux-native extraction source without a patched browser. The
current AX backend remains in use: schema decoding, frame identity, privacy and
benchmark validation are required before adopting a new backend. The command is
experimental and must not be treated as a stable universal Chromium contract.

## Completed CDP and rendering traces

Parallel workers followed the REA skill's broader-investigation workflow using
existing evidence and the same saved Ghidra project, with one project writer.
Detailed findings are retained in `focused/native-cdp-guard-findings.md` and
`focused/rendering-findings.md` under the working evidence directory.

Constructor `0x04b62b20` installs vtable `0x104c8448`; its slot `+0x10` is
`0x04b62fd0`, the concrete CDP receiver invoked by dispatcher `0x04b652c0`.
It checks host availability, selected Space, matching controller, inactive state
and user control before each forward. Native mode 0 rejects unassigned tasks,
and mode 2 returns USER_IN_CONTROL. The receiver rejects Target.createTarget;
Linux intentionally supports that operation within the selected context and
has a regression proving the restriction. This capability is retained.

The absence of direct calls to factory `0x04b643e0` was explained by an indirect
service vtable reference. `0x04ada9e0` obtains the named NodeServiceHost pipe and
`0x04b640b0` binds the service receiver. These findings supersede the earlier
unresolved concrete-CDP-receiver notes; deeper generic DevTools internals and
runtime races remain outside this verified static boundary.

Extraction visitor `0x053d4b30` obtains blink.mojom.AIPageContentAgent and calls
`0x03e67f80`. Provider `0x038ce8d0` traverses frame hosts and records AI Page
Content extraction metrics. Completion `0x053d0bf0` maps frame IDs to internal
tokens, selects the requested root, and schedules formatter `0x0491f640` through
`0x053d3a60` / `0x053d3d80`. Recursive formatter `0x0491f860` builds the indented
roles/names, ref records and optional popup content. This establishes the source
and interface-level serialization; exact stable-locator behavior, all patched
attributes and viewport/interactivity equivalence remain unverified.

Root selector `0x0491df60` prefers a main-document match when a backend ID is
unqualified. With no main match, multiple child-frame matches are ambiguous;
`0x0491e380` filters a qualified match by frame token. Missing roots, unknown
frame IDs and ambiguity become EGO_INVALID_ARGUMENT through completion
`0x05428440` and error builder `0x0541ba90`.

Linux now matches those subtree outcomes: it preserves main-document preference,
rejects ambiguous child roots, and reports missing roots/frames as invalid
arguments instead of empty successful snapshots. The native binding preserves
that code while wrapping other extraction failures as SNAPSHOT_FAILED. The
previous successful-empty-root observation is historical and superseded.

Final Linux gate passes 45/45 with no skips. The targeted upstream snapshot/ref
gate passes 7/7 with 130 assertions. An initial parallel gate attempt raced the
upstream runner's SDK rebuild, so the Linux gate was rerun sequentially after
the rebuild completed; the failure was bundle removal, not a runtime regression.
