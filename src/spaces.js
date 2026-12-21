/**
 * Task Spaces on Linux.
 *
 * ego lite's Space is an isolated workspace inside one browser. The closest
 * Chromium primitive is a browser context: its own cookie jar, storage and
 * window, still driven by the same browser process. Registering Spaces in a
 * JSON file next to the profile lets separate CLI runs (parallel agents) share
 * the same live contexts — and a user-run `ego-browser handoff` can change
 * ownership while an agent is still holding them.
 *
 * A shared allocator and registry lock keep ids unique across profiles and
 * concurrent writers. Saves merge only changed fields into the latest record.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import { readProfileCookies } from "./chromium.js";

const MAX_RESTORED_TABS = 25;
const RELOAD_TTL_MS = 1000;
// Restarts a page ledger may lag behind its Space (see ledger.js).
const MAX_FORMER_IDS = 8;
// Space storage snapshots land in spaces.json, so each level is capped.
export const MAX_STORAGE_ORIGINS = 50;
export const MAX_STORAGE_ENTRIES = 200;
export const MAX_STORAGE_VALUE = 4096;
const STORAGE_READY_TIMEOUT_MS = 5000;

export class SpaceStore {
  #profile;
  #path;
  #state = { nextId: 1, spaces: [] };
  #mtimeMs = 0;
  #checkedAt = 0;
  #dirty = false;
  #added = new Set();
  #patches = new Map();
  // Ids this process deleted; the merge must never adopt them back from disk.
  #removed = new Set();

  constructor(profile) {
    this.#profile = profile;
    this.#path = join(profile.dir, "spaces.json");
    this.#state = loadState(this.#path);
    this.#rememberMtime();
  }

  get profile() {
    return this.#profile;
  }

  list() {
    return this.#state.spaces.map((space) => ({ ...space }));
  }

  byId(id) {
    const numeric = Number(id);
    const space = this.#state.spaces.find((entry) => entry.id === numeric);
    return space ? { ...space } : null;
  }

  byName(name) {
    const wanted = String(name);
    const space = this.#state.spaces.find((entry) => entry.name === wanted);
    return space ? { ...space } : null;
  }

  /** Reserve a globally unique id before the Space is saved. */
  add(space) {
    const id = reserveId(this.#profile);
    this.#state.nextId = Math.max(this.#state.nextId, id + 1);
    const record = { id, ...space };
    this.#state.spaces.push(record);
    this.#added.add(id);
    this.#dirty = true;
    return { ...record };
  }

  update(id, patch) {
    const space = this.#state.spaces.find((entry) => entry.id === Number(id));
    if (!space) return null;
    Object.assign(space, patch);
    this.#mark(id, patch);
    this.#dirty = true;
    return { ...space };
  }

  remove(id) {
    const numeric = Number(id);
    const before = this.#state.spaces.length;
    this.#state.spaces = this.#state.spaces.filter(
      (entry) => entry.id !== numeric,
    );
    if (this.#state.spaces.length !== before) {
      this.#removed.add(numeric);
      this.#added.delete(numeric);
      this.#patches.delete(numeric);
      this.#dirty = true;
    }
    return this.#state.spaces.length !== before;
  }

  /**
   * Pick up registry changes made by another process (a parallel agent or the
   * user running `ego-browser handoff`). Cheap: one stat, and only when the TTL
   * has elapsed. `ttl <= 0` forces a reload, which callers use right after an
   * external write instead of trusting millisecond timestamps.
   */
  reloadIfStale(ttl = RELOAD_TTL_MS) {
    const now = Date.now();
    if (ttl > 0 && now - this.#checkedAt < ttl) return false;
    this.#checkedAt = now;
    const mtimeMs = mtimeOf(this.#path);
    if (ttl > 0 && mtimeMs === this.#mtimeMs) return false;
    this.#state = this.#merge(loadState(this.#path));
    this.#mtimeMs = mtimeMs;
    return true;
  }

  /** Remember the live tab inventory so a restarted browser can reopen it. */
  recordTabs(id, targets) {
    const space = this.#state.spaces.find((entry) => entry.id === Number(id));
    if (!space) return;
    const known = new Map((space.tabs || []).map((tab) => [tab.targetId, tab]));
    const tabs = targets
      .filter((target) => typeof target?.url === "string" && target.url.length > 0)
      .map((target) => {
        // Browser targets have neither field; a tab that was just restored
        // brings its own.
        const { formerIds, session } = known.get(target.targetId) ?? target;
        return {
          targetId: target.targetId,
          url: target.url,
          title: target.title || "",
          ...(formerIds ? { formerIds } : {}),
          ...(session ? { session } : {}),
        };
      });
    const previous = JSON.stringify(space.tabs || []);
    if (previous === JSON.stringify(tabs)) return;
    space.tabs = tabs;
    this.#mark(id, { tabs });
    this.#dirty = true;
  }

  /** sessionStorage is per tab, so it lives on the tab record, not per origin. */
  recordSession(id, targetId, entries) {
    if (!Array.isArray(entries)) return false;
    const space = this.#state.spaces.find((entry) => entry.id === Number(id));
    const tab = space?.tabs?.find((entry) => entry.targetId === targetId);
    if (!tab) return false;
    const clean = {};
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [key, value] = entry;
      if (typeof key !== "string" || typeof value !== "string") continue;
      if (key.length > 512 || value.length > MAX_STORAGE_VALUE) continue;
      clean[key] = value;
    }
    if (JSON.stringify(tab.session || {}) === JSON.stringify(clean)) return false;
    if (Object.keys(clean).length) tab.session = clean;
    else delete tab.session;
    this.#mark(id, { tabs: space.tabs });
    this.#dirty = true;
    return true;
  }

  get dirty() {
    return this.#dirty;
  }

  /** Snapshot one origin's localStorage into the Space record. */
  recordStorage(id, origin, entries) {
    if (typeof origin !== "string" || !/^https?:\/\//.test(origin)) return false;
    if (!Array.isArray(entries)) return false;
    const space = this.#state.spaces.find((entry) => entry.id === Number(id));
    if (!space) return false;
    const storage = space.storage || (space.storage = {});
    const originEntries = {};
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [key, value] = entry;
      if (typeof key !== "string" || typeof value !== "string") continue;
      if (key.length > 512 || value.length > MAX_STORAGE_VALUE) continue;
      originEntries[key] = value;
    }
    const keys = Object.keys(originEntries);
    if (keys.length > MAX_STORAGE_ENTRIES) {
      for (const key of keys.slice(0, keys.length - MAX_STORAGE_ENTRIES)) {
        delete originEntries[key];
      }
    }
    if (JSON.stringify(storage[origin] || {}) === JSON.stringify(originEntries)) return false;
    if (Object.keys(originEntries).length) storage[origin] = originEntries;
    else delete storage[origin];
    const origins = Object.keys(storage);
    if (origins.length > MAX_STORAGE_ORIGINS) {
      origins.sort(
        (left, right) =>
          Object.keys(storage[left]).length - Object.keys(storage[right]).length,
      );
      for (const extra of origins.slice(0, origins.length - MAX_STORAGE_ORIGINS)) {
        delete storage[extra];
      }
    }
    this.#mark(id, { storage });
    this.#dirty = true;
    return true;
  }

  storageFor(id, origin) {
    const space = this.#state.spaces.find((entry) => entry.id === Number(id));
    const entries = space?.storage?.[origin];
    return entries && Object.keys(entries).length > 0 ? entries : null;
  }

  async save() {
    withRegistryLock(this.#profile, () => this.#write());
    return this;
  }

  /** Flush from a `process.on("exit")` or dispose path, where async is unsafe. */
  saveSync() {
    if (!this.#dirty) return this;
    try {
      withRegistryLock(this.#profile, () => this.#write());
    } catch {
      // A failed flush must never mask the real exit path.
    }
    return this;
  }

  #mark(id, patch) {
    const numeric = Number(id);
    this.#patches.set(numeric, { ...this.#patches.get(numeric), ...patch });
  }

  #write() {
    const temp = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
    const merged = this.#merge(loadState(this.#path));
    writeFileSync(temp, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, this.#path);
    this.#state = merged;
    this.#afterWrite();
  }

  /** Apply only changed fields so a tab update cannot undo a handoff. */
  #merge(disk) {
    const byId = new Map(
      disk.spaces
        .filter((space) => !this.#removed.has(space.id))
        .map((space) => [space.id, space]),
    );
    for (const space of this.#state.spaces) {
      if (this.#added.has(space.id) && !this.#removed.has(space.id)) byId.set(space.id, space);
    }
    for (const [id, patch] of this.#patches) {
      if (byId.has(id) && !this.#removed.has(id)) byId.set(id, { ...byId.get(id), ...patch });
    }
    return {
      nextId: Math.max(this.#state.nextId, disk.nextId),
      spaces: [...byId.values()].sort((left, right) => left.id - right.id),
    };
  }

  #afterWrite() {
    this.#dirty = false;
    this.#added.clear();
    this.#patches.clear();
    this.#rememberMtime();
  }

  #rememberMtime() {
    this.#mtimeMs = mtimeOf(this.#path);
    this.#checkedAt = Date.now();
  }
}

// ponytail: one lock covers all profiles; split it if registry writes become a bottleneck.
function withRegistryLock(profile, work) {
  const lock = join(dirname(profile.dir), ".spaces.lock");
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() - mtimeOf(lock) > 30_000) {
        rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error("Space registry is locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return work();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function reserveId(profile) {
  return withRegistryLock(profile, () => {
    const root = dirname(profile.dir);
    const counter = join(root, ".next-space-id");
    const seen = new Map();
    let next = Number(readNumber(counter)) || 1;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const state = loadState(join(root, entry.name, "spaces.json"));
      next = Math.max(next, state.nextId);
      for (const space of state.spaces) {
        const owner = seen.get(space.id);
        if (owner) throw new Error(`Space id ${space.id} belongs to both ${owner} and ${entry.name}`);
        seen.set(space.id, entry.name);
        next = Math.max(next, space.id + 1);
      }
    }
    writeFileSync(counter, `${next + 1}\n`);
    return next;
  });
}

function readNumber(path) {
  try {
    const value = Number(readFileSync(path, "utf8").trim());
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function mtimeOf(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function loadState(path) {
  if (!existsSync(path)) return { nextId: 1, spaces: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || !Array.isArray(parsed.spaces)) return { nextId: 1, spaces: [] };
    const nextId =
      Number.isSafeInteger(parsed.nextId) && parsed.nextId > 0
        ? parsed.nextId
        : parsed.spaces.reduce((max, space) => Math.max(max, space.id + 1), 1);
    return { nextId, spaces: parsed.spaces.filter(isSpace).map(sanitize) };
  } catch {
    return { nextId: 1, spaces: [] };
  }
}

function isSpace(space) {
  return (
    space &&
    Number.isSafeInteger(space.id) &&
    space.id > 0 &&
    typeof space.name === "string" &&
    space.name.length > 0 &&
    typeof space.contextId === "string" &&
    space.contextId.length > 0
  );
}

function sanitize(space) {
  const tabs = Array.isArray(space.tabs)
    ? space.tabs
        .filter((tab) => typeof tab?.url === "string" && tab.url.length > 0)
        .map((tab) => {
          const session = {};
          if (tab.session && typeof tab.session === "object") {
            for (const [key, value] of Object.entries(tab.session)) {
              if (typeof value === "string" && value.length <= MAX_STORAGE_VALUE) {
                session[key] = value;
              }
            }
          }
          return Object.keys(session).length > 0 ? { ...tab, session } : { ...tab, session: undefined };
        })
    : [];
  const storage = {};
  if (space.storage && typeof space.storage === "object") {
    for (const [origin, entries] of Object.entries(space.storage)) {
      if (!/^https?:\/\//.test(origin) || !entries || typeof entries !== "object") {
        continue;
      }
      const clean = {};
      for (const [key, value] of Object.entries(entries)) {
        if (typeof value === "string" && value.length <= MAX_STORAGE_VALUE) {
          clean[key] = value;
        }
      }
      if (Object.keys(clean).length > 0) storage[origin] = clean;
    }
  }
  return { ...space, tabs, storage };
}

export async function listBrowserContexts(internalCdp) {
  try {
    const { browserContextIds = [] } =
      await internalCdp.send("Target.getBrowserContexts");
    return new Set(browserContextIds);
  } catch {
    return new Set();
  }
}

export async function listContextTargets(internalCdp, contextId) {
  try {
    const { targetInfos = [] } = await internalCdp.send("Target.getTargets");
    return targetInfos.filter(
      (info) => info.type === "page" && info.browserContextId === contextId,
    );
  } catch {
    return [];
  }
}

async function createContext(internalCdp) {
  const { browserContextId } = await internalCdp.send(
    "Target.createBrowserContext",
    { disposeOnDetach: false },
  );
  if (!browserContextId) {
    throw new Error("Chromium did not return a browser context id");
  }
  return browserContextId;
}

function cookieKey(cookie) {
  return `${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}`;
}

/**
 * Merge the profile's current cookies into a Space.
 *
 * The Space keeps its own jar (that is what isolation means), but a logged-in
 * profile should keep flowing in: callers invoke this when a Space gets a new
 * tab, so a login the user made after the Space was created still reaches it.
 * Existing Space cookies always win, so an agent's own login is never
 * clobbered by the profile's older session.
 */
export async function syncCookies(internalCdp, contextId) {
  const source = await readProfileCookies(internalCdp);
  if (source.length === 0) return 0;
  let existing = [];
  try {
    ({ cookies: existing = [] } =
      await internalCdp.send("Storage.getCookies", { browserContextId: contextId }));
  } catch {
    // Older Chromium builds lack the browserContextId parameter.
  }
  const known = new Set(existing.map(cookieKey));
  const missing = source.filter((cookie) => !known.has(cookieKey(cookie)));
  if (missing.length === 0) return 0;
  return writeCookies(internalCdp, contextId, missing);
}

async function writeCookies(internalCdp, contextId, cookies) {
  try {
    await internalCdp.send("Storage.setCookies", {
      cookies,
      browserContextId: contextId,
    });
    return cookies.length;
  } catch {
    // Older Chromium builds lack Storage.setCookies; fall back to a session.
  }
  let targetId = null;
  let sessionId = null;
  try {
    ({ targetId } = await internalCdp.send("Target.createTarget", {
      url: "about:blank",
      browserContextId: contextId,
    }));
    sessionId = await internalCdp.attach(targetId);
    await internalCdp.send("Network.setCookies", { cookies }, sessionId);
    return cookies.length;
  } catch {
    return 0;
  } finally {
    if (sessionId) await internalCdp.detach(sessionId);
    if (targetId) {
      await internalCdp
        .send("Target.closeTarget", { targetId })
        .catch(() => {});
    }
  }
}

/**
 * Reopen the tabs a Space had before the browser exited. Page storage inside
 * those tabs is gone — browser contexts are not durable — but the URLs,
 * ordering and active tab come back after checkpointed cookies are restored
 * and current profile cookies are merged in.
 */
async function restoreTabs(internalCdp, contextId, space) {
  const recorded = (space.tabs || []).slice(0, MAX_RESTORED_TABS);
  const previousActive = space.activeTargetId;
  let activeTargetId;
  const tabs = [];
  for (const tab of recorded) {
    try {
      const origin = storageOrigin(tab.url);
      const local = origin ? space.storage?.[origin] : null;
      const session = tab.session;
      const hasStorage =
        (local && Object.keys(local).length > 0) ||
        (session && Object.keys(session).length > 0);
      const { targetId } = await internalCdp.send("Target.createTarget", {
        url: hasStorage ? "about:blank" : tab.url,
        browserContextId: contextId,
      });
      tabs.push({
        targetId,
        url: tab.url,
        title: tab.title || "",
        formerIds: [tab.targetId, ...(tab.formerIds || [])].slice(0, MAX_FORMER_IDS),
        ...(session ? { session } : {}),
      });
      if (tab.targetId === previousActive) activeTargetId = targetId;
      if (hasStorage) {
        await primeTabStorage(
          internalCdp,
          targetId,
          tab.url,
          origin,
          local,
          session,
        ).catch(() => {});
      }
    } catch {
      // Internal or now-invalid URLs are skipped; the rest still restore.
    }
  }
  if (tabs.length === 0) {
    const { targetId } = await internalCdp.send("Target.createTarget", {
      url: "about:blank",
      browserContextId: contextId,
    });
    activeTargetId = targetId;
    tabs.push({ targetId, url: "about:blank", title: "" });
  }
  if (activeTargetId) {
    // Each new tab opened in front of the one before it.
    await internalCdp
      .send("Target.activateTarget", { targetId: activeTargetId })
      .catch(() => {});
  }
  return { activeTargetId: activeTargetId ?? null, tabs };
}

/**
 * Permission descriptors Chromium accepts through `Browser.setPermission`
 * (kebab-case, matching `navigator.permissions.query`). Device choosers
 * (USB/serial/HID/Bluetooth) are not in this list: Chromium exposes no
 * setter for them.
 */
export const SUPPORTED_PERMISSIONS = [
  "accelerometer",
  "ambient-light-sensor",
  "background-sync",
  "camera",
  "clipboard-read",
  "clipboard-write",
  "display-capture",
  "geolocation",
  "gyroscope",
  "idle-detection",
  "local-fonts",
  "magnetometer",
  "microphone",
  "midi",
  "notifications",
  "nfc",
  "payment-handler",
  "screen-wake-lock",
  "speaker-selection",
  "storage-access",
  "top-level-storage-access",
  "window-management",
];

/**
 * Parse a permission policy for Space contexts: `deny`, `grant-all`,
 * `grant:a,b`, or `deny:a,b`.
 */
export function parsePermissionPolicy(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (value === "deny" || value === "grant-all") {
    return {
      setting: value === "deny" ? "denied" : "granted",
      names: SUPPORTED_PERMISSIONS,
      raw: value,
    };
  }
  const match = /^(grant|deny):(.+)$/.exec(value);
  if (!match) {
    throw new Error(
      `invalid permissions policy "${value}" (use deny, grant-all, grant:a,b, or deny:a,b)`,
    );
  }
  const requested = match[2].split(",").map((name) => name.trim()).filter(Boolean);
  const names = requested.filter((name) => SUPPORTED_PERMISSIONS.includes(name));
  const unknown = requested.filter((name) => !SUPPORTED_PERMISSIONS.includes(name));
  if (names.length === 0) {
    throw new Error(`no supported permission in "${value}"`);
  }
  if (unknown.length > 0) {
    // Device choosers cannot be policed by CDP; say so instead of failing.
    console.error(
      `[ego-linux] permissions not settable through CDP: ${unknown.join(", ")}`,
    );
  }
  return {
    setting: match[1] === "grant" ? "granted" : "denied",
    names,
    raw: value,
  };
}

export async function applyPermissionPolicy(internalCdp, contextId, policy) {
  let applied = 0;
  for (const name of policy.names) {
    try {
      await internalCdp.send("Browser.setPermission", {
        permission: { name },
        setting: policy.setting,
        browserContextId: contextId,
      });
      applied += 1;
    } catch {
      // A descriptor this Chromium build does not know is skipped.
    }
  }
  return applied;
}

export function storageOrigin(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.origin
      : null;
  } catch {
    return null;
  }
}

/** Poll until the document at `url` is no longer loading. */
async function waitForDocumentUrl(
  internalCdp,
  sessionId,
  url,
  timeoutMs = STORAGE_READY_TIMEOUT_MS,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { result } = await internalCdp.send(
        "Runtime.evaluate",
        {
          expression: "({href: location.href, ready: document.readyState})",
          returnByValue: true,
        },
        sessionId,
      );
      const value = result?.value;
      if (
        value &&
        typeof value.href === "string" &&
        value.href.startsWith(url) &&
        value.ready !== "loading"
      ) {
        return true;
      }
    } catch {
      // The frame is still swapping; retry until the deadline.
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  return false;
}

async function navigateAndWait(
  internalCdp,
  sessionId,
  url,
  timeoutMs = STORAGE_READY_TIMEOUT_MS,
) {
  await internalCdp.send("Page.navigate", { url }, sessionId);
  return waitForDocumentUrl(internalCdp, sessionId, url, timeoutMs);
}

/** Read one origin's localStorage through a tab that can reach it. */
export async function readOriginStorage(internalCdp, targetId, origin) {
  let sessionId;
  try {
    sessionId = await internalCdp.attach(targetId);
    if (!(await navigateAndWait(internalCdp, sessionId, origin))) return [];
    const { result } = await internalCdp.send(
      "Runtime.evaluate",
      {
        expression:
          "(() => { try { return Object.entries(localStorage) } catch { return null } })()",
        returnByValue: true,
      },
      sessionId,
    );
    return Array.isArray(result?.value) ? result.value : [];
  } catch {
    return [];
  } finally {
    if (sessionId) await internalCdp.detach(sessionId);
  }
}

/**
 * Seed a fresh tab with recorded storage before the page's own scripts run.
 * The bootstrap is registered on the new document and only applies when the
 * document's origin matches, so the navigation itself is the only load.
 */
function cappedEntries(entries) {
  const data = {};
  for (const [key, value] of Object.entries(entries || {})) {
    if (typeof value !== "string" || value.length > MAX_STORAGE_VALUE) continue;
    data[key] = value;
  }
  return data;
}

function storageBootstrapSource(origin, local, session) {
  return `(() => {
    try {
      if (location.origin !== ${JSON.stringify(origin)}) return;
      const local = ${JSON.stringify(local)};
      const session = ${JSON.stringify(session)};
      for (const [key, value] of Object.entries(local)) {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
      }
      for (const [key, value] of Object.entries(session)) {
        if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, value);
      }
    } catch {}
  })()`;
}

export async function primeTabStorage(
  internalCdp,
  targetId,
  url,
  origin,
  entries,
  sessionEntries = {},
) {
  if (!origin) return false;
  const data = cappedEntries(entries);
  const session = cappedEntries(sessionEntries);
  if (Object.keys(data).length === 0 && Object.keys(session).length === 0) {
    return false;
  }
  let sessionId;
  try {
    sessionId = await internalCdp.attach(targetId);
    // Chromium only installs new-document scripts while the Page domain is on.
    await internalCdp.send("Page.enable", {}, sessionId).catch(() => {});
    const source = storageBootstrapSource(origin, data, session);
    await internalCdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      { source },
      sessionId,
    );
    await navigateAndWait(internalCdp, sessionId, url);
    return true;
  } catch {
    return false;
  } finally {
    if (sessionId) await internalCdp.detach(sessionId);
  }
}

/**
 * Make sure a Space points at a live browser context. Chromium browser contexts
 * do not survive a browser restart, so a stale Space is rebuilt: profile
 * checkpointed cookies are restored, profile cookies are merged, and recorded
 * tabs reopen.
 */
export async function ensureSpaceContext(internalCdp, store, space) {
  const live = await listBrowserContexts(internalCdp);
  if (live.has(space.contextId)) return space;
  const contextId = await createContext(internalCdp);
  // ponytail: Cookies persist at snapshot/flush checkpoints; use persistent partitions for crash-time continuity.
  if (Array.isArray(space.cookies) && space.cookies.length > 0) {
    const restored = await writeCookies(internalCdp, contextId, space.cookies);
    if (restored !== space.cookies.length) {
      await internalCdp.send("Target.disposeBrowserContext", { browserContextId: contextId });
      throw new Error("could not restore Space cookies");
    }
  }
  await syncCookies(internalCdp, contextId);
  const { activeTargetId, tabs } = await restoreTabs(
    internalCdp,
    contextId,
    space,
  );
  store.update(space.id, {
    contextId,
    activeTargetId: activeTargetId ?? undefined,
    createdAt: space.createdAt ?? Date.now(),
    restoredTabs: tabs.length,
  });
  store.recordTabs(space.id, tabs);
  return store.byId(space.id);
}

export async function createSpace(internalCdp, store, name) {
  const contextId = await createContext(internalCdp);
  const seeded = await syncCookies(internalCdp, contextId);
  // A new Space starts with exactly one default tab, like ego lite's.
  const { targetId } = await internalCdp.send("Target.createTarget", {
    url: "about:blank",
    browserContextId: contextId,
  });
  const space = store.add({
    name,
    contextId,
    ownership: "agent",
    createdBy: "agent",
    createdAt: Date.now(),
    activeTargetId: targetId,
    profileId: store.profile.id,
    profileName: store.profile.name,
    seededCookies: seeded,
    tabs: [{ targetId, url: "about:blank", title: "" }],
  });
  await store.save();
  return space;
}

export async function closeSpace(internalCdp, store, space) {
  for (const target of await listContextTargets(internalCdp, space.contextId)) {
    await internalCdp
      .send("Target.closeTarget", { targetId: target.targetId })
      .catch(() => {});
  }
  await internalCdp
    .send("Target.disposeBrowserContext", { browserContextId: space.contextId })
    .catch(() => {});
  store.remove(space.id);
  await store.save();
}
