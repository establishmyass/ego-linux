/**
 * Chromium lifecycle and profile handling for the Linux bridge.
 *
 * ego lite's "profiles" are Chrome profiles. Here each profile is a private
 * `--user-data-dir`, so the plugin never touches the user's real Chrome profile
 * unless they explicitly import it.
 */
import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { cp, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { CdpConnection } from "./cdp.js";

const CHROME_BINARIES = [
  "google-chrome-stable",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "brave-browser",
  "microsoft-edge-stable",
  "microsoft-edge",
  "vivaldi-stable",
];

const CHROME_CONFIG_DIRS = [
  ".config/google-chrome",
  ".config/chromium",
  ".config/brave-browser",
  ".config/microsoft-edge",
  ".config/vivaldi",
];

/** Files worth migrating for "my logins work in the agent's Space". */
const CHROME_PROFILE_FILES = [
  ["Local State", "Local State"],
  ["Default/Preferences", "Default/Preferences"],
  ["Default/Bookmarks", "Default/Bookmarks"],
  ["Default/Web Data", "Default/Web Data"],
  ["Default/Login Data", "Default/Login Data"],
  ["Default/Login Data For Account", "Default/Login Data For Account"],
  ["Default/Cookies", "Default/Cookies"],
  ["Default/Network/Cookies", "Default/Network/Cookies"],
  ["Default/Local Storage", "Default/Local Storage"],
];

const connections = new Map();

export function installRoot() {
  const configured = process.env.EGO_LINUX_HOME;
  if (configured) return resolve(expandHome(configured));
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(base, "ego-linux");
}

function expandHome(path) {
  return path.startsWith("~") ? join(homedir(), path.slice(1)) : path;
}

function profileRoot() {
  return join(installRoot(), "profiles");
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

export function listProfiles() {
  const root = profileRoot();
  mkdirSync(root, { recursive: true });
  const profiles = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const meta = readJson(join(root, entry.name, "profile.json")) || {};
    profiles.push({
      id: entry.name,
      name: typeof meta.name === "string" && meta.name ? meta.name : entry.name,
      isDefault: meta.isDefault === true,
      dir: join(root, entry.name),
      chromeDir: join(root, entry.name, "chrome-data"),
    });
  }
  if (profiles.length === 0) {
    profiles.push(createProfileSync("Default", "Default", true));
  }
  const hasDefault = profiles.some((profile) => profile.isDefault);
  if (!hasDefault) profiles[0] = { ...profiles[0], isDefault: true };
  profiles.sort(
    (left, right) =>
      Number(right.isDefault) - Number(left.isDefault) ||
      left.id.localeCompare(right.id),
  );
  return profiles;
}

function createProfileSync(name, id, isDefault) {
  const dir = join(profileRoot(), id);
  const chromeDir = join(dir, "chrome-data");
  mkdirSync(chromeDir, { recursive: true });
  writeFileSync(
    join(dir, "profile.json"),
    `${JSON.stringify({ id, name, isDefault }, null, 2)}\n`,
  );
  return { id, name, isDefault, dir, chromeDir };
}

/** Create a new named profile. Returns the descriptor, or null when it exists. */
export function createProfile(name) {
  const clean = String(name || "").trim();
  if (!clean) throw new TypeError("profile name must be a non-empty string");
  const id = clean.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  if (id === "." || id === "..") throw new TypeError("invalid profile name");
  const existing = listProfiles();
  if (existing.some((profile) => profile.id === id)) return null;
  return createProfileSync(clean, id, false);
}

export function resolveProfile(profileId) {
  const profiles = listProfiles();
  if (profileId) {
    const wanted = String(profileId);
    const match =
      profiles.find((profile) => profile.id === wanted) ||
      profiles.find((profile) => profile.name === wanted);
    if (!match) {
      throw Object.assign(new Error(`profile not found: ${wanted}`), {
        error_code: "EGO_PROFILE_NOT_FOUND",
      });
    }
    return match;
  }
  const configured = process.env.EGO_LINUX_PROFILE;
  if (configured) {
    const match = profiles.find((profile) => profile.id === configured);
    if (match) return match;
  }
  return profiles.find((profile) => profile.isDefault) || profiles[0];
}

/**
 * Identity of the running browser instance, taken from its DevTools endpoint.
 * The harness scopes its page ledger to a browser instance; on macOS the
 * launcher's pid plays that role, here the Chromium instance does, so a reused
 * Space keeps its page labels while that browser lives and resets on restart.
 */
/** Instance id carried by a `/devtools/browser/<uuid>` WebSocket URL. */
export function instanceKeyFromUrl(url) {
  if (typeof url !== "string") return null;
  const match = /\/devtools\/browser\/([^/]+)/.exec(url);
  return match ? match[1] : null;
}

/**
 * Identity of the running browser instance. Prefer the URL this process
 * actually connected with (`instanceKeyFromUrl`); the port file read is only a
 * fallback because Chrome can still be writing it.
 */
export function browserInstanceKey(profileId) {
  const profile = resolveProfile(profileId);
  return instanceKeyFromUrl(devtoolsWsUrl(profile));
}

export function chromiumBinary() {
  const configured = process.env.EGO_LINUX_CHROMIUM;
  if (configured) {
    const path = resolve(expandHome(configured));
    if (existsSync(path)) return path;
    throw new Error(`EGO_LINUX_CHROMIUM does not exist: ${path}`);
  }
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    for (const name of CHROME_BINARIES) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Keep looking.
      }
    }
  }
  throw new Error(
    "no Chromium-based browser found in PATH. Install chromium/google-chrome " +
      "or set EGO_LINUX_CHROMIUM=/path/to/binary.",
  );
}

