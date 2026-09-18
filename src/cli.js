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
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { installEgoLinuxBridge, VERSION } from "./native.js";
import {
  chromiumBinary,
  closeBrowser,
  createProfile,
  importChromeProfile,
  installRoot,
  listProfiles,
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

  ego-browser profiles                     list profiles
  ego-browser import-chrome [profileId]    copy Chrome logins/cookies into a profile
  ego-browser create-profile <name>        add a profile
  ego-browser stop [profileId]             close the browser for a profile
  ego-browser doctor                       show resolved paths and browsers

Environment:
  EGO_LINUX_HOME        data dir (default ~/.local/share/ego-linux)
  EGO_LINUX_PROFILE     default profile id
  EGO_LINUX_CHROMIUM    Chromium binary
  EGO_LINUX_HEADLESS=1  run the browser headless
  EGO_BROWSER_SDK       default SDK bundle path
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
  if (command === "stop") return runStop(rest[0]);
  if (command === "doctor") return runDoctor();
  if (command.startsWith("--")) return runNodejs(argv);
  process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
  return 2;
}

function parseFlags(args) {
  const flags = {
    sdkPath: undefined,
    profile: undefined,
    headless: undefined,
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
  const bridge = await installEgoLinuxBridge({
    profileId: flags.profile,
    headless: flags.headless,
  });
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
    resolve(HERE, "../node_modules/ego-browser-v2/dist/out/index.js"),
    resolve(HERE, "../../ego-lite/package/ego-browser/dist/out/index.js"),
  );
  for (const candidate of candidates) {
    const path = resolve(candidate);
    if (existsSync(path)) return path;
  }
  throw new Error(
    "ego-browser SDK bundle not found. Build it with " +
      "`cd ego-lite/package/ego-browser && npm ci && npm run build` and pass " +
      "--sdk-path <abs path>, or set EGO_BROWSER_SDK.",
  );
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

async function runStop(profileId) {
  const stopped = await closeBrowser(profileId);
  process.stdout.write(stopped ? "browser closed\n" : "no running browser\n");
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
  process.stdout.write(
    `${JSON.stringify(
      {
        version: VERSION,
        node: process.version,
        chromium,
        dataDir: installRoot(),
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
