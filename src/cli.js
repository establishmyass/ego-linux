#!/usr/bin/env node
/**
 * ego-browser CLI for Linux.
 *
 * Drop-in replacement for the macOS launcher's
 * `ego-browser nodejs --sdk-path <bundle>` contract: it installs the Linux
 * `globalThis.ego` bridge, loads the ego-browser SDK bundle and runs the
 * JavaScript heredoc on stdin. Extras for humans: profiles, import-chrome,
 * stop, doctor.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installEgoLinuxBridge, VERSION } from "./native.js";
import {
  browserInstanceKey,
  chromiumBinary,
  closeBrowser,
  createProfile,
  importChromeProfile,
  installRoot,
  listProfiles,
  resolveProfile,
} from "./chromium.js";

const HERE = dirname(fileURLToPath(import.meta.url));

const HELP = `ego-browser (linux bridge ${VERSION})

Usage:
  ego-browser nodejs [--sdk-path <bundle>] [--profile <id>] [--headless] <<'JS'
  const task = await taskSpace('demo')
  const page = task.page('p1')
  await page.goto('https://example.com')
  console.log(await page.snapshot())
  JS

  ego-browser nodejs -e 'console.log(await taskSpace("demo").page("p1").url())'
  ego-browser nodejs --permissions deny <<'JS' … JS

  ego-browser profiles                     list profiles
  ego-browser import-chrome [profileId]    copy Chrome logins/cookies into a profile
  ego-browser create-profile <name>        add a profile
  ego-browser spaces                       list task spaces and their status
  ego-browser handoff <name|id>            reserve a space for the user (agent pauses)
  ego-browser takeover <name|id>           return a space to the agent
  ego-browser sync [--profile <id>]        push profile cookies into every space
  ego-browser stop [profileId]             record tabs and close the browser
  ego-browser doctor                       show resolved paths and browsers
  ego-browser skill                        print the selected SDK's usage guide
  ego-browser remote --profile <id> <action> [args]
                                            restricted browser service client
  ego-browser serve --profile <id> --socket <path> --origins <origin,...>
                                            trusted container entrypoint

Environment:
  EGO_LINUX_HOME        data dir (default ~/.local/share/ego-linux)
  EGO_LINUX_PROFILE     default profile id
  EGO_LINUX_CHROMIUM    Chromium binary
  EGO_LINUX_HEADLESS=1      run the browser headless
  EGO_LINUX_SYNC_STORAGE=1  seed new tabs with the profile's localStorage
  EGO_LINUX_PERMISSIONS     permission policy, e.g. deny or grant:geolocation
  EGO_LINUX_UNSAFE_CDP=1    disable the per-Space CDP policy (debugging)
  EGO_BROWSER_SDK           default SDK bundle path
  EGO_BROWSER_SERVICE_DIR   private service sockets (default /run/ego-browser)
`;

async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "-h" || command === "--help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === "nodejs") return runNodejs(rest);
  if (command === "profiles") return printProfiles();
  if (command === "import-chrome") return runImportChrome(rest[0]);
  if (command === "create-profile") return runCreateProfile(rest[0]);
  if (command === "spaces") return runSpaces();
  if (command === "handoff") return runOwnership(rest[0], "agentDelegatedToUser");
  if (command === "takeover") return runOwnership(rest[0], "agent");
  if (command === "sync") return runSync(rest);
  if (command === "stop") return runStop(rest);
  if (command === "doctor") return runDoctor();
  if (command === "skill") {
    process.stdout.write(readFileSync(sdkGuidePath(resolveSdkPath())));
    return 0;
  }
  if (command === "remote" || command === "serve") {
    const { runPrivateCli } = await import("./browser-service.js");
    return runPrivateCli(command, rest);
  }
  if (command.startsWith("--")) return runNodejs(argv);
  process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
  return 2;
}

function parseFlags(args) {
  const flags = {
    sdkPath: undefined,
    profile: undefined,
    headless: undefined,
    syncStorage: undefined,
    permissions: undefined,
    eval: undefined,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--sdk-path") {
      flags.sdkPath = args[++index];
    } else if (arg === "--profile") {
      flags.profile = args[++index];
    } else if (arg === "--headless") {
      flags.headless = true;
    } else if (arg === "--sync-storage") {
      flags.syncStorage = true;
    } else if (arg === "--permissions") {
      flags.permissions = args[++index];
    } else if (arg.startsWith("--permissions=")) {
      flags.permissions = arg.slice("--permissions=".length);
    } else if (arg === "-e" || arg === "--eval") {
      flags.eval = args[++index];
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(HELP);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return flags;
}

async function runNodejs(args) {
  const flags = parseFlags(args);
  const sdkPath = resolveSdkPath(flags.sdkPath);
  // The bridge derives the browser-instance key from the live browser itself
  // (a pre-launch read can pick up a stale DevToolsActivePort).
  const bridge = await installEgoLinuxBridge({
    profileId: flags.profile,
    headless: flags.headless,
    syncStorage: flags.syncStorage,
    permissions: flags.permissions,
  });
  // The harness scopes its page ledger to a browser instance derived from
  // process.ppid, which assumes macOS's long-lived launcher. Point that at the
  // Chromium instance instead: a reused Space keeps its page labels while the
  // browser lives and starts fresh when the browser restarts.
  const profile = resolveProfile(flags.profile);
  const instanceKey = bridge.instanceKey(flags.profile);
  if (instanceKey) {
    // Node 22 keeps its own `ppid` data property and ignores both assignment
    // and a plain defineProperty (verified on 22.23 and 26.8). Deleting the
    // own property first makes the override stick on every supported Node.
    try {
      delete process.ppid;
    } catch {
      // Non-configurable on some future Node; the defineProperty below fails
      // loudly instead of silently reading the wrong instance id.
    }
    Object.defineProperty(process, "ppid", {
      value: instanceKey,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
  if (!process.env.EGO_BROWSER_STATE_DIR) {
    // Keep the harness page ledger per profile: its ids are per profile, so a
    // shared directory would let two profiles collide on space-<id>.json.
    process.env.EGO_BROWSER_STATE_DIR = join(
      installRoot(),
      "harness-state",
      profile.id,
    );
  }
  const sdk = await import(pathToFileURL(sdkPath).href);
  let code = 0;
  try {
    // The SDK's CLI entry must not re-parse this process's arguments.
    code =
      (await sdk.runMain({
        argv: [],
        ...(flags.eval === undefined ? {} : { stdinText: flags.eval }),
      })) ?? 0;
  } finally {
    bridge.dispose();
  }
  // WebSocket handles would otherwise keep the process alive after the script.
  process.exit(code);
}

function resolveSdkPath(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.EGO_BROWSER_SDK) candidates.push(process.env.EGO_BROWSER_SDK);
  candidates.push(
    join(installRoot(), "runtime", "sdk", "index.js"),
    resolve(HERE, "../node_modules/ego-browser-v2/dist/out/index.js"),
    resolve(HERE, "../../ego-lite/package/ego-browser/dist/out/index.js"),
  );
  for (const candidate of candidates) {
    const path = resolve(candidate);
    if (existsSync(path)) return path;
  }
  throw new Error(
    "ego-browser SDK bundle not found. Run `bash scripts/install.sh` from " +
      "ego-linux, pass --sdk-path <abs path>, or set EGO_BROWSER_SDK.",
  );
}

function sdkGuidePath(bundle) {
  return join(dirname(bundle), "ego-browser", "SKILL.md");
}

function printProfiles() {
  const profiles = listProfiles().map(({ id, name, isDefault }) => ({
    id,
    name,
    isDefault,
  }));
  process.stdout.write(`${JSON.stringify({ profiles }, null, 2)}\n`);
  return 0;
}

async function runImportChrome(profileId) {
  const { profile, source, copied } = await importChromeProfile(profileId);
  process.stdout.write(
    `imported ${copied.length} item(s) from ${source} into profile ${profile.id}\n` +
      copied.map((item) => `  ${item}\n`).join(""),
  );
  return 0;
}

function runCreateProfile(name) {
  if (!name) throw new Error("create-profile requires a name");
  const profile = createProfile(name);
  if (!profile) throw new Error(`profile already exists: ${name}`);
  process.stdout.write(`created profile ${profile.id}\n`);
  return 0;
}

async function runStop(rest) {
  const positional = rest.find((arg) => !arg.startsWith("-"));
  const flags = parseFlags(rest.filter((arg) => arg !== positional));
  const profileId = flags.profile ?? positional;
  // Record the live tab inventory first: the browser context dies with the
  // process, and the registry is what lets a Space reopen its tabs next time.
  const bridge = await installEgoLinuxBridge({ profileId, lazy: true });
  await bridge.flushTabs(profileId).catch(() => {});
  bridge.dispose();
  const stopped = await closeBrowser(profileId);
  process.stdout.write(stopped ? "browser closed\n" : "no running browser\n");
  return 0;
}

async function runSpaces() {
  const bridge = await installEgoLinuxBridge({ lazy: true });
  const spaces = await bridge.listSpaces();
  bridge.dispose();
  process.stdout.write(`${JSON.stringify({ spaces }, null, 2)}\n`);
  return 0;
}

async function runOwnership(reference, ownership) {
  if (!reference) {
    throw new Error("handoff/takeover requires a task space name or id");
  }
  const bridge = await installEgoLinuxBridge({ lazy: true });
  const id = /^\d+$/.test(reference) ? Number(reference) : reference;
  const updated = await bridge.setSpaceOwnership(id, ownership);
  bridge.dispose();
  const label = ownership === "agent" ? "agent" : "user";
  process.stdout.write(
    `${updated.id} ${updated.name} (${updated.profileId}): control=${label}\n`,
  );
  return 0;
}

async function runSync(rest) {
  const flags = parseFlags(rest);
  const bridge = await installEgoLinuxBridge({ profileId: flags.profile });
  const results = await bridge.syncSpaces(flags.profile);
  bridge.dispose();
  if (results.length === 0) {
    process.stdout.write("no spaces to sync\n");
    return 0;
  }
  for (const result of results) {
    process.stdout.write(
      `space ${result.spaceId} "${result.name}" (${result.profileId}): +${result.added} cookie(s)\n`,
    );
  }
  return 0;
}

async function runDoctor() {
  const profiles = listProfiles().map(({ id, name, isDefault }) => ({
    id,
    name,
    isDefault,
  }));
  let chromium = null;
  try {
    chromium = chromiumBinary();
  } catch (error) {
    chromium = `not found: ${error.message}`;
  }
  let sdkBundle = null;
  let apiGuide = null;
  try {
    sdkBundle = resolveSdkPath(undefined);
    apiGuide = sdkGuidePath(sdkBundle);
  } catch (error) {
    sdkBundle = `not found: ${error.message}`;
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        version: VERSION,
        node: process.version,
        chromium,
        dataDir: installRoot(),
        sdkBundle,
        apiGuide,
        profiles,
      },
      null,
      2,
    )}\n`,
  );
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error?.stack || error?.message || String(error)}\n`);
  process.exit(1);
}