function devtoolsWsUrl(profile) {
  const portFile = join(profile.chromeDir, "DevToolsActivePort");
  try {
    const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
    if (!port || !path) return null;
    return `ws://127.0.0.1:${Number(port)}${path}`;
  } catch {
    return null;
  }
}

async function tryConnect(url) {
  try {
    return await CdpConnection.connect(url, { timeoutMs: 4000 });
  } catch {
    return null;
  }
}

/** Chromium writes DevToolsActivePort just before the endpoint accepts sockets. */
async function connectWithRetry(url, { attempts = 6, delayMs = 250 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await CdpConnection.connect(url, { timeoutMs: 4000 });
    } catch (error) {
      lastError = error;
      await new Promise((done) => setTimeout(done, delayMs));
    }
  }
  throw lastError;
}

function launch(profile, { headless }) {
  const binary = chromiumBinary();
  mkdirSync(profile.chromeDir, { recursive: true });
  const args = [
    `--user-data-dir=${profile.chromeDir}`,
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--window-size=1280,900",
  ];
  if (headless) args.push("--headless=new");
  const child = spawn(binary, args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return { binary, pid: child.pid, startedAt: Date.now() };
}

/**
 * Connect to a browser this process just launched. The launch may reuse a stale
 * DevToolsActivePort (a previous instance that exited less than a second ago),
 * so the loop re-reads the file and keeps trying until an endpoint accepts —
 * a stale URL fails fast with ECONNREFUSED.
 */
async function connectToLaunchedBrowser(
  profile,
  { timeoutMs = 25000, attemptTimeoutMs = 2000 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    const url = devtoolsWsUrl(profile);
    if (url) {
      try {
        const connection = await CdpConnection.connect(url, {
          timeoutMs: attemptTimeoutMs,
        });
        return { url, connection };
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((done) => setTimeout(done, 150));
  }
  const error =
    lastError ||
    new Error(
      `Chromium did not open a DevTools port for profile ${profile.id} within ${timeoutMs}ms`,
    );
  throw error;
}

/**
 * Return live public + internal CDP connections for a profile, launching the
 * browser when it is not already running. The browser outlives this process so
 * Spaces survive between agent rounds.
 */
export async function ensureBrowser(profileId, options = {}) {
  const profile = resolveProfile(profileId);
  const cached = connections.get(profile.id);
  if (cached && !cached.public.closed && !cached.internal.closed) {
    return { ...cached, profile };
  }
  if (cached) connections.delete(profile.id);

  const register = (url, publicConnection, internalConnection) => {
    const record = {
      profile,
      public: publicConnection,
      internal: internalConnection,
      url,
    };
    connections.set(profile.id, record);
    publicConnection.onClose(() => {
      if (connections.get(profile.id) === record) connections.delete(profile.id);
    });
    return record;
  };

  // An existing browser is only reused when *both* connections come up: a
  // browser that is shutting down still accepts the first socket, and failing
  // over to a fresh launch beats a half-dead connection.
  const existingUrl = devtoolsWsUrl(profile);
  if (existingUrl) {
    const publicConnection = await tryConnect(existingUrl);
    if (publicConnection) {
      const internalConnection = await tryConnect(existingUrl);
      if (internalConnection) {
        return register(existingUrl, publicConnection, internalConnection);
      }
      publicConnection.close();
    }
  }

  let publicConnection = null;
  let url = existingUrl;
  if (!publicConnection) {
    if (options.launch === false) return null;
    const headless =
      options.headless ?? process.env.EGO_LINUX_HEADLESS === "1";
    if (!headless && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      throw new Error(
        "no display detected: run with EGO_LINUX_HEADLESS=1, or start the " +
          "browser from a graphical session first",
      );
    }
    const { binary, pid } = launch(profile, { headless });
    try {
      ({ url, connection: publicConnection } = await connectToLaunchedBrowser(
        profile,
      ));
    } catch (error) {
      error.message += ` (launched ${binary} pid ${pid})`;
      throw error;
    }
  }
  const internalConnection = await connectWithRetry(url);
  return register(url, publicConnection, internalConnection);
}

export async function browserVersion(connection) {
  try {
    const result = await connection.send("Browser.getVersion");
    return result.product || "Chromium";
  } catch {
    return "Chromium";
  }
}

export async function closeBrowser(profileId) {
  const profile = resolveProfile(profileId);
  const url = devtoolsWsUrl(profile);
  if (!url) return false;
  const connection = await tryConnect(url);
  if (!connection) return false;
  try {
    await connection.send("Browser.close");
  } catch {
    // Chrome tears the socket down while closing.
  }
  connection.close();
  connections.delete(profile.id);
  return true;
}

function chromeSourceDir() {
  const configured = process.env.EGO_LINUX_CHROME_DIR;
  if (configured) {
    const dir = resolve(expandHome(configured));
    return existsSync(dir) ? dir : null;
  }
  for (const relative of CHROME_CONFIG_DIRS) {
    const dir = join(homedir(), relative);
    if (existsSync(join(dir, "Default"))) return dir;
  }
  return null;
}

/**
 * Copy the parts of the user's Chrome profile that carry logins into an ego
 * profile. Chrome must not be writing at the same instant; SQLite snapshots are
 * read-only from our side.
 */
export async function importChromeProfile(profileId) {
  const profile = resolveProfile(profileId);
  const source = chromeSourceDir();
  if (!source) {
    throw new Error(
      "no Chrome profile found. Set EGO_LINUX_CHROME_DIR to your Chrome " +
        "configuration directory (for example ~/.config/google-chrome).",
    );
  }
  await mkdir(profile.chromeDir, { recursive: true });
  const copied = [];
  for (const [from, to] of CHROME_PROFILE_FILES) {
    const sourcePath = join(source, from);
    if (!existsSync(sourcePath)) continue;
    const targetPath = join(profile.chromeDir, to);
    await mkdir(join(targetPath, ".."), { recursive: true });
    await cp(sourcePath, targetPath, { recursive: true, force: true });
    copied.push(from);
  }
  return { profile, source, copied };
}

/** Read the cookie jar of the profile's default context as CDP cookie objects. */
export async function readProfileCookies(internalCdp) {
  try {
    const { cookies } = await internalCdp.send("Storage.getCookies", {});
    return Array.isArray(cookies) ? cookies : [];
  } catch {
    return [];
  }
}
